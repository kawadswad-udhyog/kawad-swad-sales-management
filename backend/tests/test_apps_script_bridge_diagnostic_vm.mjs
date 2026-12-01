/**
 * Kawad Swad ERP — Mission 20 Apps Script Diagnostic VM Verification Suite
 *
 * Executes ACTUAL repository Apps Script source files inside Node vm.runInContext():
 *   1. apps_script/Config.js
 *   2. apps_script/SafeWriter.js
 *   3. apps_script/IdAllocator.js
 *   4. apps_script/AuditAndExceptions.js
 *   5. apps_script/BootstrapOwnerHandler.js
 *   6. apps_script/WebAppBridge_BootstrapIntegration.js  (UNMODIFIED real ksVerifySignedBridgeEnvelope_)
 *   7. apps_script/WebAppBridge.js
 *
 * Uses Node `crypto` to emulate Google Apps Script Utilities.computeHmacSha256Signature()
 * and Utilities.computeDigest(SHA_256, ...) returning signed int8 byte arrays.
 *
 * Covers all 18 approved Mission 18/19/20 VM test cases + strict zero-write / zero-log spies.
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const ROOT = path.resolve(process.cwd());
const APPS_SCRIPT_DIR = path.join(ROOT, 'apps_script');

const SOURCE_FILES = [
  ['Config.js', fs.readFileSync(path.join(APPS_SCRIPT_DIR, 'Config.js'), 'utf8')],
  ['SafeWriter.js', fs.readFileSync(path.join(APPS_SCRIPT_DIR, 'SafeWriter.js'), 'utf8')],
  ['IdAllocator.js', fs.readFileSync(path.join(APPS_SCRIPT_DIR, 'IdAllocator.js'), 'utf8')],
  ['AuditAndExceptions.js', fs.readFileSync(path.join(APPS_SCRIPT_DIR, 'AuditAndExceptions.js'), 'utf8')],
  ['BootstrapOwnerHandler.js', fs.readFileSync(path.join(APPS_SCRIPT_DIR, 'BootstrapOwnerHandler.js'), 'utf8')],
  ['WebAppBridge_BootstrapIntegration.js', fs.readFileSync(path.join(APPS_SCRIPT_DIR, 'WebAppBridge_BootstrapIntegration.js'), 'utf8')],
  ['WebAppBridge.js', fs.readFileSync(path.join(APPS_SCRIPT_DIR, 'WebAppBridge.js'), 'utf8')],
];

const SHARED_SECRET = 'KsAppsScriptDiagnosticSharedSecret2026!@#887766554433';

function toSignedGasBytes(buf) {
  return Array.from(buf).map((b) => (b > 127 ? b - 256 : b));
}

function computeFiveFieldPayloadHash({
  action = 'BRIDGE_DIAGNOSTIC_PING',
  actor_role = 'OWNER_ADMIN',
  actor_user_id = 'USR-20261128-00001',
  challenge,
  diagnostic_mode = 'ZERO_WRITE_HMAC_PING',
  target_tab = '__DIAGNOSTIC__',
}) {
  const canonicalPayload = JSON.stringify({
    action,
    actor_role,
    actor_user_id,
    payload: {
      challenge,
      diagnostic_mode,
    },
    target_tab,
  });
  return crypto.createHash('sha256').update(canonicalPayload, 'utf8').digest('hex');
}

function computeExpectedResponseSignature(respObj, secret = SHARED_SECRET) {
  const errorToken = respObj.error_code === null ? 'NONE' : String(respObj.error_code);
  const canonical = [
    respObj.action,
    respObj.contract_version,
    respObj.status,
    errorToken,
    respObj.correlation_id,
    respObj.nonce,
    respObj.challenge,
    respObj.responder_timestamp,
    respObj.request_hmac_verified ? 'true' : 'false',
    respObj.replay_cache_status,
  ].join('|');
  return crypto.createHmac('sha256', Buffer.from(secret, 'utf8')).update(Buffer.from(canonical, 'utf8')).digest('hex');
}

function createDiagnosticGasVm(opts = {}) {
  const spies = {
    spreadsheetReads: 0,
    spreadsheetWrites: 0,
    lockCalls: 0,
    propertiesWrites: 0,
    propertiesReadKeys: [],
    bootstrapPropReads: 0,
    bootstrapPropWrites: 0,
    governedWriteCalls: 0,
    targetTabValidationCalls: 0,
    bootstrapDispatchCalls: 0,
    consoleLogCalls: 0,
    loggerLogCalls: 0,
    cacheGets: [],
    cachePuts: [],
  };

  const propMap = new Map();
  if (opts.seedSecret !== false) {
    propMap.set('SALES_APPS_SCRIPT_SHARED_SECRET', opts.sharedSecret ?? SHARED_SECRET);
  }
  // Seed protected bootstrap recovery state to verify zero reads/writes
  propMap.set('KS_OWNER_BOOTSTRAP_RECOVERY_REQUIRED', 'true');
  propMap.set('KS_OWNER_BOOTSTRAP_RECOVERY_REASON', 'BOOTSTRAP_READBACK_VERIFICATION_FAILED');

  const cacheStore = new Map();
  const scriptCache = {
    get(key) {
      spies.cacheGets.push(key);
      if (opts.cacheGetThrows) {
        throw new Error('Simulated CacheService.get outage');
      }
      return cacheStore.has(key) ? cacheStore.get(key) : null;
    },
    put(key, val, ttl) {
      spies.cachePuts.push({ key, val, ttl });
      if (opts.cachePutThrows) {
        throw new Error('Simulated CacheService.put outage');
      }
      cacheStore.set(key, String(val));
    },
  };

  const sandbox = {
    console: {
      log() { spies.consoleLogCalls++; },
      warn() { spies.consoleLogCalls++; },
      error() { spies.consoleLogCalls++; },
      info() { spies.consoleLogCalls++; },
    },
    Logger: {
      log() { spies.loggerLogCalls++; },
    },
    Date,
    Math,
    JSON,
    Object,
    Array,
    String,
    Number,
    Boolean,
    RegExp,
    Error,
    parseInt,
    isNaN,
    LockService: {
      getScriptLock() {
        return {
          tryLock() { spies.lockCalls++; return true; },
          waitLock() { spies.lockCalls++; },
          hasLock() { return false; },
          releaseLock() { spies.lockCalls++; },
        };
      },
    },
    SpreadsheetApp: {
      getActiveSpreadsheet() {
        spies.spreadsheetReads++;
        throw new Error('FORBIDDEN: Diagnostic must never access SpreadsheetApp');
      },
      flush() {
        spies.spreadsheetWrites++;
        throw new Error('FORBIDDEN: Diagnostic must never flush SpreadsheetApp');
      },
    },
    PropertiesService: {
      getScriptProperties() {
        return {
          getProperty(k) {
            spies.propertiesReadKeys.push(k);
            if (String(k).startsWith('KS_OWNER_BOOTSTRAP_')) {
              spies.bootstrapPropReads++;
            }
            if (opts.throwOnSecondSecretRead && k === 'SALES_APPS_SCRIPT_SHARED_SECRET') {
              const count = spies.propertiesReadKeys.filter((x) => x === k).length;
              if (count >= 2) {
                throw new Error('Simulated internal failure inside diagnostic handler');
              }
            }
            return propMap.has(k) ? propMap.get(k) : null;
          },
          setProperty(k, v) {
            spies.propertiesWrites++;
            if (String(k).startsWith('KS_OWNER_BOOTSTRAP_')) spies.bootstrapPropWrites++;
            propMap.set(k, String(v));
          },
          setProperties(obj) {
            spies.propertiesWrites++;
            for (const k of Object.keys(obj || {})) {
              if (String(k).startsWith('KS_OWNER_BOOTSTRAP_')) spies.bootstrapPropWrites++;
            }
          },
          deleteProperty(k) {
            spies.propertiesWrites++;
            if (String(k).startsWith('KS_OWNER_BOOTSTRAP_')) spies.bootstrapPropWrites++;
          },
        };
      },
    },
    CacheService: {
      getScriptCache() {
        if (opts.cacheNull) return null;
        if (opts.cacheInitThrows) throw new Error('Simulated CacheService.getScriptCache outage');
        return scriptCache;
      },
    },
    ContentService: {
      MimeType: { JSON: 'application/json' },
      createTextOutput(str) {
        return {
          _text: str,
          setMimeType() { return this; },
          getContent() { return this._text; },
        };
      },
    },
    Utilities: {
      Charset: { UTF_8: 'utf8' },
      DigestAlgorithm: { SHA_256: 'SHA_256' },
      computeDigest(alg, input, _charset) {
        assert.equal(alg, 'SHA_256');
        const buf = crypto.createHash('sha256').update(Buffer.from(String(input), 'utf8')).digest();
        return toSignedGasBytes(buf);
      },
      computeHmacSha256Signature(msg, secret, _charset) {
        const buf = crypto
          .createHmac('sha256', Buffer.from(String(secret), 'utf8'))
          .update(Buffer.from(String(msg), 'utf8'))
          .digest();
        return toSignedGasBytes(buf);
      },
    },
  };

  const ctx = vm.createContext(sandbox);
  for (const [fname, code] of SOURCE_FILES) {
    vm.runInContext(code, ctx, { filename: fname });
  }

  // Wrap governed/tab/bootstrap functions with spy counters while keeping ksVerifySignedBridgeEnvelope_ 100% REAL & UNMODIFIED
  const origRoute = ctx.ksRouteGovernedWrite_;
  ctx.ksRouteGovernedWrite_ = function (...args) {
    spies.governedWriteCalls++;
    return origRoute.apply(this, args);
  };
  const origTabCheck = ctx.ksValidateBridgeTargetTab_;
  ctx.ksValidateBridgeTargetTab_ = function (...args) {
    spies.targetTabValidationCalls++;
    return origTabCheck.apply(this, args);
  };
  const origBoot = ctx.ksDispatchBootstrapFirstOwner_;
  ctx.ksDispatchBootstrapFirstOwner_ = function (...args) {
    spies.bootstrapDispatchCalls++;
    return origBoot.apply(this, args);
  };

  return { ctx, spies, propMap, cacheStore };
}

function buildDiagnosticEvent(overrides = {}) {
  const challenge = overrides.challenge ?? 'CHG-' + crypto.randomBytes(16).toString('hex');
  const nonce = overrides.nonce ?? 'DIAG-' + crypto.randomBytes(16).toString('hex');
  const correlation_id = overrides.correlation_id ?? 'DIAG-CORR-' + crypto.randomBytes(8).toString('hex');
  const actor_user_id = overrides.actor_user_id ?? 'USR-20261128-00001';
  const actor_role = overrides.actor_role ?? 'OWNER_ADMIN';
  const action = overrides.action ?? 'BRIDGE_DIAGNOSTIC_PING';
  const target_tab = overrides.target_tab ?? '__DIAGNOSTIC__';
  const transaction_id = overrides.transaction_id ?? 'DIAG-NO-TX';
  const attempt_number = overrides.attempt_number ?? 1;
  const payload = overrides.payload ?? {
    challenge,
    diagnostic_mode: 'ZERO_WRITE_HMAC_PING',
  };
  const payload_hash =
    overrides.payload_hash ??
    computeFiveFieldPayloadHash({
      action,
      actor_role,
      actor_user_id,
      challenge,
      diagnostic_mode: payload.diagnostic_mode ?? 'ZERO_WRITE_HMAC_PING',
      target_tab,
    });

  const envelope = {
    action,
    actor_role,
    actor_user_id,
    attempt_number,
    correlation_id,
    nonce,
    payload,
    payload_hash,
    target_tab,
    timestamp: overrides.timestamp ?? new Date().toISOString(),
    transaction_id,
  };

  if (overrides.deleteEnvelopeField) {
    delete envelope[overrides.deleteEnvelopeField];
  }

  const canonical = overrides.canonicalOverride ?? JSON.stringify(envelope);
  const sig =
    overrides.signature ??
    crypto.createHmac('sha256', SHARED_SECRET).update(canonical, 'utf8').digest('hex');

  const wire = {
    ...envelope,
    contract_version: overrides.contract_version ?? '2.0',
    signature_alg: overrides.signature_alg ?? 'HMAC-SHA-256',
    signature: sig,
    canonical_envelope: canonical,
    ...(overrides.outerTamper || {}),
  };

  return {
    event: { postData: { contents: JSON.stringify(wire) } },
    meta: { challenge, nonce, correlation_id, payload_hash, wire },
  };
}

function invokeDoPost(ctx, event) {
  const out = ctx.doPost(event);
  return JSON.parse(out.getContent());
}

function assertStrictZeroWrites(spies, label) {
  assert.equal(spies.spreadsheetReads, 0, `${label}: SpreadsheetApp reads must be 0`);
  assert.equal(spies.spreadsheetWrites, 0, `${label}: SpreadsheetApp writes must be 0`);
  assert.equal(spies.lockCalls, 0, `${label}: LockService calls must be 0`);
  assert.equal(spies.propertiesWrites, 0, `${label}: ScriptProperties writes must be 0`);
  assert.equal(spies.bootstrapPropReads, 0, `${label}: KS_OWNER_BOOTSTRAP_* reads must be 0`);
  assert.equal(spies.bootstrapPropWrites, 0, `${label}: KS_OWNER_BOOTSTRAP_* writes must be 0`);
  for (const key of spies.propertiesReadKeys) {
    assert.equal(
      key,
      'SALES_APPS_SCRIPT_SHARED_SECRET',
      `${label}: Unexpected ScriptProperties read: ${key}`
    );
  }
  assert.equal(spies.governedWriteCalls, 0, `${label}: ksRouteGovernedWrite_ calls must be 0`);
  assert.equal(spies.targetTabValidationCalls, 0, `${label}: ksValidateBridgeTargetTab_ calls must be 0`);
  assert.equal(spies.bootstrapDispatchCalls, 0, `${label}: ksDispatchBootstrapFirstOwner_ calls must be 0`);
  assert.equal(spies.consoleLogCalls, 0, `${label}: console.log calls must be 0`);
  assert.equal(spies.loggerLogCalls, 0, `${label}: Logger.log calls must be 0`);
}

// ============================================================================
// VM-01: Valid signed diagnostic -> DIAGNOSTIC_OK + verified response signature
// ============================================================================
{
  const { ctx, spies } = createDiagnosticGasVm();
  const { event, meta } = buildDiagnosticEvent();
  const res = invokeDoPost(ctx, event);

  assert.equal(res.status, 'DIAGNOSTIC_OK');
  assert.equal(res.action, 'BRIDGE_DIAGNOSTIC_PONG');
  assert.equal(res.contract_version, '2.0');
  assert.equal(res.http_status, 200);
  assert.equal(res.error_code, null);
  assert.equal(res.correlation_id, meta.correlation_id);
  assert.equal(res.nonce, meta.nonce);
  assert.equal(res.challenge, meta.challenge);
  assert.equal(res.request_hmac_verified, true);
  assert.equal(res.replay_cache_status, 'RECORDED_660S');
  assert.equal(res.zero_business_data_writes, true);
  assert.equal(res.zero_durable_database_writes, true);
  assert.equal(res.temporary_cache_mutation, true);
  assert.equal(res.response_signature, computeExpectedResponseSignature(res));
  assertStrictZeroWrites(spies, 'VM-01');
  console.log('PASS VM-01: Valid signed diagnostic + response HMAC verified');
}

// ============================================================================
// VM-02: Tampered HMAC -> unsigned INVALID_SIGNATURE from real verifier
// ============================================================================
{
  const { ctx, spies } = createDiagnosticGasVm();
  const { event } = buildDiagnosticEvent({ signature: '0'.repeat(64) });
  const res = invokeDoPost(ctx, event);
  assert.equal(res.status, 'REJECTED');
  assert.equal(res.error_code, 'INVALID_SIGNATURE');
  assert.equal(res.response_signature, undefined);
  assertStrictZeroWrites(spies, 'VM-02');
  console.log('PASS VM-02: Tampered HMAC rejected unsigned by real verifier');
}

// ============================================================================
// VM-03: Tampered canonical_envelope -> unsigned rejection from real verifier
// ============================================================================
{
  const { ctx, spies } = createDiagnosticGasVm();
  const { event } = buildDiagnosticEvent({ canonicalOverride: '{"tampered":true}' });
  const res = invokeDoPost(ctx, event);
  assert.equal(res.status, 'REJECTED');
  assert.equal(res.response_signature, undefined);
  assertStrictZeroWrites(spies, 'VM-03');
  console.log('PASS VM-03: Tampered canonical_envelope rejected unsigned');
}

// ============================================================================
// VM-04: Outer/inner envelope mismatch -> OUTER_ENVELOPE_TAMPER_DETECTED
// ============================================================================
{
  const { ctx, spies } = createDiagnosticGasVm();
  const { event } = buildDiagnosticEvent({ outerTamper: { nonce: 'DIAG-' + 'f'.repeat(32) } });
  const res = invokeDoPost(ctx, event);
  assert.equal(res.status, 'REJECTED');
  assert.equal(res.error_code, 'OUTER_ENVELOPE_TAMPER_DETECTED');
  assert.equal(res.response_signature, undefined);
  assertStrictZeroWrites(spies, 'VM-04');
  console.log('PASS VM-04: Outer/inner envelope mismatch rejected unsigned');
}

// ============================================================================
// VM-05: Missing required field -> unsigned rejection
// ============================================================================
{
  const { ctx, spies } = createDiagnosticGasVm();
  const { event } = buildDiagnosticEvent({ deleteEnvelopeField: 'actor_user_id' });
  const res = invokeDoPost(ctx, event);
  assert.equal(res.status, 'REJECTED');
  assert.equal(res.response_signature, undefined);
  assertStrictZeroWrites(spies, 'VM-05');
  console.log('PASS VM-05: Missing required field rejected unsigned');
}

// ============================================================================
// VM-06: Invalid contract_version -> UNSUPPORTED_CONTRACT_VERSION
// ============================================================================
{
  const { ctx, spies } = createDiagnosticGasVm();
  const { event } = buildDiagnosticEvent({ contract_version: '1.0' });
  const res = invokeDoPost(ctx, event);
  assert.equal(res.status, 'REJECTED');
  assert.equal(res.error_code, 'UNSUPPORTED_CONTRACT_VERSION');
  assert.equal(res.response_signature, undefined);
  assertStrictZeroWrites(spies, 'VM-06');
  console.log('PASS VM-06: Invalid contract_version rejected unsigned');
}

// ============================================================================
// VM-07: Stale timestamp (> 300s skew) -> ENVELOPE_TIMESTAMP_SKEW_EXCEEDED
// ============================================================================
{
  const { ctx, spies } = createDiagnosticGasVm();
  const stale = new Date(Date.now() - 10 * 60 * 1000).toISOString();
  const { event } = buildDiagnosticEvent({ timestamp: stale });
  const res = invokeDoPost(ctx, event);
  assert.equal(res.status, 'REJECTED');
  assert.equal(res.error_code, 'ENVELOPE_TIMESTAMP_SKEW_EXCEEDED');
  assert.equal(res.response_signature, undefined);
  assertStrictZeroWrites(spies, 'VM-07');
  console.log('PASS VM-07: Stale timestamp rejected unsigned');
}

// ============================================================================
// VM-08: Invalid action does NOT enter diagnostic handler (hits tab guard)
// ============================================================================
{
  const { ctx, spies } = createDiagnosticGasVm();
  const { event } = buildDiagnosticEvent({ action: 'UNKNOWN_NON_DIAGNOSTIC_ACTION' });
  const res = invokeDoPost(ctx, event);
  assert.equal(res.status, 'REJECTED');
  assert.notEqual(res.action, 'BRIDGE_DIAGNOSTIC_PONG');
  assert.equal(spies.targetTabValidationCalls, 1);
  assert.equal(spies.governedWriteCalls, 0);
  assert.equal(spies.lockCalls, 0);
  console.log('PASS VM-08: Non-diagnostic action bypassed diagnostic handler cleanly');
}

// ============================================================================
// VM-09: Invalid payload_hash with valid HMAC -> SIGNED DIAGNOSTIC_PAYLOAD_HASH_MISMATCH
// ============================================================================
{
  const { ctx, spies } = createDiagnosticGasVm();
  const { event, meta } = buildDiagnosticEvent({ payload_hash: 'a'.repeat(64) });
  const res = invokeDoPost(ctx, event);
  assert.equal(res.status, 'DIAGNOSTIC_REJECTED');
  assert.equal(res.error_code, 'DIAGNOSTIC_PAYLOAD_HASH_MISMATCH');
  assert.equal(res.replay_cache_status, 'SKIPPED');
  assert.equal(res.challenge, meta.challenge);
  assert.equal(res.response_signature, computeExpectedResponseSignature(res));
  assert.equal(spies.cachePuts.length, 0);
  assertStrictZeroWrites(spies, 'VM-09');
  console.log('PASS VM-09: Invalid payload_hash returned SIGNED DIAGNOSTIC_PAYLOAD_HASH_MISMATCH');
}

// ============================================================================
// VM-10: Invalid challenge / extra payload key -> SIGNED DIAGNOSTIC_INVALID_PAYLOAD
// ============================================================================
{
  const { ctx, spies } = createDiagnosticGasVm();
  const { event } = buildDiagnosticEvent({
    payload: { challenge: 'CHG-NOT-HEX', diagnostic_mode: 'ZERO_WRITE_HMAC_PING' },
    payload_hash: 'b'.repeat(64),
  });
  const res = invokeDoPost(ctx, event);
  assert.equal(res.status, 'DIAGNOSTIC_REJECTED');
  assert.equal(res.error_code, 'DIAGNOSTIC_INVALID_PAYLOAD');
  assert.equal(res.replay_cache_status, 'SKIPPED');
  assert.equal(res.challenge, '');
  assert.equal(res.response_signature, computeExpectedResponseSignature(res));
  assertStrictZeroWrites(spies, 'VM-10');
  console.log('PASS VM-10: Invalid challenge returned SIGNED DIAGNOSTIC_INVALID_PAYLOAD');
}

// ============================================================================
// VM-11: Non-OWNER_ADMIN actor_role -> SIGNED DIAGNOSTIC_OWNER_ROLE_REQUIRED
// ============================================================================
{
  const { ctx, spies } = createDiagnosticGasVm();
  const { event } = buildDiagnosticEvent({ actor_role: 'ACCOUNTS' });
  const res = invokeDoPost(ctx, event);
  assert.equal(res.status, 'DIAGNOSTIC_REJECTED');
  assert.equal(res.error_code, 'DIAGNOSTIC_OWNER_ROLE_REQUIRED');
  assert.equal(res.http_status, 403);
  assert.equal(res.replay_cache_status, 'SKIPPED');
  assert.equal(res.response_signature, computeExpectedResponseSignature(res));
  assertStrictZeroWrites(spies, 'VM-11');
  console.log('PASS VM-11: Non-OWNER_ADMIN role returned SIGNED DIAGNOSTIC_OWNER_ROLE_REQUIRED');
}

// ============================================================================
// VM-12: First nonce insertion records exact key KS_DIAG_NONCE_<nonce>, '1', TTL=660
// ============================================================================
{
  const { ctx, spies } = createDiagnosticGasVm();
  const { event, meta } = buildDiagnosticEvent();
  const res = invokeDoPost(ctx, event);
  assert.equal(res.status, 'DIAGNOSTIC_OK');
  assert.equal(spies.cachePuts.length, 1);
  assert.deepEqual(spies.cachePuts[0], {
    key: 'KS_DIAG_NONCE_' + meta.nonce,
    val: '1',
    ttl: 660,
  });
  assertStrictZeroWrites(spies, 'VM-12');
  console.log('PASS VM-12: First nonce insertion stored KS_DIAG_NONCE_<nonce> with 660s TTL');
}

// ============================================================================
// VM-13: Duplicate nonce replay -> SIGNED DIAGNOSTIC_REPLAY_DETECTED
// ============================================================================
{
  const { ctx, spies } = createDiagnosticGasVm();
  const fixedNonce = 'DIAG-' + '1'.repeat(32);
  const first = buildDiagnosticEvent({ nonce: fixedNonce });
  const r1 = invokeDoPost(ctx, first.event);
  assert.equal(r1.status, 'DIAGNOSTIC_OK');

  const second = buildDiagnosticEvent({ nonce: fixedNonce });
  const r2 = invokeDoPost(ctx, second.event);
  assert.equal(r2.status, 'DIAGNOSTIC_REJECTED');
  assert.equal(r2.error_code, 'DIAGNOSTIC_REPLAY_DETECTED');
  assert.equal(r2.replay_cache_status, 'REPLAY_DETECTED');
  assert.equal(r2.http_status, 409);
  assert.equal(r2.temporary_cache_mutation, false);
  assert.equal(r2.response_signature, computeExpectedResponseSignature(r2));
  assert.equal(spies.cachePuts.length, 1); // Never re-inserted on replay
  assertStrictZeroWrites(spies, 'VM-13');
  console.log('PASS VM-13: Duplicate nonce returned SIGNED DIAGNOSTIC_REPLAY_DETECTED');
}

// ============================================================================
// VM-14: CacheService unavailable (returns null) -> SIGNED DIAGNOSTIC_REPLAY_CACHE_UNAVAILABLE
// ============================================================================
{
  const { ctx, spies } = createDiagnosticGasVm({ cacheNull: true });
  const { event } = buildDiagnosticEvent();
  const res = invokeDoPost(ctx, event);
  assert.equal(res.status, 'DIAGNOSTIC_REJECTED');
  assert.equal(res.error_code, 'DIAGNOSTIC_REPLAY_CACHE_UNAVAILABLE');
  assert.equal(res.replay_cache_status, 'UNAVAILABLE');
  assert.equal(res.http_status, 503);
  assert.equal(res.temporary_cache_mutation, false);
  assert.equal(res.response_signature, computeExpectedResponseSignature(res));
  assertStrictZeroWrites(spies, 'VM-14');
  console.log('PASS VM-14: CacheService null failed closed with SIGNED DIAGNOSTIC_REPLAY_CACHE_UNAVAILABLE');
}

// ============================================================================
// VM-15: CacheService exception (get/put throws) -> SIGNED DIAGNOSTIC_REPLAY_CACHE_UNAVAILABLE
// ============================================================================
{
  for (const mode of [{ cacheGetThrows: true }, { cachePutThrows: true }]) {
    const { ctx, spies } = createDiagnosticGasVm(mode);
    const { event } = buildDiagnosticEvent();
    const res = invokeDoPost(ctx, event);
    assert.equal(res.status, 'DIAGNOSTIC_REJECTED');
    assert.equal(res.error_code, 'DIAGNOSTIC_REPLAY_CACHE_UNAVAILABLE');
    assert.equal(res.replay_cache_status, 'UNAVAILABLE');
    assert.equal(res.http_status, 503);
    assert.equal(res.temporary_cache_mutation, false);
    assert.equal(res.zero_business_data_writes, true);
    assert.equal(res.zero_durable_database_writes, true);
    assert.equal(res.response_signature, computeExpectedResponseSignature(res));
    assertStrictZeroWrites(spies, 'VM-15');
  }
  console.log('PASS VM-15: CacheService get/put exceptions failed closed with SIGNED DIAGNOSTIC_REPLAY_CACHE_UNAVAILABLE (temporary_cache_mutation=false)');
}

// ============================================================================
// VM-16: Pre-cache internal exception inside ksDispatchBridgeDiagnostic_ -> SIGNED DIAGNOSTIC_INTERNAL_ERROR
// ============================================================================
{
  const { ctx, spies } = createDiagnosticGasVm();
  // Inject runtime failure inside ksDiagnosticSha256Hex_ AFTER sharedSecret/corr/nonce are validated, BEFORE cache.put
  ctx.ksDiagnosticSha256Hex_ = function () {
    throw new Error('Simulated unexpected internal failure');
  };
  const { event, meta } = buildDiagnosticEvent();
  const res = invokeDoPost(ctx, event);
  assert.equal(res.status, 'DIAGNOSTIC_REJECTED');
  assert.equal(res.error_code, 'DIAGNOSTIC_INTERNAL_ERROR');
  assert.equal(res.replay_cache_status, 'SKIPPED');
  assert.equal(res.temporary_cache_mutation, false);
  assert.equal(res.zero_business_data_writes, true);
  assert.equal(res.zero_durable_database_writes, true);
  assert.equal(res.correlation_id, meta.correlation_id);
  assert.equal(res.nonce, meta.nonce);
  assert.equal(res.response_signature, computeExpectedResponseSignature(res));
  assertStrictZeroWrites(spies, 'VM-16');
  console.log('PASS VM-16: Pre-cache internal diagnostic exception failed closed with SIGNED DIAGNOSTIC_INTERNAL_ERROR (temporary_cache_mutation=false)');
}

// ============================================================================
// VM-17: Cross-helper HMAC equivalence + NO fallback when ksComputeHmacSha256Hex_ missing
// ============================================================================
{
  const { ctx } = createDiagnosticGasVm();
  const sampleMsg = 'BRIDGE_DIAGNOSTIC_PONG|2.0|DIAGNOSTIC_OK|NONE|DIAG-CORR-0123456789abcdef|DIAG-0123456789abcdef0123456789abcdef|CHG-0123456789abcdef0123456789abcdef|2026-12-01T00:00:00.000Z|true|RECORDED_660S';
  const gasHmac = ctx.ksComputeHmacSha256Hex_(sampleMsg, SHARED_SECRET);
  const nodeHmac = crypto.createHmac('sha256', SHARED_SECRET).update(sampleMsg, 'utf8').digest('hex');
  assert.equal(gasHmac, nodeHmac);

  // If canonical ksComputeHmacSha256Hex_ is unavailable, ksSignBridgeDiagnosticResponse_ MUST fail closed (no fallback)
  ctx.ksComputeHmacSha256Hex_ = undefined;
  const failClosedRes = ctx.ksSignBridgeDiagnosticResponse_(
    {
      status: 'DIAGNOSTIC_OK',
      action: 'BRIDGE_DIAGNOSTIC_PONG',
      contract_version: '2.0',
      http_status: 200,
      error_code: null,
      correlation_id: 'DIAG-CORR-0123456789abcdef',
      nonce: 'DIAG-0123456789abcdef0123456789abcdef',
      challenge: 'CHG-0123456789abcdef0123456789abcdef',
      responder_timestamp: new Date().toISOString(),
      request_hmac_verified: true,
      replay_cache_status: 'RECORDED_660S',
    },
    SHARED_SECRET
  );
  assert.equal(failClosedRes.status, 'DIAGNOSTIC_REJECTED');
  assert.equal(failClosedRes.error_code, 'DIAGNOSTIC_SIGNING_FAILED');
  assert.equal(failClosedRes.response_signature, undefined);
  console.log('PASS VM-17: Cross-helper HMAC equivalence & fail-closed signer verified');
}

// ============================================================================
// VM-18: All-digit challenge hash parity + Strict zero-write / zero-log / quarantine audit
// ============================================================================
{
  const { ctx, spies, propMap } = createDiagnosticGasVm();
  const allDigitChallenge = 'CHG-12345678901234567890123456789012';
  const { event } = buildDiagnosticEvent({ challenge: allDigitChallenge });
  const res = invokeDoPost(ctx, event);

  assert.equal(res.status, 'DIAGNOSTIC_OK');
  assert.equal(res.challenge, allDigitChallenge);
  assert.equal(res.response_signature, computeExpectedResponseSignature(res));
  assertStrictZeroWrites(spies, 'VM-18');
  assert.equal(propMap.get('KS_OWNER_BOOTSTRAP_RECOVERY_REQUIRED'), 'true');
  assert.equal(propMap.get('KS_OWNER_BOOTSTRAP_RECOVERY_REASON'), 'BOOTSTRAP_READBACK_VERIFICATION_FAILED');
  console.log('PASS VM-18: All-digit challenge parity, strict zero-write spies, and bootstrap quarantine preservation verified');
}

// ============================================================================
// VM-19: Cache write succeeds, response signing fails -> temporary_cache_mutation MUST be true
// ============================================================================
{
  // 19a: ksComputeHmacSha256Hex_ throws during response signing AFTER request verification & cache.put succeed
  {
    const { ctx, spies } = createDiagnosticGasVm();
    const origHmac = ctx.ksComputeHmacSha256Hex_;
    let hmacCalls = 0;
    ctx.ksComputeHmacSha256Hex_ = function (msg, secret) {
      hmacCalls++;
      // Call 1 is real ksVerifySignedBridgeEnvelope_(); Call 2 is ksSignBridgeDiagnosticResponse_()
      if (hmacCalls >= 2) {
        throw new Error('Simulated response-signing crypto failure after cache.put');
      }
      return origHmac(msg, secret);
    };
    const { event, meta } = buildDiagnosticEvent();
    const res = invokeDoPost(ctx, event);
    assert.equal(spies.cachePuts.length, 1);
    assert.equal(spies.cachePuts[0].key, 'KS_DIAG_NONCE_' + meta.nonce);
    assert.equal(res.status, 'DIAGNOSTIC_REJECTED');
    assert.equal(res.error_code, 'DIAGNOSTIC_SIGNING_FAILED');
    assert.equal(res.response_signature, undefined);
    assert.equal(res.temporary_cache_mutation, true);
    assert.equal(res.replay_cache_status, 'RECORDED_660S');
    assert.equal(res.zero_business_data_writes, true);
    assert.equal(res.zero_durable_database_writes, true);
    assertStrictZeroWrites(spies, 'VM-19a');
  }

  // 19b: ksComputeHmacSha256Hex_ removed after cache.put (direct signer fail-closed preservation)
  {
    const { ctx } = createDiagnosticGasVm();
    ctx.ksComputeHmacSha256Hex_ = undefined;
    const res = ctx.ksSignBridgeDiagnosticResponse_(
      {
        status: 'DIAGNOSTIC_OK',
        action: 'BRIDGE_DIAGNOSTIC_PONG',
        contract_version: '2.0',
        http_status: 200,
        error_code: null,
        correlation_id: 'DIAG-CORR-0123456789abcdef',
        nonce: 'DIAG-0123456789abcdef0123456789abcdef',
        challenge: 'CHG-0123456789abcdef0123456789abcdef',
        responder_timestamp: new Date().toISOString(),
        request_hmac_verified: true,
        replay_cache_status: 'RECORDED_660S',
        zero_business_data_writes: true,
        zero_durable_database_writes: true,
        temporary_cache_mutation: true,
      },
      SHARED_SECRET
    );
    assert.equal(res.status, 'DIAGNOSTIC_REJECTED');
    assert.equal(res.error_code, 'DIAGNOSTIC_SIGNING_FAILED');
    assert.equal(res.response_signature, undefined);
    assert.equal(res.temporary_cache_mutation, true);
    assert.equal(res.replay_cache_status, 'RECORDED_660S');
    assert.equal(res.zero_business_data_writes, true);
    assert.equal(res.zero_durable_database_writes, true);
  }
  console.log('PASS VM-19: Cache write succeeds + response signing fails truthfully reports temporary_cache_mutation=true');
}

// ============================================================================
// VM-20: Cache write succeeds, subsequent exception occurs -> temporary_cache_mutation MUST be true
// ============================================================================
{
  // 20a: First post-cache call throws; catch block returns signed DIAGNOSTIC_INTERNAL_ERROR with temporary_cache_mutation=true
  {
    const { ctx, spies } = createDiagnosticGasVm();
    const origSign = ctx.ksSignBridgeDiagnosticResponse_;
    let signCalls = 0;
    ctx.ksSignBridgeDiagnosticResponse_ = function (respObj, secret) {
      signCalls++;
      if (signCalls === 1) {
        throw new Error('Simulated post-cache-write runtime exception');
      }
      return origSign(respObj, secret);
    };
    const { event, meta } = buildDiagnosticEvent();
    const res = invokeDoPost(ctx, event);
    assert.equal(spies.cachePuts.length, 1);
    assert.equal(res.status, 'DIAGNOSTIC_REJECTED');
    assert.equal(res.error_code, 'DIAGNOSTIC_INTERNAL_ERROR');
    assert.equal(res.correlation_id, meta.correlation_id);
    assert.equal(res.nonce, meta.nonce);
    assert.equal(res.temporary_cache_mutation, true);
    assert.equal(res.zero_business_data_writes, true);
    assert.equal(res.zero_durable_database_writes, true);
    assert.equal(res.response_signature, computeExpectedResponseSignature(res));
    assertStrictZeroWrites(spies, 'VM-20a');
  }

  // 20b: Post-cache exception AND fallback signing also throws -> unsigned fail-closed internal error with temporary_cache_mutation=true
  {
    const { ctx, spies } = createDiagnosticGasVm();
    ctx.ksSignBridgeDiagnosticResponse_ = function () {
      throw new Error('Simulated total signer crash after cache.put');
    };
    const { event, meta } = buildDiagnosticEvent();
    const res = invokeDoPost(ctx, event);
    assert.equal(spies.cachePuts.length, 1);
    assert.equal(res.status, 'DIAGNOSTIC_REJECTED');
    assert.equal(res.error_code, 'DIAGNOSTIC_INTERNAL_ERROR');
    assert.equal(res.correlation_id, meta.correlation_id);
    assert.equal(res.nonce, meta.nonce);
    assert.equal(res.response_signature, undefined);
    assert.equal(res.replay_cache_status, 'RECORDED_660S');
    assert.equal(res.temporary_cache_mutation, true);
    assert.equal(res.zero_business_data_writes, true);
    assert.equal(res.zero_durable_database_writes, true);
    assertStrictZeroWrites(spies, 'VM-20b');
  }
  console.log('PASS VM-20: Cache write succeeds + subsequent exception truthfully reports temporary_cache_mutation=true');
}

// ============================================================================
// VM-21: CacheService init throws -> fail closed with temporary_cache_mutation=false
// ============================================================================
{
  const { ctx, spies } = createDiagnosticGasVm({ cacheInitThrows: true });
  const { event } = buildDiagnosticEvent();
  const res = invokeDoPost(ctx, event);
  assert.equal(res.status, 'DIAGNOSTIC_REJECTED');
  assert.equal(res.error_code, 'DIAGNOSTIC_REPLAY_CACHE_UNAVAILABLE');
  assert.equal(res.replay_cache_status, 'UNAVAILABLE');
  assert.equal(res.http_status, 503);
  assert.equal(res.temporary_cache_mutation, false);
  assert.equal(res.zero_business_data_writes, true);
  assert.equal(res.zero_durable_database_writes, true);
  assert.equal(res.response_signature, computeExpectedResponseSignature(res));
  assertStrictZeroWrites(spies, 'VM-21');
  console.log('PASS VM-21: CacheService init exception failed closed with temporary_cache_mutation=false');
}

console.log('\nALL 21 APPS SCRIPT DIAGNOSTIC VM SECURITY TESTS PASSED.');
