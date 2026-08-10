import { hashBytes } from "@pow/domain";
import { describe, expect, it } from "vitest";

import {
  executeLocalWorkflow,
  makeRunEvent,
  storedRunEventHash,
  WorkflowSpecSchema,
  workflowSpecHash,
  type WorkflowSpec,
  type WorkflowStep,
} from "./index";

const contract = (description: string) => ({ kind: "json" as const, description });

function step(
  id: string,
  type: WorkflowStep["type"],
  dependsOn: string[],
  overrides: Partial<WorkflowStep> = {},
): WorkflowStep {
  return {
    id,
    name: id.replaceAll("_", " "),
    type,
    dependsOn,
    inputContract: contract("Explicit JSON input"),
    outputContract: contract("Explicit JSON output"),
    promptTemplateId: type === "llm_run" ? "prompt-template-1" : null,
    promptVersionId: type === "llm_run" ? "prompt-version-7" : null,
    inputMapping: dependsOn.length === 0 ? "run.input" : `${dependsOn.join(",")} outputs`,
    optional: false,
    approvalRequired: type === "human_approval",
    timeoutMs: 30_000,
    maxAttempts: 1,
    costLimitMicrousd: 0,
    ...overrides,
  };
}

function fullSpec(overrides: Partial<WorkflowSpec> = {}): WorkflowSpec {
  return {
    schemaVersion: "1.0.0",
    name: "Evidence workflow",
    description: "Exercises every local M3 step type.",
    steps: [
      step("collect", "user_input", []),
      step("context", "context_select", ["collect"]),
      step("draft", "llm_run", ["context"]),
      step("shape", "transform", ["draft"]),
      step("validate", "schema_validate", ["shape"]),
      step("evaluate", "evaluate", ["validate"]),
      step("approve", "human_approval", ["evaluate"]),
      step("export", "export_artifact", ["approve"]),
    ],
    maxTotalTokens: 50_000,
    maxTotalCostMicrousd: 0,
    policy: { allowedTools: [], networkAccess: "forbidden", writeActions: "forbidden", contextManifestIds: [] },
    ...overrides,
  };
}

describe("WorkflowSpec", () => {
  it("hashes a complete ordered workflow deterministically", () => {
    const spec = WorkflowSpecSchema.parse(fullSpec());
    expect(workflowSpecHash(spec)).toMatch(/^[0-9a-f]{64}$/);
    expect(workflowSpecHash(structuredClone(spec))).toBe(workflowSpecHash(spec));
  });

  it("rejects forward dependencies and unversioned model steps", () => {
    expect(() => WorkflowSpecSchema.parse(fullSpec({
      steps: [step("draft", "llm_run", ["future"], { promptVersionId: null }), step("future", "transform", [])],
    }))).toThrow();
  });
});

describe("deterministic local execution", () => {
  it("pauses for human authority and resumes without repeating completed steps", () => {
    const spec = fullSpec();
    const first = executeLocalWorkflow({
      runId: "run-1", spec, input: { request: "Create a careful decision memo." }, at: "2026-08-09T00:00:00.000Z",
    });
    expect(first.status).toBe("awaiting_approval");
    expect(first.currentStepIndex).toBe(6);
      expect(first.pendingApprovalStepId).toBe("approve");
      expect(Object.keys(first.outputs)).toEqual(["collect", "context", "draft", "shape", "validate", "evaluate"]);
      expect(first.outputs.evaluate).toEqual({
        status: "not_evaluated",
        passed: null,
        reason: "Use Evaluation Lab with a frozen rubric and immutable output artifact.",
      });

    const last = first.events.at(-1);
    expect(last?.type).toBe("approval_requested");
    const resumed = executeLocalWorkflow({
      runId: "run-1",
      spec,
      input: { request: "Create a careful decision memo." },
      startIndex: first.currentStepIndex ?? 0,
      priorOutputs: first.outputs,
      approvedGateStepIds: ["approve"],
      priorTokenTotal: first.tokenTotal,
      priorCostMicrousdTotal: first.costMicrousdTotal,
      eventSequenceStart: (last?.sequence ?? 0) + 1,
      previousEventHash: last?.eventHash ?? null,
      at: "2026-08-09T00:01:00.000Z",
    });
    expect(resumed.status).toBe("succeeded");
    expect(resumed.events.some((event) => event.payload && JSON.stringify(event.payload).includes("collect"))).toBe(false);
    expect(resumed.artifacts).toHaveLength(1);
    expect(resumed.artifacts[0]?.contentHash).toBe(hashBytes(Buffer.from(resumed.artifacts[0]?.content ?? "", "utf8")));
  });

  it("produces identical outputs, artifacts, and event hashes for fixed inputs", () => {
    const spec = fullSpec({ steps: [step("collect", "user_input", []), step("export", "export_artifact", ["collect"])] });
    const command = { runId: "stable-run", spec, input: { request: "same" }, at: "2026-08-09T01:00:00.000Z" } as const;
    const left = executeLocalWorkflow(command);
    const right = executeLocalWorkflow(command);
    expect(right).toEqual(left);
  });

  it("fails closed when the run token ceiling would be exceeded", () => {
    const spec = fullSpec({
      steps: [step("draft", "llm_run", [])],
      maxTotalTokens: 1,
    });
    const result = executeLocalWorkflow({
      runId: "limited-run", spec, input: { request: "This input deliberately exceeds one estimated token." },
      at: "2026-08-09T02:00:00.000Z",
    });
    expect(result.status).toBe("failed");
    expect(result.failure?.message).toContain("token limit");
    expect(result.events.at(-1)?.type).toBe("run_failed");
  });

  it("honors the bounded retry count and skips only an explicitly optional step", () => {
    const spec = fullSpec({
      steps: [step("optional_text", "transform", [], {
        inputContract: { kind: "text", description: "Text is required." },
        outputContract: contract("Skipped result"),
        optional: true,
        maxAttempts: 3,
      })],
    });
    const result = executeLocalWorkflow({
      runId: "optional-run", spec, input: { request: 42 }, at: "2026-08-09T02:30:00.000Z",
    });
    expect(result.status).toBe("succeeded");
    expect(result.events.filter((event) => event.type === "step_started")).toHaveLength(3);
    expect(result.events.filter((event) => event.type === "step_retried")).toHaveLength(2);
    expect(result.outputs.optional_text).toMatchObject({ skipped: true });
  });

  it("binds each event to its sequence and predecessor", () => {
    const first = makeRunEvent({
      runId: "run-chain", sequence: 1, at: "2026-08-09T03:00:00.000Z",
      type: "run_started", payload: {}, previousEventHash: null,
    });
    expect(first.eventHash).toBe(storedRunEventHash({
      runId: first.runId, sequence: first.sequence, at: first.at, type: first.type,
      payload: first.payload, previousEventHash: first.previousEventHash,
    }));
    expect(() => makeRunEvent({ ...first, sequence: 0, previousEventHash: null })).toThrow("sequence");
  });
});
