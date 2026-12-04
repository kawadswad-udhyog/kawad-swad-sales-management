/**
 * KAWAD SWAD ERP - SIGNED WEB APP BRIDGE (WebAppBridge.gs)
 * Matches backend/app/apps_script_bridge.py & backend/app/action_registry.py (Phase 1.8+ / KS-RELEASE-02)
 *
 * Security Guarantees (W1–W6):
 *  - Mandatory HMAC-SHA256 + contract_version="2.0" + +/-300s skew check via ksVerifySignedBridgeEnvelope_.
 *  - W1: Uninterrupted ScriptLock ownership, strict lock-preserving ksLogAuditStrictLocked_ (no silent swallow),
 *        and attributable ExceptionRegister quarantine (RECOVERY_REQUIRED, HTTP 409) on post-mutation failure.
 *  - W2: Full nonce idempotency bound to (nonce, target_tab, action, actor_user_id, payload_hash).
 *  - W3: Strict 1:1 action -> canonical target_tab binding, immutable governance/control/scratch tab blocking,
 *        and privilege-sensitive role enforcement (AUDITOR blocked from all writes; SystemConfig blocked).
 *  - W4: Authoritative actor verification against Google Sheets Users tab (existence, active flag, role match).
 *  - W5: Full-row authoritative read-back verification after flush with audited failure quarantine.
 *  - W6: Monotonic 7-digit ALLOC-0000001 numbering ignoring legacy 13-digit epoch timestamps.
 */

const KS_BRIDGE_PROTECTED_GOVERNANCE_TABS = Object.freeze({
  AuditLog: true,
  IdAllocations: true,
  ExceptionRegister: true
});

const KS_BRIDGE_PROTECTED_CONTROL_TABS = Object.freeze({
  SystemConfig: true,
  BackupRegister: true,
  DBV5_FIELD_DICTIONARY_3074: true,
  START_HERE: true
});

const KS_BRIDGE_FORBIDDEN_SCRATCH_RE = /^(?:KS_P1_|KS_P2_|KS_P3_|DBV5_|DB_)/i;

const KS_BRIDGE_AUTH_USERS_ALLOWED_ACTIONS = Object.freeze({
  REVOKE_USER_SESSIONS: true,
  CHANGE_PASSWORD: true,
  RESET_PASSWORD: true
});

const KS_BRIDGE_ROLE_ALIASES = Object.freeze({
  OWNER_ADMIN: 'OWNER_ADMIN',
  OWNER: 'OWNER_ADMIN',
  ADMIN: 'OWNER_ADMIN',
  PA: 'PA',
  PERSONAL_ASSISTANT: 'PA',
  MANAGER: 'PA',
  OPERATIONS_MANAGER: 'PA',
  ACCOUNTS: 'ACCOUNTS',
  ACCOUNTANT: 'ACCOUNTS',
  FINANCE: 'ACCOUNTS',
  PROCUREMENT: 'PROCUREMENT',
  PURCHASE: 'PROCUREMENT',
  STORE: 'STORE',
  STOREKEEPER: 'STORE',
  WAREHOUSE: 'STORE',
  DISPATCH: 'STORE',
  PRODUCTION: 'PRODUCTION',
  FACTORY_WORKER: 'PRODUCTION',
  PRODUCTION_WORKER: 'PRODUCTION',
  WORKER: 'PRODUCTION',
  OPERATOR: 'PRODUCTION',
  LABOUR_SUPERVISOR: 'PRODUCTION',
  SUPERVISOR: 'PRODUCTION',
  QUALITY: 'QUALITY',
  QC: 'QUALITY',
  PACKAGING: 'PACKAGING',
  PACKING: 'PACKAGING',
  SALES: 'SALES',
  FIELD_SALESMAN: 'FIELD_SALESMAN',
  SALESMAN: 'FIELD_SALESMAN',
  HR: 'HR',
  AUDITOR: 'AUDITOR'
});

// Retired legacy Apps Script-only aliases (no backend action_registry.py entry) -> fail-closed 403
const KS_BRIDGE_RETIRED_LEGACY_ACTIONS = Object.freeze({
  CREATE_PRODUCTION_ORDER: 'CREATE_PRODUCTION_BATCH',
  QUALITY_CHECK_DECISION: 'CREATE_QUALITY_CHECK',
  RECORD_CUSTOMER_PAYMENT: 'RECORD_SALE_PAYMENT',
  RECORD_MATERIAL_CONSUMPTION: 'ISSUE_RAW_MATERIALS',
  RECORD_PRODUCTION_OUTPUT: 'CREATE_PRODUCTION_BATCH'
});

// Tabs with unapproved / pending Owner schema mapping (fail-closed 409 until Owner sign-off)
const KS_BRIDGE_PENDING_OWNER_MAPPING_TABS = Object.freeze({
  AssetsMaintenance: true,
  ComplianceRecords: true
});

// Strict 1:1 canonical action -> target_tab binding matching backend/app/action_registry.py (exact 128 actions)
const KS_BRIDGE_ACTION_TARGET_TAB_MAP = Object.freeze({
  ACCEPT_VAN_LOADING_PASS: 'VanLoadingPasses',
  ADJUST_FINISHED_GOODS_STOCK: 'ProductionStockLedger',
  ADJUST_RAW_MATERIAL_STOCK: 'RawMaterialLedger',
  APPLY_SUPPLIER_ADVANCE: 'SupplierPayments',
  APPROVE_AND_EXECUTE_REQUEST: 'ApprovalRequests',
  APPROVE_PACKAGING_DISCREPANCY: 'PackagingBatches',
  APPROVE_PAYROLL: 'PayrollRuns',
  APPROVE_PRODUCTION_BATCH: 'ProductionBatches',
  APPROVE_RECIPE_VERSION: 'Recipes',
  APPROVE_SALARY_INCENTIVE: 'SalaryIncentives',
  ASSIGN_TASK: 'WorkAssignments',
  BOOTSTRAP_FIRST_OWNER: 'Users',
  BULK_LABOUR_ATTENDANCE: 'LabourAttendance',
  CALCULATE_PAYROLL: 'PayrollRuns',
  CANCEL_APPROVAL_REQUEST: 'ApprovalRequests',
  CANCEL_PURCHASE_ORDER: 'PurchaseOrders',
  CANCEL_SALE: 'Sales',
  CANCEL_VAN_LOADING_PASS: 'VanLoadingPasses',
  CHANGE_PASSWORD: 'AuthUsers',
  CHECK_IN_ATTENDANCE: 'EmployeeAttendance',
  CHECK_OUT_ATTENDANCE: 'EmployeeAttendance',
  CLOSE_ACCOUNTING_PERIOD: 'AccountingPeriods',
  CLOSE_COMPLAINT: 'ComplaintsRecalls',
  CONFIRM_SALES_ORDER: 'Sales',
  CONSUME_CREDIT_APPROVAL: 'ApprovalRequests',
  CORRECT_WORKER_ATTENDANCE: 'WorkerAttendance',
  CREATE_APPROVAL_REQUEST: 'ApprovalRequests',
  CREATE_COMPLAINT_OR_RECALL: 'ComplaintsRecalls',
  CREATE_CUSTOMER: 'Customers',
  CREATE_CUSTOMER_RETURN: 'CustomerReturns',
  CREATE_CUSTOM_ROLE: 'CustomRoles',
  CREATE_GOODS_RECEIPT: 'GoodsReceipts',
  CREATE_LABOUR: 'LabourMaster',
  CREATE_LEGACY_SALES_ORDER: 'Sales',
  CREATE_MILESTONE: 'FreelancerMilestones',
  CREATE_PRODUCT: 'Products',
  CREATE_PRODUCTION_BATCH: 'ProductionBatches',
  CREATE_PRODUCT_LOT: 'ProductLots',
  CREATE_PROJECT: 'FreelancerProjects',
  CREATE_PURCHASE_ORDER: 'PurchaseOrders',
  CREATE_QUALITY_CHECK: 'QualityChecks',
  CREATE_RAW_MATERIAL_MASTER: 'RawMaterials',
  CREATE_RECIPE: 'Recipes',
  CREATE_SALARY_INCENTIVE: 'SalaryIncentives',
  CREATE_SALE: 'Sales',
  CREATE_SALES_INVOICE: 'Sales',
  CREATE_SALES_ORDER: 'SalesOrders',
  CREATE_SUPPLIER: 'Suppliers',
  CREATE_SUPPLIER_RETURN: 'SupplierReturns',
  CREATE_USER: 'Users',
  CREATE_VAN_LOADING_PASS: 'VanLoadingPasses',
  CREATE_WORKER: 'Workers',
  CREATE_WORK_ENTRY: 'LabourWorkEntries',
  DEACTIVATE_USER: 'Users',
  DELETE_CUSTOM_ROLE: 'CustomRoles',
  DISBURSE_APPROVED_ADVANCE: 'EmployeeAdvances',
  ISSUE_RAW_MATERIALS: 'RawMaterialLedger',
  LOG_SHOP_VISIT: 'ShopVisits',
  MARK_SALE_COMPLETE: 'Sales',
  PAY_GIG_WORK_ENTRY: 'LabourWorkEntries',
  PAY_SALARY_INCENTIVE: 'SalaryIncentives',
  POST_JOURNAL_VOUCHER: 'JournalHeaders',
  PRODUCTION_STOCK_DISPATCH: 'ProductionDispatches',
  REACTIVATE_USER: 'Users',
  RECEIVE_GOODS: 'GoodsReceipts',
  RECEIVE_RAW_MATERIAL: 'RawMaterialLedger',
  RECONCILE_DISPATCH: 'ProductionDispatches',
  RECONCILE_FACTORY_STOCK: 'ProductionStockLedger',
  RECONCILE_PACKAGING_BATCH: 'PackagingBatches',
  RECONCILE_ROLE_ALIAS: 'Users',
  RECONCILE_SALESMAN_STOCK: 'SalesmanStockLedger',
  RECONCILE_WAREHOUSE_STOCK: 'SalesmanStockLedger',
  RECORD_ASSET_MAINTENANCE: 'AssetsMaintenance',
  RECORD_BULK_WORKER_ATTENDANCE: 'WorkerAttendance',
  RECORD_COMPLIANCE_ITEM: 'ComplianceRecords',
  RECORD_DISTRIBUTION_DISPATCH: 'ProductionDispatches',
  RECORD_MARKETPLACE_SETTLEMENT: 'MarketplaceSettlements',
  RECORD_MILLING_BATCH: 'MillingBatches',
  RECORD_PACKAGING_BATCH: 'PackagingBatches',
  RECORD_PACKAGING_PENDING_REVIEW: 'PackagingBatches',
  RECORD_SALE_PAYMENT: 'Payments',
  RECORD_STOCK_MOVEMENT: 'SalesmanStockLedger',
  RECORD_SUPPLIER_BILL: 'SupplierBills',
  RECORD_SUPPLIER_PAYMENT: 'SupplierPayments',
  RECORD_WORKER_ATTENDANCE: 'WorkerAttendance',
  RECORD_WORKFORCE_PAYMENT: 'WorkforcePayments',
  RECOVER_MILLING_BATCH: 'RawMaterialLedger',
  RECOVER_PACKAGING: 'PackagingBatches',
  RECOVER_RAW_MATERIALS_STATUS: 'ProductionBatches',
  REJECT_APPROVAL_REQUEST: 'ApprovalRequests',
  REJECT_PRODUCTION_BATCH: 'ProductionBatches',
  RELEASE_CREDIT_APPROVAL: 'ApprovalRequests',
  REMOVE_DUPLICATE_ATTENDANCE: 'WorkerAttendance',
  REPORT_VAN_LOADING_DISCREPANCY: 'VanLoadingPasses',
  REQUEST_STOCK_ADJUSTMENT: 'StockDiscrepancies',
  RESERVE_CREDIT_APPROVAL: 'ApprovalRequests',
  RESET_PASSWORD: 'AuthUsers',
  RESOLVE_LEGACY_BATCH_COST: 'ProductionBatches',
  RESUME_SALE: 'Sales',
  REVERSE_JOURNAL_VOUCHER: 'JournalHeaders',
  REVIEW_DAILY_CLOSING: 'DailyClosing',
  REVIEW_EXPENSE: 'Expenses',
  REVIEW_MILESTONE: 'FreelancerMilestones',
  REVIEW_STOCK_DISCREPANCY: 'StockDiscrepancies',
  REVIEW_TASK: 'WorkAssignments',
  REVOKE_TOKEN: 'RevokedTokens',
  REVOKE_USER_SESSIONS: 'AuthUsers',
  SUBMIT_DAILY_CLOSING: 'DailyClosing',
  SUBMIT_EXPENSE: 'Expenses',
  SUBMIT_GIG_WORK_ENTRY: 'LabourWorkEntries',
  SUBMIT_MILESTONE: 'FreelancerMilestones',
  SUBMIT_STOCK_DISCREPANCY: 'StockDiscrepancies',
  SUBMIT_TASK: 'WorkAssignments',
  UPDATE_CA_POLICY: 'Settings',
  UPDATE_CUSTOMER: 'Customers',
  UPDATE_CUSTOM_ROLE: 'CustomRoles',
  UPDATE_LABOUR: 'LabourMaster',
  UPDATE_LOT_STATUS: 'ProductLots',
  UPDATE_PAYROLL_ITEM: 'PayrollItems',
  UPDATE_PRODUCT: 'Products',
  UPDATE_RAW_MATERIAL_RATE: 'RawMaterials',
  UPDATE_SELF_PROFILE: 'Users',
  UPDATE_SUPPLIER: 'Suppliers',
  UPDATE_TASK: 'WorkAssignments',
  UPDATE_USER: 'Users',
  UPSERT_SALARY_STRUCTURE: 'SalaryStructures',
  VERIFY_GIG_WORK_ENTRY: 'LabourWorkEntries',
  VERIFY_RAW_MATERIAL_OPENING_STOCK: 'RawMaterialLedger'
});

