/**
 * Key Rotator & Sliding-Window Quoldown Engine.
 *
 * Implements positional key distribution, least-used score selection,
 * Pacific-day (00:00 UTC-8) quota resets, and granular cooldown classification:
 * - 429 Daily Quota -> Cooldown until Pacific Midnight
 * - 429 Regional RPM -> 60-second sliding window cooldown
 * - 503 High Demand -> 5-second transient backoff
 */

export function calculatePacificMidnightResetMs(nowDate = new Date()) {
  const pacificStr = nowDate.toLocaleString("en-US", { timeZone: "America/Los_Angeles" });
  const pacificDate = new Date(pacificStr);

  const nextMidnight = new Date(pacificDate);
  nextMidnight.setHours(24, 0, 0, 0);

  const diffMs = nextMidnight.getTime() - pacificDate.getTime();
  return Math.max(1000, diffMs);
}

export class KeyRotator {
  constructor({
    keys = [],
    provider = "gemini",
    rpmCap = 15,
    rpdCap = 1500,
    keyHotRatio = 0.8,
  } = {}) {
    this.provider = provider;
    this.keys = keys.map((k, idx) => ({ id: `key-${idx + 1}`, value: k }));
    this.rpmCap = rpmCap;
    this.rpdCap = rpdCap;
    this.keyHotRatio = keyHotRatio;

    // Per-key telemetry: { cooldownUntil: 0, rpd: 0, rpmWindow: [], tpmWindow: [], leases: 0 }
    this.metrics = new Map();
    for (const key of this.keys) {
      this.metrics.set(key.id, {
        cooldownUntil: 0,
        cooldownReason: null,
        rpd: 0,
        requests: [],
        tokens: [],
        leases: 0,
      });
    }

    this.rrIndex = 0;
  }

  #cleanSlidingWindow(metric, now = Date.now()) {
    const cutoff = now - 60000;
    metric.requests = metric.requests.filter((t) => t > cutoff);
    metric.tokens = metric.tokens.filter((item) => item.time > cutoff);
  }

  getMetrics(keyId) {
    const metric = this.metrics.get(keyId);
    if (!metric) return null;
    this.#cleanSlidingWindow(metric);
    const rpm = metric.requests.length;
    const tpm = metric.tokens.reduce((acc, item) => acc + item.count, 0);
    return {
      keyId,
      rpm,
      rpd: metric.rpd,
      tpm,
      cooldownUntil: metric.cooldownUntil,
      isCoolingDown: metric.cooldownUntil > Date.now(),
      cooldownReason: metric.cooldownReason,
    };
  }

  recordUsage(keyId, tokenCount = 100) {
    const metric = this.metrics.get(keyId);
    if (!metric) return;
    const now = Date.now();
    metric.requests.push(now);
    metric.tokens.push({ time: now, count: tokenCount });
    metric.rpd += 1;
  }

  triggerCooldown(keyId, { statusCode = 429, errorMsg = "" } = {}) {
    const metric = this.metrics.get(keyId);
    if (!metric) return;

    const now = Date.now();
    let cooldownMs = 60000;
    let reason = "rpm_limit";

    const isDailyQuota =
      statusCode === 429 &&
      (errorMsg.includes("RESOURCE_EXHAUSTED") ||
        errorMsg.includes("daily") ||
        errorMsg.includes("per-day") ||
        errorMsg.includes("quota"));

    const isHighDemand = statusCode === 503 || errorMsg.includes("high demand") || errorMsg.includes("UNAVAILABLE");

    if (isDailyQuota) {
      cooldownMs = calculatePacificMidnightResetMs();
      reason = "daily_quota_exhausted";
    } else if (isHighDemand) {
      cooldownMs = 5000;
      reason = "high_demand_503";
    } else {
      cooldownMs = 60000;
      reason = "regional_rpm_limit";
    }

    metric.cooldownUntil = now + cooldownMs;
    metric.cooldownReason = reason;

    return { keyId, cooldownMs, reason };
  }

  pickKey({ strategy = "least-used" } = {}) {
    const now = Date.now();
    const available = [];
    const nonCooledHot = [];

    for (const key of this.keys) {
      const metric = this.metrics.get(key.id);
      this.#cleanSlidingWindow(metric, now);

      if (metric.cooldownUntil > now) continue;

      const rpm = metric.requests.length;
      const tpm = metric.tokens.reduce((acc, item) => acc + item.count, 0);
      const score = 0.4 * (rpm / this.rpmCap) + 0.3 * (metric.rpd / this.rpdCap) + 0.3 * (tpm / 100000);

      if (rpm >= this.rpmCap * this.keyHotRatio) {
        nonCooledHot.push({ key, metric, score });
        continue; // Prefer cool keys below hot ceiling first
      }

      available.push({ key, metric, score });
    }

    const pool = available.length > 0 ? available : nonCooledHot;
    const isHotFallback = available.length === 0 && nonCooledHot.length > 0;

    if (pool.length === 0) {
      // Emergency fallback: every key is actively in cooldown; pick earliest expiring cooldown
      let earliestKey = null;
      let minCooldown = Infinity;
      for (const key of this.keys) {
        const m = this.metrics.get(key.id);
        if (m.cooldownUntil < minCooldown) {
          minCooldown = m.cooldownUntil;
          earliestKey = key;
        }
      }
      return { key: earliestKey, isFallback: true, cooldownRemainingMs: Math.max(0, minCooldown - now) };
    }

    if (strategy === "least-used") {
      pool.sort((a, b) => a.score - b.score);
      return { key: pool[0].key, isFallback: isHotFallback, score: pool[0].score };
    }

    // Default round-robin
    const selected = pool[this.rrIndex % pool.length];
    this.rrIndex += 1;
    return { key: selected.key, isFallback: isHotFallback };
  }
}

/** In-memory store for preserving Gemini thought signatures across multi-turn sessions. */
export class ThoughtSignatureStore {
  constructor() {
    this.signatures = new Map();
  }

  saveSignature(sessionId, thoughtSignature) {
    if (!sessionId || !thoughtSignature) return;
    this.signatures.set(sessionId, {
      signature: thoughtSignature,
      updatedAt: Date.now(),
    });
  }

  getSignature(sessionId) {
    const entry = this.signatures.get(sessionId);
    return entry ? entry.signature : null;
  }
}
