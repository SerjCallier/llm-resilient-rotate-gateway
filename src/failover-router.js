/**
 * Multi-Vendor Failover Router & SSE Stream Normalizer.
 *
 * Cascades requests across providers (Gemini -> Groq -> NVIDIA NIM) and models,
 * rewriting SSE streams on the fly to mask fallback model transitions from client applications.
 */

export class MultiVendorRouter {
  constructor({ providers = [], modelFallbacks = {} } = {}) {
    this.providers = new Map();
    for (const p of providers) {
      this.providers.set(p.id, p);
    }
    this.modelFallbacks = { ...modelFallbacks };
  }

  resolveFallbackChain(requestedModel) {
    const chain = [requestedModel];
    let curr = requestedModel;
    while (this.modelFallbacks[curr]) {
      curr = this.modelFallbacks[curr];
      if (!chain.includes(curr)) {
        chain.push(curr);
      }
    }
    return chain;
  }

  /**
   * Determine whether an HTTP status code or error payload warrants failing over
   * to a secondary vendor or fallback model.
   */
  shouldFailover(statusCode, errorBody = {}) {
    if ([403, 404, 429, 502, 503, 504].includes(statusCode)) {
      return true;
    }
    if (errorBody?.error?.code === "RESOURCE_EXHAUSTED" || errorBody?.error?.status === "RESOURCE_EXHAUSTED") {
      return true;
    }
    return false;
  }
}

/**
 * SSE Frame Parser & Model Name Masker for OpenAI-compatible chat completions.
 */
export class SseStreamRewriter {
  constructor(fallbackModelName) {
    this.fallbackModelName = fallbackModelName;
    this.buffer = "";
  }

  /**
   * Process incoming chunk buffer, extract SSE data lines, and rewrite model names.
   */
  processChunk(chunkString) {
    this.buffer += chunkString;
    const lines = this.buffer.split("\n");
    this.buffer = lines.pop(); // Retain incomplete trailing line

    const rewrittenChunks = [];

    for (let line of lines) {
      line = line.trim();
      if (!line || line.startsWith(":")) {
        rewrittenChunks.push(line ? line + "\n" : "\n");
        continue;
      }

      if (line.startsWith("data:")) {
        const payload = line.slice(5).trim();
        if (payload === "[DONE]") {
          rewrittenChunks.push("data: [DONE]\n\n");
          continue;
        }

        try {
          const parsed = JSON.parse(payload);
          if (parsed && typeof parsed === "object") {
            if (this.fallbackModelName && parsed.model) {
              parsed.model = this.fallbackModelName;
            }
          }
          rewrittenChunks.push(`data: ${JSON.stringify(parsed)}\n\n`);
        } catch {
          rewrittenChunks.push(`${line}\n`);
        }
      } else {
        rewrittenChunks.push(`${line}\n`);
      }
    }

    return rewrittenChunks.join("");
  }
}
