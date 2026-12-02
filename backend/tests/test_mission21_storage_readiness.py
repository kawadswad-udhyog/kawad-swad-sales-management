"""Mission 21A automated backend tests for cold-start read resilience and unified persistent-write readiness."""
import asyncio
import json
import os
import sys
import threading
import time
import types
import unittest
from contextlib import contextmanager
from unittest.mock import MagicMock, patch

os.environ.setdefault("SALES_TESTING", "1")
os.environ.setdefault("SALES_JWT_SECRET", "test-only-secret-do-not-use-for-deployment-32")

backend_dir = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
if backend_dir not in sys.path:
    sys.path.insert(0, backend_dir)

import tests  # noqa: F401 - initializes stdlib stubs when fastapi is absent

import app.main as main_mod
import app.routers.v2_erp as v2_erp_mod
import app.sheets as sheets_mod
from app.apps_script_bridge import apps_script_bridge
from app.sheets import (
    DEFAULT_INIT_WAIT_TIMEOUT_SECONDS,
    REQUIRED_TABS,
    SheetsDatabase,
    compute_storage_readiness,
    db,
)


@contextmanager
def _patched_google_modules(fake_client, spreadsheet_id="sheet-m21-test"):
    sa_json = json.dumps({
        "type": "service_account",
        "project_id": "p",
        "private_key": "k",
        "client_email": "sa@p.iam.gserviceaccount.com",
    })
    fake_gspread = types.ModuleType("gspread")
    fake_gspread.authorize = lambda creds: fake_client

    fake_creds_cls = types.SimpleNamespace(
        from_service_account_info=lambda info, scopes=None: MagicMock(),
        from_service_account_file=lambda path, scopes=None: MagicMock(),
    )
    fake_sa_mod = types.ModuleType("google.oauth2.service_account")
    fake_sa_mod.Credentials = fake_creds_cls
    fake_oauth2_mod = types.ModuleType("google.oauth2")
    fake_oauth2_mod.service_account = fake_sa_mod
    fake_google_mod = types.ModuleType("google")
    fake_google_mod.oauth2 = fake_oauth2_mod

    with patch.object(sheets_mod, "SALES_GOOGLE_SPREADSHEET_ID", spreadsheet_id), \
         patch.object(sheets_mod, "SALES_GOOGLE_SERVICE_ACCOUNT_JSON", sa_json), \
         patch.dict(
             sys.modules,
             {
                 "gspread": fake_gspread,
                 "google": fake_google_mod,
                 "google.oauth2": fake_oauth2_mod,
                 "google.oauth2.service_account": fake_sa_mod,
             },
         ):
        yield


class _FakeWorksheet:
    def __init__(self, title, headers=None, rows=None):
        self.title = title
        self._headers = list(headers or ["id"])
        self._rows = list(rows or [])

    def row_values(self, row):
        return list(self._headers) if row == 1 else []

    def get_all_values(self):
        out = [list(self._headers)]
        for rec in self._rows:
            out.append([str(rec.get(h, "")) for h in self._headers])
        return out

    def get_all_records(self):
        return [dict(r) for r in self._rows]


class _FakeSpreadsheet:
    def __init__(self, sales_rows=None):
        self._tabs = {}
        for tab, cols in REQUIRED_TABS.items():
            rows = sales_rows if (tab == "Sales" and sales_rows is not None) else []
            self._tabs[tab] = _FakeWorksheet(tab, list(cols), rows)

    def worksheets(self):
        return list(self._tabs.values())

    def worksheet(self, name):
        if name not in self._tabs:
            raise KeyError(name)
        return self._tabs[name]


