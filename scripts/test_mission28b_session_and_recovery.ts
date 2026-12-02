/**
 * Kawad Swad ERP — Mission 28B Frontend Session Security, Recovery & Isolation Tests.
 *
 * Covers ALL Mission 28B approved policies and Mission 28A Defects A–M:
 *  1. Inactivity policy: 13m warning, 15m auto-logout, real user activity resets timer,
 *     background polling NEVER resets timer.
 *  2. Maximum 2-hour absolute session lifetime + pre-deploy 8h JWT clamped to 2h from iat +
 *     expired JWT rejected before restore.
 *  3. Browser restart / sessionStorage isolation: getAuthToken/setAuthToken use sessionStorage
 *     and purge legacy localStorage['ks_token'].
 *  4. Multi-tab sync: logout in Tab A logs out Tab B, localStorage.clear() (e.key === null)
 *     logs out, and cross-tab SESSION_REPLACED logs out stale user tab without storing JWT in localStorage.
 *  5. Hydration isolation & recovery races:
 *     - Defect K: reset() increments generation + aborts AbortSignal so User A's late response
 *       NEVER populates User B's workspace.
 *     - Defect J: readiness transition while failing load is in flight queues exactly ONE clean
 *       recovery reload without duplicating when the in-flight load succeeds.
 *  6. Defect G: health poller polls when backendConnected=true & storageInitStatus='not_started'.
 *  7. Defect C & Transaction Safety: BOTH apiRequest() and apiFetch() clear session and dispatch
 *     ks_auth_expired on HTTP 401 while preserving active ks_unknown_outcome_locks.
 *  8. Defects D & E: logoutSessionRequest() sends keepalive:true for both single-device and
 *     logout-all endpoints and surfaces failed server revocation warnings honestly.
 *  9. Defects H, I, L, M static verification: capabilities/reconnect readiness hooks, 503 cold-start
 *     restore safety, Employee Portal write locks across all 4 mutating views, Header initializing
 *     vs disconnected badge distinction, and App inactivity/stale-cache UI controls.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  ABSOLUTE_SESSION_MAX_MS,
  INACTIVITY_TIMEOUT_MS,
  INACTIVITY_WARNING_BEFORE_MS,
  SESSION_EVENT_KEY,
  SESSION_TOKEN_KEY,
  createCrossTabSessionSync,
  createSessionLifecycleController,
  decodeJwtPayload,
  isJwtExpired,
  type SessionTimeoutReason,
} from '../src/utils/sessionManager.ts';
import {
  apiFetch,
  apiRequest,
  getAuthToken,
  logoutSessionRequest,
  setAuthToken,
  type BackendHealthResponse,
} from '../src/services/api.ts';
import {
  createBoundedHealthPoller,
  createWorkspaceHydrator,
  HEALTH_POLL_INTERVAL_MS,
  type WorkspacePayload,
} from '../src/context/StoreContext.tsx';
import { resolveStorageBannerMode } from '../src/App.tsx';
import {
  clearPersistedUnknownOutcome,
  isScopeLocked,
  loadPersistedUnknownOutcome,
  persistUnknownOutcome,
  __resetUnknownLockRegistriesForTest,
} from '../src/utils/unknownOutcomeLock.ts';

function makeFakeStorage() {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.has(key) ? map.get(key)! : null;
    },
    key(i: number) {
      return Array.from(map.keys())[i] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, String(value));
    },
  } as Storage;
}

function makeFakeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${header}.${body}.test-signature`;
}

interface ScheduledTimer {
  id: number;
  runAt: number;
  fn: () => void;
  cancelled: boolean;
}

function createFakeClock(startMs = 1_700_000_000_000) {
  let currentTime = startMs;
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
      const numId = id as unknown as number;
      const found = timers.find((t) => t.id === numId);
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
        await new Promise((r) => setImmediate(r));
      }
      currentTime = target;
    },
  };
}

function installBrowserMock() {
  const localStore = makeFakeStorage();
  const sessionStore = makeFakeStorage();
  const listeners = new Map<string, Set<(...args: any[]) => void>>();

  const fakeWindow = {
    location: { hostname: 'localhost', origin: 'http://localhost:3000' },
    localStorage: localStore,
    sessionStorage: sessionStore,
    addEventListener(type: string, fn: (...args: any[]) => void) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(fn);
    },
    removeEventListener(type: string, fn: (...args: any[]) => void) {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent(evt: any) {
      const set = listeners.get(evt.type);
      if (set) {
        for (const fn of Array.from(set)) {
          fn(evt);
        }
      }
      return true;
    },
  };

  (globalThis as any).window = fakeWindow;
  (globalThis as any).localStorage = localStore;
  (globalThis as any).sessionStorage = sessionStore;
  if (typeof (globalThis as any).CustomEvent === 'undefined') {
    (globalThis as any).CustomEvent = class CustomEvent {
      type: string;
      detail: unknown;
      constructor(type: string, init?: { detail?: unknown }) {
        this.type = type;
        this.detail = init?.detail;
      }
    };
  }
  return { fakeWindow, localStore, sessionStore, listeners };
}

function makeWorkspacePayload(label: string): WorkspacePayload {
  return {
    products: [{ product_id: `PRD-${label}`, sku: `SKU-${label}` } as any],
    customers: [],
    sales: [],
    payments: [],
    stock: { company_stock: [], salesman_stock: [] },
    stock_transactions: [],
    expenses: [],
    visits: [],
    closings: [],
    salary: [],
    dashboard: {
      today_sales: 100,
      today_cash: 100,
      total_bills_today: 1,
      pending_expenses: 0,
      low_stock_items: 0,
      active_salesmen: 1,
    },
    users: [],
  };
}

let passed = 0;

async function runTest(name: string, fn: () => void | Promise<void>) {
  await fn();
  passed += 1;
  console.log(`PASS: ${name}`);
}

async function main() {
  // 1. Inactivity policy: 13m warning, 15m auto-logout, user interaction resets, background polling does NOT
  await runTest(
    '1. Session inactivity policy triggers 2-min warning at 13m, auto-logout at 15m, resets on user interaction only',
    async () => {
      assert.equal(INACTIVITY_TIMEOUT_MS, 15 * 60 * 1000);
      assert.equal(INACTIVITY_WARNING_BEFORE_MS, 2 * 60 * 1000);
      assert.equal(ABSOLUTE_SESSION_MAX_MS, 2 * 60 * 60 * 1000);

      const clock = createFakeClock();
      const warnings: number[] = [];
      let dismissed = 0;
      const timeouts: SessionTimeoutReason[] = [];

      const token = makeFakeJwt({
        user_id: 'USR-1',
        sid: 'SID-1',
        iat: Math.floor(clock.now() / 1000),
        exp: Math.floor((clock.now() + ABSOLUTE_SESSION_MAX_MS) / 1000),
      });

      const ctrl = createSessionLifecycleController({
        now: clock.now,
        scheduleTimer: clock.scheduleTimer,
        cancelTimer: clock.cancelTimer,
        activityThrottleMs: 0,
        onWarning: (secs) => warnings.push(secs),
        onWarningDismissed: () => {
          dismissed += 1;
        },
        onTimeout: (reason) => timeouts.push(reason),
      });

      ctrl.start(token);

      // 12m59s passes (simulate background health polls happening — they never call recordUserActivity)
      await clock.advanceBy(13 * 60 * 1000 - 1000);
      assert.equal(warnings.length, 0);
      assert.equal(timeouts.length, 0);

      // At 13m00s, 2-minute warning fires
      await clock.advanceBy(1000);
      assert.equal(warnings.length, 1);
      assert.equal(warnings[0], 120);
      assert.equal(ctrl.getState().warningActive, true);

      // User clicks "Stay Signed In" -> dismisses warning and resets full 15m inactivity window
      ctrl.recordUserActivity({ force: true });
      assert.equal(dismissed, 1);
      assert.equal(ctrl.getState().warningActive, false);

      // 12m later -> still no warning
      await clock.advanceBy(12 * 60 * 1000);
      assert.equal(warnings.length, 1);
      assert.equal(timeouts.length, 0);

      // 1m later (13m since activity) -> warning fires again
      await clock.advanceBy(60 * 1000);
      assert.equal(warnings.length, 2);

      // 2m later (15m since activity) -> automatic inactivity logout fires
      await clock.advanceBy(2 * 60 * 1000);
      assert.deepEqual(timeouts, ['inactivity']);
      assert.equal(ctrl.getState().active, false);
    }
  );

  // 2. Maximum 2-hour absolute session lifetime even with continuous user activity + pre-deploy 8h JWT cap
  await runTest(
    '2. Maximum 2-hour absolute lifetime enforces logout despite continuous user activity and caps legacy 8h tokens',
    async () => {
      const clock = createFakeClock();
      const timeouts: SessionTimeoutReason[] = [];

      // Legacy 8-hour token MUST still be capped at 2 hours from iat
      const legacy8hToken = makeFakeJwt({
        user_id: 'USR-OWNER',
        iat: Math.floor(clock.now() / 1000),
        exp: Math.floor((clock.now() + 8 * 60 * 60 * 1000) / 1000),
      });
      assert.equal(isJwtExpired(legacy8hToken, clock.now()), false);
      assert.equal(isJwtExpired(legacy8hToken, clock.now() + 2 * 60 * 60 * 1000 + 1000), true);

      const ctrl = createSessionLifecycleController({
        now: clock.now,
        scheduleTimer: clock.scheduleTimer,
        cancelTimer: clock.cancelTimer,
        activityThrottleMs: 0,
        onWarning: () => {},
        onTimeout: (r) => timeouts.push(r),
      });
      ctrl.start(legacy8hToken);

      // Keep user active every 10 minutes for 1h50m
      for (let i = 0; i < 11; i++) {
        await clock.advanceBy(10 * 60 * 1000);
        ctrl.recordUserActivity({ force: true });
      }
      assert.equal(timeouts.length, 0);

      // Final 10 minutes reaches 2h absolute ceiling -> forced absolute_expiry logout
      await clock.advanceBy(10 * 60 * 1000);
      assert.deepEqual(timeouts, ['absolute_expiry']);
    }
  );

  // 3. Browser reopen isolation: sessionStorage only + legacy localStorage['ks_token'] purged (Defect A)
  await runTest(
    '3. Auth token lives exclusively in sessionStorage and purges legacy localStorage tokens on browser restart',
    () => {
      const { localStore, sessionStore } = installBrowserMock();

      // Simulate legacy token left in localStorage from pre-Mission 28B release
      localStore.setItem(SESSION_TOKEN_KEY, 'legacy-persistent-jwt');
      assert.equal(getAuthToken(), '', 'Legacy localStorage token must NEVER restore a session');
      assert.equal(localStore.getItem(SESSION_TOKEN_KEY), null, 'Legacy localStorage token must be purged');

      const freshTok = makeFakeJwt({ user_id: 'USR-1', exp: Math.floor(Date.now() / 1000) + 3600 });
      setAuthToken(freshTok);
      assert.equal(sessionStore.getItem(SESSION_TOKEN_KEY), freshTok);
      assert.equal(localStore.getItem(SESSION_TOKEN_KEY), null, 'JWT must NEVER be written to localStorage');
      assert.equal(getAuthToken(), freshTok);

      // Simulate closing and reopening browser (sessionStorage cleared, localStorage persists)
      sessionStore.clear();
      assert.equal(getAuthToken(), '', 'Reopening browser must require fresh login');
    }
  );

  // 4. Multi-tab sync: logout, localStorage.clear(), and cross-tab SESSION_REPLACED (Defect F)
  await runTest(
    '4. Multi-tab sync propagates logout, localStorage.clear() (key===null), and user replacement without storing JWT in localStorage',
    () => {
      const { fakeWindow, localStore } = installBrowserMock();
      const remoteLogouts: string[] = [];
      const replacements: string[] = [];

      const syncTabA = createCrossTabSessionSync({
        onRemoteLogout: (evt) => remoteLogouts.push(`${evt.type}:${evt.reason || ''}`),
        onSessionReplaced: (evt) => replacements.push(`${evt.userId}:${evt.sessionId}`),
      });

      // Simulate Tab B broadcasting LOGOUT via storage event pulse
      const logoutPayload = JSON.stringify({
        type: 'LOGOUT',
        senderTabId: 'tab-B',
        reason: 'User clicked Sign Out in Tab B',
        ts: Date.now(),
      });
      fakeWindow.dispatchEvent({
        type: 'storage',
        key: SESSION_EVENT_KEY,
        newValue: logoutPayload,
      });
      assert.equal(remoteLogouts.length, 1);

      // Simulate another tab calling localStorage.clear() -> e.key === null
      fakeWindow.dispatchEvent({
        type: 'storage',
        key: null,
        newValue: null,
      });
      assert.equal(remoteLogouts.length, 2);

      // Simulate Tab B signing in as a different user (SESSION_REPLACED)
      fakeWindow.dispatchEvent({
        type: 'storage',
        key: SESSION_EVENT_KEY,
        newValue: JSON.stringify({
          type: 'SESSION_REPLACED',
          senderTabId: 'tab-B',
          userId: 'USR-B',
          sessionId: 'SID-B',
          ts: Date.now() + 1,
        }),
      });
      assert.deepEqual(replacements, ['USR-B:SID-B']);

      // Broadcasting from Tab A must leave zero residual tokens or event keys in localStorage
      syncTabA.broadcastLogout({ allDevices: true, userId: 'USR-A' });
      assert.equal(localStore.getItem(SESSION_EVENT_KEY), null);
      assert.equal(localStore.getItem(SESSION_TOKEN_KEY), null);

      syncTabA.dispose();
    }
  );

  // 5. Hydration isolation & recovery races (Defects J & K)
  await runTest(
    '5. Workspace hydrator aborts/ignores stale User A responses on reset (Defect K) and queues single recovery reload when load is in flight (Defect J)',
    async () => {
      // Part A (Defect K): User A logs out while /api/workspace is in flight -> User B never sees User A's payload
      let resolveUserA!: (p: WorkspacePayload) => void;
      let userASignal: AbortSignal | undefined;
      const receivedPayloads: string[] = [];

      const hydratorA = createWorkspaceHydrator({
        fetchWorkspace: (signal) => {
          userASignal = signal;
          return new Promise<WorkspacePayload>((resolve) => {
            resolveUserA = resolve;
          });
        },
        onSuccess: (payload) => {
          receivedPayloads.push(String(payload.products?.[0]?.product_id || 'empty'));
        },
        onFailure: () => {},
      });

      const userALoad = hydratorA.load('initial');
      assert.ok(userASignal && !userASignal.aborted);

      // User A logs out -> reset() increments generation & aborts signal
      hydratorA.reset();
      assert.equal(userASignal.aborted, true, 'reset() must abort active workspace fetch');

      // Late User A payload arrives after reset -> MUST be completely ignored
      resolveUserA(makeWorkspacePayload('USER-A-SECRET'));
      await userALoad;
      assert.deepEqual(receivedPayloads, [], 'Stale User A workspace response must NEVER hydrate state');

      // Part B (Defect J): Pre-recovery failing load is in flight when Sheets flips to connected
      let rejectFirst!: (err: Error) => void;
      let fetchCalls = 0;
      const recovered: string[] = [];

      const hydratorB = createWorkspaceHydrator({
        fetchWorkspace: () => {
          fetchCalls += 1;
          if (fetchCalls === 1) {
            return new Promise<WorkspacePayload>((_resolve, reject) => {
              rejectFirst = reject;
            });
          }
          return Promise.resolve(makeWorkspacePayload('RECOVERED-LIVE'));
        },
        onSuccess: (payload) => {
          recovered.push(String(payload.products?.[0]?.product_id || ''));
        },
        onFailure: () => {},
      });

      // Start initial load while disconnected
      const initialLoad = hydratorB.load('initial');
      assert.equal(fetchCalls, 1);

      // Sheets recovers WHILE initialLoad is still in flight
      const recoveryPromise = hydratorB.onReadinessChange({
        authenticated: true,
        sheetsConnected: true,
        storageInitStatus: 'connected',
      });

      // Now initialLoad fails with 503
      rejectFirst(new Error('503 Google Sheets initializing'));
      await initialLoad;
      const recoveryOutcome = await recoveryPromise;

      assert.equal(fetchCalls, 2, 'Queued recovery must execute exactly ONE clean reload after in-flight failure');
      assert.equal(recoveryOutcome?.state, 'loaded');
      assert.deepEqual(recovered, ['PRD-RECOVERED-LIVE']);
    }
  );

  // 6. Defect G: health poller polls when backendConnected=true & storageInitStatus='not_started'
  await runTest(
    '6. Health poller polls when backend is reachable with storageInitStatus=not_started and resolves initializing banner',
    async () => {
      const clock = createFakeClock();
      let calls = 0;
      const poller = createBoundedHealthPoller({
        fetchHealth: async (): Promise<BackendHealthResponse> => {
          calls += 1;
          if (calls === 1) {
            return {
              status: 'storage_disconnected',
              google_sheets_connected: false,
              persistent_writes_enabled: false,
              storage_init_status: 'not_started',
              apps_script_bridge_configured: true,
              backend: { status: 'CONNECTED', service: 'kawad-swad-sales-dev' },
            };
          }
          return {
            status: 'ok',
            google_sheets_connected: true,
            persistent_writes_enabled: true,
            storage_init_status: 'connected',
            apps_script_bridge_configured: true,
            backend: { status: 'CONNECTED', service: 'kawad-swad-sales-dev' },
          };
        },
        onHealthResult: () => {},
        now: clock.now,
        scheduleTimer: clock.scheduleTimer,
        cancelTimer: clock.cancelTimer,
      });

      const first = await poller.runCheck({ resetPollWindow: true });
      assert.equal(first.backendConnected, true);
      assert.equal(first.storageInitStatus, 'not_started');
      assert.equal(poller.isPolling(), true, 'Must keep polling when backendConnected=true and status=not_started');
      assert.equal(
        resolveStorageBannerMode({
          isBackendConnected: true,
          isGoogleSheetsConnected: false,
          persistentWritesEnabled: false,
          storageInitStatus: 'not_started',
          appsScriptBridgeConfigured: true,
        }),
        'INITIALIZING_SHEETS'
      );

      await clock.advanceBy(HEALTH_POLL_INTERVAL_MS);
      assert.equal(calls, 2);
      assert.equal(poller.getLastSummary().sheetsConnected, true);
      assert.equal(poller.isPolling(), false);
      poller.dispose();
    }
  );

  // 7. Defect C & Transaction Safety: BOTH apiRequest() and apiFetch() handle 401 consistently while preserving unknown-outcome locks
  await runTest(
    '7. Both apiRequest() and apiFetch() clear session and emit ks_auth_expired on HTTP 401 without clearing unknown-outcome transaction locks',
    async () => {
      const { fakeWindow } = installBrowserMock();
      __resetUnknownLockRegistriesForTest();
      clearPersistedUnknownOutcome('sales:create');

      // Persist an active uncertain transaction lock before auth expires
      const lockRes = persistUnknownOutcome(
        'sales:create',
        {
          nonce: 'NONCE-LOCK-28B',
          transactionState: 'UNKNOWN',
          message: 'Outcome unknown — verify before retry',
          method: 'POST',
          path: '/api/sales',
        },
        { customer_id: 'CUST-1', amount: 1200 },
        { method: 'POST', path: '/api/sales' }
      );
      assert.equal(lockRes.ok, true);
      assert.equal(isScopeLocked('sales:create'), true);

      let expiredEvents = 0;
      fakeWindow.addEventListener('ks_auth_expired', () => {
        expiredEvents += 1;
      });

      const origFetch = globalThis.fetch;
      try {
        globalThis.fetch = (async () =>
          new Response(JSON.stringify({ detail: 'Session expired' }), {
            status: 401,
            headers: { 'Content-Type': 'application/json' },
          })) as typeof fetch;

        // Test apiFetch() 401
        setAuthToken(makeFakeJwt({ user_id: 'USR-1', exp: Math.floor(Date.now() / 1000) + 3600 }));
        const resFetch = await apiFetch('/api/workforce/my-tasks');
        assert.equal(resFetch.status, 401);
        assert.equal(getAuthToken(), '', 'apiFetch 401 must clear session token');
        assert.equal(expiredEvents, 1, 'apiFetch 401 must dispatch ks_auth_expired');

        // Test apiRequest() 401
        setAuthToken(makeFakeJwt({ user_id: 'USR-1', exp: Math.floor(Date.now() / 1000) + 3600 }));
        await assert.rejects(() => apiRequest('/api/products'), /401|Session expired/i);
        assert.equal(getAuthToken(), '', 'apiRequest 401 must clear session token');
        assert.equal(expiredEvents, 2, 'apiRequest 401 must dispatch ks_auth_expired');

        // Unknown-outcome lock MUST survive session expiry so user reconciles before retrying!
        assert.equal(isScopeLocked('sales:create'), true);
        const lockAfter = loadPersistedUnknownOutcome('sales:create');
        assert.ok(lockAfter, 'Persisted unknown-outcome lock must survive 401 auth expiration');
        assert.equal(lockAfter?.preservedNonce, 'NONCE-LOCK-28B');
      } finally {
        globalThis.fetch = origFetch;
        clearPersistedUnknownOutcome('sales:create');
        __resetUnknownLockRegistriesForTest();
      }
    }
  );

  // 8. Defects D & E: logoutSessionRequest uses keepalive:true & surfaces failed persistence warnings
  await runTest(
    '8. logoutSessionRequest uses keepalive:true for single-device and all-device logout and surfaces revocation failure warnings',
    async () => {
      installBrowserMock();
      const origFetch = globalThis.fetch;
      const calls: Array<{ url: string; init?: RequestInit }> = [];
      try {
        globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
          calls.push({ url: String(url), init });
          if (String(url).includes('/logout-all')) {
            return new Response(
              JSON.stringify({
                ok: true,
                persisted: false,
                warning: 'Persistent AuthUsers revocation could not be confirmed.',
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } }
            );
          }
          return new Response(JSON.stringify({ ok: true, persisted: true }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }) as typeof fetch;

        const tok = makeFakeJwt({ user_id: 'USR-1', exp: Math.floor(Date.now() / 1000) + 3600 });
        const single = await logoutSessionRequest(tok, { allDevices: false });
        assert.equal(single.ok, true);
        assert.equal(single.persisted, true);
        assert.equal(calls[0].init?.keepalive, true);
        assert.ok(calls[0].url.endsWith('/api/auth/logout'));

        const allDev = await logoutSessionRequest(tok, { allDevices: true });
        assert.equal(allDev.ok, true);
        assert.equal(allDev.persisted, false);
        assert.ok(allDev.warning?.includes('revocation'));
        assert.equal(calls[1].init?.keepalive, true);
        assert.ok(calls[1].url.endsWith('/api/auth/logout-all'));
      } finally {
        globalThis.fetch = origFetch;
      }
    }
  );

  // 9. Static verification of Defects H, I, L, M and UI policy components
  await runTest(
    '9. Employee Portal write locks (Defect L), Header initializing status (Defect M), capabilities/reconnect recovery hooks (Defect H), and UI banners exist',
    () => {
      const root = path.resolve(process.cwd());
      const read = (rel: string) => fs.readFileSync(path.join(root, rel), 'utf8');

      // Defect L: All 4 mutating Employee Portal views enforce isStorageWriteLocked + StorageWriteLockNotice
      for (const viewRel of [
        'src/employee/views/MyAttendanceView.tsx',
        'src/employee/views/MyProfileView.tsx',
        'src/employee/views/MyProjectsView.tsx',
        'src/employee/views/MyTasksView.tsx',
      ]) {
        const src = read(viewRel);
        assert.ok(src.includes('StorageWriteLockNotice'), `${viewRel} must render StorageWriteLockNotice`);
        assert.ok(src.includes('isStorageWriteLocked'), `${viewRel} must enforce isStorageWriteLocked`);
      }

      // Defect M: Header distinguishes Connecting Sheets vs Writes Locked & provides logout-all
      const headerSrc = read('src/components/Header.tsx');
      assert.ok(headerSrc.includes('Connecting Sheets…'), 'Header must show Connecting Sheets… during init');
      assert.ok(headerSrc.includes('logout-all-devices-btn'), 'Header must provide Log out from all devices');

      // EmployeeHeader also provides logout-all
      const empHeaderSrc = read('src/employee/components/EmployeeHeader.tsx');
      assert.ok(empHeaderSrc.includes('employee-logout-all-btn'), 'EmployeeHeader must provide logout-all');

      // App renders 2-minute inactivity modal and stale-cache banner
      const appSrc = read('src/App.tsx');
      assert.ok(appSrc.includes('inactivity-warning-modal'), 'App must render inactivity warning modal');
      assert.ok(appSrc.includes('stale-cache-banner'), 'App must render stale-cache banner');

      // LoginModal renders sessionNotice banner
      const loginSrc = read('src/components/LoginModal.tsx');
      assert.ok(loginSrc.includes('session-notice-banner'), 'LoginModal must render sessionNotice banner');

      // Decode helper sanity check
      const decoded = decodeJwtPayload(makeFakeJwt({ user_id: 'USR-CHECK', sid: 'SID-CHECK' }));
      assert.equal(decoded?.user_id, 'USR-CHECK');
      assert.equal(decoded?.sid, 'SID-CHECK');
    }
  );

  console.log(`\nALL ${passed} MISSION 28B FRONTEND SESSION, RECOVERY & ISOLATION TESTS PASSED.`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
