/**
 * Production Session Lifecycle & Cross-Tab Synchronization Manager (Mission 28B)
 *
 * Enforces approved Kawad Swad ERP session policy:
 * - Inactivity timeout: 15 minutes (actual user interaction only; never reset by polling)
 * - Inactivity warning: 2 minutes before automatic logout (at 13 minutes)
 * - Maximum absolute session lifetime: 2 hours (enforced equally for Owner & employees)
 * - Browser reopened: fresh login required (JWT stored in sessionStorage, never localStorage)
 * - Cross-tab synchronization: logout / logout-all / storage clear / user replacement
 */

export const INACTIVITY_TIMEOUT_MS = 15 * 60 * 1000;
export const INACTIVITY_WARNING_BEFORE_MS = 2 * 60 * 1000;
export const ABSOLUTE_SESSION_MAX_MS = 2 * 60 * 60 * 1000;

export const SESSION_TOKEN_KEY = 'ks_token';
export const SESSION_EVENT_KEY = 'ks_session_event';
export const SESSION_CHANNEL_NAME = 'ks_erp_session_bus';

export const USER_ACTIVITY_EVENTS = [
  'pointerdown',
  'keydown',
  'mousedown',
  'touchstart',
  'wheel',
  'input',
  'click',
] as const;

export interface JwtTokenPayload {
  sub?: string;
  user_id?: string;
  username?: string;
  role?: string;
  sid?: string;
  jti?: string;
  iat?: number;
  exp?: number;
  [key: string]: unknown;
}

