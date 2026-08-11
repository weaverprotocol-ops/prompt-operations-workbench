import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { NextRequest } from "next/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// "server-only" unconditionally throws unless Next's own build pipeline strips it — outside that
// pipeline (a plain vitest run, as here) it must be stubbed so composition.ts can be imported.
vi.mock("server-only", () => ({}));

// The repo's first API route test file (M7 audit finding R10 — the M6 plan specified this coverage
// and it was never built). Calls the route's exported GET/POST directly, bypassing Next.js's own
// server pipeline (and therefore its middleware) entirely — the loopback/CSRF gate in front of every
// /api/v1 route is exercised separately by manual browser smoke testing, documented in the milestone
// handoff. What this file covers is the route handler's OWN logic: field validation, the 1 MiB body
// cap, the blanket `state` rejection, and error-class-to-HTTP-status mapping.

let dataDir: string;
let GET: typeof import("./route").GET;
let POST: typeof import("./route").POST;
let projectId: string;
let templateId: string;
let draftVersionId: string;

function jsonRequest(url: string, body: unknown, headers: Record<string, string> = {}): NextRequest {
  const text = JSON.stringify(body);
  return new NextRequest(new URL(url, "http://127.0.0.1:4000"), {
    method: "POST",
    body: text,
    headers: { "content-type": "application/json", "content-length": String(Buffer.byteLength(text, "utf8")), ...headers },
  });
}

/** Pads a well-formed action body with an extra, deliberately-unrecognized field so hasOnly() rejects it (400) rather than the byte-length check (413) — isolating exactly what the size boundary is proving. */
function paddedInvalidActionRequest(url: string, targetBytes: number): NextRequest {
  const base = { action: "generate_proposals", projectId, templateId, pricingProfileId: "openai:gpt-5-test", validationFailures: [], tokenEnvelopeMicrousd: null, padding: "" };
  const baseLength = Buffer.byteLength(JSON.stringify(base), "utf8");
  const paddingLength = Math.max(0, targetBytes - baseLength);
  const body = { ...base, padding: "x".repeat(paddingLength) };
  const text = JSON.stringify(body);
  // Byte length must land exactly on target; ASCII padding is 1 byte/char so this always converges.
  expect(Buffer.byteLength(text, "utf8")).toBe(targetBytes);
  return new NextRequest(new URL(url, "http://127.0.0.1:4000"), {
    method: "POST",
    body: text,
    headers: { "content-type": "application/json", "content-length": String(targetBytes) },
  });
}

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "pow-optimizer-route-"));
  process.env.POW_DATA_DIR = dataDir;
  // Provides the "openai:gpt-5-test" pricing profile the generate_proposals happy-path test below
  // resolves — no network credential is required to price a proposal, only a configured profile.
  process.env.POW_PROVIDER_PROFILES_JSON = JSON.stringify([
    { provider: "openai", model: "gpt-5-test", inputMicrousdPerMillion: 500, outputMicrousdPerMillion: 1_500, maxInputTokens: 100_000, maxOutputTokens: 4_096, supportsTemperature: true },
  ]);
  ({ GET, POST } = await import("./route"));
  const { application } = await import("../../../../server/composition");
  const project = await application().projects.create({ goal: "Optimizer route coverage", sensitivity: "internal" });
  projectId = project.id;
  const prompt = await application().prompts.create({
    projectId,
    name: "Route coverage analyst",
    spec: {
      objective: "Summarize approved evidence.", task: "Summarize the provided material.", role: "You are a careful analyst.",
      constraints: ["Never invent facts."], variables: [],
      outputFormat: { kind: "text", instructions: "Return plain text." },
    },
  });
  templateId = prompt.template.id;
  draftVersionId = prompt.currentVersion.id;
});

