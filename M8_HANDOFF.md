# Milestone 8 Handoff — Seed Playbooks, Guided Intake, Polish, and Forward Planning

## Outcome

Milestone 8 is implemented and verified. It closes the last unbuilt product milestone in the canonical plan and produces the plan's final forward-planning deliverable.

Version: `0.8.0-m8`

Baseline commit: `8c7c187` (`docs(pow): correct M7 handoff repository-state notes after committing M6+M7`)

Repository state: **not committed.** All work is in the working tree. Nothing was committed or pushed because no commit was requested. The repository still has no configured remote.

## Scope note: the milestone numbers had drifted, and this milestone reconciles them

This is the most important thing for a reviewer to understand before reading anything else.

The canonical plan (`IMPLEMENTATION_PLAN.md` in the read-only Weaver tree) defines **Milestone 7 as "Seed playbooks and polish"** and **Milestone 8 as "Future planning only."** What actually shipped as M7 in this repository was *Governed Promotion Authority* — an audit-hardening pass closing the ten findings from the M6 audit. That was valuable work, but it was not plan-M7, and plan-M7 had never been built: before this session the repository contained no playbooks, no RFP conformance pack, no guided intake, no onboarding documentation, and no end-to-end suite.

Milestone 8 therefore delivers **both** halves:

1. the never-built "Seed playbooks and polish" work, and
2. the "Future planning only" documentation the plan assigns to M8.

Half of this milestone is documentation *by design*. `docs/planning/` implements nothing, and that is the specification, not an omission.

## Delivered

### 1. Ten starter playbooks (`@pow/playbooks`)

Ten immutable, versioned, hash-bound starter workflows with plain-language titles and descriptions. Each ships **its own complete seed PromptSpecs** — instruction/objective/constraint modules, typed variables, and output contracts matching each step's `inputContract`. `materializePlaybook` returns `{ workflow, prompts }` with freshly generated IDs wired through, so a materialized playbook is runnable with **zero prompt authoring** by the user.

The playbook list is not enumerated anywhere in the planning package; `PRODUCT_SCOPE_AND_DECISIONS.md` only fixes the count ("ten editable starter playbooks plus the RFP conformance reference"). The ten were derived from the product thesis and the stated use cases, and the derivation is documented in the package rather than presented as canonical.

### 2. RFP Evidence Engine conformance pack (`@pow/domain-packs`)

Stable ID `rfp-evidence-engine@1.0.0`. Preserves, without simplification: 7 state namespaces (`SRC-`, `REQ-`, `EVD-`, `DEC-`, `CLQ-`, `FND-`, `CLM-`), 13 ordered stages (P00–P12) each with a fail-closed gate, 5 evidence statuses (`VERIFIED`, `DERIVED`, `COMMITMENT`, `UNVERIFIED`, `MISSING`), and a human release requiring a named actor plus five-point certification. Gates carry `can_be_overridden_by_score: false` as literal schema enforcement.

Sourced from `prose_platinum/playbooks/rfp_evidence_engine_v1/` (read-only). **The bare pack ID is deliberate**: POW's own `PRODUCT_SCOPE_AND_DECISIONS.md` decision 12 mandates `rfp-evidence-engine`, while the upstream Weaver playbook uses the namespaced `prose-platinum.rfp-evidence-engine`. The divergence is governed, and a comment in the source says so to stop a future reader "correcting" it.

The pack is optional and self-contained; it is not a dependency of any core engine.

### 3. Guided intake and editable Question Tree (`@pow/intake-engine`, two new components)

State a goal in plain language; get a derived draft brief and 2–4 material questions. `deriveDraftBrief` is a pure function of the goal text — same goal, same brief, no model consulted — so the first useful step in the product works with **no provider configured**. The Question Tree supports edit, defer, reject, add, and reorder.

Confirming a brief appends an immutable revision to `project_brief_revisions` through the application boundary, and the user's question answers fold into that payload.

