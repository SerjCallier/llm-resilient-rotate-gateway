import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  KeyRotator,
  ThoughtSignatureStore,
  calculatePacificMidnightResetMs,
  MultiVendorRouter,
  SseStreamRewriter,
} from "../src/index.js";

test("KeyRotator distributes traffic across least-used keys and skips hot keys near RPM cap", () => {
  const rotator = new KeyRotator({
    keys: ["AIza_fake_1", "AIza_fake_2", "AIza_fake_3"],
    rpmCap: 10,
    rpdCap: 1000,
    keyHotRatio: 0.8, // Hot cap at 8 RPM
  });

  // Push key-1 to hot threshold (8 requests)
  for (let i = 0; i < 8; i++) {
    rotator.recordUsage("key-1", 500);
  }
  // Push key-2 slightly
  rotator.recordUsage("key-2", 200);

  // Least-used must pick key-3 (0 requests)
  const pick1 = rotator.pickKey({ strategy: "least-used" });
  assert.equal(pick1.key.id, "key-3");
  assert.equal(pick1.isFallback, false);

  // Record usage on key-3 so key-2 and key-3 balance out, key-1 remains skipped
  for (let i = 0; i < 5; i++) {
    rotator.recordUsage("key-3", 500);
  }
  const pick2 = rotator.pickKey({ strategy: "least-used" });
  assert.equal(pick2.key.id, "key-2");
});

test("KeyRotator classifies 429 daily quota vs regional RPM vs 503 high demand cooldowns", () => {
  const rotator = new KeyRotator({
    keys: ["AIza_fake_1", "AIza_fake_2"],
    rpmCap: 15,
  });

  const daily = rotator.triggerCooldown("key-1", {
    statusCode: 429,
    errorMsg: "RESOURCE_EXHAUSTED: daily per-day quota exceeded",
  });
  assert.equal(daily.reason, "daily_quota_exhausted");
  assert.ok(daily.cooldownMs >= 1000 && daily.cooldownMs <= 24 * 3600 * 1000 + 1000);

  const highDemand = rotator.triggerCooldown("key-2", {
    statusCode: 503,
    errorMsg: "UNAVAILABLE: model experiencing high demand",
  });
  assert.equal(highDemand.reason, "high_demand_503");
  assert.equal(highDemand.cooldownMs, 5000);

  // Verify calculatePacificMidnightResetMs returns positive bounded duration
  const resetMs = calculatePacificMidnightResetMs(new Date("2026-11-23T18:00:00Z"));
  assert.ok(resetMs > 0 && resetMs <= 24 * 3600 * 1000);
});

test("KeyRotator continues balancing across non-cooled keys even when all exceed hot threshold", () => {
  const rotator = new KeyRotator({
    keys: ["AIza_fake_1", "AIza_fake_2", "AIza_fake_3"],
    rpmCap: 10,
    rpdCap: 1000,
    keyHotRatio: 0.5, // Hot cap at 5 RPM
  });

  const counts = { "key-1": 0, "key-2": 0, "key-3": 0 };
  for (let i = 0; i < 30; i++) {
    const pick = rotator.pickKey({ strategy: "least-used" });
    rotator.recordUsage(pick.key.id, 100);
    counts[pick.key.id] += 1;
  }

  assert.deepEqual(counts, { "key-1": 10, "key-2": 10, "key-3": 10 });
});

test("KeyRotator falls back cleanly to earliest expiring cooldown when all keys are exhausted", () => {
  const rotator = new KeyRotator({ keys: ["AIza_fake_1", "AIza_fake_2"] });

  rotator.triggerCooldown("key-1", { statusCode: 429, errorMsg: "regional rpm limit" }); // 60s
  rotator.triggerCooldown("key-2", { statusCode: 503, errorMsg: "high demand" }); // 5s

  const pick = rotator.pickKey({ strategy: "least-used" });
  assert.equal(pick.isFallback, true);
  assert.equal(pick.key.id, "key-2");
  assert.ok(pick.cooldownRemainingMs <= 5000);
});

test("ThoughtSignatureStore persists and retrieves reasoning signatures per session", () => {
  const store = new ThoughtSignatureStore();
  assert.equal(store.getSignature("sess-1"), null);

  store.saveSignature("sess-1", "sig_v2_opaque_reasoning_token");
  assert.equal(store.getSignature("sess-1"), "sig_v2_opaque_reasoning_token");
});

test("MultiVendorRouter resolves cycle-safe fallback chains and classifies failover triggers", () => {
  const router = new MultiVendorRouter({
    providers: [{ id: "gemini" }, { id: "groq" }, { id: "nvidia-nim" }],
    modelFallbacks: {
      "gemini-2.5-pro": "gemini-2.5-flash",
      "gemini-2.5-flash": "llama-3.3-70b-versatile",
      "llama-3.3-70b-versatile": "meta/llama-3.3-70b-instruct",
    },
  });

  const chain = router.resolveFallbackChain("gemini-2.5-pro");
  assert.deepEqual(chain, [
    "gemini-2.5-pro",
    "gemini-2.5-flash",
    "llama-3.3-70b-versatile",
    "meta/llama-3.3-70b-instruct",
  ]);

  assert.equal(router.shouldFailover(429), true);
  assert.equal(router.shouldFailover(503), true);
  assert.equal(router.shouldFailover(403), true);
  assert.equal(router.shouldFailover(400), false);
  assert.equal(router.shouldFailover(200, { error: { status: "RESOURCE_EXHAUSTED" } }), true);
});

test("SseStreamRewriter handles split frames and masks fallback model names back to requested model", () => {
  const rewriter = new SseStreamRewriter("gemini-2.5-pro");

  const part1 = 'data: {"id":"cmpl-1","model":"llama-3.3-70b-versatile","choices":[{"delta":{"content":"Hi"}}]}\n';
  const part2 = '\ndata: {"id":"cmpl-1","model":"llama-3.3-70b-ver';
  const part3 = 'satile","choices":[{"delta":{"content":"!"}}]}\n\ndata: [DONE]\n\n';

  const out1 = rewriter.processChunk(part1);
  const out2 = rewriter.processChunk(part2);
  const out3 = rewriter.processChunk(part3);
  const combined = out1 + out2 + out3;

  assert.ok(combined.includes('"model":"gemini-2.5-pro"'));
  assert.ok(!combined.includes("llama-3.3-70b-versatile"));
  assert.ok(combined.includes("data: [DONE]"));
});

test("Minimal config.example.json parses with safe non-secret defaults", () => {
  const cfgPath = path.resolve(process.cwd(), "config.example.json");
  const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
  assert.equal(cfg.rotation.strategy, "least-used");
  assert.equal(cfg.rotation.weights.rpm + cfg.rotation.weights.rpd + cfg.rotation.weights.tpm, 1);
  assert.equal(cfg.providers.length, 3);
});