function decodeBase64Url(segment: string): string | null {
  try {
    const normalized = segment.replace(/-/g, '+').replace(/_/g, '/');
    const padLen = (4 - (normalized.length % 4)) % 4;
    const padded = normalized + '='.repeat(padLen);
    if (typeof atob === 'function') {
      return atob(padded);
    }
    const maybeBuffer = (globalThis as unknown as { Buffer?: { from: (s: string, enc: string) => { toString: (enc: string) => string } } }).Buffer;
    if (maybeBuffer) {
      return maybeBuffer.from(padded, 'base64').toString('utf8');
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Decode JWT payload for client-side expiry scheduling ONLY.
 * Authorization and signature verification remain strictly server-side.
 */
export function decodeJwtPayload(token: string): JwtTokenPayload | null {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3 || !parts[1]) return null;
  const decoded = decodeBase64Url(parts[1]);
  if (!decoded) return null;
  try {
    const parsed = JSON.parse(decoded);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as JwtTokenPayload;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Resolve the effective absolute expiry timestamp (epoch ms) for a JWT,
 * enforcing the stricter of `exp` and `iat + maxLifetimeMs` (2 hours).
 */
export function getTokenExpiryTimestampMs(
  token: string,
  maxLifetimeMs: number = ABSOLUTE_SESSION_MAX_MS
): number | null {
  const payload = decodeJwtPayload(token);
  if (!payload) return null;

  const candidates: number[] = [];
  if (typeof payload.exp === 'number' && Number.isFinite(payload.exp) && payload.exp > 0) {
    candidates.push(Math.floor(payload.exp * 1000));
  }
  if (typeof payload.iat === 'number' && Number.isFinite(payload.iat) && payload.iat > 0) {
    candidates.push(Math.floor(payload.iat * 1000) + maxLifetimeMs);
  }
  if (candidates.length === 0) return null;
  return Math.min(...candidates);
}

export function isJwtExpired(
  token: string,
  nowMs: number = Date.now(),
  maxLifetimeMs: number = ABSOLUTE_SESSION_MAX_MS
): boolean {
  const expiryMs = getTokenExpiryTimestampMs(token, maxLifetimeMs);
  if (expiryMs === null) return true;
  return nowMs >= expiryMs;
}

export function getRemainingAbsoluteMs(
  token: string,
  nowMs: number = Date.now(),
  maxLifetimeMs: number = ABSOLUTE_SESSION_MAX_MS
): number {
  const expiryMs = getTokenExpiryTimestampMs(token, maxLifetimeMs);
  if (expiryMs === null) return 0;
  return Math.max(0, expiryMs - nowMs);
}

export type SessionTimeoutReason = 'inactivity' | 'absolute_expiry';

export interface SessionLifecycleOptions {
  inactivityTimeoutMs?: number;
  warningBeforeMs?: number;
  absoluteMaxMs?: number;
  activityThrottleMs?: number;
  now?: () => number;
  scheduleTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  cancelTimer?: (id: ReturnType<typeof setTimeout>) => void;
  onWarning: (remainingSeconds: number) => void;
  onWarningDismissed?: () => void;
  onTimeout: (reason: SessionTimeoutReason) => void;
}

export interface SessionLifecycleState {
  active: boolean;
  warningActive: boolean;
  lastActivityAt: number;
  absoluteExpiryAt: number | null;
  remainingInactivityMs: number;
  remainingAbsoluteMs: number;
}

export interface SessionLifecycleController {
  start: (token: string) => void;
  recordUserActivity: (options?: { force?: boolean }) => void;
  stop: () => void;
  getState: () => SessionLifecycleState;
}

export function createSessionLifecycleController(
  options: SessionLifecycleOptions
): SessionLifecycleController {
  const inactivityTimeoutMs = options.inactivityTimeoutMs ?? INACTIVITY_TIMEOUT_MS;
  const warningBeforeMs = Math.min(
    options.warningBeforeMs ?? INACTIVITY_WARNING_BEFORE_MS,
    Math.max(0, inactivityTimeoutMs - 1000)
  );
  const absoluteMaxMs = options.absoluteMaxMs ?? ABSOLUTE_SESSION_MAX_MS;
  const activityThrottleMs = options.activityThrottleMs ?? 1000;
  const now = options.now ?? (() => Date.now());
  const scheduleTimer = options.scheduleTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const cancelTimer = options.cancelTimer ?? ((id) => clearTimeout(id));

  let active = false;
  let warningActive = false;
  let lastActivityAt = 0;
  let absoluteExpiryAt: number | null = null;
  let warningTimer: ReturnType<typeof setTimeout> | null = null;
  let inactivityTimer: ReturnType<typeof setTimeout> | null = null;
  let absoluteTimer: ReturnType<typeof setTimeout> | null = null;

  const clearInactivityTimers = () => {
    if (warningTimer !== null) {
      cancelTimer(warningTimer);
      warningTimer = null;
    }
    if (inactivityTimer !== null) {
      cancelTimer(inactivityTimer);
      inactivityTimer = null;
    }
  };

  const clearAllTimers = () => {
    clearInactivityTimers();
    if (absoluteTimer !== null) {
      cancelTimer(absoluteTimer);
      absoluteTimer = null;
    }
  };

  const stop = () => {
    active = false;
    warningActive = false;
    absoluteExpiryAt = null;
    clearAllTimers();
  };

  const triggerTimeout = (reason: SessionTimeoutReason) => {
    if (!active) return;
    stop();
    options.onTimeout(reason);
  };

  const scheduleInactivityCycle = () => {
    clearInactivityTimers();
    if (!active) return;

    const currentNow = now();
    const remainingAbs =
      absoluteExpiryAt !== null ? Math.max(0, absoluteExpiryAt - currentNow) : absoluteMaxMs;
    if (remainingAbs <= 0) {
      triggerTimeout('absolute_expiry');
      return;
    }

    const warningDelayMs = Math.max(0, inactivityTimeoutMs - warningBeforeMs);
    if (warningDelayMs < remainingAbs) {
      warningTimer = scheduleTimer(() => {
        warningTimer = null;
        if (!active) return;
        const leftMs = Math.max(0, lastActivityAt + inactivityTimeoutMs - now());
        warningActive = true;
        options.onWarning(Math.max(1, Math.ceil(leftMs / 1000)));
      }, warningDelayMs);
    }

    inactivityTimer = scheduleTimer(() => {
      inactivityTimer = null;
      triggerTimeout('inactivity');
    }, inactivityTimeoutMs);
  };

  const start = (token: string) => {
    clearAllTimers();
    const currentNow = now();
    const tokenExpiry = getTokenExpiryTimestampMs(token, absoluteMaxMs);
    const hardCeiling = currentNow + absoluteMaxMs;
    const effectiveExpiry =
      tokenExpiry !== null ? Math.min(tokenExpiry, hardCeiling) : hardCeiling;

    if (effectiveExpiry <= currentNow) {
      active = false;
      warningActive = false;
      absoluteExpiryAt = effectiveExpiry;
      options.onTimeout('absolute_expiry');
      return;
    }

    active = true;
    warningActive = false;
    lastActivityAt = currentNow;
    absoluteExpiryAt = effectiveExpiry;

    const remainingAbsMs = Math.max(0, effectiveExpiry - currentNow);
    absoluteTimer = scheduleTimer(() => {
      absoluteTimer = null;
      triggerTimeout('absolute_expiry');
    }, remainingAbsMs);

    scheduleInactivityCycle();
  };

  const recordUserActivity = (actOpts?: { force?: boolean }) => {
    if (!active) return;
    const currentNow = now();
    if (absoluteExpiryAt !== null && currentNow >= absoluteExpiryAt) {
      triggerTimeout('absolute_expiry');
      return;
    }
    if (!actOpts?.force && !warningActive && currentNow - lastActivityAt < activityThrottleMs) {
      return;
    }
    lastActivityAt = currentNow;
    if (warningActive) {
      warningActive = false;
      options.onWarningDismissed?.();
    }
    scheduleInactivityCycle();
  };

  const getState = (): SessionLifecycleState => {
    const currentNow = now();
    const remainingInactivityMs = active
      ? Math.max(0, lastActivityAt + inactivityTimeoutMs - currentNow)
      : 0;
    const remainingAbsoluteMs =
      active && absoluteExpiryAt !== null ? Math.max(0, absoluteExpiryAt - currentNow) : 0;
    return {
      active,
      warningActive,
      lastActivityAt,
      absoluteExpiryAt,
      remainingInactivityMs,
      remainingAbsoluteMs,
    };
  };

  return {
    start,
    recordUserActivity,
    stop,
    getState,
  };
}

export type CrossTabEventType = 'LOGOUT' | 'LOGOUT_ALL' | 'SESSION_REPLACED';

export interface CrossTabSessionEvent {
  type: CrossTabEventType;
  senderTabId: string;
  userId?: string;
  sessionId?: string;
  reason?: string;
  ts: number;
}

export interface CrossTabSessionSyncOptions {
  onRemoteLogout: (event: CrossTabSessionEvent) => void;
  onSessionReplaced?: (event: CrossTabSessionEvent) => void;
  channelName?: string;
  storageKey?: string;
}

export interface CrossTabSessionSync {
  tabId: string;
  broadcastLogout: (params?: { allDevices?: boolean; userId?: string; sessionId?: string; reason?: string }) => void;
  broadcastSessionReplaced: (params: { userId: string; sessionId?: string }) => void;
  dispose: () => void;
}

function generateTabId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `tab-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Coordinates logout and session replacement across all tabs sharing the browser
 * WITHOUT ever storing JWTs or credentials in localStorage.
 */
export function createCrossTabSessionSync(
  options: CrossTabSessionSyncOptions
): CrossTabSessionSync {
  const tabId = generateTabId();
  const channelName = options.channelName ?? SESSION_CHANNEL_NAME;
  const storageKey = options.storageKey ?? SESSION_EVENT_KEY;
  const seenEventIds = new Set<string>();

  const rememberAndCheckSeen = (evt: CrossTabSessionEvent): boolean => {
    const key = `${evt.senderTabId}:${evt.type}:${evt.ts}`;
    if (seenEventIds.has(key)) return true;
    seenEventIds.add(key);
    if (seenEventIds.size > 50) {
      const oldest = seenEventIds.values().next().value;
      if (oldest) seenEventIds.delete(oldest);
    }
    return false;
  };

  const handleIncomingEvent = (evt: CrossTabSessionEvent) => {
    if (!evt || typeof evt !== 'object') return;
    if (evt.senderTabId === tabId) return;
    if (rememberAndCheckSeen(evt)) return;

    if (evt.type === 'LOGOUT' || evt.type === 'LOGOUT_ALL') {
      options.onRemoteLogout(evt);
    } else if (evt.type === 'SESSION_REPLACED') {
      if (options.onSessionReplaced) {
        options.onSessionReplaced(evt);
      } else {
        options.onRemoteLogout(evt);
      }
    }
  };

  let channel: BroadcastChannel | null = null;
  if (typeof BroadcastChannel !== 'undefined') {
    try {
      channel = new BroadcastChannel(channelName);
      channel.onmessage = (msg: MessageEvent) => {
        handleIncomingEvent(msg.data as CrossTabSessionEvent);
      };
    } catch {
      channel = null;
    }
  }

  const handleStorageEvent = (e: StorageEvent) => {
    // Handle localStorage.clear() (e.key === null)
    if (e.key === null) {
      options.onRemoteLogout({
        type: 'LOGOUT',
        senderTabId: 'external-storage-clear',
        reason: 'Browser storage was cleared in another tab.',
        ts: Date.now(),
      });
      return;
    }

    // Legacy ks_token removal in another tab
    if (e.key === SESSION_TOKEN_KEY && !e.newValue) {
      options.onRemoteLogout({
        type: 'LOGOUT',
        senderTabId: 'legacy-token-clear',
        reason: 'Session ended in another tab.',
        ts: Date.now(),
      });
      return;
    }

    if (e.key === storageKey && e.newValue) {
      try {
        const parsed = JSON.parse(e.newValue) as CrossTabSessionEvent;
        handleIncomingEvent(parsed);
      } catch {
        // Ignore malformed cross-tab event
      }
    }
  };

  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('storage', handleStorageEvent);
  }

  const emitEvent = (evt: CrossTabSessionEvent) => {
    if (channel) {
      try {
        channel.postMessage(evt);
      } catch {
        // Non-fatal fallback to storage pulse
      }
    }
    if (typeof window !== 'undefined' && window.localStorage) {
      try {
        // Event-only metadata pulse — NEVER contains JWT or credentials; removed immediately.
        window.localStorage.setItem(storageKey, JSON.stringify(evt));
        window.localStorage.removeItem(storageKey);
      } catch {
        // Ignore restricted storage environments
      }
    }
  };

  const broadcastLogout = (params?: {
    allDevices?: boolean;
    userId?: string;
    sessionId?: string;
    reason?: string;
  }) => {
    emitEvent({
      type: params?.allDevices ? 'LOGOUT_ALL' : 'LOGOUT',
      senderTabId: tabId,
      userId: params?.userId,
      sessionId: params?.sessionId,
      reason: params?.reason,
      ts: Date.now(),
    });
  };

  const broadcastSessionReplaced = (params: { userId: string; sessionId?: string }) => {
    emitEvent({
      type: 'SESSION_REPLACED',
      senderTabId: tabId,
      userId: params.userId,
      sessionId: params.sessionId,
      reason: 'A different user signed in on another tab.',
      ts: Date.now(),
    });
  };

  const dispose = () => {
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('storage', handleStorageEvent);
    }
    if (channel) {
      try {
        channel.close();
      } catch {
        // ignore
      }
      channel = null;
    }
  };

  return {
    tabId,
    broadcastLogout,
    broadcastSessionReplaced,
    dispose,
  };
}
