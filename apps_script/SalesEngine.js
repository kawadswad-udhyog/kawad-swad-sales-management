/**
 * KAWAD SWAD ERP - SALES, INVOICING, DISPATCH & RECEIPTS ENGINE
 * Blueprint Version: 2.0 | Enforces POL-003..007, REQ-002, REQ-012, REQ-019, REQ-020, REQ-040..048
 * Wired strictly to hydrated SalesOrders, SalesOrderItems, SalesInvoices, SalesInvoiceItems,
 * CustomerPayments, CustomerPaymentAllocations, and InventoryMovements headers.
 *
 * Hardened for:
 *  - Validate-before-first-write across ALL lines, amounts, and parent references BEFORE any ID allocation
 *  - Caller-held ScriptLock propagation via ksExecuteGovernedTx_
 *  - Full read-back verification including parent FK linkage
 *  - Append-only RECOVERY_REQUIRED quarantine on partial-write failure
 *  - Standardized CONFIRMED / REJECTED / RECOVERY_REQUIRED transaction result contract
 */

/**
 * Helper to verify a parent FK record exists when the referenced sheet is populated.
 */
function ksAssertForeignKeyIfPopulated_(ss, tabName, pkField, expectedId, errorCode) {
  const cleanId = String(expectedId || '').trim();
  if (!cleanId) return;
  const sh = ss.getSheetByName(tabName);
  if (!sh || sh.getLastRow() < 2) return;
  const info = ksGetHeaderMap_(sh, [pkField]);
  const vals = sh.getRange(2, info.headerMap[pkField], sh.getLastRow() - 1, 1).getValues();
  for (let i = 0; i < vals.length; i++) {
    if (String(vals[i][0] || '').trim() === cleanId) return;
  }
  throw new Error(errorCode + ': Referenced "' + pkField + '" "' + cleanId + '" not found in "' + tabName + '".');
}

/**
 * Creates a Sales Order + line items with price/tax snapshots and idempotency protection.
 * Validates EVERY line item and sheet schema BEFORE allocating any ID or writing the header.
 */
