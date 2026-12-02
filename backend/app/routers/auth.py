import asyncio
from datetime import datetime, timezone
import hashlib
import hmac
import time
import uuid
from typing import Dict, List, Optional
from fastapi import APIRouter, HTTPException, status, Depends, BackgroundTasks, Request
from fastapi.security import HTTPAuthorizationCredentials
from pydantic import BaseModel, Field

from app.apps_script_bridge import apps_script_bridge
from app.config import (
    INACTIVITY_TIMEOUT_SECONDS,
    MAX_SESSION_HOURS,
    SALES_LOGIN_MAX_ATTEMPTS,
    SALES_LOGIN_LOCKOUT_SECONDS,
    SALES_OWNER_BOOTSTRAP_MAX_ATTEMPTS,
    SALES_OWNER_BOOTSTRAP_LOCKOUT_SECONDS,
    get_owner_bootstrap_config,
)
from app.models import (
    LoginRequest,
    OwnerBootstrapStatusResponse,
    OwnerSetupRequest,
    OwnerSetupResponse,
    TokenResponse,
)
from app.sheets import db
from app.auth import (
    verify_password,
    create_access_token,
    decode_access_token,
    get_current_user,
    hash_password,
    is_account_active,
    is_account_deactivated,
    password_needs_reset,
    revoke_token,
    revoke_all_user_sessions,
    require_sheets_connection,
    resolve_user_full_name,
    _validate_authoritative_role,
    _REVOKED_TOKENS,
    _USER_REVOKED_AT,
    _token_identifier,
    security,
)
from app.accounting.transaction_coordinator import tx_coordinator
from app.permissions import ui_role, role_v2_of
from app.timeutil import now_iso
from app.transaction_safety import CoordinatorDurabilityError
from app.user_service import execute_bootstrap_first_owner

router = APIRouter(tags=["Authentication"])

# In-memory brute force protection tracking failed logins per username
_LOGIN_ATTEMPTS: Dict[str, List[float]] = {}
_MAX_FAILED_ATTEMPTS = SALES_LOGIN_MAX_ATTEMPTS
_LOCKOUT_WINDOW_SECONDS = SALES_LOGIN_LOCKOUT_SECONDS

# Strict durable brute-force limits for one-time owner bootstrap verification
# (persisted in SQLite WAL via tx_coordinator across workers and process restarts)
_BOOTSTRAP_MAX_FAILED_ATTEMPTS = SALES_OWNER_BOOTSTRAP_MAX_ATTEMPTS
_BOOTSTRAP_LOCKOUT_SECONDS = SALES_OWNER_BOOTSTRAP_LOCKOUT_SECONDS


def _format_lockout_duration(seconds: float) -> str:
    secs = max(1, int(round(seconds)))
    if secs % 60 == 0:
        mins = secs // 60
        return f"{mins} minute" if mins == 1 else f"{mins} minutes"
    return f"{secs} seconds"


class ChangePasswordRequest(BaseModel):
    current_password: str
    new_password: str = Field(min_length=8, max_length=128)


def _token_for(row: dict) -> TokenResponse:
    raw_user_id = str(row.get("user_id") or "").strip()
    raw_username = str(row.get("username") or "").strip()
    user_id = raw_user_id or raw_username
    if not user_id:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Account identity is incomplete in AuthUsers. Access denied.",
        )
    username = raw_username or user_id
    authoritative_role = _validate_authoritative_role(row.get("role"), user_id)
    role = ui_role(authoritative_role)
    full_name = resolve_user_full_name(user_id, auth_row=row, fallback=raw_username or user_id)
    must_change = str(row.get("must_change_password", "false")).strip().lower() == "true"
    session_id = str(uuid.uuid4())
    token = create_access_token({
        "sub": user_id,
        "user_id": user_id,
        "username": username,
        "full_name": full_name,
        "role": authoritative_role,
        "must_change_password": must_change,
        "sid": session_id,
    })
    decoded = decode_access_token(token) or {}
    expires_at_iso = None
    if decoded.get("exp"):
        expires_at_iso = datetime.fromtimestamp(float(decoded["exp"]), tz=timezone.utc).isoformat()
    return TokenResponse(
        access_token=token,
        token_type="bearer",
        user_id=user_id,
        username=username,
        full_name=full_name,
        role=role,
        must_change_password=must_change,
        session_id=session_id,
        expires_at=expires_at_iso,
        max_session_seconds=MAX_SESSION_HOURS * 3600,
        inactivity_timeout_seconds=INACTIVITY_TIMEOUT_SECONDS,
    )


