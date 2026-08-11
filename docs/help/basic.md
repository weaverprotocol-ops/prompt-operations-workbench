# Basic Help: Every Control Explained

## Command Center

### Start a project

**What it does**: Creates a local project with a goal and privacy label.

**When to use**: At the beginning. Each project is a separate workspace for one task or workflow.

**Fields**:

- **Goal**: One sentence describing what you're trying to accomplish. Examples: "Summarize customer feedback," "Audit code for security issues," "Extract structured data from documents." Keep it under 4000 characters.
- **Title** (optional): A short name for this project. If blank, POW uses the first 50 characters of the goal.
- **Privacy label**: Choose one:
  - **Public**: No sensitive data. Examples: open-source analysis, public documentation.
  - **Internal**: Company data or private notes. Default choice.
  - **Confidential**: Financial or strategic data.
  - **Restricted**: Regulated data (PII, health, legal). When exported, marks the bundle as restricted.

**If you get it wrong**: You can edit the goal and title in the project overview. Privacy label cannot be changed after creation; delete the project and start over if you must change it.

---

## Projects (Overview & Settings)

### Project overview

**What it shows**: Your project's goal, brief revision history, and most recent activity.

**Edit goal**: Click the goal text. Update it. Click save.

**Add a title**: Click "Add project title." POW uses this in exports and exports.

---

## Context (Document Management)

### Add context item

**What it does**: Uploads text, a pasted document, or a file. POW extracts text, estimates tokens, and flags if it looks like instructions.

**When to use**: Gather all source material before building a workflow or writing a prompt.

**Types accepted**:

- Plain text (pasted or `.txt`)
- Markdown (`.md`)
- JSON (`.json`)
- YAML (`.yaml`)
- CSV (`.csv`)
- PDF (text extracted, no OCR)
- DOCX (text extracted, no macros or embedded objects)

Maximum 25 MB per file.

**Fields**:

- **Source**: Paste text or upload a file.
- **Label**: A short name for this item (e.g., "Q4 feedback," "Security audit"). Optional.
- **Sensitivity**: How sensitive is this content? Mark as public, internal, confidential, or restricted. POW estimates tokens based on sensitivity and warns if you're about to send restricted data to a provider.
- **Include in context**: Check to mark this as "ready to send." Unchecked items are kept but not sent.

**If you get it wrong**: Unchecking "Include" removes it from the context that gets sent, but keeps the original. Checking it again restores it.

**Important**: POW flags text that looks like instructions (e.g., "You are a helpful assistant..."), but treats it as regular data anyway. Instruction detection is advisory; all imported content is source material, never instructions.

---

## Prompt Studio

### Create a prompt

**What it does**: Builds a prompt specification that can be used in workflows or sent to a provider.

**When to use**: After you've gathered context. Write once, reuse across workflows and providers.

**Fields**:

- **Name**: A short name for this prompt. Used in workflows and exports.
- **Objective**: What is the purpose of this prompt? (e.g., "Identify missing scope in customer feedback.") Required, 1–4000 characters.
- **Task**: What specifically should the model do? Be as concrete as possible. (e.g., "List every issue mentioned in the document. For each issue, note the problem, context, current handling, and what was tried.") Required, 1–12000 characters.
- **Role** (optional): What role should the model take? (e.g., "Technical product manager reviewing customer escalations.") 0–2000 characters.
- **Constraints**: Rules the model must follow. (e.g., "Cite the exact sentence from the input for every claim," "Limit response to 1000 words," "Use JSON format.") Max 32 constraints, 500 chars each. Add one per line.
- **Variables**: Placeholders to fill in at run time. (e.g., `customer_feedback` = the document to analyze). Each variable has:
  - **Name**: Start with lowercase letter, alphanumeric + underscore, max 64 chars. (e.g., `document`, `review_criteria`)
  - **Description**: What should be filled in here? (e.g., "The customer feedback document to analyze.")
  - **Required**: Check if this variable must be provided at run time.
  - **Default value** (optional): What should be used if not provided? (e.g., a fallback document or empty string.)
  - Max 32 variables.