### 4. Documentation (`docs/`)

`onboarding.md`, `help/README.md`, `help/basic.md`, `help/expert.md`, `privacy.md`, `data-and-deletion.md`, `ai-limits.md` — 2,676 lines covering 35 user-facing controls. Written against `SECURITY.md` as the authoritative source, with no claim exceeding it: no encryption-at-rest claim, no deterministic-replay claim, no secure-erasure claim, and provider `store: false` described as a request rather than a guarantee.

### 5. Accessibility, responsive, states and performance pass

~440 lines of CSS in the existing design language covering all 51 classes from the new components, a 760px breakpoint, `prefers-reduced-motion`, and status never conveyed by colour alone. Two pre-existing undersized touch targets (`2.65rem` = 42px) were raised to a true 44px, including `.approve-button` / `.reject-button`, which carry a comment explaining that they are governance controls and must not shrink again.

### 6. Forward-planning documents (`docs/planning/`, 8 files)

Design studies for all eight deferred domains, each grounded in real file paths, table names, and invariants rather than generic architecture prose. Nothing in them is implemented.

The three sharpest findings:

- **Separation of duties is currently unenforceable.** "The proposer cannot be the approver" cannot be checked because nothing records who proposed. Identity collapses to a single `local_user` class in 78 places across 11 files.
- **`UNIQUE(template_id, sequence)` on the promotion ledger is a genuine distributed-systems blocker**, not a trivial merge conflict — correctly identified as the one place cloud sync actually hurts, since hash-addressed immutable records are otherwise naturally idempotent.
- **Retrieval versus approval is a real contradiction.** POW guarantees the user approved exactly what was sent; dynamic retrieval breaks that by construction. The recommendation — retrieval becomes a planning step with frozen, approved results rather than a runtime lookup — preserves the guarantee.

### 7. End-to-end suite (`@pow/e2e`)

27 tests across 4 files driving the **real** application layer and **real** file-backed SQLite (temp directory per test, so migrations and triggers actually execute). All 7 critical paths from `TEST_PLAN.md`, plus the security matrix and the M7/M8 governance regressions.

## Defects found and fixed during integration

All three were found by verification, not by the implementing agent, and all were fixed rather than worked around.

### 1. The confirmed brief was silently discarded (blocking)

`handleBriefConfirmed` received the full brief payload and set a boolean, discarding everything. The code comment admitted it: *"In a full implementation, this would save the brief to the project."* Everything the user typed, and every question they answered, was lost on reload. Fixed by persisting through the application boundary into the existing append-only `project_brief_revisions` table.

### 2. Optimistic concurrency was decorative (governance-relevant)

`appendBrief` accepted an `expectedRowVersion` from the caller and **ignored it**, passing the value it had just read from live storage — so the comparison could never fail. `ProjectSummary` did not expose `rowVersion`, so the UI could not have supplied a real value and hardcoded `1`. Net effect: the API advertised a concurrency guarantee it did not provide, two concurrent writers would both have succeeded, and the `RevisionConflictError → ProjectConcurrencyError` branch was unreachable dead code.

Fixed structurally: `rowVersion` is exposed on `ProjectSummary`, the UI sends the real value, and `appendBrief` passes the **caller's** version through, with a comment explaining that re-reading it defeats the mechanism. Verified live: a stale write now returns **409 `PROJECT_CONFLICT`** and writes nothing.

### 3. A missing required field made every brief confirmation fail — and returned 500

Two independent bugs, both found only by driving the real browser:

- `compileDraftBrief` omitted `deadline`, which `ProjectBriefPayloadSchema` requires (nullable, but the schema is `.strict()`). Every confirmation threw a `ZodError` server-side and saved nothing. This survived because intake-engine's tests never validated against the real domain schema, and the E2E test **hand-wrote** a payload including `deadline: null` instead of using the intake engine's actual output — so nothing exercised the real integration.
- The projects route's `safeFailure` had **no error mapping at all**: every failure became a 500, including a caller's own invalid payload and any stale write. This is the same class of bug M7 fixed elsewhere, in a route M7 did not touch.

