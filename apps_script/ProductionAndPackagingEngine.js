/**
 * KAWAD SWAD ERP - MANUFACTURING, QUALITY HOLD/RELEASE & PACKAGING ENGINE
 * Blueprint Version: 2.0 | Enforces POL-003..005, POL-010, POL-011, REQ-001, REQ-021..030, REQ-039
 * Wired strictly to hydrated ProductionOrders, MaterialConsumption, ProductionOutputs,
 * ProcessLosses, FinishedGoodsQualityChecks, HoldReleaseRecords, PackagingOutputs,
 * PackagingLosses, InventoryLots, and InventoryMovements headers.
 *
 * Hardened for:
 *  - Caller-held ScriptLock propagation into nested ksCreateInventoryLotAndReceipt calls
 *  - Complete validate-before-first-write (including lot existence check before writing QC row)
 *  - Read-back verification of both appended rows and updated InventoryLots.quality_status cells
 *  - Append-only RECOVERY_REQUIRED quarantine on partial-write failure
 *  - Single coherent audit record per governed transaction
 *  - Standardized CONFIRMED / REJECTED / RECOVERY_REQUIRED transaction result contract
 */

/**
 * 1. Creates a Production Order linked to an approved RecipeVersion (POL-010).
 */
function ksCreateProductionOrder(payload, opts) {
  const o = opts || {};
  return ksExecuteGovernedTx_({
    action: 'CREATE_PRODUCTION_ORDER_ENGINE',
    primaryTable: 'ProductionOrders',
    sourceFunction: 'ksCreateProductionOrder',
    nonce: payload && payload.nonce ? String(payload.nonce).trim() : '',
    expectedSteps: ['PRE_WRITE_VALIDATION', 'WRITE_PRODUCTION_ORDER', 'AUDIT_LOG'],
    opts: o
  }, function (tx) {
    const ctx = ksRequireRole_(
      [KS_ROLES.OWNER_ADMIN, KS_ROLES.PA, KS_ROLES.PRODUCTION],
      'ksCreateProductionOrder',
      { actorContext: tx.actorContext, callerHoldsLock: true }
    );

    if (!payload || !payload.nonce || !String(payload.nonce).trim()) {
      throw new Error('MISSING_NONCE: Idempotency nonce is required.');
    }
    if (!payload.product_id || !payload.recipe_id || !payload.recipe_version_id) {
      throw new Error('MISSING_RECIPE_FIELDS: product_id, recipe_id, and approved recipe_version_id are required (POL-010).');
    }
    const plannedQty = Number(payload.planned_quantity_kg);
    if (!isFinite(plannedQty) || !(plannedQty > 0)) {
      throw new Error('INVALID_PLANNED_QUANTITY: planned_quantity_kg must be > 0.');
    }

    const ss = SpreadsheetApp.getActiveSpreadsheet();
    ksVerifySheetSchema_(ss, 'ProductionOrders', ['record_id', 'production_order_id', 'product_id', 'recipe_version_id', 'planned_quantity_kg']);

    const nowIso = ksNowIso_();
    const cleanNonce = String(payload.nonce).trim();
    const poAlloc = tx.allocateId('ProductionOrders', cleanNonce + '_PO', {
      idFieldHint: 'production_order_id',
      role: 'PRIMARY'
    });
    const poId = poAlloc.allocated_id;

    const poRecord = {
      record_id: poId,
      production_order_id: poId,
      order_number: payload.order_number || poId,
      production_plan_id: payload.production_plan_id || '',
      product_id: String(payload.product_id).trim(),
      recipe_id: String(payload.recipe_id).trim(),
      recipe_version_id: String(payload.recipe_version_id).trim(),
      planned_quantity_kg: plannedQty,
      scheduled_start: payload.scheduled_start || nowIso,
      scheduled_end: payload.scheduled_end || '',
      actual_start: payload.actual_start || '',
      actual_end: '',
      supervisor_user_id: payload.supervisor_user_id || ctx.user_id,
      status: 'APPROVED',
      created_at: nowIso,
      created_by: ctx.user_id,
      notes: payload.notes || ''
    };

    const poWrite = tx.appendAndVerify(
      ss,
      'ProductionOrders',
      poRecord,
      'production_order_id',
      ['production_order_id', 'product_id', 'recipe_version_id', 'planned_quantity_kg'],
      null,
      'WRITE_PRODUCTION_ORDER'
    );

    tx.writeAudit('PRODUCTION_ORDER_CREATED', 'ProductionOrders', poId, {
      actor_user_id: ctx.user_id,
      field_changed: 'planned_quantity_kg',
      new_value: plannedQty + ' KG',
      reason: 'RecipeVersion=' + poRecord.recipe_version_id
    });

    return ksBuildStandardTxResult_({
      status: 'CONFIRMED',
      action: 'CREATE_PRODUCTION_ORDER_ENGINE',
      primary_record_id: poId,
      primary_table: 'ProductionOrders',
      allocated_records: tx.allocatedRecords,
      nonce: cleanNonce,
      correlation_id: tx.correlationId,
      record: poWrite.record,
      verified_records: tx.verifiedRecords,
      verification_status: 'VERIFIED',
      recovery_status: 'NONE',
      message: 'Production order created and verified.',
      extra: {
        production_order_id: poId,
        planned_quantity_kg: plannedQty
      }
    });
  });
}

