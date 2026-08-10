# Prompt Operations Workbench

Prompt Operations Workbench (POW) is a local-first control plane for turning an unclear goal into an explicit, reusable AI workflow. Through Milestone 5 it provides the offline foundation, Prompt Studio, sequential workflows, durable runs, consent-bound provider dispatch, and an evidence-based Evaluation Lab.

POW is not a chat wrapper. Provider egress is disabled by default and requires a server-only credential handle, an allowlisted model and price profile, a complete exact-send review, and fresh one-shot user consent. POW does not perform external tool actions.

## Requirements

- Node.js 24.14 or newer in the 24.x line
- pnpm 11.16.x
- Windows, macOS, or Linux

## Local development

```powershell
pnpm install
pnpm check
pnpm dev
```

The development server binds to `127.0.0.1`. Open `http://127.0.0.1:3210`.

By default POW stores data in the operating system's application-data directory. Set `POW_DATA_DIR` to an isolated directory for development or testing.

## Provider configuration

Copy `.env.example` to `.env` and supply only the providers you intend to enable. Keys stay on the server and are never returned to the browser, stored in SQLite, or written to artifacts. `POW_PROVIDER_PROFILES_JSON` must explicitly pin each enabled provider, exact model identifier, token limits, temperature support, and integer micro-USD prices. Missing or invalid configuration fails closed.

Previewing a dispatch is local: it persists an immutable plan but sends nothing. The exact instructions, user data, frozen context identities, request body, token ceiling, and cost ceiling are shown before the consent checkbox becomes actionable. Consent expires, can be used once, and is consumed even if the provider request fails; retrying requires a fresh review.

OpenAI dispatches request `store: false`. This is a request setting, not a promise that the provider retains no operational data. Review each provider's current data terms before sending sensitive material.

## Milestone 5 boundaries

Available:

- create and list local projects;
- preserve append-only project brief revisions;
- create, list, revise, and explicitly delete local context items;
- preserve immutable, ordered context-pack versions with per-item approval state;
- inspect supported context inputs and flag suspicious instruction-like content;
- freeze an exact, content-addressed context manifest;
- store artifacts by SHA-256;
- create deterministic Markdown, YAML, JSON, and portable bundle exports;
- create and validate portable JSON bundles;
- engineer strict provider-independent PromptSpecs from a simple authoring form;
- preserve separate task, authority, evidence, failure, model/cost, tool, context, variable, and output controls;
- preview OpenAI/Codex, Claude, and Gemini request shapes without making a provider call;
- validate text and recursive JSON output contracts;
- preserve immutable prompt history with structured diffs and stale-edit protection;
- execute deterministic offline mock fixtures for tests;
- create immutable, versioned sequential workflows with explicit step contracts;
- model input, context-selection, model, transform, validation, evaluation, approval, and export steps;
- run approved workflow versions against a deterministic local mock executor;
- pause at human approval gates and require a recorded local-user decision to continue;
- cancel runs and restart failed steps without silently repeating completed steps;
- persist append-only run events, intermediate outputs, token/cost/latency metadata, decisions, and hashed artifacts;
- inspect a run timeline and its outputs in the Run Lab;
- configure server-only OpenAI and Anthropic credential handles;
- allowlist exact provider/model profiles with explicit token limits and micro-USD pricing;
- review the complete rendered instructions, user data, frozen context manifest, and auth-free provider request before egress;
- enforce expiring, hash-bound, single-use local-user consent;
- dispatch through narrow OpenAI Responses API and Anthropic Messages API adapters with tools and write actions disabled;
- fail closed on model, credential-handle, request-hash, expiry, token, cost, policy, and output-contract mismatches;
- quarantine output when provider-reported usage exceeds the approved token or cost ceiling;
- persist immutable plans, consent, safe events, terminal outcomes, and content-addressed artifacts;
- create immutable weighted rubrics, deterministic check suites, and versioned test datasets;
- bind human ratings and deterministic reports to exact output artifacts;
- compare complete baseline/candidate case matrices for score, pass rate, cost, latency, and regressions;
- record baseline/candidate/tie/neither as evaluation evidence without promotion authority;
- run unit/integration tests without network or provider credentials.

Postponed:

- proposal-only optimization, automated experiments, promotion, and rollback records;
- additional model providers, streaming, tool calls, and automatic retry;
- cloud sync, accounts, teams, telemetry, and external-action tools.

See [ARCHITECTURE.md](ARCHITECTURE.md) and [SECURITY.md](SECURITY.md).
