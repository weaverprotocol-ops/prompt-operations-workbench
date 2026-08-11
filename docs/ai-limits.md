# AI Limits: What Hosted Models Can and Cannot Do in POW

This document explains what roles AI plays in POW, where decisions are structural vs. where they require human judgment, and why offline mock output is deterministic evidence but not a simulation of hosted model reasoning.

## What POW's AI can do

### Send prompts to hosted models (OpenAI, Anthropic, Google)

When you approve a dispatch, POW sends a rendered prompt to the provider's API. The model generates a response. POW records the output, token counts, cost, and latency.

**Limitations**:

- POW's offline preview is local and deterministic; it does not simulate the model.
- Hosted model behavior may vary due to model updates, temperature settings, or random sampling.
- POW cannot guarantee the model produces the same output if you send the same prompt twice.

### Execute workflows with a model step

A workflow can include an `llm_run` step that sends data through a prompt and gets a model response. Each run binds an exact workflow version, so the step design is frozen.

**Limitations**:

- Non-deterministic: two runs with identical input may produce different outputs (depending on model, temperature, randomness).
- POW does not capture or claim to preserve the model's reasoning. Output text is recorded; internal reasoning is not.
- Latency and token usage may vary.

### Support human evaluation of model output

You manually review outputs and score them against a rubric. POW records your scores and evidence. Your review unlocks promotion eligibility.

**No automation**: Models do not automatically score outputs. Scoring is human-only in POW.

### Propose rule-based prompt improvements

POW generates up to 3 proposals per run. Proposals follow deterministic rules (banned phrases, token budgets, missing sections) and never learn from data.

**Fixed rules**:

1. Flag banned phrases that appear in responses (from validation failure evidence you provide).
2. Suggest token-envelope constraints if responses exceed a specified budget.
3. Suggest adding missing required sections (if a check suite fails).

Rules fire at most once per proposal set and never invent new modules.

**Important**: Proposals are rule-based, not LLM-generated. No model is involved in generation.

## What POW's AI cannot do

### Automatically promote a prompt to production

Promotion is a human decision. POW enforces gates:

- Offline experiments must show no quality regressions.
- At least one manual rubric review must exist.
- All required checks must pass.
- Weakening changes must be explicitly acknowledged.

No model can bypass these gates. No model can propose that a prompt should be production-ready.

### Modify approval authority or consent

A prompt promotion requires an explicit, human-reviewed approval hash. That hash binds the exact plan at the time of review. If the prompt, context, or experiment changes, the approval becomes stale and must be re-reviewed.

Models cannot issue approvals, consume approvals, or modify consent records.

### Execute external actions

POW does not enable models to:

- Send emails or messages
- Modify files on your computer
- Execute shell commands
- Browse the web
- Make API calls to third-party services
- Delete or modify data

These capabilities are intentionally disabled.

### Change policy or configuration

Models cannot:

- Edit prompt constraints or quality lists
- Modify workflow steps or approval gates
- Change provider allowlists or pricing
- Alter retention or deletion policies

Configuration is human-only.

### Claim certainty about output quality

Models cannot assign quality scores. Rubric scoring is manual. Deterministic checks are binary (pass/fail), not subjective scores.

POW never displays "AI confidence" or "model-assigned quality." Evidence comes from:

- Deterministic checks (binary)
- Manual rubric scores (human-assigned)
- Cost and latency metrics (observed, not estimated)

## Offline mock: What it is and is not

### What it does

The offline mock locally simulates a workflow run without network access. It:

- Renders prompts correctly (substitutes variables, respects instruction/data separation)
- Validates output contracts (required JSON fields, text length limits)
- Runs deterministic checks (pattern matching, rule validation)
- Records token estimates and latencies
- Produces a placeholder output (not a real model response)

**Deterministic**: Same input always produces the same mock output in the same environment.

### Why offline mock is evidence

The offline mock proves:

- Instructions can be rendered without errors
- Variables are substituted correctly
- Output validation rules are satisfiable (at least one valid output exists)
- Deterministic checks have a pass/fail outcome
- Step contracts (input/output) are valid
- Workflow dependencies and orderings are correct

This is genuine, actionable evidence. You can trust it to show whether a workflow is structurally sound.

### Why offline mock is NOT a simulation of hosted models

The offline mock **does not**:

- Simulate a hosted model's reasoning
- Predict a real model's output
- Provide evidence about output quality
- Approximate model behavior under temperature changes
- Show what a specific model version will produce

The mock output is deterministic by design (hash-derived placeholder). Real models are non-deterministic. The mock and a real model may produce completely different text for the same prompt.

**Do not use mock output to claim quality**.

You can use offline experiments with mock output to prove structural validity (checks pass, contracts are valid, no errors). You cannot use mock output as evidence that quality will be good.

### Offline experiments with mock output