@router.get("/api/auth/bootstrap-status", response_model=OwnerBootstrapStatusResponse)
@router.get("/auth/bootstrap-status", response_model=OwnerBootstrapStatusResponse)
async def get_owner_bootstrap_status():
    """
    Safe read-only status endpoint indicating whether initial First-Owner setup is
    required and whether the server's one-time bootstrap window is currently enabled.

    Fails closed when storage cannot be verified and NEVER exposes secrets, hashes,
    usernames, emails, or user directory details.
    """
    try:
        users_rows = db.get_records("Users", fresh=True)
        auth_rows = db.get_records("AuthUsers", fresh=True)
    except Exception:
        return OwnerBootstrapStatusResponse(
            initialized=True,
            bootstrap_enabled=False,
            status="STORAGE_UNAVAILABLE",
            error_code="STORAGE_UNAVAILABLE",
            message="Unable to verify account initialization status from Google Sheets storage.",
            storage_ready=False,
        )

    if not isinstance(users_rows, list) or not isinstance(auth_rows, list):
        return OwnerBootstrapStatusResponse(
            initialized=True,
            bootstrap_enabled=False,
            status="STORAGE_UNAVAILABLE",
            error_code="STORAGE_MALFORMED",
            message="Authentication storage returned malformed data. Initialization status locked.",
            storage_ready=False,
        )

    has_users = any(isinstance(r, dict) and any(str(v or "").strip() for v in r.values()) for r in users_rows)
    has_auth = any(isinstance(r, dict) and any(str(v or "").strip() for v in r.values()) for r in auth_rows)
    if has_users or has_auth:
        return OwnerBootstrapStatusResponse(
            initialized=True,
            bootstrap_enabled=False,
            status="INITIALIZED",
            error_code=None,
            message="System is initialized. Sign in with your assigned credentials.",
            storage_ready=True,
        )

    cfg = get_owner_bootstrap_config()
    if cfg.get("ready"):
        return OwnerBootstrapStatusResponse(
            initialized=False,
            bootstrap_enabled=True,
            status="BOOTSTRAP_READY",
            error_code=None,
            message="No accounts exist yet. One-time First Owner initialization is enabled with the server bootstrap token.",
            storage_ready=True,
        )

    return OwnerBootstrapStatusResponse(
        initialized=False,
        bootstrap_enabled=False,
        status="BOOTSTRAP_DISABLED",
        error_code=str(cfg.get("error_code") or "OWNER_BOOTSTRAP_DISABLED"),
        message="No accounts exist yet. Enable the one-time owner bootstrap window in server environment variables to initialize the First Owner account.",
        storage_ready=True,
    )


