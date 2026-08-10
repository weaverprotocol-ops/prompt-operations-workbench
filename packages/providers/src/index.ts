import { timingSafeEqual } from "node:crypto";

import { canonicalJson, contentHash, ContentHashSchema, IdSchema, InstantSchema, newId, nowInstant } from "@pow/domain";
import { OutputContractSchema, validateOutput, type OutputContract } from "@pow/prompt-engine";
import { z } from "zod";

export const PROVIDER_IDS = ["openai", "anthropic"] as const;
export const ProviderIdSchema = z.enum(PROVIDER_IDS);
export type ProviderId = z.infer<typeof ProviderIdSchema>;

const EnvironmentNameSchema = z.string().regex(/^[A-Z][A-Z0-9_]{0,127}$/);
const ModelNameSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/);
const ToolNameSchema = z.string().regex(/^[a-z][a-z0-9_.:-]{0,119}$/);
const UniqueStringsSchema = <T extends z.ZodType<string>>(item: T) => z.array(item).max(100).superRefine((values, context) => {
  if (new Set(values).size !== values.length) context.addIssue({ code: "custom", message: "values must be unique" });
});

export const ProviderCredentialHandleSchema = z.object({
  provider: ProviderIdSchema,
  environmentVariable: EnvironmentNameSchema,
}).strict();
export type ProviderCredentialHandle = z.infer<typeof ProviderCredentialHandleSchema>;

export const ModelProfileSchema = z.object({
  provider: ProviderIdSchema,
  model: ModelNameSchema,
  credential: ProviderCredentialHandleSchema,
  inputMicrousdPerMillionTokens: z.number().int().nonnegative().max(1_000_000_000),
  outputMicrousdPerMillionTokens: z.number().int().nonnegative().max(1_000_000_000),
  maxInputTokens: z.number().int().positive().max(2_000_000),
  maxOutputTokens: z.number().int().positive().max(1_000_000),
  allowedTools: UniqueStringsSchema(ToolNameSchema),
  supportsTemperature: z.boolean(),
}).strict().superRefine((profile, context) => {
  if (profile.provider !== profile.credential.provider) {
    context.addIssue({ code: "custom", path: ["credential", "provider"], message: "credential provider mismatch" });
  }
});
export type ModelProfile = z.infer<typeof ModelProfileSchema>;

export const ProviderRegistrySchema = z.object({ profiles: z.array(ModelProfileSchema).min(1).max(100) }).strict().superRefine((registry, context) => {
  const keys = registry.profiles.map((profile) => `${profile.provider}:${profile.model}`);
  if (new Set(keys).size !== keys.length) context.addIssue({ code: "custom", path: ["profiles"], message: "duplicate provider/model profile" });
});
export type ProviderRegistry = z.infer<typeof ProviderRegistrySchema>;
export const createProviderRegistry = (profiles: readonly ModelProfile[]): ProviderRegistry =>
  deepFreeze(ProviderRegistrySchema.parse({ profiles }));

const VersionIdentitySchema = z.object({
  templateId: IdSchema,
  versionId: IdSchema,
  versionHash: ContentHashSchema,
}).strict();
const WorkflowIdentitySchema = z.object({
  versionId: IdSchema,
  versionHash: ContentHashSchema,
}).strict();
const ContextIdentitySchema = z.object({
  manifestId: ContentHashSchema,
  manifestHash: ContentHashSchema,
  itemHashes: z.array(ContentHashSchema).max(10_000),
}).strict();

