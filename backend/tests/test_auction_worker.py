from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import Mock

import pytest
from requests import HTTPError, ReadTimeout, Response
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

from app.services.auction_worker import AuctionWorker
import app.services.auction_worker as auction_worker
from app.api.logins import update_login
from app.db.models import Base, BuyWanderLogin, Snipe, SnipeStatus, User
from app.db.schemas import BWLoginUpdate
from app.services import snipe_service
from app.services.worker_pool import WorkerPool


def test_notify_if_bid_limit_exceeded_sends_once():
    notifications = []
    updates = []
    logs = []
    worker = AuctionWorker(
        snipe_id="snipe-1",
        login_id="login-1",
        user_id="user-1",
        bw_session=SimpleNamespace(),
        customer_id="customer-1",
        handle="auction-handle",
        bid_amount=25.0,
        snipe_seconds=5,
        notification_fn=lambda **kwargs: notifications.append(kwargs),
    )
    worker._update_snipe = lambda **fields: updates.append(fields)
    worker._log_event = lambda message, event_type="info", auction_id=None: logs.append(
        (message, event_type, auction_id)
    )

    worker._notify_if_bid_limit_exceeded("Auction title", 31.0, is_me=False)
    worker._notify_if_bid_limit_exceeded("Auction title", 35.0, is_me=False)

    assert updates == [{"max_bid_exceeded_notified": True}]
    assert len(notifications) == 1
    assert notifications[0]["event_type"] == "max_bid_exceeded"
    assert notifications[0]["title"] == "Auction title"
    assert notifications[0]["bid_amount"] == 25.0
    assert notifications[0]["current_bid"] == 31.0
    assert logs
    assert "exceeded your snipe max" in logs[0][0]


def test_notify_if_bid_limit_exceeded_skips_when_user_is_winning():
    notifications = []
    updates = []
    worker = AuctionWorker(
        snipe_id="snipe-1",
        login_id="login-1",
        user_id="user-1",
        bw_session=SimpleNamespace(),
        customer_id="customer-1",
        handle="auction-handle",
        bid_amount=25.0,
        snipe_seconds=5,
        notification_fn=lambda **kwargs: notifications.append(kwargs),
    )
    worker._update_snipe = lambda **fields: updates.append(fields)
    worker._log_event = lambda *_args, **_kwargs: None

    worker._notify_if_bid_limit_exceeded("Auction title", 31.0, is_me=True)

    assert notifications == []
    assert updates == []
    assert worker.max_bid_exceeded_notified is False


def test_confirm_bid_submission_from_follow_up_when_customer_is_winning(monkeypatch):
    emitted = []
    worker = AuctionWorker(
        snipe_id="snipe-1",
        login_id="login-1",
        user_id="user-1",
        bw_session=SimpleNamespace(),
        customer_id="customer-1",
        handle="auction-handle",
        bid_amount=25.0,
        snipe_seconds=5,
    )
    worker._emit_snipe_fired = lambda title, log_message, **_: emitted.append(
        (title, log_message)
    )

    monkeypatch.setattr(
        auction_worker,
        "_with_retry",
        lambda fn: fn(),
    )
    monkeypatch.setattr(
        auction_worker,
        "get_auction",
        lambda _session, _auction_uuid: {
            "winningBid": {"customerId": "customer-1"},
            "customerMaxBid": 25.0,
        },
    )

    assert (
        worker._confirm_bid_submission_from_follow_up(
            "auction-1",
            "Auction title",
            "already highest bidder",
        )
        is True
    )
    assert emitted


def test_confirm_bid_submission_from_follow_up_uses_customer_max_bid(monkeypatch):
    emitted = []
    worker = AuctionWorker(
        snipe_id="snipe-1",
        login_id="login-1",
        user_id="user-1",
        bw_session=SimpleNamespace(),
        customer_id="customer-1",
        handle="auction-handle",
        bid_amount=25.0,
        snipe_seconds=5,
    )
    worker._emit_snipe_fired = lambda title, log_message, **_: emitted.append(
        (title, log_message)
    )

    monkeypatch.setattr(
        auction_worker,
        "_with_retry",
        lambda fn: fn(),
    )
    monkeypatch.setattr(
        auction_worker,
        "get_auction",
        lambda _session, _auction_uuid: {
            "winningBid": {"customerId": "other-customer"},
            "customerMaxBid": 25.0,
        },
    )

    assert (
        worker._confirm_bid_submission_from_follow_up(
            "auction-1",
            "Auction title",
            "stale conflict",
        )
        is True
    )
    assert emitted


@pytest.fixture
def stored_snipe(monkeypatch):
    engine = create_engine("sqlite://")
    Base.metadata.create_all(engine)
    sessions = sessionmaker(bind=engine)
    with sessions.begin() as db:
        db.add(User(id="u", email="audit@example.invalid", password_hash="unused"))
        db.add(
            BuyWanderLogin(
                id="l",
                user_id="u",
                bw_email="audit@example.invalid",
                encrypted_password="unused",
            )
        )
        db.add(
            Snipe(
                id="s",
                login_id="l",
                url="https://www.buywander.com/auctions/test",
                handle="test",
                bid_amount=25,
                status=SnipeStatus.WATCHING,
            )
        )
    pool = WorkerPool()
    monkeypatch.setattr(auction_worker, "SessionLocal", sessions)
    monkeypatch.setattr(snipe_service, "pool", pool)
    monkeypatch.setattr("app.api.logins.pool", pool)
    worker = AuctionWorker("s", "l", "u", Mock(), "customer-1", "test", 25, 5)
    monkeypatch.setattr(worker._stop_event, "wait", Mock())
    yield sessions, pool, worker
    engine.dispose()


