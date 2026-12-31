import json
from datetime import datetime, timezone
from types import SimpleNamespace
from unittest.mock import Mock

import pytest
from requests import HTTPError, Response
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

import app.services.keyword_watcher as watcher
from app.api import auctions as routes
from app.db.models import Base, BuyWanderLogin, KeywordDigestState, User, UserConfig
from app.services import keyword_digest_email

original_notify_keyword_digest = watcher.notification_service.notify_keyword_digest
START = 1_800_000_000


def listing(auction_id, timestamp=START + 10, title="Camera"):
    return {
        "id": auction_id,
        "item": {"title": title},
        "winningBid": {"amount": 3},
        "startDate": datetime.fromtimestamp(timestamp, timezone.utc).isoformat(),
    }


@pytest.fixture
def scan(monkeypatch, tmp_path):
    url = f"sqlite:///{tmp_path / 'digest.db'}"
    engine = create_engine(url)
    Base.metadata.create_all(engine)
    sessions = sessionmaker(bind=engine)
    config = {
        "notifications": {"keyword_watches": ["camera"], "smtp": {"enabled": True}}
    }
    with sessions.begin() as db:
        db.add(User(id="user-1", email="user@example.invalid", password_hash="unused"))
    with sessions.begin() as db:
        db.add(
            BuyWanderLogin(
                id="login-1",
                user_id="user-1",
                bw_email="bw@example.invalid",
                encrypted_password="unused",
                is_active=True,
            )
        )
        db.add(UserConfig(user_id="user-1", config_json=json.dumps(config)))
    clock = Mock(return_value=START)
    session = Mock()
    notify = Mock()
    monkeypatch.setattr(watcher, "SessionLocal", sessions)
    monkeypatch.setattr(watcher, "time", SimpleNamespace(time=clock))
    monkeypatch.setattr(watcher, "create_bw_session", lambda _cookies: session)
    search = Mock(return_value={"items": [listing("auction-1")]})
    monkeypatch.setattr(watcher, "fetch_active_auctions", search)
    monkeypatch.setattr(watcher.notification_service, "notify_keyword_digest", notify)
    yield SimpleNamespace(
        notify=notify,
        config=config,
        lookup=search,
        session=session,
        sessions=sessions,
        url=url,
        clock=clock,
    )
    engine.dispose()


def update_config(scan):
    with scan.sessions.begin() as db:
        db.query(UserConfig).one().config_json = json.dumps(scan.config)


def start_digest(scan):
    watcher._scan_once()
    scan.notify.assert_not_called()
    scan.lookup.reset_mock()
    scan.clock.return_value += 600


def test_new_listings_are_batched_across_keywords_and_logins_and_persisted(
    scan, monkeypatch
):
    scan.config["notifications"]["keyword_watches"] = ["camera", "mirrorless"]
    update_config(scan)
    with scan.sessions.begin() as db:
        db.add(
            BuyWanderLogin(
                id="login-2",
                user_id="user-1",
                bw_email="other@example.invalid",
                encrypted_password="unused",
                is_active=True,
            )
        )
    start_digest(scan)
    old = listing("existing", START - 60)
    camera = listing("camera")
    lens = listing("lens", title="Camera Lens")
    scan.lookup.return_value = {"items": [old, camera, lens]}
    watcher._scan_once()
    scan.notify.assert_called_once_with(
        scan.config,
        "smtp",
        [
            (camera, {"camera", "mirrorless"}, "login-1"),
            (lens, {"camera", "mirrorless"}, "login-1"),
        ],
    )
    with scan.sessions() as db:
        assert set(db.get(KeywordDigestState, "user-1").delivered["smtp"]) == {
            "camera",
            "lens",
        }
        assert {
            match["auction_id"]
            for match in db.get(KeywordDigestState, "user-1").matches
        } == {"existing", "camera", "lens"}

    # Fresh DB engine against the same persisted database.
    restarted = create_engine(scan.url)
    monkeypatch.setattr(watcher, "SessionLocal", sessionmaker(bind=restarted))
    try:
        watcher._scan_once()
        scan.notify.assert_called_once()
    finally:
        restarted.dispose()


def test_keyword_scan_skips_fallback_and_follows_cursor_after_refresh(
    scan, monkeypatch
):
    start_digest(scan)
    response = Response()
    response.status_code = 401
    renewed = Mock()
    login_ids = []

    def renew(login, _db):
        login_ids.append(login.id)
        return renewed

    refresh = Mock(side_effect=renew)
    monkeypatch.setattr(watcher, "reauth_bw_login", refresh)
    ribbon = listing(
        "ribbon", title="RRKTP 12Pcs Glitter Star Dots Brown Velvet Ribbon Bows"
    )
    cursor = {"auctions": [1, "auction-1"]}
    first = listing("first")
    second = listing("second")
    scan.lookup.side_effect = [
        {"isFallback": True, "items": [ribbon], "cursor": cursor},
        HTTPError(response=response),
        {"items": [first], "cursor": cursor},
        {"items": [second]},
    ]
    watcher._scan_once()
    scan.notify.assert_not_called()
    with scan.sessions() as db:
        assert db.get(KeywordDigestState, "user-1").matches == []
    watcher._scan_once()

    refresh.assert_called_once()
    assert login_ids == ["login-1"]
    assert [call.args[0] for call in scan.lookup.call_args_list] == [
        scan.session,
        scan.session,
        renewed,
        renewed,
    ]
    assert scan.lookup.call_args.kwargs["cursor"] == cursor
    scan.notify.assert_called_once_with(
        scan.config,
        "smtp",
        [(first, {"camera"}, "login-1"), (second, {"camera"}, "login-1")],
    )