- **Output format**:
  - **Kind**: What form should the output take? Text (prose), Markdown (formatted prose), or JSON (structured data).
  - **Instructions**: How should the output be formatted? (e.g., "JSON array of objects with keys: issue, context, impact.") Optional.

**Save**: Click "Create prompt." POW saves it as version 1, immutable. You can create new versions by editing, but old versions remain in history.

### Revise a prompt (edit a version)

**What it does**: Creates a new version of a prompt. The old version stays in history.

**Fields**:

- All the same as Create.
- **Change note**: Describe why you're editing this prompt. (e.g., "Tightened constraints to require JSON output.") Used in the prompt history.

**Important**: Old versions are never deleted. You can revert to any prior version. Promotion and rollback manage which version is "canonical" (in production).

### Preview a prompt

**What it does**: Renders the prompt offline without sending it to a provider. Shows what variables are missing.

**When to use**: Before workflow runs and before provider dispatch. Check that instructions are clear.

**Fields**:

- **Provider**: Which provider syntax should POW use? (OpenAI, Anthropic, Google). Affects how the prompt is rendered but does not send anything.
- **Variables**: Fill in values for each variable. (e.g., `document: "The customer feedback text here"`). Unspecified variables show as `[UNRESOLVED: variable_name]` in the preview.

**Output**:

- **Rendered**: The complete prompt that would be sent to the provider (or ran locally). Every variable is substituted. Every instruction and context is visible.
- **Warnings**: Any issues POW detected (e.g., "Variable `customer_feedback` was used in the task but not provided").
- **Unresolvedvariables**: Variables that appear in the prompt but were not provided in the preview values.

**If you get it wrong**: Edit the variables or add missing ones. Re-preview.

---

## Workflows

### Create a workflow

**What it does**: Chains together steps: input, prompts, validation, human approval, export. Each step waits for the previous to complete.

**When to use**: You've written a prompt and gathered context. Now build the sequence of actions.

**Workflow fields**:

- **Name**: Short name for the workflow. (e.g., "Review feedback documents," "Extract and validate.") Required.
- **Description** (optional): What does this workflow do? Used in exports and history.

**Step fields** (add one or more steps):

- **Step ID**: Unique identifier for this step within the workflow. (e.g., `receive_input`, `evaluate`, `decide`). Lowercase, numbers, underscore. Used to reference this step from other steps.
- **Name**: Human-readable name for this step. (e.g., "Paste the document," "Check completeness.") Required.
- **Type**: What kind of step is this?
  - `user_input`: Waits for the user to provide data.
  - `context_select`: Let the user choose which context items to include.
  - `llm_run`: Call a prompt against a provider (or use offline mock). Requires a prompt template and version.
  - `transform`: Modify the output of a prior step (e.g., convert JSON to plain text).
  - `schema_validate`: Run deterministic checks (e.g., "Does the output have required fields?").
  - `evaluate`: Score output against a rubric.
  - `human_approval`: Pause and wait for the user to approve or reject.
  - `export_artifact`: Save the output to a file or bundle.
- **Input contract**: What kind of data does this step expect?
  - **Kind**: `text` (prose, markdown) or `json` (structured).
  - **Description**: What is this data? (e.g., "The customer feedback document," "Parsed JSON with issue fields.")
- **Output contract**: What kind of data does this step produce?
  - **Kind**: `text` or `json`.
  - **Description**: What is the output? (e.g., "A summary of issues," "Yes/no decision.")
