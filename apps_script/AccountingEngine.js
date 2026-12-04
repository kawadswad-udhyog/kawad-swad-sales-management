/**
 * KAWAD SWAD ERP - DOUBLE-ENTRY JOURNAL & FINANCIAL PERIOD ENGINE
 * Blueprint Version: 2.0 | Enforces POL-003, POL-004, POL-008, Section 6.3, REQ-015, REQ-072
 * Wired strictly to hydrated JournalEntries, JournalEntryLines, and FinancialPeriods headers.
 *
 * Hardened for:
 *  - Caller-held ScriptLock propagation (never releases caller lock)
 *  - Complete validate-before-first-write (lines, account codes, ChartOfAccounts, integer-paise balance, open period, sheet schemas)
 *  - Fail-closed FinancialPeriods enforcement (no silent unrestricted posting when unconfigured)
 *  - Full read-back verification including parent_record_id linkage
 *  - Append-only RECOVERY_REQUIRED quarantine on post-write failure
 *  - Standardized CONFIRMED / REJECTED / RECOVERY_REQUIRED transaction result contract
 */

/**
 * Strictly parses a YYYY-MM-DD date string or Date object into canonical YYYY-MM-DD.
 * Rejects malformed or rollover calendar dates (e.g., 2026-02-31).
 */
function ksNormalizeStrictIsoDate_(rawDate, fieldLabel) {
  const label = fieldLabel || 'date';
  if (rawDate instanceof Date) {
    if (isNaN(rawDate.getTime())) {
      throw new Error('INVALID_DATE: ' + label + ' is an invalid Date.');
    }
    const tz = (typeof KS_CONFIG !== 'undefined' && KS_CONFIG.TIMEZONE) || 'Asia/Kolkata';
    return Utilities.formatDate(rawDate, tz, 'yyyy-MM-dd');
  }
  const str = String(rawDate || '').trim();
  const m = str.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) {
    throw new Error('INVALID_DATE: ' + label + ' must be in YYYY-MM-DD format, got "' + str + '".');
  }
  const y = parseInt(m[1], 10);
  const mo = parseInt(m[2], 10);
  const d = parseInt(m[3], 10);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== (mo - 1) || dt.getUTCDate() !== d) {
    throw new Error('INVALID_DATE: ' + label + ' is not a valid calendar date: "' + str + '".');
  }
  return str;
}

/**
 * Checks whether a posting date falls inside an OPEN (non-closed) FinancialPeriod (POL-008 / Section 6.11).
 * Fails closed when FinancialPeriods is missing/empty or when the date does not match any open period,
 * unless `opts.allowUnconfiguredBootstrapPeriod === true` is explicitly passed by an authorized bootstrap test.
 *
 * @param {string} postingDateStr
 * @param {{allowUnconfiguredBootstrapPeriod?: boolean}=} opts
 */