/**
 * 2. Records Raw Material Consumption against a Production Batch & Lot,
 * and posts a PRODUCTION_ISSUE outbound movement in InventoryMovements (POL-005, REQ-026, REQ-039).
 */
function ksRecordProductionConsumption(payload, opts) {
  const o = opts || {};
  return ksExecuteGovernedTx_({
    action: 'RECORD_PRODUCTION_CONSUMPTION_ENGINE',
    primaryTable: 'MaterialConsumption',
    sourceFunction: 'ksRecordProductionConsumption',
    nonce: payload && payload.nonce ? String(payload.nonce).trim() : '',
    expectedSteps: ['PRE_WRITE_VALIDATION', 'WRITE_MATERIAL_CONSUMPTION', 'WRITE_INVENTORY_MOVEMENT', 'AUDIT_LOG'],
    opts: o
  }, function (tx) {
    const ctx = ksRequireRole_(
      [KS_ROLES.OWNER_ADMIN, KS_ROLES.PRODUCTION, KS_ROLES.STORE],
      'ksRecordProductionConsumption',
      { actorContext: tx.actorContext, callerHoldsLock: true }
    );

    if (!payload || !payload.nonce || !String(payload.nonce).trim()) {
      throw new Error('MISSING_NONCE: Idempotency nonce is required.');
    }
    if (!payload.production_batch_id || !payload.raw_material_id || !payload.inventory_lot_id) {
      throw new Error('MISSING_TRACEABILITY_FIELDS: production_batch_id, raw_material_id, and inventory_lot_id are required.');
    }

    const plannedQty = payload.planned_quantity !== undefined && payload.planned_quantity !== '' ? Number(payload.planned_quantity) : 0;
    const actualQty = Number(payload.actual_quantity);
    const unitCost = payload.unit_cost !== undefined && payload.unit_cost !== '' ? Number(payload.unit_cost) : 0;
    if (!isFinite(plannedQty) || plannedQty < 0) {
      throw new Error('INVALID_PLANNED_QUANTITY: planned_quantity cannot be negative.');
    }
    if (!isFinite(actualQty) || !(actualQty > 0)) {
      throw new Error('INVALID_ACTUAL_QUANTITY: actual_quantity must be > 0.');
    }
    if (!isFinite(unitCost) || unitCost < 0) {
      throw new Error('INVALID_UNIT_COST: unit_cost cannot be negative.');
    }
    const unit = String(payload.unit || 'KG').trim();

    const ss = SpreadsheetApp.getActiveSpreadsheet();
    ksVerifySheetSchema_(ss, 'MaterialConsumption', ['record_id', 'consumption_id', 'production_batch_id', 'actual_quantity']);
    ksVerifySheetSchema_(ss, 'InventoryMovements', ['record_id', 'movement_id', 'inventory_lot_id', 'movement_type']);

    // Verify lot has sufficient movement-led balance BEFORE allocating any IDs (POL-005)
    const lotBal = ksGetMovementLedStockBalance(payload.raw_material_id, payload.inventory_lot_id);
    if (lotBal.balance < actualQty) {
      throw new Error(
        'INSUFFICIENT_LOT_STOCK: Insufficient stock in lot ' + payload.inventory_lot_id +
        ': available=' + lotBal.balance + ', requested=' + actualQty
      );
    }

    const nowIso = ksNowIso_();
    const cleanNonce = String(payload.nonce).trim();
    const consAlloc = tx.allocateId('MaterialConsumption', cleanNonce + '_MCON', {
      idFieldHint: 'consumption_id',
      role: 'PRIMARY'
    });
    const consId = consAlloc.allocated_id;
    const movAlloc = tx.allocateId('InventoryMovements', cleanNonce + '_MOV', {
      idFieldHint: 'movement_id',
      parentTable: 'MaterialConsumption',
      parentRecordId: consId,
      role: 'CHILD'
    });
    const movId = movAlloc.allocated_id;
    const varianceQty = Math.round((actualQty - plannedQty) * 1000) / 1000;

    const consRecord = {
      record_id: consId,
      consumption_id: consId,
      production_batch_id: String(payload.production_batch_id).trim(),
      material_issue_id: payload.material_issue_id || '',
      raw_material_id: String(payload.raw_material_id).trim(),
      inventory_lot_id: String(payload.inventory_lot_id).trim(),
      planned_quantity: plannedQty,
      actual_quantity: actualQty,
      unit: unit,
      variance_quantity: varianceQty,
      recorded_by: ctx.user_id,
      status: 'POSTED',
      created_at: nowIso,
      created_by: ctx.user_id,
      notes: payload.notes || ''
    };

    const movRecord = {
      record_id: movId,
      movement_id: movId,
      movement_datetime: nowIso,
      item_type: 'RAW_MATERIAL',
      item_id: consRecord.raw_material_id,
      inventory_lot_id: consRecord.inventory_lot_id,
      movement_type: 'PRODUCTION_ISSUE',
      quantity_in: 0,
      quantity_out: actualQty,
      unit: unit,
      from_location_id: payload.warehouse_id || 'WH-MAIN',
      to_location_id: 'PRODUCTION_FLOOR',
      reference_type: 'PRODUCTION_BATCH',
      reference_id: consRecord.production_batch_id,
      unit_cost: unitCost,
      total_cost: Math.round(actualQty * unitCost * 100) / 100,
      performed_by: ctx.user_id,
      approved_by: '',
      status: 'POSTED',
      created_at: nowIso,
      created_by: ctx.user_id,
      notes: 'Consumption ' + consId
    };

    const consWrite = tx.appendAndVerify(
      ss,
      'MaterialConsumption',
      consRecord,
      'consumption_id',
      ['consumption_id', 'production_batch_id', 'actual_quantity'],
      null,
      'WRITE_MATERIAL_CONSUMPTION'
    );
    tx.appendAndVerify(
      ss,
      'InventoryMovements',
      movRecord,
      'movement_id',
      ['movement_id', 'inventory_lot_id', 'movement_type'],
      { parentReferences: { inventory_lot_id: consRecord.inventory_lot_id, reference_id: consRecord.production_batch_id } },
      'WRITE_INVENTORY_MOVEMENT'
    );

    tx.writeAudit('MATERIAL_CONSUMED', 'MaterialConsumption', consId, {
      actor_user_id: ctx.user_id,
      field_changed: 'actual_quantity',
      new_value: actualQty + ' ' + unit + ' (var=' + varianceQty + ')',
      related_record_id: movId
    });

    return ksBuildStandardTxResult_({
      status: 'CONFIRMED',
      action: 'RECORD_PRODUCTION_CONSUMPTION_ENGINE',
      primary_record_id: consId,
      primary_table: 'MaterialConsumption',
      allocated_records: tx.allocatedRecords,
      nonce: cleanNonce,
      correlation_id: tx.correlationId,
      record: consWrite.record,
      verified_records: tx.verifiedRecords,
      verification_status: 'VERIFIED',
      recovery_status: 'NONE',
      message: 'Material consumption and stock issue movement recorded and verified.',
      extra: {
        consumption_id: consId,
        movement_id: movId,
        variance_quantity: varianceQty
      }
    });
  });
}

