# Milestone 8: Billing, Telemetry Opt-In, Enterprise Deployment, Marketplace, and Plugin Admission

**Status:** Future planning only. No implementation code permitted.

**Date:** 2026-08-11

## Scope

Design policies and architecture for future commercial POW deployments, including telemetry, billing, plugin/marketplace, enterprise multi-user, and RBAC—all after MVP (Milestone 7).

### Explicit Non-Goals

- NO implementation code.
- NO changes to the current Milestone 7 security posture.
- NO telemetry in MVP (it ships with zero remote requests on launch with no provider).
- NO assumption that a local-first architecture can sustain a subscription model without massive redesign.
- NO breaking changes to existing APIs.
- NO plugin system in MVP.
- NO claim that plugins can be safely sandboxed without fundamental architectural changes (e.g., process isolation, syscall filtering).

## Problem Analysis

### Telemetry in a Local-First System

**Current state (Milestone 7):**
- SECURITY.md requirement: "No telemetry, cloud sync, remote media, arbitrary URL retrieval, or external-action tools are enabled."
- Test SEC-01 validates: "launch with no provider → ZERO telemetry/sync/provider/remote-media requests."
- Loopback-only binding; no LAN mode even in future planning.
- All data stays on the user's machine by default.

**The tension:**
- Commercial products often rely on telemetry to measure adoption, engagement, crashes, and feature usage.
- A local-first system by design collects nothing centrally, making traditional usage analytics impossible without explicit consent.
- Telemetry infrastructure (collection, storage, querying) adds server costs and requires network outbound paths.
- GDPR/CCPA/similar regulations require explicit consent before telemetry, retention limits, and deletion rights.

**Design constraints:**
1. **Off by default, explicitly consented.** No telemetry outbound without user opt-in.
2. **Locally inspectable before send.** User must be able to read what will be sent before it leaves the device.
3. **Must not break SEC-01 test spirit.** A fresh install with no settings should make zero remote requests.
4. **No data fusion.** Telemetry must not be joined with provider usage logs (e.g., "this user ran workflow X at time Y"; providers already know Y; fusion would reveal X). Each boundary remains separate.
5. **Retention and deletion rights.** User must be able to delete telemetry data and request permanent deletion.

**Recommended telemetry categories (if implemented):**
- **Engagement:** workflow count, run count, project count (aggregates, not individual traces).
- **Reliability:** crash counts, error types (no context or prompts).
- **Performance:** latency percentiles, token-count ranges (no request/response text).
- **Feature usage:** which UI features are clicked, which evaluations are created (summary counts, not details).
- **Non-data:** software version, OS, Python/Node runtime version.

**Explicitly NOT telemetered:**
- Prompt text, context, workflows, or any user content.
- Provider API keys or secret references.
- Model outputs or evaluation evidence.
- Personally identifiable information.
- User identity (unless explicitly consented for cloud features; local-only installs send nothing).

### Billing in a Decentralized Architecture

**Current state:**
- POW computes provider costs locally (versionedPrice data, deterministic repricing).
- Provider credentials are resolved just-in-time at dispatch.
- No POW backend exists; there is no POW service to meter or bill.

**The constraint:**
POW does not control billing. The user interacts directly with providers (OpenAI, Anthropic, Gemini, etc.), and those providers bill the user's account. POW's job is to:
1. Show cost estimates before spending.
2. Enforce user-set budgets.
3. Report actual costs based on provider-returned token usage.
4. Record cost/latency per run for analysis.

**What POW billing would mean:**
If POW were to become a hosted service or a commercial product with a subscription, there are two models:

**Model A: Freemium (features, not usage)**
- Free tier: local-only, no plugins, no enterprise features, 1 workspace, limited template library.
- Pro tier: 3 workspaces, plugin gallery access, commercial license, RBAC, audit logging.
- Enterprise: custom RBAC, on-premise deployment, SLA, custom plugins.
- **Cost to POW:** server infrastructure for download distribution, plugin registry, license verification (can be minimalist).
- **Revenue:** subscription fees, not per-run costs.

**Model B: Usage-based (per-run charges)**
- POW would need to meter every provider call and apply its own markup.
- Requires a centralized backend to track usage and issue bills.
- Incompatible with local-first architecture (all data must flow through POW servers).
- Requires a major redesign: local ↔ cloud sync, user accounts, payment processing.
- **Cost to POW:** massive infrastructure, payment/compliance overhead.
- **Revenue:** % of user-incurred provider costs.
- **Recommendation:** AVOID. This model requires centralization and loses the local-first value proposition.

