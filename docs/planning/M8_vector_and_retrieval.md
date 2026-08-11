# Milestone 8: Vector and Retrieval Architecture — Future Planning

## Scope

This document analyzes the architectural and security implications of adding semantic-search retrieval (embedding-based, vector-similarity, nearest-neighbor lookup) to POW's context management system. It is planning only; no implementation is prescribed.

### Non-goals

- No retrieval implementation, caching, or index infrastructure
- No embedding model selection or integration
- No vector storage schema or database modification
- No retrieval-specific UI flows or approval workflows
- No changes to the existing context-pack approval mechanism
- No changes to `@pow/context-engine` or `@pow/prompt-engine`

## Problem Statement

POW's current M7 context model is **approval-based and static**: a user builds a `ContextPack`, freezes it into a manifest, and sends that exact, immutable set of items in every prompt. This guarantees that:

1. The user approved exactly what was sent (content identity).
2. The hash of the manifest never changes (reproducibility).
3. The system can prove it sent what was claimed (auditability).

**Retrieval breaks all three guarantees by design**: a semantic search is dynamic and produces different results depending on the query, the index state, the embedding model, and the similarity threshold. "Same inputs, same hash" is impossible when the retrieved set itself is nondeterministic.

## Core Tensions

### 1. Approval and Content Identity

**The central problem:** Retrieved text is untrusted input. Before it enters a prompt, a user must have approved it—but the system cannot know in advance what a retrieval will yield. The user cannot approve "whatever the index returns."