// All 64 actions that require a permanent centrally allocated business ID (never nonce)
const KS_BRIDGE_ID_REQUIRED_ACTIONS = Object.freeze({
  ADJUST_FINISHED_GOODS_STOCK: { id_field: 'movement_id', prefix: 'MOV' },
  ADJUST_RAW_MATERIAL_STOCK: { id_field: 'raw_material_txn_id', prefix: 'RMT' },
  APPROVE_RECIPE_VERSION: { id_field: 'recipe_id', prefix: 'RCP' },
  ASSIGN_TASK: { id_field: 'task_id', prefix: 'TSK' },
  BOOTSTRAP_FIRST_OWNER: { id_field: 'user_id', prefix: 'USR' },
  CALCULATE_PAYROLL: { id_field: 'payroll_run_id', prefix: 'PAY' },
  CHECK_IN_ATTENDANCE: { id_field: 'attendance_id', prefix: 'EATT' },
  CREATE_APPROVAL_REQUEST: { id_field: 'request_id', prefix: 'APR' },
  CREATE_COMPLAINT_OR_RECALL: { id_field: 'complaint_id', prefix: 'CMP' },
  CREATE_CUSTOMER: { id_field: 'customer_id', prefix: 'CUST' },
  CREATE_CUSTOMER_RETURN: { id_field: 'return_id', prefix: 'CRET' },
  CREATE_CUSTOM_ROLE: { id_field: 'role_id', prefix: 'ROLE' },
  CREATE_GOODS_RECEIPT: { id_field: 'receipt_id', prefix: 'GRN' },
  CREATE_LABOUR: { id_field: 'labour_id', prefix: 'LAB' },
  CREATE_LEGACY_SALES_ORDER: { id_field: 'sale_id', prefix: 'INV' },
  CREATE_MILESTONE: { id_field: 'milestone_id', prefix: 'MLS' },
  CREATE_PRODUCT: { id_field: 'product_id', prefix: 'PRD' },
  CREATE_PRODUCTION_BATCH: { id_field: 'production_id', prefix: 'PB' },
  CREATE_PRODUCT_LOT: { id_field: 'lot_id', prefix: 'LOT' },
  CREATE_PROJECT: { id_field: 'project_id', prefix: 'PRJ' },
  CREATE_PURCHASE_ORDER: { id_field: 'po_id', prefix: 'PO' },
  CREATE_QUALITY_CHECK: { id_field: 'qc_id', prefix: 'QC' },
  CREATE_RAW_MATERIAL_MASTER: { id_field: 'raw_material_id', prefix: 'RM' },
  CREATE_RECIPE: { id_field: 'recipe_id', prefix: 'RCP' },
  CREATE_SALARY_INCENTIVE: { id_field: 'record_id', prefix: 'SINC' },
  CREATE_SALE: { id_field: 'sale_id', prefix: 'INV' },
  CREATE_SALES_INVOICE: { id_field: 'sale_id', prefix: 'INV' },
  CREATE_SALES_ORDER: { id_field: 'so_id', prefix: 'SO' },
  CREATE_SUPPLIER: { id_field: 'supplier_id', prefix: 'SUP' },
  CREATE_SUPPLIER_RETURN: { id_field: 'return_id', prefix: 'SRET' },
  CREATE_USER: { id_field: 'user_id', prefix: 'USR' },
  CREATE_VAN_LOADING_PASS: { id_field: 'pass_id', prefix: 'VLP' },
  CREATE_WORKER: { id_field: 'worker_id', prefix: 'WRK' },
  CREATE_WORK_ENTRY: { id_field: 'entry_id', prefix: 'LWE' },
  LOG_SHOP_VISIT: { id_field: 'visit_id', prefix: 'VST' },
  POST_JOURNAL_VOUCHER: { id_field: 'journal_id', prefix: 'JV' },
  PRODUCTION_STOCK_DISPATCH: { id_field: 'dispatch_id', prefix: 'DSP' },
  RECEIVE_GOODS: { id_field: 'receipt_id', prefix: 'GRN' },
  RECEIVE_RAW_MATERIAL: { id_field: 'raw_material_txn_id', prefix: 'RMT' },
  RECONCILE_FACTORY_STOCK: { id_field: 'movement_id', prefix: 'MOV' },
  RECONCILE_SALESMAN_STOCK: { id_field: 'stock_txn_id', prefix: 'STK' },
  RECONCILE_WAREHOUSE_STOCK: { id_field: 'stock_txn_id', prefix: 'STK' },
  RECORD_ASSET_MAINTENANCE: { id_field: 'maintenance_id', prefix: 'MNT' },
  RECORD_COMPLIANCE_ITEM: { id_field: 'compliance_id', prefix: 'CPL' },
  RECORD_DISTRIBUTION_DISPATCH: { id_field: 'dispatch_id', prefix: 'DSP' },
  RECORD_MARKETPLACE_SETTLEMENT: { id_field: 'settlement_id', prefix: 'MKS' },
  RECORD_MILLING_BATCH: { id_field: 'milling_batch_id', prefix: 'MILL' },
  RECORD_PACKAGING_BATCH: { id_field: 'packaging_id', prefix: 'PKB' },
  RECORD_PACKAGING_PENDING_REVIEW: { id_field: 'packaging_id', prefix: 'PKB' },
  RECORD_SALE_PAYMENT: { id_field: 'payment_id', prefix: 'RCPT' },
  RECORD_STOCK_MOVEMENT: { id_field: 'stock_txn_id', prefix: 'STK' },
  RECORD_SUPPLIER_BILL: { id_field: 'bill_id', prefix: 'SBIL' },
  RECORD_SUPPLIER_PAYMENT: { id_field: 'payment_id', prefix: 'SPAY' },
  RECORD_WORKER_ATTENDANCE: { id_field: 'attendance_id', prefix: 'ATT' },
  RECORD_WORKFORCE_PAYMENT: { id_field: 'payment_id', prefix: 'WPY' },
  RECOVER_MILLING_BATCH: { id_field: 'raw_material_txn_id', prefix: 'RMT' },
  REQUEST_STOCK_ADJUSTMENT: { id_field: 'discrepancy_id', prefix: 'DISC' },
  REVERSE_JOURNAL_VOUCHER: { id_field: 'journal_id', prefix: 'JV' },
  SUBMIT_DAILY_CLOSING: { id_field: 'closing_id', prefix: 'DCL' },
  SUBMIT_EXPENSE: { id_field: 'expense_id', prefix: 'EXP' },
  SUBMIT_GIG_WORK_ENTRY: { id_field: 'entry_id', prefix: 'LWE' },
  SUBMIT_STOCK_DISCREPANCY: { id_field: 'discrepancy_id', prefix: 'DISC' },
  UPSERT_SALARY_STRUCTURE: { id_field: 'structure_id', prefix: 'SSTR' },
  VERIFY_RAW_MATERIAL_OPENING_STOCK: { id_field: 'raw_material_txn_id', prefix: 'RMT' }
});

// Specialized multi-table, child-row, bulk, delete, or strict state-machine actions -> MUST run in BridgeDomainHandlers.js
const KS_BRIDGE_SPECIALIZED_ACTIONS = Object.freeze({
  ACCEPT_VAN_LOADING_PASS: true,
  APPLY_SUPPLIER_ADVANCE: true,
  APPROVE_AND_EXECUTE_REQUEST: true,
  APPROVE_PACKAGING_DISCREPANCY: true,
  APPROVE_PRODUCTION_BATCH: true,
  BULK_LABOUR_ATTENDANCE: true,
  CALCULATE_PAYROLL: true,
  CANCEL_SALE: true,
  CANCEL_VAN_LOADING_PASS: true,
  CLOSE_ACCOUNTING_PERIOD: true,
  CONFIRM_SALES_ORDER: true,
  CONSUME_CREDIT_APPROVAL: true,
  CREATE_COMPLAINT_OR_RECALL: true,
  CREATE_CUSTOMER_RETURN: true,
  CREATE_GOODS_RECEIPT: true,
  CREATE_LEGACY_SALES_ORDER: true,
  CREATE_PRODUCTION_BATCH: true,
  CREATE_PRODUCT_LOT: true,
  CREATE_PURCHASE_ORDER: true,
  CREATE_QUALITY_CHECK: true,
  CREATE_SALE: true,
  CREATE_SALES_INVOICE: true,
  CREATE_SALES_ORDER: true,
  CREATE_SUPPLIER_RETURN: true,
  CREATE_USER: true,
  CREATE_VAN_LOADING_PASS: true,
  DEACTIVATE_USER: true,
  DELETE_CUSTOM_ROLE: true,
  DISBURSE_APPROVED_ADVANCE: true,
  ISSUE_RAW_MATERIALS: true,
  PAY_GIG_WORK_ENTRY: true,
  POST_JOURNAL_VOUCHER: true,
  PRODUCTION_STOCK_DISPATCH: true,
  REACTIVATE_USER: true,
  RECEIVE_GOODS: true,
  RECEIVE_RAW_MATERIAL: true,
  RECONCILE_DISPATCH: true,
  RECONCILE_PACKAGING_BATCH: true,
  RECONCILE_ROLE_ALIAS: true,
  RECORD_BULK_WORKER_ATTENDANCE: true,
  RECORD_DISTRIBUTION_DISPATCH: true,
  RECORD_MILLING_BATCH: true,
  RECORD_PACKAGING_BATCH: true,
  RECORD_PACKAGING_PENDING_REVIEW: true,
  RECORD_SALE_PAYMENT: true,
  RECORD_STOCK_MOVEMENT: true,
  RECORD_SUPPLIER_PAYMENT: true,
  RECORD_WORKFORCE_PAYMENT: true,
  RECOVER_MILLING_BATCH: true,
  RECOVER_PACKAGING: true,
  RECOVER_RAW_MATERIALS_STATUS: true,
  REJECT_APPROVAL_REQUEST: true,
  REJECT_PRODUCTION_BATCH: true,
  RELEASE_CREDIT_APPROVAL: true,
  REMOVE_DUPLICATE_ATTENDANCE: true,
  REPORT_VAN_LOADING_DISCREPANCY: true,
  REQUEST_STOCK_ADJUSTMENT: true,
  RESERVE_CREDIT_APPROVAL: true,
  RESOLVE_LEGACY_BATCH_COST: true,
  RESUME_SALE: true,
  REVERSE_JOURNAL_VOUCHER: true,
  REVIEW_STOCK_DISCREPANCY: true,
  SUBMIT_DAILY_CLOSING: true,
  UPDATE_LOT_STATUS: true,
  UPDATE_PAYROLL_ITEM: true,
  UPDATE_USER: true,
  UPSERT_SALARY_STRUCTURE: true,
  VERIFY_GIG_WORK_ENTRY: true,
  VERIFY_RAW_MATERIAL_OPENING_STOCK: true
});

// Explicitly allowlisted simple single-row actions permitted to use ksWriteCanonicalRowByHeaders_
const KS_BRIDGE_APPROVED_GENERIC_SINGLE_ROW_ACTIONS = Object.freeze({
  ADJUST_FINISHED_GOODS_STOCK: 'movement_id',
  ADJUST_RAW_MATERIAL_STOCK: 'raw_material_txn_id',
  APPROVE_PAYROLL: 'payroll_run_id',
  APPROVE_RECIPE_VERSION: 'recipe_id',
  APPROVE_SALARY_INCENTIVE: 'record_id',
  ASSIGN_TASK: 'task_id',
  CANCEL_APPROVAL_REQUEST: 'request_id',
  CANCEL_PURCHASE_ORDER: 'po_id',
  CHANGE_PASSWORD: 'user_id',
  CHECK_IN_ATTENDANCE: 'attendance_id',
  CHECK_OUT_ATTENDANCE: 'attendance_id',
  CLOSE_COMPLAINT: 'complaint_id',
  CORRECT_WORKER_ATTENDANCE: 'attendance_id',
  CREATE_APPROVAL_REQUEST: 'request_id',
  CREATE_CUSTOMER: 'customer_id',
  CREATE_CUSTOM_ROLE: 'role_id',
  CREATE_LABOUR: 'labour_id',
  CREATE_MILESTONE: 'milestone_id',
  CREATE_PRODUCT: 'product_id',
  CREATE_PROJECT: 'project_id',
  CREATE_RAW_MATERIAL_MASTER: 'raw_material_id',
  CREATE_RECIPE: 'recipe_id',
  CREATE_SALARY_INCENTIVE: 'record_id',
  CREATE_SUPPLIER: 'supplier_id',
  CREATE_WORKER: 'worker_id',
  CREATE_WORK_ENTRY: 'entry_id',
  LOG_SHOP_VISIT: 'visit_id',
  MARK_SALE_COMPLETE: 'sale_id',
  PAY_SALARY_INCENTIVE: 'record_id',
  RECONCILE_FACTORY_STOCK: 'movement_id',
  RECONCILE_SALESMAN_STOCK: 'stock_txn_id',
  RECONCILE_WAREHOUSE_STOCK: 'stock_txn_id',
  RECORD_MARKETPLACE_SETTLEMENT: 'settlement_id',
  RECORD_SUPPLIER_BILL: 'bill_id',
  RECORD_WORKER_ATTENDANCE: 'attendance_id',
  RESET_PASSWORD: 'user_id',
  REVIEW_DAILY_CLOSING: 'closing_id',
  REVIEW_EXPENSE: 'expense_id',
  REVIEW_MILESTONE: 'milestone_id',
  REVIEW_TASK: 'task_id',
  REVOKE_TOKEN: 'jti',
  REVOKE_USER_SESSIONS: 'user_id',
  SUBMIT_EXPENSE: 'expense_id',
  SUBMIT_GIG_WORK_ENTRY: 'entry_id',
  SUBMIT_MILESTONE: 'milestone_id',
  SUBMIT_STOCK_DISCREPANCY: 'discrepancy_id',
  SUBMIT_TASK: 'task_id',
  UPDATE_CA_POLICY: 'setting_key',
  UPDATE_CUSTOMER: 'customer_id',
  UPDATE_CUSTOM_ROLE: 'role_id',
  UPDATE_LABOUR: 'labour_id',
  UPDATE_PRODUCT: 'product_id',
  UPDATE_RAW_MATERIAL_RATE: 'raw_material_id',
  UPDATE_SELF_PROFILE: 'user_id',
  UPDATE_SUPPLIER: 'supplier_id',
  UPDATE_TASK: 'task_id'
});