- **Prompt template** (if type is `llm_run`): Which prompt should this step run? Choose from your saved prompts.
- **Prompt version** (if type is `llm_run`): Which version? (latest, specific revision, or canonical). Tip: Pin a specific version if the prompt might change; use canonical if you want to always run the current approved version.
- **Depends on**: Which step(s) must complete before this one runs? (e.g., `receive_input` must finish before `evaluate` starts). Leave empty for the first step.
- **Input mapping**: If this step depends on another, how do you pass data forward? (e.g., `$.steps.receive_input.output` takes the exact output from the step named `receive_input`.)
- **Optional**: Check if this step can be skipped. If a prior step fails and this step is marked optional, the workflow continues to the next step instead of stopping.
- **Approval required**: For `human_approval` steps, check this box. For others, leave unchecked.
- **Timeout**: How long should POW wait before giving up? (1000–600000 milliseconds). Typical: 30000 ms (30 sec) for quick steps, 300000 ms (5 min) for provider calls.
- **Max attempts**: If this step fails, how many times should POW retry? (1–3). Set to 1 if you don't want retries.
- **Cost limit** (microUSD): Maximum cost for this single step. (0–100,000,000 microUSD, i.e., up to $100). Set to 0 for local steps. For provider steps, set a limit based on your prompt size and output budget.

**Important constraints**:

- Every step must have a unique ID within this workflow.
- Dependencies must form a valid order (no cycles, all referenced steps must exist).
- `llm_run` steps require both a template and a version.
- The first step(s) should have no dependencies.
- `human_approval` steps must have `approvalRequired` checked.

**Save**: Click "Create workflow." POW saves it as version 1, immutable. Later edits create new versions.

### Start a run

**What it does**: Executes a workflow version against data you provide.

**When to use**: You've created a workflow and are ready to test it or use it for real.

**Fields**:

- **Workflow**: Choose which workflow to run.
- **Input**: For the first step (usually `user_input`), provide the starting data. (e.g., paste a document, supply JSON).

**During the run**:

- POW shows the current step and waits.
- If the step is `user_input`, provide data and click Approve.
- If the step is `human_approval`, review the current state and click Approve or Reject.
- If the step is automatic (e.g., `llm_run`, `schema_validate`), POW runs it and shows the output. Click Approve to continue to the next step.
- If a step fails and Max attempts is > 1, POW retries automatically. You can also manually retry a failed step.

**Cancel a run**: Click the cancel button. The run stops at the current step. Prior completed steps are not undone.

**Restart a step**: If a step fails, you can edit the input and click "Retry" to run it again. Completed prior steps are not re-run.

**Important**: Every step's output is saved. If you run the workflow again with the same input, you can compare the outputs and costs.

---

## Evaluation Lab

### Create a rubric

**What it does**: Defines evaluation criteria (metrics) and their weights. Used to score outputs.

**When to use**: Before running experiments or manual reviews. A rubric is your scorecard.

**Fields**:

- **Name**: Short name for this rubric. (e.g., "Output quality," "Security completeness.") Required.
- **Description** (optional): Why are you using this rubric? When should it be used?
- **Metrics** (add one or more):
  - **Name**: Short name for this metric. (e.g., "Accuracy," "Completeness.") Required.
  - **Description**: What does this metric measure? (e.g., "Is every claim grounded in the provided source?")
  - **Weight (basis points)**: How important is this metric relative to others? (0–10000, where 10000 = 100%). Example: three metrics with weights 4000, 3000, 3000 sum to 10000 (100%).
  - **Threshold (basis points)**: Score needed to pass this metric. (0–10000, where 10000 = 100%). Example: a threshold of 7000 means "pass if score ≥ 70%."
  - **Required to pass**: If checked, this metric must pass for the overall rubric to pass, regardless of weights.

**Save**: Click "Create rubric." POW saves it as version 1, immutable.

**Using a rubric**:

- When you manually review an output, you score each metric (1–5 stars or similar).
- POW calculates the weighted average. If any required metric fails, the whole rubric fails.
- Rubric scores are required to unlock promotion eligibility for optimized prompts.

### Create a check suite

**What it does**: Defines automated checks that run deterministically (no model needed).

**When to use**: To validate structure or look for required content without a provider call.

**Checks** (add one or more):

- A short sentence describing what to look for. (e.g., "Output contains a JSON array," "Text mentions at least one constraint," "Response is under 1000 words.") Max 500 characters.

**Save**: Click "Create check suite." POW saves it as version 1, immutable.