When you run an offline experiment on a proposal:

1. Each validation dataset case is compiled through the prompt.
2. The compiled text is run through the offline mock.
3. Mock output is scored against deterministic checks.
4. Results are recorded as an experiment aggregate.

**What this proves**:

- Structure is valid (no syntax errors, required fields present in JSON, etc.)
- Deterministic checks pass or fail consistently
- Compilation and rendering work correctly

**What this does NOT prove**:

- The output is useful or accurate
- A hosted model would produce similar output
- Quality metrics (accuracy, completeness, usefulness) are good

**Rubric review is required to unlock promotion eligibility**. You must manually score at least one experiment target against a rubric. That manual review provides the quality evidence the offline mock cannot.

## Human-required decisions

POW requires human judgment for:

### Rubric scoring

You decide: "How well does this output meet our criteria?" 1–5 stars per metric. No model can auto-score.

### Proposal acceptance/rejection

You decide: "Is this suggested improvement worth testing?" Models propose; humans dispose.

### Promotion approval

You decide: "Does this candidate deserve to be production?" Eligibility gates (experiments, rubric reviews) are necessary but not sufficient. You make the final call.

### Rollback decision

You decide: "Was promoting that version a mistake?" Models never suggest rollback. You assess and approve it explicitly.

### Context and redaction

You decide: "What data should leave the machine?" POW shows you exactly what will be sent and requires explicit approval. No model redacts for you.

### Evaluation evidence

You write evidence justifying your scores. POW records your notes and rationale. This explains your decisions to future reviewers.

## Statefulness: No memory between runs

POW does not maintain model state or conversation history. Each dispatch is fresh:

- Workflow runs are independent (no shared context across runs unless you explicitly pass it via variables).
- Proposals do not learn from prior decisions (rules are static).
- Experiments do not influence future experiments (each run compiles from the base prompt).
- Provider dispatch does not carry conversation state (each message is a fresh request).

This is intentional. It ensures every action is traceable and repeatable.

## Deterministic vs. non-deterministic

### Deterministic in POW

- Offline mock output
- Deterministic check suites (pattern matching, structure validation)
- Content hashing (SHA-256)
- Eligibility computation (rule-based)
- Proposal generation (rule-based)
- Workflow step ordering (sequential, no branching)

These produce the same result every time you run them.

### Non-deterministic in POW

- Hosted model output (even with temperature=0, models may vary)
- Manual rubric scores (your judgment may change based on mood, context, new evidence)
- Provider latency and token usage (depends on provider load, model version)
- Casting decisions by humans (approval authority is human judgment)

These may differ between runs. That's normal and expected.

## Claims NOT made by POW

POW does **not** claim:

- Hosted model output is deterministically replayable (it's not)
- Model reasoning can be captured or inspected (it can't)
- Offline mock output predicts real model behavior (it doesn't)
- Rubric scores are objective or unbiased (they're human judgments)
- Proposals are optimal or exhaustive (they're rule-based, heuristic)
- Deterministic checks measure quality (they measure structure and policy compliance)
- Promotion decisions are auditable in the sense of having a cryptographic proof (they're auditable by reviewing the records, not via math)
- Data is encrypted in transit or at rest (POW does not claim encryption; relies on OS security)

Honesty about limits is a core design principle.

## When to trust POW's evidence

**Trust**:

- Deterministic checks (pass/fail on structure and rules)
- Run timelines and event history (immutable records)
- Manual rubric scores and supporting evidence (human judgment with reasoning)
- Cost and latency measurements (observed from provider)
- Workflow and prompt versioning (exact reproducibility of design)
- Context manifests (exactly what was included and versioned)
- Promotion ledger (audit trail of what was canonical when)
- Proposal diffs and classifications (schema-driven, deterministic)

**Don't trust**:

- Mock output as quality evidence (deterministic ≠ accurate)
- Automatic promotion or decisions (humans required)
- Provider behavior after model updates (models change)
- Archived backups as the source of truth (current database is authoritative)
- Deletion as cryptographically erasure (use OS secure-delete)

## Roles and boundaries

| Actor | Can | Cannot |
|---|---|---|
| **You** (user) | Review outputs, write prompts, create workflows, score rubrics, approve promotions, manage context | Change policy without saving a new version, bypass approval gates, auto-score rubrics |
| **Offline mock** | Validate structure, run deterministic checks, simulate rendering | Predict model output, estimate quality, substitute for rubric scoring |
| **Hosted model** | Generate text responses, answer questions, follow instructions | Self-score, grant approvals, decide whether to promote, know about other prompts in the system |
| **POW (system)** | Record decisions, enforce approval gates, compute eligibility, version everything, hash content | Auto-promote, judge output quality, claim encryption, guarantee forensic un-recoverability |

The boundary is clear: **humans make decisions; systems record them and enforce consistency**.
