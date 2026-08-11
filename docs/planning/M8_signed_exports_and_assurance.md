# Milestone 8: Authenticated/Signed Exports and Optional Weaver AssuranceAdapter

**Status:** Future planning only. No implementation code permitted.

**Date:** 2026-08-11

## Scope

Design the architecture for optional export signing and optional Weaver AssuranceAdapter integration as future capabilities, both after MVP (Milestone 7).

### Explicit Non-Goals

- NO implementation code.
- NO cryptographic infrastructure changes to the current Milestone 7 system.
- NO account system, PKI, or certificate authority.
- NO claim that a signature proves truthfulness, external authority, or deterministic replay.
- NO breaking changes to existing portable bundle format or import/export APIs.
- NO mandatory integration with Weaver or any assurance provider.

## Problem Analysis

### The Key Management Problem

POW is a local-first application with no account system, no central server, and no existing mechanism for storing or rotating cryptographic keys. The fundamental challenge is this: **a signature proves integrity-since-signing, but for a third party who does not control or trust the signing machine, what does that signature actually establish?**

Current state:
- Portable export uses deterministic canonical JSON (defined in `packages/domain/src/index.ts`).
- Content hash is SHA-256 over canonical JSON with strict rules: ordered keys, no non-finite numbers, validated UTF-16, no timestamps in identity.
- Import validates the exported contentHash against recomputed bytes (line 254 in `packages/export-import/src/index.ts`).
- All data is stored in a local SQLite database protected by OS account/disk security.
- Credentials are never exported and are stored only in OS credential managers or environment references.

Export bundles already include:
- Entities (workspace, project, brief, context, artifacts, etc.) with kind, id, parentId, sensitivity, and value.
- Artifacts with hash, mediaType, sensitivity, and bytesBase64.
- formatVersion ("pow-portable-json-v1"), contentHash (computed at creation).

**The key management gap:**

1. **Where does a signing key live?** 
   - Not in the database (SQLite is never encrypted at this layer).
   - Not in a cloud keystore (POW has no account system).
   - Options: OS keystore (high friction, varies by OS), file-backed key (disk or removable media, creates key-loss risk), HSM (not practical for beginners).

2. **Who vouches for the key's identity?**
   - No PKI exists. A self-signed certificate proves nothing to a third party.
   - Fingerprint pinning is possible but requires manual out-of-band verification.
   - No trust anchor connecting machine → identity → key.

3. **What does a signature actually prove to someone who does not trust the machine?**
   - Integrity: the bytes have not been corrupted since signing (YES).
   - Authenticity: this came from the machine's claimed owner (MAYBE, depends on machine security and key storage).
   - Truthfulness of recorded history: the prompts/context/results are genuine (NO).
   - Deterministic replay: if you re-run this prompt with this context on the same model, you will get the same output (NO — hosted models are non-deterministic).

### The Canonicalization Strength Assessment

Canonical JSON in `packages/domain/src/index.ts` is strong for signing:
- Recursive key ordering by Unicode codepoint (`compareCodePoints` in `packages/domain/src/index.ts`, which compares `codePointAt` sequences directly — not `localeCompare`, and not the default `Array.prototype.sort` UTF-16 ordering).

  Note: this is POW's own canonicalization, not a conformant implementation of any published standard. It is deliberately *stricter* than RFC 8785 (JSON Canonicalization Scheme) — it additionally rejects non-safe integers, unpaired UTF-16 surrogates, cycles, and non-plain objects. Do not substitute a standard canonicalizer for it and assume hashes will match; they will not.
- Strict validation: no non-safe-integers, no cycles, no prototype-mutation keys.
- No timestamps in `contentHash` computation (they are not part of content identity).
- Array order is preserved (not sorted).
- Excludes credentials and secrets (not part of portable JSON).

**What must be pinned for a signature to hold meaning:**
- Schema version (e.g., "pow-portable-json-v1" stays stable).
- Canonical JSON algorithm (compareCodePoints, key ordering, UTF-16 validation).
- SHA-256 hash algorithm (never mixed with other algorithms like FNV).
- Exact set of JSON fields included/excluded in each entity kind.
- Field `sensitivity` and `kind` enums must not expand without coordinated version bump.

