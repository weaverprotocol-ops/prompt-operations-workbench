# Milestone 7 Handoff — Governed Promotion Authority

## Outcome

Milestone 7 is implemented and verified. It closes the ten findings (R1–R10) raised by the Milestone 6 audit, turning promotion from a single-call action that trusted several caller-supplied claims into a two-phase, hash-identified, single-use, expiring approval whose every load-bearing fact is re-derived from live storage at confirm time. Rubric quality evidence is now resolved from a real `ManualReview` bound to the experiment's own persisted targets rather than accepted as a caller assertion; rollback discloses and requires acknowledgment of any weakening relative to the current head; and a repo-wide pinned scan fails the build if any new non-draft write path appears anywhere in the codebase.

Two defects found *during* this milestone were fixed properly rather than worked around, on explicit owner authority to prefer the real fix (both are detailed under "Out-of-plan fixes" below): a structural bootstrap circularity that made a template's first-ever promotion impossible, and a pre-existing repo-wide error-class bug that silently misrouted eleven error types to HTTP 500 across all six API routes.

Version: `0.7.0-m7`

Baseline commit: `ec57a7f` (`feat(pow): Milestone 4 (real provider adapters) + Milestone 5 (evaluation lab)`)

Repository state: committed. M6 and M7 landed together on `master` as `3bf9de8` (`feat(pow): Milestone 6 (proposal-only optimization) + Milestone 7 (governed promotion authority)`), 37 files, +6199/-44. They were developed sequentially without an intervening commit and M7 modifies M6's own files throughout, so separating them would have produced a non-building intermediate commit; the combined commit follows the precedent set by the M4+M5 baseline. This supersedes the "not committed" note in `M6_HANDOFF.md`, which was accurate when that document was written. The repository has no configured remote, so nothing was pushed.

## Delivered

The eight planned workstreams (WS1–WS8) are summarized here by behavior; `SECURITY.md` carries the authoritative per-control statements.

- **Rubric evidence is bound to real reviews, not claims (WS1).** `rubricEvidenceStatus` is no longer an accepted field on `run_experiment` — a target cannot have been reviewed before it exists, so a stored experiment is always created `not_run`. Promotion resolves the status live from a `ManualReview` id, verified to be a real review whose `targetId` is genuinely one of that experiment's own persisted validation targets. An id that does not resolve this way is treated exactly like no review at all.
- **Eligibility is always recomputed, never read back (WS2).** `buildEligibilityReport` is re-derived from the stored aggregate at both experiment creation and promotion time; `experiment.eligibility.eligible` is never trusted as an input to the decision it describes.
- **Two-phase promotion approval (WS3/WS4).** `prepare_promotion` persists a hash-identified draft capturing the base version, its template row-version, the diff hash, the experiment report hash, and any weakening paths as read at that moment. `request_promotion` accepts only `approvalId` + `approvalHash` and re-derives each fact from live state, comparing against the *stored* draft rather than a value rebuilt in the same call — so a change between prepare and confirm raises a genuine `StalePromotionApprovalError` instead of silently passing. Approvals expire after 30 minutes and are consumed inside the same transaction as the write they authorize, so a failed attempt never burns an approval.
- **Rollback discloses weakening (WS5).** Rollback still bypasses protected-path *blocking* by design (a prior canonical version may legitimately differ from the head in protected fields), but it is now compared against the live head, and any weakening delta requires the same explicit acknowledgment promotion requires. Rollback records carry a real approval hash summarizing what was disclosed and acknowledged, never `null`.
- **Per-row promotion-intent binding (WS6).** The `BEFORE INSERT` trigger on `prompt_versions` now requires the row's own `promotion_intent_id`, rather than being satisfiable by any lingering unconsumed intent that happened to match template + content hash.
- **Storage re-verifies proposal seals (WS7).** Storage independently re-verifies every proposal's seal and reclassifies its diff against the real base version before persisting it, so a hand-constructed proposal whose declared `diff` understates what `proposedSpec` actually changes cannot be stored — even though the only caller today is the generator itself.
- **Classification covers added modules (WS8).** A field newly introduced by an *added* module is now classified too, not only fields already present in the base spec; unclassified still means protected and still fails closed.
- **Write authority is pinned (`write-authority.test.ts`).** A repo-wide scan for every non-draft `state:` literal is a regression test: a new write path anywhere changes the pinned count and fails the build.
- **Workspace ownership on every project-scoped optimizer read**, matching the write methods rather than only some of them.
- **UI**: the Candidate Review Queue now renders the prepared-approval hash and its expiry before confirmation, a rollback-target selector populated from actually-promoted versions, per-record rollback acknowledgment, and the append-only promotion ledger.