@router.post("/api/auth/login", response_model=TokenResponse)
@router.post("/auth/login", response_model=TokenResponse)
async def login(req: LoginRequest, background_tasks: BackgroundTasks):
    username = req.username.strip().lower()
    if not username or not req.password:
        raise HTTPException(status_code=401, detail="Invalid username or password")

    # Brute-force rate limiting check
    now_ts = time.time()
    past_attempts = [t for t in _LOGIN_ATTEMPTS.get(username, []) if now_ts - t < _LOCKOUT_WINDOW_SECONDS]
    _LOGIN_ATTEMPTS[username] = past_attempts
    if len(past_attempts) >= _MAX_FAILED_ATTEMPTS:
        duration_label = _format_lockout_duration(_LOCKOUT_WINDOW_SECONDS)
        raise HTTPException(
            status_code=getattr(status, "HTTP_429_TOO_MANY_REQUESTS", 429),
            detail=f"Account temporarily locked due to repeated failed login attempts. Please wait {duration_label} before trying again.",
        )

    try:
        auth_records = await asyncio.to_thread(db.get_records, "AuthUsers", fresh=True)
    except Exception as exc:
        err_str = str(exc).lower()
        if "429" in err_str or "quota" in err_str:
            raise HTTPException(
                status_code=getattr(status, "HTTP_429_TOO_MANY_REQUESTS", 429),
                detail="Google Sheets API quota temporarily exceeded. Please wait 10-15 seconds and try signing in again.",
            )
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Could not verify login credentials with Google Sheets.",
        )
    if not isinstance(auth_records, list):
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Authentication store returned malformed data. Access denied.",
        )
    if not auth_records:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="No login accounts exist yet. The owner must initialize the first Owner account using the governed one-time bootstrap utility. Public registration and passwordless login are disabled.",
        )

    matching_accounts = []
    for auth in auth_records:
        if not isinstance(auth, dict):
            raise HTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                detail="Authentication store contains malformed records. Access denied.",
            )
        if str(auth.get("username", "")).strip().lower() == username:
            matching_accounts.append(auth)

    if len(matching_accounts) > 1:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Ambiguous login identity detected in AuthUsers. Sign-in blocked until resolved by Owner.",
        )

    match = None
    if matching_accounts:
        auth = matching_accounts[0]
        if not is_account_active(auth.get("active")):
            raise HTTPException(status_code=403, detail="Account is deactivated or inactive")
        stored = str(auth.get("password_hash", ""))
        if password_needs_reset(stored):
            raise HTTPException(
                status_code=403,
                detail="This account still has a legacy password and cannot sign in. An owner must set a new password with backend/scripts/reset_password.py.",
            )
        if verify_password(req.password, stored):
            match = auth
        else:
            past_attempts.append(now_ts)
            _LOGIN_ATTEMPTS[username] = past_attempts
            raise HTTPException(status_code=401, detail="Invalid username or password")

    if not match:
        past_attempts.append(now_ts)
        _LOGIN_ATTEMPTS[username] = past_attempts
        raise HTTPException(status_code=401, detail="Invalid username or password")

    # Validate authoritative role BEFORE minting token (AUTH-02: never default missing/invalid role).
    token_resp = _token_for(match)

    # Clear failed attempts on successful login
    _LOGIN_ATTEMPTS.pop(username, None)

    background_tasks.add_task(
        db.log_audit,
        actor=match.get("user_id"),
        action="LOGIN",
        entity_type="AuthUsers",
        entity_id=str(match.get("user_id")),
        reason="User successfully authenticated",
    )
    return token_resp


@router.post("/api/auth/logout")
@router.post("/auth/logout")
async def logout(
    credentials: Optional[HTTPAuthorizationCredentials] = Depends(security),
    current_user: dict = Depends(get_current_user),
):
    user_id = str(current_user.get("user_id") or "")
    session_id = str(current_user.get("sid") or "")
    persisted = True
    if credentials and credentials.credentials:
        persisted = revoke_token(
            credentials.credentials,
            user_id,
            reason="User logged out",
            actor_role=str(current_user.get("role") or ""),
        )
    db.log_audit(user_id, "LOGOUT", "AuthUsers", user_id, reason="User logged out and single-device session revoked")
    if not persisted:
        return {
            "ok": True,
            "persisted": False,
            "session_id": session_id,
            "warning": "Token revoked in local process memory only; persistent RevokedTokens bridge write did not confirm.",
            "message": "Signed out locally; persistent cross-worker revocation could not be confirmed.",
        }
    return {
        "ok": True,
        "message": "Signed out and session revoked successfully",
        "persisted": True,
        "session_id": session_id,
    }


@router.post("/api/auth/logout-all")
@router.post("/auth/logout-all")
async def logout_all_devices(
    credentials: Optional[HTTPAuthorizationCredentials] = Depends(security),
    current_user: dict = Depends(get_current_user),
):
    """Invalidate every active session for the authenticated user across all devices."""
    user_id = str(current_user.get("user_id") or "")
    session_id = str(current_user.get("sid") or "")
    actor_role = str(current_user.get("role") or "")
    if credentials and credentials.credentials:
        raw_token = credentials.credentials
        token_id = _token_identifier(raw_token, current_user)
        _REVOKED_TOKENS.add(token_id)
        _REVOKED_TOKENS.add(raw_token)
    persisted = revoke_all_user_sessions(
        user_id=user_id,
        reason="User logged out from all devices",
        raise_on_failure=False,
        actor_user_id=user_id,
        actor_role=actor_role,
    )
    db.log_audit(
        user_id,
        "LOGOUT_ALL_DEVICES",
        "AuthUsers",
        user_id,
        reason="User logged out from all devices and revoked all sessions",
    )
    if not persisted:
        return {
            "ok": True,
            "persisted": False,
            "all_devices_revoked": True,
            "session_id": session_id,
            "warning": "All sessions were revoked in server memory, but persistent AuthUsers revocation could not be confirmed. If the server restarts before storage recovers, please sign out from all devices again.",
            "message": "Signed out from all devices in server memory; persistent storage revocation could not be confirmed.",
        }
    return {
        "ok": True,
        "persisted": True,
        "all_devices_revoked": True,
        "session_id": session_id,
        "message": "Signed out from all devices and revoked all active sessions.",
    }


