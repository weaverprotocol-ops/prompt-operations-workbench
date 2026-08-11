# Expert Help: Technical Deep Dive

This guide covers the same domain objects and controls as basic.md, but at technical depth: schemas, hashes, diffs, immutability invariants, and promotion gates.

---

## Domain Objects and Schemas

POW uses Zod schemas (TypeScript strict validation). All objects follow canonical JSON ordering and SHA-256 content hashing. Schema definitions are in `packages/domain/src/schemas/`.

### PromptSpec

**Schema**:

```
{
  objective: string (1–4000 chars)
  task: string (1–12000 chars)
  role: string | null (0–2000 chars)
  constraints: string[] (0–32 items, 1–500 chars each)
  variables: {
    name: string (1–64 chars, /^[a-z][a-z0-9_]{0,63}$/)
    description: string (1–500 chars)
    required: boolean
    defaultValue?: string (0–4000 chars)
  }[]
  outputFormat: {
    kind: "text" | "markdown" | "json"
    instructions: string (0–4000 chars)
  }
}
```

**Immutability**: Every PromptSpec save (create or revise) appends a complete immutable version to `prompt_versions`, keyed by SHA-256 content hash. `prompt_versions.state` is set once at creation (draft | candidate | canonical | archived) and never changes.

**Content hash**: SHA-256 over canonical JSON (keys sorted recursively, non-finite numbers rejected, timestamps excluded).

---

### Prompt diff

**Schema**:

```
{
  fromRevision: number
  toRevision: number
  changes: {
    path: string (e.g. "task", "constraints[2]", "variables.document.required")
    before: unknown | null
    after: unknown | null
  }[]
}
```

**Classification**: Every change is classified as:

- **Protected**: Cannot appear in a proposal diff. Examples: `objective`, `task`, `constraints` (array), `role`, `outputFormat.instructions`, `variables.*.{name,required,type,scope}`.
- **Monotone**: Can only move in safe directions. Examples: `modelConfig.maxOutputTokens` (can decrease, not increase), `modelConfig.reasoningEffort` (can decrease, not increase).
- **Mutable**: Can change in any direction. Examples: `variables.*.description`, `outputFormat.kind`.

Protected-path classification is **schema-driven**: the classifier walks the actual parsed `PromptSpec` object and matches every leaf against tiered rules. An unclassified leaf fails closed (treated as protected). If a new field is added to `PromptSpecSchema`, it must be explicitly classified or it defaults to protected and blocks proposals until classified.

---

### Workflow

**Schema**:

```
{
  template: {
    id: string (UUID)
    projectId: string (UUID)
    name: string (1–200 chars)
    rowVersion: number
    revisionNumber: number
    updatedAt: ISO8601
  }
  description: string (0–1000 chars)
  steps: {
    id: string (/^[a-z][a-z0-9_]{0,63}$/)
    name: string (1–120 chars)
    type: "user_input" | "context_select" | "llm_run" | "transform" | "schema_validate" | "evaluate" | "human_approval" | "export_artifact"
    dependsOn: string[] (step IDs)
    inputContract: { kind: "text" | "json"; description: string (1–500 chars) }
    outputContract: { kind: "text" | "json"; description: string (1–500 chars) }
    promptTemplateId?: string (for llm_run only)
    promptVersionId?: string (for llm_run only)
    inputMapping: string (1–500 chars, e.g. "$.steps.step_id.output")
    optional: boolean
    approvalRequired: boolean
    timeoutMs: number (1000–600000)
    maxAttempts: number (1–3)
    costLimitMicrousd: number (0–100000000)
  }[]
}
```

**Immutability**: Every workflow edit appends a complete immutable version to `workflow_versions`. Steps are part of the version, not edited in-place.

**Run immutability**: Each run binds an exact workflow version ID (never changes). Run events are append-only. A failed step can be retried, but completed steps are checkpointed and never re-run.

---

### Rubric and evaluation

**Rubric schema**:

```
{
  metrics: {
    id: string
    name: string (1–120 chars)
    description: string (1–500 chars)
    weightBps: number (0–10000, basis points)
    thresholdBps: number (0–10000, basis points)
    requiredToPass: boolean
  }[]
}
```

**Scoring**: Manual review assigns 1–5 stars per metric. POW calculates:

```
averageScore = sum(metric.stars * metric.weightBps) / 10000
pass = (averageScore >= metric.threshold for all required metrics) AND (weighted average >= 50%)
```

