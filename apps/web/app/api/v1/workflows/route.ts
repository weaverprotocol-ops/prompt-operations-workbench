import { randomUUID } from "node:crypto";

import type { WorkflowStepDraft } from "@pow/application";
import { type NextRequest, NextResponse } from "next/server";

import { application } from "../../../../server/composition";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const MAX_BODY_BYTES = 131_072;
const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const STEP_ID_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;
const STEP_TYPES = new Set([
  "user_input", "context_select", "llm_run", "transform", "schema_validate", "evaluate",
  "human_approval", "export_artifact",
]);

type JsonRecord = Record<string, unknown>;

function json(body: unknown, status = 200): NextResponse {
  return NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

function invalid(message = "Check the workflow fields and try again."): NextResponse {
  return json({ error: { code: "INVALID_WORKFLOW_REQUEST", message } }, 400);
}

function safeFailure(error: unknown): NextResponse {
  const correlationId = randomUUID();
  const errorName = error instanceof Error ? error.name : "UnknownError";
  console.error("POW workflow request failed", { correlationId, errorType: errorName });
  if (["WorkflowConcurrencyError", "RevisionConflictError"].includes(errorName)) {
    return json({ error: { code: "WORKFLOW_REVISION_CONFLICT", message: "This workflow or run changed after you opened it. Refresh it before trying again.", correlationId } }, 409);
  }
  if (["WorkflowNotFoundError", "NotFoundError"].includes(errorName)) {
    return json({ error: { code: "WORKFLOW_NOT_FOUND", message: "That local workflow or run no longer exists.", correlationId } }, 404);
  }
  if (errorName === "WorkflowCommandError") {
    return json({ error: { code: "WORKFLOW_COMMAND_REJECTED", message: error instanceof Error ? error.message : "That command is not valid for the current run state.", correlationId } }, 409);
  }
  if (["WorkflowStateError", "PersistenceError"].includes(errorName)) {
    return json({ error: { code: "WORKFLOW_STATE_CONFLICT", message: "That action is not valid for the current frozen workflow or run state.", correlationId } }, 409);
  }
  return json({ error: { code: "WORKFLOW_REQUEST_FAILED", message: "POW could not complete that workflow action. Existing run history was not changed.", correlationId } }, 500);
}

function isRecord(value: unknown): value is JsonRecord {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function hasOnly(value: JsonRecord, keys: readonly string[]): boolean {
  const allowed = new Set(keys);
  return Object.keys(value).every((key) => allowed.has(key));
}

function cleanString(value: unknown, minimum: number, maximum: number): string | null {
  if (typeof value !== "string") return null;
  const clean = value.trim();
  return clean.length >= minimum && clean.length <= maximum ? clean : null;
}

function parseContract(value: unknown): { kind: "text" | "json"; description: string } | null {
  if (!isRecord(value) || !hasOnly(value, ["kind", "description"])) return null;
  const description = cleanString(value.description, 1, 500);
  return (value.kind === "text" || value.kind === "json") && description ? { kind: value.kind, description } : null;
}

function parseSteps(value: unknown): WorkflowStepDraft[] | null {
  if (!Array.isArray(value) || value.length < 1 || value.length > 64) return null;
  const ids = new Set<string>();
  const steps: WorkflowStepDraft[] = [];
  for (const raw of value) {
    if (!isRecord(raw) || !hasOnly(raw, ["id", "name", "type", "dependsOn", "inputContract", "outputContract", "promptTemplateId", "promptVersionId", "inputMapping", "optional", "approvalRequired", "timeoutMs", "maxAttempts", "costLimitMicrousd"])) return null;
    const id = cleanString(raw.id, 1, 64);
    const name = cleanString(raw.name, 1, 120);
    const inputMapping = cleanString(raw.inputMapping, 1, 500);
    const promptTemplateId = raw.promptTemplateId === null ? null : cleanString(raw.promptTemplateId, 1, 128);
    const promptVersionId = raw.promptVersionId === null ? null : cleanString(raw.promptVersionId, 1, 128);
    const inputContract = parseContract(raw.inputContract);
    const outputContract = parseContract(raw.outputContract);
    if (!Array.isArray(raw.dependsOn) || raw.dependsOn.length > 16) return null;
    const dependsOn = raw.dependsOn.map((dependency) => typeof dependency === "string" ? dependency.trim() : "");
    const dependencySet = new Set(dependsOn);
    if (
      !id || !STEP_ID_PATTERN.test(id) || ids.has(id) || !name || !inputMapping
      || !inputContract || !outputContract
      || dependsOn.some((dependency) => !STEP_ID_PATTERN.test(dependency) || !ids.has(dependency))
      || dependencySet.size !== dependsOn.length
      || typeof raw.type !== "string" || !STEP_TYPES.has(raw.type)
      || (raw.type === "llm_run" && (!promptTemplateId || !promptVersionId || !ID_PATTERN.test(promptTemplateId) || !ID_PATTERN.test(promptVersionId)))
      || (raw.type !== "llm_run" && (promptTemplateId !== null || promptVersionId !== null))
      || (raw.type === "human_approval" && raw.approvalRequired !== true)
      || (promptTemplateId !== null && !ID_PATTERN.test(promptTemplateId))
      || (promptVersionId !== null && !ID_PATTERN.test(promptVersionId))
      || typeof raw.optional !== "boolean" || typeof raw.approvalRequired !== "boolean"
      || !Number.isSafeInteger(raw.timeoutMs) || (raw.timeoutMs as number) < 1_000 || (raw.timeoutMs as number) > 600_000
      || !Number.isSafeInteger(raw.maxAttempts) || (raw.maxAttempts as number) < 1 || (raw.maxAttempts as number) > 3
      || !Number.isSafeInteger(raw.costLimitMicrousd) || (raw.costLimitMicrousd as number) < 0 || (raw.costLimitMicrousd as number) > 100_000_000
    ) return null;
    ids.add(id);
    steps.push({
      id,
      name,
      type: raw.type as WorkflowStepDraft["type"],
      dependsOn,
      inputContract,
      outputContract,
      promptTemplateId,
      promptVersionId,
      inputMapping,
      optional: raw.optional as boolean,
      approvalRequired: raw.approvalRequired as boolean,
      timeoutMs: raw.timeoutMs as number,
      maxAttempts: raw.maxAttempts as number,
      costLimitMicrousd: raw.costLimitMicrousd as number,
    });
  }
  return steps;
}

async function readBody(request: NextRequest): Promise<JsonRecord | NextResponse> {
  if (request.headers.get("content-type")?.split(";", 1)[0] !== "application/json") {
    return json({ error: { code: "UNSUPPORTED_MEDIA_TYPE", message: "Workflow actions must use JSON." } }, 415);
  }
  const declared = Number.parseInt(request.headers.get("content-length") ?? "0", 10);
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    return json({ error: { code: "REQUEST_TOO_LARGE", message: "The workflow action is too large." } }, 413);
  }
  const text = await request.text();
  if (Buffer.byteLength(text, "utf8") > MAX_BODY_BYTES) {
    return json({ error: { code: "REQUEST_TOO_LARGE", message: "The workflow action is too large." } }, 413);
  }
  const parsed = JSON.parse(text) as unknown;
  return isRecord(parsed) ? parsed : invalid();
}

export async function GET(request: NextRequest): Promise<NextResponse> {
  const projectId = request.nextUrl.searchParams.get("projectId");
  const workflowId = request.nextUrl.searchParams.get("workflowId");
  const runId = request.nextUrl.searchParams.get("runId");
  const selected = [projectId, workflowId, runId].filter(Boolean);
  if (request.nextUrl.searchParams.size !== 1 || selected.length !== 1) return invalid("Choose exactly one project, workflow, or run.");
  try {
    if (projectId && ID_PATTERN.test(projectId)) return json({ workflows: await application().workflows.list(projectId) });
    if (workflowId && ID_PATTERN.test(workflowId)) return json({ workflow: await application().workflows.detail(workflowId) });
    if (runId && ID_PATTERN.test(runId)) return json({ run: await application().workflows.run(runId) });
    return invalid("The project, workflow, or run identifier is not valid.");
  } catch (error) {
    return safeFailure(error);
  }
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  try {
    const body = await readBody(request);
    if (body instanceof NextResponse) return body;
    if (body.action === "createWorkflow") {
      if (!hasOnly(body, ["action", "projectId", "name", "description", "steps"])) return invalid();
      const projectId = cleanString(body.projectId, 1, 128);
      const name = cleanString(body.name, 1, 200);
      const description = cleanString(body.description, 0, 1_000);
      const steps = parseSteps(body.steps);
      if (!projectId || !ID_PATTERN.test(projectId) || !name || description === null || !steps) return invalid();
      return json({ workflow: await application().workflows.create({ projectId, name, description, steps }) }, 201);
    }
    if (body.action === "reviseWorkflow") {
      if (!hasOnly(body, ["action", "workflowId", "expectedRowVersion", "changeNote", "name", "description", "steps"])) return invalid();
      const workflowId = cleanString(body.workflowId, 1, 128);
      const name = cleanString(body.name, 1, 200);
      const description = cleanString(body.description, 0, 1_000);
      const changeNote = cleanString(body.changeNote, 1, 500);
      const steps = parseSteps(body.steps);
      if (!workflowId || !ID_PATTERN.test(workflowId) || !name || description === null || !changeNote || !steps || !Number.isSafeInteger(body.expectedRowVersion) || (body.expectedRowVersion as number) < 0) return invalid();
      return json({ workflow: await application().workflows.revise({ workflowId, expectedRowVersion: body.expectedRowVersion as number, name, description, changeNote, steps }) });
    }
    if (body.action === "startRun") {
      if (!hasOnly(body, ["action", "workflowId", "input"]) || !isRecord(body.input) || !hasOnly(body.input, ["request"])) return invalid();
      const workflowId = cleanString(body.workflowId, 1, 128);
      const requestText = cleanString(body.input.request, 1, 16_000);
      if (!workflowId || !ID_PATTERN.test(workflowId) || !requestText) return invalid();
      return json({ run: await application().workflows.startRun({ workflowId, input: { request: requestText } }) }, 201);
    }
    if (["approve", "reject", "cancel", "resume"].includes(String(body.action))) {
      if (!hasOnly(body, ["action", "runId", "expectedRowVersion"])) return invalid();
      const runId = cleanString(body.runId, 1, 128);
      if (!runId || !ID_PATTERN.test(runId) || !Number.isSafeInteger(body.expectedRowVersion) || (body.expectedRowVersion as number) < 0) return invalid();
      return json({ run: await application().workflows.commandRun({ command: body.action as "approve" | "reject" | "cancel" | "resume", runId, expectedRowVersion: body.expectedRowVersion as number }) });
    }
    return invalid("Choose createWorkflow, reviseWorkflow, startRun, approve, reject, cancel, or resume.");
  } catch (error) {
    if (error instanceof SyntaxError) return invalid("The workflow action must contain valid JSON.");
    return safeFailure(error);
  }
}