**Recommendation for Milestone 8 planning:**
Plan Model A (freemium, feature-gated, not usage-based). Keep provider billing separate and direct; POW never touches money. If a commercial model is needed, the analysis goes into a separate business planning document, not the product architecture.

### Enterprise Deployment

**Current state:**
- Single-user, single-workspace default.
- No multi-user support, no RBAC, no audit logging.
- Data is stored in OS account's home directory.
- No encryption at the application level (OS account/disk security only).

**Enterprise requirements (generic):**
1. **Multi-user:** multiple team members in one POW instance.
2. **RBAC:** role-based access control (Admin, Architect, Reviewer, Operator).
3. **Audit logging:** every action (create, edit, approve, run, export) is recorded with user, timestamp, and action.
4. **Workspace separation:** data belongs to a workspace; users have roles per workspace.
5. **Credential management:** team credentials (API keys) are stored in a shared, access-controlled vault.
6. **On-premise deployment:** POW can run on a customer's infrastructure (Docker, Kubernetes, etc.), not only the user's local machine.

**Design implications:**
- **Authentication:** Requires login (OIDC, SAML, local user database, or LDAP).
- **Database:** SQLite is insufficient; requires a multi-tenant database (PostgreSQL, Cloud SQL).
- **Networking:** Server must be accessible over LAN or WAN with TLS and host-based auth.
- **Secrets:** Centralized vault (HashiCorp Vault, AWS Secrets Manager, Azure Key Vault).
- **Audit storage:** Immutable append-only log (database table, separate logging service).
- **Data residency:** Data must stay in a customer-specified geographic region (GDPR, data sovereignty).

**Risk: Feature creep in multi-user.**
Multi-user RBAC is orthogonal to Milestone 8's signed exports and marketplace domains. It should be planned separately by another owner and sequenced independently. **Dependency note:** Signed exports and billing docs should reference multi-user/RBAC planning, but must not duplicate or design RBAC here.

**Recommendation for Milestone 8 planning:**
Document multi-user as an explicit non-MVP boundary. Defer detailed RBAC design to a future "Milestone 8b: Enterprise and Multi-User" planning doc. Do note that telemetry and plugin admission policies will differ in enterprise (audit logging is mandatory, plugin approval workflow is separate, telemetry may be centralized).

### Marketplace and Plugin Admission

**Current state:**
- No plugin system; POW is a monolithic TypeScript application.
- Providers are built-in (Mock, OpenAI, Anthropic, Gemini later).
- Prompt templates are bundled as "Playbooks" (10 starter templates + RFP reference).
- No code-execution or file-access outside POW's process.

**What a plugin system would require:**
1. **Plugin discovery:** Central registry (marketplace) or Git URLs.
2. **Plugin format:** Zipped TypeScript/JavaScript code, maybe with a manifest (name, version, permissions, entry point).
3. **Installation:** User downloads plugin; POW extracts and registers it.
4. **Execution:** Plugin code runs in the same process (currently) or a sandboxed process (safer, but complex).
5. **Capabilities:** Plugins can define custom workflow steps, new evaluators, report formatters, or data importers.
6. **Update and revocation:** Plugin updates must be explicit; revocation must remove or disable the plugin.

**The core risk: Code execution and supply-chain attacks.**

POW already has structural write-authority guarantees (see SECURITY.md and `packages/storage-sqlite/src/write-authority.test.ts`). A plugin system could bypass those if not designed carefully:
- A malicious plugin could read all project data, provider credentials, and evaluation results.
- A plugin could inject a false evaluation result, promoting a bad candidate.
- A plugin could alter prompts, workflows, or context before sending to a provider.
- A malicious plugin from the marketplace could be installed automatically or with minimal warning.

**Capability model (Principle of Least Privilege):**
Instead of "plugins can do anything," define discrete capabilities:
- `read:projects` — list and read projects, briefs, contexts.
- `read:prompts` — read prompt templates and versions.
- `read:runs` — read run traces and artifacts.
- `read:evaluations` — read evaluation rubrics and evidence.
- `write:evaluations` — create new evaluations, add scores (NOT promote, NOT delete).
- `read:credentials` — access a named provider credential (implicit; can send to provider only).
- `execute:workflow_step` — register a custom step type (no file I/O, limited network, sandboxed computation).
- `export` — generate reports in custom formats.