**Immutability**: Rubric editions append to `rubric_versions`. Manual reviews append to `manual_reviews` with no update/delete; a new review supersedes prior reviews of the same target.

---

### Dataset and evaluation targets

**Dataset case schema**:

```
{
  id: string (1–128 chars, project-scoped unique)
  name: string (1–160 chars)
  split: "development" | "validation" | "held_out"
  input: unknown (text or structured; POW does not validate schema)
  expectedConditions: string[] (0–32 items, plain-language)
  reference: null (reserved for future use)
}
```

**Held-out isolation**: 

- `PromptArchitectInputSchema` is `.strict()` with no field capable of carrying held-out case content.
- Experiment aggregate keeps held-out results as counts only (no case IDs, no evidence text).
- Held-out cases are scored during experiments but never visible to proposal generator.

**Evaluation target schema**:

```
{
  id: string (UUID)
  projectId: string (UUID)
  datasetVersionId: string (UUID)
  caseId: string
  label: string (1–160 chars)
  subject: {
    kind: "prompt_version" | "workflow_version"
    templateId: string
    versionId: string
    versionHash: string (SHA-256)
  }
  status: "evaluable" | "not_evaluable"
  notEvaluableReason: string | null
  provenance: {
    source: "workflow_run" | "provider_dispatch" | "offline_experiment"
    proposalDiffHash?: string (if offline_experiment)
  }
  metrics: {
    tokenCount: number | null
    costMicrousd: number | null
    latencyMs: number | null
  }
  createdAt: ISO8601
}
```

**Immutability**: Targets are immutable. Bytes are verified against recorded hash before scoring. Quarantined and failed outputs are marked `not_evaluable` and cannot be scored.

---

## Optimization Boundary

### Protected-path classification

**Protected fields** (cannot appear in proposal diffs):

- `objective`, `task`, `role` (the instruction core)
- `constraints` (array itself; individual constraint rewrites are classified too)
- `outputFormat` (kind and instructions)
- `variables[].{name,required,type,scope}` (variable identity)
- `modelConfig.capabilityTier`, `modelConfig.costTier` (policy tiers)
- `evidenceRules`, `failurePolicy`, `contextPolicy`, `toolPolicy`, `outputContract` (all forms of policy)

**Monotone fields** (can move only in safe directions):

- `modelConfig.maxOutputTokens` (can decrease, not increase)
- `modelConfig.reasoningEffort` (can decrease, not increase)
- Unsafe monotone change (e.g., increase maxOutputTokens) throws `UnsafeMonotoneChangeError`.

**Mutable fields** (any change allowed):

- Variable descriptions, default values
- Output format instructions
- Constraint rewrites (adding, removing, reordering non-protected constraints)

**Classification algorithm** (in `@pow/optimizer-engine`):

1. Walk the parsed `PromptSpec` object recursively.
2. For each leaf, match against tiered rules (first match wins).
3. If no rule matches, fail closed: treat as protected.
4. If a module is added and its fields are unclassified, all unclassified fields in the added module default to protected.

---

### Proposal sealing

**Proposal schema**:

```
{
  basePromptVersionId: string (UUID)
  baseSpecHash: string (SHA-256)
  proposedSpec: PromptSpec (the complete proposed spec)
  proposedSpecHash: string (SHA-256)
  diff: ProposalDiff (output of classifyDiff)
  diffHash: string (SHA-256 of diff)
  rationale: string (why this proposal)
  hypothesis: string (what metric should improve)
  targetedMetricIds: string[]
  downside: string (what could go wrong)
  modelConfigChange: { changed: boolean; changes: [...] }
  estimatedCostMicrousd: number
  source: { kind: "generator_rule" | "operator_submitted"; ruleId?: string; authorityRef?: string }
}
```

**Seal verification** (`sealProposal` and `verifySeal`):

1. Hash the full proposed spec.
2. Classify the diff between base and proposed.
3. Verify no protected paths changed.
4. Verify monotone-only moves in safe directions.
5. Return seal hash (SHA-256 of the entire sealed proposal structure).

**Storage re-verification** (in `SqliteOptimizerRepository.persistProposalSet`):

Storage independently re-verifies every proposal's seal and reclassifies its diff before persisting. A hand-constructed proposal whose declared `diff` understates what `proposedSpec` actually changes cannot be stored.

