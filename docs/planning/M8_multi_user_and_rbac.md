# Milestone 8 Planning: Multi-user/Team Workspaces, Auth, RBAC, Audit Policy, and Separation of Duties

**Scope:** Future planning only — document but do not implement.

## Scope and Non-Goals

This document is a strategic planning artifact. It:
- Identifies current assumptions load-bearing on the single-user model
- Surveys design options for multi-user and RBAC
- Proposes a recommendation
- Outlines sequencing hazards and governance invariants at stake
- Flags open questions requiring owner decision

It does NOT:
- Implement any new code or schema changes
- Modify existing functionality
- Create test suites or migration scaffolding
- Resolve every micro-decision (e.g., SAML vs. OpenID Connect)

## Current Design Assumptions

The Milestone 7 system assumes exactly one trusted local operator across every authoritative surface.

### 1. Identity and Access

**Load-bearing assumption:** Only one identity class exists.

- `createdBy` enum is `["local_user", "system"]` in every table that tracks mutation (`project_brief_revisions`, `artifacts`, `audit_events`, `prompt_versions`, `workflow_versions`, `workflow_approval_decisions`, `provider_dispatch_consents`, `optimizer_promotion_records`)
- `actor` field in approval/decision records is strictly `"local_user"` (e.g., `workflow_approval_decisions.actor`, `provider_dispatch_consents.actor`)
- No `user_id` or `user_email` field anywhere; all identity collapses to the `local_user` singleton
- Session state is per-launch (see `apps/web/server/security.ts`): a random session secret issued by the launcher, stored in memory, validated via HMAC on each request
- CSRF is derived from session (`csrfForSession`)
- All approval records, decision records, and promoted versions carry an `authorityRef` string, but the string is opaque and the system does NOT validate that the approver meets any role/permission requirement — the value is logged for auditability only

### 2. Access Control Boundaries

**Load-bearing assumption:** Workspace ownership is the only discretionary access boundary.

- Projects belong to a single workspace: `project.workspace_id` references `workspaces.id`
- Every project-scoped read operation checks `project.workspaceId === workspaceId` (see `optimizer-service.ts` pattern: `ownedProject()`, `ownedTemplate()`)
- No finer-grained access control exists: if you can read a project, you can read/write all templates, contexts, workflows, and data in it
- Artifacts are scoped by `artifacts.workspaceId` and optionally `artifacts.projectId`; access control is checked at the application layer, not in the database
- A user with access to the workspace has access to all its projects and their content (no per-project roles, no data classification within a workspace, no cross-workspace access)

### 3. Promotion Authority

**Load-bearing assumption:** All non-draft state writes route through the single promotion gate, which does NOT check the approver's role or team membership.

- `SqliteOptimizerRepository.recordPromotion()` and `recordRollback()` are the **only** two code paths that write a non-draft prompt version (regression test in `write-authority.test.ts` enforces this)
- Before-insert trigger on `prompt_versions` requires a bound, unconsumed `prompt_promotion_intents` row (M7 per-row binding)
- `packages/application/src/optimizer-service.ts` is the only application-layer caller (not enforced at the database level, but structurally enforced by repo scan)
- The trigger and orchestration do NOT verify that the approver has any elevated role or team membership; they only check that the intent exists and is unconsumed
- Promotion records (`optimizer_promotion_records`) carry `approvalHash` and `authorityRef`, but these are receipts for audit, not re-verified at confirm time
- M7's two-phase approval (`prepare_promotion` + `request_promotion`) re-derives fact from live state, but never re-checks the authority of the approver

### 4. Approval Workflow

**Load-bearing assumption:** Approval decisions are trivial state transitions with no role enforcement.

- `workflow_approval_decisions` records an approval/rejection with `authority_ref TEXT`, but there is no `approved_by_user_id` or `approved_by_role` column
- The application checks that a decision exists and matches the expected gateway decision, not that any specific user made it
- No concept of "can this user approve this step" exists — approval authority is binary (you can approve or you cannot), and it is not checked in code (see SECURITY.md §18: "The executor cannot approve itself, and persistence records only an explicit local-user decision with its authority reference")
- A new user joining a workspace would have identical approval rights as the original operator unless explicit role-based gates are added

