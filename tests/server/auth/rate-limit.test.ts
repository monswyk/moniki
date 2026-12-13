import { describe, expect, it } from 'vitest';
import { createLoginRateLimiter } from '../../../src/server/auth/rate-limit.js';

function fakeClock(startMs = 0): { now(): number; advance(ms: number): void } {
  let current = startMs;
  return {
    now: () => current,
    advance: (ms) => {
      current += ms;
    },
  };
}

describe('login rate limiter', () => {
  it('allows 10 failures inside the window and blocks the 11th attempt', () => {
    const clock = fakeClock();
    const limiter = createLoginRateLimiter({ now: clock.now });
    for (let attempt = 0; attempt < 10; attempt += 1) {
      expect(limiter.isBlocked('203.0.113.7')).toBe(false);
      limiter.recordFailure('203.0.113.7');
    }
    expect(limiter.isBlocked('203.0.113.7')).toBe(true);
  });

  it('tracks each IP on its own', () => {
    const clock = fakeClock();
    const limiter = createLoginRateLimiter({ now: clock.now });
    for (let attempt = 0; attempt < 10; attempt += 1) {
      limiter.recordFailure('203.0.113.7');
    }
    expect(limiter.isBlocked('198.51.100.2')).toBe(false);
  });

  it('the window expires 15 minutes after the first failure', () => {
    const clock = fakeClock();
    const limiter = createLoginRateLimiter({ now: clock.now });
    for (let attempt = 0; attempt < 10; attempt += 1) {
      limiter.recordFailure('203.0.113.7');
    }
    clock.advance(15 * 60 * 1000 - 1);
    expect(limiter.isBlocked('203.0.113.7')).toBe(true);
    clock.advance(1);
    expect(limiter.isBlocked('203.0.113.7')).toBe(false);
  });

  it('a successful login clears the counter', () => {
    const clock = fakeClock();
    const limiter = createLoginRateLimiter({ now: clock.now });
    limiter.recordFailure('203.0.113.7');
    limiter.recordFailure('203.0.113.7');
    limiter.recordSuccess('203.0.113.7');
    expect(limiter.size()).toBe(0);
    for (let attempt = 0; attempt < 9; attempt += 1) {
      limiter.recordFailure('203.0.113.7');
    }
    expect(limiter.isBlocked('203.0.113.7')).toBe(false);
  });

  it('caps the tracked IPs and evicts the oldest window when full', () => {
    const clock = fakeClock();
    const limiter = createLoginRateLimiter({ now: clock.now, maxEntries: 3 });
    limiter.recordFailure('ip-1');
    clock.advance(1);
    limiter.recordFailure('ip-2');
    clock.advance(1);
    limiter.recordFailure('ip-3');
    clock.advance(1);
    limiter.recordFailure('ip-4');
    expect(limiter.size()).toBe(3);
    expect(limiter.isBlocked('ip-1')).toBe(false);
    expect(limiter.size()).toBe(3);
  });

  it('drops expired entries instead of evicting live ones when the cap is hit', () => {
    const clock = fakeClock();
    const limiter = createLoginRateLimiter({ now: clock.now, maxEntries: 2 });
    limiter.recordFailure('old-ip');
    clock.advance(15 * 60 * 1000);
    limiter.recordFailure('fresh-ip');
    clock.advance(1);
    limiter.recordFailure('other-ip');
    // The expired window made room; the live one stays.
    expect(limiter.size()).toBe(2);
    expect(limiter.isBlocked('fresh-ip')).toBe(false);
  });

  it('reset() clears every counter', () => {
    const clock = fakeClock();
    const limiter = createLoginRateLimiter({ now: clock.now });
    for (let attempt = 0; attempt < 10; attempt += 1) {
      limiter.recordFailure('203.0.113.7');
    }
    limiter.reset();
    expect(limiter.isBlocked('203.0.113.7')).toBe(false);
    expect(limiter.size()).toBe(0);
  });
});
