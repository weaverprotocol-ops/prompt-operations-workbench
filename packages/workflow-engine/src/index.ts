import { canonicalJson, contentHash, hashBytes, type JsonValue } from "@pow/domain";
import { z } from "zod";

export const WORKFLOW_STEP_TYPES = [
  "user_input",
  "context_select",
  "llm_run",
  "transform",
  "schema_validate",
  "evaluate",
  "human_approval",
  "export_artifact",
] as const;

export const WorkflowStepTypeSchema = z.enum(WORKFLOW_STEP_TYPES);
export type WorkflowStepType = z.infer<typeof WorkflowStepTypeSchema>;

const ContractSchema = z.object({
  kind: z.enum(["text", "json"]),
  description: z.string().trim().min(1).max(500),
}).strict();

export const WorkflowStepSchema = z.object({
  id: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/),
  name: z.string().trim().min(1).max(120),
  type: WorkflowStepTypeSchema,
  dependsOn: z.array(z.string().regex(/^[a-z][a-z0-9_]{0,63}$/)).max(16),
  inputContract: ContractSchema,
  outputContract: ContractSchema,
  promptTemplateId: z.string().min(1).max(128).nullable(),
  promptVersionId: z.string().min(1).max(128).nullable(),
  inputMapping: z.string().trim().min(1).max(500),
  optional: z.boolean(),
  approvalRequired: z.boolean(),
  timeoutMs: z.number().int().min(1_000).max(600_000),
  maxAttempts: z.number().int().min(1).max(3),
  costLimitMicrousd: z.number().int().nonnegative().max(100_000_000),
}).strict().superRefine((step, context) => {
  const hasPrompt = step.promptTemplateId !== null || step.promptVersionId !== null;
  if (step.type === "llm_run" && (step.promptTemplateId === null || step.promptVersionId === null)) {
    context.addIssue({ code: "custom", path: ["promptVersionId"], message: "model steps must bind an exact prompt version" });
  }
  if (step.type !== "llm_run" && hasPrompt) {
    context.addIssue({ code: "custom", path: ["promptTemplateId"], message: "only model steps may bind a prompt" });
  }
  if (step.type === "human_approval" && !step.approvalRequired) {
    context.addIssue({ code: "custom", path: ["approvalRequired"], message: "human approval steps must require approval" });
  }
});
export type WorkflowStep = z.infer<typeof WorkflowStepSchema>;

export const WorkflowSpecSchema = z.object({
  schemaVersion: z.literal("1.0.0"),
  name: z.string().trim().min(1).max(200),
  description: z.string().trim().max(1_000).nullable(),
  steps: z.array(WorkflowStepSchema).min(1).max(64),
  maxTotalTokens: z.number().int().positive().max(10_000_000),
  maxTotalCostMicrousd: z.number().int().nonnegative().max(1_000_000_000),
  policy: z.object({
    allowedTools: z.array(z.string().trim().min(1).max(120)).max(32),
    networkAccess: z.literal("forbidden"),
    writeActions: z.literal("forbidden"),
    contextManifestIds: z.array(z.string().min(1).max(128)).max(32),
  }).strict(),
}).strict().superRefine((spec, context) => {
  const seen = new Set<string>();
  for (const [index, step] of spec.steps.entries()) {
    if (seen.has(step.id)) {
      context.addIssue({ code: "custom", path: ["steps", index, "id"], message: "workflow step ids must be unique" });
    }
    const dependencies = new Set<string>();
    for (const [dependencyIndex, dependency] of step.dependsOn.entries()) {
      if (!seen.has(dependency)) {
        context.addIssue({
          code: "custom",
          path: ["steps", index, "dependsOn", dependencyIndex],
          message: "dependencies must reference an earlier step",
        });
      }
      if (dependencies.has(dependency)) {
        context.addIssue({
          code: "custom",
          path: ["steps", index, "dependsOn", dependencyIndex],
          message: "dependencies must be unique",
        });
      }
      dependencies.add(dependency);
    }
    if (step.costLimitMicrousd > spec.maxTotalCostMicrousd) {
      context.addIssue({
        code: "custom",
        path: ["steps", index, "costLimitMicrousd"],
        message: "step cost limit cannot exceed the run cost limit",
      });
    }
    seen.add(step.id);
  }
});
export type WorkflowSpec = z.infer<typeof WorkflowSpecSchema>;

