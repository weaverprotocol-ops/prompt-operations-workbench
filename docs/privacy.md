# Privacy and Data: What POW Stores and Sends

This document describes exactly what data POW stores, where, what leaves your machine, and what protections are and are not claimed.

## What POW stores locally

All data is stored on your machine in SQLite and the artifact directory. Nothing is sent to Anthropic or any cloud service by default.

### On disk

**Default location**: Your operating system's application-data directory.

- **Windows**: `%LOCALAPPDATA%\prompt-operations-workbench\data\`
- **macOS**: `~/Library/Application Support/prompt-operations-workbench/data/`
- **Linux**: `~/.local/share/prompt-operations-workbench/data/`

You can override this by setting `POW_DATA_DIR` to any isolated directory.

**Contents**:

1. **SQLite database** (`pow.sqlite3`):
   - Projects, briefs, and revision history
   - Prompt templates and all versions (specs, diffs, content hashes)
   - Workflows and all versions
   - Context items and all revisions
   - Runs, events, and step history
   - Evaluation rubrics, check suites, datasets, and all versions
   - Evaluation targets, manual reviews, and comparison selections
   - Optimization proposals, decisions, experiments, promotion records, and rollback history
   - Sensitive: NO. No credentials, no API keys, no raw model outputs.

2. **Artifact directory** (`artifacts/`):
   - Compiled prompts (instruction text and data channels)
   - Run outputs and step artifacts
   - Evaluation target outputs (from workflow runs or provider dispatch)
   - Each artifact is stored by SHA-256 content hash.

3. **Logs** (if enabled):
   - Correlation IDs and error types, not error details.
   - Structured logs with no credential, password, or raw content.

### Encrypted at rest?

**No**. POW does not claim application-level encryption. All data relies on your operating system's account and disk security.

If your device is lost or stolen, or if another user on the same computer has administrator access, data in the POW directory is not protected by POW. Rely on OS-level encryption (Windows BitLocker, macOS FileVault, Linux LUKS) for sensitive projects.

## What leaves your machine

Nothing, unless you explicitly approve it.

### Default (offline): Everything stays local

By default, POW works completely offline:

- Create projects, workflows, prompts
- Write and revise context items
- Run workflows with local mock executor
- Evaluate outputs
- Propose improvements
- Export projects and bundles

No network calls are made.

### When you send to a provider (OpenAI, Anthropic, Google)

Provider dispatch is disabled by default. To enable it:

1. Edit `.env` and set `POW_PROVIDER_OPENAI_API_KEY`, `POW_PROVIDER_ANTHROPIC_API_KEY`, or equivalent.
2. Set `POW_PROVIDER_PROFILES_JSON` to explicitly allow specific models with pricing and limits.
3. Restart POW.

**What is sent**:

When you approve a dispatch, POW sends:

- **Instruction channel**: The rendered prompt (objective, task, role, constraints, output format instructions). From your PromptSpec.
- **Data channel**: Variable values, context items, and redactions. Exactly what you approved in the send preview.
- **Settings**: Max output tokens, temperature (if applicable), model name, endpoint. Nothing else.

**What is NOT sent**:

- Credentials (resolved server-side, never in payload)
- Context metadata, item revisions, or source filenames
- Project goal, workflow design, or evaluation setup
- Approval history, proposal details, or internal traces
- Sensitive labels or access policies

**Sensitive data**: If your project is marked `confidential` or `restricted`, and you include context items with that label, those items may be sent to the provider. You control this: uncheck "Include in context" to exclude items from the send preview.

### Provider data retention

POW requests `store: false` when sending to OpenAI, but this is a request, not a guarantee. POW does **not** claim that OpenAI or other providers don't retain data for operational purposes.

Before sending sensitive material to any provider, review their current data retention and privacy terms.

## What is never stored

- API keys or credentials (resolved from environment at dispatch time only)
- Raw provider responses (normalized output text is stored; structured response metadata is stored)
- User passwords or authentication tokens
- Browser cookies or session secrets (POW uses local, per-launch session nonces)
- Telemetry or usage analytics
- Third-party tracking pixels or remote media

## What is immutable after creation

Once created, these records can never be edited or deleted:

- Prompt versions and diffs
- Workflow versions and step definitions
- Run events and step outputs
- Evaluation targets and manual reviews
- Optimization proposals and their diffs
- Promotion and rollback records
- Approval hashes and consent records
- Artifact bytes (verified by SHA-256 before use)

Context item revisions, project briefs, workflow/rubric/dataset metadata can be edited. The old versions are kept.

Immutability is a product feature: you can trace every decision back to the exact data it was made on.

## Data deletion

### What deletion removes

Deleting a project removes:

- All revisions of the project brief
- All workflows created within that project
- All runs of those workflows
- All context items (if not used by other projects)
- All evaluation rubrics, check suites, datasets created for that project
- All optimization proposals and promotion records for prompts in that project

### What deletion does NOT remove

- Prompts: remain in the database (might be used by other projects). Manually delete individual prompts if needed.
- Shared rubrics/check suites/datasets: remain if referenced by other projects.
- Evaluation targets and reviews: remain (immutable records).
- Promotion ledger: remains (audit trail).

### What deletion cannot guarantee

- Files deleted from the database are not securely erased from disk. OS-level unlink/delete commands do not guarantee unrecoverable deletion; forensic recovery may be possible.
- Backup copies (if you use OS backup tools like Time Machine or Windows System Restore) will retain deleted data.
- Shared storage (network drives, cloud sync) is outside POW's control.

For sensitive projects, use your OS's secure-delete tools or full-disk encryption to ensure deletion is truly unrecoverable.

### Tombstones and metadata

Some deletions create a tombstone (e.g., deleted context items are marked in the ledger but not fully removed) for referential integrity. This allows you to see that an item was once part of a manifest, even after deletion.

## Exporting data

### Portable export

You can export any project as a lossless JSON bundle. This bundle includes:

- All prompts, workflows, and versions
- All context items (encrypted or sensitive items are marked, not redacted)
- All evaluation results and decision history
- All run traces and artifacts (by content hash and byte size, not embedded)

Bundles are portable: you can import them into another POW installation or share them (the recipient gets a read-only copy).

### What export includes

- Everything in the project: designs, data, decisions, traces
- Content hashes for reproducibility

### What export does NOT include

- Credentials or environment configuration
- Canonical promotion status (imports start as draft)
- Approval records or promotion authority (decision records remain; approval tokens do not)

### Sharing exports

Exports are JSON files. If you share an export with someone else, you're sharing:

- All project context, briefs, and decisions (they can read and edit the export)
- All run traces and outputs (they see exactly what your workflows produced)
- Evaluation evidence and rubric scores (transparent)

Exports do not include credentials. The recipient cannot dispatch to a provider without configuring their own `.env`.

## Data you provide

### Project goals and briefs

- Stored locally, versioned, immutable.
- Used to contextualize other data.
- Never shared except by your explicit export/import.

### Context items (documents, pasted text, code)

- Stored locally by content hash.
- Marked with sensitivity (public/internal/confidential/restricted).
- Included in provider dispatch only if you check "Include in context" and approve the send preview.
- Evaluation evidence references context items by hash, not by content.

### Prompts and workflows

- Stored as immutable versions.
- Visible in the UI and in exports.
- Sent to providers only when you explicitly approve a dispatch.

### Evaluation evidence

- Manual scores, notes, and evidence you write.
- Immutable once recorded.
- Linked to specific outputs and rubrics.
- Used to gate promotion decisions.

### Decisions and approval records

- Every decision (accept/reject proposal, approve/reject output, choose baseline vs. candidate) is recorded immutably.
- Authority reference: a label you provide for the audit log (e.g., "local-user-review").
- These records are never deleted or revised.

## Data security layers

**What is protected**:

1. **Access**: POW binds to loopback only (127.0.0.1). Only your browser can connect. Non-loopback connections are rejected.
2. **Session**: Per-launch session nonce, httpOnly cookies with SameSite=strict.
3. **CSRF**: X-POW-CSRF header required on all mutations.
4. **Host validation**: Invalid Host headers are rejected (HTTP 421).
5. **Content validation**: All inputs are validated against strict schemas before storage.
6. **Artifact integrity**: Artifacts are verified by SHA-256 before use.
7. **Approval binding**: Approvals bind exact payloads (hashes) and expiry times. Mutations invalidate approval.

**What is NOT protected**:

- Application-level encryption at rest (POW does not encrypt data in the database or artifact store).
- Secure erase from disk (files deleted via OS unlink may be forensically recoverable).
- Protection from OS-level admin access (a system admin can read the POW data directory).
- Protection from malware with user privileges (if your account is compromised, POW data is compromised).

## Your data, your machine

POW is a local tool. Your data belongs to you and stays on your machine by default.

- No account creation required.
- No sign-in required (local session only).
- No cloud backup or sync.
- No telemetry.
- No third-party integrations (except provider dispatch when you explicitly approve).

If you want to sync data across devices or share with a team, you export and import manually, or you self-host POW on shared infrastructure and control access.

## Contact and transparency

If you have questions about how POW handles your data:

- Read [SECURITY.md](../SECURITY.md) for technical control details.
- Read [ARCHITECTURE.md](../ARCHITECTURE.md) for system design.
- Review the source code: `packages/storage-sqlite/src/` for database schema, `packages/domain/src/` for data schemas.

All code is open in this repository. Transparency is the default.
