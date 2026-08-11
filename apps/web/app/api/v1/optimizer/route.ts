import { randomUUID } from "node:crypto";

import { type NextRequest, NextResponse } from "next/server";

import type {
  GenerateProposalsCommand,
  PreparePromotionCommand,
  RecordDecisionCommand,
  RequestPromotionCommand,
  RequestRollbackCommand,
  RunExperimentCommand,
} from "@pow/application";

import { application } from "../../../../server/composition";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// A legitimate candidate spec can exceed 256 KiB (an examples module alone permits ~480 KB), so
// the optimizer route's body cap is larger than the other /api/v1 routes'.
const MAX_BODY_BYTES = 1_048_576;
const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const HASH_PATTERN = /^[0-9a-f]{64}$/;
type JsonRecord = Record<string, unknown>;

function json(body: unknown, status = 200): NextResponse {
  return NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

function invalid(message = "Check the optimizer fields and try again."): NextResponse {
  return json({ error: { code: "INVALID_OPTIMIZER_REQUEST", message } }, 400);
}

function safeFailure(error: unknown): NextResponse {
  const correlationId = randomUUID();
  const errorName = error instanceof Error ? error.name : "UnknownError";
  console.error("POW optimizer request failed", { correlationId, errorType: errorName });
  if (["OptimizerNotFoundError", "NotFoundError", "PromptNotFoundError"].includes(errorName)) {
    return json({ error: { code: "OPTIMIZER_NOT_FOUND", message: "That project-scoped optimizer record was not found.", correlationId } }, 404);
  }
  if (errorName === "StalePromotionApprovalError") {
    return json({ error: { code: "OPTIMIZER_STALE_APPROVAL", message: "The prompt changed since this approval was reviewed. Re-review is required — retrying will not help.", correlationId } }, 409);
  }
  if (errorName === "PromotionBlockedError") {
    return json({ error: { code: "OPTIMIZER_PROMOTION_BLOCKED", message: "Promotion is blocked until every required gate passes.", correlationId } }, 422);
  }
  if (["ProtectedPathViolationError", "UnsafeMonotoneChangeError"].includes(errorName)) {
    return json({ error: { code: "OPTIMIZER_PROTECTED_CHANGE", message: "That change touches a protected or unsafe field and cannot be proposed.", correlationId } }, 422);
  }
  if (errorName === "RollbackIntegrityError") {
    return json({ error: { code: "OPTIMIZER_ROLLBACK_INVALID", message: "That version cannot be used as a rollback target.", correlationId } }, 409);
  }
  if (["OptimizerConflictError", "RevisionConflictError"].includes(errorName)) {
    return json({ error: { code: "OPTIMIZER_CONFLICT", message: "The optimizer state changed. Refresh and try again.", correlationId } }, 409);
  }
  if (["OptimizerValidationError", "EmptyProposalError", "PersistenceError", "ZodError"].includes(errorName)) {
    return json({ error: { code: "OPTIMIZER_REJECTED", message: "The optimizer request failed its integrity or completeness checks.", correlationId } }, 409);
  }
  if (errorName === "ProviderConfigurationError") {
    return json({ error: { code: "OPTIMIZER_PROVIDER_UNAVAILABLE", message: "Provider pricing profiles are missing or invalid.", correlationId } }, 409);
  }
  return json({ error: { code: "OPTIMIZER_FAILED", message: "The optimizer operation failed safely; no project content was logged.", correlationId } }, 500);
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

function validHash(value: unknown): value is string {
  return typeof value === "string" && HASH_PATTERN.test(value);
}

function boundedText(value: unknown, maximum: number, nullable = false): value is string | null {
  return (nullable && value === null) || (typeof value === "string" && value.trim().length > 0 && value.length <= maximum);
}

async function readBody(request: NextRequest): Promise<JsonRecord | NextResponse> {
  if (request.headers.get("content-type")?.split(";", 1)[0] !== "application/json") {
    return json({ error: { code: "UNSUPPORTED_MEDIA_TYPE", message: "Optimizer actions must use JSON." } }, 415);
  }
  const declared = Number.parseInt(request.headers.get("content-length") ?? "0", 10);
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    return json({ error: { code: "REQUEST_TOO_LARGE", message: "The optimizer action is too large." } }, 413);
  }
  const text = await request.text();
  if (Buffer.byteLength(text, "utf8") > MAX_BODY_BYTES) {
    return json({ error: { code: "REQUEST_TOO_LARGE", message: "The optimizer action is too large." } }, 413);
  }
  const parsed = JSON.parse(text) as unknown;
  if (!isRecord(parsed)) return invalid();
  // The optimizer never accepts a caller-supplied lifecycle state under any action — that is
  // decided exclusively inside packages/application/src/optimizer-service.ts.
  if (Object.hasOwn(parsed, "state")) return invalid("Optimizer requests may not set a prompt lifecycle state directly.");
  return parsed;
}

function exactQuery(request: NextRequest, names: readonly string[]): boolean {
  const allowed = new Set(names);
  return [...request.nextUrl.searchParams.keys()].every((key) => allowed.has(key));
}

export async function GET(request: NextRequest): Promise<NextResponse> {
  const action = request.nextUrl.searchParams.get("action") ?? "candidate_review_queue";
  const templateId = request.nextUrl.searchParams.get("templateId");
  const id = request.nextUrl.searchParams.get("id");
  const proposalSetId = request.nextUrl.searchParams.get("proposalSetId");
  try {
    switch (action) {
      case "candidate_review_queue":
        if (!exactQuery(request, ["action", "templateId"]) || !validId(templateId)) return invalid();
        return json({ queue: await application().optimizer.candidateReviewQueue(templateId) });
      case "proposal_sets":
        if (!exactQuery(request, ["action", "templateId"]) || !validId(templateId)) return invalid();
        return json({ proposalSets: await application().optimizer.proposalSets.list(templateId) });
      case "proposal_set":
        if (!exactQuery(request, ["action", "id"]) || !validId(id)) return invalid();
        return json({ proposalSet: await application().optimizer.proposalSets.get(id) });
      case "decisions":
        if (!exactQuery(request, ["action", "proposalSetId"]) || !validId(proposalSetId)) return invalid();
        return json({ decisions: await application().optimizer.decisions.list(proposalSetId) });
      case "experiments":
        if (!exactQuery(request, ["action", "proposalSetId"]) || !validId(proposalSetId)) return invalid();
        return json({ experiments: await application().optimizer.experiments.list(proposalSetId) });
      case "experiment":
        if (!exactQuery(request, ["action", "id"]) || !validId(id)) return invalid();
        return json({ experiment: await application().optimizer.experiments.get(id) });
      case "promotions":
        if (!exactQuery(request, ["action", "templateId"]) || !validId(templateId)) return invalid();
        return json({ promotions: await application().optimizer.promotions.list(templateId) });
      case "canonical_version":
        if (!exactQuery(request, ["action", "templateId"]) || !validId(templateId)) return invalid();
        return json({ canonicalVersionId: await application().optimizer.promotions.canonicalVersionId(templateId) });
      default:
        return invalid("That optimizer action does not exist.");
    }
  } catch (error) {
    return safeFailure(error);
  }
}

function validValidationFailures(value: unknown): value is JsonRecord[] {
  return Array.isArray(value) && value.length <= 256 && value.every((failure) =>
    isRecord(failure) && hasOnly(failure, ["caseId", "checkId", "checkType", "summary", "detail"])
      && boundedText(failure.caseId, 64) && boundedText(failure.checkId, 64) && boundedText(failure.checkType, 64)
      && boundedText(failure.summary, 500) && boundedText(failure.detail, 500, true));
}

function validTokenEnvelope(value: unknown): value is number | null {
  return value === null || (Number.isSafeInteger(value) && (value as number) > 0 && (value as number) <= 1_000_000_000);
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  try {
    const body = await readBody(request);
    if (body instanceof NextResponse) return body;
    switch (body.action) {
      case "generate_proposals":
        if (!hasOnly(body, ["action", "projectId", "templateId", "pricingProfileId", "validationFailures", "tokenEnvelopeMicrousd"])
          || !validId(body.projectId) || !validId(body.templateId) || !boundedText(body.pricingProfileId, 300)
          || !validValidationFailures(body.validationFailures) || !validTokenEnvelope(body.tokenEnvelopeMicrousd)) return invalid();
        return json({ proposalSet: await application().optimizer.proposalSets.generate(body as unknown as GenerateProposalsCommand) }, 201);

      case "record_decision":
        if (!hasOnly(body, ["action", "projectId", "proposalSetId", "diffHash", "decision", "notes", "evidence"])
          || !validId(body.projectId) || !validId(body.proposalSetId) || !validHash(body.diffHash)
          || !["accepted", "rejected"].includes(String(body.decision))
          || !boundedText(body.notes, 2_000, true) || !boundedText(body.evidence, 2_000)) return invalid();
        return json({ decision: await application().optimizer.decisions.record(body as unknown as RecordDecisionCommand) }, 201);

      case "run_experiment":
        // rubricEvidenceStatus is deliberately not an accepted field (M7): rubric evidence is now
        // resolved server-side from real ManualReview state, never a caller-supplied claim taken at
        // experiment-creation time (a target cannot have been reviewed before it exists).
        if (!hasOnly(body, ["action", "projectId", "proposalSetId", "diffHash", "datasetVersionId", "checkSuiteVersionId", "pricingProfileId"])
          || !validId(body.projectId) || !validId(body.proposalSetId) || !validHash(body.diffHash)
          || !validId(body.datasetVersionId) || !validId(body.checkSuiteVersionId) || !boundedText(body.pricingProfileId, 300)) return invalid();
        return json({ experiment: await application().optimizer.experiments.run(body as unknown as RunExperimentCommand) }, 201);

      case "prepare_promotion":
        // Two-phase promotion (M7): captures the exact facts a human is about to approve as a
        // persisted, hash-identified draft. The UI must render the returned diff/weakening paths
        // and echo the returned approvalHash back on request_promotion — see that action's comment.
        // rollbackTargetVersionId may be null, but only ever validates for a template's genuine
        // first-ever promotion — storage independently re-checks that live, it is not trusted here
        // (M7 bootstrap fix).
        if (!hasOnly(body, ["action", "projectId", "templateId", "proposalSetId", "diffHash", "experimentId", "rollbackTargetVersionId"])
          || !validId(body.projectId) || !validId(body.templateId) || !validId(body.proposalSetId) || !validHash(body.diffHash)
          || !validId(body.experimentId) || !(body.rollbackTargetVersionId === null || validId(body.rollbackTargetVersionId))) return invalid();
        return json({ approval: await application().optimizer.promotions.prepare(body as unknown as PreparePromotionCommand) }, 201);

      case "request_promotion":
        // approvalId/approvalHash must be exactly what prepare_promotion returned — the server
        // re-derives and compares against live state itself, never trusting proposalSetId/diffHash/
        // experimentId/rollbackTargetVersionId supplied directly here (M7 audit finding R4).
        if (!hasOnly(body, ["action", "projectId", "templateId", "approvalId", "approvalHash", "weakeningAcknowledged", "authorityRef", "rubricReviewId"])
          || !validId(body.projectId) || !validId(body.templateId) || !validId(body.approvalId) || !validHash(body.approvalHash)
          || typeof body.weakeningAcknowledged !== "boolean" || !boundedText(body.authorityRef, 200)
          || !(body.rubricReviewId === null || validId(body.rubricReviewId))) return invalid();
        return json({ promotion: await application().optimizer.promotions.request(body as unknown as RequestPromotionCommand) }, 201);

      case "request_rollback":
        // weakeningAcknowledged mirrors promotion's own gate: rollback discloses, but never
        // silently reinstates, a weaker prior state relative to the current head (M7 finding R5).
        if (!hasOnly(body, ["action", "projectId", "templateId", "targetVersionId", "authorityRef", "weakeningAcknowledged"])
          || !validId(body.projectId) || !validId(body.templateId) || !validId(body.targetVersionId) || !boundedText(body.authorityRef, 200)
          || typeof body.weakeningAcknowledged !== "boolean") return invalid();
        return json({ rollback: await application().optimizer.promotions.rollback(body as unknown as RequestRollbackCommand) }, 201);

      default:
        return invalid("That optimizer action does not exist.");
    }
  } catch (error) {
    if (error instanceof SyntaxError) return invalid("Optimizer actions must contain valid JSON.");
    return safeFailure(error);
  }
}
