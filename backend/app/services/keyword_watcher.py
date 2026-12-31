"""Scan BuyWander periodically and send one digest per user and channel."""

import json
import logging
import threading
import time
from collections import defaultdict
from dataclasses import dataclass, field

import requests
from sqlalchemy import select

from ..db.database import SessionLocal
from ..db.models import BuyWanderLogin, KeywordDigestState, User, UserConfig
from ..utils.retry import with_retry
from . import notification_service
from .auth_service import reauth_bw_login
from .buywander_api import create_bw_session, fetch_active_auctions, parse_dt

log = logging.getLogger(__name__)

_SCAN_INTERVAL = 600
_LOOKBACK_SECONDS = 7 * 24 * 3600
_MAX_PAGES = 5
_MAX_DASHBOARD_MATCHES = 50


@dataclass
class _Match:
    auction: dict
    login_id: str
    started_at: float
    keywords: set[str] = field(default_factory=set)


def _listing_time(auction: dict, field: str) -> float | None:
    try:
        date = parse_dt(auction.get(field) or "")
        return date.timestamp() if date.tzinfo is not None else None
    except (AttributeError, TypeError, ValueError, OverflowError):
        return None


def _scan_login(
    login: BuyWanderLogin,
    keywords: list[str],
    locations: dict[str, list[str]],
    cutoff: float,
    matches: dict[str, _Match],
) -> bool:
    bw_session = create_bw_session(login.encrypted_cookies)
    refreshed = False
    complete = True
    try:
        for keyword in keywords:
            cursor = None
            for page in range(1, _MAX_PAGES + 1):

                def fetch():
                    return fetch_active_auctions(
                        bw_session,
                        page=page,
                        page_size=100,
                        cursor=cursor,
                        sort_by="NewArrivals",
                        search=keyword,
                        store_location_ids=locations.get(keyword) or None,
                    )

                try:
                    try:
                        result = with_retry(fetch)
                    except requests.HTTPError as exc:
                        if exc.response is None or exc.response.status_code != 401:
                            raise
                        if refreshed:
                            return False
                        refreshed = True
                        with SessionLocal() as db:
                            current_login = db.get(BuyWanderLogin, login.id)
                            if current_login is None or not current_login.is_active:
                                return False
                            renewed = reauth_bw_login(current_login, db)
                        bw_session.close()
                        bw_session = renewed
                        result = with_retry(fetch)
                except Exception as exc:
                    complete = False
                    log.warning("Keyword search failed (%s)", type(exc).__name__)
                    break

                if result.get("isFallback") is True:
                    break
                recent = False
                for auction in result.get("items") or []:
                    started_at = _listing_time(auction, "startDate")
                    if started_at is None or started_at <= cutoff:
                        continue
                    recent = True
                    auction_id = auction.get("id")
                    if not isinstance(auction_id, str) or not auction_id:
                        continue
                    match = matches.setdefault(
                        auction_id, _Match(auction, login.id, started_at)
                    )
                    match.keywords.add(keyword)

                next_cursor = result.get("cursor")
                if not recent or not next_cursor or next_cursor == cursor:
                    break
                cursor = next_cursor
    finally:
        bw_session.close()
    return complete


def _digest_cutoff(user_id: str, now: float) -> float | None:
    with SessionLocal.begin() as db:
        # Lock the owner row too, so creating a new digest state cannot race.
        if (
            db.scalar(select(User.id).where(User.id == user_id).with_for_update())
            is None
        ):
            return None
        state = db.get(KeywordDigestState, user_id)
        if state is None:
            db.add(KeywordDigestState(user_id=user_id, started_at=now, delivered={}))
            return now
        return max(state.started_at, now - _LOOKBACK_SECONDS)


def _dashboard_snapshot(matches: dict[str, _Match], now: float) -> list[dict]:
    result = []
    for auction_id, match in sorted(
        matches.items(), key=lambda entry: entry[1].started_at, reverse=True
    ):
        ends_at = _listing_time(match.auction, "endDate")
        if match.started_at > now or (ends_at is not None and ends_at <= now):
            continue
        item = match.auction.get("item") or {}
        result.append(
            {
                "auction_id": auction_id,
                "login_id": match.login_id,
                "title": str(
                    item.get("title")
                    or match.auction.get("handle")
                    or "Untitled auction"
                )[:300],
                "keywords": sorted(match.keywords, key=str.casefold),
                "ends_at": ends_at,
            }
        )
        if len(result) == _MAX_DASHBOARD_MATCHES:
            break
    return result


