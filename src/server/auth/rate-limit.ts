/**
 * In-memory login rate limiter (docs/spec/03: 10 failed attempts per IP and
 * 15 minutes). Lost on restart, which is acceptable for a self-hosted MVP —
 * it slows down guessing, it is not the WAF.
 */

export const LOGIN_MAX_FAILURES = 10;
export const LOGIN_WINDOW_MS = 15 * 60 * 1000;
export const LOGIN_MAX_TRACKED_IPS = 10_000;

export interface LoginRateLimiter {
  /** True while the IP sits at or above the failure limit inside its window. */
  isBlocked(ip: string): boolean;
  /** Records one failed login; starts a window if none is open. */
  recordFailure(ip: string): void;
  /** A successful login clears the IP's counter. */
  recordSuccess(ip: string): void;
  reset(): void;
  /** Tracked IPs (tests and diagnostics). */
  size(): number;
}

export interface LoginRateLimiterOptions {
  maxFailures?: number;
  windowMs?: number;
  maxEntries?: number;
  /** Clock injection for tests. */
  now?: () => number;
}

interface FailureWindow {
  failures: number;
  /** The window is fixed: it expires this long after the first failure. */
  firstFailureAt: number;
}

export function createLoginRateLimiter(options: LoginRateLimiterOptions = {}): LoginRateLimiter {
  const maxFailures = options.maxFailures ?? LOGIN_MAX_FAILURES;
  const windowMs = options.windowMs ?? LOGIN_WINDOW_MS;
  const maxEntries = options.maxEntries ?? LOGIN_MAX_TRACKED_IPS;
  const now = options.now ?? Date.now;
  const byIp = new Map<string, FailureWindow>();

  /** The IP's open window, or null when absent or expired (expired entries
   * are dropped on sight). */
  function activeWindow(ip: string): FailureWindow | null {
    const entry = byIp.get(ip);
    if (entry === undefined) {
      return null;
    }
    if (now() - entry.firstFailureAt >= windowMs) {
      byIp.delete(ip);
      return null;
    }
    return entry;
  }

  /** Enforces the size cap: drop expired windows first, then evict the one
   * that started oldest. */
  function makeRoom(): void {
    const cutoff = now() - windowMs;
    for (const [ip, entry] of byIp) {
      if (entry.firstFailureAt <= cutoff) {
        byIp.delete(ip);
      }
    }
    if (byIp.size >= maxEntries) {
      let oldestIp: string | undefined;
      let oldestAt = Infinity;
      for (const [ip, entry] of byIp) {
        if (entry.firstFailureAt < oldestAt) {
          oldestAt = entry.firstFailureAt;
          oldestIp = ip;
        }
      }
      if (oldestIp !== undefined) {
        byIp.delete(oldestIp);
      }
    }
  }

  return {
    isBlocked(ip) {
      const entry = activeWindow(ip);
      return entry !== null && entry.failures >= maxFailures;
    },
    recordFailure(ip) {
      const started = now();
      const entry = activeWindow(ip);
      if (entry !== null) {
        entry.failures += 1;
        return;
      }
      if (byIp.size >= maxEntries) {
        makeRoom();
      }
      byIp.set(ip, { failures: 1, firstFailureAt: started });
    },
    recordSuccess(ip) {
      byIp.delete(ip);
    },
    reset() {
      byIp.clear();
    },
    size() {
      return byIp.size;
    },
  };
}
