"""Mission 28B automated backend tests for Production Authentication, Session Security,
Multi-Device Lifecycle, Logout-All-Devices, and Multi-User / Department Isolation."""

import asyncio
import concurrent.futures
import os
import sys
import threading
import time
import unittest
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import patch

import jwt
from fastapi import BackgroundTasks, HTTPException
from fastapi.security import HTTPAuthorizationCredentials

os.environ.setdefault("SALES_TESTING", "1")
os.environ.setdefault("SALES_JWT_SECRET", "test-only-secret-do-not-use-for-deployment-32")

backend_dir = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
if backend_dir not in sys.path:
    sys.path.insert(0, backend_dir)

import tests  # noqa: F401
from app import auth as auth_mod
from app import config as config_mod
from app.models import LoginRequest
from app.routers import auth as auth_router
from app.sheets import db


class _MockGovernedBridge:
    """In-memory mock of Apps Script governed write bridge for RevokedTokens & AuthUsers."""

    def __init__(self, tables, *, persist_revocations=True):
        self.tables = tables
        self.persist_revocations = persist_revocations
        self.lock = threading.Lock()
        self.calls = []

    def execute_governed_write(
        self,
        *,
        action,
        target_tab,
        payload,
        nonce=None,
        actor_user_id="",
        actor_role="",
        invalidate_tabs=None,
        **kwargs,
    ):
        with self.lock:
            self.calls.append({
                "action": action,
                "target_tab": target_tab,
                "payload": dict(payload),
                "actor_user_id": actor_user_id,
                "actor_role": actor_role,
                "nonce": nonce,
            })
            if not self.persist_revocations:
                return SimpleNamespace(
                    status="REJECTED",
                    http_status=503,
                    error_code="BRIDGE_UNAVAILABLE",
                    dependency="APPS_SCRIPT",
                    message="Simulated Apps Script bridge outage",
                    correlation_id="CORR-TEST",
                    nonce=nonce or "NONCE-TEST",
                    retryable=True,
                )
            if action == "REVOKE_TOKEN" and target_tab == "RevokedTokens":
                self.tables["RevokedTokens"].append(dict(payload))
            elif action == "REVOKE_USER_SESSIONS" and target_tab == "AuthUsers":
                uid = str(payload.get("user_id") or "").strip().lower()
                rev_ts = str(payload.get("sessions_revoked_at") or "")
                for row in self.tables["AuthUsers"]:
                    if str(row.get("user_id") or "").strip().lower() == uid:
                        row["sessions_revoked_at"] = rev_ts
            return SimpleNamespace(
                status="CONFIRMED",
                http_status=200,
                error_code=None,
                dependency="APPS_SCRIPT",
                message="Confirmed",
                correlation_id="CORR-TEST",
                nonce=nonce or "NONCE-TEST",
                retryable=False,
            )


def _make_auth_tables():
    pw_hash = auth_mod.hash_password("StrongTestPass!2026")
    return {
        "AuthUsers": [
            {
                "user_id": "USR-OWNER-1",
                "username": "owner",
                "full_name": "Rajesh Owner",
                "role": "OWNER_ADMIN",
                "password_hash": pw_hash,
                "active": "true",
                "must_change_password": "false",
                "sessions_revoked_at": "",
            },
            {
                "user_id": "USR-ACC-1",
                "username": "accounts1",
                "full_name": "Meera Accounts",
                "role": "ACCOUNTANT",
                "password_hash": pw_hash,
                "active": "true",
                "must_change_password": "false",
                "sessions_revoked_at": "",
            },
            {
                "user_id": "USR-PROD-1",
                "username": "prodmgr1",
                "full_name": "Vikram Production",
                "role": "PRODUCTION",
                "password_hash": pw_hash,
                "active": "true",
                "must_change_password": "false",
                "sessions_revoked_at": "",
            },
            {
                "user_id": "USR-SALES-1",
                "username": "sales1",
                "full_name": "Ramesh Sales",
                "role": "FIELD_SALESMAN",
                "password_hash": pw_hash,
                "active": "true",
                "must_change_password": "false",
                "sessions_revoked_at": "",
            },
            {
                "user_id": "USR-EMP-2",
                "username": "freelancer1",
                "full_name": "Priya Specialist",
                "role": "FREELANCER",
                "password_hash": pw_hash,
                "active": "true",
                "must_change_password": "false",
                "sessions_revoked_at": "",
            },
        ],
        "Users": [],
        "RevokedTokens": [],
        "CustomRoles": [],
    }