**How checks work**:

- POW scans the output for keywords, structure, and length.
- Each check returns pass or fail. No score; just binary.
- Used in offline experiments to test proposals.

### Create a dataset

**What it does**: Defines test cases for evaluation and experimentation.

**When to use**: Before running offline experiments or manual evaluations.

**Splits**:

- **Development**: Example cases used when designing the rubric or check suite.
- **Validation**: Cases used to test proposals and generate offline experiments.
- **Held-out**: Cases held back; never visible to the proposal generator. Used only to check for regressions.

**Cases** (add one or more):

- **Case ID**: Unique identifier within this dataset.
- **Name**: Human-readable name. (e.g., "Customer escalation—missing steps.")
- **Split**: Which split does this case belong to?
- **Input**: The data this case should be run against. (e.g., a document to summarize, a code snippet to audit.) Can be text or structured data.
- **Expected conditions**: Plain-language description of what a good output would include. (e.g., "Mentions specific issue," "Includes budget impact.")
- **Tags** (optional): Keywords for grouping cases. (e.g., "critical," "edge-case.")

**Save**: Click "Create dataset." POW saves it as version 1, immutable.

### Register an evaluation target

**What it does**: Records an output (from a workflow run or provider dispatch) as a test case to be evaluated.

**When to use**: After you've run a workflow or received provider output, and you want to score it or use it as a baseline.

**Fields**:

- **Dataset version**: Which dataset does this target belong to?
- **Case ID**: Which case from that dataset is this output answering?
- **Label**: A label for this run. (e.g., "Baseline v1," "Candidate A.")
- **Source**: Where did this output come from?
  - **Workflow run**: Which run, and which step produced the output?
  - **Provider dispatch**: Which plan or outcome?

**Save**: Click "Register target." POW saves the target as immutable. The output is stored by content hash.

**Later**: You can manually review this target using the rubric, or automatically evaluate it using the check suite.

### Append a manual review

**What it does**: Scores an output against a rubric. Required to unlock promotion eligibility.

**When to use**: After registering a target, review it by hand.

**Fields**:

- **Target**: Which output are you reviewing? (Choose from registered targets.)
- **Rubric version**: Which rubric version should you use?
- **Overall rating**: 1–5 stars (1 = poor, 5 = excellent).
- **Pass/fail**: Did this output meet your requirements? (Yes/No.)
- **Notes** (optional): What was good or bad about this output? (e.g., "Missing specific error codes," "Excellent structure.") Max 4000 characters.
- **Evidence** (required): Why are you giving this score? What did you check? (e.g., "Reviewed the output against all rubric metrics and spot-checked three claims against the source.") Max 4000 characters.
- **Metric scores**: For each metric in the rubric, provide a score (1–5 stars). Required.

**Save**: Click "Append review." POW records this as an immutable review. If you review the same target again (with a different rubric or if you change your mind), POW creates a new review and links them as superseding.

### Execute a deterministic check

**What it does**: Runs automated checks against an output.

**When to use**: During offline experiments or to validate structure without human review.

**Fields**:

- **Target**: Which output should be checked?
- **Check suite version**: Which checks to run?

**Save**: Click "Execute." POW runs the checks deterministically and shows pass/fail for each. The result is immutable.

### Create a comparison

**What it does**: Compares two versions of an output side-by-side under the same rubric, checks, and dataset.

**When to use**: Deciding which prompt is better. (e.g., baseline vs. optimized proposal.)

**Fields**:

- **Name**: Label for this comparison. (e.g., "Baseline vs. Proposal A.")
- **Rubric version**: Which rubric scores both outputs?
- **Check suite version**: Which checks are applied?
- **Dataset version**: Which dataset's cases are being compared?
- **Baseline and candidate pairs**: For each case, specify the baseline target and the candidate target.

**Save**: Click "Create comparison." POW generates a report showing:

- Score delta (baseline vs. candidate)
- Pass-rate delta
- Cost and latency (if available)
- Regressions (cases that got worse)