Fixed: `deadline` is emitted and documented; `safeFailure` now maps not-found → 404, conflict → 409, and validation/persistence → 409, mirroring the optimizer route's idiom.

To stop the type from drifting again, the payload shape is now **derived** (`ConfirmedBriefPayload = ReturnType<typeof compileDraftBrief>`) instead of hand-restated. Three hand-maintained copies had drifted, and `deadline` was missing from all of them. A new intake-engine suite parses `compileDraftBrief` output against the real `ProjectBriefPayloadSchema` and asserts the exact required key set — the regression guard that would have caught this.

## Verification evidence

- `pnpm check`: **passed** — lint (zero warnings), typecheck across all workspace packages, vitest, production build with all six `/api/v1` routes present.
- Vitest: **420/420 tests across 25 files**, up from 253/253 across 18 files at the M7 baseline (net +167 tests, +7 files).

### Browser smoke test (isolated `POW_DATA_DIR`, no provider credentials)

Driven against a real running app and a real SQLite database.

1. **Project created**, app loaded with zero providers configured; offline presented as a normal state, not an error.
2. **Guided intake derived a brief live and offline** — Outcome and Success extracted from plain language, and `sensitivity` correctly inferred as `confidential` from the goal text. "2 answers would materially improve the plan" matched the wireframe, including its literal example question.
3. **Confirm was correctly disabled until required questions were answered.**
4. **First attempt failed** — HTTP 500, `errorType: ZodError`, brief not saved. This is defect 3 above; it was found here and nowhere else.
5. **After the fix, the brief persisted**: a second `project_brief_revisions` row (`"Guided intake completed"`), `deadline: null` present, `sensitivity: confidential`, success criteria populated, and `row_version` incremented 0 → 1.
6. **Stale write rejected live**: `expectedRowVersion: 0` against live version 1 returned **409 `PROJECT_CONFLICT`**, and the database confirmed no `STALE OVERWRITE` payload was written and `row_version` stayed at 1.
7. **All five hostile-request layers rejected**, matching M7:

   | Attempt | Result |
   |---|---|
   | Hostile `Origin: https://evil.example` | **403** |
   | No `Origin` header | **403** |
   | Correct `Origin`, `Sec-Fetch-Site: cross-site` | **403** |
   | Correct `Origin`, no CSRF token | **403** |
   | Wrong `Host` header | **421** |

No provider credentials, network model calls, or automatic promotions occurred at any point.

## Honest coverage accounting

The E2E agent initially reported "12/12" security-matrix coverage, marking six cases as "implicitly covered." They had no tests. The corrected accounting, recorded in `packages/e2e/COVERAGE.md`:

- **10 of 12 covered** by real tests (SEC-01, 02, 03, 04, 05, 06, 08, 10, 11, 12).
- **SEC-07 NOT COVERED** — rendering hostile Markdown without script execution or remote requests is a DOM concern and cannot be verified from a Node test. Requires browser verification.
- **SEC-09 NOT APPLICABLE** — the Weaver AssuranceAdapter does not exist; it is deliberately unbuilt M8 planning work.
- **SEC-06 is partial and the reason matters.** Decompression-bomb and content-inspection cases are covered. Path traversal, absolute path, device path, and symlink escape are **not applicable**: neither `@pow/application` nor `@pow/context-engine` accepts a filesystem path anywhere — ingest receives content directly and never opens a file on the caller's behalf, so there is no path to traverse. If a future milestone adds path-based or archive import, every one of those cases becomes live and must be tested before it ships. Magic-byte/oversize corpus depth remains a known thin spot.

## Residual risks and deliberate limits

