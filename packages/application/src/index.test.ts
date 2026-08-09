import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { createApplication, type WorkflowStepDraft } from "./index";

const workflowStep = (
  id: string,
  type: WorkflowStepDraft["type"],
  dependsOn: string[],
  prompt?: { templateId: string; versionId: string },
): WorkflowStepDraft => ({
  id,
  name: id.replaceAll("_", " "),
  type,
  dependsOn,
  inputContract: { kind: type === "user_input" ? "text" : "json", description: "Validated local input." },
  outputContract: { kind: type === "export_artifact" ? "text" : "json", description: "Deterministic local output." },
  promptTemplateId: prompt?.templateId ?? null,
  promptVersionId: prompt?.versionId ?? null,
  inputMapping: dependsOn.length === 0 ? "run.input -> step.input" : `${dependsOn.join(" + ")} -> step.input`,
  optional: false,
  approvalRequired: type === "human_approval",
  timeoutMs: type === "llm_run" ? 120_000 : 30_000,
  maxAttempts: type === "llm_run" ? 2 : 1,
  costLimitMicrousd: 0,
});

const cleanup: string[] = [];
const openApplications: Array<{ close(): void }> = [];

afterEach(() => {
  for (const application of openApplications.splice(0)) {
    try {
      application.close();
    } catch {
      // The test may already have closed this application to verify a restart.
    }
  }
  for (const directory of cleanup.splice(0)) rmSync(directory, { force: true, recursive: true });
});

