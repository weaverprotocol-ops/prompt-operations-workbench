# Prompt Operations Workbench — Milestone 3 Handoff

**Status:** Milestone 3 complete and verified  
**Product version:** `0.3.0-m3`  
**Workspace:** `C:\Users\Admin\Desktop\01_ACTIVE_PROJECTS\prompt-operations-workbench`  
**Next milestone:** Milestone 4 — real provider adapters  

## Product state

POW is now a functional local-first prompt and workflow workbench rather than a prompt editor alone. A user can create a project, engineer and version prompts, construct a typed sequential workflow, execute it with a deterministic local mock, pause for a human decision, inspect the trace and artifacts, and reopen the same run after restarting the application.

No provider credentials, provider calls, telemetry, cloud sync, browser automation, or external actions are enabled.

## Delivered through Milestone 3

### Local foundation

- Local project creation and versioned project briefs
- SQLite persistence through a repository boundary
- Context item CRUD with immutable revisions
- Immutable ordered context packs and approval states
- Context inspection, redaction metadata, injection-like-content findings, and frozen manifests
- Content-addressed artifact storage
- Deterministic Markdown, YAML, JSON, and portable bundle exports
- Loopback-only web server with Host, Origin, session, CSRF, and CSP controls

### Prompt Studio

- Provider-independent `PromptSpec`
- Immutable prompt templates and versions
- Typed variables and output contracts
- Explicit task, authority, evidence, failure, model, cost, tool, and context policies
- Offline OpenAI/Codex, Claude, and Gemini request previews
- Structured prompt diffs
- Output validation and deterministic mock fixtures

### Workflow Builder and Run Lab

- Immutable workflow templates and versions
- Sequential workflow steps:
  - `user_input`
  - `context_select`
  - `llm_run`
  - `transform`
  - `schema_validate`
  - `evaluate`
  - `human_approval`
  - `export_artifact`
- Explicit dependencies, input/output contracts, mappings, retries, timeouts, cost ceilings, optionality, and approval gates
- Exact immutable prompt-template and prompt-version binding
- Deterministic local mock execution
- Bounded retries and fail-closed contract validation
- Explicit optional-step skipping only after bounded attempts are exhausted
- Human-only approval and rejection; system actors cannot approve
- Cancellation and failed-step restart without silently repeating completed steps
- Append-only, hash-chained run events
- Atomic run checkpoints and optimistic concurrency protection
- Persisted intermediate outputs and content-addressed artifacts
- Run timeline, status, token, cost, approval, artifact, and replay views
- Restart-safe run history

## Architecture ownership

- `packages/domain` — canonical domain schemas, IDs, JSON, and hashes
- `packages/context-engine` — context inspection and manifest compilation
- `packages/prompt-engine` — prompt specification, compilation, previews, validation, and prompt mocks
- `packages/workflow-engine` — workflow schema, transition rules, deterministic execution, event chains, approvals, limits, and workflow mocks
- `packages/storage-sqlite` — migrations, repositories, immutable versions, traces, decisions, and artifact references
- `packages/export-import` — deterministic exports and portable bundles
- `packages/application` — use-case orchestration and ownership boundaries
- `apps/web` — local API and nontechnical Command Center, Prompt Studio, Workflow Builder, and Run Lab

Dependency direction remains inward. The UI contains no provider credentials or model SDK calls. Storage records already-authorized decisions but cannot grant authority. The workflow engine validates transitions and policies independently of prompt text.

## Verification evidence

Final `pnpm check` result:

- ESLint: passed with zero warnings
- Strict TypeScript: all workspace packages passed
- Tests: **56/56 passed across 7 test files**
- Next.js 16.3 production build: passed
- Production routes:
  - `/`
  - `/api/v1/projects`
  - `/api/v1/prompts`
  - `/api/v1/workflows`

Production lifecycle smoke:

- Created a project, prompt, frozen workflow, and run through the real loopback API
- Run paused at `awaiting_approval`
- Explicit local-user approval resumed it to `succeeded`
- 13 hash-chained events persisted
- 5 intermediate/final artifacts persisted
- 14 deterministic mock tokens recorded
- External provider cost remained zero
- Malicious cross-origin write returned HTTP 403
- Restarted the server against the same data directory
- Exact successful status, events, artifacts, and totals survived restart
- Test servers were stopped and their ports released

## Security invariants

- Imported context remains data and cannot become application policy
- Provider runtime data is never interpolated into approved instruction channels
- Workflow runs bind exact workflow and prompt versions
- Approval is an explicit paused state and requires the local-user authority reference
- A system actor is rejected as a human approver
- Tool, network, and write-action policies remain forbidden in the local mock
- Run events and artifacts are immutable and hash-verified
- Cost, token, retry, transition, and contract enforcement occurs in deterministic code
- No component can promote its own prompt/workflow permissions or approval policy

## Known limitations and risks

1. Screenshot-level browser QA was unavailable in the completed session. The production UI compiled and the API lifecycle was smoke-tested, but a human visual pass is still recommended.
2. M3 was smoke-tested on Windows. macOS and Linux package/startup smoke tests remain outstanding.
3. The M3 executor is intentionally a deterministic local mock. It does not simulate or claim replay of a hosted model's hidden reasoning.
4. A crash after writing content-addressed bytes but before the final database checkpoint can leave an unreachable local artifact. Run linkage remains transactional; later storage maintenance should add garbage collection for unreachable blobs.
5. The basic Prompt Studio JSON form still exposes a simplified required `result` field. The underlying prompt engine supports recursive JSON contracts; an expert schema editor is postponed.
6. The standalone workspace has not been initialized or committed as an independent Git repository.

## Milestone 4 starting point

Implement real providers only after preserving the following boundaries:

1. Add a provider-neutral request/response interface outside `prompt-engine` and `workflow-engine`.
2. Implement OpenAI/Codex and Anthropic adapters without putting SDK logic in the UI or compiler.
3. Store credentials through OS-appropriate secret handles; never store or log raw secrets in SQLite, traces, artifacts, or browser responses.
4. Add a provider/model allowlist and deterministic cost estimator.
5. Add an exact context-send preview bound to an immutable context-manifest hash.
6. Require explicit user consent for the exact provider, model, prompt version, workflow version, context manifest, parameters, tools, and maximum cost.
7. Recheck allowlists, budgets, tool permissions, and approval requirements immediately before dispatch and after provider output.
8. Preserve raw provider responses only under an explicit retention policy.
9. Add timeout, cancellation, rate-limit, provider-error, malformed-output, and secret-redaction tests.
10. Keep the deterministic local mock as the default test provider; ordinary tests must remain offline.

## Recommended next-session checklist

1. Open this handoff and `README.md`, `ARCHITECTURE.md`, and `SECURITY.md`.
2. Run `pnpm install --frozen-lockfile`.
3. Run `pnpm check` and require 56 or more passing tests.
4. Perform a human visual pass of the Workflow Builder and Run Lab at desktop and narrow widths.
5. Confirm no provider or credential code exists before opening the M4 design slice.
6. Design the context-send consent manifest and secret-handle boundary before adding either provider SDK.
7. Implement Milestone 4 only, verify it, report modified files/tests/risks, and stop before Milestone 5.

## Important repository note

M1 and M2 were originally developed in an isolated Weaver worktree. The parent Weaver repository had three unrelated inherited full-suite failures, so its strict hygiene rules prohibited creating a checkpoint there. The complete product was therefore preserved non-destructively in the standalone workspace named above. The original Weaver workspace and worktree were not modified during M3.