/**
 * 3. Records Bulk Production Output & Process Loss.
 * Bulk output lot defaults to PENDING_QC (cannot be sold until Quality releases it per DB-05 & POL-011).
 * Propagates caller-held ScriptLock into nested ksCreateInventoryLotAndReceipt!
 */
function ksRecordProductionOutputAndLoss(payload, opts) {
  const o = opts || {};
  return ksExecuteGovernedTx_({
    action: 'RECORD_PRODUCTION_OUTPUT_AND_LOSS',
    primaryTable: 'ProductionOutputs',
    sourceFunction: 'ksRecordProductionOutputAndLoss',
    nonce: payload && payload.nonce ? String(payload.nonce).trim() : '',
    expectedSteps: ['PRE_WRITE_VALIDATION', 'CREATE_BULK_LOT', 'WRITE_PRODUCTION_OUTPUT', 'WRITE_PROCESS_LOSS', 'AUDIT_LOG'],
    opts: o
  }, function (tx) {
    const ctx = ksRequireRole_(
      [KS_ROLES.OWNER_ADMIN, KS_ROLES.PRODUCTION],
      'ksRecordProductionOutputAndLoss',
      { actorContext: tx.actorContext, callerHoldsLock: true }
    );

    if (!payload || !payload.nonce || !String(payload.nonce).trim()) {
      throw new Error('MISSING_NONCE: Idempotency nonce is required.');
    }
    if (!payload.production_batch_id || !payload.product_id) {
      throw new Error('MISSING_REQUIRED_FIELDS: production_batch_id and product_id are required.');
    }
    const outputQty = Number(payload.output_quantity_kg);
    if (!isFinite(outputQty) || !(outputQty > 0)) {
      throw new Error('INVALID_OUTPUT_QUANTITY: output_quantity_kg must be > 0.');
    }
    const lossQty = payload.loss_quantity_kg !== undefined && payload.loss_quantity_kg !== '' ? Number(payload.loss_quantity_kg) : 0;
    if (!isFinite(lossQty) || lossQty < 0) {
      throw new Error('INVALID_LOSS_QUANTITY: loss_quantity_kg cannot be negative.');
    }
    const unitCost = payload.unit_cost !== undefined && payload.unit_cost !== '' ? Number(payload.unit_cost) : 0;
    if (!isFinite(unitCost) || unitCost < 0) {
      throw new Error('INVALID_UNIT_COST: unit_cost cannot be negative.');
    }

    // Pre-verify ALL target sheets BEFORE first write (including nested InventoryLots & InventoryMovements)
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    ksVerifySheetSchema_(ss, 'InventoryLots', ['record_id', 'inventory_lot_id', 'item_id', 'unit']);
    ksVerifySheetSchema_(ss, 'InventoryMovements', ['record_id', 'movement_id', 'inventory_lot_id', 'movement_type']);
    ksVerifySheetSchema_(ss, 'ProductionOutputs', ['record_id', 'production_output_id', 'production_batch_id', 'output_lot_id']);
    if (lossQty > 0) {
      ksVerifySheetSchema_(ss, 'ProcessLosses', ['record_id', 'process_loss_id', 'production_batch_id', 'quantity']);
    }

    const nowIso = ksNowIso_();
    const cleanNonce = String(payload.nonce).trim();

    // Allocate primary ProductionOutputs ID first so child allocations can reference it
    const outAlloc = tx.allocateId('ProductionOutputs', cleanNonce + '_POUT', {
      idFieldHint: 'production_output_id',
      role: 'PRIMARY'
    });
    const outId = outAlloc.allocated_id;

    // Create bulk output lot in PENDING_QC status under caller-held ScriptLock (no nested lock release, no duplicate audit)
    tx.setStep('CREATE_BULK_LOT');
    const lotRes = ksCreateInventoryLotAndReceipt({
      nonce: cleanNonce + '_BULK',
      item_type: 'BULK_FG',
      item_id: payload.product_id,
      lot_number: payload.output_lot_number || ('BULK-' + payload.production_batch_id),
      quantity_received: outputQty,
      unit: 'KG',
      unit_cost: unitCost,
      quality_status: 'PENDING_QC',
      movement_type: 'PRODUCTION_OUTPUT',
      from_location_id: 'PRODUCTION_FLOOR',
      warehouse_id: payload.warehouse_id || 'WH-BULK-HOLD',
      reference_type: 'PRODUCTION_BATCH',
      reference_id: payload.production_batch_id,
      notes: 'Bulk output awaiting quality release'
    }, {
      callerHoldsLock: true,
      actorContext: ctx,
      correlationId: tx.correlationId,
      skipEngineAudit: true
    });
    tx.mergeChildResult(lotRes, 'ProductionOutputs', outId);
    tx.completedSteps.push('CREATE_BULK_LOT');

    const outRecord = {
      record_id: outId,
      production_output_id: outId,
      production_batch_id: String(payload.production_batch_id).trim(),
      product_id: String(payload.product_id).trim(),
      output_lot_id: lotRes.inventory_lot_id,
      output_type: 'BULK_FINISHED',
      quantity: outputQty,
      unit: 'KG',
      quality_status: 'PENDING_QC',
      recorded_by: ctx.user_id,
      status: 'POSTED',
      created_at: nowIso,
      created_by: ctx.user_id,
      notes: payload.notes || ''
    };

    const outWrite = tx.appendAndVerify(
      ss,
      'ProductionOutputs',
      outRecord,
      'production_output_id',
      ['production_output_id', 'production_batch_id', 'output_lot_id'],
      { parentReferences: { output_lot_id: lotRes.inventory_lot_id } },
      'WRITE_PRODUCTION_OUTPUT'
    );

    let lossId = '';
    if (lossQty > 0) {
      const lossAlloc = tx.allocateId('ProcessLosses', cleanNonce + '_PLOSS', {
        idFieldHint: 'process_loss_id',
        parentTable: 'ProductionOutputs',
        parentRecordId: outId,
        role: 'CHILD'
      });
      lossId = lossAlloc.allocated_id;
      const lossRecord = {
        record_id: lossId,
        process_loss_id: lossId,
        production_batch_id: String(payload.production_batch_id).trim(),
        process_stage: payload.loss_stage || 'DRYING_AND_MILLING',
        loss_type: payload.loss_type || 'PROCESS_WASTAGE',
        quantity: lossQty,
        unit: 'KG',
        reason: String(payload.loss_reason || 'Standard process moisture/trim loss').trim(),
        approved_by: '',
        status: 'RECORDED',
        created_at: nowIso,
        created_by: ctx.user_id,
        notes: ''
      };
      tx.appendAndVerify(
        ss,
        'ProcessLosses',
        lossRecord,
        'process_loss_id',
        ['process_loss_id', 'production_batch_id', 'quantity'],
        { parentReferences: { production_batch_id: outRecord.production_batch_id } },
        'WRITE_PROCESS_LOSS'
      );
    }

    tx.writeAudit('PRODUCTION_OUTPUT_RECORDED', 'ProductionOutputs', outId, {
      actor_user_id: ctx.user_id,
      field_changed: 'quantity',
      new_value: outputQty + ' KG (loss=' + lossQty + ' KG)',
      related_record_id: lotRes.inventory_lot_id
    });

    return ksBuildStandardTxResult_({
      status: 'CONFIRMED',
      action: 'RECORD_PRODUCTION_OUTPUT_AND_LOSS',
      primary_record_id: outId,
      primary_table: 'ProductionOutputs',
      allocated_records: tx.allocatedRecords,
      nonce: cleanNonce,
      correlation_id: tx.correlationId,
      record: outWrite.record,
      verified_records: tx.verifiedRecords,
      verification_status: 'VERIFIED',
      recovery_status: 'NONE',
      message: 'Production output, bulk lot, and optional process loss recorded and verified.',
      extra: {
        production_output_id: outId,
        output_lot_id: lotRes.inventory_lot_id,
        process_loss_id: lossId,
        quality_status: 'PENDING_QC'
      }
    });
  });
}

