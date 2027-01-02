"""
backend/app/api/auctions.py — Browse and detail auction endpoints.

These proxy through to the BuyWander API using a specific login's session.
"""

import logging
import time
import requests
from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy.orm import Session

from ..db.database import get_db
from ..db.models import User, BuyWanderLogin, KeywordDigestState
from ..db.schemas import AuctionSearchParams, KeywordMatchResponse
from ..dependencies import get_current_user
from ..services.auth_service import BuyWanderCredentialDecryptError, reauth_bw_login
from ..services.buywander_api import (
    create_bw_session,
    fetch_active_auctions,
    get_auction,
    fetch_store_locations,
)

log = logging.getLogger(__name__)

router = APIRouter(prefix="/auctions", tags=["auctions"])


def _get_bw_login(db: Session, user: User, login_id: str) -> BuyWanderLogin:
    login = (
        db.query(BuyWanderLogin)
        .filter(
            BuyWanderLogin.id == login_id,
            BuyWanderLogin.user_id == user.id,
            BuyWanderLogin.is_active,
        )
        .first()
    )
    if not login:
        raise HTTPException(status_code=404, detail="BuyWander login not found.")
    return login


def _get_bw_session(db: Session, user: User, login_id: str):
    """Authorize the account, then release the database before BuyWander I/O."""
    login = _get_bw_login(db, user, login_id)
    # These read-only routes do not need the auth transaction while waiting upstream.
    db.close()
    return create_bw_session(login.encrypted_cookies), login


@router.post("/search")
def search_auctions(
    params: AuctionSearchParams,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    bw_session, login = _get_bw_session(db, user, params.login_id)
    search = params.search.strip()

    def fetch(customer_id: str | None):
        result = fetch_active_auctions(
            bw_session,
            page=params.page,
            page_size=params.page_size,
            search_after=params.search_after,
            search_id=params.search_id,
            cursor=params.cursor,
            sort_by=params.sort_by,
            search=search,
            conditions=params.conditions or None,
            categories=params.categories or None,
            auction_filter=params.auction_filter,
            watching=params.watching,
            buy_now=params.buy_now,
            customer_id=customer_id or "",
            store_location_ids=params.store_location_ids or None,
            min_retail_price=params.min_retail_price,
            max_retail_price=params.max_retail_price,
        )
        if search and result.get("isFallback") is True:
            return {
                "items": [],
                "totalCount": 0,
                "cursor": None,
                "hasNextPage": False,
                "isFallback": True,
            }
        return result

    try:
        try:
            return fetch(login.customer_id)
        except requests.HTTPError as ex:
            if ex.response is None or ex.response.status_code != 401:
                raise
            login = _get_bw_login(db, user, params.login_id)
            customer_id = login.customer_id
            bw_session = reauth_bw_login(login, db)
            db.close()
            return fetch(customer_id)
    except HTTPException:
        raise
    except BuyWanderCredentialDecryptError as ex:
        raise HTTPException(status_code=409, detail=str(ex))
    except Exception as ex:
        log.warning("BuyWander search error: %s", ex)
        raise HTTPException(
            status_code=502, detail="Failed to fetch auctions from BuyWander."
        )


@router.get("/keyword-matches", response_model=list[KeywordMatchResponse])
def keyword_matches(
    user: User = Depends(get_current_user), db: Session = Depends(get_db)
):
    state = db.get(KeywordDigestState, user.id)
    if state is None or not state.matches:
        return []
    active_logins = {
        row.id
        for row in db.query(BuyWanderLogin.id)
        .filter(BuyWanderLogin.user_id == user.id, BuyWanderLogin.is_active)
        .all()
    }
    now = time.time()
    return [
        match
        for match in state.matches
        if match["login_id"] in active_logins
        and (match["ends_at"] is None or match["ends_at"] > now)
    ]


@router.get("/{auction_id}")
def auction_detail(
    auction_id: str,
    login_id: str = Query(...),
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    bw_session, _ = _get_bw_session(db, user, login_id)
    try:
        return get_auction(bw_session, auction_id)
    except ValueError as ex:
        raise HTTPException(status_code=404, detail=str(ex))
    except Exception as ex:
        log.warning("BuyWander auction detail error (id=%s): %s", auction_id, ex)
        raise HTTPException(
            status_code=502, detail="Failed to fetch auction detail from BuyWander."
        )


@router.get("/locations/list")
def list_locations(
    login_id: str = Query(...),
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    bw_session, _ = _get_bw_session(db, user, login_id)
    try:
        return fetch_store_locations(bw_session)
    except Exception as ex:
        log.warning("BuyWander locations error: %s", ex)
        raise HTTPException(
            status_code=502, detail="Failed to fetch store locations from BuyWander."
        )