export const ProviderDispatchPlanSchema = z.object({
  schemaVersion: z.literal("1.0.0"),
  planId: IdSchema,
  createdAt: InstantSchema,
  expiresAt: InstantSchema,
  provider: ProviderIdSchema,
  model: ModelNameSchema,
  credential: ProviderCredentialHandleSchema,
  prompt: VersionIdentitySchema,
  workflow: WorkflowIdentitySchema.nullable(),
  context: ContextIdentitySchema.nullable(),
  renderedDeveloperInstructions: z.string().max(1_000_000),
  renderedUserInput: z.string().max(4_000_000),
  renderedInstructionsHash: ContentHashSchema,
  renderedInputHash: ContentHashSchema,
  settings: z.object({
    maxOutputTokens: z.number().int().positive().max(1_000_000),
    temperatureBps: z.number().int().min(0).max(20_000).nullable(),
    timeoutMs: z.number().int().min(100).max(600_000),
  }).strict(),
  tools: UniqueStringsSchema(ToolNameSchema),
  policy: z.object({
    networkAccess: z.enum(["forbidden", "provider_only"]),
    writeActions: z.literal("forbidden"),
    rawResponseRetention: z.literal("forbidden"),
  }).strict(),
  ceilings: z.object({
    maxInputTokens: z.number().int().positive().max(2_000_000),
    maxOutputTokens: z.number().int().positive().max(1_000_000),
    maxCostMicrousd: z.number().int().nonnegative().safe(),
  }).strict(),
  estimate: z.object({
    inputTokens: z.number().int().nonnegative().safe(),
    maximumCostMicrousd: z.number().int().nonnegative().safe(),
  }).strict(),
  consentHash: ContentHashSchema,
}).strict().superRefine((plan, context) => {
  if (plan.provider !== plan.credential.provider) context.addIssue({ code: "custom", path: ["credential"], message: "credential provider mismatch" });
  if (contentHash(plan.renderedDeveloperInstructions) !== plan.renderedInstructionsHash) {
    context.addIssue({ code: "custom", path: ["renderedInstructionsHash"], message: "rendered instructions hash mismatch" });
  }
  if (contentHash(plan.renderedUserInput) !== plan.renderedInputHash) {
    context.addIssue({ code: "custom", path: ["renderedInputHash"], message: "rendered input hash mismatch" });
  }
  const lifetime = Date.parse(plan.expiresAt) - Date.parse(plan.createdAt);
  if (lifetime <= 0 || lifetime > 15 * 60_000) context.addIssue({ code: "custom", path: ["expiresAt"], message: "consent lifetime must be positive and no longer than 15 minutes" });
});
export type ProviderDispatchPlan = z.infer<typeof ProviderDispatchPlanSchema>;

export type ProviderDispatchPlanInput = Omit<ProviderDispatchPlan,
  "planId" | "createdAt" | "expiresAt" | "credential" | "renderedInstructionsHash" | "renderedInputHash" | "estimate" | "consentHash">;

export interface DispatchPlanIssuance { readonly planId: string; readonly createdAt: string; readonly expiresAt: string; }

const consentIdentity = (plan: Omit<ProviderDispatchPlan, "consentHash">): unknown => ({
  schemaVersion: plan.schemaVersion,
  planId: plan.planId,
  createdAt: plan.createdAt,
  expiresAt: plan.expiresAt,
  provider: plan.provider,
  model: plan.model,
  credential: plan.credential,
  prompt: plan.prompt,
  workflow: plan.workflow,
  context: plan.context,
  renderedInstructionsHash: plan.renderedInstructionsHash,
  renderedInputHash: plan.renderedInputHash,
  settings: plan.settings,
  tools: plan.tools,
  policy: plan.policy,
  ceilings: plan.ceilings,
  estimate: plan.estimate,
});

export const estimateInputTokens = (...parts: readonly string[]): number =>
  Math.ceil(parts.reduce((total, part) => total + Buffer.byteLength(part, "utf8"), 0) / 4);

const priced = (tokens: number, microusdPerMillionTokens: number): number =>
  Math.ceil((tokens * microusdPerMillionTokens) / 1_000_000);

export const calculateCostMicrousd = (profile: ModelProfile, inputTokens: number, outputTokens: number): number =>
  priced(inputTokens, profile.inputMicrousdPerMillionTokens) + priced(outputTokens, profile.outputMicrousdPerMillionTokens);