afterAll(() => {
  // Best-effort: the composition module's PowRepository is a process-lifetime singleton with no
  // exposed close(), so its SQLite file handle may still be open on Windows when this runs —
  // cleanup failing here must not fail the suite.
  try { rmSync(dataDir, { recursive: true, force: true }); } catch { /* left for the OS temp reaper */ }
});

describe("POST /api/v1/optimizer — body-level gates", () => {
  it("rejects a body containing `state` under any action", async () => {
    const response = await POST(jsonRequest("http://x/api/v1/optimizer", { action: "generate_proposals", state: "canonical" }));
    expect(response.status).toBe(400);
    const payload = await response.json() as { error: { code: string } };
    expect(payload.error.code).toBe("INVALID_OPTIMIZER_REQUEST");
  });

  it("accepts a body at exactly the 1 MiB cap (rejected downstream for other reasons, never for size)", async () => {
    const response = await POST(paddedInvalidActionRequest("http://x/api/v1/optimizer", 1_048_576));
    expect(response.status).not.toBe(413);
  });

  it("rejects a body one byte over the 1 MiB cap with 413", async () => {
    const response = await POST(paddedInvalidActionRequest("http://x/api/v1/optimizer", 1_048_577));
    expect(response.status).toBe(413);
  });

  it("rejects a non-JSON content type with 415", async () => {
    const response = await POST(new NextRequest(new URL("http://x/api/v1/optimizer"), {
      method: "POST", body: "action=generate_proposals", headers: { "content-type": "text/plain" },
    }));
    expect(response.status).toBe(415);
  });

  it("rejects an unknown action with 400", async () => {
    const response = await POST(jsonRequest("http://x/api/v1/optimizer", { action: "not_a_real_action" }));
    expect(response.status).toBe(400);
  });
});

describe("POST /api/v1/optimizer — error class .name reaches the client as its documented status (regression)", () => {
  // Every custom error class in @pow/optimizer-engine used to leave `.name` at the inherited
  // "Error" (a bare `class Foo extends Error {}` does not set `.name` to "Foo" — confirmed live
  // during M7 smoke testing), which silently misrouted every one of these through safeFailure's
  // default 500 branch instead of the status documented next to each errorName check below. This
  // drives a REAL RollbackIntegrityError through the full route — not a mock — and asserts the
  // client actually receives 409, not 500.
  it("a rollback target that was never canonical reaches the client as 409 OPTIMIZER_ROLLBACK_INVALID, not a generic 500", async () => {
    const response = await POST(jsonRequest("http://x/api/v1/optimizer", {
      action: "request_rollback", projectId, templateId, targetVersionId: draftVersionId,
      authorityRef: "local-user-rollback", weakeningAcknowledged: false,
    }));
    expect(response.status).toBe(409);
    const payload = await response.json() as { error: { code: string } };
    expect(payload.error.code).toBe("OPTIMIZER_ROLLBACK_INVALID");
  });
});

