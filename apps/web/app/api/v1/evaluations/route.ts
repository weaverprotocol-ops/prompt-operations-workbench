import { randomUUID } from "node:crypto";

import { type NextRequest, NextResponse } from "next/server";

import type {
  AppendManualReviewCommand,
  CreateCheckSuiteCommand,
  CreateComparisonCommand,
  CreateDatasetCommand,
  CreateRubricCommand,
  ExecuteDeterministicCommand,
  RegisterEvaluationTargetCommand,
  ReviseCheckSuiteCommand,
  ReviseDatasetCommand,
  ReviseRubricCommand,
  SelectComparisonCommand,
} from "@pow/application";

import { application } from "../../../../server/composition";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const MAX_BODY_BYTES = 262_144;
const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
type JsonRecord = Record<string, unknown>;

function json(body: unknown, status = 200): NextResponse {
  return NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

function invalid(message = "Check the evaluation fields and try again."): NextResponse {
  return json({ error: { code: "INVALID_EVALUATION_REQUEST", message } }, 400);
}

function safeFailure(error: unknown): NextResponse {
  const correlationId = randomUUID();
  const errorName = error instanceof Error ? error.name : "UnknownError";
  console.error("POW evaluation request failed", { correlationId, errorType: errorName });
  if (["EvaluationNotFoundError", "NotFoundError", "PromptNotFoundError"].includes(errorName)) {
    return json({ error: { code: "EVALUATION_NOT_FOUND", message: "That project-scoped evaluation record was not found.", correlationId } }, 404);
  }
  if (["EvaluationConflictError", "RevisionConflictError"].includes(errorName)) {
    return json({ error: { code: "EVALUATION_CONFLICT", message: "The evaluation changed. Refresh and try again.", correlationId } }, 409);
  }
  if (["EvaluationValidationError", "EvaluationIntegrityError", "ArtifactIntegrityError", "PersistenceError", "ZodError"].includes(errorName)) {
    return json({ error: { code: "EVALUATION_REJECTED", message: "The evaluation request failed its integrity or completeness checks.", correlationId } }, 409);
  }
  return json({ error: { code: "EVALUATION_FAILED", message: "The evaluation operation failed safely; no project content was logged.", correlationId } }, 500);
}

function isRecord(value: unknown): value is JsonRecord {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function hasOnly(value: JsonRecord, keys: readonly string[]): boolean {
  const allowed = new Set(keys);
  return Object.keys(value).every((key) => allowed.has(key));
}

function validId(value: unknown): value is string {
  return typeof value === "string" && ID_PATTERN.test(value);
}

function optionalId(value: unknown): value is string | null | undefined {
  return value === null || value === undefined || validId(value);
}

function boundedText(value: unknown, maximum: number, nullable = false): value is string | null {
  return (nullable && value === null) || (typeof value === "string" && value.trim().length > 0 && value.length <= maximum);
}

async function readBody(request: NextRequest): Promise<JsonRecord | NextResponse> {
  if (request.headers.get("content-type")?.split(";", 1)[0] !== "application/json") {
    return json({ error: { code: "UNSUPPORTED_MEDIA_TYPE", message: "Evaluation actions must use JSON." } }, 415);
  }
  const declared = Number.parseInt(request.headers.get("content-length") ?? "0", 10);
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    return json({ error: { code: "REQUEST_TOO_LARGE", message: "The evaluation action is too large." } }, 413);
  }
  const text = await request.text();
  if (Buffer.byteLength(text, "utf8") > MAX_BODY_BYTES) {
    return json({ error: { code: "REQUEST_TOO_LARGE", message: "The evaluation action is too large." } }, 413);
  }
  const parsed = JSON.parse(text) as unknown;
  return isRecord(parsed) ? parsed : invalid();
}

function exactQuery(request: NextRequest, names: readonly string[]): boolean {
  const allowed = new Set(names);
  return [...request.nextUrl.searchParams.keys()].every((key) => allowed.has(key));
}

export async function GET(request: NextRequest): Promise<NextResponse> {
  const action = request.nextUrl.searchParams.get("action") ?? "dashboard";
  const projectId = request.nextUrl.searchParams.get("projectId");
  const id = request.nextUrl.searchParams.get("id");
  try {
    switch (action) {
      case "dashboard":
        if (!exactQuery(request, ["action", "projectId"]) || !validId(projectId)) return invalid();
        return json({ dashboard: await application().evaluations.dashboard(projectId) });
      case "rubrics":
        if (!exactQuery(request, ["action", "projectId"]) || !validId(projectId)) return invalid();
        return json({ rubrics: await application().evaluations.rubrics.list(projectId) });
      case "rubric":
        if (!exactQuery(request, ["action", "id"]) || !validId(id)) return invalid();
        return json({ rubric: await application().evaluations.rubrics.detail(id) });
      case "check_suites":
        if (!exactQuery(request, ["action", "projectId"]) || !validId(projectId)) return invalid();
        return json({ checkSuites: await application().evaluations.checkSuites.list(projectId) });
      case "check_suite":
        if (!exactQuery(request, ["action", "id"]) || !validId(id)) return invalid();
        return json({ checkSuite: await application().evaluations.checkSuites.detail(id) });
      case "datasets":
        if (!exactQuery(request, ["action", "projectId"]) || !validId(projectId)) return invalid();
        return json({ datasets: await application().evaluations.datasets.list(projectId) });
      case "dataset":
        if (!exactQuery(request, ["action", "id"]) || !validId(id)) return invalid();
        return json({ dataset: await application().evaluations.datasets.detail(id) });
      case "targets":
        if (!exactQuery(request, ["action", "projectId"]) || !validId(projectId)) return invalid();
        return json({ targets: await application().evaluations.targets.list(projectId) });
      case "comparisons":
        if (!exactQuery(request, ["action", "projectId"]) || !validId(projectId)) return invalid();
        return json({ comparisons: await application().evaluations.comparisons.list(projectId) });
      case "comparison":
        if (!exactQuery(request, ["action", "id"]) || !validId(id)) return invalid();
        return json({ comparison: await application().evaluations.comparisons.detail(id) });
      default:
        return invalid("That evaluation action does not exist.");
    }
  } catch (error) {
    return safeFailure(error);
  }
}

function validSource(value: unknown): value is JsonRecord {
  if (!isRecord(value) || typeof value.kind !== "string") return false;
  if (value.kind === "workflow") {
    return hasOnly(value, ["kind", "runId", "runArtifactId"])
      && validId(value.runId) && optionalId(value.runArtifactId);
  }
  if (value.kind === "provider_dispatch") {
    return hasOnly(value, ["kind", "planId"]) && validId(value.planId);
  }
  return false;
}

function validPairs(value: unknown): value is Array<{ caseId: string; baselineTargetId: string; candidateTargetId: string }> {
  return Array.isArray(value) && value.length >= 1 && value.length <= 10_000 && value.every((pair) =>
    isRecord(pair) && hasOnly(pair, ["caseId", "baselineTargetId", "candidateTargetId"])
      && validId(pair.caseId) && validId(pair.baselineTargetId) && validId(pair.candidateTargetId));
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  try {
    const body = await readBody(request);
    if (body instanceof NextResponse) return body;
    switch (body.action) {
      case "create_rubric":
        if (!hasOnly(body, ["action", "projectId", "name", "description", "content"])
          || !validId(body.projectId) || !boundedText(body.name, 120) || !boundedText(body.description, 1_000, true) || !isRecord(body.content)) return invalid();
        return json({ rubric: await application().evaluations.rubrics.create(body as unknown as CreateRubricCommand) }, 201);
      case "revise_rubric":
        if (!hasOnly(body, ["action", "rubricId", "expectedRowVersion", "changeNote", "content"])
          || !validId(body.rubricId) || !Number.isSafeInteger(body.expectedRowVersion) || (body.expectedRowVersion as number) < 0
          || !boundedText(body.changeNote, 500) || !isRecord(body.content)) return invalid();
        return json({ rubric: await application().evaluations.rubrics.revise(body as unknown as ReviseRubricCommand) });
      case "create_check_suite":
        if (!hasOnly(body, ["action", "projectId", "name", "description", "content"])
          || !validId(body.projectId) || !boundedText(body.name, 120) || !boundedText(body.description, 1_000, true) || !isRecord(body.content)) return invalid();
        return json({ checkSuite: await application().evaluations.checkSuites.create(body as unknown as CreateCheckSuiteCommand) }, 201);
      case "revise_check_suite":
        if (!hasOnly(body, ["action", "checkSuiteId", "expectedRowVersion", "changeNote", "content"])
          || !validId(body.checkSuiteId) || !Number.isSafeInteger(body.expectedRowVersion) || (body.expectedRowVersion as number) < 0
          || !boundedText(body.changeNote, 500) || !isRecord(body.content)) return invalid();
        return json({ checkSuite: await application().evaluations.checkSuites.revise(body as unknown as ReviseCheckSuiteCommand) });
      case "create_dataset":
        if (!hasOnly(body, ["action", "projectId", "name", "description", "content"])
          || !validId(body.projectId) || !boundedText(body.name, 120) || !boundedText(body.description, 1_000, true) || !isRecord(body.content)) return invalid();
        return json({ dataset: await application().evaluations.datasets.create(body as unknown as CreateDatasetCommand) }, 201);
      case "revise_dataset":
        if (!hasOnly(body, ["action", "datasetId", "expectedRowVersion", "changeNote", "content"])
          || !validId(body.datasetId) || !Number.isSafeInteger(body.expectedRowVersion) || (body.expectedRowVersion as number) < 0
          || !boundedText(body.changeNote, 500) || !isRecord(body.content)) return invalid();
        return json({ dataset: await application().evaluations.datasets.revise(body as unknown as ReviseDatasetCommand) });
      case "register_target":
        if (!hasOnly(body, ["action", "projectId", "datasetVersionId", "caseId", "label", "source"])
          || !validId(body.projectId) || !validId(body.datasetVersionId) || !validId(body.caseId)
          || !boundedText(body.label, 160) || !validSource(body.source)) return invalid();
        return json({ target: await application().evaluations.targets.register(body as unknown as RegisterEvaluationTargetCommand) }, 201);
      case "append_manual_review":
        if (!hasOnly(body, ["action", "projectId", "targetId", "rubricVersionId", "rating", "passed", "notes", "evidence", "scores", "supersedesReviewId"])
          || !validId(body.projectId) || !validId(body.targetId) || !validId(body.rubricVersionId)
          || !Number.isSafeInteger(body.rating) || (body.rating as number) < 1 || (body.rating as number) > 5
          || typeof body.passed !== "boolean" || !boundedText(body.notes, 4_000, true)
          || !boundedText(body.evidence, 4_000) || !Array.isArray(body.scores) || body.scores.length > 32
          || !optionalId(body.supersedesReviewId)) return invalid();
        return json({ review: await application().evaluations.manualReviews.append(body as unknown as AppendManualReviewCommand) }, 201);
      case "execute_deterministic":
        if (!hasOnly(body, ["action", "projectId", "targetId", "rubricVersionId", "datasetVersionId", "caseId", "checkSuiteVersionId"])
          || !validId(body.projectId) || !validId(body.targetId) || !validId(body.rubricVersionId)
          || !validId(body.datasetVersionId) || !validId(body.caseId) || !validId(body.checkSuiteVersionId)) return invalid();
        return json({ result: await application().evaluations.deterministic.execute(body as unknown as ExecuteDeterministicCommand) }, 201);
      case "create_comparison":
        if (!hasOnly(body, ["action", "projectId", "name", "rubricVersionId", "datasetVersionId", "checkSuiteVersionId", "pairs"])
          || !validId(body.projectId) || !boundedText(body.name, 160) || !validId(body.rubricVersionId)
          || !validId(body.datasetVersionId) || !validId(body.checkSuiteVersionId) || !validPairs(body.pairs)) return invalid();
        return json({ comparison: await application().evaluations.comparisons.create(body as unknown as CreateComparisonCommand) }, 201);
      case "select_comparison":
        if (!hasOnly(body, ["action", "projectId", "comparisonId", "selection", "notes", "evidence", "supersedesSelectionId"])
          || !validId(body.projectId) || !validId(body.comparisonId)
          || !["baseline", "candidate", "tie", "neither"].includes(String(body.selection))
          || !boundedText(body.notes, 4_000, true) || !boundedText(body.evidence, 4_000)
          || !optionalId(body.supersedesSelectionId)) return invalid();
        return json({ selection: await application().evaluations.comparisonSelections.append(body as unknown as SelectComparisonCommand) }, 201);
      default:
        return invalid("That evaluation action does not exist.");
    }
  } catch (error) {
    if (error instanceof SyntaxError) return invalid("Evaluation actions must contain valid JSON.");
    return safeFailure(error);
  }
}