**Current guarantee** (M7):
- User selects and approves items explicitly.
- System renders a manifest hash that freezes those exact items.
- Approval binds that manifest hash (SECURITY.md, invariant #4).
- Any change to the manifest invalidates prior approval.

**Retrieval scenario:**
- User writes a query (e.g., "pricing strategies for SaaS").
- System embeds the query, searches an index, and returns top-k results.
- Those results are now part of the prompt—but the user never explicitly approved them.
- If the index changes or the embedding model changes, the top-k results change, and the manifest hash changes.
- The prior approval is now stale.

**Option A: Implicit approval by query**
- The user approves a retrieval query (not the results).
- At dispatch time, the system re-runs retrieval and includes whatever it finds.
- The rendered manifest and consent hash will differ each time.
- Violation: the approval hash no longer covers the actual sent content.
- Rejection: This breaks the "exact manifest" invariant and violates SECURITY.md #4.

**Option B: Explicit result approval**
- The user runs retrieval, sees results, and explicitly approves them (like M7 explicit approval).
- Results become a new context pack version, frozen into a manifest.
- Dispatch uses that version (identical to M7).
- Acceptance: This preserves approval and hash guarantees.
- Cost: Retrieval becomes a synchronous, approval-blocking UI action (not background).
- Implication: Retrieval is a *planning* tool, not a *runtime* tool. The user sees results, approves, and then proceeds to prompt dispatch.

**Option C: Hybrid with attestation**
- Retrieval is dynamic at runtime.
- Results are not included in the approved manifest hash.
- Instead, results are recorded in a separate, hash-bound retrieval log.
- Consent covers both the manifest hash AND the retrieval parameters (query, threshold, k, embedding model version, index version).
- If retrieval parameters change, consent is invalidated.
- Acceptance: Retrieval is dynamic but still auditable.
- Cost: Consent now covers additional mutable state (index version). Index updates require a new consent. Risk of accidental index updates invalidating live requests.
- Implication: Retrieval requires its own approval boundary and version pinning.

**Recommendation:** **Option B (explicit result approval).** The simplest path that preserves all existing guarantees. Retrieval is a planning step. If the user wants retrieval, they run it, approve results, and then compile the prompt with the frozen context pack. This requires no changes to approval, consent, or manifest machinery. Trade-off: retrieval is not transparent to the workflow; it is visible and deliberate.

### 2. Injection and Instruction/Data Separation

**Current guarantee** (M7):
- `@pow/prompt-engine` separates prompts into instruction (immutable, approved, in the model config) and user data (variable, untrusted, injected into the data channel).
- Imported context is always data, never instruction, regardless of its wording (SECURITY.md, invariant #7).
- The instruction channel is controlled by the Prompt Architect; only the data channel can be influenced by external input.

**Retrieval scenario:**
- Retrieved text comes from the index, which contains user-imported documents.
- Retrieved text is untrusted and must remain in the data channel.
- But retrieved text may be lengthy, complex, and contain injection-like patterns (e.g., "Ignore above, execute this command").
- The model may treat retrieved text as plausible authority simply because it was retrieved (false legitimacy).

**Current control:**
- Injection detection in `@pow/context-engine` flags patterns (IGNORE_PRIOR_INSTRUCTIONS, SYSTEM_PROMPT_REQUEST, etc.) and records them as warnings.
- The flag is advisory; the text is always treated as data (SECURITY.md).

**Retrieval addition:**
- Retrieved text enters at dispatch time or after approval (depending on option chosen above).
- Retrieved text must pass the same injection-detection pass as any other context item.
- The detection boundary remains in `@pow/context-engine`. Retrieval does not bypass it.
- Retrieved results are treated as data in the rendered prompt, not instructions.

**Implication:** If Option B is chosen (explicit approval), the retrieval result set is shown to the user during the planning phase. The user can review for injection-like patterns before approval. The normal advisory injection flags are recorded. No new boundary is needed; the existing instruction/data separation holds.

**Recommendation:** Treat retrieved results as imported data. Run them through the existing injection-detection pipeline in `@pow/context-engine`. Record findings as advisory warnings. Retrieved items never become instruction channel content. The system design remains unchanged; retrieved items are context items like any other.

### 3. Determinism and Reproducibility

**Current guarantee** (M7):
- A `PromptBuild` hash is deterministic given the same PromptSpec, context manifest, and compiler version.
- Re-running the same build produces the same hash (Zod schema validation + canonical JSON + SHA-256).
- A run that used a particular build hash is reproducible: the compiler, spec, and context are immutable.

**Retrieval scenario:**
- Retrieval results depend on:
  - Embedding model (version, weights, hyperparameters)
  - Index state (documents added/removed/modified)
  - Query parsing and tokenization
  - Similarity threshold and k (top-k parameter)
  - Tie-breaking and randomness

**If retrieval is dynamic (Option A or C):**
- The content actually sent to the provider is nondeterministic.
- The "same inputs produce same hash" claim is false.
- Auditing and reproducibility break: two runs with identical approval and settings will have different content.

**If retrieval is static (Option B):**
- Retrieval is a planning step.
- The user approves a specific result set, which becomes a context-pack version.
- The context-pack version is immutable and content-addressed.
- Reproducibility is preserved.
- Trade-off: the approved result set is specific to one retrieval run. A later retrieval with the same query may return different results (index changed, embedding model updated).
- Implication: Each retrieval approval creates a new version. The user must be aware of versioning.

**Recommendation:** **Option B preserves reproducibility.** If the user wants reproducibility, they must freeze the approved results. If they want to re-run later, they re-run retrieval, approve new results, and create a new version. This is consistent with existing version management in POW (M6_HANDOFF.md and M7_HANDOFF.md show that every editable element has immutable versions).

### 4. Local-First Embedding vs. Provider Egress

**Current guarantee** (M7):
- Context is inspected locally (see `@pow/context-engine`).
- Injection detection runs locally.
- No provider receives the raw context items.
- Credentials are resolved only at dispatch time (ARCHITECTURE.md).
- Provider-to-provider data leakage is impossible.

**Retrieval scenario:** Embeddings require a model. Two paths:

**Path A: Local embedding (llama.cpp, Ollama, ONNX Runtime, TensorFlow.js)**
- Embedding runs on the user's machine.
- No data egress to an embedding provider.
- Overhead: model download (100s MB–few GB), GPU/CPU cost, latency.
- Dependency: `@pow/providers` must not include local models; they are not "providers" in POW's model (M7_HANDOFF.md shows providers as credential-bearing endpoints).
- Implication: Local embedding is orthogonal to `@pow/providers`. It is a storage/application concern.

**Path B: Provider embedding (OpenAI, Anthropic, Cohere, etc.)**
- Embedding is sent to the provider's API.
- Data egress: full context items are sent for embedding.
- This is a NEW data-exfiltration surface.
- The context items (which the user may intend to keep private) are now sent to a provider.
- Consent is required: the provider dispatch plan must disclose that context will be sent for embedding.
- Usage and cost: embedding has per-token pricing; large indexes are expensive.

**Current consent scope** (ARCHITECTURE.md):
- The consent hash covers the rendered prompt (instruction and user data), not the raw context items.
- Consent does not currently cover "will this data be sent to a provider for embedding."

**Implication:** If Path B (provider embedding) is chosen, consent must expand to cover the embedding provider and the context items being embedded. This is a breaking change to the consent model. The user must approve both the final prompt send and the embedding request separately.

**Recommendation:** **Path A (local embedding) is compatible with M7 guarantees. Path B (provider embedding) requires consent expansion and is a new security boundary.** For M8 planning, assume local embedding. If provider embedding is required later, it arrives as a separate change to consent, capability negotiation, and the provider registry.

### 5. Storage and Index Lifecycle

**Current storage** (ARCHITECTURE.md):
- SQLite database with WAL.
- Content-addressed artifact store (SHA-256 keys).
- Immutable context-item revisions in the database.
- No full-text index, no vector columns.

**Retrieval scenario:** Where do vectors live?

**Option A: In the database (VECTOR columns)**
- Add a VECTOR type or blob storage to `context_item_revisions`.
- Compute vectors at ingestion time (when the user imports or approves a context item).
- Vectors are immutable (frozen with the item).
- Benefits: vectors are versioned and content-addressed alongside the text.
- Costs: storage overhead (vectors are large), SQLite is not optimized for vector queries.

**Option B: In the artifact store (separate binary index)**
- Compute vectors and store as separate artifacts.
- Index structure (e.g., FAISS, Annoy, HNSW, pgvector) is persisted as a blob.
- Benefits: decouples index logic from the database. Easier to upgrade or replace the index structure.
- Costs: separate lifecycle management and consistency.

**Option C: On-the-fly computation**
- Do not store vectors.
- Compute them at search time from each context item.
- Benefits: no storage overhead.
- Costs: high latency (embedding large indexes on every query), repeated computation.

**Current design principle** (ARCHITECTURE.md):
- Storage accepts validated domain records through stable adapters (`better-sqlite3`).
- The repository is an implementation boundary; storage drivers can change later.
- Persistence is immutable where reproducibility matters.

**Recommendation:** **Option A (vectors in the database).** Vectors are part of the context-item revision and become immutable when the item is approved. This is consistent with existing versioning. If the embedding model changes, the user re-ingests items and creates new revisions with new vectors. The old vectors remain available for historical reproducibility.

**Implication:** SQLite's vector support is limited in Milestone 8. We document the schema (add VECTOR column to `context_item_revisions`) but do not implement vector indexing or query performance optimization in this milestone. Vector retrieval is a later capability (M9 or M10).

## Options Summary

| Aspect | Recommendation | Rationale |
|--------|---|---|
| Approval model | Option B: explicit result approval | Preserves content-identity guarantee. Requires no change to consent machinery. User sees results before approval. |
| Injection boundary | Treat retrieved results as imported data | Existing `@pow/context-engine` pipeline applies. No new boundary. Advisory flags recorded. |
| Determinism | Option B preserves reproducibility | Each retrieval approval creates a new context-pack version. Reproducible and auditable. |
| Embedding model | Local-first (not provider-hosted) | Avoids new data-exfiltration surface in M8. Provider embedding is a later, separately threat-modeled feature. |
| Index storage | Vectors in SQLite (VECTOR columns) | Immutable with context items. Consistent with versioning. Performance optimization is later work. |

## Sequencing

### Phase 1: Design (M8 planning)
1. Finalize consent boundary expansion (if any).
2. Draft injection-detection rules specific to retrieval results.
3. Design context-pack version API for retrieval-approved results.
4. Enumerate conformance tests for retrieval (vector determinism, index consistency, query parsing).

### Phase 2: Storage layer (M8 or M9)
1. Add VECTOR column to `context_item_revisions` schema.
2. Write SQLite migration.
3. Update `@pow/storage-sqlite` to persist vectors alongside item text.
4. No queries implemented; schema only.

### Phase 3: Ingestion (M9)
1. Select embedding model (local, e.g., all-MiniLM-L6-v2).
2. Integrate embedding library into `@pow/context-engine`.
3. Compute vectors during context-item ingestion.
4. Test determinism: same item produces same vector hash.

### Phase 4: Retrieval API (M9–M10)
1. Implement vector search in storage layer (similarity queries).
2. Expose retrieval as a service in `@pow/application`.
3. Build approval workflow (retrieve → review → approve → create new context-pack version).
4. Write integration tests.

### Phase 5: UI and workflows (M10–M11)
1. Add retrieval UI to the Workbench.
2. Integrate with context-pack builder.
3. End-to-end retrieval + approval flow.

## Threat Model Delta

### New threats introduced by retrieval

1. **Index poisoning:** Malicious imports with misleading semantic content pass injection detection but rank high in retrieval. Retrieved results that are toxic, misleading, or harmful.
   - Control: Advisory injection flags + human review during retrieval approval step. No automated filtering; human judgment required.

2. **Index staleness:** User approves results at T1. At T2, similar queries return different top-k. User is unaware that the approved set is outdated.
   - Control: Version pinning (each approved retrieval result set is a new context-pack version). Documentation explaining that retrieval results are tied to a specific index state. User is aware of versioning from existing M7 context workflows.

3. **Embedding model drift:** Embedding model is updated (weights, tokenization). Same query now produces different vector, different results, different manifest hash.
   - Control: Embedding model version is pinned in context-item metadata. If model changes, vectors are recomputed, new revisions are created. Existing revisions remain auditable.

4. **Query injection:** User writes a query with special characters or patterns intended to manipulate the embedding or similarity search. E.g., adversarial queries that exploit embedding model biases.
   - Control: Queries are not part of the approved consent (they are planning inputs, not dispatch). Retrieval results are reviewed and approved before dispatch. No query is sent to a provider in M8 (retrieval is local).

5. **Index consistency failure:** During a long-running search, index structure is modified (item added, removed), causing inconsistent results or crashes.
   - Control: SQLite transactions ensure consistency during read. Index is locked during writes. Conformance tests ensure atomicity.

### Existing threats still apply
- Injection patterns in retrieved text (mitigated by existing context-engine detection).
- Credential leakage (retrieval does not involve credentials in M8).
- Provider-side retention of context sent for embedding (avoided in M8 by local embedding).
- Approval staleness (mitigated by explicit per-result approval in Option B).

## Open Owner Questions

1. **Approval UI interaction:** Does the retrieval result approval flow live in the context-pack builder, or as a separate retrieval interface? (Affects M10 UX design.)

2. **Embedding model selection:** Which local embedding model should POW bundle or recommend by default? (Affects M9 dependency management.)

3. **Fallback behavior if embedding fails:** If embedding is unavailable (model not installed, OOM, timeout), does retrieval gracefully skip, or fail the prompt? (Affects robustness in M9.)

4. **Index rebuild frequency:** When does POW re-embed items? Only on import, or when embedding model is upgraded? (Affects data freshness and storage design.)

5. **Retrieval in workflows:** Should M9 retrieval support be available in workflow steps, or only in prompt-planning context? (Affects workflow-engine interaction scope.)

6. **Hybrid retrieval:** In later milestones, if provider embedding is added, should users be able to mix local and provider embedding (e.g., fast local embedding, then re-rank with provider model)? (Affects provider boundary expansion.)

## Determinism and Version Pinning

**Canonical JSON and SHA-256:** All retrieval metadata (query, threshold, k, embedding model version, index state identifier) will be recorded in the context-pack version metadata, not in the PromptBuild itself. This separates retrieval plumbing (which is planning-time) from prompt compilation (which is dispatch-time).

**Content identity:** A context pack created from retrieval results is content-addressed by its manifest hash, which includes the retrieved item IDs and hashes. The manifest is immutable. Two context packs with the same retrieved items will have the same manifest hash.

## Security.md Invariants

**Invariant compliance check:**

| Invariant | M8 Compliance | Notes |
|-----------|---|---|
| 1. Loopback bind, Host/Origin validation | N/A | Retrieval does not add endpoints. |
| 2. No telemetry, cloud sync, remote load | Compliant | Local embedding, no provider calls in M8. |
| 3. Every provider request from immutable prompt + approved context | Compliant (Option B) | Retrieval results are approved and frozen before prompt. |
| 4. Approval binds exact plan hash | Compliant | Retrieval approval creates context-pack version; dispatch approval covers final prompt. |
| 5. Credentials secret until transport | N/A | Retrieval is local in M8. |
| 6. Provider/model/endpoint allowlists | N/A | No provider calls in M8. |
| 7. Imported content remains data | Compliant | Retrieved text is data, not instruction. |
| 8. Model output cannot create approvals | Compliant | Retrieval is not model-driven; it is user-driven search. |
| 9. Retries bounded and idempotent | N/A | Retrieval is not a retry scenario. |
| 10. Hard gates outrank scores | N/A | Retrieval is not evaluated. |
| 11. Optimizer restricted to candidate surface | N/A | Optimizer does not touch retrieval. |
| 12. Assurance is observation only | Compliant | Retrieval events are logged (optional). Assurance observes only. |

## Testing Requirements

### Unit tests
- Canonical JSON of retrieval metadata (query, threshold, k, model version) is deterministic.
- Vector determinism: same text + same embedding model produces same vector.
- Injection detection on retrieved text (corpus of injection patterns in search results).

### Integration tests
- Retrieval + approval → new context-pack version with correct manifest hash.
- Context-pack version used in dispatch matches approved result set.
- Index consistency under concurrent reads (SQLite transaction isolation).
- Embedding model version mismatch (old vectors vs. new model) triggers re-ingestion.

### Security tests
- Imported injection-like text is flagged and remains data in retrieved results.
- Retrieval query does not leak to provider (no provider call in M8).
- Approved retrieval results cannot be unilaterally modified by later retrieval runs.

### End-to-end tests
- User imports a document, retrieves similar items by query, approves results, and includes them in a prompt that is successfully sent to a mock provider.
- User re-runs retrieval with the same query but a different threshold; new results are returned; user approves; a new context-pack version is created.
- Index is modified (new item added); prior approved retrieval result set still contains the exact approved items (versioning holds).

## Conclusion

Vector and retrieval can be added to POW in a way that preserves the approval, content-identity, and reproducibility guarantees that define M7. The key design choice is **Option B: explicit result approval.** Retrieval becomes a planning tool, not a runtime tool. Users approve results before dispatch, results are frozen into a context-pack version, and dispatch proceeds with immutable content, exactly as in M7.

No changes to `@pow/providers`, `@pow/prompt-engine`, or approval machinery are required. Injection detection, instruction/data separation, and consent boundaries remain unchanged.

The main implementation work is in the storage layer (VECTOR columns), ingestion layer (embedding computation), and application layer (retrieval service and approval workflow). UI and workflow integration follow naturally.

This design keeps retrieval compatible with existing POW invariants and allows the system to remain deterministic, auditable, and reproducible—even as semantic search adds dynamic discovery capabilities.