**Proposal set cap**:

A Zod array bound (`.max(3)`) caps proposal sets at 3. A fourth proposal throws instead of being silently truncated.

---

### Offline experiments

**Case compilation and scoring**:

1. Each validation-split case is compiled through the offline mock executor.
2. Compiled output is persisted as a real content-addressed artifact (SHA-256).
3. Output is scored against check suite (deterministic pass/fail per check).
4. Compiled case is registered as a genuine `EvaluationTarget` with provenance `offline_experiment`.

**Check scoring**: Each check is a pattern or rule. POW scans for keywords, structure, required fields. Binary pass/fail.

**Eligibility computation**:

```
eligibility = {
  eligible: (
    all_required_checks_passed AND
    no_quality_regressions AND
    rubric_review_status = "reviewed" AND
    not (structural_signal_only)
  )
  blockingReasons: [
    if quality regression on caseId: "Quality regression on [case]: [metric] dropped below threshold"
    if rubric not reviewed: "Rubric evidence not yet recorded"
    if no required checks: "Missing required check results"
  ]
  advisoryNotes: [
    "Offline mock is structural only; real model output may vary"
    "Cost increased 15% vs. baseline"
  ]
}
```

**No caller-supplied claims**: `experiment.eligibility.eligible` is always recomputed from live state, never accepted from caller input.

---

### Two-phase promotion

**Phase 1: Prepare** (`SqliteOptimizerRepository.preparePromotion`):

```
{
  templateId: string
  proposalSetId: string
  diffHash: string
  experimentId: string
  rollbackTargetVersionId: string | null (null only for first-ever promotion)
}
```

POW persists a hash-identified draft capturing:

- Base prompt version ID and its template row version
- Proposal diff hash
- Experiment report hash
- Weakenings (if any): list of paths where constraints shrink or temperature increases

Returns:

```
{
  approvalId: string (UUID)
  approvalHash: string (SHA-256 of the entire draft)
  expiresAt: ISO8601 (30 minutes from now)
  draft: PromotionApprovalDraft
}
```

**Bootstrap exception**: 

- `rollbackTargetVersionId` may be null **only** if the template has zero canonical versions.
- Verified live via `templateHasCanonicalVersion` at **both** prepare and confirm time.
- Structurally enforced: a `CHECK` constraint on `optimizer_promotion_records` permits null rollback target only on `kind = 'promotion'` AND `sequence = 1`.

**Phase 2: Request** (`SqliteOptimizerRepository.recordPromotion`):

```
{
  projectId: string
  templateId: string
  approvalId: string
  approvalHash: string
  weakeningAcknowledged: boolean
  authorityRef: string (1–200 chars)
  rubricReviewId: string | null
}
```

POW:

1. Re-derives base version ID, template row version, diff hash, experiment hash from live state.
2. Compares each against the stored draft. If different, rejects as stale (`StalePromotionApprovalError`, HTTP 409).
3. Verifies rubric review: if supplied, confirms it's a real `ManualReview` whose `targetId` is genuinely one of the experiment's own persisted targets.
4. Checks experiment eligibility (recomputed live, not trusted from prepare phase).
5. If any weakenings exist and `weakeningAcknowledged` is false, rejects with `PromotionBlockedError` (HTTP 422).
6. Atomically pairs `appendPromptVersion` (write canonical state) with `insertPromotionRecord` (append-only ledger) in one SQLite transaction.

**Atomicity guarantee**: Promotion succeeds in both tables or fails in both; a promotion can never appear in one and silently vanish from the other.

**Write-authority gate** (SQLite `BEFORE INSERT` trigger on `prompt_versions`):

```
BEFORE INSERT on prompt_versions
  REQUIRE that (
    NEW.state != 'candidate' AND NEW.state != 'canonical'
  ) OR (
    NEW.promotion_intent_id IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM prompt_promotion_intents pi
      WHERE pi.id = NEW.promotion_intent_id
      AND pi.template_id = NEW.template_id
      AND pi.content_hash = NEW.content_hash
      AND pi.consumed = 0
    )
  )
```

This gate is applied **eagerly** at every `PowRepository` construction, not lazily. No process can bypass it, including ones that never construct optimizer-specific code.

**Consumed-only semantics**: Intents are single-use:

```sql
UPDATE prompt_promotion_intents
  SET consumed = 1
  WHERE id = ? AND consumed = 0
```

A second attempt returns 0 rows and fails.

