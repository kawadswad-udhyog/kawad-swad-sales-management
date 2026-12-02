/**
 * Kawad Swad ERP — Mission 21A Frontend Storage Readiness & Bounded Health Polling Tests.
 *
 * Verifies all 7 required frontend scenarios:
 *  1. Initial health request returns initializing.
 *  2. Polling eventually observes connected.
 *  3. Initial health timeout followed by successful login/session/workspace triggers re-verification.
 *  4. Genuine storage failure remains locked.
 *  5. Polling stops after its bounded window (and cleans up on unmount).
 *  6. No overlapping polling / health requests.
 *  7. Capabilities updates storage flags correctly (including bridge-unconfigured lock).
 */

import assert from 'node:assert/strict';
import {
  BackendHealthResponse,
  fetchBackendHealth,
  normalizeBackendHealthResponse,
} from '../src/services/api.ts';
import {
  HEALTH_POLL_INTERVAL_MS,
  HEALTH_POLL_MAX_WINDOW_MS,
  applyCapabilitiesToStorageState,
  createBoundedHealthPoller,
  deriveHealthStateFromResponse,
  HealthCheckSummary,
} from '../src/context/StoreContext.tsx';
import { resolveStorageBannerMode } from '../src/App.tsx';
import type { ErpCapabilitiesPayload } from '../src/types/index.ts';

interface ScheduledTimer {
  id: number;
  runAt: number;
  fn: () => void;
  cancelled: boolean;
}

