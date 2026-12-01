"""
Offline Backend Security & Protocol Verification Suite for Mission 20:
Zero-Write Mutual-HMAC Bridge Diagnostic (`POST /api/v2/control/bridge-diagnostic`).

Runs offline with mocked HTTP transport (never contacts production Apps Script,
Google Sheets, Render, or any external network). Compatible with both
`python3 -m unittest` and `pytest`.
"""

import asyncio
import json
import logging
import os
import socket
import sys
import unittest
import urllib.error
import urllib.request
from datetime import datetime, timedelta, timezone
from unittest import mock

# Ensure `backend/` is importable and lightweight test shims are installed when needed
_BACKEND_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
if _BACKEND_DIR not in sys.path:
    sys.path.insert(0, _BACKEND_DIR)

import tests  # noqa: F401,E402  # Installs mock FastAPI/jwt shims when running in stdlib-only environments

from app import apps_script_bridge as bridge_mod  # noqa: E402
from app.apps_script_bridge import (  # noqa: E402
    AppsScriptBridge,
    _AppsScriptEchoRedirectHandler,
    compute_deterministic_payload_hash,
)
from app.auth import get_current_user  # noqa: E402
from app.main import _BridgeDiagnosticNoStoreMiddleware  # noqa: E402
from app.routers import v2_erp  # noqa: E402


TEST_SHARED_SECRET = "KsDiagUnitTestSharedSecret2026!@#998877665544332211"
TEST_WEBAPP_URL = "https://script.google.com/macros/s/AKfycbTestDiagnosticDeployId/exec"
TEST_OWNER_USER = {
    "user_id": "USR-20261128-00001",
    "username": "kawad.owner",
    "role": "OWNER_ADMIN",
    "active": True,
}
TEST_NON_OWNER_USER = {
    "user_id": "USR-20261128-00009",
    "username": "accounts.clerk",
    "role": "ACCOUNTS",
    "active": True,
}


class _CaseInsensitiveHeaders:
    def __init__(self, raw=None):
        self._data = {}
        for k, v in (raw or {}).items():
            self._data[str(k).lower()] = str(v)

    def get(self, key, default=None):
        return self._data.get(str(key).lower(), default)


class _MockAsyncRequest:
    """Minimal async Request double matching FastAPI Request headers + await request.json()."""

    def __init__(self, *, headers=None, raw_body=b'{"confirm": true}', parsed_override=None):
        self.headers = _CaseInsensitiveHeaders(headers)
        self._raw_body = raw_body
        self._parsed_override = parsed_override

    async def json(self):
        if self._parsed_override is not None:
            return self._parsed_override
        return json.loads(self._raw_body.decode("utf-8"))


class _FakeHTTPResponse:
    def __init__(self, body_text: str, status: int = 200):
        self._body = body_text.encode("utf-8")
        self.status = status

    def getcode(self):
        return self.status

    def read(self):
        return self._body

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb):
        return False


def _sign_diag_response(
    *,
    status_val: str = "DIAGNOSTIC_OK",
    error_code=None,
    correlation_id: str,
    nonce: str,
    challenge: str,
    responder_timestamp: str = None,
    request_hmac_verified: bool = True,
    replay_cache_status: str = "RECORDED_660S",
    secret: str = TEST_SHARED_SECRET,
    action: str = "BRIDGE_DIAGNOSTIC_PONG",
    contract_version: str = "2.0",
    http_status: int = 200,
    temporary_cache_mutation: bool = True,
):
    ts = responder_timestamp or datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%fZ")
    error_token = "NONE" if error_code is None else str(error_code)
    canonical = "|".join([
        action,
        contract_version,
        status_val,
        error_token,
        correlation_id,
        nonce,
        challenge,
        ts,
        "true" if request_hmac_verified else "false",
        replay_cache_status,
    ])
    sig = AppsScriptBridge.sign_envelope(canonical, secret)
    return {
        "status": status_val,
        "action": action,
        "contract_version": contract_version,
        "http_status": http_status,
        "error_code": error_code,
        "correlation_id": correlation_id,
        "nonce": nonce,
        "challenge": challenge,
        "responder_timestamp": ts,
        "request_hmac_verified": request_hmac_verified,
        "replay_cache_status": replay_cache_status,
        "zero_business_data_writes": True,
        "zero_durable_database_writes": True,
        "temporary_cache_mutation": temporary_cache_mutation,
        "response_signature": sig,
    }


def _response_body_dict(resp):
    if hasattr(resp, "body") and isinstance(resp.body, (bytes, bytearray)):
        return json.loads(resp.body.decode("utf-8"))
    return resp.content


def _response_headers_lower(resp):
    headers = getattr(resp, "headers", None) or {}
    return {str(k).lower(): str(v) for k, v in headers.items()}


def _valid_headers(extra=None):
    base = {
        "Content-Type": "application/json",
        "X-KS-Diagnostic-Intent": "bridge-hmac-ping",
    }
    if extra:
        base.update(extra)
    return base


def _run_asgi_middleware(path: str, status_code: int, initial_headers=None):
    """Run `_BridgeDiagnosticNoStoreMiddleware` as a real ASGI app and return captured headers."""
    captured = {}

    async def inner_app(scope, receive, send):
        await send({
            "type": "http.response.start",
            "status": status_code,
            "headers": list(initial_headers or [(b"content-type", b"application/json")]),
        })
        await send({
            "type": "http.response.body",
            "body": b"{}",
        })

    mw = _BridgeDiagnosticNoStoreMiddleware(inner_app)

    async def receive():
        return {"type": "http.request", "body": b"", "more_body": False}

    async def send(message):
        if message.get("type") == "http.response.start":
            captured["status"] = message["status"]
            captured["headers"] = {
                k.decode("latin1").lower(): v.decode("latin1")
                for k, v in message.get("headers", [])
            }

    scope = {"type": "http", "method": "POST", "path": path, "headers": []}
    asyncio.run(mw(scope, receive, send))
    return captured


