# Milestone 8 Planning: Postgres/Object-Storage Migration and Cloud Sync Conflicts

**Scope:** Future planning only — document but do not implement.

## Scope and Non-Goals

This document is a strategic planning artifact. It:
- Identifies current assumptions load-bearing on SQLite and local filesystem storage
- Surveys distributed-system challenges specific to POW's append-only model
- Proposes a phased migration strategy
- Analyzes which conflicts are trivial (due to immutability) and which are hard (due to promotion ledger uniqueness)
- Flags open questions requiring owner decision

It does NOT:
- Implement any Postgres schema or cloud storage drivers
- Modify existing SQLite-based code
- Design a distributed transaction or consensus mechanism
- Resolve every deployment/operational concern (e.g., backup retention, failover)

## Current Design Assumptions

The Milestone 7 system assumes SQLite with a single-file database and a local filesystem artifact store.

### 1. Persistence Layer: SQLite + WAL

**Load-bearing assumptions:**

- **Single-writer semantics.** Better-sqlite3 enforces one writer at a time via `PRAGMA busy_timeout`; other processes wait or get SQLITE_BUSY. This is not a scalable guarantee, but it is guaranteed.
- **ACID transactions.** Every write is atomic: either all changes in a transaction commit, or none do. No partial writes.
- **Triggers are enforced before the transaction commits.** A `BEFORE INSERT` trigger on `prompt_versions` requiring a `promotion_intent_id` is guaranteed to fire; if it raises, the entire transaction rolls back.
- **Foreign key constraints are enforced.** A row cannot reference a nonexistent parent; cascade deletes work as specified.
- **WAL mode provides durability without fsync overhead.** The write-ahead log ensures durability even if the process crashes mid-write.
- **SQLite operates on a single file.** No network calls, no quorum, no consensus protocol. Transactions complete locally and immediately.

### 2. Transactional Atomicity for Promotion

**Critical invariant — load-bearing on SQLite single-writer + transactions:**

The M7 promotion flow executes two related writes inside one SQLite transaction:

```
BEGIN TRANSACTION
  INSERT INTO prompt_versions (id, state='canonical', promotion_intent_id=..., ...)
  INSERT INTO optimizer_promotion_records (id, base_version_id=..., sequence=..., diff_hash=..., ...)
COMMIT
```

If either fails, both are rolled back. This ensures:
- The promotion ledger always matches the canonical version count
- A `prompt_versions` row with `state='canonical'` always has a corresponding promotion ledger entry
- If a process crashes mid-promotion, recovery is simple: either both rows exist (promotion committed) or neither does (transaction rolled back)

**This invariant requires single-writer, synchronous transaction commit.** With Postgres and network latency, failure modes become:
- Network splits between app and DB
- Transaction commits on DB but notification doesn't reach app
- App crashes after commit but before logging success
- Multiple app instances racing to insert into the ledger

### 3. Uniqueness Constraint: Promotion Ledger

**Critical invariant — load-bearing on SQLite UNIQUE constraint:**

```sql
CREATE TABLE optimizer_promotion_records (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  template_id TEXT NOT NULL,
  sequence INTEGER NOT NULL,
  ...
  UNIQUE(template_id, sequence)
);
```

This constraint ensures:
- Per-template, promotion/rollback are totally ordered (sequence 1, 2, 3, ...)
- No two records for the same template can have the same sequence number
- If two processes race to insert sequence N, exactly one succeeds and the other gets UNIQUE constraint violation

**This is a **deterministic, blocking collision.** There is no ambiguity: either one insert wins, or the other sees a constraint violation.**

