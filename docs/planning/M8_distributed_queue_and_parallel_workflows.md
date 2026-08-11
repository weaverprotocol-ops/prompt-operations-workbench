# M8 Future Planning: Durable Distributed Queue and Parallel Workflows

**Status:** Planning only — documentation only, no implementation.

**Author:** Claude Code (M8 future planning)

**Date:** 2026-08-11

---

## Scope

This document explores the architectural and operational requirements for extending POW's workflow engine from strict sequential in-process execution to support parallel step execution within a single workflow DAG, backed by a durable distributed queue for operator resilience.

**Non-goals:**
- Multi-workflow orchestration or cross-project coordination.
- Automatic task distribution to remote workers or Kubernetes-native scheduling.
- Real-time streaming or progressive result collection.
- Supporting arbitrary graph topologies; M8 retains max 64 steps and explicit forward-only dependencies.
- Implementing the queue itself; this document proposes the architectural requirements only.

---

## Current Sequential Guarantees

The M7 implementation deliberately chooses sequential execution as a simplifying guarantee, not an accident. Every completed step is checkpointed before the next step begins. Per `packages/workflow-engine/src/index.ts` and `ARCHITECTURE.md`, this design buys:

1. **Deterministic replay of run traces:**
   - `WorkflowRunEvent` is immutable with `sequence` (total order), `previousEventHash` (chained), and `eventHash`.
   - Events are append-only; event order is total, reflecting execution order.
   - Replay of a run is deterministic: same sequence, same outputs, same cost.
   - A test or audit can reconstruct exactly what happened and in what order.

