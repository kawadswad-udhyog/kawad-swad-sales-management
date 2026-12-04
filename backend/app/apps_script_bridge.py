"""
Kawad Swad ERP — Signed Apps Script Single-Write-Owner Bridge.

Architectural rules enforced here:
1. Apps Script is the single governed write/posting owner when SALES_APPS_SCRIPT_ENABLED=true
   and SALES_APPS_SCRIPT_WEBAPP_URL + SALES_APPS_SCRIPT_SHARED_SECRET are configured.
2. Strict 1:1 centralized action-to-table allowlist (`GOVERNED_ACTION_REGISTRY`):
   unregistered actions, mismatched target tabs, mismatched ID fields, and unauthorized
   cache-invalidation tabs are rejected fail-closed.
3. Deterministic retry identity: client/domain `nonce` is preserved unchanged; deterministic
   `payload_hash` (excluding volatile `timestamp`/`correlation_id`) is included in the signed
   envelope and HTTP headers. Silent random UUID nonce generation is disabled by default.
4. Strict response parsing & correlation validation: non-dict JSON, unexpected status, or
   mismatched echoed `correlation_id`/`nonce`/`action`/`target_tab` fail closed cleanly.
5. Explicit transaction-specific read-back verification (`_verify_readback`) across primary row,
   expected state transitions, child/ledger rows, and double-entry balance before returning
   `CONFIRMED`. Unconfirmed outcomes return `PENDING_UNKNOWN` (HTTP 504, retryable with SAME nonce).
6. Never log raw secrets, bank details, or personal identity numbers.
"""

from datetime import datetime, timezone
from decimal import Decimal, InvalidOperation
import hashlib
import hmac
import json
import logging
import re
import secrets
import socket
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from dataclasses import dataclass
from typing import Any, Dict, List, Optional, Tuple

from fastapi import HTTPException, Request

from app.accounting.transaction_coordinator import tx_coordinator
from app.action_registry import (
    GovernedActionSpec,
    get_governed_action_spec,
)
from app.config import (
    SALES_APPS_SCRIPT_ENABLED,
    SALES_APPS_SCRIPT_SHARED_SECRET,
    SALES_APPS_SCRIPT_TIMEOUT_SECONDS,
    SALES_APPS_SCRIPT_WEBAPP_URL,
    SALES_ENV,
)
from app.schema_registry import (
    COLLIDING_LEGACY_PREFIX_TABS,
    CONFIDENTIAL_TABS_NO_CACHE,
    SECURITY_NO_CACHE_TABS,
    get_allowed_id_prefixes_for_tab,
    get_locked_prefix_for_tab,
    get_schema_write_block_reason,
    is_forbidden_scratch_tab,
    validate_table_id_prefix,
)
from app.sheets import db
from app.timeutil import now_iso
from app.transaction_safety import (
    CoordinatorDurabilityError,
    FailureCategory,
    InvalidStateTransitionError,
    TransactionState,
    TransitionAuthority,
    classify_gateway_exception,
    compute_deterministic_payload_hash,
    map_http_status_to_failure_category,
    sanitize_audit_metadata,
)

logger = logging.getLogger("kawad_swad.apps_script_bridge")


_APPS_SCRIPT_ECHO_SCHEME = "https"
_APPS_SCRIPT_ECHO_HOST = "script.googleusercontent.com"
_APPS_SCRIPT_ECHO_PATH = "/macros/echo"
_MAX_APPS_SCRIPT_ECHO_REDIRECTS = 1


def _is_allowed_apps_script_echo_url(url: str) -> bool:
    """
    Strictly allow ONLY Google Apps Script's response echo endpoint:
      https://script.googleusercontent.com/macros/echo[?...]

    Rejects non-HTTPS schemes, userinfo tricks, non-standard ports, subdomains/suffixes,
    alternate paths, fragments, and any other host (e.g., accounts.google.com).
    """
    if not url or not isinstance(url, str):
        return False
    try:
        parsed = urllib.parse.urlsplit(url.strip())
        port = parsed.port
    except ValueError:
        return False
    if parsed.scheme.lower() != _APPS_SCRIPT_ECHO_SCHEME:
        return False
    if parsed.username is not None or parsed.password is not None:
        return False
    if (parsed.hostname or "").lower() != _APPS_SCRIPT_ECHO_HOST:
        return False
    if port not in (None, 443):
        return False
    if parsed.path != _APPS_SCRIPT_ECHO_PATH:
        return False
    if parsed.fragment:
        return False
    return True


class _AppsScriptEchoRedirectHandler(urllib.request.HTTPRedirectHandler):
    """
    Allowlisted redirect handler for Google Apps Script Web App responses.

    Google Apps Script Web Apps execute doPost(e) to completion and always return
    HTTP 302 Found pointing to https://script.googleusercontent.com/macros/echo?...
    to deliver the JSON response body.

    Security guarantees:
    1. Follows ONLY a single redirect hop (max 1) to https://script.googleusercontent.com/macros/echo.
    2. Converts the redirected request strictly to GET with data=None.
    3. Strips ALL original headers (POST body, X-KS-Signature, HMAC headers, bootstrap token,
       Authorization, Cookie, Content-Type) so no secret or signed envelope ever leaves the
       initial POST to script.google.com.
    4. Fails closed (raises HTTPError) for every other redirect destination or chained redirect.
    """

    def __init__(self) -> None:
        super().__init__()
        self._echo_redirects_followed: int = 0
        self.followed_echo_redirect: bool = False

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        resolved_url = urllib.parse.urljoin(req.full_url, str(newurl or "").strip())
        if (
            code in (301, 302, 303, 307, 308)
            and self._echo_redirects_followed < _MAX_APPS_SCRIPT_ECHO_REDIRECTS
            and _is_allowed_apps_script_echo_url(resolved_url)
        ):
            self._echo_redirects_followed += 1
            self.followed_echo_redirect = True
            return urllib.request.Request(
                resolved_url,
                data=None,
                method="GET",
                headers={
                    "Accept": "application/json",
                    "User-Agent": "KawadSwadERP-Bridge/2.0",
                },
            )
        raise urllib.error.HTTPError(
            resolved_url,
            code,
            f"HTTP {code} redirect blocked on signed Apps Script bridge request.",
            headers,
            fp,
        )


# Preserve alias for backwards compatibility with any test/internal references.
_NoRedirectHandler = _AppsScriptEchoRedirectHandler


@dataclass
class BridgeResult:
    status: str  # CONFIRMED | REJECTED | PENDING_UNKNOWN | RECOVERY_REQUIRED | BLOCKED_PENDING_OWNER_SETUP
    correlation_id: str
    nonce: str
    allocated_id: Optional[str] = None
    record: Optional[Dict[str, Any]] = None
    error_code: Optional[str] = None
    message: str = ""
    retryable: bool = False
    http_status: int = 200
    dependency: Optional[str] = None
    payload_hash: Optional[str] = None
    transaction_id: Optional[str] = None
    transaction_state: Optional[str] = None
    failure_category: Optional[str] = None
    attempt_number: int = 1
    is_replay: bool = False
    audit_logged: bool = False
    recovery_decision: Optional[str] = None
    primary_record_id: Optional[str] = None
    primary_table: Optional[str] = None
    allocated_records: Optional[List[Dict[str, Any]]] = None
    verification_status: Optional[str] = None
    recovery_status: Optional[str] = None


# Strict plain decimal syntax for string-serialized Google Sheets numbers:
# accepts optional sign, non-zero-padded integer or single "0", optional fractional part,
# or leading decimal point (e.g. ".50"). Deliberately rejects zero-padded codes ("0010"),
# scientific-notation lookalikes ("1E2"), and underscore separators ("1_000") so IDs/SKUs
# are never coerced into numbers.
_PLAIN_DECIMAL_RE = re.compile(r"^[+-]?(?:(?:0|[1-9]\d*)(?:\.\d+)?|\.\d+)$")


def _format_decimal_canonical(dec: Decimal) -> str:
    """
    Format a finite Decimal canonically without precision loss or integer-digit truncation.

    Uses fixed-point formatting directly on `dec` (avoiding `dec.normalize()`, which rounds
    to decimal context precision on values exceeding 28 digits and can emit exponents), and
    strips trailing fractional zeroes ONLY when a decimal point '.' is present so meaningful
    trailing zeroes on integers (e.g. 10, 100, 1000, 120) are never removed.
    """
    if dec == 0:
        return "0"
    text = format(dec, "f")
    if "." in text:
        text = text.rstrip("0").rstrip(".")
    return text


def _normalize_scalar(value: Any) -> str:
    """
    Normalize a scalar value for Google Sheets read-back comparison.

    Explicit comparison contract:
    - Booleans (`bool` and case-insensitive `"true"` / `"false"`): normalized to `"true"` or
      `"false"`. Checked BEFORE numeric types because `bool` subclasses `int` in Python, so
      `True` NEVER collides with `1` and `False` NEVER collides with `0`.
    - Null / Empty (`None`, `""`, whitespace-only strings): normalized to `""`, matching
      Google Sheets' existing empty-cell representation where blank cells read back as `""`.
      Does NOT collide with numeric `0` (`"0"`) or boolean `False` (`"false"`).
    - Numeric values (`int`, `float`, `Decimal`) and strict plain-decimal strings (matching
      `_PLAIN_DECIMAL_RE`, which Google Sheets returns via text formatting or `get_all_values()`
      fallback): converted via `Decimal` (no float conversion on `Decimal` or numeric strings)
      and formatted canonically so `1.2` == `1.20`, `0.5` == `0.50`, `100` == `"100"` == `100.0`,
      while preserving all integer digits (`10` != `100` != `1000`, `120` != `12`, `0` != `10`).
    - All other strings (IDs, SKUs, dates, statuses, zero-padded codes like `"0010"`,
      alphanumeric codes like `"1E2"`, non-finite floats/Decimals): preserved as trimmed strings.
    """
    if isinstance(value, bool):
        return "true" if value else "false"
    if value is None:
        return ""
    if isinstance(value, int):
        return str(value)
    if isinstance(value, Decimal):
        if value.is_finite():
            return _format_decimal_canonical(value)
        return str(value).strip()
    if isinstance(value, float):
        try:
            dec = Decimal(str(value))
            if dec.is_finite():
                return _format_decimal_canonical(dec)
        except (InvalidOperation, ValueError):
            pass
        return str(value).strip()

    s = str(value).strip()
    if not s:
        return ""
    lower = s.lower()
    if lower in {"true", "false"}:
        return lower
    if _PLAIN_DECIMAL_RE.match(s):
        try:
            dec = Decimal(s)
            if dec.is_finite():
                return _format_decimal_canonical(dec)
        except (InvalidOperation, ValueError):
            pass
    return s


_PRIMARY_RECORD_NESTED_KEYS: Tuple[str, ...] = (
    "record",
    "updates",
    "packaging_updates",
    "sale",
    "order",
    "po",
    "grn",
    "supplier_return",
    "payment",
    "payment_update",
    "salary_structure",
    "payroll_run",
    "user_updates",
    "auth_updates",
    "item_update",
    "milling_batch",
    "leg2_row",
)


def _lookup_expected_value(payload: Dict[str, Any], key: str) -> Any:
    if key in payload:
        return payload.get(key)
    for nested_key in _PRIMARY_RECORD_NESTED_KEYS:
        sub = payload.get(nested_key)
        if isinstance(sub, dict) and key in sub:
            return sub.get(key)
    return None


