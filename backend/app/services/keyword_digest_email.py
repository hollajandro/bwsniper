"""Render keyword digests with mail-client-friendly BwSniper listing cards."""

from dataclasses import dataclass
from html import escape
from urllib.parse import urlencode, urlsplit

from ..config import CORS_ORIGINS, PUBLIC_APP_URL


def _web_url(value: object, *, https_only: bool) -> str | None:
    if not isinstance(value, str) or not value or "\\" in value:
        return None
    if any(char.isspace() or ord(char) < 32 for char in value):
        return None
    try:
        parts = urlsplit(value)
        if parts.scheme not in (("https",) if https_only else ("http", "https")):
            return None
        if (
            not parts.hostname
            or parts.username is not None
            or parts.password is not None
        ):
            return None
        if parts.port is not None and parts.port == 0:
            return None
    except ValueError:
        return None
    return value


def _origin(value: str, *, https_only: bool) -> str | None:
    url = _web_url(value, https_only=https_only)
    if url is None:
        return None
    parts = urlsplit(url)
    if parts.path not in ("", "/") or parts.query or parts.fragment:
        return None
    return f"{parts.scheme}://{parts.netloc}"


def public_app_origin() -> str | None:
    if PUBLIC_APP_URL:
        return _origin(PUBLIC_APP_URL, https_only=False)
    candidates = {
        origin
        for value in CORS_ORIGINS
        if (origin := _origin(value, https_only=True)) is not None
    }
    return next(iter(candidates)) if len(candidates) == 1 else None


def browse_listing_url(origin: str | None, auction_id: str, login_id: str) -> str:
    if not origin or not auction_id:
        return ""
    return f"{origin}/browse?{urlencode({'open': auction_id, 'login_id': login_id})}"


def listing_photo(item: dict) -> str | None:
    candidates = [item.get(key) for key in ("imageUrl", "thumbnailUrl", "thumbnail")]
    for key in ("images", "photos", "imageUrls"):
        values = item.get(key)
        if isinstance(values, list):
            candidates.extend(values)
    for candidate in candidates:
        if isinstance(candidate, dict):
            candidate = (
                candidate.get("url")
                or candidate.get("imageUrl")
                or candidate.get("src")
            )
        if url := _web_url(candidate, https_only=True):
            return url
    return None


@dataclass(frozen=True)
class DigestListing:
    title: str
    keywords: str
    bid: str
    url: str
    photo: str | None = None

    def text(self) -> str:
        return "\n".join(
            filter(
                None,
                (
                    self.title,
                    f"Matches: {self.keywords}",
                    f"Current bid: {self.bid}",
                    self.url,
                ),
            )
        )


def _listing_card(listing: DigestListing) -> str:
    title = escape(listing.title)
    photo = (
        f'<img src="{escape(listing.photo)}" alt="Photo of {title}" width="112" '
        'style="display:block;width:100%;max-width:112px;height:auto;border:0;border-radius:6px;">'
        if listing.photo
        else '<span style="color:#9ca3af;font-size:12px;">No photo available</span>'
    )
    link = (
        f'<a href="{escape(listing.url)}" style="display:inline-block;padding:9px 13px;'
        "border-radius:6px;background-color:#3b82f6;color:#030712;font-weight:bold;"
        'text-decoration:none;">View in BwSniper</a>'
        if listing.url
        else ""
    )
    return f"""
    <tr><td style="padding:0 0 12px;">
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" bgcolor="#111827"
        style="border:1px solid #374151;border-radius:10px;background-color:#111827;">
        <tr>
          <td width="112" valign="top" align="center" bgcolor="#030712"
            style="padding:12px;background-color:#030712;">{photo}</td>
          <td valign="top" style="padding:14px;color:#f9fafb;word-break:break-word;">
            <h2 style="margin:0 0 6px;font-size:16px;line-height:1.35;">{title}</h2>
            <p style="margin:0 0 8px;color:#93c5fd;">Matches: {escape(listing.keywords)}</p>
            <p style="margin:0 0 12px;color:#d1d5db;">Current bid: <strong>{escape(listing.bid)}</strong></p>
            {link}
          </td>
        </tr>
      </table>
    </td></tr>"""


def render_keyword_email(subject: str, listings: list[DigestListing]) -> str:
    cards = "".join(_listing_card(listing) for listing in listings)
    return f"""<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="dark">
  <title>{escape(subject)}</title>
</head>
<body style="margin:0;background-color:#030712;color:#f9fafb;font:14px/1.5 Arial,sans-serif;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" bgcolor="#030712">
    <tr><td align="center" style="padding:20px 12px;">
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0"
        style="max-width:640px;text-align:left;">
        <tr><td style="padding:0 0 18px;border-top:3px solid #3b82f6;color:#f9fafb;">
          <p style="margin:12px 0 4px;font-size:12px;font-weight:bold;color:#93c5fd;">BWSNIPER &middot; KEYWORD WATCHES</p>
          <h1 style="margin:0;font-size:24px;line-height:1.3;">{escape(subject)}</h1>
        </td></tr>
        {cards}
      </table>
    </td></tr>
  </table>
</body>
</html>"""
