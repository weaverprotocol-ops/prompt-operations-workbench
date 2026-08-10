import { describe, expect, it, vi } from "vitest";

import {
  ProviderDispatchError,
  createProviderRegistry,
  dispatchProvider,
  estimateInputTokens,
  makeProviderDispatchPlan,
  providerConsentHash,
  providerDispatchPlanHash,
  providerRequestBodyBytes,
  providerRequestPreviewBytes,
  renderProviderRequestPreview,
  validateProviderDispatch,
  type ModelProfile,
  type ProviderDispatchPlan,
  type ProviderDispatchPlanInput,
  type ProviderHttpRequest,
  type ProviderId,
  type ProviderTransport,
} from "./index.js";

const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);
const HASH_C = "c".repeat(64);
const PLAN_ID = "018f47a2-4b7c-7abc-8def-0123456789ab";
const TEMPLATE_ID = "018f47a2-4b7c-7abc-8def-0123456789ac";
const VERSION_ID = "018f47a2-4b7c-7abc-8def-0123456789ad";
const WORKFLOW_ID = "018f47a2-4b7c-7abc-8def-0123456789ae";
const CREATED_AT = "2026-08-09T06:00:00.000Z";
const EXPIRES_AT = "2026-08-09T06:05:00.000Z";
const NOW = "2026-08-09T06:01:00.000Z";
const SECRET = "super-secret-provider-key";

const profiles: readonly ModelProfile[] = [
  {
    provider: "openai", model: "openai-test", credential: { provider: "openai", environmentVariable: "OPENAI_API_KEY" },
    inputMicrousdPerMillionTokens: 1_000_000, outputMicrousdPerMillionTokens: 2_000_000,
    maxInputTokens: 100_000, maxOutputTokens: 1_000, allowedTools: [], supportsTemperature: true,
  },
  {
    provider: "anthropic", model: "anthropic-test", credential: { provider: "anthropic", environmentVariable: "ANTHROPIC_API_KEY" },
    inputMicrousdPerMillionTokens: 1_000_000, outputMicrousdPerMillionTokens: 3_000_000,
    maxInputTokens: 100_000, maxOutputTokens: 1_000, allowedTools: [], supportsTemperature: true,
  },
];
const registry = createProviderRegistry(profiles);

const contract = {
  kind: "text" as const,
  format: "plain" as const,
  instructions: "Return bounded plain text.",
  minLength: 1,
  maxLength: 1_000,
  forbiddenSubstrings: [] as string[],
};

const inputFor = (provider: ProviderId): ProviderDispatchPlanInput => ({
  schemaVersion: "1.0.0",
  provider,
  model: provider === "openai" ? "openai-test" : "anthropic-test",
  prompt: { templateId: TEMPLATE_ID, versionId: VERSION_ID, versionHash: HASH_A },
  workflow: { versionId: WORKFLOW_ID, versionHash: HASH_B },
  context: { manifestId: HASH_C, manifestHash: HASH_C, itemHashes: [HASH_A, HASH_B] },
  renderedDeveloperInstructions: "Follow the approved system rules.",
  renderedUserInput: "Untrusted context and the user's question.",
  settings: { maxOutputTokens: 100, temperatureBps: 2_500, timeoutMs: 10_000 },
  tools: [],
  policy: { networkAccess: "provider_only", writeActions: "forbidden", rawResponseRetention: "forbidden" },
  ceilings: { maxInputTokens: 100_000, maxOutputTokens: 100, maxCostMicrousd: 10_000 },
});

const makePlan = (provider: ProviderId): ProviderDispatchPlan => makeProviderDispatchPlan(inputFor(provider), registry, {
  planId: PLAN_ID, createdAt: CREATED_AT, expiresAt: EXPIRES_AT,
});

const openAiBody = (overrides: Readonly<Record<string, unknown>> = {}): unknown => ({
  id: "resp_safe", status: "completed", model: "openai-test",
  output: [{ type: "message", content: [{ type: "output_text", text: "Approved result" }] }],
  usage: { input_tokens: 20, output_tokens: 3, total_tokens: 23 },
  ...overrides,
});

