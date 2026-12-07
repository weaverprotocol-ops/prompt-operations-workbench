# Prompt Operations Workbench

Prompt Operations Workbench (POW) is a local-first control plane for turning an unclear goal into an explicit, reusable AI workflow. Through Milestone 8 it provides the offline foundation, guided intake, Prompt Studio, ten runnable starter playbooks, sequential workflows, durable runs, consent-bound provider dispatch, an evidence-based Evaluation Lab, governed proposal-only prompt optimization, and the RFP Evidence Engine conformance pack.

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

## Verified quickstart

Verified in a fresh Windows clone with Node.js 24.22.3 and pnpm 11.16.0.
The SQLite dependency includes native code; a local C++ build toolchain may be
needed if the package manager cannot reuse a compatible build.

```powershell
pnpm install
pnpm check
pnpm dev
```

`pnpm check` ran lint, type checking, 441 tests across 27 test files, and the
production build. The local development page returned HTTP 200 at
`http://127.0.0.1:3210/` without provider credentials. This is a local check,
not a hosted deployment or a live provider test.

## Provider configuration

Copy `.env.example` to `.env` and supply only the providers you intend to enable. Keys stay on the server and are never returned to the browser, stored in SQLite, or written to artifacts. `POW_PROVIDER_PROFILES_JSON` must explicitly pin each enabled provider, exact model identifier, token limits, temperature support, and integer micro-USD prices. Missing or invalid configuration fails closed.

Previewing a dispatch is local: it persists an immutable plan but sends nothing. The exact instructions, user data, frozen context identities, request body, token ceiling, and cost ceiling are shown before the consent checkbox becomes actionable. Consent expires, can be used once, and is consumed even if the provider request fails; retrying requires a fresh review.

OpenAI dispatches request `store: false`. This is a request setting, not a promise that the provider retains no operational data. Review each provider's current data terms before sending sensitive material.

## Milestone 7 boundaries

Available:

- generate up to three deterministic, rule-based prompt-improvement proposals per run, each with an exact diff, rationale, hypothesis, targeted metrics, downside, model/config change, and estimated worst-case cost;
- enforce protected-field and unsafe-monotone-change rejection at proposal sealing, independently re-verified by storage (seal hash and reclassified diff) before any proposal is persisted, not only at generation time;
- run offline experiments across a dataset's validation and held-out splits using the deterministic mock, scoring the compiled instruction text (never the mock output) against a real check suite, with each compiled validation case registered as a genuine, human-reviewable Evaluation Lab target;
- compute a deterministic, fail-closed eligibility report — always derived from the stored aggregate, never accepted as a caller-supplied value — that can never reach eligible on structural signal alone, and requires a real human rubric review bound to one of the experiment's own targets;
- record accept/reject decisions for every proposal, keeping rejected candidates traceable rather than discarded;
- prepare a promotion as a persisted, hash-identified, single-use, expiring draft, then confirm it against live state re-derived independently — a state change between the two produces a genuine, distinct staleness error;
- request human-approved promotion that fails closed without a visible diff, required experiment results, no unacknowledged safety regression, an explicit rollback target, and an authority reference;
- roll back to any prior promoted version by exact content-hash match, with any weakening relative to the current head disclosed and requiring the same explicit acknowledgment promotion requires;
- enforce the promotion gate as a SQLite trigger bound to the exact intent that authorized it — no non-draft prompt version can be written without its own consumed, content-hash-bound promotion intent, regardless of which code path attempts it;
- review candidates, diffs, experiment evidence, and the promotion ledger in the Candidate Review Queue;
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

- live-provider-backed experiments (experiments use only the deterministic offline mock; real dispatch would need a batch consent/budget design beyond M4's per-request consent);
- LLM-generated proposals (the generator is deterministic and rule-based, not model-backed) and automatic discovery of proposal evidence (evidence is operator-supplied; auto-discovery would reuse the same offline-experiment pipeline against the base prompt);
- rubric-based *comparison* (`compareEvaluationSides`) inside experiments — a human rubric review is now real, artifact-bound evidence gating eligibility (M7), but the comparison report itself is not yet wired into the experiment flow;
- additional model providers, streaming, tool calls, and automatic retry;
- cloud sync, accounts, teams, telemetry, and external-action tools.

## Milestone 8 boundaries

Added:

- guided intake: state a goal in plain language and get a local draft brief with no provider configured, plus 2–4 material questions;
- an editable Question Tree (edit, defer, reject, add, reorder) whose answers fold into the persisted brief;
- ten editable, versioned starter playbooks, each shipping its own complete seed PromptSpecs so a materialized playbook runs without any prompt authoring. A **Starter playbooks** section in the Command Center copies one into the selected project: its prompts and workflow become ordinary editable entries, correctly bound to each other, and the workflow is immediately runnable. Copies are independent — editing one never touches the seed or another copy;
- the RFP Evidence Engine conformance domain pack under the stable ID `rfp-evidence-engine@1.0.0` — 7 state namespaces, 13 ordered stages with fail-closed gates, 5 evidence statuses, and an explicit human release requiring a named actor and five-point certification;
- onboarding, basic/expert help, and privacy/data-deletion/AI-limits documentation;
- an accessibility, responsive, empty/error/loading and performance pass;
- a critical-path and adversarial end-to-end suite.

Known limitations:

- the Question Tree itself is session-scoped and does not survive a reload; the user's answers do, because they are folded into the persisted brief. Durable question storage needs a new migration and is deferred;
- copying a playbook stores each seed prompt in full, but **saving a revision to one from Prompt Studio flattens it** — the editor round-trips through the simplified authoring draft, so a seed prompt's quality checks and its detailed JSON output schema are replaced by a generic `{result: string}` contract. This is pre-existing editor behavior; the copy itself is lossless;
- the RFP Evidence Engine pack appears in the UI as a **read-only conformance reference** — its thirteen stages, fail-closed gates, state namespaces and release requirements. It is a contract to build against, not a template: unlike a starter playbook there is no workflow or prompt to copy, and POW does not execute an RFP process for you;
- Milestone 8's forward-planning half is documentation only, by design. See [docs/planning/](docs/planning/) — nothing there is implemented.

## Documentation

- [Getting started](docs/onboarding.md) — first-run walkthrough, offline, no provider keys needed.
- [Help topics](docs/help/README.md) — index and glossary.
- [Basic help](docs/help/basic.md) — every control explained plainly.
- [Expert help](docs/help/expert.md) — schemas, hashes, diffs, immutability invariants, promotion gates.
- [Privacy](docs/privacy.md) — what POW stores, where, what leaves the machine, and what protection is *not* claimed.
- [Data and deletion](docs/data-and-deletion.md) — lifecycle, append-only semantics, what deletion does and does not remove.
- [AI limits](docs/ai-limits.md) — what models can and cannot do, and where human judgment is structurally required.
- [Forward planning](docs/planning/) — Milestone 8 design studies for work that is deliberately not built.

See [ARCHITECTURE.md](ARCHITECTURE.md) and [SECURITY.md](SECURITY.md).