/**
 * 4. Independent Quality Inspection & Lot Release (POL-011 Segregation of Duties).
 * Production Supervisors cannot call this unless explicitly granted QUALITY or OWNER_ADMIN role.
 * Validates target lot exists in InventoryLots BEFORE allocating IDs or writing FinishedGoodsQualityChecks!
 */
function ksRecordQualityRelease(payload, opts) {
  const o = opts || {};
  return ksExecuteGovernedTx_({
    action: 'RECORD_QUALITY_RELEASE_ENGINE',
    primaryTable: 'FinishedGoodsQualityChecks',
    sourceFunction: 'ksRecordQualityRelease',
    nonce: payload && payload.nonce ? String(payload.nonce).trim() : '',
    expectedSteps: ['PRE_WRITE_VALIDATION', 'WRITE_QUALITY_CHECK', 'UPDATE_LOT_QUALITY_STATUS', 'AUDIT_LOG'],
    opts: o
  }, function (tx) {
    const ctx = ksRequireRole_(
      [KS_ROLES.OWNER_ADMIN, KS_ROLES.QUALITY],
      'ksRecordQualityRelease',
      { actorContext: tx.actorContext, callerHoldsLock: true }
    );

    if (!payload || !payload.nonce || !String(payload.nonce).trim()) {
      throw new Error('MISSING_NONCE: Idempotency nonce is required.');
    }
    if (!payload.product_lot_id || !String(payload.product_lot_id).trim() || !payload.release_status) {
      throw new Error('MISSING_REQUIRED_FIELDS: product_lot_id and release_status (RELEASED | ON_HOLD | REJECTED) are required.');
    }

    const decision = String(payload.release_status).trim().toUpperCase();
    if (['RELEASED', 'ON_HOLD', 'REJECTED'].indexOf(decision) === -1) {
      throw new Error('INVALID_RELEASE_STATUS: Invalid release_status: ' + decision);
    }

    const ss = SpreadsheetApp.getActiveSpreadsheet();
    ksVerifySheetSchema_(ss, 'FinishedGoodsQualityChecks', ['record_id', 'finished_qc_id', 'product_lot_id', 'release_status']);
    const lotSheet = ss.getSheetByName('InventoryLots');
    const lotInfo = ksVerifySheetSchema_(ss, 'InventoryLots', ['inventory_lot_id', 'quality_status']);
    const lotHeaderMap = lotInfo.headerMap;

    // Locate target lot row BEFORE allocating ID or writing FinishedGoodsQualityChecks!
    const targetLotId = String(payload.product_lot_id).trim();
    const lastRow = lotSheet.getLastRow();
    let targetLotRow = -1;
    let previousQualityStatus = '';
    if (lastRow >= 2) {
      const lotIds = lotSheet.getRange(2, lotHeaderMap['inventory_lot_id'], lastRow - 1, 1).getValues();
      for (let i = 0; i < lotIds.length; i++) {
        if (String(lotIds[i][0] || '').trim() === targetLotId) {
          targetLotRow = i + 2;
          previousQualityStatus = String(lotSheet.getRange(targetLotRow, lotHeaderMap['quality_status']).getValue() || '').trim();
          break;
        }
      }
    }
    if (targetLotRow === -1) {
      throw new Error('LOT_NOT_FOUND: Lot "' + targetLotId + '" not found in InventoryLots.');
    }

    // All pre-write validations passed -> allocate ID and perform verified writes
    const nowIso = ksNowIso_();
    const cleanNonce = String(payload.nonce).trim();
    const qcAlloc = tx.allocateId('FinishedGoodsQualityChecks', cleanNonce + '_FGQC', {
      idFieldHint: 'finished_qc_id',
      role: 'PRIMARY'
    });
    const qcId = qcAlloc.allocated_id;

    const qcRecord = {
      record_id: qcId,
      finished_qc_id: qcId,
      product_lot_id: targetLotId,
      check_datetime: nowIso,
      parameter_name: payload.parameter_name || 'MOISTURE_AND_SENSORY',
      measured_value: String(payload.measured_value || 'PASS').trim(),
      unit: payload.unit || '',
      result: decision === 'RELEASED' ? 'PASS' : 'FAIL',
      checked_by: ctx.user_id,
      release_status: decision,
      approved_by: ctx.user_id,
      status: 'POSTED',
      created_at: nowIso,
      created_by: ctx.user_id,
      notes: payload.notes || ''
    };

    const qcWrite = tx.appendAndVerify(
      ss,
      'FinishedGoodsQualityChecks',
      qcRecord,
      'finished_qc_id',
      ['finished_qc_id', 'product_lot_id', 'release_status'],
      { parentReferences: { product_lot_id: targetLotId } },
      'WRITE_QUALITY_CHECK'
    );

    // Update quality_status on InventoryLots and perform read-back verification
    tx.markWriteStarted('UPDATE_LOT_QUALITY_STATUS');
    lotSheet.getRange(targetLotRow, lotHeaderMap['quality_status']).setValue(decision);
    SpreadsheetApp.flush();
    const readBackStatus = String(lotSheet.getRange(targetLotRow, lotHeaderMap['quality_status']).getValue() || '').trim();
    if (readBackStatus !== decision) {
      throw new Error(
        'READBACK_VERIFICATION_FAILED: InventoryLots.quality_status mismatch for "' + targetLotId +
        '": expected "' + decision + '", got "' + readBackStatus + '".'
      );
    }
    tx.recordMutationVerified('InventoryLots', targetLotRow, targetLotId, {
      inventory_lot_id: targetLotId,
      quality_status: readBackStatus
    }, 'UPDATE_LOT_QUALITY_STATUS');

    tx.writeAudit('QUALITY_RELEASE_DECISION', 'InventoryLots', targetLotId, {
      actor_user_id: ctx.user_id,
      field_changed: 'quality_status',
      old_value: previousQualityStatus || 'PENDING_QC',
      new_value: decision,
      approved_by_user_id: ctx.user_id,
      related_record_id: qcId
    });

    return ksBuildStandardTxResult_({
      status: 'CONFIRMED',
      action: 'RECORD_QUALITY_RELEASE_ENGINE',
      primary_record_id: qcId,
      primary_table: 'FinishedGoodsQualityChecks',
      allocated_records: tx.allocatedRecords,
      nonce: cleanNonce,
      correlation_id: tx.correlationId,
      record: qcWrite.record,
      verified_records: tx.verifiedRecords,
      verification_status: 'VERIFIED',
      recovery_status: 'NONE',
      message: 'Quality release recorded and InventoryLots status updated and verified.',
      extra: {
        finished_qc_id: qcId,
        product_lot_id: targetLotId,
        release_status: decision
      }
    });
  });
}