### 5. Audit and Operator Identity

**Load-bearing assumption:** Audit trails record "something happened" but not "who made the call."

- `audit_events` table has an `actor` field (enum `["local_user", "system"]`) but no user identity; all events from humans collapse to `"local_user"`
- `audit_events.safe_details_json` carries safe metadata (artifact IDs, hashes, content hashes), but not operator username, IP, or session ID
- Logs are configured to exclude secrets and raw provider responses, but they do not currently carry the operator's identity (e.g., no logging of approver name, email, or device fingerprint)
- Rollback audit trail records the approval hash of what was acknowledged, but not who was sitting at the keyboard
- No revocation of historical approvals/decisions exists; if an operator's access is later revoked, prior approvals remain valid

### 6. Governance Invariants Protected by Current Design

- **Immutability:** Versions are immutable because `BEFORE UPDATE` / `BEFORE DELETE` triggers block any change. This is not role-dependent; it is structural.
- **Append-only records:** Promotion ledger, decision ledger, audit events, run events are all append-only via triggers. This remains true regardless of who writes them, because the triggers enforce it.
- **Separation of concerns:** The optimizer cannot write canonical state; the promotion gate is the only path. This is enforced by the pinned write-authority scan and the database trigger.
- **Two-phase promotion authority:** M7's two-phase approval ensures stale facts are caught. This is enforced structurally and re-checks facts, not the approver's authority.

**Critical invariant:** None of the above enforcement depends on checking who is approving. They depend on WHAT is being written (protected fields, non-draft state), not WHO is writing it. This means:

1. **The promotion trigger does not know about users, roles, or separation of duties.** It only checks that an intent row exists and is unconsumed.
2. **The "proposer cannot be approver" rule is currently unenforced.** M7's governance does not track which user proposed a change or which user approved it; any user who has access to the workspace can both propose AND approve.
3. **Moving to RBAC requires a new governance layer above the current database triggers.** The triggers themselves will remain valuable (enforcing immutability, non-draft-state gatekeeping, append-only semantics), but they will NOT be sufficient to enforce role-based rules like "separation of duties."

## Design Options

### Option A: In-process Sessions + Local SQLite User Table

Add a minimal user/session model to the local SQLite database.

**Schema addition:**
- `users` table: `id (pk)`, `workspace_id`, `email`, `username`, `role`, `created_at`, `disabled_at`
- `user_sessions` table: `session_id (pk)`, `user_id (fk)`, `issued_at`, `expires_at`, `last_seen_at`
- `permission_grants` table: `id (pk)`, `user_id`, `target_resource (project_id | workflow_template_id)`, `action (view|edit|approve)`, `revoked_at`

Add columns to auth-relevant tables:
- `prompt_promotion_intents.approved_by_user_id`
- `workflow_approval_decisions.approved_by_user_id`
- `audit_events.user_id` (instead of just `"local_user"`)

