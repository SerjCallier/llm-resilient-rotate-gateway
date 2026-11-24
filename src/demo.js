import { KeyRotator, MultiVendorRouter, SseStreamRewriter } from "./index.js";

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx];
}

async function main() {
  const rotator = new KeyRotator({
    keys: ["key_pool_1", "key_pool_2", "key_pool_3", "key_pool_4", "key_pool_5"],
    rpmCap: 60,
    rpdCap: 1500,
    keyHotRatio: 0.8,
  });

  const router = new MultiVendorRouter({
    providers: [{ id: "gemini" }, { id: "groq" }, { id: "nvidia-nim" }],
    modelFallbacks: {
      "gemini-2.5-pro": "gemini-2.5-flash",
      "gemini-2.5-flash": "llama-3.3-70b-versatile",
      "llama-3.3-70b-versatile": "meta/llama-3.3-70b-instruct",
    },
  });

  const iterations = 500;
  const latenciesMs = [];
  const distribution = {};

  for (let i = 0; i < iterations; i++) {
    const t0 = performance.now();
    const selection = rotator.pickKey({ strategy: "least-used" });
    rotator.recordUsage(selection.key.id, 350);

    // Simulate occasional 503 transient spike & 429 RPM hit
    if (i === 120) {
      rotator.triggerCooldown(selection.key.id, { statusCode: 503, errorMsg: "UNAVAILABLE: high demand" });
    } else if (i === 240) {
      rotator.triggerCooldown(selection.key.id, { statusCode: 429, errorMsg: "regional rpm limit" });
    }

    latenciesMs.push(performance.now() - t0);
    distribution[selection.key.id] = (distribution[selection.key.id] || 0) + 1;
  }

  latenciesMs.sort((a, b) => a - b);

  // Demonstrate SSE fallback model masking
  const rewriter = new SseStreamRewriter("gemini-2.5-pro");
  const maskedFrame = rewriter
    .processChunk('data: {"id":"1","model":"llama-3.3-70b-versatile","choices":[{"delta":{"content":"ok"}}]}\n\n')
    .trim();

  console.log(
    JSON.stringify(
      {
        requests_simulated: iterations,
        routing_decision_p50_ms: Number(percentile(latenciesMs, 50).toFixed(4)),
        routing_decision_p95_ms: Number(percentile(latenciesMs, 95).toFixed(4)),
        key_load_distribution: distribution,
        fallback_chain: router.resolveFallbackChain("gemini-2.5-pro"),
        sse_masked_sample: maskedFrame,
      },
      null,
      2,
    ),
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