class TestMission21ColdStartReadResilience(unittest.TestCase):
    def _make_isolated_db(self):
        inst = SheetsDatabase(connect_on_init=False)
        inst.allow_in_memory_fallback = False
        return inst

    def test_08_get_records_waits_when_initialization_is_already_in_progress(self):
        """Test 8: get_records() waits boundedly on _connect_done_event while background init is in progress."""
        inst = self._make_isolated_db()
        self.assertEqual(inst._init_wait_timeout_seconds, DEFAULT_INIT_WAIT_TIMEOUT_SECONDS)
        self.assertEqual(DEFAULT_INIT_WAIT_TIMEOUT_SECONDS, 10.0)

        entered_open = threading.Event()
        release_open = threading.Event()
        open_calls = {"count": 0}
        fake_ss = _FakeSpreadsheet(sales_rows=[{"sale_id": "SALE-M21-008", "bill_total": "250"}])

        class ControlledWaitClient:
            http_client = MagicMock(timeout=None)

            def set_timeout(self, t):
                self.http_client.timeout = t

            def open_by_key(self, key):
                open_calls["count"] += 1
                entered_open.set()
                release_open.wait(timeout=5.0)
                return fake_ss

        with _patched_google_modules(ControlledWaitClient()):
            self.assertTrue(inst.start_background_init())
            self.assertTrue(entered_open.wait(timeout=2.0))
            self.assertEqual(inst.storage_init_status, "initializing")
            self.assertFalse(inst._connect_done_event.is_set())

            reader_started = threading.Event()
            reader_finished = threading.Event()
            captured = {}

            def reader():
                reader_started.set()
                try:
                    captured["rows"] = inst.get_records("Sales", fresh=True)
                except Exception as exc:
                    captured["exc"] = exc
                finally:
                    reader_finished.set()

            t = threading.Thread(target=reader)
            t.start()
            self.assertTrue(reader_started.wait(timeout=1.0))

            # Reader must remain blocked waiting on _connect_done_event while init is in progress
            time.sleep(0.12)
            self.assertTrue(t.is_alive(), "Reader should still be waiting on _connect_done_event")
            self.assertFalse(reader_finished.is_set(), "Reader must not fail immediately during in-flight init")
            self.assertEqual(open_calls["count"], 1, "Waiting reader must not start a second open_by_key call")

            release_open.set()
            inst._background_thread.join(timeout=2.0)
            t.join(timeout=2.0)
            self.assertFalse(t.is_alive())
            self.assertNotIn("exc", captured)
            self.assertEqual(len(captured.get("rows", [])), 1)
            self.assertEqual(captured["rows"][0]["sale_id"], "SALE-M21-008")

    def test_09_successful_initialization_releases_waiting_readers(self):
        """Test 9: Successful background initialization releases all concurrent waiting readers with live rows."""
        inst = self._make_isolated_db()
        entered_open = threading.Event()
        release_open = threading.Event()
        open_calls = {"count": 0}
        fake_ss = _FakeSpreadsheet(sales_rows=[{"sale_id": "SALE-M21-009", "bill_total": "450"}])

        class ControlledSuccessClient:
            http_client = MagicMock(timeout=None)

            def set_timeout(self, t):
                self.http_client.timeout = t

            def open_by_key(self, key):
                open_calls["count"] += 1
                entered_open.set()
                release_open.wait(timeout=5.0)
                return fake_ss

        with _patched_google_modules(ControlledSuccessClient()):
            self.assertTrue(inst.start_background_init())
            self.assertTrue(entered_open.wait(timeout=2.0))
            self.assertEqual(inst.storage_init_status, "initializing")

            reader_results = []
            reader_errors = []
            reader_started = [threading.Event() for _ in range(3)]

            def reader(idx):
                reader_started[idx].set()
                try:
                    rows = inst.get_records("Sales", fresh=True)
                    reader_results.append(rows)
                except Exception as exc:
                    reader_errors.append(exc)

            threads = [threading.Thread(target=reader, args=(i,)) for i in range(3)]
            for t in threads:
                t.start()
            for ev in reader_started:
                self.assertTrue(ev.wait(timeout=1.0))

            time.sleep(0.1)
            for t in threads:
                self.assertTrue(t.is_alive(), "All concurrent readers should be waiting for init completion")

            # Release background init so it succeeds and signals _connect_done_event
            release_open.set()
            inst._background_thread.join(timeout=2.0)
            for t in threads:
                t.join(timeout=2.0)
                self.assertFalse(t.is_alive())

            self.assertEqual(inst.storage_init_status, "connected")
            self.assertTrue(inst._connect_done_event.is_set())
            self.assertEqual(reader_errors, [])
            self.assertEqual(len(reader_results), 3)
            for rows in reader_results:
                self.assertEqual(len(rows), 1)
                self.assertEqual(rows[0]["sale_id"], "SALE-M21-009")
            self.assertEqual(open_calls["count"], 1)

    def test_10_failed_initialization_preserves_fail_closed_behavior(self):
        """Test 10: Waiting reader fails closed with RuntimeError when in-flight initialization fails."""
        inst = self._make_isolated_db()
        entered_open = threading.Event()
        release_open = threading.Event()
        open_calls = {"count": 0}

        class ControlledFailingClient:
            http_client = MagicMock(timeout=None)

            def set_timeout(self, t):
                self.http_client.timeout = t

            def open_by_key(self, key):
                open_calls["count"] += 1
                entered_open.set()
                release_open.wait(timeout=5.0)
                raise RuntimeError("Simulated Google Sheets auth failure")

        with _patched_google_modules(ControlledFailingClient()):
            self.assertTrue(inst.start_background_init())
            self.assertTrue(entered_open.wait(timeout=2.0))

            captured = {}

            def reader():
                try:
                    captured["rows"] = inst.get_records("Sales", fresh=True)
                except Exception as exc:
                    captured["exc"] = exc

            t = threading.Thread(target=reader)
            t.start()
            time.sleep(0.08)
            self.assertTrue(t.is_alive())

            release_open.set()
            inst._background_thread.join(timeout=2.0)
            t.join(timeout=2.0)

            self.assertNotIn("rows", captured)
            self.assertIsInstance(captured.get("exc"), RuntimeError)
            self.assertIn("Persistent storage is unavailable", str(captured["exc"]))
            self.assertEqual(inst.storage_init_status, "failed")
            self.assertEqual(open_calls["count"], 1)

    def test_11_timeout_waiting_for_hung_init_preserves_fail_closed_behavior(self):
        """Test 11: Bounded timeout releases waiting reader fail-closed if background init stays hung."""
        inst = self._make_isolated_db()
        inst._init_wait_timeout_seconds = 0.20

        entered_open = threading.Event()
        release_open = threading.Event()
        open_calls = {"count": 0}

        class HungClient:
            http_client = MagicMock(timeout=None)

            def set_timeout(self, t):
                self.http_client.timeout = t

            def open_by_key(self, key):
                open_calls["count"] += 1
                entered_open.set()
                release_open.wait(timeout=5.0)
                return _FakeSpreadsheet()

        with _patched_google_modules(HungClient()):
            self.assertTrue(inst.start_background_init())
            self.assertTrue(entered_open.wait(timeout=2.0))

            t0 = time.monotonic()
            try:
                with self.assertRaises(RuntimeError) as ctx:
                    inst.get_records("Sales", fresh=True)
                elapsed = time.monotonic() - t0
                self.assertIn("Persistent storage is unavailable", str(ctx.exception))
                self.assertGreaterEqual(elapsed, 0.15)
                self.assertLess(elapsed, 1.5)
                self.assertEqual(open_calls["count"], 1)
            finally:
                release_open.set()
                inst._background_thread.join(timeout=2.0)

    def test_12_no_competing_initialization_thread_created_during_in_flight_wait(self):
        """Test 12: Waiting readers never spawn a competing sheets-init thread or second authorize call."""
        inst = self._make_isolated_db()
        entered_open = threading.Event()
        release_open = threading.Event()
        authorize_calls = {"count": 0}
        fake_ss = _FakeSpreadsheet(sales_rows=[{"sale_id": "SALE-SINGLE-1", "bill_total": "100"}])

        class SingleFlightClient:
            http_client = MagicMock(timeout=None)

            def set_timeout(self, t):
                self.http_client.timeout = t

            def open_by_key(self, key):
                authorize_calls["count"] += 1
                entered_open.set()
                release_open.wait(timeout=5.0)
                return fake_ss

        with _patched_google_modules(SingleFlightClient()):
            self.assertTrue(inst.start_background_init())
            self.assertTrue(entered_open.wait(timeout=2.0))
            original_bg_thread = inst._background_thread

            errors = []

            def reader():
                try:
                    inst.get_records("Sales", fresh=True)
                except Exception as exc:
                    errors.append(exc)

            readers = [threading.Thread(target=reader) for _ in range(4)]
            for r in readers:
                r.start()
            time.sleep(0.1)

            # Verify no second sheets-init thread exists and background thread identity is unchanged
            sheets_init_threads = [t for t in threading.enumerate() if t.name == "sheets-init" and t.is_alive()]
            self.assertEqual(len(sheets_init_threads), 1)
            self.assertIs(inst._background_thread, original_bg_thread)
            self.assertEqual(authorize_calls["count"], 1)

            release_open.set()
            original_bg_thread.join(timeout=2.0)
            for r in readers:
                r.join(timeout=2.0)

            self.assertEqual(errors, [])
            self.assertEqual(authorize_calls["count"], 1)


