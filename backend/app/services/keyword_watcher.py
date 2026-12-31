"""
backend/app/services/keyword_watcher.py — Background thread that periodically
searches BuyWander for new auctions matching each user's keyword watches and
fires notifications for any new matches.

Seen auction IDs are tracked in memory (per user+keyword) with periodic
eviction to prevent unbounded growth.  On restart the first scan will
re-notify for any matches already live — acceptable trade-off for avoiding
a DB migration.
"""

import json
import logging
import threading
import time
from collections import defaultdict
from functools import partial

import requests

from ..db.database import SessionLocal
from ..db.models import BuyWanderLogin, UserConfig
from ..utils.retry import with_retry
from .auth_service import reauth_bw_login
from .buywander_api import auction_url, create_bw_session, fetch_active_auctions
from . import notification_service

log = logging.getLogger(__name__)

# (user_id, keyword) -> {auction_id: timestamp_added}
_seen: dict[tuple, dict[str, float]] = defaultdict(dict)
_seen_lock = threading.Lock()
_pending: set[tuple[str, str, str]] = set()
_SEEN_MAX_AGE = 7 * 24 * 3600  # evict entries older than 7 days

_SCAN_INTERVAL = 300  # seconds between scans


def _evict_stale():
    """Remove entries older than _SEEN_MAX_AGE from the seen cache."""
    cutoff = time.monotonic() - _SEEN_MAX_AGE
    with _seen_lock:
        for key in list(_seen.keys()):
            bucket = _seen[key]
            stale = [aid for aid, ts in bucket.items() if ts < cutoff]
            for aid in stale:
                del bucket[aid]
            if not bucket:
                del _seen[key]


def _delivery_finished(key, auction_id, deliveries, _future):
    if not all(delivery.done() for delivery in deliveries):
        return
    with _seen_lock:
        _pending.discard((*key, auction_id))
        if any(
            not delivery.cancelled() and delivery.result() for delivery in deliveries
        ):
            _seen[key][auction_id] = time.monotonic()


def _notify_match(cfg, user_id, keyword, auction):
    aid = auction.get("id") or auction.get("handle")
    if not aid:
        return
    key = (user_id, keyword.lower())
    pending_key = (*key, aid)
    with _seen_lock:
        if aid in _seen.get(key, {}) or pending_key in _pending:
            return
        _pending.add(pending_key)
    try:
        title = (
            (auction.get("item") or {}).get("title") or auction.get("handle") or keyword
        )
        bid = (auction.get("winningBid") or {}).get("amount") or 0
        deliveries = notification_service.notify_keyword_match(
            cfg, keyword, title, float(bid), auction_url(auction)
        )
    except Exception:
        log.exception("Could not dispatch keyword alert for user %s", user_id)
        deliveries = []
    if not deliveries:
        _delivery_finished(key, aid, deliveries, None)
    else:
        done = partial(_delivery_finished, key, aid, deliveries)
        for delivery in deliveries:
            delivery.add_done_callback(done)


def _scan_once():
    db = SessionLocal()
    try:
        # Single joined query: load all active logins with their user configs
        rows = (
            db.query(BuyWanderLogin, UserConfig)
            .join(UserConfig, UserConfig.user_id == BuyWanderLogin.user_id)
            .filter(BuyWanderLogin.is_active == True)  # noqa: E712
            .all()
        )

        for login, cfg_rec in rows:
            try:
                cfg = json.loads(cfg_rec.config_json)
            except Exception:
                log.warning("Failed to parse config for user %s", login.user_id)
                continue

            keywords = cfg.get("notifications", {}).get("keyword_watches", [])
            if not keywords or not notification_service.any_enabled(cfg):
                continue

            kw_locations = cfg.get("notifications", {}).get(
                "keyword_watch_locations", {}
            )

            bw_session = create_bw_session(login.encrypted_cookies)
            refreshed = False

            for kw in keywords:
                kw = kw.strip()
                if not kw:
                    continue
                # empty list → no location restriction (search all stores)
                # non-empty list → restrict to those store IDs
                # NOTE: passing an empty list to store_location_ids returns no results
                # on the BuyWander API, so we omit the key entirely when unrestricted.
                restricted_locs = kw_locations.get(kw, [])
                try:
                    fetch_kwargs = dict(
                        page=1,
                        page_size=24,
                        sort_by="NewArrivals",
                        search=kw,
                    )
                    if restricted_locs:
                        fetch_kwargs["store_location_ids"] = restricted_locs

                    def fetch():
                        return fetch_active_auctions(bw_session, **fetch_kwargs)

                    try:
                        result = with_retry(fetch)
                    except requests.HTTPError as ex:
                        if ex.response is None or ex.response.status_code != 401:
                            raise
                        if refreshed:
                            break
                        refreshed = True
                        try:
                            session = reauth_bw_login(login, db)
                        except Exception as error:
                            db.rollback()
                            log.warning(
                                "Keyword scan could not refresh login (%s)",
                                type(error).__name__,
                            )
                            break
                        bw_session.close()
                        bw_session = session
                        result = with_retry(fetch)
                    if isinstance(result, dict) and result.get("isFallback") is True:
                        continue
                    auctions = (
                        result.get("items", []) if isinstance(result, dict) else result
                    )
                except Exception:
                    log.warning(
                        "Keyword search failed for '%s' (user %s)",
                        kw,
                        login.user_id,
                        exc_info=True,
                    )
                    continue

                for auction in auctions:
                    _notify_match(cfg, login.user_id, kw, auction)
            bw_session.close()
    finally:
        db.close()


class KeywordWatcher(threading.Thread):
    """Daemon thread that runs keyword scans on a fixed interval."""

    def __init__(self, interval: int = _SCAN_INTERVAL):
        super().__init__(daemon=True, name="KeywordWatcher")
        self.interval = interval
        self._stop_event = threading.Event()

    def run(self):
        # Short initial delay so the server can fully start first
        self._stop_event.wait(15)
        while not self._stop_event.is_set():
            try:
                _scan_once()
                _evict_stale()
            except Exception:
                log.exception("Keyword watcher scan failed")
            self._stop_event.wait(self.interval)

    def stop(self):
        self._stop_event.set()


# Singleton
_watcher: KeywordWatcher | None = None


def start():
    global _watcher
    if _watcher is None or not _watcher.is_alive():
        _watcher = KeywordWatcher()
        _watcher.start()


def stop():
    global _watcher
    if _watcher:
        _watcher.stop()
