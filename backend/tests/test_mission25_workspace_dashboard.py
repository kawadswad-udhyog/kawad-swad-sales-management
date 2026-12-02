"""Mission 25 automated backend regression tests for workspace hydration, N+1 elimination,
bounded off-loop concurrency, and authoritative dashboard / general ledger metrics."""
import asyncio
import os
import sys
import threading
import time
import unittest
from contextlib import contextmanager
from unittest.mock import patch

os.environ.setdefault("SALES_TESTING", "1")
os.environ.setdefault("SALES_JWT_SECRET", "test-only-secret-do-not-use-for-deployment-32")

backend_dir = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
if backend_dir not in sys.path:
    sys.path.insert(0, backend_dir)

import tests  # noqa: F401 - initializes stdlib stubs when fastapi is absent

from fastapi import HTTPException
from app.accounting.chart_of_accounts import ACCOUNT_LOOKUP
from app.routers import dashboard as dashboard_router
from app.routers import sales as sales_router
from app.routers import workspace as workspace_router
from app.sheets import REQUIRED_TABS, SheetsDatabase, db
from app.timeutil import business_today

DEBIT_ACCT = next(code for code, meta in ACCOUNT_LOOKUP.items() if meta.get("normal_balance") == "DEBIT")
CREDIT_ACCT = next(code for code, meta in ACCOUNT_LOOKUP.items() if meta.get("normal_balance") == "CREDIT")


OWNER_USER = {
    "user_id": "USR-OWNER-1",
    "username": "owner",
    "full_name": "Owner Admin",
    "role": "OWNER_ADMIN",
    "active": True,
}

SALESMAN_USER = {
    "user_id": "USR-SM-1",
    "username": "salesman1",
    "full_name": "Field Salesman",
    "role": "FIELD_SALESMAN",
    "active": True,
}


def _empty_tables():
    tables = {tab: [] for tab in REQUIRED_TABS}
    tables.setdefault("JournalHeaders", [])
    tables.setdefault("JournalLines", [])
    tables.setdefault("Workers", [])
    tables.setdefault("WorkerAttendance", [])
    tables.setdefault("LabourMaster", [])
    tables.setdefault("LabourAttendance", [])
    tables.setdefault("ProductionStockLedger", [])
    return tables


@contextmanager
def _mock_db_tables(tables, *, delay_seconds=0.0, fail_tabs=None, call_log=None, concurrency_tracker=None):
    """Patch db.get_records so workspace & dashboard run deterministically against in-memory tab data."""
    fail_tabs = set(fail_tabs or [])
    lock = threading.Lock()
    active_count = [0]

    def fake_get_records(tab_name, fresh=False):
        if call_log is not None:
            with lock:
                call_log.append((tab_name, bool(fresh)))

        if concurrency_tracker is not None:
            with lock:
                active_count[0] += 1
                concurrency_tracker["max"] = max(concurrency_tracker.get("max", 0), active_count[0])
                concurrency_tracker["threads"].add(threading.get_ident())

        try:
            if delay_seconds > 0:
                time.sleep(delay_seconds)
            if tab_name in fail_tabs:
                raise RuntimeError(f"Simulated read failure for {tab_name}")
            return [dict(r) for r in tables.get(tab_name, [])]
        finally:
            if concurrency_tracker is not None:
                with lock:
                    active_count[0] -= 1

    with patch.object(db, "get_records", side_effect=fake_get_records):
        yield


