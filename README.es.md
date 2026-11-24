# LLM Resilient Rotate & Multi-Vendor Failover Gateway

[![CI](https://github.com/SerjCallier/llm-resilient-rotate-gateway/actions/workflows/ci.yml/badge.svg)](https://github.com/SerjCallier/llm-resilient-rotate-gateway/actions)
![Node.js](https://img.shields.io/badge/node-%3E%3D20.0.0-brightgreen.svg)
![Cero Deps](https://img.shields.io/badge/dependencias-0%20runtime-blue.svg)
![Tests](https://img.shields.io/badge/tests-9%2F9%20pasando-brightgreen.svg)
![Licencia](https://img.shields.io/badge/license-MIT-green.svg)

[English](README.md) | **Español**

Prueba de concepto arquitectónica sanitizada que unifica dos motores productivos de infraestructura LLM (**Gateway de Rotación por Cuota** + **Router Multi-Proveedor con Failover**): **selección ponderada least-used (`RPM/RPD/TPM`)**, **clasificación granular de cooldowns** (reset medianoche Pacífico vs 60s RPM regional vs 5s `503` alta demanda), **failover cross-provider sin ciclos** (`Gemini → Groq → NVIDIA NIM`), **enmascaramiento de modelo en streams SSE** y **persistencia de `thoughtSignature` multi-turno**. Corre 100% offline sin dependencias en runtime.

> Extraída y generalizada desde sistemas proxy productivos de alto tráfico, limpia de claves reales, IDs internos de proyectos o logs operativos.

---

![Arquitectura de Rotación y Failover Multi-Proveedor](docs/architecture-gateway.svg)

---

## Por qué existe esta arquitectura

Los agentes de IA en producción fallan de forma predecible cuando dependen de un único proveedor o de round-robin ingenuo:

1. **Manejo burdo de rate limits:** Tratar igual cualquier `429` o `503` quema claves con cuota diaria agotada o deja fuera claves sanas durante horas por un pico transitorio de 5 segundos.
2. **Saturación de hot-keys:** Un round-robin simple sigue golpeando claves cerca de su techo de RPM mientras desaprovecha claves ociosas.
3. **Contratos frágiles al hacer failover:** Cambiar de proveedor a mitad de flujo rompe SDKs cliente si cambia el campo `model` en el stream SSE o si se pierden las firmas de razonamiento entre turnos.

Este gateway resuelve los tres puntos con primitivas deterministas y sin dependencias:

- **Pool Ponderado Least-Used (`KeyRotator`):** Evalúa `0.4*(RPM/cap) + 0.3*(RPD/cap) + 0.3*(TPM/100k)` sobre una ventana deslizante de 60s, evita claves calientes sobre `keyHotRatio` (manteniendo balance parejo bajo saturación) y solo cae en fallback por expiración mínima si el 100% del pool está en cooldown.
- **Clasificador Granular de Cooldowns:** Diferencia cuota diaria `RESOURCE_EXHAUSTED` (cooldown calculado hasta las `00:00` en `America/Los_Angeles`), límite regional RPM (`60s`) y picos `503 UNAVAILABLE` (`5s`).
- **Cascada Cross-Vendor sin Ciclos (`MultiVendorRouter`):** Resuelve cadenas deterministas entre modelos y proveedores (`Gemini → Groq → NVIDIA NIM`) ante `403`/`404`/`429`/`502`/`503`/`504` o errores de cuota en payload.
- **Enmascaramiento SSE Multi-Chunk (`SseStreamRewriter`):** Bufferiza líneas parciales entre chunks TCP y reescribe el nombre del modelo fallback al modelo solicitado originalmente.
- **Store de `ThoughtSignature`:** Preserva firmas opacas de razonamiento entre turnos aunque rote la clave subyacente.

---

## Flujo de Arquitectura

```mermaid
flowchart LR
    classDef client fill:#1e293b,stroke:#38bdf8,stroke-width:2px,color:#fff;
    classDef engine fill:#0f172a,stroke:#6366f1,stroke-width:2px,color:#fff;
    classDef vendor fill:#064e3b,stroke:#10b981,stroke-width:2px,color:#fff;
    classDef store fill:#1e1b4b,stroke:#f59e0b,stroke-width:2px,color:#fff;

    APP["Agente IA / Client SDK<br/>(/v1/chat/completions)"]:::client

    subgraph GW["⚡ LLM Resilient Rotate Gateway"]
        direction TB
        ROT["KeyRotator<br/>Score Least-Used · Hot Ratio"]:::engine
        COOL["Clasificador Cooldowns<br/>Pacific 00:00 · 60s · 5s"]:::store
        FAIL["MultiVendorRouter<br/>Cascada sin Ciclos"]:::engine
        SSE["SseStreamRewriter<br/>Enmascarado SSE"]:::engine
        SIG["ThoughtSignatureStore<br/>Estado Multi-Turno"]:::store
    end

    P1["Primario: Pool Gemini<br/>(N Claves Rotativas)"]:::vendor
    P2["Fallback 1: Groq<br/>(Llama 3.3 70B)"]:::vendor
    P3["Fallback 2: NVIDIA NIM<br/>(Inferencia Hosted)"]:::vendor

    APP --> ROT
    ROT <--> COOL
    ROT --> SIG
    ROT --> FAIL
    FAIL -->|primario| P1
    FAIL -->|429/503/403| P2
    FAIL -->|cascada| P3
    P1 & P2 & P3 -->|chunks SSE crudos| SSE
    SSE -->|SSE OpenAI estable| APP
```

---

## Stack Tecnológico

| Capa | Tecnología | Rol en la Arquitectura |
| :--- | :--- | :--- |
| **Runtime** | Node.js 20+ (ESM, cero deps) | Routing de streams concurrentes sin bloqueo |
| **Balanceador** | `KeyRotator` (ventana 60s) | Score `0.4*RPM + 0.3*RPD + 0.3*TPM` + evasión de hot-keys |
| **Motor de Cuotas** | `calculatePacificMidnightResetMs` | Reset exacto `America/Los_Angeles` vs cooldowns de 60s / 5s |
| **Router Multi-Vendor** | `MultiVendorRouter` | Resolución de cascada de modelos y proveedores sin ciclos |
| **Adaptador SSE** | `SseStreamRewriter` | Buffering entre chunks y reescritura transparente del modelo |
| **Verificación** | `node --test` + GitHub Actions | 8 unit tests deterministas offline + benchmark de 500 requests |

---

## Inicio Rápido y Verificación Offline

Requiere **Node.js 20+**. No necesita claves API ni `npm install`.

```bash
git clone https://github.com/SerjCallier/llm-resilient-rotate-gateway.git
cd llm-resilient-rotate-gateway

# Ejecutar suite determinista de unit tests e integración HTTP/SSE
npm test

# Ejecutar benchmark offline de 500 requests y reescritura SSE
npm run demo

# Levantar servidor gateway HTTP/SSE compatible con OpenAI (/health, /v1/chat/completions)
npm start
```

---

## Licencia

MIT © [Sergio Callier](https://github.com/SerjCallier)
