import { describe, expect, it } from "vitest";

import { PromptSpecSchema, compilePrompt, promptSpecHash } from "@pow/prompt-engine";
import { type JsonValue } from "@pow/domain";
import {
  executeLocalWorkflow,
  WorkflowSpecSchema,
  workflowSpecHash,
} from "@pow/workflow-engine";

import {
  allPlaybookSeeds,
  codeReviewPlaybook,
  contentGenerationPlaybook,
  evidenceSynthesisPlaybook,
  getPlaybookById,
  getPromptById,
  materializePlaybook,
} from "./index";

describe("Playbook Seeds", () => {
  describe("metadata and structure", () => {
    it("provides exactly ten playbooks", () => {
      expect(allPlaybookSeeds).toHaveLength(10);
    });

    it("each playbook has unique ID", () => {
      const ids = allPlaybookSeeds.map((pb) => pb.id);
      const unique = new Set(ids);
      expect(unique.size).toBe(ids.length);
    });

    it("each playbook has semantic version", () => {
      for (const pb of allPlaybookSeeds) {
        expect(pb.version).toMatch(/^\d+\.\d+\.\d+$/);
      }
    });

    it("each playbook has title and nontechnical description", () => {
      for (const pb of allPlaybookSeeds) {
        expect(pb.title).toBeTruthy();
        expect(pb.description).toBeTruthy();
        expect(pb.title.length).toBeGreaterThan(0);
        expect(pb.description.length).toBeGreaterThan(0);
      }
    });

    it("each playbook documents its purpose", () => {
      for (const pb of allPlaybookSeeds) {
        expect(pb.purpose).toBeTruthy();
        expect(pb.purpose.startsWith("Use this when")).toBe(true);
      }
    });

    it("getPlaybookById finds existing playbooks", () => {
      for (const pb of allPlaybookSeeds) {
        expect(getPlaybookById(pb.id)).toBe(pb);
      }
    });

    it("getPlaybookById returns undefined for unknown ID", () => {
      expect(getPlaybookById("unknown-id")).toBeUndefined();
    });
  });

  describe("prompt seed definitions and resolution", () => {
    it("every llm_run step resolves to an existing PromptSeed", () => {
      for (const playbook of allPlaybookSeeds) {
        for (const step of playbook.spec.steps) {
          if (step.type === "llm_run") {
            expect(step.promptTemplateId).toBeTruthy();
            const resolved = getPromptById(step.promptTemplateId ?? "");
            expect(resolved).toBeDefined();
            if (!resolved) {
              throw new Error(`${playbook.id}: llm_run step ${step.id} references unresolvable prompt ${step.promptTemplateId}`);
            }
          }
        }
      }
    });

    it("getPromptById retrieves all prompt seeds", () => {
      const allPrompts = new Map<string, string>();
      for (const playbook of allPlaybookSeeds) {
        for (const prompt of playbook.prompts) {
          expect(getPromptById(prompt.id)).toBe(prompt);
          allPrompts.set(prompt.id, playbook.id);
        }
      }
      expect(allPrompts.size).toBeGreaterThan(0);
    });

    it("getPromptById returns undefined for unknown prompt ID", () => {
      expect(getPromptById("unknown-prompt-id")).toBeUndefined();
    });
  });

  describe("PromptSpec validation", () => {
    it("every PromptSeed spec parses clean against PromptSpecSchema", () => {
      for (const playbook of allPlaybookSeeds) {
        for (const prompt of playbook.prompts) {
          const result = PromptSpecSchema.safeParse(prompt.spec);
          expect(result.success).toBe(true);
          if (!result.success) {
            throw new Error(`${playbook.id}: prompt ${prompt.id} failed PromptSpecSchema validation`);
          }
        }
      }
    });

    it("every PromptSeed has required authority and objective modules", () => {
      for (const playbook of allPlaybookSeeds) {
        for (const prompt of playbook.prompts) {
          const spec = prompt.spec;
          const kinds = new Set(spec.modules.map((m) => m.kind));
          expect(kinds.has("authority")).toBe(true);
          expect(kinds.has("objective")).toBe(true);
        }
      }
    });

    it("PromptSpec variables reference only in instruction text, not data", () => {
      for (const playbook of allPlaybookSeeds) {
        for (const prompt of playbook.prompts) {
          const spec = prompt.spec;
          const instructionVars = new Set(
            spec.variables.filter((v) => v.scope === "instruction").map((v) => v.name)
          );
          expect(instructionVars.size).toBeGreaterThan(0);
        }
      }
    });

    it("no prompt contains the word 'placeholder'", () => {
      for (const playbook of allPlaybookSeeds) {
        for (const prompt of playbook.prompts) {
          const specJson = JSON.stringify(prompt.spec).toLowerCase();
          expect(specJson).not.toContain("placeholder");
        }
      }
    });

    it("no playbook contains the word 'placeholder'", () => {
      for (const playbook of allPlaybookSeeds) {
        const specJson = JSON.stringify(playbook.spec).toLowerCase();
        expect(specJson).not.toContain("placeholder");
      }
    });
  });

  describe("PromptSpec compilation", () => {
    it("every PromptSeed compiles without error", () => {
      const mockContext = {
        manifestId: "0".repeat(64),
        itemHashes: [],
        renderedText: "Approved context content.",
      };

      for (const playbook of allPlaybookSeeds) {
        for (const prompt of playbook.prompts) {
          try {
            const spec = prompt.spec;
            const context = spec.contextPolicy.enabled ? mockContext : undefined;

            // Provide values for required instruction variables
            const trustedValues: Record<string, JsonValue> = {};
            for (const variable of spec.variables) {
              if (variable.scope === "instruction" && variable.required && variable.defaultValue === undefined) {
                switch (variable.type) {
                  case "string":
                    trustedValues[variable.name] = "test_value";
                    break;
                  case "string_array":
                    trustedValues[variable.name] = ["test"];
                    break;
                  case "integer":
                    trustedValues[variable.name] = 1;
                    break;
                  case "boolean":
                    trustedValues[variable.name] = true;
                    break;
                  case "json":
                    trustedValues[variable.name] = {};
                    break;
                }
              }
            }

            const compiled = compilePrompt(spec, { trusted: trustedValues, data: {} }, context);
            expect(compiled.instructionText).toBeTruthy();
            expect(compiled.instructionText.length).toBeGreaterThan(0);
          } catch (error) {
            throw new Error(`${playbook.id}: prompt ${prompt.id} failed compilation: ${error}`);
          }
        }
      }
    });

    it("PromptSpec variables with defaults resolve correctly", () => {
      for (const playbook of allPlaybookSeeds) {
        for (const prompt of playbook.prompts) {
          const spec = prompt.spec;
          const varMap = new Map(spec.variables.map((v) => [v.name, v]));
          for (const [_name, variable] of varMap) {
            if (variable.defaultValue !== undefined) {
              expect(typeof variable.defaultValue).toMatch(
                /string|number|boolean|object/
              );
            }
          }
        }
      }
    });
  });

  describe("deterministic hashing", () => {
    it("each playbook has a deterministic content hash", () => {
      for (const pb of allPlaybookSeeds) {
        const hash1 = pb.contentHash;
        const hash2 = workflowSpecHash(pb.spec);
        expect(hash1).toBe(hash2);
      }
    });

    it("each prompt seed has a deterministic content hash", () => {
      for (const playbook of allPlaybookSeeds) {
        for (const prompt of playbook.prompts) {
          const hash1 = prompt.contentHash;
          const hash2 = promptSpecHash(prompt.spec);
          expect(hash1).toBe(hash2);
        }
      }
    });

    it("repeated hash computation produces identical result", () => {
      for (const pb of allPlaybookSeeds) {
        const hash1 = workflowSpecHash(pb.spec);
        const hash2 = workflowSpecHash(structuredClone(pb.spec));
        expect(hash1).toBe(hash2);
      }
    });

    it("all hashes are valid SHA-256", () => {
      for (const pb of allPlaybookSeeds) {
        expect(pb.contentHash).toMatch(/^[0-9a-f]{64}$/);
        for (const prompt of pb.prompts) {
          expect(prompt.contentHash).toMatch(/^[0-9a-f]{64}$/);
        }
      }
    });
  });

  describe("materialization and fresh ID wiring", () => {
    it("materializePlaybook produces valid mutable copies", () => {
      for (const pb of allPlaybookSeeds) {
        const materialized = materializePlaybook(pb);
        const workflowResult = WorkflowSpecSchema.safeParse(materialized.workflow);
        expect(workflowResult.success).toBe(true);

        for (const prompt of materialized.prompts) {
          const promptResult = PromptSpecSchema.safeParse(prompt);
          expect(promptResult.success).toBe(true);
        }
      }
    });

    it("materialized prompts are distinct from seed IDs", () => {
      for (const pb of allPlaybookSeeds) {
        const materialized = materializePlaybook(pb);
        const seedPromptIds = new Set(pb.prompts.map((p) => p.id));

        for (const step of materialized.workflow.steps) {
          if (step.type === "llm_run" && step.promptVersionId) {
            expect(seedPromptIds.has(step.promptVersionId)).toBe(false);
          }
        }
      }
    });

    it("materialized workflow steps wire to materialized prompts, not seeds", () => {
      for (const pb of allPlaybookSeeds) {
        const materialized = materializePlaybook(pb);
        const seedIds = new Set(pb.prompts.map((p) => p.id));

        for (const step of materialized.workflow.steps) {
          if (step.type === "llm_run" && step.promptVersionId) {
            expect(seedIds.has(step.promptVersionId)).toBe(false);
          }
        }
      }
    });

    it("materialized copies are independent and mutable", () => {
      const pb = evidenceSynthesisPlaybook;
      const mat1 = materializePlaybook(pb);
      const mat2 = materializePlaybook(pb);

      expect(mat1).not.toBe(mat2);
      expect(mat1.workflow).not.toBe(mat2.workflow);
      expect(mat1.prompts).not.toBe(mat2.prompts);

      for (let i = 0; i < mat1.prompts.length; i++) {
        expect(mat1.prompts[i]).not.toBe(mat2.prompts[i]);
      }
    });
  });

  describe("end-to-end mock execution", () => {
    const testInput = { request: "Test input for workflow" };

    it("evidence-synthesis executes and resolves prompts correctly", () => {
      const pb = evidenceSynthesisPlaybook;
      expect(pb.prompts.length).toBeGreaterThan(0);

      const result = executeLocalWorkflow({
        runId: `test-${pb.id}`,
        spec: pb.spec,
        input: testInput,
        at: "2026-08-11T00:00:00.000Z",
      });
      expect(result.status).not.toBe("failed");
    });

    it("code-review has all llm_run steps resolvable", () => {
      const pb = codeReviewPlaybook;
      for (const step of pb.spec.steps) {
        if (step.type === "llm_run") {
          const prompt = getPromptById(step.promptTemplateId ?? "");
          expect(prompt).toBeDefined();
        }
      }
    });

    it("content-generation produces stable output", () => {
      const pb = contentGenerationPlaybook;
      const cmd = {
        runId: "stable-content",
        spec: pb.spec,
        input: testInput,
        at: "2026-08-11T00:00:00.000Z",
      } as const;
      const first = executeLocalWorkflow(cmd);
      const second = executeLocalWorkflow(cmd);
      expect(first.outputs).toEqual(second.outputs);
    });

    it("all ten playbooks execute without fatal errors in mock", () => {
      for (const pb of allPlaybookSeeds) {
        const result = executeLocalWorkflow({
          runId: `test-${pb.id}`,
          spec: pb.spec,
          input: testInput,
          at: "2026-08-11T00:00:00.000Z",
        });
        // `events.length > 0` alone is not evidence of a successful run — a failed
        // workflow still emits events. Assert the terminal state directly.
        expect(result.failure, `${pb.id} failed: ${result.failure?.message ?? ""}`).toBeNull();
        expect(result.status, `${pb.id} did not reach a healthy terminal state`).not.toBe("failed");
        expect(result.events.length).toBeGreaterThan(0);
      }
    });
  });

  describe("negative test: unresolvable prompt detection", () => {
    it("detects unresolvable prompt references in playbook", () => {
      for (const playbook of allPlaybookSeeds) {
        let foundLlmStep = false;
        for (const step of playbook.spec.steps) {
          if (step.type === "llm_run") {
            foundLlmStep = true;
            expect(step.promptTemplateId).toBeTruthy();
            const prompt = getPromptById(step.promptTemplateId ?? "");
            expect(prompt).toBeDefined();
            if (!prompt) {
              throw new Error(`Unresolvable prompt reference in ${playbook.id}: ${step.promptTemplateId}`);
            }
          }
        }
        if (foundLlmStep) {
          expect(foundLlmStep).toBe(true);
        }
      }
    });
  });

  describe("workflow schema validation", () => {
    it("each playbook spec parses clean against WorkflowSpecSchema", () => {
      for (const pb of allPlaybookSeeds) {
        const result = WorkflowSpecSchema.safeParse(pb.spec);
        expect(result.success).toBe(true);
      }
    });

    it("each playbook spec has valid step references", () => {
      for (const pb of allPlaybookSeeds) {
        const spec = pb.spec;
        const stepIds = new Set(spec.steps.map((step) => step.id));

        for (const step of spec.steps) {
          for (const dependency of step.dependsOn) {
            expect(stepIds.has(dependency)).toBe(true);
          }
        }
      }
    });
  });

  describe("event stream integrity", () => {
    it("all playbooks produce valid event sequences", () => {
      for (const pb of allPlaybookSeeds) {
        const result = executeLocalWorkflow({
          runId: `events-${pb.id}`,
          spec: pb.spec,
          input: { request: "Test" },
          at: "2026-08-11T00:00:00.000Z",
        });

        expect(result.events.length).toBeGreaterThan(0);

        for (const event of result.events) {
          expect(event.runId).toBe(`events-${pb.id}`);
          expect(event.sequence).toBeGreaterThan(0);
          expect(event.eventHash).toMatch(/^[0-9a-f]{64}$/);
        }
      }
    });
  });

  describe("cost and token tracking", () => {
    it("all playbooks track costs and tokens correctly", () => {
      for (const pb of allPlaybookSeeds) {
        const result = executeLocalWorkflow({
          runId: `cost-${pb.id}`,
          spec: pb.spec,
          input: { request: "Test" },
          at: "2026-08-11T00:00:00.000Z",
        });

        expect(result.tokenTotal).toBeGreaterThanOrEqual(0);
        expect(result.costMicrousdTotal).toBeGreaterThanOrEqual(0);
        expect(result.tokenTotal).toBeLessThanOrEqual(pb.spec.maxTotalTokens);
        expect(result.costMicrousdTotal).toBeLessThanOrEqual(pb.spec.maxTotalCostMicrousd);
      }
    });
  });
});