def test_dashboard_reads_current_users_live_matches_without_email(scan, monkeypatch):
    scan.config["notifications"]["smtp"]["enabled"] = False
    update_config(scan)
    monkeypatch.setattr(routes, "time", SimpleNamespace(time=scan.clock))
    old = listing("existing", START - 30)
    old["endDate"] = datetime.fromtimestamp(START + 60, timezone.utc).isoformat()
    scan.lookup.return_value = {"items": [old]}

    watcher._scan_once()

    with scan.sessions() as db:
        user = db.get(User, "user-1")
        assert routes.keyword_matches(user=user, db=db) == [
            {
                "auction_id": "existing",
                "login_id": "login-1",
                "title": "Camera",
                "keywords": ["camera"],
                "ends_at": START + 60,
            }
        ]
        assert routes.keyword_matches(user=SimpleNamespace(id="other"), db=db) == []
        scan.clock.return_value += 60
        assert routes.keyword_matches(user=user, db=db) == []
    scan.notify.assert_not_called()
    scan.lookup.assert_called_once()


def test_keyword_scan_retries_only_the_channel_that_failed(scan):
    scan.config["notifications"]["telegram"] = {"enabled": True}
    update_config(scan)
    start_digest(scan)
    scan.notify.side_effect = [RuntimeError("provider rejected"), None, None]
    watcher._scan_once()
    watcher._scan_once()
    watcher._scan_once()
    assert [call.args[1] for call in scan.notify.call_args_list] == [
        "telegram",
        "smtp",
        "telegram",
    ]


def test_keyword_scan_does_not_retry_an_unconfirmed_delivery(scan):
    start_digest(scan)
    scan.notify.side_effect = (
        watcher.notification_service.NotificationDeliveryUnconfirmed(
            "Timed out after sending"
        )
    )

    watcher._scan_once()
    watcher._scan_once()

    scan.notify.assert_called_once()


def test_keyword_watcher_can_stop_and_join():
    thread = watcher.KeywordWatcher()
    assert thread.interval == 600
    thread.start()
    thread.stop()
    thread.join(timeout=1)
    assert not thread.is_alive()


def test_keyword_scan_sends_one_email_with_all_new_matches(scan, monkeypatch):
    notifications = watcher.notification_service
    monkeypatch.setattr(
        keyword_digest_email, "PUBLIC_APP_URL", "https://sniper.example.invalid"
    )
    monkeypatch.setattr(
        notifications,
        "notify_keyword_digest",
        original_notify_keyword_digest,
    )
    scan.config["notifications"]["smtp"].update(
        host="relay.example.invalid",
        port=25,
        use_tls=False,
        from_addr="alerts@example.invalid",
        to_addr="user@example.invalid",
    )
    update_config(scan)
    start_digest(scan)
    camera = listing("auction-1", title="Camera & <Lens>")
    camera["item"]["images"] = [
        {"url": "https://images.example.invalid/camera.jpg?width=200&size=small"}
    ]
    lens = listing("auction-2", title="Camera Lens")
    lens["item"]["imageUrl"] = "javascript:bad()"
    scan.lookup.return_value = {"items": [camera, lens]}
    smtp = Mock()
    smtp.__enter__ = Mock(return_value=smtp)
    smtp.__exit__ = Mock(return_value=False)
    connect = Mock(return_value=smtp)
    monkeypatch.setattr(notifications.smtplib, "SMTP", connect)
    watcher._scan_once()
    watcher._scan_once()

    connect.assert_called_once_with("relay.example.invalid", 25, timeout=15)
    smtp.starttls.assert_not_called()
    smtp.send_message.assert_called_once()
    message = smtp.send_message.call_args.args[0]
    assert message["Subject"] == "Keyword digest: 2 new auctions"
    plain = message.get_body(("plain",)).get_content()
    html = message.get_body(("html",)).get_content()
    assert "Camera Lens" in plain
    assert (
        "https://sniper.example.invalid/browse?open=auction-1&login_id=login-1" in plain
    )
    assert "open=auction-2&login_id=login-1" in plain
    assert "buywander.com" not in plain
    assert (
        'href="https://sniper.example.invalid/browse?open=auction-1&amp;login_id=login-1"'
        in html
    )
    assert (
        'src="https://images.example.invalid/camera.jpg?width=200&amp;size=small"'
        in html
    )
    assert "Camera &amp; &lt;Lens&gt;" in html
    assert "No photo available" in html
    assert "javascript:" not in html
