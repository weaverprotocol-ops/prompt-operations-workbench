# Prompt Operations Workbench

Prompt Operations Workbench (POW) is a local-first control plane for turning an unclear goal into an explicit, reusable AI workflow. Through Milestone 3 it provides the offline foundation, Prompt Studio, a sequential Workflow Builder, and a Run Lab with durable traces, explicit approval gates, and content-addressed artifacts.

POW is not a chat wrapper. Milestone 3 executes deterministic local mock workflows only; it does not call a model provider or perform external actions.

## Requirements

- Node.js 24.14 or newer in the 24.x line
- pnpm 11.16.x
- Windows, macOS, or Linux

## Local development

```powershell
pnpm install
pnpm check
pnpm dev
```

The development server binds to `127.0.0.1`. Open `http://127.0.0.1:3210`.

By default POW stores data in the operating system's application-data directory. Set `POW_DATA_DIR` to an isolated directory for development or testing.

## Milestone 3 boundaries

Available:

- create and list local projects;
- preserve append-only project brief revisions;
- create, list, revise, and explicitly delete local context items;
- preserve immutable, ordered context-pack versions with per-item approval state;
- inspect supported context inputs and flag suspicious instruction-like content;
- freeze an exact, content-addressed context manifest;
- store artifacts by SHA-256;
- create deterministic Markdown, YAML, JSON, and portable bundle exports;
- create and validate portable JSON bundles;
- engineer strict provider-independent PromptSpecs from a simple authoring form;
- preserve separate task, authority, evidence, failure, model/cost, tool, context, variable, and output controls;
- preview OpenAI/Codex, Claude, and Gemini request shapes without making a provider call;
- validate text and recursive JSON output contracts;
- preserve immutable prompt history with structured diffs and stale-edit protection;
- execute deterministic offline mock fixtures for tests;
- create immutable, versioned sequential workflows with explicit step contracts;
- model input, context-selection, model, transform, validation, evaluation, approval, and export steps;
- run approved workflow versions against a deterministic local mock executor;
- pause at human approval gates and require a recorded local-user decision to continue;
- cancel runs and restart failed steps without silently repeating completed steps;
- persist append-only run events, intermediate outputs, token/cost/latency metadata, decisions, and hashed artifacts;
- inspect a run timeline and its outputs in the Run Lab;
- run unit/integration tests without network or provider credentials.

Postponed:

- provider credentials and live model calls;
- real provider latency, token, and cost measurements;
- evaluations and optimization;
- cloud sync, accounts, teams, telemetry, and external-action tools.

See [ARCHITECTURE.md](ARCHITECTURE.md) and [SECURITY.md](SECURITY.md).