function ksAssertOpenFinancialPeriod_(postingDateStr, opts) {
  const o = opts || {};
  const targetIso = ksNormalizeStrictIsoDate_(postingDateStr, 'record_date');
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  if (!ss) {
    throw new Error('SPREADSHEET_UNAVAILABLE: Active spreadsheet unavailable for FinancialPeriods check.');
  }
  const fpSheet = ss.getSheetByName('FinancialPeriods');
  if (!fpSheet || fpSheet.getLastRow() < 2) {
    if (o.allowUnconfiguredBootstrapPeriod === true) {
      return { period_id: 'UNCONFIGURED_BOOTSTRAP', is_closed: false, bootstrap_override: true };
    }
    throw new Error(
      'FINANCIAL_PERIOD_UNCONFIGURED: FinancialPeriods tab is missing or has no configured periods. ' +
      'Owner financial period setup is required before posting (POL-008 / Section 6.11).'
    );
  }

  const info = ksGetHeaderMap_(fpSheet, ['period_id', 'start_date', 'end_date', 'is_closed']);
  const headerMap = info.headerMap;
  const rows = fpSheet.getRange(2, 1, fpSheet.getLastRow() - 1, fpSheet.getLastColumn()).getValues();

  for (let i = 0; i < rows.length; i++) {
    const startRaw = rows[i][headerMap['start_date'] - 1];
    const endRaw = rows[i][headerMap['end_date'] - 1];
    if (!startRaw || !endRaw) continue;

    const startIso = ksNormalizeStrictIsoDate_(startRaw, 'FinancialPeriods.start_date');
    const endIso = ksNormalizeStrictIsoDate_(endRaw, 'FinancialPeriods.end_date');

    if (targetIso >= startIso && targetIso <= endIso) {
      const closedVal = String(rows[i][headerMap['is_closed'] - 1] === undefined || rows[i][headerMap['is_closed'] - 1] === null ? '' : rows[i][headerMap['is_closed'] - 1]).trim().toUpperCase();
      const statusCol = headerMap['status'] ? String(rows[i][headerMap['status'] - 1] || '').trim().toUpperCase() : '';
      const isClosed = (closedVal === 'TRUE' || closedVal === 'YES' || closedVal === '1' || closedVal === 'CLOSED' || statusCol === 'CLOSED');
      if (isClosed) {
        throw new Error(
          'CLOSED_PERIOD_VIOLATION: Date ' + targetIso + ' falls in closed period "' +
          rows[i][headerMap['period_id'] - 1] + '" (POL-008 / Section 6.11).'
        );
      }
      return { period_id: String(rows[i][headerMap['period_id'] - 1]).trim(), is_closed: false };
    }
  }

  throw new Error(
    'NO_OPEN_FINANCIAL_PERIOD: Date ' + targetIso + ' does not fall inside any configured open FinancialPeriod (POL-008).'
  );
}

/**
 * Pre-write validation of account codes against ChartOfAccounts when ChartOfAccounts is populated.
 */
function ksValidateJournalAccountCodes_(ss, accountCodes) {
  const coaSheet = ss.getSheetByName('ChartOfAccounts');
  if (!coaSheet || coaSheet.getLastRow() < 2) return;

  const info = ksGetHeaderMap_(coaSheet, []);
  const headerMap = info.headerMap;
  const codeCol = headerMap['account_code'] || headerMap['code'] || headerMap['account_id'];
  if (!codeCol) return;

  const statusCol = headerMap['status'] || 0;
  const activeCol = headerMap['active'] || headerMap['is_active'] || 0;
  const rows = coaSheet.getRange(2, 1, coaSheet.getLastRow() - 1, coaSheet.getLastColumn()).getValues();
  const byCode = {};

  for (let i = 0; i < rows.length; i++) {
    const code = String(rows[i][codeCol - 1] || '').trim();
    if (!code) continue;
    let isActive = true;
    if (statusCol) {
      const st = String(rows[i][statusCol - 1] || '').trim().toUpperCase();
      if (st && (st === 'INACTIVE' || st === 'CLOSED' || st === 'DISABLED' || st === 'ARCHIVED')) {
        isActive = false;
      }
    }
    if (activeCol) {
      const actRaw = rows[i][activeCol - 1];
      const actStr = String(actRaw === undefined || actRaw === null ? '' : actRaw).trim().toUpperCase();
      if (actRaw === false || actStr === 'FALSE' || actStr === '0' || actStr === 'NO') {
        isActive = false;
      }
    }
    byCode[code] = { active: isActive };
  }

  for (let j = 0; j < accountCodes.length; j++) {
    const code = accountCodes[j];
    if (!Object.prototype.hasOwnProperty.call(byCode, code)) {
      throw new Error('INVALID_ACCOUNT_CODE: Account code "' + code + '" does not exist in ChartOfAccounts.');
    }
    if (!byCode[code].active) {
      throw new Error('INACTIVE_ACCOUNT_CODE: Account code "' + code + '" is inactive in ChartOfAccounts.');
    }
  }
}

