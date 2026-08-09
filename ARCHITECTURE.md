# Milestone 3 Architecture

```text
Local browser
    -> loopback-only Next.js API
        -> application service
            -> validated domain schemas
            -> SQLite repository
            -> content-addressed artifact store
            -> context inspection / manifest compiler
            -> PromptSpec compiler / provider previews
            -> sequential workflow engine / local mock executor
            -> append-only run trace / artifact checkpoints
            -> export/import boundary
```

Dependency direction is inward. Domain schemas know nothing about Next.js, SQLite, files, or future providers. Storage, context, and export packages implement explicit services. The browser uses the versioned local API and never receives filesystem paths or secrets.

## Workspace packages

- `@pow/domain`: Zod schemas, canonical JSON, hashes, IDs, and immutable data contracts.
- `@pow/storage-sqlite`: Node SQLite repository and content-addressed artifact store.
- `@pow/context-engine`: safe input inspection, injection findings, token estimates, and manifest freezing.
- `@pow/prompt-engine`: canonical PromptSpec, typed variables, provider previews, output validation, diffs, and offline mock execution.
- `@pow/workflow-engine`: canonical workflow contracts, deterministic sequential execution, approval state transitions, limits, event hashes, and local mock step behavior.
- `@pow/export-import`: deterministic human-readable and portable JSON bundles.
- `@pow/application`: use cases and operating-system data-directory composition.
- `@pow/web`: accessible Command Center and local API.

## Persistence

SQLite stores validated domain records through stable Drizzle and `better-sqlite3` adapters. The repository enables foreign keys, WAL, full synchronization, a busy timeout, and an owned migration journal for file-backed databases. Large bytes live in an artifact directory keyed by SHA-256. This boundary permits a later database-driver change without touching domain or UI code.

Context item edits append immutable revisions instead of rewriting evidence. Context packs likewise append ordered, hash-bound versions, so later edits or approval changes cannot alter a historical snapshot the user reviewed.

Prompt templates use the same pattern: every save appends a complete, hash-bound PromptSpec snapshot. Storage records draft/candidate/canonical/archive labels but has no authority to promote a version. Provider renderers are pure previews; future live adapters remain outside the compiler.

Workflow templates also append complete immutable versions. A run binds one exact workflow version and records ordered events, approval decisions, intermediate artifacts, and accounting metadata. The application orchestrates execution, but the engine owns transition validity and policy enforcement. Storage accepts an approval decision only with an explicit already-authorized local authority reference; it cannot invent or grant authority.

The M3 queue is deliberately in-process and sequential. Every completed step is checkpointed before the next step begins. A failed-step restart retains completed checkpoints and requires an explicit user command. The local mock is deterministic evidence for orchestration tests, not a simulation of any hosted model's internal reasoning or output.

`better-sqlite3` is the only dependency permitted to run a native install script. The production Next build keeps it server-only and external. Milestone 1 treats the selected driver as an implementation behind `PowRepository`; it is not exposed as a product contract.

## Content identity

Content hashes use SHA-256 over canonical JSON or exact bytes. Canonical JSON recursively orders object keys, preserves array order, rejects non-finite numbers and unsupported values, and excludes timestamps when a type defines content identity separately.
