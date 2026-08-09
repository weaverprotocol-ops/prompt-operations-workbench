import { randomUUID } from "node:crypto";

import { type NextRequest, NextResponse } from "next/server";

import { application } from "../../../../server/composition";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const MAX_BODY_BYTES = 65_536;
const PROVIDERS = new Set(["openai", "claude", "gemini"]);
const OUTPUT_KINDS = new Set(["text", "markdown", "json"]);
const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const VARIABLE_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;

type JsonRecord = Record<string, unknown>;

interface PromptVariable {
  name: string;
  description: string;
  required: boolean;
  defaultValue?: string;
}

interface PromptSpec {
  objective: string;
  task: string;
  role: string;
  constraints: string[];
  variables: PromptVariable[];
  outputFormat: { kind: "text" | "markdown" | "json"; instructions: string };
}

function json(body: unknown, status = 200): NextResponse {
  return NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

function invalid(message = "Check the prompt fields and try again."): NextResponse {
  return json({ error: { code: "INVALID_PROMPT_REQUEST", message } }, 400);
}

function safeFailure(error: unknown): NextResponse {
  const correlationId = randomUUID();
  const errorName = error instanceof Error ? error.name : "UnknownError";
  console.error("POW prompt request failed", { correlationId, errorType: errorName });

  if (errorName === "PromptConcurrencyError" || errorName === "ConcurrencyError") {
    return json(
      {
        error: {
          code: "PROMPT_REVISION_CONFLICT",
          message: "This prompt changed after you opened it. Reopen the prompt, review the latest revision, and try again.",
          correlationId,
        },
      },
      409,
    );
  }

  if (errorName === "NotFoundError" || errorName === "PromptNotFoundError") {
    return json(
      {
        error: {
          code: "PROMPT_NOT_FOUND",
          message: "That local prompt no longer exists. Refresh the project and choose another prompt.",
          correlationId,
        },
      },
      404,
    );
  }

  return json(
    {
      error: {
        code: "PROMPT_REQUEST_FAILED",
        message: "POW could not complete that prompt action. Your form was preserved; retry is safe.",
        correlationId,
      },
    },
    500,
  );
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

function optionalString(value: unknown, maximum: number): string | null {
  if (typeof value !== "string") return null;
  const clean = value.trim();
  return clean.length <= maximum ? clean : null;
}

function parseSpec(value: unknown): PromptSpec | null {
  if (!isRecord(value) || !hasOnly(value, ["objective", "task", "role", "constraints", "variables", "outputFormat"])) return null;

  const objective = cleanString(value.objective, 1, 4_000);
  const task = cleanString(value.task, 1, 12_000);
  const role = optionalString(value.role, 2_000);
  if (!objective || !task || role === null) return null;

  if (!Array.isArray(value.constraints) || value.constraints.length > 32) return null;
  const constraints = value.constraints.map((item) => cleanString(item, 1, 500));
  if (constraints.some((item) => item === null)) return null;

  if (!Array.isArray(value.variables) || value.variables.length > 32) return null;
  const variables: PromptVariable[] = [];
  const names = new Set<string>();
  for (const item of value.variables) {
    if (!isRecord(item) || !hasOnly(item, ["name", "description", "required", "defaultValue"])) return null;
    const name = cleanString(item.name, 1, 64);
    const description = cleanString(item.description, 1, 500);
    const defaultValue = item.defaultValue === undefined ? undefined : optionalString(item.defaultValue, 4_000);
    if (
      !name ||
      !VARIABLE_PATTERN.test(name) ||
      names.has(name) ||
      description === null ||
      typeof item.required !== "boolean" ||
      defaultValue === null
    ) return null;
    names.add(name);
    variables.push({
      name,
      description,
      required: item.required,
      ...(defaultValue ? { defaultValue } : {}),
    });
  }

  if (!isRecord(value.outputFormat) || !hasOnly(value.outputFormat, ["kind", "instructions"])) return null;
  const instructions = optionalString(value.outputFormat.instructions, 4_000);
  if (typeof value.outputFormat.kind !== "string" || !OUTPUT_KINDS.has(value.outputFormat.kind) || instructions === null) return null;

  return {
    objective,
    task,
    role,
    constraints: constraints as string[],
    variables,
    outputFormat: {
      kind: value.outputFormat.kind as "text" | "markdown" | "json",
      instructions,
    },
  };
}

function parsePreviewVariables(value: unknown, spec: PromptSpec): Record<string, string> | null {
  if (!isRecord(value) || Object.keys(value).length > 32) return null;
  const names = new Set(spec.variables.map((variable) => variable.name));
  const result: Record<string, string> = {};
  let bytes = 0;
  for (const [key, item] of Object.entries(value)) {
    if (!names.has(key) || typeof item !== "string" || item.length > 8_000) return null;
    bytes += Buffer.byteLength(item, "utf8");
    if (bytes > 32_000) return null;
    result[key] = item;
  }
  return result;
}

async function readBody(request: NextRequest): Promise<JsonRecord | NextResponse> {
  if (request.headers.get("content-type")?.split(";", 1)[0] !== "application/json") {
    return json({ error: { code: "UNSUPPORTED_MEDIA_TYPE", message: "Prompt actions must use JSON." } }, 415);
  }
  const declaredLength = Number.parseInt(request.headers.get("content-length") ?? "0", 10);
  if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES) {
    return json({ error: { code: "REQUEST_TOO_LARGE", message: "The prompt action is too large." } }, 413);
  }
  const body = await request.text();
  if (Buffer.byteLength(body, "utf8") > MAX_BODY_BYTES) {
    return json({ error: { code: "REQUEST_TOO_LARGE", message: "The prompt action is too large." } }, 413);
  }
  const parsed = JSON.parse(body) as unknown;
  return isRecord(parsed) ? parsed : invalid();
}

export async function GET(request: NextRequest): Promise<NextResponse> {
  const projectId = request.nextUrl.searchParams.get("projectId");
  const templateId = request.nextUrl.searchParams.get("templateId");
  if (request.nextUrl.searchParams.size !== 1 || Boolean(projectId) === Boolean(templateId)) {
    return invalid("Choose exactly one project or prompt to open.");
  }
  try {
    if (projectId && ID_PATTERN.test(projectId)) {
      return json({ prompts: await application().prompts.list(projectId) });
    }
    if (templateId && ID_PATTERN.test(templateId)) {
      return json({ prompt: await application().prompts.detail(templateId) });
    }
    return invalid("The project or prompt identifier is not valid.");
  } catch (error) {
    return safeFailure(error);
  }
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  try {
    const parsed = await readBody(request);
    if (parsed instanceof NextResponse) return parsed;
    const action = parsed.action;

    if (action === "create") {
      if (!hasOnly(parsed, ["action", "projectId", "name", "spec"])) return invalid();
      const projectId = cleanString(parsed.projectId, 1, 128);
      const name = cleanString(parsed.name, 1, 200);
      const spec = parseSpec(parsed.spec);
      if (!projectId || !ID_PATTERN.test(projectId) || !name || !spec) return invalid();
      return json({ prompt: await application().prompts.create({ projectId, name, spec }) }, 201);
    }

    if (action === "revise") {
      if (!hasOnly(parsed, ["action", "templateId", "expectedRowVersion", "spec", "changeNote"])) return invalid();
      const templateId = cleanString(parsed.templateId, 1, 128);
      const changeNote = cleanString(parsed.changeNote, 1, 500);
      const spec = parseSpec(parsed.spec);
      if (
        !templateId ||
        !ID_PATTERN.test(templateId) ||
        !Number.isSafeInteger(parsed.expectedRowVersion) ||
        (parsed.expectedRowVersion as number) < 0 ||
        !changeNote ||
        !spec
      ) return invalid();
      return json({
        prompt: await application().prompts.revise({
          templateId,
          expectedRowVersion: parsed.expectedRowVersion as number,
          spec,
          changeNote,
        }),
      });
    }

    if (action === "preview") {
      if (!hasOnly(parsed, ["action", "spec", "provider", "variables"])) return invalid();
      const spec = parseSpec(parsed.spec);
      if (!spec || typeof parsed.provider !== "string" || !PROVIDERS.has(parsed.provider)) return invalid();
      const variables = parsePreviewVariables(parsed.variables, spec);
      if (!variables) return invalid("Preview values must match the variables declared in the prompt.");
      return json({
        preview: await application().prompts.preview({
          spec,
          provider: parsed.provider as "openai" | "claude" | "gemini",
          variables,
        }),
      });
    }

    return invalid("Choose create, revise, or preview.");
  } catch (error) {
    if (error instanceof SyntaxError) return invalid("The prompt action must contain valid JSON.");
    return safeFailure(error);
  }
}