describe("local application", () => {
  it("creates a project with a deterministic title and preserves it across restarts", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "pow-application-"));
    cleanup.push(dataDir);
    const first = createApplication({ dataDir });
    openApplications.push(first);
    const created = await first.projects.create({
      goal: "Review the launch plan and identify decisions that still need evidence before release.",
      sensitivity: "confidential",
    });
    expect(created.title).toBe("Review the launch plan and identify decisions that still need evidence…");
    expect(created.goal).toContain("launch plan");
    expect(created.sensitivity).toBe("confidential");
    expect(await first.health()).toEqual({ status: "ready", mode: "local", providerConfigured: false });
    first.close();

    const reopened = createApplication({ dataDir });
    openApplications.push(reopened);
    expect(await reopened.projects.list()).toEqual([created]);
    reopened.close();
  });

  it("uses an explicit title without rewriting it", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "pow-application-"));
    cleanup.push(dataDir);
    const application = createApplication({ dataDir });
    openApplications.push(application);
    const created = await application.projects.create({
      goal: "Prepare a precise customer handoff.",
      title: "Customer handoff",
      sensitivity: "internal",
    });
    expect(created.title).toBe("Customer handoff");
    application.close();
  });

  it("versions prompt specs, renders offline provider previews, and persists history", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "pow-application-"));
    cleanup.push(dataDir);
    const application = createApplication({ dataDir });
    openApplications.push(application);
    const project = await application.projects.create({
      goal: "Build a source-aware launch review prompt.",
      sensitivity: "internal",
    });
    const spec = {
      objective: "Find launch decisions that lack evidence.",
      task: "Review the supplied plan and list unsupported decisions.",
      role: "Act as a skeptical launch reviewer.",
      constraints: ["Do not invent evidence."],
      variables: [{ name: "launch_plan", description: "The plan to review.", required: true }],
      outputFormat: { kind: "markdown" as const, instructions: "Return a prioritized Markdown list." },
    };
    const created = await application.prompts.create({ projectId: project.id, name: "Launch reviewer", spec });
    expect(created.template).toMatchObject({ rowVersion: 0, revisionNumber: 1, name: "Launch reviewer" });
    expect(created.currentVersion.spec.task).toBe(spec.task);

    const preview = await application.prompts.preview({ spec, provider: "claude", variables: {} });
    expect(preview.mode).toBe("offline");
    expect(preview.unresolvedVariables).toEqual(["launch_plan"]);
    expect(preview.rendered).toContain("EVIDENCE_RULES");
    expect(preview.rendered).toContain("TOOL_POLICY");

    const revisedSpec = { ...spec, task: "Review the supplied plan, rank unsupported decisions, and state what evidence is missing." };
    const revised = await application.prompts.revise({
      templateId: created.template.id,
      expectedRowVersion: 0,
      spec: revisedSpec,
      changeNote: "Require evidence gaps",
    });
    expect(revised.template).toMatchObject({ rowVersion: 1, revisionNumber: 2 });
    expect(revised.history).toHaveLength(2);
    expect(revised.diffs[0]?.changes.some((change) => change.path === "/task")).toBe(true);
    await expect(application.prompts.revise({
      templateId: created.template.id,
      expectedRowVersion: 0,
      spec: revisedSpec,
      changeNote: "Stale edit",
    })).rejects.toMatchObject({ name: "PromptConcurrencyError" });
    application.close();

    const reopened = createApplication({ dataDir });
    openApplications.push(reopened);
    expect(await reopened.prompts.list(project.id)).toEqual([revised.template]);
    expect((await reopened.prompts.detail(created.template.id)).history).toHaveLength(2);
    reopened.close();
  });

  it("versions every workflow step type and resumes an approval-paused local run without replay", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "pow-application-"));
    cleanup.push(dataDir);
    const application = createApplication({ dataDir });
    openApplications.push(application);
    const project = await application.projects.create({
      goal: "Run a governed local evidence workflow.",
      sensitivity: "internal",
    });
    const prompt = await application.prompts.create({
      projectId: project.id,
      name: "Local evidence reviewer",
      spec: {
        objective: "Review approved evidence.",
        task: "Return a deterministic local mock result.",
        role: "Act as a careful reviewer.",
        constraints: ["Do not call a provider."],
        variables: [],
        outputFormat: { kind: "json", instructions: "Return the result field." },
      },
    });
    const steps = [
      workflowStep("collect_input", "user_input", []),
      workflowStep("select_context", "context_select", ["collect_input"]),
      workflowStep("run_prompt", "llm_run", ["select_context"], {
        templateId: prompt.template.id,
        versionId: prompt.template.versionId,
      }),
      workflowStep("transform_result", "transform", ["run_prompt"]),
      workflowStep("validate_result", "schema_validate", ["transform_result"]),
      workflowStep("evaluate_result", "evaluate", ["validate_result"]),
      workflowStep("approve_result", "human_approval", ["evaluate_result"]),
      workflowStep("export_result", "export_artifact", ["approve_result"]),
    ];
    const created = await application.workflows.create({
      projectId: project.id,
      name: "Governed review",
      description: "Review, approve, and export a local result.",
      steps,
    });
    expect(created.template).toMatchObject({ rowVersion: 0, revisionNumber: 1, stepCount: 8 });
    const revised = await application.workflows.revise({
      workflowId: created.template.id,
      expectedRowVersion: 0,
      name: created.template.name,
      description: "Review, evaluate, approve, and export a local result.",
      changeNote: "Clarify the outcome",
      steps,
    });
    expect(revised.template).toMatchObject({ rowVersion: 1, revisionNumber: 2 });
    await expect(application.workflows.revise({
      workflowId: created.template.id,
      expectedRowVersion: 0,
      name: created.template.name,
      description: revised.description,
      changeNote: "Stale editor",
      steps,
    })).rejects.toMatchObject({ name: "WorkflowConcurrencyError" });

    const paused = await application.workflows.startRun({
      workflowId: created.template.id,
      input: { request: "Review the local launch evidence." },
    });
    expect(paused.status).toBe("awaiting_approval");
    expect(paused.pendingApproval?.stepId).toBe("approve_result");
    expect(paused.events.some((event) => event.type === "step_completed" && event.stepId === "collect_input")).toBe(true);
    const completedEventCount = paused.events.length;

    const completed = await application.workflows.commandRun({
      command: "approve",
      runId: paused.id,
      expectedRowVersion: paused.rowVersion,
    });
    expect(completed.status).toBe("succeeded");
    expect(completed.costMicrousdTotal).toBe(0);
    expect(completed.events.slice(0, completedEventCount)).toEqual(paused.events);
    expect(completed.events.filter((event) => event.stepId === "collect_input" && event.type === "step_started")).toHaveLength(1);
    expect(completed.events.some((event) => event.type === "approval_granted")).toBe(true);
    expect(completed.artifacts.some((artifact) => artifact.stepId === "export_result")).toBe(true);
    application.close();

    const reopened = createApplication({ dataDir });
    openApplications.push(reopened);
    expect((await reopened.workflows.detail(created.template.id)).history).toHaveLength(2);
    expect((await reopened.workflows.run(completed.id)).events).toEqual(completed.events);
    reopened.close();
  });

  it("records explicit rejection and cancellation commands", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "pow-application-"));
    cleanup.push(dataDir);
    const application = createApplication({ dataDir });
    openApplications.push(application);
    const project = await application.projects.create({ goal: "Require a local decision.", sensitivity: "internal" });
    const workflow = await application.workflows.create({
      projectId: project.id,
      name: "Decision gate",
      description: "Pause for a human decision.",
      steps: [workflowStep("approve_release", "human_approval", [])],
    });
    const rejectedRun = await application.workflows.startRun({ workflowId: workflow.template.id, input: { request: "Release?" } });
    const rejected = await application.workflows.commandRun({ command: "reject", runId: rejectedRun.id, expectedRowVersion: rejectedRun.rowVersion });
    expect(rejected.status).toBe("failed");
    expect(rejected.events.at(-1)?.type).toBe("approval_rejected");

    const cancellable = await application.workflows.startRun({ workflowId: workflow.template.id, input: { request: "Release later?" } });
    const cancelled = await application.workflows.commandRun({ command: "cancel", runId: cancellable.id, expectedRowVersion: cancellable.rowVersion });
    expect(cancelled.status).toBe("cancelled");
    expect(cancelled.events.at(-1)?.type).toBe("run_cancelled");
    application.close();
  });

  it("restarts a failed step in a successor run without repeating completed steps", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "pow-application-"));
    cleanup.push(dataDir);
    const application = createApplication({ dataDir });
    openApplications.push(application);
    const project = await application.projects.create({ goal: "Demonstrate safe local failure recovery.", sensitivity: "internal" });
    const validate = workflowStep("validate_text", "schema_validate", ["collect_input"]);
    validate.inputContract = { kind: "text", description: "A text value is required." };
    const workflow = await application.workflows.create({
      projectId: project.id,
      name: "Failure recovery",
      description: "Fail validation without replaying collected input.",
      steps: [workflowStep("collect_input", "user_input", []), validate],
    });
    const failed = await application.workflows.startRun({ workflowId: workflow.template.id, input: { request: "Structured input" } });
    expect(failed.status).toBe("failed");
    expect(failed.currentStepIndex).toBe(1);
    const retried = await application.workflows.commandRun({ command: "resume", runId: failed.id, expectedRowVersion: failed.rowVersion });
    expect(retried.id).not.toBe(failed.id);
    expect(retried.events[0]?.type).toBe("step_retried");
    expect(retried.events.some((event) => event.stepId === "collect_input")).toBe(false);
    expect(retried.status).toBe("failed");
    application.close();
  });
});
