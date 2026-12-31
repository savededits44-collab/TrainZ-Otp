import { hashKey } from './otp.js';

function parsePositiveInt(raw, fallback) {
  const n = Number.parseInt(String(raw ?? ''), 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export function getRateLimits() {
  return {
    SEND_PER_EMAIL_15M: {
      maxRequests: parsePositiveInt(process.env.MAX_OTP_EMAIL_PER_15M, 5),
      windowSeconds: 15 * 60, // 5 OTP requests per email per 15 minutes
    },
    SEND_PER_EMAIL_DAY: {
      maxRequests: parsePositiveInt(process.env.MAX_OTP_EMAIL_PER_DAY, 10),
      windowSeconds: 24 * 60 * 60, // 10 OTP requests per email per 24 hours
    },
    SEND_PER_IP_15M: {
      maxRequests: parsePositiveInt(process.env.MAX_OTP_IP_PER_15M, 15),
      windowSeconds: 15 * 60, // 15 OTP requests per IP per 15 minutes
    },
    VERIFY_PER_IP_15M: {
      maxRequests: parsePositiveInt(process.env.MAX_VERIFY_IP_PER_15M, 30),
      windowSeconds: 15 * 60, // 30 verify attempts per IP per 15 minutes
    },
    GLOBAL_SEND_HOURLY: {
      maxRequests: parsePositiveInt(process.env.GLOBAL_EMAIL_LIMIT_HOURLY, 200),
      windowSeconds: 60 * 60,
    },
    GLOBAL_SEND_DAILY: {
      maxRequests: parsePositiveInt(process.env.GLOBAL_EMAIL_LIMIT_DAILY, 1000),
      windowSeconds: 24 * 60 * 60,
    },
  };
}

// Backward-compatible constant export
export const RATE_LIMITS = {
  SEND_PER_EMAIL: { maxRequests: 5, windowSeconds: 15 * 60 },
  SEND_PER_EMAIL_DAY: { maxRequests: 10, windowSeconds: 24 * 60 * 60 },
  SEND_PER_IP: { maxRequests: 15, windowSeconds: 15 * 60 },
  VERIFY_PER_IP: { maxRequests: 30, windowSeconds: 15 * 60 },
};

export const RATE_LIMITS_COLLECTION = 'otp_rate_limits';

/**
 * Checks and increments a Firestore-backed fixed-window rate limiter atomically.
 * Zero server memory is used — safe across Vercel serverless instances and regions.
 */
export async function consumeRateLimit(
  db,
  { scope, key, maxRequests, windowSeconds, nowMs = Date.now() },
) {
  const docId = hashKey(`rl_${scope}`, key || 'unknown');
  const ref = db.collection(RATE_LIMITS_COLLECTION).doc(docId);
  const windowMs = windowSeconds * 1000;

  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const data = snap.exists ? snap.data() : null;

    const resetAtMs = Number(data?.resetAtMs || 0);
    const isWindowActive = nowMs < resetAtMs;

    if (!isWindowActive) {
      tx.set(ref, {
        scope,
        count: 1,
        resetAtMs: nowMs + windowMs,
        updatedAtMs: nowMs,
        expiresAt: new Date(nowMs + windowMs + 60 * 60 * 1000),
      });
      return {
        allowed: true,
        retryAfterSeconds: 0,
        remaining: Math.max(0, maxRequests - 1),
      };
    }

    const currentCount = Number(data.count || 0);
    if (currentCount >= maxRequests) {
      const retryAfterSeconds = Math.max(1, Math.ceil((resetAtMs - nowMs) / 1000));
      return {
        allowed: false,
        retryAfterSeconds,
        remaining: 0,
      };
    }

    tx.update(ref, {
      count: currentCount + 1,
      updatedAtMs: nowMs,
    });

    return {
      allowed: true,
      retryAfterSeconds: 0,
      remaining: Math.max(0, maxRequests - (currentCount + 1)),
    };
  });
}

function getUtcHourBucket(nowMs) {
  const d = new Date(nowMs);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(
    d.getUTCDate(),
  ).padStart(2, '0')}T${String(d.getUTCHours()).padStart(2, '0')}`;
}

function getUtcDayBucket(nowMs) {
  const d = new Date(nowMs);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(
    d.getUTCDate(),
  ).padStart(2, '0')}`;
}

/**
 * Enforces global hourly and daily email sending caps to protect the Brevo quota.
 */
export async function consumeGlobalEmailQuota(db, { nowMs = Date.now(), limits = getRateLimits() } = {}) {
  const hourBucket = getUtcHourBucket(nowMs);
  const hourly = await consumeRateLimit(db, {
    scope: 'global_hour',
    key: hourBucket,
    maxRequests: limits.GLOBAL_SEND_HOURLY.maxRequests,
    windowSeconds: limits.GLOBAL_SEND_HOURLY.windowSeconds,
    nowMs,
  });
  if (!hourly.allowed) {
    return {
      allowed: false,
      scope: 'global_hour',
      retryAfterSeconds: hourly.retryAfterSeconds,
    };
  }

  const dayBucket = getUtcDayBucket(nowMs);
  const daily = await consumeRateLimit(db, {
    scope: 'global_day',
    key: dayBucket,
    maxRequests: limits.GLOBAL_SEND_DAILY.maxRequests,
    windowSeconds: limits.GLOBAL_SEND_DAILY.windowSeconds,
    nowMs,
  });
  if (!daily.allowed) {
    return {
      allowed: false,
      scope: 'global_day',
      retryAfterSeconds: daily.retryAfterSeconds,
    };
  }

  return { allowed: true, retryAfterSeconds: 0 };
}