// Explicit allowlist of single-row actions permitted to update an existing primary-key row.
// All create/append actions NOT listed here fail closed with DUPLICATE_PRIMARY_KEY_OVERWRITE_FORBIDDEN
// instead of silently overwriting an existing row!
const KS_BRIDGE_GENERIC_UPDATE_ALLOWED_ACTIONS = Object.freeze({
  APPROVE_PAYROLL: true,
  APPROVE_RECIPE_VERSION: true,
  APPROVE_SALARY_INCENTIVE: true,
  CANCEL_APPROVAL_REQUEST: true,
  CANCEL_PURCHASE_ORDER: true,
  CHANGE_PASSWORD: true,
  CHECK_OUT_ATTENDANCE: true,
  CLOSE_COMPLAINT: true,
  CORRECT_WORKER_ATTENDANCE: true,
  MARK_SALE_COMPLETE: true,
  PAY_SALARY_INCENTIVE: true,
  RESET_PASSWORD: true,
  REVIEW_DAILY_CLOSING: true,
  REVIEW_EXPENSE: true,
  REVIEW_MILESTONE: true,
  REVIEW_TASK: true,
  REVOKE_USER_SESSIONS: true,
  SUBMIT_MILESTONE: true,
  SUBMIT_TASK: true,
  UPDATE_CA_POLICY: true,
  UPDATE_CUSTOMER: true,
  UPDATE_CUSTOM_ROLE: true,
  UPDATE_LABOUR: true,
  UPDATE_PRODUCT: true,
  UPDATE_RAW_MATERIAL_RATE: true,
  UPDATE_SELF_PROFILE: true,
  UPDATE_SUPPLIER: true,
  UPDATE_TASK: true
});

// Privilege-sensitive table role gates enforced inside Apps Script (defense-in-depth W3)
const KS_BRIDGE_RESTRICTED_TAB_ROLES = Object.freeze({
  CustomRoles: ['OWNER_ADMIN'],
  Settings: ['OWNER_ADMIN'],
  SalaryStructures: ['OWNER_ADMIN'],
  AccountingPeriods: ['OWNER_ADMIN', 'ACCOUNTS'],
  FinancialPeriods: ['OWNER_ADMIN', 'ACCOUNTS'],
  PayrollRuns: ['OWNER_ADMIN', 'ACCOUNTS', 'PA', 'HR'],
  PayrollItems: ['OWNER_ADMIN', 'ACCOUNTS', 'PA', 'HR']
});

// Action-level defense-in-depth RBAC gates for high-privilege governance & financial actions
const KS_BRIDGE_ACTION_ALLOWED_ROLES = Object.freeze({
  APPROVE_AND_EXECUTE_REQUEST: ['OWNER_ADMIN'],
  REJECT_APPROVAL_REQUEST: ['OWNER_ADMIN'],
  APPROVE_PRODUCTION_BATCH: ['OWNER_ADMIN'],
  REJECT_PRODUCTION_BATCH: ['OWNER_ADMIN'],
  APPROVE_RECIPE_VERSION: ['OWNER_ADMIN'],
  APPROVE_PACKAGING_DISCREPANCY: ['OWNER_ADMIN'],
  RESOLVE_LEGACY_BATCH_COST: ['OWNER_ADMIN'],
  POST_JOURNAL_VOUCHER: ['OWNER_ADMIN', 'ACCOUNTS'],
  REVERSE_JOURNAL_VOUCHER: ['OWNER_ADMIN', 'ACCOUNTS'],
  CLOSE_ACCOUNTING_PERIOD: ['OWNER_ADMIN', 'ACCOUNTS'],
  DISBURSE_APPROVED_ADVANCE: ['OWNER_ADMIN', 'ACCOUNTS'],
  PAY_GIG_WORK_ENTRY: ['OWNER_ADMIN'],
  APPROVE_SALARY_INCENTIVE: ['OWNER_ADMIN'],
  PAY_SALARY_INCENTIVE: ['OWNER_ADMIN', 'ACCOUNTS'],
  APPROVE_PAYROLL: ['OWNER_ADMIN']
});

const KS_BRIDGE_ALLOWED_TARGET_TABS = Object.freeze({
  // Canonical target_tab allowlist matching backend/app/action_registry.py (55 tabs)
  AccountingPeriods: true,
  ApprovalRequests: true,
  AssetsMaintenance: true,
  AuthUsers: true,
  ComplaintsRecalls: true,
  ComplianceRecords: true,
  CustomRoles: true,
  CustomerReturns: true,
  Customers: true,
  DailyClosing: true,
  EmployeeAdvances: true,
  EmployeeAttendance: true,
  Expenses: true,
  FreelancerMilestones: true,
  FreelancerProjects: true,
  GoodsReceipts: true,
  JournalHeaders: true,
  LabourAttendance: true,
  LabourMaster: true,
  LabourWorkEntries: true,
  MarketplaceSettlements: true,
  MillingBatches: true,
  PackagingBatches: true,
  Payments: true,
  PayrollItems: true,
  PayrollRuns: true,
  ProductLots: true,
  ProductionBatches: true,
  ProductionDispatches: true,
  ProductionStockLedger: true,
  Products: true,
  PurchaseOrders: true,
  QualityChecks: true,
  RawMaterialLedger: true,
  RawMaterials: true,
  Recipes: true,
  RevokedTokens: true,
  SalaryIncentives: true,
  SalaryStructures: true,
  Sales: true,
  SalesOrders: true,
  SalesmanStockLedger: true,
  Settings: true,
  ShopVisits: true,
  StockDiscrepancies: true,
  SupplierBills: true,
  SupplierPayments: true,
  SupplierReturns: true,
  Suppliers: true,
  Users: true,
  VanLoadingPasses: true,
  WorkAssignments: true,
  WorkerAttendance: true,
  Workers: true,
  WorkforcePayments: true
  // Proposed Blueprint v2.0 tables (CustomerPaymentAllocations, CustomerPayments, ProductionOrders,
  // MaterialConsumption, ProductionOutputs, PackagingOutputs, JournalEntries, etc.) are intentionally
  // excluded from the FastAPI bridge allowlist until Owner schema authority maps and approves them.
});

function ksCanonicalizeBridgeRole_(rawRole) {
  const norm = String(rawRole || '').trim().toUpperCase();
  if (!norm) return '';
  if (Object.prototype.hasOwnProperty.call(KS_BRIDGE_ROLE_ALIASES, norm)) {
    return KS_BRIDGE_ROLE_ALIASES[norm];
  }
  return norm;
}

/**
 * Fail-closed target-table allowlist, action->tab binding, governance/control/scratch guard,
 * and privilege-sensitive role authorization (Stage 5 W3).
 */
function ksValidateBridgeTargetTab_(action, targetTab, actorRole, actorUserId, payload) {
  if (Object.prototype.hasOwnProperty.call(KS_BRIDGE_PROTECTED_GOVERNANCE_TABS, targetTab)) {
    return {
      ok: false,
      error_code: 'GOVERNANCE_TAB_WRITE_FORBIDDEN',
      http_status: 403,
      message: 'Direct bridge mutation of immutable governance tab "' + targetTab + '" is forbidden.'
    };
  }
  if (Object.prototype.hasOwnProperty.call(KS_BRIDGE_PROTECTED_CONTROL_TABS, targetTab)) {
    return {
      ok: false,
      error_code: 'CONTROL_TABLE_WRITE_FORBIDDEN',
      http_status: 403,
      message: 'Direct generic bridge mutation of protected control table "' + targetTab + '" is forbidden.'
    };
  }
  if (KS_BRIDGE_FORBIDDEN_SCRATCH_RE.test(targetTab)) {
    return {
      ok: false,
      error_code: 'SCRATCH_TAB_FORBIDDEN',
      http_status: 403,
      message: 'Legacy scratch tab "' + targetTab + '" is forbidden (POL-003).'
    };
  }
  if (
    targetTab === 'AuthUsers' &&
    !Object.prototype.hasOwnProperty.call(KS_BRIDGE_AUTH_USERS_ALLOWED_ACTIONS, action)
  ) {
    return {
      ok: false,
      error_code: 'AUTH_USERS_ACTION_FORBIDDEN',
      http_status: 403,
      message: 'Action "' + action + '" is not authorized to mutate AuthUsers.'
    };
  }
  if (Object.prototype.hasOwnProperty.call(KS_BRIDGE_RETIRED_LEGACY_ACTIONS, action)) {
    return {
      ok: false,
      error_code: 'ACTION_RETIRED_USE_CANONICAL',
      http_status: 403,
      message: 'Legacy action "' + action + '" has been retired; use canonical governed action "' + KS_BRIDGE_RETIRED_LEGACY_ACTIONS[action] + '".'
    };
  }
  if (Object.prototype.hasOwnProperty.call(KS_BRIDGE_PENDING_OWNER_MAPPING_TABS, targetTab)) {
    return {
      ok: false,
      error_code: 'PENDING_OWNER_MAPPING_BLOCKED',
      http_status: 409,
      message: 'Target tab "' + targetTab + '" is blocked pending signed Owner schema mapping (fail-closed).'
    };
  }
  if (!Object.prototype.hasOwnProperty.call(KS_BRIDGE_ALLOWED_TARGET_TABS, targetTab)) {
    return {
      ok: false,
      error_code: 'UNAPPROVED_TARGET_TAB',
      http_status: 403,
      message: 'Target tab "' + targetTab + '" is not in the approved canonical bridge allowlist.'
    };
  }

  // Enforce strict registered action -> target_tab binding (exact 128 canonical actions)
  if (!Object.prototype.hasOwnProperty.call(KS_BRIDGE_ACTION_TARGET_TAB_MAP, action)) {
    return {
      ok: false,
      error_code: 'UNREGISTERED_BRIDGE_ACTION',
      http_status: 403,
      message: 'Action "' + action + '" is not registered in the governed bridge action allowlist.'
    };
  }
  const boundTabs = KS_BRIDGE_ACTION_TARGET_TAB_MAP[action];
  const allowedList = Array.isArray(boundTabs) ? boundTabs : [boundTabs];
  if (allowedList.indexOf(targetTab) === -1) {
    return {
      ok: false,
      error_code: 'ACTION_TARGET_TAB_MISMATCH',
      http_status: 403,
      message: 'Action "' + action + '" is bound to [' + allowedList.join(', ') + '] and cannot target "' + targetTab + '".'
    };
  }

  // Enforce canonical role restrictions (AUDITOR read-only + privilege-sensitive tables/actions)
  const canonicalRole = ksCanonicalizeBridgeRole_(actorRole);
  if (canonicalRole === 'AUDITOR') {
    return {
      ok: false,
      error_code: 'AUDITOR_WRITE_FORBIDDEN',
      http_status: 403,
      message: 'AUDITOR role is strictly read-only and forbidden from executing governed bridge writes.'
    };
  }

  const p = payload && typeof payload === 'object' ? payload : {};
  const targetUserId = String(p.user_id || (p.record && p.record.user_id) || (p.updates && p.updates.user_id) || '').trim();

  if (targetTab === 'Users') {
    if (action === 'UPDATE_SELF_PROFILE') {
      if (!targetUserId || targetUserId !== actorUserId) {
        return {
          ok: false,
          error_code: 'SELF_PROFILE_TARGET_MISMATCH',
          http_status: 403,
          message: 'UPDATE_SELF_PROFILE may only update the authenticated actor\'s own Users record.'
        };
      }
    } else if (canonicalRole !== 'OWNER_ADMIN') {
      return {
        ok: false,
        error_code: 'INSUFFICIENT_ROLE_FOR_TARGET_TAB',
        http_status: 403,
        message: 'Role "' + canonicalRole + '" is not authorized to mutate Users via "' + action + '".'
      };
    }
  }

  if (targetTab === 'AuthUsers') {
    if (action === 'CHANGE_PASSWORD' || action === 'REVOKE_USER_SESSIONS') {
      if (canonicalRole !== 'OWNER_ADMIN' && (!targetUserId || targetUserId !== actorUserId)) {
        return {
          ok: false,
          error_code: 'INSUFFICIENT_ROLE_FOR_AUTH_USERS',
          http_status: 403,
          message: 'Non-owner actor "' + actorUserId + '" may only execute "' + action + '" for their own AuthUsers record.'
        };
      }
    } else if (canonicalRole !== 'OWNER_ADMIN') {
      return {
        ok: false,
        error_code: 'INSUFFICIENT_ROLE_FOR_AUTH_USERS',
        http_status: 403,
        message: 'Role "' + canonicalRole + '" is not authorized for "' + action + '" on AuthUsers.'
      };
    }
  }

  if (targetTab === 'RevokedTokens' && action === 'REVOKE_TOKEN') {
    if (canonicalRole !== 'OWNER_ADMIN' && (!targetUserId || targetUserId !== actorUserId)) {
      return {
        ok: false,
        error_code: 'SELF_TOKEN_REVOKE_MISMATCH',
        http_status: 403,
        message: 'Non-owner actor "' + actorUserId + '" may only revoke their own session token.'
      };
    }
  }

  if (Object.prototype.hasOwnProperty.call(KS_BRIDGE_RESTRICTED_TAB_ROLES, targetTab)) {
    const allowedRoles = KS_BRIDGE_RESTRICTED_TAB_ROLES[targetTab];
    if (allowedRoles.indexOf(canonicalRole) === -1) {
      return {
        ok: false,
        error_code: 'INSUFFICIENT_ROLE_FOR_TARGET_TAB',
        http_status: 403,
        message: 'Role "' + canonicalRole + '" is not authorized to write to "' + targetTab + '".'
      };
    }
  }

  if (Object.prototype.hasOwnProperty.call(KS_BRIDGE_ACTION_ALLOWED_ROLES, action)) {
    const allowedActionRoles = KS_BRIDGE_ACTION_ALLOWED_ROLES[action];
    if (allowedActionRoles.indexOf(canonicalRole) === -1) {
      return {
        ok: false,
        error_code: 'INSUFFICIENT_ROLE_FOR_ACTION',
        http_status: 403,
        message: 'Role "' + canonicalRole + '" is not authorized to execute governed action "' + action + '".'
      };
    }
  }

  return { ok: true, canonical_role: canonicalRole };
}

