import asyncio
import inspect
from typing import Any, Callable, List, Tuple
from fastapi import APIRouter, Depends, HTTPException

from app.auth import get_current_user
from app.permissions import is_manager, is_owner, role_v2_of
from app.routers import sales as sales_router
from app.routers import stock as stock_router
from app.routers import products as products_router
from app.routers import customers as customers_router
from app.routers import expenses as expenses_router
from app.routers import visits as visits_router
from app.routers import closing as closing_router
from app.routers import salary as salary_router
from app.routers import dashboard as dashboard_router
from app.routers import users as users_router
from app.routers import audit as audit_router
from app.routers import approvals as approvals_router

router = APIRouter(prefix="/api/workspace", tags=["Workspace"])

# Bounded worker concurrency prevents cold-cache 429 quota storms against Google Sheets
# while offloading synchronous gspread calls from FastAPI's async event loop.
WORKSPACE_READ_CONCURRENCY = 4


def _exec_workspace_loader(loader: Callable[[], Any]) -> Any:
    """Execute a synchronous or async workspace resource loader inside a worker thread."""
    res = loader()
    if inspect.isawaitable(res):
        return asyncio.run(res)
    return res


@router.get("")
async def load_workspace(current_user: dict = Depends(get_current_user)):
    """Bounded off-loop concurrent read for the signed-in screen so workspace hydrates reliably."""
    manager = is_manager(current_user)
    can_view_audit = is_owner(current_user) or role_v2_of(current_user) == "AUDITOR"

    # Use shared-cache helpers for stock summary, stock discrepancies, and approval requests
    # to prevent redundant fresh=True bursts against Google Sheets during workspace hydration.
    # Direct endpoints keep fresh=True, and confidential/security tabs (e.g. AuthUsers,
    # SalaryIncentives, LabourMaster) remain strictly uncached inside SheetsDatabase.
    named_loaders: List[Tuple[str, Callable[[], Any]]] = [
        ("products", lambda: products_router.list_products(current_user)),
        ("customers", lambda: customers_router.list_customers(current_user)),
        ("sales", lambda: sales_router.list_sales(current_user)),
        ("payments", lambda: sales_router.list_payments(current_user)),
        ("stock", lambda: stock_router._get_stock_summary_impl(current_user, fresh=False)),
        ("stock_transactions", lambda: stock_router.list_stock_transactions(250, current_user)),
        ("expenses", lambda: expenses_router.list_expenses(current_user)),
        ("visits", lambda: visits_router.list_shop_visits(current_user)),
        ("closings", lambda: closing_router.list_daily_closings(current_user)),
        ("salary", lambda: salary_router.list_salary_records(current_user)),
        ("stock_discrepancies", lambda: stock_router._list_stock_discrepancies_impl(current_user, fresh=False)),
        ("dashboard", lambda: dashboard_router.get_dashboard_metrics(current_user)),
    ]

    if manager:
        named_loaders.append(("users", lambda: users_router.list_users(current_user)))
        named_loaders.append(
            ("approval_requests", lambda: approvals_router._list_approval_requests_impl(current_user, fresh=False))
        )

    if can_view_audit:
        named_loaders.append(("audit_logs", lambda: audit_router.list_audit_logs(250, None, current_user)))

    semaphore = asyncio.Semaphore(WORKSPACE_READ_CONCURRENCY)

    async def _run_bounded(loader: Callable[[], Any]) -> Any:
        async with semaphore:
            return await asyncio.to_thread(_exec_workspace_loader, loader)

    results = await asyncio.gather(
        *(_run_bounded(loader) for _, loader in named_loaders),
        return_exceptions=True,
    )

    sync_errors = []
    values: dict = {
        "products": [],
        "customers": [],
        "sales": [],
        "payments": [],
        "stock": None,
        "stock_transactions": [],
        "expenses": [],
        "visits": [],
        "closings": [],
        "salary": [],
        "stock_discrepancies": [],
        "dashboard": None,
        "users": [],
        "audit_logs": [],
        "approval_requests": [],
    }

    for (resource, _), result in zip(named_loaders, results):
        if isinstance(result, HTTPException) and result.status_code == 403:
            # Expected least-privilege RBAC boundary for this role: do not pollute _sync_errors
            # or trigger a false PARTIAL_SYNC storage error banner.
            values[resource] = None if resource in {"stock", "dashboard"} else []
            continue
        if isinstance(result, BaseException):
            sync_errors.append({
                "resource": resource,
                "message": str(result) or result.__class__.__name__,
            })
            values[resource] = None
            continue
        values[resource] = result

    failed_resources = [e["resource"] for e in sync_errors]

    return {
        "_sync_errors": sync_errors,
        "_failed_resources": failed_resources,
        **values,
    }