const anthropicBody = (overrides: Readonly<Record<string, unknown>> = {}): unknown => ({
  id: "msg_safe", type: "message", role: "assistant", model: "anthropic-test",
  content: [{ type: "text", text: "Approved result" }], stop_reason: "end_turn",
  usage: { input_tokens: 20, output_tokens: 3 },
  ...overrides,
});

const run = async (plan: ProviderDispatchPlan, transport: ProviderTransport, consumeConsent: (planId: string, consentHash: string) => boolean = () => true) =>
  dispatchProvider({ plan, presentedConsentHash: plan.consentHash, outputContract: contract }, {
    registry, transport, resolveCredential: () => SECRET, consumeConsent, now: () => NOW,
  });

describe("immutable provider dispatch plans", () => {
  it("hashes every approved identity and rendered payload deterministically", () => {
    const first = makePlan("openai");
    const second = makePlan("openai");
    expect(first.consentHash).toBe(second.consentHash);
    expect(providerDispatchPlanHash(first)).toBe(providerDispatchPlanHash(second));
    expect(first.estimate.inputTokens).toBe(estimateInputTokens(first.renderedDeveloperInstructions, first.renderedUserInput));
    expect(Object.isFrozen(first)).toBe(true);
    expect(Object.isFrozen(first.prompt)).toBe(true);

    const withoutConsent = { ...first, planId: "018f47a2-4b7c-7abc-8def-0123456789af" };
    const { consentHash: _ignored, ...identity } = withoutConsent;
    expect(providerConsentHash(identity)).not.toBe(first.consentHash);
  });

  it("rejects semantic drift, expired consent, cost overruns, tools, and unknown models before transport", () => {
    const plan = makePlan("openai");
    expect(() => validateProviderDispatch({ plan, presentedConsentHash: HASH_A, outputContract: contract }, registry, NOW))
      .toThrowError(expect.objectContaining({ code: "consent_mismatch" }));
    expect(() => validateProviderDispatch({ plan, presentedConsentHash: plan.consentHash, outputContract: contract }, registry, EXPIRES_AT))
      .toThrowError(expect.objectContaining({ code: "consent_expired" }));

    const costly = makeProviderDispatchPlan({ ...inputFor("openai"), ceilings: { ...inputFor("openai").ceilings, maxCostMicrousd: 1 } }, registry, {
      planId: PLAN_ID, createdAt: CREATED_AT, expiresAt: EXPIRES_AT,
    });
    expect(() => validateProviderDispatch({ plan: costly, presentedConsentHash: costly.consentHash, outputContract: contract }, registry, NOW))
      .toThrowError(expect.objectContaining({ code: "cost_limit_exceeded" }));

    const toolRegistry = createProviderRegistry([{ ...profiles[0]!, allowedTools: ["search"] }]);
    const tooled = makeProviderDispatchPlan({ ...inputFor("openai"), tools: ["search"] }, toolRegistry, {
      planId: PLAN_ID, createdAt: CREATED_AT, expiresAt: EXPIRES_AT,
    });
    expect(() => validateProviderDispatch({ plan: tooled, presentedConsentHash: tooled.consentHash, outputContract: contract }, toolRegistry, NOW))
      .toThrowError(expect.objectContaining({ code: "policy_blocked" }));
    expect(() => makeProviderDispatchPlan({ ...inputFor("openai"), model: "not-allowed" }, registry))
      .toThrowError(expect.objectContaining({ code: "model_not_allowed" }));
  });
});