class TestMission25WorkspaceAndDashboard(unittest.TestCase):
    def test_legitimate_empty_database_workspace_and_dashboard(self):
        """Post-reset empty operational tables with historical AuditLog hydrate cleanly without errors."""
        tables = _empty_tables()
        tables["AuditLog"] = [
            {
                "audit_id": "AUD-001",
                "timestamp": "2026-12-01T10:00:00+05:30",
                "actor_user_id": "USR-OWNER-1",
                "actor_role": "OWNER_ADMIN",
                "action": "OWNER_BOOTSTRAP_COMPLETED",
                "entity_type": "AuthUsers",
                "entity_id": "USR-OWNER-1",
                "details": "Initial owner bootstrap",
            }
        ]
        tables["Users"] = [
            {
                "user_id": "USR-OWNER-1",
                "full_name": "Owner Admin",
                "role": "OWNER_ADMIN",
                "mobile": "9999999999",
                "active": "true",
            }
        ]

        with _mock_db_tables(tables):
            payload = asyncio.run(workspace_router.load_workspace(OWNER_USER))

        self.assertEqual(payload["_sync_errors"], [])
        self.assertEqual(payload["_failed_resources"], [])
        self.assertEqual(payload["products"], [])
        self.assertEqual(payload["customers"], [])
        self.assertEqual(payload["sales"], [])
        self.assertEqual(payload["expenses"], [])
        self.assertEqual(len(payload["audit_logs"]), 1)

        dash = payload["dashboard"]
        self.assertIsNotNone(dash)
        self.assertEqual(dash.today_sales, 0.0)
        self.assertEqual(dash.monthly_sales, 0.0)
        self.assertEqual(dash.total_bills_today, 0)
        self.assertEqual(dash.total_bills_month, 0)
        self.assertEqual(dash.general_ledger_status, "NO_ENTRIES")
        self.assertTrue(dash.general_ledger_is_balanced)
        self.assertEqual(dash.general_ledger_entries_count, 0)

    def test_populated_database_monthly_sales_and_balanced_ledger(self):
        """Populated operational records hydrate accurately and compute authoritative monthly sales & balanced GL."""
        today = business_today()
        month_prefix = today[:7]
        earlier_this_month = f"{month_prefix}-01T10:00:00+05:30"
        today_ts = f"{today}T11:30:00+05:30"

        tables = _empty_tables()
        tables["Products"] = [
            {
                "product_id": "PRD-1",
                "sku": "KS-M-200",
                "product_name": "Moong Papad 200g",
                "category": "Papad",
                "pack_weight_g": 200,
                "selling_unit": "packet",
                "wholesale_rate": 60,
                "retail_rate": 75,
                "mrp": 85,
                "active": "true",
            }
        ]
        tables["Customers"] = [
            {
                "customer_id": "CUS-1",
                "customer_name": "Bikaner Kirana",
                "customer_type": "RETAIL",
                "mobile": "9876543210",
                "active": "true",
            }
        ]
        tables["Sales"] = [
            {
                "sale_id": "SAL-1",
                "bill_number": "INV-001",
                "sale_datetime": today_ts,
                "salesman_user_id": "USR-SM-1",
                "entered_by_user_id": "USR-OWNER-1",
                "customer_id": "CUS-1",
                "customer_name_snapshot": "Bikaner Kirana",
                "sales_type": "RETAIL",
                "subtotal": 1500,
                "discount_amount": 0,
                "bill_total": 1500,
                "paid_amount": 1500,
                "credit_due": 0,
                "payment_status": "PAID",
                "bill_status": "ISSUED",
                "txn_status": "COMPLETE",
            },
            {
                "sale_id": "SAL-2",
                "bill_number": "INV-002",
                "sale_datetime": earlier_this_month,
                "salesman_user_id": "USR-SM-1",
                "entered_by_user_id": "USR-OWNER-1",
                "customer_id": "CUS-1",
                "customer_name_snapshot": "Bikaner Kirana",
                "sales_type": "WHOLESALE",
                "subtotal": 3200,
                "discount_amount": 0,
                "bill_total": 3200,
                "paid_amount": 3200,
                "credit_due": 0,
                "payment_status": "PAID",
                "bill_status": "ISSUED",
                "txn_status": "COMPLETE",
            },
            {
                "sale_id": "SAL-CANCELLED",
                "bill_number": "INV-003",
                "sale_datetime": today_ts,
                "salesman_user_id": "USR-SM-1",
                "entered_by_user_id": "USR-OWNER-1",
                "customer_id": "CUS-1",
                "customer_name_snapshot": "Bikaner Kirana",
                "sales_type": "RETAIL",
                "subtotal": 999,
                "discount_amount": 0,
                "bill_total": 999,
                "paid_amount": 0,
                "credit_due": 0,
                "payment_status": "UNPAID",
                "bill_status": "CANCELLED",
                "txn_status": "COMPLETE",
            },
        ]
        tables["SaleItems"] = [
            {
                "sale_item_id": "SI-1",
                "sale_id": "SAL-1",
                "product_id": "PRD-1",
                "sku_snapshot": "KS-M-200",
                "product_name_snapshot": "Moong Papad 200g",
                "pack_weight_g_snapshot": 200,
                "quantity": 20,
                "unit_rate": 75,
                "line_total": 1500,
                "qualifying_kg": 4.0,
            }
        ]
        tables["Payments"] = [
            {
                "payment_id": "PAY-1",
                "sale_id": "SAL-1",
                "customer_id": "CUS-1",
                "payment_datetime": today_ts,
                "amount": 1500,
                "payment_method": "UPI",
                "collected_by_user_id": "USR-SM-1",
            }
        ]
        tables["Expenses"] = [
            {
                "expense_id": "EXP-1",
                "expense_date": today,
                "salesman_user_id": "USR-SM-1",
                "category": "FUEL",
                "amount": 300,
                "payment_source": "CASH",
                "approval_status": "PENDING",
            }
        ]
        tables["ApprovalRequests"] = [
            {
                "request_id": "APR-1",
                "request_type": "DISCOUNT",
                "status": "PENDING",
            }
        ]
        tables["JournalHeaders"] = [
            {
                "journal_id": "JRN-1",
                "journal_date": today,
                "status": "POSTED",
                "voucher_type": "SALES",
            }
        ]
        tables["JournalLines"] = [
            {
                "line_id": "JL-1",
                "journal_id": "JRN-1",
                "account_code": DEBIT_ACCT,
                "debit_amount": 1500.0,
                "credit_amount": 0.0,
            },
            {
                "line_id": "JL-2",
                "journal_id": "JRN-1",
                "account_code": CREDIT_ACCT,
                "debit_amount": 0.0,
                "credit_amount": 1500.0,
            },
        ]

        with _mock_db_tables(tables):
            payload = asyncio.run(workspace_router.load_workspace(OWNER_USER))

        self.assertEqual(payload["_sync_errors"], [])
        self.assertEqual(len(payload["products"]), 1)
        self.assertEqual(len(payload["customers"]), 1)
        # Cancelled bills are excluded by list_sales()
        self.assertEqual(len(payload["sales"]), 2)
        self.assertEqual(len(payload["expenses"]), 1)
        self.assertEqual(len(payload["approval_requests"]), 1)

        dash = payload["dashboard"]
        self.assertEqual(dash.monthly_sales, 4700.0)
        self.assertEqual(dash.total_bills_month, 2)
        self.assertEqual(dash.pending_expenses, 1)
        self.assertEqual(dash.general_ledger_status, "BALANCED")
        self.assertTrue(dash.general_ledger_is_balanced)
        self.assertEqual(dash.general_ledger_entries_count, 1)
        self.assertEqual(dash.general_ledger_difference, 0.0)

    def test_general_ledger_out_of_balance_and_unavailable_fail_closed(self):
        """Dashboard must report OUT_OF_BALANCE for unbalanced GL and UNAVAILABLE on error/non-accounting role."""
        today = business_today()
        tables = _empty_tables()
        tables["JournalHeaders"] = [
            {"journal_id": "JRN-BAD", "journal_date": today, "status": "POSTED"}
        ]
        tables["JournalLines"] = [
            {"line_id": "JL-1", "journal_id": "JRN-BAD", "account_code": DEBIT_ACCT, "debit_amount": 500.0, "credit_amount": 0.0},
            {"line_id": "JL-2", "journal_id": "JRN-BAD", "account_code": CREDIT_ACCT, "debit_amount": 0.0, "credit_amount": 420.0},
        ]

        with _mock_db_tables(tables):
            dash_owner = asyncio.run(dashboard_router.get_dashboard_metrics(OWNER_USER))
            dash_salesman = asyncio.run(dashboard_router.get_dashboard_metrics(SALESMAN_USER))

        self.assertEqual(dash_owner.general_ledger_status, "OUT_OF_BALANCE")
        self.assertFalse(dash_owner.general_ledger_is_balanced)
        self.assertAlmostEqual(dash_owner.general_ledger_difference, 80.0, places=2)
        self.assertEqual(dash_owner.general_ledger_entries_count, 1)

        # Non-accounting role should never receive a fake "BALANCED" status
        self.assertEqual(dash_salesman.general_ledger_status, "UNAVAILABLE")
        self.assertIsNone(dash_salesman.general_ledger_is_balanced)

        # Exception inside calculate_trial_balance must fail closed to UNAVAILABLE
        with _mock_db_tables(tables), patch.object(
            dashboard_router, "calculate_trial_balance", side_effect=RuntimeError("Sheets 429")
        ):
            dash_err = asyncio.run(dashboard_router.get_dashboard_metrics(OWNER_USER))

        self.assertEqual(dash_err.general_ledger_status, "UNAVAILABLE")
        self.assertIsNone(dash_err.general_ledger_is_balanced)

    def test_list_sales_eliminates_n_plus_1_payments_reads(self):
        """list_sales must fetch Payments once total regardless of how many sales rows exist."""
        today = business_today()
        tables = _empty_tables()
        tables["Sales"] = [
            {
                "sale_id": f"SAL-{i}",
                "bill_number": f"INV-{i:03d}",
                "sale_datetime": f"{today}T10:00:00+05:30",
                "salesman_user_id": "USR-SM-1",
                "entered_by_user_id": "USR-OWNER-1",
                "customer_id": "CUS-1",
                "customer_name_snapshot": "Shop",
                "sales_type": "RETAIL",
                "subtotal": 100,
                "discount_amount": 0,
                "bill_total": 100,
                "paid_amount": 100,
                "credit_due": 0,
                "payment_status": "PAID",
                "bill_status": "ISSUED",
                "txn_status": "COMPLETE",
            }
            for i in range(12)
        ]
        tables["Payments"] = [
            {
                "payment_id": f"PAY-{i}",
                "sale_id": f"SAL-{i}",
                "customer_id": "CUS-1",
                "payment_datetime": f"{today}T10:05:00+05:30",
                "amount": 100,
                "payment_method": "UPI",
                "reference_number": f"UTR-{i:03d}",
                "collected_by_user_id": "USR-SM-1",
            }
            for i in range(12)
        ]

        call_log = []
        with _mock_db_tables(tables, call_log=call_log):
            sales_out = asyncio.run(sales_router.list_sales(OWNER_USER))

        self.assertEqual(len(sales_out), 12)
        payments_calls = [entry for entry in call_log if entry[0] == "Payments"]
        self.assertEqual(len(payments_calls), 1, f"Expected 1 Payments read, got {len(payments_calls)}")
        for s in sales_out:
            self.assertEqual(s.payment_method, "UPI")
            self.assertTrue(s.payment_reference.startswith("UTR-"))

    def test_workspace_bounded_concurrency_and_non_blocking_event_loop(self):
        """Workspace loaders run off the event loop with concurrency bounded by WORKSPACE_READ_CONCURRENCY."""
        self.assertEqual(workspace_router.WORKSPACE_READ_CONCURRENCY, 4)
        tables = _empty_tables()
        tracker = {"max": 0, "threads": set()}
        main_thread_id = threading.get_ident()
        ticks = []

        async def _run():
            async def _ticker():
                for i in range(4):
                    ticks.append(i)
                    await asyncio.sleep(0.005)

            with _mock_db_tables(tables, delay_seconds=0.015, concurrency_tracker=tracker):
                ws_task = asyncio.create_task(workspace_router.load_workspace(OWNER_USER))
                tick_task = asyncio.create_task(_ticker())
                payload, _ = await asyncio.gather(ws_task, tick_task)
                return payload

        payload = asyncio.run(_run())
        self.assertEqual(payload["_sync_errors"], [])
        self.assertEqual(len(ticks), 4, "Event loop must stay responsive during workspace reads")
        self.assertLessEqual(
            tracker["max"],
            workspace_router.WORKSPACE_READ_CONCURRENCY,
            f"Concurrency exceeded cap: {tracker['max']}",
        )
        # Worker threads should not be the main event loop thread
        self.assertTrue(any(tid != main_thread_id for tid in tracker["threads"]))

    def test_partial_resource_failure_reports_sync_errors_and_preserves_healthy_data(self):
        """If one Sheets tab fails, workspace surfaces _sync_errors/_failed_resources while hydrating healthy tabs."""
        tables = _empty_tables()
        tables["Products"] = [
            {
                "product_id": "PRD-1",
                "sku": "KS-1",
                "product_name": "Chana Papad",
                "category": "Papad",
                "pack_weight_g": 200,
                "selling_unit": "packet",
                "wholesale_rate": 50,
                "retail_rate": 60,
                "mrp": 70,
                "active": "true",
            }
        ]
        tables["Customers"] = [
            {
                "customer_id": "CUS-1",
                "customer_name": "Store A",
                "customer_type": "RETAIL",
                "mobile": "9876543210",
                "active": "true",
            }
        ]

        with _mock_db_tables(tables, fail_tabs={"Expenses"}):
            payload = asyncio.run(workspace_router.load_workspace(OWNER_USER))

        self.assertIn("expenses", payload["_failed_resources"])
        self.assertIsNone(payload["expenses"])
        self.assertTrue(any(e["resource"] == "expenses" for e in payload["_sync_errors"]))
        # Healthy tabs remain hydrated
        self.assertEqual(len(payload["products"]), 1)
        self.assertEqual(len(payload["customers"]), 1)

    def test_disconnected_sheets_fails_closed_when_production_fallback_disabled(self):
        """When production fallback is disabled and Sheets is disconnected, get_records raises RuntimeError."""
        isolated = SheetsDatabase(connect_on_init=False)
        isolated.is_connected = False
        isolated.spreadsheet = None
        isolated.allow_in_memory_fallback = False
        isolated.last_connection_error = "Credentials unavailable"

        with patch.object(isolated, "_get_effective_shared_test_dir", return_value=None), \
             patch.object(isolated, "attempt_auto_reconnect", return_value=False):
            with self.assertRaises(RuntimeError) as ctx:
                isolated.get_records("Products")
        self.assertIn("Persistent storage is unavailable", str(ctx.exception))

        # And workspace surfaces the failure explicitly in _sync_errors without silently succeeding
        with patch.object(db, "get_records", side_effect=RuntimeError("Persistent storage is unavailable: Google Sheets is disconnected")):
            payload = asyncio.run(workspace_router.load_workspace(OWNER_USER))

        self.assertGreater(len(payload["_sync_errors"]), 0)
        self.assertIn("products", payload["_failed_resources"])
        self.assertIn("dashboard", payload["_failed_resources"])
        self.assertIsNone(payload["products"])
        self.assertIsNone(payload["dashboard"])

    def test_rbac_403_does_not_pollute_sync_errors(self):
        """Least-privilege 403 HTTPException from a sub-loader must not trigger a false sync error."""
        tables = _empty_tables()
        with _mock_db_tables(tables), patch.object(
            workspace_router.salary_router,
            "list_salary_records",
            side_effect=HTTPException(status_code=403, detail="Forbidden"),
        ):
            payload = asyncio.run(workspace_router.load_workspace(SALESMAN_USER))

        self.assertEqual(payload["_sync_errors"], [])
        self.assertEqual(payload["_failed_resources"], [])
        self.assertEqual(payload["salary"], [])


if __name__ == "__main__":
    unittest.main()