def _save_scan(
    user_id: str,
    channels: tuple[str, ...],
    cutoff: float,
    now: float,
    matches: dict[str, _Match],
    snapshot: list[dict] | None,
) -> dict[str, dict[str, _Match]]:
    """Commit delivery claims before sending so a restart cannot replay them."""
    with SessionLocal.begin() as db:
        state = db.get(KeywordDigestState, user_id, with_for_update=True)
        if state is None:
            return {}
        if snapshot is not None and snapshot != state.matches:
            state.matches = snapshot
        delivered = {
            channel: {
                auction_id: started_at
                for auction_id, started_at in stamps.items()
                if started_at > cutoff
            }
            for channel, stamps in state.delivered.items()
        }
        digests = {}
        for channel in channels:
            seen = delivered.setdefault(channel, {})
            candidates = {
                key: match
                for key, match in matches.items()
                if key not in seen and cutoff < match.started_at <= now
            }
            if candidates:
                digests[channel] = candidates
                seen.update(
                    {key: match.started_at for key, match in candidates.items()}
                )
        if delivered != state.delivered:
            state.delivered = delivered
        return digests


def _release_failed_digest(
    user_id: str, channel: str, matches: dict[str, _Match]
) -> None:
    with SessionLocal.begin() as db:
        state = db.get(KeywordDigestState, user_id, with_for_update=True)
        if state is not None:
            state.delivered = {
                **state.delivered,
                channel: {
                    key: value
                    for key, value in state.delivered.get(channel, {}).items()
                    if key not in matches
                },
            }


def _scan_once() -> None:
    now = time.time()
    with SessionLocal() as db:
        rows = (
            db.query(BuyWanderLogin, UserConfig)
            .join(UserConfig, UserConfig.user_id == BuyWanderLogin.user_id)
            .filter(BuyWanderLogin.is_active.is_(True))
            .all()
        )
        db.expunge_all()

    logins_by_user: dict[str, list[BuyWanderLogin]] = defaultdict(list)
    configs = {}
    for login, record in rows:
        logins_by_user[login.user_id].append(login)
        configs[login.user_id] = record.config_json

    for user_id, logins in logins_by_user.items():
        try:
            cfg = json.loads(configs[user_id])
        except (TypeError, ValueError):
            log.warning("Could not parse keyword watch configuration")
            continue

        settings = cfg.get("notifications", {})
        keywords = list(
            dict.fromkeys(
                kw.strip() for kw in settings.get("keyword_watches", []) if kw.strip()
            )
        )
        if not keywords:
            continue
        channels = notification_service.enabled_channels(cfg)
        cutoff = _digest_cutoff(user_id, now)
        if cutoff is None:
            continue

        matches: dict[str, _Match] = {}
        locations = settings.get("keyword_watch_locations") or {}
        complete = True
        for login in logins:
            if not _scan_login(
                login, keywords, locations, now - _LOOKBACK_SECONDS, matches
            ):
                complete = False
        snapshot = _dashboard_snapshot(matches, now) if complete else None
        for channel, digest in _save_scan(
            user_id, channels, cutoff, now, matches, snapshot
        ).items():
            try:
                notification_service.notify_keyword_digest(
                    cfg,
                    channel,
                    [
                        (match.auction, match.keywords, match.login_id)
                        for match in digest.values()
                    ],
                )
            except notification_service.NotificationDeliveryUnconfirmed:
                log.warning(
                    "Keyword digest delivery unconfirmed (%s); not retrying", channel
                )
            except Exception as exc:
                log.warning(
                    "Keyword digest failed (%s): %s", channel, type(exc).__name__
                )
                _release_failed_digest(user_id, channel, digest)


class KeywordWatcher(threading.Thread):
    def __init__(self, interval: int = _SCAN_INTERVAL):
        super().__init__(daemon=True, name="KeywordWatcher")
        self.interval = interval
        self._stop_event = threading.Event()

    def run(self):
        # Let the app finish starting before contacting BuyWander.
        self._stop_event.wait(15)
        while not self._stop_event.is_set():
            try:
                _scan_once()
            except Exception:
                log.exception("Keyword watcher scan failed")
            self._stop_event.wait(self.interval)

    def stop(self):
        self._stop_event.set()


_watcher: KeywordWatcher | None = None


def start():
    global _watcher
    if _watcher is None or not _watcher.is_alive():
        _watcher = KeywordWatcher()
        _watcher.start()


def stop():
    if _watcher:
        _watcher.stop()
