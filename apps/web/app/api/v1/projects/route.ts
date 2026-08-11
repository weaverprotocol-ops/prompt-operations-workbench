import { randomUUID } from "node:crypto";

import { type NextRequest, NextResponse } from "next/server";

import { application } from "../../../../server/composition";
import {
  csrfForSession,
  issueSession,
  SESSION_COOKIE,
  sessionIsValid,
} from "../../../../server/security";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const SENSITIVITIES = new Set(["public", "internal", "confidential", "restricted"]);

function projectError(code: string, message: string, correlationId: string, status: number): NextResponse {
  return NextResponse.json(
    { error: { code, message, correlationId } },
    { status, headers: { "Cache-Control": "no-store" } },
  );
}

function safeFailure(error: unknown): NextResponse {
  const correlationId = randomUUID();
  const errorName = error instanceof Error ? error.name : "UnknownError";
  console.error("POW project request failed", { correlationId, errorType: errorName });

  // Without this mapping every failure — including a caller's own invalid payload
  // or a stale write — surfaced as a 500, so a client could not tell a rejected
  // request from a server fault. This mirrors the optimizer route's mapping.
  if (["ProjectNotFoundError", "NotFoundError"].includes(errorName)) {
    return projectError("PROJECT_NOT_FOUND", "That project was not found.", correlationId, 404);
  }
  if (["ProjectConcurrencyError", "RevisionConflictError"].includes(errorName)) {
    return projectError(
      "PROJECT_CONFLICT",
      "This project changed since you loaded it. Refresh and re-apply your edit.",
      correlationId,
      409,
    );
  }
  if (["ZodError", "PersistenceError"].includes(errorName)) {
    return projectError(
      "PROJECT_REJECTED",
      "That brief failed its completeness checks and was not saved.",
      correlationId,
      409,
    );
  }
  return projectError(
    "PROJECT_REQUEST_FAILED",
    "POW could not save that project. Your form was preserved; retry is safe.",
    correlationId,
    500,
  );
}

export async function GET(request: NextRequest): Promise<NextResponse> {
  try {
    const pow = application();
    const [projects, health] = await Promise.all([pow.projects.list(), pow.health()]);
    const currentCookie = request.cookies.get(SESSION_COOKIE)?.value;
    const session = sessionIsValid(currentCookie)
      ? { cookieValue: currentCookie, csrfToken: csrfForSession(currentCookie) }
      : issueSession();
    const response = NextResponse.json(
      { projects, csrfToken: session.csrfToken, health },
      { headers: { "Cache-Control": "no-store" } },
    );
    if (session.cookieValue !== currentCookie) {
      response.cookies.set(SESSION_COOKIE, session.cookieValue, {
        httpOnly: true,
        sameSite: "strict",
        path: "/",
      });
    }
    return response;
  } catch (error) {
    return safeFailure(error);
  }
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  try {
    if (request.headers.get("content-type")?.split(";", 1)[0] !== "application/json") {
      return NextResponse.json(
        { error: { code: "UNSUPPORTED_MEDIA_TYPE", message: "Project drafts must use JSON." } },
        { status: 415, headers: { "Cache-Control": "no-store" } },
      );
    }
    const contentLength = Number.parseInt(request.headers.get("content-length") ?? "0", 10);
    if (Number.isFinite(contentLength) && contentLength > 16_384) {
      return NextResponse.json(
        { error: { code: "REQUEST_TOO_LARGE", message: "The project draft is too large." } },
        { status: 413, headers: { "Cache-Control": "no-store" } },
      );
    }
    const body = await request.text();
    if (Buffer.byteLength(body, "utf8") > 16_384) {
      return NextResponse.json(
        { error: { code: "REQUEST_TOO_LARGE", message: "The project draft is too large." } },
        { status: 413, headers: { "Cache-Control": "no-store" } },
      );
    }
    const value = JSON.parse(body) as unknown;
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      return invalidProject();
    }
    const input = value as Record<string, unknown>;
    const action = typeof input.action === "string" ? input.action : "create";

    // Handle appendBrief action
    if (action === "appendBrief") {
      const projectId = typeof input.projectId === "string" ? input.projectId : "";
      const expectedRowVersion = typeof input.expectedRowVersion === "number" ? input.expectedRowVersion : -1;
      const changeNote = typeof input.changeNote === "string" ? input.changeNote.trim() : "Updated brief";
      const brief = input.brief && typeof input.brief === "object" && !Array.isArray(input.brief) ? (input.brief as Record<string, unknown>) : null;

      if (!projectId || expectedRowVersion < 0 || !brief) {
        return NextResponse.json(
          {
            error: {
              code: "INVALID_BRIEF_REQUEST",
              message: "Provide projectId, expectedRowVersion, and brief payload.",
            },
          },
          { status: 400, headers: { "Cache-Control": "no-store" } },
        );
      }

      try {
        const pow = application();
        const project = await pow.projects.appendBrief({
          projectId,
          expectedRowVersion,
          brief,
          changeNote,
        });
        return NextResponse.json(
          { project },
          { status: 200, headers: { "Cache-Control": "no-store" } },
        );
      } catch (error) {
        return safeFailure(error);
      }
    }

    // Handle create action (default)
    const unknownFields = Object.keys(input).filter(
      (key) => key !== "action" && key !== "goal" && key !== "title" && key !== "sensitivity",
    );
    const goal = typeof input.goal === "string" ? input.goal.trim() : "";
    const title = typeof input.title === "string" ? input.title.trim() : undefined;
    const sensitivity = typeof input.sensitivity === "string" ? input.sensitivity : "";
    if (
      goal.length < 1 ||
      goal.length > 4000 ||
      unknownFields.length > 0 ||
      (title !== undefined && (title.length < 1 || title.length > 200)) ||
      !SENSITIVITIES.has(sensitivity)
    ) {
      return invalidProject();
    }
    const project = await application().projects.create({
      goal,
      ...(title ? { title } : {}),
      sensitivity: sensitivity as "public" | "internal" | "confidential" | "restricted",
    });
    return NextResponse.json(
      { project },
      { status: 201, headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    if (error instanceof SyntaxError) return invalidProject();
    return safeFailure(error);
  }
}

function invalidProject(): NextResponse {
  return NextResponse.json(
    {
      error: {
        code: "INVALID_PROJECT",
        message: "Add a goal, use a valid privacy label, and keep the title and goal within their limits.",
      },
    },
    { status: 400, headers: { "Cache-Control": "no-store" } },
  );
}