export const workflowSpecHash = (input: WorkflowSpec): string =>
  contentHash(WorkflowSpecSchema.parse(input));

export const WORKFLOW_RUN_EVENT_TYPES = [
  "run_started",
  "step_started",
  "step_completed",
  "step_failed",
  "step_retried",
  "approval_requested",
  "approval_granted",
  "approval_rejected",
  "artifact_created",
  "run_succeeded",
  "run_failed",
  "run_cancelled",
] as const;

export type WorkflowRunEventType = (typeof WORKFLOW_RUN_EVENT_TYPES)[number];

export interface WorkflowRunEvent {
  readonly runId: string;
  readonly sequence: number;
  readonly at: string;
  readonly type: WorkflowRunEventType;
  readonly payload: JsonValue;
  readonly previousEventHash: string | null;
  readonly eventHash: string;
}

export const storedRunEventHash = (event: Omit<WorkflowRunEvent, "eventHash">): string =>
  contentHash(event);

export function makeRunEvent(input: Omit<WorkflowRunEvent, "eventHash">): WorkflowRunEvent {
  if (!Number.isSafeInteger(input.sequence) || input.sequence < 1) throw new WorkflowExecutionError("event sequence must be positive");
  const event = { ...input, eventHash: storedRunEventHash(input) };
  return event;
}

export interface LocalWorkflowArtifact {
  readonly stepId: string;
  readonly name: string;
  readonly mediaType: "application/json" | "text/plain";
  readonly content: string;
  readonly byteSize: number;
  readonly contentHash: string;
}

export interface ExecuteLocalWorkflowInput {
  readonly runId: string;
  readonly spec: WorkflowSpec;
  readonly input: JsonValue;
  readonly startIndex?: number;
  readonly priorOutputs?: Readonly<Record<string, JsonValue>>;
  readonly approvedGateStepIds?: readonly string[];
  readonly priorTokenTotal?: number;
  readonly priorCostMicrousdTotal?: number;
  readonly eventSequenceStart?: number;
  readonly previousEventHash?: string | null;
  readonly at?: string;
}

export interface ExecuteLocalWorkflowResult {
  readonly status: "awaiting_approval" | "succeeded" | "failed";
  readonly currentStepIndex: number | null;
  readonly events: readonly WorkflowRunEvent[];
  readonly outputs: Readonly<Record<string, JsonValue>>;
  readonly artifacts: readonly LocalWorkflowArtifact[];
  readonly tokenTotal: number;
  readonly costMicrousdTotal: number;
  readonly pendingApprovalStepId: string | null;
  readonly failure: { readonly stepId: string; readonly message: string } | null;
}

export class WorkflowExecutionError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "WorkflowExecutionError";
  }
}

function requireSafeTotal(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new WorkflowExecutionError(`${name} must be a nonnegative safe integer`);
  return value;
}

function asText(value: JsonValue): string {
  return typeof value === "string" ? value : canonicalJson(value);
}

function dependencyInput(step: WorkflowStep, outputs: Readonly<Record<string, JsonValue>>, runInput: JsonValue): JsonValue {
  if (step.dependsOn.length === 0) {
    if (
      step.type === "user_input" && step.inputContract.kind === "text"
      && typeof runInput === "object" && runInput !== null && !Array.isArray(runInput)
      && typeof runInput.request === "string"
    ) return runInput.request;
    return runInput;
  }
  const selected: Record<string, JsonValue> = {};
  for (const dependency of step.dependsOn) {
    if (!Object.hasOwn(outputs, dependency)) throw new WorkflowExecutionError(`required output is missing: ${dependency}`);
    selected[dependency] = outputs[dependency] ?? null;
  }
  return selected;
}