@router.get("/api/auth/me")
@router.get("/auth/me")
async def get_me(current_user: dict = Depends(get_current_user)):
    expires_at_iso = None
    if current_user.get("exp"):
        try:
            expires_at_iso = datetime.fromtimestamp(float(current_user["exp"]), tz=timezone.utc).isoformat()
        except (TypeError, ValueError):
            expires_at_iso = None
    return {
        "user_id": current_user.get("user_id"),
        "full_name": current_user.get("full_name"),
        "username": current_user.get("username"),
        "role": ui_role(str(current_user.get("role") or "")),
        "must_change_password": bool(current_user.get("must_change_password")),
        "session_id": str(current_user.get("sid") or ""),
        "expires_at": expires_at_iso,
        "max_session_seconds": MAX_SESSION_HOURS * 3600,
        "inactivity_timeout_seconds": INACTIVITY_TIMEOUT_SECONDS,
    }


@router.post("/api/auth/change-password", dependencies=[Depends(require_sheets_connection)])
async def change_password(req: ChangePasswordRequest, request: Request, current_user: dict = Depends(get_current_user)):
    user_id = str(current_user.get("user_id") or "").strip()
    if not user_id:
        raise HTTPException(status_code=401, detail="Authenticated user identity is missing user_id.")
    rows = db.get_records("AuthUsers", fresh=True)
    if not isinstance(rows, list):
        raise HTTPException(status_code=503, detail="Unable to verify account credentials from AuthUsers.")
    matches = []
    for row in rows:
        if not isinstance(row, dict):
            raise HTTPException(status_code=503, detail="AuthUsers contains malformed records. Password change blocked.")
        if str(row.get("user_id") or "").strip() == user_id:
            matches.append(row)
    if len(matches) > 1:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Ambiguous identity: Multiple authentication records exist for this account. Password change blocked.",
        )
    if not matches:
        raise HTTPException(status_code=404, detail="Login account not found")
    match = matches[0]
    if not verify_password(req.current_password, str(match.get("password_hash", ""))):
        raise HTTPException(status_code=401, detail="Current password is incorrect")
    if req.new_password == req.current_password:
        raise HTTPException(status_code=422, detail="Choose a different password")

    revoke_ts = now_iso()
    res = apps_script_bridge.delegate_governed_write(
        action="CHANGE_PASSWORD",
        target_tab="AuthUsers",
        payload={
            "user_id": user_id,
            "password_hash": hash_password(req.new_password),
            "must_change_password": "false",
            "sessions_revoked_at": revoke_ts,
            "revoke_all_sessions": True,
        },
        request=request,
        actor_user_id=user_id,
        actor_role=role_v2_of(current_user),
        id_field="user_id",
        invalidate_tabs=["AuthUsers"],
    )
    _USER_REVOKED_AT[user_id.strip().lower()] = time.time()
    db.log_audit(user_id, "CHANGE_PASSWORD", "AuthUsers", user_id, reason="User changed password and invalidated prior sessions")
    return {"ok": True, **res}


