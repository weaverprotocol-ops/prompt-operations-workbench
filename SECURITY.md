# Milestone 3 Security and Privacy

- The web server binds only to loopback and rejects non-loopback Host/Origin values.
- No telemetry, cloud sync, remote media, URL retrieval, or provider calls exist in Milestone 1.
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
- Provider selection changes an offline preview only. No SDK, credential, network, or model execution path exists.
- Prompt lifecycle labels are inert stored facts in this milestone; neither storage nor the mock provider can grant promotion authority.
- Workflow versions are immutable snapshots. Runs bind the exact version they execute; later edits cannot rewrite a historical trace.
- Human approval is a distinct paused state. The executor cannot approve itself, and persistence records only an explicit local-user decision with its authority reference.
- Cost, token, retry, timeout, tool, network, and write-action limits are validated and enforced by deterministic code around mock output, not trusted to prompt text.
- Run events and artifacts are append-only and hash-bound. Artifact reads verify bytes against the recorded digest.
- Cancellation and failed-step restart are explicit commands. Restart retains successful checkpoints and never silently replays them.
- The M3 executor is local and deterministic. POW does not claim to replay a future hosted model's hidden state or reasoning; it preserves only observable request, policy, decision, trace, and artifact evidence.
- Project data relies on OS account/disk protection. POW does not claim application-level encryption or secure physical erasure.

Provider egress, credential storage, sensitive export approval UI, archive import, PDF/DOCX extraction workers, and project-wide secure deletion arrive in later milestone slices before their corresponding capabilities are enabled.