export const providerConsentHash = (plan: Omit<ProviderDispatchPlan, "consentHash">): string => contentHash(consentIdentity(plan));
export const providerDispatchPlanHash = (plan: ProviderDispatchPlan): string => contentHash(ProviderDispatchPlanSchema.parse(plan));

export const getModelProfile = (registryInput: ProviderRegistry, provider: ProviderId, model: string): ModelProfile => {
  const registry = ProviderRegistrySchema.parse(registryInput);
  const profile = registry.profiles.find((candidate) => candidate.provider === provider && candidate.model === model);
  if (!profile) throw new ProviderDispatchError("model_not_allowed", provider, "Provider model is not allowlisted.", false);
  return profile;
};

export const makeProviderDispatchPlan = (
  input: ProviderDispatchPlanInput,
  registry: ProviderRegistry,
  issuance?: DispatchPlanIssuance,
): ProviderDispatchPlan => {
  const provider = ProviderIdSchema.parse(input.provider);
  const profile = getModelProfile(registry, provider, input.model);
  const createdAt = issuance?.createdAt ?? nowInstant();
  const actualIssuance = issuance ?? { planId: newId(), createdAt, expiresAt: new Date(Date.parse(createdAt) + 5 * 60_000).toISOString() };
  const inputTokens = estimateInputTokens(input.renderedDeveloperInstructions, input.renderedUserInput);
  const maximumCostMicrousd = calculateCostMicrousd(profile, inputTokens, input.settings.maxOutputTokens);
  const withoutConsent = {
    ...input,
    ...actualIssuance,
    credential: profile.credential,
    renderedInstructionsHash: contentHash(input.renderedDeveloperInstructions),
    renderedInputHash: contentHash(input.renderedUserInput),
    estimate: { inputTokens, maximumCostMicrousd },
  } satisfies Omit<ProviderDispatchPlan, "consentHash">;
  return deepFreeze(ProviderDispatchPlanSchema.parse({ ...withoutConsent, consentHash: providerConsentHash(withoutConsent) }));
};

export const ProviderUsageSchema = z.object({
  inputTokens: z.number().int().nonnegative().safe(),
  outputTokens: z.number().int().nonnegative().safe(),
  totalTokens: z.number().int().nonnegative().safe(),
}).strict().refine((usage) => usage.totalTokens === usage.inputTokens + usage.outputTokens, { message: "usage total mismatch" });
export type ProviderUsage = z.infer<typeof ProviderUsageSchema>;

export const ProviderDispatchRequestSchema = z.object({
  plan: ProviderDispatchPlanSchema,
  presentedConsentHash: ContentHashSchema,
  outputContract: OutputContractSchema,
}).strict();
export interface ProviderDispatchRequest {
  readonly plan: ProviderDispatchPlan;
  readonly presentedConsentHash: string;
  readonly outputContract: OutputContract;
}

export const ProviderSuccessSchema = z.object({
  status: z.literal("succeeded"),
  provider: ProviderIdSchema,
  model: ModelNameSchema,
  requestId: z.string().min(1).max(500),
  text: z.string().max(4_000_000),
  usage: ProviderUsageSchema,
  costMicrousd: z.number().int().nonnegative().safe(),
  finishReason: z.string().min(1).max(100),
  consentHash: ContentHashSchema,
  quarantined: z.literal(false),
}).strict();
export const ProviderQuarantineSchema = z.object({
  status: z.literal("quarantined"),
  provider: ProviderIdSchema,
  model: ModelNameSchema,
  requestId: z.string().min(1).max(500),
  text: z.null(),
  usage: ProviderUsageSchema,
  costMicrousd: z.number().int().nonnegative().safe(),
  finishReason: z.string().min(1).max(100),
  consentHash: ContentHashSchema,
  quarantined: z.literal(true),
  reason: z.enum(["actual_cost_exceeded", "actual_tokens_exceeded"]),
}).strict();
export const ProviderDispatchOutcomeSchema = z.discriminatedUnion("status", [ProviderSuccessSchema, ProviderQuarantineSchema]);
export type ProviderSuccess = z.infer<typeof ProviderSuccessSchema>;
export type ProviderQuarantine = z.infer<typeof ProviderQuarantineSchema>;
export type ProviderDispatchOutcome = z.infer<typeof ProviderDispatchOutcomeSchema>;