class AppsScriptBridge:
    """Signed HTTPS bridge delegating ALL governed ERP writes to Apps Script (Single Write Owner)."""

    @staticmethod
    def compute_payload_hash(
        *,
        action: str,
        target_tab: str,
        nonce: str = "",
        actor_user_id: str,
        actor_role: str,
        payload: Dict[str, Any],
    ) -> str:
        """
        Compute a deterministic SHA-256 digest over the normalized logical business operation
        excluding volatile per-attempt metadata (timestamps, correlation IDs, nonces) while
        canonically normalizing numbers, booleans, empty strings/nulls, and sorted keys.
        """
        _ = nonce  # Nonce is the transaction key; payload fingerprint compares logical business intent
        return compute_deterministic_payload_hash(
            action=action,
            target_tab=target_tab,
            actor_user_id=actor_user_id,
            actor_role=actor_role,
            payload=payload,
        )

    @staticmethod
    def extract_request_nonce(
        request: Optional[Request] = None,
        explicit_nonce: Optional[str] = None,
        *,
        fail_on_conflict: bool = True,
    ) -> str:
        """
        Extract client-supplied nonce or X-KS-Idempotency-Key / X-Idempotency-Key unchanged.
        Fails closed with HTTP 409 if both explicit nonce and header are supplied and disagree.
        """
        explicit = str(explicit_nonce or "").strip()
        hdr_nonce = ""
        if request is not None:
            headers = getattr(request, "headers", None) or {}
            hdr_nonce = str(
                headers.get("X-KS-Idempotency-Key")
                or headers.get("X-Idempotency-Key")
                or headers.get("x-ks-idempotency-key")
                or headers.get("x-idempotency-key")
                or ""
            ).strip()
        if fail_on_conflict and explicit and hdr_nonce and explicit != hdr_nonce:
            raise HTTPException(
                status_code=409,
                detail={
                    "status": "REJECTED",
                    "error_code": "IDEMPOTENCY_NONCE_MISMATCH",
                    "message": "Body nonce and X-KS-Idempotency-Key header do not match.",
                    "retryable": False,
                },
            )
        return explicit or hdr_nonce

    @staticmethod
    def is_valid_webapp_url(url: str) -> bool:
        clean = str(url or "").strip()
        if not clean:
            return False
        try:
            parsed = urllib.parse.urlparse(clean)
        except Exception:
            return False
        if not parsed.netloc:
            return False
        scheme = parsed.scheme.lower()
        hostname = (parsed.hostname or "").lower()
        if scheme == "https":
            return True
        if scheme == "http" and SALES_ENV != "production" and hostname in {"localhost", "127.0.0.1", "::1"}:
            return True
        return False

    @classmethod
    def is_configured(cls) -> bool:
        return bool(
            SALES_APPS_SCRIPT_ENABLED
            and cls.is_valid_webapp_url(SALES_APPS_SCRIPT_WEBAPP_URL)
            and len(SALES_APPS_SCRIPT_SHARED_SECRET) >= 32
        )

    @staticmethod
    def sign_envelope(canonical_body: str, secret: str) -> str:
        return hmac.new(
            secret.encode("utf-8"),
            canonical_body.encode("utf-8"),
            hashlib.sha256,
        ).hexdigest()

    @staticmethod
    def _effective_locked_prefix(spec: GovernedActionSpec) -> Optional[str]:
        if spec.locked_prefix:
            return spec.locked_prefix
        if spec.requires_allocated_id:
            return get_locked_prefix_for_tab(spec.target_tab)
        return None

    @classmethod
    def _validate_id_format(
        cls,
        spec: GovernedActionSpec,
        allocated_id: str,
        *,
        for_new_allocation: bool = True,
    ) -> bool:
        clean = str(allocated_id or "").strip().upper()
        if not clean:
            return False
        effective_prefix = cls._effective_locked_prefix(spec)
        # Always delegate to centralized validate_table_id_prefix(), even when
        # effective_prefix is None, so COLLIDING_LEGACY_PREFIX_TABS (SalaryIncentives,
        # SalaryReceipts) and cross-table LOCKED_32_ID_PREFIXES collisions are always enforced.
        return validate_table_id_prefix(
            spec.target_tab,
            clean,
            for_new_allocation=for_new_allocation,
            explicit_locked_prefix=effective_prefix,
        )

    @staticmethod
    def _extract_payload_field(payload: Dict[str, Any], field_name: str) -> Tuple[bool, str]:
        """Search top-level payload and known nested entity containers for an identifier field."""
        if not field_name or not isinstance(payload, dict):
            return False, ""
        if field_name in payload:
            raw = payload.get(field_name)
            return True, str(raw).strip() if raw is not None else ""
        for container_key in ("record", "payment", "grn", "order", "invoice", "receipt", "batch"):
            sub = payload.get(container_key)
            if isinstance(sub, dict) and field_name in sub:
                raw = sub.get(field_name)
                return True, str(raw).strip() if raw is not None else ""
        return False, ""

    # In-process concurrency guard: prevents two threads in the same backend worker from
    # passing pre-write duplicate-ID validation concurrently for the exact same (tab, ID).
    # NOTE: Cross-worker / distributed atomic uniqueness still requires LockService inside
    # the external Apps Script writer (tracked under DB-008).
    _INFLIGHT_ID_LOCK = threading.Lock()
    _INFLIGHT_IDS: Dict[Tuple[str, str], str] = {}

    @classmethod
    def _check_id_exists_authoritative(
        cls,
        tab_name: str,
        id_fields: Tuple[str, ...],
        candidate_id: str,
    ) -> Tuple[bool, Optional[Tuple[str, int, str]]]:
        """
        Authoritative, fail-closed duplicate-ID lookup against fresh Google Sheets data.

        Returns `(exists, error_info)` where `error_info` is `None` ONLY when:
        1. `db.get_records(tab_name, fresh=True)` succeeded without exception.
        2. Returned payload is a list of dict rows (never None / malformed / non-dict).
        3. Row-1 header evidence (`db.get_verified_tab_headers(tab_name, fresh=True)`)
           confirms the table schema includes at least one expected identifier column
           (preventing missing/wrong-header reads from masquerading as an empty table).
        4. For non-empty tables, every row contains at least one expected identifier column.

        On ANY read outage, timeout, 429/500/503, auth failure, malformed response, or
        unverified schema header, returns `(False, (error_code, 503, message))` so callers
        FAIL CLOSED and perform zero remote writes.
        """
        target_upper = str(candidate_id or "").strip().upper()
        if not target_upper:
            return False, None

        expected_fields = {str(f or "").strip() for f in id_fields if str(f or "").strip()}
        if not expected_fields:
            return False, (
                "DUPLICATE_CHECK_SCHEMA_UNVERIFIED",
                503,
                f"Pre-write duplicate-ID check failed: no identifier columns specified for '{tab_name}'. Data was NOT SAVED.",
            )

        try:
            rows = db.get_records(tab_name, fresh=True)
        except Exception as exc:
            logger.error("Authoritative duplicate-ID read failed for '%s': %s", tab_name, exc)
            return False, (
                "DUPLICATE_CHECK_STORE_UNAVAILABLE",
                503,
                f"Pre-write duplicate-ID check failed: authoritative fresh read of '{tab_name}' is unavailable ({exc}). Data was NOT SAVED.",
            )

        if not isinstance(rows, list):
            logger.error(
                "Authoritative duplicate-ID read for '%s' returned malformed non-list type %s",
                tab_name,
                type(rows).__name__,
            )
            return False, (
                "DUPLICATE_CHECK_DATA_MALFORMED",
                503,
                f"Pre-write duplicate-ID check failed: '{tab_name}' returned malformed non-list data ({type(rows).__name__}). Data was NOT SAVED.",
            )

        for idx, row in enumerate(rows):
            if not isinstance(row, dict):
                logger.error(
                    "Authoritative duplicate-ID read for '%s' contains malformed non-dict row at index %d (%s)",
                    tab_name,
                    idx,
                    type(row).__name__,
                )
                return False, (
                    "DUPLICATE_CHECK_DATA_MALFORMED",
                    503,
                    f"Pre-write duplicate-ID check failed: '{tab_name}' contains malformed row data at index {idx}. Data was NOT SAVED.",
                )

        # Require trustworthy Row-1 header evidence for BOTH empty and non-empty tables
        try:
            verified_headers = db.get_verified_tab_headers(tab_name, fresh=True)
        except Exception as exc:
            logger.error("Authoritative header verification failed for '%s': %s", tab_name, exc)
            return False, (
                "DUPLICATE_CHECK_SCHEMA_UNVERIFIED",
                503,
                f"Pre-write duplicate-ID check failed: unable to verify Row-1 schema headers for '{tab_name}' ({exc}). Data was NOT SAVED.",
            )

        if not isinstance(verified_headers, list) or not verified_headers:
            return False, (
                "DUPLICATE_CHECK_SCHEMA_UNVERIFIED",
                503,
                f"Pre-write duplicate-ID check failed: Row-1 schema headers for '{tab_name}' are missing or empty. Data was NOT SAVED.",
            )

        header_set = {str(h).strip() for h in verified_headers if isinstance(h, str) and str(h).strip()}
        if not (expected_fields & header_set):
            return False, (
                "DUPLICATE_CHECK_SCHEMA_UNVERIFIED",
                503,
                (
                    f"Pre-write duplicate-ID check failed: '{tab_name}' headers do not include expected "
                    f"identifier column(s) {sorted(expected_fields)}. Data was NOT SAVED."
                ),
            )

        # For non-empty tables, ensure returned rows actually carry at least one expected ID column
        for idx, row in enumerate(rows):
            row_keys = {str(k).strip() for k in row.keys()}
            if not (expected_fields & row_keys):
                return False, (
                    "DUPLICATE_CHECK_SCHEMA_UNVERIFIED",
                    503,
                    (
                        f"Pre-write duplicate-ID check failed: row {idx} in '{tab_name}' is missing expected "
                        f"identifier column(s) {sorted(expected_fields)}. Data was NOT SAVED."
                    ),
                )

        for row in rows:
            for field in id_fields:
                existing_val = str(row.get(field) or "").strip().upper()
                if existing_val and existing_val == target_upper:
                    return True, None

        with cls._INFLIGHT_ID_LOCK:
            if (tab_name, target_upper) in cls._INFLIGHT_IDS:
                return True, None

        return False, None

    @classmethod
    def _id_exists_in_tab(cls, tab_name: str, id_fields: Tuple[str, ...], candidate_id: str) -> bool:
        """Fail-closed wrapper around `_check_id_exists_authoritative` (never fails open to False)."""
        exists, err_info = cls._check_id_exists_authoritative(tab_name, id_fields, candidate_id)
        if err_info is not None:
            raise RuntimeError(f"{err_info[0]}: {err_info[2]}")
        return exists

    @classmethod
    def _reserve_inflight_ids(
        cls,
        keys: List[Tuple[str, str]],
        corr_id: str,
    ) -> Tuple[Optional[Tuple[str, str]], List[Tuple[str, str]]]:
        """Atomically reserve validated (tab_name, upper_id) keys for the duration of this write."""
        unique_keys: List[Tuple[str, str]] = []
        for k in keys:
            if k not in unique_keys:
                unique_keys.append(k)
        if not unique_keys:
            return None, []
        with cls._INFLIGHT_ID_LOCK:
            for key in unique_keys:
                if key in cls._INFLIGHT_IDS:
                    return key, []
            for key in unique_keys:
                cls._INFLIGHT_IDS[key] = corr_id
            return None, unique_keys

    @classmethod
    def _release_inflight_ids(cls, keys: List[Tuple[str, str]], corr_id: str) -> None:
        if not keys:
            return
        with cls._INFLIGHT_ID_LOCK:
            for key in keys:
                if cls._INFLIGHT_IDS.get(key) == corr_id:
                    cls._INFLIGHT_IDS.pop(key, None)

    @staticmethod
    def _duplicate_check_error_result(
        *,
        err_info: Tuple[str, int, str],
        corr_id: str,
        clean_nonce: str,
        payload_hash: str,
        allocated_id: Optional[str] = None,
    ) -> BridgeResult:
        err_code, http_status, message = err_info
        return BridgeResult(
            status="REJECTED",
            correlation_id=corr_id,
            nonce=clean_nonce,
            allocated_id=allocated_id,
            error_code=err_code,
            message=message,
            retryable=True,
            http_status=http_status,
            payload_hash=payload_hash,
        )

    def _preflight_validate_payload_ids(
        self,
        *,
        spec: GovernedActionSpec,
        payload: Dict[str, Any],
        corr_id: str,
        clean_nonce: str,
        payload_hash: str,
    ) -> Tuple[Optional[BridgeResult], List[Tuple[str, str]]]:
        """
        Pre-write identifier, prefix, parent-reference, child-row, and cross-table
        collision validation. Runs BEFORE any bridge HTTP POST or mutation so invalid,
        colliding, or unverifiable IDs never create partial records.

        Returns `(error_result, reserved_inflight_keys)`. Caller MUST release
        `reserved_inflight_keys` in a `finally:` block whenever `error_result is None`.
        """
        effective_prefix = self._effective_locked_prefix(spec)
        primary_fields = spec.readback.primary_match_fields or ()
        keys_to_reserve: List[Tuple[str, str]] = []

        # 1. Primary target identifier validation (if supplied in payload or explicitly blank on update/delete)
        if spec.id_field:
            present, supplied_id = self._extract_payload_field(payload, spec.id_field)
            if not spec.requires_allocated_id and len(primary_fields) == 1 and primary_fields[0] == spec.id_field:
                if present and not supplied_id:
                    return BridgeResult(
                        status="REJECTED",
                        correlation_id=corr_id,
                        nonce=clean_nonce,
                        error_code="MISSING_TARGET_IDENTIFIER",
                        message=f"Action '{spec.action}' requires a non-empty '{spec.id_field}' before mutation.",
                        retryable=False,
                        http_status=422,
                        payload_hash=payload_hash,
                    ), []
            if supplied_id:
                enforces_prefix = bool(
                    effective_prefix
                    or get_locked_prefix_for_tab(spec.target_tab)
                    or spec.target_tab in COLLIDING_LEGACY_PREFIX_TABS
                    or spec.requires_allocated_id
                )
                if enforces_prefix and not validate_table_id_prefix(
                    spec.target_tab,
                    supplied_id,
                    for_new_allocation=spec.requires_allocated_id,
                    explicit_locked_prefix=effective_prefix,
                ):
                    allowed_prefixes = get_allowed_id_prefixes_for_tab(
                        spec.target_tab,
                        for_new_allocation=spec.requires_allocated_id,
                        explicit_locked_prefix=effective_prefix,
                    )
                    allowed_desc = ", ".join(allowed_prefixes) if allowed_prefixes else "non-colliding canonical format"
                    return BridgeResult(
                        status="REJECTED",
                        correlation_id=corr_id,
                        nonce=clean_nonce,
                        allocated_id=supplied_id,
                        error_code="INVALID_PAYLOAD_ID_FORMAT",
                        message=(
                            f"Pre-write validation failed: '{spec.id_field}'='{supplied_id}' is invalid for "
                            f"'{spec.target_tab}' (allowed: {allowed_desc}). Data was NOT SAVED."
                        ),
                        retryable=False,
                        http_status=422,
                        payload_hash=payload_hash,
                    ), []
                if spec.requires_allocated_id:
                    check_fields = (spec.id_field,)
                    if spec.target_tab == "SalaryIncentives":
                        check_fields = ("record_id", "incentive_id")
                    exists, err_info = self._check_id_exists_authoritative(spec.target_tab, check_fields, supplied_id)
                    if err_info is not None:
                        return self._duplicate_check_error_result(
                            err_info=err_info,
                            corr_id=corr_id,
                            clean_nonce=clean_nonce,
                            payload_hash=payload_hash,
                            allocated_id=supplied_id,
                        ), []
                    if exists:
                        return BridgeResult(
                            status="REJECTED",
                            correlation_id=corr_id,
                            nonce=clean_nonce,
                            allocated_id=supplied_id,
                            error_code="DUPLICATE_RECORD_ID",
                            message=(
                                f"Pre-write validation failed: '{supplied_id}' already exists in "
                                f"'{spec.target_tab}'. Data was NOT SAVED."
                            ),
                            retryable=False,
                            http_status=409,
                            payload_hash=payload_hash,
                        ), []
                    keys_to_reserve.append((spec.target_tab, supplied_id.strip().upper()))

                    # Cross-table uniqueness for RCPT (Payments <-> SalaryReceipts) and SAL (SalaryPayments <-> SalaryIncentives)
                    if spec.target_tab == "Payments":
                        exists_x, err_x = self._check_id_exists_authoritative(
                            "SalaryReceipts", ("receipt_id", "receipt_number"), supplied_id
                        )
                        if err_x is not None:
                            return self._duplicate_check_error_result(
                                err_info=err_x,
                                corr_id=corr_id,
                                clean_nonce=clean_nonce,
                                payload_hash=payload_hash,
                                allocated_id=supplied_id,
                            ), []
                        if exists_x:
                            return BridgeResult(
                                status="REJECTED",
                                correlation_id=corr_id,
                                nonce=clean_nonce,
                                allocated_id=supplied_id,
                                error_code="CROSS_TABLE_ID_COLLISION",
                                message=(
                                    f"Pre-write validation failed: '{supplied_id}' collides with an existing "
                                    "SalaryReceipts identifier. Data was NOT SAVED."
                                ),
                                retryable=False,
                                http_status=409,
                                payload_hash=payload_hash,
                            ), []
                        keys_to_reserve.append(("SalaryReceipts", supplied_id.strip().upper()))
                    elif spec.target_tab == "SalaryIncentives":
                        exists_x, err_x = self._check_id_exists_authoritative(
                            "SalaryPayments", ("salary_payment_id", "payment_id", "record_id"), supplied_id
                        )
                        if err_x is not None:
                            return self._duplicate_check_error_result(
                                err_info=err_x,
                                corr_id=corr_id,
                                clean_nonce=clean_nonce,
                                payload_hash=payload_hash,
                                allocated_id=supplied_id,
                            ), []
                        if exists_x:
                            return BridgeResult(
                                status="REJECTED",
                                correlation_id=corr_id,
                                nonce=clean_nonce,
                                allocated_id=supplied_id,
                                error_code="CROSS_TABLE_ID_COLLISION",
                                message=(
                                    f"Pre-write validation failed: '{supplied_id}' collides with an existing "
                                    "SalaryPayments identifier. Data was NOT SAVED."
                                ),
                                retryable=False,
                                http_status=409,
                                payload_hash=payload_hash,
                            ), []
                        keys_to_reserve.append(("SalaryPayments", supplied_id.strip().upper()))

        # 2. Child-row ID & RCPT cross-table collision validation (e.g. RECORD_WORKFORCE_PAYMENT -> SalaryReceipts)
        touches_salary_receipts = (
            spec.target_tab == "SalaryReceipts"
            or "SalaryReceipts" in spec.allowed_invalidate_tabs
            or any(c.tab == "SalaryReceipts" for c in spec.readback.child_checks)
        )
        if touches_salary_receipts:
            receipt_obj = payload.get("receipt") if isinstance(payload.get("receipt"), dict) else {}
            child_receipt_candidates = [
                str(payload.get("receipt_id") or "").strip(),
                str(receipt_obj.get("receipt_id") or "").strip(),
                str(receipt_obj.get("receipt_number") or "").strip(),
            ]
            for child_rid in [c for c in child_receipt_candidates if c]:
                if not validate_table_id_prefix("SalaryReceipts", child_rid, for_new_allocation=True):
                    return BridgeResult(
                        status="REJECTED",
                        correlation_id=corr_id,
                        nonce=clean_nonce,
                        error_code="INVALID_CHILD_ID_FORMAT",
                        message=(
                            f"Pre-write validation failed: SalaryReceipts child identifier '{child_rid}' "
                            "violates table prefix/collision rules (RCPT is locked to Payments). Data was NOT SAVED."
                        ),
                        retryable=False,
                        http_status=422,
                        payload_hash=payload_hash,
                    ), []
                exists_sr, err_sr = self._check_id_exists_authoritative(
                    "SalaryReceipts", ("receipt_id", "receipt_number"), child_rid
                )
                if err_sr is not None:
                    return self._duplicate_check_error_result(
                        err_info=err_sr,
                        corr_id=corr_id,
                        clean_nonce=clean_nonce,
                        payload_hash=payload_hash,
                        allocated_id=child_rid,
                    ), []
                if exists_sr:
                    return BridgeResult(
                        status="REJECTED",
                        correlation_id=corr_id,
                        nonce=clean_nonce,
                        error_code="DUPLICATE_CHILD_RECORD_ID",
                        message=(
                            f"Pre-write validation failed: SalaryReceipts identifier '{child_rid}' "
                            "already exists. Data was NOT SAVED."
                        ),
                        retryable=False,
                        http_status=409,
                        payload_hash=payload_hash,
                    ), []
                exists_pay, err_pay = self._check_id_exists_authoritative(
                    "Payments", ("payment_id", "receipt_id", "receipt_number"), child_rid
                )
                if err_pay is not None:
                    return self._duplicate_check_error_result(
                        err_info=err_pay,
                        corr_id=corr_id,
                        clean_nonce=clean_nonce,
                        payload_hash=payload_hash,
                        allocated_id=child_rid,
                    ), []
                if exists_pay:
                    return BridgeResult(
                        status="REJECTED",
                        correlation_id=corr_id,
                        nonce=clean_nonce,
                        error_code="CROSS_TABLE_ID_COLLISION",
                        message=(
                            f"Pre-write validation failed: SalaryReceipts identifier '{child_rid}' "
                            "collides with an existing Payments identifier. Data was NOT SAVED."
                        ),
                        retryable=False,
                        http_status=409,
                        payload_hash=payload_hash,
                    ), []
                keys_to_reserve.append(("SalaryReceipts", child_rid.strip().upper()))
                keys_to_reserve.append(("Payments", child_rid.strip().upper()))

        # 3. Validate any explicit child-item IDs supplied inside nested child row arrays
        child_array_contracts = (
            ("items", "SaleItems", "sale_item_id"),
            ("lines", "JournalLines", "line_id"),
            ("order_items", "SalesOrderItems", "order_item_id"),
        )
        for arr_key, child_tab, child_id_field in child_array_contracts:
            if child_tab not in spec.allowed_invalidate_tabs and not any(c.tab == child_tab for c in spec.readback.child_checks):
                continue
            rows_list = payload.get(arr_key)
            if not isinstance(rows_list, list):
                continue
            seen_child_ids: set = set()
            for item in rows_list:
                if not isinstance(item, dict):
                    continue
                cid = str(item.get(child_id_field) or "").strip()
                if not cid:
                    continue
                if not validate_table_id_prefix(child_tab, cid, for_new_allocation=True):
                    return BridgeResult(
                        status="REJECTED",
                        correlation_id=corr_id,
                        nonce=clean_nonce,
                        error_code="INVALID_CHILD_ID_FORMAT",
                        message=(
                            f"Pre-write validation failed: child '{child_id_field}'='{cid}' is invalid "
                            f"for '{child_tab}'. Data was NOT SAVED."
                        ),
                        retryable=False,
                        http_status=422,
                        payload_hash=payload_hash,
                    ), []
                cid_upper = cid.upper()
                if cid_upper in seen_child_ids:
                    return BridgeResult(
                        status="REJECTED",
                        correlation_id=corr_id,
                        nonce=clean_nonce,
                        error_code="DUPLICATE_CHILD_RECORD_ID",
                        message=(
                            f"Pre-write validation failed: duplicate child '{child_id_field}'='{cid}' "
                            f"for '{child_tab}'. Data was NOT SAVED."
                        ),
                        retryable=False,
                        http_status=409,
                        payload_hash=payload_hash,
                    ), []
                exists_child, err_child = self._check_id_exists_authoritative(child_tab, (child_id_field,), cid)
                if err_child is not None:
                    return self._duplicate_check_error_result(
                        err_info=err_child,
                        corr_id=corr_id,
                        clean_nonce=clean_nonce,
                        payload_hash=payload_hash,
                        allocated_id=cid,
                    ), []
                if exists_child:
                    return BridgeResult(
                        status="REJECTED",
                        correlation_id=corr_id,
                        nonce=clean_nonce,
                        error_code="DUPLICATE_CHILD_RECORD_ID",
                        message=(
                            f"Pre-write validation failed: duplicate child '{child_id_field}'='{cid}' "
                            f"for '{child_tab}'. Data was NOT SAVED."
                        ),
                        retryable=False,
                        http_status=409,
                        payload_hash=payload_hash,
                    ), []
                seen_child_ids.add(cid_upper)
                keys_to_reserve.append((child_tab, cid_upper))

        # 4. Atomically reserve validated IDs in-process to prevent concurrent duplicate writes
        colliding_key, reserved_keys = self._reserve_inflight_ids(keys_to_reserve, corr_id)
        if colliding_key is not None:
            col_tab, col_id = colliding_key
            is_cross_tab = col_tab != spec.target_tab
            return BridgeResult(
                status="REJECTED",
                correlation_id=corr_id,
                nonce=clean_nonce,
                allocated_id=col_id,
                error_code="CROSS_TABLE_ID_COLLISION" if is_cross_tab else "DUPLICATE_RECORD_ID",
                message=(
                    f"Pre-write concurrency guard rejected concurrent duplicate identifier '{col_id}' "
                    f"for '{col_tab}'. Data was NOT SAVED."
                ),
                retryable=False,
                http_status=409,
                payload_hash=payload_hash,
            ), []

        return None, reserved_keys

    @staticmethod
    def _record_tx_audit(
        *,
        actor_user_id: str,
        action: str,
        target_tab: str,
        entity_id: str,
        transaction_id: Optional[str],
        correlation_id: str,
        nonce: str,
        lifecycle_state: str,
        failure_category: Optional[str] = None,
        error_code: Optional[str] = None,
        attempt_number: int = 1,
        reason: str = "",
        metadata: Optional[Dict[str, Any]] = None,
    ) -> bool:
        """Emit a structured, secret-redacted transaction audit event without crashing callers."""
        safe_meta = sanitize_audit_metadata(
            {
                "transaction_id": transaction_id or "",
                "correlation_id": correlation_id,
                "nonce": nonce,
                "state": lifecycle_state,
                "failure_category": failure_category or "",
                "error_code": error_code or "",
                "attempt": attempt_number,
                **(metadata or {}),
            }
        )
        tx_audit_action = str(action or "").strip().upper()
        if tx_audit_action and not tx_audit_action.startswith("TX_"):
            tx_audit_action = f"TX_AUDIT:{tx_audit_action}"
        log_fn = getattr(db, "log_transaction_audit", None)
        try:
            if callable(log_fn):
                return bool(
                    log_fn(
                        actor=actor_user_id,
                        action=tx_audit_action,
                        entity_type=target_tab,
                        entity_id=entity_id or nonce,
                        transaction_id=transaction_id or "",
                        correlation_id=correlation_id,
                        nonce=nonce,
                        lifecycle_state=lifecycle_state,
                        failure_category=failure_category or "",
                        error_code=error_code or "",
                        attempt_number=attempt_number,
                        reason=reason,
                        metadata=safe_meta,
                    )
                )
            db.log_audit(
                actor=actor_user_id,
                action=tx_audit_action,
                entity_type=target_tab,
                entity_id=entity_id or nonce,
                reason=f"[{lifecycle_state}] {reason}".strip(),
                related_id=nonce,
            )
            return True
        except Exception as audit_exc:
            logger.error(
                "Structured transaction audit logging failed tx=%s nonce=%s action=%s: %s",
                transaction_id,
                nonce,
                action,
                audit_exc,
            )
            return False

    @staticmethod
    def _get_fresh_records_with_retry(
        tab_name: str,
        *,
        max_attempts: int = 2,
        retry_delay_s: float = 0.12,
    ) -> List[Dict[str, Any]]:
        """Bounded fresh read-back helper that retries once on transient Sheets read errors."""
        last_exc: Optional[Exception] = None
        for attempt in range(max(1, max_attempts)):
            try:
                db.invalidate_tab_cache(tab_name)
                rows = db.get_records(tab_name, fresh=True)
                if not isinstance(rows, list):
                    raise _ReadBackFailure(
                        f"Fresh read-back for '{tab_name}' returned non-list type {type(rows).__name__}."
                    )
                return rows
            except _ReadBackFailure:
                raise
            except Exception as exc:
                last_exc = exc
                if attempt + 1 < max_attempts and retry_delay_s > 0:
                    time.sleep(retry_delay_s)
        raise _ReadBackFailure(
            f"Transient read-back error on '{tab_name}' after {max_attempts} attempts: {last_exc}"
        )

    @staticmethod
    def _parse_strict_decimal(value: Any, label: str) -> Decimal:
        if value is None or (isinstance(value, str) and value.strip() == ""):
            return Decimal("0")
        try:
            dec = Decimal(str(value).strip())
            if not dec.is_finite():
                raise ValueError("non-finite decimal")
            return dec
        except (InvalidOperation, ValueError) as exc:
            raise _PartialSideEffectFailure(
                f"Malformed numeric value for {label}: {value!r}."
            ) from exc

    def _verify_required_accounting_journal(
        self,
        *,
        action: str,
        primary_id: Optional[str],
        primary_record: Optional[Dict[str, Any]],
        payload: Optional[Dict[str, Any]] = None,
        clean_nonce: str = "",
    ) -> Optional[Dict[str, Any]]:
        """
        TX-FINAL-01 / TX-FINAL-08:
        Verify required secondary accounting journal records (JournalHeaders + JournalLines)
        against the authoritative accounting contract in `app.accounting.postings`:
        - CREATE_SALE: voucher_type='SALES', reference_type='SALE_INVOICE', reference_id=sale_id
        - RECORD_SALE_PAYMENT: voucher_type='RECEIPT', reference_type='PAYMENT_COLLECTION', reference_id=payment_id

        Rejects missing, non-posted, duplicate, unbalanced, invalid-account, parent/child broken,
        or mismatched-correlation journal structures by raising `_PartialSideEffectFailure`.
        Raises `_ReadBackFailure` if authoritative Google Sheets tables cannot be read.
        """
        clean_action = str(action or "").strip().upper()
        contracts = {
            "CREATE_SALE": {
                "voucher_type": "SALES",
                "reference_type": "SALE_INVOICE",
                "amount_fields": ("bill_total", "total_amount"),
            },
            "RECORD_SALE_PAYMENT": {
                "voucher_type": "RECEIPT",
                "reference_type": "PAYMENT_COLLECTION",
                "amount_fields": ("amount",),
            },
        }
        contract = contracts.get(clean_action)
        if not contract:
            return None

        clean_primary_id = str(primary_id or "").strip()
        if not clean_primary_id:
            raise _PartialSideEffectFailure(
                f"Cannot verify required accounting journal for {clean_action}: primary record ID is missing."
            )

        # Determine expected positive transaction amount from primary record or payload
        expected_amount: Optional[Decimal] = None
        for src in (primary_record, payload):
            if not isinstance(src, dict):
                continue
            for field in contract["amount_fields"]:
                raw_amt = src.get(field)
                if raw_amt is None and isinstance(src.get("sale"), dict):
                    raw_amt = src["sale"].get(field)
                if raw_amt is None and isinstance(src.get("payment"), dict):
                    raw_amt = src["payment"].get(field)
                if raw_amt not in (None, ""):
                    expected_amount = self._parse_strict_decimal(raw_amt, f"{clean_action}.{field}")
                    break
            if expected_amount is not None:
                break

        # Mirror postings.py contract: zero-amount records intentionally skip journal creation
        if expected_amount is not None and expected_amount <= Decimal("0"):
            return None

        expected_ref_type = contract["reference_type"]
        expected_voucher_type = contract["voucher_type"]

        # Read authoritative accounting tables fresh from Google Sheets
        headers_all = self._get_fresh_records_with_retry("JournalHeaders", max_attempts=2, retry_delay_s=0.05)
        lines_all = self._get_fresh_records_with_retry("JournalLines", max_attempts=2, retry_delay_s=0.05)

        matching_headers = [
            h for h in headers_all
            if isinstance(h, dict)
            and str(h.get("reference_type", "")).strip().upper() == expected_ref_type
            and str(h.get("reference_id", "")).strip() == clean_primary_id
        ]
        if not matching_headers:
            raise _PartialSideEffectFailure(
                f"Required accounting journal header missing in JournalHeaders for "
                f"{clean_action} ({expected_ref_type}={clean_primary_id})."
            )

        active_headers = [
            h for h in matching_headers
            if str(h.get("status", "")).strip().upper() in {"POSTED", "VALID"}
        ]
        if len(active_headers) == 0:
            statuses = [str(h.get("status", "")).strip() for h in matching_headers]
            raise _PartialSideEffectFailure(
                f"Accounting journal header for {expected_ref_type}={clean_primary_id} is not POSTED/VALID "
                f"(found statuses={statuses})."
            )
        if len(active_headers) > 1:
            j_ids = [str(h.get("journal_id", "")).strip() for h in active_headers]
            raise _PartialSideEffectFailure(
                f"Duplicate active accounting journal headers ({len(active_headers)}) found for "
                f"{expected_ref_type}={clean_primary_id}: {j_ids}."
            )

        header = active_headers[0]
        journal_id = str(header.get("journal_id", "")).strip()
        if not journal_id:
            raise _PartialSideEffectFailure(
                f"Accounting journal header for {expected_ref_type}={clean_primary_id} is missing journal_id."
            )

        actual_vtype = str(header.get("voucher_type", "")).strip().upper()
        if actual_vtype != expected_voucher_type:
            raise _PartialSideEffectFailure(
                f"Accounting journal '{journal_id}' voucher_type mismatch for {clean_action}: "
                f"expected '{expected_voucher_type}', found '{actual_vtype}'."
            )

        hdr_debit = self._parse_strict_decimal(header.get("total_debit"), f"JournalHeaders[{journal_id}].total_debit")
        hdr_credit = self._parse_strict_decimal(header.get("total_credit"), f"JournalHeaders[{journal_id}].total_credit")
        if hdr_debit <= Decimal("0") or hdr_credit <= Decimal("0"):
            raise _PartialSideEffectFailure(
                f"Accounting journal '{journal_id}' has non-positive header totals "
                f"(debit={hdr_debit}, credit={hdr_credit})."
            )
        if abs(hdr_debit - hdr_credit) > Decimal("0.005"):
            raise _PartialSideEffectFailure(
                f"Accounting journal header '{journal_id}' is unbalanced "
                f"(total_debit={hdr_debit}, total_credit={hdr_credit})."
            )

        child_lines = [
            ln for ln in lines_all
            if isinstance(ln, dict) and str(ln.get("journal_id", "")).strip() == journal_id
        ]
        if len(child_lines) < 2:
            raise _PartialSideEffectFailure(
                f"Accounting journal '{journal_id}' for {expected_ref_type}={clean_primary_id} "
                f"has incomplete JournalLines (expected >= 2, found {len(child_lines)})."
            )

        from app.accounting.chart_of_accounts import ACCOUNT_LOOKUP

        tot_line_deb = Decimal("0")
        tot_line_crd = Decimal("0")
        debits_by_acct: Dict[str, Decimal] = {}
        credits_by_acct: Dict[str, Decimal] = {}

        for idx, ln in enumerate(child_lines, start=1):
            acct_code = str(ln.get("account_code", "")).strip()
            if not acct_code or acct_code not in ACCOUNT_LOOKUP:
                raise _PartialSideEffectFailure(
                    f"Accounting journal '{journal_id}' line #{idx} has invalid/unknown account_code '{acct_code}'."
                )
            d_amt = self._parse_strict_decimal(ln.get("debit_amount", 0), f"JournalLines[{journal_id}#{idx}].debit_amount")
            c_amt = self._parse_strict_decimal(ln.get("credit_amount", 0), f"JournalLines[{journal_id}#{idx}].credit_amount")
            if d_amt < Decimal("0") or c_amt < Decimal("0"):
                raise _PartialSideEffectFailure(
                    f"Accounting journal '{journal_id}' line #{idx} contains negative amount (debit={d_amt}, credit={c_amt})."
                )
            if (d_amt > Decimal("0") and c_amt > Decimal("0")) or (d_amt == Decimal("0") and c_amt == Decimal("0")):
                raise _PartialSideEffectFailure(
                    f"Accounting journal '{journal_id}' line #{idx} violates single-sided debit/credit rule "
                    f"(debit={d_amt}, credit={c_amt})."
                )
            tot_line_deb += d_amt
            tot_line_crd += c_amt
            if d_amt > Decimal("0"):
                debits_by_acct[acct_code] = debits_by_acct.get(acct_code, Decimal("0")) + d_amt
            if c_amt > Decimal("0"):
                credits_by_acct[acct_code] = credits_by_acct.get(acct_code, Decimal("0")) + c_amt

        if abs(tot_line_deb - tot_line_crd) > Decimal("0.005"):
            raise _PartialSideEffectFailure(
                f"Accounting journal '{journal_id}' JournalLines are unbalanced "
                f"(debit={tot_line_deb}, credit={tot_line_crd})."
            )
        if abs(tot_line_deb - hdr_debit) > Decimal("0.005") or abs(tot_line_crd - hdr_credit) > Decimal("0.005"):
            raise _PartialSideEffectFailure(
                f"Accounting journal '{journal_id}' JournalLines totals ({tot_line_deb}/{tot_line_crd}) "
                f"mismatch JournalHeaders totals ({hdr_debit}/{hdr_credit})."
            )

        # Contract-specific account & amount consistency checks
        if clean_action == "CREATE_SALE":
            settlement_deb = (
                debits_by_acct.get("1115", Decimal("0"))
                + debits_by_acct.get("1120", Decimal("0"))
                + debits_by_acct.get("1130", Decimal("0"))
            )
            rev_and_tax_crd = (
                credits_by_acct.get("4100", Decimal("0"))
                + credits_by_acct.get("2210", Decimal("0"))
                + credits_by_acct.get("2220", Decimal("0"))
            )
            if settlement_deb <= Decimal("0") or rev_and_tax_crd <= Decimal("0"):
                raise _PartialSideEffectFailure(
                    f"Sale journal '{journal_id}' missing required settlement debit (1115/1120/1130) "
                    f"or revenue credit (4100/2210/2220) legs for sale '{clean_primary_id}'."
                )
            if abs(settlement_deb - rev_and_tax_crd) > Decimal("0.05"):
                raise _PartialSideEffectFailure(
                    f"Sale journal '{journal_id}' settlement debit ({settlement_deb}) mismatches "
                    f"revenue+tax credit ({rev_and_tax_crd}) for sale '{clean_primary_id}'."
                )
            if expected_amount is not None:
                if abs(settlement_deb - expected_amount) > Decimal("0.05") or abs(rev_and_tax_crd - expected_amount) > Decimal("0.05"):
                    raise _PartialSideEffectFailure(
                        f"Sale journal '{journal_id}' amount ({settlement_deb}/{rev_and_tax_crd}) mismatches "
                        f"sale bill_total ({expected_amount}) for sale '{clean_primary_id}'."
                    )
            cogs_deb = debits_by_acct.get("5100", Decimal("0"))
            cogs_crd = credits_by_acct.get("1240", Decimal("0"))
            if (cogs_deb > Decimal("0") or cogs_crd > Decimal("0")) and abs(cogs_deb - cogs_crd) > Decimal("0.01"):
                raise _PartialSideEffectFailure(
                    f"Sale journal '{journal_id}' COGS entry is unbalanced (5100={cogs_deb}, 1240={cogs_crd})."
                )
        elif clean_action == "RECORD_SALE_PAYMENT":
            coll_deb = debits_by_acct.get("1115", Decimal("0")) + debits_by_acct.get("1120", Decimal("0"))
            ar_crd = credits_by_acct.get("1130", Decimal("0"))
            if coll_deb <= Decimal("0") or ar_crd <= Decimal("0"):
                raise _PartialSideEffectFailure(
                    f"Payment journal '{journal_id}' missing required collection debit (1115/1120) "
                    f"or receivable credit (1130) for payment '{clean_primary_id}'."
                )
            if abs(coll_deb - ar_crd) > Decimal("0.01"):
                raise _PartialSideEffectFailure(
                    f"Payment journal '{journal_id}' collection debit ({coll_deb}) mismatches "
                    f"receivable credit ({ar_crd}) for payment '{clean_primary_id}'."
                )
            if expected_amount is not None:
                if abs(coll_deb - expected_amount) > Decimal("0.01") or abs(ar_crd - expected_amount) > Decimal("0.01"):
                    raise _PartialSideEffectFailure(
                        f"Payment journal '{journal_id}' amount ({coll_deb}/{ar_crd}) mismatches "
                        f"payment amount ({expected_amount}) for payment '{clean_primary_id}'."
                    )

        # Correlation / IdAllocations identity verification
        alloc_rows = self._get_fresh_records_with_retry("IdAllocations", max_attempts=2, retry_delay_s=0.05)
        expected_jv_nonce = f"JV-{expected_ref_type}-{clean_primary_id}"
        jv_allocs = [
            r for r in alloc_rows
            if isinstance(r, dict) and str(r.get("nonce", "")).strip() == expected_jv_nonce
        ]
        for jv_a in jv_allocs:
            jv_a_tab = str(jv_a.get("tab_name", "")).strip()
            jv_a_id = str(jv_a.get("allocated_id", "")).strip()
            if (jv_a_tab and jv_a_tab != "JournalHeaders") or (jv_a_id and jv_a_id != journal_id):
                raise _PartialSideEffectFailure(
                    f"Accounting journal correlation mismatch in IdAllocations for nonce '{expected_jv_nonce}': "
                    f"expected JournalHeaders/{journal_id}, found {jv_a_tab}/{jv_a_id}."
                )
        if clean_nonce:
            primary_allocs = [
                r for r in alloc_rows
                if isinstance(r, dict)
                and str(r.get("nonce", "")).strip() == clean_nonce
                and str(r.get("tab_name", "")).strip() != "BillNumbers"
            ]
            for p_a in primary_allocs:
                p_a_id = str(p_a.get("allocated_id", "")).strip()
                if p_a_id and p_a_id != clean_primary_id:
                    raise _PartialSideEffectFailure(
                        f"Primary transaction correlation mismatch in IdAllocations for nonce '{clean_nonce}': "
                        f"expected '{clean_primary_id}', found '{p_a_id}'."
                    )

        return {"header": header, "lines": child_lines, "journal_id": journal_id}

    def _verify_readback(
        self,
        *,
        spec: GovernedActionSpec,
        payload: Dict[str, Any],
        allocated_id: Optional[str],
        corr_id: str,
        clean_nonce: str,
        payload_hash: str,
        verify_secondary_journals: bool = False,
    ) -> Optional[Dict[str, Any]]:
        """
        Perform transaction-specific read-back verification against Google Sheets (`fresh=True`).
        Distinguishes:
        - `_ReadBackFailure`: primary row absent or transient storage outage (`PENDING_UNKNOWN`).
        - `_PartialSideEffectFailure`: primary row duplicated OR primary row written with
          mismatched state, missing/imbalanced child rows, inconsistent totals, or missing/invalid
          required accounting journals (`RECOVERY_REQUIRED`).
        """
        fresh_rows = self._get_fresh_records_with_retry(spec.target_tab)
        matched: Optional[Dict[str, Any]] = None

        lookup_id = str(allocated_id or "").strip()
        if not lookup_id and spec.id_field:
            raw_payload_id = _lookup_expected_value(payload, spec.id_field)
            if raw_payload_id:
                lookup_id = str(raw_payload_id).strip()

        scoped_rows: Optional[List[Dict[str, Any]]] = None
        if spec.readback.expect_absent or spec.readback.expect_absent_or_soft_deleted:
            target_criteria: List[Tuple[str, str]] = []
            if spec.id_field and lookup_id:
                target_criteria = [(spec.id_field, lookup_id)]
            elif spec.readback.primary_match_fields:
                for f_name in spec.readback.primary_match_fields:
                    expected_v = _lookup_expected_value(payload, f_name)
                    if expected_v is not None and str(expected_v).strip() != "":
                        target_criteria.append((f_name, str(expected_v).strip()))
            if not target_criteria:
                raise _ReadBackFailure(
                    f"Cannot verify deletion read-back on '{spec.target_tab}': missing target identifier."
                )
            existing_row = next(
                (
                    r for r in fresh_rows
                    if all(str(r.get(k, "")).strip() == v for k, v in target_criteria)
                ),
                None,
            )
            if spec.readback.expect_absent:
                if existing_row is not None:
                    raise _ReadBackFailure(
                        f"Deleted row matching {target_criteria} still present on read-back in '{spec.target_tab}'."
                    )
            else:
                if existing_row is not None:
                    is_deleted_flag = _normalize_scalar(existing_row.get("deleted", "")) == "true"
                    is_inactive_flag = _normalize_scalar(existing_row.get("active", "")) == "false"
                    if not (is_deleted_flag or is_inactive_flag):
                        raise _ReadBackFailure(
                            f"Soft-deleted row matching {target_criteria} in '{spec.target_tab}' is still active on read-back."
                        )
            matched = None
        elif spec.id_field and lookup_id:
            matched_rows = [
                r for r in fresh_rows
                if str(r.get(spec.id_field, "")).strip() == lookup_id
            ]
            if not matched_rows:
                raise _ReadBackFailure(
                    f"Primary row '{spec.target_tab}[{spec.id_field}={lookup_id}]' not found on read-back."
                )
            if len(matched_rows) > 1:
                raise _PartialSideEffectFailure(
                    f"Duplicate primary rows ({len(matched_rows)}) detected in '{spec.target_tab}' "
                    f"for {spec.id_field}={lookup_id}."
                )
            matched = matched_rows[0]
        elif spec.readback.primary_match_fields:
            criteria = []
            for f_name in spec.readback.primary_match_fields:
                expected_v = _lookup_expected_value(payload, f_name)
                if expected_v is not None and str(expected_v).strip() != "":
                    criteria.append((f_name, str(expected_v).strip()))
            if not criteria:
                raise _ReadBackFailure(
                    f"Cannot verify read-back on '{spec.target_tab}': missing match fields {spec.readback.primary_match_fields}."
                )
            scoped_rows = [
                r for r in fresh_rows
                if all(str(r.get(k, "")).strip() == v for k, v in criteria)
            ]
            matched = scoped_rows[0] if scoped_rows else None
            if matched is None:
                raise _ReadBackFailure(
                    f"Primary row matching {criteria} on '{spec.target_tab}' not found on read-back."
                )

        if spec.readback.bulk_rows_check is not None:
            bulk_check = spec.readback.bulk_rows_check
            rows_pool = scoped_rows if scoped_rows is not None else fresh_rows
            submitted_items: List[Dict[str, Any]] = []
            for list_key in bulk_check.payload_list_keys:
                raw_list = payload.get(list_key)
                if isinstance(raw_list, list):
                    submitted_items.extend(item for item in raw_list if isinstance(item, dict))
            if not submitted_items:
                raise _ReadBackFailure(
                    f"Bulk read-back failed on '{spec.target_tab}': no submitted rows found in payload keys {bulk_check.payload_list_keys}."
                )
            found_count = 0
            missing_keys: List[str] = []
            for item in submitted_items:
                exp_key = str(item.get(bulk_check.item_key_field, "") or "").strip()
                if not exp_key:
                    raise _ReadBackFailure(
                        f"Bulk read-back failed on '{spec.target_tab}': submitted row missing '{bulk_check.item_key_field}'."
                    )
                exp_state_raw = item.get(bulk_check.item_state_field) if bulk_check.item_state_field else None
                check_state = (
                    bulk_check.item_state_field is not None
                    and exp_state_raw is not None
                    and str(exp_state_raw).strip() != ""
                )
                exp_state_norm = _normalize_scalar(exp_state_raw) if check_state else ""
                found_item = any(
                    str(r.get(bulk_check.item_key_field, "") or "").strip() == exp_key
                    and (
                        not check_state
                        or _normalize_scalar(r.get(bulk_check.item_state_field or "", "")) == exp_state_norm
                    )
                    for r in rows_pool
                )
                if found_item:
                    found_count += 1
                else:
                    missing_keys.append(exp_key)
            if missing_keys:
                if found_count > 0:
                    raise _PartialSideEffectFailure(
                        f"Partial bulk write on '{spec.target_tab}': {found_count}/{len(submitted_items)} confirmed; "
                        f"missing {bulk_check.item_key_field}={missing_keys[:5]}."
                    )
                raise _ReadBackFailure(
                    f"Bulk read-back failed on '{spec.target_tab}': missing or unconfirmed row for {bulk_check.item_key_field}='{missing_keys[0]}'."
                )

        if matched is not None and spec.readback.state_assertions:
            for payload_key, record_field in spec.readback.state_assertions:
                exp_raw = _lookup_expected_value(payload, payload_key)
                if exp_raw is None or str(exp_raw).strip() == "":
                    continue
                exp_norm = _normalize_scalar(exp_raw)
                actual_norm = _normalize_scalar(matched.get(record_field, ""))
                if actual_norm != exp_norm:
                    raise _PartialSideEffectFailure(
                        f"State mismatch on '{spec.target_tab}.{record_field}': expected '{exp_norm}', got '{actual_norm}'."
                    )

        if matched is not None and spec.readback.clear_assertions:
            for record_field in spec.readback.clear_assertions:
                actual_val = str(matched.get(record_field, "") or "").strip()
                if actual_val != "":
                    raise _PartialSideEffectFailure(
                        f"Expected cleared field '{spec.target_tab}.{record_field}' to be empty, got '{actual_val}'."
                    )

        for child_check in spec.readback.child_checks:
            if child_check.condition_payload_key:
                cond_val = _lookup_expected_value(payload, child_check.condition_payload_key)
                if not cond_val:
                    continue

            if child_check.source_id_key == "allocated_id":
                fk_val = str(allocated_id or (matched.get(spec.id_field) if (matched and spec.id_field) else "") or "").strip()
            else:
                raw_fk = _lookup_expected_value(payload, child_check.source_id_key)
                if not raw_fk and matched:
                    raw_fk = matched.get(child_check.source_id_key)
                fk_val = str(raw_fk or "").strip()

            if not fk_val:
                raise _ReadBackFailure(
                    f"Missing foreign key '{child_check.source_id_key}' for child read-back on '{child_check.tab}'."
                )

            child_rows_all = self._get_fresh_records_with_retry(child_check.tab)
            child_rows = [
                r for r in child_rows_all
                if str(r.get(child_check.fk_field, "")).strip() == fk_val
            ]

            expected_min = 1
            if child_check.min_rows_payload_key:
                items_val = _lookup_expected_value(payload, child_check.min_rows_payload_key)
                if isinstance(items_val, list) and len(items_val) > 0:
                    expected_min = len(items_val)

            if len(child_rows) < expected_min:
                err_msg = (
                    f"Partial side effect on '{child_check.tab}' for {child_check.fk_field}={fk_val}: "
                    f"expected >= {expected_min} row(s), found {len(child_rows)}."
                )
                if matched is not None:
                    raise _PartialSideEffectFailure(err_msg)
                raise _ReadBackFailure(err_msg)

            if child_check.verify_journal_balance:
                if len(child_rows) < 2:
                    raise _PartialSideEffectFailure(
                        f"JournalLines incomplete on {fk_val}: expected >= 2 balanced lines, found {len(child_rows)}."
                    )
                tot_deb = Decimal("0")
                tot_crd = Decimal("0")
                for idx, r in enumerate(child_rows, start=1):
                    raw_d = r.get("debit_amount") if "debit_amount" in r else r.get("debit", 0)
                    raw_c = r.get("credit_amount") if "credit_amount" in r else r.get("credit", 0)
                    d_amt = self._parse_strict_decimal(raw_d, f"JournalLines[{fk_val}#{idx}].debit_amount")
                    c_amt = self._parse_strict_decimal(raw_c, f"JournalLines[{fk_val}#{idx}].credit_amount")
                    if d_amt < Decimal("0") or c_amt < Decimal("0"):
                        raise _PartialSideEffectFailure(
                            f"JournalLines negative amount on {fk_val} line #{idx}: debit={d_amt}, credit={c_amt}."
                        )
                    if (d_amt > Decimal("0") and c_amt > Decimal("0")) or (d_amt == Decimal("0") and c_amt == Decimal("0")):
                        raise _PartialSideEffectFailure(
                            f"JournalLines single-sided rule violated on {fk_val} line #{idx}: debit={d_amt}, credit={c_amt}."
                        )
                    tot_deb += d_amt
                    tot_crd += c_amt
                if tot_deb <= Decimal("0") or tot_crd <= Decimal("0"):
                    raise _PartialSideEffectFailure(
                        f"JournalLines non-positive totals on {fk_val}: debit={tot_deb}, credit={tot_crd}."
                    )
                if abs(tot_deb - tot_crd) > Decimal("0.01"):
                    raise _PartialSideEffectFailure(
                        f"JournalLines imbalance on {fk_val}: debit={tot_deb}, credit={tot_crd}."
                    )
                if matched is not None:
                    raw_hdr_deb = matched.get("total_debit")
                    raw_hdr_crd = matched.get("total_credit")
                    if raw_hdr_deb not in (None, ""):
                        hdr_deb = self._parse_strict_decimal(raw_hdr_deb, f"JournalHeaders[{fk_val}].total_debit")
                        if abs(hdr_deb - tot_deb) > Decimal("0.01"):
                            raise _PartialSideEffectFailure(
                                f"JournalHeaders total_debit ({hdr_deb}) mismatches JournalLines debit ({tot_deb}) on {fk_val}."
                            )
                    if raw_hdr_crd not in (None, ""):
                        hdr_crd = self._parse_strict_decimal(raw_hdr_crd, f"JournalHeaders[{fk_val}].total_credit")
                        if abs(hdr_crd - tot_crd) > Decimal("0.01"):
                            raise _PartialSideEffectFailure(
                                f"JournalHeaders total_credit ({hdr_crd}) mismatches JournalLines credit ({tot_crd}) on {fk_val}."
                            )

            # Financial consistency verification for SaleItems vs Sales subtotal / net bill_total
            # Accounting identity: bill_total = subtotal - discount_amount + tax_amount
            if child_check.tab == "SaleItems" and matched is not None:
                raw_subtotal = matched.get("subtotal")
                raw_bill_total = matched.get("bill_total")
                if raw_subtotal not in (None, "") or raw_bill_total not in (None, ""):
                    missing_lt = [r for r in child_rows if r.get("line_total") in (None, "")]
                    if missing_lt:
                        raise _PartialSideEffectFailure(
                            f"SaleItems for {fk_val} has {len(missing_lt)} row(s) missing required line_total."
                        )
                    lines_dec = sum(
                        self._parse_strict_decimal(r.get("line_total"), f"SaleItems[{fk_val}].line_total")
                        for r in child_rows
                    )
                    if raw_subtotal not in (None, ""):
                        expected_lines_dec = self._parse_strict_decimal(raw_subtotal, f"Sales[{fk_val}].subtotal")
                        expected_label = "Sales.subtotal"
                    else:
                        bill_dec = self._parse_strict_decimal(raw_bill_total, f"Sales[{fk_val}].bill_total")
                        disc_dec = self._parse_strict_decimal(matched.get("discount_amount") or 0, f"Sales[{fk_val}].discount_amount")
                        tax_dec = self._parse_strict_decimal(matched.get("tax_amount") or 0, f"Sales[{fk_val}].tax_amount")
                        expected_lines_dec = bill_dec + disc_dec - tax_dec
                        expected_label = "Sales.bill_total"
                    if abs(lines_dec - expected_lines_dec) > Decimal("0.50"):
                        raise _PartialSideEffectFailure(
                            f"SaleItems line_total sum ({lines_dec}) mismatches {expected_label} ({expected_lines_dec}) for {fk_val}."
                        )

        if verify_secondary_journals:
            resolved_primary_id = str(
                lookup_id
                or (matched.get(spec.id_field) if (matched and spec.id_field) else "")
                or ""
            ).strip() or None
            self._verify_required_accounting_journal(
                action=spec.action,
                primary_id=resolved_primary_id,
                primary_record=matched,
                payload=payload,
                clean_nonce=clean_nonce,
            )

        return matched

    def _build_replay_confirmed_result(
        self,
        *,
        existing_tx: Dict[str, Any],
        corr_id: str,
        clean_nonce: str,
        payload_hash: str,
        actor_user_id: str,
        clean_action: str,
        clean_tab: str,
        recovery_decision: Optional[str] = "IDEMPOTENT_REPLAY_COMMITTED",
    ) -> BridgeResult:
        snapshot = existing_tx.get("result_snapshot")
        record = snapshot if isinstance(snapshot, dict) else None
        allocated_id = existing_tx.get("allocated_id")
        tx_id = existing_tx.get("transaction_id")
        attempt_no = int(existing_tx.get("attempt_count") or 1)
        lifecycle = str(existing_tx.get("lifecycle_state") or TransactionState.COMMITTED.value)
        audit_ok = self._record_tx_audit(
            actor_user_id=actor_user_id,
            action=clean_action,
            target_tab=clean_tab,
            entity_id=str(allocated_id or clean_nonce),
            transaction_id=tx_id,
            correlation_id=corr_id,
            nonce=clean_nonce,
            lifecycle_state=lifecycle,
            attempt_number=attempt_no,
            reason="Idempotent replay returned verified committed outcome without duplicate write.",
            metadata={"is_replay": True, "recovery_decision": recovery_decision},
        )
        return BridgeResult(
            status="CONFIRMED",
            correlation_id=corr_id,
            nonce=clean_nonce,
            allocated_id=allocated_id,
            record=record,
            message=str(existing_tx.get("message") or "Transaction already confirmed (idempotent replay)."),
            retryable=False,
            http_status=200,
            payload_hash=payload_hash,
            transaction_id=tx_id,
            transaction_state=lifecycle,
            attempt_number=attempt_no,
            is_replay=True,
            audit_logged=audit_ok,
            recovery_decision=recovery_decision,
        )

    def recover_transaction(
        self,
        *,
        nonce: str,
        spec: GovernedActionSpec,
        payload: Dict[str, Any],
        corr_id: str,
        payload_hash: str,
        actor_user_id: str,
        actor_role: str,
        existing_tx: Dict[str, Any],
        requested_inv: List[str],
    ) -> Optional[BridgeResult]:
        """
        Evidence-based recovery inspection for an UNKNOWN / RECOVERY_REQUIRED / stale-lease transaction.

        Inspects authoritative Google Sheets (`IdAllocations`, `AuditLog`, target tab, child tabs)
        BEFORE permitting any retry:
        - Returns `CONFIRMED` (`is_replay=True`) if all required primary + child effects exist cleanly.
        - Returns `RECOVERY_REQUIRED` (HTTP 409, `retryable=False`) if orphan ID allocation, partial
          child writes, state mismatch, or duplicate primary rows are detected.
        - Returns `PENDING_UNKNOWN` (HTTP 504, `retryable=True`) if authoritative Sheets reads fail.
        - Returns `None` ONLY when Sheets is healthy AND zero side effects exist, authorizing a safe
          same-nonce retry.
        """
        clean_nonce = str(nonce or "").strip()
        tx_id = existing_tx.get("transaction_id")
        attempt_no = int(existing_tx.get("attempt_count") or 1)

        def _handle_recovery_transition_conflict(st_exc: InvalidStateTransitionError) -> BridgeResult:
            """
            TX-FINAL-06: Handle concurrent recovery CAS conflict safely.
            Losing worker receives an explicit handled current-state/conflict response
            (never uncaught 500, and never returns None to authorize a duplicate Sheets write).
            """
            try:
                latest = tx_coordinator.get_governed_transaction(clean_nonce)
            except CoordinatorDurabilityError as dur_exc:
                return BridgeResult(
                    status="REJECTED",
                    correlation_id=corr_id,
                    nonce=clean_nonce,
                    error_code=dur_exc.error_code,
                    message=(
                        f"Recovery blocked fail-closed: transaction coordinator unavailable "
                        f"({dur_exc.error_code})."
                    ),
                    retryable=False,
                    http_status=503,
                    payload_hash=payload_hash,
                    transaction_id=tx_id,
                    transaction_state=TransactionState.UNKNOWN.value,
                    failure_category=FailureCategory.DEPENDENCY_UNAVAILABLE.value,
                    attempt_number=attempt_no,
                )
            latest_state = str((latest or {}).get("lifecycle_state") or st_exc.current_state or TransactionState.UNKNOWN.value).strip().upper()
            latest_hash = str((latest or {}).get("payload_hash") or "").strip()
            latest_alloc = (latest or {}).get("allocated_id")
            latest_tx_id = (latest or {}).get("transaction_id") or tx_id
            latest_attempt = int((latest or {}).get("attempt_count") or attempt_no)

            if latest and latest_state in {TransactionState.COMMITTED.value, TransactionState.RECONCILED.value}:
                if latest_hash and latest_hash != payload_hash:
                    return BridgeResult(
                        status="REJECTED",
                        correlation_id=corr_id,
                        nonce=clean_nonce,
                        allocated_id=latest_alloc,
                        error_code="IDEMPOTENCY_PAYLOAD_CONFLICT",
                        message=f"Idempotency conflict: nonce '{clean_nonce}' already committed with a different payload.",
                        retryable=False,
                        http_status=409,
                        payload_hash=payload_hash,
                        transaction_id=latest_tx_id,
                        transaction_state=latest_state,
                        failure_category=FailureCategory.IDEMPOTENCY_CONFLICT.value,
                        attempt_number=latest_attempt,
                    )
                return self._build_replay_confirmed_result(
                    existing_tx=latest,
                    corr_id=corr_id,
                    clean_nonce=clean_nonce,
                    payload_hash=payload_hash,
                    actor_user_id=actor_user_id,
                    clean_action=spec.action,
                    clean_tab=spec.target_tab,
                    recovery_decision="CONCURRENT_RECOVERY_ALREADY_COMMITTED",
                )

            if latest_state == TransactionState.RECOVERY_REQUIRED.value:
                return BridgeResult(
                    status="RECOVERY_REQUIRED",
                    correlation_id=corr_id,
                    nonce=clean_nonce,
                    allocated_id=latest_alloc,
                    error_code=str((latest or {}).get("error_code") or "RECOVERY_REQUIRED"),
                    message=(
                        "Transaction is quarantined in RECOVERY_REQUIRED state after concurrent recovery inspection. "
                        "Automatic retry is blocked until Owner reconciliation completes."
                    ),
                    retryable=False,
                    http_status=409,
                    payload_hash=payload_hash,
                    transaction_id=latest_tx_id,
                    transaction_state=TransactionState.RECOVERY_REQUIRED.value,
                    failure_category=FailureCategory.RECOVERY_REQUIRED.value,
                    attempt_number=latest_attempt,
                    recovery_decision="CONCURRENT_RECOVERY_QUARANTINED",
                )

            return BridgeResult(
                status="REJECTED",
                correlation_id=corr_id,
                nonce=clean_nonce,
                allocated_id=latest_alloc,
                error_code="CONCURRENT_RECOVERY_CONFLICT",
                message=(
                    f"Concurrent recovery in progress for nonce '{clean_nonce}' "
                    f"(authoritative state is now '{latest_state}'). Duplicate execution blocked; "
                    "check transaction status before retrying."
                ),
                retryable=True,
                http_status=409,
                payload_hash=payload_hash,
                transaction_id=latest_tx_id,
                transaction_state=latest_state,
                failure_category=FailureCategory.DUPLICATE_REQUEST.value,
                attempt_number=latest_attempt,
                recovery_decision="CONCURRENT_RECOVERY_LOST_CAS",
            )

        alloc_match: Optional[Dict[str, Any]] = None
        audit_match: Optional[Dict[str, Any]] = None
        read_errors: List[str] = []

        try:
            alloc_rows = self._get_fresh_records_with_retry("IdAllocations", max_attempts=2, retry_delay_s=0.05)
            alloc_match = next(
                (r for r in alloc_rows if isinstance(r, dict) and str(r.get("nonce", "")).strip() == clean_nonce),
                None,
            )
        except Exception as exc:
            read_errors.append(f"IdAllocations: {exc}")

        try:
            audit_rows = self._get_fresh_records_with_retry("AuditLog", max_attempts=2, retry_delay_s=0.05)
            alloc_id_hint = str((alloc_match or {}).get("allocated_id") or existing_tx.get("allocated_id") or "").strip()
            for row in reversed(audit_rows):
                if not isinstance(row, dict):
                    continue
                row_related = str(row.get("related_record_id", "")).strip()
                row_entity = str(row.get("entity_id", "")).strip()
                row_reason = str(row.get("reason", "")).strip()
                row_new = str(row.get("new_value", "")).strip()
                if (
                    clean_nonce in {row_related, row_entity}
                    or (clean_nonce and (clean_nonce in row_reason or clean_nonce in row_new))
                    or (alloc_id_hint and row_entity == alloc_id_hint)
                ):
                    audit_match = row
                    break
        except Exception as exc:
            read_errors.append(f"AuditLog: {exc}")

        existing_state = str(existing_tx.get("lifecycle_state") or "").strip().upper()

        if read_errors:
            if existing_state == TransactionState.RECOVERY_REQUIRED.value:
                return BridgeResult(
                    status="RECOVERY_REQUIRED",
                    correlation_id=corr_id,
                    nonce=clean_nonce,
                    allocated_id=existing_tx.get("allocated_id"),
                    error_code="RECOVERY_STORAGE_UNAVAILABLE",
                    message=(
                        "Transaction remains quarantined in RECOVERY_REQUIRED while authoritative "
                        "Google Sheets status tables are unreachable. Automatic retry is blocked."
                    ),
                    retryable=False,
                    http_status=409,
                    payload_hash=payload_hash,
                    transaction_id=tx_id,
                    transaction_state=TransactionState.RECOVERY_REQUIRED.value,
                    failure_category=FailureCategory.RECOVERY_REQUIRED.value,
                    attempt_number=attempt_no,
                    recovery_decision="QUARANTINED_STORAGE_UNAVAILABLE",
                )
            try:
                tx_coordinator.transition_governed_transaction(
                    nonce=clean_nonce,
                    lifecycle_state=TransactionState.UNKNOWN.value,
                    bridge_status="PENDING_UNKNOWN",
                    failure_category=FailureCategory.WRITE_OUTCOME_UNKNOWN.value,
                    error_code="RECOVERY_STORAGE_UNAVAILABLE",
                    message="Recovery inspection blocked: authoritative Sheets status tables are unreachable.",
                    recovery_decision="DEFER_STORAGE_UNAVAILABLE",
                    step_event={"step": "RECOVERY_DEFERRED_STORAGE_ERROR", "errors": read_errors[:3]},
                    clear_lease=True,
                    authority=TransitionAuthority.RECOVERY,
                    expected_from_state=TransactionState.UNKNOWN,
                    actor="SYSTEM_RECOVERY",
                    reason="Recovery inspection blocked: authoritative Sheets status tables unreachable.",
                    evidence={"errors": read_errors[:3]},
                )
            except InvalidStateTransitionError as st_exc:
                return _handle_recovery_transition_conflict(st_exc)
            audit_ok = self._record_tx_audit(
                actor_user_id=actor_user_id,
                action=spec.action,
                target_tab=spec.target_tab,
                entity_id=str(existing_tx.get("allocated_id") or clean_nonce),
                transaction_id=tx_id,
                correlation_id=corr_id,
                nonce=clean_nonce,
                lifecycle_state=TransactionState.UNKNOWN.value,
                failure_category=FailureCategory.WRITE_OUTCOME_UNKNOWN.value,
                error_code="RECOVERY_STORAGE_UNAVAILABLE",
                attempt_number=attempt_no,
                reason="Recovery check could not reach Google Sheets; blind retry prevented.",
            )
            return BridgeResult(
                status="PENDING_UNKNOWN",
                correlation_id=corr_id,
                nonce=clean_nonce,
                allocated_id=existing_tx.get("allocated_id"),
                error_code="RECOVERY_STORAGE_UNAVAILABLE",
                message=(
                    "Outcome still unknown: authoritative Google Sheets status tables are unreachable. "
                    "Blind retry blocked; re-check transaction status once storage recovers."
                ),
                retryable=True,
                http_status=504,
                payload_hash=payload_hash,
                transaction_id=tx_id,
                transaction_state=TransactionState.UNKNOWN.value,
                failure_category=FailureCategory.WRITE_OUTCOME_UNKNOWN.value,
                attempt_number=attempt_no,
                audit_logged=audit_ok,
                recovery_decision="DEFER_STORAGE_UNAVAILABLE",
            )

        candidate_id = str(
            (alloc_match or {}).get("allocated_id")
            or existing_tx.get("allocated_id")
            or (audit_match or {}).get("entity_id")
            or (_lookup_expected_value(payload, spec.id_field) if spec.id_field else "")
            or ""
        ).strip() or None

        has_prior_evidence = bool(alloc_match or audit_match or candidate_id)
        if has_prior_evidence:
            try:
                # Verify allocation table identity consistency before accepting readback
                if alloc_match is not None:
                    alloc_tab = str(alloc_match.get("tab_name") or "").strip()
                    if alloc_tab and alloc_tab != "BillNumbers" and alloc_tab != spec.target_tab:
                        raise _PartialSideEffectFailure(
                            f"IdAllocations tab mismatch for nonce '{clean_nonce}': "
                            f"expected '{spec.target_tab}', found '{alloc_tab}'."
                        )
                    alloc_id_val = str(alloc_match.get("allocated_id") or "").strip()
                    tx_alloc_val = str(existing_tx.get("allocated_id") or "").strip()
                    if alloc_id_val and tx_alloc_val and alloc_id_val != tx_alloc_val:
                        raise _PartialSideEffectFailure(
                            f"IdAllocations allocated_id mismatch for nonce '{clean_nonce}': "
                            f"coordinator has '{tx_alloc_val}', Sheets has '{alloc_id_val}'."
                        )

                verified_record = self._verify_readback(
                    spec=spec,
                    payload=payload,
                    allocated_id=candidate_id,
                    corr_id=corr_id,
                    clean_nonce=clean_nonce,
                    payload_hash=payload_hash,
                    verify_secondary_journals=True,
                )
                # Verified complete commit (primary + child + required accounting journals) -> recover to COMMITTED!
                final_alloc_id = candidate_id
                if not final_alloc_id and verified_record and spec.id_field and verified_record.get(spec.id_field):
                    final_alloc_id = str(verified_record.get(spec.id_field)).strip()
                tabs_to_clear = set(requested_inv) | set(spec.allowed_invalidate_tabs) | {spec.target_tab}
                for tab in tabs_to_clear:
                    db.invalidate_tab_cache(tab)
                try:
                    tx_coordinator.transition_governed_transaction(
                        nonce=clean_nonce,
                        lifecycle_state=TransactionState.COMMITTED.value,
                        bridge_status="CONFIRMED",
                        failure_category=None,
                        error_code=None,
                        allocated_id=final_alloc_id,
                        message="Recovered confirmed transaction from authoritative Google Sheets state without duplicate write.",
                        recovery_decision="AUTO_CONFIRMED_FROM_SHEETS",
                        result_snapshot=verified_record if isinstance(verified_record, dict) else None,
                        step_event={"step": "RECOVERY_AUTO_CONFIRMED", "allocated_id": final_alloc_id},
                        clear_lease=True,
                        authority=TransitionAuthority.RECOVERY,
                        expected_from_state=(TransactionState.UNKNOWN, TransactionState.RECOVERY_REQUIRED),
                        actor="SYSTEM_RECOVERY",
                        reason="Verified complete commit (including required child and accounting journal records) in authoritative Google Sheets during recovery.",
                        evidence={"allocated_id": final_alloc_id, "alloc_match": bool(alloc_match), "audit_match": bool(audit_match)},
                    )
                except InvalidStateTransitionError as st_exc:
                    return _handle_recovery_transition_conflict(st_exc)
                audit_ok = self._record_tx_audit(
                    actor_user_id=actor_user_id,
                    action=spec.action,
                    target_tab=spec.target_tab,
                    entity_id=str(final_alloc_id or clean_nonce),
                    transaction_id=tx_id,
                    correlation_id=corr_id,
                    nonce=clean_nonce,
                    lifecycle_state=TransactionState.COMMITTED.value,
                    attempt_number=attempt_no,
                    reason="Recovery verified existing complete commit in Google Sheets; prevented duplicate write.",
                    metadata={"recovery_decision": "AUTO_CONFIRMED_FROM_SHEETS"},
                )
                return BridgeResult(
                    status="CONFIRMED",
                    correlation_id=corr_id,
                    nonce=clean_nonce,
                    allocated_id=final_alloc_id,
                    record=verified_record if isinstance(verified_record, dict) else None,
                    message="Transaction was already committed in Google Sheets (recovered cleanly without duplicate write).",
                    retryable=False,
                    http_status=200,
                    payload_hash=payload_hash,
                    transaction_id=tx_id,
                    transaction_state=TransactionState.COMMITTED.value,
                    attempt_number=attempt_no,
                    is_replay=True,
                    audit_logged=audit_ok,
                    recovery_decision="AUTO_CONFIRMED_FROM_SHEETS",
                )
            except _PartialSideEffectFailure as partial_exc:
                if existing_state != TransactionState.RECOVERY_REQUIRED.value:
                    try:
                        tx_coordinator.transition_governed_transaction(
                            nonce=clean_nonce,
                            lifecycle_state=TransactionState.RECOVERY_REQUIRED.value,
                            bridge_status="RECOVERY_REQUIRED",
                            failure_category=FailureCategory.RECOVERY_REQUIRED.value,
                            error_code="PARTIAL_SIDE_EFFECT_RECOVERY_REQUIRED",
                            allocated_id=candidate_id,
                            message=str(partial_exc),
                            recovery_decision="QUARANTINED_PARTIAL_SIDE_EFFECT",
                            step_event={"step": "RECOVERY_QUARANTINED_PARTIAL", "detail": str(partial_exc)[:240]},
                            clear_lease=True,
                            authority=TransitionAuthority.RECOVERY,
                            expected_from_state=TransactionState.UNKNOWN,
                            actor="SYSTEM_RECOVERY",
                            reason=str(partial_exc),
                            evidence={"detail": str(partial_exc)[:240], "allocated_id": candidate_id},
                        )
                    except InvalidStateTransitionError as st_exc:
                        return _handle_recovery_transition_conflict(st_exc)
                audit_ok = self._record_tx_audit(
                    actor_user_id=actor_user_id,
                    action=spec.action,
                    target_tab=spec.target_tab,
                    entity_id=str(candidate_id or clean_nonce),
                    transaction_id=tx_id,
                    correlation_id=corr_id,
                    nonce=clean_nonce,
                    lifecycle_state=TransactionState.RECOVERY_REQUIRED.value,
                    failure_category=FailureCategory.RECOVERY_REQUIRED.value,
                    error_code="PARTIAL_SIDE_EFFECT_RECOVERY_REQUIRED",
                    attempt_number=attempt_no,
                    reason=str(partial_exc),
                )
                return BridgeResult(
                    status="RECOVERY_REQUIRED",
                    correlation_id=corr_id,
                    nonce=clean_nonce,
                    allocated_id=candidate_id,
                    error_code="PARTIAL_SIDE_EFFECT_RECOVERY_REQUIRED",
                    message=(
                        f"Recovery required: partial or inconsistent side effects detected in Google Sheets ({partial_exc}). "
                        "Automatic retry is blocked to prevent duplicate corruption; Owner reconciliation is required."
                    ),
                    retryable=False,
                    http_status=409,
                    payload_hash=payload_hash,
                    transaction_id=tx_id,
                    transaction_state=TransactionState.RECOVERY_REQUIRED.value,
                    failure_category=FailureCategory.RECOVERY_REQUIRED.value,
                    attempt_number=attempt_no,
                    audit_logged=audit_ok,
                    recovery_decision="QUARANTINED_PARTIAL_SIDE_EFFECT",
                )
            except _ReadBackFailure as rb_exc:
                # Transient read failure MUST NOT clear RECOVERY_REQUIRED quarantine and MUST NOT allow retry
                if "Transient read-back error" in str(rb_exc):
                    if existing_state == TransactionState.RECOVERY_REQUIRED.value:
                        return BridgeResult(
                            status="RECOVERY_REQUIRED",
                            correlation_id=corr_id,
                            nonce=clean_nonce,
                            allocated_id=candidate_id,
                            error_code="RECOVERY_STORAGE_UNAVAILABLE",
                            message=(
                                f"Transaction remains quarantined in RECOVERY_REQUIRED while target/accounting "
                                f"table verification cannot reach Google Sheets ({rb_exc})."
                            ),
                            retryable=False,
                            http_status=409,
                            payload_hash=payload_hash,
                            transaction_id=tx_id,
                            transaction_state=TransactionState.RECOVERY_REQUIRED.value,
                            failure_category=FailureCategory.RECOVERY_REQUIRED.value,
                            attempt_number=attempt_no,
                            recovery_decision="QUARANTINED_STORAGE_UNAVAILABLE",
                        )
                    return BridgeResult(
                        status="PENDING_UNKNOWN",
                        correlation_id=corr_id,
                        nonce=clean_nonce,
                        allocated_id=candidate_id,
                        error_code="RECOVERY_STORAGE_UNAVAILABLE",
                        message=f"Outcome still unknown: target table read failed during recovery ({rb_exc}).",
                        retryable=True,
                        http_status=504,
                        payload_hash=payload_hash,
                        transaction_id=tx_id,
                        transaction_state=TransactionState.UNKNOWN.value,
                        failure_category=FailureCategory.WRITE_OUTCOME_UNKNOWN.value,
                        attempt_number=attempt_no,
                        recovery_decision="DEFER_STORAGE_UNAVAILABLE",
                    )
                # If IdAllocations or AuditLog already recorded this nonce, but target row is absent,
                # that is an orphan allocation / partial write -> MUST quarantine, NOT blindly retry!
                if alloc_match or audit_match:
                    quarantine_msg = (
                        f"Orphan allocation/audit record detected for nonce '{clean_nonce}' "
                        f"(allocated_id={candidate_id}), but target state verification failed: {rb_exc}"
                    )
                    if existing_state != TransactionState.RECOVERY_REQUIRED.value:
                        try:
                            tx_coordinator.transition_governed_transaction(
                                nonce=clean_nonce,
                                lifecycle_state=TransactionState.RECOVERY_REQUIRED.value,
                                bridge_status="RECOVERY_REQUIRED",
                                failure_category=FailureCategory.RECOVERY_REQUIRED.value,
                                error_code="ORPHAN_ALLOCATION_RECOVERY_REQUIRED",
                                allocated_id=candidate_id,
                                message=quarantine_msg,
                                recovery_decision="QUARANTINED_ORPHAN_ALLOCATION",
                                step_event={"step": "RECOVERY_QUARANTINED_ORPHAN", "detail": str(rb_exc)[:240]},
                                clear_lease=True,
                                authority=TransitionAuthority.RECOVERY,
                                expected_from_state=TransactionState.UNKNOWN,
                                actor="SYSTEM_RECOVERY",
                                reason=quarantine_msg,
                                evidence={"detail": str(rb_exc)[:240], "allocated_id": candidate_id},
                            )
                        except InvalidStateTransitionError as st_exc:
                            return _handle_recovery_transition_conflict(st_exc)
                    audit_ok = self._record_tx_audit(
                        actor_user_id=actor_user_id,
                        action=spec.action,
                        target_tab=spec.target_tab,
                        entity_id=str(candidate_id or clean_nonce),
                        transaction_id=tx_id,
                        correlation_id=corr_id,
                        nonce=clean_nonce,
                        lifecycle_state=TransactionState.RECOVERY_REQUIRED.value,
                        failure_category=FailureCategory.RECOVERY_REQUIRED.value,
                        error_code="ORPHAN_ALLOCATION_RECOVERY_REQUIRED",
                        attempt_number=attempt_no,
                        reason=quarantine_msg,
                    )
                    return BridgeResult(
                        status="RECOVERY_REQUIRED",
                        correlation_id=corr_id,
                        nonce=clean_nonce,
                        allocated_id=candidate_id,
                        error_code="ORPHAN_ALLOCATION_RECOVERY_REQUIRED",
                        message=(
                            f"Recovery required: {quarantine_msg}. Automatic retry is blocked; "
                            "Owner must inspect and reconcile this transaction."
                        ),
                        retryable=False,
                        http_status=409,
                        payload_hash=payload_hash,
                        transaction_id=tx_id,
                        transaction_state=TransactionState.RECOVERY_REQUIRED.value,
                        failure_category=FailureCategory.RECOVERY_REQUIRED.value,
                        attempt_number=attempt_no,
                        audit_logged=audit_ok,
                        recovery_decision="QUARANTINED_ORPHAN_ALLOCATION",
                    )

        # If previously explicitly quarantined as RECOVERY_REQUIRED with no verified recovery, keep blocked
        if existing_state == TransactionState.RECOVERY_REQUIRED.value:
            return BridgeResult(
                status="RECOVERY_REQUIRED",
                correlation_id=corr_id,
                nonce=clean_nonce,
                allocated_id=existing_tx.get("allocated_id"),
                error_code=str(existing_tx.get("error_code") or "RECOVERY_REQUIRED"),
                message=(
                    "Transaction is quarantined in RECOVERY_REQUIRED state. "
                    "Automatic retry is blocked until Owner reconciliation completes."
                ),
                retryable=False,
                http_status=409,
                payload_hash=payload_hash,
                transaction_id=tx_id,
                transaction_state=TransactionState.RECOVERY_REQUIRED.value,
                failure_category=FailureCategory.RECOVERY_REQUIRED.value,
                attempt_number=attempt_no,
                recovery_decision="QUARANTINED_AWAITING_OPERATOR",
            )

        # Authoritative Sheets confirmed healthy & ZERO side effects found -> safe to transition to PENDING and retry
        try:
            tx_coordinator.transition_governed_transaction(
                nonce=clean_nonce,
                lifecycle_state=TransactionState.PENDING.value,
                bridge_status="PENDING_UNKNOWN",
                failure_category=None,
                error_code=None,
                message="Recovery inspection confirmed zero side effects in Google Sheets; safe to retry with same nonce.",
                recovery_decision="CONFIRMED_ABSENT_SAFE_TO_RETRY",
                step_event={"step": "RECOVERY_CONFIRMED_ABSENT_RETRY_ALLOWED"},
                clear_lease=True,
                authority=TransitionAuthority.RECOVERY,
                expected_from_state=TransactionState.UNKNOWN,
                actor="SYSTEM_RECOVERY",
                reason="Recovery inspection confirmed zero side effects in authoritative Google Sheets.",
                evidence={"alloc_match": False, "audit_match": False},
            )
        except InvalidStateTransitionError as st_exc:
            return _handle_recovery_transition_conflict(st_exc)
        return None

    def _find_existing_sheets_allocation_for_nonce(self, clean_nonce: str) -> Optional[Dict[str, Any]]:
        """
        Post-coordinator-loss safeguard (TX-AUDIT-02 / TX-FINAL-02):
        When a nonce is not present in the local SQLite coordinator (e.g., after local DB wipe
        or replacement), inspect authoritative Google Sheets `IdAllocations` before transmitting
        any gateway POST so previously allocated/committed transactions recover cleanly without
        blindly duplicating writes.

        FAIL-CLOSED CONTRACT (TX-FINAL-02):
        - Returns `None` ONLY when `IdAllocations` was read cleanly as a valid list of dicts
          and no matching row was found.
        - Raises `_SheetsAllocationLookupError` on ANY timeout, connectivity failure, exception,
          non-list malformed response, or malformed row structure so callers NEVER mistake a read
          failure for "no allocation exists".
        """
        if not clean_nonce:
            return None
        try:
            alloc_rows = db.get_records("IdAllocations", fresh=True)
        except Exception as exc:
            logger.error("Pre-write IdAllocations nonce check FAILED for '%s': %s", clean_nonce, exc)
            raise _SheetsAllocationLookupError(
                f"Failed to read authoritative IdAllocations for nonce '{clean_nonce}': {exc}"
            ) from exc

        if not isinstance(alloc_rows, list):
            logger.error(
                "Pre-write IdAllocations nonce check returned malformed non-list (%s) for '%s'",
                type(alloc_rows).__name__,
                clean_nonce,
            )
            raise _SheetsAllocationLookupError(
                f"Malformed IdAllocations response ({type(alloc_rows).__name__}) while checking nonce '{clean_nonce}'."
            )

        for idx, row in enumerate(alloc_rows):
            if not isinstance(row, dict):
                raise _SheetsAllocationLookupError(
                    f"Malformed IdAllocations entry at index {idx} ({type(row).__name__}) while checking nonce '{clean_nonce}'."
                )
            if str(row.get("nonce", "")).strip() == clean_nonce:
                return row
        return None

    def execute_governed_write(
        self,
        *,
        action: str,
        target_tab: str,
        payload: Dict[str, Any],
        nonce: str,
        actor_user_id: str,
        actor_role: str,
        id_field: Optional[str] = None,
        invalidate_tabs: Optional[List[str]] = None,
        correlation_id: Optional[str] = None,
    ) -> BridgeResult:
        corr_id = correlation_id or f"CORR-{uuid.uuid4().hex[:12].upper()}"
        clean_nonce = str(nonce or "").strip()
        clean_action = str(action or "").strip().upper()
        clean_tab = str(target_tab or "").strip()

        if not clean_nonce:
            return BridgeResult(
                status="REJECTED",
                correlation_id=corr_id,
                nonce="",
                error_code="MISSING_IDEMPOTENCY_NONCE",
                message="Client idempotency nonce is required for governed writes.",
                retryable=False,
                http_status=422,
                transaction_state=TransactionState.FAILED.value,
                failure_category=FailureCategory.VALIDATION_ERROR.value,
            )

        if is_forbidden_scratch_tab(clean_tab):
            return BridgeResult(
                status="REJECTED",
                correlation_id=corr_id,
                nonce=clean_nonce,
                error_code="SCRATCH_TAB_FORBIDDEN",
                message=f"Write rejected: legacy scratch tab '{clean_tab}' is forbidden.",
                retryable=False,
                http_status=403,
                transaction_state=TransactionState.FAILED.value,
                failure_category=FailureCategory.AUTHORIZATION_ERROR.value,
            )

        # Strict centralized action-to-table allowlist enforcement
        spec = get_governed_action_spec(clean_action)
        if spec is None:
            return BridgeResult(
                status="REJECTED",
                correlation_id=corr_id,
                nonce=clean_nonce,
                error_code="UNREGISTERED_GOVERNED_ACTION",
                message=f"Governed action '{clean_action}' is not registered in the allowlist.",
                retryable=False,
                http_status=403,
                transaction_state=TransactionState.FAILED.value,
                failure_category=FailureCategory.AUTHORIZATION_ERROR.value,
            )

        if clean_tab != spec.target_tab:
            return BridgeResult(
                status="REJECTED",
                correlation_id=corr_id,
                nonce=clean_nonce,
                error_code="ACTION_TABLE_MISMATCH",
                message=f"Action '{clean_action}' may only target '{spec.target_tab}', not '{clean_tab}'.",
                retryable=False,
                http_status=422,
                transaction_state=TransactionState.FAILED.value,
                failure_category=FailureCategory.VALIDATION_ERROR.value,
            )

        if id_field != spec.id_field:
            return BridgeResult(
                status="REJECTED",
                correlation_id=corr_id,
                nonce=clean_nonce,
                error_code="ACTION_ID_FIELD_MISMATCH",
                message=f"Action '{clean_action}' requires id_field='{spec.id_field}', got '{id_field}'.",
                retryable=False,
                http_status=422,
                transaction_state=TransactionState.FAILED.value,
                failure_category=FailureCategory.VALIDATION_ERROR.value,
            )

        requested_inv = [str(t or "").strip() for t in (invalidate_tabs or []) if str(t or "").strip()]
        bad_inv_tabs = [
            t for t in requested_inv
            if is_forbidden_scratch_tab(t) or t not in spec.allowed_invalidate_tabs
        ]
        if bad_inv_tabs:
            return BridgeResult(
                status="REJECTED",
                correlation_id=corr_id,
                nonce=clean_nonce,
                error_code="UNAUTHORIZED_INVALIDATION_TAB",
                message=f"Action '{clean_action}' attempted unauthorized cache invalidation tabs: {bad_inv_tabs}.",
                retryable=False,
                http_status=422,
                transaction_state=TransactionState.FAILED.value,
                failure_category=FailureCategory.VALIDATION_ERROR.value,
            )

        # Fail-closed schema write gate across the FULL authoritative union of tabs
        candidate_write_tabs: List[str] = [clean_tab]
        for sec_tab in sorted(spec.allowed_invalidate_tabs):
            if sec_tab not in candidate_write_tabs:
                candidate_write_tabs.append(sec_tab)
        for req_tab in requested_inv:
            if req_tab not in candidate_write_tabs:
                candidate_write_tabs.append(req_tab)
        for child_check in spec.readback.child_checks:
            if child_check.tab not in candidate_write_tabs:
                candidate_write_tabs.append(child_check.tab)

        for candidate_tab in candidate_write_tabs:
            schema_block = get_schema_write_block_reason(candidate_tab)
            if schema_block is not None:
                is_secondary = candidate_tab != clean_tab
                base_msg = str(
                    schema_block.get("message")
                    or f"Governed write blocked for '{candidate_tab}'. Data was NOT SAVED."
                )
                msg = (
                    f"Action '{clean_action}' blocked on secondary table '{candidate_tab}': {base_msg}"
                    if is_secondary
                    else base_msg
                )
                return BridgeResult(
                    status="BLOCKED_PENDING_OWNER_SETUP",
                    correlation_id=corr_id,
                    nonce=clean_nonce,
                    error_code=str(schema_block.get("error_code") or "PENDING_OWNER_MAPPING"),
                    dependency=str(schema_block.get("dependency") or "OWNER_SCHEMA_MAPPING_DEPENDENCY"),
                    message=msg,
                    retryable=False,
                    http_status=503,
                    transaction_state=TransactionState.FAILED.value,
                    failure_category=FailureCategory.DEPENDENCY_UNAVAILABLE.value,
                )

        payload_hash = self.compute_payload_hash(
            action=clean_action,
            target_tab=clean_tab,
            nonce=clean_nonce,
            actor_user_id=actor_user_id,
            actor_role=actor_role,
            payload=payload,
        )

        # Fast-path coordinator durability + idempotency / conflict / recovery inspection
        # BEFORE preflight duplicate-ID check so:
        # - Missing/unwritable coordinator fails closed immediately with HTTP 503 (TX-AUDIT-02).
        # - Replays of already-committed writes return clean replays without duplicate writes.
        # - Conflicting nonces reject immediately with HTTP 409 IDEMPOTENCY_CONFLICT.
        try:
            tx_coordinator.assert_writable_coordinator()
            prior_tx = tx_coordinator.get_governed_transaction(clean_nonce)
        except CoordinatorDurabilityError as dur_exc:
            logger.critical(
                "Governed write blocked — coordinator unavailable/misconfigured (%s): %s",
                dur_exc.error_code,
                dur_exc,
            )
            return BridgeResult(
                status="REJECTED",
                correlation_id=corr_id,
                nonce=clean_nonce,
                error_code=dur_exc.error_code,
                message=(
                    f"Write blocked fail-closed: transaction coordinator is unavailable or misconfigured "
                    f"({dur_exc.error_code}). Form data was NOT SAVED."
                ),
                retryable=False,
                http_status=503,
                payload_hash=payload_hash,
                transaction_state=TransactionState.FAILED.value,
                failure_category=FailureCategory.DEPENDENCY_UNAVAILABLE.value,
            )
        if prior_tx is not None:
            prior_action = str(prior_tx.get("action") or "").strip().upper()
            prior_tab = str(prior_tx.get("target_tab") or "").strip()
            prior_hash = str(prior_tx.get("payload_hash") or "").strip()
            prior_state = str(prior_tx.get("lifecycle_state") or "").strip().upper()
            if prior_action != clean_action or prior_tab != clean_tab:
                return BridgeResult(
                    status="REJECTED",
                    correlation_id=corr_id,
                    nonce=clean_nonce,
                    error_code="IDEMPOTENCY_ACTION_CONFLICT",
                    message=(
                        f"Idempotency conflict: nonce '{clean_nonce}' was already used for "
                        f"action '{prior_action}' on '{prior_tab}', not '{clean_action}' on '{clean_tab}'."
                    ),
                    retryable=False,
                    http_status=409,
                    payload_hash=payload_hash,
                    transaction_id=prior_tx.get("transaction_id"),
                    transaction_state=TransactionState.FAILED.value,
                    failure_category=FailureCategory.IDEMPOTENCY_CONFLICT.value,
                )
            if prior_hash != payload_hash and (
                prior_state != TransactionState.FAILED.value
                or bool(prior_tx.get("allocated_id"))
            ):
                return BridgeResult(
                    status="REJECTED",
                    correlation_id=corr_id,
                    nonce=clean_nonce,
                    error_code="IDEMPOTENCY_PAYLOAD_CONFLICT",
                    message=(
                        f"Idempotency conflict: nonce '{clean_nonce}' was already used for '{clean_action}' "
                        "with a different request payload. Generate a new nonce for a different mutation."
                    ),
                    retryable=False,
                    http_status=409,
                    payload_hash=payload_hash,
                    transaction_id=prior_tx.get("transaction_id"),
                    transaction_state=TransactionState.FAILED.value,
                    failure_category=FailureCategory.IDEMPOTENCY_CONFLICT.value,
                )
            if prior_state in {TransactionState.COMMITTED.value, TransactionState.RECONCILED.value}:
                return self._build_replay_confirmed_result(
                    existing_tx=prior_tx,
                    corr_id=corr_id,
                    clean_nonce=clean_nonce,
                    payload_hash=payload_hash,
                    actor_user_id=actor_user_id,
                    clean_action=clean_action,
                    clean_tab=clean_tab,
                )
            if prior_state in {TransactionState.UNKNOWN.value, TransactionState.RECOVERY_REQUIRED.value}:
                try:
                    recovery_res = self.recover_transaction(
                        nonce=clean_nonce,
                        spec=spec,
                        payload=payload,
                        corr_id=corr_id,
                        payload_hash=payload_hash,
                        actor_user_id=actor_user_id,
                        actor_role=actor_role,
                        existing_tx=prior_tx,
                        requested_inv=requested_inv,
                    )
                except CoordinatorDurabilityError as dur_exc:
                    return BridgeResult(
                        status="REJECTED",
                        correlation_id=corr_id,
                        nonce=clean_nonce,
                        error_code=dur_exc.error_code,
                        message=(
                            f"Write blocked fail-closed during recovery: transaction coordinator unavailable "
                            f"({dur_exc.error_code}). Form data was NOT SAVED."
                        ),
                        retryable=False,
                        http_status=503,
                        payload_hash=payload_hash,
                        transaction_id=prior_tx.get("transaction_id"),
                        transaction_state=TransactionState.UNKNOWN.value,
                        failure_category=FailureCategory.DEPENDENCY_UNAVAILABLE.value,
                    )
                except InvalidStateTransitionError as st_exc:
                    try:
                        latest = tx_coordinator.get_governed_transaction(clean_nonce) or {}
                    except CoordinatorDurabilityError as dur_exc:
                        return BridgeResult(
                            status="REJECTED",
                            correlation_id=corr_id,
                            nonce=clean_nonce,
                            error_code=dur_exc.error_code,
                            message=f"Write blocked fail-closed: coordinator unavailable ({dur_exc.error_code}).",
                            retryable=False,
                            http_status=503,
                            payload_hash=payload_hash,
                            transaction_id=prior_tx.get("transaction_id"),
                            transaction_state=TransactionState.UNKNOWN.value,
                            failure_category=FailureCategory.DEPENDENCY_UNAVAILABLE.value,
                        )
                    return BridgeResult(
                        status="REJECTED",
                        correlation_id=corr_id,
                        nonce=clean_nonce,
                        allocated_id=latest.get("allocated_id"),
                        error_code="CONCURRENT_RECOVERY_CONFLICT",
                        message=(
                            f"Concurrent recovery conflict ({st_exc.code}): authoritative state is "
                            f"'{latest.get('lifecycle_state') or st_exc.current_state}'. Duplicate execution blocked."
                        ),
                        retryable=True,
                        http_status=409,
                        payload_hash=payload_hash,
                        transaction_id=latest.get("transaction_id") or prior_tx.get("transaction_id"),
                        transaction_state=str(latest.get("lifecycle_state") or st_exc.current_state or TransactionState.UNKNOWN.value),
                        failure_category=FailureCategory.DUPLICATE_REQUEST.value,
                        recovery_decision="CONCURRENT_RECOVERY_LOST_CAS",
                    )
                if recovery_res is not None:
                    return recovery_res

        # Pre-write identifier, prefix, child-row, and cross-table collision validation (P1.5-002 / P1.5-007 / Phase 1.8)
        preflight_id_err, reserved_inflight_keys = self._preflight_validate_payload_ids(
            spec=spec,
            payload=payload,
            corr_id=corr_id,
            clean_nonce=clean_nonce,
            payload_hash=payload_hash,
        )
        if preflight_id_err is not None:
            preflight_id_err.transaction_state = TransactionState.FAILED.value
            preflight_id_err.failure_category = map_http_status_to_failure_category(
                preflight_id_err.http_status,
                preflight_id_err.error_code or "",
            ).value
            return preflight_id_err

        try:
            return self._execute_after_preflight(
                spec=spec,
                clean_action=clean_action,
                clean_tab=clean_tab,
                payload=payload,
                corr_id=corr_id,
                clean_nonce=clean_nonce,
                payload_hash=payload_hash,
                actor_user_id=actor_user_id,
                actor_role=actor_role,
                requested_inv=requested_inv,
            )
        finally:
            self._release_inflight_ids(reserved_inflight_keys, corr_id)

    def _execute_after_preflight(
        self,
        *,
        spec: GovernedActionSpec,
        clean_action: str,
        clean_tab: str,
        payload: Dict[str, Any],
        corr_id: str,
        clean_nonce: str,
        payload_hash: str,
        actor_user_id: str,
        actor_role: str,
        requested_inv: List[str],
    ) -> BridgeResult:
        if not self.is_configured():
            return BridgeResult(
                status="BLOCKED_PENDING_OWNER_SETUP",
                correlation_id=corr_id,
                nonce=clean_nonce,
                error_code="APPS_SCRIPT_BRIDGE_UNCONFIGURED",
                dependency="APPS_SCRIPT_DEPENDENCY",
                message=(
                    "Governed write blocked (APPS_SCRIPT_DEPENDENCY): Single-Write-Owner Apps Script Web App "
                    "URL (https://) or >=32-char HMAC secret is not configured. Data was NOT SAVED."
                ),
                retryable=True,
                http_status=503,
                payload_hash=payload_hash,
                transaction_state=TransactionState.FAILED.value,
                failure_category=FailureCategory.DEPENDENCY_UNAVAILABLE.value,
            )

        # Fail-closed coordinator durability & availability gate (TX-AUDIT-02)
        try:
            tx_coordinator.assert_writable_coordinator()
            prior_tx = tx_coordinator.get_governed_transaction(clean_nonce)
        except CoordinatorDurabilityError as dur_exc:
            logger.critical(
                "Governed write blocked — coordinator unavailable/misconfigured (%s): %s",
                dur_exc.error_code,
                dur_exc,
            )
            return BridgeResult(
                status="REJECTED",
                correlation_id=corr_id,
                nonce=clean_nonce,
                error_code=dur_exc.error_code,
                message=(
                    f"Write blocked fail-closed: transaction coordinator is unavailable or misconfigured "
                    f"({dur_exc.error_code}). Form data was NOT SAVED."
                ),
                retryable=False,
                http_status=503,
                payload_hash=payload_hash,
                transaction_state=TransactionState.FAILED.value,
                failure_category=FailureCategory.DEPENDENCY_UNAVAILABLE.value,
            )

        # Post-coordinator-loss safeguard (TX-FINAL-02): if nonce is missing locally, inspect
        # authoritative Google Sheets IdAllocations BEFORE acquiring a fresh execution slot or
        # issuing any gateway POST. Lookup failure MUST fail closed and block new mutation.
        if prior_tx is None:
            try:
                existing_alloc = self._find_existing_sheets_allocation_for_nonce(clean_nonce)
            except _SheetsAllocationLookupError as alloc_err:
                logger.error(
                    "Governed write blocked fail-closed — IdAllocations lookup failed for nonce=%s: %s",
                    clean_nonce,
                    alloc_err,
                )
                return BridgeResult(
                    status="REJECTED",
                    correlation_id=corr_id,
                    nonce=clean_nonce,
                    error_code="SHEETS_ALLOCATION_LOOKUP_FAILED",
                    message=(
                        f"Write blocked fail-closed: unable to verify existing IdAllocations for nonce '{clean_nonce}' "
                        f"({alloc_err}). No financial write was issued; retry safely once Google Sheets recovers."
                    ),
                    retryable=True,
                    http_status=503,
                    payload_hash=payload_hash,
                    transaction_state=TransactionState.FAILED.value,
                    failure_category=FailureCategory.DEPENDENCY_UNAVAILABLE.value,
                )
            if existing_alloc is not None:
                ext_alloc_id = str(existing_alloc.get("allocated_id") or "").strip() or None
                try:
                    ext_tx = tx_coordinator.register_external_recovery_intent(
                        nonce=clean_nonce,
                        action=clean_action,
                        target_tab=clean_tab,
                        actor_user_id=actor_user_id,
                        payload_hash=payload_hash,
                        correlation_id=corr_id,
                        allocated_id=ext_alloc_id,
                        reason=(
                            "Authoritative Google Sheets IdAllocations already holds this nonce "
                            "(detected after local coordinator restart/loss)."
                        ),
                    )
                    ext_recovery_res = self.recover_transaction(
                        nonce=clean_nonce,
                        spec=spec,
                        payload=payload,
                        corr_id=corr_id,
                        payload_hash=payload_hash,
                        actor_user_id=actor_user_id,
                        actor_role=actor_role,
                        existing_tx=ext_tx,
                        requested_inv=requested_inv,
                    )
                    if ext_recovery_res is not None:
                        return ext_recovery_res
                except CoordinatorDurabilityError as dur_exc:
                    return BridgeResult(
                        status="REJECTED",
                        correlation_id=corr_id,
                        nonce=clean_nonce,
                        error_code=dur_exc.error_code,
                        message=f"Write blocked fail-closed during post-loss recovery ({dur_exc.error_code}).",
                        retryable=False,
                        http_status=503,
                        payload_hash=payload_hash,
                        transaction_state=TransactionState.FAILED.value,
                        failure_category=FailureCategory.DEPENDENCY_UNAVAILABLE.value,
                    )

        # Atomic host-local cross-process transaction intent acquisition & duplicate/conflict gate
        try:
            gate_status, tx_rec = tx_coordinator.begin_governed_transaction(
                nonce=clean_nonce,
                action=clean_action,
                target_tab=clean_tab,
                actor_user_id=actor_user_id,
                payload_hash=payload_hash,
                correlation_id=corr_id,
            )

            if gate_status == "RECOVERY_CHECK_REQUIRED":
                recovery_res = self.recover_transaction(
                    nonce=clean_nonce,
                    spec=spec,
                    payload=payload,
                    corr_id=corr_id,
                    payload_hash=payload_hash,
                    actor_user_id=actor_user_id,
                    actor_role=actor_role,
                    existing_tx=tx_rec,
                    requested_inv=requested_inv,
                )
                if recovery_res is not None:
                    return recovery_res
                # Recovery verified zero effects in Sheets and moved state to PENDING -> acquire retry slot
                gate_status, tx_rec = tx_coordinator.begin_governed_transaction(
                    nonce=clean_nonce,
                    action=clean_action,
                    target_tab=clean_tab,
                    actor_user_id=actor_user_id,
                    payload_hash=payload_hash,
                    correlation_id=corr_id,
                )
        except CoordinatorDurabilityError as dur_exc:
            return BridgeResult(
                status="REJECTED",
                correlation_id=corr_id,
                nonce=clean_nonce,
                error_code=dur_exc.error_code,
                message=(
                    f"Write blocked fail-closed: transaction coordinator storage failed ({dur_exc.error_code}). "
                    "Form data was NOT SAVED."
                ),
                retryable=False,
                http_status=503,
                payload_hash=payload_hash,
                transaction_state=TransactionState.FAILED.value,
                failure_category=FailureCategory.DEPENDENCY_UNAVAILABLE.value,
            )
        except InvalidStateTransitionError as st_exc:
            try:
                latest = tx_coordinator.get_governed_transaction(clean_nonce) or {}
            except CoordinatorDurabilityError as dur_exc:
                return BridgeResult(
                    status="REJECTED",
                    correlation_id=corr_id,
                    nonce=clean_nonce,
                    error_code=dur_exc.error_code,
                    message=f"Write blocked fail-closed: transaction coordinator unavailable ({dur_exc.error_code}).",
                    retryable=False,
                    http_status=503,
                    payload_hash=payload_hash,
                    transaction_state=TransactionState.UNKNOWN.value,
                    failure_category=FailureCategory.DEPENDENCY_UNAVAILABLE.value,
                )
            return BridgeResult(
                status="REJECTED",
                correlation_id=corr_id,
                nonce=clean_nonce,
                allocated_id=latest.get("allocated_id"),
                error_code=st_exc.code,
                message=str(st_exc),
                retryable=False,
                http_status=409,
                payload_hash=payload_hash,
                transaction_id=latest.get("transaction_id"),
                transaction_state=str(latest.get("lifecycle_state") or TransactionState.UNKNOWN.value),
                failure_category=FailureCategory.IDEMPOTENCY_CONFLICT.value,
            )

        if gate_status == "ACTION_CONFLICT":
            return BridgeResult(
                status="REJECTED",
                correlation_id=corr_id,
                nonce=clean_nonce,
                error_code="IDEMPOTENCY_ACTION_CONFLICT",
                message=(
                    f"Idempotency conflict: nonce '{clean_nonce}' is already bound to action "
                    f"'{tx_rec.get('action')}' on '{tx_rec.get('target_tab')}'."
                ),
                retryable=False,
                http_status=409,
                payload_hash=payload_hash,
                transaction_id=tx_rec.get("transaction_id"),
                transaction_state=TransactionState.FAILED.value,
                failure_category=FailureCategory.IDEMPOTENCY_CONFLICT.value,
            )

        if gate_status == "PAYLOAD_CONFLICT":
            return BridgeResult(
                status="REJECTED",
                correlation_id=corr_id,
                nonce=clean_nonce,
                error_code="IDEMPOTENCY_PAYLOAD_CONFLICT",
                message=(
                    f"Idempotency conflict: nonce '{clean_nonce}' is already bound to '{clean_action}' "
                    "with a different request payload."
                ),
                retryable=False,
                http_status=409,
                payload_hash=payload_hash,
                transaction_id=tx_rec.get("transaction_id"),
                transaction_state=TransactionState.FAILED.value,
                failure_category=FailureCategory.IDEMPOTENCY_CONFLICT.value,
            )

        if gate_status == "ALREADY_COMMITTED":
            return self._build_replay_confirmed_result(
                existing_tx=tx_rec,
                corr_id=corr_id,
                clean_nonce=clean_nonce,
                payload_hash=payload_hash,
                actor_user_id=actor_user_id,
                clean_action=clean_action,
                clean_tab=clean_tab,
            )

        if gate_status == "IN_PROGRESS":
            return BridgeResult(
                status="REJECTED",
                correlation_id=corr_id,
                nonce=clean_nonce,
                error_code="CONCURRENT_DUPLICATE_REQUEST",
                message=(
                    f"Transaction with nonce '{clean_nonce}' is already executing. "
                    "Duplicate concurrent submission blocked; check status before retrying."
                ),
                retryable=True,
                http_status=409,
                payload_hash=payload_hash,
                transaction_id=tx_rec.get("transaction_id"),
                transaction_state=TransactionState.PENDING.value,
                failure_category=FailureCategory.DUPLICATE_REQUEST.value,
                attempt_number=int(tx_rec.get("attempt_count") or 1),
            )

        tx_id = str(tx_rec.get("transaction_id") or "")
        attempt_no = int(tx_rec.get("attempt_count") or 1)
        expected_ver = int(tx_rec.get("version") or 1)

        envelope = {
            "action": clean_action,
            "target_tab": clean_tab,
            "nonce": clean_nonce,
            "correlation_id": corr_id,
            "transaction_id": tx_id,
            "attempt_number": attempt_no,
            "payload_hash": payload_hash,
            "actor_user_id": actor_user_id,
            "actor_role": actor_role,
            "timestamp": now_iso(),
            "payload": payload,
        }
        canonical_body = json.dumps(envelope, separators=(",", ":"), sort_keys=True, ensure_ascii=True, default=str)
        signature = self.sign_envelope(canonical_body, SALES_APPS_SCRIPT_SHARED_SECRET)

        # Google Apps Script doPost(e) cannot read custom HTTP headers such as X-KS-Signature.
        # Carry the exact signed canonical_envelope string + signature in the JSON body alongside
        # top-level fields so Apps Script verifies the exact signed bytes with zero canonicalization drift.
        wire_envelope = dict(envelope)
        wire_envelope["contract_version"] = "2.0"
        wire_envelope["signature_alg"] = "HMAC-SHA-256"
        wire_envelope["signature"] = signature
        wire_envelope["canonical_envelope"] = canonical_body
        wire_body = json.dumps(wire_envelope, separators=(",", ":"), sort_keys=True, ensure_ascii=True, default=str)

        req = urllib.request.Request(
            SALES_APPS_SCRIPT_WEBAPP_URL,
            data=wire_body.encode("utf-8"),
            method="POST",
            headers={
                "Content-Type": "application/json",
                "X-KS-Signature": signature,
                "X-KS-Correlation-Id": corr_id,
                "X-KS-Transaction-Id": tx_id,
                "X-KS-Idempotency-Key": clean_nonce,
                "X-KS-Payload-Hash": payload_hash,
            },
        )
        redirect_handler = _AppsScriptEchoRedirectHandler()
        opener = urllib.request.build_opener(redirect_handler)

        def _build_transition_conflict_result(exc: InvalidStateTransitionError) -> BridgeResult:
            latest = None
            try:
                latest = tx_coordinator.get_governed_transaction(clean_nonce)
            except Exception:
                latest = None
            latest_state = str((latest or {}).get("lifecycle_state") or exc.current_state or TransactionState.UNKNOWN.value)
            latest_alloc = (latest or {}).get("allocated_id")
            logger.warning(
                "Rejected stale/invalid state transition for nonce=%s corr=%s attempt=%s: %s (db_state=%s)",
                clean_nonce,
                corr_id,
                attempt_no,
                exc.code,
                latest_state,
            )
            return BridgeResult(
                status="REJECTED",
                correlation_id=corr_id,
                nonce=clean_nonce,
                allocated_id=latest_alloc,
                error_code=exc.code,
                message=(
                    f"State transition rejected ({exc.code}): authoritative transaction state is '{latest_state}'. "
                    "Stale or illegal overwrite was blocked."
                ),
                retryable=False,
                http_status=409,
                payload_hash=payload_hash,
                transaction_id=tx_id,
                transaction_state=latest_state,
                failure_category=FailureCategory.IDEMPOTENCY_CONFLICT.value,
                attempt_number=attempt_no,
            )

        def _worker_cas_transition(
            *,
            lifecycle_state: TransactionState,
            bridge_status: str,
            failure_category: Optional[str] = None,
            error_code: Optional[str] = None,
            allocated_id: Optional[str] = None,
            message: Optional[str] = None,
            recovery_decision: Optional[str] = None,
            result_snapshot: Optional[Dict[str, Any]] = None,
            step_event: Optional[Dict[str, Any]] = None,
            reason: Optional[str] = None,
            evidence: Optional[Any] = None,
        ) -> Optional[BridgeResult]:
            try:
                tx_coordinator.transition_governed_transaction(
                    nonce=clean_nonce,
                    lifecycle_state=lifecycle_state.value,
                    bridge_status=bridge_status,
                    failure_category=failure_category,
                    error_code=error_code,
                    allocated_id=allocated_id,
                    message=message,
                    recovery_decision=recovery_decision,
                    result_snapshot=result_snapshot,
                    step_event=step_event,
                    clear_lease=True,
                    authority=TransitionAuthority.ORDINARY,
                    expected_from_state=TransactionState.EXECUTING,
                    expected_version=expected_ver,
                    expected_correlation_id=corr_id,
                    expected_attempt=attempt_no,
                    actor=actor_user_id,
                    reason=reason or message,
                    evidence=evidence,
                )
                return None
            except InvalidStateTransitionError as st_exc:
                return _build_transition_conflict_result(st_exc)

        try:
            with opener.open(req, timeout=SALES_APPS_SCRIPT_TIMEOUT_SECONDS) as resp:
                raw_text = resp.read().decode("utf-8", errors="replace").strip()
                if not raw_text:
                    raise ValueError("Empty response body from Apps Script bridge.")
                parsed = json.loads(raw_text)
                if not isinstance(parsed, dict):
                    raise TypeError(f"Expected JSON object from Apps Script bridge, got {type(parsed).__name__}.")
                data: Dict[str, Any] = parsed
        except urllib.error.HTTPError as http_err:
            code = http_err.code
            if redirect_handler.followed_echo_redirect:
                # The initial POST already executed doPost(e) on Apps Script and redirected to the
                # allowlisted echo endpoint. Any HTTP error while fetching the echo response means
                # the transaction outcome is UNCERTAIN — NEVER classify a potentially committed
                # write as FAILED/REJECTED.
                logger.warning(
                    "Post-redirect Apps Script echo HTTP %s for action=%s corr=%s — classifying as UNKNOWN",
                    code,
                    clean_action,
                    corr_id,
                )
                err_code = f"APPS_SCRIPT_ECHO_HTTP_{code}"
                msg = (
                    f"Apps Script executed request and redirected to echo endpoint, but echo retrieval "
                    f"returned HTTP {code}. Outcome is unconfirmed; do NOT submit a new transaction. "
                    "Check status and recover using the same nonce."
                )
                conflict_res = _worker_cas_transition(
                    lifecycle_state=TransactionState.UNKNOWN,
                    bridge_status="PENDING_UNKNOWN",
                    failure_category=FailureCategory.WRITE_OUTCOME_UNKNOWN.value,
                    error_code=err_code,
                    message=msg,
                )
                if conflict_res is not None:
                    return conflict_res
                audit_ok = self._record_tx_audit(
                    actor_user_id=actor_user_id,
                    action=clean_action,
                    target_tab=clean_tab,
                    entity_id=clean_nonce,
                    transaction_id=tx_id,
                    correlation_id=corr_id,
                    nonce=clean_nonce,
                    lifecycle_state=TransactionState.UNKNOWN.value,
                    failure_category=FailureCategory.WRITE_OUTCOME_UNKNOWN.value,
                    error_code=err_code,
                    attempt_number=attempt_no,
                    reason=msg,
                )
                return BridgeResult(
                    status="PENDING_UNKNOWN",
                    correlation_id=corr_id,
                    nonce=clean_nonce,
                    error_code=err_code,
                    message=msg,
                    retryable=True,
                    http_status=504,
                    payload_hash=payload_hash,
                    transaction_id=tx_id,
                    transaction_state=TransactionState.UNKNOWN.value,
                    failure_category=FailureCategory.WRITE_OUTCOME_UNKNOWN.value,
                    attempt_number=attempt_no,
                    audit_logged=audit_ok,
                )
            if 300 <= code < 400:
                logger.warning("Blocked disallowed HTTP %s redirect from Apps Script bridge action=%s corr=%s", code, clean_action, corr_id)
                err_code = f"APPS_SCRIPT_REDIRECT_BLOCKED_{code}"
                msg = f"Apps Script endpoint attempted disallowed HTTP {code} redirect; blocked for HMAC envelope safety."
                conflict_res = _worker_cas_transition(
                    lifecycle_state=TransactionState.FAILED,
                    bridge_status="REJECTED",
                    failure_category=FailureCategory.WRITE_REJECTED.value,
                    error_code=err_code,
                    message=msg,
                )
                if conflict_res is not None:
                    return conflict_res
                audit_ok = self._record_tx_audit(
                    actor_user_id=actor_user_id,
                    action=clean_action,
                    target_tab=clean_tab,
                    entity_id=clean_nonce,
                    transaction_id=tx_id,
                    correlation_id=corr_id,
                    nonce=clean_nonce,
                    lifecycle_state=TransactionState.FAILED.value,
                    failure_category=FailureCategory.WRITE_REJECTED.value,
                    error_code=err_code,
                    attempt_number=attempt_no,
                    reason=msg,
                )
                return BridgeResult(
                    status="REJECTED",
                    correlation_id=corr_id,
                    nonce=clean_nonce,
                    error_code=err_code,
                    message=msg,
                    retryable=False,
                    http_status=502,
                    payload_hash=payload_hash,
                    transaction_id=tx_id,
                    transaction_state=TransactionState.FAILED.value,
                    failure_category=FailureCategory.WRITE_REJECTED.value,
                    attempt_number=attempt_no,
                    audit_logged=audit_ok,
                )
            if 400 <= code < 500:
                err_code = f"APPS_SCRIPT_HTTP_{code}"
                fail_cat = map_http_status_to_failure_category(code, err_code).value
                msg = f"Apps Script rejected request '{clean_action}' (HTTP {code}). Form data was NOT SAVED."
                conflict_res = _worker_cas_transition(
                    lifecycle_state=TransactionState.FAILED,
                    bridge_status="REJECTED",
                    failure_category=fail_cat,
                    error_code=err_code,
                    message=msg,
                )
                if conflict_res is not None:
                    return conflict_res
                audit_ok = self._record_tx_audit(
                    actor_user_id=actor_user_id,
                    action=clean_action,
                    target_tab=clean_tab,
                    entity_id=clean_nonce,
                    transaction_id=tx_id,
                    correlation_id=corr_id,
                    nonce=clean_nonce,
                    lifecycle_state=TransactionState.FAILED.value,
                    failure_category=fail_cat,
                    error_code=err_code,
                    attempt_number=attempt_no,
                    reason=msg,
                )
                return BridgeResult(
                    status="REJECTED",
                    correlation_id=corr_id,
                    nonce=clean_nonce,
                    error_code=err_code,
                    message=msg,
                    retryable=False,
                    http_status=code,
                    payload_hash=payload_hash,
                    transaction_id=tx_id,
                    transaction_state=TransactionState.FAILED.value,
                    failure_category=fail_cat,
                    attempt_number=attempt_no,
                    audit_logged=audit_ok,
                )
            logger.warning("Ambiguous Apps Script HTTP %s for action=%s corr=%s", code, clean_action, corr_id)
            msg = "Status not confirmed; do not submit a new transaction. Check transaction status before retrying with the same nonce."
            conflict_res = _worker_cas_transition(
                lifecycle_state=TransactionState.UNKNOWN,
                bridge_status="PENDING_UNKNOWN",
                failure_category=FailureCategory.WRITE_OUTCOME_UNKNOWN.value,
                error_code="APPS_SCRIPT_UNKNOWN_OUTCOME",
                message=msg,
            )
            if conflict_res is not None:
                return conflict_res
            audit_ok = self._record_tx_audit(
                actor_user_id=actor_user_id,
                action=clean_action,
                target_tab=clean_tab,
                entity_id=clean_nonce,
                transaction_id=tx_id,
                correlation_id=corr_id,
                nonce=clean_nonce,
                lifecycle_state=TransactionState.UNKNOWN.value,
                failure_category=FailureCategory.WRITE_OUTCOME_UNKNOWN.value,
                error_code="APPS_SCRIPT_UNKNOWN_OUTCOME",
                attempt_number=attempt_no,
                reason=f"Ambiguous gateway HTTP {code}",
            )
            return BridgeResult(
                status="PENDING_UNKNOWN",
                correlation_id=corr_id,
                nonce=clean_nonce,
                error_code="APPS_SCRIPT_UNKNOWN_OUTCOME",
                message=msg,
                retryable=True,
                http_status=504,
                payload_hash=payload_hash,
                transaction_id=tx_id,
                transaction_state=TransactionState.UNKNOWN.value,
                failure_category=FailureCategory.WRITE_OUTCOME_UNKNOWN.value,
                attempt_number=attempt_no,
                audit_logged=audit_ok,
            )
        except Exception as exc:
            tx_state, fail_cat, err_code, http_status, user_msg = classify_gateway_exception(exc)
            bridge_st = "REJECTED" if tx_state == TransactionState.FAILED else "PENDING_UNKNOWN"
            logger.warning(
                "Gateway exception calling Apps Script action=%s corr=%s state=%s code=%s: %s",
                clean_action,
                corr_id,
                tx_state.value,
                err_code,
                exc,
            )
            conflict_res = _worker_cas_transition(
                lifecycle_state=tx_state,
                bridge_status=bridge_st,
                failure_category=fail_cat.value,
                error_code=err_code,
                message=user_msg,
            )
            if conflict_res is not None:
                return conflict_res
            audit_ok = self._record_tx_audit(
                actor_user_id=actor_user_id,
                action=clean_action,
                target_tab=clean_tab,
                entity_id=clean_nonce,
                transaction_id=tx_id,
                correlation_id=corr_id,
                nonce=clean_nonce,
                lifecycle_state=tx_state.value,
                failure_category=fail_cat.value,
                error_code=err_code,
                attempt_number=attempt_no,
                reason=f"Gateway exception ({type(exc).__name__})",
            )
            return BridgeResult(
                status=bridge_st,
                correlation_id=corr_id,
                nonce=clean_nonce,
                error_code=err_code,
                message=user_msg,
                retryable=True,
                http_status=http_status,
                payload_hash=payload_hash,
                transaction_id=tx_id,
                transaction_state=tx_state.value,
                failure_category=fail_cat.value,
                attempt_number=attempt_no,
                audit_logged=audit_ok,
            )

        def _transition_unknown(err_code: str, msg: str, alloc_id: Optional[str] = None, fail_cat: FailureCategory = FailureCategory.WRITE_OUTCOME_UNKNOWN) -> BridgeResult:
            conflict_res = _worker_cas_transition(
                lifecycle_state=TransactionState.UNKNOWN,
                bridge_status="PENDING_UNKNOWN",
                failure_category=fail_cat.value,
                error_code=err_code,
                allocated_id=alloc_id,
                message=msg,
            )
            if conflict_res is not None:
                return conflict_res
            audit_ok = self._record_tx_audit(
                actor_user_id=actor_user_id,
                action=clean_action,
                target_tab=clean_tab,
                entity_id=str(alloc_id or clean_nonce),
                transaction_id=tx_id,
                correlation_id=corr_id,
                nonce=clean_nonce,
                lifecycle_state=TransactionState.UNKNOWN.value,
                failure_category=fail_cat.value,
                error_code=err_code,
                attempt_number=attempt_no,
                reason=msg,
            )
            return BridgeResult(
                status="PENDING_UNKNOWN",
                correlation_id=corr_id,
                nonce=clean_nonce,
                allocated_id=alloc_id,
                error_code=err_code,
                message=msg,
                retryable=True,
                http_status=504,
                payload_hash=payload_hash,
                transaction_id=tx_id,
                transaction_state=TransactionState.UNKNOWN.value,
                failure_category=fail_cat.value,
                attempt_number=attempt_no,
                audit_logged=audit_ok,
            )

        def _transition_rejected(err_code: str, msg: str, http_code: int, retryable: bool = False) -> BridgeResult:
            fail_cat = map_http_status_to_failure_category(http_code, err_code).value
            conflict_res = _worker_cas_transition(
                lifecycle_state=TransactionState.FAILED,
                bridge_status="REJECTED",
                failure_category=fail_cat,
                error_code=err_code,
                message=msg,
            )
            if conflict_res is not None:
                return conflict_res
            audit_ok = self._record_tx_audit(
                actor_user_id=actor_user_id,
                action=clean_action,
                target_tab=clean_tab,
                entity_id=clean_nonce,
                transaction_id=tx_id,
                correlation_id=corr_id,
                nonce=clean_nonce,
                lifecycle_state=TransactionState.FAILED.value,
                failure_category=fail_cat,
                error_code=err_code,
                attempt_number=attempt_no,
                reason=msg,
            )
            return BridgeResult(
                status="REJECTED",
                correlation_id=corr_id,
                nonce=clean_nonce,
                error_code=err_code,
                message=msg,
                retryable=retryable,
                http_status=http_code,
                payload_hash=payload_hash,
                transaction_id=tx_id,
                transaction_state=TransactionState.FAILED.value,
                failure_category=fail_cat,
                attempt_number=attempt_no,
                audit_logged=audit_ok,
            )

        # Validate echoed correlation, nonce, action, and target_tab if returned
        echo_corr = str(data.get("correlation_id") or "").strip()
        if echo_corr and echo_corr != corr_id:
            return _transition_unknown(
                "RESPONSE_CORRELATION_MISMATCH",
                "Status not confirmed; Apps Script response correlation_id did not match request.",
            )

        echo_nonce = str(data.get("nonce") or data.get("idempotency_key") or "").strip()
        if echo_nonce and echo_nonce != clean_nonce:
            return _transition_unknown(
                "RESPONSE_NONCE_MISMATCH",
                "Status not confirmed; Apps Script response nonce did not match request.",
            )

        # TX-FINAL-07: Post-transmission action/table mismatches MUST be classified as UNKNOWN
        # (never FAILED/REJECTED), because the HTTP write was already transmitted and a downstream
        # mutation may have occurred. Preserve transaction identity and force same-nonce status/recovery.
        echo_action = str(data.get("action") or "").strip().upper()
        if echo_action and echo_action != clean_action:
            return _transition_unknown(
                "RESPONSE_ACTION_MISMATCH",
                (
                    f"Status not confirmed; post-transmission Apps Script response action '{echo_action}' "
                    f"did not match '{clean_action}'. Do not submit a new transaction; check status and recover with the same nonce."
                ),
            )

        echo_tab = str(data.get("target_tab") or "").strip()
        if echo_tab and echo_tab != clean_tab:
            return _transition_unknown(
                "RESPONSE_TABLE_MISMATCH",
                (
                    f"Status not confirmed; post-transmission Apps Script response target_tab '{echo_tab}' "
                    f"did not match '{clean_tab}'. Do not submit a new transaction; check status and recover with the same nonce."
                ),
            )

        outcome = str(data.get("status", "")).strip().upper()
        if outcome == "REJECTED":
            return _transition_rejected(
                str(data.get("error_code") or "APPS_SCRIPT_REJECTED"),
                str(data.get("message") or "Apps Script did not confirm write. NOT SAVED."),
                int(data.get("http_status") or 422),
                retryable=bool(data.get("retryable", False)),
            )
        if outcome == "RECOVERY_REQUIRED":
            rec_err_code = str(data.get("error_code") or "APPS_SCRIPT_RECOVERY_REQUIRED")
            rec_msg = str(
                data.get("message")
                or "Recovery required: Apps Script reported a partial or unverified write state. Do NOT retry blindly."
            )
            rec_alloc = str(data.get("primary_record_id") or data.get("allocated_id") or "").strip() or None
            rec_alloc_records = data.get("allocated_records") if isinstance(data.get("allocated_records"), list) else None
            rec_primary_table = str(data.get("primary_table") or data.get("target_tab") or clean_tab).strip() or clean_tab
            conflict_res = _worker_cas_transition(
                lifecycle_state=TransactionState.RECOVERY_REQUIRED,
                bridge_status="RECOVERY_REQUIRED",
                failure_category=FailureCategory.RECOVERY_REQUIRED.value,
                error_code=rec_err_code,
                allocated_id=rec_alloc,
                message=rec_msg,
                recovery_decision="QUARANTINED_BY_APPS_SCRIPT",
                step_event={"step": "APPS_SCRIPT_RECOVERY_REQUIRED", "error_code": rec_err_code},
                reason=rec_msg,
                evidence={"error_code": rec_err_code, "allocated_id": rec_alloc},
            )
            if conflict_res is not None:
                return conflict_res
            audit_ok = self._record_tx_audit(
                actor_user_id=actor_user_id,
                action=clean_action,
                target_tab=clean_tab,
                entity_id=str(rec_alloc or clean_nonce),
                transaction_id=tx_id,
                correlation_id=corr_id,
                nonce=clean_nonce,
                lifecycle_state=TransactionState.RECOVERY_REQUIRED.value,
                failure_category=FailureCategory.RECOVERY_REQUIRED.value,
                error_code=rec_err_code,
                attempt_number=attempt_no,
                reason=rec_msg,
            )
            return BridgeResult(
                status="RECOVERY_REQUIRED",
                correlation_id=corr_id,
                nonce=clean_nonce,
                allocated_id=rec_alloc,
                error_code=rec_err_code,
                message=rec_msg,
                retryable=False,
                http_status=409,
                payload_hash=payload_hash,
                transaction_id=tx_id,
                transaction_state=TransactionState.RECOVERY_REQUIRED.value,
                failure_category=FailureCategory.RECOVERY_REQUIRED.value,
                attempt_number=attempt_no,
                audit_logged=audit_ok,
                recovery_decision="QUARANTINED_BY_APPS_SCRIPT",
                primary_record_id=rec_alloc,
                primary_table=rec_primary_table,
                allocated_records=rec_alloc_records,
                verification_status=str(data.get("verification_status") or "FAILED").strip().upper(),
                recovery_status="RECOVERY_REQUIRED",
            )
        if outcome != "CONFIRMED":
            return _transition_unknown(
                str(data.get("error_code") or "APPS_SCRIPT_UNCONFIRMED_STATUS"),
                "Status not confirmed; do not submit a new transaction. Check transaction status before retrying with the same nonce.",
            )

        # Mandatory fail-closed echo presence check for all CONFIRMED responses
        if not echo_corr:
            return _transition_unknown(
                "MISSING_RESPONSE_CORRELATION",
                "Status not confirmed; Apps Script CONFIRMED response omitted correlation_id.",
            )
        if not echo_nonce:
            return _transition_unknown(
                "MISSING_RESPONSE_NONCE",
                "Status not confirmed; Apps Script CONFIRMED response omitted nonce.",
            )
        if not echo_action:
            return _transition_unknown(
                "MISSING_RESPONSE_ACTION",
                "Status not confirmed; Apps Script CONFIRMED response omitted action.",
            )
        if not echo_tab:
            return _transition_unknown(
                "MISSING_RESPONSE_TABLE",
                "Status not confirmed; Apps Script CONFIRMED response omitted target_tab.",
            )

        record_obj = data.get("record")
        if record_obj is not None and not isinstance(record_obj, dict):
            record_obj = None
        record: Optional[Dict[str, Any]] = record_obj

        raw_primary_id = str(data.get("primary_record_id") or "").strip()
        raw_legacy_alloc = str(data.get("allocated_id") or "").strip()
        if raw_primary_id and raw_legacy_alloc and raw_primary_id != raw_legacy_alloc:
            return _transition_unknown(
                "INCONSISTENT_PRIMARY_RECORD_ID",
                (
                    f"Status not confirmed; Apps Script response primary_record_id '{raw_primary_id}' "
                    f"disagreed with allocated_id '{raw_legacy_alloc}'."
                ),
                fail_cat=FailureCategory.VERIFICATION_FAILED,
            )

        raw_verif = str(data.get("verification_status") or "").strip().upper()
        if raw_verif and raw_verif != "VERIFIED":
            return _transition_unknown(
                "APPS_SCRIPT_UNVERIFIED_RESULT",
                f"Status not confirmed; Apps Script verification_status was '{raw_verif}' instead of 'VERIFIED'.",
                fail_cat=FailureCategory.VERIFICATION_FAILED,
            )

        raw_alloc = raw_primary_id or raw_legacy_alloc or (record.get(spec.id_field) if (record and spec.id_field) else None)
        allocated_id = str(raw_alloc).strip() if raw_alloc is not None and str(raw_alloc).strip() else None

        if spec.requires_allocated_id and (not allocated_id or allocated_id == clean_nonce):
            return _transition_unknown(
                "MISSING_ALLOCATED_ID",
                "Status not confirmed; Apps Script omitted permanent allocated_id or returned nonce as business ID.",
                fail_cat=FailureCategory.VERIFICATION_FAILED,
            )

        effective_locked_prefix = self._effective_locked_prefix(spec)
        should_validate_allocated = bool(
            allocated_id
            and (
                effective_locked_prefix
                or spec.requires_allocated_id
                or spec.target_tab in COLLIDING_LEGACY_PREFIX_TABS
            )
        )
        if should_validate_allocated and not self._validate_id_format(spec, allocated_id):
            allowed_prefixes = get_allowed_id_prefixes_for_tab(
                spec.target_tab,
                for_new_allocation=True,
                explicit_locked_prefix=effective_locked_prefix,
            )
            allowed_desc = ", ".join(allowed_prefixes) if allowed_prefixes else "non-colliding canonical format"
            return _transition_unknown(
                "INVALID_ALLOCATED_ID_FORMAT",
                (
                    f"Status not confirmed; allocated_id '{allocated_id}' failed prefix validation for "
                    f"'{spec.target_tab}' (allowed: {allowed_desc})."
                ),
                alloc_id=allocated_id,
                fail_cat=FailureCategory.VERIFICATION_FAILED,
            )

        # Defense-in-depth post-write validation for SalaryReceipts child-row IDs (P1.5-002)
        if any(c.tab == "SalaryReceipts" for c in spec.readback.child_checks) or "SalaryReceipts" in spec.allowed_invalidate_tabs:
            child_receipt_id = str(
                data.get("receipt_id")
                or (record.get("receipt_id") if isinstance(record, dict) else "")
                or ""
            ).strip()
            if child_receipt_id and not validate_table_id_prefix("SalaryReceipts", child_receipt_id, for_new_allocation=True):
                return _transition_unknown(
                    "INVALID_CHILD_ALLOCATED_ID_FORMAT",
                    (
                        f"Status not confirmed; child SalaryReceipts identifier '{child_receipt_id}' "
                        "violates table prefix/collision rules (RCPT is locked to Payments)."
                    ),
                    alloc_id=allocated_id,
                    fail_cat=FailureCategory.VERIFICATION_FAILED,
                )

        # Explicit transaction-specific read-back verification before confirming
        try:
            verified_record = self._verify_readback(
                spec=spec,
                payload=payload,
                allocated_id=allocated_id,
                corr_id=corr_id,
                clean_nonce=clean_nonce,
                payload_hash=payload_hash,
            )
            if verified_record is not None:
                record = verified_record
                if not allocated_id and spec.id_field and verified_record.get(spec.id_field):
                    allocated_id = str(verified_record.get(spec.id_field)).strip()
        except _PartialSideEffectFailure as partial_fail:
            logger.error("Partial/duplicate side effect on read-back action=%s corr=%s: %s", clean_action, corr_id, partial_fail)
            quarantine_msg = (
                f"Recovery required: partial or duplicate side effects detected after write ({partial_fail}). "
                "Do NOT retry blindly; Owner reconciliation is required."
            )
            conflict_res = _worker_cas_transition(
                lifecycle_state=TransactionState.RECOVERY_REQUIRED,
                bridge_status="RECOVERY_REQUIRED",
                failure_category=FailureCategory.RECOVERY_REQUIRED.value,
                error_code="PARTIAL_SIDE_EFFECT_RECOVERY_REQUIRED",
                allocated_id=allocated_id,
                message=quarantine_msg,
                recovery_decision="QUARANTINED_PARTIAL_READBACK",
                step_event={"step": "READBACK_PARTIAL_QUARANTINED", "detail": str(partial_fail)[:240]},
                reason=str(partial_fail),
                evidence={"detail": str(partial_fail)[:240], "allocated_id": allocated_id},
            )
            if conflict_res is not None:
                return conflict_res
            audit_ok = self._record_tx_audit(
                actor_user_id=actor_user_id,
                action=clean_action,
                target_tab=clean_tab,
                entity_id=str(allocated_id or clean_nonce),
                transaction_id=tx_id,
                correlation_id=corr_id,
                nonce=clean_nonce,
                lifecycle_state=TransactionState.RECOVERY_REQUIRED.value,
                failure_category=FailureCategory.RECOVERY_REQUIRED.value,
                error_code="PARTIAL_SIDE_EFFECT_RECOVERY_REQUIRED",
                attempt_number=attempt_no,
                reason=str(partial_fail),
            )
            return BridgeResult(
                status="RECOVERY_REQUIRED",
                correlation_id=corr_id,
                nonce=clean_nonce,
                allocated_id=allocated_id,
                error_code="PARTIAL_SIDE_EFFECT_RECOVERY_REQUIRED",
                message=quarantine_msg,
                retryable=False,
                http_status=409,
                payload_hash=payload_hash,
                transaction_id=tx_id,
                transaction_state=TransactionState.RECOVERY_REQUIRED.value,
                failure_category=FailureCategory.RECOVERY_REQUIRED.value,
                attempt_number=attempt_no,
                audit_logged=audit_ok,
                recovery_decision="QUARANTINED_PARTIAL_READBACK",
            )
        except _ReadBackFailure as rb_fail:
            logger.warning("Read-back unconfirmed for action=%s corr=%s: %s", clean_action, corr_id, rb_fail)
            return _transition_unknown(
                "READ_BACK_UNCONFIRMED",
                f"Status not confirmed; do not submit a new transaction. {rb_fail}",
                alloc_id=allocated_id,
                fail_cat=FailureCategory.VERIFICATION_FAILED,
            )
        except Exception as rb_exc:
            logger.warning("Read-back failed after Apps Script response corr=%s: %s", corr_id, rb_exc)
            return _transition_unknown(
                "READ_BACK_UNCONFIRMED",
                "Status not confirmed; do not submit a new transaction.",
                alloc_id=allocated_id,
                fail_cat=FailureCategory.VERIFICATION_FAILED,
            )

        # Immediate full-union allowlisted cache invalidation on confirmed write
        tabs_to_clear = set(requested_inv) | set(spec.allowed_invalidate_tabs) | {spec.target_tab}
        for tab in tabs_to_clear:
            db.invalidate_tab_cache(tab)

        confirm_msg = str(data.get("message") or "Write confirmed via Apps Script read-back.")
        conflict_res = _worker_cas_transition(
            lifecycle_state=TransactionState.COMMITTED,
            bridge_status="CONFIRMED",
            failure_category=None,
            error_code=None,
            allocated_id=allocated_id,
            message=confirm_msg,
            result_snapshot=record if isinstance(record, dict) else None,
            step_event={"step": "COMMITTED_VERIFIED", "allocated_id": allocated_id},
        )
        if conflict_res is not None:
            return conflict_res
        audit_ok = self._record_tx_audit(
            actor_user_id=actor_user_id,
            action=clean_action,
            target_tab=clean_tab,
            entity_id=str(allocated_id or clean_nonce),
            transaction_id=tx_id,
            correlation_id=corr_id,
            nonce=clean_nonce,
            lifecycle_state=TransactionState.COMMITTED.value,
            attempt_number=attempt_no,
            reason=confirm_msg,
        )

        confirmed_alloc_records = data.get("allocated_records") if isinstance(data.get("allocated_records"), list) else None
        confirmed_primary_table = str(data.get("primary_table") or echo_tab or clean_tab).strip() or clean_tab

        return BridgeResult(
            status="CONFIRMED",
            correlation_id=corr_id,
            nonce=clean_nonce,
            allocated_id=allocated_id,
            record=record if isinstance(record, dict) else None,
            message=confirm_msg,
            retryable=False,
            http_status=200,
            payload_hash=payload_hash,
            transaction_id=tx_id,
            transaction_state=TransactionState.COMMITTED.value,
            attempt_number=attempt_no,
            is_replay=False,
            audit_logged=audit_ok,
            primary_record_id=allocated_id,
            primary_table=confirmed_primary_table,
            allocated_records=confirmed_alloc_records,
            verification_status=raw_verif or "VERIFIED",
            recovery_status="NONE",
        )

    def delegate_governed_write(
        self,
        *,
        action: str,
        target_tab: str,
        payload: Dict[str, Any],
        actor_user_id: str,
        actor_role: str,
        nonce: Optional[str] = None,
        request: Optional[Request] = None,
        id_field: Optional[str] = None,
        invalidate_tabs: Optional[List[str]] = None,
        correlation_id: Optional[str] = None,
        allow_generated_nonce: bool = False,
    ) -> Dict[str, Any]:
        """
        Single-Write-Owner delegation helper for all FastAPI endpoints and services.
        Raises HTTPException fail-closed unless Apps Script confirms the write.
        """
        resolved_nonce = self.extract_request_nonce(request=request, explicit_nonce=nonce)
        if not resolved_nonce and allow_generated_nonce:
            resolved_nonce = f"REQ-{uuid.uuid4().hex[:16].upper()}"

        res = self.execute_governed_write(
            action=action,
            target_tab=target_tab,
            payload=payload,
            nonce=resolved_nonce,
            actor_user_id=actor_user_id,
            actor_role=actor_role,
            id_field=id_field,
            invalidate_tabs=invalidate_tabs,
            correlation_id=correlation_id,
        )
        if res.status == "CONFIRMED":
            return {
                "status": "CONFIRMED",
                "transaction_id": res.transaction_id,
                "transaction_state": res.transaction_state or TransactionState.COMMITTED.value,
                "correlation_id": res.correlation_id,
                "nonce": res.nonce,
                "payload_hash": res.payload_hash,
                "allocated_id": res.allocated_id,
                "record": res.record,
                "message": res.message,
                "attempt_number": res.attempt_number,
                "is_replay": res.is_replay,
                "audit_logged": res.audit_logged,
                "recovery_decision": res.recovery_decision,
            }
        raise HTTPException(
            status_code=res.http_status,
            detail={
                "status": res.status,
                "transaction_id": res.transaction_id,
                "transaction_state": res.transaction_state,
                "failure_category": res.failure_category,
                "error_code": res.error_code or "GOVERNED_WRITE_NOT_CONFIRMED",
                "dependency": res.dependency,
                "message": res.message,
                "correlation_id": res.correlation_id,
                "nonce": res.nonce,
                "payload_hash": res.payload_hash,
                "retryable": res.retryable,
                "allocated_id": res.allocated_id,
                "attempt_number": res.attempt_number,
                "recovery_decision": res.recovery_decision,
            },
        )

    def check_transaction_status(
        self,
        *,
        nonce: str,
        correlation_id: Optional[str] = None,
        actor_is_owner: bool = False,
    ) -> Dict[str, Any]:
        """
        Read-only, fail-closed transaction status inspection against:
        1. Local transaction coordinator state (`governed_transactions`),
        2. Authoritative Google Sheets `IdAllocations` (`fresh=True`),
        3. Authoritative Google Sheets `AuditLog` (`fresh=True`),
        4. Authoritative primary target tab when an allocation/target record is referenced.

        Never returns `safe_to_retry_same_nonce=True` when ANY authoritative status table fails
        to read, or when an orphan ID allocation / partial side effect / duplicate row is detected.
        Never mutates Google Sheets and redacts confidential table details for non-OWNER_ADMIN roles.
        """
        clean_nonce = str(nonce or "").strip()
        clean_corr = str(correlation_id or "").strip()
        if not clean_nonce:
            raise ValueError("Transaction nonce is required for status lookup.")

        checked_at = now_iso()
        try:
            local_tx = tx_coordinator.get_governed_transaction(clean_nonce)
        except CoordinatorDurabilityError as dur_exc:
            logger.error("Coordinator read failed during check_transaction_status(%s): %s", clean_nonce, dur_exc)
            return {
                "status": "UNKNOWN_STORAGE_UNAVAILABLE",
                "transaction_id": None,
                "transaction_state": TransactionState.UNKNOWN.value,
                "failure_category": FailureCategory.DEPENDENCY_UNAVAILABLE.value,
                "error_code": dur_exc.error_code,
                "nonce": clean_nonce,
                "correlation_id": clean_corr or None,
                "allocated_id": None,
                "tab_name": None,
                "recorded_at": None,
                "audit_entry": None,
                "safe_to_retry_same_nonce": False,
                "recovery_decision": "COORDINATOR_STORAGE_UNAVAILABLE",
                "checked_at": checked_at,
                "message": (
                    f"Outcome unknown: local transaction coordinator storage failed ({dur_exc.error_code}). "
                    "Do NOT submit a new transaction until coordinator storage is restored."
                ),
            }

        local_state = str((local_tx or {}).get("lifecycle_state") or "").strip().upper() or None
        tx_id = (local_tx or {}).get("transaction_id")
        recovery_decision = (local_tx or {}).get("recovery_decision")

        alloc_match: Optional[Dict[str, Any]] = None
        audit_match: Optional[Dict[str, Any]] = None
        alloc_error: Optional[str] = None
        audit_error: Optional[str] = None

        try:
            db.invalidate_tab_cache("IdAllocations")
            alloc_rows = db.get_records("IdAllocations", fresh=True)
            if not isinstance(alloc_rows, list):
                alloc_error = f"IdAllocations returned non-list ({type(alloc_rows).__name__})"
            else:
                alloc_match = next(
                    (r for r in alloc_rows if isinstance(r, dict) and str(r.get("nonce", "")).strip() == clean_nonce),
                    None,
                )
        except Exception as exc:
            alloc_error = str(exc)

        try:
            db.invalidate_tab_cache("AuditLog")
            audit_rows = db.get_records("AuditLog", fresh=True)
            if not isinstance(audit_rows, list):
                audit_error = f"AuditLog returned non-list ({type(audit_rows).__name__})"
            else:
                alloc_id_hint = str((alloc_match or {}).get("allocated_id") or (local_tx or {}).get("allocated_id") or "").strip()
                for row in reversed(audit_rows):
                    if not isinstance(row, dict):
                        continue
                    row_related = str(row.get("related_record_id", "")).strip()
                    row_entity = str(row.get("entity_id", "")).strip()
                    row_reason = str(row.get("reason", "")).strip()
                    row_new = str(row.get("new_value", "")).strip()
                    if (
                        clean_nonce in {row_related, row_entity}
                        or (clean_nonce and (clean_nonce in row_reason or clean_nonce in row_new))
                        or (clean_corr and (clean_corr in row_related or clean_corr in row_reason))
                        or (alloc_id_hint and row_entity == alloc_id_hint)
                    ):
                        audit_match = row
                        break
        except Exception as exc:
            audit_error = str(exc)

        # If reconciled explicitly by Owner, return RECONCILED immediately (read-only)
        if local_state == TransactionState.RECONCILED.value:
            tab_name = str((local_tx or {}).get("target_tab") or "").strip()
            allocated_id = str((local_tx or {}).get("allocated_id") or "").strip() or None
            is_conf = tab_name in CONFIDENTIAL_TABS_NO_CACHE or tab_name in SECURITY_NO_CACHE_TABS
            return {
                "status": "RECONCILED",
                "transaction_id": tx_id,
                "transaction_state": TransactionState.RECONCILED.value,
                "nonce": clean_nonce,
                "correlation_id": clean_corr or (local_tx or {}).get("correlation_id"),
                "allocated_id": "REDACTED_CONFIDENTIAL" if (is_conf and not actor_is_owner) else allocated_id,
                "tab_name": "REDACTED_CONFIDENTIAL" if (is_conf and not actor_is_owner) else (tab_name or None),
                "recorded_at": (local_tx or {}).get("updated_at"),
                "audit_entry": None,
                "safe_to_retry_same_nonce": False,
                "recovery_decision": recovery_decision or "RECONCILED_BY_OPERATOR",
                "checked_at": checked_at,
                "message": "Transaction has been reconciled by an administrator. Do NOT retry.",
            }

        # If quarantined locally in RECOVERY_REQUIRED, never mark safe to retry blindly or CONFIRMED
        if local_state == TransactionState.RECOVERY_REQUIRED.value:
            tab_name = str((local_tx or {}).get("target_tab") or (alloc_match or {}).get("tab_name") or "").strip()
            allocated_id = str((local_tx or {}).get("allocated_id") or (alloc_match or {}).get("allocated_id") or "").strip() or None
            is_conf = tab_name in CONFIDENTIAL_TABS_NO_CACHE or tab_name in SECURITY_NO_CACHE_TABS
            return {
                "status": "RECOVERY_REQUIRED",
                "transaction_id": tx_id,
                "transaction_state": TransactionState.RECOVERY_REQUIRED.value,
                "failure_category": FailureCategory.RECOVERY_REQUIRED.value,
                "nonce": clean_nonce,
                "correlation_id": clean_corr or (local_tx or {}).get("correlation_id"),
                "allocated_id": "REDACTED_CONFIDENTIAL" if (is_conf and not actor_is_owner) else allocated_id,
                "tab_name": "REDACTED_CONFIDENTIAL" if (is_conf and not actor_is_owner) else (tab_name or None),
                "recorded_at": (local_tx or {}).get("updated_at"),
                "audit_entry": None,
                "safe_to_retry_same_nonce": False,
                "recovery_decision": recovery_decision or "QUARANTINED_MANUAL_RECONCILIATION_REQUIRED",
                "checked_at": checked_at,
                "message": (
                    "Recovery required: partial, duplicate, or inconsistent side effects were detected for this transaction. "
                    "Do NOT retry blindly; Owner reconciliation is required."
                ),
            }

        if alloc_match or audit_match:
            alloc_tab = str((alloc_match or {}).get("tab_name") or "").strip()
            local_tab = str((local_tx or {}).get("target_tab") or "").strip()
            audit_tab = str((audit_match or {}).get("entity_type") or "").strip()
            tab_name = (
                (alloc_tab if alloc_tab and alloc_tab != "BillNumbers" else "")
                or local_tab
                or audit_tab
            ).strip()

            alloc_rec_id = str((alloc_match or {}).get("allocated_id") or "").strip()
            local_rec_id = str((local_tx or {}).get("allocated_id") or "").strip()
            audit_rec_id = str((audit_match or {}).get("entity_id") or "").strip()
            allocated_id = (alloc_rec_id or local_rec_id or audit_rec_id or "").strip() or None

            is_confidential_tab = tab_name in CONFIDENTIAL_TABS_NO_CACHE or tab_name in SECURITY_NO_CACHE_TABS
            redacted_alloc = "REDACTED_CONFIDENTIAL" if (is_confidential_tab and not actor_is_owner) else allocated_id
            redacted_tab = "REDACTED_CONFIDENTIAL" if (is_confidential_tab and not actor_is_owner) else (tab_name or None)
            recorded_at_val = str(
                (alloc_match or {}).get("created_at")
                or (audit_match or {}).get("event_datetime")
                or ""
            ).strip() or None

            def _recovery_required_status(decision: str, detail_msg: str) -> Dict[str, Any]:
                return {
                    "status": "RECOVERY_REQUIRED",
                    "transaction_id": tx_id,
                    "transaction_state": TransactionState.RECOVERY_REQUIRED.value,
                    "failure_category": FailureCategory.RECOVERY_REQUIRED.value,
                    "nonce": clean_nonce,
                    "correlation_id": clean_corr or (local_tx or {}).get("correlation_id"),
                    "allocated_id": redacted_alloc,
                    "tab_name": redacted_tab,
                    "recorded_at": recorded_at_val,
                    "audit_entry": None,
                    "safe_to_retry_same_nonce": False,
                    "recovery_decision": decision,
                    "checked_at": checked_at,
                    "message": detail_msg,
                }

            # TX-FINAL-08: Never confirm from allocation/audit evidence alone without verifiable target identity
            if local_tab and alloc_tab and alloc_tab != "BillNumbers" and alloc_tab != local_tab:
                return _recovery_required_status(
                    "ALLOCATION_TAB_MISMATCH",
                    f"Recovery required: IdAllocations tab '{alloc_tab}' does not match coordinator tab '{local_tab}'.",
                )
            if local_rec_id and alloc_rec_id and alloc_rec_id != local_rec_id:
                return _recovery_required_status(
                    "ALLOCATION_ID_MISMATCH",
                    f"Recovery required: IdAllocations ID '{alloc_rec_id}' does not match coordinator ID '{local_rec_id}'.",
                )
            if not tab_name or tab_name == "BillNumbers" or not allocated_id:
                return _recovery_required_status(
                    "INCOMPLETE_VERIFICATION_EVIDENCE",
                    (
                        "Recovery required: allocation/audit trace exists, but verifiable primary target tab "
                        "and allocated_id could not be established. Do NOT treat as confirmed; Owner inspection required."
                    ),
                )

            # Resolve governed action spec from coordinator, audit log, or canonical tab mapping
            resolved_action = str(
                (local_tx or {}).get("action")
                or (audit_match or {}).get("action")
                or ""
            ).strip().upper()
            spec = get_governed_action_spec(resolved_action) if resolved_action else None
            if spec is None:
                canonical_tab_actions = {
                    "Sales": "CREATE_SALE",
                    "Payments": "RECORD_SALE_PAYMENT",
                    "JournalHeaders": "POST_JOURNAL_VOUCHER",
                    "PayrollRuns": "CALCULATE_PAYROLL",
                    "WorkforcePayments": "RECORD_WORKFORCE_PAYMENT",
                    "SalesOrders": "CREATE_SALES_ORDER",
                    "CustomerReturns": "CREATE_CUSTOMER_RETURN",
                    "ProductionDispatches": "PRODUCTION_STOCK_DISPATCH",
                }
                inferred_action = canonical_tab_actions.get(tab_name)
                if inferred_action:
                    spec = get_governed_action_spec(inferred_action)
                    resolved_action = inferred_action

            # 1. Verify primary target row existence & uniqueness
            candidate_id_fields: List[str] = []
            if spec and spec.id_field:
                candidate_id_fields.append(spec.id_field)
            try:
                db.invalidate_tab_cache(tab_name)
                target_rows = db.get_records(tab_name, fresh=True)
                if not isinstance(target_rows, list):
                    raise RuntimeError(f"Target tab '{tab_name}' returned non-list data.")
                if candidate_id_fields:
                    matched_rows = [
                        r for r in target_rows
                        if isinstance(r, dict) and any(str(r.get(f, "")).strip() == allocated_id for f in candidate_id_fields)
                    ]
                else:
                    matched_rows = [
                        r for r in target_rows
                        if isinstance(r, dict) and any(str(v).strip() == allocated_id for v in r.values())
                    ]
                if len(matched_rows) == 0:
                    return _recovery_required_status(
                        "ORPHAN_ID_ALLOCATION_DETECTED",
                        (
                            "Recovery required: ID allocation/audit trace was recorded, but the primary "
                            "business row is missing in Google Sheets. Do NOT retry blindly; Owner reconciliation is required."
                        ),
                    )
                if len(matched_rows) > 1:
                    return _recovery_required_status(
                        "DUPLICATE_PRIMARY_ROWS_DETECTED",
                        (
                            f"Recovery required: {len(matched_rows)} duplicate primary rows were found for "
                            "this transaction in Google Sheets. Do NOT retry; Owner reconciliation is required."
                        ),
                    )
                primary_row = matched_rows[0]

                # 2. Verify required child records, balance/totals, and integrity constraints
                if spec is not None:
                    for child_check in spec.readback.child_checks:
                        if child_check.condition_payload_key:
                            continue
                        if child_check.source_id_key == "allocated_id":
                            fk_val = allocated_id
                        else:
                            fk_val = str(primary_row.get(child_check.source_id_key, "") or "").strip()
                        if not fk_val:
                            return _recovery_required_status(
                                "INCOMPLETE_CHILD_RECORDS",
                                f"Recovery required: missing foreign key '{child_check.source_id_key}' for child table '{child_check.tab}'.",
                            )
                        db.invalidate_tab_cache(child_check.tab)
                        child_rows_all = db.get_records(child_check.tab, fresh=True)
                        if not isinstance(child_rows_all, list):
                            raise RuntimeError(f"Child tab '{child_check.tab}' returned non-list data.")
                        child_rows = [
                            r for r in child_rows_all
                            if isinstance(r, dict) and str(r.get(child_check.fk_field, "")).strip() == fk_val
                        ]
                        min_required = 2 if child_check.verify_journal_balance else 1
                        if len(child_rows) < min_required:
                            return _recovery_required_status(
                                "INCOMPLETE_CHILD_RECORDS",
                                (
                                    f"Recovery required: child table '{child_check.tab}' for {child_check.fk_field}={fk_val} "
                                    f"is incomplete (expected >= {min_required} row(s), found {len(child_rows)})."
                                ),
                            )
                        if child_check.verify_journal_balance:
                            tot_deb = Decimal("0")
                            tot_crd = Decimal("0")
                            for idx, r in enumerate(child_rows, start=1):
                                raw_d = r.get("debit_amount") if "debit_amount" in r else r.get("debit", 0)
                                raw_c = r.get("credit_amount") if "credit_amount" in r else r.get("credit", 0)
                                d_amt = self._parse_strict_decimal(raw_d, f"JournalLines[{fk_val}#{idx}].debit_amount")
                                c_amt = self._parse_strict_decimal(raw_c, f"JournalLines[{fk_val}#{idx}].credit_amount")
                                if d_amt < Decimal("0") or c_amt < Decimal("0") or (d_amt > Decimal("0") and c_amt > Decimal("0")) or (d_amt == Decimal("0") and c_amt == Decimal("0")):
                                    raise _PartialSideEffectFailure(
                                        f"JournalLines integrity error on {fk_val} line #{idx} (debit={d_amt}, credit={c_amt})."
                                    )
                                tot_deb += d_amt
                                tot_crd += c_amt
                            if tot_deb <= Decimal("0") or abs(tot_deb - tot_crd) > Decimal("0.01"):
                                raise _PartialSideEffectFailure(
                                    f"JournalLines imbalance on {fk_val}: debit={tot_deb}, credit={tot_crd}."
                                )
                            raw_hdr_deb = primary_row.get("total_debit")
                            raw_hdr_crd = primary_row.get("total_credit")
                            if raw_hdr_deb not in (None, ""):
                                hdr_deb = self._parse_strict_decimal(raw_hdr_deb, f"JournalHeaders[{fk_val}].total_debit")
                                if abs(hdr_deb - tot_deb) > Decimal("0.01"):
                                    raise _PartialSideEffectFailure(
                                        f"JournalHeaders total_debit ({hdr_deb}) mismatches JournalLines debit ({tot_deb})."
                                    )
                            if raw_hdr_crd not in (None, ""):
                                hdr_crd = self._parse_strict_decimal(raw_hdr_crd, f"JournalHeaders[{fk_val}].total_credit")
                                if abs(hdr_crd - tot_crd) > Decimal("0.01"):
                                    raise _PartialSideEffectFailure(
                                        f"JournalHeaders total_credit ({hdr_crd}) mismatches JournalLines credit ({tot_crd})."
                                    )
                        if child_check.tab == "SaleItems":
                            raw_subtotal = primary_row.get("subtotal")
                            raw_bill_total = primary_row.get("bill_total")
                            if raw_subtotal not in (None, "") or raw_bill_total not in (None, ""):
                                if any(r.get("line_total") in (None, "") for r in child_rows):
                                    raise _PartialSideEffectFailure(
                                        f"SaleItems for {fk_val} is missing required line_total values."
                                    )
                                lines_dec = sum(
                                    self._parse_strict_decimal(r.get("line_total"), f"SaleItems[{fk_val}].line_total")
                                    for r in child_rows
                                )
                                if raw_subtotal not in (None, ""):
                                    exp_dec = self._parse_strict_decimal(raw_subtotal, f"Sales[{fk_val}].subtotal")
                                else:
                                    exp_dec = (
                                        self._parse_strict_decimal(raw_bill_total, f"Sales[{fk_val}].bill_total")
                                        + self._parse_strict_decimal(primary_row.get("discount_amount") or 0, f"Sales[{fk_val}].discount_amount")
                                        - self._parse_strict_decimal(primary_row.get("tax_amount") or 0, f"Sales[{fk_val}].tax_amount")
                                    )
                                if abs(lines_dec - exp_dec) > Decimal("0.50"):
                                    raise _PartialSideEffectFailure(
                                        f"SaleItems line_total sum ({lines_dec}) mismatches Sales total ({exp_dec}) for {fk_val}."
                                    )

                    # 3. Verify required secondary accounting journals (TX-FINAL-01 / TX-FINAL-08)
                    self._verify_required_accounting_journal(
                        action=spec.action,
                        primary_id=allocated_id,
                        primary_record=primary_row,
                        payload=None,
                        clean_nonce=clean_nonce,
                    )
            except _PartialSideEffectFailure as integrity_exc:
                return _recovery_required_status(
                    "INCOMPLETE_OR_INVALID_TRANSACTION_READBACK",
                    (
                        f"Recovery required: complete transaction readback verification failed ({integrity_exc}). "
                        "Do NOT treat as confirmed or retry blindly; Owner reconciliation is required."
                    ),
                )
            except Exception as target_exc:
                logger.warning("Target/child/journal verification failed during status check for nonce=%s tab=%s: %s", clean_nonce, tab_name, target_exc)
                return {
                    "status": "UNKNOWN_STORAGE_UNAVAILABLE",
                    "transaction_id": tx_id,
                    "transaction_state": TransactionState.UNKNOWN.value,
                    "failure_category": FailureCategory.WRITE_OUTCOME_UNKNOWN.value,
                    "nonce": clean_nonce,
                    "correlation_id": clean_corr or (local_tx or {}).get("correlation_id"),
                    "allocated_id": redacted_alloc,
                    "tab_name": redacted_tab,
                    "recorded_at": None,
                    "audit_entry": None,
                    "safe_to_retry_same_nonce": False,
                    "recovery_decision": "DEFER_TARGET_TABLE_UNAVAILABLE",
                    "checked_at": checked_at,
                    "message": (
                        "Outcome still unknown: authoritative readback verification could not reach Google Sheets "
                        "for all required primary, child, and accounting tables. Do NOT submit a duplicate; re-check status shortly."
                    ),
                }

            safe_audit: Optional[Dict[str, Any]] = None
            if audit_match:
                safe_audit = {
                    "audit_id": str(audit_match.get("audit_id", "")).strip(),
                    "event_datetime": str(audit_match.get("event_datetime", "")).strip(),
                    "action": str(audit_match.get("action", "")).strip(),
                    "entity_type": "REDACTED_CONFIDENTIAL" if (is_confidential_tab and not actor_is_owner) else str(audit_match.get("entity_type", "")).strip(),
                    "entity_id": "REDACTED_CONFIDENTIAL" if (is_confidential_tab and not actor_is_owner) else str(audit_match.get("entity_id", "")).strip(),
                }
            return {
                "status": "CONFIRMED_RECORDED",
                "transaction_id": tx_id,
                "transaction_state": TransactionState.COMMITTED.value,
                "nonce": clean_nonce,
                "correlation_id": clean_corr or (local_tx or {}).get("correlation_id"),
                "allocated_id": redacted_alloc,
                "tab_name": redacted_tab,
                "recorded_at": recorded_at_val,
                "audit_entry": safe_audit,
                "safe_to_retry_same_nonce": False,
                "recovery_decision": "CONFIRMED_IN_AUTHORITATIVE_SHEETS",
                "checked_at": checked_at,
                "message": (
                    "Transaction was completely verified (primary, child, and required accounting records) in Google Sheets. "
                    "Do NOT submit a duplicate transaction; refresh the view to see the saved record."
                ),
            }

        # FAIL-CLOSED: if EITHER IdAllocations OR AuditLog failed to read, NEVER claim safe_to_retry_same_nonce=True
        if alloc_error or audit_error:
            return {
                "status": "UNKNOWN_STORAGE_UNAVAILABLE",
                "transaction_id": tx_id,
                "transaction_state": TransactionState.UNKNOWN.value,
                "failure_category": FailureCategory.WRITE_OUTCOME_UNKNOWN.value,
                "nonce": clean_nonce,
                "correlation_id": clean_corr or (local_tx or {}).get("correlation_id"),
                "allocated_id": None,
                "tab_name": None,
                "recorded_at": None,
                "audit_entry": None,
                "safe_to_retry_same_nonce": False,
                "recovery_decision": "DEFER_STORAGE_UNAVAILABLE",
                "checked_at": checked_at,
                "message": (
                    "Outcome still unknown: one or more authoritative Google Sheets status tables "
                    "(IdAllocations/AuditLog) could not be read. Keep your form inputs and re-check status before retrying."
                ),
            }

        # If local transaction is actively executing with unexpired lease, block premature retry
        if local_tx and local_state in {TransactionState.EXECUTING.value, TransactionState.INITIATED.value, TransactionState.VALIDATING.value}:
            return {
                "status": "IN_PROGRESS",
                "transaction_id": tx_id,
                "transaction_state": local_state,
                "nonce": clean_nonce,
                "correlation_id": clean_corr or (local_tx or {}).get("correlation_id"),
                "allocated_id": None,
                "tab_name": (local_tx or {}).get("target_tab"),
                "recorded_at": None,
                "audit_entry": None,
                "safe_to_retry_same_nonce": False,
                "recovery_decision": "WAIT_IN_FLIGHT",
                "checked_at": checked_at,
                "message": "Transaction is currently in progress. Wait briefly and check status again before retrying.",
            }

        return {
            "status": "NOT_FOUND_SAFE_TO_RETRY_SAME_NONCE",
            "transaction_id": tx_id,
            "transaction_state": local_state or TransactionState.PENDING.value,
            "nonce": clean_nonce,
            "correlation_id": clean_corr or (local_tx or {}).get("correlation_id"),
            "allocated_id": None,
            "tab_name": None,
            "recorded_at": None,
            "audit_entry": None,
            "safe_to_retry_same_nonce": True,
            "recovery_decision": "CONFIRMED_ABSENT_SAFE_TO_RETRY",
            "checked_at": checked_at,
            "message": (
                "No committed entry was found for this nonce in IdAllocations or AuditLog. "
                "You may safely retry the submission using the SAME preserved nonce."
            ),
        }

    # ------------------------------------------------------------------
    # Zero-Write Mutual-HMAC Bridge Diagnostic (Isolated from Transactions)
    # ------------------------------------------------------------------
    DIAGNOSTIC_ACTION = "BRIDGE_DIAGNOSTIC_PING"
    DIAGNOSTIC_RESPONSE_ACTION = "BRIDGE_DIAGNOSTIC_PONG"
    DIAGNOSTIC_CONTRACT_VERSION = "2.0"
    DIAGNOSTIC_SIGNATURE_ALG = "HMAC-SHA-256"
    DIAGNOSTIC_TARGET_TAB = "__DIAGNOSTIC__"
    DIAGNOSTIC_TRANSACTION_ID = "DIAG-NO-TX"
    DIAGNOSTIC_MODE = "ZERO_WRITE_HMAC_PING"
    DIAGNOSTIC_MAX_TIMEOUT_SECONDS = 15
    DIAGNOSTIC_MAX_SKEW_SECONDS = 300

    _DIAG_CORR_RE = re.compile(r"^DIAG-CORR-[0-9a-f]{16}$")
    _DIAG_NONCE_RE = re.compile(r"^DIAG-[0-9a-f]{32}$")
    _DIAG_CHALLENGE_RE = re.compile(r"^CHG-[0-9a-f]{32}$")
    _DIAG_HEX64_RE = re.compile(r"^[0-9a-f]{64}$")
    _DIAG_ISO8601_RE = re.compile(
        r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$"
    )
    _DIAG_FORBIDDEN_CHAR_RE = re.compile(r"[\s|\x00-\x1f\x7f]")
    _DIAG_ALLOWED_ERRORS = frozenset({
        "DIAGNOSTIC_OWNER_ROLE_REQUIRED",
        "DIAGNOSTIC_INVALID_ENVELOPE",
        "DIAGNOSTIC_INVALID_PAYLOAD",
        "DIAGNOSTIC_PAYLOAD_HASH_MISMATCH",
        "DIAGNOSTIC_REPLAY_DETECTED",
        "DIAGNOSTIC_REPLAY_CACHE_UNAVAILABLE",
        "DIAGNOSTIC_INTERNAL_ERROR",
    })
    _DIAG_ALLOWED_REPLAY = frozenset({
        "RECORDED_660S",
        "REPLAY_DETECTED",
        "UNAVAILABLE",
        "SKIPPED",
    })
    _DIAG_PREAUTH_HMAC_ERRORS = frozenset({
        "INVALID_SIGNATURE",
        "OUTER_ENVELOPE_TAMPER_DETECTED",
        "ENVELOPE_TIMESTAMP_SKEW_EXCEEDED",
        "INVALID_ENVELOPE_TIMESTAMP",
        "MISSING_OR_MALFORMED_HMAC_ENVELOPE",
        "UNSUPPORTED_CONTRACT_VERSION",
        "UNSUPPORTED_SIGNATURE_ALG",
    })

    @classmethod
    def _is_strict_diagnostic_webapp_url(cls, url: str) -> bool:
        if not cls.is_valid_webapp_url(url):
            return False
        if SALES_ENV != "production":
            return True
        try:
            parsed = urllib.parse.urlsplit(str(url or "").strip())
            port = parsed.port
        except ValueError:
            return False
        if parsed.scheme.lower() != "https":
            return False
        if parsed.username is not None or parsed.password is not None:
            return False
        if (parsed.hostname or "").lower() != "script.google.com":
            return False
        if port not in (None, 443):
            return False
        if parsed.fragment:
            return False
        return parsed.path.startswith("/macros/s/") and parsed.path.endswith("/exec")

    @classmethod
    def _validate_and_build_diagnostic_response_canonical(
        cls,
        raw_data: Dict[str, Any],
    ) -> Tuple[Optional[str], Optional[str]]:
        action = raw_data.get("action")
        contract_version = raw_data.get("contract_version")
        status_val = raw_data.get("status")
        error_code = raw_data.get("error_code")
        correlation_id = raw_data.get("correlation_id")
        nonce = raw_data.get("nonce")
        challenge = raw_data.get("challenge")
        responder_ts = raw_data.get("responder_timestamp")
        req_verified = raw_data.get("request_hmac_verified")
        replay_status = raw_data.get("replay_cache_status")

        if (
            action != cls.DIAGNOSTIC_RESPONSE_ACTION
            or contract_version != cls.DIAGNOSTIC_CONTRACT_VERSION
            or status_val not in ("DIAGNOSTIC_OK", "DIAGNOSTIC_REJECTED")
            or not isinstance(req_verified, bool)
            or req_verified is not True
            or not isinstance(replay_status, str)
            or replay_status not in cls._DIAG_ALLOWED_REPLAY
            or not isinstance(correlation_id, str)
            or not cls._DIAG_CORR_RE.match(correlation_id)
            or not isinstance(nonce, str)
            or not cls._DIAG_NONCE_RE.match(nonce)
            or not isinstance(responder_ts, str)
            or not cls._DIAG_ISO8601_RE.match(responder_ts)
        ):
            return None, "MALFORMED_FIELDS"

        if status_val == "DIAGNOSTIC_OK":
            if (
                error_code is not None
                or replay_status != "RECORDED_660S"
                or not isinstance(challenge, str)
                or not cls._DIAG_CHALLENGE_RE.match(challenge)
            ):
                return None, "MALFORMED_OK_FIELDS"
            error_token = "NONE"
            challenge_token = challenge
        else:
            if not isinstance(error_code, str) or error_code not in cls._DIAG_ALLOWED_ERRORS:
                return None, "UNAPPROVED_ERROR_CODE"
            if error_code == "DIAGNOSTIC_REPLAY_DETECTED" and replay_status != "REPLAY_DETECTED":
                return None, "INVALID_REPLAY_BINDING"
            if error_code == "DIAGNOSTIC_REPLAY_CACHE_UNAVAILABLE" and replay_status != "UNAVAILABLE":
                return None, "INVALID_REPLAY_BINDING"
            if (
                error_code not in ("DIAGNOSTIC_REPLAY_DETECTED", "DIAGNOSTIC_REPLAY_CACHE_UNAVAILABLE")
                and replay_status != "SKIPPED"
            ):
                return None, "INVALID_REPLAY_BINDING"
            error_token = error_code

            if error_code in (
                "DIAGNOSTIC_PAYLOAD_HASH_MISMATCH",
                "DIAGNOSTIC_REPLAY_DETECTED",
                "DIAGNOSTIC_REPLAY_CACHE_UNAVAILABLE",
            ):
                if not isinstance(challenge, str) or not cls._DIAG_CHALLENGE_RE.match(challenge):
                    return None, "MALFORMED_CHALLENGE"
                challenge_token = challenge
            elif challenge == "":
                challenge_token = ""
            elif isinstance(challenge, str) and cls._DIAG_CHALLENGE_RE.match(challenge):
                challenge_token = challenge
            else:
                return None, "MALFORMED_CHALLENGE"

        segments = [
            action,
            contract_version,
            status_val,
            error_token,
            correlation_id,
            nonce,
            challenge_token,
            responder_ts,
            "true",
            replay_status,
        ]
        if len(segments) != 10:
            return None, "SEGMENT_COUNT_MISMATCH"
        for seg in segments:
            if not isinstance(seg, str) or cls._DIAG_FORBIDDEN_CHAR_RE.search(seg):
                return None, "FORBIDDEN_CANONICAL_CHARACTER"

        return "|".join(segments), None

    @staticmethod
    def _parse_iso8601_utc(ts_str: str) -> Optional[datetime]:
        try:
            candidate = ts_str[:-1] + "+00:00" if ts_str.endswith("Z") else ts_str
            dt = datetime.fromisoformat(candidate)
            if dt.tzinfo is None:
                return None
            return dt.astimezone(timezone.utc)
        except ValueError:
            return None

    def _build_diagnostic_response_payload(
        self,
        *,
        status_val: str,
        correlation_id: str,
        transport_http_status: Optional[int],
        apps_script_app_status: Optional[str],
        bridge_configured: bool,
        apps_script_reachable: bool,
        request_hmac_verified: bool,
        response_hmac_verified: bool,
        response_authenticated: bool,
        challenge_matched: bool,
        replay_cache_status: str,
        temporary_cache_mutation: bool,
        round_trip_ms: int,
        checked_at: str,
        error_code: Optional[str],
        message: str,
    ) -> Dict[str, Any]:
        return {
            "status": status_val,
            "diagnostic_action": self.DIAGNOSTIC_ACTION,
            "correlation_id": correlation_id,
            "contract_version": self.DIAGNOSTIC_CONTRACT_VERSION,
            "apps_script_transport_http_status": transport_http_status,
            "apps_script_app_status": apps_script_app_status,
            "bridge_configured": bridge_configured,
            "apps_script_reachable": apps_script_reachable,
            "request_hmac_verified": request_hmac_verified,
            "response_hmac_verified": response_hmac_verified,
            "response_authenticated": response_authenticated,
            "challenge_matched": challenge_matched,
            "replay_cache_status": replay_cache_status,
            "zero_business_data_writes": True,
            "zero_durable_database_writes": True,
            "temporary_cache_mutation": temporary_cache_mutation,
            "round_trip_ms": round_trip_ms,
            "checked_at": checked_at,
            "error_code": error_code,
            "message": message,
        }

    def _verify_and_map_diagnostic_response(
        self,
        raw_data: Dict[str, Any],
        *,
        expected_corr_id: str,
        expected_nonce: str,
        expected_challenge: str,
        secret: str,
        transport_http_status: int,
        round_trip_ms: int,
        checked_at: str,
    ) -> Tuple[int, Dict[str, Any]]:
        raw_status = str(raw_data.get("status") or "").strip().upper()

        # Case 1: Unsigned pre-auth rejection from unmodified ksVerifySignedBridgeEnvelope_ / pre-Step-1A
        if raw_status == "REJECTED":
            upstream_err = str(raw_data.get("error_code") or "").strip().upper()
            if upstream_err in ("BRIDGE_NOT_CONFIGURED", "BRIDGE_AUTH_VERIFIER_MISSING"):
                return 503, self._build_diagnostic_response_payload(
                    status_val="DIAGNOSTIC_FAILED",
                    correlation_id=expected_corr_id,
                    transport_http_status=transport_http_status,
                    apps_script_app_status="REJECTED",
                    bridge_configured=True,
                    apps_script_reachable=True,
                    request_hmac_verified=False,
                    response_hmac_verified=False,
                    response_authenticated=False,
                    challenge_matched=False,
                    replay_cache_status="SKIPPED",
                    temporary_cache_mutation=False,
                    round_trip_ms=round_trip_ms,
                    checked_at=checked_at,
                    error_code="BRIDGE_NOT_CONFIGURED",
                    message="Apps Script reported bridge verifier or shared-secret configuration is incomplete (unsigned pre-auth response).",
                )
            if upstream_err in self._DIAG_PREAUTH_HMAC_ERRORS:
                return 502, self._build_diagnostic_response_payload(
                    status_val="DIAGNOSTIC_FAILED",
                    correlation_id=expected_corr_id,
                    transport_http_status=transport_http_status,
                    apps_script_app_status="REJECTED",
                    bridge_configured=True,
                    apps_script_reachable=True,
                    request_hmac_verified=False,
                    response_hmac_verified=False,
                    response_authenticated=False,
                    challenge_matched=False,
                    replay_cache_status="SKIPPED",
                    temporary_cache_mutation=False,
                    round_trip_ms=round_trip_ms,
                    checked_at=checked_at,
                    error_code="REQUEST_HMAC_REJECTED",
                    message="Apps Script rejected request HMAC authentication (unsigned pre-auth rejection; verify shared secret parity).",
                )
            return 502, self._build_diagnostic_response_payload(
                status_val="DIAGNOSTIC_FAILED",
                correlation_id=expected_corr_id,
                transport_http_status=transport_http_status,
                apps_script_app_status="REJECTED",
                bridge_configured=True,
                apps_script_reachable=True,
                request_hmac_verified=False,
                response_hmac_verified=False,
                response_authenticated=False,
                challenge_matched=False,
                replay_cache_status="SKIPPED",
                temporary_cache_mutation=False,
                round_trip_ms=round_trip_ms,
                checked_at=checked_at,
                error_code="BRIDGE_MALFORMED_RESPONSE",
                message="Apps Script returned an unrecognized unsigned pre-auth rejection.",
            )

        if raw_status not in ("DIAGNOSTIC_OK", "DIAGNOSTIC_REJECTED"):
            return 502, self._build_diagnostic_response_payload(
                status_val="DIAGNOSTIC_FAILED",
                correlation_id=expected_corr_id,
                transport_http_status=transport_http_status,
                apps_script_app_status="UNVERIFIED",
                bridge_configured=True,
                apps_script_reachable=True,
                request_hmac_verified=False,
                response_hmac_verified=False,
                response_authenticated=False,
                challenge_matched=False,
                replay_cache_status="UNVERIFIED",
                temporary_cache_mutation=False,
                round_trip_ms=round_trip_ms,
                checked_at=checked_at,
                error_code="BRIDGE_MALFORMED_RESPONSE",
                message="Apps Script returned an unexpected diagnostic response status.",
            )

        provided_sig = raw_data.get("response_signature")
        if not isinstance(provided_sig, str) or not self._DIAG_HEX64_RE.match(provided_sig):
            return 502, self._build_diagnostic_response_payload(
                status_val="DIAGNOSTIC_FAILED",
                correlation_id=expected_corr_id,
                transport_http_status=transport_http_status,
                apps_script_app_status="UNVERIFIED",
                bridge_configured=True,
                apps_script_reachable=True,
                request_hmac_verified=False,
                response_hmac_verified=False,
                response_authenticated=False,
                challenge_matched=False,
                replay_cache_status="UNVERIFIED",
                temporary_cache_mutation=False,
                round_trip_ms=round_trip_ms,
                checked_at=checked_at,
                error_code="RESPONSE_SIGNATURE_MISSING",
                message="Apps Script diagnostic response did not include a valid 64-hex HMAC signature.",
            )

        canonical_resp, canon_err = self._validate_and_build_diagnostic_response_canonical(raw_data)
        if canon_err or not canonical_resp:
            return 502, self._build_diagnostic_response_payload(
                status_val="DIAGNOSTIC_FAILED",
                correlation_id=expected_corr_id,
                transport_http_status=transport_http_status,
                apps_script_app_status="UNVERIFIED",
                bridge_configured=True,
                apps_script_reachable=True,
                request_hmac_verified=False,
                response_hmac_verified=False,
                response_authenticated=False,
                challenge_matched=False,
                replay_cache_status="UNVERIFIED",
                temporary_cache_mutation=False,
                round_trip_ms=round_trip_ms,
                checked_at=checked_at,
                error_code="BRIDGE_MALFORMED_RESPONSE",
                message="Apps Script diagnostic response failed strict canonical field validation.",
            )

        expected_sig = self.sign_envelope(canonical_resp, secret)
        if not hmac.compare_digest(provided_sig, expected_sig):
            return 502, self._build_diagnostic_response_payload(
                status_val="DIAGNOSTIC_FAILED",
                correlation_id=expected_corr_id,
                transport_http_status=transport_http_status,
                apps_script_app_status="UNVERIFIED",
                bridge_configured=True,
                apps_script_reachable=True,
                request_hmac_verified=False,
                response_hmac_verified=False,
                response_authenticated=False,
                challenge_matched=False,
                replay_cache_status="UNVERIFIED",
                temporary_cache_mutation=False,
                round_trip_ms=round_trip_ms,
                checked_at=checked_at,
                error_code="RESPONSE_HMAC_MISMATCH",
                message="Apps Script diagnostic response failed mutual HMAC-SHA-256 verification.",
            )

        # Verify exact echoed identifiers (correlation_id, nonce, challenge)
        echo_corr = raw_data.get("correlation_id")
        echo_nonce = raw_data.get("nonce")
        echo_challenge = raw_data.get("challenge")
        echo_error = raw_data.get("error_code")

        if echo_corr != expected_corr_id or echo_nonce != expected_nonce:
            return 502, self._build_diagnostic_response_payload(
                status_val="DIAGNOSTIC_FAILED",
                correlation_id=expected_corr_id,
                transport_http_status=transport_http_status,
                apps_script_app_status="UNVERIFIED",
                bridge_configured=True,
                apps_script_reachable=True,
                request_hmac_verified=False,
                response_hmac_verified=False,
                response_authenticated=False,
                challenge_matched=False,
                replay_cache_status="UNVERIFIED",
                temporary_cache_mutation=False,
                round_trip_ms=round_trip_ms,
                checked_at=checked_at,
                error_code="RESPONSE_CHALLENGE_MISMATCH",
                message="Apps Script diagnostic response identifiers did not match the outbound request.",
            )

        challenge_exact = echo_challenge == expected_challenge
        if raw_status == "DIAGNOSTIC_OK" and not challenge_exact:
            return 502, self._build_diagnostic_response_payload(
                status_val="DIAGNOSTIC_FAILED",
                correlation_id=expected_corr_id,
                transport_http_status=transport_http_status,
                apps_script_app_status="UNVERIFIED",
                bridge_configured=True,
                apps_script_reachable=True,
                request_hmac_verified=False,
                response_hmac_verified=False,
                response_authenticated=False,
                challenge_matched=False,
                replay_cache_status="UNVERIFIED",
                temporary_cache_mutation=False,
                round_trip_ms=round_trip_ms,
                checked_at=checked_at,
                error_code="RESPONSE_CHALLENGE_MISMATCH",
                message="Apps Script diagnostic response challenge did not match the outbound request.",
            )
        if raw_status == "DIAGNOSTIC_REJECTED" and not challenge_exact and echo_challenge != "":
            return 502, self._build_diagnostic_response_payload(
                status_val="DIAGNOSTIC_FAILED",
                correlation_id=expected_corr_id,
                transport_http_status=transport_http_status,
                apps_script_app_status="UNVERIFIED",
                bridge_configured=True,
                apps_script_reachable=True,
                request_hmac_verified=False,
                response_hmac_verified=False,
                response_authenticated=False,
                challenge_matched=False,
                replay_cache_status="UNVERIFIED",
                temporary_cache_mutation=False,
                round_trip_ms=round_trip_ms,
                checked_at=checked_at,
                error_code="RESPONSE_CHALLENGE_MISMATCH",
                message="Apps Script diagnostic rejection echoed a mismatched challenge.",
            )

        responder_dt = self._parse_iso8601_utc(str(raw_data.get("responder_timestamp") or ""))
        if responder_dt is None:
            return 502, self._build_diagnostic_response_payload(
                status_val="DIAGNOSTIC_FAILED",
                correlation_id=expected_corr_id,
                transport_http_status=transport_http_status,
                apps_script_app_status="UNVERIFIED",
                bridge_configured=True,
                apps_script_reachable=True,
                request_hmac_verified=False,
                response_hmac_verified=False,
                response_authenticated=False,
                challenge_matched=False,
                replay_cache_status="UNVERIFIED",
                temporary_cache_mutation=False,
                round_trip_ms=round_trip_ms,
                checked_at=checked_at,
                error_code="RESPONSE_TIMESTAMP_SKEW",
                message="Apps Script diagnostic responder_timestamp could not be parsed.",
            )

        skew_sec = abs((datetime.now(timezone.utc) - responder_dt).total_seconds())
        if skew_sec > self.DIAGNOSTIC_MAX_SKEW_SECONDS:
            return 502, self._build_diagnostic_response_payload(
                status_val="DIAGNOSTIC_FAILED",
                correlation_id=expected_corr_id,
                transport_http_status=transport_http_status,
                apps_script_app_status="UNVERIFIED",
                bridge_configured=True,
                apps_script_reachable=True,
                request_hmac_verified=False,
                response_hmac_verified=False,
                response_authenticated=False,
                challenge_matched=False,
                replay_cache_status="UNVERIFIED",
                temporary_cache_mutation=False,
                round_trip_ms=round_trip_ms,
                checked_at=checked_at,
                error_code="RESPONSE_TIMESTAMP_SKEW",
                message="Apps Script diagnostic responder_timestamp exceeded the allowed +/-300s freshness window.",
            )

        replay_status = str(raw_data.get("replay_cache_status") or "SKIPPED")

        if raw_status == "DIAGNOSTIC_OK":
            return 200, self._build_diagnostic_response_payload(
                status_val="DIAGNOSTIC_OK",
                correlation_id=expected_corr_id,
                transport_http_status=transport_http_status,
                apps_script_app_status="DIAGNOSTIC_OK",
                bridge_configured=True,
                apps_script_reachable=True,
                request_hmac_verified=True,
                response_hmac_verified=True,
                response_authenticated=True,
                challenge_matched=True,
                replay_cache_status=replay_status,
                temporary_cache_mutation=True,
                round_trip_ms=round_trip_ms,
                checked_at=checked_at,
                error_code=None,
                message="Mutual HMAC-SHA-256 bridge verification succeeded with zero business-data or durable database writes.",
            )

        # Signed negative outcomes from ksDispatchBridgeDiagnostic_()
        if echo_error == "DIAGNOSTIC_REPLAY_CACHE_UNAVAILABLE":
            return 503, self._build_diagnostic_response_payload(
                status_val="DIAGNOSTIC_FAILED",
                correlation_id=expected_corr_id,
                transport_http_status=transport_http_status,
                apps_script_app_status="DIAGNOSTIC_REJECTED",
                bridge_configured=True,
                apps_script_reachable=True,
                request_hmac_verified=True,
                response_hmac_verified=True,
                response_authenticated=True,
                challenge_matched=challenge_exact,
                replay_cache_status=replay_status,
                temporary_cache_mutation=False,
                round_trip_ms=round_trip_ms,
                checked_at=checked_at,
                error_code="DIAGNOSTIC_REPLAY_CACHE_UNAVAILABLE",
                message="Authenticated Apps Script failed closed because CacheService was unavailable.",
            )
        if echo_error == "DIAGNOSTIC_REPLAY_DETECTED":
            return 502, self._build_diagnostic_response_payload(
                status_val="DIAGNOSTIC_FAILED",
                correlation_id=expected_corr_id,
                transport_http_status=transport_http_status,
                apps_script_app_status="DIAGNOSTIC_REJECTED",
                bridge_configured=True,
                apps_script_reachable=True,
                request_hmac_verified=True,
                response_hmac_verified=True,
                response_authenticated=True,
                challenge_matched=challenge_exact,
                replay_cache_status=replay_status,
                temporary_cache_mutation=False,
                round_trip_ms=round_trip_ms,
                checked_at=checked_at,
                error_code="DIAGNOSTIC_REPLAY_DETECTED",
                message="Authenticated Apps Script rejected a duplicate diagnostic nonce.",
            )
        if echo_error == "DIAGNOSTIC_PAYLOAD_HASH_MISMATCH":
            return 502, self._build_diagnostic_response_payload(
                status_val="DIAGNOSTIC_FAILED",
                correlation_id=expected_corr_id,
                transport_http_status=transport_http_status,
                apps_script_app_status="DIAGNOSTIC_REJECTED",
                bridge_configured=True,
                apps_script_reachable=True,
                request_hmac_verified=True,
                response_hmac_verified=True,
                response_authenticated=True,
                challenge_matched=challenge_exact,
                replay_cache_status=replay_status,
                temporary_cache_mutation=False,
                round_trip_ms=round_trip_ms,
                checked_at=checked_at,
                error_code="DIAGNOSTIC_PAYLOAD_HASH_MISMATCH",
                message="Authenticated Apps Script rejected diagnostic payload_hash parity.",
            )
        return 502, self._build_diagnostic_response_payload(
            status_val="DIAGNOSTIC_FAILED",
            correlation_id=expected_corr_id,
            transport_http_status=transport_http_status,
            apps_script_app_status="DIAGNOSTIC_REJECTED",
            bridge_configured=True,
            apps_script_reachable=True,
            request_hmac_verified=True,
            response_hmac_verified=True,
            response_authenticated=True,
            challenge_matched=challenge_exact,
            replay_cache_status=replay_status,
            temporary_cache_mutation=False,
            round_trip_ms=round_trip_ms,
            checked_at=checked_at,
            error_code="DIAGNOSTIC_UPSTREAM_REJECTED",
            message="Authenticated Apps Script rejected the diagnostic request.",
        )

    def run_hmac_bridge_diagnostic(
        self,
        *,
        actor_user_id: str,
        actor_role: str,
    ) -> Tuple[int, Dict[str, Any]]:
        """
        Execute one isolated zero-business-write mutual-HMAC diagnostic ping against Apps Script.
        Never touches Google Sheets, SQLite, tx_coordinator, action_registry, or ScriptLock.
        """
        corr_id = f"DIAG-CORR-{secrets.token_hex(8)}"
        nonce = f"DIAG-{secrets.token_hex(16)}"
        challenge = f"CHG-{secrets.token_hex(16)}"
        checked_at = now_iso()
        started = time.monotonic()

        clean_actor_id = str(actor_user_id or "").strip()
        clean_actor_role = str(actor_role or "").strip().upper()

        if (
            not self.is_configured()
            or not self._is_strict_diagnostic_webapp_url(SALES_APPS_SCRIPT_WEBAPP_URL)
        ):
            elapsed_ms = int((time.monotonic() - started) * 1000)
            payload = self._build_diagnostic_response_payload(
                status_val="DIAGNOSTIC_FAILED",
                correlation_id=corr_id,
                transport_http_status=None,
                apps_script_app_status=None,
                bridge_configured=False,
                apps_script_reachable=False,
                request_hmac_verified=False,
                response_hmac_verified=False,
                response_authenticated=False,
                challenge_matched=False,
                replay_cache_status="SKIPPED",
                temporary_cache_mutation=False,
                round_trip_ms=elapsed_ms,
                checked_at=checked_at,
                error_code="BRIDGE_NOT_CONFIGURED",
                message="Apps Script bridge is not configured for live HMAC diagnostics.",
            )
            logger.warning(
                "bridge_diagnostic_ping outcome=FAIL corr=%s actor=%s error_code=BRIDGE_NOT_CONFIGURED http_status=503 round_trip_ms=%d",
                corr_id,
                clean_actor_id,
                elapsed_ms,
            )
            return 503, payload

        diag_payload = {
            "challenge": challenge,
            "diagnostic_mode": self.DIAGNOSTIC_MODE,
        }
        payload_hash = compute_deterministic_payload_hash(
            action=self.DIAGNOSTIC_ACTION,
            target_tab=self.DIAGNOSTIC_TARGET_TAB,
            actor_user_id=clean_actor_id,
            actor_role=clean_actor_role,
            payload=diag_payload,
        )

        envelope = {
            "action": self.DIAGNOSTIC_ACTION,
            "target_tab": self.DIAGNOSTIC_TARGET_TAB,
            "nonce": nonce,
            "correlation_id": corr_id,
            "transaction_id": self.DIAGNOSTIC_TRANSACTION_ID,
            "attempt_number": 1,
            "payload_hash": payload_hash,
            "actor_user_id": clean_actor_id,
            "actor_role": clean_actor_role,
            "timestamp": now_iso(),
            "payload": diag_payload,
        }
        canonical_body = json.dumps(
            envelope,
            separators=(",", ":"),
            sort_keys=True,
            ensure_ascii=True,
            default=str,
        )
        signature = self.sign_envelope(canonical_body, SALES_APPS_SCRIPT_SHARED_SECRET)

        wire_envelope = dict(envelope)
        wire_envelope["contract_version"] = self.DIAGNOSTIC_CONTRACT_VERSION
        wire_envelope["signature_alg"] = self.DIAGNOSTIC_SIGNATURE_ALG
        wire_envelope["signature"] = signature
        wire_envelope["canonical_envelope"] = canonical_body
        wire_body = json.dumps(
            wire_envelope,
            separators=(",", ":"),
            sort_keys=True,
            ensure_ascii=True,
            default=str,
        )

        req = urllib.request.Request(
            SALES_APPS_SCRIPT_WEBAPP_URL,
            data=wire_body.encode("utf-8"),
            method="POST",
            headers={
                "Content-Type": "application/json",
                "Accept": "application/json",
                "User-Agent": "KawadSwadERP-BridgeDiagnostic/2.0",
            },
        )
        timeout_sec = min(int(SALES_APPS_SCRIPT_TIMEOUT_SECONDS or self.DIAGNOSTIC_MAX_TIMEOUT_SECONDS), self.DIAGNOSTIC_MAX_TIMEOUT_SECONDS)
        opener = urllib.request.build_opener(_AppsScriptEchoRedirectHandler())

        transport_http_status: Optional[int] = None
        try:
            with opener.open(req, timeout=timeout_sec) as resp:
                transport_http_status = int(getattr(resp, "status", None) or resp.getcode() or 200)
                raw_text = resp.read().decode("utf-8", errors="replace").strip()
            elapsed_ms = int((time.monotonic() - started) * 1000)
            if not raw_text:
                raise ValueError("Empty diagnostic response body.")
            parsed = json.loads(raw_text)
            if not isinstance(parsed, dict):
                raise TypeError("Diagnostic response must be a JSON object.")
            http_status, result_payload = self._verify_and_map_diagnostic_response(
                parsed,
                expected_corr_id=corr_id,
                expected_nonce=nonce,
                expected_challenge=challenge,
                secret=SALES_APPS_SCRIPT_SHARED_SECRET,
                transport_http_status=transport_http_status,
                round_trip_ms=elapsed_ms,
                checked_at=checked_at,
            )
        except (TimeoutError, socket.timeout):
            elapsed_ms = int((time.monotonic() - started) * 1000)
            http_status = 504
            result_payload = self._build_diagnostic_response_payload(
                status_val="DIAGNOSTIC_FAILED",
                correlation_id=corr_id,
                transport_http_status=None,
                apps_script_app_status=None,
                bridge_configured=True,
                apps_script_reachable=False,
                request_hmac_verified=False,
                response_hmac_verified=False,
                response_authenticated=False,
                challenge_matched=False,
                replay_cache_status="UNKNOWN",
                temporary_cache_mutation=False,
                round_trip_ms=elapsed_ms,
                checked_at=checked_at,
                error_code="BRIDGE_TIMEOUT",
                message="Apps Script diagnostic ping timed out; request was not retried.",
            )
        except urllib.error.HTTPError as http_err:
            elapsed_ms = int((time.monotonic() - started) * 1000)
            http_status = 502
            result_payload = self._build_diagnostic_response_payload(
                status_val="DIAGNOSTIC_FAILED",
                correlation_id=corr_id,
                transport_http_status=int(getattr(http_err, "code", 0) or 0) or None,
                apps_script_app_status=None,
                bridge_configured=True,
                apps_script_reachable=False,
                request_hmac_verified=False,
                response_hmac_verified=False,
                response_authenticated=False,
                challenge_matched=False,
                replay_cache_status="SKIPPED",
                temporary_cache_mutation=False,
                round_trip_ms=elapsed_ms,
                checked_at=checked_at,
                error_code="BRIDGE_MALFORMED_RESPONSE",
                message="Apps Script bridge returned a disallowed redirect or unexpected HTTP transport error.",
            )
        except urllib.error.URLError as url_err:
            elapsed_ms = int((time.monotonic() - started) * 1000)
            if isinstance(getattr(url_err, "reason", None), (TimeoutError, socket.timeout)):
                http_status = 504
                err_code = "BRIDGE_TIMEOUT"
                msg = "Apps Script diagnostic ping timed out; request was not retried."
                replay_st = "UNKNOWN"
            else:
                http_status = 503
                err_code = "BRIDGE_UNREACHABLE"
                msg = "Could not reach the configured Apps Script bridge endpoint."
                replay_st = "SKIPPED"
            result_payload = self._build_diagnostic_response_payload(
                status_val="DIAGNOSTIC_FAILED",
                correlation_id=corr_id,
                transport_http_status=None,
                apps_script_app_status=None,
                bridge_configured=True,
                apps_script_reachable=False,
                request_hmac_verified=False,
                response_hmac_verified=False,
                response_authenticated=False,
                challenge_matched=False,
                replay_cache_status=replay_st,
                temporary_cache_mutation=False,
                round_trip_ms=elapsed_ms,
                checked_at=checked_at,
                error_code=err_code,
                message=msg,
            )
        except (ValueError, TypeError):
            elapsed_ms = int((time.monotonic() - started) * 1000)
            http_status = 502
            result_payload = self._build_diagnostic_response_payload(
                status_val="DIAGNOSTIC_FAILED",
                correlation_id=corr_id,
                transport_http_status=transport_http_status,
                apps_script_app_status=None,
                bridge_configured=True,
                apps_script_reachable=True,
                request_hmac_verified=False,
                response_hmac_verified=False,
                response_authenticated=False,
                challenge_matched=False,
                replay_cache_status="UNVERIFIED",
                temporary_cache_mutation=False,
                round_trip_ms=elapsed_ms,
                checked_at=checked_at,
                error_code="BRIDGE_MALFORMED_RESPONSE",
                message="Apps Script bridge returned a non-JSON or malformed response body.",
            )

        log_fn = logger.info if http_status == 200 else logger.warning
        log_fn(
            "bridge_diagnostic_ping outcome=%s corr=%s actor=%s error_code=%s client_http=%s transport_http=%s "
            "req_hmac=%s resp_hmac=%s authenticated=%s challenge_matched=%s round_trip_ms=%d",
            result_payload["status"],
            corr_id,
            clean_actor_id,
            result_payload["error_code"],
            http_status,
            result_payload["apps_script_transport_http_status"],
            result_payload["request_hmac_verified"],
            result_payload["response_hmac_verified"],
            result_payload["response_authenticated"],
            result_payload["challenge_matched"],
            result_payload["round_trip_ms"],
        )
        return http_status, result_payload


class _ReadBackFailure(RuntimeError):
    """Internal fail-closed signal when Sheets read-back does not confirm the committed write."""


class _PartialSideEffectFailure(RuntimeError):
    """Internal signal when Sheets read-back detects duplicate primary rows or partial/inconsistent child writes."""


class _SheetsAllocationLookupError(RuntimeError):
    """TX-FINAL-02: Fail-closed signal when authoritative IdAllocations lookup fails or returns malformed data."""


apps_script_bridge = AppsScriptBridge()