/**
 * 5. Converts Released Bulk Lot into Packaged Retail SKUs (200g, 500g, 1000g) (Section 2.4, REQ-029).
 * Propagates caller-held ScriptLock into nested ksCreateInventoryLotAndReceipt!
 */
function ksRecordPackagingOutput(payload, opts) {
  const o = opts || {};
  return ksExecuteGovernedTx_({
    action: 'RECORD_PACKAGING_OUTPUT_ENGINE',
    primaryTable: 'PackagingOutputs',
    sourceFunction: 'ksRecordPackagingOutput',
    nonce: payload && payload.nonce ? String(payload.nonce).trim() : '',
    expectedSteps: ['PRE_WRITE_VALIDATION', 'WRITE_BULK_ISSUE_MOVEMENT', 'CREATE_PACKAGED_SKU_LOT', 'WRITE_PACKAGING_OUTPUT', 'AUDIT_LOG'],
    opts: o
  }, function (tx) {
    const ctx = ksRequireRole_(
      [KS_ROLES.OWNER_ADMIN, KS_ROLES.PACKAGING],
      'ksRecordPackagingOutput',
      { actorContext: tx.actorContext, callerHoldsLock: true }
    );

    if (!payload || !payload.nonce || !String(payload.nonce).trim()) {
      throw new Error('MISSING_NONCE: Idempotency nonce is required.');
    }
    if (!payload.packaging_batch_id || !payload.bulk_lot_id || !payload.product_id || !payload.sku) {
      throw new Error('MISSING_REQUIRED_FIELDS: packaging_batch_id, bulk_lot_id, product_id, and sku are required.');
    }

    const packWeightG = Number(payload.pack_weight_g);
    const packetCount = Number(payload.packet_count);
    const unitCost = payload.unit_cost !== undefined && payload.unit_cost !== '' ? Number(payload.unit_cost) : 0;
    if ([200, 500, 1000].indexOf(packWeightG) === -1) {
      throw new Error('INVALID_PACK_WEIGHT: Retail pack_weight_g must be 200, 500, or 1000 grams (per retail rule).');
    }
    if (!isFinite(packetCount) || !(packetCount > 0)) {
      throw new Error('INVALID_PACKET_COUNT: packet_count must be > 0.');
    }
    if (!isFinite(unitCost) || unitCost < 0) {
      throw new Error('INVALID_UNIT_COST: unit_cost cannot be negative.');
    }

    const netWeightKg = Math.round(((packWeightG * packetCount) / 1000) * 1000) / 1000;
    const ss = SpreadsheetApp.getActiveSpreadsheet();

    // Pre-verify ALL 3 target tabs BEFORE first write
    const lotSheet = ss.getSheetByName('InventoryLots');
    const lotInfo = ksVerifySheetSchema_(ss, 'InventoryLots', ['record_id', 'inventory_lot_id', 'quality_status', 'item_id', 'unit']);
    ksVerifySheetSchema_(ss, 'InventoryMovements', ['record_id', 'movement_id', 'inventory_lot_id', 'movement_type']);
    ksVerifySheetSchema_(ss, 'PackagingOutputs', ['record_id', 'packaging_output_id', 'packaging_batch_id', 'sku', 'packet_count', 'product_lot_id']);

    // Verify source bulk lot exists and is RELEASED before allocating any ID or writing PACKAGING_ISSUE
    const lotHeaderMap = lotInfo.headerMap;
    const bulkLotId = String(payload.bulk_lot_id).trim();
    const lotRowCount = Math.max(0, lotSheet.getLastRow() - 1);
    let bulkRow = null;
    if (lotRowCount > 0) {
      const lotRows = lotSheet.getRange(2, 1, lotRowCount, lotSheet.getLastColumn()).getValues();
      for (let i = 0; i < lotRows.length; i++) {
        if (String(lotRows[i][lotHeaderMap['inventory_lot_id'] - 1] || '').trim() === bulkLotId) {
          bulkRow = lotRows[i];
          break;
        }
      }
    }
    if (!bulkRow) {
      throw new Error('BULK_LOT_NOT_FOUND: Source bulk_lot_id "' + bulkLotId + '" not found.');
    }
    if (String(bulkRow[lotHeaderMap['quality_status'] - 1] || '').trim() !== 'RELEASED') {
      throw new Error('QUALITY_GATE_BLOCKED: Bulk lot "' + bulkLotId + '" is not RELEASED (DB-05 / POL-011).');
    }

    // All pre-write validations passed -> allocate IDs and perform verified writes
    const nowIso = ksNowIso_();
    const cleanNonce = String(payload.nonce).trim();
    const pkOutAlloc = tx.allocateId('PackagingOutputs', cleanNonce + '_PKOUT', {
      idFieldHint: 'packaging_output_id',
      role: 'PRIMARY'
    });
    const pkOutId = pkOutAlloc.allocated_id;

    // 1. Issue bulk weight out of InventoryMovements
    const bulkOutAlloc = tx.allocateId('InventoryMovements', cleanNonce + '_BULK_OUT', {
      idFieldHint: 'movement_id',
      parentTable: 'PackagingOutputs',
      parentRecordId: pkOutId,
      role: 'CHILD'
    });
    tx.appendAndVerify(ss, 'InventoryMovements', {
      record_id: bulkOutAlloc.allocated_id,
      movement_id: bulkOutAlloc.allocated_id,
      movement_datetime: nowIso,
      item_type: 'BULK_FG',
      item_id: String(payload.product_id).trim(),
      inventory_lot_id: bulkLotId,
      movement_type: 'PACKAGING_ISSUE',
      quantity_in: 0,
      quantity_out: netWeightKg,
      unit: 'KG',
      from_location_id: payload.from_warehouse_id || 'WH-BULK',
      to_location_id: 'PACKAGING_LINE',
      reference_type: 'PACKAGING_BATCH',
      reference_id: String(payload.packaging_batch_id).trim(),
      unit_cost: 0,
      total_cost: 0,
      performed_by: ctx.user_id,
      approved_by: '',
      status: 'POSTED',
      created_at: nowIso,
      created_by: ctx.user_id,
      notes: 'Issued for SKU ' + payload.sku
    }, 'movement_id', ['movement_id', 'inventory_lot_id'], {
      parentReferences: { inventory_lot_id: bulkLotId }
    }, 'WRITE_BULK_ISSUE_MOVEMENT');

    // 2. Create finished packaged SKU lot & movement under caller-held lock (no duplicate audit)
    tx.setStep('CREATE_PACKAGED_SKU_LOT');
    const fgLotRes = ksCreateInventoryLotAndReceipt({
      nonce: cleanNonce + '_FG_PKT',
      item_type: 'PACKAGED_SKU',
      item_id: String(payload.sku).trim(),
      lot_number: payload.fg_lot_number || ('FG-' + payload.packaging_batch_id),
      quantity_received: packetCount,
      unit: 'PKT',
      unit_cost: unitCost,
      quality_status: 'RELEASED',
      movement_type: 'PACKAGING_OUTPUT',
      from_location_id: 'PACKAGING_LINE',
      warehouse_id: payload.to_warehouse_id || 'WH-FG-MAIN',
      reference_type: 'PACKAGING_BATCH',
      reference_id: String(payload.packaging_batch_id).trim(),
      notes: 'Packaged from bulk lot ' + bulkLotId
    }, {
      callerHoldsLock: true,
      actorContext: ctx,
      correlationId: tx.correlationId,
      skipEngineAudit: true
    });
    tx.mergeChildResult(fgLotRes, 'PackagingOutputs', pkOutId);
    tx.completedSteps.push('CREATE_PACKAGED_SKU_LOT');

    // 3. Record PackagingOutputs line
    const pkWrite = tx.appendAndVerify(ss, 'PackagingOutputs', {
      record_id: pkOutId,
      packaging_output_id: pkOutId,
      packaging_batch_id: String(payload.packaging_batch_id).trim(),
      product_id: String(payload.product_id).trim(),
      sku: String(payload.sku).trim(),
      product_lot_id: fgLotRes.inventory_lot_id,
      pack_weight_g: packWeightG,
      packet_count: packetCount,
      net_weight_kg: netWeightKg,
      recorded_by: ctx.user_id,
      status: 'POSTED',
      created_at: nowIso,
      created_by: ctx.user_id,
      notes: 'Source bulk lot: ' + bulkLotId
    }, 'packaging_output_id', ['packaging_output_id', 'packaging_batch_id', 'sku', 'packet_count'], {
      parentReferences: { product_lot_id: fgLotRes.inventory_lot_id }
    }, 'WRITE_PACKAGING_OUTPUT');

    tx.writeAudit('PACKAGING_OUTPUT_RECORDED', 'PackagingOutputs', pkOutId, {
      actor_user_id: ctx.user_id,
      field_changed: 'packet_count',
      new_value: packetCount + ' PKT (' + netWeightKg + ' KG)',
      related_record_id: fgLotRes.inventory_lot_id
    });

    return ksBuildStandardTxResult_({
      status: 'CONFIRMED',
      action: 'RECORD_PACKAGING_OUTPUT_ENGINE',
      primary_record_id: pkOutId,
      primary_table: 'PackagingOutputs',
      allocated_records: tx.allocatedRecords,
      nonce: cleanNonce,
      correlation_id: tx.correlationId,
      record: pkWrite.record,
      verified_records: tx.verifiedRecords,
      verification_status: 'VERIFIED',
      recovery_status: 'NONE',
      message: 'Packaging output, bulk issue, and finished SKU lot recorded and verified.',
      extra: {
        packaging_output_id: pkOutId,
        finished_sku_lot_id: fgLotRes.inventory_lot_id,
        packet_count: packetCount,
        net_weight_kg: netWeightKg
      }
    });
  });
}

