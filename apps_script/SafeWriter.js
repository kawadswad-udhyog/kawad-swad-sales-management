/**
 * KAWAD SWAD ERP - SAFE HEADER-MAPPED WRITER & READ-BACK VERIFIER
 * Enforces POL-003 (No silent data loss), POL-004 (Append-only), Section 3.3 & 11.2
 */

/**
 * Normalizes a scalar value for deterministic Google Sheets read-back comparison.
 * Preserves booleans, plain decimals, dates, and strings without coercing IDs.
 */
function ksSafeNormalizeReadbackVal_(val) {
  if (typeof ksNormalizeReadbackVal_ === 'function') {
    return ksNormalizeReadbackVal_(val);
  }
  if (typeof val === 'boolean') return val ? 'true' : 'false';
  if (val === undefined || val === null) return '';
  if (val instanceof Date) return val.toISOString();
  if (typeof val === 'number') {
    if (!isFinite(val)) return String(val).trim();
    const s = String(val);
    if (s.indexOf('.') !== -1) {
      return s.replace(/0+$/, '').replace(/\.$/, '');
    }
    return s;
  }
  const str = String(val).trim();
  if (!str) return '';
  const low = str.toLowerCase();
  if (low === 'true' || low === 'false') return low;
  if (/^[+-]?(?:(?:0|[1-9]\d*)(?:\.\d+)?|\.\d+)$/.test(str)) {
    let sign = '';
    let body = str;
    if (body.charAt(0) === '+' || body.charAt(0) === '-') {
      sign = body.charAt(0) === '-' ? '-' : '';
      body = body.slice(1);
    }
    if (body.charAt(0) === '.') body = '0' + body;
    if (body.indexOf('.') !== -1) body = body.replace(/0+$/, '').replace(/\.$/, '');
    if (!body || /^0+$/.test(body)) return '0';
    return sign + body;
  }
  return str;
}

/**
 * Resolves a sheet and returns a map of { header_name: 1-based_column_index }.
 * Throws immediately if blank/duplicate headers exist or required headers are missing.
 */
function ksGetHeaderMap_(sheet, requiredHeaders) {
  if (!sheet) throw new Error('Target worksheet does not exist.');
  const lastCol = sheet.getLastColumn();
  if (lastCol === 0) throw new Error('Sheet "' + sheet.getName() + '" has no header row.');

  const rawHeaders = sheet.getRange(1, 1, 1, lastCol).getValues()[0];
  const headerMap = {};

  rawHeaders.forEach(function (h, idx) {
    const clean = String(h || '').trim();
    if (!clean) {
      throw new Error('Schema Exception: Blank header at column ' + (idx + 1) + ' in "' + sheet.getName() + '".');
    }
    if (Object.prototype.hasOwnProperty.call(headerMap, clean)) {
      throw new Error('Schema Exception: Duplicate header "' + clean + '" in "' + sheet.getName() + '".');
    }
    headerMap[clean] = idx + 1;
  });

  if (Array.isArray(requiredHeaders)) {
    requiredHeaders.forEach(function (req) {
      if (!Object.prototype.hasOwnProperty.call(headerMap, req)) {
        throw new Error('Schema Exception: Missing required header "' + req + '" in "' + sheet.getName() + '".');
      }
    });
  }

  return { headerMap: headerMap, columnCount: lastCol, headers: rawHeaders.map(function (h) { return String(h || '').trim(); }) };
}

/**
 * Pre-flight schema validator used BEFORE the first write of a multi-row transaction.
 * Verifies sheet existence, unique non-blank headers, and all required columns fail-closed.
 */
function ksVerifySheetSchema_(ss, tabName, requiredHeaders) {
  if (!ss) throw new Error('Schema Exception: Active spreadsheet is unavailable.');
  const sheet = ss.getSheetByName(tabName);
  if (!sheet) {
    throw new Error('Schema Exception: Target worksheet "' + tabName + '" does not exist.');
  }
  const req = (KS_CONFIG && KS_CONFIG.REQUIRED_HEADERS && KS_CONFIG.REQUIRED_HEADERS[tabName])
    ? Array.from(new Set([].concat(KS_CONFIG.REQUIRED_HEADERS[tabName], requiredHeaders || [])))
    : (requiredHeaders || []);
  return ksGetHeaderMap_(sheet, req);
}

/**
 * Appends a single record object mapped strictly by header name, flushes,
 * and performs FULL read-back verification of primary key, mandatory fields,
 * parent references, and all written fields (POL-003 / Section 11.2).
 *
 * @param {Spreadsheet} ss
 * @param {string} tabName
 * @param {Object} recordObj
 * @param {string} primaryKeyField
 * @param {string[]} mandatoryFields
 * @param {{parentReferences?: Object}=} verifyOpts
 */