**What is NOT pinned and must be documented:**
- The `canonicalJson` function itself can change (e.g., to handle new JSON types), but that would require a new formatVersion.
- Prompts/contexts/outputs are never claimed to be deterministically replayable after signing — hosted-model reasoning and output remain probabilistic.
- A signature proves "these bytes match the signed hash" and nothing more about their accuracy, origin, or usefulness.

### Assurance Adapter Constraints

From ADR-005 and SECURITY_PRIVACY_THREAT_MODEL.md:

1. **Must remain OPTIONAL.** MVP ships with `NoOpAssuranceAdapter` and `LocalAuditAdapter`. Future Weaver adapter is additive, never required.
2. **Must be OUTBOUND OBSERVER only.**
   - Cannot mutate workflow state, approve actions, change budgets, or control transitions.
   - Cannot access credentials, render requests, or inspect provider responses in detail.
   - Receives minimized event projections, not full system state.
3. **Cannot gain authority over core decisions.**
   - Fail NoOp/LocalAudit → core result unchanged, honest status, no fake receipt.
   - The system must never present a failed assurance receipt as success.
4. **Cannot claim unrealistic guarantees.**
   - Receipts are evidence, never authority.
   - LocalAudit is append-only history, not cryptographically tamper-proof.
   - No adapter may claim that a hosted model's output is deterministically replayable.

From SECURITY.md (mandatory invariant 12): "Assurance is outbound-only evidence observation, not authority."

## Options Analysis

### Option A: Self-Signed Certificates with OS Keystore

**Approach:**
- Generate a 4096-bit RSA key on first export request and store it in the OS keystore (Keychain/Credential Manager/Secret Service).
- Create a self-signed X.509 certificate embedding a user-provided name and organization.
- Sign the canonical JSON (excluding the signature itself) with RSA-SHA256.
- Embed the certificate and signature in a new `PortableSignedBundle` wrapper.
- On import, extract and verify the signature against the embedded certificate.

**Pros:**
- Industry-standard format (X.509 + PKCS#7 or similar).
- Key is stored in OS keystore, not on disk.
- Certificate can include metadata (issuer, validity window, key usage).
- Verification is deterministic and does not require online connectivity.

**Cons:**
- Certificate is self-signed, so a third party gains zero assurance about the signer's identity.
- Key loss is high friction: if user loses keystore access (e.g., password reset, new machine), signing is lost permanently.
- OS keystore integration is platform-specific (Windows: DPAPI/Credential Manager, macOS: Keychain, Linux: Secret Service, Snap: snapctl secrets).
- Beginners will not understand what a self-signed cert means or why they should trust it.
- Export format becomes more complex, and existing portable-bundle importers must be updated.

### Option B: File-Backed Key with Recovery Instructions

**Approach:**
- Generate a 4096-bit RSA key and store it as an encrypted file in the project data directory (or a separate secure subdirectory).
- Use a user-supplied passphrase or OS-level encryption to protect the key file.
- Sign exports with the decrypted key (in-memory only).
- On export, offer to backup the key to removable media or cloud storage with clear warnings.
- On import, detect the presence of a key and allow verification; if key is missing, verify that the user understands verification cannot occur.

**Pros:**
- Simpler than OS keystore (no platform-specific dependencies).
- User can make an explicit backup (USB, encrypted cloud storage).
- Key loss is recoverable if backup exists.

**Cons:**
- Encrypted file is still only as secure as the encryption password and the machine's entropy.
- Key backup introduces a new data-loss vector (backup must stay synchronized).
- If project is transferred to another machine, key must be explicitly transferred or re-created.
- Beginners will struggle with "is my key backup safe?" and "how do I move projects?"

### Option C: Weaver Adapter with Remote Custody

**Approach:**
- Do not store a signing key locally. Instead, submit a canonical bundle digest to Weaver (or a similar external assurance provider).
- Weaver returns a signed receipt (timestamp, digest, chain-of-custody hash, signer identity).
- Store only the receipt, not the key.
- On verification, re-derive the bundle digest locally and check it against the receipt; if digests match, trust Weaver's timestamp and chain-of-custody.

**Pros:**
- No local key management complexity.
- Weaver's signature establishes a trusted timestamp and chain-of-custody (Weaver's identity is strong, not self-signed).
- Works across machines and projects (as long as Weaver is online).
- Aligns with ADR-005: Weaver adapter remains optional, outbound-observer-only, and cannot mutate state.

