# Milestone 8: Gemini and Live Local-Model Adapters — Future Planning

## Scope

This document analyzes the architectural and contract implications of adding Google Gemini and live local-model endpoints (llama.cpp, Ollama) to POW's provider dispatch system. It is planning only; no implementation is prescribed.

### Non-goals

- No Gemini API integration or authentication
- No local-model server deployment or configuration
- No changes to `@pow/providers` registry or enum types
- No new response normalization or error handling code
- No changes to approval, consent, or capability-negotiation logic
- No UI additions for provider selection or model configuration

## Provider Contract Review

Every new provider adapter in POW must satisfy the provider contract defined in `packages/providers/src/index.ts` and tested by the conformance suite (TEST_PLAN.md, lines 79–90). The contract specifies:

### ModelProfile (exact-send plan)
```ts
{
  provider: "openai" | "anthropic" | NEW,
  model: string,
  credential: { provider, environmentVariable },
  inputMicrousdPerMillionTokens: number,
  outputMicrousdPerMillionTokens: number,
  maxInputTokens: number,
  maxOutputTokens: number,
  allowedTools: string[],
  supportsTemperature: boolean,
}
```

### ProviderDispatchPlan (sent to user for approval)
```ts
{
  schemaVersion: "1.0.0",
  planId, createdAt, expiresAt,
  provider, model, credential,
  prompt: { templateId, versionId, versionHash },
  workflow: { versionId, versionHash } | null,
  context: { manifestId, manifestHash, itemHashes[] } | null,
  renderedDeveloperInstructions, renderedUserInput,
  renderedInstructionsHash, renderedInputHash,
  settings: {
    maxOutputTokens: number,
    temperatureBps: number | null,
    timeoutMs: number,
  },
  tools: string[],
  policy: {
    networkAccess: "forbidden" | "provider_only",
    writeActions: "forbidden",
    rawResponseRetention: "forbidden",
  },
  ceilings: {
    maxInputTokens, maxOutputTokens, maxCostMicrousd,
  },
  estimate: { inputTokens, maximumCostMicrousd },
  consentHash,
}
```

### ProviderSuccess (typed outcome)
```ts
{
  status: "succeeded",
  provider, model, requestId,
  text: string,
  usage: { inputTokens, outputTokens, totalTokens },
  costMicrousd: number,
  finishReason: string,
  consentHash,
  quarantined: false,
}
```

### ProviderQuarantine (when budget exceeded)
```ts
{
  status: "quarantined",
  provider, model, requestId,
  text: null,
  usage: { inputTokens, outputTokens, totalTokens },
  costMicrousd: number,
  finishReason: string,
  consentHash,
  quarantined: true,
  reason: "actual_cost_exceeded" | "actual_tokens_exceeded",
}
```

### ProviderDispatchError (codes)
```
"consent_mismatch", "consent_expired", "consent_already_used",
"model_not_allowed", "credential_unavailable", "policy_blocked",
"cost_limit_exceeded", "timeout", "rate_limited",
"authentication_failed", "provider_failure", "malformed_response",
"refusal", "truncated", "output_contract_violation"
```

## Gemini Adapter Analysis

### Capability Mapping