function ksAppendAndVerifyRow_(ss, tabName, recordObj, primaryKeyField, mandatoryFields, verifyOpts) {
  const sheet = ss.getSheetByName(tabName);
  const reqHeaders = (KS_CONFIG && KS_CONFIG.REQUIRED_HEADERS && KS_CONFIG.REQUIRED_HEADERS[tabName]) || mandatoryFields || [];
  const info = ksGetHeaderMap_(sheet, reqHeaders);
  const headerMap = info.headerMap;
  const columnCount = info.columnCount;

  if (!primaryKeyField || !Object.prototype.hasOwnProperty.call(headerMap, primaryKeyField)) {
    throw new Error('Schema Exception: Primary key header "' + primaryKeyField + '" missing in "' + tabName + '".');
  }

  // Validate primary key + mandatory fields before touching the sheet
  const allMandatory = Array.from(new Set([primaryKeyField].concat(mandatoryFields || [])));
  allMandatory.forEach(function (field) {
    const val = recordObj[field];
    if (val === undefined || val === null || String(val).trim() === '') {
      throw new Error('Validation Error: Mandatory field "' + field + '" missing for "' + tabName + '".');
    }
  });

  // Validate explicit parent references before writing
  const parentRefs = (verifyOpts && verifyOpts.parentReferences && typeof verifyOpts.parentReferences === 'object')
    ? verifyOpts.parentReferences
    : null;
  if (parentRefs) {
    Object.keys(parentRefs).forEach(function (fkField) {
      const expectedParent = String(parentRefs[fkField] || '').trim();
      if (!expectedParent) {
        throw new Error('Validation Error: Parent reference "' + fkField + '" cannot be empty for "' + tabName + '".');
      }
      if (!Object.prototype.hasOwnProperty.call(headerMap, fkField)) {
        throw new Error('Schema Exception: Parent reference header "' + fkField + '" missing in "' + tabName + '".');
      }
      if (String(recordObj[fkField] || '').trim() !== expectedParent) {
        throw new Error(
          'Validation Error: Parent reference "' + fkField + '" mismatch in "' + tabName +
          '": expected "' + expectedParent + '", got "' + String(recordObj[fkField] || '') + '".'
        );
      }
    });
  }

  // Build row array aligned strictly to sheet headers
  const rowValues = new Array(columnCount).fill('');
  Object.keys(recordObj).forEach(function (key) {
    if (!Object.prototype.hasOwnProperty.call(headerMap, key)) {
      throw new Error('Schema Exception: Unknown field "' + key + '" not in "' + tabName + '" headers.');
    }
    rowValues[headerMap[key] - 1] = recordObj[key];
  });

  const targetRow = sheet.getLastRow() + 1;
  sheet.getRange(targetRow, 1, 1, columnCount).setValues([rowValues]);
  SpreadsheetApp.flush();

  // Full read-back verification (Section 11.2): PK + mandatory fields + parent references + all written fields
  const readBack = sheet.getRange(targetRow, 1, 1, columnCount).getValues()[0];
  const expectedPk = String(recordObj[primaryKeyField]).trim();
  const actualPk = String(readBack[headerMap[primaryKeyField] - 1] === undefined || readBack[headerMap[primaryKeyField] - 1] === null ? '' : readBack[headerMap[primaryKeyField] - 1]).trim();

  if (expectedPk !== actualPk) {
    throw new Error(
      'READBACK_VERIFICATION_FAILED: Primary key mismatch in "' + tabName + '" row ' + targetRow +
      ': expected ' + expectedPk + ', got ' + actualPk
    );
  }

  allMandatory.forEach(function (field) {
    const rawActual = readBack[headerMap[field] - 1];
    if (rawActual === undefined || rawActual === null || String(rawActual).trim() === '') {
      throw new Error(
        'READBACK_VERIFICATION_FAILED: Mandatory field "' + field + '" read back empty in "' + tabName + '" row ' + targetRow + '.'
      );
    }
  });

  if (parentRefs) {
    Object.keys(parentRefs).forEach(function (fkField) {
      const expectedParent = String(parentRefs[fkField]).trim();
      const actualParent = String(readBack[headerMap[fkField] - 1] === undefined || readBack[headerMap[fkField] - 1] === null ? '' : readBack[headerMap[fkField] - 1]).trim();
      if (actualParent !== expectedParent) {
        throw new Error(
          'READBACK_VERIFICATION_FAILED: Parent reference "' + fkField + '" mismatch in "' + tabName + '" row ' + targetRow +
          ': expected "' + expectedParent + '", got "' + actualParent + '".'
        );
      }
    });
  }

  Object.keys(recordObj).forEach(function (key) {
    const colIdx = headerMap[key] - 1;
    const expNorm = ksSafeNormalizeReadbackVal_(recordObj[key]);
    const actNorm = ksSafeNormalizeReadbackVal_(readBack[colIdx]);
    if (expNorm !== actNorm) {
      throw new Error(
        'READBACK_VERIFICATION_FAILED: Field "' + key + '" mismatch in "' + tabName + '" row ' + targetRow +
        ': expected "' + expNorm + '", got "' + actNorm + '".'
      );
    }
  });

  const verifiedRecord = {};
  info.headers.forEach(function (h, idx) {
    verifiedRecord[h] = readBack[idx];
  });

  return { row: targetRow, record: verifiedRecord, verified: true };
}