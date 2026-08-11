# Milestone 6 Handoff — Proposal-Only Optimization

## Outcome

Milestone 6 is implemented and verified. Prompt Operations Workbench can now propose bounded, safety-classified prompt improvements, run offline experiments against them, and — only after an explicit human review clears every gate — promote a candidate to canonical or roll back to a prior promoted version. The optimizer cannot write canonical state or protected fields under any code path; that limit is enforced by a SQLite trigger, not application discipline, and is proven by a dedicated test suite that shows the trigger holds even in a process that never touches optimizer-specific code.

Version: `0.6.0-m6`

Baseline commit: `ec57a7f` (`feat(pow): Milestone 4 (real provider adapters) + Milestone 5 (evaluation lab)`)

Repository state: the M6 changes are present in the working tree and are not committed.

## Delivered

- New `@pow/optimizer-engine` package (pure, no storage/network dependency): schema-driven protected/monotone/mutable path classification that walks the actual parsed `PromptSpec` object rather than a hand-maintained list; `classifyDiff` as the single chokepoint every proposal and rollback must pass through; `sealProposal`/`verifySeal` as the only constructor for a persistable proposal; a deterministic, rule-based generator (`deriveProposals`) capped at three proposals via a Zod array bound that throws rather than truncates; `runOfflineExperimentCase`, `buildEligibilityReport`, `evaluatePromotion`, and `validateRollback` as the pure promotion/rollback gate.
- SQLite migration `0005_m6_promotion_gate`, applied **eagerly** in `PowRepository`'s core migration set (not lazily by an optimizer-specific repository): a `prompt_promotion_intents` table and a `BEFORE INSERT` trigger on `prompt_versions` that refuses any `candidate`/`canonical` write without an unconsumed, content-hash-bound intent. Intents are single-use and otherwise immutable.
- New `packages/storage-sqlite/src/optimizer.ts` (migration `0006_m6_optimizer`, lazy, M5 pattern): immutable `optimizer_proposal_sets`, `optimizer_proposal_decisions` (the rejection/traceability ledger), `optimizer_experiments`, and an append-only `optimizer_promotion_records` ledger that is the authoritative source for "what is canonical now," since `prompt_versions.state` marks every version ever promoted, not only the current one.
- `SqliteOptimizerRepository.recordPromotion`/`recordRollback` atomically pair an application-authorized `appendPromptVersion` call with the ledger insert inside one SQLite transaction, so a promotion can never succeed in one table and silently vanish from the other.
- New `packages/application/src/optimizer-service.ts` — the sole application-layer caller of that atomic promotion/rollback pair — plus real orchestration for `experiments.run`: compiling each dataset case through the offline mock, persisting the compiled instruction text as a genuine content-addressed artifact, and scoring it with M5's `evaluateCheckSuite` (never the mock's own output text, which is a hash-derived placeholder with no relationship to prompt quality).
- Additive, non-breaking `offline_experiment` provenance variant on `@pow/evaluation-engine`'s `EvaluationTargetProvenanceSchema`, keyed by `proposalDiffHash` (proposals are content-addressed, not id-assigned, to keep the generator a deterministic pure function).
- New `/api/v1/optimizer` route mirroring the `/api/v1/evaluations` pattern: 1 MiB body cap (a legitimate candidate spec exceeds the other routes' 256 KiB), explicit rejection of any body containing a `state` field, safe error-code mapping distinguishing stale approvals from policy blocks from generic conflicts, existing loopback/session/CSRF enforcement.
- Candidate Review Queue UI (`apps/web/app/components/candidate-review-queue.tsx`) mounted in the Command Center below Evaluation Lab: proposal generation, exact diff display with weakening flags, accept/reject decisions, offline experiment execution with eligibility reporting, promotion request with rollback-target selection and weakening acknowledgment, and the promotion ledger with a rollback action.

## Security decisions

- **Enforcement is structural, not conventional.** The write-authority limit is a database trigger present in every `PowRepository` from construction, independent of which application code calls it. This was chosen deliberately over an engine-level check alone (see Architecture note below on the one deviation from the original plan).
- **Path classification defaults to unclassified = protected.** Rather than enumerate every leaf of `PromptSpec`, the classifier walks the real parsed object and matches against tiered rules; an unmatched leaf makes `classifyDiff` throw. A field added to `PromptSpecSchema` later and never classified fails closed instead of silently passing through as mutable. This was caught live: the initial implementation missed the `modules[].kind` identity field and a completeness test failed immediately, which is the intended defense working as designed.
- **A proposal set's cap is a schema bound that throws, never a `.slice()`.** Four proposals is a rejected write, not three plus one silently dropped.
- **Held-out isolation is structural, not procedural.** `PromptArchitectInputSchema` is `.strict()` and has no field shaped to carry held-out case content; `ExperimentAggregate` keeps held-out results as counts only.
- **Rubric quality evidence has no automated path.** `scoreRubric` requires one human-entered score per metric; eligibility can never reach `eligible: true` while that evidence is `not_run`, regardless of how clean the structural (mock-derived) signals are.
- **Promotion approval is bound to exact live state, not trusted from the caller.** The base version id, its template row-version, the proposal's diff hash, and the experiment's report hash are all re-checked against current storage at promotion time. A mismatch throws `StalePromotionApprovalError` — distinct from a generic conflict, and explicitly non-retryable with the same approval, because retrying would resubmit stale consent against a state the human never reviewed.
- **Rollback bypasses protected-path validation by design** (a prior canonical version may legitimately differ from the current head in protected fields) **but is safe because it can only reproduce, never synthesize.** The reconstructed content's hash is asserted equal to the target version's recorded hash before any write.
- **Rejected proposals are never deleted.** All four optimizer tables are append-only with immutability triggers; a proposal's current status is derived from the latest row in the decision ledger.

## Deliberate deviation from the original plan (flagged, not hidden)

The plan's language said "optimizer-service.ts is the sole holder of promotion authority — the only file permitted to pass a non-draft state." In implementation this was refined: `SqliteOptimizerRepository.recordPromotion`/`recordRollback` (storage layer) contains the literal write, because true atomicity between the `appendPromptVersion` call and the ledger insert requires one SQLite transaction spanning both, and `optimizer-service.ts` alone cannot open a transaction across two separate repository objects safely. `optimizer-service.ts` remains the **only application-layer caller** of that pair. This is a two-file choke point instead of one, chosen for correctness (no path where a promotion succeeds in `prompt_versions` but never appears in the ledger) over literal adherence to the plan's wording. The database trigger from Milestone 6's core deliverable is the layer that actually cannot be bypassed either way.

## Scope cuts made explicitly for this session (see README/SECURITY Postponed lists)

- **Experiments use the deterministic offline mock only.** Confirmed with the owner before implementation (`AskUserQuestion`, this session). Live-provider-backed experiments would need a batch consent/budget design beyond M4's one-shot per-request consent and did not fit this session; the offline path still delivers genuinely differential signal because it scores the compiled instruction text, not the mock's placeholder output.
- **Proposal generation is deterministic and rule-based, not LLM-backed.** Three fixed rules (banned-phrase, token-envelope, missing-required-section), each firing at most once, each adding content to an *existing* module only (never inventing a new module's canonical insertion position).
- **Failure evidence for the generator is operator-supplied, not auto-discovered.** A future version would run the same `runOfflineExperimentCase` + `evaluateCheckSuite` pipeline against the *base* prompt to discover failures automatically; this session wires the generator to accept that evidence as an explicit command input instead.
- **Rubric-based comparison (`compareEvaluationSides`) is not wired into experiments.** It requires `RubricScorecard`s, which require human scores, which M6 does not automate. A future milestone can wire it once human reviews against candidate-content-matched targets exist.
- **The Candidate Review Queue's "generate proposals" evidence input is a simple textarea (`checkId|checkType|detail` per line), not a picker into live Evaluation Lab check results.** Functional but minimal, matching the "focused implementation, no unrelated cleanup" instruction.

## Verification evidence

- `pnpm check`: passed (lint, typecheck across all 12 workspace packages, vitest, production build).
- ESLint: passed with zero warnings, including the new `candidate-review-queue.tsx` client component (required restructuring two effects to avoid `react-hooks/set-state-in-effect`, matching the pattern already established by `evaluation-lab.tsx`).
- Vitest: 16 files, 194/194 tests passed (up from 104/104 at the M5 baseline; net +90 across new and modified files).
  - `packages/optimizer-engine/src/index.test.ts`: 58 tests — path classification completeness (including the live-caught `modules[].kind` gap), protected/monotone/mutable behavior, proposal sealing and duplicate/cap enforcement, offline experiment case execution, eligibility gating, and promotion/rollback gate logic.
  - `packages/storage-sqlite/src/promotion-gate.test.ts`: 7 tests proving the trigger enforces even on a freshly reopened repository that never constructs the optimizer's own tables.
  - `packages/storage-sqlite/src/optimizer.test.ts`: 15 tests covering proposal-set/decision/experiment persistence, the full promote→ledger→canonical-resolution path, stale-approval and ineligible-block rejection, and a promote-then-rollback round trip.
  - `packages/application/src/optimizer.test.ts`: 9 tests exercising the real end-to-end orchestration (real SQLite, real artifact store, real `evaluateCheckSuite`) rather than a fake persistence layer, since the artifact-creation and check-suite wiring introduced in this milestone is exactly what needed proving.
  - `packages/evaluation-engine/src/index.test.ts`: +1 test for the additive `offline_experiment` provenance variant, confirming existing variants and `evaluationTargetHash` are unaffected.
  - `packages/storage-sqlite/src/index.test.ts`: updated in place — the M2 prompt-history test now demonstrates the gate against the pre-existing candidate/canonical/archived sequence rather than being newly written.
- Production Next.js 16.3 build: passed; `/api/v1/optimizer` is a dynamic server route alongside the existing five.
- Manual browser smoke (Claude Browser, isolated `POW_DATA_DIR`): created a project and a prompt through the real UI; the Candidate Review Queue's prompt selector auto-populated, correctly reported "no canonical version yet — promote through Prompt Studio first" for the fresh draft-only prompt, and rendered with no console errors beyond a benign dev-mode `eval()` warning unrelated to this change. A hostile-`Origin` POST to `/api/v1/optimizer` was rejected `403` by the existing loopback middleware, unmodified for this milestone.
- No live provider credentials, network model calls, or automatic promotion were used in any test.

## Changed files

New:
- `packages/optimizer-engine/` (new package: `package.json`, `tsconfig.json`, `src/index.ts`, `src/index.test.ts`)
- `packages/storage-sqlite/src/optimizer.ts`, `packages/storage-sqlite/src/optimizer.test.ts`, `packages/storage-sqlite/src/promotion-gate.test.ts`
- `packages/application/src/optimizer.ts`, `packages/application/src/optimizer-service.ts`, `packages/application/src/optimizer.test.ts`
- `apps/web/app/api/v1/optimizer/route.ts`
- `apps/web/app/components/candidate-review-queue.tsx`
- `M6_HANDOFF.md` (this file)

Modified:
- `packages/evaluation-engine/src/index.ts`, `src/index.test.ts` — additive `offline_experiment` provenance variant, corrected to use `proposalDiffHash` instead of a nonexistent `proposalId`.
- `packages/storage-sqlite/src/index.ts` — promotion-gate migration, `prompt_promotion_intents` CRUD, `promotionIntentId` threaded through `createPromptTemplate`/`appendPromptVersion`.
- `packages/storage-sqlite/src/index.test.ts` — updated for the gate.
- `packages/application/src/index.ts` — wires `SqliteOptimizerRepository` and `createOptimizerService` into `createApplication()`; adds `resolvePricingProfile`/`resolveProjectSensitivity` closures reused from the existing provider/project-summary logic.
- `apps/web/app/page.tsx`, `apps/web/app/globals.css` — mounts the Candidate Review Queue section and its styles.
- `package.json`, `apps/web/package.json`, `packages/application/package.json`, `packages/storage-sqlite/package.json` — version bumps to `0.6.0-m6` and the new `@pow/optimizer-engine` workspace dependency.
- `README.md`, `ARCHITECTURE.md`, `SECURITY.md` — Milestone 6 sections.
- `pnpm-lock.yaml` — new workspace package.

## Residual risks and deliberate limits

- Screenshot-level visual polish was not assessed beyond functional rendering; the Candidate Review Queue reuses the existing design system's classes plus a small set of new ones and was checked for correct structure and interaction, not pixel-level design review.
- The generator's three rules only add content to modules that already exist in the base spec (never inventing a new module's canonical insertion position); a base prompt missing a `constraints` or `quality` module simply won't receive R1/R3 proposals. This is a stated, tested limit, not a silent gap.
- A prompt template with no prior canonical version (never promoted through the normal M2 authoring flow) has no valid rollback target and therefore cannot receive its first optimizer promotion; establishing the first canonical version of a brand-new template remains a human/M2 action. Confirmed by test and stated in the UI ("promote through Prompt Studio first").
- As with M4/M5, local project data still relies on OS account/disk protection; no application-level encryption is claimed.
- `M6_HANDOFF.md` and the M6 working tree remain uncommitted, matching M4/M5's own handoff state at the time each was written.

## Next milestone

Per the program rule, do not begin Milestone 7 or 8 without owner review of this handoff. If Milestone 7 (seed playbooks and polish) proceeds, the optimizer's own postponed items — live-provider experiments, LLM-generated proposals, automatic evidence discovery, and rubric-comparison wiring — are candidates for a dedicated follow-up slice rather than folding into M7, since each has its own safety surface (batch consent design, in particular) that deserves the same scrutiny this milestone gave the promotion gate.

## Primary references

- Canonical milestone plan: `WeaverProtocolv9_modular_tree/business/prose_platinum/prompt_factory/workbench/IMPLEMENTATION_PLAN.md` (Milestone 6 section) — read-only reference, not modified this session.
- M4/M5 handoffs in this repository for the established format and prior security posture this milestone builds on.

---

```text
Milestone: 6 — Proposal-only optimization
Files modified: see "Changed files" above (10 new, 14 modified, 1 lockfile)
Behavior added: bounded (max 3), safety-classified prompt-improvement proposals; offline experiments scored against real check suites; deterministic fail-closed eligibility; human-gated promotion and rollback with an unbypassable database-level write gate; Candidate Review Queue UI
Acceptance criteria: optimizer cannot write canonical/protected state (SQLite trigger, tested even without optimizer-specific code running) — met; 4+ proposals and protected-field diffs fail deterministically, not truncated — met; promotion fails closed without visible diff, required results, no unacknowledged safety regression, rollback path, and explicit human approval — met; rejected/failed candidates remain traceable, never silently replace history (append-only decision ledger) — met
Tests/typecheck/lint/build: pnpm check green; 194/194 tests (16 files); zero lint warnings; production build includes /api/v1/optimizer
Manual and visual checks: Candidate Review Queue rendered and interacted with via real browser against a real local project/prompt; hostile-Origin POST rejected 403
Known limitations and risks: offline-mock-only experiments; deterministic (non-LLM) generator with operator-supplied evidence; no rubric-comparison wiring; first-ever canonical promotion for a template still requires the normal M2 authoring flow
No-go scope confirmed: M7/M8 not started
Decision requested: approve next milestone / amend / stop
```