/**
 * Authoritatively verifies actor_user_id and actor_role against Google Sheets `Users` tab (Stage 5 W4).
 * Rejects uninitialized user directories, unknown/forged actor IDs, inactive users, and role escalation.
 */
function ksVerifyBridgeActor_(actorUserId, actorRole) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  if (!ss) {
    return {
      ok: false,
      error_code: 'ACTOR_DIRECTORY_UNAVAILABLE',
      http_status: 503,
      message: 'Active spreadsheet is unavailable for authoritative actor verification.'
    };
  }
  const userSheet = ss.getSheetByName((typeof KS_CONFIG !== 'undefined' && KS_CONFIG.TABS && KS_CONFIG.TABS.USERS) || 'Users');
  if (!userSheet || userSheet.getLastRow() < 2) {
    return {
      ok: false,
      error_code: 'ACTOR_DIRECTORY_UNINITIALIZED',
      http_status: 403,
      message: 'Users directory is missing or empty; complete First-Owner bootstrap before governed writes.'
    };
  }

  const lastCol = userSheet.getLastColumn();
  if (lastCol < 1) {
    return {
      ok: false,
      error_code: 'ACTOR_DIRECTORY_INVALID_SCHEMA',
      http_status: 503,
      message: 'Users directory has no header row.'
    };
  }
  const data = userSheet.getRange(1, 1, userSheet.getLastRow(), lastCol).getValues();
  const headers = data[0].map(h => String(h || '').trim());
  const uidIdx = headers.indexOf('user_id');
  const roleIdx = headers.indexOf('role') !== -1
    ? headers.indexOf('role')
    : (headers.indexOf('user_role') !== -1 ? headers.indexOf('user_role') : headers.indexOf('role_code'));
  const activeIdx = headers.indexOf('active') !== -1
    ? headers.indexOf('active')
    : (headers.indexOf('is_active') !== -1 ? headers.indexOf('is_active') : headers.indexOf('status'));

  if (uidIdx === -1 || roleIdx === -1 || activeIdx === -1) {
    return {
      ok: false,
      error_code: 'ACTOR_DIRECTORY_INVALID_SCHEMA',
      http_status: 503,
      message: 'Users directory must contain user_id, role, and active headers.'
    };
  }

  const cleanActorId = String(actorUserId || '').trim();
  const cleanActorIdLower = cleanActorId.toLowerCase();
  const claimedRole = ksCanonicalizeBridgeRole_(actorRole);
  const maxRequiredIdx = Math.max(uidIdx, roleIdx, activeIdx);
  const matchedRows = [];

  for (let i = 1; i < data.length; i++) {
    const row = data[i];
    if (!Array.isArray(row) || row.length <= maxRequiredIdx) {
      return {
        ok: false,
        error_code: 'ACTOR_DIRECTORY_MALFORMED_ROW',
        http_status: 503,
        message: 'Users directory contains a malformed row at sheet row ' + (i + 1) + '; access denied fail-closed.'
      };
    }
    const rowUid = String(row[uidIdx] === null || row[uidIdx] === undefined ? '' : row[uidIdx]).trim();
    if (rowUid && rowUid.toLowerCase() === cleanActorIdLower) {
      matchedRows.push(row);
    }
  }

  if (matchedRows.length === 0) {
    return {
      ok: false,
      error_code: 'ACTOR_NOT_FOUND',
      http_status: 403,
      message: 'Actor "' + actorUserId + '" does not exist in authoritative Users directory.'
    };
  }

  if (matchedRows.length > 1) {
    return {
      ok: false,
      error_code: 'ACTOR_DUPLICATE_IDENTITY',
      http_status: 403,
      message: 'Duplicate user_id records (' + matchedRows.length + ') detected for "' + actorUserId + '" in Users directory; access denied fail-closed.'
    };
  }

  const matchedRow = matchedRows[0];
  const rawActiveVal = matchedRow[activeIdx];
  const rawActive = (typeof rawActiveVal === 'boolean')
    ? (rawActiveVal ? 'TRUE' : 'FALSE')
    : String(rawActiveVal === null || rawActiveVal === undefined ? '' : rawActiveVal).trim().toUpperCase();
  const isActive = (rawActive === 'TRUE' || rawActive === 'YES' || rawActive === 'ACTIVE' || rawActive === '1');
  if (!isActive) {
    return {
      ok: false,
      error_code: 'ACTOR_INACTIVE',
      http_status: 403,
      message: 'Actor "' + actorUserId + '" is inactive, deactivated, or has invalid active status in Users directory.'
    };
  }

  const authoritativeRole = ksCanonicalizeBridgeRole_(matchedRow[roleIdx]);
  if (!authoritativeRole) {
    return {
      ok: false,
      error_code: 'ACTOR_ROLE_MISSING',
      http_status: 403,
      message: 'Authoritative role is missing for actor "' + actorUserId + '" in Users directory.'
    };
  }
  if (authoritativeRole === 'AUDITOR') {
    return {
      ok: false,
      error_code: 'AUDITOR_WRITE_FORBIDDEN',
      http_status: 403,
      message: 'Actor "' + actorUserId + '" holds read-only AUDITOR role in Users directory.'
    };
  }
  if (authoritativeRole !== claimedRole) {
    return {
      ok: false,
      error_code: 'ACTOR_ROLE_MISMATCH',
      http_status: 403,
      message: 'Claimed actor_role "' + claimedRole + '" does not match authoritative Users role "' + authoritativeRole + '" for "' + actorUserId + '".'
    };
  }
  return {
    ok: true,
    user_id: actorUserId,
    canonical_role: authoritativeRole
  };
}

const KS_PLAIN_DECIMAL_RE = /^[+-]?(?:(?:0|[1-9]\d*)(?:\.\d+)?|\.\d+)$/;

function ksFormatPlainDecimal_(rawStr) {
  let s = String(rawStr || '').trim();
  let sign = '';
  if (s.charAt(0) === '+' || s.charAt(0) === '-') {
    sign = s.charAt(0) === '-' ? '-' : '';
    s = s.slice(1);
  }
  if (s.charAt(0) === '.') {
    s = '0' + s;
  }
  if (s.indexOf('.') !== -1) {
    s = s.replace(/0+$/, '').replace(/\.$/, '');
  }
  if (!s || /^0+$/.test(s)) {
    return '0';
  }
  return sign + s;
}

function ksExpandSciNumber_(numStr) {
  const m = String(numStr || '').match(/^([+-]?)(\d+)(?:\.(\d+))?[eE]([+-]?\d+)$/);
  if (!m) return String(numStr || '');
  const sign = m[1] === '-' ? '-' : '';
  const intPart = m[2];
  const fracPart = m[3] || '';
  const exp = parseInt(m[4], 10);
  const digits = intPart + fracPart;
  const decimalPos = intPart.length + exp;
  if (decimalPos <= 0) {
    return ksFormatPlainDecimal_(sign + '0.' + '0'.repeat(-decimalPos) + digits);
  }
  if (decimalPos >= digits.length) {
    return ksFormatPlainDecimal_(sign + digits + '0'.repeat(decimalPos - digits.length));
  }
  return ksFormatPlainDecimal_(sign + digits.slice(0, decimalPos) + '.' + digits.slice(decimalPos));
}

function ksNormalizeReadbackVal_(val) {
  if (typeof val === 'boolean') return val ? 'true' : 'false';
  if (val === undefined || val === null) return '';
  if (val instanceof Date) return val.toISOString();
  if (typeof val === 'number') {
    if (isFinite(val)) {
      const numStr = String(val);
      if (KS_PLAIN_DECIMAL_RE.test(numStr)) {
        return ksFormatPlainDecimal_(numStr);
      }
      if (/^[+-]?\d+(?:\.\d+)?[eE][+-]?\d+$/.test(numStr)) {
        return ksExpandSciNumber_(numStr);
      }
      return numStr;
    }
    return String(val).trim();
  }
  const s = String(val).trim();
  if (!s) return '';
  const lower = s.toLowerCase();
  if (lower === 'true' || lower === 'false') return lower;
  if (KS_PLAIN_DECIMAL_RE.test(s)) {
    return ksFormatPlainDecimal_(s);
  }
  return s;
}

/**
 * Looks up AuditLog replay binding metadata (action, actor_user_id, payload_hash) for a nonce (Stage 5 W2).
 */
function ksFindAuditReplayMetadata_(nonce, allocatedId) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  if (!ss) return null;
  const auditTab = (typeof KS_CONFIG !== 'undefined' && KS_CONFIG.TABS && KS_CONFIG.TABS.AUDIT_LOG) || 'AuditLog';
  const sh = ss.getSheetByName(auditTab);
  if (!sh || sh.getLastRow() < 2) return null;
  const data = sh.getDataRange().getValues();
  const headers = data[0].map(h => String(h || '').trim());
  const actionIdx = headers.indexOf('action');
  const actorIdx = headers.indexOf('actor_user_id');
  const newValIdx = headers.indexOf('new_value');
  const relIdx = headers.indexOf('related_record_id');
  const entIdIdx = headers.indexOf('entity_id');
  const nonceNeedle = 'nonce=' + nonce;

  for (let i = data.length - 1; i >= 1; i--) {
    const newVal = newValIdx !== -1 ? String(data[i][newValIdx] || '') : '';
    const relVal = relIdx !== -1 ? String(data[i][relIdx] || '').trim() : '';
    const entVal = entIdIdx !== -1 ? String(data[i][entIdIdx] || '').trim() : '';
    if (relVal === nonce || newVal.indexOf(nonceNeedle) !== -1 || (allocatedId && entVal === allocatedId && newVal.indexOf('CONFIRMED') !== -1)) {
      const hashMatch = newVal.match(/hash=([0-9a-fA-F]{16,128})/);
      return {
        action: actionIdx !== -1 ? String(data[i][actionIdx] || '').trim().toUpperCase() : '',
        actor_user_id: actorIdx !== -1 ? String(data[i][actorIdx] || '').trim() : '',
        payload_hash: hashMatch ? hashMatch[1].toLowerCase() : ''
      };
    }
  }
  return null;
}

/**
 * Authoritative global Web App HTTP GET entry point (read-only health/status).
 *
 * Security guarantees:
 *  - Strictly read-only: NEVER mutates sheets, NEVER reads business/auth rows,
 *    NEVER exposes secrets, hashes, tokens, or Spreadsheet IDs.
 *  - Rejects any write or governed action attempted via GET query parameters
 *    (fail-closed HTTP 405 METHOD_NOT_ALLOWED); all mutations require signed POST.
 */