**Sandboxing strategy:**
1. **Process isolation (recommended for untrusted plugins):** Each plugin runs in a separate process with restricted syscalls (seccomp, pledge, or equivalent). Communication via IPC (message queue, socket).
2. **In-process with capability checks (acceptable for trusted plugins):** Plugins run in the same process but capabilities are checked at each API call.
3. **No network access by default:** Plugins cannot make HTTP requests unless explicitly requested.

**Admission and approval workflow:**
1. **Tier 1 (Official plugins):** Owned by the POW team, distributed with POW, no admission gate.
2. **Tier 2 (Marketplace/community plugins):** Community-authored, submitted to marketplace, reviewed by POW team:
   - Source code review (no credential hardcoding, no obvious malicious patterns).
   - Sandboxed test run (watch what files it accesses, what network calls it makes).
   - Capability declaration review (does it request more permissions than necessary?).
   - Signature with a team key (so plugin updates can be verified).
3. **Tier 3 (Custom/private plugins):** User-developed, not in marketplace, no review. **Warning: "You are running untrusted code."**

**Revocation and update:**
- Marketplace plugins can be revoked by removing them from the registry.
- Users who have installed a revoked plugin get a warning on next launch ("This plugin is no longer recommended").
- Update delivery: Check central manifest on launch; prompt user if an update is available; updates must be explicitly approved.
- Rollback: Old plugin versions are retained; user can downgrade if necessary.