**Cons:**
- Requires network access to Weaver at export/verification time (blocks offline export verification).
- Creates a dependency on Weaver's availability and operational security.
- Introduces latency and failure modes (Weaver down, network error).
- Does NOT provide cryptographic proof of authorship (only of Weaver's receipt).
- Receipt verification still depends on trusting Weaver, not the local machine.

### Option D: Hybrid: Local Canonicalization Proof + Optional Weaver Chain-of-Custody

**Approach:**
- Always emit a deterministic canonical JSON representation of the export (this is already done).
- Compute SHA-256 over the canonical bundle (this is already done as contentHash).
- Optionally: allow the user to submit the contentHash to Weaver for receipt.
- On verification:
  - Local verification: recompute canonicalJson + contentHash and check it matches the stored value. (Proves integrity, not authorship.)
  - Optional Weaver verification: check that Weaver's receipt matches the contentHash and timestamp. (Proves Weaver saw this bundle and has retained it.)
- Import remains unchanged; verification is additive and optional.

**Pros:**
- Requires NO local key management or certificate generation.
- Verification works entirely offline (for local hash matching).
- Optional Weaver integration (follow ADR-005 exactly).
- No breaking changes to existing portable-bundle format.
- Aligns with MVP's "no external service required" principle.
- Clear separation: local proof (integrity) vs. Weaver proof (custody chain).

**Cons:**
- Does NOT prove authorship (only integrity).
- Weaver proof is only as good as Weaver's operational security (not a cryptographic property of the bundle itself).
- May not satisfy use cases that require "this came from Alice, not Bob."

## Recommendation

**Adopt Option D (Hybrid: Local Canonicalization Proof + Optional Weaver Chain-of-Custody) for Milestone 8 planning.**

Rationale:
1. **No local key management complexity.** Avoids the bootstrapping problem entirely.
2. **No breaking changes.** Current portable-bundle format and import flow remain untouched.
3. **Aligns with ADR-005.** Weaver adapter is optional, outbound-observer-only, and adds evidence without gaining authority.
4. **Honest non-claims.** The system will explicitly state: "This signature proves integrity (bits match the hash), not authorship or truthfulness."
5. **Offline-first.** Local verification works without any external service.
6. **Extensible.** If future use cases require authorship proof, a signed-certificate adapter can be added later as an additional optional service, not a replacement for this design.

### What a Signed Export DOES and DOES NOT Prove

**DOES:**
- Integrity: the bundle's bytes have not been corrupted since the hash was computed.
- Completeness: all fields in the bundle match the canonical JSON representation.
- Timestamp (if Weaver receipt is present): Weaver observed this digest at this time.

**DOES NOT:**
- Authorship: the bundle came from any particular person (only that it came from this machine).
- Truthfulness of recorded history: the prompts, context, and results are accurate, representative, or free from manipulation.
- Deterministic replay: if you re-run this prompt with this context on the same hosted model, you will get the same output. Hosted models are non-deterministic.
- No hidden context: there may be external models, provider settings, or system state that affect results and are not recorded in the bundle.
- Compliance with any regulation or standard: POW does not claim compliance with any particular control framework.

This is the honest boundary that avoids the overclaim trap.

## Sequencing

### Phase 1 (Milestone 8 planning)
1. Document the three canonicalization invariants that must remain pinned: algorithm, JSON schema version, field set.
2. Define a new `PortableSignedBundle` wrapper type (optional, for future use) that wraps `PortableBundle` and adds an optional `contentHashSigned: boolean` and optional `weaverReceiptId: string`.
3. Draft the Weaver AssuranceAdapter interface: input (event projection), output (receipt with digest, timestamp, signer), constraints (no state mutation).
4. Write test plans for:
   - Canonical JSON stability (immutable hash for static inputs across versions).
   - Weaver adapter failure modes (network down, invalid receipt, timeout).
   - Offline verification (local contentHash matching without Weaver).

### Phase 2 (Milestone 9+, future owner decision)
1. Implement optional `weaverReceiptId` field in exports.
2. Add an export option: "Get Weaver receipt" (default: off).
3. Add verification UI: "Check this bundle's integrity" (local, always works) and "Check Weaver's custody receipt" (optional, requires online).
4. Implement Weaver AssuranceAdapter as an outbound-observer-only service.
5. Update security documentation and threat model to reflect the new capabilities and non-claims.

## Threat Model Delta

**New attack surface:**

1. **Weaver service compromise:** If Weaver is breached, an attacker could issue false receipts for bundles it never saw. *Mitigation:* Weaver's operational security is Weaver's responsibility; POW does not claim Weaver receipts are perfect. Documentation must state: "Weaver receipt proves Weaver's record, not truth."

2. **User maliciously modifies bundle after receipt:** User exports bundle, signs it, then modifies it offline. Verification detects the hash mismatch. *Mitigation:* This is expected behavior; the system correctly detects tampering.

3. **Social engineering:** User receives a "signed" export bundle and is socially engineered into trusting it without verifying the hash or context. *Mitigation:* UI must show hash clearly, and documentation must emphasize that signatures prove integrity, not quality or correctness.

**Residual risks:**
- A self-signed certificate or Weaver receipt does not prevent a user from exporting a low-quality, wrong-answer bundle.
- A signature does not prevent prompt injection or data exfiltration that happened before export.
- Weaver's timestamp is only as good as Weaver's clock (clock skew is possible; NTP attacks are theoretically possible but impractical).

**Mandatory security invariants from SECURITY.md (retained):**
1. Export preview lists every file, hash, sensitivity, and destination before approval.
2. Sensitive plaintext export requires strong warning and exact approval.
3. Bundles never contain provider credentials or secret-store payloads.
4. Import verifies schemas, referential integrity, and demotes imported authority (canonical → draft, etc.).

## Open Questions Requiring Owner Decision

1. **Should signed exports be in the Milestone 8 plan, or pushed to Milestone 9+?** (This planning doc assumes Milestone 8 is planning-only and defers implementation.)

2. **Should local-canonicalization proof be sufficient for MVP, or must Weaver receipts ship alongside?** (Recommendation: local proof is sufficient; Weaver is optional and later.)

3. **If Weaver receipts are implemented, should they be persisted in the export itself, or retrieved separately?** (Design assumes persisted in `weaverReceiptId` field; alternative is separate receipt ledger.)

4. **Should the system support multiple assurance adapters (LocalAudit + Weaver + future)?** (Recommendation: yes, via a list of optional receipt projections, each labeled with source and trust assumptions.)

5. **Is a 30-minute expiration window for promotion approvals sufficient for signed export approvals, or should it be different?** (Recommendation: reuse 30 minutes; sign exports are higher-stakes and should have per-export expiration, not project-wide.)

6. **What happens if a user exports a bundle, signs it, then rolls back a prompt version?** (Recommendation: rollback does not invalidate the export; exports are immutable snapshots. The user can export again after rollback.)

## Related Dependencies

- `packages/export-import/src/index.ts` — existing portable bundle and import logic.
- `packages/domain/src/index.ts` — canonicalJson, contentHash, and SHA-256 functions.
- Multi-user/RBAC planning doc (Milestone 8, another owner) — different export permissions by role.
- Billing/telemetry/enterprise doc (Milestone 8, another owner) — sensitive export controls and audit logging.