function doGet(e) {
  try {
    const params = (e && e.parameter && typeof e.parameter === 'object') ? e.parameter : {};
    const requestedAction = String(params.action || '').trim().toUpperCase();

    if (
      requestedAction &&
      requestedAction !== 'HEALTH' &&
      requestedAction !== 'STATUS' &&
      requestedAction !== 'PING'
    ) {
      return ksBridgeJson_({
        ok: false,
        status: 'REJECTED',
        error_code: 'METHOD_NOT_ALLOWED',
        http_status: 405,
        retryable: false,
        message: 'Governed ERP actions require signed HTTP POST requests with HMAC-SHA256 authentication.'
      });
    }

    const verifierLoaded = typeof ksVerifySignedBridgeEnvelope_ === 'function';
    const strictAuditLoaded = typeof ksLogAuditStrictLocked_ === 'function';
    const bootstrapHandlerLoaded =
      typeof ksDispatchBootstrapFirstOwner_ === 'function' &&
      typeof ksBootstrapFirstOwner_ === 'function';

    let secretConfigured = false;
    try {
      const secretProp =
        (typeof KS_BRIDGE_SHARED_SECRET_PROP === 'string' && KS_BRIDGE_SHARED_SECRET_PROP) ||
        'SALES_APPS_SCRIPT_SHARED_SECRET';
      const secretVal = String(PropertiesService.getScriptProperties().getProperty(secretProp) || '').trim();
      secretConfigured = secretVal.length >= 32;
    } catch (_propErr) {
      secretConfigured = false;
    }

    const bridgeReady = verifierLoaded && strictAuditLoaded && secretConfigured;
    const nowIso = typeof ksNowIso_ === 'function' ? ksNowIso_() : new Date().toISOString();

    return ksBridgeJson_({
      ok: true,
      status: bridgeReady ? 'HEALTHY' : 'DEGRADED',
      service: 'kawad-swad-erp-apps-script-bridge',
      contract_version:
        (typeof KS_BRIDGE_SUPPORTED_CONTRACT_VERSION === 'string' && KS_BRIDGE_SUPPORTED_CONTRACT_VERSION) || '2.0',
      auth_mode:
        (typeof KS_BRIDGE_SUPPORTED_SIGNATURE_ALG === 'string' && KS_BRIDGE_SUPPORTED_SIGNATURE_ALG) || 'HMAC-SHA-256',
      methods: {
        GET: 'read-only health/status',
        POST: 'signed governed bridge & bootstrap'
      },
      bridge_ready: bridgeReady,
      verifier_loaded: verifierLoaded,
      strict_audit_loaded: strictAuditLoaded,
      bootstrap_handler_loaded: bootstrapHandlerLoaded,
      domain_handlers_loaded: typeof ksDispatchBridgeDomainAction_ === 'function',
      registered_action_count: Object.keys(KS_BRIDGE_ACTION_TARGET_TAB_MAP).length,
      timestamp: nowIso
    });
  } catch (_err) {
    return ksBridgeJson_({
      ok: false,
      status: 'ERROR',
      error_code: 'BRIDGE_HEALTH_CHECK_ERROR',
      http_status: 500,
      message: 'Apps Script Web App status probe encountered an internal error.'
    });
  }
}

function doPost(e) {
  const lock = LockService.getScriptLock();
  let action = '';
  let targetTab = '';
  let nonce = '';
  let correlationId = '';
  let actorUserId = '';
  let actorRole = '';
  let payloadHash = '';
  let businessWriteAttempted = false;
  let outcome = null;

  try {
    // 1. Mandatory HMAC-SHA256 + contract_version="2.0" + +/-300s skew verification
    if (typeof ksVerifySignedBridgeEnvelope_ !== 'function') {
      return ksBridgeJson_({
        status: 'REJECTED',
        error_code: 'BRIDGE_AUTH_VERIFIER_MISSING',
        message: 'Mandatory ksVerifySignedBridgeEnvelope_ verifier is not loaded in Apps Script project.',
        http_status: 503,
        retryable: false
      });
    }
    const auth = ksVerifySignedBridgeEnvelope_(e);
    if (!auth.ok) {
      return ksBridgeJson_(auth.errorResponse);
    }
    const req = auth.envelope;

    action = String(req.action || '').trim().toUpperCase();
    targetTab = String(req.target_tab || '').trim();
    nonce = String(req.nonce || '').trim();
    correlationId = String(req.correlation_id || '').trim();
    actorUserId = String(req.actor_user_id || '').trim();
    actorRole = String(req.actor_role || '').trim().toUpperCase();
    payloadHash = String(req.payload_hash || '').trim().toLowerCase();
    const payload = req.payload || {};

    if (!action || !targetTab || !nonce || !correlationId) {
      return ksBridgeJson_({
        status: 'REJECTED',
        correlation_id: correlationId,
        nonce: nonce,
        action: action,
        target_tab: targetTab,
        error_code: 'MISSING_ENVELOPE_FIELDS',
        message: 'action, target_tab, nonce, and correlation_id are all required.',
        http_status: 400,
        retryable: false
      });
    }

    if (!actorUserId || !actorRole) {
      return ksBridgeJson_({
        status: 'REJECTED',
        correlation_id: correlationId,
        nonce: nonce,
        action: action,
        target_tab: targetTab,
        error_code: 'MISSING_ACTOR_IDENTITY',
        message: 'Authenticated actor_user_id and actor_role are mandatory for all governed bridge writes.',
        http_status: 401,
        retryable: false
      });
    }

    // 1A. Isolated zero-business-write mutual-HMAC diagnostic ping (pre-lock, pre-tab-allowlist)
    if (action === 'BRIDGE_DIAGNOSTIC_PING') {
      return ksBridgeJson_(ksDispatchBridgeDiagnostic_(req));
    }

    // 1B. Isolated pre-lock route for governed one-time BOOTSTRAP_FIRST_OWNER
    if (action === 'BOOTSTRAP_FIRST_OWNER') {
      return ksBridgeJson_(ksDispatchBootstrapFirstOwner_(req));
    }

    if (!payloadHash || !/^[0-9a-f]{16,128}$/.test(payloadHash)) {
      return ksBridgeJson_({
        status: 'REJECTED',
        correlation_id: correlationId,
        nonce: nonce,
        action: action,
        target_tab: targetTab,
        error_code: 'MISSING_OR_INVALID_PAYLOAD_HASH',
        message: 'A valid hex payload_hash is mandatory for all governed bridge writes.',
        http_status: 400,
        retryable: false
      });
    }

    // 1C. Fail-closed target-table allowlist, action->tab binding, governance/control/scratch & role guard (W3)
    const tabCheck = ksValidateBridgeTargetTab_(action, targetTab, actorRole, actorUserId, payload);
    if (!tabCheck.ok) {
      return ksBridgeJson_({
        status: 'REJECTED',
        correlation_id: correlationId,
        nonce: nonce,
        action: action,
        target_tab: targetTab,
        error_code: tabCheck.error_code,
        message: tabCheck.message,
        http_status: tabCheck.http_status,
        retryable: false
      });
    }

    // 1D. Fail-closed check: strict lock-preserving audit logger MUST be loaded (no silent fallback)
    if (typeof ksLogAuditStrictLocked_ !== 'function') {
      return ksBridgeJson_({
        status: 'REJECTED',
        correlation_id: correlationId,
        nonce: nonce,
        action: action,
        target_tab: targetTab,
        error_code: 'MANDATORY_AUDIT_LOGGER_MISSING',
        message: 'Mandatory strict lock-preserving ksLogAuditStrictLocked_ is not loaded in Apps Script project.',
        http_status: 503,
        retryable: false
      });
    }

    // 2. Serialize via ScriptLock
    lock.waitLock(20000);

    // 2A. Authoritative Actor Verification against Users directory (W4)
    const actorCheck = ksVerifyBridgeActor_(actorUserId, actorRole);
    if (!actorCheck.ok) {
      return ksBridgeJson_({
        status: 'REJECTED',
        correlation_id: correlationId,
        nonce: nonce,
        action: action,
        target_tab: targetTab,
        error_code: actorCheck.error_code,
        message: actorCheck.message,
        http_status: actorCheck.http_status,
        retryable: false
      });
    }

    // 2B-0. Block blind retry if this nonce is already quarantined as RECOVERY_REQUIRED in ExceptionRegister
    if (typeof ksFindOpenRecoveryQuarantineLocked_ === 'function') {
      const quarantined = ksFindOpenRecoveryQuarantineLocked_(nonce);
      if (quarantined) {
        return ksBridgeJson_({
          success: false,
          status: 'RECOVERY_REQUIRED',
          correlation_id: correlationId,
          nonce: nonce,
          action: action,
          primary_table: quarantined.primary_table || targetTab,
          target_tab: targetTab,
          primary_record_id: quarantined.primary_record_id || '',
          allocated_id: quarantined.primary_record_id || '',
          allocated_records: quarantined.allocated_records || [],
          verified_records: quarantined.written_records || [],
          verification_status: 'FAILED',
          recovery_status: 'RECOVERY_REQUIRED',
          recovery_exception_id: quarantined.exception_id || '',
          error_code: 'TRANSACTION_QUARANTINED_RECOVERY_REQUIRED',
          message:
            'Nonce "' + nonce + '" is already quarantined in RECOVERY_REQUIRED (' +
            (quarantined.exception_id || 'ExceptionRegister') +
            '). Blind retry blocked to prevent duplicate records; Owner reconciliation required.',
          http_status: 409,
          retryable: false
        });
      }
    }

    // 2B. Enforce Nonce + Target-Tab + Action + Actor + Payload-Hash Idempotency (W2)
    const existing = ksFindByNonce_(nonce);
    if (existing) {
      if (existing.tab_name && existing.tab_name !== targetTab) {
        return ksBridgeJson_({
          success: false,
          status: 'REJECTED',
          correlation_id: correlationId,
          nonce: nonce,
          action: action,
          primary_table: targetTab,
          target_tab: targetTab,
          verification_status: 'NOT_VERIFIED',
          recovery_status: 'NONE',
          error_code: 'NONCE_TARGET_TAB_CONFLICT',
          message: 'Nonce "' + nonce + '" is already bound to tab "' + existing.tab_name + '", cannot replay on "' + targetTab + '".',
          http_status: 409,
          retryable: false
        });
      }
      const auditMeta = ksFindAuditReplayMetadata_(nonce, existing.allocated_id);
      if (!auditMeta) {
        return ksBridgeJson_({
          success: false,
          status: 'RECOVERY_REQUIRED',
          correlation_id: correlationId,
          nonce: nonce,
          action: action,
          primary_table: targetTab,
          target_tab: targetTab,
          primary_record_id: existing.allocated_id,
          allocated_id: existing.allocated_id,
          verification_status: 'FAILED',
          recovery_status: 'RECOVERY_REQUIRED',
          error_code: 'NONCE_AUDIT_METADATA_MISSING',
          message: 'Nonce "' + nonce + '" exists in IdAllocations without a matching confirmed AuditLog record; quarantined for Owner reconciliation.',
          http_status: 409,
          retryable: false
        });
      }
      if (!auditMeta.action || !auditMeta.actor_user_id || !auditMeta.payload_hash) {
        return ksBridgeJson_({
          success: false,
          status: 'RECOVERY_REQUIRED',
          correlation_id: correlationId,
          nonce: nonce,
          action: action,
          primary_table: targetTab,
          target_tab: targetTab,
          primary_record_id: existing.allocated_id,
          allocated_id: existing.allocated_id,
          verification_status: 'FAILED',
          recovery_status: 'RECOVERY_REQUIRED',
          error_code: 'NONCE_AUDIT_METADATA_INCOMPLETE',
          message: 'AuditLog metadata for nonce "' + nonce + '" is missing mandatory action, actor_user_id, or payload_hash; quarantined fail-closed.',
          http_status: 409,
          retryable: false
        });
      }
      if (auditMeta.action !== action) {
        return ksBridgeJson_({
          success: false,
          status: 'REJECTED',
          correlation_id: correlationId,
          nonce: nonce,
          action: action,
          primary_table: targetTab,
          target_tab: targetTab,
          verification_status: 'NOT_VERIFIED',
          recovery_status: 'NONE',
          error_code: 'NONCE_ACTION_CONFLICT',
          message: 'Nonce "' + nonce + '" is already bound to action "' + auditMeta.action + '", cannot replay as "' + action + '".',
          http_status: 409,
          retryable: false
        });
      }
      if (auditMeta.actor_user_id !== actorUserId) {
        return ksBridgeJson_({
          success: false,
          status: 'REJECTED',
          correlation_id: correlationId,
          nonce: nonce,
          action: action,
          primary_table: targetTab,
          target_tab: targetTab,
          verification_status: 'NOT_VERIFIED',
          recovery_status: 'NONE',
          error_code: 'NONCE_ACTOR_CONFLICT',
          message: 'Nonce "' + nonce + '" is already bound to a different actor; cross-actor replay rejected.',
          http_status: 409,
          retryable: false
        });
      }
      if (!payloadHash || auditMeta.payload_hash !== payloadHash) {
        return ksBridgeJson_({
          success: false,
          status: 'REJECTED',
          correlation_id: correlationId,
          nonce: nonce,
          action: action,
          primary_table: targetTab,
          target_tab: targetTab,
          verification_status: 'NOT_VERIFIED',
          recovery_status: 'NONE',
          error_code: 'NONCE_PAYLOAD_HASH_CONFLICT',
          message: 'Nonce "' + nonce + '" was previously executed with a different payload_hash; mutated or hashless replay rejected.',
          http_status: 409,
          retryable: false
        });
      }
      return ksBridgeJson_({
        success: true,
        status: 'CONFIRMED',
        idempotent_replay: true,
        correlation_id: correlationId,
        nonce: nonce,
        action: action,
        primary_table: targetTab,
        target_tab: targetTab,
        primary_record_id: existing.allocated_id,
        allocated_id: existing.allocated_id,
        allocated_records: existing.allocated_id ? [{ table: targetTab, record_id: existing.allocated_id, role: 'PRIMARY' }] : [],
        verified_records: [],
        verification_status: 'VERIFIED',
        recovery_status: 'NONE',
        error_code: null,
        message: 'Idempotent replay confirmed.',
        record: existing.record || {}
      });
    }

    // 3. Execute Governed Domain Action (txState.writeStarted becomes true ONLY immediately before first sheet mutation)
    var txState = {
      writeStarted: false,
      currentStep: 'PRE_WRITE_VALIDATION',
      primaryRecordId: '',
      allocatedRecords: [],
      verifiedRecords: []
    };
    outcome = ksRouteGovernedWrite_(action, targetTab, payload, actorUserId, actorCheck.canonical_role, nonce, correlationId, txState);
    if (txState.writeStarted) {
      businessWriteAttempted = true;
    }

    // 4. Enforce verified outcome + permanent business ID (never nonce fallback) + IdAllocations & AuditLog (W1/W2/W6)
    const isIdRequired = Object.prototype.hasOwnProperty.call(KS_BRIDGE_ID_REQUIRED_ACTIONS, action);
    const finalAllocatedId = String((outcome && outcome.allocated_id) || (txState && txState.primaryRecordId) || '').trim();
    if (outcome && outcome.verification_status && outcome.verification_status !== 'VERIFIED') {
      throw new Error('UNVERIFIED_HANDLER_RESULT: Handler did not confirm read-back verification.');
    }
    if (isIdRequired && (!finalAllocatedId || finalAllocatedId === nonce)) {
      throw new Error(
        'MISSING_ALLOCATED_BUSINESS_ID: Action "' + action + '" requires a permanent centrally allocated business ID; nonce fallback is strictly forbidden.'
      );
    }
    if (!txState.primaryRecordId && finalAllocatedId) {
      txState.primaryRecordId = finalAllocatedId;
    }
    businessWriteAttempted = true;
    txState.writeStarted = true;
    txState.currentStep = 'ID_ALLOCATION_RECORD';
    ksRecordIdAllocation_(nonce, targetTab, finalAllocatedId);

    txState.currentStep = 'AUDIT_LOG';
    const auditNewValue = 'CONFIRMED | nonce=' + nonce + ' | corr=' + correlationId + (payloadHash ? ' | hash=' + payloadHash : '');
    ksLogAuditStrictLocked_(action, targetTab, finalAllocatedId || targetTab, {
      actor_user_id: actorUserId,
      field_changed: 'governed_write',
      old_value: '',
      new_value: auditNewValue,
      reason: 'FastAPI Bridge: ' + action,
      related_record_id: nonce,
      audit_nonce: 'AUD_BRIDGE_' + nonce,
      callerHoldsLock: true
    });

    txState.currentStep = 'SPREADSHEET_FLUSH';
    SpreadsheetApp.flush();

    const finalAllocatedRecords = (outcome && Array.isArray(outcome.allocated_records) && outcome.allocated_records.length > 0)
      ? outcome.allocated_records
      : (txState.allocatedRecords.length > 0
          ? txState.allocatedRecords
          : (finalAllocatedId ? [{ table: targetTab, record_id: finalAllocatedId, role: 'PRIMARY' }] : []));
    const finalVerifiedRecords = (outcome && Array.isArray(outcome.verified_records))
      ? outcome.verified_records
      : txState.verifiedRecords;

    // 5. Return Standardized Transaction Result + ALL Mandatory Echo Fields Required by apps_script_bridge.py
    return ksBridgeJson_({
      success: true,
      status: 'CONFIRMED',
      correlation_id: correlationId,
      nonce: nonce,
      action: action,
      primary_table: targetTab,
      target_tab: targetTab,
      primary_record_id: finalAllocatedId,
      allocated_id: finalAllocatedId,
      allocated_records: finalAllocatedRecords,
      verified_records: finalVerifiedRecords,
      verification_status: 'VERIFIED',
      recovery_status: 'NONE',
      recovery_exception_id: '',
      error_code: null,
      message: 'Governed write confirmed and verified.',
      record: (outcome && outcome.record) || {},
      data: (outcome && outcome.data) || undefined
    });

  } catch (err) {
    const errMsg = err && err.message ? err.message : String(err);
    const extractedCode = (typeof ksExtractErrorCode_ === 'function')
      ? ksExtractErrorCode_(errMsg, '')
      : ((errMsg.match(/^([A-Z][A-Z0-9_]{2,64})\s*:/) || [])[1] || '');
    const didMutate = Boolean(businessWriteAttempted || (typeof txState !== 'undefined' && txState && txState.writeStarted));
    const partialPrimaryId = (outcome && outcome.allocated_id) ||
      (typeof txState !== 'undefined' && txState && txState.primaryRecordId) || '';
    const partialAllocRecords = (typeof txState !== 'undefined' && txState && Array.isArray(txState.allocatedRecords))
      ? txState.allocatedRecords : [];
    const partialVerifiedRecords = (typeof txState !== 'undefined' && txState && Array.isArray(txState.verifiedRecords))
      ? txState.verifiedRecords : [];
    const failedStep = (typeof txState !== 'undefined' && txState && txState.currentStep) ? txState.currentStep : 'POST_WRITE';

    if (didMutate) {
      // W1: Append-only durable RECOVERY_REQUIRED quarantine in approved ExceptionRegister (never deletes partial rows)
      let recoveryExceptionId = '';
      try {
        if (typeof ksLogExceptionLocked_ === 'function' && lock.hasLock()) {
          const excRes = ksLogExceptionLocked_(
            'CRITICAL',
            'WebAppBridge.doPost',
            targetTab,
            partialPrimaryId || nonce,
            errMsg,
            {
              recovery_status: 'RECOVERY_REQUIRED',
              recovery_action: 'MANUAL_RECONCILIATION_REQUIRED',
              owner_reconciliation_required: true,
              action: action,
              primary_table: targetTab,
              target_tab: targetTab,
              nonce: nonce,
              correlation_id: correlationId,
              actor_user_id: actorUserId,
              actor_role: actorRole,
              primary_record_id: partialPrimaryId,
              allocated_id: partialPrimaryId,
              failed_step: failedStep,
              allocated_records: partialAllocRecords,
              written_records: partialVerifiedRecords.map(function (v) {
                return { table: v.table, row: v.row, record_id: v.record_id };
              })
            }
          );
          if (excRes && excRes.exception_id) {
            recoveryExceptionId = excRes.exception_id;
          }
        }
      } catch (_excLogErr) {
        // Never mask RECOVERY_REQUIRED if secondary forensic logging fails
      }

      return ksBridgeJson_({
        success: false,
        status: 'RECOVERY_REQUIRED',
        correlation_id: correlationId,
        nonce: nonce,
        action: action,
        primary_table: targetTab,
        target_tab: targetTab,
        actor_user_id: actorUserId,
        primary_record_id: partialPrimaryId,
        allocated_id: partialPrimaryId,
        allocated_records: partialAllocRecords,
        verified_records: partialVerifiedRecords,
        verification_status: 'FAILED',
        recovery_status: 'RECOVERY_REQUIRED',
        recovery_exception_id: recoveryExceptionId,
        error_code: extractedCode || 'BRIDGE_POST_WRITE_FAILURE',
        message: 'Governed write encountered a post-mutation failure at step "' + failedStep + '" (readback/child/audit/allocation/flush); quarantined for Owner reconciliation: ' + errMsg,
        http_status: 409,
        retryable: false
      });
    }

    // Pre-write validation, dispatch, or handler-availability rejection -> ZERO sheet writes, clean REJECTED
    let rejectStatus = 422;
    if (extractedCode === 'SPECIALIZED_HANDLER_NOT_LOADED' || extractedCode === 'SPREADSHEET_UNAVAILABLE') {
      rejectStatus = 503;
    } else if (extractedCode === 'DUPLICATE_PRIMARY_KEY_OVERWRITE_FORBIDDEN' || extractedCode === 'CAS_CONFLICT' || extractedCode === 'CREDIT_APPROVAL_ALREADY_CONSUMED' || extractedCode === 'CREDIT_APPROVAL_RESERVED') {
      rejectStatus = 409;
    } else if (!extractedCode) {
      rejectStatus = 500;
    }
    return ksBridgeJson_({
      success: false,
      status: 'REJECTED',
      correlation_id: correlationId,
      nonce: nonce,
      action: action,
      primary_table: targetTab,
      target_tab: targetTab,
      primary_record_id: '',
      allocated_id: '',
      allocated_records: [],
      verified_records: [],
      verification_status: 'NOT_VERIFIED',
      recovery_status: 'NONE',
      recovery_exception_id: '',
      error_code: extractedCode || 'BRIDGE_EXECUTION_ERROR',
      message: errMsg,
      http_status: rejectStatus,
      retryable: false
    });
  } finally {
    if (lock.hasLock()) lock.releaseLock();
  }
}