def ends_in(seconds=3):
    return {
        "id": "auction-1",
        "item": {"title": "Sample"},
        "endDate": (
            datetime.now(timezone.utc) + timedelta(seconds=seconds)
        ).isoformat(),
    }


@pytest.mark.parametrize("action", ["cancel", "disable"])
def test_control_action_while_polling_prevents_bid(stored_snipe, monkeypatch, action):
    sessions, pool, worker = stored_snipe
    monkeypatch.setattr(worker, "start", Mock())
    pool.spawn("s", worker)
    bid = Mock()
    calls = 0

    def fetch(*_):
        nonlocal calls
        calls += 1
        if calls == 2:
            with sessions() as db:
                if action == "cancel":
                    assert snipe_service.delete_snipe(db, "u", "s")
                else:
                    assert not update_login(
                        "l", BWLoginUpdate(is_active=False), db.get(User, "u"), db
                    ).is_active
        return ends_in()

    monkeypatch.setattr(auction_worker, "get_auction", fetch)
    monkeypatch.setattr(auction_worker, "place_bid", bid)
    worker.run()

    bid.assert_not_called()
    assert pool.get("s") is None
    if action == "cancel":
        worker._emit_snipe_fired("Sample", "late bid report")
        with sessions() as db:
            assert db.get(Snipe, "s").status == SnipeStatus.DELETED


def test_bid_gate_checks_persisted_account_status(stored_snipe, monkeypatch):
    sessions, _, worker = stored_snipe
    with sessions.begin() as db:
        db.get(BuyWanderLogin, "l").is_active = False
    bid = Mock()
    monkeypatch.setattr(auction_worker, "place_bid", bid)
    assert worker._submit_if_active("auction-1", 25) is None
    bid.assert_not_called()


@pytest.mark.parametrize("accepted", [False, True])
def test_timeout_rechecks_and_does_not_resubmit(stored_snipe, monkeypatch, accepted):
    sessions, _, worker = stored_snipe
    bid = Mock(side_effect=ReadTimeout("test timeout"))
    follow_up = ends_in()
    follow_up["winningBid"] = {"customerId": "customer-1", "amount": 4}
    if accepted:
        follow_up["customerMaxBid"] = 25
    monkeypatch.setattr(auction_worker, "place_bid", bid)
    monkeypatch.setattr(auction_worker, "get_auction", Mock(return_value=follow_up))

    assert worker._fire_bid("auction-1", "Sample", 25) is accepted
    bid.assert_called_once()
    with sessions() as db:
        record = db.get(Snipe, "s")
        if accepted:
            assert record.status == SnipeStatus.SNIPED
            assert record.bid_placed
        else:
            assert record.status == SnipeStatus.ERROR
            assert "outcome unknown" in record.error_msg


@pytest.mark.parametrize("cancel_during_refresh", [False, True])
def test_reauth_retry_still_requires_active_snipe(
    stored_snipe, monkeypatch, cancel_during_refresh
):
    sessions, _, worker = stored_snipe
    rejected = Response()
    rejected.status_code = 401
    bid = Mock(side_effect=[HTTPError(response=rejected), {}])

    def refresh():
        if cancel_during_refresh:
            worker.stop()
        return True

    monkeypatch.setattr(auction_worker, "place_bid", bid)
    monkeypatch.setattr(worker, "_reauthenticate", refresh)
    assert worker._fire_bid("auction-1", "Sample", 25) is not cancel_during_refresh
    assert bid.call_count == (1 if cancel_during_refresh else 2)
    with sessions() as db:
        assert db.get(Snipe, "s").bid_placed is not cancel_during_refresh


def test_resuming_a_submitted_snipe_tracks_outcome_without_bidding(
    stored_snipe, monkeypatch
):
    sessions, pool, _ = stored_snipe
    with sessions.begin() as db:
        snipe = db.get(Snipe, "s")
        snipe.status = SnipeStatus.SNIPED
        snipe.bid_placed = True
    monkeypatch.setattr(pool, "spawn", Mock())
    monkeypatch.setattr(snipe_service, "_get_bw_session", Mock())
    with sessions() as db:
        snipe_service.restart_active_snipes(db)
    worker = pool.spawn.call_args.args[1]
    monkeypatch.setattr(worker._stop_event, "wait", Mock())
    monkeypatch.setattr(worker, "notification_fn", Mock())
    finished = {**ends_in(-1), "winningBid": {"customerId": "other", "amount": 27}}
    monkeypatch.setattr(
        auction_worker,
        "get_auction",
        Mock(side_effect=[ends_in(), ends_in(), finished]),
    )
    bid = Mock()
    monkeypatch.setattr(auction_worker, "place_bid", bid)
    worker.run()

    bid.assert_not_called()
    with sessions() as db:
        assert db.get(Snipe, "s").status == SnipeStatus.LOST
