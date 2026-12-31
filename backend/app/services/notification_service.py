"""
backend/app/services/notification_service.py — Multi-channel notification dispatch.

Sends notifications via Telegram, SMTP, Pushover, and Gotify.
Snipe notifications use a bounded pool. Keyword digests are sent by their
dedicated watcher thread.

Extracted from the original bw/notifications.py.
"""

import logging
import smtplib
import ssl
from concurrent.futures import Future, ThreadPoolExecutor
from email.message import EmailMessage
from ipaddress import ip_address
from socket import getaddrinfo
from typing import Callable, Any, Dict
from urllib.parse import urlparse

import requests

from .buywander_api import auction_url
from .keyword_digest_email import (
    DigestListing,
    browse_listing_url,
    listing_photo,
    public_app_origin,
    render_keyword_email,
)
from ..services.notification_encryption import decrypt_notifications

log = logging.getLogger(__name__)

# Bounded pool prevents thread exhaustion from notification floods
_pool = ThreadPoolExecutor(max_workers=8, thread_name_prefix="notif")


class NotificationDeliveryUnconfirmed(RuntimeError):
    """The provider may have accepted a message before the connection failed."""


def enabled_channels(cfg: dict) -> tuple[str, ...]:
    """Return the enabled notification channels."""
    notif = cfg.get("notifications", {})
    return tuple(ch for ch in _CHANNEL_MAP if notif.get(ch, {}).get("enabled"))


def notify_reminder(
    cfg: dict,
    title: str,
    secs_left: float,
    bid_amount: float,
    log_fn: Callable | None = None,
):
    """Pre-snipe reminder: 'Auction X ends in N minutes, your bid is $Y'."""
    mins = max(1, int(secs_left / 60))
    subject = f"Snipe reminder: {title[:50]}"
    body = (
        f'Auction "{title}" ends in ~{mins} minute(s).\n'
        f"Your bid: ${bid_amount:.2f}\n"
        f"Time left: {int(secs_left)}s"
    )
    _dispatch(cfg, subject, body, log_fn)


def notify_outcome(
    cfg: dict,
    title: str,
    status: str,
    bid_amount: float,
    final_price: float,
    log_fn: Callable | None = None,
):
    """Post-snipe result: Won / Lost / Ended / Error."""
    subject = f"Snipe {status}: {title[:50]}"
    body = (
        f"Auction: {title}\n"
        f"Result:  {status}\n"
        f"Your bid: ${bid_amount:.2f}\n"
        f"Final price: ${final_price:.2f}"
    )
    _dispatch(cfg, subject, body, log_fn)


def notify_max_bid_exceeded(
    cfg: dict,
    title: str,
    bid_amount: float,
    current_bid: float,
    log_fn: Callable | None = None,
):
    """Notify that the live bid has already exceeded the configured snipe max."""
    subject = f"Snipe max exceeded: {title[:50]}"
    body = (
        f'Auction "{title}" is now above your configured snipe max.\n'
        f"Your max bid: ${bid_amount:.2f}\n"
        f"Current bid: ${current_bid:.2f}\n"
        "Increase the snipe amount if you still want to bid."
    )
    _dispatch(cfg, subject, body, log_fn)


def notify_keyword_digest(
    cfg: dict, channel: str, matches: list[tuple[dict, set[str], str]]
) -> None:
    """Send one keyword digest on the dedicated watcher thread."""
    count = len(matches)
    subject = f"Keyword digest: {count} new " + (
        "auction" if count == 1 else "auctions"
    )
    email = channel == "smtp"
    origin = public_app_origin() if email else None
    if email and not origin:
        log.warning("Keyword digest links omitted; configure PUBLIC_APP_URL")
    listings = []
    for auction, keywords, login_id in matches:
        item = auction.get("item") or {}
        title = str(item.get("title") or auction.get("handle") or "Untitled auction")
        bid = (auction.get("winningBid") or {}).get("amount") or 0
        try:
            price = f"${float(bid):.2f}"
        except (TypeError, ValueError):
            price = "Unavailable"
        terms = ", ".join(sorted(keywords, key=str.casefold))
        listings.append(
            DigestListing(
                title=title[:220],
                keywords=terms[:150],
                bid=price,
                url=browse_listing_url(origin, auction.get("id", ""), login_id)
                if email
                else auction_url(auction),
                photo=listing_photo(item) if email else None,
            )
        )

    blocks = [listing.text() for listing in listings]
    limit = {"telegram": 4000, "pushover": 1000}.get(channel)
    if limit is not None:
        # Leave room for the subject and for the count that did not fit.
        remaining = limit - 90
        shown = []
        for block in blocks:
            remaining -= len(block.encode("utf-8")) + 2
            if remaining < 0:
                break
            shown.append(block)
        if len(shown) < count:
            shown.append(f"{count - len(shown)} more matches. Open Browse to see them.")
        blocks = shown

    try:
        _send_channel(
            channel,
            cfg["notifications"][channel],
            subject,
            "\n\n".join(blocks),
            html=render_keyword_email(subject, listings) if email else None,
        )
    except (smtplib.SMTPResponseException, smtplib.SMTPRecipientsRefused):
        raise
    except OSError as exc:
        raise NotificationDeliveryUnconfirmed(type(exc).__name__) from None