/**
 * Routes registered actions from backend/app/action_registry.py strictly to either:
 *  1) Specialized lock-preserving multi-table / stateful handlers in BridgeDomainHandlers.js
 *     (fail-closed if BridgeDomainHandlers.js is not loaded — NEVER falls back to single-row writer), OR
 *  2) Explicitly allowlisted single-row actions in KS_BRIDGE_APPROVED_GENERIC_SINGLE_ROW_ACTIONS.
 */
function ksRouteGovernedWrite_(action, targetTab, payload, actorUserId, actorRole, nonce, correlationId, txState) {
  if (Object.prototype.hasOwnProperty.call(KS_BRIDGE_SPECIALIZED_ACTIONS, action)) {
    if (typeof ksDispatchBridgeDomainAction_ !== 'function') {
      throw new Error(
        'SPECIALIZED_HANDLER_NOT_LOADED: Specialized domain handler for "' + action + '" is not loaded; generic single-row fallback is forbidden.'
      );
    }
    const res = ksDispatchBridgeDomainAction_(action, targetTab, payload, actorUserId, actorRole, nonce, correlationId, txState);
    if (!res || res.handled !== true) {
      throw new Error('SPECIALIZED_HANDLER_UNHANDLED: Specialized domain handler did not handle action "' + action + '".');
    }
    return {
      allocated_id: String(res.allocated_id || '').trim(),
      record: res.record || {},
      data: res.data,
      allocated_records: res.allocated_records,
      verified_records: res.verified_records,
      verification_status: res.verification_status || 'VERIFIED'
    };
  }

  if (Object.prototype.hasOwnProperty.call(KS_BRIDGE_APPROVED_GENERIC_SINGLE_ROW_ACTIONS, action)) {
    return ksWriteCanonicalRowByHeaders_(targetTab, payload, actorUserId, nonce, action, txState);
  }

  throw new Error('UNROUTED_BRIDGE_ACTION: Action "' + action + '" is not assigned to an approved specialized or single-row handler.');
}

/**
 * Appends or updates a row in `targetTab` strictly by matching validated unique non-blank Row-1 headers,
 * centrally allocates permanent IDs through `ksAllocateIdLocked_` (single authoritative allocator),
 * forbids silent PK overwrite on create/append actions, flushes, and performs FULL authoritative
 * field-by-field read-back verification (Stage 5 W5).
 */
