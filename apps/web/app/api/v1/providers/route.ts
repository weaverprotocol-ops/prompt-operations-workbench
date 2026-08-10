import { randomUUID } from "node:crypto";

import { type NextRequest, NextResponse } from "next/server";

import { application } from "../../../../server/composition";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const MAX_BODY_BYTES = 131_072;
const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const PROFILE_PATTERN = /^(openai|anthropic):[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const VARIABLE_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;
type JsonRecord = Record<string, unknown>;

function json(body: unknown, status = 200): NextResponse {
  return NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

function invalid(message = "Check the provider dispatch fields and build a fresh review."): NextResponse {
  return json({ error: { code: "INVALID_PROVIDER_REQUEST", message } }, 400);
}

function safeFailure(error: unknown): NextResponse {
  const correlationId = randomUUID();
  const errorName = error instanceof Error ? error.name : "UnknownError";
  console.error("POW provider dispatch failed", { correlationId, errorType: errorName });
  if (errorName === "ProviderConfigurationError") {
    return json({ error: { code: "PROVIDER_NOT_CONFIGURED", message: "Provider dispatch is disabled until a valid server-side profile and credential handle are configured.", correlationId } }, 503);
  }
  if (["ProviderPlanError", "PromptNotFoundError", "NotFoundError", "PromptVariableResolutionError", "ZodError"].includes(errorName)) {
    return json({ error: { code: "PROVIDER_PLAN_REJECTED", message: "The exact-send plan is invalid, expired, changed, or already used. Build a fresh review.", correlationId } }, 409);
  }
  if (["RevisionConflictError", "PersistenceError", "ProviderDispatchError"].includes(errorName)) {
    return json({ error: { code: "PROVIDER_CONSENT_CONFLICT", message: "Dispatch consent could not be consumed safely. Build a fresh exact-send review.", correlationId } }, 409);
  }
  return json({ error: { code: "PROVIDER_REQUEST_FAILED", message: "Provider dispatch failed safely. No credential or raw provider response was exposed.", correlationId } }, 500);
}

function isRecord(value: unknown): value is JsonRecord {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function hasOnly(value: JsonRecord, keys: readonly string[]): boolean {
  const allowed = new Set(keys);
  return Object.keys(value).every((key) => allowed.has(key));
}

async function readBody(request: NextRequest): Promise<JsonRecord | NextResponse> {
  if (request.headers.get("content-type")?.split(";", 1)[0] !== "application/json") {
    return json({ error: { code: "UNSUPPORTED_MEDIA_TYPE", message: "Provider actions must use JSON." } }, 415);
  }
  const declared = Number.parseInt(request.headers.get("content-length") ?? "0", 10);
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return json({ error: { code: "REQUEST_TOO_LARGE", message: "The provider action is too large." } }, 413);
  const text = await request.text();
  if (Buffer.byteLength(text, "utf8") > MAX_BODY_BYTES) return json({ error: { code: "REQUEST_TOO_LARGE", message: "The provider action is too large." } }, 413);
  const parsed = JSON.parse(text) as unknown;
  return isRecord(parsed) ? parsed : invalid();
}

function parseVariables(value: unknown): Record<string, string> | null {
  if (!isRecord(value) || Object.keys(value).length > 64) return null;
  const result: Record<string, string> = {};
  let bytes = 0;
  for (const [name, item] of Object.entries(value)) {
    if (!VARIABLE_PATTERN.test(name) || typeof item !== "string" || item.length > 8_000) return null;
    bytes += Buffer.byteLength(item, "utf8");
    if (bytes > 64_000) return null;
    result[name] = item;
  }
  return result;
}

export async function GET(request: NextRequest): Promise<NextResponse> {
  const projectId = request.nextUrl.searchParams.get("projectId");
  if (request.nextUrl.searchParams.size > 1 || (projectId !== null && !ID_PATTERN.test(projectId))) return invalid("The project identifier is invalid.");
  try {
    return json(await application().providers.status(projectId ?? undefined));
  } catch (error) {
    return safeFailure(error);
  }
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  try {
    const body = await readBody(request);
    if (body instanceof NextResponse) return body;
    if (body.action === "plan") {
      if (!hasOnly(body, ["action", "promptVersionId", "profileId", "variables", "contextManifestId", "maxOutputTokens", "approvedBudgetMicrousd"])) return invalid();
      const variables = parseVariables(body.variables);
      if (typeof body.promptVersionId !== "string" || !ID_PATTERN.test(body.promptVersionId)
        || typeof body.profileId !== "string" || !PROFILE_PATTERN.test(body.profileId)
        || (body.contextManifestId !== null && (typeof body.contextManifestId !== "string" || !/^[a-f0-9]{64}$/.test(body.contextManifestId)))
        || !variables || !Number.isSafeInteger(body.maxOutputTokens) || (body.maxOutputTokens as number) < 1 || (body.maxOutputTokens as number) > 1_000_000
        || !Number.isSafeInteger(body.approvedBudgetMicrousd) || (body.approvedBudgetMicrousd as number) < 0 || (body.approvedBudgetMicrousd as number) > 1_000_000_000) return invalid();
      return json({ plan: await application().providers.plan({
        promptVersionId: body.promptVersionId,
        profileId: body.profileId,
        variables,
        contextManifestId: body.contextManifestId as string | null,
        maxOutputTokens: body.maxOutputTokens as number,
        approvedBudgetMicrousd: body.approvedBudgetMicrousd as number,
      }) }, 201);
    }
    if (body.action === "execute") {
      if (!hasOnly(body, ["action", "planId", "consentHash"]) || typeof body.planId !== "string" || !ID_PATTERN.test(body.planId)
        || typeof body.consentHash !== "string" || !/^[a-f0-9]{64}$/.test(body.consentHash)) return invalid();
      return json({ outcome: await application().providers.execute({ planId: body.planId, consentHash: body.consentHash }) });
    }
    return invalid("Choose plan or execute.");
  } catch (error) {
    if (error instanceof SyntaxError) return invalid("Provider actions must contain valid JSON.");
    return safeFailure(error);
  }
}
