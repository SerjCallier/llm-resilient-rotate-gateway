import http from "node:http";
import { fileURLToPath } from "node:url";
import {
  KeyRotator,
  ThoughtSignatureStore,
  MultiVendorRouter,
  SseStreamRewriter,
} from "./index.js";

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8");
        resolve(raw ? JSON.parse(raw) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

function defaultSandboxExecutor({ model, key, stream }) {
  const id = `chatcmpl-local-${Date.now()}`;
  if (stream) {
    return {
      status: 200,
      chunks: [
        `data: ${JSON.stringify({ id, object: "chat.completion.chunk", model, choices: [{ index: 0, delta: { role: "assistant", content: "Gateway active via " } }] })}\n\n`,
        `data: ${JSON.stringify({ id, object: "chat.completion.chunk", model, choices: [{ index: 0, delta: { content: key.id } }] })}\n\n`,
        "data: [DONE]\n\n",
      ],
    };
  }
  return {
    status: 200,
    body: {
      id,
      object: "chat.completion",
      model,
      choices: [{ index: 0, message: { role: "assistant", content: `Gateway active via ${key.id}` }, finish_reason: "stop" }],
    },
  };
}

export function createGatewayServer({
  keys = ["key_pool_1", "key_pool_2", "key_pool_3"],
  providers = [{ id: "gemini" }, { id: "groq" }, { id: "nvidia-nim" }],
  modelFallbacks = {
    "gemini-2.5-pro": "gemini-2.5-flash",
    "gemini-2.5-flash": "llama-3.3-70b-versatile",
    "llama-3.3-70b-versatile": "meta/llama-3.3-70b-instruct",
  },
  rpmCap = 60,
  rpdCap = 1500,
  keyHotRatio = 0.8,
  upstreamExecutor = defaultSandboxExecutor,
} = {}) {
  const rotator = new KeyRotator({ keys, rpmCap, rpdCap, keyHotRatio });
  const router = new MultiVendorRouter({ providers, modelFallbacks });
  const signatureStore = new ThoughtSignatureStore();

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");

    if (req.method === "GET" && url.pathname === "/health") {
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(
        JSON.stringify({
          status: "ok",
          service: "llm-resilient-rotate-gateway",
          poolSize: rotator.keys.length,
          providers: Array.from(router.providers.keys()),
        }),
      );
      return;
    }

    if (req.method === "POST" && url.pathname === "/v1/chat/completions") {
      let body;
      try {
        body = await readJsonBody(req);
      } catch {
        res.writeHead(400, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "Invalid JSON request body" }));
        return;
      }

      const requestedModel = body.model || "gemini-2.5-pro";
      const stream = Boolean(body.stream);
      const sessionId = req.headers["x-session-id"];
      const priorSignature = typeof sessionId === "string" ? signatureStore.getSignature(sessionId) : null;
      const chain = router.resolveFallbackChain(requestedModel);

      let lastFailure = { status: 503, body: { error: "All fallback targets exhausted" } };

      for (const candidateModel of chain) {
        const pick = rotator.pickKey({ strategy: "least-used" });
        const upstreamRes = await upstreamExecutor({
          model: candidateModel,
          key: pick.key,
          stream,
          messages: body.messages || [],
          thoughtSignature: priorSignature,
        });

        if (upstreamRes.status >= 200 && upstreamRes.status < 300) {
          rotator.recordUsage(pick.key.id, body.max_tokens || 250);
          if (typeof sessionId === "string" && upstreamRes.thoughtSignature) {
            signatureStore.saveSignature(sessionId, upstreamRes.thoughtSignature);
          }

          if (stream) {
            res.writeHead(200, {
              "content-type": "text/event-stream; charset=utf-8",
              "cache-control": "no-cache",
              "x-gateway-key-id": pick.key.id,
              "x-gateway-requested-model": requestedModel,
              "x-gateway-resolved-model": candidateModel,
            });
            const rewriter = new SseStreamRewriter(requestedModel);
            for (const chunk of upstreamRes.chunks || []) {
              res.write(rewriter.processChunk(chunk));
            }
            const remainder = rewriter.flush?.();
            if (remainder) res.write(remainder);
            res.end();
            return;
          }

          const outBody = { ...(upstreamRes.body || {}), model: requestedModel };
          res.writeHead(200, {
            "content-type": "application/json; charset=utf-8",
            "x-gateway-key-id": pick.key.id,
            "x-gateway-requested-model": requestedModel,
            "x-gateway-resolved-model": candidateModel,
          });
          res.end(JSON.stringify(outBody));
          return;
        }

        const errorMsg = upstreamRes.body?.error?.message || upstreamRes.body?.error?.status || "";
        rotator.triggerCooldown(pick.key.id, { statusCode: upstreamRes.status, errorMsg });
        lastFailure = upstreamRes;

        if (!router.shouldFailover(upstreamRes.status, upstreamRes.body)) {
          break;
        }
      }

      res.writeHead(lastFailure.status || 502, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(lastFailure.body || { error: "Upstream failover exhausted" }));
      return;
    }

    res.writeHead(404, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ error: "Not found" }));
  });

  async function close() {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }

  return { server, rotator, router, signatureStore, close };
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const port = Number(process.env.PORT || 8787);
  const { server } = createGatewayServer();
  server.listen(port, "127.0.0.1", () => {
    console.log(JSON.stringify({ event: "gateway_listening", url: `http://127.0.0.1:${port}` }));
  });
}