/**
 * Posts a balanced double-entry Journal Voucher (POL-008: Total Debit === Total Credit).
 * Note: Uses exact hydrated header spelling "journal_entrie_id" in JournalEntries.
 *
 * @param {Object} payload
 * @param {{callerHoldsLock?: boolean, actorContext?: Object, correlationId?: string, skipEngineAudit?: boolean, allowUnconfiguredBootstrapPeriod?: boolean, returnStructuredOnError?: boolean}=} opts
 */
function ksPostBalancedJournalVoucher(payload, opts) {
  const o = opts || {};
  return ksExecuteGovernedTx_({
    action: 'POST_BALANCED_JOURNAL_VOUCHER',
    primaryTable: 'JournalEntries',
    sourceFunction: 'ksPostBalancedJournalVoucher',
    nonce: payload && payload.nonce ? String(payload.nonce).trim() : '',
    expectedSteps: ['PRE_WRITE_VALIDATION', 'WRITE_JOURNAL_HEADER', 'WRITE_JOURNAL_LINES', 'AUDIT_LOG'],
    opts: o
  }, function (tx) {
    // 1. Role authorization (before any ID allocation or write)
    const ctx = ksRequireRole_(
      [KS_ROLES.OWNER_ADMIN, KS_ROLES.ACCOUNTS],
      'ksPostBalancedJournalVoucher',
      { actorContext: tx.actorContext, callerHoldsLock: true }
    );

    // 2. Complete payload validation BEFORE first write
    if (!payload || !payload.nonce || !String(payload.nonce).trim()) {
      throw new Error('MISSING_NONCE: Idempotency nonce is required.');
    }
    if (!payload.record_date) {
      throw new Error('MISSING_RECORD_DATE: record_date (YYYY-MM-DD) is required.');
    }
    const recordDate = ksNormalizeStrictIsoDate_(payload.record_date, 'record_date');
    if (!Array.isArray(payload.lines) || payload.lines.length < 2) {
      throw new Error('INSUFFICIENT_JOURNAL_LINES: A double-entry journal voucher requires at least 2 lines.');
    }

    // 3. Validate every journal line (side, positive amount, non-empty account_code, integer-paise balance)
    let totalDebitPaise = 0;
    let totalCreditPaise = 0;
    const normalizedLines = [];
    const accountCodes = [];

    for (let idx = 0; idx < payload.lines.length; idx++) {
      const line = payload.lines[idx] || {};
      const side = String(line.dr_cr || '').trim().toUpperCase();
      const amt = Number(line.amount);
      const accountCode = String(line.account_code || '').trim();
      const taxRate = line.tax_rate !== undefined && line.tax_rate !== '' ? Number(line.tax_rate) : 0;

      if (side !== 'DEBIT' && side !== 'CREDIT') {
        throw new Error('INVALID_JOURNAL_SIDE: Line ' + (idx + 1) + ': dr_cr must be DEBIT or CREDIT.');
      }
      if (!isFinite(amt) || !(amt > 0)) {
        throw new Error('INVALID_JOURNAL_AMOUNT: Line ' + (idx + 1) + ': amount must be > 0.');
      }
      if (!accountCode) {
        throw new Error('MISSING_ACCOUNT_CODE: Line ' + (idx + 1) + ': account_code is required.');
      }
      if (!isFinite(taxRate) || taxRate < 0) {
        throw new Error('INVALID_TAX_RATE: Line ' + (idx + 1) + ': tax_rate cannot be negative.');
      }

      const paise = Math.round(amt * 100);
      if (paise <= 0) {
        throw new Error('INVALID_JOURNAL_AMOUNT: Line ' + (idx + 1) + ': amount rounds to <= 0 paise.');
      }
      if (side === 'DEBIT') totalDebitPaise += paise;
      if (side === 'CREDIT') totalCreditPaise += paise;

      accountCodes.push(accountCode);
      normalizedLines.push({
        side: side,
        account_code: accountCode,
        amount: paise / 100,
        tax_rate: taxRate,
        description: String(line.description || payload.description || '').trim(),
        cost_centre: String(line.cost_centre || '').trim()
      });
    }

    if (totalDebitPaise !== totalCreditPaise) {
      throw new Error(
        'UNBALANCED_JOURNAL_VOUCHER: Debit INR ' + (totalDebitPaise / 100).toFixed(2) +
        ' != Credit INR ' + (totalCreditPaise / 100).toFixed(2) + ' (POL-008).'
      );
    }

    // 4. Enforce open FinancialPeriod, active ChartOfAccounts, and sheet schemas BEFORE allocating IDs
    const periodInfo = ksAssertOpenFinancialPeriod_(recordDate, o);
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    ksValidateJournalAccountCodes_(ss, accountCodes);
    ksVerifySheetSchema_(ss, 'JournalEntries', ['record_id', 'journal_entrie_id', 'record_date', 'amount']);
    ksVerifySheetSchema_(ss, 'JournalEntryLines', ['record_id', 'journal_entry_line_id', 'parent_record_id', 'item_id', 'line_amount']);

    // 5. All pre-write validations passed -> allocate IDs and execute verified writes under caller/tx lock
    const nowIso = ksNowIso_();
    const cleanNonce = String(payload.nonce).trim();
    const jvAlloc = tx.allocateId('JournalEntries', cleanNonce + '_JV', {
      idFieldHint: 'journal_entrie_id',
      role: 'PRIMARY'
    });
    const jvId = jvAlloc.allocated_id;
    const totalRupees = totalDebitPaise / 100;

    const jvHeader = {
      record_id: jvId,
      journal_entrie_id: jvId,
      reference_type: payload.reference_type || 'MANUAL_JV',
      reference_id: payload.reference_id || '',
      record_date: recordDate,
      description: String(payload.description || '').trim(),
      quantity: normalizedLines.length,
      unit: 'LINES',
      amount: totalRupees,
      owner_user_id: ctx.user_id,
      status: 'POSTED',
      created_at: nowIso,
      created_by: ctx.user_id,
      notes: 'Period=' + periodInfo.period_id + (payload.notes ? ' | ' + payload.notes : '')
    };

    const hdrWrite = tx.appendAndVerify(
      ss,
      'JournalEntries',
      jvHeader,
      'journal_entrie_id',
      ['journal_entrie_id', 'record_date', 'amount'],
      null,
      'WRITE_JOURNAL_HEADER'
    );

    for (let i = 0; i < normalizedLines.length; i++) {
      const nl = normalizedLines[i];
      const lineAlloc = tx.allocateId('JournalEntryLines', cleanNonce + '_JVL_' + (i + 1), {
        idFieldHint: 'journal_entry_line_id',
        parentTable: 'JournalEntries',
        parentRecordId: jvId,
        role: 'CHILD'
      });

      const lineRecord = {
        record_id: lineAlloc.allocated_id,
        journal_entry_line_id: lineAlloc.allocated_id,
        parent_record_id: jvId,
        line_number: i + 1,
        item_type: nl.side, // DEBIT or CREDIT
        item_id: nl.account_code,
        description: nl.description,
        quantity: 1,
        unit: 'INR',
        unit_rate: nl.amount,
        tax_rate: nl.tax_rate,
        line_amount: nl.side === 'DEBIT' ? nl.amount : -nl.amount, // Signed net amount for Trial Balance SUM = 0 check
        status: 'POSTED',
        created_at: nowIso,
        created_by: ctx.user_id,
        notes: nl.cost_centre
      };

      tx.appendAndVerify(
        ss,
        'JournalEntryLines',
        lineRecord,
        'journal_entry_line_id',
        ['journal_entry_line_id', 'parent_record_id', 'item_id'],
        { parentReferences: { parent_record_id: jvId } },
        'WRITE_JOURNAL_LINE_' + (i + 1)
      );
    }

    tx.writeAudit('JOURNAL_VOUCHER_POSTED', 'JournalEntries', jvId, {
      actor_user_id: ctx.user_id,
      field_changed: 'amount',
      new_value: 'INR ' + totalRupees.toFixed(2),
      reason: jvHeader.description,
      related_record_id: jvHeader.reference_id
    });

    return ksBuildStandardTxResult_({
      status: 'CONFIRMED',
      action: 'POST_BALANCED_JOURNAL_VOUCHER',
      primary_record_id: jvId,
      primary_table: 'JournalEntries',
      allocated_records: tx.allocatedRecords,
      nonce: cleanNonce,
      correlation_id: tx.correlationId,
      record: hdrWrite.record,
      verified_records: tx.verifiedRecords,
      verification_status: 'VERIFIED',
      recovery_status: 'NONE',
      message: 'Balanced journal voucher posted and verified.',
      extra: {
        journal_voucher_id: jvId,
        balanced_amount: totalRupees,
        line_count: normalizedLines.length,
        period_id: periodInfo.period_id
      }
    });
  });
}