**Promotion gate enforcement:**
- At request-promotion time, resolve the session cookie to a `user_id`
- Query `permission_grants` to check if that user has the `approve` action on the target template
- Query `optimizer_promotion_records` to check if the proposer (from the proposal set's history) is different from the approver
- If either check fails, reject with a new error class (e.g., `SeparationOfDutiesError`)
- The database trigger remains unchanged; it enforces non-draft state binding, but the application layer enforces role/duty separation

**Pros:**
- Minimal new code; reuses SQLite
- Session model remains in-process; no external auth provider needed
- Familiar local-app pattern (like VS Code, Electron apps)
- Backward compatible if user management is optional (single-user mode still works, just with a default user)
- Audit trail now carries real user identity

**Cons:**
- Separation of duties is enforced in application code, not the database — new code path to test and defend
- No role-based access control to inherited contexts or templates (if Alice has access to ProjectA, she automatically gets all RBAC to its templates)
- User on-boarding, off-boarding, and password reset are now app features (or deferred to OS credential store)
- Loopback launcher must handle user enrollment (CLI flags, prompt, or config file)
- No encryption at rest for user credentials or sensitive settings in the local database

### Option B: OAuth 2.0 / OpenID Connect + Postgres

Move to a team-hosted or self-hosted identity server (e.g., Keycloak, Auth0, GitLab).

**Schema migration:**
- Postgres replaces SQLite (or runs in parallel, with a sync boundary)
- `users` table: `id (uuid)`, `external_id (oauth sub)`, `email`, `workspace_id`, `role`, `created_at`, `disabled_at`
- `workspace_members` table: `workspace_id`, `user_id`, `role (owner|editor|approver|viewer)`, `invited_at`, `accepted_at`
- `role_permissions` table: `role`, `action (view_prompt|edit_prompt|propose_prompt|approve_prompt|create_project|delete_project)`, `resource_type`

Session model:
- Loopback server redirects `/login` to the external auth provider's login endpoint
- Provider issues an OAuth code, which the server exchanges for an access token + refresh token
- Access token is stored in an httponly, sameSite cookie
- Refresh token is used to obtain a new access token when the current one expires

**Promotion gate enforcement:**
- JWT in the access token carries the user's roles (as OIDC standard claims or custom claims)
- Before promotion, validate that:
  - The approver's role includes `approve_prompt` permission
  - The proposer (tracked in `optimizer_proposal_sets.proposed_by_user_id`) is different from the approver
  - Both are active members of the same workspace
- Postgres triggers remain at the immutability/append-only level; role enforcement happens at the application boundary

**Pros:**
- Handles team/multi-workspace scenarios naturally
- Off-boarding is single action (disable user in IdP); revocation is immediate across all POW instances
- Scales to cloud deployment (multi-region replication, managed databases)
- Standard OIDC means integration with Slack, GitHub, Okta, etc. is straightforward

**Cons:**
- Requires standing up an external service (self-hosted or third-party cost)
- Loopback security model changes: session is now an OAuth credential, not a local secret
- Postgres introduces operational complexity (backups, replication, migrations)
- Separating duties in application code is still needed (role claims in JWT are not enforced by the database layer)
- Breaks the "single local file" deployment story; requires network connectivity to IdP during authentication

### Option C: Hybrid — Postgres Backend + In-process or Local-IdP Frontend

Postgres handles state, but loopback-only deployments use a local credential store or embedded MinIO for object storage; cloud deployments use external auth.

**Schema and deployment:**
- Always use Postgres for metadata (enforces distributed invariants)
- Loopback deployments:
  - Use local OS credential store or a hardcoded admin password for the first user
  - Embedded minimal auth (e.g., `bcrypt`-hashed passwords in Postgres, no OIDC)
  - Sessions remain in-process memory (fast, no latency)
- Cloud deployments:
  - Integrate with external IdP via OIDC
  - Use managed Postgres (AWS RDS, etc.)
  - Sessions stored in distributed cache (Redis)

**Pros:**
- Postgres handles concurrent writes/RBAC queries at scale
- Loopback story remains self-contained (no external auth dependency for local use)
- Role/permission enforcement can be data-driven (query `role_permissions` at request time, cache in memory)
- Scales from single-user desktop to multi-tenant SaaS

**Cons:**
- Requires Postgres migrations (M8 just for schema)
- Loopback deployments still need a credential story (OS store, or plaintext password file)
- Two auth paths (local + OIDC) means testing both

## Recommendation

**Proceed with Option A first (in-process sessions + local SQLite user table), with a hard architectural boundary allowing migration to Option B later.**

**Reasoning:**

1. **M8 is planning only.** Option A is the smallest implementation scope for the next active milestone, and it does not foreclose Option B.
2. **Preserves append-only governance.** All current database triggers remain valid; user identity is added as an audit dimension, not a breaking change.
3. **Enforces separation of duties structurally, not by convention.** The application layer can be hardened with a new error class (`SeparationOfDutiesError`) and tested exhaustively before it reaches production.
4. **Single-user mode is backward compatible.** If user enrollment is optional, existing deployments continue unchanged.
5. **Loopback model remains intact for the planning horizon.** OAuth introduction (Option B) is a later decision; no lock-in to in-process sessions.

**Architectural boundary for later migration:**

- Define an `AuthProvider` interface:
  - `resolveUser(token: string): User | null`
  - `validateRole(user: User, action: string, resource: string): boolean`
- Local implementation: query `users` and `permission_grants` from SQLite
- OAuth implementation: validate JWT and call an external role-evaluation service
- Application code speaks to the interface, not the implementation

## Migration Sequencing and Hazards

### Phase 1: Schema and Session Management (Option A)

1. **Add user tables to SQLite:**
   - New migration: `0010_m8_users_and_rbac`
   - Tables: `users`, `user_sessions`, `permission_grants`, `user_audit_trail`
   - Backward-compat rows inserted automatically: a default `"admin"` user for existing deployments

2. **Refactor session handling:**
   - `apps/web/server/security.ts` already uses `POW_SESSION_SECRET`; extend to bind session to user_id
   - Session cookie now carries `session_id` reference, not the HMAC directly
   - Reissue session on every request (or extend TTL); invalidate on graceful shutdown

3. **Thread user identity through the API:**
   - Add `userId: string` to the context passed to every service
   - Update `audit_events` to carry `user_id` instead of collapsing to `"local_user"`
   - Update approval records to carry `approved_by_user_id`

4. **Introduce permission-checking middleware:**
   - Every route handler calls `requirePermission(userId, action, resourceId)` before proceeding
   - Permission check queries `permission_grants` (with in-memory cache, one-minute TTL)
   - If denied, return `403` with a safe error message

5. **Implement separation of duties check:**
   - Before `request_promotion`, query `optimizer_proposal_sets.proposed_by_user_id` and compare to the approver's `userId`
   - If same user, throw `SeparationOfDutiesError` (422 status, clear message)
   - Test in `packages/application/src/optimizer.test.ts`

### Phase 2: Upgrade Existing Deployments

1. **Migration script (idempotent):**
   - If `users` table is empty, insert a default user (email `"admin@localhost"`, role `"owner"`)
   - If `user_sessions` is empty, assume single-user mode; no active sessions to migrate
   - All existing `audit_events`, `approval_decisions`, etc., get backfilled with `user_id = default_user.id` and a note `"migrated from single-user"` in a new `migrated_at` column

2. **Configuration:**
   - Add `.env` flags: `POW_DEFAULT_USER_EMAIL` (default: `"admin@localhost"`), `POW_ENABLE_USER_ENROLLMENT` (default: false)
   - If enrollment is disabled, the default user is the only user (backward compatible)

3. **Launcher responsibilities:**
   - The launcher script (Electron wrapper or CLI) enrolls the first user (e.g., prompts for username, or uses OS account name)
   - Stores the initial session secret in the environment variable (already done in M7)
   - Passes the user ID to the server somehow (e.g., environment variable, or derived from OS)

### Phase 3: Enforce Separation of Duties (Application Layer)

1. **Modify proposal workflow:**
   - When generating proposals (`experiments.generate`), record the proposer's user_id in the proposal set
   - When approving promotion (`request_promotion`), compare proposer vs. approver
   - Block same-user promotion with a clear error and UI messaging

2. **Testing:**
   - New test: create two users, have Alice propose and Bob approve; succeed
   - New test: create one user, have Alice propose and approve; fail with `SeparationOfDutiesError`
   - Regression: existing single-user tests still pass (default user is the proposer and approver; clarify in test comments that this is expected in single-user mode)

### Hazards and Invariants NOT to Break

1. **Immutability of versions must remain database-enforced.** The trigger on `prompt_versions` stays unchanged. User identity is orthogonal to immutability.

2. **Append-only records must remain append-only.** Audit events, decision ledgers, promotion records, run events—these remain append-only regardless of who wrote them. Do NOT add update/delete paths.

3. **Hash-bound identity remains canonical.** Content hashes of prompts, experiments, builds, and artifacts are NOT affected by user identity. Do not mix user identity into content hashes.

4. **Approval binding remains immutable.** Once `prompt_promotion_approvals.consumed = 1`, it cannot be unconsumed, regardless of user roles. The TTL and consumption are structural, not role-gated.

5. **Write-authority scan must still pass.** The pinned count in `write-authority.test.ts` will not change (still two files, same counts), because adding user_id columns does not add new promotion code paths—it adds context to the existing paths.

6. **The database trigger on `prompt_versions.promotion_intent_id` is the final gate.** Separation of duties is enforced at the application layer; the database trigger enforces immutability and promotion binding, regardless.

## Threat Model Delta

### New Attack Surface

1. **User account compromise.** If an attacker gains access to a user's session (e.g., via XSS or stolen cookie), they can make changes in that user's name. Mitigations:
   - HttpOnly cookies prevent XSS exfiltration
   - SameSite=Lax / Strict prevent CSRF
   - CSP headers already configured; remain unchanged
   - Session TTL (e.g., 30 minutes) limits the window

2. **Privilege escalation.** A viewer-role user might craft a request to promote a prompt if the permission check is bypassed. Mitigations:
   - Permission check happens on every request (middleware)
   - Separation of duties is checked before promotion (application layer)
   - Both checks are tested in the test suite
   - A future pinned scan (`permission-authority.test.ts` pattern) can verify no new promotion code paths exist outside the checked boundary

3. **Unauthorized access to projects.** A user outside a workspace might guess project IDs and call the API directly. Mitigations:
   - Every project-scoped read already checks workspace ownership (`ownedProject()`)
   - Permission middleware adds an additional check (is user a member of the workspace)
   - Return `404` (not `403`) to avoid leaking workspace existence

### Existing Mitigations That Remain Sufficient

- **Loopback binding and Host/Origin validation:** Still prevent network-based CSRF or remote compromise.
- **CSRF token validation:** Still required for state-changing routes.
- **Append-only audit trail:** Still provides observability of who did what and when.
- **Two-phase promotion approval:** Still ensures facts are re-checked at confirm time.
- **Content hashes:** Still provide integrity checking (user identity does not affect a content hash).
- **Immutable versions:** Still prevent retroactive modification of published state.

### New Controls

1. **User enrollment audit.** Log every new user enrollment (or auto-enrollment during migration) with timestamp and invoking user.
2. **Role change audit.** Log every role change with the old role, new role, timestamp, and invoking user.
3. **Session invalidation on role change.** When a user's role is reduced (e.g., approver → viewer), any active sessions are immediately invalidated.
4. **Separation of duties enforcement.** Application code rejects same-user promotion with `SeparationOfDutiesError` before any database write.

## Open Questions Requiring Owner Decision

1. **Single-user backward compatibility.** Should a fresh POW install with no users auto-enroll a default admin user, or should the launcher always prompt? This affects the UX for the MVP single-user case.

2. **Permission granularity.** Beyond "view project / edit prompt / approve promotion," are there finer permissions needed (e.g., "delete project," "export sensitive data")? Should these be in M8, or deferred?

3. **User off-boarding.** When a user is removed from a workspace, should we:
   - Mark them as `disabled_at` and leave audit history intact (append-only policy)
   - Immediately invalidate their sessions
   - Revoke all permission grants (or leave them for audit)?

4. **Role nomenclature.** Option A proposes `(owner|editor|approver|viewer)`, but is this the right set? Should there be a `"proposer"` role separate from `"editor"`?

5. **Audit data retention.** Should user enrollment, role changes, and session invalidations be logged to `audit_events`, or to a separate `user_audit_trail` table? This affects query patterns and retention policy.

6. **Loopback identity source.** For the first user in a loopback deployment, should we:
   - Prompt the launcher user to enter a username/email
   - Use the OS login name (`$USER`, `$USERNAME`)
   - Use a fixed default (`"admin@localhost"`)
   - Integrate with the OS credential store (macOS Keychain, Windows Credential Manager)?

7. **Scope of M8 vs. M9.** Should separation of duties enforcement happen in M8, or is M8 only the schema/session plumbing, with duty separation deferred to M9?

## Summary

The current design's single-user assumption is load-bearing in the identity model, access control boundary, promotion authority, approval workflow, and audit trail. Moving to RBAC and separation of duties requires:

1. Adding user identity to sessions and audit records
2. Defining a permission model (roles, actions, resources)
3. Enforcing separation of duties structurally at the application boundary (same-user promotion is rejected before any write)
4. Preserving database-level governance invariants (immutability, append-only, write-authority)

**Option A** (in-process sessions + local SQLite) is recommended as the starting point. It unblocks multi-user local deployments without foreclosing later migration to Option B (Postgres + OAuth) for cloud/team scenarios.

The database trigger that enforces promotion binding will remain unchanged; user identity is an orthogonal audit dimension.