## Out-of-plan fixes (flagged, not hidden)

Both were discovered live during browser smoke testing, are outside the approved WS1–WS8 plan, and were fixed at the owner's explicit direction to prefer a real structural fix over a workaround.

### 1. First-ever promotion was structurally impossible (governance-critical)

`preparePromotion` required an existing canonical `rollbackTargetVersionId`, but the only writers of canonical `prompt_versions` rows are promotion and rollback themselves. A template that had never been promoted therefore could never receive its first promotion — a true bootstrap circularity that **predates M7** (M6 shipped it as a stated limitation: "first-ever canonical promotion for a template still requires the normal M2 authoring flow" — in fact no such M2 path could produce a canonical version either).

The fix is deliberately narrow and structurally enforced rather than a caller-supplied flag:

- `rollbackTargetVersionId` may be null **only** when the template genuinely has zero canonical versions.
- That condition is verified live via `templateHasCanonicalVersion` at **both** prepare and confirm time, so a second promotion racing in between correctly invalidates a stale bootstrap approval that assumed no canonical version existed.
- A `CHECK` constraint on `optimizer_promotion_records` permits a null rollback target only on a `kind = 'promotion'` row at `sequence = 1`. Every rollback, and every promotion after the first, still carries a real target.

The API route validates the null case but explicitly does not trust it; storage re-checks independently. `SECURITY.md` was updated this session to document the exception, which it had not previously described.

### 2. Eleven error classes never set `.name` (pre-existing, repo-wide)

`PersistenceError`, `NotFoundError`, `RevisionConflictError`, `ArtifactIntegrityError`, `ConfirmationRequiredError` (storage-sqlite) and `ProtectedPathViolationError`, `UnsafeMonotoneChangeError`, `EmptyProposalError`, `StalePromotionApprovalError`, `PromotionBlockedError`, `RollbackIntegrityError` (optimizer-engine) were declared as bare `class Foo extends Error {}` with no constructor. In JavaScript that leaves `.name` as `"Error"`.

Every API route's `safeFailure` error-to-HTTP-status mapping keys off `.name`, so all eleven were silently falling through to a generic **500** across **all six** route files (optimizer, evaluations, providers, workflows, prompts, projects) — not just the optimizer, and predating M7 entirely. Callers could not distinguish a policy block from a genuine server fault.

All eleven now set `this.name` explicitly in their constructors, matching the pattern eighteen other classes in the same codebase already used correctly. Regression tests assert the correct status codes. This was confirmed live in the smoke test: `PromotionBlockedError` now returns **422** and `OptimizerValidationError` returns **409**, where both previously produced 500.

## Verification evidence

- `pnpm check`: **passed** — lint (zero warnings), typecheck across all workspace packages, vitest, production build.
- Vitest: **253/253 tests passed across 18 files** (up from 194/194 across 16 files at the M6 baseline; net +59).
- Production Next.js 16.3 build: compiled successfully; all six `/api/v1/*` routes present as dynamic server routes.

### Browser smoke test (Claude Browser, isolated `POW_DATA_DIR`, no provider credentials)

Run against a real local project (`M7 smoke test project`) and prompt template `M7 Smoke Analyst`, resuming the data directory left mid-flight by the prior session. **The full governed lifecycle was exercised end to end against a real running app and a real SQLite database.**