function ksCreateSalesOrder(payload, opts) {
  const o = opts || {};
  return ksExecuteGovernedTx_({
    action: 'CREATE_SALES_ORDER_ENGINE',
    primaryTable: 'SalesOrders',
    sourceFunction: 'ksCreateSalesOrder',
    nonce: payload && payload.nonce ? String(payload.nonce).trim() : '',
    expectedSteps: ['PRE_WRITE_VALIDATION', 'WRITE_SALES_ORDER_HEADER', 'WRITE_SALES_ORDER_ITEMS', 'AUDIT_LOG'],
    opts: o
  }, function (tx) {
    const ctx = ksRequireRole_(
      [KS_ROLES.OWNER_ADMIN, KS_ROLES.PA, KS_ROLES.SALES, KS_ROLES.FIELD_SALESMAN],
      'ksCreateSalesOrder',
      { actorContext: tx.actorContext, callerHoldsLock: true }
    );

    if (!payload || !payload.nonce || !String(payload.nonce).trim()) {
      throw new Error('MISSING_NONCE: Idempotency nonce is required.');
    }
    if (!payload.customer_id || !String(payload.customer_id).trim()) {
      throw new Error('MISSING_CUSTOMER_ID: customer_id is required.');
    }
    if (!Array.isArray(payload.items) || payload.items.length === 0) {
      throw new Error('MISSING_ORDER_ITEMS: At least one line item is required.');
    }

    const shippingAmt = payload.shipping_amount !== undefined && payload.shipping_amount !== '' ? Number(payload.shipping_amount) : 0;
    if (!isFinite(shippingAmt) || shippingAmt < 0) {
      throw new Error('INVALID_SHIPPING_AMOUNT: shipping_amount cannot be negative.');
    }

    // Validate ALL items before allocating ANY IDs or writing SalesOrders header
    let subtotalPaise = 0;
    let totalDiscountPaise = 0;
    let totalTaxPaise = 0;
    const validatedItems = [];

    for (let idx = 0; idx < payload.items.length; idx++) {
      const item = payload.items[idx] || {};
      const qty = Number(item.quantity);
      const unitPrice = Number(item.unit_price);
      const disc = item.discount_amount !== undefined && item.discount_amount !== '' ? Number(item.discount_amount) : 0;
      const taxRate = item.tax_rate !== undefined && item.tax_rate !== '' ? Number(item.tax_rate) : 0;

      if (!isFinite(qty) || !(qty > 0)) {
        throw new Error('INVALID_ITEM_QUANTITY: Line ' + (idx + 1) + ': quantity must be > 0.');
      }
      if (!isFinite(unitPrice) || unitPrice < 0) {
        throw new Error('INVALID_UNIT_PRICE: Line ' + (idx + 1) + ': unit_price cannot be negative.');
      }
      if (!isFinite(disc) || disc < 0) {
        throw new Error('INVALID_DISCOUNT_AMOUNT: Line ' + (idx + 1) + ': discount_amount cannot be negative.');
      }
      if (!isFinite(taxRate) || taxRate < 0) {
        throw new Error('INVALID_TAX_RATE: Line ' + (idx + 1) + ': tax_rate cannot be negative.');
      }

      const lineGrossPaise = Math.round(qty * unitPrice * 100);
      const discPaise = Math.round(disc * 100);
      if (discPaise > lineGrossPaise) {
        throw new Error('INVALID_DISCOUNT_AMOUNT: Line ' + (idx + 1) + ': discount_amount cannot exceed line gross.');
      }
      const taxablePaise = lineGrossPaise - discPaise;
      const lineTaxPaise = Math.round(taxablePaise * (taxRate / 100));
      const lineTotalPaise = taxablePaise + lineTaxPaise;

      subtotalPaise += lineGrossPaise;
      totalDiscountPaise += discPaise;
      totalTaxPaise += lineTaxPaise;

      validatedItems.push({
        product_id: String(item.product_id || '').trim(),
        sku: String(item.sku || '').trim(),
        product_name_snapshot: String(item.product_name_snapshot || '').trim(),
        pack_weight_g: Number(item.pack_weight_g) || '',
        quantity: qty,
        unit_price: unitPrice,
        discount_amount: discPaise / 100,
        tax_rate: taxRate,
        line_total: lineTotalPaise / 100,
        inventory_lot_id: String(item.inventory_lot_id || '').trim(),
        notes: item.notes || ''
      });
    }

    const ss = SpreadsheetApp.getActiveSpreadsheet();
    ksAssertForeignKeyIfPopulated_(ss, 'Customers', 'customer_id', payload.customer_id, 'INVALID_CUSTOMER_ID');
    ksVerifySheetSchema_(ss, 'SalesOrders', ['record_id', 'sales_order_id', 'customer_id', 'grand_total']);
    ksVerifySheetSchema_(ss, 'SalesOrderItems', ['record_id', 'sales_order_item_id', 'sales_order_id', 'quantity']);

    // All pre-write validation passed -> allocate IDs and write header + lines
    const nowIso = ksNowIso_();
    const cleanNonce = String(payload.nonce).trim();
    const soAlloc = tx.allocateId('SalesOrders', cleanNonce + '_SO', {
      idFieldHint: 'sales_order_id',
      role: 'PRIMARY'
    });
    const soId = soAlloc.allocated_id;

    const shippingPaise = Math.round(shippingAmt * 100);
    const grandTotal = (subtotalPaise - totalDiscountPaise + totalTaxPaise + shippingPaise) / 100;

    const soRecord = {
      record_id: soId,
      sales_order_id: soId,
      order_number: payload.order_number || soId,
      order_datetime: nowIso,
      channel_id: payload.channel_id || 'DIRECT',
      customer_id: String(payload.customer_id).trim(),
      customer_name_snapshot: String(payload.customer_name_snapshot || '').trim(),
      customer_phone_snapshot: String(payload.customer_phone_snapshot || '').trim(),
      billing_address_json: payload.billing_address_json || '',
      shipping_address_json: payload.shipping_address_json || '',
      subtotal: subtotalPaise / 100,
      discount_amount: totalDiscountPaise / 100,
      tax_amount: totalTaxPaise / 100,
      shipping_amount: shippingPaise / 100,
      grand_total: grandTotal,
      payment_status: 'UNPAID',
      fulfilment_status: 'PENDING',
      external_order_id: payload.external_order_id || '',
      status: 'CONFIRMED',
      created_at: nowIso,
      created_by: ctx.user_id,
      notes: payload.notes || ''
    };

    const hdrWrite = tx.appendAndVerify(
      ss,
      'SalesOrders',
      soRecord,
      'sales_order_id',
      ['sales_order_id', 'customer_id', 'grand_total'],
      null,
      'WRITE_SALES_ORDER_HEADER'
    );

    for (let i = 0; i < validatedItems.length; i++) {
      const vi = validatedItems[i];
      const lineAlloc = tx.allocateId('SalesOrderItems', cleanNonce + '_SOI_' + (i + 1), {
        idFieldHint: 'sales_order_item_id',
        parentTable: 'SalesOrders',
        parentRecordId: soId,
        role: 'CHILD'
      });
      const lineRecord = {
        record_id: lineAlloc.allocated_id,
        sales_order_item_id: lineAlloc.allocated_id,
        sales_order_id: soId,
        product_id: vi.product_id,
        sku: vi.sku,
        product_name_snapshot: vi.product_name_snapshot,
        pack_weight_g: vi.pack_weight_g,
        quantity: vi.quantity,
        unit_price: vi.unit_price,
        discount_amount: vi.discount_amount,
        tax_rate: vi.tax_rate,
        line_total: vi.line_total,
        inventory_lot_id: vi.inventory_lot_id,
        status: 'OPEN',
        created_at: nowIso,
        created_by: ctx.user_id,
        notes: vi.notes
      };
      tx.appendAndVerify(
        ss,
        'SalesOrderItems',
        lineRecord,
        'sales_order_item_id',
        ['sales_order_item_id', 'sales_order_id', 'quantity'],
        { parentReferences: { sales_order_id: soId } },
        'WRITE_SALES_ORDER_ITEM_' + (i + 1)
      );
    }

    tx.writeAudit('SALES_ORDER_CREATED', 'SalesOrders', soId, {
      actor_user_id: ctx.user_id,
      field_changed: 'grand_total',
      new_value: String(grandTotal),
      reason: 'Created order with ' + validatedItems.length + ' items'
    });

    return ksBuildStandardTxResult_({
      status: 'CONFIRMED',
      action: 'CREATE_SALES_ORDER_ENGINE',
      primary_record_id: soId,
      primary_table: 'SalesOrders',
      allocated_records: tx.allocatedRecords,
      nonce: cleanNonce,
      correlation_id: tx.correlationId,
      record: hdrWrite.record,
      verified_records: tx.verifiedRecords,
      verification_status: 'VERIFIED',
      recovery_status: 'NONE',
      message: 'Sales order and items created and verified.',
      extra: {
        sales_order_id: soId,
        grand_total: grandTotal,
        line_count: validatedItems.length
      }
    });
  });
}