function mockStep(step: WorkflowStep, value: JsonValue): { output: JsonValue; tokens: number; artifact?: LocalWorkflowArtifact } {
  switch (step.type) {
    case "user_input":
      return {
        output: step.outputContract.kind === "json" && typeof value === "string" ? { request: value } : value,
        tokens: 0,
      };
    case "context_select":
      return { output: { approvedContext: value, selectionMode: "explicit_local_mock" }, tokens: 0 };
    case "llm_run": {
      const source = asText(value);
      const tokens = Math.max(1, Math.ceil(source.length / 4));
      const output = step.outputContract.kind === "json"
        ? { mode: "local_mock", promptVersionId: step.promptVersionId ?? "", result: source }
        : `[local mock:${step.id}] ${source}`;
      return { output, tokens };
    }
    case "transform":
      return { output: step.outputContract.kind === "text" ? asText(value) : { transformed: value }, tokens: 0 };
    case "schema_validate": {
      const valid = step.inputContract.kind === "text" ? typeof value === "string" : typeof value === "object" && value !== null;
      if (!valid) throw new WorkflowExecutionError(`input does not satisfy ${step.inputContract.kind} contract`);
      return { output: { valid: true, contract: step.inputContract.description }, tokens: 0 };
    }
    case "evaluate":
      return {
        output: {
          status: "not_evaluated",
          passed: null,
          reason: "Use Evaluation Lab with a frozen rubric and immutable output artifact.",
        },
        tokens: 0,
      };
    case "human_approval":
      return { output: { approved: true, authority: "local_user" }, tokens: 0 };
    case "export_artifact": {
      const content = asText(value);
      const bytes = Buffer.from(content, "utf8");
      const artifact: LocalWorkflowArtifact = {
        stepId: step.id,
        name: `${step.id}.${step.outputContract.kind === "json" ? "json" : "txt"}`,
        mediaType: step.outputContract.kind === "json" ? "application/json" : "text/plain",
        content,
        byteSize: bytes.byteLength,
        contentHash: hashBytes(bytes),
      };
      return {
        output: step.outputContract.kind === "text"
          ? content
          : { artifactHash: artifact.contentHash, byteSize: artifact.byteSize },
        tokens: 0,
        artifact,
      };
    }
  }
}

function contractAccepts(kind: "text" | "json", value: JsonValue): boolean {
  return kind === "text"
    ? typeof value === "string"
    : typeof value === "object" && value !== null;
}