class TestBridgeDiagnosticBackend(unittest.TestCase):
    def setUp(self):
        v2_erp._DIAGNOSTIC_ATTEMPTS.clear()
        self._bridge_patches = [
            mock.patch.object(bridge_mod, "SALES_APPS_SCRIPT_ENABLED", True),
            mock.patch.object(bridge_mod, "SALES_APPS_SCRIPT_WEBAPP_URL", TEST_WEBAPP_URL),
            mock.patch.object(bridge_mod, "SALES_APPS_SCRIPT_SHARED_SECRET", TEST_SHARED_SECRET),
            mock.patch.object(bridge_mod, "SALES_APPS_SCRIPT_TIMEOUT_SECONDS", 25),
            mock.patch.object(bridge_mod, "SALES_ENV", "production"),
            mock.patch.object(v2_erp, "SALES_ENV", "development"),
            mock.patch.object(v2_erp, "SALES_CORS_ORIGINS", "https://erp.kawadswad.example"),
        ]
        for p in self._bridge_patches:
            p.start()

    def tearDown(self):
        v2_erp._DIAGNOSTIC_ATTEMPTS.clear()
        for p in reversed(self._bridge_patches):
            p.stop()

    def _make_happy_opener(self, captured_requests=None, custom_responder=None):
        def _open(req, timeout=None):
            wire = json.loads(req.data.decode("utf-8"))
            if captured_requests is not None:
                captured_requests.append({"req": req, "wire": wire, "timeout": timeout})
            if custom_responder is not None:
                return custom_responder(req, wire, timeout)
            resp_obj = _sign_diag_response(
                correlation_id=wire["correlation_id"],
                nonce=wire["nonce"],
                challenge=wire["payload"]["challenge"],
            )
            return _FakeHTTPResponse(json.dumps(resp_obj), status=200)

        opener = mock.MagicMock()
        opener.open.side_effect = _open
        return opener

    # ------------------------------------------------------------------
    # 1. Unauthenticated 401 + Middleware no-store on ALL status codes
    # ------------------------------------------------------------------
    def test_01_unauthenticated_401_and_no_store_middleware(self):
        with self.assertRaises(Exception) as ctx:
            asyncio.run(get_current_user(credentials=None))
        self.assertEqual(getattr(ctx.exception, "status_code", None), 401)

        # Middleware must apply no-store to EVERY status code on diagnostic path (incl. 401, 405, 500)
        for code in (200, 400, 401, 403, 405, 429, 500, 502, 503, 504):
            res = _run_asgi_middleware("/api/v2/control/bridge-diagnostic", code)
            self.assertEqual(res["status"], code)
            self.assertEqual(res["headers"].get("cache-control"), "no-store, max-age=0")
            self.assertEqual(res["headers"].get("pragma"), "no-cache")

        # Unrelated routes (e.g., /health) must remain untouched
        health_res = _run_asgi_middleware("/health", 200)
        self.assertNotIn("cache-control", health_res["headers"])
        self.assertNotIn("pragma", health_res["headers"])

    # ------------------------------------------------------------------
    # 2. Non-owner 403
    # ------------------------------------------------------------------
    def test_02_non_owner_403(self):
        req = _MockAsyncRequest(headers=_valid_headers())
        with mock.patch.object(urllib.request, "build_opener") as mock_opener:
            resp = asyncio.run(v2_erp.run_v2_bridge_diagnostic(request=req, current_user=TEST_NON_OWNER_USER))
        self.assertEqual(resp.status_code, 403)
        body = _response_body_dict(resp)
        self.assertEqual(body["error_code"], "OWNER_ADMIN_REQUIRED")
        self.assertEqual(_response_headers_lower(resp).get("cache-control"), "no-store, max-age=0")
        mock_opener.assert_not_called()

    # ------------------------------------------------------------------
    # 3. GET 405 (route registered strictly as POST only)
    # ------------------------------------------------------------------
    def test_03_get_method_405_route_binding(self):
        v2_src_path = os.path.abspath(os.path.join(_BACKEND_DIR, "app", "routers", "v2_erp.py"))
        with open(v2_src_path, "r", encoding="utf-8") as fh:
            src = fh.read()
        self.assertIn('@router.post("/control/bridge-diagnostic")', src)
        self.assertNotIn('@router.get("/control/bridge-diagnostic")', src)
        self.assertNotIn('@router.put("/control/bridge-diagnostic")', src)
        self.assertNotIn('@router.delete("/control/bridge-diagnostic")', src)

        res_405 = _run_asgi_middleware("/api/v2/control/bridge-diagnostic", 405)
        self.assertEqual(res_405["headers"].get("cache-control"), "no-store, max-age=0")
        self.assertEqual(res_405["headers"].get("pragma"), "no-cache")

    # ------------------------------------------------------------------
    # 4. Missing confirmation 400
    # ------------------------------------------------------------------
    def test_04_missing_confirmation_400(self):
        req = _MockAsyncRequest(headers=_valid_headers(), raw_body=b"{}")
        with mock.patch.object(urllib.request, "build_opener") as mock_opener:
            resp = asyncio.run(v2_erp.run_v2_bridge_diagnostic(request=req, current_user=TEST_OWNER_USER))
        self.assertEqual(resp.status_code, 400)
        self.assertEqual(_response_body_dict(resp)["error_code"], "DIAGNOSTIC_CONFIRMATION_REQUIRED")
        mock_opener.assert_not_called()

    # ------------------------------------------------------------------
    # 5. False confirmation 400
    # ------------------------------------------------------------------
    def test_05_false_confirmation_400(self):
        req = _MockAsyncRequest(headers=_valid_headers(), raw_body=b'{"confirm": false}')
        with mock.patch.object(urllib.request, "build_opener") as mock_opener:
            resp = asyncio.run(v2_erp.run_v2_bridge_diagnostic(request=req, current_user=TEST_OWNER_USER))
        self.assertEqual(resp.status_code, 400)
        self.assertEqual(_response_body_dict(resp)["error_code"], "DIAGNOSTIC_CONFIRMATION_REQUIRED")
        mock_opener.assert_not_called()

    # ------------------------------------------------------------------
    # 6. Extra JSON keys 400 + Non-JSON Content-Type 400
    # ------------------------------------------------------------------
    def test_06_extra_json_keys_and_non_json_content_type_400(self):
        req_extra = _MockAsyncRequest(headers=_valid_headers(), raw_body=b'{"confirm": true, "extra": "nope"}')
        with mock.patch.object(urllib.request, "build_opener") as mock_opener:
            resp = asyncio.run(v2_erp.run_v2_bridge_diagnostic(request=req_extra, current_user=TEST_OWNER_USER))
        self.assertEqual(resp.status_code, 400)
        self.assertEqual(_response_body_dict(resp)["error_code"], "DIAGNOSTIC_CONFIRMATION_REQUIRED")
        mock_opener.assert_not_called()

        req_ct = _MockAsyncRequest(
            headers={"Content-Type": "text/plain", "X-KS-Diagnostic-Intent": "bridge-hmac-ping"},
            raw_body=b'{"confirm": true}',
        )
        with mock.patch.object(urllib.request, "build_opener") as mock_opener:
            resp_ct = asyncio.run(v2_erp.run_v2_bridge_diagnostic(request=req_ct, current_user=TEST_OWNER_USER))
        self.assertEqual(resp_ct.status_code, 400)
        self.assertEqual(_response_body_dict(resp_ct)["error_code"], "DIAGNOSTIC_CONFIRMATION_REQUIRED")
        mock_opener.assert_not_called()

    # ------------------------------------------------------------------
    # 7. Missing intent header 400
    # ------------------------------------------------------------------
    def test_07_missing_intent_header_400(self):
        req = _MockAsyncRequest(headers={"Content-Type": "application/json"})
        with mock.patch.object(urllib.request, "build_opener") as mock_opener:
            resp = asyncio.run(v2_erp.run_v2_bridge_diagnostic(request=req, current_user=TEST_OWNER_USER))
        self.assertEqual(resp.status_code, 400)
        self.assertEqual(_response_body_dict(resp)["error_code"], "DIAGNOSTIC_INTENT_HEADER_REQUIRED")
        mock_opener.assert_not_called()

    # ------------------------------------------------------------------
    # 8. Wrong intent header 400
    # ------------------------------------------------------------------
    def test_08_wrong_intent_header_400(self):
        req = _MockAsyncRequest(
            headers={"Content-Type": "application/json", "X-KS-Diagnostic-Intent": "wrong-intent"}
        )
        with mock.patch.object(urllib.request, "build_opener") as mock_opener:
            resp = asyncio.run(v2_erp.run_v2_bridge_diagnostic(request=req, current_user=TEST_OWNER_USER))
        self.assertEqual(resp.status_code, 400)
        self.assertEqual(_response_body_dict(resp)["error_code"], "DIAGNOSTIC_INTENT_HEADER_REQUIRED")
        mock_opener.assert_not_called()

    # ------------------------------------------------------------------
    # 9. Disallowed production Origin 403
    # ------------------------------------------------------------------
    def test_09_disallowed_production_origin_403(self):
        with mock.patch.object(v2_erp, "SALES_ENV", "production"), \
             mock.patch.object(v2_erp, "SALES_CORS_ORIGINS", "https://erp.kawadswad.example"), \
             mock.patch.object(urllib.request, "build_opener") as mock_opener:
            req = _MockAsyncRequest(headers=_valid_headers({"Origin": "https://attacker.evil"}))
            resp = asyncio.run(v2_erp.run_v2_bridge_diagnostic(request=req, current_user=TEST_OWNER_USER))
        self.assertEqual(resp.status_code, 403)
        self.assertEqual(_response_body_dict(resp)["error_code"], "ORIGIN_NOT_ALLOWED")
        mock_opener.assert_not_called()

    # ------------------------------------------------------------------
    # 10. Absent Origin accepted for authenticated Owner CLI in production
    # ------------------------------------------------------------------
    def test_10_missing_origin_accepted_for_owner_cli_in_production(self):
        opener = self._make_happy_opener()
        with mock.patch.object(v2_erp, "SALES_ENV", "production"), \
             mock.patch.object(v2_erp, "SALES_CORS_ORIGINS", "https://erp.kawadswad.example"), \
             mock.patch.object(urllib.request, "build_opener", return_value=opener):
            req = _MockAsyncRequest(headers=_valid_headers())  # No Origin header
            resp = asyncio.run(v2_erp.run_v2_bridge_diagnostic(request=req, current_user=TEST_OWNER_USER))
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(_response_body_dict(resp)["status"], "DIAGNOSTIC_OK")

    # ------------------------------------------------------------------
    # 11. Malformed JSON 400
    # ------------------------------------------------------------------
    def test_11_malformed_json_400(self):
        req = _MockAsyncRequest(headers=_valid_headers(), raw_body=b"{not valid json")
        with mock.patch.object(urllib.request, "build_opener") as mock_opener:
            resp = asyncio.run(v2_erp.run_v2_bridge_diagnostic(request=req, current_user=TEST_OWNER_USER))
        self.assertEqual(resp.status_code, 400)
        self.assertEqual(_response_body_dict(resp)["error_code"], "DIAGNOSTIC_CONFIRMATION_REQUIRED")
        mock_opener.assert_not_called()

    # ------------------------------------------------------------------
    # 12. Rate-limit seventh request 429
    # ------------------------------------------------------------------
    def test_12_rate_limit_seventh_request_429(self):
        opener = self._make_happy_opener()
        with mock.patch.object(urllib.request, "build_opener", return_value=opener):
            for _ in range(6):
                req = _MockAsyncRequest(headers=_valid_headers())
                resp = asyncio.run(v2_erp.run_v2_bridge_diagnostic(request=req, current_user=TEST_OWNER_USER))
                self.assertEqual(resp.status_code, 200)
            req7 = _MockAsyncRequest(headers=_valid_headers())
            resp7 = asyncio.run(v2_erp.run_v2_bridge_diagnostic(request=req7, current_user=TEST_OWNER_USER))
        self.assertEqual(resp7.status_code, 429)
        self.assertEqual(_response_body_dict(resp7)["error_code"], "DIAGNOSTIC_RATE_LIMITED")
        self.assertEqual(opener.open.call_count, 6)

    # ------------------------------------------------------------------
    # 13. Concurrent single-in-flight rejection 429
    # ------------------------------------------------------------------
    def test_13_concurrent_single_in_flight_rejection_429(self):
        acquired = v2_erp._DIAGNOSTIC_IN_FLIGHT_LOCK.acquire(blocking=False)
        self.assertTrue(acquired)
        try:
            req = _MockAsyncRequest(headers=_valid_headers())
            with mock.patch.object(urllib.request, "build_opener") as mock_opener:
                resp = asyncio.run(v2_erp.run_v2_bridge_diagnostic(request=req, current_user=TEST_OWNER_USER))
            self.assertEqual(resp.status_code, 429)
            self.assertEqual(_response_body_dict(resp)["error_code"], "DIAGNOSTIC_IN_FLIGHT")
            mock_opener.assert_not_called()
        finally:
            v2_erp._DIAGNOSTIC_IN_FLIGHT_LOCK.release()

    # ------------------------------------------------------------------
    # 14. Bridge unconfigured 503
    # ------------------------------------------------------------------
    def test_14_bridge_unconfigured_503(self):
        with mock.patch.object(bridge_mod, "SALES_APPS_SCRIPT_ENABLED", False), \
             mock.patch.object(urllib.request, "build_opener") as mock_opener:
            req = _MockAsyncRequest(headers=_valid_headers())
            resp = asyncio.run(v2_erp.run_v2_bridge_diagnostic(request=req, current_user=TEST_OWNER_USER))
        self.assertEqual(resp.status_code, 503)
        body = _response_body_dict(resp)
        self.assertEqual(body["error_code"], "BRIDGE_NOT_CONFIGURED")
        self.assertFalse(body["bridge_configured"])
        self.assertTrue(body["zero_business_data_writes"])
        mock_opener.assert_not_called()

        # Also reject non-script.google.com URL strictly
        with mock.patch.object(bridge_mod, "SALES_APPS_SCRIPT_WEBAPP_URL", "https://evil.example/macros/s/abc/exec"), \
             mock.patch.object(urllib.request, "build_opener") as mock_opener:
            req = _MockAsyncRequest(headers=_valid_headers())
            resp2 = asyncio.run(v2_erp.run_v2_bridge_diagnostic(request=req, current_user=TEST_OWNER_USER))
        self.assertEqual(resp2.status_code, 503)
        self.assertEqual(_response_body_dict(resp2)["error_code"], "BRIDGE_NOT_CONFIGURED")
        mock_opener.assert_not_called()

    # ------------------------------------------------------------------
    # 15. Timeout 504 with exactly ONE outbound attempt & timeout <= 15s
    # ------------------------------------------------------------------
    def test_15_timeout_504_single_attempt_no_retries(self):
        captured = []

        def _timeout_responder(req, wire, timeout):
            raise socket.timeout("timed out")

        opener = self._make_happy_opener(captured_requests=captured, custom_responder=_timeout_responder)
        with mock.patch.object(urllib.request, "build_opener", return_value=opener):
            req = _MockAsyncRequest(headers=_valid_headers())
            resp = asyncio.run(v2_erp.run_v2_bridge_diagnostic(request=req, current_user=TEST_OWNER_USER))
        self.assertEqual(resp.status_code, 504)
        body = _response_body_dict(resp)
        self.assertEqual(body["error_code"], "BRIDGE_TIMEOUT")
        self.assertEqual(body["replay_cache_status"], "UNKNOWN")
        self.assertFalse(body["response_authenticated"])
        self.assertEqual(opener.open.call_count, 1)
        self.assertEqual(len(captured), 1)
        self.assertLessEqual(captured[0]["timeout"], 15)

    # ------------------------------------------------------------------
    # 16. Google HTML response 502
    # ------------------------------------------------------------------
    def test_16_google_html_response_502(self):
        def _html_responder(req, wire, timeout):
            return _FakeHTTPResponse("<!DOCTYPE html><html><title>Sign in - Google Accounts</title></html>", status=200)

        opener = self._make_happy_opener(custom_responder=_html_responder)
        with mock.patch.object(urllib.request, "build_opener", return_value=opener):
            req = _MockAsyncRequest(headers=_valid_headers())
            resp = asyncio.run(v2_erp.run_v2_bridge_diagnostic(request=req, current_user=TEST_OWNER_USER))
        self.assertEqual(resp.status_code, 502)
        body = _response_body_dict(resp)
        self.assertEqual(body["error_code"], "BRIDGE_MALFORMED_RESPONSE")
        self.assertFalse(body["response_authenticated"])
        self.assertEqual(body["apps_script_transport_http_status"], 200)

    # ------------------------------------------------------------------
    # 17. Disallowed redirect 502 (plus direct redirect handler check)
    # ------------------------------------------------------------------
    def test_17_disallowed_redirect_502(self):
        # Verify production redirect handler refuses accounts.google.com directly
        handler = _AppsScriptEchoRedirectHandler()
        dummy_req = urllib.request.Request(TEST_WEBAPP_URL, data=b"{}", method="POST")
        with self.assertRaises(urllib.error.HTTPError):
            handler.redirect_request(
                dummy_req,
                None,
                302,
                "Found",
                {},
                "https://accounts.google.com/ServiceLogin?continue=https://script.google.com",
            )

        # Verify run_hmac_bridge_diagnostic maps disallowed redirect HTTPError to 502
        def _redirect_err(req, wire, timeout):
            raise urllib.error.HTTPError(
                TEST_WEBAPP_URL,
                302,
                "Disallowed redirect host",
                {},
                None,
            )

        opener = self._make_happy_opener(custom_responder=_redirect_err)
        with mock.patch.object(urllib.request, "build_opener", return_value=opener):
            req = _MockAsyncRequest(headers=_valid_headers())
            resp = asyncio.run(v2_erp.run_v2_bridge_diagnostic(request=req, current_user=TEST_OWNER_USER))
        self.assertEqual(resp.status_code, 502)
        body = _response_body_dict(resp)
        self.assertEqual(body["error_code"], "BRIDGE_MALFORMED_RESPONSE")
        self.assertFalse(body["response_authenticated"])

    # ------------------------------------------------------------------
    # 18. Malformed response JSON 502
    # ------------------------------------------------------------------
    def test_18_malformed_response_json_502(self):
        for raw in ("{truncated", "[]", ""):
            def _bad_json(req, wire, timeout, _raw=raw):
                return _FakeHTTPResponse(_raw, status=200)

            opener = self._make_happy_opener(custom_responder=_bad_json)
            with mock.patch.object(urllib.request, "build_opener", return_value=opener):
                req = _MockAsyncRequest(headers=_valid_headers())
                resp = asyncio.run(v2_erp.run_v2_bridge_diagnostic(request=req, current_user=TEST_OWNER_USER))
            self.assertEqual(resp.status_code, 502)
            self.assertEqual(_response_body_dict(resp)["error_code"], "BRIDGE_MALFORMED_RESPONSE")

    # ------------------------------------------------------------------
    # 19. Missing response signature 502
    # ------------------------------------------------------------------
    def test_19_missing_response_signature_502(self):
        def _unsigned_ok(req, wire, timeout):
            obj = _sign_diag_response(
                correlation_id=wire["correlation_id"],
                nonce=wire["nonce"],
                challenge=wire["payload"]["challenge"],
            )
            del obj["response_signature"]
            return _FakeHTTPResponse(json.dumps(obj), status=200)

        opener = self._make_happy_opener(custom_responder=_unsigned_ok)
        with mock.patch.object(urllib.request, "build_opener", return_value=opener):
            req = _MockAsyncRequest(headers=_valid_headers())
            resp = asyncio.run(v2_erp.run_v2_bridge_diagnostic(request=req, current_user=TEST_OWNER_USER))
        self.assertEqual(resp.status_code, 502)
        body = _response_body_dict(resp)
        self.assertEqual(body["error_code"], "RESPONSE_SIGNATURE_MISSING")
        self.assertFalse(body["response_authenticated"])

    # ------------------------------------------------------------------
    # 20. Tampered success signature 502
    # ------------------------------------------------------------------
    def test_20_tampered_success_signature_502(self):
        def _tampered_ok(req, wire, timeout):
            obj = _sign_diag_response(
                correlation_id=wire["correlation_id"],
                nonce=wire["nonce"],
                challenge=wire["payload"]["challenge"],
            )
            sig = obj["response_signature"]
            obj["response_signature"] = ("0" if sig[0] != "0" else "1") + sig[1:]
            return _FakeHTTPResponse(json.dumps(obj), status=200)

        opener = self._make_happy_opener(custom_responder=_tampered_ok)
        with mock.patch.object(urllib.request, "build_opener", return_value=opener):
            req = _MockAsyncRequest(headers=_valid_headers())
            resp = asyncio.run(v2_erp.run_v2_bridge_diagnostic(request=req, current_user=TEST_OWNER_USER))
        self.assertEqual(resp.status_code, 502)
        body = _response_body_dict(resp)
        self.assertEqual(body["error_code"], "RESPONSE_HMAC_MISMATCH")
        self.assertFalse(body["response_authenticated"])
        self.assertFalse(body["response_hmac_verified"])

    # ------------------------------------------------------------------
    # 21. Tampered signed rejection signature 502
    # ------------------------------------------------------------------
    def test_21_tampered_signed_rejection_signature_502(self):
        def _tampered_rej(req, wire, timeout):
            obj = _sign_diag_response(
                status_val="DIAGNOSTIC_REJECTED",
                error_code="DIAGNOSTIC_REPLAY_DETECTED",
                correlation_id=wire["correlation_id"],
                nonce=wire["nonce"],
                challenge=wire["payload"]["challenge"],
                replay_cache_status="REPLAY_DETECTED",
                http_status=409,
                temporary_cache_mutation=False,
            )
            obj["response_signature"] = "f" * 64
            return _FakeHTTPResponse(json.dumps(obj), status=200)

        opener = self._make_happy_opener(custom_responder=_tampered_rej)
        with mock.patch.object(urllib.request, "build_opener", return_value=opener):
            req = _MockAsyncRequest(headers=_valid_headers())
            resp = asyncio.run(v2_erp.run_v2_bridge_diagnostic(request=req, current_user=TEST_OWNER_USER))
        self.assertEqual(resp.status_code, 502)
        body = _response_body_dict(resp)
        self.assertEqual(body["error_code"], "RESPONSE_HMAC_MISMATCH")
        self.assertFalse(body["response_authenticated"])

    # ------------------------------------------------------------------
    # 22. Delimiter / whitespace / control-char injection 502
    # ------------------------------------------------------------------
    def test_22_delimiter_and_whitespace_injection_502(self):
        for bad_corr in (
            "DIAG-CORR-01234567|89abcdef",
            "DIAG-CORR-01234567 89abcdef",
            "DIAG-CORR-01234567\n89abcdef",
        ):
            def _injected(req, wire, timeout, _corr=bad_corr):
                obj = _sign_diag_response(
                    correlation_id=_corr,
                    nonce=wire["nonce"],
                    challenge=wire["payload"]["challenge"],
                )
                return _FakeHTTPResponse(json.dumps(obj), status=200)

            opener = self._make_happy_opener(custom_responder=_injected)
            with mock.patch.object(urllib.request, "build_opener", return_value=opener):
                req = _MockAsyncRequest(headers=_valid_headers())
                resp = asyncio.run(v2_erp.run_v2_bridge_diagnostic(request=req, current_user=TEST_OWNER_USER))
            self.assertEqual(resp.status_code, 502)
            body = _response_body_dict(resp)
            self.assertEqual(body["error_code"], "BRIDGE_MALFORMED_RESPONSE")
            self.assertFalse(body["response_authenticated"])

    # ------------------------------------------------------------------
    # 23. Correlation / nonce / challenge mismatch 502
    # ------------------------------------------------------------------
    def test_23_correlation_nonce_and_challenge_mismatch_502(self):
        cases = [
            {"correlation_id": "DIAG-CORR-0000000000000000"},
            {"nonce": "DIAG-00000000000000000000000000000000"},
            {"challenge": "CHG-00000000000000000000000000000000"},
        ]
        for override in cases:
            def _mismatch(req, wire, timeout, _ov=override):
                obj = _sign_diag_response(
                    correlation_id=_ov.get("correlation_id", wire["correlation_id"]),
                    nonce=_ov.get("nonce", wire["nonce"]),
                    challenge=_ov.get("challenge", wire["payload"]["challenge"]),
                )
                return _FakeHTTPResponse(json.dumps(obj), status=200)

            opener = self._make_happy_opener(custom_responder=_mismatch)
            with mock.patch.object(urllib.request, "build_opener", return_value=opener):
                req = _MockAsyncRequest(headers=_valid_headers())
                resp = asyncio.run(v2_erp.run_v2_bridge_diagnostic(request=req, current_user=TEST_OWNER_USER))
            self.assertEqual(resp.status_code, 502)
            body = _response_body_dict(resp)
            self.assertEqual(body["error_code"], "RESPONSE_CHALLENGE_MISMATCH")
            self.assertFalse(body["response_authenticated"])

    # ------------------------------------------------------------------
    # 24. Responder timestamp skew > +/-300s 502
    # ------------------------------------------------------------------
    def test_24_responder_timestamp_skew_502(self):
        stale_ts = (datetime.now(timezone.utc) - timedelta(seconds=600)).strftime("%Y-%m-%dT%H:%M:%S.%fZ")

        def _skewed(req, wire, timeout):
            obj = _sign_diag_response(
                correlation_id=wire["correlation_id"],
                nonce=wire["nonce"],
                challenge=wire["payload"]["challenge"],
                responder_timestamp=stale_ts,
            )
            return _FakeHTTPResponse(json.dumps(obj), status=200)

        opener = self._make_happy_opener(custom_responder=_skewed)
        with mock.patch.object(urllib.request, "build_opener", return_value=opener):
            req = _MockAsyncRequest(headers=_valid_headers())
            resp = asyncio.run(v2_erp.run_v2_bridge_diagnostic(request=req, current_user=TEST_OWNER_USER))
        self.assertEqual(resp.status_code, 502)
        body = _response_body_dict(resp)
        self.assertEqual(body["error_code"], "RESPONSE_TIMESTAMP_SKEW")
        self.assertFalse(body["response_authenticated"])

    # ------------------------------------------------------------------
    # 25. Signed payload-hash mismatch response 502 (authenticated=True)
    # ------------------------------------------------------------------
    def test_25_signed_payload_hash_mismatch_502(self):
        def _hash_mismatch(req, wire, timeout):
            obj = _sign_diag_response(
                status_val="DIAGNOSTIC_REJECTED",
                error_code="DIAGNOSTIC_PAYLOAD_HASH_MISMATCH",
                correlation_id=wire["correlation_id"],
                nonce=wire["nonce"],
                challenge=wire["payload"]["challenge"],
                replay_cache_status="SKIPPED",
                http_status=400,
                temporary_cache_mutation=False,
            )
            return _FakeHTTPResponse(json.dumps(obj), status=200)

        opener = self._make_happy_opener(custom_responder=_hash_mismatch)
        with mock.patch.object(urllib.request, "build_opener", return_value=opener):
            req = _MockAsyncRequest(headers=_valid_headers())
            resp = asyncio.run(v2_erp.run_v2_bridge_diagnostic(request=req, current_user=TEST_OWNER_USER))
        self.assertEqual(resp.status_code, 502)
        body = _response_body_dict(resp)
        self.assertEqual(body["error_code"], "DIAGNOSTIC_PAYLOAD_HASH_MISMATCH")
        self.assertEqual(body["apps_script_app_status"], "DIAGNOSTIC_REJECTED")
        self.assertTrue(body["response_authenticated"])
        self.assertTrue(body["request_hmac_verified"])
        self.assertTrue(body["response_hmac_verified"])

    # ------------------------------------------------------------------
    # 26. Signed replay/cache errors AND unsigned pre-auth rejection
    # ------------------------------------------------------------------
    def test_26_signed_replay_cache_errors_and_unsigned_pre_auth_rejection(self):
        # 26a: Signed DIAGNOSTIC_REPLAY_DETECTED -> 502, authenticated=True
        def _replay(req, wire, timeout):
            obj = _sign_diag_response(
                status_val="DIAGNOSTIC_REJECTED",
                error_code="DIAGNOSTIC_REPLAY_DETECTED",
                correlation_id=wire["correlation_id"],
                nonce=wire["nonce"],
                challenge=wire["payload"]["challenge"],
                replay_cache_status="REPLAY_DETECTED",
                http_status=409,
                temporary_cache_mutation=False,
            )
            return _FakeHTTPResponse(json.dumps(obj), status=200)

        opener_r = self._make_happy_opener(custom_responder=_replay)
        with mock.patch.object(urllib.request, "build_opener", return_value=opener_r):
            resp_r = asyncio.run(
                v2_erp.run_v2_bridge_diagnostic(request=_MockAsyncRequest(headers=_valid_headers()), current_user=TEST_OWNER_USER)
            )
        self.assertEqual(resp_r.status_code, 502)
        body_r = _response_body_dict(resp_r)
        self.assertEqual(body_r["error_code"], "DIAGNOSTIC_REPLAY_DETECTED")
        self.assertEqual(body_r["replay_cache_status"], "REPLAY_DETECTED")
        self.assertTrue(body_r["response_authenticated"])

        # 26b: Signed DIAGNOSTIC_REPLAY_CACHE_UNAVAILABLE -> 503, authenticated=True
        def _cache_unavail(req, wire, timeout):
            obj = _sign_diag_response(
                status_val="DIAGNOSTIC_REJECTED",
                error_code="DIAGNOSTIC_REPLAY_CACHE_UNAVAILABLE",
                correlation_id=wire["correlation_id"],
                nonce=wire["nonce"],
                challenge=wire["payload"]["challenge"],
                replay_cache_status="UNAVAILABLE",
                http_status=503,
                temporary_cache_mutation=False,
            )
            return _FakeHTTPResponse(json.dumps(obj), status=200)

        opener_c = self._make_happy_opener(custom_responder=_cache_unavail)
        with mock.patch.object(urllib.request, "build_opener", return_value=opener_c):
            resp_c = asyncio.run(
                v2_erp.run_v2_bridge_diagnostic(request=_MockAsyncRequest(headers=_valid_headers()), current_user=TEST_OWNER_USER)
            )
        self.assertEqual(resp_c.status_code, 503)
        body_c = _response_body_dict(resp_c)
        self.assertEqual(body_c["error_code"], "DIAGNOSTIC_REPLAY_CACHE_UNAVAILABLE")
        self.assertEqual(body_c["replay_cache_status"], "UNAVAILABLE")
        self.assertTrue(body_c["response_authenticated"])

        # 26c: Unsigned pre-verification INVALID_SIGNATURE -> 502, authenticated=False, req_hmac=False
        def _pre_auth_invalid_sig(req, wire, timeout):
            return _FakeHTTPResponse(
                json.dumps({
                    "status": "REJECTED",
                    "error_code": "INVALID_SIGNATURE",
                    "message": "HMAC verification failed.",
                    "http_status": 401,
                }),
                status=200,
            )

        opener_u = self._make_happy_opener(custom_responder=_pre_auth_invalid_sig)
        with mock.patch.object(urllib.request, "build_opener", return_value=opener_u):
            resp_u = asyncio.run(
                v2_erp.run_v2_bridge_diagnostic(request=_MockAsyncRequest(headers=_valid_headers()), current_user=TEST_OWNER_USER)
            )
        self.assertEqual(resp_u.status_code, 502)
        body_u = _response_body_dict(resp_u)
        self.assertEqual(body_u["error_code"], "REQUEST_HMAC_REJECTED")
        self.assertFalse(body_u["response_authenticated"])
        self.assertFalse(body_u["request_hmac_verified"])

    # ------------------------------------------------------------------
    # 27. Successful mutual-HMAC diagnostic + zero writes + zero leaks
    # ------------------------------------------------------------------
    def test_27_successful_mutual_hmac_diagnostic_zero_writes_zero_leaks(self):
        captured = []
        opener = self._make_happy_opener(captured_requests=captured)

        with mock.patch.object(urllib.request, "build_opener", return_value=opener), \
             mock.patch.object(bridge_mod, "db", side_effect=AssertionError("db must never be touched")) as spy_db, \
             mock.patch.object(bridge_mod, "tx_coordinator", side_effect=AssertionError("tx_coordinator must never be touched")) as spy_tx, \
             mock.patch.object(bridge_mod, "get_governed_action_spec", side_effect=AssertionError("action_registry must never be touched")) as spy_reg, \
             self.assertLogs("kawad_swad.apps_script_bridge", level="INFO") as log_ctx:
            req = _MockAsyncRequest(headers=_valid_headers())
            resp = asyncio.run(v2_erp.run_v2_bridge_diagnostic(request=req, current_user=TEST_OWNER_USER))

        self.assertEqual(resp.status_code, 200)
        hdrs = _response_headers_lower(resp)
        self.assertEqual(hdrs.get("cache-control"), "no-store, max-age=0")
        self.assertEqual(hdrs.get("pragma"), "no-cache")

        body = _response_body_dict(resp)
        self.assertEqual(body["status"], "DIAGNOSTIC_OK")
        self.assertEqual(body["diagnostic_action"], "BRIDGE_DIAGNOSTIC_PING")
        self.assertEqual(body["contract_version"], "2.0")
        self.assertEqual(body["apps_script_transport_http_status"], 200)
        self.assertEqual(body["apps_script_app_status"], "DIAGNOSTIC_OK")
        self.assertTrue(body["bridge_configured"])
        self.assertTrue(body["apps_script_reachable"])
        self.assertTrue(body["request_hmac_verified"])
        self.assertTrue(body["response_hmac_verified"])
        self.assertTrue(body["response_authenticated"])
        self.assertTrue(body["challenge_matched"])
        self.assertEqual(body["replay_cache_status"], "RECORDED_660S")
        self.assertTrue(body["zero_business_data_writes"])
        self.assertTrue(body["zero_durable_database_writes"])
        self.assertTrue(body["temporary_cache_mutation"])
        self.assertIsNone(body["error_code"])

        # Verify exact 11-field outbound canonical envelope & 5-field payload_hash
        self.assertEqual(len(captured), 1)
        wire = captured[0]["wire"]
        self.assertEqual(wire["contract_version"], "2.0")
        self.assertEqual(wire["signature_alg"], "HMAC-SHA-256")
        canonical_obj = json.loads(wire["canonical_envelope"])
        self.assertEqual(
            sorted(canonical_obj.keys()),
            [
                "action",
                "actor_role",
                "actor_user_id",
                "attempt_number",
                "correlation_id",
                "nonce",
                "payload",
                "payload_hash",
                "target_tab",
                "timestamp",
                "transaction_id",
            ],
        )
        self.assertEqual(canonical_obj["action"], "BRIDGE_DIAGNOSTIC_PING")
        self.assertEqual(canonical_obj["target_tab"], "__DIAGNOSTIC__")
        self.assertEqual(canonical_obj["transaction_id"], "DIAG-NO-TX")
        self.assertEqual(canonical_obj["attempt_number"], 1)
        self.assertEqual(canonical_obj["actor_role"], "OWNER_ADMIN")
        self.assertEqual(canonical_obj["actor_user_id"], "USR-20261128-00001")
        self.assertEqual(
            canonical_obj["payload_hash"],
            compute_deterministic_payload_hash(
                action="BRIDGE_DIAGNOSTIC_PING",
                target_tab="__DIAGNOSTIC__",
                actor_user_id="USR-20261128-00001",
                actor_role="OWNER_ADMIN",
                payload=canonical_obj["payload"],
            ),
        )

        # Verify ZERO secret / URL / nonce / challenge / signature leakage in response & logs
        response_dump = json.dumps(body)
        logs_dump = "\n".join(log_ctx.output)
        for sensitive in (
            TEST_SHARED_SECRET,
            TEST_WEBAPP_URL,
            wire["nonce"],
            wire["payload"]["challenge"],
            wire["signature"],
        ):
            self.assertNotIn(sensitive, response_dump)
            self.assertNotIn(sensitive, logs_dump)

        # Verify zero touches to db, tx_coordinator, or action_registry
        self.assertEqual(len(spy_db.mock_calls), 0)
        self.assertEqual(len(spy_tx.mock_calls), 0)
        self.assertEqual(len(spy_reg.mock_calls), 0)

    # ------------------------------------------------------------------
    # Bonus: All-digit challenge hash parity check (Mission 19)
    # ------------------------------------------------------------------
    def test_28_all_digit_challenge_deterministic_hash_parity(self):
        all_digit_challenge = "CHG-12345678901234567890123456789012"
        py_hash = compute_deterministic_payload_hash(
            action="BRIDGE_DIAGNOSTIC_PING",
            target_tab="__DIAGNOSTIC__",
            actor_user_id="USR-20261128-00001",
            actor_role="OWNER_ADMIN",
            payload={
                "challenge": all_digit_challenge,
                "diagnostic_mode": "ZERO_WRITE_HMAC_PING",
            },
        )
        expected_canonical = json.dumps(
            {
                "action": "BRIDGE_DIAGNOSTIC_PING",
                "actor_role": "OWNER_ADMIN",
                "actor_user_id": "USR-20261128-00001",
                "payload": {
                    "challenge": all_digit_challenge,
                    "diagnostic_mode": "ZERO_WRITE_HMAC_PING",
                },
                "target_tab": "__DIAGNOSTIC__",
            },
            separators=(",", ":"),
            sort_keys=True,
            ensure_ascii=True,
        )
        import hashlib
        self.assertEqual(py_hash, hashlib.sha256(expected_canonical.encode("utf-8")).hexdigest())


if __name__ == "__main__":
    unittest.main()
