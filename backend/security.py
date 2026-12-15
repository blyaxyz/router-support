from __future__ import annotations

import hashlib
import hmac
import secrets


def new_device_token() -> str:
    return secrets.token_urlsafe(32)


def token_digest(token: str, pepper: str) -> str:
    return hmac.new(pepper.encode(), token.encode(), hashlib.sha256).hexdigest()


def tokens_match(token: str, expected_digest: str, pepper: str) -> bool:
    return hmac.compare_digest(token_digest(token, pepper), expected_digest)


def secrets_match(supplied: str, expected: str) -> bool:
    """Constant-time compare that tolerates arbitrary attacker-controlled input.

    hmac.compare_digest() raises TypeError on str arguments containing
    non-ASCII characters. Request headers, cookies and JSON bodies are all
    attacker controlled, so an unvalidated "Authorization: Bearer <latin1>"
    would otherwise turn into an unhandled 500 on every protected endpoint.
    """
    try:
        supplied_bytes = supplied.encode("utf-8", "surrogatepass")
        expected_bytes = expected.encode("utf-8", "surrogatepass")
    except (TypeError, UnicodeEncodeError):
        return False
    return hmac.compare_digest(supplied_bytes, expected_bytes)