function ksWriteCanonicalRowByHeaders_(targetTab, payload, actorUserId, nonce, action, txState) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sh = ss.getSheetByName(targetTab);
  if (!sh) {
    throw new Error('TARGET_SHEET_NOT_FOUND: Target sheet not found: ' + targetTab);
  }

  const lastCol = sh.getLastColumn();
  if (lastCol < 1) {
    throw new Error('SCHEMA_HEADER_MISSING: Target sheet has no Row-1 headers: ' + targetTab);
  }

  // Validate unique, non-blank Row-1 headers fail-closed (never silently match blank or duplicate headers)
  const rawHeaders = sh.getRange(1, 1, 1, lastCol).getValues()[0];
  const seenHeaders = {};
  const headers = [];
  for (let hi = 0; hi < rawHeaders.length; hi++) {
    const cleanH = String(rawHeaders[hi] === undefined || rawHeaders[hi] === null ? '' : rawHeaders[hi]).trim();
    if (!cleanH) {
      throw new Error('SCHEMA_BLANK_HEADER: Blank Row-1 header at column ' + (hi + 1) + ' in "' + targetTab + '".');
    }
    if (Object.prototype.hasOwnProperty.call(seenHeaders, cleanH)) {
      throw new Error('SCHEMA_DUPLICATE_HEADER: Duplicate Row-1 header "' + cleanH + '" in "' + targetTab + '".');
    }
    seenHeaders[cleanH] = true;
    headers.push(cleanH);
  }

  const flatData = Object.assign({}, payload.record || {}, payload.updates || {}, payload);
  if (!flatData.created_at) flatData.created_at = new Date().toISOString();
  if (!flatData.created_by && actorUserId) flatData.created_by = actorUserId;
  if (!flatData.nonce) flatData.nonce = nonce;

  const actionKey = String(action || '').trim().toUpperCase();
  const idSpec = Object.prototype.hasOwnProperty.call(KS_BRIDGE_ID_REQUIRED_ACTIONS, actionKey)
    ? KS_BRIDGE_ID_REQUIRED_ACTIONS[actionKey]
    : null;
  const approvedKeyField = Object.prototype.hasOwnProperty.call(KS_BRIDGE_APPROVED_GENERIC_SINGLE_ROW_ACTIONS, actionKey)
    ? KS_BRIDGE_APPROVED_GENERIC_SINGLE_ROW_ACTIONS[actionKey]
    : null;
  const updateAllowed = Object.prototype.hasOwnProperty.call(KS_BRIDGE_GENERIC_UPDATE_ALLOWED_ACTIONS, actionKey);

  // Determine primary ID/key column strictly by explicit action contract first, then header match
  let idColIdx = -1;
  if (idSpec && idSpec.id_field) {
    idColIdx = headers.indexOf(idSpec.id_field);
  }
  if (idColIdx === -1 && approvedKeyField) {
    idColIdx = headers.indexOf(approvedKeyField);
  }
  if (idColIdx === -1) {
    idColIdx = headers.findIndex(function (h) { return h === 'record_id' || h.slice(-3) === '_id'; });
  }
  const idField = idColIdx !== -1 ? headers[idColIdx] : (idSpec ? idSpec.id_field : null);
  let allocatedId = idField && flatData[idField] ? String(flatData[idField]).trim() : '';

  // Forbid silent PK overwrite on create/append actions BEFORE allocating any ID or writing to sheet
  let targetRow = -1;
  if (idColIdx !== -1 && allocatedId && sh.getLastRow() > 1) {
    const idValues = sh.getRange(2, idColIdx + 1, sh.getLastRow() - 1, 1).getValues();
    for (let i = 0; i < idValues.length; i++) {
      if (String(idValues[i][0] || '').trim() === allocatedId) {
        targetRow = i + 2;
        break;
      }
    }
  }
  if (targetRow !== -1 && !updateAllowed) {
    throw new Error(
      'DUPLICATE_PRIMARY_KEY_OVERWRITE_FORBIDDEN: Action "' + actionKey + '" cannot silently overwrite existing row "' +
      allocatedId + '" in "' + targetTab + '".'
    );
  }

  // Centrally allocate permanent business ID via authoritative ksAllocateIdLocked_ (never nonce fallback)
  let allocationId = '';
  if (idSpec && (!allocatedId || allocatedId === nonce)) {
    const allocField = idSpec.id_field;
    if (typeof ksAllocateIdLocked_ === 'function') {
      const allocRes = ksAllocateIdLocked_(targetTab, nonce, {
        explicitPrefix: idSpec.prefix,
        allowBridgeTablePrefix: true,
        idFieldHint: allocField
      });
      allocatedId = allocRes.allocated_id;
      allocationId = allocRes.allocation_id || '';
    } else if (typeof ksAllocateBridgeIdLocked_ === 'function') {
      allocatedId = ksAllocateBridgeIdLocked_(targetTab, idSpec.prefix, allocField, nonce);
    } else {
      throw new Error('ID_ALLOCATOR_NOT_LOADED: Authoritative ksAllocateIdLocked_ is required for ID allocation.');
    }
    flatData[allocField] = allocatedId;
    if (idField && idField !== allocField) {
      flatData[idField] = allocatedId;
    }
    if (txState && Array.isArray(txState.allocatedRecords)) {
      txState.primaryRecordId = allocatedId;
      txState.allocatedRecords.push({
        table: targetTab,
        record_id: allocatedId,
        id_field: allocField,
        parent_table: '',
        parent_record_id: '',
        allocation_id: allocationId,
        role: 'PRIMARY'
      });
    }
  } else if (txState && allocatedId && !txState.primaryRecordId) {
    txState.primaryRecordId = allocatedId;
  }

  const nonceColIdx = headers.indexOf('nonce');

  if (txState) {
    txState.writeStarted = true;
    txState.currentStep = (targetRow !== -1 ? 'UPDATE:' : 'APPEND:') + targetTab;
  }

  let expectedRow;
  if (targetRow !== -1) {
    const existingRow = sh.getRange(targetRow, 1, 1, lastCol).getValues()[0];
    expectedRow = headers.map(function (h, idx) {
      return (h in flatData && flatData[h] !== undefined) ? flatData[h] : existingRow[idx];
    });
    sh.getRange(targetRow, 1, 1, lastCol).setValues([expectedRow]);
  } else {
    targetRow = sh.getLastRow() + 1;
    expectedRow = headers.map(function (h) {
      return (h in flatData && flatData[h] !== undefined) ? flatData[h] : '';
    });
    sh.getRange(targetRow, 1, 1, lastCol).setValues([expectedRow]);
  }

  // Mandatory flush & FULL field-by-field authoritative read-back verification (POL-003 / Stage 5 W5)
  SpreadsheetApp.flush();
  const readBack = sh.getRange(targetRow, 1, 1, lastCol).getValues()[0];

  if (idColIdx !== -1 && allocatedId) {
    const actualId = String(readBack[idColIdx] || '').trim();
    if (actualId !== allocatedId) {
      throw new Error(
        'READBACK_VERIFICATION_FAILED: Primary key mismatch in "' + targetTab + '" row ' + targetRow +
        ' (expected "' + allocatedId + '", read "' + actualId + '").'
      );
    }
  }
  if (nonceColIdx !== -1 && nonce) {
    const actualNonce = String(readBack[nonceColIdx] || '').trim();
    if (actualNonce !== nonce) {
      throw new Error(
        'READBACK_VERIFICATION_FAILED: Nonce mismatch in "' + targetTab + '" row ' + targetRow +
        ' (expected "' + nonce + '", read "' + actualNonce + '").'
      );
    }
  }

  for (let idx = 0; idx < headers.length; idx++) {
    const colName = headers[idx];
    if (Object.prototype.hasOwnProperty.call(flatData, colName) && flatData[colName] !== undefined) {
      const expNorm = ksNormalizeReadbackVal_(expectedRow[idx]);
      const actNorm = ksNormalizeReadbackVal_(readBack[idx]);
      if (expNorm !== actNorm) {
        throw new Error(
          'READBACK_VERIFICATION_FAILED: Field "' + colName + '" mismatch in "' + targetTab + '" row ' + targetRow +
          ' (expected "' + expNorm + '", read "' + actNorm + '").'
        );
      }
    }
  }

  const savedObj = {};
  headers.forEach(function (h, idx) { savedObj[h] = readBack[idx]; });
  if (txState && Array.isArray(txState.verifiedRecords)) {
    txState.verifiedRecords.push({
      table: targetTab,
      row: targetRow,
      record_id: allocatedId,
      record: savedObj
    });
  }
  return {
    allocated_id: allocatedId,
    record: savedObj,
    allocated_records: txState ? txState.allocatedRecords.slice() : [],
    verified_records: txState ? txState.verifiedRecords.slice() : [],
    verification_status: 'VERIFIED'
  };
}

function ksFindByNonce_(nonce) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sh = ss.getSheetByName('IdAllocations');
  if (!sh || sh.getLastRow() < 2) return null;
  const data = sh.getDataRange().getValues();
  const headers = data[0].map(function (h) { return String(h).trim(); });
  const nIdx = headers.indexOf('nonce');
  const idIdx = headers.indexOf('allocated_id');
  const tabIdx = headers.indexOf('tab_name') !== -1 ? headers.indexOf('tab_name') : headers.indexOf('target_table');
  if (nIdx === -1) return null;
  for (let i = data.length - 1; i >= 1; i--) {
    if (String(data[i][nIdx]).trim() === nonce) {
      return {
        allocated_id: idIdx !== -1 ? String(data[i][idIdx]).trim() : '',
        tab_name: tabIdx !== -1 ? String(data[i][tabIdx]).trim() : ''
      };
    }
  }
  return null;
}

/**
 * Records a bridge nonce allocation using monotonic 7-digit ALLOC-0000001 numbering
 * (never Date.now() epoch timestamps) with deduplication against central `ksAllocateIdLocked_`
 * and flush + read-back verification (Stage 5 W6).
 *
 * If `(nonce, tabName)` was already persisted by `ksAllocateIdLocked_` with the exact same
 * `allocatedId`, returns `{ status: 'ALREADY_RECORDED', ... }` WITHOUT writing a duplicate row!
 */
function ksRecordIdAllocation_(nonce, tabName, allocatedId) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sh = ss.getSheetByName('IdAllocations');
  if (!sh || sh.getLastColumn() < 1) {
    throw new Error('ID_ALLOCATIONS_TAB_MISSING: IdAllocations sheet is required for governed bridge writes.');
  }
  const lastCol = sh.getLastColumn();
  const headers = sh.getRange(1, 1, 1, lastCol).getValues()[0].map(function (h) { return String(h).trim(); });
  const allocColIdx = headers.indexOf('allocation_id');
  const tabColIdx = headers.indexOf('tab_name') !== -1 ? headers.indexOf('tab_name') : headers.indexOf('target_table');
  const idColIdx = headers.indexOf('allocated_id');
  const nonceColIdx = headers.indexOf('nonce') !== -1 ? headers.indexOf('nonce') : headers.indexOf('idempotency_key');

  const cleanNonce = String(nonce || '').trim();
  const cleanTab = String(tabName || '').trim();
  const cleanAllocId = String(allocatedId || '').trim();

  let maxAllocSeq = 0;
  const lastRow = sh.getLastRow();
  if (lastRow >= 2) {
    const existingRows = sh.getRange(2, 1, lastRow - 1, lastCol).getValues();
    for (let i = 0; i < existingRows.length; i++) {
      const rowAlloc = allocColIdx !== -1 ? String(existingRows[i][allocColIdx] || '').trim() : '';
      const rowTab = tabColIdx !== -1 ? String(existingRows[i][tabColIdx] || '').trim() : '';
      const rowId = idColIdx !== -1 ? String(existingRows[i][idColIdx] || '').trim() : '';
      const rowNonce = nonceColIdx !== -1 ? String(existingRows[i][nonceColIdx] || '').trim() : '';

      // Deduplicate against central ksAllocateIdLocked_ row for the same (nonce, tab_name)
      if (rowNonce === cleanNonce && rowTab === cleanTab) {
        if (rowId === cleanAllocId) {
          return { status: 'ALREADY_RECORDED', allocation_id: rowAlloc, row: i + 2 };
        }
        throw new Error(
          'DUPLICATE_ALLOCATION_CONFLICT: IdAllocations already binds nonce "' + cleanNonce +
          '" on "' + cleanTab + '" to "' + rowId + '", conflicting with "' + cleanAllocId + '".'
        );
      }

      // Ignore any legacy >9-digit epoch timestamps while preserving monotonic 7-digit sequences
      const m = rowAlloc.match(/^ALLOC-(\d{1,9})$/);
      if (m) {
        maxAllocSeq = Math.max(maxAllocSeq, parseInt(m[1], 10));
      }
    }
  }

  const nextAllocId = 'ALLOC-' + String(maxAllocSeq + 1).padStart(7, '0');
  const nowIso = typeof ksNowIso_ === 'function' ? ksNowIso_() : new Date().toISOString();
  const row = headers.map(function (h) {
    if (h === 'allocation_id') return nextAllocId;
    if (h === 'tab_name' || h === 'target_table') return cleanTab;
    if (h === 'allocated_id') return cleanAllocId;
    if (h === 'nonce' || h === 'idempotency_key') return cleanNonce;
    if (h === 'created_at') return nowIso;
    return '';
  });

  const targetRow = lastRow + 1;
  sh.getRange(targetRow, 1, 1, lastCol).setValues([row]);
  SpreadsheetApp.flush();

  const readBack = sh.getRange(targetRow, 1, 1, lastCol).getValues()[0];
  if (allocColIdx !== -1 && String(readBack[allocColIdx] || '').trim() !== nextAllocId) {
    throw new Error('ID_ALLOCATION_READBACK_FAILED: Expected ' + nextAllocId + ' in IdAllocations row ' + targetRow + '.');
  }
  if (nonceColIdx !== -1 && String(readBack[nonceColIdx] || '').trim() !== cleanNonce) {
    throw new Error('ID_ALLOCATION_READBACK_FAILED: Nonce mismatch in IdAllocations row ' + targetRow + '.');
  }
  return { status: 'NEW_RECORDED', allocation_id: nextAllocId, row: targetRow };
}

function ksHmacSha256Hex_(message, secret) {
  const bytes = Utilities.computeHmacSha256Signature(
    String(message || ''),
    String(secret || ''),
    Utilities.Charset.UTF_8
  );
  return bytes.map(b => ('0' + (b & 0xFF).toString(16)).slice(-2)).join('');
}

function ksSafeEqual_(a, b) {
  const sa = typeof a === 'string' ? a : '';
  const sb = typeof b === 'string' ? b : '';
  const maxLen = Math.max(sa.length, sb.length);
  let diff = sa.length ^ sb.length;
  for (let i = 0; i < maxLen; i++) {
    const ca = i < sa.length ? sa.charCodeAt(i) : 0;
    const cb = i < sb.length ? sb.charCodeAt(i) : 0;
    diff |= ca ^ cb;
  }
  return diff === 0 && sa.length > 0;
}

function ksDiagnosticSha256Hex_(messageUtf8) {
  const digestBytes = Utilities.computeDigest(
    Utilities.DigestAlgorithm.SHA_256,
    String(messageUtf8 || ''),
    Utilities.Charset.UTF_8
  );
  const hex = [];
  for (let i = 0; i < digestBytes.length; i++) {
    let b = digestBytes[i];
    if (b < 0) {
      b += 256;
    }
    const part = b.toString(16);
    hex.push(part.length === 1 ? '0' + part : part);
  }
  return hex.join('');
}