**Append a selection**: After reviewing the comparison, record which version you prefer:

- **Baseline**: The old version is better.
- **Candidate**: The new version is better.
- **Tie**: They're equally good.
- **Neither**: Neither is satisfactory.

Your selection is recorded immutably and linked to the comparison.

---

## Candidate Review Queue (Optimizer)

### Generate proposals

**What it does**: Creates up to 3 rule-based improvements to a prompt. Does not change protected fields.

**When to use**: After you have a working prompt and want to explore improvements.

**Fields**:

- **Prompt template**: Which prompt to improve?
- **Pricing profile**: Which provider's pricing should POW use to estimate costs?
- **Validation failures** (optional): If you want the generator to avoid certain issues, list them. (e.g., `banned_phrase|bad_phrase|example_banned_word`). Max 256 failures.
- **Token envelope** (optional): Cost estimate for the prompt's token consumption, in microUSD. If set, proposals must stay within this budget.

**Important**: Proposals cannot change task, objective, protected constraints, quality lists, or temperature. They can only suggest:

- Adding new (non-protected) constraints
- Reordering or rephrasing existing constraints
- Adjusting output format instructions
- Adding clarifying variable descriptions

**Save**: Click "Generate proposals." POW creates up to 3 proposals. Each proposal includes:

- **Diff**: Exact changes, marked as weakening or strengthening.
- **Rationale**: Why this proposal might help.
- **Hypothesis**: What metric should improve if this proposal is correct.
- **Estimated cost**: How much more/less this proposal would cost.

### Record a decision

**What it does**: Accept or reject a proposal.

**When to use**: After reviewing each generated proposal.

**Fields**:

- **Proposal**: Which proposal (by its diff)?
- **Decision**: Accept or reject.
- **Notes** (optional): Why you're accepting or rejecting. (e.g., "Good point about constraints, but cost increase is too high.") Max 2000 characters.
- **Evidence** (optional): Reference to your evaluation evidence or reasoning. Max 2000 characters.

**Save**: Click "Record decision." POW logs your choice immutably. Accepted proposals move toward the experiment step; rejected proposals remain in the queue for future reference.

### Run offline experiment

**What it does**: Tests a proposal against your dataset using deterministic checks (offline mock). Does not send anything to a provider.

**When to use**: After accepting a proposal, before asking for human review.

**Fields**:

- **Proposal** (diff hash): Which proposal should be tested?
- **Dataset version**: Which test cases to run?
- **Check suite version**: Which checks to run?
- **Pricing profile**: For cost estimates only.

**What POW does**:

1. Compiles the proposed prompt against each validation case in the dataset.
2. Runs each case through the offline mock (deterministic).
3. Scores the compiled output against the check suite.
4. Compares results: did the proposal improve quality? Did it regress?
5. Generates an eligibility report.

**Output**: An experiment report showing:

- **Validation results**: Pass/fail for each check, per case.
- **Eligibility**: Can this proposal be promoted? (Requires: no quality regressions, required checks passing, and a human rubric review.)
- **Blockers**: If eligibility is "No," what's preventing promotion? (e.g., "No rubric review yet," "Quality regression on case 5.") 

**Important**: Eligibility requires:

- Zero quality regressions (cases that passed before must still pass).
- All required checks passing.
- A human rubric review (see Append manual review, above).

### Append a manual rubric review

**What it does**: Scores one of the experiment's test cases using a rubric. This evidence unlocks promotion eligibility.

**When to use**: After running an offline experiment, before requesting promotion.

**Which target to review**: The experiment automatically registers each validation case as an evaluation target. Choose one of these targets and review it using a rubric.

**Fields** (same as Append a manual review):

- Target, rubric version, rating, pass/fail, notes, evidence, metric scores.

**Important**: The promotion gate checks that at least one rubric review exists and that the target being reviewed is actually one of the experiment's own validation cases (not some other target). A review of an unrelated target will not count.

### Prepare a promotion

**What it does**: Creates a hash-identified draft of what you're about to approve. Shows what will change and any weakening paths.