- **The Question Tree is session-scoped and does not survive a reload.** The user's answers do, because they fold into the persisted brief. `QuestionNode` has no storage anywhere — no table, no repository method, no domain type — and adding one means a migration in the most governance-sensitive package in the repo. That was deliberately not authorized inside this milestone rather than half-built. The limit is documented in the component, in `ARCHITECTURE.md`, and in `README.md`.
- ~~**Playbooks are not yet reachable from the UI.**~~ **Closed in the follow-up slice below.**
- ~~**The RFP pack is still not surfaced in the UI.**~~ **Closed** — now a read-only conformance reference panel.
- ~~**SEC-07 has no automated coverage.**~~ **Reclassified NOT APPLICABLE** on evidence: the app contains no `dangerouslySetInnerHTML`, no `innerHTML`, and no Markdown-rendering dependency anywhere; provider output and previews are rendered inside `<pre>` as text. It becomes live again the day any component turns user-controlled text into HTML. See `packages/e2e/COVERAGE.md`.
- ~~**The two M7 follow-ups remain open.**~~ **Both closed** — see below.
- M6/M7 postponed items are unchanged: offline-mock-only experiments, deterministic non-LLM proposal generation, operator-supplied failure evidence, no rubric-comparison wiring.
- As with every prior milestone, local project data relies on OS account/disk protection; no application-level encryption is claimed.

## Changed files

New packages: `packages/playbooks/`, `packages/domain-packs/`, `packages/intake-engine/`, `packages/e2e/` (6,242 lines of source and tests).

New: `apps/web/app/components/guided-intake.tsx`, `apps/web/app/components/question-tree.tsx`, `docs/` (7 user documents + 8 planning documents), `M8_HANDOFF.md`.

Modified: `apps/web/app/page.tsx` (intake integration, brief persistence, `rowVersion`), `apps/web/app/api/v1/projects/route.ts` (`appendBrief` action, error mapping), `apps/web/app/globals.css` (polish pass, touch targets), `packages/application/src/index.ts` (`appendBrief`, `ProjectSummary.rowVersion`, two error classes), `README.md`, `ARCHITECTURE.md` (new Intake boundary section), and version bumps to `0.8.0-m8`.

Follow-up slice adds: `apps/web/app/api/v1/playbooks/route.ts`, `apps/web/app/components/playbook-gallery.tsx`, `packages/application/src/playbooks.test.ts`, `packages/e2e/src/playbook-path.test.ts`; modifies `packages/application/src/index.ts` (`playbooks` service, `PlaybookCatalogEntry`, `MaterializedPlaybookView`, `PlaybookNotFoundError`), `packages/application/package.json` (adds `@pow/playbooks`), `apps/web/app/page.tsx` (gallery + `libraryVersion` refresh), `apps/web/app/globals.css`, `packages/e2e/COVERAGE.md`.

## Next milestone

The canonical plan ends at Milestone 8. There is no Milestone 9 defined; forward work should be selected from `docs/planning/` and re-planned before any of it is built.

The natural first slices, in order of value: ~~surface the ten playbooks in the Command Center~~ (done — see below); wire the RFP pack into the UI; then the two M7 follow-ups. Durable Question Tree storage and browser-based SEC-07 verification are the two known gaps from this milestone.

## Follow-up slice: playbooks surfaced in the Command Center

Closes the largest M8 gap — the ten playbooks existed as a tested library that no user could
reach. A "Starter playbooks" section now sits between the project list and Prompt Studio.

**How a copy works.** `POST /api/v1/playbooks {action:"materialize"}` runs the whole copy
inside one SQLite transaction: each seed PromptSpec is persisted as a real prompt template,
then the workflow is persisted with its `llm_run` steps rebound to the IDs SQLite just
assigned. Seed prompt IDs are authoring-time labels, not storage IDs — binding to them
would produce a workflow whose steps point at nothing, so the rebinding is the load-bearing
part. Copies are independent: editing one never affects the seed or another copy.

**Two design decisions worth knowing.**