class TestMission28BSessionPolicyAndIsolation(unittest.TestCase):
    def setUp(self):
        auth_mod._REVOKED_TOKENS.clear()
        auth_mod._USER_REVOKED_AT.clear()
        auth_router._LOGIN_ATTEMPTS.clear()
        self.tables = _make_auth_tables()
        self.table_lock = threading.Lock()
        self.audit_entries = []

    def _fake_get_records(self, tab_name, fresh=False):
        with self.table_lock:
            return [dict(r) for r in self.tables.get(tab_name, [])]

    def _fake_log_audit(self, actor, action, entity_type, entity_id, reason="", **kwargs):
        with self.table_lock:
            self.audit_entries.append({
                "actor": actor,
                "action": action,
                "entity_type": entity_type,
                "entity_id": entity_id,
                "reason": reason,
            })

    def _login_user(self, username, password="StrongTestPass!2026"):
        bg = BackgroundTasks()
        return asyncio.run(auth_router.login(LoginRequest(username=username, password=password), bg))

    def _me_for_token(self, token):
        creds = HTTPAuthorizationCredentials(scheme="Bearer", credentials=token)
        current_user = asyncio.run(auth_mod.get_current_user(creds))
        return asyncio.run(auth_router.get_me(current_user))

    def test_01_two_hour_max_session_lifetime_and_env_clamping(self):
        self.assertEqual(config_mod.MAX_SESSION_HOURS, 2)
        self.assertEqual(config_mod.INACTIVITY_TIMEOUT_SECONDS, 900)
        self.assertEqual(config_mod.INACTIVITY_WARNING_SECONDS, 120)

        # Even if env requests 8h or 24h, policy strictly clamps to 2h max
        self.assertEqual(config_mod.resolve_session_token_hours("8"), 2)
        self.assertEqual(config_mod.resolve_session_token_hours("24"), 2)
        self.assertEqual(config_mod.resolve_session_token_hours("2"), 2)
        self.assertEqual(config_mod.resolve_session_token_hours("1"), 1)
        self.assertEqual(config_mod.resolve_session_token_hours("0"), 1)
        self.assertEqual(config_mod.resolve_session_token_hours("invalid"), 2)

        # Oversized expires_delta is clamped to 2h; Owner & Employee receive identical max lifetime
        oversized = auth_mod.create_access_token(
            {"sub": "USR-OWNER-1", "user_id": "USR-OWNER-1", "role": "OWNER_ADMIN"},
            expires_delta=timedelta(hours=12),
        )
        decoded_owner = auth_mod.decode_access_token(oversized)
        self.assertIsNotNone(decoded_owner)
        self.assertLessEqual(float(decoded_owner["exp"]) - float(decoded_owner["iat"]), 7205.0)
        self.assertTrue(decoded_owner.get("sid"))
        self.assertTrue(decoded_owner.get("jti"))

        with patch.object(db, "get_records", side_effect=self._fake_get_records), patch.object(
            db, "log_audit", side_effect=self._fake_log_audit
        ):
            owner_resp = self._login_user("owner")
            emp_resp = self._login_user("sales1")
            self.assertEqual(owner_resp.max_session_seconds, 7200)
            self.assertEqual(emp_resp.max_session_seconds, 7200)
            self.assertEqual(owner_resp.inactivity_timeout_seconds, 900)
            self.assertEqual(emp_resp.inactivity_timeout_seconds, 900)
            self.assertTrue(owner_resp.session_id)
            self.assertTrue(emp_resp.session_id)
            self.assertTrue(owner_resp.expires_at)

    def test_02_expired_and_predeploy_over_two_hour_tokens_rejected(self):
        with patch.object(db, "get_records", side_effect=self._fake_get_records):
            # 1. Expired JWT rejected with 401
            expired_tok = auth_mod.create_access_token(
                {"sub": "USR-OWNER-1", "user_id": "USR-OWNER-1", "role": "OWNER_ADMIN"},
                expires_delta=timedelta(seconds=-10),
            )
            with self.assertRaises(HTTPException) as ctx:
                self._me_for_token(expired_tok)
            self.assertEqual(ctx.exception.status_code, 401)

            # 2. Pre-deploy 8-hour token whose iat is >2 hours old is rejected fail-closed with 401
            now_epoch = time.time()
            old_8h_tok = jwt.encode(
                {
                    "sub": "USR-OWNER-1",
                    "user_id": "USR-OWNER-1",
                    "role": "OWNER_ADMIN",
                    "iat": now_epoch - (2 * 3600 + 30),
                    "exp": now_epoch + (5 * 3600),
                    "jti": "LEGACY-8H-JTI",
                },
                config_mod.jwt_secret(),
                algorithm="HS256",
            )
            with self.assertRaises(HTTPException) as ctx2:
                self._me_for_token(old_8h_tok)
            self.assertEqual(ctx2.exception.status_code, 401)
            self.assertIn("2-hour", str(ctx2.exception.detail))

    def test_03_multi_device_single_logout_vs_logout_all_devices(self):
        bridge = _MockGovernedBridge(self.tables, persist_revocations=True)
        with patch.object(db, "get_records", side_effect=self._fake_get_records), patch.object(
            db, "log_audit", side_effect=self._fake_log_audit
        ), patch("app.apps_script_bridge.apps_script_bridge", bridge):
            # Same user logs in on Device A and Device B
            dev_a = self._login_user("owner")
            dev_b = self._login_user("owner")
            self.assertNotEqual(dev_a.session_id, dev_b.session_id)
            self.assertNotEqual(dev_a.access_token, dev_b.access_token)

            me_a = self._me_for_token(dev_a.access_token)
            me_b = self._me_for_token(dev_b.access_token)
            self.assertEqual(me_a["session_id"], dev_a.session_id)
            self.assertEqual(me_b["session_id"], dev_b.session_id)

            # Single-device logout on Device A MUST NOT log out Device B
            creds_a = HTTPAuthorizationCredentials(scheme="Bearer", credentials=dev_a.access_token)
            user_a = asyncio.run(auth_mod.get_current_user(creds_a))
            out_a = asyncio.run(auth_router.logout(creds_a, user_a))
            self.assertTrue(out_a["ok"])
            self.assertTrue(out_a["persisted"])
            self.assertEqual(out_a["session_id"], dev_a.session_id)

            # Device A is now rejected (401)
            with self.assertRaises(HTTPException) as ctx_a:
                self._me_for_token(dev_a.access_token)
            self.assertEqual(ctx_a.exception.status_code, 401)

            # Device B remains authenticated!
            me_b_after = self._me_for_token(dev_b.access_token)
            self.assertEqual(me_b_after["user_id"], "USR-OWNER-1")
            self.assertEqual(me_b_after["session_id"], dev_b.session_id)

            # Now login Device C as well, then call logout-all from Device B
            dev_c = self._login_user("owner")
            self.assertEqual(self._me_for_token(dev_c.access_token)["session_id"], dev_c.session_id)

            creds_b = HTTPAuthorizationCredentials(scheme="Bearer", credentials=dev_b.access_token)
            user_b = asyncio.run(auth_mod.get_current_user(creds_b))
            out_all = asyncio.run(auth_router.logout_all_devices(creds_b, user_b))
            self.assertTrue(out_all["ok"])
            self.assertTrue(out_all["persisted"])
            self.assertTrue(out_all["all_devices_revoked"])

            # Both Device B and already-issued Device C MUST be rejected (even after clearing in-memory cache!)
            auth_mod._REVOKED_TOKENS.clear()
            auth_mod._USER_REVOKED_AT.clear()
            for revoked_tok in (dev_a.access_token, dev_b.access_token, dev_c.access_token):
                with self.assertRaises(HTTPException) as ctx_rev:
                    self._me_for_token(revoked_tok)
                self.assertEqual(ctx_rev.exception.status_code, 401)

            # Fresh login immediately after logout-all MUST succeed cleanly (no same-second lockout)
            time.sleep(0.01)
            dev_d = self._login_user("owner")
            me_d = self._me_for_token(dev_d.access_token)
            self.assertEqual(me_d["user_id"], "USR-OWNER-1")
            self.assertEqual(me_d["session_id"], dev_d.session_id)

    def test_04_failed_revocation_persistence_surfaces_warning_honestly(self):
        bridge = _MockGovernedBridge(self.tables, persist_revocations=False)
        with patch.object(db, "get_records", side_effect=self._fake_get_records), patch.object(
            db, "log_audit", side_effect=self._fake_log_audit
        ), patch("app.apps_script_bridge.apps_script_bridge", bridge):
            tok_resp = self._login_user("sales1")
            creds = HTTPAuthorizationCredentials(scheme="Bearer", credentials=tok_resp.access_token)
            user = asyncio.run(auth_mod.get_current_user(creds))
            res = asyncio.run(auth_router.logout_all_devices(creds, user))
            self.assertTrue(res["ok"])
            self.assertFalse(res["persisted"])
            self.assertTrue(res.get("warning"))
            # Token is still revoked in process memory immediately
            with self.assertRaises(HTTPException) as ctx:
                self._me_for_token(tok_resp.access_token)
            self.assertEqual(ctx.exception.status_code, 401)

    def test_05_multi_user_and_department_concurrent_isolation(self):
        """Simultaneous Owner + Accounts + Production + Sales + Freelancer sessions stay strictly isolated."""
        bridge = _MockGovernedBridge(self.tables, persist_revocations=True)
        with patch.object(db, "get_records", side_effect=self._fake_get_records), patch.object(
            db, "log_audit", side_effect=self._fake_log_audit
        ), patch("app.apps_script_bridge.apps_script_bridge", bridge):
            usernames = ["owner", "accounts1", "prodmgr1", "sales1", "freelancer1"]
            sessions = {u: self._login_user(u) for u in usernames}

            # Verify all 5 departments concurrently over 25 parallel /api/auth/me calls
            def verify_session(uname):
                resp = sessions[uname]
                me = self._me_for_token(resp.access_token)
                return uname, me

            with concurrent.futures.ThreadPoolExecutor(max_workers=5) as pool:
                futures = [pool.submit(verify_session, usernames[i % len(usernames)]) for i in range(25)]
                results = [f.result(timeout=5) for f in futures]

            for uname, me in results:
                expected = sessions[uname]
                self.assertEqual(me["user_id"], expected.user_id)
                self.assertEqual(me["username"], expected.username)
                self.assertEqual(me["role"], expected.role)
                self.assertEqual(me["session_id"], expected.session_id)

            # Logging out accounts1 must NOT affect owner, prodmgr1, sales1, or freelancer1
            acc_creds = HTTPAuthorizationCredentials(
                scheme="Bearer", credentials=sessions["accounts1"].access_token
            )
            acc_user = asyncio.run(auth_mod.get_current_user(acc_creds))
            asyncio.run(auth_router.logout_all_devices(acc_creds, acc_user))

            with self.assertRaises(HTTPException) as ctx_acc:
                self._me_for_token(sessions["accounts1"].access_token)
            self.assertEqual(ctx_acc.exception.status_code, 401)

            for active_u in ("owner", "prodmgr1", "sales1", "freelancer1"):
                me = self._me_for_token(sessions[active_u].access_token)
                self.assertEqual(me["user_id"], sessions[active_u].user_id)

    def test_06_revoked_session_cannot_execute_write_and_triggers_zero_bridge_writes(self):
        bridge = _MockGovernedBridge(self.tables, persist_revocations=True)
        with patch.object(db, "get_records", side_effect=self._fake_get_records), patch.object(
            db, "log_audit", side_effect=self._fake_log_audit
        ), patch("app.apps_script_bridge.apps_script_bridge", bridge):
            tok_resp = self._login_user("owner")
            creds = HTTPAuthorizationCredentials(scheme="Bearer", credentials=tok_resp.access_token)
            user = asyncio.run(auth_mod.get_current_user(creds))
            asyncio.run(auth_router.logout(creds, user))

            calls_before = len(bridge.calls)
            with self.assertRaises(HTTPException) as ctx:
                asyncio.run(auth_mod.get_current_user(creds))
            self.assertEqual(ctx.exception.status_code, 401)
            self.assertEqual(len(bridge.calls), calls_before)

    def test_07_production_in_memory_fallback_remains_disabled(self):
        self.assertFalse(config_mod.is_isolated_testing_mode(env="production", testing=False))
        with self.assertRaises(config_mod.ProductionTestModeConflictError):
            config_mod.assert_production_test_isolation(env="production", testing=True)


if __name__ == "__main__":
    unittest.main()
