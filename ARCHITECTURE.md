# Milestone 8 Architecture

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
            -> evaluation-engine (rubric / check-suite / dataset / comparison)
            -> optimizer-engine (proposal sealing / offline experiments / eligibility / promotion gate)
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
- `@pow/optimizer-engine`: schema-driven protected-path classification, proposal sealing, the deterministic rule-based proposal generator, offline experiment case execution, eligibility computation, and the pure promotion/rollback gate functions. No storage or network dependency; depends inward on `@pow/domain`, `@pow/prompt-engine`, and `@pow/providers` only.
- `@pow/intake-engine`: the QuestionNode contract, question state transitions (answer / defer / reject / add / reorder), and deterministic derivation of a draft brief from a plain-language goal. Pure and offline — no provider, no storage, no network, no React.
- `@pow/playbooks`: ten immutable, hash-bound starter workflow seeds, each shipping its own complete seed PromptSpecs, plus `materializePlaybook` which yields a fresh, independently editable workflow *and* its prompts with newly generated IDs wired through. Pure and offline.
  `materializePlaybook` is the storage-free form. The product path is `application.playbooks.materialize`, which does the same rebinding against the IDs SQLite assigns, inside a single transaction — seed prompt IDs are authoring-time labels, so a workflow bound to them would reference nothing. Prompts are written as full `PromptSpec`s, not through the simplified authoring draft, so seed modules and output schemas survive the copy.
- `@pow/domain-packs`: optional reference/conformance domain packs. Currently the RFP Evidence Engine under the stable ID `rfp-evidence-engine@1.0.0`. Conformance-only — it must never become a dependency of the core engines, and RFP concepts must not leak into general POW contracts.
  Surfaced read-only at `GET /api/v1/domain-packs`, which imports this package **directly rather than through `@pow/application`** so the application layer never learns the pack exists. There is deliberately no POST: the pack is a contract to build against, not an instantiable template.
- `@pow/e2e`: the critical-path and adversarial end-to-end suite. Test-only; nothing depends on it.
- `@pow/export-import`: deterministic human-readable and portable JSON bundles.
- `@pow/application`: use cases and operating-system data-directory composition.
- `@pow/web`: accessible Command Center and local API.

## Persistence

SQLite stores validated domain records through stable Drizzle and `better-sqlite3` adapters. The repository enables foreign keys, WAL, full synchronization, a busy timeout, and an owned migration journal for file-backed databases. Large bytes live in an artifact directory keyed by SHA-256. This boundary permits a later database-driver change without touching domain or UI code.

Context item edits append immutable revisions instead of rewriting evidence. Context packs likewise append ordered, hash-bound versions, so later edits or approval changes cannot alter a historical snapshot the user reviewed.

Prompt templates use the same pattern: every save appends a complete, hash-bound PromptSpec snapshot. `prompt_versions.state` records draft/candidate/canonical/archive as an immutable fact of that row at creation time — it is not a live pointer, and is never mutated afterward. As of Milestone 6, a `candidate` or `canonical` write is possible, but only through the promotion-intent gate described in the Optimizer boundary section below; storage on its own still has no authority to decide that a promotion is warranted. Provider renderers in `@pow/prompt-engine` remain pure previews. Live egress is isolated in `@pow/providers`; the compiler never gains credentials or network authority.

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

## Optimizer boundary

Proposal-only optimization is expressed structurally rather than by convention. `@pow/optimizer-engine` is pure — no storage or network access — and classifies every leaf of a candidate `PromptSpec` against a schema-driven policy (protected / monotone / mutable) generated by walking the actual parsed object, not a hand-maintained list, so an unclassified field fails closed; a field newly introduced by an *added* module is classified too, not only fields already present in the base spec. `sealProposal` is the only constructor for a persistable proposal; both the deterministic rule-based generator and (future) operator submission route through it, and storage independently re-verifies the seal hash and reclassifies the diff against the real base version's live content before persisting — a hand-constructed proposal whose `diff` understates what `proposedSpec` actually changes cannot be stored, not merely a courtesy check the generator happens to perform.

Proposals, decisions, and experiments are stored as their own immutable, hash-bound records (`optimizer_proposal_sets`, `optimizer_proposal_decisions`, `optimizer_experiments`) that never touch `prompt_versions`. Candidate isolation is structural: a candidate's content lives only in these tables until an explicit, human-approved promotion.

