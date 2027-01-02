from types import SimpleNamespace
from unittest.mock import Mock

import pytest
import requests
from fastapi import HTTPException
from sqlalchemy import create_engine
from sqlalchemy.orm import Session
from sqlalchemy.pool import QueuePool

import app.api.auctions as routes
from app.db.models import Base, BuyWanderLogin, User
from app.db.schemas import AuctionSearchParams
from app.services.auth_service import BuyWanderCredentialDecryptError


def upstream_error(status):
    response = requests.Response()
    response.status_code = status
    return requests.HTTPError(response=response)


def setup_search(monkeypatch, outcomes):
    old_session = object()
    login = SimpleNamespace(customer_id="customer-1")
    fetch = Mock(side_effect=outcomes)
    refresh = Mock(return_value=object())
    monkeypatch.setattr(routes, "_get_bw_session", lambda *_args: (old_session, login))
    monkeypatch.setattr(routes, "_get_bw_login", lambda *_args: login)
    monkeypatch.setattr(routes, "fetch_active_auctions", fetch)
    monkeypatch.setattr(routes, "reauth_bw_login", refresh)
    return old_session, login, fetch, refresh


def search():
    return routes.search_auctions(
        AuctionSearchParams(login_id="login-1", watching=True),
        user=SimpleNamespace(id="user-1"),
        db=Mock(),
    )


def test_watched_search_refreshes_expired_session_and_retries_once(monkeypatch):
    expected = {"items": [{"id": "watched-1"}], "hasNextPage": False}
    old_session, login, fetch, refresh = setup_search(
        monkeypatch, [upstream_error(401), expected]
    )

    assert search() == expected
    assert refresh.call_count == 1
    assert refresh.call_args.args[0] is login
    assert fetch.call_count == 2
    assert fetch.call_args_list[0].args[0] is old_session
    assert fetch.call_args_list[1].args[0] is refresh.return_value
    assert fetch.call_args_list[0].kwargs == fetch.call_args_list[1].kwargs
    assert fetch.call_args.kwargs["watching"] is True


@pytest.mark.parametrize(
    ("query", "is_fallback", "buy_now", "page", "refresh_first", "expect_empty"),
    [
        ("ddr", True, False, 1, False, True),
        ("ddr", True, False, 2, True, True),
        ("ddr", True, True, 1, False, True),
        ("ddr", False, False, 1, False, False),
        ("   ", True, False, 1, False, False),
    ],
)
def test_browse_search_hides_only_fallback_pages_for_typed_queries(
    monkeypatch, query, is_fallback, buy_now, page, refresh_first, expect_empty
):
    upstream = {
        "items": [{"id": "listing-1"}],
        "totalCount": 97,
        "cursor": {"auctions": [123, "listing-1"]},
        "hasNextPage": True,
        "isFallback": is_fallback,
    }
    outcomes = [upstream_error(401), upstream] if refresh_first else [upstream]
    _, _, fetch, _ = setup_search(monkeypatch, outcomes)

    result = routes.search_auctions(
        AuctionSearchParams(
            login_id="login-1", search=query, buy_now=buy_now, page=page
        ),
        user=SimpleNamespace(id="user-1"),
        db=Mock(),
    )

    assert fetch.call_args.kwargs["search"] == query.strip()
    if expect_empty:
        assert result == {
            "items": [],
            "totalCount": 0,
            "cursor": None,
            "hasNextPage": False,
            "isFallback": True,
        }
    else:
        assert result == upstream


@pytest.mark.parametrize("status", [400, 403, 500])
def test_search_does_not_refresh_for_other_upstream_errors(monkeypatch, status):
    _, _, fetch, refresh = setup_search(monkeypatch, [upstream_error(status)])

    with pytest.raises(HTTPException) as error:
        search()

    assert error.value.status_code == 502
    refresh.assert_not_called()
    assert fetch.call_count == 1


def test_search_does_not_loop_if_refreshed_session_is_rejected(monkeypatch):
    _, _, fetch, refresh = setup_search(
        monkeypatch, [upstream_error(401), upstream_error(401)]
    )

    with pytest.raises(HTTPException) as error:
        search()

    assert error.value.status_code == 502
    assert refresh.call_count == 1
    assert fetch.call_count == 2


def test_search_reports_when_stored_credentials_need_updating(monkeypatch):
    _, _, _, refresh = setup_search(monkeypatch, [upstream_error(401)])
    refresh.side_effect = BuyWanderCredentialDecryptError(
        "Update this login's password to continue."
    )

    with pytest.raises(HTTPException) as error:
        search()

    assert error.value.status_code == 409
    assert "Update this login's password" in error.value.detail


@pytest.mark.parametrize("route", ["detail", "search", "locations"])
def test_catalog_requests_release_db_connection_before_calling_buywander(
    monkeypatch, route
):
    engine = create_engine(
        "sqlite://", poolclass=QueuePool, pool_size=1, max_overflow=0
    )
    try:
        Base.metadata.create_all(engine)
        with Session(engine) as db:
            db.add(
                User(id="user-1", email="user@example.invalid", password_hash="unused")
            )
            db.add(
                BuyWanderLogin(
                    id="login-1",
                    user_id="user-1",
                    bw_email="bw@example.invalid",
                    encrypted_password="unused",
                    customer_id="customer-1",
                )
            )
            db.commit()

        def upstream(*_args, **kwargs):
            assert engine.pool.checkedout() == 0
            if route == "search":
                assert kwargs["customer_id"] == "customer-1"
            with Session(engine) as db:
                assert db.get(User, "user-1") is not None
            return {"items": []}

        monkeypatch.setattr(routes, "get_auction", upstream)
        monkeypatch.setattr(routes, "fetch_active_auctions", upstream)
        monkeypatch.setattr(routes, "fetch_store_locations", upstream)
        with Session(engine) as db:
            user = db.get(User, "user-1")
            assert engine.pool.checkedout() == 1
            if route == "detail":
                result = routes.auction_detail("auction-1", "login-1", user, db)
            elif route == "search":
                result = routes.search_auctions(
                    AuctionSearchParams(login_id="login-1"), user, db
                )
            else:
                result = routes.list_locations("login-1", user, db)
            assert result == {"items": []}
    finally:
        engine.dispose()
