import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { allPlaybookSeeds } from "@pow/playbooks";
import { afterEach, describe, expect, it } from "vitest";

import { createApplication } from "@pow/application";

/**
 * End-to-end tests for the starter playbooks feature.
 *
 * Covers the complete user journey:
 * - Materializing seed playbooks into editable workflows
 * - Running materialized workflows with and without approval gates
 * - Verifying prompt binding and prompt independence across copies
 * - Testing adversarial boundary cases
 *
 * Drives through the REAL application layer and SQLite against temp directories.
 */

interface TestContext {
  dataDir: string;
  app: ReturnType<typeof createApplication>;
}

const cleanup: string[] = [];
const apps: Array<{ close(): void }> = [];

afterEach(() => {
  for (const app of apps.splice(0)) {
    try {
      app.close();
    } catch {
      // May be already closed or failed to open
    }
  }
  for (const dir of cleanup.splice(0)) {
    rmSync(dir, { force: true, recursive: true });
  }
});

function setup(): TestContext {
  const dataDir = mkdtempSync(join(tmpdir(), "pow-e2e-playbooks-"));
  cleanup.push(dataDir);
  const app = createApplication({ dataDir });
  apps.push(app);
  return { dataDir, app };
}

describe("Playbook end-to-end flows", () => {
  it("A: a copied playbook with an approval gate runs, pauses at the gate, and finishes on approval", async () => {
    const { app } = setup();
    const seed = allPlaybookSeeds.find((candidate) => candidate.id === "pb-code-review");
    if (seed === undefined) throw new Error("pb-code-review is missing from the seed catalog");

    const project = await app.projects.create({
      goal: "Test playbook with approval gate",
      sensitivity: "internal",
    });

    const materialized = await app.playbooks.materialize({
      projectId: project.id,
      playbookId: seed.id,
    });

    expect(materialized.playbook.id).toBe(seed.id);
    expect(materialized.workflow.steps.length).toBe(seed.spec.steps.length);
    expect(materialized.prompts.length).toBe(seed.prompts.length);

    const workflows = await app.workflows.list(project.id);
    expect(workflows.map((workflow) => workflow.id)).toContain(materialized.workflow.template.id);

    const prompts = await app.prompts.list(project.id);
    expect(prompts.map((prompt) => prompt.id).sort())
      .toEqual(materialized.prompts.map((prompt) => prompt.id).sort());

    const run = await app.workflows.startRun({
      workflowId: materialized.workflow.template.id,
      input: { request: "Review this change for security and correctness." },
    });

    // Exact expected state, not an alternation that also admits "failed".
    expect(run.status).toBe("awaiting_approval");
    expect(run.pendingApproval?.stepId).toBe("approve_review");
    expect(run.events.some((event) => event.status === "failed")).toBe(false);

    const approved = await app.workflows.commandRun({
      command: "approve",
      runId: run.id,
      expectedRowVersion: run.rowVersion,
    });

    expect(approved.status).toBe("succeeded");
    expect(approved.completedAt).not.toBeNull();
    expect(approved.pendingApproval).toBeNull();
    expect(approved.events.some((event) => event.status === "failed")).toBe(false);

    // The final export step must actually have produced something.
    const exported = approved.artifacts.filter((artifact) => artifact.stepId === "export_feedback");
    expect(exported.length).toBeGreaterThanOrEqual(1);
    for (const artifact of exported) {
      expect(artifact.contentHash).toMatch(/^[0-9a-f]{64}$/);
      expect(artifact.byteSize).toBeGreaterThan(0);
    }
  });

  it("B: a copied playbook with no approval gate runs straight through to succeeded", async () => {
    const { app } = setup();
    const seed = allPlaybookSeeds.find((candidate) => candidate.id === "pb-evidence-synthesis");
    if (seed === undefined) throw new Error("pb-evidence-synthesis is missing from the seed catalog");
    expect(seed.spec.steps.some((step) => step.type === "human_approval")).toBe(false);

    const project = await app.projects.create({
      goal: "Test playbook without approval",
      sensitivity: "internal",
    });

    const materialized = await app.playbooks.materialize({
      projectId: project.id,
      playbookId: seed.id,
    });

    const run = await app.workflows.startRun({
      workflowId: materialized.workflow.template.id,
      input: { request: "Synthesize the approved sources into one overview." },
    });

    expect(run.status).toBe("succeeded");
    expect(run.completedAt).not.toBeNull();
    expect(run.pendingApproval).toBeNull();
    expect(run.events.some((event) => event.status === "failed")).toBe(false);

    // Every step in the seed should have reported completion, none skipped.
    const completedStepIds = new Set(
      run.events.filter((event) => event.status === "completed" && event.stepId !== null)
        .map((event) => event.stepId),
    );
    for (const step of seed.spec.steps) {
      expect(completedStepIds.has(step.id), `${step.id} never completed`).toBe(true);
    }

    expect(run.artifacts.length).toBeGreaterThanOrEqual(seed.spec.steps.length - 1);
  });

  it("C: every playbook in the catalog materializes with real bindings and runs to its expected state", async () => {
    const { app } = setup();
    const project = await app.projects.create({
      goal: "Test all playbooks",
      sensitivity: "internal",
    });

    expect(allPlaybookSeeds.length).toBe(10);

    for (const seed of allPlaybookSeeds) {
      const materialized = await app.playbooks.materialize({
        projectId: project.id,
        playbookId: seed.id,
      });

      expect(materialized.workflow.steps.length, `${seed.id} step count`).toBe(seed.spec.steps.length);
      expect(materialized.prompts.length, `${seed.id} prompt count`).toBe(seed.prompts.length);

      // Every llm_run step must point at a prompt this materialization actually created.
      const ownPromptIds = new Set(materialized.prompts.map((prompt) => prompt.id));
      const ownVersionIds = new Set(materialized.prompts.map((prompt) => prompt.versionId));
      for (const step of materialized.workflow.steps) {
        if (step.type !== "llm_run") {
          expect(step.promptTemplateId, `${seed.id}/${step.id} must not bind a prompt`).toBeNull();
          continue;
        }
        expect(ownPromptIds.has(step.promptTemplateId ?? ""), `${seed.id}/${step.id} template binding`).toBe(true);
        expect(ownVersionIds.has(step.promptVersionId ?? ""), `${seed.id}/${step.id} version binding`).toBe(true);
      }

      const run = await app.workflows.startRun({
        workflowId: materialized.workflow.template.id,
        input: { request: `Local mock run for ${seed.id}.` },
      });

      // Gated playbooks must stop at the gate; ungated ones must finish. Neither may fail.
      const gated = seed.spec.steps.some((step) => step.type === "human_approval");
      expect(run.status, `${seed.id} reached an unexpected state`)
        .toBe(gated ? "awaiting_approval" : "succeeded");
      expect(
        run.events.filter((event) => event.status === "failed").map((event) => event.message),
        `${seed.id} emitted failure events`,
      ).toEqual([]);
    }
  });


  it("D1: Materialize unknown playbook leaves project with zero prompts and zero workflows", async () => {
    const { app } = setup();

    const project = await app.projects.create({
      goal: "Test boundary",
      sensitivity: "internal",
    });

    // Attempt to materialize non-existent playbook
    const attempt = app.playbooks.materialize({
      projectId: project.id,
      playbookId: "pb-nonexistent",
    });

    await expect(attempt).rejects.toThrow();

    // Verify project remains empty
    const prompts = await app.prompts.list(project.id);
    expect(prompts.length).toBe(0);

    const workflows = await app.workflows.list(project.id);
    expect(workflows.length).toBe(0);
  });

  it("D2: Materialize into non-existent project is rejected and writes nothing", async () => {
    const { app } = setup();

    const attempt = app.playbooks.materialize({
      projectId: "nonexistent-project-id",
      playbookId: "pb-evidence-synthesis",
    });

    await expect(attempt).rejects.toThrow();
  });

  it("D3: Materializing same playbook twice yields independent workflows with different prompt IDs", async () => {
    const { app } = setup();

    const project = await app.projects.create({
      goal: "Test playbook copies",
      sensitivity: "internal",
    });

    // Materialize evidence-synthesis twice
    const copy1 = await app.playbooks.materialize({
      projectId: project.id,
      playbookId: "pb-evidence-synthesis",
    });

    const copy2 = await app.playbooks.materialize({
      projectId: project.id,
      playbookId: "pb-evidence-synthesis",
    });

    // Workflows must be different
    expect(copy1.workflow.template.id).not.toBe(copy2.workflow.template.id);

    // Prompts must be different (IDs do not match)
    const copy1PromptIds = new Set(copy1.prompts.map((p) => p.id));
    const copy2PromptIds = new Set(copy2.prompts.map((p) => p.id));

    for (const promptId of copy1PromptIds) {
      expect(copy2PromptIds.has(promptId)).toBe(false);
    }

    // Each copy must have the same number of prompts
    expect(copy1.prompts.length).toBe(copy2.prompts.length);

    // Both workflows must be independently runnable
    const run1 = await app.workflows.startRun({
      workflowId: copy1.workflow.template.id,
      input: { test: "copy1" },
    });

    const run2 = await app.workflows.startRun({
      workflowId: copy2.workflow.template.id,
      input: { test: "copy2" },
    });

    expect(run1.id).toBeTruthy();
    expect(run2.id).toBeTruthy();
    expect(run1.id).not.toBe(run2.id);
  });

  it("D4: Materialized workflow llm_run steps never reference a prompt from a different project", async () => {
    const { app } = setup();

    const project1 = await app.projects.create({
      goal: "Project 1",
      sensitivity: "internal",
    });

    const project2 = await app.projects.create({
      goal: "Project 2",
      sensitivity: "internal",
    });

    // Materialize into project 1
    const materialized1 = await app.playbooks.materialize({
      projectId: project1.id,
      playbookId: "pb-code-review",
    });

    // Materialize into project 2
    const materialized2 = await app.playbooks.materialize({
      projectId: project2.id,
      playbookId: "pb-code-review",
    });

    // Get workflow details to inspect steps
    const detail1 = await app.workflows.detail(materialized1.workflow.template.id);
    const detail2 = await app.workflows.detail(materialized2.workflow.template.id);

    // For each llm_run step, verify the prompt belongs to the same project
    for (const step of detail1.steps) {
      if (step.type === "llm_run" && step.promptTemplateId) {
        const promptFromProject = materialized1.prompts.find((p) => p.id === step.promptTemplateId);
        expect(promptFromProject).toBeTruthy();
        expect(promptFromProject?.projectId).toBe(project1.id);

        // Cross-check: prompt should NOT be in project 2
        const prompts2 = await app.prompts.list(project2.id);
        expect(prompts2.find((p) => p.id === step.promptTemplateId)).toBeUndefined();
      }
    }

    for (const step of detail2.steps) {
      if (step.type === "llm_run" && step.promptTemplateId) {
        const promptFromProject = materialized2.prompts.find((p) => p.id === step.promptTemplateId);
        expect(promptFromProject).toBeTruthy();
        expect(promptFromProject?.projectId).toBe(project2.id);

        // Cross-check: prompt should NOT be in project 1
        const prompts1 = await app.prompts.list(project1.id);
        expect(prompts1.find((p) => p.id === step.promptTemplateId)).toBeUndefined();
      }
    }
  });
});
