import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { allPlaybookSeeds } from "@pow/playbooks";
import { PowRepository } from "@pow/storage-sqlite";
import { afterEach, describe, expect, it } from "vitest";

import {
  createApplication,
  PlaybookNotFoundError,
  PromptNotFoundError,
  type PlaybookCatalogEntry,
} from "./index";

const cleanup: string[] = [];
const openApplications: Array<{ close(): void }> = [];

afterEach(() => {
  for (const application of openApplications.splice(0)) {
    try {
      application.close();
    } catch {
      // The test may already have closed this application.
    }
  }
  for (const directory of cleanup.splice(0)) rmSync(directory, { force: true, recursive: true });
});

describe("playbooks service", () => {
  describe("catalog()", () => {
    it("returns all seeds with correct derived fields matching the seed data", async () => {
      const dataDir = mkdtempSync(join(tmpdir(), "pow-playbooks-"));
      cleanup.push(dataDir);
      const application = createApplication({ dataDir });
      openApplications.push(application);

      const catalog = application.playbooks.catalog();

      // Assert we have the exact same count as allPlaybookSeeds
      expect(catalog, `Catalog should return all ${allPlaybookSeeds.length} playbook seeds`).toHaveLength(
        allPlaybookSeeds.length,
      );

      // For each catalog entry, verify derived fields match the seed
      for (const entry of catalog) {
        const seed = allPlaybookSeeds.find((s) => s.id === entry.id);
        expect(seed, `Playbook ${entry.id} in catalog should come from allPlaybookSeeds`).toBeDefined();
        if (!seed) continue;

        expect(entry.id, `ID for ${seed.id}`).toBe(seed.id);
        expect(entry.version, `Version mismatch for ${seed.id}`).toBe(seed.version);
        expect(entry.title, `Title mismatch for ${seed.id}`).toBe(seed.title);
        expect(entry.description, `Description mismatch for ${seed.id}`).toBe(seed.description);
        expect(entry.purpose, `Purpose mismatch for ${seed.id}`).toBe(seed.purpose);

        // stepCount must equal seed step count
        expect(entry.stepCount, `Step count for ${seed.id} should be ${seed.spec.steps.length}, got ${entry.stepCount}`).toBe(
          seed.spec.steps.length,
        );

        // promptCount must equal number of prompts in seed
        expect(entry.promptCount, `Prompt count for ${seed.id} should be ${seed.prompts.length}, got ${entry.promptCount}`).toBe(
          seed.prompts.length,
        );

        // stepTypes must match seed steps in order
        const expectedStepTypes = seed.spec.steps.map((s) => s.type);
        expect(entry.stepTypes, `Step types for ${seed.id} must match seed in order`).toEqual(
          expectedStepTypes,
        );

        // contentHash must match seed hash
        expect(entry.contentHash, `Content hash for ${seed.id} should match seed hash`).toBe(
          seed.contentHash,
        );
      }

      application.close();
    });
  });

  describe("materialize()", () => {
    it("materializes every playbook in the catalog successfully", async () => {
      const dataDir = mkdtempSync(join(tmpdir(), "pow-playbooks-materialize-all-"));
      cleanup.push(dataDir);
      const application = createApplication({ dataDir });
      openApplications.push(application);

      const project = await application.projects.create({
        goal: "Test playbook materialization",
        sensitivity: "internal",
      });

      const catalog = application.playbooks.catalog();
      for (const catalogEntry of catalog) {
        const materialized = await application.playbooks.materialize({
          projectId: project.id,
          playbookId: catalogEntry.id,
        });

        // Verify the workflow was created
        expect(materialized.workflow, `Workflow should be materialized for ${catalogEntry.id}`).toBeDefined();
        expect(materialized.workflow.template, `Workflow template should exist for ${catalogEntry.id}`).toBeDefined();

        // Assert step count matches seed
        const seed = allPlaybookSeeds.find((s) => s.id === catalogEntry.id);
        expect(materialized.workflow.template.stepCount, `Materialized workflow for ${catalogEntry.id} should have same step count as seed`).toBe(
          seed?.spec.steps.length ?? 0,
        );

        // Verify prompts were created
        expect(materialized.prompts, `Should create ${catalogEntry.promptCount} prompts for ${catalogEntry.id}`).toHaveLength(
          catalogEntry.promptCount,
        );
      }

      application.close();
    });

    it("creates real prompt bindings that resolve to existing prompts in the project", async () => {
      const dataDir = mkdtempSync(join(tmpdir(), "pow-playbooks-prompt-binding-"));
      cleanup.push(dataDir);
      const application = createApplication({ dataDir });
      openApplications.push(application);

      const project = await application.projects.create({
        goal: "Test prompt binding fidelity",
        sensitivity: "internal",
      });

      // Materialize the evidence synthesis playbook (has 1 llm_run step)
      const materialized = await application.playbooks.materialize({
        projectId: project.id,
        playbookId: "pb-evidence-synthesis",
      });

      const workflow = materialized.workflow;
      const promptsList = await application.prompts.list(project.id);

      // Find all llm_run steps in the materialized workflow
      const llmSteps = workflow.steps.filter((step) => step.type === "llm_run");
      expect(llmSteps, "Evidence synthesis playbook should have at least one llm_run step").toHaveLength(1);

      for (const step of llmSteps) {
        // Assert IDs are not null
        expect(step.promptTemplateId, `llm_run step ${step.id} should have non-null promptTemplateId`).not.toBeNull();
        expect(step.promptVersionId, `llm_run step ${step.id} should have non-null promptVersionId`).not.toBeNull();

        // Verify the IDs are NOT seed authoring-time labels
        expect(step.promptTemplateId, "Prompt template ID should not be the seed label").not.toBe(
          "prompt-evidence-synthesis",
        );

        // Verify the prompt actually exists in the project
        const prompt = promptsList.find((p) => p.id === step.promptTemplateId);
        expect(prompt, `Prompt with ID ${step.promptTemplateId} (from step ${step.id}) should exist in project prompts`).toBeDefined();

        // Verify the version ID resolves via detail()
        if (prompt && step.promptTemplateId !== null) {
          const detail = await application.prompts.detail(step.promptTemplateId);
          expect(detail.currentVersion.id, `Version ID ${step.promptVersionId} should be the current version`).toBe(
            step.promptVersionId,
          );
        }
      }

      application.close();
    });

    it("ensures non-llm_run steps have null promptTemplateId and promptVersionId", async () => {
      const dataDir = mkdtempSync(join(tmpdir(), "pow-playbooks-non-llm-steps-"));
      cleanup.push(dataDir);
      const application = createApplication({ dataDir });
      openApplications.push(application);

      const project = await application.projects.create({
        goal: "Test non-llm step prompt bindings",
        sensitivity: "internal",
      });

      // Materialize a playbook with multiple step types
      const materialized = await application.playbooks.materialize({
        projectId: project.id,
        playbookId: "pb-code-review",
      });

      const workflow = materialized.workflow;

      // Check every step
      for (const step of workflow.steps) {
        if (step.type !== "llm_run") {
          expect(step.promptTemplateId, `Non-llm_run step ${step.id} (type: ${step.type}) should have null promptTemplateId`).toBeNull();
          expect(step.promptVersionId, `Non-llm_run step ${step.id} (type: ${step.type}) should have null promptVersionId`).toBeNull();
        }
      }

      application.close();
    });

    it("preserves full seed prompt spec fidelity including modules and outputContract", async () => {
      const dataDir = mkdtempSync(join(tmpdir(), "pow-playbooks-fidelity-"));
      cleanup.push(dataDir);
      const application = createApplication({ dataDir });
      openApplications.push(application);

      const project = await application.projects.create({
        goal: "Test prompt spec fidelity",
        sensitivity: "internal",
      });

      // Materialize a playbook with a JSON output contract (evidence synthesis)
      const materialized = await application.playbooks.materialize({
        projectId: project.id,
        playbookId: "pb-evidence-synthesis",
      });

      // Get the seed to compare
      const seed = allPlaybookSeeds.find((s) => s.id === "pb-evidence-synthesis");
      expect(seed, "the evidence synthesis seed should exist").toBeDefined();
      if (!seed) return;

      const seedPrompt = seed.prompts[0];
      expect(seedPrompt, "the evidence synthesis seed should ship a prompt").toBeDefined();
      if (!seedPrompt) return;

      // Fetch the materialized prompt
      const materializedPrompt = materialized.prompts[0];
      expect(materializedPrompt, "materialization should have produced the seed prompt").toBeDefined();
      if (!materializedPrompt) return;

      // `prompts.detail()` deliberately returns the flattened authoring draft, which has no
      // `modules` field at all — asserting fidelity through it is impossible, and doing so
      // would only prove the projection ran. Read what SQLite actually stored instead.
      application.close();
      const repository = new PowRepository(join(dataDir, "pow.sqlite3"));
      try {
        const stored = repository.getPromptVersion(materializedPrompt.versionId);
        expect(stored, "the materialized prompt version should be readable from storage").not.toBeNull();
        if (stored === null) return;

        expect(stored.content, "storage must hold the seed spec verbatim, not a projection")
          .toEqual(seedPrompt.spec);

        // Spelled out separately so a regression names the thing that was lost.
        const storedQuality = stored.content.modules.find((module) => module.kind === "quality");
        expect(storedQuality, "the seed's quality module must survive materialization").toBeDefined();
        expect(storedQuality).toEqual(seedPrompt.spec.modules.find((module) => module.kind === "quality"));

        const contract = stored.content.outputContract;
        expect(contract.kind, "evidence synthesis declares a JSON output contract").toBe("json");
        if (contract.kind !== "json") return;
        const root = contract.root;
        expect(root.type, "the seed's JSON root is an object schema").toBe("object");
        if (root.type !== "object") return;
        // The authoring path replaces any JSON contract with a generic `{result: string}`
        // envelope. The seed's real schema must not be collapsed that way.
        expect(Object.keys(root.properties).sort())
          .toEqual(["conflicts_noted", "structure", "synthesis"]);
        expect(root.properties).not.toHaveProperty("result");
      } finally {
        repository.close();
      }
    });

    it("produces distinct names when materializing the same playbook twice into one project", async () => {
      const dataDir = mkdtempSync(join(tmpdir(), "pow-playbooks-dedup-"));
      cleanup.push(dataDir);
      const application = createApplication({ dataDir });
      openApplications.push(application);

      const project = await application.projects.create({
        goal: "Test name disambiguation",
        sensitivity: "internal",
      });

      // Materialize the same playbook twice
      const first = await application.playbooks.materialize({
        projectId: project.id,
        playbookId: "pb-code-review",
      });

      const second = await application.playbooks.materialize({
        projectId: project.id,
        playbookId: "pb-code-review",
      });

      // Workflow names should be different
      expect(first.workflow.template.name, "Two materializations should have distinct workflow names").not.toBe(
        second.workflow.template.name,
      );

      // The second should have a (2) suffix
      expect(second.workflow.template.name, "Second materialization should have (2) suffix").toMatch(
        /\(2\)$/,
      );

      // Prompt names should also be distinct (same playbook uses 1 prompt)
      expect(first.prompts, "First materialization should have at least one prompt").toHaveLength(1);
      expect(second.prompts, "Second materialization should have at least one prompt").toHaveLength(1);
      const firstPrompt = first.prompts[0];
      const secondPrompt = second.prompts[0];
      if (firstPrompt === undefined || secondPrompt === undefined) {
        throw new Error("Prompts should be defined");
      }
      expect(firstPrompt.name, "Prompt names should be distinct between materializations").not.toBe(secondPrompt.name);

      // Both should exist in the project independently
      const workflows = await application.workflows.list(project.id);
      expect(workflows, "First workflow should exist").toContainEqual(
        expect.objectContaining({ id: first.workflow.template.id }),
      );
      expect(workflows, "Second workflow should exist").toContainEqual(
        expect.objectContaining({ id: second.workflow.template.id }),
      );

      application.close();
    });

    it("materializes into one project without affecting another project", async () => {
      const dataDir = mkdtempSync(join(tmpdir(), "pow-playbooks-isolation-"));
      cleanup.push(dataDir);
      const application = createApplication({ dataDir });
      openApplications.push(application);

      const projectA = await application.projects.create({
        goal: "Project A",
        sensitivity: "internal",
      });

      const projectB = await application.projects.create({
        goal: "Project B",
        sensitivity: "internal",
      });

      // Get initial counts
      const prompsABefore = await application.prompts.list(projectA.id);
      const workflowsABefore = await application.workflows.list(projectA.id);
      const prompsBBefore = await application.prompts.list(projectB.id);
      const workflowsBBefore = await application.workflows.list(projectB.id);

      // Materialize into project A only
      await application.playbooks.materialize({
        projectId: projectA.id,
        playbookId: "pb-code-review",
      });

      // Project A should have more prompts and workflows
      const prompsAAfter = await application.prompts.list(projectA.id);
      const workflowsAAfter = await application.workflows.list(projectA.id);
      // Code review playbook has 1 prompt and 1 workflow
      expect(prompsAAfter.length, "Project A should have exactly 1 new prompt after materialization").toBe(
        prompsABefore.length + 1,
      );
      expect(workflowsAAfter.length, "Project A should have exactly 1 new workflow after materialization").toBe(
        workflowsABefore.length + 1,
      );

      // Project B should be unchanged
      const prompsBAfter = await application.prompts.list(projectB.id);
      const workflowsBAfter = await application.workflows.list(projectB.id);
      expect(prompsBAfter.length, "Project B should have same number of prompts (isolation)").toBe(
        prompsBBefore.length,
      );
      expect(workflowsBAfter.length, "Project B should have same number of workflows (isolation)").toBe(
        workflowsBBefore.length,
      );

      application.close();
    });

    it("rejects unknown playbook ID with PlaybookNotFoundError", async () => {
      const dataDir = mkdtempSync(join(tmpdir(), "pow-playbooks-unknown-pb-"));
      cleanup.push(dataDir);
      const application = createApplication({ dataDir });
      openApplications.push(application);

      const project = await application.projects.create({
        goal: "Test unknown playbook",
        sensitivity: "internal",
      });

      const promptsBefore = await application.prompts.list(project.id);
      const workflowsBefore = await application.workflows.list(project.id);

      // Attempt to materialize unknown playbook
      await expect(
        application.playbooks.materialize({
          projectId: project.id,
          playbookId: "pb-does-not-exist",
        }),
      ).rejects.toThrow(PlaybookNotFoundError);

      // Verify nothing was written
      const promptsAfter = await application.prompts.list(project.id);
      const workflowsAfter = await application.workflows.list(project.id);
      expect(promptsAfter.length, "No prompts should be added on error").toBe(
        promptsBefore.length,
      );
      expect(workflowsAfter.length, "No workflows should be added on error").toBe(
        workflowsBefore.length,
      );

      application.close();
    });

    /**
     * Note the error type: `ownedProject` signals a missing *project* with
     * `PromptNotFoundError`, not `ProjectNotFoundError`. That is a pre-existing wart in the
     * application layer, shared by every service that guards on project ownership. Asserted
     * as it actually behaves so a future correction of the wart fails here loudly.
     */
    it("rejects an unknown project with the application's project-ownership error", async () => {
      const dataDir = mkdtempSync(join(tmpdir(), "pow-playbooks-unknown-project-"));
      cleanup.push(dataDir);
      const application = createApplication({ dataDir });
      openApplications.push(application);

      // Attempt to materialize into non-existent project
      await expect(
        application.playbooks.materialize({
          projectId: "proj-does-not-exist",
          playbookId: "pb-code-review",
        }),
      ).rejects.toThrow(PromptNotFoundError);

      application.close();
    });

    /**
     * NOTE ON WHAT THIS DOES AND DOES NOT PROVE.
     * An unknown playbook id is rejected *before* the transaction opens, so this case shows
     * only that a rejected request writes nothing — it does not exercise SQLite rollback.
     * The mid-transaction rollback path (prompts inserted, then workflow creation throws)
     * has no test: every failure reachable from outside is either pre-transaction or
     * impossible by construction, because the seed specs are schema-parsed at module load
     * and the workflow's prompt-scope check passes by construction on prompts this call
     * just inserted. Do not read a passing suite as coverage of that path.
     */
    it("writes nothing when a materialize request is rejected", async () => {
      const dataDir = mkdtempSync(join(tmpdir(), "pow-playbooks-atomicity-"));
      cleanup.push(dataDir);
      const application = createApplication({ dataDir });
      openApplications.push(application);

      const project = await application.projects.create({
        goal: "Test atomicity and rollback",
        sensitivity: "internal",
      });

      const promptsBefore = await application.prompts.list(project.id);
      const workflowsBefore = await application.workflows.list(project.id);
      const promptCountBefore = promptsBefore.length;
      const workflowCountBefore = workflowsBefore.length;

      // Trigger a failure: unknown playbook
      // Since materialize uses a transaction, any failure should rollback completely
      try {
        await application.playbooks.materialize({
          projectId: project.id,
          playbookId: "pb-unknown-invalid-id",
        });
      } catch {
        // Expected to fail
      }

      // Verify counts are unchanged
      const promptsAfter = await application.prompts.list(project.id);
      const workflowsAfter = await application.workflows.list(project.id);
      expect(promptsAfter.length, "Prompt count should be unchanged after failed transaction").toBe(
        promptCountBefore,
      );
      expect(workflowsAfter.length, "Workflow count should be unchanged after failed transaction").toBe(
        workflowCountBefore,
      );

      // Now materialize successfully to prove the project still works
      const successful = await application.playbooks.materialize({
        projectId: project.id,
        playbookId: "pb-evidence-synthesis",
      });
      expect(successful.workflow, "Should materialize successfully after rollback").toBeDefined();

      application.close();
    });

    /**
     * `playbookEntry` builds the catalog view field by field. Spreading the seed instead —
     * an easy future "simplification" — would ship the entire WorkflowSpec and every seed
     * PromptSpec over the wire on a page load. Pin the key set so that regresses loudly.
     * TypeScript cannot catch it: extra runtime keys still satisfy the declared type.
     */
    it("exposes exactly the declared catalog fields and nothing else", async () => {
      const dataDir = mkdtempSync(join(tmpdir(), "pow-playbooks-shape-"));
      cleanup.push(dataDir);
      const application = createApplication({ dataDir });
      openApplications.push(application);

      // Keyed by PlaybookCatalogEntry so adding a field to the interface without adding it
      // here is a compile error, not a silently unverified field.
      const expectedKeys: Record<keyof PlaybookCatalogEntry, true> = {
        id: true,
        version: true,
        title: true,
        description: true,
        purpose: true,
        stepCount: true,
        promptCount: true,
        contentHash: true,
        stepTypes: true,
      };
      const expected = Object.keys(expectedKeys).sort();

      for (const entry of application.playbooks.catalog()) {
        expect(Object.keys(entry).sort(), `${entry.id} exposes unexpected fields`).toEqual(expected);
      }

      application.close();
    });
  });
});