export const PROVIDER_ERROR_CODES = [
  "consent_mismatch", "consent_expired", "consent_already_used", "model_not_allowed", "credential_unavailable", "policy_blocked", "cost_limit_exceeded",
  "timeout", "rate_limited", "authentication_failed", "provider_failure", "malformed_response", "refusal",
  "truncated", "output_contract_violation",
] as const;
export type ProviderErrorCode = (typeof PROVIDER_ERROR_CODES)[number];

export class ProviderDispatchError extends Error {
  readonly code: ProviderErrorCode;
  readonly provider: ProviderId;
  readonly retryable: boolean;
  readonly httpStatus: number | null;
  constructor(code: ProviderErrorCode, provider: ProviderId, message: string, retryable: boolean, httpStatus: number | null = null) {
    super(message);
    this.name = "ProviderDispatchError";
    this.code = code;
    this.provider = provider;
    this.retryable = retryable;
    this.httpStatus = httpStatus;
  }
  toJSON(): Readonly<Record<string, string | number | boolean | null>> {
    return { name: this.name, code: this.code, provider: this.provider, message: this.message, retryable: this.retryable, httpStatus: this.httpStatus };
  }
}

export interface ProviderHttpRequest {
  readonly url: string;
  readonly method: "POST";
  readonly headers: Readonly<Record<string, string>>;
  readonly body: unknown;
  readonly timeoutMs: number;
}
export interface ProviderHttpResponse { readonly status: number; readonly body: unknown; }
export type ProviderTransport = (request: ProviderHttpRequest) => Promise<ProviderHttpResponse>;
export type CredentialResolver = (environmentVariable: string) => string | undefined;

export interface ProviderRequestPreview {
  readonly url: string;
  readonly method: "POST";
  readonly headers: Readonly<Record<string, string>>;
  readonly body: unknown;
  readonly timeoutMs: number;
}

export const renderProviderRequestPreview = (planInput: ProviderDispatchPlan): ProviderRequestPreview => {
  const plan = ProviderDispatchPlanSchema.parse(planInput);
  const temperature = plan.settings.temperatureBps === null ? {} : { temperature: plan.settings.temperatureBps / 10_000 };
  if (plan.provider === "openai") {
    return deepFreeze({
      url: "https://api.openai.com/v1/responses", method: "POST" as const, timeoutMs: plan.settings.timeoutMs,
      headers: { "content-type": "application/json" },
      body: {
        model: plan.model,
        store: false,
        input: [
          { role: "developer", content: [{ type: "input_text", text: plan.renderedDeveloperInstructions }] },
          { role: "user", content: [{ type: "input_text", text: plan.renderedUserInput }] },
        ],
        max_output_tokens: plan.settings.maxOutputTokens,
        ...temperature,
      },
    });
  }
  return deepFreeze({
    url: "https://api.anthropic.com/v1/messages", method: "POST" as const, timeoutMs: plan.settings.timeoutMs,
    headers: { "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: {
      model: plan.model,
      max_tokens: plan.settings.maxOutputTokens,
      system: plan.renderedDeveloperInstructions,
      messages: [{ role: "user", content: plan.renderedUserInput }],
      ...temperature,
    },
  });
};

export const providerRequestBodyBytes = (plan: ProviderDispatchPlan): Uint8Array =>
  Buffer.from(JSON.stringify(renderProviderRequestPreview(plan).body), "utf8");

export const providerRequestPreviewBytes = (plan: ProviderDispatchPlan): Uint8Array =>
  Buffer.from(JSON.stringify(renderProviderRequestPreview(plan)), "utf8");

