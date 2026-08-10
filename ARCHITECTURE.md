# Milestone 5 Architecture

```text
Local browser
    -> loopback-only Next.js API
        -> application service
            -> validated domain schemas
            -> SQLite repository
            -> content-addressed artifact store
            -> context inspection / manifest compiler
            -> PromptSpec compiler / provider previews
            -> sequential workflow engine / local mock executor
            -> append-only run trace / artifact checkpoints
            -> consent-bound provider dispatch service
                -> OpenAI Responses adapter
                -> Anthropic Messages adapter
            -> export/import boundary
```

Dependency direction is inward. Domain schemas know nothing about Next.js, SQLite, files, or future providers. Storage, context, and export packages implement explicit services. The browser uses the versioned local API and never receives filesystem paths or secrets.

## Workspace packages

- `@pow/domain`: Zod schemas, canonical JSON, hashes, IDs, and immutable data contracts.
- `@pow/storage-sqlite`: Node SQLite repository and content-addressed artifact store.
- `@pow/context-engine`: safe input inspection, injection findings, token estimates, and manifest freezing.
- `@pow/prompt-engine`: canonical PromptSpec, typed variables, provider previews, output validation, diffs, and offline mock execution.
- `@pow/workflow-engine`: canonical workflow contracts, deterministic sequential execution, approval state transitions, limits, event hashes, and local mock step behavior.
- `@pow/providers`: provider/model allowlists, immutable exact-send plans, pricing, consent validation, narrow HTTP adapters, safe response normalization, output validation, and quarantine policy.
- `@pow/evaluation-engine`: strict rubric, check-suite, dataset, target, scorecard, comparison, regression, and human-selection contracts with deterministic integer math.
- `@pow/export-import`: deterministic human-readable and portable JSON bundles.
- `@pow/application`: use cases and operating-system data-directory composition.
- `@pow/web`: accessible Command Center and local API.

## Persistence

SQLite stores validated domain records through stable Drizzle and `better-sqlite3` adapters. The repository enables foreign keys, WAL, full synchronization, a busy timeout, and an owned migration journal for file-backed databases. Large bytes live in an artifact directory keyed by SHA-256. This boundary permits a later database-driver change without touching domain or UI code.

Context item edits append immutable revisions instead of rewriting evidence. Context packs likewise append ordered, hash-bound versions, so later edits or approval changes cannot alter a historical snapshot the user reviewed.

Prompt templates use the same pattern: every save appends a complete, hash-bound PromptSpec snapshot. Storage records draft/candidate/canonical/archive labels but has no authority to promote a version. Provider renderers in `@pow/prompt-engine` remain pure previews. Live egress is isolated in `@pow/providers`; the compiler never gains credentials or network authority.

Workflow templates also append complete immutable versions. A run binds one exact workflow version and records ordered events, approval decisions, intermediate artifacts, and accounting metadata. The application orchestrates execution, but the engine owns transition validity and policy enforcement. Storage accepts an approval decision only with an explicit already-authorized local authority reference; it cannot invent or grant authority.

The M3 queue is deliberately in-process and sequential. Every completed step is checkpointed before the next step begins. A failed-step restart retains completed checkpoints and requires an explicit user command. The local mock is deterministic evidence for orchestration tests, not a simulation of any hosted model's internal reasoning or output.

## Provider dispatch boundary

Provider configuration is parsed from server-only environment values into a strict registry. Each entry pins an exact provider/model pair, credential handle, price schedule, input/output ceilings, and supported settings. There is no built-in model or price fallback.

Planning compiles one immutable prompt revision plus optional frozen context into separate instruction and user-data channels. The plan binds exact version and content hashes, rendered-payload hashes, provider/model/credential handle, settings, disabled tools, token ceilings, cost ceiling, creation/expiry times, and a unique plan ID. Its consent hash covers that identity. Planning has no network path.

Execution reloads the persisted plan, verifies the presented hash and current allowlist, records explicit local-user consent, and atomically consumes the one-shot plan before resolving the credential. The adapter can contact only its fixed provider endpoint. Credentials exist only in the outbound authorization header and are excluded from previews, persistence, errors, and returned data.

Provider responses are normalized into safe typed outcomes. Reported usage determines actual cost. Token or cost overruns return a quarantined outcome with no output text; malformed, refused, truncated, unexpected-tool, wrong-model, and output-contract-invalid responses fail closed. Plans, consent, events, outcomes, and artifact references are append-only or immutable; only the lifecycle head uses optimistic concurrency.

`better-sqlite3` is the only dependency permitted to run a native install script. The production Next build keeps it server-only and external. Milestone 1 treats the selected driver as an implementation behind `PowRepository`; it is not exposed as a product contract.

## Evaluation boundary

Milestone 5 evaluation is offline and observational. Rubric, check-suite, and dataset edits append immutable versions. Every review and deterministic report binds an exact project-owned output artifact and hash. Failed, cancelled, invalid, or quarantined outputs remain explicitly non-evaluable. Weighted scores use integer basis points, and a failed required metric overrides the average.

Comparisons require a complete paired case matrix under the same rubric, check-suite, and dataset versions. Reports expose per-case and per-metric deltas plus regressions in quality, deterministic checks, cost, and latency. Human baseline/candidate/tie/neither selections have `evaluation_selection_only` authority. The evaluation package exposes no provider transport, optimizer, prompt lifecycle mutation, or promotion command.

## Content identity

Content hashes use SHA-256 over canonical JSON or exact bytes. Canonical JSON recursively orders object keys, preserves array order, rejects non-finite numbers and unsupported values, and excludes timestamps when a type defines content identity separately.
