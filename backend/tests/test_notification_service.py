import smtplib
from unittest.mock import MagicMock, Mock

import pytest
from requests import HTTPError, Response

from app.services import keyword_digest_email, notification_service as notifications


def test_keyword_provider_rejection_is_reported_without_token(monkeypatch):
    response = Response()
    response.status_code = 400
    response.url = "https://api.telegram.org/botfake-token/sendMessage"
    post = Mock(return_value=response)
    monkeypatch.setattr(notifications.requests, "post", post)

    with pytest.raises(
        RuntimeError, match=r"^Notification provider returned HTTP 400$"
    ) as exc:
        notifications.send_test(
            "telegram", {"bot_token": "fake-token", "chat_id": "123"}, "Test", "Camera"
        )
    assert exc.value.__suppress_context__
    assert isinstance(exc.value.__context__, HTTPError)
    assert "parse_mode" not in post.call_args.kwargs["json"]


def test_smtp_missing_recipient_is_not_reported_as_delivered():
    with pytest.raises(ValueError, match="recipient"):
        notifications.send_test(
            "smtp", {"from_addr": "audit@example.invalid"}, "Test", "Camera"
        )


def test_smtp_quit_failure_after_acceptance_does_not_trigger_retry(monkeypatch):
    smtp = MagicMock()
    smtp.__exit__.side_effect = smtplib.SMTPServerDisconnected("QUIT failed")
    monkeypatch.setattr(notifications.smtplib, "SMTP", Mock(return_value=smtp))

    notifications.send_test(
        "smtp",
        {
            "from_addr": "from@example.invalid",
            "to_addr": "to@example.invalid",
            "use_tls": False,
        },
        "Test",
        "Camera",
    )

    smtp.__enter__.return_value.send_message.assert_called_once()


def test_keyword_digest_uses_only_an_unambiguous_web_origin(monkeypatch):
    monkeypatch.setattr(keyword_digest_email, "PUBLIC_APP_URL", "")
    monkeypatch.setattr(
        keyword_digest_email,
        "CORS_ORIGINS",
        ["http://localhost:3000", "https://sniper.example.invalid/"],
    )
    origin = keyword_digest_email.public_app_origin()
    assert origin == "https://sniper.example.invalid"
    assert keyword_digest_email.browse_listing_url(origin, "auction/&x=", "login?") == (
        "https://sniper.example.invalid/browse?open=auction%2F%26x%3D&login_id=login%3F"
    )
    monkeypatch.setattr(
        keyword_digest_email,
        "CORS_ORIGINS",
        ["https://one.invalid", "https://two.invalid"],
    )
    assert keyword_digest_email.public_app_origin() is None
    monkeypatch.setattr(
        keyword_digest_email,
        "PUBLIC_APP_URL",
        "https://user:password@sniper.example.invalid",
    )
    assert keyword_digest_email.public_app_origin() is None