/**
 * Issues a distinct Sales Invoice from a Sales Order (POL-007: Order != Invoice).
 * Validates parent sales_order_id, tax amounts, all line items, and target schemas BEFORE first write.
 */
function ksCreateSalesInvoice(payload, opts) {
  const o = opts || {};
  return ksExecuteGovernedTx_({
    action: 'CREATE_SALES_INVOICE_ENGINE',
    primaryTable: 'SalesInvoices',
    sourceFunction: 'ksCreateSalesInvoice',
    nonce: payload && payload.nonce ? String(payload.nonce).trim() : '',
    expectedSteps: ['PRE_WRITE_VALIDATION', 'WRITE_SALES_INVOICE_HEADER', 'WRITE_SALES_INVOICE_ITEMS', 'AUDIT_LOG'],
    opts: o
  }, function (tx) {
    const ctx = ksRequireRole_(
      [KS_ROLES.OWNER_ADMIN, KS_ROLES.PA, KS_ROLES.ACCOUNTS],
      'ksCreateSalesInvoice',
      { actorContext: tx.actorContext, callerHoldsLock: true }
    );
    if (!payload || !payload.nonce || !String(payload.nonce).trim()) {
      throw new Error('MISSING_NONCE: Idempotency nonce is required.');
    }
    if (!payload.sales_order_id || !String(payload.sales_order_id).trim() || !payload.customer_id || !String(payload.customer_id).trim()) {
      throw new Error('MISSING_REQUIRED_FIELDS: sales_order_id and customer_id are required.');
    }

    const taxable = payload.taxable_value !== undefined && payload.taxable_value !== '' ? Number(payload.taxable_value) : 0;
    const cgst = payload.cgst_amount !== undefined && payload.cgst_amount !== '' ? Number(payload.cgst_amount) : 0;
    const sgst = payload.sgst_amount !== undefined && payload.sgst_amount !== '' ? Number(payload.sgst_amount) : 0;
    const igst = payload.igst_amount !== undefined && payload.igst_amount !== '' ? Number(payload.igst_amount) : 0;
    if (!isFinite(taxable) || taxable < 0 || !isFinite(cgst) || cgst < 0 || !isFinite(sgst) || sgst < 0 || !isFinite(igst) || igst < 0) {
      throw new Error('INVALID_INVOICE_AMOUNTS: taxable_value and GST amounts must be non-negative finite numbers.');
    }

    const rawItems = Array.isArray(payload.items) ? payload.items : [];
    const validatedItems = [];
    for (let idx = 0; idx < rawItems.length; idx++) {
      const item = rawItems[idx] || {};
      const qty = Number(item.quantity);
      const unitRate = item.unit_rate !== undefined && item.unit_rate !== '' ? Number(item.unit_rate) : 0;
      const taxRate = item.tax_rate !== undefined && item.tax_rate !== '' ? Number(item.tax_rate) : 0;
      const lineAmount = item.line_amount !== undefined && item.line_amount !== '' ? Number(item.line_amount) : 0;
      if (!isFinite(qty) || !(qty > 0)) {
        throw new Error('INVALID_INVOICE_ITEM_QUANTITY: Line ' + (idx + 1) + ': quantity must be > 0.');
      }
      if (!isFinite(unitRate) || unitRate < 0 || !isFinite(taxRate) || taxRate < 0 || !isFinite(lineAmount) || lineAmount < 0) {
        throw new Error('INVALID_INVOICE_ITEM_AMOUNT: Line ' + (idx + 1) + ': unit_rate, tax_rate, and line_amount cannot be negative.');
      }
      validatedItems.push({
        item_type: item.item_type || 'PACKAGED_SKU',
        item_id: String(item.item_id || '').trim(),
        description: String(item.description || '').trim(),
        quantity: qty,
        unit: item.unit || 'PKT',
        unit_rate: unitRate,
        tax_rate: taxRate,
        line_amount: lineAmount,
        notes: item.notes || ''
      });
    }

    const ss = SpreadsheetApp.getActiveSpreadsheet();
    ksAssertForeignKeyIfPopulated_(ss, 'SalesOrders', 'sales_order_id', payload.sales_order_id, 'INVALID_SALES_ORDER_ID');
    ksAssertForeignKeyIfPopulated_(ss, 'Customers', 'customer_id', payload.customer_id, 'INVALID_CUSTOMER_ID');
    ksVerifySheetSchema_(ss, 'SalesInvoices', ['record_id', 'sales_invoice_id', 'sales_order_id', 'invoice_total']);
    if (validatedItems.length > 0) {
      ksVerifySheetSchema_(ss, 'SalesInvoiceItems', ['record_id', 'sales_invoice_item_id', 'parent_record_id']);
    }

    const nowIso = ksNowIso_();
    const cleanNonce = String(payload.nonce).trim();
    const invAlloc = tx.allocateId('SalesInvoices', cleanNonce + '_INV', {
      idFieldHint: 'sales_invoice_id',
      role: 'PRIMARY'
    });
    const invId = invAlloc.allocated_id;

    const totalTaxPaise = Math.round((cgst + sgst + igst) * 100);
    const invTotalPaise = Math.round(taxable * 100) + totalTaxPaise;
    const totalTax = totalTaxPaise / 100;
    const invTotal = invTotalPaise / 100;

    const invRecord = {
      record_id: invId,
      sales_invoice_id: invId,
      invoice_number: payload.invoice_number || invId,
      sales_order_id: String(payload.sales_order_id).trim(),
      invoice_date: payload.invoice_date || nowIso.slice(0, 10),
      customer_id: String(payload.customer_id).trim(),
      billing_gstin: payload.billing_gstin || '',
      place_of_supply: payload.place_of_supply || '',
      taxable_value: taxable,
      cgst_amount: cgst,
      sgst_amount: sgst,
      igst_amount: igst,
      total_tax: totalTax,
      invoice_total: invTotal,
      irn: payload.irn || '',
      e_way_bill_number: payload.e_way_bill_number || '',
      status: 'ISSUED',
      created_at: nowIso,
      created_by: ctx.user_id,
      notes: payload.notes || ''
    };

    const hdrWrite = tx.appendAndVerify(
      ss,
      'SalesInvoices',
      invRecord,
      'sales_invoice_id',
      ['sales_invoice_id', 'sales_order_id', 'invoice_total'],
      null,
      'WRITE_SALES_INVOICE_HEADER'
    );

    for (let i = 0; i < validatedItems.length; i++) {
      const vi = validatedItems[i];
      const itemAlloc = tx.allocateId('SalesInvoiceItems', cleanNonce + '_INVI_' + (i + 1), {
        idFieldHint: 'sales_invoice_item_id',
        parentTable: 'SalesInvoices',
        parentRecordId: invId,
        role: 'CHILD'
      });
      const lineRec = {
        record_id: itemAlloc.allocated_id,
        sales_invoice_item_id: itemAlloc.allocated_id,
        parent_record_id: invId,
        line_number: i + 1,
        item_type: vi.item_type,
        item_id: vi.item_id,
        description: vi.description,
        quantity: vi.quantity,
        unit: vi.unit,
        unit_rate: vi.unit_rate,
        tax_rate: vi.tax_rate,
        line_amount: vi.line_amount,
        status: 'ISSUED',
        created_at: nowIso,
        created_by: ctx.user_id,
        notes: vi.notes
      };
      tx.appendAndVerify(
        ss,
        'SalesInvoiceItems',
        lineRec,
        'sales_invoice_item_id',
        ['sales_invoice_item_id', 'parent_record_id'],
        { parentReferences: { parent_record_id: invId } },
        'WRITE_SALES_INVOICE_ITEM_' + (i + 1)
      );
    }

    tx.writeAudit('SALES_INVOICE_ISSUED', 'SalesInvoices', invId, {
      actor_user_id: ctx.user_id,
      field_changed: 'invoice_total',
      new_value: String(invTotal),
      related_record_id: String(payload.sales_order_id).trim()
    });

    return ksBuildStandardTxResult_({
      status: 'CONFIRMED',
      action: 'CREATE_SALES_INVOICE_ENGINE',
      primary_record_id: invId,
      primary_table: 'SalesInvoices',
      allocated_records: tx.allocatedRecords,
      nonce: cleanNonce,
      correlation_id: tx.correlationId,
      record: hdrWrite.record,
      verified_records: tx.verifiedRecords,
      verification_status: 'VERIFIED',
      recovery_status: 'NONE',
      message: 'Sales invoice issued and verified.',
      extra: {
        sales_invoice_id: invId,
        invoice_total: invTotal
      }
    });
  });
}

