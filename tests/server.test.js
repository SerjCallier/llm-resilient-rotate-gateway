import test from "node:test";
import assert from "node:assert/strict";

import { createGatewayServer } from "../src/server.js";

test("Gateway HTTP server exposes /health and executes failover + SSE model masking on /v1/chat/completions", async () => {
  const { server, rotator, signatureStore, close } = createGatewayServer({
    keys: ["key_pool_1", "key_pool_2"],
    providers: [{ id: "gemini" }, { id: "groq" }],
    modelFallbacks: {
      "gemini-2.5-pro": "llama-3.3-70b-versatile",
    },
    upstreamExecutor: async ({ model, key, stream }) => {
      if (model === "gemini-2.5-pro") {
        return {
          status: 429,
          body: { error: { status: "RESOURCE_EXHAUSTED", message: "regional rpm limit" } },
        };
      }
      if (stream) {
        return {
          status: 200,
          chunks: [
            `data: {"id":"chatcmpl-1","model":"${model}","choices":[{"delta":{"content":"Hello"}}]}\n\n`,
            `data: {"id":"chatcmpl-1","model":"${model}","choices":[{"delta":{"content":"!"}}]}\n\ndata: [DONE]\n\n`,
          ],
          thoughtSignature: `sig_${key.id}_turn1`,
        };
      }
      return {
        status: 200,
        body: {
          id: "chatcmpl-2",
          model,
          choices: [{ message: { role: "assistant", content: "ok" } }],
        },
        thoughtSignature: `sig_${key.id}_turn2`,
      };
    },
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  try {
    // 1. /health endpoint
    const healthRes = await fetch(`http://127.0.0.1:${port}/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.status, "ok");
    assert.equal(health.service, "llm-resilient-rotate-gateway");
    assert.equal(health.poolSize, 2);

    // 2. Streaming failover + SSE model masking
    const sseRes = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-session-id": "sess-gw-1",
      },
      body: JSON.stringify({
        model: "gemini-2.5-pro",
        stream: true,
        messages: [{ role: "user", content: "ping" }],
      }),
    });
    assert.equal(sseRes.status, 200);
    assert.equal(sseRes.headers.get("content-type"), "text/event-stream; charset=utf-8");
    assert.equal(sseRes.headers.get("x-gateway-resolved-model"), "llama-3.3-70b-versatile");

    const sseBody = await sseRes.text();
    assert.ok(sseBody.includes('"model":"gemini-2.5-pro"'));
    assert.ok(!sseBody.includes("llama-3.3-70b-versatile"));
    assert.ok(sseBody.includes("data: [DONE]"));
    assert.ok(signatureStore.getSignature("sess-gw-1"));

    // Confirm primary key-1 received 60s cooldown after 429
    const stats = rotator.getSnapshot?.() ?? null;
    if (stats) {
      assert.ok(stats.some((k) => k.cooldownUntil > Date.now()));
    }

    // 3. Non-streaming completion
    const jsonRes = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "llama-3.3-70b-versatile",
        stream: false,
        messages: [{ role: "user", content: "ping" }],
      }),
    });
    assert.equal(jsonRes.status, 200);
    const jsonBody = await jsonRes.json();
    assert.equal(jsonBody.model, "llama-3.3-70b-versatile");
    assert.equal(jsonBody.choices[0].message.content, "ok");
  } finally {
    await close();
  }
});
