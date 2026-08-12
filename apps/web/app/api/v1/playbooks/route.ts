import { randomUUID } from "node:crypto";

import { type NextRequest, NextResponse } from "next/server";

import { application } from "../../../../server/composition";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const MAX_BODY_BYTES = 4_096;
const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

type JsonRecord = Record<string, unknown>;

function json(body: unknown, status = 200): NextResponse {
  return NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

function invalid(message = "Choose a project and a playbook, then try again."): NextResponse {
  return json({ error: { code: "INVALID_PLAYBOOK_REQUEST", message } }, 400);
}

function safeFailure(error: unknown): NextResponse {
  const correlationId = randomUUID();
  const errorName = error instanceof Error ? error.name : "UnknownError";
  console.error("POW playbook request failed", { correlationId, errorType: errorName });
  if (errorName === "PlaybookNotFoundError") {
    return json({ error: { code: "PLAYBOOK_NOT_FOUND", message: "That starter playbook is not part of this POW build.", correlationId } }, 404);
  }
  if (["PromptNotFoundError", "WorkflowNotFoundError", "NotFoundError"].includes(errorName)) {
    return json({ error: { code: "PROJECT_NOT_FOUND", message: "That local project no longer exists. Refresh and choose another.", correlationId } }, 404);
  }
  if (["ZodError", "PersistenceError"].includes(errorName)) {
    return json({ error: { code: "PLAYBOOK_REJECTED", message: "That playbook could not be copied into this project. Nothing was added.", correlationId } }, 409);
  }
  return json({ error: { code: "PLAYBOOK_REQUEST_FAILED", message: "POW could not copy that playbook. Nothing was added to your project.", correlationId } }, 500);
}

function isRecord(value: unknown): value is JsonRecord {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function hasOnly(record: JsonRecord, keys: readonly string[]): boolean {
  const allowed = new Set(keys);
  return Object.keys(record).every((key) => allowed.has(key));
}

function cleanString(value: unknown, minimum: number, maximum: number): string | null {
  if (typeof value !== "string") return null;
  const clean = value.trim();
  return clean.length >= minimum && clean.length <= maximum ? clean : null;
}

async function readBody(request: NextRequest): Promise<JsonRecord | NextResponse> {
  if (request.headers.get("content-type")?.split(";", 1)[0] !== "application/json") {
    return json({ error: { code: "UNSUPPORTED_MEDIA_TYPE", message: "Playbook actions must use JSON." } }, 415);
  }
  const declared = Number.parseInt(request.headers.get("content-length") ?? "0", 10);
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    return json({ error: { code: "REQUEST_TOO_LARGE", message: "The playbook action is too large." } }, 413);
  }
  const text = await request.text();
  if (Buffer.byteLength(text, "utf8") > MAX_BODY_BYTES) {
    return json({ error: { code: "REQUEST_TOO_LARGE", message: "The playbook action is too large." } }, 413);
  }
  const parsed = JSON.parse(text) as unknown;
  return isRecord(parsed) ? parsed : invalid();
}

export function GET(request: NextRequest): NextResponse {
  if (request.nextUrl.searchParams.size !== 0) return invalid("The playbook catalog takes no parameters.");
  try {
    return json({ playbooks: application().playbooks.catalog() });
  } catch (error) {
    return safeFailure(error);
  }
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  try {
    const body = await readBody(request);
    if (body instanceof NextResponse) return body;
    if (body.action !== "materialize") return invalid("Choose materialize.");
    if (!hasOnly(body, ["action", "projectId", "playbookId"])) return invalid();
    const projectId = cleanString(body.projectId, 1, 128);
    const playbookId = cleanString(body.playbookId, 1, 128);
    if (!projectId || !ID_PATTERN.test(projectId) || !playbookId || !ID_PATTERN.test(playbookId)) return invalid();
    return json({ result: await application().playbooks.materialize({ projectId, playbookId }) }, 201);
  } catch (error) {
    if (error instanceof SyntaxError) return invalid("The playbook action must contain valid JSON.");
    return safeFailure(error);
  }
}
