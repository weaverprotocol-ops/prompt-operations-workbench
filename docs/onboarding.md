# Onboarding: Your First POW Project

Welcome to Prompt Operations Workbench. This guide walks you through your first useful project without any setup or provider configuration. Everything runs locally.

## Before you start

POW runs as a local web app on your machine. You need:

- Node.js 24.14 or newer
- pnpm 11.16.x

## Installation and launch

```bash
pnpm install
pnpm dev
```

Open `http://127.0.0.1:3210` in your browser.

## Your first workflow: evaluate a document

Let's build a workflow that reads a document and decides if it's complete. No provider keys needed.

### Step 1: Start a project (2 minutes)

The landing page shows "What are you trying to get done?"

Type one sentence:

```
Review customer feedback documents to identify missing scope statements.
```

Click "Start a project." POW asks for a privacy label.

Choose **Internal** (your data stays local and is not shared).

POW creates a project and shows the overview. You now have a workspace.

### Step 2: Add source material (5 minutes)

Click **Context** in the sidebar.

Click **Add context item**. Paste or upload a document. Here's an example:

```
Customer Feedback - Q4 2026

Issue: The mobile app crashes when exporting large datasets.
Context: Users with 10K+ rows experience this. Export feature is critical.
Current handling: We log the error, but users see no guidance.

What we tried: Increased timeout from 5s to 15s. Issue persists.
```

POW shows:

- The text you pasted
- A token estimate (how much of a hosted model's attention this takes)
- A sensitivity flag (public/internal/confidential/restricted)

Accept the sensitivity and click **Save item**.

Your context is now versioned and immutable. Later edits create new versions.

### Step 3: Define what "complete" means (3 minutes)

Click **Evaluations** in the sidebar.

Click **Create Rubric**. POW suggests a starting rubric. Name it:

```
Review completeness
```

Keep the three starter metrics:

- **Accuracy**: Is the problem statement grounded in the provided text?
- **Completeness**: Does it capture every issue mentioned?
- **Usefulness**: Could an engineer act on this summary?

Each metric has a weight and a passing threshold. Leave the defaults for now.

Click **Create Rubric**. POW saves it as version 1, immutable.

### Step 4: Write your evaluation question (2 minutes)

Still in Evaluations, click **Create Check Suite**.

Name it:

```
Scope completeness checks
```

Add these checks (one per line):

```
Does the summary mention a specific problem?
Is the environment or context provided?
Are there examples of the issue?
Is the business impact stated?
```

Click **Create Check Suite**. POW saves it as version 1.

### Step 5: Build a workflow (5 minutes)

Click **Workflows** in the sidebar.

Click **Create Workflow**. Name it:

```
Review a document
```

Description (optional):

```
Read a document pasted by the user, then check if it covers the four scope elements.
```

POW shows a step builder. You'll add four steps in order:

**Step 1: Get the document**
- Step ID: `receive_input`
- Type: `user_input`
- Name: `Paste document to review`
- Input contract: kind=text, description=`The customer feedback document`
- Output contract: kind=text, description=`The exact document pasted by the user`
- Depends on: (none)
- Optional: No
- Approval required: No
- Timeout: `60000` ms (1 minute)
- Max attempts: 1
- Cost limit: 0 (this is local)

Click **Add step**.

**Step 2: Run checklist**
- Step ID: `evaluate`
- Type: `schema_validate`
- Name: `Run completeness checks`
- Input contract: kind=text, description=`The document to evaluate`
- Output contract: kind=json, description=`Result of each check (true/false)`
- Depends on: `receive_input`
- Input mapping: `Use the output from the previous step` (paste: `$.steps.receive_input.output`)
- Optional: No
- Approval required: No
- Timeout: `30000` ms
- Max attempts: 1
- Cost limit: 0

Click **Add step**.

**Step 3: Decide**
- Step ID: `decide`
- Type: `human_approval`
- Name: `Review and decide`
- Input contract: kind=json, description=`The check results`
- Output contract: kind=text, description=`Your decision`
- Depends on: `evaluate`
- Input mapping: `Use the evaluation output`
- Optional: No
- Approval required: Yes (required for human_approval steps)
- Timeout: `600000` ms (10 minutes)
- Max attempts: 1
- Cost limit: 0

Click **Create Workflow**. POW saves the workflow as version 1 with three immutable steps.

### Step 6: Run the workflow (5 minutes)

Click **Runs** in the sidebar.

Click **Start a run**. Choose your workflow (`Review a document`).

POW shows: `Step 1: Paste document to review`.

Paste the customer feedback document again (or different text).

Click **Approve** (this moves past the user input step).

POW shows: `Step 2: Run completeness checks`.

POW runs the checks locally using its offline mock. It shows results like:

```json
{
  "check_1": true,
  "check_2": false,
  "check_3": true,
  "check_4": false
}
```

This means the document mentions the problem and context, but lacks examples and business impact.

Click **Approve** (accept the check results).

POW shows: `Step 3: Review and decide`.

POW waits for you to make a decision. This is the human approval gate. You can:

- Click **Approve** (document passes)
- Click **Reject** (document needs revision)

Choose one. POW records your decision and the run completes.

### Step 7: View the run and its trace (2 minutes)

Click on the completed run. POW shows:

- Timeline of every step
- Duration and local token estimate for each step
- Your decision and when you made it
- Cost: $0.00 (offline runs are free)

All artifacts are saved with content hashes. If you run the workflow again with the same input, you can compare results.

## What you now have

You've built:

- **One project** with a goal and privacy label
- **One context item** (the document), versioned and immutable
- **One rubric** that defines your evaluation criteria, versioned
- **One check suite** that defines the checks to run, versioned
- **One workflow** with three steps (input, evaluate, decide), versioned and immutable
- **One completed run** with a trace, artifacts, and your decisions

Everything is local. Nothing was sent to a provider. All data is stored in SQLite in your application-data directory. You can export the project or the run as a portable JSON bundle anytime.

## Next: evaluate a provider-generated output

When you're ready to add a hosted model:

1. Edit `.env` and add an OpenAI or Anthropic API key (read-only, never leave the server)
2. Restart POW
3. Return to **Prompt Studio** to write a prompt that the model should answer
4. Build an **exact-send review** showing every character POW will send
5. Click the review to see cost and output limits
6. POW shows a checkbox; only then can you **Approve and send**
7. If approval expires or the prompt changes, you must review again

POW never sends anything without your explicit, current consent on that exact payload.

## What won't work offline

- Sending prompts to OpenAI, Anthropic, or Google
- Live evaluation scores from a hosted judge model
- Automatic prompt optimization suggestions (proposals are rule-based)

Everything else—projects, workflows, evaluations, offline checks, revision history, and exports—works without any provider connection.

## Your data

POW stores:

- Projects, briefs, and revision history (append-only)
- Context items and versions (append-only)
- Workflows and step definitions (immutable per version)
- Runs and event traces (immutable)
- Evaluations and rubric scores
- All artifacts by SHA-256 content hash

All stored in SQLite and the artifact directory inside your operating system's application-data folder. POW does not claim application-level encryption; it relies on your OS account security.

## Getting help

- **Prompt Studio**: Press the question mark (?) icon in the toolbar for inline help on each field.
- **Workflows**: Each step type has a brief explanation and an example in the builder.
- **Evaluations**: Rubric metrics can reference external scoring systems like Likert scales.

For more detail, see:

- [Basic help topics](./help/basic.md)
- [Expert-level details](./help/expert.md)
- [Data and deletion](./data-and-deletion.md)