| POW Contract | Gemini API | Mapping | Gap |
|---|---|---|---|
| `schemaVersion: "1.0.0"` | Gemini REST v1beta1 / v1 | Version pinning is user responsibility (environment var specifies endpoint). | Gemini API versioning may diverge from POW plans. Recommendation: pin endpoint URL in credential config, not just model name. |
| `provider: "google"` | Supported in SDK | Add `"google"` to `PROVIDER_IDS` enum. | Requires enum change. Coordinates with provider registry schema update. |
| `model: string` | Gemini 1.5 Flash, 1.5 Pro, 2.0 Flash, etc. | Model names change frequently. Allowlist is user-maintained. | Gemini release cadence is fast; allowlist must be editable by user without code change (delegated to provider registry config). |
| `credential: { provider: "google", environmentVariable }` | OAuth 2.0 or API key | POW fetches key from environment variable. | Gemini requires the key. Google Cloud projects may require additional setup (enabling APIs, quotas). Recommendation: document credential setup in provider-config guide. |
| `inputMicrousdPerMillionTokens`, `outputMicrousdPerMillionTokens` | Pricing varies by model and region | Pricing is public but complex (Flash vs. Pro, different tiers). | User must compute and configure. Prices change. Recommendation: document current pricing link in provider config; note that `calculateCostMicrousd` is deterministic but accuracy depends on user input. |
| `maxInputTokens`, `maxOutputTokens` | Gemini 1.5 Flash: 1M input, 8K output; Gemini 2.0 Flash: 1M input, 100K output. | Models have different limits. | User must know limits for each model and set accordingly. No automatic detection. Recommendation: provider config includes model limits as reference. |
| `allowedTools: string[]` | Gemini supports function calling, code execution, retrieval. | POW restricts tools via allowlist. Gemini function names are user-defined. | Code execution and retrieval are provider-side capabilities, not tool disabling. Recommendation: document that enabledTools is a POW-side allowlist; provider-side capabilities (code exec, retrieval) are configured separately in Gemini API, not through POW. |
| `supportsTemperature: boolean` | Gemini supports `temperature` [0, 2]. | Set to `true`. | Straightforward mapping. |
| `renderedDeveloperInstructions` (instruction channel) | System instruction / System prompt | Gemini Messages API accepts `system` role. | Mapping is clean. Instruction/data separation is preserved. |
| `renderedUserInput` (user data channel) | User message(s) | Single or multi-message format. | POW renders single concatenated user input; Gemini accepts array of messages. Adapter must wrap in a single user message or parse into multiple messages. Recommendation: wrap entire `renderedUserInput` as a single `"user"` message. |
| `settings.maxOutputTokens` | `max_output_tokens` | Direct mapping. | Straightforward. |
| `settings.temperatureBps` | `temperature` (0–2000 millidegrees = 0–2.0) | Convert BPS to temperature: `temperatureBps / 1000`. Range is 0–20000 BPS = 0–20, but Gemini caps at 2. Recommendation: validate upper bound in adapter, reject if > 2.0. |
| `settings.timeoutMs` | Implicit in HTTP client timeout | HTTP request timeout. | Gemini API timeout is server-determined (typical 120s). POW timeout is client-side. Mapping is standard. |
| `tools: string[]` | Function names to enable | Gemini function calling requires tool definitions. | POW specifies tool names but not definitions. Adapter must load or provide definitions. Recommendation: POW adapter requires tool definitions to be pre-configured (e.g., OpenAPI spec or JSON schema); adapter does not generate tool definitions from names alone. Policy: only named, pre-approved tools are enabled. |
| `policy.networkAccess: "provider_only"` | No network access control in Gemini itself | Gemini's function-calling tools may access the network (if configured). | Gemini does not expose a "disable network" flag. Recommendation: document that POW's `policy.networkAccess` is aspirational for Gemini; the policy is enforced by not enabling network-capable tools in POW. Actual network access depends on Gemini's tool definitions and provider-side configuration. |
| `policy.writeActions: "forbidden"` | No direct write-action control | If tool definitions include write actions (e.g., update database), they are available. | Recommendation: same as above—POW enforces by not enabling such tools. Provider-side tool definitions are the actual gate. |
| `policy.rawResponseRetention: "forbidden"` | Gemini returns raw response | Response is retained in Gemini's logs. | Gemini's retention policy is set via API parameters (e.g., `request_options`). POW does not control this (not exposed in v1 API). Recommendation: document that POW's `rawResponseRetention: "forbidden"` is a configuration intent, not a guarantee of Gemini's behavior. User should review Gemini's data-retention documentation separately. Credential config may include instructions to set Gemini-side retention policies. |
| `ceilings.maxInputTokens`, `ceilings.maxOutputTokens` | Enforced by POW before request | Checked against estimate; quarantine if exceeded. | Straightforward. |
| `ceilings.maxCostMicrousd` | Enforced by POW | Checked after response; quarantine if exceeded. | Straightforward. Relies on user providing accurate pricing in ModelProfile. |
| `estimate.inputTokens`, `estimate.maximumCostMicrousd` | Computed by `estimateInputTokens` and `calculateCostMicrousd` | These are pre-request estimates. Actual usage is from response. | Straightforward. |
| `usage.inputTokens`, `usage.outputTokens`, `usage.totalTokens` | Gemini returns `usageMetadata { promptTokenCount, candidatesTokenCount, totalTokenCount }` | Map `promptTokenCount` → `inputTokens`, `candidatesTokenCount` → `outputTokens`. | Straightforward. Adapter must normalize. |
| `costMicrousd` | Computed from usage and ModelProfile pricing | `calculateCostMicrousd(profile, inputTokens, outputTokens)` | Straightforward. Deterministic. |
| `finishReason` | Gemini returns stop reason (e.g., "STOP", "MAX_TOKENS", "SAFETY") | Record as string. | Straightforward. |
| `consentHash` | SHA-256 of plan without consentHash | Standard hash. | Straightforward. |