def send_test(channel: str, ch_cfg: dict, subject: str, body: str):
    """Send a single test notification synchronously. Raises on failure.

    ch_cfg values may be encrypted — decrypt them before passing to senders.
    """
    _send_channel(channel, ch_cfg, subject, body)


def _send_channel(
    channel: str, ch_cfg: dict, subject: str, body: str, *, html: str | None = None
) -> None:
    fn = _CHANNEL_MAP.get(channel)
    if not fn:
        raise ValueError(f"Unknown channel: {channel}")
    # Decrypt credential fields in the channel config
    ch_cfg = decrypt_notifications({"notifications": {channel: ch_cfg}})
    ch_cfg = ch_cfg.get("notifications", {}).get(channel, {})
    if channel == "smtp" and html is not None:
        fn(ch_cfg, subject, body, html=html)
    else:
        fn(ch_cfg, subject, body)


# ── Internal ─────────────────────────────────────────────────────────────────

_CHANNEL_MAP: Dict[str, Any] = {
    "telegram": None,  # assigned after function defs below
    "smtp": None,
    "pushover": None,
    "gotify": None,
}


def _dispatch(
    cfg: dict, subject: str, body: str, log_fn: Callable | None = None
) -> list[Future[bool]]:
    """Fire all enabled channels via the bounded thread pool.

    Credentials stored in cfg may be encrypted — decrypt them before use.
    """
    # Decrypt any encrypted credential fields so senders receive plain text
    cfg = decrypt_notifications(cfg)
    notif = cfg.get("notifications", {})
    deliveries = []
    for name, fn in _CHANNEL_MAP.items():
        ch_cfg = notif.get(name, {})
        if ch_cfg.get("enabled"):
            deliveries.append(
                _pool.submit(_safe_send, fn, ch_cfg, subject, body, log_fn, name)
            )
    return deliveries


def _safe_send(fn, ch_cfg, subject, body, log_fn, name) -> bool:
    """Report whether the notification provider accepted the send."""

    try:
        fn(ch_cfg, subject, body)
        if log_fn:
            log_fn(f"Notification sent via {name}")
        return True
    except Exception as ex:
        log.warning("Notification failed (%s): %s", name, ex)
        if log_fn:
            log_fn(f"Notification failed ({name}): {ex}")

        return False


def _retry_queued_notifications():
    """Process notification queue and retry failed sends.

    Called periodically by the cleanup task in main.py.
    """
    from ..db.database import SessionLocal
    from ..db.models import NotificationQueue
    from datetime import datetime, timezone, timedelta

    db = SessionLocal()
    try:
        now = datetime.now(timezone.utc)
        # Fetch notifications ready for retry
        due = (
            db.query(NotificationQueue)
            .filter(
                (NotificationQueue.next_retry_at.is_(None))
                | (NotificationQueue.next_retry_at <= now),
                NotificationQueue.retry_count < NotificationQueue.max_retries,
            )
            .limit(50)
            .all()
        )

        for notif in due:
            channel_fn = _CHANNEL_MAP.get(notif.channel)
            if not channel_fn:
                notif.last_error = f"Unknown channel: {notif.channel}"
                notif.retry_count += 1
                continue

            try:
                channel_fn({"enabled": True}, notif.subject, notif.body)
                # Success - remove from queue
                db.delete(notif)
            except Exception as ex:
                notif.last_error = str(ex)[:512]
                notif.retry_count += 1
                # Exponential backoff: 1min, 4min, 16min
                delay_minutes = 3 ** (notif.retry_count - 1)
                notif.next_retry_at = now + timedelta(minutes=delay_minutes)

        db.commit()
    except Exception as ex:
        log.error("Failed to process notification queue: %s", ex)
        db.rollback()
    finally:
        db.close()


