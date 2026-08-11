# Data Lifecycle and Deletion

This document explains what data is append-only and immutable, what can be edited after creation, how deletion works, and what remains after deletion.

## Data that cannot change

Once created, these records are immutable and are never edited or deleted:

### Prompt versions

**What it is**: A complete PromptSpec snapshot (objective, task, role, constraints, variables, output format) plus metadata (revision number, change note, creation date, content hash).

**Why immutable**: Prompts are used in workflows and sent to providers. If a prompt changed retroactively, past runs could not be reproduced. Immutability guarantees that if you know the version ID and content hash, you know exactly what was sent and what happened.

**Editing**: To change a prompt, you create a new version. The old version remains in the version history and can be reverted to via rollback.

**Example**:

```
Prompt template ID: prompt_123
  Version 1 (canonical): "Summarize feedback with 3 sections"
  Version 2 (draft): "Summarize feedback with 4 sections"

You decide to use version 1. Later you want to change it.
You create version 3 (draft): "Summarize feedback with 4 sections and cost impact"
Versions 1 and 2 remain unchanged.
```

### Workflow versions

**What it is**: A complete step definition (step type, contracts, prompts, dependencies, timeouts, limits).

**Why immutable**: Runs bind to a workflow version. If the version changed, the run's history would not match the workflow that created it. Immutability ensures traceability.

**Editing**: To change a workflow, you create a new version. Past runs retain the old version.

**Example**:

```
Workflow template ID: workflow_123
  Version 1: Three steps (input, check, decide)
  Version 2: Four steps (input, check, score, decide)

A run from version 1 shows three step results.
A new run from version 2 shows four step results.
History remains distinct.
```

### Run events and artifacts

**What it is**: Every step execution, approval decision, output, error, and artifact reference in a run.

**Why immutable**: Runs are audit trails. They record what happened and when. Changing a run event would destroy audit integrity.

**Deletion**: Entire runs can be deleted (project deletion), but individual events within a run cannot be edited or selectively deleted.

**Example**:

```
Run 1 (completed):
  Step 1 (completed): Input received at 2024-01-15T10:00:00Z
  Step 2 (completed): Check passed at 2024-01-15T10:05:00Z
  Step 3 (approved): User approved at 2024-01-15T10:06:00Z
  [Events and timestamps cannot be changed]
```

### Evaluation targets and manual reviews

**What it is**: A reference to an output (from a run or provider dispatch), a rubric score, and the evidence supporting that score.

**Why immutable**: Evaluations are evidence. They support promotion decisions. If an evaluation changed, the decision it supports becomes questionable. Immutability ensures evidence is reliable.

**Editing**: To change your evaluation, you append a new review and mark it as superseding the prior one. The old review remains in history.

**Example**:

```
Target ID: target_456 (output from workflow run)
  Review 1: "Accuracy 4/5 — good but missed one constraint"
  Review 2 (supersedes Review 1): "Accuracy 3/5 — re-reviewed, found two missing constraints"

Both reviews remain in the database.
The latest review is used for promotion eligibility.
You can see the full review history if you need to audit a decision.
```

### Optimization proposals, decisions, and experiments

**What it is**: A proposed change to a prompt (diff, rationale, hypothesis, cost), your accept/reject decision, and the offline experiment that tested the proposal.

**Why immutable**: Proposals and decisions form a traceable audit trail. They show what was considered, what was rejected, and what evidence informed promotion. If a proposal changed after you approved it, the audit would be false.

**Editing**: You cannot edit a proposal or decision. Rejected proposals remain in the queue for reference. If you want to try again with a new proposal, you generate a new set.

**Example**:

```
Template ID: prompt_789
  Proposal Set 1:
    Proposal 1A (diff hash abc123): "Add constraint about length"
      Decision: Accepted
      Experiment: Passed 8/10 cases
    Proposal 1B (diff hash def456): "Increase temperature"
      Decision: Rejected
      Evidence: "Temperature increases randomness; not appropriate for this task"

All records remain. You can see why 1B was rejected and why 1A was accepted.
```

### Promotion and rollback ledger

**What it is**: A chronological record of which versions were promoted to canonical (production) and which were rolled back.

