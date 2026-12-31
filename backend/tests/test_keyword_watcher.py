import json
from collections import defaultdict
from concurrent.futures import Future
from types import SimpleNamespace
from unittest.mock import Mock

import pytest
from requests import HTTPError, Response

import app.services.keyword_watcher as watcher

original_notify_keyword_match = watcher.notification_service.notify_keyword_match


def resolved(result):
    future = Future()
    future.set_result(result)
    return future


@pytest.fixture
def scan(monkeypatch):
    login = SimpleNamespace(user_id="user-1", encrypted_cookies="cookies")
    config = {
        "notifications": {"keyword_watches": ["camera"], "smtp": {"enabled": True}}
    }
    query = Mock()
    query.join.return_value = query
    query.filter.return_value = query
    query.all.return_value = [(login, SimpleNamespace(config_json=json.dumps(config)))]
    db = SimpleNamespace(query=lambda *_args: query, close=Mock())
    notify = Mock(return_value=[resolved(True)])
    session = Mock()
    monkeypatch.setattr(watcher, "SessionLocal", lambda: db)
    monkeypatch.setattr(watcher, "create_bw_session", lambda _cookies: session)
    monkeypatch.setattr(watcher, "_seen", defaultdict(dict))
    monkeypatch.setattr(watcher, "_pending", set())
    search = Mock(
        return_value={
            "items": [
                {
                    "id": "auction-1",
                    "item": {"title": "Camera", "handle": None},
                    "winningBid": {"amount": 3},
                }
            ],
        },
    )
    monkeypatch.setattr(watcher, "fetch_active_auctions", search)
    monkeypatch.setattr(watcher.notification_service, "notify_keyword_match", notify)
    return SimpleNamespace(
        notify=notify, config=config, lookup=search, session=session, login=login, db=db
    )


def test_keyword_scan_consumes_normalized_search_items_and_deduplicates(scan):
    watcher._scan_once()
    watcher._scan_once()

    scan.notify.assert_called_once_with(
        scan.config,
        "camera",
        "Camera",
        3,
        "https://www.buywander.com/auctions?auctionId=auction-1",
    )
    assert scan.db.close.call_count == 2


def test_keyword_scan_skips_fallback_results_without_marking_them_seen(scan):
    scan.config["notifications"]["keyword_watches"] = ["ddr"]
    scan.db.query().all()[0][1].config_json = json.dumps(scan.config)
    ribbon = {
        "id": "ribbon",
        "item": {"title": "RRKTP 12Pcs Glitter Star Dots Brown Velvet Ribbon Bows"},
    }
    memory = {"id": "memory", "item": {"title": "32GB Memory Kit"}}
    scan.lookup.side_effect = [
        {"isFallback": True, "items": [ribbon, memory]},
        {"isFallback": False, "items": [memory]},
    ]

    watcher._scan_once()
    scan.notify.assert_not_called()

    watcher._scan_once()
    scan.notify.assert_called_once_with(
        scan.config,
        "ddr",
        "32GB Memory Kit",
        0,
        "https://www.buywander.com/auctions?auctionId=memory",
    )


def test_keyword_scan_refreshes_an_expired_session(scan, monkeypatch):
    response = Response()
    response.status_code = 401
    renewed = Mock()
    refresh = Mock(return_value=renewed)
    monkeypatch.setattr(watcher, "reauth_bw_login", refresh)
    scan.lookup.side_effect = [HTTPError(response=response), scan.lookup.return_value]
    watcher._scan_once()

    refresh.assert_called_once_with(scan.login, scan.db)
    assert [call.args[0] for call in scan.lookup.call_args_list] == [
        scan.session,
        renewed,
    ]
    scan.notify.assert_called_once()


def test_keyword_scan_retries_failed_delivery_but_not_in_flight_or_accepted(scan):
    pending = Future()
    scan.notify.side_effect = [[pending], [resolved(True)]]
    watcher._scan_once()
    watcher._scan_once()
    assert scan.notify.call_count == 1
    pending.set_result(False)
    watcher._scan_once()
    watcher._scan_once()
    assert scan.notify.call_count == 2


def test_keyword_watcher_can_stop_and_join():
    thread = watcher.KeywordWatcher()
    thread.start()
    thread.stop()
    thread.join(timeout=1)
    assert not thread.is_alive()


def test_keyword_scan_dispatches_a_matching_email_and_deduplicates(scan, monkeypatch):
    notifications = watcher.notification_service
    monkeypatch.setattr(
        notifications,
        "notify_keyword_match",
        original_notify_keyword_match,
    )
    scan.config["notifications"]["smtp"].update(
        host="relay.example.invalid",
        port=25,
        use_tls=False,
        from_addr="alerts@example.invalid",
        to_addr="user@example.invalid",
    )
    row = scan.db.query().all()[0][1]
    row.config_json = json.dumps(scan.config)
    smtp = Mock()
    smtp.__enter__ = Mock(return_value=smtp)
    smtp.__exit__ = Mock(return_value=False)
    connect = Mock(return_value=smtp)
    monkeypatch.setattr(notifications.smtplib, "SMTP", connect)
    executor = Mock()
    executor.submit.side_effect = lambda fn, *args: resolved(fn(*args))
    monkeypatch.setattr(notifications, "_pool", executor)

    watcher._scan_once()
    watcher._scan_once()

    connect.assert_called_once_with("relay.example.invalid", 25, timeout=15)
    smtp.starttls.assert_not_called()
    smtp.send_message.assert_called_once()
    message = smtp.send_message.call_args.args[0]
    assert message["Subject"] == "New auction: camera"
    assert "Camera" in message.get_payload()