/**
 * End-to-End Phase G Disposable-Copy Verification Test for Sales + Receipt + Double-Entry Posting.
 */
function ksRunPhaseGSalesAndAccountingTest() {
  const today = ksNowIso_().slice(0, 10);

  // 1. Create Sales Order
  const so = ksCreateSalesOrder({
    nonce: 'TEST_SO_001',
    customer_id: 'CUST-20261118-00001',
    customer_name_snapshot: 'Shree Balaji Kirana Store',
    channel_id: 'RETAIL_FIELD',
    items: [
      { product_id: 'PRD-MMP', sku: 'KS-MMP-200', product_name_snapshot: 'Moong Master Papad 200g', pack_weight_g: 200, quantity: 20, unit_price: 55 }
    ]
  });

  // 2. Issue Distinct Sales Invoice
  const inv = ksCreateSalesInvoice({
    nonce: 'TEST_INV_001',
    sales_order_id: so.sales_order_id,
    customer_id: 'CUST-20261118-00001',
    invoice_date: today,
    taxable_value: so.grand_total,
    items: [
      { item_id: 'KS-MMP-200', description: 'Moong Master Papad 200g', quantity: 20, unit: 'PKT', unit_rate: 55, line_amount: so.grand_total }
    ]
  });

  // 3. Record Customer Receipt & Invoice Allocation
  const rcpt = ksRecordCustomerReceiptAndAllocation({
    nonce: 'TEST_RCPT_001',
    customer_id: 'CUST-20261118-00001',
    sales_order_id: so.sales_order_id,
    sales_invoice_id: inv.sales_invoice_id,
    payment_date: today,
    payment_method_id: 'UPI',
    amount_received: inv.invoice_total,
    transaction_reference: 'UTR-TEST-998877'
  });

  // 4. Post Balanced Double-Entry Journal Voucher
  const jv = ksPostBalancedJournalVoucher({
    nonce: 'TEST_JV_001',
    reference_type: 'SALES_INVOICE',
    reference_id: inv.sales_invoice_id,
    record_date: today,
    description: 'Sales & UPI receipt posting for ' + inv.sales_invoice_id,
    lines: [
      { dr_cr: 'DEBIT', account_code: '1120-BANK-UPI', amount: inv.invoice_total, description: 'UPI receipt ' + rcpt.customer_payment_id },
      { dr_cr: 'CREDIT', account_code: '4100-PRODUCT-SALES', amount: inv.invoice_total, description: 'Sales revenue ' + inv.sales_invoice_id }
    ]
  });

  Logger.log('Phase G Sales & Accounting Test Passed: ' + JSON.stringify({ so: so, inv: inv, rcpt: rcpt, jv: jv }));
}