**Why immutable**: The ledger is the source of truth for "what was ever approved?" Changing it would allow covering up unauthorized changes.

**Editing**: You cannot edit the ledger. Every promotion and rollback creates a new ledger entry. The ledger is append-only.

**Example**:

```
Ledger for prompt template xyz:
  1. Promotion: Version 1 → canonical (authority: "initial design")
  2. Promotion: Version 2 → canonical (authority: "added constraint")
  3. Rollback: Version 1 ← canonical (authority: "v2 had unintended side effect")
  4. Promotion: Version 3 → canonical (authority: "v3 fixes the issue")

All entries remain. You can see the full history of what was production when.
```

## Data that can be edited

These records can be changed after creation:

### Project goal and title

**What it is**: A brief one-sentence goal ("Summarize customer feedback") and an optional project name.

**How editing works**: Click the goal or title to edit. POW saves the new value. The old value is visible in the brief revision history.

**Why mutable**: Goals and titles are metadata. They don't affect workflows or runs. Editing them doesn't invalidate any decisions.

### Context item inclusion and sensitivity

**What it is**: The "Include in context" checkbox and the sensitivity label (public/internal/confidential/restricted).

**How editing works**: Click a context item. Toggle "Include in context" or change sensitivity. POW saves it immediately.

**Important**: Changing inclusion or sensitivity does not create a revision. The context item's content (text) remains unchanged and versioned.

**Why mutable**: These are UI preferences, not data integrity issues.

### Rubric, check suite, and dataset metadata

**What it is**: The name, description, and versioning metadata for evaluation tools.

**How editing works**: Similar to prompts: you create a new version to change the rubric. The name and description of the *template* (not the version) can be edited.

**Why**: Versions are immutable (to preserve evidence), but template metadata is mutable (to allow renaming).

### Approval acknowledgment and weakening disclosure

**What it is**: When you promote a prompt, POW may ask you to acknowledge if the proposal weakens constraints or increases temperature. Your acknowledgment is recorded as part of the approval.

**After approval is consumed**: Once a promotion is confirmed, the acknowledgment becomes part of the immutable ledger entry. It cannot be changed.

## Append-only records

These records grow over time; old entries are never deleted or modified:

### Project briefs

Every time you edit the project goal or add context, POW appends a new brief revision to the history. Old revisions remain.

**Example**:

```
Project: Document analysis
  Brief revision 1 (created): "Analyze customer feedback for missing features"
  Brief revision 2 (edited): "Analyze customer feedback for missing features and scope gaps"
  Brief revision 3 (edited): "Analyze Q4 customer feedback for missing features and scope gaps"

All three remain in the database. You can see when and how the goal evolved.
```

### Context item revisions

When you edit a context item's text (pasting new content, uploading a new version), POW appends a new revision. Old content is kept.

**Why**: Context items are often large documents. Keeping revisions lets you see what changed and rollback if needed.

### Manual review superseding

When you review an output and later decide to re-review (changing your score or notes), POW creates a new review and links it as "superseding" the old one.

**Example**:

```
Target: feedback_summary_v1
  Review 1: "Score 3/5 — decent structure, but missing specific examples"
  Review 2 (supersedes 1): "Score 4/5 — re-reviewed, examples are present in appendix"

Both reviews are stored. Later code knows to use Review 2 as the current evaluation.
```

### Run events

Every time a step completes, a user approves or rejects a step, or an artifact is saved, POW appends an immutable event to the run's timeline.

**Example**:

```
Run timeline:
  2024-01-15T10:00:00Z: Step 1 (input) started
  2024-01-15T10:00:05Z: User provided input
  2024-01-15T10:00:10Z: Step 1 completed, Step 2 (check) started
  2024-01-15T10:00:15Z: Step 2 check passed, output saved
  2024-01-15T10:00:16Z: Step 3 (decide) waiting for approval
  2024-01-15T10:01:00Z: User approved Step 3
  2024-01-15T10:01:05Z: Run completed

All events remain in the run history.
```

### Optimization decisions

When you accept or reject a proposal, POW appends a decision record. If you later change your mind (accept a proposal you rejected), a new decision record is appended.

**Example**:

