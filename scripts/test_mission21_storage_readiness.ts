/**
 * Kawad Swad ERP — Mission 21A/21B Frontend Storage Readiness & Bounded Health Polling Tests.
 *
 * Verifies all required frontend stabilization & Mission 21B Priority A recovery scenarios:
 *  1. Initial health request returns initializing (writes stay locked, bounded polling starts).
 *  2. First health request times out, second succeeds via bounded polling (no premature termination).
 *  3. Render startup -> backend available -> Sheets initializing -> temporary timeout & network
 *     failures -> Google Sheets connects (single 54s window preserved, writes stay locked until
 *     authoritative readiness is confirmed).
 *  4. Initial health timeout followed by successful auth triggers authoritative health re-verification
 *     (auth success alone never unlocks writes).
 *  5. Definitive storage failure ('failed') & non-recoverable HTTP error remain locked and stop polling;
 *     backend process availability alone never proves storage readiness.
 *  6. Polling deadline (54s) expires cleanly across sustained initializing and mixed timeout/network
 *     failures with zero infinite retries.
 *  7. No overlapping polling / health requests under concurrent runCheck & reconciliation.
 *  8. Component unmount (dispose) cleans up BOTH scheduled timers AND aborts in-flight health requests
 *     with zero post-unmount state updates.
 *  9. Capabilities payload updates storage flags accurately (including bridge-unconfigured write lock).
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
    setNow: (ms: number) => {
      currentTime = ms;
    },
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

function makeTimeoutPayload(): BackendHealthResponse {
  return {
    status: 'timeout',
    health_error_kind: 'timeout',
    google_sheets_connected: false,
    persistent_writes_enabled: false,
    storage_init_status: 'not_started',
    last_connection_error: 'Request timed out after 15s waiting for backend API server.',
    backend: {
      status: 'TIMEOUT',
      service: 'kawad-swad-erp-api',
    },
  };
}

function makeNetworkErrorPayload(): BackendHealthResponse {
  return {
    status: 'unreachable',
    health_error_kind: 'network',
    google_sheets_connected: false,
    persistent_writes_enabled: false,
    storage_init_status: 'not_started',
    last_connection_error: 'Unable to reach backend API server. Service is offline or unreachable.',
    backend: {
      status: 'UNREACHABLE',
      service: 'kawad-swad-erp-api',
    },
  };
}

function makeHttpErrorPayload(): BackendHealthResponse {
  return {
    status: 'unreachable',
    health_error_kind: 'http',
    google_sheets_connected: false,
    persistent_writes_enabled: false,
    storage_init_status: 'not_started',
    last_connection_error: 'Render backend is offline or unreachable (x-render-routing: no-server).',
    backend: {
      status: 'UNREACHABLE',
      service: 'kawad-swad-erp-api',
    },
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
  await runTest(
    '1. Initial health request returns initializing, keeps writes locked, starts bounded poll, and resolves initializing banner',
    async () => {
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
    }
  );

  // 2. First health request times out, second succeeds via bounded polling (Priority A defect fix)
  await runTest(
    '2. First health request times out, bounded polling continues and automatically discovers connected readiness on second request',
    async () => {
      const clock = createFakeClock();
      let callCount = 0;
      const observed: HealthCheckSummary[] = [];

      const poller = createBoundedHealthPoller({
        fetchHealth: async () => {
          callCount += 1;
          if (callCount === 1) {
            return makeTimeoutPayload();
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

      const first = await poller.runCheck({ resetPollWindow: true });
      assert.equal(callCount, 1);
      assert.equal(first.backendConnected, false);
      assert.equal(first.sheetsConnected, false);
      assert.equal(first.persistentWrites, false);
      assert.equal(first.healthErrorKind, 'timeout');
      assert.equal(
        poller.isPolling(),
        true,
        'Temporary timeout MUST NOT prematurely terminate the 54-second bounded recovery window'
      );
      assert.equal(clock.pendingCount(), 1);

      await clock.advanceBy(HEALTH_POLL_INTERVAL_MS);
      assert.equal(callCount, 2);
      assert.equal(observed[1].backendConnected, true);
      assert.equal(observed[1].sheetsConnected, true);
      assert.equal(observed[1].persistentWrites, true);
      assert.equal(observed[1].storageInitStatus, 'connected');
      assert.equal(observed[1].storageStatus, 'ONLINE');
      assert.equal(poller.isPolling(), false);
      assert.equal(clock.pendingCount(), 0);

      // No further polling once readiness is confirmed
      await clock.advanceBy(HEALTH_POLL_INTERVAL_MS * 5);
      assert.equal(callCount, 2);
    }
  );

  // 3. Render startup -> backend available -> Sheets initializing -> temporary timeout/network failures -> Google Sheets connects
  await runTest(
    '3. Render wake sequence survives mid-window timeout and network errors, keeps writes locked, then unlocks on confirmed readiness',
    async () => {
      const clock = createFakeClock();
      const sequence: BackendHealthResponse[] = [
        // Tick 1 (t=0s): Render container up, Google Sheets initializing
        makeHealthPayload({
          status: 'storage_disconnected',
          google_sheets_connected: false,
          persistent_writes_enabled: false,
          storage_init_status: 'initializing',
          apps_script_bridge_configured: true,
        }),
        // Tick 2 (t=3s): Temporary timeout mid-boot
        makeTimeoutPayload(),
        // Tick 3 (t=6s): Temporary recoverable network blip
        makeNetworkErrorPayload(),
        // Tick 4 (t=9s): Backend responds again, still initializing
        makeHealthPayload({
          status: 'storage_disconnected',
          google_sheets_connected: false,
          persistent_writes_enabled: false,
          storage_init_status: 'initializing',
          apps_script_bridge_configured: true,
        }),
        // Tick 5 (t=12s): Google Sheets connected & bridge ready
        makeHealthPayload({
          status: 'ok',
          google_sheets_connected: true,
          persistent_writes_enabled: true,
          storage_init_status: 'connected',
          apps_script_bridge_configured: true,
        }),
      ];

      let callCount = 0;
      const observed: HealthCheckSummary[] = [];

      const poller = createBoundedHealthPoller({
        fetchHealth: async () => {
          const payload = sequence[Math.min(callCount, sequence.length - 1)];
          callCount += 1;
          return payload;
        },
        onHealthResult: (summary) => observed.push(summary),
        now: clock.now,
        scheduleTimer: clock.scheduleTimer,
        cancelTimer: clock.cancelTimer,
      });

      await poller.runCheck({ resetPollWindow: true });
      assert.equal(observed[0].storageInitStatus, 'initializing');
      assert.equal(observed[0].persistentWrites, false);
      assert.equal(poller.isPolling(), true);

      // Tick 2: transient timeout -> writes stay locked, polling stays alive
      await clock.advanceBy(HEALTH_POLL_INTERVAL_MS);
      assert.equal(callCount, 2);
      assert.equal(observed[1].backendConnected, false);
      assert.equal(observed[1].sheetsConnected, false);
      assert.equal(observed[1].persistentWrites, false);
      assert.equal(observed[1].healthErrorKind, 'timeout');
      assert.equal(poller.isPolling(), true);

      // Tick 3: transient network error -> writes stay locked, polling stays alive
      await clock.advanceBy(HEALTH_POLL_INTERVAL_MS);
      assert.equal(callCount, 3);
      assert.equal(observed[2].backendConnected, false);
      assert.equal(observed[2].sheetsConnected, false);
      assert.equal(observed[2].persistentWrites, false);
      assert.equal(observed[2].healthErrorKind, 'network');
      assert.equal(poller.isPolling(), true);

      // Tick 4: still initializing -> writes stay locked, polling stays alive
      await clock.advanceBy(HEALTH_POLL_INTERVAL_MS);
      assert.equal(callCount, 4);
      assert.equal(observed[3].backendConnected, true);
      assert.equal(observed[3].sheetsConnected, false);
      assert.equal(observed[3].persistentWrites, false);
      assert.equal(observed[3].storageInitStatus, 'initializing');
      assert.equal(poller.isPolling(), true);

      // Tick 5: authoritative readiness confirmed -> unlocks writes & stops polling
      await clock.advanceBy(HEALTH_POLL_INTERVAL_MS);
      assert.equal(callCount, 5);
      assert.equal(observed[4].backendConnected, true);
      assert.equal(observed[4].sheetsConnected, true);
      assert.equal(observed[4].persistentWrites, true);
      assert.equal(observed[4].storageInitStatus, 'connected');
      assert.equal(observed[4].storageStatus, 'ONLINE');
      assert.equal(poller.isPolling(), false);
      assert.equal(clock.pendingCount(), 0);

      const banner = resolveStorageBannerMode({
        isBackendConnected: observed[4].backendConnected,
        isGoogleSheetsConnected: observed[4].sheetsConnected,
        persistentWritesEnabled: observed[4].persistentWrites,
        storageInitStatus: observed[4].storageInitStatus,
        appsScriptBridgeConfigured: true,
      });
      assert.equal(banner, 'NONE');

      // Advancing further issues zero extra requests
      await clock.advanceBy(HEALTH_POLL_INTERVAL_MS * 10);
      assert.equal(callCount, 5);
    }
  );

  // 4. Initial health timeout followed by successful auth triggers authoritative re-verification
  await runTest(
    '4. Initial health timeout stays fail-closed and subsequent auth success triggers authoritative health re-verification',
    async () => {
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
      const mutableState: {
        isBackendConnected: boolean;
        isGoogleSheetsConnected: boolean;
        persistentWritesEnabled: boolean;
        storageInitStatus: 'not_started' | 'initializing' | 'connected' | 'failed';
      } = {
        isBackendConnected: false,
        isGoogleSheetsConnected: false,
        persistentWritesEnabled: false,
        storageInitStatus: 'not_started',
      };

      const poller = createBoundedHealthPoller({
        fetchHealth: async () => {
          callCount += 1;
          if (callCount === 1) {
            return makeTimeoutPayload();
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
      assert.equal(poller.isPolling(), true, 'Timeout keeps bounded recovery poll scheduled');

      // Simulate login succeeding: backend process is reachable, but login itself MUST NOT unlock storage flags directly
      mutableState.isBackendConnected = true;
      assert.equal(mutableState.isGoogleSheetsConnected, false);
      assert.equal(mutableState.persistentWritesEnabled, false);

      // Authoritative re-verification after login/session/workspace success runs immediately and clears pending timer
      const reconciled = await poller.reconcileAfterAuthenticatedSuccess();
      assert.ok(reconciled);
      assert.equal(callCount, 2);
      assert.equal(mutableState.isGoogleSheetsConnected, true);
      assert.equal(mutableState.persistentWritesEnabled, true);
      assert.equal(mutableState.storageInitStatus, 'connected');
      assert.equal(poller.isPolling(), false);
      assert.equal(clock.pendingCount(), 0);
    }
  );

  // 5. Definitive storage failure & non-recoverable HTTP failure remain locked and stop polling
  await runTest(
    '5. Definitive storage failure and HTTP failure remain locked, stop polling immediately, and backend availability alone never unlocks writes',
    async () => {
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

      // Non-recoverable HTTP error (e.g., Render no-server 404) stops polling immediately too
      const httpClock = createFakeClock();
      const httpPoller = createBoundedHealthPoller({
        fetchHealth: async () => makeHttpErrorPayload(),
        onHealthResult: () => {},
        now: httpClock.now,
        scheduleTimer: httpClock.scheduleTimer,
        cancelTimer: httpClock.cancelTimer,
      });
      const httpSummary = await httpPoller.runCheck({ resetPollWindow: true });
      assert.equal(httpSummary.backendConnected, false);
      assert.equal(httpSummary.sheetsConnected, false);
      assert.equal(httpSummary.persistentWrites, false);
      assert.equal(httpSummary.healthErrorKind, 'http');
      assert.equal(httpPoller.isPolling(), false);
      assert.equal(httpClock.pendingCount(), 0);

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
    }
  );

  // 6. Polling deadline (54s) expires cleanly without infinite retries (sustained initializing AND mixed timeout/network errors)
  await runTest(
    '6. Polling deadline (54s) expires cleanly without infinite retries across sustained initializing and mixed timeout/network failures',
    async () => {
      assert.ok(HEALTH_POLL_INTERVAL_MS === 3000);
      assert.ok(HEALTH_POLL_MAX_WINDOW_MS >= 45000 && HEALTH_POLL_MAX_WINDOW_MS <= 60000);

      // Part A: Sustained initializing hits exact bounded window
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

      await clock.advanceBy(120000);
      const expectedMaxCalls = Math.floor(HEALTH_POLL_MAX_WINDOW_MS / HEALTH_POLL_INTERVAL_MS) + 1;
      assert.equal(calls, expectedMaxCalls);
      assert.equal(poller.isPolling(), false);
      assert.equal(clock.pendingCount(), 0);

      await clock.advanceBy(300000);
      assert.equal(calls, expectedMaxCalls);

      // Part B: Mixed initializing + slow 15s timeouts + network errors still obey the SINGLE 54s overall deadline
      const mixedClock = createFakeClock();
      let mixedCalls = 0;
      const mixedPoller = createBoundedHealthPoller({
        fetchHealth: async () => {
          mixedCalls += 1;
          if (mixedCalls % 2 === 1) {
            // Simulate a 15s request timeout consuming real wall-clock budget
            mixedClock.setNow(mixedClock.now() + 15000);
            return makeTimeoutPayload();
          }
          mixedClock.setNow(mixedClock.now() + 2000);
          return makeNetworkErrorPayload();
        },
        onHealthResult: () => {},
        now: mixedClock.now,
        scheduleTimer: mixedClock.scheduleTimer,
        cancelTimer: mixedClock.cancelTimer,
      });

      await mixedPoller.runCheck({ resetPollWindow: true });
      assert.equal(mixedCalls, 1);
      assert.equal(mixedPoller.isPolling(), true);

      // Advance well past 54s overall deadline
      await mixedClock.advanceBy(180000);
      assert.equal(mixedPoller.isPolling(), false);
      assert.equal(mixedClock.pendingCount(), 0);
      assert.ok(mixedCalls >= 2 && mixedCalls <= 6, `Expected bounded retries under slow timeouts, got ${mixedCalls}`);

      const callsAfterDeadline = mixedCalls;
      await mixedClock.advanceBy(300000);
      assert.equal(mixedCalls, callsAfterDeadline, 'Zero retries allowed after overall deadline expires');
    }
  );

  // 7. No overlapping polling / health requests
  await runTest(
    '7. Concurrent health checks and reconciliation share one in-flight request without overlapping calls',
    async () => {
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
    }
  );

  // 8. Component unmount (dispose) cleans up BOTH active timers AND aborts in-flight requests
  await runTest(
    '8. Unmount dispose() cancels scheduled timers, aborts in-flight health requests, and suppresses post-unmount callbacks',
    async () => {
      // Part A: Abort an in-flight poller request on dispose()
      const clock = createFakeClock();
      let capturedSignal: AbortSignal | undefined;
      let resolveLate!: (val: BackendHealthResponse) => void;
      let onResultCalls = 0;

      const poller = createBoundedHealthPoller({
        fetchHealth: (signal) => {
          capturedSignal = signal;
          return new Promise<BackendHealthResponse>((resolve) => {
            resolveLate = resolve;
          });
        },
        onHealthResult: () => {
          onResultCalls += 1;
        },
        now: clock.now,
        scheduleTimer: clock.scheduleTimer,
        cancelTimer: clock.cancelTimer,
      });

      const inFlightPromise = poller.runCheck({ resetPollWindow: true });
      assert.ok(capturedSignal, 'Poller must pass an AbortSignal to fetchHealth');
      assert.equal(capturedSignal.aborted, false);

      // Simulate component unmount while health check is still in flight
      poller.dispose();
      assert.equal(capturedSignal.aborted, true, 'dispose() MUST abort in-flight health request');
      assert.equal(poller.isPolling(), false);
      assert.equal(clock.pendingCount(), 0);

      // Even if underlying promise settles late, zero state updates or timers may occur
      resolveLate(makeHealthPayload());
      await inFlightPromise;
      assert.equal(onResultCalls, 0, 'Late-resolving response after unmount must not invoke onHealthResult');
      assert.equal(poller.isPolling(), false);
      assert.equal(clock.pendingCount(), 0);

      // Part B: Verify real fetchBackendHealth({ signal }) forwards abort to global fetch
      const origFetch = globalThis.fetch;
      try {
        let fetchSignalAborted = false;
        globalThis.fetch = ((_url: RequestInfo | URL, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              fetchSignalAborted = true;
              const err = new Error('The operation was aborted');
              err.name = 'AbortError';
              reject(err);
            });
          })) as typeof fetch;

        const controller = new AbortController();
        const healthPromise = fetchBackendHealth({ timeoutMs: 15000, signal: controller.signal });
        controller.abort();
        const res = await healthPromise;
        assert.equal(fetchSignalAborted, true, 'Caller AbortSignal must abort underlying fetch');
        assert.equal(res.google_sheets_connected, false);
        assert.equal(res.persistent_writes_enabled, false);
      } finally {
        globalThis.fetch = origFetch;
      }
    }
  );

  // 9. Capabilities updates storage flags correctly
  await runTest(
    '9. Capabilities payload updates storage readiness flags accurately including bridge-unconfigured lock',
    async () => {
      const baseCaps: ErpCapabilitiesPayload & {
        storage_init_status?: 'connected' | 'initializing' | 'failed' | 'not_started';
      } = {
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
    }
  );

  console.log(`\nALL ${passed} MISSION 21 FRONTEND STORAGE READINESS TESTS PASSED.`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