export function executeLocalWorkflow(input: ExecuteLocalWorkflowInput): ExecuteLocalWorkflowResult {
  const spec = WorkflowSpecSchema.parse(input.spec);
  const startIndex = input.startIndex ?? 0;
  if (!Number.isSafeInteger(startIndex) || startIndex < 0 || startIndex > spec.steps.length) {
    throw new WorkflowExecutionError("start index is outside the workflow");
  }
  const outputs: Record<string, JsonValue> = { ...(input.priorOutputs ?? {}) };
  const approved = new Set(input.approvedGateStepIds ?? []);
  let tokenTotal = requireSafeTotal(input.priorTokenTotal ?? 0, "prior token total");
  let costTotal = requireSafeTotal(input.priorCostMicrousdTotal ?? 0, "prior cost total");
  let sequence = input.eventSequenceStart ?? 1;
  let previousEventHash = input.previousEventHash ?? null;
  const at = input.at ?? new Date().toISOString();
  const events: WorkflowRunEvent[] = [];
  const artifacts: LocalWorkflowArtifact[] = [];

  const emit = (type: WorkflowRunEventType, payload: JsonValue): void => {
    const event = makeRunEvent({ runId: input.runId, sequence, at, type, payload, previousEventHash });
    events.push(event);
    sequence += 1;
    previousEventHash = event.eventHash;
  };

  if (startIndex === 0 && sequence === 1) emit("run_started", { workflowSpecHash: workflowSpecHash(spec) });

  for (let index = startIndex; index < spec.steps.length; index += 1) {
    const step = spec.steps[index];
    if (!step) throw new WorkflowExecutionError("workflow step is missing");
    const needsApproval = step.type === "human_approval" || step.approvalRequired;
    if (needsApproval && !approved.has(step.id)) {
      emit("approval_requested", { stepId: step.id, stepName: step.name, index });
      return {
        status: "awaiting_approval", currentStepIndex: index, events, outputs, artifacts,
        tokenTotal, costMicrousdTotal: costTotal, pendingApprovalStepId: step.id, failure: null,
      };
    }

    let completed = false;
    let finalMessage = "local workflow step failed";
    for (let attempt = 1; attempt <= step.maxAttempts; attempt += 1) {
      emit("step_started", { stepId: step.id, stepType: step.type, index, attempt });
      try {
        const value = dependencyInput(step, outputs, input.input);
        if (!contractAccepts(step.inputContract.kind, value)) {
          throw new WorkflowExecutionError(`input does not satisfy ${step.inputContract.kind} contract`);
        }
        const result = mockStep(step, value);
        if (!contractAccepts(step.outputContract.kind, result.output)) {
          throw new WorkflowExecutionError(`output does not satisfy ${step.outputContract.kind} contract`);
        }
        const nextTokens = tokenTotal + result.tokens;
        const stepCost = 0;
        const nextCost = costTotal + stepCost;
        if (nextTokens > spec.maxTotalTokens) throw new WorkflowExecutionError("run token limit exceeded");
        if (stepCost > step.costLimitMicrousd || nextCost > spec.maxTotalCostMicrousd) {
          throw new WorkflowExecutionError("workflow cost limit exceeded");
        }
        tokenTotal = nextTokens;
        costTotal = nextCost;
        outputs[step.id] = result.output;
        if (result.artifact) {
          artifacts.push(result.artifact);
          emit("artifact_created", {
            stepId: step.id, name: result.artifact.name, contentHash: result.artifact.contentHash,
            byteSize: result.artifact.byteSize, mediaType: result.artifact.mediaType,
          });
        }
        emit("step_completed", { stepId: step.id, index, attempt, tokenCount: result.tokens, costMicrousd: stepCost });
        completed = true;
        break;
      } catch (error) {
        finalMessage = error instanceof Error ? error.message : "local workflow step failed";
        emit("step_failed", { stepId: step.id, index, message: finalMessage, attempt });
        if (attempt < step.maxAttempts) {
          emit("step_retried", { stepId: step.id, index, nextAttempt: attempt + 1, maxAttempts: step.maxAttempts });
        }
      }
    }
    if (!completed) {
      if (step.optional) {
        outputs[step.id] = { skipped: true, reason: finalMessage };
        emit("step_completed", { stepId: step.id, index, skipped: true, tokenCount: 0, costMicrousd: 0 });
        continue;
      }
      emit("run_failed", { stepId: step.id, index, message: finalMessage });
      return {
        status: "failed", currentStepIndex: index, events, outputs, artifacts,
        tokenTotal, costMicrousdTotal: costTotal, pendingApprovalStepId: null,
        failure: { stepId: step.id, message: finalMessage },
      };
    }
  }

  emit("run_succeeded", { completedStepCount: spec.steps.length });
  return {
    status: "succeeded", currentStepIndex: null, events, outputs, artifacts,
    tokenTotal, costMicrousdTotal: costTotal, pendingApprovalStepId: null, failure: null,
  };
}

export function makeTerminalRunEvent(input: {
  runId: string;
  sequence: number;
  at: string;
  previousEventHash: string | null;
  type: "approval_granted" | "approval_rejected" | "run_cancelled" | "step_retried";
  payload: JsonValue;
}): WorkflowRunEvent {
  return makeRunEvent(input);
}
