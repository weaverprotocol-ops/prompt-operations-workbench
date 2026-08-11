# Help Topics

Quick reference for every user-facing control in POW.

## Start here

- **[Basic help](./basic.md)** — what each button and field does, when to use it, common mistakes
- **[Expert help](./expert.md)** — schemas, hashes, diffs, model parameters, immutability rules

## By topic

### Projects and briefs

- Create or import a project
- Add or edit the project goal
- Set privacy label (public, internal, confidential, restricted)
- Understand what "append-only brief revisions" means

### Prompts and Prompt Studio

- Write a PromptSpec (objective, task, role, constraints, variables, output format)
- Preview a prompt without sending it to a provider
- Understand diffs and revisions
- What happens when you edit a prompt
- Protected fields (task, objective, constraints, quality) and why they can't change in proposals

### Context and manifests

- Add text, documents, or pasted content
- Mark items as sensitive or redact portions
- Understand context versions and immutability
- What "freeze manifest" means
- Why changing context invalidates pending provider approvals

### Workflows and runs

- Design a workflow with steps (input, model call, validation, approval, export)
- Set timeouts and cost limits
- Mark steps as optional or approval-required
- Start a run and approve steps
- Cancel a run or restart a failed step
- Understand what "step dependencies" mean

### Evaluation Lab

- Create rubrics, check suites, and datasets
- Define metrics and weights
- Score an output manually
- Run deterministic checks
- Create baseline / candidate comparisons
- Interpret pass/fail and regression reports

### Candidate Review Queue (Optimization)

- Generate proposals (rule-based improvements, max 3 per run)
- Understand weakening flags
- Run offline experiments
- Read an eligibility report
- Understand why you cannot promote without experiment results and rubric review
- Approve a promotion (two-phase process, approval expires after 30 minutes)
- Rollback to a prior version and acknowledge any weakening

### Provider dispatch (OpenAI, Anthropic)

- Configure a credential handle in `.env`
- Allowlist a provider / model combination with pricing
- Plan a dispatch (see exactly what will be sent)
- Review cost and token ceiling
- Approve and send (single-use, expires after plan review)
- Understand quarantine (output rejected if usage exceeds ceiling)

## Offline mode

POW works fully offline. You can:

- Create projects and workflows
- Write and edit prompts
- Run workflows with offline mock
- Evaluate outputs
- Propose improvements
- Export projects and bundles

You cannot (without a provider configured):

- Send prompts to OpenAI, Anthropic, or Google
- Use live model evaluation (only deterministic checks work offline)
- See actual cost (estimates use local price snapshots)

## Glossary

**Append-only**: Once created, a record can never be edited or deleted, only superseded by a newer version. Applies to project briefs, context revisions, workflow versions, run events, promotion ledger.

**Canonical**: The "current approved" version. For prompts: the version currently in production. Rollback and promotion change which version is canonical. Marked immutably at creation time.

**Context manifest**: A frozen list of exactly which context items (and which versions of them) will be sent to a provider. Immutable; changing context invalidates pending approvals.

**Deterministic**: Produces the same output every time with the same input. Offline mock and check suites are deterministic; hosted models are not.

**Diff**: A structured list of what changed between two versions. Shows path, before value, after value, and whether it's a weakening change.

**Expiry**: An approval or plan expires after a time limit (30 min for promotion approvals, 24 hours for dispatch plans by default). After expiry, you must review and approve again.

**Held-out cases**: Dataset cases marked for training validation only; never visible to the proposal generator and excluded from proposal evidence.

**Immutable**: Can never be changed after creation. Applies to workflow versions, run events, proposal diffs, promotion ledger. Immutability is a product property here, not a limitation.

**Offline mock**: Local deterministic simulator that renders prompts and checks their output against rules. Not a simulation of any hosted model's reasoning. Used for testing workflows and evaluating prompts without a provider call.

**Proposal**: A rule-based, bounded improvement to a prompt (max 3 per run). Cannot change protected fields. Must be approved by a human before promotion.

**Protected field**: Cannot appear in a proposal diff (e.g., task, objective, constraints, quality lists, temperature, evidence rules). Changing these requires manual editing and promotion, not proposals.

**Promotion**: Moving a candidate prompt to canonical (production) status. Requires human approval after an eligible experiment. Two-phase: prepare (review), then request (confirm).

**Rollback**: Reverting to a prior canonical version. Can reinstate a weaker version, but requires explicit weakening acknowledgment.

**Rubric evidence**: Human scores on a rubric applied to an output. Required to unlock promotion eligibility; automation cannot generate rubric scores in POW.

**Sensitivity**: Privacy label (public, internal, confidential, restricted). Marks a project and individual context items. Used to estimate token cost and to flag what might leave the machine.

**Stale approval**: An approval or plan is stale if the underlying state (prompt, context, experiment) changed after approval was prepared. Stale approvals must be rejected and re-reviewed.

**Validation split**: Subset of evaluation dataset used to generate proposals and test offline. Opposite of held-out.

**Weakening change**: A proposal or rollback that shrinks a constraint list, lowers a quality threshold, or increases temperature. Requires explicit acknowledgment before approval.