1. *Prompts are persisted losslessly.* `repository.createPromptTemplate` takes a full
   `PromptSpec` (`PromptVersionContentSchema` is `PromptSpecSchema`), so the seed's modules —
   including the `quality` checks — and its real JSON output schema are stored verbatim
   rather than flattened through the authoring draft. A test asserts this against stored
   content, not through `prompts.detail()`, which returns the flattened draft and therefore
   cannot see module fidelity at all. **Caveat:** saving a revision from Prompt Studio *does*
   flatten the spec, because the editor round-trips through `PromptDraftSpec`. That is
   pre-existing editor behavior, not introduced here, but it now has a way to bite: edit a
   materialized playbook prompt and its quality module and JSON schema are replaced by the
   generic `{result: string}` envelope.
2. *Names are disambiguated, not deduplicated.* Storage has no unique constraint on prompt
   or workflow names, so copying the same playbook twice would otherwise produce two
   identical entries. The second gets a `(2)` suffix.

**Verified.** 7 end-to-end cases asserting exact run states (`awaiting_approval` for gated
playbooks, `succeeded` for ungated, across all ten), 12 application-service cases, plus a
manual browser run against real SQLite: copy → duplicate-name disambiguation → correct
per-copy prompt binding shown in the Run Lab → run → pause at the gate → approve →
`succeeded` with a hashed export artifact.

**Not covered.** The route and the gallery component have no automated test; mid-transaction
rollback cannot be induced from outside and is untested. Both are recorded in
`packages/e2e/COVERAGE.md`.

## Follow-up slice: closing the M7 follow-ups, SEC-07, and the RFP surface

**1. `prompt_promotion_intents.approval_id` is now written (M7 follow-up).** 0007 added the
column; nothing ever populated it, so a promoted version could be traced to an intent but never
to the human decision that authorized it — a hole exactly where M7's governance story claims
there is none. `createPromotionIntent` now takes `approvalId` as a **required** parameter typed
`string | null`, so every caller must state which case it is; an optional parameter would invite
the same silent omission back. Promotion passes the approval it just consumed. Rollback passes
`null` **by design, not omission** — rollback is single-phase, has no stored approval row, and
carries its authority via `approvalHash` on the promotion record instead.

Migration `0008_m8_promotion_approval_trace` closes the matching integrity gap: 0007's
consume-only trigger enumerates immutable columns by name, so `approval_id` — added by that same
migration — was silently mutable on the one UPDATE the trigger permits. An audit field that can
be rewritten after the fact is not evidence of anything. 0007's SQL and pinned hash are
untouched; 0008 only replaces the trigger by name. Three tests cover it: the chain resolves
version → intent → approval, rollback records null, and a post-hoc rewrite of `approval_id` is
rejected by the database.

**2. Per-proposal review-queue state (M7 follow-up).** `datasetId`, `checkSuiteId`,
`rubricReviewId`, `rollbackTargetVersionId` and `authorityRef` in `candidate-review-queue.tsx`
were single shared values across every proposal in the queue; entering one while reviewing a
proposal left it populated when the reviewer switched. All five are now keyed by `diffHash`,
matching the existing `acknowledgedWeakening` / `preparedApprovals` idiom.
`rollbackTargetVersionId` was the serious one — a governance control that names what a promotion
rolls back to.

Rollback additionally got **its own** `rollbackAuthorityRef`, keyed by promotion-record id. An
intermediate version had rollback reuse whichever proposal's `authorityRef` happened to be filled
in first; that is a different governance decision about a different object, and it would have
written an arbitrary, insertion-order-dependent reviewer reference into an append-only ledger.

**3. SEC-07 reclassified NOT APPLICABLE, with evidence.** The repository contains no
`dangerouslySetInnerHTML`, no `innerHTML`/`outerHTML`/`insertAdjacentHTML`, and no
Markdown-rendering dependency in any `package.json`. `outputFormat.kind: "markdown"` is metadata
sent to a provider, not a client-side render instruction; provider output and previews are placed
in `<pre>` as text. CSP is a backstop, not the reason. This is not "covered" — there is nothing
to cover. It becomes live the day any component renders user-controlled text as HTML, and must be
tested before that ships.