---

### Rollback weakening disclosure

**Rollback doesn't bypass disclosure**, only protected-path **blocking**:

1. Compare target version content against live head.
2. If target is weaker (e.g., shrinking constraint list, lower quality threshold), require `weakeningAcknowledged = true`.
3. Compare weakenings against current head and build a disclosure summary.
4. Record rollback in ledger with the approval hash and acknowledgment details.

**Content-hash assurance**: Before write, compute SHA-256 of exact bytes about to be written. Assert equal to target version's recorded content hash. Rollback cannot synthesize a new state; it can only reproduce an exact prior approved version.

**Ledger immutability**:

```sql
CREATE TABLE optimizer_promotion_records (
  id UUID PRIMARY KEY,
  template_id UUID NOT NULL,
  sequence INTEGER NOT NULL,
  kind 'promotion' | 'rollback',
  promoted_version_id UUID NOT NULL,
  rollback_target_version_id UUID | null,
  approval_hash VARCHAR(64) NOT NULL,
  authority_ref VARCHAR(200) NOT NULL,
  created_at TIMESTAMP NOT NULL,
  UNIQUE(template_id, sequence),
  CHECK (
    kind = 'promotion' AND sequence >= 1
    OR kind = 'rollback' AND sequence > 1
    AND (kind = 'rollback' OR rollback_target_version_id IS NOT NULL OR sequence = 1)
  )
)
```

Append-only with `BEFORE UPDATE` and `BEFORE DELETE` triggers.

---

## Database and Storage

### SQLite schema

POW uses SQLite with:

- Foreign keys: `PRAGMA foreign_keys = ON`
- WAL mode: `PRAGMA journal_mode = WAL`
- Full synchronization: `PRAGMA synchronous = FULL`
- Busy timeout: `PRAGMA busy_timeout = 5000`

Migrations are version-controlled in `packages/storage-sqlite/src/migrations/` and applied eagerly at `PowRepository` construction. Failed migrations abort the entire repository initialization.

### Artifact store

Large bytes (compiled prompts, outputs, serialized datasets) are stored separately by SHA-256 content hash:

```
artifacts/
  {hash[0:2]}/
    {hash[2:]}.bin
```

Artifact reads verify bytes against recorded hash before returning them.

### Content-addressed identity

Every versioned object (prompt, workflow, rubric, check suite, dataset, proposal) is identified by:

- **UUID** (surrogate key for FK relationships, fast local reference)
- **Content hash** (canonical identity for reproducibility, immutability verification)
- **Row version** (optimistic concurrency for the template; versions themselves are immutable)

---

## Provider Dispatch

### Planning (local, no network)

**Request schema**:

```
{
  promptVersionId: string (UUID)
  profileId: string (e.g. "openai:gpt-4" or "anthropic:claude-opus")
  variables: Record<string, string>
  contextManifestId: string (SHA-256) | null
  maxOutputTokens: number (1–1000000)
  approvedBudgetMicrousd: number (0–1000000000)
}
```

**Plan schema**:

```
{
  planId: string (UUID)
  expiresAt: ISO8601
  consentHash: string (SHA-256)
  profile: {
    id: string
    label: string
    provider: "openai" | "anthropic"
    model: string
    inputMicrousdPerMillion: number
    outputMicrousdPerMillion: number
    configured: boolean
  }
  prompt: {
    templateId: string
    versionId: string
    revisionNumber: number
    name: string
    contentHash: string (SHA-256)
  }
  context: ContextManifestView | null
  instructionText: string (rendered)
  dataText: string (rendered)
  requestPreview: string (exact JSON)
  settings: {
    estimatedInputTokens: number
    maxInputTokens: number
    maxOutputTokens: number
    temperatureBps: number | null
    tools: [] (always empty; tools disabled in POW)
    networkAccess: "disabled"
  }
  estimatedMaximumCostMicrousd: number
  approvedBudgetMicrousd: number
}
```

**Consent hash**: SHA-256 over plan identity (templateId, versionId, contentHash, contextManifestId, profileId, settings, maxOutputTokens, approvedBudgetMicrousd). Exact payload hash is never returned; consent binds the identity, not the serialization.

### Execution (network)

**Credentials**: Resolved server-side only, from named environment handles (e.g., `POW_PROVIDER_OPENAI_API_KEY`). Never sent to browser or included in plan.

**Request adapters** (in `@pow/providers`):