describe("POST /api/v1/optimizer — per-action field validation", () => {
  it("rejects run_experiment carrying the removed rubricEvidenceStatus field (M7: rubric evidence is server-resolved, never caller-supplied)", async () => {
    const response = await POST(jsonRequest("http://x/api/v1/optimizer", {
      action: "run_experiment", projectId, proposalSetId: "a".repeat(20), diffHash: "0".repeat(64),
      datasetVersionId: "a".repeat(20), checkSuiteVersionId: "a".repeat(20), pricingProfileId: "openai:gpt-5-test",
      rubricEvidenceStatus: "reviewed",
    }));
    expect(response.status).toBe(400);
  });

  it("accepts a null rollbackTargetVersionId on prepare_promotion at the field-validation layer (M7 bootstrap fix — the service resolves whether null is actually legal)", async () => {
    const response = await POST(jsonRequest("http://x/api/v1/optimizer", {
      action: "prepare_promotion", projectId, templateId, proposalSetId: "a".repeat(20), diffHash: "0".repeat(64),
      experimentId: "a".repeat(20), rollbackTargetVersionId: null,
    }));
    // Not 400: the body shape is accepted (null is a legal value for this field). It 404s because
    // proposalSetId/experimentId above are fabricated, not because null was rejected.
    expect(response.status).toBe(404);
  });

  it("rejects request_promotion missing rubricReviewId (must be explicitly present, null or a review id)", async () => {
    const response = await POST(jsonRequest("http://x/api/v1/optimizer", {
      action: "request_promotion", projectId, templateId, approvalId: "a".repeat(20), approvalHash: "0".repeat(64),
      weakeningAcknowledged: false, authorityRef: "local-user-review",
    }));
    expect(response.status).toBe(400);
  });

  it("rejects request_promotion whose legacy proposalSetId/diffHash/experimentId fields are no longer accepted (M7 two-phase flow)", async () => {
    const response = await POST(jsonRequest("http://x/api/v1/optimizer", {
      action: "request_promotion", projectId, templateId, proposalSetId: "a".repeat(20), diffHash: "0".repeat(64),
      experimentId: "a".repeat(20), rollbackTargetVersionId: "a".repeat(20),
      weakeningAcknowledged: false, authorityRef: "local-user-review", rubricReviewId: null,
    }));
    expect(response.status).toBe(400);
  });

  it("rejects request_rollback missing weakeningAcknowledged", async () => {
    const response = await POST(jsonRequest("http://x/api/v1/optimizer", {
      action: "request_rollback", projectId, templateId, targetVersionId: "a".repeat(20), authorityRef: "local-user-rollback",
    }));
    expect(response.status).toBe(400);
  });
});

describe("POST /api/v1/optimizer — generate_proposals happy path and real orchestration", () => {
  it("generates a proposal set for a real project and template end to end", async () => {
    const response = await POST(jsonRequest("http://x/api/v1/optimizer", {
      action: "generate_proposals", projectId, templateId, pricingProfileId: "openai:gpt-5-test",
      validationFailures: [{ caseId: "x", checkId: "no_fabrication", checkType: "banned_phrases", summary: "s", detail: "fabricated" }],
      tokenEnvelopeMicrousd: null,
    }));
    expect(response.status).toBe(201);
    const payload = await response.json() as { proposalSet: { id: string; set: { proposals: unknown[] } } };
    expect(payload.proposalSet.set.proposals).toHaveLength(1);

    // And it is now visible through the queue.
    const queueResponse = await GET(new NextRequest(new URL(`http://x/api/v1/optimizer?action=candidate_review_queue&templateId=${templateId}`)));
    expect(queueResponse.status).toBe(200);
    const queue = await queueResponse.json() as { queue: { proposalSets: Array<{ id: string }> } };
    expect(queue.queue.proposalSets.some((set) => set.id === payload.proposalSet.id)).toBe(true);
  });
});

describe("GET /api/v1/optimizer — query validation and error mapping", () => {
  it("rejects an extra, unrecognized query parameter", async () => {
    const response = await GET(new NextRequest(new URL(`http://x/api/v1/optimizer?action=candidate_review_queue&templateId=${templateId}&extra=1`)));
    expect(response.status).toBe(400);
  });

  it("rejects an unknown GET action", async () => {
    const response = await GET(new NextRequest(new URL("http://x/api/v1/optimizer?action=not_a_real_action")));
    expect(response.status).toBe(400);
  });

  it("maps a not-found template to 404 with a safe, correlation-bearing error body", async () => {
    const response = await GET(new NextRequest(new URL(`http://x/api/v1/optimizer?action=candidate_review_queue&templateId=${"a".repeat(20)}`)));
    expect(response.status).toBe(404);
    const payload = await response.json() as { error: { code: string; correlationId: string } };
    expect(payload.error.code).toBe("OPTIMIZER_NOT_FOUND");
    expect(payload.error.correlationId).toEqual(expect.any(String));
  });
});