1. **First governed promotion (the bootstrap case) — succeeded.** Prepared through the UI (approval hash `1a522fd3…`, expiry rendered, "No weakening changes in this draft"), then confirmed. Result: `Promoted to canonical version 019fef21-8ed6-70c8-9982-36fd6854808a. This was the template's first promotion, so no rollback target was needed.` Ledger row `#1 promotion` written with `rollback_target_version_id = NULL`, revision 4 created in state `canonical`, template head advanced, approval consumed exactly once. This is the WS9 bootstrap fix working in the real product — the action that was structurally impossible before this milestone.
2. **Ledger and canonical resolution verified.** `GET ?action=canonical_version` returns the promoted id; `GET ?action=promotions` returns the append-only ledger. Cross-checked directly against the SQLite tables.
3. **Second promotion** (base = the new canonical head) recorded at `sequence 2` with a real rollback target, establishing a rollback path.
4. **Weakening rollback gate — blocked, then allowed.** Rolling back to the weaker prior version *without* acknowledgment was rejected: `PromotionBlockedError` → **HTTP 422**, UI surfaced "Promotion is blocked until every required gate passes", and nothing was written. After ticking the acknowledgment checkbox, the same rollback succeeded and was recorded as `#3 rollback`. The new revision 6 carries content hash `463d5ecc…` — **byte-identical to revision 4's recorded hash** — confirming rollback reproduces an exact prior approved state rather than synthesizing a new one, and appends rather than rewriting history.
5. **Hostile-request rejection — all five guard layers verified** (`curl`, direct against the loopback server):

   | Attempt | Result |
   |---|---|
   | Hostile `Origin: https://evil.example` | **403** `ORIGIN_REJECTED` |
   | No `Origin` header | **403** `ORIGIN_REJECTED` |
   | Correct `Origin`, `Sec-Fetch-Site: cross-site` | **403** `CROSS_SITE_REJECTED` |
   | Correct `Origin`, no CSRF token | **403** `SESSION_REJECTED` |
   | Wrong `Host` header | **421** `HOST_REJECTED` |

   None of the rejected attempts wrote a row; the ledger was re-verified against SQLite afterward and contained exactly the three legitimate records.

- No live provider credentials, network model calls, or automatic promotion occurred at any point. The configured pricing profile is used only to price proposals; the provider itself remained "not configured" and dispatch stayed disabled.

## Changed files (M7, on top of the M6 tree — both landed in `3bf9de8`)

Modified:
- `packages/optimizer-engine/src/index.ts`, `src/index.test.ts` — two-phase approval draft/hash types, rollback weakening disclosure, added-module classification, `.name` on six error classes.
- `packages/storage-sqlite/src/optimizer.ts`, `src/optimizer.test.ts` — migrations `0008_m7_promotion_approvals` and the promotion-records rebuild carrying the `CHECK` constraint; `optimizer_promotion_approvals` with consume-only/no-delete triggers; live rubric-evidence resolution; seal re-verification; bootstrap handling.
- `packages/storage-sqlite/src/index.ts`, `src/index.test.ts` — per-row promotion-intent binding trigger; `.name` on five error classes.
- `packages/application/src/optimizer.ts`, `src/optimizer-service.ts`, `src/optimizer.test.ts` — prepare/confirm command surface.
- `apps/web/app/api/v1/optimizer/route.ts` — `prepare_promotion` action, `request_promotion` reduced to approval id + hash, nullable rollback target.
- `apps/web/app/components/candidate-review-queue.tsx` — prepared-approval display, rollback-target selector, per-record rollback acknowledgment.
- `SECURITY.md` — M7 control statements; the first-promotion bootstrap exception added this session.
- `.gitignore` — added `*.sqlite3*` patterns (the existing `*.sqlite`/`*.db` patterns did not match `pow.sqlite3`).
- `README.md`, `ARCHITECTURE.md` — Milestone 7 sections.
- `package.json` and the `application` / `storage-sqlite` / `optimizer-engine` package manifests — version bump to `0.7.0-m7`.

New:
- `packages/storage-sqlite/src/write-authority.test.ts` — pinned repo-wide non-draft write-path scan.
- `apps/web/app/api/v1/optimizer/route.test.ts` — route-level status-code regressions, including the error-`.name` mapping.
- `apps/web/AGENTS.md`, `apps/web/CLAUDE.md`.
- `M7_HANDOFF.md` (this file).

## Residual risks and deliberate limits

