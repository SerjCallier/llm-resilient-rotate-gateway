# LLM Resilient Rotate & Multi-Vendor Failover Gateway

[![CI](https://github.com/SerjCallier/llm-resilient-rotate-gateway/actions/workflows/ci.yml/badge.svg)](https://github.com/SerjCallier/llm-resilient-rotate-gateway/actions)
![Node.js](https://img.shields.io/badge/node-%3E%3D20.0.0-brightgreen.svg)
![Zero Deps](https://img.shields.io/badge/dependencies-0%20runtime-blue.svg)
![Tests](https://img.shields.io/badge/tests-9%2F9%20passing-brightgreen.svg)
![License](https://img.shields.io/badge/license-MIT-green.svg)

**English** | [Español](README.es.md)

Sanitized architectural proof of concept unifying two production LLM infrastructure engines (**Key-Rotating Quota Gateway** + **Multi-Vendor Failover Router**): **weighted least-used key selection (`RPM/RPD/TPM`)**, **granular cooldown classification** (Pacific midnight reset vs 60s regional RPM vs 5s `503` high demand), **cycle-safe cross-provider failover** (`Gemini → Groq → NVIDIA NIM`), **SSE split-chunk model masking**, and **multi-turn reasoning `thoughtSignature` persistence**. Runs 100% offline with zero runtime dependencies.

> Extracted and generalized from production high-throughput proxy systems, completely stripped of real API keys, internal project IDs, and operational logs.

---

![LLM Resilient Rotate & Failover Gateway Architecture](docs/architecture-gateway.svg)

---

## Why This Architecture Exists

Production AI agents fail in predictable ways when backed by a single vendor or naive round-robin API keys:

1. **Coarse-grained rate-limit handling:** Treating every `429` or `503` the same either burns exhausted daily-quota keys repeatedly or benches healthy keys for hours during a 5-second transient spike.
2. **Hot-key saturation & uneven RPD exhaustion:** Naive round-robin keeps hammering keys near their RPM ceiling, starving idle keys and triggering cascade failures.
3. **Brittle client contracts on vendor failover:** Switching mid-stream or mid-session to a secondary provider breaks downstream tooling if the returned SSE `model` field changes unexpectedly or multi-turn reasoning signatures are dropped.

This gateway solves all three with deterministic, zero-dependency primitives:

- **Weighted Least-Used Pool (`KeyRotator`):** Evaluates `0.4*(RPM/cap) + 0.3*(RPD/cap) + 0.3*(TPM/100k)` over a 60s sliding window, skips hot keys above `keyHotRatio` (while still balancing evenly across remaining healthy keys under saturation), and falls back to earliest-expiring cooldown only when 100% of keys are cooled down.
- **Granular Cooldown Classifier:** Distinguishes `RESOURCE_EXHAUSTED` daily quotas (cooldown calculated dynamically until `America/Los_Angeles` `00:00`), regional RPM limits (`60s` cooldown), and `503 UNAVAILABLE` spikes (`5s` fast retry).
- **Cycle-Safe Cross-Vendor Cascade (`MultiVendorRouter`):** Resolves deterministic fallback chains across models and vendors (`Gemini → Groq → NVIDIA NIM`) without cycles, triggering failover on `403`/`404`/`429`/`502`/`503`/`504` or payload quota errors.
- **SSE Split-Chunk Model Masking (`SseStreamRewriter`):** Buffers partial SSE lines across TCP chunks and rewrites fallback model identifiers back to the requested model so downstream OpenAI-compatible SDKs stay oblivious to failovers.
- **Thought Signature Store (`ThoughtSignatureStore`):** Preserves opaque multi-turn reasoning signatures per session across key rotations.

---

## System Architecture Flow

```mermaid
flowchart LR
    classDef client fill:#1e293b,stroke:#38bdf8,stroke-width:2px,color:#fff;
    classDef engine fill:#0f172a,stroke:#6366f1,stroke-width:2px,color:#fff;
    classDef vendor fill:#064e3b,stroke:#10b981,stroke-width:2px,color:#fff;
    classDef store fill:#1e1b4b,stroke:#f59e0b,stroke-width:2px,color:#fff;

    APP["AI Agent / Client SDK<br/>(/v1/chat/completions)"]:::client

    subgraph GW["⚡ LLM Resilient Rotate Gateway"]
        direction TB
        ROT["KeyRotator<br/>Least-Used Score · Hot Ratio"]:::engine
        COOL["Cooldown Classifier<br/>Pacific 00:00 · 60s · 5s"]:::store
        FAIL["MultiVendorRouter<br/>Cycle-Safe Cascade"]:::engine
        SSE["SseStreamRewriter<br/>Split-Chunk Model Masking"]:::engine
        SIG["ThoughtSignatureStore<br/>Multi-Turn State"]:::store
    end

    P1["Primary: Gemini Pool<br/>(N Rotating Keys)"]:::vendor
    P2["Fallback 1: Groq<br/>(Llama 3.3 70B)"]:::vendor
    P3["Fallback 2: NVIDIA NIM<br/>(Hosted Inference)"]:::vendor

    APP --> ROT
    ROT <--> COOL
    ROT --> SIG
    ROT --> FAIL
    FAIL -->|primary| P1
    FAIL -->|429/503/403| P2
    FAIL -->|cascade| P3
    P1 & P2 & P3 -->|raw SSE chunks| SSE
    SSE -->|normalized OpenAI SSE| APP
```

---

## Sequence: Rate-Limit Detection & Cross-Vendor Masking

```mermaid
sequenceDiagram
    autonumber
    actor Agent as AI Agent SDK
    participant GW as Rotate & Failover Gateway
    participant Pool as KeyRotator + Cooldowns
    participant Primary as Primary Vendor (Gemini)
    participant Secondary as Secondary Vendor (Groq)

    Agent->>GW: POST /v1/chat/completions (model: gemini-2.5-pro, stream: true)
    GW->>Pool: pickKey(strategy: "least-used")
    Pool-->>GW: key-2 (lowest RPM/RPD/TPM score)
    GW->>Primary: Stream request with key-2 + thoughtSignature
    Primary-->>GW: 429 RESOURCE_EXHAUSTED (daily quota)
    GW->>Pool: triggerCooldown(key-2, 429 daily -> Pacific 00:00)
    GW->>GW: MultiVendorRouter.resolveFallbackChain() -> llama-3.3-70b-versatile
    GW->>Secondary: Replay stream request on Groq pool
    Secondary-->>GW: SSE chunk {"model":"llama-3.3-70b-versatile","delta":"..."}
    GW->>Agent: Masked SSE {"model":"gemini-2.5-pro","delta":"..."}
    Note over Agent,GW: Downstream SDK receives uninterrupted stream & stable model contract
```

---

## Tech Stack

| Layer | Technology | Role in Architecture |
| :--- | :--- | :--- |
| **Runtime** | Node.js 20+ (ESM, zero runtime deps) | High-concurrency non-blocking stream routing |
| **Pool Balancer** | `KeyRotator` (60s sliding window) | Weighted `0.4*RPM + 0.3*RPD + 0.3*TPM` + hot-key avoidance |
| **Quota Engine** | `calculatePacificMidnightResetMs` | Exact `America/Los_Angeles` daily reset vs 60s / 5s cooldowns |
| **Cascade Router** | `MultiVendorRouter` | Cycle-safe model & provider fallback chain resolution |
| **Stream Adapter** | `SseStreamRewriter` | Partial-line buffering & fallback model masking in SSE deltas |
| **Verification** | `node --test` + GitHub Actions | 8 deterministic offline unit tests & 500-request benchmark |

---

## Minimal Configuration Structure

Sensitive credentials remain in `.env` (see `.env.example`); routing policies and provider tiers live in `config.example.json`:

```json
{
  "rotation": {
    "strategy": "least-used",
    "weights": { "rpm": 0.4, "rpd": 0.3, "tpm": 0.3 },
    "keyHotRatio": 0.8,
    "maxRotationsPerModel": 3
  },
  "cooldowns": {
    "highDemand503Ms": 5000,
    "regionalRpmMs": 60000,
    "dailyQuotaResetTimezone": "America/Los_Angeles",
    "failoverStatusCodes": [403, 404, 429, 503]
  },
  "providers": [
    { "id": "gemini", "priority": 1, "rpmCap": 15, "rpdCap": 1500 },
    { "id": "groq", "priority": 2, "rpmCap": 30, "rpdCap": 14400 },
    { "id": "nvidia-nim", "priority": 3, "rpmCap": 40, "rpdCap": 5000 }
  ]
}
```

---

## Quickstart & Offline Verification

Requires **Node.js 20+**. No API keys or `npm install` needed.

```bash
git clone https://github.com/SerjCallier/llm-resilient-rotate-gateway.git
cd llm-resilient-rotate-gateway

# Run deterministic unit & HTTP/SSE integration test suite
npm test

# Run 500-request load distribution & failover benchmark
npm run demo

# Start native Node OpenAI-compatible HTTP/SSE gateway server (GET /health, POST /v1/chat/completions)
npm start
```

Observed benchmark output (`node src/demo.js`):

```json
{
  "requests_simulated": 500,
  "routing_decision_p50_ms": 0.0162,
  "routing_decision_p95_ms": 0.0597,
  "key_load_distribution": {
    "key-1": 25,
    "key-2": 141,
    "key-3": 140,
    "key-4": 140,
    "key-5": 54
  },
  "fallback_chain": [
    "gemini-2.5-pro",
    "gemini-2.5-flash",
    "llama-3.3-70b-versatile",
    "meta/llama-3.3-70b-instruct"
  ]
}
```

---

## Project Structure

```text
llm-resilient-rotate-gateway/
├── .github/workflows/ci.yml        # GitHub Actions CI (Node 20 & 22)
├── docs/architecture-gateway.svg   # Visual rotation & failover architecture chart
├── src/
│   ├── key-rotator.js              # Weighted least-used pool, cooldowns & ThoughtSignatureStore
│   ├── failover-router.js          # Cycle-safe cross-vendor cascade & SseStreamRewriter
│   ├── server.js                   # Native Node HTTP/SSE OpenAI-compatible gateway (/health, /v1/chat/completions)
│   ├── index.js                    # Public module exports
│   └── demo.js                     # Offline 500-request benchmark & SSE demo
├── tests/
│   ├── gateway.test.js             # 8 offline unit tests (node --test)
│   └── server.test.js              # Live HTTP/SSE failover & model masking integration test
├── config.example.json             # Minimal non-sensitive routing config
├── .env.example                    # Placeholder API keys template
├── README.md                       # English documentation
└── README.es.md                    # Spanish documentation
```

---

## License

MIT © [Sergio Callier](https://github.com/SerjCallier)