**What plugins CANNOT do (enforced by capability model):**
- Modify prompt versions with non-draft state (protected by write-authority scan and database triggers).
- Approve workflows or promote prompts (approval requires explicit user UI action).
- Access provider credentials directly (can only call provider dispatch via POW's own API).
- Write directly to the database (must use POW's repository interfaces).
- Execute arbitrary system commands (no shell access).
- Fetch arbitrary URLs (must use POW's fetch API with URL allowlist).

## Options Analysis

### Option A: No marketplace, no plugins (stay monolithic)

**Approach:**
POW remains a single-team-built product. New features (evaluators, importers, reporters) are added to POW itself, not via plugins.

**Pros:**
- No supply-chain risk.
- Simpler product (no plugin discovery, versioning, or revocation).
- Write-authority guarantees are easier to maintain.
- Users are not confused by plugin quality/security variance.

**Cons:**
- Feature velocity depends entirely on POW team.
- Users cannot extend POW with domain-specific logic.
- Competitive disadvantage if competitors have plugin ecosystems.
- Risk: becoming a monolith that is slow to evolve.

### Option B: Closed marketplace (team-curated only)

**Approach:**
POW has a plugin registry, but only team members can publish. Users can download and install, but the plugin set is small and all reviewed by POW team.

**Pros:**
- Lower supply-chain risk (all plugins are reviewed by POW team).
- Some extensibility (users can request features).
- Still allows localization, domain templates, custom evaluators.

**Cons:**
- Slower feature delivery (everything goes through POW team bottleneck).
- Not a true ecosystem.

### Option C: Open marketplace with tiered admission and sandboxing

**Approach:**
Community can publish plugins. Tier 1 (official) is signed by POW team, no sandboxing needed. Tier 2 (marketplace) is sandboxed by default, with capability declarations and source review. Tier 3 (custom) can run in-process with a strong warning.

**Pros:**
- Community can contribute; faster feature iteration.
- Sandboxing reduces damage from compromised plugins.
- Tiered trust model lets users choose risk level.
- Write-authority guarantees are retained (plugins cannot promote or approve).

**Cons:**
- Complex to implement (process isolation, capability checking, sandbox escapes are always possible).
- Requires a central registry (maintenance, moderation, DMCA takedown handling).
- Sandbox can have bugs or be bypassed; not perfect security.
- Requires community moderation (marketplace review workflow, flag/report).

### Option D: Pluggable via external command-line tools (no in-process plugins)

**Approach:**
POW exposes a CLI and HTTP API. Users can write external tools in any language that call POW's API. No in-process plugin loading; no marketplace; no capability model.

**Pros:**
- POW remains simple; no plugin loading, versioning, or sandboxing.
- External tools are naturally isolated (separate process, separate environment).
- Users can write in any language (Go, Rust, Python, etc.).
- No security risk from POW-side code execution.

**Cons:**
- Less integrated UX (external tool, not in POW's UI).
- Users must deploy and maintain the tool separately.
- Not a marketplace; no discovery mechanism.
- Requires stable API versioning (POW must maintain API compatibility across versions).

## Recommendation

**For Milestone 8 planning, adopt a two-phase approach:**

**Phase 1 (Milestone 8 planning):**
1. **No in-process plugins in MVP.** Plugins are deferred to future milestones.
2. **Expose a stable HTTP API and CLI** that external tools can use (Option D foundation).
3. **Document the plugin vision** (Option C) as a future capability, including capability model, sandboxing strategy, and admission workflow.
4. **Plan the marketplace infrastructure** (registry, signing, revocation) without implementing it.

**Phase 2 (Milestone 9+, future owner decision):**
1. Decide: Option B (closed marketplace) or Option C (open with sandboxing)?
2. Implement plugin loading (in-process with capability checks, or out-of-process with sandboxing).
3. Set up marketplace infrastructure and moderation workflow.
4. Migrate any high-value custom steps from POW core to official Tier 1 plugins.

**Rationale:**
- Avoids adding complexity to MVP.
- Allows community to extend POW via API immediately (Option D).
- Defers the sandbox/security complexity to a later, dedicated project.
- Keeps write-authority guarantees intact during MVP.

## Telemetry Recommendation

**Ship with telemetry OFF by default, explicitly opt-in.**

Telemetry configuration:
1. On first launch, show a non-dark-pattern notice: "Help us improve POW by sharing usage data. [Learn more] [Enable] [Never]."
2. If enabled, store a local telemetry config with:
   - Opt-in timestamp.
   - Consent version (so if policy changes, re-consent is required).
   - Categories enabled (engagement, reliability, performance, feature usage).
3. Before every telemetry send, log locally what will be sent and provide a button to inspect or delete.
4. Retain telemetry data locally for 90 days; older data is deleted automatically.
5. On uninstall, delete all telemetry data.
6. Implement a zero-telemetry test (SEC-01 equivalent for commercial features) to ensure no data is sent without explicit opt-in.

Telemetry categories (if enabled):
- **Engagement:** `{workspaceCount, projectCount, runCount, evaluationCount}` (aggregates).
- **Reliability:** `{errorCount, crashCount, errorType}` (categories only, no context).
- **Performance:** `{avgLatency, p95Latency, tokenCountRange}` (percentiles, no details).
- **Features:** `{featureX_used: true, featureY_used: false}` (flags, no traces).
- **Version:** `{powVersion, osName, osVersion, nodeVersion}` (metadata).

Never telemetered:
- Prompt text, context, workflows, results.
- Provider credentials, API keys, secret references.
- User identity (unless cloud/team features, and only with explicit separate consent).
- Evaluation evidence, rubric scores, runs.

## Billing Recommendation

**For Milestone 8 planning: Plan a freemium feature-gate model, not usage-based billing.**

Freemium tiers (example):
- **Local (Free):** Single user, single workspace, 10 saved workflows, no plugins, no audit logging.
- **Pro (Monthly or annual subscription):** 5 workspaces, unlimited templates, plugin support, commercial license, analytics dashboard.
- **Enterprise (Custom):** Unlimited workspaces, RBAC, audit logging, on-premise deployment, SLA.

Provider billing remains separate:
- Users' own API keys → they pay providers directly.
- POW does not touch money or metering.
- POW shows estimated costs before spending; users enforce budgets.

**For Milestone 8 planning, defer implementation to a future "Commercialization" project.** This planning doc is architecture-only; the actual pricing, payment processing, and license verification are out of scope for M8.

## Threat Model Delta

**New attack surfaces (if implemented):**

1. **Telemetry exfiltration:** Telemetry endpoint is compromised; all collected data is stolen. *Mitigation:* Telemetry is aggregated and redacted; individual runs/prompts/results are never sent. Use TLS for transport. Sign telemetry payloads with POW key.

2. **Plugin supply-chain attack:** Attacker publishes malicious plugin to marketplace; users install it. *Mitigation:* Sandboxing (process isolation), capability declarations, source review, code signing. Revocation and warnings when revoked plugin is detected.

3. **Plugin sandbox escape:** Malicious plugin breaks out of sandbox and accesses credentials, provider data, etc. *Mitigation:* Use OS-level sandbox (seccomp, pledge, etc.), not just capability checks. Regular security audits of sandbox implementation. Process isolation as defense-in-depth.

4. **Marketplace compromise:** Attacker gains write access to plugin registry; publishes malicious updates. *Mitigation:* Sign all plugins with POW team key. Verify signatures at install time. Pin trusted key fingerprints. Maintain a revocation list.

5. **Credential leak via plugin:** Plugin has legitimate access to a provider credential; it exfiltrates the credential key. *Mitigation:* Plugins never receive the actual credential key; they call provider APIs via POW's own dispatch layer. Plugin can only invoke the credential, not inspect it.

6. **Telemetry correlation:** Telemetry data is joined with provider logs; user's behavior is de-anonymized. *Mitigation:* Never include user identity or provider call identifiers in telemetry. Send telemetry to a separate service from provider dispatch. Document the non-fusion guarantee.

**Retained mandatory security invariants (from SECURITY.md):**
1. No telemetry by default; off-by-default is non-negotiable.
2. Plugins cannot promote prompts, approve workflows, or alter write-authority scan.
3. Provider credentials are never exported, logged, or visible to plugins.
4. Loopback-only binding (no LAN mode, no remote access in MVP or early commercial versions).
5. Provider billing remains separate; POW does not meter or charge users for runs.

## Enterprise Deployment Considerations

**Multi-user and RBAC are orthogonal to Milestone 8's primary domains (signed exports, marketplace, telemetry, billing).** A separate planning doc ("Milestone 8b: Multi-User and Enterprise" or similar) should cover:
- User authentication (OIDC, SAML, local user database).
- RBAC model (Admin, Architect, Reviewer, Operator roles).
- Audit logging (who did what when).
- Workspace/project access control.
- Credential vault (shared, role-scoped).
- On-premise deployment (Docker, K8s, etc.).
- Data residency and regional compliance.

**Telemetry and multi-user interaction:** In an enterprise deployment, telemetry may be centralized (POW team receives aggregated data), but still requires explicit opt-in per workspace. Audit logging is separate from telemetry; audit logging is mandatory in enterprise.

**Plugin admission in enterprise:** Enterprise customers may have custom plugin requirements. Admission workflow for private Tier 3 plugins should allow enterprise admins to approve code, or whitelist specific sandboxed plugins.

## Open Questions Requiring Owner Decision

1. **Should telemetry be opt-in or opt-out?** (Recommendation: opt-in, with clear non-dark-pattern notice.)

2. **Should POW have its own billing/subscription, or remain free and rely on user donations/sponsorship?** (Recommendation: clarify business model before answering; freemium is an option for future planning.)

3. **Should plugins be in-process (simpler, higher risk) or out-of-process/sandboxed (safer, more complex)?** (Recommendation: defer to Milestone 9+; expose CLI/API first in M8 planning.)

4. **Should revoked marketplace plugins cause POW to refuse to start, or just show a warning?** (Recommendation: warning, not refusal; users should be able to override and audit-log the override.)

5. **Should enterprise customers be able to deploy on-premise with POW modifying their own data storage (e.g., PostgreSQL instead of SQLite)?** (Recommendation: yes, but defer detailed design to enterprise planning doc.)

6. **What is the minimum SLA and support model for enterprise tiers?** (Recommendation: clarify in commercialization planning; out of scope for M8 architecture doc.)

7. **Should the plugin registry accept all submissions, require admin approval, or have an automated gate?** (Recommendation: automated source-code scan (SAST) + manual review for Tier 2; Tier 3 (private) requires admin approval only.)

## Related Dependencies

- M6_HANDOFF.md, M7_HANDOFF.md — existing write-authority and approval guarantees (must be preserved).
- SECURITY.md — telemetry non-negotiable (off by default), provider credential isolation, loopback-only binding.
- Multi-user/RBAC planning doc (Milestone 8, another owner) — enterprise RBAC and audit logging. **This doc must reference and depend on that, not duplicate it.**
- Signed exports planning doc (Milestone 8, this owner) — sensitive export controls may require role-based approval.
- CLI and HTTP API (Milestone 8, possibly another owner) — foundation for external tooling and plugin discovery.