export const createFetchTransport = (fetchImplementation: typeof fetch = fetch): ProviderTransport => async (request) => {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), request.timeoutMs);
  try {
    const response = await fetchImplementation(request.url, {
      method: request.method,
      headers: request.headers,
      body: JSON.stringify(request.body),
      signal: controller.signal,
    });
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > 4_000_000) throw new Error("provider response exceeded safe size limit");
    let body: unknown = null;
    try { body = text === "" ? null : JSON.parse(text); } catch { body = null; }
    return { status: response.status, body };
  } finally {
    clearTimeout(timeout);
  }
};

const hashesEqual = (left: string, right: string): boolean => {
  const a = Buffer.from(left, "utf8");
  const b = Buffer.from(right, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
};

export const validateProviderDispatch = (requestInput: ProviderDispatchRequest, registry: ProviderRegistry, at = nowInstant()): ModelProfile => {
  const request = ProviderDispatchRequestSchema.parse(requestInput);
  const plan = request.plan;
  const { consentHash: _consentHash, ...withoutConsent } = plan;
  const expectedConsent = providerConsentHash(withoutConsent);
  if (!hashesEqual(expectedConsent, plan.consentHash) || !hashesEqual(plan.consentHash, request.presentedConsentHash)) {
    throw new ProviderDispatchError("consent_mismatch", plan.provider, "Dispatch consent does not match the immutable plan.", false);
  }
  if (Date.parse(at) < Date.parse(plan.createdAt) || Date.parse(at) >= Date.parse(plan.expiresAt)) {
    throw new ProviderDispatchError("consent_expired", plan.provider, "Dispatch consent has expired.", false);
  }
  const profile = getModelProfile(registry, plan.provider, plan.model);
  if (canonicalJson(profile.credential) !== canonicalJson(plan.credential)) {
    throw new ProviderDispatchError("model_not_allowed", plan.provider, "Dispatch credential handle does not match the allowlisted model profile.", false);
  }
  if (plan.policy.networkAccess !== "provider_only" || plan.policy.writeActions !== "forbidden" || plan.policy.rawResponseRetention !== "forbidden") {
    throw new ProviderDispatchError("policy_blocked", plan.provider, "Dispatch policy does not permit this provider request.", false);
  }
  if (plan.tools.length > 0 || plan.tools.some((tool) => !profile.allowedTools.includes(tool))) {
    throw new ProviderDispatchError("policy_blocked", plan.provider, "Provider tools are disabled for this adapter.", false);
  }
  const recomputedInputTokens = estimateInputTokens(plan.renderedDeveloperInstructions, plan.renderedUserInput);
  const recomputedMaximumCost = calculateCostMicrousd(profile, recomputedInputTokens, plan.settings.maxOutputTokens);
  if (plan.estimate.inputTokens !== recomputedInputTokens || plan.estimate.maximumCostMicrousd !== recomputedMaximumCost) {
    throw new ProviderDispatchError("consent_mismatch", plan.provider, "Dispatch estimates do not match the immutable request.", false);
  }
  if (plan.settings.maxOutputTokens > profile.maxOutputTokens || plan.settings.maxOutputTokens > plan.ceilings.maxOutputTokens
    || plan.estimate.inputTokens > profile.maxInputTokens || plan.estimate.inputTokens > plan.ceilings.maxInputTokens) {
    throw new ProviderDispatchError("policy_blocked", plan.provider, "Dispatch token ceiling exceeded.", false);
  }
  if (plan.settings.temperatureBps !== null && !profile.supportsTemperature) {
    throw new ProviderDispatchError("policy_blocked", plan.provider, "Temperature is not supported by this model profile.", false);
  }
  if (plan.estimate.maximumCostMicrousd > plan.ceilings.maxCostMicrousd) {
    throw new ProviderDispatchError("cost_limit_exceeded", plan.provider, "Estimated dispatch cost exceeds the approved ceiling.", false);
  }
  return profile;
};

const OpenAiResponseSchema = z.object({
  id: z.string().min(1),
  status: z.enum(["completed", "incomplete", "failed"]),
  model: z.string().optional(),
  output: z.array(z.object({
    type: z.string(),
    content: z.array(z.union([
      z.object({ type: z.literal("output_text"), text: z.string() }).passthrough(),
      z.object({ type: z.literal("refusal"), refusal: z.string() }).passthrough(),
    ])).optional(),
  }).passthrough()),
  usage: z.object({ input_tokens: z.number().int().nonnegative(), output_tokens: z.number().int().nonnegative(), total_tokens: z.number().int().nonnegative() }),
  incomplete_details: z.unknown().optional(),
}).passthrough();

const AnthropicResponseSchema = z.object({
  id: z.string().min(1),
  type: z.literal("message"),
  role: z.literal("assistant"),
  model: z.string(),
  content: z.array(z.union([
    z.object({ type: z.literal("text"), text: z.string() }).passthrough(),
    z.object({ type: z.literal("refusal"), refusal: z.string().optional() }).passthrough(),
  ])),
  stop_reason: z.string().nullable(),
  usage: z.object({ input_tokens: z.number().int().nonnegative(), output_tokens: z.number().int().nonnegative() }).passthrough(),
}).passthrough();

interface NormalizedResponse { requestId: string; returnedModel: string | null; text: string; usage: ProviderUsage; finishReason: string; refused: boolean; truncated: boolean; }

const mapStatusError = (provider: ProviderId, status: number): ProviderDispatchError => {
  if (status === 401 || status === 403) return new ProviderDispatchError("authentication_failed", provider, "Provider authentication failed.", false, status);
  if (status === 429) return new ProviderDispatchError("rate_limited", provider, "Provider rate limit reached.", true, status);
  return new ProviderDispatchError("provider_failure", provider, "Provider request failed.", status >= 500, status);
};

const normalizeOpenAi = (body: unknown): NormalizedResponse => {
  const parsed = OpenAiResponseSchema.safeParse(body);
  if (!parsed.success) throw new ProviderDispatchError("malformed_response", "openai", "Provider returned a malformed response.", false);
  if (parsed.data.status === "failed") throw new ProviderDispatchError("provider_failure", "openai", "Provider request failed.", false);
  if (parsed.data.output.some((item) => item.type !== "message" || item.content === undefined)) {
    throw new ProviderDispatchError("malformed_response", "openai", "Provider returned an unauthorized output item.", false);
  }
  const refusal = parsed.data.output.flatMap((item) => item.content ?? []).some((item) => item.type === "refusal");
  const text = parsed.data.output.flatMap((item) => item.content ?? []).filter((item) => item.type === "output_text").map((item) => item.text).join("");
  const usage = ProviderUsageSchema.parse({ inputTokens: parsed.data.usage.input_tokens, outputTokens: parsed.data.usage.output_tokens, totalTokens: parsed.data.usage.total_tokens });
  return { requestId: parsed.data.id, returnedModel: parsed.data.model ?? null, text, usage, finishReason: parsed.data.status, refused: refusal, truncated: parsed.data.status === "incomplete" };
};

const normalizeAnthropic = (body: unknown): NormalizedResponse => {
  const parsed = AnthropicResponseSchema.safeParse(body);
  if (!parsed.success) throw new ProviderDispatchError("malformed_response", "anthropic", "Provider returned a malformed response.", false);
  const refusal = parsed.data.stop_reason === "refusal" || parsed.data.content.some((item) => item.type === "refusal");
  const text = parsed.data.content.filter((item) => item.type === "text").map((item) => item.text).join("");
  const usage = ProviderUsageSchema.parse({ inputTokens: parsed.data.usage.input_tokens, outputTokens: parsed.data.usage.output_tokens, totalTokens: parsed.data.usage.input_tokens + parsed.data.usage.output_tokens });
  return { requestId: parsed.data.id, returnedModel: parsed.data.model, text, usage, finishReason: parsed.data.stop_reason ?? "unknown", refused: refusal, truncated: parsed.data.stop_reason === "max_tokens" };
};

const providerRequest = (plan: ProviderDispatchPlan, secret: string): ProviderHttpRequest => {
  const preview = renderProviderRequestPreview(plan);
  if (plan.provider === "openai") {
    return {
      ...preview,
      headers: { ...preview.headers, authorization: `Bearer ${secret}` },
    };
  }
  return {
    ...preview,
    headers: { ...preview.headers, "x-api-key": secret },
  };
};

const isTimeout = (error: unknown): boolean => error instanceof DOMException && error.name === "AbortError"
  || error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError");

export const dispatchProvider = async (
  requestInput: ProviderDispatchRequest,
  dependencies: {
    readonly registry: ProviderRegistry;
    readonly transport: ProviderTransport;
    readonly resolveCredential: CredentialResolver;
    readonly consumeConsent: (planId: string, consentHash: string) => boolean;
    readonly now?: () => string;
  },
): Promise<ProviderDispatchOutcome> => {
  const request = ProviderDispatchRequestSchema.parse(requestInput);
  const profile = validateProviderDispatch(request, dependencies.registry, dependencies.now?.() ?? nowInstant());
  if (!dependencies.consumeConsent(request.plan.planId, request.plan.consentHash)) {
    throw new ProviderDispatchError("consent_already_used", request.plan.provider, "Dispatch consent has already been consumed.", false);
  }
  const secret = dependencies.resolveCredential(request.plan.credential.environmentVariable);
  if (!secret) throw new ProviderDispatchError("credential_unavailable", request.plan.provider, "Provider credential is unavailable.", false);
  let response: ProviderHttpResponse;
  try {
    response = await dependencies.transport(providerRequest(request.plan, secret));
  } catch (error) {
    if (isTimeout(error)) throw new ProviderDispatchError("timeout", request.plan.provider, "Provider request timed out.", true);
    throw new ProviderDispatchError("provider_failure", request.plan.provider, "Provider transport failed.", true);
  }
  if (response.status < 200 || response.status >= 300) throw mapStatusError(request.plan.provider, response.status);
  const normalized = request.plan.provider === "openai" ? normalizeOpenAi(response.body) : normalizeAnthropic(response.body);
  if (normalized.returnedModel !== null && normalized.returnedModel !== request.plan.model) {
    throw new ProviderDispatchError("malformed_response", request.plan.provider, "Provider response model did not match the approved model.", false);
  }
  if (normalized.refused) throw new ProviderDispatchError("refusal", request.plan.provider, "Provider refused the request.", false);
  if (normalized.truncated) throw new ProviderDispatchError("truncated", request.plan.provider, "Provider output was truncated.", true);
  const costMicrousd = calculateCostMicrousd(profile, normalized.usage.inputTokens, normalized.usage.outputTokens);
  const base = {
    provider: request.plan.provider, model: request.plan.model, requestId: normalized.requestId, usage: normalized.usage,
    costMicrousd, finishReason: normalized.finishReason, consentHash: request.plan.consentHash,
  } as const;
  if (normalized.usage.inputTokens > request.plan.ceilings.maxInputTokens || normalized.usage.outputTokens > request.plan.ceilings.maxOutputTokens) {
    return ProviderQuarantineSchema.parse({ ...base, status: "quarantined", text: null, quarantined: true, reason: "actual_tokens_exceeded" });
  }
  if (costMicrousd > request.plan.ceilings.maxCostMicrousd) {
    return ProviderQuarantineSchema.parse({ ...base, status: "quarantined", text: null, quarantined: true, reason: "actual_cost_exceeded" });
  }
  const validation = validateOutput(request.outputContract, normalized.text);
  if (!validation.success) throw new ProviderDispatchError("output_contract_violation", request.plan.provider, "Provider output violated the approved contract.", false);
  return ProviderSuccessSchema.parse({ ...base, status: "succeeded", text: normalized.text, quarantined: false });
};

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  }
  return value;
}