### Gemini-Specific Challenges

#### 1. Capability Negotiation

**POW contract:** ModelProfile declares `supportsTemperature: boolean`. Plan includes settings reflecting the profile's capabilities. At request time, adapter uses only declared capabilities.

**Gemini complexity:**
- Different Gemini models have different capabilities (Gemini 2.0 Flash supports extended thinking; Gemini 1.5 Flash does not).
- Gemini API supports features like `topK`, `topP`, reasoning effort, code execution, retrieval (Grounding).
- POW's ModelProfile is static; capabilities are binary (supported or not).

**Gap:** If a user selects a model and specifies `capabilityTier: "advanced"`, but that model's tier is not advanced, the adapter must reject or degrade silently. POW's invariant (SECURITY.md #32): "Unsupported provider capabilities do not silently weaken semantics."

**Recommendation:** Capability negotiation is explicit at ModelProfile time. For each Gemini model allowlisted, enumerate supported capabilities (temperature, topK, topP, reasoningEffort, toolUse, etc.). If a POW request specifies unsupported capabilities, the adapter rejects with `capability_not_supported` (new error code) rather than ignoring the request. Alternatively, the adapter soft-fails: logs a warning and proceeds without the unsupported setting. But POW's rule says "do not silently weaken." Recommendation: **hard fail if an unsupported capability is requested.**

#### 2. Structured Output Contract

**POW contract:** `PromptSpec` includes an `OutputContract` (text or JSON). Plan includes rendered `instructions: "Output must be valid JSON with schema X"`. Response text is validated against the contract. If invalid, output is quarantined.

**Gemini API support:**
- Gemini 2.0 Flash supports `responseFormat: { type: "json_schema", json_schema: {...} }`.
- Gemini 1.5 Flash does not.
- This is a capability, not a setting.

**Gap:** If user specifies `OutputContract.kind: "json"` and selects Gemini 1.5 Flash, the plan is rendered without structured-output enforcement in the API call. The model is prompted to return JSON, but Gemini doesn't enforce schema validation. Response may be invalid JSON or wrong structure. POW will quarantine invalid responses.

**Current behavior in M7:** OpenAI and Anthropic both support structured output (via different APIs). The adapter enforces it. If not available, the response is prompt-based only.

**Recommendation:** Model-by-model capability matrix. For Gemini 1.5 Flash: `supportsStructuredOutput: false`. For Gemini 2.0 Flash: `true`. If a plan specifies JSON structured output with a model that doesn't support it, the adapter warns and proceeds with prompt-based guidance only. The response validator will catch invalid JSON (existing behavior). This is a degradation but not a failure; the work continues. Document in provider-config guide that structured output is best-effort; older models fall back to validation-only.

#### 3. Tool Disabling

**POW contract:** `ProviderDispatchPlan.tools` lists enabled tool names. Disabled tools are not available. Policy is `writeActions: "forbidden"`, meaning write-capable tools are disabled.

**Gemini API:**
- Tool definitions are specified in the request (or pre-configured).
- If a tool is defined, it is available.
- Gemini does not have a per-request "disable this tool" flag.
- Tool definitions are user-provided or loaded from a schema.

**Gap:** POW specifies which tools are safe. Gemini needs to know which tools exist and their definitions. If POW says "disable write-capable tools," the adapter must not include them in the Gemini request—but the Gemini endpoint may not know what counts as "write-capable."

**Recommendation:** Tool definitions are configured separately from POW's runtime. A tool registry (external to POW, in provider configuration) defines each tool and its writeAction status. At request time, the adapter filters the tool list: only tools with `writeAction: false` are included in the Gemini request. This is consistent with M7 policy enforcement (tools are allowlisted; disallowed tools are not sent). No change to POW's logic; adapter includes the filtering.

#### 4. Safety Filter Responses

**POW contract:** Provider returns a response with status, text, and usage. If text is null or empty, it's a failure or quarantine.

**Gemini behavior:**
- If content is blocked by safety filters, Gemini returns a successful response with empty `text` and `finishReason: "SAFETY"`.
- Usage metadata is still provided.
- Status is 200 (success).

**Gap:** POW sees empty text and must decide: is this a quarantine, a provider failure, or a legitimate empty response? The finish reason disambiguates. If `finishReason: "SAFETY"`, it's a content policy block.

**Current handling in M7:** Anthropic returns content blocks similarly (status 200, empty text, reason). The adapter must map this to a safe outcome. 

**Recommendation:** Map Gemini's `SAFETY` finish reason to a ProviderQuarantine-like outcome with a safe error code. Introduce `refusal` error code (already in M7) to cover safety filters. If finish reason is `SAFETY`, return `{ status: "succeeded", text: "", finishReason: "SAFETY" }` and let the application decide whether to quarantine. Alternatively, hard-fail: if `SAFETY`, return a `refusal` error. Recommendation: hard-fail. POW's rule is "fail closed"; safety blocks should be visible to the user, not silently absorbed.

### Gemini Conformance Tests

Every adapter must pass the shared test suite (TEST_PLAN.md §Provider adapters):

| Test | Gemini Notes |
|---|---|
| Connection validation | Requires valid API key and Google Cloud project setup. Test against `google_api_key` environment variable. |
| Model listing / cache | Gemini model list changes frequently. Test should call Gemini's `listModels` endpoint or use a static allowlist from ModelProfile. |
| Capability negotiation | Test that capabilityTier (fast/balanced/advanced) is declared per model and enforced. |
| Request rendering | Test that instruction/data separation is preserved. System prompt → `system` role; user input → `user` message. |
| Response normalization | Test that usage (prompt/candidate tokens) is mapped correctly. Test that finish reasons are recorded. |
| Timeout / cancel / rate limit | Test timeout by setting `settings.timeoutMs` to a small value. Test rate-limit handling (retry with backoff, or return retryable error). |
| Auth / malformed response | Test invalid API key → `authentication_failed`. Test malformed JSON response → `malformed_response`. |
| Usage / cost capture | Test that token counts are accurate. Test cost calculation matches declared pricing. Test unknown-price behavior (see below). |
| No redirects to unapproved endpoints | Test that adapter calls only the Gemini endpoint (no redirect to other service). |
| No silent fallback from strict requirements | Test that if JSON structured output is required but model doesn't support it, adapter rejects (not falls back silently). |

### Deployment Considerations

- **Credential scope:** Gemini requires Google Cloud Project ID and API key. Ensure credential config includes both (not just key).
- **Regional endpoints:** Gemini may have regional variants (e.g., us-central1 vs. global). Recommendation: allow endpoint URL to be specified in credential config.
- **Quota and limits:** Google Cloud quotas are per-project and per-minute. POW's rate-limiting must account for shared quotas.
- **Cost tracking:** Gemini pricing is per-region and per-model. Ensure ModelProfile pricing is accurate and updated when Gemini pricing changes.

## Local-Model Adapters (llama.cpp, Ollama)

### Architectural Challenge: Price and Credential

**POW contract assumption:** Every provider has:
1. A credential (API key, username, password).
2. A per-token price (input and output).
3. A hosted endpoint (URL).
4. Usage accounting (tokens returned by provider).

**Local models break all four assumptions:**

| Assumption | Local Model Reality | Impact |
|---|---|---|
| Credential | None. Run locally; no auth required. | ModelProfile.credential is meaningless. Adapter ignores it. Recommendation: allow nullable credential in ModelProfile, or use a placeholder (e.g., `{ provider: "local", environmentVariable: "LOCAL_MODEL_NONE" }`). |
| Price | Zero (if run locally). Or cost is infrastructure (GPU, electricity), not per-token. | `inputMicrousdPerMillionTokens` and `outputMicrousdPerMillionTokens` are zero. Cost is not metered. Recommendation: set prices to 0. User bears infrastructure cost (GPU, memory). |
| Endpoint | localhost:8000 (or configured port). | No public URL. No hosting provider. Adapter assumes local server is running. | Recommendation: credential config specifies local endpoint URL (e.g., `http://localhost:8000`). No secrets involved. Adapter must verify endpoint is reachable before dispatch. |
| Usage accounting | No provider returns tokens. Adapter must estimate. | POW's cost calculation relies on reported tokens. If tokens are estimated, accuracy is degraded. | Recommendation: adapter estimates tokens using same heuristic as `estimateInputTokens` (UTF-8 bytes / 4). Actual tokens depend on tokenizer; estimate is a guess. Recommendation: document that local-model usage is estimated, not metered. Cost is indicative only. |

### Repository invariant: "There is no built-in model or price fallback."

**From ARCHITECTURE.md:**
> Provider configuration is parsed from server-only environment values into a strict registry. Each entry pins an exact provider/model pair, credential handle, price schedule, input/output ceilings, and supported settings. **There is no built-in model or price fallback.**

**For local models:** There is no default llama.cpp endpoint, no bundled model, no fallback when the local server is unavailable. User must configure the endpoint and model explicitly. If the server is down, the adapter fails (not retries indefinitely, not falls back to a different model). This is consistent with M7 behavior.

### Capability Mapping

| POW Contract | Local Model (llama.cpp / Ollama) | Mapping | Gap |
|---|---|---|---|
| `provider: "local"` | User-configured model name | Add `"local"` to `PROVIDER_IDS` enum. | Requires enum change. Local models are not a single provider; they are any model run locally. Recommendation: use `provider: "local"` and require model name in config. |
| `model: string` | e.g., "llama-2-7b-chat", "neural-chat" | User specifies exact model. | Model names vary by framework. Adapter accepts any string (user's responsibility). |
| `credential: { provider: "local", environmentVariable }` | Ignored | Placeholder or null. | Recommendation: use a placeholder to maintain schema compatibility: `{ provider: "local", environmentVariable: "LOCAL_ENDPOINT_URL" }`. The environment variable specifies the local endpoint (e.g., `http://localhost:8000`), not a secret. |
| `inputMicrousdPerMillionTokens`, `outputMicrousdPerMillionTokens` | 0 | Set to 0. | Cost is infrastructure, not metered. Document in provider config. |
| `maxInputTokens`, `maxOutputTokens` | Depends on model and hardware | User must know limits and set accordingly. Typical: 4K–32K input, 1K–8K output. | No automatic detection. Recommendation: provide reference values in provider-config guide for common models. |
| `allowedTools: string[]` | Model may support function calling (if fine-tuned for it). | Model determines support. User specifies tools they know the model supports. | Recommendation: document that local models may or may not support tool use; function definitions are user-provided. |
| `supportsTemperature: boolean` | Most models support it. | Set to `true` for most models. | Straightforward. |
| `renderedDeveloperInstructions` | May be supported via system prompt or prefix. Depends on model fine-tuning. | Adapter includes in the prompt (e.g., `[SYSTEM] instructions [/SYSTEM]` or similar, depending on chat format). | Model training determines support. Recommendation: document that local models vary; instruction/data separation is maintained by adapter, but model quality depends on fine-tuning. |
| `renderedUserInput` | Included in the prompt. | Adapter formats as user message. | Straightforward. |
| `settings.maxOutputTokens` | `max_tokens` in API. | Direct mapping. | Straightforward. |
| `settings.temperatureBps` | `temperature` (0–2.0 typically). | Convert BPS → temperature. | Straightforward. |
| `settings.timeoutMs` | HTTP request timeout on client. | Client timeout. | Straightforward. |
| `tools: string[]` | Function definitions provided by user. | Adapter includes in request (if model supports it). | Model support varies. Recommendation: document that function calling is optional and model-dependent. |
| `policy.networkAccess: "provider_only"` | Irrelevant | Local model has no network. | Straightforward. |
| `policy.writeActions: "forbidden"` | Tools may include write actions. | Adapter enforces: only allowlisted tools are enabled. | Same as Gemini—POW filters tools; model execution depends on tool definitions. |
| `policy.rawResponseRetention: "forbidden"` | Local model output is retained in logs. | No external retention. | Straightforward. Local logs are under user's control. |
| `usage.inputTokens`, `usage.outputTokens`, `usage.totalTokens` | Estimated by adapter. | Adapter estimates tokens using UTF-8 bytes / 4. Actual tokens depend on local tokenizer. | Estimation is inaccurate. Recommendation: document that usage is estimated; cost is not metered. |
| `finishReason` | Model returns stop reason (e.g., "stop", "length"). | Record as string. | Straightforward. |

### Local-Model-Specific Challenges

#### 1. Server Availability and Health Check

**POW assumption:** Provider is always available. Retries are bounded.

**Local model reality:** The local server may not be running. Network may be misconfigured. GPU may be OOM.

**Recommendation:** Before dispatch, adapter calls a health-check endpoint on the local server (e.g., `GET /health`). If unreachable, return `credential_unavailable` error (reuse existing code; endpoint unavailable is like credential missing). Do not retry indefinitely; fail fast. Timeout for health check is 5 seconds.

#### 2. Token Estimation vs. Actual Tokens

**POW design:** Estimate tokens before request (via `estimateInputTokens`). Actual tokens are reported by provider. Cost is calculated from actual tokens. If actual > estimated, check against ceiling and quarantine if exceeded.

**Local model reality:** Local models may not return token counts. Llama.cpp and Ollama may include usage metadata, but format varies. If tokens are unavailable, adapter must estimate input and output separately.

**Recommendation:**
1. Adapter queries local server for token count after generation (if API supports it).
2. If unavailable, adapter estimates output tokens: `(output_text.length / 4)`.
3. Cost is recalculated with estimated output tokens.
4. If cost exceeds ceiling, quarantine. This is the same logic as for any provider.
5. Document that local-model token counts are estimates; cost is approximate.

#### 3. Model Tokenizer Mismatch

**Example:** POW estimates input as 1000 tokens (100KB / 4). Actual model tokenizer produces 1200 tokens. The model's context limit is 2048 tokens. After input, only 848 tokens remain for output. But POW's ceiling is `maxOutputTokens: 1024`. The model truncates at 848 tokens. Finish reason is `"length"`. Output is truncated.

**POW contract:** If output is truncated, return `truncated` error code. Application treats it as a failure or quarantine.

**Recommendation:** This is inherent to estimated token counts. Document in provider-config guide: local-model usage is estimated; truncation is possible if tokenizers differ. Recommend setting `maxOutputTokens` conservatively below the actual model limit.

#### 4. No Per-Model Usage Tracking

**POW design:** Usage is tracked per model, per workspace. Cost is metered. Budgets are enforced.

**Local model reality:** There is no central usage database. If multiple users share a local server, POW has no way to know who used how many tokens. Cost is not metered per request.

**Recommendation:** Document that local models are designed for single-user or trusted-user scenarios. POW's cost ceiling is still enforced locally (per-request), but there is no cross-user or historical cost tracking. This is acceptable for dev/testing environments. For production shared local-model infrastructure, a separate usage-tracking layer is required (outside POW scope for M8).

### Local-Model Conformance Tests

| Test | Local-Model Notes |
|---|---|
| Connection validation | Test health check on localhost. Test invalid endpoint → `credential_unavailable`. |
| Model listing / cache | No model-listing endpoint typical for local models. Test accepts user-configured model name. |
| Capability negotiation | Test that capabilityTier is user-declared (no auto-detection). |
| Request rendering | Test that instruction/data separation is preserved (format depends on model's chat template). |
| Response normalization | Test that output is captured. Test that usage is estimated if unavailable. |
| Timeout / cancel | Test timeout on local request. Test that cancel (CTRL+C) is handled. |
| Auth / malformed response | Test invalid endpoint → error. Test malformed output (e.g., truncated JSON) → validation error. |
| Usage / cost capture | Test that token estimates are calculated. Test cost is based on estimates. Test ceiling is enforced. |
| No redirects | Endpoint is localhost; no redirects expected. |
| No silent fallback | Test that if chat format is required but model doesn't support it, adapter rejects. |

### Deployment Considerations

- **Server startup:** User must start llama.cpp or Ollama separately. POW does not manage the server. Recommendation: document in quickstart how to run `ollama serve` or `llama-server`.
- **Model downloads:** Local models are large (GB scale). User must download the model beforehand. Recommendation: document model download URLs and sizes in provider-config guide.
- **Hardware requirements:** Local inference requires significant GPU/CPU. Recommendation: document hardware requirements per model (e.g., "llama-2-7b requires 8GB VRAM").
- **Performance:** Local inference is slower than cloud. Timeout and resource constraints are user's responsibility.

## Enum and Schema Changes

### PROVIDER_IDS enum

**Current:**
```ts
export const PROVIDER_IDS = ["openai", "anthropic"] as const;
```

**Proposed:**
```ts
export const PROVIDER_IDS = ["openai", "anthropic", "google", "local"] as const;
```

**Impact:**
- Provider names are propagated throughout the system (error codes, logging, UI).
- Adding new provider IDs is a non-breaking change to the enum, but callers must handle the new values.
- Conformance tests must cover all provider IDs.

### ModelProfile schema

**Current:** credential is required.

**Proposed for local models:** Allow nullable credential or use placeholder.

**Option A: Nullable credential (breaking change)**
```ts
credential: ProviderCredentialHandleSchema.optional(),
```

**Option B: Placeholder credential (non-breaking)**
```ts
credential: ProviderCredentialHandleSchema, // still required, but ignored for local
```

**Recommendation:** Option B. Keep credential required for schema compatibility. For local models, use a placeholder: `{ provider: "local", environmentVariable: "LOCAL_ENDPOINT_URL" }`. The environment variable points to the local endpoint (e.g., `http://localhost:8000`), not a secret. This maintains schema validation and doesn't require callers to handle optional fields.

### Pricing for local models

**Current:** Prices are required integers (microusd per million tokens).

**Proposed:** Allow zero prices for local models.

**Recommendation:** No schema change. Set `inputMicrousdPerMillionTokens` and `outputMicrousdPerMillionTokens` to 0 for local models. Cost ceiling enforcement still applies (ceiling is checked, but cost is always 0). This is correct semantically: local models have zero metered cost.

## Testing Requirements

### Unit tests
- Gemini credential parsing (API key, project ID).
- Gemini token mapping (prompt/candidate → input/output).
- Local-model token estimation (UTF-8 bytes / 4).
- Local-model health check.

### Integration tests
- Gemini live request (requires valid credentials; opt-in test).
- Local-model request via Ollama (requires running server).
- Fallback from structured output (Gemini 1.5) to prompt-based (both models).
- Cost calculation for zero-priced local models.

### Conformance tests
- Both adapters pass the shared provider conformance suite.
- Gemini-specific: capability negotiation, safety-filter handling, multiple models.
- Local-specific: health check failure, estimated tokens, missing usage metadata.

### Security tests
- Gemini: credentials are not logged or exported; raw response retention is honored (advisory).
- Local: no network exposure (local endpoint only); no secret leakage.
- Both: policy enforcement (tools, network access, write actions).

## Error Code Coverage

**Existing error codes (must be covered by new adapters):**

| Code | Gemini | Local | Trigger |
|---|---|---|---|
| consent_mismatch | No | No | Plan hash mismatch (validation layer, not adapter-specific). |
| consent_expired | No | No | Consent lifetime exceeded (validation layer). |
| consent_already_used | No | No | Consent consumed twice (validation layer). |
| model_not_allowed | Yes | Yes | Model not in allowlist. |
| credential_unavailable | Yes (auth fails) | Yes (health check fails) | Invalid key or endpoint unreachable. |
| policy_blocked | Yes | Yes | Tool or capability disabled by policy. |
| cost_limit_exceeded | Yes | Yes | Actual cost > ceiling. |
| timeout | Yes | Yes | Request exceeds `settings.timeoutMs`. |
| rate_limited | Yes | Yes | Provider returns 429 or adapter's own rate-limiting triggers. |
| authentication_failed | Yes | Yes | Invalid credential. |
| provider_failure | Yes | Yes | Generic provider error (500, internal error). |
| malformed_response | Yes | Yes | Response is not valid JSON or structure. |
| refusal | Yes | Yes | Model refuses (safety filter, policy, etc.). |
| truncated | Yes | Yes | Output exceeds max_output_tokens; partial result returned. |
| output_contract_violation | Yes | Yes | JSON structured output doesn't match schema. |

**Recommendation:** Ensure both adapters produce these error codes correctly. If an error is not applicable (e.g., consent_mismatch is validation-layer only), adapter should not emit it; the validation layer does.

## Threat Model Delta

### New threats from Gemini

1. **API key leakage:** Gemini API key is sent over the network. If compromised, attacker can use the key.
   - Control: Key is stored in environment variable, never logged, never exported. HTTPS transport is assumed (Google API requires it). POW's loopback restriction and host/origin validation don't apply to outbound provider calls.
   - Residual risk: If the local machine is compromised, the key can be stolen. No mitigation at POW level; OS security applies.

2. **Gemini data retention:** Google retains requests and responses for processing and improvements (per their privacy policy).
   - Control: POW documents this in provider-config guide. User's decision to use Gemini implies acceptance of Google's retention.
   - Residual risk: POW does not control Gemini's retention policy. User must review Google's terms.

3. **Model update drift:** Gemini model weights or tokenizer change. Same request produces different output.
   - Control: Model is pinned in ModelProfile. If Gemini updates the model in place (e.g., Gemini 1.5 Flash v1 → v2), POW sees the same model name but different behavior. Recommendation: document that POW cannot guarantee model stability across Gemini updates. User should test and verify behavior after Gemini updates.

### New threats from local models

1. **Server compromise:** Local model server is compromised. Attacker intercepts requests/responses or modifies outputs.
   - Control: Local server is run on the user's machine. Network exposure is to localhost only (assumed secure). POW connects via HTTP (not HTTPS; localhost). Recommendation: if local server is run on a network interface beyond localhost, use HTTPS and authentication.

2. **Model poisoning:** User downloads a malicious model. Model generates harmful outputs or exfiltrates prompts.
   - Control: Model source is user's responsibility. POW does not validate model source or binary. Recommendation: recommend reputable model sources (Hugging Face, etc.); document risks of unverified models.

3. **Resource exhaustion:** Untrusted prompt causes local model to loop, OOM, or consume indefinitely.
   - Control: POW enforces `settings.timeoutMs` and `settings.maxOutputTokens`. If model exceeds timeout, request is aborted. If output exceeds ceiling, response is quarantined. Same controls as any provider.
   - Residual risk: Before timeout, model may consume significant resources (GPU memory, CPU). No mitigation within POW.

### Existing invariants still apply

- Credentials are never logged or exported (Gemini API key is in environment).
- Provider requests are reconstructed from immutable prompts and approved context.
- Instruction/data separation is preserved (system prompt separate from user input).
- Policy is enforced (tools, network access, write actions).
- Cost is metered and ceilings enforced.

## Sequencing

### Phase 1: Design (M8 planning)
1. Finalize error code handling for both adapters.
2. Design local-model health-check strategy.
3. Design token estimation fallback for local models.
4. Document Gemini capability matrix per model.

### Phase 2: Enum and schema (M8 or M9)
1. Update `PROVIDER_IDS` enum.
2. Add provider entries to `ProviderDispatchError`.
3. Update conformance test fixtures.

### Phase 3: Gemini adapter (M9)
1. Implement Gemini API client wrapper.
2. Map ProviderDispatchPlan to Gemini request format.
3. Normalize Gemini response to ProviderSuccess/Quarantine.
4. Handle capability negotiation and safety filters.
5. Pass conformance tests.
6. Opt-in live test (requires credentials).

### Phase 4: Local-model adapter (M9)
1. Implement health-check endpoint.
2. Map ProviderDispatchPlan to local API format (llama.cpp or Ollama).
3. Normalize response and estimate tokens.
4. Pass conformance tests.
5. Integration test with running Ollama instance.

### Phase 5: Documentation (M9–M10)
1. Provider-config guide for Gemini (API key setup, model allowlist, pricing).
2. Provider-config guide for local models (server setup, model downloads, hardware requirements).
3. Quickstart: run Ollama and configure POW.
4. Known limitations: token estimation, safety filters, model drift.

## Open Owner Questions

1. **Local model for M8 MVP:** Should M8 prioritize Gemini (production-ready, cloud-hosted) over local models (dev-friendly, hardware-dependent)? Or both in M9?

2. **Token accuracy tolerance:** For local models, how much token-estimate error is acceptable? (E.g., ±20% is typical.) Should cost estimates account for this?

3. **Gemini safety filter UX:** When Gemini blocks content with `SAFETY`, should POW show the user "content was blocked" or fail silently? Recommendation: show the user (fail loudly).

4. **Local model multi-tenancy:** If users share a local Ollama server, how does POW track usage per user? (Out of scope for M8, but affects production deployment.)

5. **Model allowlist maintenance:** Who maintains the Gemini and local-model allowlists? (User, in provider config?) Should POW auto-detect available local models?

6. **Fallback chain:** If primary provider is unavailable, should POW auto-retry with a fallback provider? (Currently: no. Each plan is specific. Recommendation: no change in M8.)

7. **Cost ceiling enforcement for free models:** Should POW still enforce `maxCostMicrousd` for local models (pricing is 0)? Recommendation: yes, for consistency; ceilings are about resource limits, not cost alone.

## Conclusion

Adding Gemini and local-model adapters to POW is feasible within the existing provider contract. Both adapters fit the ProviderDispatchPlan and ProviderSuccess/Quarantine model. No breaking changes to core systems are required.

**Gemini challenges:** Capability negotiation per model, structured-output support variance, safety-filter handling, and data retention (Google's, not POW's). All are manageable through clear documentation and adapter logic.

**Local-model challenges:** No credential, no metered cost, no remote endpoint, estimated tokens, variable tokenizers, and server availability. Addressed through placeholder credentials, zero pricing, health checks, and token estimation fallbacks.

**Key principle:** Provider adapters are adapters. They map provider-specific APIs to POW's contract. They do not change the contract itself. Both Gemini and local models can be added as adapters without modifying `@pow/providers`, approval logic, or consent machinery.

The main implementation work is in adapter code (`packages/application/src/providers/*.ts` or similar location to be determined). Conformance tests ensure both adapters satisfy POW's invariants. Documentation makes capabilities and limitations clear to users.

With careful design and thorough testing, M8 or M9 can ship with Gemini (immediate production value) and local models (dev/cost savings value) without compromising POW's security, auditability, or determinism.