function createFakeClock() {
  let currentTime = 0;
  let nextId = 1;
  const timers: ScheduledTimer[] = [];

  return {
    now: () => currentTime,
    scheduleTimer: (fn: () => void, ms: number): ReturnType<typeof setTimeout> => {
      const id = nextId++;
      timers.push({ id, runAt: currentTime + ms, fn, cancelled: false });
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    cancelTimer: (id: ReturnType<typeof setTimeout>) => {
      const numericId = id as unknown as number;
      const found = timers.find((t) => t.id === numericId);
      if (found) found.cancelled = true;
    },
    pendingCount: () => timers.filter((t) => !t.cancelled).length,
    async advanceBy(ms: number) {
      const target = currentTime + ms;
      while (true) {
        const next = timers
          .filter((t) => !t.cancelled && t.runAt <= target)
          .sort((a, b) => a.runAt - b.runAt)[0];
        if (!next) break;
        next.cancelled = true;
        currentTime = next.runAt;
        next.fn();
        // Flush microtask queue so async runCheck completes and schedules any follow-up timer
        await new Promise((r) => setImmediate(r));
      }
      currentTime = target;
    },
  };
}

function makeHealthPayload(overrides: Partial<BackendHealthResponse> = {}): BackendHealthResponse {
  return {
    status: 'ok',
    google_sheets_connected: true,
    persistent_writes_enabled: true,
    storage_init_status: 'connected',
    apps_script_bridge_configured: true,
    backend: {
      status: 'CONNECTED',
      service: 'kawad-swad-sales-dev',
      version: '1.0.0',
    },
    ...overrides,
  };
}

let passed = 0;

async function runTest(name: string, fn: () => void | Promise<void>): Promise<void> {
  await fn();
  passed += 1;
  console.log(`PASS: ${name}`);
}

async function main() {
  // 1. Initial health request returns initializing
  await runTest('1. Initial health request returns initializing, keeps writes locked, starts bounded poll, and resolves initializing banner', async () => {
    const clock = createFakeClock();
    const observed: HealthCheckSummary[] = [];

    const poller = createBoundedHealthPoller({
      fetchHealth: async () =>
        makeHealthPayload({
          status: 'storage_disconnected',
          google_sheets_connected: false,
          persistent_writes_enabled: false,
          storage_init_status: 'initializing',
          apps_script_bridge_configured: true,
        }),
      onHealthResult: (summary) => observed.push(summary),
      now: clock.now,
      scheduleTimer: clock.scheduleTimer,
      cancelTimer: clock.cancelTimer,
    });

    const summary = await poller.runCheck({ resetPollWindow: true });
    assert.equal(summary.backendConnected, true);
    assert.equal(summary.sheetsConnected, false);
    assert.equal(summary.persistentWrites, false);
    assert.equal(summary.storageInitStatus, 'initializing');
    assert.equal(summary.storageStatus, 'SHEETS_DISCONNECTED');
    assert.equal(poller.isPolling(), true);
    assert.equal(clock.pendingCount(), 1);
    assert.equal(observed.length, 1);

    const banner = resolveStorageBannerMode({
      isBackendConnected: summary.backendConnected,
      isGoogleSheetsConnected: summary.sheetsConnected,
      persistentWritesEnabled: summary.persistentWrites,
      storageInitStatus: summary.storageInitStatus,
      appsScriptBridgeConfigured: true,
    });
    assert.equal(banner, 'INITIALIZING_SHEETS');

    poller.dispose();
    assert.equal(poller.isPolling(), false);
    assert.equal(clock.pendingCount(), 0);
  });

  // 2. Polling eventually observes connected
  await runTest('2. Bounded polling transitions initializing -> connected, unlocks readiness, clears banner, and stops polling', async () => {
    const clock = createFakeClock();
    let callCount = 0;
    const observed: HealthCheckSummary[] = [];

    const poller = createBoundedHealthPoller({
      fetchHealth: async () => {
        callCount += 1;
        if (callCount < 3) {
          return makeHealthPayload({
            status: 'storage_disconnected',
            google_sheets_connected: false,
            persistent_writes_enabled: false,
            storage_init_status: 'initializing',
            apps_script_bridge_configured: true,
          });
        }
        return makeHealthPayload({
          status: 'ok',
          google_sheets_connected: true,
          persistent_writes_enabled: true,
          storage_init_status: 'connected',
          apps_script_bridge_configured: true,
        });
      },
      onHealthResult: (summary) => observed.push(summary),
      now: clock.now,
      scheduleTimer: clock.scheduleTimer,
      cancelTimer: clock.cancelTimer,
    });

    await poller.runCheck({ resetPollWindow: true });
    assert.equal(callCount, 1);
    assert.equal(poller.isPolling(), true);

    await clock.advanceBy(HEALTH_POLL_INTERVAL_MS);
    assert.equal(callCount, 2);
    assert.equal(observed[1].storageInitStatus, 'initializing');
    assert.equal(poller.isPolling(), true);

    await clock.advanceBy(HEALTH_POLL_INTERVAL_MS);
    assert.equal(callCount, 3);
    assert.equal(observed[2].storageInitStatus, 'connected');
    assert.equal(observed[2].sheetsConnected, true);
    assert.equal(observed[2].persistentWrites, true);
    assert.equal(observed[2].storageStatus, 'ONLINE');
    assert.equal(poller.isPolling(), false);
    assert.equal(clock.pendingCount(), 0);

    const banner = resolveStorageBannerMode({
      isBackendConnected: observed[2].backendConnected,
      isGoogleSheetsConnected: observed[2].sheetsConnected,
      persistentWritesEnabled: observed[2].persistentWrites,
      storageInitStatus: observed[2].storageInitStatus,
      appsScriptBridgeConfigured: true,
    });
    assert.equal(banner, 'NONE');

    // Advancing further issues zero extra requests
    await clock.advanceBy(HEALTH_POLL_INTERVAL_MS * 5);
    assert.equal(callCount, 3);
  });

  // 3. Initial health timeout followed by successful login/session/workspace triggers authoritative re-verification
  await runTest('3. Initial health timeout stays fail-closed and subsequent auth success triggers authoritative health re-verification', async () => {
    // Part A: Verify fetchBackendHealth classifies AbortError timeout & network error explicitly
    const origFetch = globalThis.fetch;
    try {
      globalThis.fetch = (async () => {
        const abortErr = new Error('The operation was aborted');
        abortErr.name = 'AbortError';
        throw abortErr;
      }) as typeof fetch;

      const timeoutRes = await fetchBackendHealth({ timeoutMs: 50 });
      assert.equal(timeoutRes.status, 'timeout');
      assert.equal(timeoutRes.health_error_kind, 'timeout');
      assert.equal(timeoutRes.google_sheets_connected, false);
      assert.equal(timeoutRes.persistent_writes_enabled, false);
      assert.equal(timeoutRes.storage_init_status, 'not_started');

      globalThis.fetch = (async () => {
        throw new TypeError('Failed to fetch');
      }) as typeof fetch;

      const netRes = await fetchBackendHealth({ timeoutMs: 50 });
      assert.equal(netRes.status, 'unreachable');
      assert.equal(netRes.health_error_kind, 'network');
      assert.equal(netRes.google_sheets_connected, false);
      assert.equal(netRes.persistent_writes_enabled, false);
    } finally {
      globalThis.fetch = origFetch;
    }

    // Part B: Poller receives timeout on mount, then login succeeds and calls reconcileAfterAuthenticatedSuccess()
    const clock = createFakeClock();
    let callCount = 0;
    const state = {
      isBackendConnected: false,
      isGoogleSheetsConnected: false,
      persistentWritesEnabled: false,
      storageInitStatus: 'not_started' as const,
    };
    const mutableState: {
      isBackendConnected: boolean;
      isGoogleSheetsConnected: boolean;
      persistentWritesEnabled: boolean;
      storageInitStatus: 'not_started' | 'initializing' | 'connected' | 'failed';
    } = { ...state };

    const poller = createBoundedHealthPoller({
      fetchHealth: async () => {
        callCount += 1;
        if (callCount === 1) {
          return {
            status: 'timeout',
            health_error_kind: 'timeout',
            google_sheets_connected: false,
            persistent_writes_enabled: false,
            storage_init_status: 'not_started',
            backend: { status: 'TIMEOUT', service: 'kawad-swad-erp-api' },
          };
        }
        return makeHealthPayload({
          status: 'ok',
          google_sheets_connected: true,
          persistent_writes_enabled: true,
          storage_init_status: 'connected',
          apps_script_bridge_configured: true,
        });
      },
      onHealthResult: (summary) => {
        mutableState.isBackendConnected = summary.backendConnected;
        mutableState.isGoogleSheetsConnected = summary.sheetsConnected;
        mutableState.persistentWritesEnabled = summary.persistentWrites;
        mutableState.storageInitStatus = summary.storageInitStatus;
      },
      now: clock.now,
      scheduleTimer: clock.scheduleTimer,
      cancelTimer: clock.cancelTimer,
    });

    const mountSummary = await poller.runCheck({ resetPollWindow: true });
    assert.equal(mountSummary.backendConnected, false);
    assert.equal(mountSummary.sheetsConnected, false);
    assert.equal(mountSummary.persistentWrites, false);
    assert.equal(poller.isPolling(), false);

    // Simulate login succeeding: backend process is reachable, but login itself MUST NOT unlock storage flags directly
    mutableState.isBackendConnected = true;
    assert.equal(mutableState.isGoogleSheetsConnected, false);
    assert.equal(mutableState.persistentWritesEnabled, false);

    // Authoritative re-verification after login/session/workspace success
    const reconciled = await poller.reconcileAfterAuthenticatedSuccess();
    assert.ok(reconciled);
    assert.equal(callCount, 2);
    assert.equal(mutableState.isGoogleSheetsConnected, true);
    assert.equal(mutableState.persistentWritesEnabled, true);
    assert.equal(mutableState.storageInitStatus, 'connected');
  });

  // 4. Genuine storage failure remains locked & backend process availability alone never unlocks writes
  await runTest('4. Genuine storage failure remains locked, stops polling, and backend process availability alone never proves storage readiness', async () => {
    const clock = createFakeClock();
    const observed: HealthCheckSummary[] = [];

    const poller = createBoundedHealthPoller({
      fetchHealth: async () =>
        makeHealthPayload({
          status: 'storage_disconnected',
          google_sheets_connected: false,
          persistent_writes_enabled: false,
          storage_init_status: 'failed',
          last_connection_error: 'Service account unauthorized',
        }),
      onHealthResult: (summary) => observed.push(summary),
      now: clock.now,
      scheduleTimer: clock.scheduleTimer,
      cancelTimer: clock.cancelTimer,
    });

    const summary = await poller.runCheck({ resetPollWindow: true });
    assert.equal(summary.backendConnected, true);
    assert.equal(summary.sheetsConnected, false);
    assert.equal(summary.persistentWrites, false);
    assert.equal(summary.storageInitStatus, 'failed');
    assert.equal(summary.storageStatus, 'SHEETS_DISCONNECTED');
    assert.equal(poller.isPolling(), false);
    assert.equal(clock.pendingCount(), 0);

    const banner = resolveStorageBannerMode({
      isBackendConnected: summary.backendConnected,
      isGoogleSheetsConnected: summary.sheetsConnected,
      persistentWritesEnabled: summary.persistentWrites,
      storageInitStatus: summary.storageInitStatus,
      appsScriptBridgeConfigured: true,
    });
    assert.equal(banner, 'STORAGE_LOCKED_DISCONNECTED');

    // Verify backend.status=CONNECTED + status='ok' with google_sheets_connected=false NEVER unlocks writes
    const deceptive = normalizeBackendHealthResponse({
      status: 'ok',
      google_sheets_connected: false,
      persistent_writes_enabled: true, // even if mistakenly true while sheets disconnected
      backend: { status: 'CONNECTED', service: 'kawad-swad-sales-dev' },
    });
    assert.equal(deceptive.google_sheets_connected, false);
    assert.equal(deceptive.persistent_writes_enabled, false);
    const derived = deriveHealthStateFromResponse(deceptive);
    assert.equal(derived.sheetsConnected, false);
    assert.equal(derived.persistentWrites, false);
  });

  // 5. Polling stops after its bounded window (45-60s)
  await runTest('5. Polling stops cleanly after bounded window (54s) with zero infinite retries and cleans up on unmount', async () => {
    assert.ok(HEALTH_POLL_INTERVAL_MS === 3000);
    assert.ok(HEALTH_POLL_MAX_WINDOW_MS >= 45000 && HEALTH_POLL_MAX_WINDOW_MS <= 60000);

    const clock = createFakeClock();
    let calls = 0;

    const poller = createBoundedHealthPoller({
      fetchHealth: async () => {
        calls += 1;
        return makeHealthPayload({
          status: 'storage_disconnected',
          google_sheets_connected: false,
          persistent_writes_enabled: false,
          storage_init_status: 'initializing',
        });
      },
      onHealthResult: () => {},
      now: clock.now,
      scheduleTimer: clock.scheduleTimer,
      cancelTimer: clock.cancelTimer,
    });

    await poller.runCheck({ resetPollWindow: true });
    assert.equal(calls, 1);
    assert.equal(poller.isPolling(), true);

    // Advance well past the max window (2 minutes)
    await clock.advanceBy(120000);

    const expectedMaxCalls = Math.floor(HEALTH_POLL_MAX_WINDOW_MS / HEALTH_POLL_INTERVAL_MS) + 1;
    assert.equal(calls, expectedMaxCalls);
    assert.equal(poller.isPolling(), false);
    assert.equal(clock.pendingCount(), 0);

    // Advancing another 5 minutes produces zero additional calls
    await clock.advanceBy(300000);
    assert.equal(calls, expectedMaxCalls);
  });

  // 6. No overlapping polling / health requests
  await runTest('6. Concurrent health checks and reconciliation share one in-flight request without overlapping calls', async () => {
    const clock = createFakeClock();
    let startedRequests = 0;
    let resolveFetch!: (val: BackendHealthResponse) => void;

    const poller = createBoundedHealthPoller({
      fetchHealth: () => {
        startedRequests += 1;
        return new Promise<BackendHealthResponse>((resolve) => {
          resolveFetch = resolve;
        });
      },
      onHealthResult: () => {},
      now: clock.now,
      scheduleTimer: clock.scheduleTimer,
      cancelTimer: clock.cancelTimer,
    });

    const p1 = poller.runCheck({ resetPollWindow: true });
    const p2 = poller.runCheck({ resetPollWindow: true });
    const p3 = poller.reconcileAfterAuthenticatedSuccess();

    assert.equal(startedRequests, 1, 'Must never overlap in-flight health requests');

    resolveFetch(makeHealthPayload());
    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    assert.equal(startedRequests, 1);
    assert.equal(r1.sheetsConnected, true);
    assert.equal(r2.sheetsConnected, true);
    assert.equal(r3?.sheetsConnected, true);
  });

  // 7. Capabilities updates storage flags correctly
  await runTest('7. Capabilities payload updates storage readiness flags accurately including bridge-unconfigured lock', async () => {
    const baseCaps: ErpCapabilitiesPayload & { storage_init_status?: 'connected' | 'initializing' | 'failed' | 'not_started' } = {
      role: 'OWNER_ADMIN',
      all_roles: ['OWNER_ADMIN'],
      module_permissions: {},
      database_groups: [],
      locked_id_prefixes: {},
      valid_retail_pack_weights_g: [200, 500],
      lot_quality_states: ['RELEASED'],
      gig_worker_statuses: ['ACTIVE'],
      apps_script_bridge_configured: true,
      google_sheets_connected: true,
      persistent_writes_enabled: true,
      storage_init_status: 'connected',
      pending_ca_policies: {},
    };

    const unlocked = applyCapabilitiesToStorageState(baseCaps, {
      isGoogleSheetsConnected: false,
      persistentWritesEnabled: false,
      appsScriptBridgeConfigured: false,
      storageInitStatus: 'initializing',
      storageStatus: 'SHEETS_DISCONNECTED',
    });
    assert.equal(unlocked.isGoogleSheetsConnected, true);
    assert.equal(unlocked.persistentWritesEnabled, true);
    assert.equal(unlocked.appsScriptBridgeConfigured, true);
    assert.equal(unlocked.storageInitStatus, 'connected');
    assert.equal(unlocked.storageStatus, 'ONLINE');

    // Bridge unconfigured MUST keep persistentWritesEnabled=false even when Sheets is connected
    const bridgePending = applyCapabilitiesToStorageState(
      {
        ...baseCaps,
        apps_script_bridge_configured: false,
        google_sheets_connected: true,
        persistent_writes_enabled: false,
        storage_init_status: 'connected',
      },
      unlocked
    );
    assert.equal(bridgePending.isGoogleSheetsConnected, true);
    assert.equal(bridgePending.appsScriptBridgeConfigured, false);
    assert.equal(bridgePending.persistentWritesEnabled, false);
    assert.equal(bridgePending.storageStatus, 'SHEETS_DISCONNECTED');

    const bridgeBanner = resolveStorageBannerMode({
      isBackendConnected: true,
      isGoogleSheetsConnected: bridgePending.isGoogleSheetsConnected,
      persistentWritesEnabled: bridgePending.persistentWritesEnabled,
      storageInitStatus: bridgePending.storageInitStatus,
      appsScriptBridgeConfigured: bridgePending.appsScriptBridgeConfigured,
    });
    assert.equal(bridgeBanner, 'BRIDGE_PENDING');
  });

  console.log(`\nALL ${passed} MISSION 21A FRONTEND STORAGE READINESS TESTS PASSED.`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
