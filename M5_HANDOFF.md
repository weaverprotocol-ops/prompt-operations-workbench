# Milestone 5 Handoff — Offline Evaluation Lab

## Outcome

Milestone 5 is implemented and verified. Prompt Operations Workbench now evaluates immutable workflow and provider outputs with human reviews, weighted rubrics, deterministic checks, versioned datasets, and complete baseline-versus-candidate comparisons. Evaluation is offline and observational: it cannot call a provider, optimize a prompt, promote a version, or change permissions, consent, gates, tools, or budgets.

Version: `0.5.0-m5`

Baseline commit: `b9cb5bb` (`Initial commit: Milestone 3 — local-first prompt/workflow workbench`)

Repository state: Milestone 4 and Milestone 5 are both present in the working tree and remain uncommitted.

## Delivered

- New `@pow/evaluation-engine` with strict Zod contracts and canonical hashes.
- Integer basis-point rubric scoring; weights must total 10,000 and required-metric failure overrides the aggregate.
- Deterministic output-contract, required-section, word/character, required/banned phrase, citation-marker, repetition, cost, and latency checks.
- Citation checks explicitly establish marker presence only, never factual truth.
- Versioned rubrics, check suites, and datasets with development, validation, and held-out splits.
- Immutable targets bound to exact project-owned artifact IDs, content hashes, run/dispatch provenance, subject versions, tokens, cost, and latency.
- Append-only human ratings, pass/fail decisions, bounded evidence, metric scorecards, and supersession chains.
- Complete paired baseline/candidate comparison with per-case and per-metric deltas, pass rate, cost, latency, and regression flags.
- Human baseline/candidate/tie/neither selection with literal `evaluation_selection_only` authority.
- Additive SQLite migration `0004_m5_evaluations`, immutable evidence triggers, optimistic definition versioning, restart persistence, tamper detection, and project/association checks.
- New `/api/v1/evaluations` route with strict actions, 256 KiB bound, safe errors, no-store responses, and existing loopback session/Origin/CSRF enforcement.
- Accessible Evaluation Lab UI with plain-language starter definitions, output registration, manual review, deterministic execution, comparison, and explicit no-promotion messaging.
- The legacy local workflow `evaluate` mock no longer invents a perfect score; it returns `not_evaluated` and directs the user to Evaluation Lab.

## Verification

- `pnpm check`: passed.
- ESLint: passed with zero warnings.
- Strict TypeScript: passed across all workspace packages and the web app.
- Vitest: 12 files, 104/104 tests passed.
- Next.js 16.3 production build: passed; `/api/v1/evaluations` is a dynamic server route.
- Production no-credential smoke: page `200`, Evaluation Lab rendered, hostile-Origin evaluation POST rejected `403`.
- No provider credentials, network model calls, or optimizer behavior were used.

## Security decisions

- Manual and deterministic evaluation has no provider or transport dependency.
- Browser inputs are definitions and human scores; authoritative hashes, aggregates, checks, comparisons, and regressions are computed server-side.
- Dataset associations and targets must match the same project and prompt/workflow template.
- Successful targets require verified artifact bytes. Failed, cancelled, invalid, and quarantined outcomes remain non-evaluable and expose no output artifact.
- Comparisons require exact rubric/check-suite/dataset versions and complete paired case coverage. Missing evidence cannot silently leave the denominator.
- Superseding reviews and selections must remain in the same chain and cannot supersede the same record twice.
- Evaluation rows reject update/delete operations. Editable definitions append immutable versions.
- No M5 surface can write prompt/workflow lifecycle state or grant promotion authority.

## Deliberate limits

- M5 compares existing persisted outputs; automated dataset execution belongs to M6 experiments.
- LLM-as-judge is not implemented. A future judge must reuse M4 exact-send preview and one-shot consent.
- Held-out is a frozen dataset split, not a secrecy or cryptographic boundary.
- Citation markers are detected syntactically; source truth and semantic policy compliance still require human review.
- Screenshot-level browser automation was not run; production markup, build behavior, API security, and the full typed/tested lifecycle were verified.
- M4 and M5 remain uncommitted together; review the complete working tree before any Git checkpoint.

## Next milestone

Milestone 6 is proposal-only optimization: Prompt Architect proposals, experiments, candidate versions, evaluation runs, explicit promotion approval, rollback records, and immutable-policy tests. Preserve the M5 rule that evidence never grants authority. Default optimizer mode must remain `PROPOSE_ONLY`, with no automatic promotion or changes to policies, tools, data access, provider allowlists, approval gates, or budget ceilings.