class TestMission21ReadinessConsistency(unittest.TestCase):
    def setUp(self):
        self.orig_connected = db.is_connected
        self.orig_spreadsheet = db.spreadsheet
        self.orig_fallback = db.allow_in_memory_fallback
        self.orig_last_err = db.last_connection_error
        self.orig_in_progress = db._connect_in_progress
        self.orig_failures = db._consecutive_failures
        self.owner = {"user_id": "USR-OWNER", "role": "OWNER"}

    def tearDown(self):
        db.is_connected = self.orig_connected
        db.spreadsheet = self.orig_spreadsheet
        db.allow_in_memory_fallback = self.orig_fallback
        db.last_connection_error = self.orig_last_err
        db._connect_in_progress = self.orig_in_progress
        db._consecutive_failures = self.orig_failures

    def _collect_all_endpoint_readiness(self, *, reconnect_succeeds=None):
        pub = main_mod.health_check()
        det = main_mod.health_details(current_user=self.owner)
        caps = asyncio.run(v2_erp_mod.get_erp_capabilities(current_user=self.owner))
        endpoints = {
            "/health": pub,
            "/health/details": det,
            "/api/v2/meta/capabilities": caps,
        }
        if reconnect_succeeds is not None:
            with patch.object(db, "reconnect", return_value=reconnect_succeeds):
                rec = main_mod.health_reconnect(current_user=self.owner)
            endpoints["/health/reconnect"] = rec
        return endpoints

    def test_13_all_health_and_capabilities_endpoints_report_consistent_readiness(self):
        """Test 13: /health, /health/details, /health/reconnect, and /api/v2/meta/capabilities stay 100% aligned."""
        fake_ss = _FakeSpreadsheet()
        scenarios = [
            ("not_started", False, None, False, 0, None, True, False),
            ("initializing", False, None, True, 0, None, True, False),
            ("failed", False, None, False, 1, "Connection refused", True, False),
            ("connected_bridge_ready", True, fake_ss, False, 0, None, True, True),
            ("connected_missing_spreadsheet", True, None, False, 0, None, True, False),
        ]

        for label, connected, ss, in_prog, failures, err, bridge_ok, expected_writes in scenarios:
            with self.subTest(scenario=label):
                db.is_connected = connected
                db.spreadsheet = ss
                db._connect_in_progress = in_prog
                db._consecutive_failures = failures
                db.last_connection_error = err

                with patch.object(apps_script_bridge, "is_configured", return_value=bridge_ok):
                    shared = compute_storage_readiness(db)
                    endpoints = self._collect_all_endpoint_readiness(reconnect_succeeds=connected)

                self.assertEqual(shared["persistent_writes_enabled"], expected_writes)
                for name, payload in endpoints.items():
                    self.assertEqual(
                        payload["google_sheets_connected"],
                        shared["google_sheets_connected"],
                        f"{name} google_sheets_connected mismatch in {label}",
                    )
                    self.assertEqual(
                        payload["storage_init_status"],
                        shared["storage_init_status"],
                        f"{name} storage_init_status mismatch in {label}",
                    )
                    self.assertEqual(
                        payload["persistent_writes_enabled"],
                        expected_writes,
                        f"{name} persistent_writes_enabled mismatch in {label}",
                    )
                    self.assertEqual(
                        payload["apps_script_bridge_configured"],
                        bridge_ok,
                        f"{name} apps_script_bridge_configured mismatch in {label}",
                    )

                # Nested google_sheets object in /health/details must also match
                det_gs = endpoints["/health/details"]["google_sheets"]
                self.assertEqual(det_gs["connected"], shared["google_sheets_connected"])
                self.assertEqual(det_gs["persistent_writes_enabled"], expected_writes)
                self.assertEqual(det_gs["init_status"], shared["storage_init_status"])

    def test_14_bridge_unconfigured_keeps_persistent_writes_disabled_across_all_endpoints(self):
        """Test 14: Even when Google Sheets is connected, unconfigured Apps Script bridge keeps persistent_writes_enabled=False."""
        db.is_connected = True
        db.spreadsheet = _FakeSpreadsheet()
        db._connect_in_progress = False
        db._consecutive_failures = 0
        db.last_connection_error = None

        with patch.object(apps_script_bridge, "is_configured", return_value=False):
            endpoints = self._collect_all_endpoint_readiness(reconnect_succeeds=True)

        for name, payload in endpoints.items():
            self.assertTrue(payload["google_sheets_connected"], f"{name} should show Sheets connected")
            self.assertEqual(payload["storage_init_status"], "connected", f"{name} should show init connected")
            self.assertFalse(payload["apps_script_bridge_configured"], f"{name} should show bridge unconfigured")
            self.assertFalse(
                payload["persistent_writes_enabled"],
                f"{name} MUST keep persistent_writes_enabled=False when Apps Script bridge is unconfigured",
            )


if __name__ == "__main__":
    unittest.main()