2. **Unambiguous checkpoint ordering:**
   - `ExecuteLocalWorkflowInput` accepts `priorOutputs` (completed steps' outputs), `priorTokenTotal`, `priorCostMicrousdTotal`, `eventSequenceStart`, `previousEventHash`.
   - On restart (user explicit command), the executor skips completed steps and resumes from the next incomplete step.
   - There is exactly one "current step index" at any moment; no concurrent state.

3. **Trivially correct budget accounting:**
   - `ProviderDispatchPlan` binds `maxCostMicrousd`, `maxOutputTokens`, `maxInputTokens`.
   - Plans are single-use and expire after 5 minutes.
   - Cost is repriced deterministically; output is withheld if actual cost exceeds consent.
   - No concurrent cost allocation races; budgets are strict and unambiguous.

4. **Single-writer story:**
   - Run state is written only by `packages/application/src/` orchestration layer.
   - SQLite transactions on event append are simple: insert ordered events, update run head, done.
   - Optimistic concurrency on lifecycle heads (prompts, workflows) has no competition from run execution.

---

## Parallelism's Immediate Costs

### Event Ordering and Trace Replay

**Current:** `WorkflowRunEvent.sequence` is a total order; `previousEventHash` chains events; an observer can reconstruct execution order.

**Under parallelism:** Steps A and B execute concurrently. Events `step_A_started`, `step_B_started`, `step_A_completed`, `step_B_completed` no longer have a single total order—only a partial order. `sequence` becomes ambiguous: is it wall-clock order? Some arbitrary serialization? A partial-order encoding?

**Implication:** Replay must preserve the partial order, not the sequence number. This breaks the current assumption that `sequence` uniquely identifies an event's position in a deterministic stream. Options:

1. **Extend `WorkflowRunEvent` to record dependencies explicitly:** Each event carries a set of prerequisite event hashes (not just the one prior). Replay reconstructs the DAG and respects the partial order. Cost: schema change; storage size increase; replay logic becomes DAG-aware instead of list-traversal.

2. **Keep sequence as wall-clock order; record causality separately:** Introduce a `dependsOnEventHashes` field. Sequence is still total (for sorting), but causality is explicit. Replay must topo-sort, not iterate. Cost: split the concern; added complexity in replay.

3. **Abandon total-order event traces entirely:** Shift to immutable event pointers + DAG. Cost: UI, audits, and deterministic checks must adapt; significant rework.

**Decision needed:** Which encoding is acceptable for replay, audit, and future assurance receipt purposes?

### Budget Reservation Under Distribution

**Current:** `ProviderDispatchPlan.ceilings` is single-use; atomic consumption before credential resolution. `priorCostMicrousdTotal` is a parameter. Cost cannot exceed `maxTotalCostMicrousd` at workflow level.

**Under parallelism:** Steps A and B both plan provider dispatches; each makes a plan with cost estimates `costA` and `costB`. Both plan-holders request dispatch. Who wins the remaining budget?

**Mechanism:** Atomic budget reservation already exists in `packages/providers/src/index.ts` and is not in-process-only. The check happens at dispatch time: if actual reported cost exceeds `maxCostMicrousd` in the plan's ceilings, output is quarantined. For parallel steps:

1. Both steps must independently reserve against the workflow-level `maxTotalCostMicrousd` budget.
2. Reservation happens *before* network egress (standard).
3. Each step's `ProviderDispatchPlan.ceilings.maxCostMicrousd` must be ≤ remaining budget.
4. Cost must be tracked atomically as each step completes.

**Critical question:** Is the current reservation mechanism sufficient, or does parallelism require a distributed lock, a central budget ledger, or explicit pre-reservation before any step starts?

**Current facts:**
- `makeProviderDispatchPlan` calculates `estimate: { inputTokens, maximumCostMicrousd }` deterministically.
- Plans expire after 5 minutes.
- Execution path: reload plan, verify hash, record consent (local), atomically consume plan, resolve credential.

**Analysis:** The current mechanism holds *if and only if* each step's max-cost estimate is conservative and the step respects its own plan's ceilings. Parallelism does not require a central lock; instead, each step must pre-negotiate its budget slot before starting. A workflow-level "budget ledger" (append-only, consumed-only) in SQLite can track reservations atomically.

**Sequencing within M8:**
- Workflows must enumerate all steps' max-cost estimates upfront (already required; `costLimitMicrousd` is static).
- Execution engine pre-allocates the workflow's `maxTotalCostMicrousd` into per-step budgets before any step starts.
- Each step's plan is issued with its pre-allocated ceiling.
- If actual cost exceeds the step's ceiling, the output is quarantined (existing mechanism).

**Owner question:** Is pre-allocation acceptable, or must budgets be dynamic based on runtime cost data?

### Approval Gates and Concurrent Authorization

**Current:** A `human_approval` step pauses execution. The executor collects the pending action's hash and policy snapshot, records `approval_requested`, and waits for a human to issue `approval_granted` or `approval_rejected`. Approval is single-use and expires after 30 minutes.

**Under parallelism:** Steps A and B both reach approval gates. Two separate `approval_requested` events are recorded. Can one approval satisfy both? If approval A is for "run step 2 with model X," does it also authorize "run step 3 with model X"?

**Current design:** Approval binds the exact step ID, plan hash, and target action. `packages/storage-sqlite/src/` stores `approval_state` as immutable facts on context pack version items (future extension: run step approval records).

**Under parallelism:**
1. Each approval gate must bind a specific step ID and its plan hash.
2. An approval consumed by step A cannot be consumed by step B.
3. Multiple pending approvals must be tracked separately.

**Mechanism:** Add a per-step approval ledger in SQLite. Each `approval_requested` event records `(runId, stepId, planHash, approval_hash)` immutably. An `approval_granted` event must reference the exact request it satisfies. On completion of step A, consume its approval atomically.

**No architectural blocker:** Single-use and expiry already exist. Concurrent approval requests are just orthogonal; the UI must present all pending gates to the user and enforce per-gate consent.

**Owner question:** Should multiple parallel approval gates be presented to the user simultaneously, or must the workflow pause all steps until all gates are approved?

### Failure, Retry, and Late-Response Quarantine

**Current:** A failed step can be restarted with an explicit user command. Restart retains completed checkpoints; the executor skips done steps and reruns the failed one. `maxAttempts` in `WorkflowStep` is enforced (1–3); retries are bounded.

**Under parallelism:** Step A fails. Step C depends on A. Should the executor:
1. Pause all downstream steps immediately?
2. Allow B to complete independently?
3. Automatically retry A, or wait for user command?

**Current facts:**
- Retries are explicit user commands, not automatic.
- `maxAttempts` is a schema limit, not an auto-retry count.
- Failed steps must be restarted by the user; the executor does not auto-escalate.

**Under parallelism:**
1. A failure in step A must propagate as `step_A_failed` event.
2. Any step depending on A must be cancelled (or marked as `blocked`).
3. Independent steps (not depending on A) may continue.
4. User must explicitly decide to retry A or cancel the run.

**Mechanism:** Introduce a "blocked" state for steps whose dependencies failed. On user restart command, re-execute A and unblock downstream steps. Ledger the dependency graph as immutable facts (already in workflow version; just need to enforce at runtime).

**No architectural blocker, but complexity increase:** Restart logic becomes more complex; the executor must track blocked states and conditional resume paths.

**Owner question:** Should independent parallel branches continue executing if one fails, or should the run pause globally?

### Exactly-Once vs. At-Least-Once Under Distribution

**Current:** A step is run once; its output is checkpointed. Restart skips it. No duplicates.

**Under parallelism with a distributed queue:** A step is enqueued. The queue forwards it to a worker. The worker completes the step and publishes an `step_completed` event. The queue receives the event, deduplicates on `(runId, stepId)` pair, and acknowledges. The worker crashes before acknowledging. The queue retries the step.

**Idempotency requirement:** A step's output must be the same if run twice (or the run system must detect and reject the duplicate).

**Current mechanism:** `ExecuteLocalWorkflowInput` includes `startIndex`, `priorOutputs`, and `eventSequenceStart`. The executor replays deterministically. For local execution, this is sufficient.

**Under distribution:**
- A remote worker must receive `(runId, stepId, input, priorOutputs, costBudget)`.
- It executes deterministically (mock or exact model behavior).
- It publishes `(stepId, output, artifacts, tokenUsed, costUsed)`.
- The queue deduplicates on `(runId, stepId)` before committing the event.

**Exactly-once vs. at-least-once:**
- Exactly-once (current): the checkpointing model. A step's output is committed, or nothing is committed.
- At-least-once (distributed): the step is dispatched and may be re-dispatched on timeout. The output must be idempotent or the system must detect duplicates.

**POW's choice:** The current checkpointing model is exactly-once. Distributed workflows should preserve exactly-once semantics by:
1. Assigning each step a unique idempotency key at the start of the run.
2. Workers include the key in the outcome.
3. The queue deduplicates on `(runId, stepId, idempotencyKey)` before writing to the event ledger.

**Sequencing:** Introduce `idempotencyKey` as an optional field on `WorkflowRunEvent` (or always compute it as `sha256(runId || stepId || seed)`). No change to current behavior; distributed variant uses it for deduplication.

**Owner question:** Is exactly-once a hard requirement, or can M8 support at-least-once with idempotent step transforms?

---

## Distributed Queue Architecture Options

### Option A: Centralized SQLite Queue with Polling

**Concept:** Extend SQLite schema with a `workflow_run_queue` table. Each step execution is a row. A background job polls and dispatches to in-process executors (initially) or remote workers (future).

**Pros:**
- No new infrastructure; uses existing SQLite.
- Polling is simple and deterministic.
- Exactly-once is straightforward via `UNIQUE(runId, stepId)` constraint.

**Cons:**
- Polling latency (must choose a poll interval).
- Database contention if many steps are queued.
- No guarantee of fairness or priority.

**Owner decision needed:** Is polling acceptable, or is a push model (event-driven dispatch) required?

### Option B: Event-Driven Dispatch with SQLite Ledger

**Concept:** When a step's dependencies complete, publish a `step_ready` event. A dispatch service subscribes to the event stream, reads the ready step, and spawns a local executor (or queues to a remote worker). The result event is appended to the ledger.

**Pros:**
- Low latency (event-driven, not polling).
- Natural parallelism; multiple steps can be ready simultaneously.
- Event stream is already immutable in M7.

**Cons:**
- Requires an event pub/sub system (in-process queue or Redis-like).
- Dispatch service must be resilient to crashes (requires persistent state).
- More moving parts.

**Owner decision needed:** Is event-driven dispatch worth the added complexity?

### Option C: Work Stealing or Decentralized Coordination

**Concept:** Multiple in-process executors (threads or async tasks) coordinate via SQLite atomic operations. When an executor is idle, it reads the workflow, finds a ready step, and attempts to claim it via `UPDATE workflow_run_queue SET assigned_to = ? WHERE id = ? AND assigned_to IS NULL`. The first to succeed wins.

**Pros:**
- No central dispatcher; each executor pulls its own work.
- Naturally parallelizes within a single process.
- Scales to multiple processes via SQLite locks.

**Cons:**
- SQLite locking becomes a bottleneck at high concurrency.
- Fairness requires explicit priority logic.
- Debugging concurrent execution is harder.

**Owner decision needed:** Is in-process parallelism (via async/threads) the target, or multi-process distribution?

---

## Local-First Tension

**Problem:** A distributed queue implies infrastructure. POW is deliberately local-first and loopback-only. Distributed workflows require:
- A persistent queue (initially SQLite; later Redis/Kafka?).
- Retry/timeout policies (must be configurable; what are sensible defaults?).
- Worker registration and health checks (complicates deployment).
- Tracing and observability (must be separate from local audit; adds UI complexity).

**Current POW philosophy (from `ARCHITECTURE.md` and `SECURITY.md`):**
- "One Node process binds to `127.0.0.1`/`::1` only."
- "A persisted run coordinator uses SQLite state/leases; no Redis or cloud queue is required."
- "Local deployment is single-node; no Kubernetes or managed services required."

**M8 challenge:** Support in-process parallelism (threads/async) without requiring external infrastructure, but leave room for future multi-process distribution.

**Recommendation:** Phases:
1. **M8 core:** In-process parallelism via SQLite queue + local async executors. No external queue.
2. **M9+:** Optional Redis-backed queue for multi-process/multi-machine distribution. Must be opt-in and degradable to SQLite-only.

---

## Guarantees Preserved Under Parallelism

1. **Immutable versions:** Workflow, prompt, context manifest versions remain immutable. A run binds exact versions at start.
2. **Explicit approval:** Approval gates are still explicit; parallel steps do not auto-approve.
3. **Content identity:** SHA-256 hashes of prompts, workflows, and artifacts remain valid.
4. **Audit trail:** Events are still append-only; order is recorded (even if partial).
5. **Single-use plans:** Provider dispatch plans expire and are consumed once (per step, not per run).

---

## Guarantees Broken by Parallelism

1. **Total-order event replay:** Event sequence no longer reflects execution order. Must extend event model to record dependencies.
2. **Unambiguous checkpoint state:** Multiple steps may be partially complete simultaneously. Restart logic becomes graph-aware.
3. **Single-writer run state:** Multiple async executors may write events, artifacts, and cost records concurrently. SQLite transactions must ensure atomicity.
4. **Trivial budget accounting:** Budget must be pre-allocated per step and tracked concurrently. No longer a simple cumulative total.

---

## Proposed M8 Implementation Outline (Non-Binding)

### Changes to Schemas

1. **`WorkflowRunEvent` extension:**
   ```
   - eventHash: unchanged (still SHA-256)
   - previousEventHash: now optional; for partial orders, use dependsOnEventHashes: string[]
   - parallelOrder: optional sequence number for serializing concurrent events (wall-clock order)
   ```

2. **`workflow_run_queue` table (new):**
   ```
   runId, stepId, workflowVersionId, stepInputData
   status: 'ready' | 'running' | 'completed' | 'failed' | 'blocked'
   assignedTo: optional worker ID
   attempt: 1..maxAttempts
   idempotencyKey: sha256(runId || stepId || run_seed)
   queuedAt, startedAt, completedAt
   ```

3. **`workflow_run_budget_allocations` table (new):**
   ```
   runId, stepId, allocatedMicrousd, usedMicrousd, status: 'reserved' | 'consumed' | 'exceeded'
   ```

### Changes to Workflow Engine

1. **DAG analysis:** Analyze dependencies upfront; compute ready steps.
2. **Budget pre-allocation:** Sum all steps' `costLimitMicrousd`; fail if > `maxTotalCostMicrousd`.
3. **Parallel dispatch:** When dependencies complete, mark step as ready; dispatch to next available executor.
4. **Event composition:** Collect events from concurrent executors; serialize in ledger with parallelOrder annotation.

### Changes to Application Layer

1. **Run coordinator:** Orchestrate queue, executors, and completion.
2. **Executor pool:** In-process thread or async-task pool. Initial size: CPU count. Configurable.
3. **Failure handling:** On step failure, cancel downstream steps; wait for user retry command.
4. **Approval coordination:** Collect all pending approval requests; present to user; consume approvals atomically.

### Changes to Storage

1. **Queue and budget tables:** Add migrations.
2. **Event ledger:** Extend to include `parallelOrder` and optional `dependsOnEventHashes`.
3. **Transactions:** Ensure all-or-nothing for queue updates + event writes.

### Testing

1. **Determinism:** Same workflow, same input, same seed ⇒ same output and cost (even if parallelism varies).
2. **Isolation:** Running two workflows in parallel ⇒ no cross-contamination of budgets or approvals.
3. **Failure recovery:** Kill executor mid-step; restart run ⇒ step is retried without duplication.
4. **Approval gates:** Multiple parallel approvals ⇒ all gates must be satisfied before downstream steps proceed.

---

## Owner Questions

1. **Event model:** Extend to DAG (dependsOnEventHashes) or keep total-order with causality annotations?
2. **Budget allocation:** Pre-allocate per-step or dynamic reserve-on-dispatch?
3. **Approval gates:** All gates pause, or can independent branches proceed?
4. **Failure semantics:** Cascade-cancel downstream or pause globally?
5. **Distribution scope:** M8 is in-process only, or should M8 reserve room for multi-process in M9?
6. **Rollback/promotion:** How do candidate and canonical promotion interact with parallel runs? Are parallel runs always experimental, or can production runs be parallel?

---

## Threat Model Delta

### New Threats

1. **Race condition in budget tracking:** Parallel cost writes overflow the budget ledger. *Control: Atomic per-step consumption; total budget check upfront.*
2. **Deadlock in approval coordination:** Two approval gates depend on each other. *Control: DAG analysis; reject cycles upfront (already required).*
3. **Executor crash loses step progress:** Worker dies before publishing result. *Control: Idempotency key + deduplication ledger.*
4. **Event serialization conflict:** Multiple executors write events concurrently; ledger is corrupted. *Control: SQLite transactions; single event writer per run (or WAL coordination).*

### Mitigations

- Extend existing SQLite trigger guards to queue and budget tables.
- Add deterministic tests for concurrent writes.
- Implement idempotency key deduplication (see "Exactly-Once" section).
- Document worker timeout and retry policy (owner decision on defaults).

---

## Sequencing and Milestones

1. **M8a:** Decision on event model, budget allocation, and approval gates (owner review).
2. **M8b:** Schema extensions and migrations (documentation + SQL scripts).
3. **M8c:** In-process executor pool and DAG analysis (design + non-binding implementation outline).
4. **M8d:** Testing strategy and threat-model verification (test plan outline).
5. **M9+:** Actual implementation; multi-process support optional.

---

## References

- `packages/workflow-engine/src/index.ts` — Current sequential executor and event types.
- `packages/storage-sqlite/src/index.ts` — Schema and migration structure.
- `packages/providers/src/index.ts` — Budget reservation and plan consumption.
- `ARCHITECTURE.md` (M7) — Current design philosophy.
- `SECURITY.md` (M7) — Invariants and threat model.
- ADR-004 in Weaver Protocol: "Explicit Sequential Runtime and Exact Approvals."

---

**Next steps:** Owner review and decision on the open questions above.