- **OpenAI**: Narrow `POST https://api.openai.com/v1/chat/completions` adapter. Sets `store: false`. Tools disabled. Write actions disabled.
- **Anthropic**: Narrow `POST https://api.anthropic.com/v1/messages` adapter. Tools disabled. Write actions disabled.

**Response normalization**:

- Extract output text, tokens, stop reason.
- Map to safe enums: `succeeded | quarantined | failed`.
- Reject malformed, refused, truncated, unexpected-tool, wrong-model, output-contract-invalid responses.

**Quarantine**:

Output is quarantined (status = succeeded, text = null) if actual usage exceeds the approved ceiling.

### Consent consumption

Approval is single-use and consumed **before** credential resolution:

```sql
UPDATE provider_plans
  SET consumed = 1
  WHERE plan_id = ? AND consumed = 0 AND expiry > now()
```

A second dispatch attempt against the same plan_id fails with "plan already consumed."

---

## Data Retention

### Immutable records (append-only or consume-only)

- `projects` (create immutable, revisions appended to `project_briefs`)
- `project_briefs` (append-only)
- `context_items` and `context_item_revisions` (items are mutable; revisions are append-only)
- `context_packs` and `context_pack_versions` (versions are immutable, append-only)
- `prompt_templates` (mutable template metadata)
- `prompt_versions` (immutable; `state` set once at creation)
- `workflow_templates` (mutable template metadata)
- `workflow_versions` (immutable, append-only)
- `workflow_runs` and `workflow_run_events` (events immutable, append-only)
- `rubric_versions`, `check_suite_versions`, `dataset_versions` (immutable, append-only)
- `evaluation_targets` (immutable, referential)
- `manual_reviews` (immutable, append-only with superseding links)
- `optimizer_proposal_sets`, `optimizer_proposals` (immutable, append-only)
- `optimizer_proposal_decisions` (append-only)
- `optimizer_experiments` (immutable, append-only)
- `optimizer_promotion_records` (append-only with `BEFORE DELETE` trigger)
- `optimizer_promotion_approvals` (consume-only with `BEFORE UPDATE` / `BEFORE DELETE` triggers)
- `provider_plans` (consume-only)

### Mutable records (with row version)

- `projects` (goal, title)
- `context_items` (include flag, sensitivity label)
- `prompt_templates` (name, description)
- `workflow_templates` (name, description)
- `rubric_templates`, `check_suite_templates`, `dataset_templates` (name, description)
- `evaluation_target` query references (not the target itself)

Row version is incremented on update. Concurrent edit attempts are rejected with optimistic-concurrency conflicts.

### No automatic cleanup

POW does not delete or archive:

- Old prompt versions (kept forever)
- Completed runs (kept forever)
- Rejected proposals (kept forever)
- Failed checks or manual reviews (kept forever)
- Expired plans or approvals (kept forever but marked consumed/expired)

Deletion of a project deletes its children (workflows, runs, evaluations), but not shared objects (prompts, rubrics, datasets) if they're referenced from other projects.

---

## Export and Import

### Portable bundle format

Exports are deterministic, lossless JSON bundles. Content hashes are preserved.

```json
{
  "version": "0.1.0",
  "metadata": {
    "exportedAt": "ISO8601",
    "projectId": "...",
    "projectGoal": "...",
    "sensitivity": "public|internal|confidential|restricted"
  },
  "project": { ... },
  "prompts": [{ versions: [...] }],
  "workflows": [{ versions: [...] }],
  "evaluations": {
    "rubrics": [...],
    "checkSuites": [...],
    "datasets": [{ versions: [...] }],
    "targets": [...],
    "reviews": [...]
  },
  "runs": [{ events: [...], artifacts: [...] }],
  "artifacts": [{ hash: "...", byteSize: ..., preview: "..." }]
}
```

**Import restrictions**:

- Unknown fields rejected (strict validation).
- Canonical status, approvals, promotion records cannot be imported (no instant promotion).
- Credentials cannot be imported.
- Sensitivity label from the source bundle is advisory; importer chooses the target project's label.

---

## Limits and Quotas

(From API route validation; enforced before any business logic)