```
Proposal diff abc123:
  Decision 1: Rejected ("Wording is awkward")
  Decision 2: Accepted ("Actually, the wording is fine")

Both decisions remain. Current status is Accepted (latest decision wins).
```

## Deletion: What happens and what remains

### Deleting a project

**Removes**:

- All workflow templates and versions created in this project
- All runs of those workflows
- All context items (if not shared with other projects)
- All rubrics, check suites, datasets created for this project
- All evaluation targets and reviews from this project
- All optimization proposals and promotion records for this project's prompts

**Keeps**:

- Prompt templates (remain in the database; can be used by other projects)
- Prompts are not deleted from the database because they might be in use elsewhere
- The deleted project entry is soft-deleted (marked as deleted, not removed from database)
- A tombstone record remains (audit trail)

**Cannot guarantee**:

- Files are not securely erased from disk (use OS secure-delete if needed)
- Backups (Time Machine, System Restore) still contain the deleted data
- Forensic recovery may be possible

### Deleting a context item

**Removes**:

- All revisions of the context item
- The item is marked as deleted in the database

**Keeps**:

- References in context-pack versions (manifests show "deleted" status)
- Run events that reference the item (by hash, for traceability)
- The deletion itself is recorded (audit trail)

**Cannot remove**:

- Prior context-pack versions that included this item (immutable)
- Runs that used this context (immutable)

### Deleting a prompt, workflow, or evaluation definition

**Removes**:

- The template is marked as deleted
- No new versions can be created

**Keeps**:

- All prior versions (immutable)
- All runs using this workflow (immutable)
- All history

**Note**: You cannot delete versions; you can only delete the template, which prevents new versions.

### Deleting a run

**Removes**:

- The run and all its events and artifacts are deleted from the database and artifact store
- The deletion is irreversible (no archive or soft delete)

**Keeps**:

- Evaluation targets and reviews that reference outputs from this run (they record the hash, not the run ID, so they remain if the artifact is kept elsewhere)

## What "immutable" really means in POW

Immutable records cannot be edited or deleted through the normal UI or API. But this doesn't mean they're cryptographically signed or tamper-proof.

**What immutability guarantees**:

- Historical accuracy: old records show exactly what was decided and when
- Traceability: every action is linked to evidence and decision records
- Reproducibility: if you know a version ID and content hash, you can trace exactly what happened

**What immutability does NOT guarantee**:

- Cryptographic non-repudiation (POW does not sign records with a private key)
- Protection from database tampering (if someone has OS admin access, they can modify the SQLite file)
- Recovery from physical disk failure (backups and redundancy are OS/user responsibility)

POW's immutability is operational: it prevents accidental edits and allows auditing. It's not cryptographic.

## Retention policy

POW's default is to keep everything forever:

- Projects: deleted projects are soft-deleted (marked, not removed)
- Runs: deleted runs are hard-deleted (cannot be recovered)
- Evaluations: old reviews are kept with superseding links
- Proposals: rejected proposals remain in the queue

There is no automatic cleanup, archival, or expiration.

**If you want to remove old data**:

1. Export the current state (projects, prompts, workflows, results).
2. Delete the project (this removes runs and most related records).
3. Export and reimport to a new POW instance if you want a fresh start.

## Summary: Append-only and immutable data

| Record | Status | Reason |
|---|---|---|
| Prompt versions | Immutable | Workflows and runs bind to version IDs; changing them breaks traceability |
| Prompt diffs | Immutable | Proposals reference diffs; changing diffs invalidates decisions |
| Workflow versions | Immutable | Runs bind to versions; changing them breaks run history |
| Run events | Immutable, append-only | Audit trail; every action is logged |
| Evaluation targets | Immutable | Evidence for decisions; changing them invalidates decisions |
| Manual reviews | Immutable, append-only | Evidence; superseding links allow "changing your mind" while keeping history |
| Proposals and decisions | Immutable, append-only | Audit trail; shows what was considered and rejected |
| Promotion ledger | Immutable, append-only | Source of truth for "what was canonical when" |
| Context-pack versions | Immutable, append-only | Freezing manifest versions; shows exactly what was sent |
| Project briefs | Append-only | Versions show how goals evolved |
| Context item revisions | Append-only | Track document changes over time |

All other data (metadata like names, descriptions, inclusion flags) can be edited.
