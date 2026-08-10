# Milestone 5 Security and Privacy

- The web server binds only to loopback and rejects non-loopback Host/Origin values.
- No telemetry, cloud sync, remote media, arbitrary URL retrieval, or external-action tools are enabled.
- Browser APIs use entity/artifact IDs, never arbitrary filesystem paths.
- Imported filename, declared MIME, and content are all untrusted.
- Text formats require valid UTF-8 and reject NUL bytes. JSON must parse strictly.
- PDF and DOCX inputs are admitted only as opaque, hashed source artifacts in this milestone; POW does not claim extracted text. Suspicious active/container markers cause rejection.
- Context instruction detection is advisory. Every imported document remains source data regardless of its wording.
- Context manifests contain only explicitly included revisions and bind exact ordered text, redactions, hashes, sensitivity, and estimates.
- Context-item deletion requires an item- and revision-bound confirmation token. Deletion is refused when an immutable context-pack snapshot still references the item.
- Logs and API errors contain safe codes and correlation IDs rather than context bodies or secrets.
- Portable import rejects unknown fields and cannot import credentials, approvals, canonical status, or provider configuration.
- Prompt runtime data is rendered into provider data/user channels, never interpolated into approved instruction channels.
- Offline provider previews remain pure and cannot access credentials or the network.
- Prompt lifecycle labels are inert stored facts in this milestone; neither storage nor the mock provider can grant promotion authority.
- Workflow versions are immutable snapshots. Runs bind the exact version they execute; later edits cannot rewrite a historical trace.
- Human approval is a distinct paused state. The executor cannot approve itself, and persistence records only an explicit local-user decision with its authority reference.
- Cost, token, retry, timeout, tool, network, and write-action limits are validated and enforced by deterministic code around mock output, not trusted to prompt text.
- Run events and artifacts are append-only and hash-bound. Artifact reads verify bytes against the recorded digest.
- Cancellation and failed-step restart are explicit commands. Restart retains successful checkpoints and never silently replays them.
- The M3 workflow executor remains local and deterministic. Live M4 dispatch is a separate, explicitly invoked boundary; it does not expose or claim to preserve a provider's hidden state or reasoning.
- Provider keys are read only from named server environment handles. Key values are never returned to the browser, persisted, placed in artifacts, or included in structured errors.
- Provider/model profiles have no permissive defaults. Exact models, credential handles, limits, capabilities, and prices must be allowlisted; invalid or missing configuration disables dispatch.
- Planning is local and makes no provider request. The user sees the complete rendered instruction channel, complete user/context channel, frozen context identities and hashes, auth-free request body, settings, token ceiling, and maximum cost.
- Consent binds the immutable plan hash, unique plan ID, creation and expiry times, exact prompt/workflow/context identities, rendered-payload hashes, provider/model, settings, tools, and ceilings. It expires and is single-use.
- Consent is consumed before credential resolution or network transport. Any failed attempt requires a new plan, review, and consent; retries cannot silently reuse authority.
- Provider adapters use fixed HTTPS endpoints, disable tools and write actions, enforce response-size and timeout limits, and map failures to safe codes without returning provider bodies.
- OpenAI requests set `store: false`, but POW does not claim this eliminates all provider-side processing or retention. Provider data terms remain an external trust boundary.
- Reported token usage is repriced deterministically. Output is withheld when actual token or cost usage exceeds consent, and malformed, refused, truncated, unexpected-tool, wrong-model, or contract-invalid output fails closed.
- Provider dispatch plans, local-user consent records, safe event chains, terminal outcomes, and artifact references are immutable or append-only. Credential values and raw provider responses are not retained.
- Manual and deterministic evaluation has no network path; model judging is not implemented in Milestone 5.
- Evaluation definitions and evidence are hash-bound, and evidence rows reject update and delete operations.
- Targets resolve only project-owned persisted artifacts; bytes are verified before scoring, while quarantined and failed outputs expose no evaluable text.
- Comparisons reject incomplete or mismatched coverage and expose required-metric, deterministic, cost, and latency regressions.
- Evaluation cannot mutate prompt lifecycle, provider consent, tools, budgets, approval gates, or promotion state.
- Project data relies on OS account/disk protection. POW does not claim application-level encryption or secure physical erasure.

Proposal-only optimization and promotion controls, additional providers, streaming, tool execution, sensitive export approval UI, archive import, PDF/DOCX extraction workers, and project-wide secure deletion arrive in later milestone slices before their corresponding capabilities are enabled.