| Resource | Limit | Rationale |
|---|---|---|
| Project goal | 4000 chars | Reasonable brief length |
| Project title | 200 chars | Metadata |
| Prompt spec objective | 4000 chars | Narrative |
| Prompt spec task | 12000 chars | Detailed instructions |
| Prompt spec constraints | 32 max, 500 chars each | Reasonable policy count |
| Prompt spec variables | 32 max | Step mapping complexity |
| Prompt spec role | 2000 chars | Character backstory |
| Workflow steps | 64 max | DAG complexity |
| Workflow step timeout | 1000–600000 ms (1 sec to 10 min) | Reasonable task duration |
| Workflow step cost limit | 0–100000000 microUSD | $0–$100 per step |
| Rubric metrics | 32 max | Scoring dimensionality |
| Dataset cases | 10000 max | Memory and experiment runtime |
| Proposals per set | 3 max (Zod bound) | Cognitive load |
| Proposal validationFailures | 256 max | Evidence density |
| Provider max output tokens | 1–1000000 | Reasonable model output |
| Provider approved budget | 0–1000000000 microUSD | $0–$1000 per dispatch |
| Comparison pairs | 10000 max | Report size |
| Artifact byte size | 256 MB per file (database limit) | Memory and storage |
| Request body size | Varies by route (256 KiB to 1 MiB) | DoS prevention |
| API response size | Unlimited (streaming not yet implemented) | — |

---

## Versioning and Immutability

### Row version (optimistic concurrency)

Template objects (projects, prompts, workflows, rubrics, datasets) have `rowVersion: number`. When you edit:

1. Provide the current row version.
2. POW increments it atomically.
3. If rowVersion doesn't match, reject with conflict (409) and require re-fetching.

Versions themselves (prompt_version, workflow_version, etc.) have `revisionNumber` as part of their immutable identity. Revisions never change; new revisions are created via append.

### Content hash immutability

Every version object includes a `contentHash: string` (SHA-256). Once set, it never changes. Bytes are verified against the hash before use.

---

## Error Handling and Status Codes

POW returns safe error codes (not raw provider or database messages):

| HTTP | Code | Meaning | Example |
|---|---|---|---|
| 400 | `INVALID_*` | Validation failed (bad JSON, unknown fields, out of range) | INVALID_PROMPT_REQUEST |
| 401 | `UNAUTHENTICATED` | Session missing or invalid | — |
| 403 | `ORIGIN_REJECTED` | Non-loopback origin, invalid Host | ORIGIN_REJECTED |
| 404 | `*_NOT_FOUND` | Object doesn't exist in this workspace | PROMPT_NOT_FOUND |
| 409 | `*_CONFLICT`, `STALE_*`, `*_REJECTED` | Concurrent edit, stale approval, or validation failure | PROMPT_REVISION_CONFLICT |
| 413 | `REQUEST_TOO_LARGE` | Body exceeds limit | — |
| 415 | `UNSUPPORTED_MEDIA_TYPE` | Content-Type not application/json | — |
| 422 | `*_BLOCKED` | Policy rejection (e.g., promotion gate failed) | OPTIMIZER_PROMOTION_BLOCKED |
| 500 | `*_FAILED` | Unexpected error | PROMPT_REQUEST_FAILED |
| 503 | `PROVIDER_NOT_CONFIGURED` | Provider credential missing | — |

Errors include a correlation ID for logging. Raw provider responses, credentials, and database errors are never returned to the client.

---

## Testing and Verification

**Offline mock** (deterministic):

- Renders prompts without network.
- Outputs a hash-derived placeholder (no relationship to real model output).
- Contracts are validated (required fields, type checks).
- Used for workflow testing, experiment validation, and demonstration.

**Regression test**:

- `write-authority.test.ts`: Pinned scan for every `prompt_versions` write with `state = 'candidate'` or `state = 'canonical'`. A new write path changes the count and fails the build.
- Must pass before any commit.

**Smoke test** (manual):

- Create a project and prompt in a real browser.
- Generate proposals, run offline experiments.
- Prepare and request promotion (two-phase).
- Verify ledger and canonical resolution.
- Test rollback with weakening acknowledgment.
- Verify CSRF and Origin rejection (curl against loopback).

---

## Schema Validation and Strictness

POW uses `.strict()` Zod schemas everywhere:

- Unknown fields are rejected at parse time (no silent extras).
- Arrays reject extra elements beyond the bound (no truncation).
- Enums require exact matches (no case coercion).
- Numbers reject non-finite values (no Infinity or NaN).

This is intentional: fail-closed validation prevents silent data loss and misconfiguration.
