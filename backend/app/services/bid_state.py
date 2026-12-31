"""
Helpers for interpreting bid outcomes in redundant execution scenarios.
"""

from __future__ import annotations

import requests as _requests


def extract_http_error_detail(ex: Exception) -> str:
    """Return the most useful message available from an HTTP exception."""
    if isinstance(ex, _requests.HTTPError) and ex.response is not None:
        try:
            detail = ex.response.json().get("detail")
            if detail:
                return str(detail)
        except Exception:
            pass
        try:
            body = ex.response.text.strip()
            if body:
                return body
        except Exception:
            pass
    return str(ex)


def auction_shows_bid_applied(
    auction: dict,
    customer_id: str,
    bid_amount: float,
) -> bool:
    """
    Detect whether a just-submitted bid likely succeeded despite a stale/conflict
    response by inspecting the refreshed auction payload.
    """
    winning_bid = auction.get("winningBid") or {}
    amounts = [auction.get("customerMaxBid")]
    if customer_id and winning_bid.get("customerId") == customer_id:
        amounts.append(winning_bid.get("amount"))
    for raw_amount in amounts:
        if raw_amount is None:
            continue
        try:
            if float(raw_amount) + 1e-9 >= bid_amount:
                return True
        except (TypeError, ValueError):
            continue
    return False