Offline experiments reuse the M5 check-suite evaluator rather than parallel scoring logic: each validation-split dataset case is compiled and run through the deterministic offline mock (`@pow/prompt-engine`), its compiled instruction text is persisted as a real content-addressed artifact, and registered as a genuine, human-reviewable `EvaluationTarget` with the additive `offline_experiment` provenance variant via `registerOfflineExperimentTarget` — the same table the Evaluation Lab already reads, so a human reviews a candidate's compiled output exactly as they would review any other output, and rubric evidence is bound to a real `ManualReview` id rather than a caller-supplied claim. Held-out cases are scored the same way but never persist a target: they are reduced to counts before leaving the application layer, and no held-out case ID or evidence text is ever embedded in a stored experiment record or fed back into proposal generation. Eligibility is always derived fresh from the stored aggregate — never accepted as a caller-supplied value — both when an experiment is created and again, independently, at promotion time.

Promotion is the one path that may produce a non-draft `prompt_versions` row, and it is a two-phase, single-use, expiring artifact rather than a single call. Preparing a promotion (`SqliteOptimizerRepository.preparePromotion`) persists a hash-identified draft capturing the exact base prompt version, its template row-version, the approved proposal's diff hash, the experiment report hash, and any weakening paths, all read at that moment. Confirming (`recordPromotion`) re-derives every one of those facts from live state and compares them against the *stored* draft — never against a value rebuilt in the same call — so a state change between prepare and confirm produces a genuine, reachable staleness error instead of being structurally impossible to trigger. `packages/application/src/optimizer-service.ts` is the only application-layer caller of `SqliteOptimizerRepository.recordPromotion`/`recordRollback`, which atomically pair an application-authorized `appendPromptVersion` call with the optimizer's own immutable ledger row and the approval's one-time consumption inside one SQLite transaction — so a promotion can never succeed in one table and silently vanish from the others. Independently of that discipline, the database itself refuses the write: a `BEFORE INSERT` trigger on `prompt_versions` requires the row's own bound, unconsumed, content-hash-matched `prompt_promotion_intents` reference for any `candidate` or `canonical` state — not merely that some unconsumed intent exists anywhere — registered eagerly in every `PowRepository`'s migration set rather than lazily by an optimizer-specific repository, so the gate holds even in a process that never constructs the optimizer's own tables.

The `optimizer_promotion_records` ledger (append-only, `UNIQUE(template_id, sequence)`) is the authoritative source for "what is canonical now" — `prompt_versions.state = 'canonical'` marks every version that was *ever* promoted, not only the current one, since rows are immutable and cannot be flipped back to `archived`. Rollback bypasses protected-path *blocking* by design (a prior promoted version may legitimately differ from the current head in protected fields, including the template's own first, M2-authored canonical version) but never disclosure: reinstating a target is compared against the live current head, and a weakening delta relative to that head requires the same acknowledgment promotion requires. A rollback's ledger entry always carries a real approval-hash summarizing what was disclosed and acknowledged, and its content is asserted byte-identical (by recomputed content hash against the exact bytes about to be written) to the target's recorded content, so it can only reproduce an exact previously-approved state, never synthesize one.

## Intake boundary

Guided intake is deliberately provider-free. `deriveDraftBrief` is a pure function of the goal text: the same goal always yields the same brief, and no model is consulted, so the first useful step in the product works with nothing configured. Material questions are selected deterministically from the derived brief rather than generated.

The durable artifact of intake is the brief, not the question tree. Confirming a brief appends an immutable revision to `project_brief_revisions` through the application boundary, protected by the existing append-only trigger, and answers to the material questions are folded into that payload's fields. The question tree itself is session-scoped in Milestone 8; it is a surface for improving the brief, not a stored aggregate. Durable question storage would require its own migration and is deliberately deferred rather than half-built.

Writes to a brief carry the caller's own `expectedRowVersion`, which is compared against stored state rather than re-read from it — a stale write is rejected with a genuine conflict error instead of silently overwriting a newer brief.

## Content identity

Content hashes use SHA-256 over canonical JSON or exact bytes. Canonical JSON recursively orders object keys, preserves array order, rejects non-finite numbers and unsupported values, and excludes timestamps when a type defines content identity separately.