- **Known UI defect, not a governance hole:** `rubricReviewId`, `authorityRef`, `rollbackTargetVersionId`, `datasetId`, and `checkSuiteId` are single component-level state values in `candidate-review-queue.tsx`, shared across every rendered proposal set — typing a review id under one candidate visibly fills the field under all of them. (`acknowledgedWeakening` and `preparedApprovals` are correctly keyed by diff hash.) This cannot cause a wrong promotion, because the server re-binds `rubricReviewId` to the experiment's own validation targets and rejects a mismatch, but it is misleading to an operator reviewing several candidates and should be keyed by diff hash in a follow-up.
- `prompt_promotion_intents.approval_id` was added by the M6-audit migration but is never written — always `NULL`. The binding that actually carries weight is `prompt_versions.promotion_intent_id`, which is trigger-enforced and populated. The unused column is a harmless loose end, not a gap, but is worth either wiring or dropping.
- The M6 postponed items remain postponed and untouched: offline-mock-only experiments, deterministic (non-LLM) proposal generation, operator-supplied failure evidence, and no rubric-comparison wiring inside experiments.
- Promotion approvals expire after 30 minutes. This surfaced naturally in this session — approvals prepared by the prior session were still unconsumed, and two remain in the smoke database as expired-unused rows, which is the intended behavior.
- As with M4/M5/M6, local project data still relies on OS account/disk protection; no application-level encryption is claimed.
- Unlike every prior milestone, M6 and M7 are committed rather than left in the working tree (`3bf9de8`). `.gitignore` was extended in that commit to cover `*.sqlite3*`, which the existing `*.sqlite`/`*.db` patterns did not match even though the application's database file is literally named `pow.sqlite3`. No database, artifact, `node_modules`, build output, or environment file is tracked; only `.env.example` is.

## Next milestone

Per the program rule, do not begin Milestone 8 without owner review of this handoff. The two follow-ups this milestone surfaced and deliberately did not fold in — keying the Candidate Review Queue's per-proposal fields by diff hash, and resolving the unused `approval_id` column — are small and self-contained, and are the natural first slice of whatever comes next.

## Primary references

- Canonical milestone plan: `WeaverProtocolv9_modular_tree/business/prose_platinum/prompt_factory/workbench/IMPLEMENTATION_PLAN.md` (Milestone 7 section) — read-only reference, not modified this session.
- `SECURITY.md` — authoritative per-control statements for every gate described above.
- `M6_HANDOFF.md` — the milestone this one audits and hardens.

---

```text
Milestone: 7 — Governed promotion authority
Files modified: see "Changed files" above (4 new, 12 modified)
Behavior added: two-phase hash-identified single-use expiring promotion approvals with live re-derivation and genuine stale detection; rubric evidence resolved from real ManualReviews bound to the experiment's own targets; rollback weakening disclosure and acknowledgment; per-row promotion-intent binding; storage-side proposal seal re-verification; added-module path classification; pinned repo-wide write-authority scan; first-ever-promotion bootstrap path
Acceptance criteria: all ten M6 audit findings (R1-R10) closed — met; no promotion fact trusted from the caller at confirm time — met; rollback cannot silently reinstate a weaker state — met; optimizer still cannot write canonical or protected state outside the single authorized path — met (pinned scan)
Tests/typecheck/lint/build: pnpm check green; 253/253 tests (18 files); zero lint warnings; production build includes all six /api/v1 routes
Manual and visual checks: full lifecycle driven in a real browser against a real database — first governed promotion (bootstrap case) confirmed, ledger and canonical resolution verified, weakening rollback blocked 422 then allowed after acknowledgment with a byte-identical content hash, five hostile-request layers rejected 403/403/403/403/421 with zero writes
Known limitations and risks: shared per-proposal UI field state (cosmetic, server re-binds and rejects mismatches); unused prompt_promotion_intents.approval_id column; M6 postponed items unchanged
Out-of-plan fixes: first-ever promotion bootstrap circularity (governance-critical, structurally enforced); eleven error classes missing .name, misrouting to HTTP 500 across all six routes (pre-existing, repo-wide)
No-go scope confirmed: M8 not started
Decision requested: approve next milestone / amend / stop
```