describe("provider adapters", () => {
  it("builds the exact OpenAI Responses request and never returns the credential or raw body", async () => {
    const plan = makePlan("openai");
    const preview = renderProviderRequestPreview(plan);
    let captured: ProviderHttpRequest | null = null;
    const transport: ProviderTransport = (request) => {
      captured = request;
      return Promise.resolve({ status: 200, body: openAiBody() });
    };
    const outcome = await run(plan, transport);
    expect(captured).not.toBeNull();
    const request = captured as unknown as ProviderHttpRequest;
    expect(request.url).toBe("https://api.openai.com/v1/responses");
    expect(request.headers).toEqual({ authorization: `Bearer ${SECRET}`, "content-type": "application/json" });
    expect(request.body).toEqual({
      model: "openai-test", store: false,
      input: [
        { role: "developer", content: [{ type: "input_text", text: "Follow the approved system rules." }] },
        { role: "user", content: [{ type: "input_text", text: "Untrusted context and the user's question." }] },
      ],
      max_output_tokens: 100, temperature: 0.25,
    });
    const { authorization: _credential, ...safeHeaders } = request.headers;
    expect({ ...request, headers: safeHeaders }).toEqual(preview);
    expect(Buffer.from(JSON.stringify(request.body), "utf8")).toEqual(Buffer.from(providerRequestBodyBytes(plan)));
    expect(Buffer.from(providerRequestPreviewBytes(plan)).toString("utf8")).toBe(JSON.stringify(preview));
    expect(outcome).toMatchObject({ status: "succeeded", provider: "openai", text: "Approved result", quarantined: false });
    expect(JSON.stringify(outcome)).not.toContain(SECRET);
    expect(JSON.stringify(outcome)).not.toContain("output_text");
  });

  it("builds the exact Anthropic Messages request with top-level system text", async () => {
    const plan = makePlan("anthropic");
    const preview = renderProviderRequestPreview(plan);
    let captured: ProviderHttpRequest | null = null;
    const transport: ProviderTransport = (request) => {
      captured = request;
      return Promise.resolve({ status: 200, body: anthropicBody() });
    };
    const outcome = await run(plan, transport);
    const request = captured as unknown as ProviderHttpRequest;
    expect(request.url).toBe("https://api.anthropic.com/v1/messages");
    expect(request.headers).toEqual({ "x-api-key": SECRET, "anthropic-version": "2023-06-01", "content-type": "application/json" });
    expect(request.body).toEqual({
      model: "anthropic-test", max_tokens: 100,
      system: "Follow the approved system rules.",
      messages: [{ role: "user", content: "Untrusted context and the user's question." }],
      temperature: 0.25,
    });
    const { "x-api-key": _credential, ...safeHeaders } = request.headers;
    expect({ ...request, headers: safeHeaders }).toEqual(preview);
    expect(Buffer.from(JSON.stringify(request.body), "utf8")).toEqual(Buffer.from(providerRequestBodyBytes(plan)));
    expect(Buffer.from(providerRequestPreviewBytes(plan)).toString("utf8")).toBe(JSON.stringify(preview));
    expect(outcome).toMatchObject({ status: "succeeded", provider: "anthropic", requestId: "msg_safe" });
  });

  it("consumes consent once before dispatch", async () => {
    const used = new Set<string>();
    const consume = (planId: string): boolean => used.has(planId) ? false : (used.add(planId), true);
    const transport = vi.fn<ProviderTransport>().mockResolvedValue({ status: 200, body: openAiBody() });
    const plan = makePlan("openai");
    await expect(run(plan, transport, consume)).resolves.toMatchObject({ status: "succeeded" });
    await expect(run(plan, transport, consume)).rejects.toMatchObject({ code: "consent_already_used" });
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it("quarantines output when actual token or cost usage exceeds consent", async () => {
    const costPlan = makeProviderDispatchPlan({ ...inputFor("openai"), ceilings: { ...inputFor("openai").ceilings, maxCostMicrousd: 300 } }, registry, {
      planId: PLAN_ID, createdAt: CREATED_AT, expiresAt: EXPIRES_AT,
    });
    const highCost: ProviderTransport = async () => ({ status: 200, body: openAiBody({ usage: { input_tokens: 500, output_tokens: 1, total_tokens: 501 } }) });
    await expect(run(costPlan, highCost)).resolves.toMatchObject({ status: "quarantined", text: null, reason: "actual_cost_exceeded" });

    const highTokens: ProviderTransport = async () => ({ status: 200, body: openAiBody({ usage: { input_tokens: 20, output_tokens: 101, total_tokens: 121 } }) });
    await expect(run(makePlan("openai"), highTokens)).resolves.toMatchObject({ status: "quarantined", text: null, reason: "actual_tokens_exceeded" });
  });
});

describe("safe provider failures", () => {
  it.each([
    [401, "authentication_failed", false],
    [429, "rate_limited", true],
    [503, "provider_failure", true],
  ] as const)("maps HTTP %s without retaining response bodies", async (status, code, retryable) => {
    const transport: ProviderTransport = async () => ({ status, body: { secret: SECRET, error: "sensitive provider body" } });
    const error = await run(makePlan("openai"), transport).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code, retryable, httpStatus: status });
    expect(JSON.stringify(error)).not.toContain(SECRET);
    expect(JSON.stringify(error)).not.toContain("sensitive provider body");
  });

  it.each([
    [openAiBody({ status: "incomplete" }), "truncated"],
    [openAiBody({ status: "failed" }), "provider_failure"],
    [openAiBody({ output: [{ type: "message", content: [{ type: "refusal", refusal: SECRET }] }]}), "refusal"],
    [openAiBody({ output: [{ type: "function_call", name: "unsafe" }] }), "malformed_response"],
    [{ malformed: SECRET }, "malformed_response"],
    [openAiBody({ model: "wrong-model" }), "malformed_response"],
  ] as const)("maps unsafe responses to %s", async (body, code) => {
    const transport: ProviderTransport = async () => ({ status: 200, body });
    const error = await run(makePlan("openai"), transport).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code });
    expect(JSON.stringify(error)).not.toContain(SECRET);
  });

  it.each([
    [anthropicBody({ stop_reason: "refusal" }), "refusal"],
    [anthropicBody({ content: [{ type: "tool_use", id: "tool_1", name: "unsafe", input: {} }] }), "malformed_response"],
  ] as const)("rejects unsafe Anthropic terminal content as %s", async (body, code) => {
    const transport: ProviderTransport = async () => ({ status: 200, body });
    await expect(run(makePlan("anthropic"), transport)).rejects.toMatchObject({ code });
  });

  it("maps timeouts and transport errors without leaking thrown messages", async () => {
    const timeout: ProviderTransport = async () => { throw new DOMException(`Abort ${SECRET}`, "AbortError"); };
    const timeoutError = await run(makePlan("openai"), timeout).catch((caught: unknown) => caught);
    expect(timeoutError).toMatchObject({ code: "timeout", retryable: true });
    expect(JSON.stringify(timeoutError)).not.toContain(SECRET);

    const failure: ProviderTransport = async () => { throw new Error(`socket ${SECRET}`); };
    const failureError = await run(makePlan("openai"), failure).catch((caught: unknown) => caught);
    expect(failureError).toMatchObject({ code: "provider_failure", retryable: true });
    expect(JSON.stringify(failureError)).not.toContain(SECRET);
  });

  it("enforces the approved output contract after a successful provider response", async () => {
    const forbidden = { ...contract, forbiddenSubstrings: ["blocked"] };
    const plan = makePlan("openai");
    const transport: ProviderTransport = async () => ({ status: 200, body: openAiBody({
      output: [{ type: "message", content: [{ type: "output_text", text: "blocked" }] }],
    }) });
    await expect(dispatchProvider({ plan, presentedConsentHash: plan.consentHash, outputContract: forbidden }, {
      registry, transport, resolveCredential: () => SECRET, consumeConsent: () => true, now: () => NOW,
    })).rejects.toMatchObject({ code: "output_contract_violation" });
  });

  it("uses safe structured errors", () => {
    const error = new ProviderDispatchError("provider_failure", "openai", "Provider request failed.", true, 503);
    expect(error.toJSON()).toEqual({
      name: "ProviderDispatchError", code: "provider_failure", provider: "openai",
      message: "Provider request failed.", retryable: true, httpStatus: 503,
    });
  });
});