With Postgres and multiple replicas, read/write replicas introduce a split-brain scenario:
- Instance A reads the current max sequence from the write replica (let's say 5)
- Instance A calculates `next_sequence = 6` and inserts
- But Instance B read the same max sequence and also calculated 6
- If both inserts reach Postgres, one succeeds and one fails with a constraint violation
- The failing instance must detect the collision, re-read the ledger, and recalculate

**This is not impossible, but it is a hard conflict that is not trivial to resolve.**

### 4. Hash-Bound Identity and Content Addressing

**Load-bearing assumption — immutability via hashing:**

Every version, experiment, evaluation result, and proposal is identified by its content hash (SHA-256 over canonical JSON). This means:
- `PromptSpec` is immutable because changing its content changes its hash; old references still point to the old version
- `optimizer_proposal_sets` are indexed by `setHash`; the same proposal set always has the same hash
- Rollback is safe because the rollback target's `promptSpecHash` is asserted equal to the content hash of the bytes about to be written (M7 SECURITY.md §49)
- Conflict resolution is trivial: if two instances create the same content at the same time, they produce the same hash and either insert silently succeeds (idempotent) or fails (both hash the content identically, so the insert is the same)

**This is distribution-friendly:** Hash-based identity is naturally idempotent. Two instances racing to insert the same content produce the same key and are not a conflict — the second insert is redundant but safe.

### 5. Append-Only Records and Immutability Triggers

**Load-bearing assumption — database enforces immutability:**

Every immutable table has a `BEFORE UPDATE` / `BEFORE DELETE` trigger that aborts the mutation:

```sql
CREATE TRIGGER prompt_versions_no_update BEFORE UPDATE ON prompt_versions
BEGIN SELECT RAISE(ABORT, 'prompt versions are immutable'); END;
```

This is a **database-level enforcement**, not application discipline. Even if application code has a bug or is compromised, the database refuses the write.

With Postgres, triggers work the same way. The enforcement model does not change.

### 6. Content-Addressed Artifact Store

**Load-bearing assumption — local filesystem, SHA-256 keys:**

- `packages/storage-sqlite/src/index.ts` implements `FileArtifactStore`, which:
  - Stores artifacts in a `{POW_DATA_DIR}/artifacts/` directory
  - Keys artifacts by SHA-256 of content: `artifacts/ab/cdef123...`
  - On write: compute the hash, write to a temp file, move to final location (atomic rename)
  - On read: load file, compute the hash, compare to the stored digest (integrity check)
  - Deduplicate naturally: two uploads of the same content produce the same key and the second write is a no-op (OS filesystem prevents duplicate files with same content)

**This is naturally idempotent and distribution-friendly:** Two instances uploading the same artifact content race to write the same file. The OS filesystem lock ensures only one write succeeds (or both write identical data). The artifact table records which projects reference which artifacts; duplicate table rows are possible but harmless (deduplicated on read).

## Design Options

### Option A: Continue with SQLite + Cloud Sync with Conflict Resolution Layer

Keep SQLite as the source of truth (one process owns the database), but add a replication/sync layer for disaster recovery and read replicas.

**Architecture:**

- Primary instance runs on a single machine and owns the SQLite database
- Sync service periodically exports immutable records (prompt versions, evaluation results, audit events, approved artifacts) to cloud storage (S3, GCS, etc.)
- Read replicas in other regions load the exported data into their own local SQLite instances (read-only)
- Writes are always forwarded to the primary (no local write authority)
- Failover: DNS or load balancer points to the new primary; synced data is already present

**Conflict resolution:**

- Trivial for hash-addressed records (prompts, datasets, experiments): secondary instance has the same immutable content, so no conflict
- Trivial for promotion records: the sequence number is unique per template, so concurrent inserts to the primary are serialized; the replicas see the committed order
- Trivial for audit events: append-only, never deleted; replica sees the same audit log

**Pros:**
- Minimal change to the data model (no schema changes)
- WAL mode and single-writer semantics are preserved
- Immutability and hash-based identity are unchanged
- Replication is simple: export immutable records, import to replicas
- Failover is a manual or DNS-based process (no distributed consensus needed)

**Cons:**
- Single point of failure: if the primary is down, the system is read-only (until failover)
- Cross-region latency: writes must reach the primary, which may be geographically distant
- No write scaling: all writes still route to a single instance
- Failover requires a decision (which replica becomes primary?) and manual steps (DNS update, election logic)

### Option B: Migrate to Postgres + Cloud Object Storage, with Distributed Write Coordination

Move to Postgres (multi-writer, replicable, supports distributed transactions via savepoints and advisory locks) and separate object storage (S3/GCS) for artifacts.

**Architecture:**

- Postgres runs in a managed cloud environment (AWS RDS, Google Cloud SQL, Azure Database for PostgreSQL)
- All app instances connect to the same Postgres cluster (same connection string, replicas handled by the DB)
- Read replicas are built-in (Postgres handles replication automatically)
- Artifacts are stored in S3 or GCS (content-addressed keys, same as local filesystem)
- Promotion conflict resolution uses advisory locks or application-layer retry logic

**Schema changes:**
- Migrate `better-sqlite3` to `node-postgres` or similar
- Add advisory lock acquisition to `recordPromotion()` before inserting promotion records
- Catch `UniqueViolationError` on the promotion ledger insert and handle it (see "Hard Conflicts" below)

**Conflict resolution:**

- **Hash-addressed records (trivial):** Two instances uploading the same prompt content race to insert the same row. Postgres returns a UNIQUE constraint violation on `(template_id, content_hash)` if one exists; the application retries or returns success (idempotent).
- **Promotion ledger (hard, see below):** Two instances racing to insert `sequence = 6` for template T. Advisory lock serializes the check-and-insert. If the lock is released and one instance inserts, the next instance re-acquires the lock, re-queries the current max sequence, and inserts the next one. If a lock is lost due to connection drop, the transaction is rolled back (Postgres guarantees).

**Pros:**
- Multi-writer; write scaling is handled by Postgres
- Built-in replication and failover (RTO/RPO determined by DB), not manual
- Distributed reads are cheap (read replicas are fast)
- Standard database, standard drivers, standard backups
- Artifacts in S3/GCS are geographically distributed and durable

**Cons:**
- Schema changes required (Drizzle migrations, testing)
- Distributed transactions are more complex (network latency, timeouts, partial failures)
- Advisory locks add latency to promotions (must acquire lock before insert)
- Postgres has its own operational overhead (performance tuning, monitoring, backups)
- Cost: managed Postgres + S3 storage vs. local machine

### Option C: Hybrid — Postgres + Local SQLite Cache + Sync

Postgres is the authoritative store, but each instance keeps a local SQLite cache for fast offline access and zero-network-latency reads.

**Architecture:**

- Primary writes go to Postgres
- After commit, an async sync task writes immutable records to local SQLite cache
- Reads first check local cache; if miss or stale, query Postgres
- Offline operation: reads work from local cache; writes are queued and flushed when network returns

**Pros:**
- Combines write scalability of Postgres with read speed of local SQLite
- Offline operation is possible (read from cache)
- Minimal latency for common reads
- Fallback to Postgres if cache is stale

**Cons:**
- Adds complexity: cache invalidation, conflict resolution between cache and source
- Eventual consistency: local cache may be stale
- Requires additional infrastructure (sync service, cache management)

## Recommendation

**Proceed with Option B (Postgres + Cloud Object Storage) as the architectural target, with a phased rollout strategy.**

**Reasoning:**

1. **Multi-writer scale is necessary for team/SaaS deployment.** Option A is a bottleneck; Option B removes the single-writer limit.
2. **Append-only model is preserved.** The immutability triggers, audit trails, and hash-based identity remain valid in Postgres.
3. **Hard conflicts are resolvable.** The promotion ledger's UNIQUE constraint is a benign conflict (exactly one wins, others retry or fail cleanly); advisory locks can serialize access to prevent races.
4. **Artifacts in cloud storage are naturally idempotent.** Hash-based keys mean the same upload is idempotent regardless of which instance writes it.
5. **Postgres is a well-understood platform.** Unlike custom conflict resolution or distributed consensus, Postgres is a proven, battle-tested database.

**Architectural boundary for rollback:**

- All data access goes through `PowRepository` and `FileArtifactStore` interfaces (already true)
- Postgres implementation is swapped in behind these interfaces; application code is unchanged
- If Postgres migration proves untenable, reverting to SQLite (Option A) is possible by reverting the repository implementation

## Hard Conflicts: Promotion Ledger Uniqueness

The promotion ledger's `UNIQUE(template_id, sequence)` constraint is the hardest conflict in this migration.

### Why It's Hard

1. **Sequence must be globally ordered.** Promotion #5 must come before promotion #6 for every template. There is no way to allow concurrent insert of sequence 5 and 6 — they must serialize.

2. **Postgres replication is asynchronous.** If you read the replica to get the current max sequence, your read may be stale (replication lag). Your insert might race with a concurrent write to the primary.

3. **Application-layer retry is complex.** If your insert fails with a UNIQUE violation, you must:
   - Catch the error
   - Re-query the current max sequence
   - Recalculate
   - Retry
   - But the retry might *also* fail if another instance just inserted the same sequence

### Solution: Advisory Locks

Postgres advisory locks are application-controlled locks that do not acquire any row locks; they are purely coordination:

```sql
-- Before inserting promotion record:
SELECT pg_advisory_lock(hash('template_id'));
-- Atomically:
SELECT MAX(sequence) + 1 INTO next_seq FROM optimizer_promotion_records WHERE template_id = $1;
INSERT INTO optimizer_promotion_records (sequence, ...) VALUES (next_seq, ...);
SELECT pg_advisory_unlock(hash('template_id'));
```

This serializes the check-and-insert for each template. Two concurrent inserts for template T will block one until the other releases the lock. If the lock is dropped due to connection failure, Postgres automatically releases it.

**Trade-off:** This adds latency to every promotion (lock acquisition + release), but it guarantees the sequence number is correct.

**Testing this is non-trivial:** Need to simulate concurrent instances, network delays, and failover to verify the lock is released correctly.

### Trivial Conflicts: Hash-Addressed Records

Prompt versions, evaluation results, proposal sets, and experiments are all immutable and hash-addressed. Two instances inserting the same content at the same time:
- Compute the same content hash
- Race to insert the same row
- Either one succeeds (and the other gets UNIQUE violation, which the app ignores as idempotent)
- Or the database deduplicates (Postgres can handle concurrent inserts to the same unique key with special handling)

**This is naturally resolvable; no special conflict logic needed.**

### Artifact Deduplication

Artifacts (prompt texts, evaluation outputs, etc.) are stored in S3/GCS with SHA-256 keys. Two instances uploading the same artifact:
- Compute the same content hash
- Write to the same S3 key
- Object store deduplicates (S3's put-if-absent or Postgres UPSERT handles this)
- Both instances see the same artifact ID in the database

**This is naturally idempotent; no conflict resolution needed.**

## Migration Sequencing and Hazards

### Phase 1: Design and Infrastructure

1. **Postgres schema design:**
   - Map SQLite tables to Postgres (mostly 1:1, but with serial/bigserial for some IDs)
   - Add advisory lock logic to promotion insert
   - Test cold-start (empty DB), migration (from SQLite), and failover scenarios

2. **Object storage (S3/GCS):**
   - Design artifact key scheme (same as local: `artifacts/{sha256[0:2]}/{sha256[2:]}`)
   - Set up versioning/retention policies
   - Ensure read replicas in other regions can fetch artifacts

3. **Deployment and failover:**
   - Design connection pooling (required for Postgres to handle multiple app instances)
   - Design read replica promotion (which replica becomes primary in failover?)
   - Design data sync (what about in-flight changes when failover happens?)

### Phase 2: Driver and Repository Refactoring

1. **Postgres driver:**
   - Add `node-postgres` (or similar) dependency
   - Implement Postgres adapter for `PowRepository` interface
   - Implement Postgres adapter for `FileArtifactStore` interface (but use S3 API)

2. **Feature flag for dual-write (optional):**
   - App writes to both SQLite and Postgres (for gradual migration)
   - Reads from Postgres with fallback to SQLite
   - Allow toggling which is authoritative

3. **Drizzle migration generation:**
   - Use Drizzle to generate migration SQL from TypeScript schemas
   - Manually review generated migrations (Drizzle can be overly eager)

### Phase 3: Migration from SQLite to Postgres

1. **Dump SQLite, transform, load into Postgres:**
   - `sqlite3 pow.sqlite3 .dump | transform | psql -d pow_production`
   - Adjust IDs, timestamps, and JSON formats
   - Verify row counts and sample hashes

2. **Backfill artifacts in S3:**
   - Iterate over all `artifacts` rows
   - For each artifact, load from local filesystem
   - Upload to S3 using the same SHA-256 key scheme
   - Verify content hash matches

3. **Cutover:**
   - Redirect the app to use Postgres (update connection string, restart)
   - Keep local SQLite as a read-only cache (optional)
   - Monitor for errors and replication lag

4. **Smoke tests:**
   - Run the same workflows as in M7 handoff (create project, template, propose, promote, rollback, etc.)
   - Verify audit logs are written to Postgres
   - Verify artifacts are read from S3

### Hazards and Invariants NOT to Break

1. **Immutability remains database-enforced.** Postgres triggers on `prompt_versions` and other tables remain unchanged. The immutability enforcement is not affected by SQLite → Postgres migration.

2. **Append-only records remain append-only.** Audit events, promotion records, and decision ledgers must have `BEFORE DELETE` triggers in Postgres too.

3. **Hash-based identity is preserved.** Content hashes are computed the same way in Postgres as in SQLite. No change to how hashes are computed or used.

4. **Promotion approval binding is unchanged.** The two-phase approval and the `BEFORE INSERT` trigger on `prompt_versions.promotion_intent_id` work the same in Postgres.

5. **Write-authority scan must still pass.** The scan for `state: "candidate"` | `"canonical"` literal references will find the same two files (storage optimizer.ts); Postgres migration does not add new code paths.

6. **Audit immutability and content hash verification remain.** Rollback's content hash assertion (M7 SECURITY.md §49) still holds; Postgres is equally good at byte comparisons.

7. **Concurrent promotion conflict resolution must be tested.** The advisory lock logic must be verified to prevent race conditions, and tests must simulate network partitions and failover.

## Threat Model Delta

### New Attack Surface

1. **Postgres connection string exposure.** If the connection string (including password or IAM credentials) leaks, an attacker can connect to the database. Mitigations:
   - Store connection string in environment variables only (never in code or config files)
   - Use IAM-based authentication (AWS RDS IAM, Google Cloud SQL IAM) to avoid embedding passwords
   - Rotate credentials on a regular schedule

2. **Network-based attacks on Postgres.** If Postgres is exposed to the internet (not recommended), SQL injection, brute force, and network eavesdropping are possible. Mitigations:
   - Postgres should be in a private VPC, accessible only from app servers
   - Enforce SSL/TLS for all connections
   - Use strong credentials and connection pooling (prevent brute force)
   - Use a database firewall to restrict access by IP

3. **Artifact exposure in S3/GCS.** If bucket permissions are misconfigured, artifacts may be readable by unauthorized users. Mitigations:
   - S3 buckets are private by default; explicitly configure only app servers and authorized users to read
   - Enable S3 versioning and MFA delete to prevent accidental/malicious deletion
   - Log all S3 access (CloudTrail, Access Logs)
   - Use VPC endpoints to avoid internet routing

4. **Replication lag exposes stale data.** Read replicas may be behind the primary, exposing inconsistent data. Mitigations:
   - Document replication lag (RTO/RPO)
   - For consistency-critical reads (e.g., checking promotion eligibility), always read from the primary
   - Use read-after-write consistency where needed (application-layer guarantees)

### Existing Mitigations That Remain Sufficient

- **Immutability of versions:** Still prevents retroactive modification.
- **Append-only audit trail:** Still provides observability.
- **Hash-based content identity:** Still provides integrity.
- **Two-phase promotion approval:** Still ensures facts are re-checked.
- **Advisory locks on promotion:** Now adds distributed promotion serialization.

### New Controls

1. **Database audit logging.** Postgres can log all queries (with some overhead). Enable for compliance and debugging.
2. **S3 access logging.** Log all artifact reads/writes to detect unauthorized access.
3. **Connection pooling limits.** Limit concurrent connections to prevent resource exhaustion.
4. **Backup encryption.** Encrypt database backups at rest and in transit.
5. **Disaster recovery drills.** Periodically test failover to the read replica to ensure recovery time objectives are met.

## Open Questions Requiring Owner Decision

1. **Postgres hosting model.** Should POW use:
   - AWS RDS (managed, high availability built-in, but vendor lock-in and cost per month)
   - Self-hosted Postgres (full control, but operational overhead; not recommended for MVP)
   - Managed provider (e.g., Heroku Postgres, Railway, Supabase)

2. **Artifact storage.** Should artifacts be stored in:
   - AWS S3 (mature, widely used, but cost scales with storage and bandwidth)
   - Google Cloud Storage (similar tradeoffs)
   - MinIO self-hosted (full control, but operational overhead)
   - Postgres BYTEA columns (simplifies architecture, but not recommended for large files; Postgres is not optimized for large blobs)

3. **Failover and RTO/RPO.** What is an acceptable recovery time and data loss?
   - RTO (recovery time objective): How long can the system be down before it's unacceptable?
   - RPO (recovery point objective): How much data loss is acceptable (e.g., last 5 minutes)?
   - Should failover be automatic (application detects DB is down and connects to replica) or manual (operator promotes replica to primary)?

4. **Replication factor and read consistency.** Should reads always go to the primary (consistent but slower) or read from replicas (fast but stale)? Which queries must be consistent?

5. **Cost and operational overhead.** What is the budget for cloud infrastructure (Postgres + S3 + monitoring)? Can the team afford to run managed services, or should infrastructure be self-hosted?

6. **Phased rollout.** Should the migration to Postgres happen all at once (big bang, high risk) or gradually (feature flag, dual writes, slower but lower risk)?

7. **Scope of M8 vs. M9 or later.** Should M8 include the full Postgres migration, or only the design and preparation? Implementation is a significant effort; planning may be deferred to a separate implementation milestone.

## Summary

SQLite's single-writer, ACID transaction model is load-bearing on the promotion workflow and immutability enforcement. Moving to Postgres requires:

1. Replacing SQLite with Postgres (multi-writer, replicable, network latency)
2. Replacing local filesystem artifacts with cloud object storage (S3/GCS)
3. Adding advisory lock coordination to the promotion ledger insert (to serialize sequence assignment)
4. Accepting that network partitions and failover require explicit handling

**The hard conflict is the promotion ledger's UNIQUE(template_id, sequence) constraint in a distributed system.** This is resolvable with advisory locks, but it adds complexity and latency. All other records (versions, experiments, audit events, artifacts) are naturally idempotent due to hash-based identity and append-only semantics.

**Option B** (Postgres + cloud storage) is recommended as the target architecture. It enables multi-region, multi-writer operation and leverages managed cloud services for operational simplicity.

The immutability, audit, and hash-based identity model are preserved across the migration. The governance invariants remain valid; they simply run in a distributed context instead of a single-process SQLite database.