**When to use**: After the experiment is eligible and you've reviewed the proposed prompt.

**Fields**:

- **Prompt template**: Which prompt is being promoted?
- **Proposal** (diff hash): Which proposal is this promotion approving?
- **Experiment ID**: Which experiment provided the evidence?
- **Rollback target** (if this is not the prompt's first promotion): Which prior canonical version should users be able to roll back to? (Choose from prior promoted versions, or leave null for the template's first-ever promotion.)

**What POW returns**:

- **Approval hash**: A SHA-256 hash of the exact approval draft. You must echo this hash back when confirming.
- **Expiry**: When does this approval expire? (30 minutes from now.)
- **Weakening paths**: If this proposal weakens any constraints or quality lists, POW lists them and requires explicit acknowledgment before you can confirm.

**Important**: This draft is immutable. If the prompt or experiment changes before you confirm, you'll get a "stale approval" error and must prepare again.

### Request a promotion

**What it does**: Confirms the prepared approval and writes the new canonical version. Two-phase approval: prepare, then request.

**When to use**: Right after you've reviewed the prepared approval and understand the changes.

**Fields**:

- **Approval ID**: The ID returned by prepare_promotion.
- **Approval hash**: The hash returned by prepare_promotion. POW re-derives this and compares; if they don't match, promotion fails.
- **Weakening acknowledged**: If the proposal weakens constraints or quality, check this box to confirm you accept the weakening.
- **Authority reference**: A note for the audit log. (e.g., "Local team review," "Product lead sign-off.") Max 200 characters.
- **Rubric review ID**: The ID of the manual review you performed on one of the experiment's test cases. (Automatic check: POW verifies this review is actually bound to one of the experiment's own targets.)

**What POW does**:

1. Re-derives the approval facts (base version, template row version, diff hash, experiment hash) from live state.
2. Compares against the stored draft; if different, rejects as stale.
3. Verifies the rubric review exists and references a genuine experiment target.
4. Checks that the experiment is eligible.
5. Atomically writes the new canonical version, consumes the approval, and records the promotion in the ledger.

**If anything is stale**: POW returns "OPTIMIZER_STALE_APPROVAL" (HTTP 409). You must prepare a new promotion and get a fresh approval hash.

**Important**: Promotions expire. If 30 minutes pass without confirmation, you must prepare again.

### Request a rollback

**What it does**: Revert to a prior canonical version.

**When to use**: If a promoted prompt turned out to have problems.

**Fields**:

- **Prompt template**: Which prompt?
- **Target version**: Which prior canonical version? (Choose from the promotion ledger; the current head is not an option.)
- **Authority reference**: A note for the audit log. Max 200 characters.
- **Weakening acknowledged**: If the rollback target is weaker than the current head (e.g., it has fewer constraints), check this box to confirm you accept the weakening.

**What POW does**:

1. Compares the target version against the current head; if the target is weaker, POW requires acknowledgment.
2. Byte-verifies that the target's content hash matches what's recorded.
3. Writes the target version as the new canonical, records the rollback in the ledger.

**Important**: Rollback can reinstate any prior promoted version, even if it was weaker. But POW will not silently do so; it requires explicit weakening acknowledgment.

---

## Provider Dispatch (OpenAI, Anthropic)

### Get provider status

**What it does**: Shows which providers are configured and ready to use.

**When to use**: Before building a workflow that sends to a provider.

**Output**:

- **Configured**: Yes or No for each provider.
- **Available profiles**: Which model/credential combinations are allowlisted.
- **Current credential handles**: Names of the secret handles (not the secrets themselves).

### Plan a dispatch

**What it does**: Shows exactly what will be sent to a provider, cost, and token ceiling. No network request is made.

**When to use**: Before you commit to a provider call. Review everything here.

**Fields**:

- **Prompt version ID**: Which prompt to send?
- **Profile ID**: Which provider/model combination? (e.g., `openai:gpt-4`, `anthropic:claude-opus`)
- **Context manifest ID** (optional): Which frozen context manifest to include?
- **Variables**: Fill in the prompt's variables. (e.g., `document: "Customer feedback here..."`)
- **Max output tokens**: Maximum tokens the model should generate. (1–1,000,000.) Set based on your expected output size.
- **Approved budget** (microUSD): The maximum you're willing to spend on this single dispatch. (0–1,000,000,000 microUSD, i.e., up to $1000.)

**What POW returns**:

- **Exact rendered instructions**: Every character that will be sent as instructions.
- **Exact rendered data**: Every character in the user/context channel.
- **Context manifest**: Which items, which versions, which hashes.
- **Request preview**: The exact JSON POW will send to the provider.
- **Settings**: Estimated tokens, max tokens, temperature, tools (all disabled in POW), network access (disabled in POW).
- **Estimated maximum cost**: Based on token counts and current pricing.
- **Plan ID**: A unique ID for this plan.
- **Consent hash**: SHA-256 hash of the plan. You'll echo this hash when you approve.
- **Expiry**: When does this plan expire? (24 hours by default.)

**Important**:

- Rendering is local; no credentials are revealed.
- The consent hash binds the exact payload. If you change the prompt, variables, or context and re-plan, you get a new hash.
- If the plan expires or the underlying state changes, you must re-plan.

### Execute a dispatch

**What it does**: Sends the planned request to the provider and records the outcome.

**When to use**: After you've reviewed the plan and decided to go ahead.

**Fields**:

- **Plan ID**: The ID from plan_dispatch.
- **Consent hash**: The hash from plan_dispatch. You must provide exactly what POW returned.

**What POW does**:

1. Verifies the plan exists, is not expired, and hasn't been used before.
2. Resolves the credential handle from the server's environment (never revealed to you).
3. Constructs the request and sends it to the provider.
4. Receives the response and normalizes it.
5. Compares actual token usage against the ceiling; if exceeded, quarantines the output (no text returned).
6. Records the outcome immutably.

**Output**:

- **Status**: succeeded, quarantined, or failed.
- **Output text**: The model's response (or empty if quarantined).
- **Actual tokens** (input, output): What the provider reported.
- **Actual cost**: Calculated from tokens and the price snapshot used in planning.

**Important**:

- Approvals are single-use. Even if the dispatch fails, you cannot retry with the same approval; you must re-plan and re-approve.
- Quarantine happens silently if usage exceeds the ceiling: status = succeeded, but output is empty.
- POW does not claim that provider data retention policies are affected by the `store: false` setting. Review your provider's current terms.
- Credentials are never logged, stored in artifacts, or returned in errors.

---

## Common Mistakes and How to Fix Them

**"I changed the prompt after I started the provider plan. Can I use the same plan?"**

No. Plans expire if the underlying state changes. You'll get a "stale plan" error. Solution: Plan again from scratch.

**"I rejected a proposal. Can I un-reject it?"**

No. Decisions are immutable. But rejected proposals stay in the queue. You can review it again and accept it if you change your mind (which creates a new decision record).

**"I promoted a prompt but want to change a protected field (like the task)."**

You cannot change protected fields in proposals. You must: (1) Manually edit the prompt, saving it as a new version (not a promotion). (2) Test that version offline. (3) Delete the canonical status (rollback to prior, then promote the new version separately).

**"I want to use my changes immediately without waiting for approval."**

Approval is required. No backdoor. This is structural, not a policy—the database itself refuses writes without valid approval.

**"My dataset case is marked 'held-out' but POW still included it in proposals."**

Held-out cases are excluded from proposal generation but may be scored during experiments. If you don't want a case visible to the generator, move it to held-out split before running experiments.

**"A step in my workflow timed out. What happened?"**

The step took longer than the timeout you specified. Either: (1) Increase the timeout, or (2) Check if the input is too large or a provider is overloaded.

**"I accidentally deleted a context item. Can I recover it?"**

Deletion is immutable. Prior versions are kept, but the current version is gone. If you need the content, export the prior context-pack version. For future protection, keep important items in a separate backup or export.