function ksSignBridgeDiagnosticResponse_(respObj, sharedSecret) {
  const RESPONSE_ACTION = 'BRIDGE_DIAGNOSTIC_PONG';
  const CONTRACT_VERSION = '2.0';
  const ALLOWED_STATUSES = {
    DIAGNOSTIC_OK: true,
    DIAGNOSTIC_REJECTED: true
  };
  const ALLOWED_ERRORS = {
    DIAGNOSTIC_OWNER_ROLE_REQUIRED: true,
    DIAGNOSTIC_INVALID_ENVELOPE: true,
    DIAGNOSTIC_INVALID_PAYLOAD: true,
    DIAGNOSTIC_PAYLOAD_HASH_MISMATCH: true,
    DIAGNOSTIC_REPLAY_DETECTED: true,
    DIAGNOSTIC_REPLAY_CACHE_UNAVAILABLE: true,
    DIAGNOSTIC_INTERNAL_ERROR: true
  };
  const ALLOWED_REPLAY = {
    RECORDED_660S: true,
    REPLAY_DETECTED: true,
    UNAVAILABLE: true,
    SKIPPED: true
  };
  const RE_CORR = /^DIAG-CORR-[0-9a-f]{16}$/;
  const RE_NONCE = /^DIAG-[0-9a-f]{32}$/;
  const RE_CHALLENGE = /^CHG-[0-9a-f]{32}$/;
  const RE_ISO8601_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
  const RE_FORBIDDEN = /[\s|\x00-\x1f\x7f]/;

  const cacheMutated = Boolean(respObj && respObj.temporary_cache_mutation === true);
  const unsignedSigningFailure = function () {
    return {
      status: 'DIAGNOSTIC_REJECTED',
      action: RESPONSE_ACTION,
      contract_version: CONTRACT_VERSION,
      http_status: 500,
      error_code: 'DIAGNOSTIC_SIGNING_FAILED',
      correlation_id: String((respObj && respObj.correlation_id) || ''),
      nonce: String((respObj && respObj.nonce) || ''),
      challenge: '',
      responder_timestamp: new Date().toISOString(),
      request_hmac_verified: true,
      replay_cache_status: cacheMutated ? 'RECORDED_660S' : 'SKIPPED',
      zero_business_data_writes: true,
      zero_durable_database_writes: true,
      temporary_cache_mutation: cacheMutated
    };
  };

  if (typeof ksComputeHmacSha256Hex_ !== 'function') {
    return unsignedSigningFailure();
  }
  if (!sharedSecret || typeof sharedSecret !== 'string' || sharedSecret.length < 32) {
    return unsignedSigningFailure();
  }
  if (!respObj || typeof respObj !== 'object') {
    return unsignedSigningFailure();
  }

  const action = respObj.action;
  const contractVersion = respObj.contract_version;
  const statusVal = respObj.status;
  const errorCode = respObj.error_code;
  const correlationId = respObj.correlation_id;
  const nonce = respObj.nonce;
  const challenge = respObj.challenge;
  const responderTs = respObj.responder_timestamp;
  const reqVerified = respObj.request_hmac_verified;
  const replayStatus = respObj.replay_cache_status;

  if (
    action !== RESPONSE_ACTION ||
    contractVersion !== CONTRACT_VERSION ||
    !ALLOWED_STATUSES[statusVal] ||
    typeof reqVerified !== 'boolean' ||
    reqVerified !== true ||
    !ALLOWED_REPLAY[replayStatus] ||
    typeof correlationId !== 'string' ||
    !RE_CORR.test(correlationId) ||
    typeof nonce !== 'string' ||
    !RE_NONCE.test(nonce) ||
    typeof responderTs !== 'string' ||
    !RE_ISO8601_UTC.test(responderTs)
  ) {
    return unsignedSigningFailure();
  }

  let errorToken = 'NONE';
  let challengeToken = '';

  if (statusVal === 'DIAGNOSTIC_OK') {
    if (errorCode !== null || replayStatus !== 'RECORDED_660S') {
      return unsignedSigningFailure();
    }
    if (typeof challenge !== 'string' || !RE_CHALLENGE.test(challenge)) {
      return unsignedSigningFailure();
    }
    errorToken = 'NONE';
    challengeToken = challenge;
  } else {
    if (typeof errorCode !== 'string' || !ALLOWED_ERRORS[errorCode]) {
      return unsignedSigningFailure();
    }
    if (errorCode === 'DIAGNOSTIC_REPLAY_DETECTED' && replayStatus !== 'REPLAY_DETECTED') {
      return unsignedSigningFailure();
    }
    if (errorCode === 'DIAGNOSTIC_REPLAY_CACHE_UNAVAILABLE' && replayStatus !== 'UNAVAILABLE') {
      return unsignedSigningFailure();
    }
    if (
      errorCode !== 'DIAGNOSTIC_REPLAY_DETECTED' &&
      errorCode !== 'DIAGNOSTIC_REPLAY_CACHE_UNAVAILABLE' &&
      replayStatus !== 'SKIPPED'
    ) {
      return unsignedSigningFailure();
    }
    errorToken = errorCode;

    if (
      errorCode === 'DIAGNOSTIC_PAYLOAD_HASH_MISMATCH' ||
      errorCode === 'DIAGNOSTIC_REPLAY_DETECTED' ||
      errorCode === 'DIAGNOSTIC_REPLAY_CACHE_UNAVAILABLE'
    ) {
      if (typeof challenge !== 'string' || !RE_CHALLENGE.test(challenge)) {
        return unsignedSigningFailure();
      }
      challengeToken = challenge;
    } else if (challenge === '') {
      challengeToken = '';
    } else if (typeof challenge === 'string' && RE_CHALLENGE.test(challenge)) {
      challengeToken = challenge;
    } else {
      return unsignedSigningFailure();
    }
  }

  const segments = [
    action,
    contractVersion,
    statusVal,
    errorToken,
    correlationId,
    nonce,
    challengeToken,
    responderTs,
    'true',
    replayStatus
  ];

  if (segments.length !== 10) {
    return unsignedSigningFailure();
  }
  for (let i = 0; i < segments.length; i++) {
    if (typeof segments[i] !== 'string' || RE_FORBIDDEN.test(segments[i])) {
      return unsignedSigningFailure();
    }
  }

  try {
    respObj.response_signature = ksComputeHmacSha256Hex_(segments.join('|'), sharedSecret);
    return respObj;
  } catch (_signErr) {
    return unsignedSigningFailure();
  }
}

function ksDispatchBridgeDiagnostic_(req) {
  const RE_CORR = /^DIAG-CORR-[0-9a-f]{16}$/;
  const RE_NONCE = /^DIAG-[0-9a-f]{32}$/;
  const RE_CHALLENGE = /^CHG-[0-9a-f]{32}$/;
  const RE_HEX64 = /^[0-9a-f]{64}$/;
  const RE_ASCII_ACTOR = /^[\x21-\x7E]{1,128}$/;

  let sharedSecret = '';
  let correlationId = '';
  let nonce = '';
  let safeChallenge = '';
  let cacheMutationOccurred = false;

  const buildResponse = function (statusVal, httpStatus, errorCode, replayStatus, challengeVal, tempCacheMutated) {
    return {
      status: statusVal,
      action: 'BRIDGE_DIAGNOSTIC_PONG',
      contract_version: '2.0',
      http_status: httpStatus,
      error_code: errorCode,
      correlation_id: correlationId,
      nonce: nonce,
      challenge: challengeVal,
      responder_timestamp: new Date().toISOString(),
      request_hmac_verified: true,
      replay_cache_status: replayStatus,
      zero_business_data_writes: true,
      zero_durable_database_writes: true,
      temporary_cache_mutation: Boolean(tempCacheMutated)
    };
  };

  const rejectSigned = function (errorCode, httpStatus, replayStatus, challengeVal) {
    return ksSignBridgeDiagnosticResponse_(
      buildResponse('DIAGNOSTIC_REJECTED', httpStatus, errorCode, replayStatus, challengeVal, cacheMutationOccurred),
      sharedSecret
    );
  };

  try {
    const secretProp =
      (typeof KS_BRIDGE_SHARED_SECRET_PROP === 'string' && KS_BRIDGE_SHARED_SECRET_PROP) ||
      'SALES_APPS_SCRIPT_SHARED_SECRET';
    sharedSecret = String(PropertiesService.getScriptProperties().getProperty(secretProp) || '').trim();

    correlationId = String((req && req.correlation_id) || '').trim();
    nonce = String((req && req.nonce) || '').trim();

    const payloadObj = req && req.payload;
    if (
      payloadObj &&
      typeof payloadObj === 'object' &&
      !Array.isArray(payloadObj) &&
      typeof payloadObj.challenge === 'string' &&
      RE_CHALLENGE.test(payloadObj.challenge)
    ) {
      safeChallenge = payloadObj.challenge;
    }

    if (sharedSecret.length < 32) {
      return buildResponse('DIAGNOSTIC_REJECTED', 503, 'BRIDGE_NOT_CONFIGURED', 'SKIPPED', '', false);
    }

    if (!RE_CORR.test(correlationId) || !RE_NONCE.test(nonce)) {
      return buildResponse('DIAGNOSTIC_REJECTED', 400, 'DIAGNOSTIC_INVALID_ENVELOPE', 'SKIPPED', '', false);
    }

    const actorRole = String((req && req.actor_role) || '').trim().toUpperCase();
    if (actorRole !== 'OWNER_ADMIN') {
      return rejectSigned('DIAGNOSTIC_OWNER_ROLE_REQUIRED', 403, 'SKIPPED', safeChallenge);
    }

    const transactionId = String((req && req.transaction_id) || '').trim();
    const targetTab = String((req && req.target_tab) || '').trim();
    const attemptNumber = req ? req.attempt_number : null;
    const payloadHash = String((req && req.payload_hash) || '').trim().toLowerCase();
    const actorUserId = String((req && req.actor_user_id) || '').trim();

    if (
      transactionId !== 'DIAG-NO-TX' ||
      targetTab !== '__DIAGNOSTIC__' ||
      typeof attemptNumber !== 'number' ||
      attemptNumber !== 1 ||
      !RE_HEX64.test(payloadHash) ||
      !RE_ASCII_ACTOR.test(actorUserId)
    ) {
      return rejectSigned('DIAGNOSTIC_INVALID_ENVELOPE', 400, 'SKIPPED', safeChallenge);
    }

    if (!payloadObj || typeof payloadObj !== 'object' || Array.isArray(payloadObj)) {
      return rejectSigned('DIAGNOSTIC_INVALID_PAYLOAD', 400, 'SKIPPED', '');
    }

    const payloadKeys = Object.keys(payloadObj).sort();
    if (
      payloadKeys.length !== 2 ||
      payloadKeys[0] !== 'challenge' ||
      payloadKeys[1] !== 'diagnostic_mode' ||
      typeof payloadObj.challenge !== 'string' ||
      !RE_CHALLENGE.test(payloadObj.challenge) ||
      payloadObj.diagnostic_mode !== 'ZERO_WRITE_HMAC_PING'
    ) {
      return rejectSigned('DIAGNOSTIC_INVALID_PAYLOAD', 400, 'SKIPPED', '');
    }

    const challenge = payloadObj.challenge;

    const canonicalPayloadJson = JSON.stringify({
      action: 'BRIDGE_DIAGNOSTIC_PING',
      actor_role: 'OWNER_ADMIN',
      actor_user_id: actorUserId,
      payload: {
        challenge: challenge,
        diagnostic_mode: 'ZERO_WRITE_HMAC_PING'
      },
      target_tab: '__DIAGNOSTIC__'
    });
    const expectedPayloadHash = ksDiagnosticSha256Hex_(canonicalPayloadJson);
    if (typeof ksBridgeSafeEqual_ !== 'function' || !ksBridgeSafeEqual_(payloadHash, expectedPayloadHash)) {
      return rejectSigned('DIAGNOSTIC_PAYLOAD_HASH_MISMATCH', 400, 'SKIPPED', challenge);
    }

    let cache = null;
    try {
      if (typeof CacheService !== 'undefined' && CacheService && typeof CacheService.getScriptCache === 'function') {
        cache = CacheService.getScriptCache();
      }
    } catch (_cacheInitErr) {
      cache = null;
    }
    if (!cache || typeof cache.get !== 'function' || typeof cache.put !== 'function') {
      return rejectSigned('DIAGNOSTIC_REPLAY_CACHE_UNAVAILABLE', 503, 'UNAVAILABLE', challenge);
    }

    const cacheKey = 'KS_DIAG_NONCE_' + nonce;
    let existing = null;
    try {
      existing = cache.get(cacheKey);
    } catch (_cacheGetErr) {
      return rejectSigned('DIAGNOSTIC_REPLAY_CACHE_UNAVAILABLE', 503, 'UNAVAILABLE', challenge);
    }
    if (existing !== null && existing !== undefined) {
      return rejectSigned('DIAGNOSTIC_REPLAY_DETECTED', 409, 'REPLAY_DETECTED', challenge);
    }

    try {
      cache.put(cacheKey, '1', 660);
      cacheMutationOccurred = true;
    } catch (_cachePutErr) {
      return rejectSigned('DIAGNOSTIC_REPLAY_CACHE_UNAVAILABLE', 503, 'UNAVAILABLE', challenge);
    }

    return ksSignBridgeDiagnosticResponse_(
      buildResponse('DIAGNOSTIC_OK', 200, null, 'RECORDED_660S', challenge, cacheMutationOccurred),
      sharedSecret
    );
  } catch (_diagErr) {
    if (sharedSecret.length >= 32 && RE_CORR.test(correlationId) && RE_NONCE.test(nonce)) {
      try {
        return rejectSigned('DIAGNOSTIC_INTERNAL_ERROR', 500, 'SKIPPED', safeChallenge);
      } catch (_fallbackSignErr) {
        // Fall through to unsigned fail-closed internal error preserving cacheMutationOccurred
      }
    }
    return buildResponse(
      'DIAGNOSTIC_REJECTED',
      500,
      'DIAGNOSTIC_INTERNAL_ERROR',
      cacheMutationOccurred ? 'RECORDED_660S' : 'SKIPPED',
      safeChallenge,
      cacheMutationOccurred
    );
  }
}

function ksBridgeJson_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}