**4. The RFP pack is surfaced as a read-only reference.** `GET /api/v1/domain-packs` serves the
pack's thirteen stages, fail-closed gates, seven state namespaces, five evidence statuses and
release requirements; `DomainPackReference` renders them. **There is no POST**: unlike a playbook
the pack is a conformance contract with no workflow or prompt to instantiate, and offering a
"use this" button would misrepresent what it is. The route imports `@pow/domain-packs` directly
rather than routing through `@pow/application`, so RFP concepts stay out of general POW contracts
as `ARCHITECTURE.md` requires.

**Still open after this slice:** durable `QuestionNode` storage (needs a migration in the
governance-sensitive storage package); no automated test for the playbooks or domain-packs routes
or their components; mid-transaction rollback in `materialize` still cannot be induced from
outside. The canonical plan ends at M8 — anything further comes from `docs/planning/`.

## Primary references

- Canonical milestone plan: `WeaverProtocolv9_modular_tree/business/prose_platinum/prompt_factory/workbench/IMPLEMENTATION_PLAN.md` — read-only reference, not modified this session.
- `packages/e2e/COVERAGE.md` — authoritative, honest test-coverage accounting.
- `SECURITY.md` — authoritative per-control statements.
- `M7_HANDOFF.md`, `M6_HANDOFF.md`.

---

```text
Milestone: 8 — Seed playbooks, guided intake, polish, and forward planning
Files modified: 4 new packages, 2 new components, 15 new documents, 6 modified source/config files (see "Changed files")
Behavior added: ten runnable starter playbooks shipping their own seed PromptSpecs; RFP Evidence Engine conformance pack under stable ID rfp-evidence-engine@1.0.0; provider-free guided intake deriving a draft brief deterministically from plain language, persisted as an immutable brief revision; editable Question Tree whose answers fold into that brief; onboarding/basic/expert/privacy/deletion/AI-limits documentation; accessibility, responsive, states and performance pass; critical-path and adversarial end-to-end suite; eight forward-planning design studies implementing nothing
Acceptance criteria: nontechnical user completes a useful workflow without prompt-engineering vocabulary — met (intake verified in a real browser with zero providers configured); every technical control has plain-language help — met (35 controls); starter workflows validate/compile/run under mock fixtures — met (all ten reach a healthy terminal state); RFP conformance preserves namespaces/stages/statuses/gates/human release — met (50 tests); accessibility and hostile end-to-end flows pass — met, except SEC-07 which requires a browser and is declared NOT COVERED; no hidden-context, assurance, replay, or verification overclaim — met
Tests/typecheck/lint/build: pnpm check green; 420/420 tests (25 files, up from 253/253 across 18); zero lint warnings; production build includes all six /api/v1 routes
Manual and visual checks: full guided-intake lifecycle driven in a real browser against a real SQLite database — brief derived offline with sensitivity correctly inferred, confirm gated on required answers, brief persisted as an immutable revision with row_version 0 to 1, stale write rejected 409 with zero writes, five hostile-request layers rejected 403/403/403/403/421
Known limitations and risks: Question Tree is session-scoped (answers persist via the brief; QuestionNode has no storage); playbooks and the RFP pack are complete libraries but not yet surfaced in the UI; SEC-07 has no automated coverage; M7 follow-ups unchanged
Out-of-plan fixes: confirmed brief silently discarded; optimistic concurrency ignored the caller's expectedRowVersion, making the guard decorative; compileDraftBrief omitted the required `deadline` field so every confirmation failed, and the projects route mapped every failure to HTTP 500 including caller-supplied validation errors
No-go scope confirmed: nothing in docs/planning/ implemented; no new storage migration added; not committed
Decision requested: approve / amend / stop
```