def _safe_int(val, default: int) -> int:
    """Parse an int, falling back to default on any error."""
    try:
        return int(val)
    except (ValueError, TypeError):
        return default


def _is_private_host(hostname: str) -> bool:
    """Check if a hostname resolves to a private/loopback/link-local IP."""
    try:
        for family, _, _, _, sockaddr in getaddrinfo(hostname, None, 0):
            addr = ip_address(sockaddr[0])
            if addr.is_private or addr.is_loopback or addr.is_link_local:
                return True
    except Exception:
        pass
    return False


def _validate_url(url: str, *, allow_private: bool = False) -> str:
    """Validate that a URL uses http(s) and optionally block private hosts."""
    parsed = urlparse(url)
    if parsed.scheme not in ("http", "https"):
        raise ValueError(f"URL must use http or https, got: {parsed.scheme!r}")
    if not parsed.hostname:
        raise ValueError("URL has no hostname")
    if not allow_private and _is_private_host(parsed.hostname):
        raise ValueError(
            f"URL resolves to a private/internal address: {parsed.hostname}"
        )
    return url


# ── Channel senders ──────────────────────────────────────────────────────────


def _post_notification(url: str, **kwargs) -> None:
    # Do not leak the credential in a Telegram URL or Gotify query string.
    try:
        response = requests.post(url, timeout=10, **kwargs)
        response.raise_for_status()
    except requests.RequestException as ex:
        if ex.response is not None:
            raise RuntimeError(
                f"Notification provider returned HTTP {ex.response.status_code}"
            ) from None
        raise NotificationDeliveryUnconfirmed(
            f"Notification request failed ({type(ex).__name__})"
        ) from None


def _send_telegram(cfg: dict, subject: str, body: str):
    token = cfg.get("bot_token", "")
    chat_id = cfg.get("chat_id", "")
    if not token or not chat_id:
        raise ValueError("Telegram requires a bot token and chat ID.")
    _post_notification(
        f"https://api.telegram.org/bot{token}/sendMessage",
        json={"chat_id": chat_id, "text": f"{subject}\n{body}"},
    )


def _send_smtp(cfg: dict, subject: str, body: str, *, html: str | None = None):
    host = cfg.get("host", "smtp.gmail.com")
    port = _safe_int(cfg.get("port", 587), 587)
    username = cfg.get("username", "")
    password = cfg.get("password", "")
    from_addr = cfg.get("from_addr") or username
    to_addr = cfg.get("to_addr", "")
    use_tls = cfg.get("use_tls", True)
    if not from_addr or not to_addr:
        raise ValueError("SMTP requires a sender and recipient address.")
    msg = EmailMessage()
    msg["Subject"] = subject
    msg["From"] = from_addr
    msg["To"] = to_addr
    msg.set_content(body)
    if html is not None:
        msg.add_alternative(html, subtype="html")
    needs_auth = bool(username and password and username.lower() not in ("", "none"))
    accepted = False
    try:
        with smtplib.SMTP(host, port, timeout=15) as s:
            if use_tls:
                ctx = ssl.create_default_context()
                s.starttls(context=ctx)
            if needs_auth:
                try:
                    s.login(username, password)
                except smtplib.SMTPNotSupportedError:
                    log.warning(
                        "SMTP server %s does not support AUTH — sending unauthenticated",
                        host,
                    )
            s.send_message(msg)
            accepted = True
    except OSError:
        if not accepted:
            raise
        # A failed SMTP QUIT does not undo an accepted message.


def _send_pushover(cfg: dict, subject: str, body: str):
    user_key = cfg.get("user_key", "")
    app_token = cfg.get("app_token", "")
    if not user_key or not app_token:
        raise ValueError("Pushover requires a user key and app token.")
    _post_notification(
        "https://api.pushover.net/1/messages.json",
        data={"token": app_token, "user": user_key, "title": subject, "message": body},
    )


def _send_gotify(cfg: dict, subject: str, body: str):
    url = cfg.get("url", "").rstrip("/")
    token = cfg.get("token", "")
    priority = _safe_int(cfg.get("priority", 5), 5)
    if not url or not token:
        raise ValueError("Gotify requires a URL and app token.")
    _validate_url(url)
    _post_notification(
        f"{url}/message",
        params={"token": token},
        json={"title": subject, "message": body, "priority": priority},
    )


# Wire up channel map after function definitions
_CHANNEL_MAP["telegram"] = _send_telegram
_CHANNEL_MAP["smtp"] = _send_smtp
_CHANNEL_MAP["pushover"] = _send_pushover
_CHANNEL_MAP["gotify"] = _send_gotify