/**
 * Records a Customer Receipt and explicit Invoice Allocation (POL-006, REQ-020, REQ-065).
 * Validates amount_received, gateway_fee, allocated_amount <= amount_received, parent invoice FK,
 * and both target sheet schemas BEFORE allocating any ID or writing CustomerPayments!
 */
function ksRecordCustomerReceiptAndAllocation(payload, opts) {
  const o = opts || {};
  return ksExecuteGovernedTx_({
    action: 'RECORD_CUSTOMER_RECEIPT_AND_ALLOCATION',
    primaryTable: 'CustomerPayments',
    sourceFunction: 'ksRecordCustomerReceiptAndAllocation',
    nonce: payload && payload.nonce ? String(payload.nonce).trim() : '',
    expectedSteps: ['PRE_WRITE_VALIDATION', 'WRITE_CUSTOMER_PAYMENT', 'WRITE_PAYMENT_ALLOCATION', 'AUDIT_LOG'],
    opts: o
  }, function (tx) {
    const ctx = ksRequireRole_(
      [KS_ROLES.OWNER_ADMIN, KS_ROLES.PA, KS_ROLES.ACCOUNTS, KS_ROLES.FIELD_SALESMAN],
      'ksRecordCustomerReceiptAndAllocation',
      { actorContext: tx.actorContext, callerHoldsLock: true }
    );

    if (!payload || !payload.nonce || !String(payload.nonce).trim()) {
      throw new Error('MISSING_NONCE: Idempotency nonce is required.');
    }
    if (!payload.customer_id || !String(payload.customer_id).trim()) {
      throw new Error('MISSING_CUSTOMER_ID: customer_id is required.');
    }
    const amountReceived = Number(payload.amount_received);
    if (!isFinite(amountReceived) || !(amountReceived > 0)) {
      throw new Error('INVALID_AMOUNT_RECEIVED: amount_received must be > 0.');
    }
    const gatewayFee = payload.gateway_fee !== undefined && payload.gateway_fee !== '' ? Number(payload.gateway_fee) : 0;
    if (!isFinite(gatewayFee) || gatewayFee < 0) {
      throw new Error('INVALID_GATEWAY_FEE: gateway_fee cannot be negative.');
    }
    const receivedPaise = Math.round(amountReceived * 100);
    const feePaise = Math.round(gatewayFee * 100);
    if (feePaise > receivedPaise) {
      throw new Error('INVALID_GATEWAY_FEE: gateway_fee cannot exceed amount_received.');
    }

    const invoiceId = String(payload.sales_invoice_id || '').trim();
    let allocAmount = 0;
    if (invoiceId) {
      const hasExplicitAlloc = payload.allocated_amount !== undefined && payload.allocated_amount !== null && payload.allocated_amount !== '';
      allocAmount = hasExplicitAlloc ? Number(payload.allocated_amount) : amountReceived;
      if (!isFinite(allocAmount) || !(allocAmount > 0)) {
        throw new Error('INVALID_ALLOCATED_AMOUNT: allocated_amount must be > 0 when sales_invoice_id is supplied.');
      }
      const allocPaise = Math.round(allocAmount * 100);
      if (allocPaise > receivedPaise) {
        throw new Error(
          'ALLOCATION_EXCEEDS_RECEIPT: Allocated amount (' + allocAmount + ') cannot exceed received amount (' + amountReceived + ').'
        );
      }
      allocAmount = allocPaise / 100;
    }

    const ss = SpreadsheetApp.getActiveSpreadsheet();
    ksAssertForeignKeyIfPopulated_(ss, 'Customers', 'customer_id', payload.customer_id, 'INVALID_CUSTOMER_ID');
    if (invoiceId) {
      ksAssertForeignKeyIfPopulated_(ss, 'SalesInvoices', 'sales_invoice_id', invoiceId, 'INVALID_SALES_INVOICE_ID');
    }
    ksVerifySheetSchema_(ss, 'CustomerPayments', ['record_id', 'customer_payment_id', 'customer_id', 'amount_received']);
    if (invoiceId) {
      ksVerifySheetSchema_(ss, 'CustomerPaymentAllocations', ['record_id', 'customer_payment_allocation_id', 'reference_id', 'reference_number', 'amount']);
    }

    // All pre-write validations passed -> allocate IDs and perform verified writes
    const nowIso = ksNowIso_();
    const cleanNonce = String(payload.nonce).trim();
    const rcptAlloc = tx.allocateId('CustomerPayments', cleanNonce + '_RCPT', {
      idFieldHint: 'customer_payment_id',
      role: 'PRIMARY'
    });
    const rcptId = rcptAlloc.allocated_id;
    const netSettlement = (receivedPaise - feePaise) / 100;

    const rcptRecord = {
      record_id: rcptId,
      customer_payment_id: rcptId,
      customer_id: String(payload.customer_id).trim(),
      sales_order_id: payload.sales_order_id || '',
      sales_invoice_id: invoiceId,
      payment_date: payload.payment_date || nowIso.slice(0, 10),
      payment_method_id: payload.payment_method_id || 'CASH',
      amount_received: receivedPaise / 100,
      transaction_reference: payload.transaction_reference || '',
      gateway_fee: feePaise / 100,
      net_settlement: netSettlement,
      status: payload.status || 'COMPLETED',
      created_at: nowIso,
      created_by: ctx.user_id,
      notes: payload.notes || ''
    };

    const payWrite = tx.appendAndVerify(
      ss,
      'CustomerPayments',
      rcptRecord,
      'customer_payment_id',
      ['customer_payment_id', 'customer_id', 'amount_received'],
      null,
      'WRITE_CUSTOMER_PAYMENT'
    );

    let allocId = '';
    if (invoiceId) {
      const aAlloc = tx.allocateId('CustomerPaymentAllocations', cleanNonce + '_RCPTA', {
        idFieldHint: 'customer_payment_allocation_id',
        parentTable: 'CustomerPayments',
        parentRecordId: rcptId,
        role: 'CHILD'
      });
      allocId = aAlloc.allocated_id;

      const allocRecord = {
        record_id: allocId,
        customer_payment_allocation_id: allocId,
        party_type: 'CUSTOMER',
        party_id: String(payload.customer_id).trim(),
        reference_type: 'SALES_INVOICE',
        reference_id: invoiceId,
        transaction_date: rcptRecord.payment_date,
        payment_method: rcptRecord.payment_method_id,
        amount: allocAmount,
        reference_number: rcptId,
        recorded_by: ctx.user_id,
        status: 'ALLOCATED',
        created_at: nowIso,
        created_by: ctx.user_id,
        notes: payload.notes || ''
      };
      tx.appendAndVerify(
        ss,
        'CustomerPaymentAllocations',
        allocRecord,
        'customer_payment_allocation_id',
        ['customer_payment_allocation_id', 'reference_id', 'amount'],
        { parentReferences: { reference_id: invoiceId, reference_number: rcptId } },
        'WRITE_PAYMENT_ALLOCATION'
      );
    }

    tx.writeAudit('CUSTOMER_RECEIPT_RECORDED', 'CustomerPayments', rcptId, {
      actor_user_id: ctx.user_id,
      field_changed: 'amount_received',
      new_value: String(rcptRecord.amount_received),
      related_record_id: invoiceId || payload.sales_order_id || ''
    });

    return ksBuildStandardTxResult_({
      status: 'CONFIRMED',
      action: 'RECORD_CUSTOMER_RECEIPT_AND_ALLOCATION',
      primary_record_id: rcptId,
      primary_table: 'CustomerPayments',
      allocated_records: tx.allocatedRecords,
      nonce: cleanNonce,
      correlation_id: tx.correlationId,
      record: payWrite.record,
      verified_records: tx.verifiedRecords,
      verification_status: 'VERIFIED',
      recovery_status: 'NONE',
      message: 'Customer receipt and allocation recorded and verified.',
      extra: {
        customer_payment_id: rcptId,
        allocation_id: allocId,
        net_settlement: netSettlement
      }
    });
  });
}