/**
 * End-to-End Phase G Disposable-Copy Verification Test for Production -> QC Release -> Packaging.
 */
function ksRunPhaseGProductionAndPackagingTest() {
  // 1. Create Production Order
  const po = ksCreateProductionOrder({
    nonce: 'TEST_PO_001',
    product_id: 'PRD-MMP',
    recipe_id: 'RCP-MMP',
    recipe_version_id: 'RCP-MMP-V1',
    planned_quantity_kg: 100
  });

  // 2. Consume 60 KG from our earlier test raw material lot (LOT-20261118-00001)
  const cons = ksRecordProductionConsumption({
    nonce: 'TEST_MCON_001',
    production_batch_id: po.production_order_id,
    raw_material_id: 'RM-TEST-MOONG-DAL',
    inventory_lot_id: 'LOT-20261118-00001',
    planned_quantity: 60,
    actual_quantity: 60,
    unit: 'KG',
    unit_cost: 92.5
  });

  // 3. Record 95 KG Bulk Production Output + 5 KG Process Loss (held as PENDING_QC)
  const out = ksRecordProductionOutputAndLoss({
    nonce: 'TEST_POUT_001',
    production_batch_id: po.production_order_id,
    product_id: 'PRD-MMP',
    output_quantity_kg: 95,
    loss_quantity_kg: 5,
    loss_stage: 'DRYING',
    loss_reason: 'Standard moisture evaporation'
  });

  // 4. Independent Quality Release of Bulk Lot
  const qc = ksRecordQualityRelease({
    nonce: 'TEST_FGQC_001',
    product_lot_id: out.output_lot_id,
    release_status: 'RELEASED',
    measured_value: 'Moisture 11.2% - PASS'
  });

  // 5. Convert 50 KG of Released Bulk Lot into 250 x 200g packets (KS-MMP-200)
  const pkg = ksRecordPackagingOutput({
    nonce: 'TEST_PKOUT_001',
    packaging_batch_id: 'PKB-TEST-001',
    bulk_lot_id: out.output_lot_id,
    product_id: 'PRD-MMP',
    sku: 'KS-MMP-200',
    pack_weight_g: 200,
    packet_count: 250
  });

  Logger.log('Phase G Production & Packaging Test Passed: ' + JSON.stringify({ po: po, cons: cons, out: out, qc: qc, pkg: pkg }));
}