@router.post(
    "/api/auth/bootstrap-owner",
    response_model=OwnerSetupResponse,
    status_code=status.HTTP_201_CREATED,
    dependencies=[Depends(require_sheets_connection)],
)
async def bootstrap_first_owner(req: OwnerSetupRequest, request: Request):
    """
    Gated one-time First-Owner initialization endpoint (NOT public registration).

    Security controls:
    - Disabled fail-closed unless SALES_OWNER_BOOTSTRAP_ENABLED=true,
      SALES_OWNER_BOOTSTRAP_SECRET (>= 32 chars, unique), and unexpired
      SALES_OWNER_BOOTSTRAP_EXPIRES_AT (ISO-8601 UTC) are set in server environment.
    - Requires matching X-KS-Bootstrap-Token header (constant-time verified; never via query string).
    - Requires explicit X-KS-Idempotency-Key header for replay & conflict protection.
    - Rate-limited to prevent secret guessing.
    - Enforces zero existing rows in BOTH Users and AuthUsers before delegating to Apps Script.
    - Never stores plain-text passwords or exposes secrets/hashes in responses or logs.
    """
    try:
        is_locked, _ = tx_coordinator.is_owner_bootstrap_rate_limited(
            max_attempts=_BOOTSTRAP_MAX_FAILED_ATTEMPTS,
            window_seconds=_BOOTSTRAP_LOCKOUT_SECONDS,
        )
    except CoordinatorDurabilityError as dur_exc:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail={
                "status": "REJECTED",
                "error_code": dur_exc.error_code,
                "message": "Durable bootstrap rate-limit coordinator unavailable; initialization blocked fail-closed.",
                "retryable": False,
            },
        ) from dur_exc

    if is_locked:
        duration_label = _format_lockout_duration(_BOOTSTRAP_LOCKOUT_SECONDS)
        raise HTTPException(
            status_code=getattr(status, "HTTP_429_TOO_MANY_REQUESTS", 429),
            detail={
                "status": "REJECTED",
                "error_code": "OWNER_BOOTSTRAP_RATE_LIMITED",
                "message": f"Bootstrap temporarily locked due to repeated invalid attempts. Wait {duration_label}.",
                "retryable": False,
            },
        )

    def _record_bootstrap_failure_safe(reason: str) -> None:
        try:
            tx_coordinator.record_owner_bootstrap_failure(
                window_seconds=_BOOTSTRAP_LOCKOUT_SECONDS,
                reason=reason,
            )
        except CoordinatorDurabilityError as dur_exc:
            raise HTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                detail={
                    "status": "REJECTED",
                    "error_code": dur_exc.error_code,
                    "message": "Durable bootstrap rate-limit coordinator unavailable; initialization blocked fail-closed.",
                    "retryable": False,
                },
            ) from dur_exc

    # Reject any attempt to pass bootstrap token via URL query parameters
    query_params = getattr(request, "query_params", None) or {}
    if any(k.lower() in {"bootstrap_token", "token", "secret"} for k in query_params.keys()):
        _record_bootstrap_failure_safe("TOKEN_IN_QUERY")
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail={
                "status": "REJECTED",
                "error_code": "BOOTSTRAP_TOKEN_IN_QUERY_FORBIDDEN",
                "message": "Bootstrap token must never be transmitted in URL query parameters.",
                "retryable": False,
            },
        )

    cfg = get_owner_bootstrap_config()
    if not cfg.get("ready"):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail={
                "status": "REJECTED",
                "error_code": cfg.get("error_code", "OWNER_BOOTSTRAP_DISABLED"),
                "message": cfg.get("message", "First-owner initialization is disabled."),
                "retryable": False,
            },
        )

    headers = getattr(request, "headers", None) or {}
    provided_token = str(
        headers.get("X-KS-Bootstrap-Token")
        or headers.get("x-ks-bootstrap-token")
        or ""
    ).strip()
    configured_secret = str(cfg.get("secret") or "")

    if not provided_token or not hmac.compare_digest(
        provided_token.encode("utf-8"),
        configured_secret.encode("utf-8"),
    ):
        _record_bootstrap_failure_safe("INVALID_TOKEN")
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail={
                "status": "REJECTED",
                "error_code": "INVALID_OWNER_BOOTSTRAP_TOKEN",
                "message": "Invalid or missing one-time owner bootstrap authority token.",
                "retryable": False,
            },
        )

    idempotency_key = apps_script_bridge.extract_request_nonce(request=request)
    if not idempotency_key:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail={
                "status": "REJECTED",
                "error_code": "MISSING_IDEMPOTENCY_NONCE",
                "message": "Header X-KS-Idempotency-Key is mandatory for one-time owner bootstrap.",
                "retryable": False,
            },
        )

    token_digest = hashlib.sha256(provided_token.encode("utf-8")).hexdigest()
    provided_token = ""
    configured_secret = ""

    result = execute_bootstrap_first_owner(
        username=req.username,
        full_name=req.full_name,
        password=req.password,
        bootstrap_token_digest=token_digest,
        bootstrap_expires_at=str(cfg.get("expires_at") or ""),
        email=req.email or "",
        mobile=req.mobile or "",
        notes=req.notes or "",
        nonce=idempotency_key,
        request=request,
    )
    try:
        tx_coordinator.clear_owner_bootstrap_attempts()
    except CoordinatorDurabilityError:
        pass
    return OwnerSetupResponse(**result)


