# Milestone 4 Handoff — Consent-Bound Provider Dispatch

## Outcome

Milestone 4 is implemented and verified. Prompt Operations Workbench can now make live OpenAI Responses API and Anthropic Messages API requests, but only through an explicitly configured, fail-closed dispatch boundary. No provider is enabled by default. Milestone 5 evaluation and optimization work has not started.

Version: `0.4.0-m4`

Baseline commit: `b9cb5bb` (`Initial commit: Milestone 3 — local-first prompt/workflow workbench`)

Repository state: the M4 changes are present in the working tree and are not committed.

## Delivered

- New `@pow/providers` package with provider-neutral plans, allowlisted model profiles, deterministic token/cost accounting, safe errors, and injected transport.
- OpenAI Responses API adapter using separate developer/user channels and `store: false`.
- Anthropic Messages API adapter using top-level system content and user messages.
- Credential-free canonical request renderer shared by the preview, persisted request artifact, and authenticated adapter.
- Server-only `OPENAI_API_KEY` and `ANTHROPIC_API_KEY` handles; values never enter browser DTOs, SQLite, artifacts, or safe errors.
- Strict `POW_PROVIDER_PROFILES_JSON` configuration with exact provider/model, prices, token limits, and temperature capability. Invalid or missing configuration disables dispatch.
- Exact-send planning that binds the immutable prompt revision, optional frozen context manifest/items, rendered instruction/data hashes, provider/model, settings, token ceilings, cost ceiling, creation/expiry, and unique plan ID.
- Complete browser review of instructions, user/context data, context hashes and sensitivity, credential-free request, estimates, ceilings, and provider data-handling notice.
- Explicit local-user consent that expires, is hash-bound, and is consumed atomically once before credential resolution or transport.
- Post-response enforcement for returned model, refusal, truncation, unexpected tool output, output contract, reported tokens, and calculated cost.
- Quarantine outcome that withholds response text when reported usage exceeds the approved token or cost ceiling.
- Additive SQLite migration `0003_m4_provider_dispatch` with immutable plans/consent/outcomes/artifact references, append-only hash-chained events, and optimistic lifecycle heads.
- Safe API route `/api/v1/providers` protected by the existing loopback Host/Origin/session/CSRF boundary.
- M4 documentation and environment example.

## Security decisions

- Previewing never performs provider egress.
- Provider endpoints are fixed in the adapter; arbitrary URLs, tools, and write actions are unavailable.
- `planId` is the replay nonce. A persisted consent and atomic status transition guarantee one attempted dispatch.
- Consent is intentionally burned before credential resolution and network transport. Every failure or retry requires a new plan and human review.
- Model profiles and prices have no built-in fallback because model catalogs and pricing change over time.
- The approved cost ceiling is a preflight estimate and post-response output-release rule, not a guaranteed provider billing cap. The UI says this explicitly.
- OpenAI `store: false` is presented as a request setting, not a zero-retention promise.
- Raw provider bodies and raw failure messages are not retained. Validated successful output is stored as a content-addressed artifact; quarantined output is discarded.

## Configuration

Copy `.env.example` to `.env`, set only the provider keys you intend to use, and define one-line strict JSON in `POW_PROVIDER_PROFILES_JSON`. The example contains every required field. Use current prices and exact model identifiers from the provider before enabling a profile.

The development server remains loopback-only at `http://127.0.0.1:3210`.

## Verification evidence

- `pnpm check`: passed.
- ESLint: passed with zero warnings.
- All package and web TypeScript checks: passed.
- Vitest: 9 files, 82 tests passed.
- Production Next.js build: passed; `/api/v1/providers` is a dynamic server route.
- Provider core: 20 focused tests.
- Provider persistence: 12 focused tests.
- Application provider acceptance: 4 focused tests covering no-egress preview, one-shot success, safe provider failure, quarantine, and invalid configuration.
- Production no-credential smoke: page `200`; Provider Dispatch rendered; configuration valid but disabled; zero profiles/handles exposed; hostile-origin POST rejected `403`.
- No live provider credentials or network calls were used in tests.

## Residual risks and deliberate limits

- Screenshot-level browser interaction was not available in this session. The production page was checked through rendered markup and HTTP behavior.
- Token estimates use a deterministic conservative approximation before dispatch; provider-reported usage is authoritative after dispatch.
- Provider billing can exceed the estimate even when output is quarantined.
- Credential environment-variable names are stored as non-secret handles; credential values are not.
- No streaming, automatic retry, provider tool calls, arbitrary external actions, evaluations, optimizer, additional providers, cloud sync, accounts, teams, or telemetry.
- Local project data still relies on operating-system account and disk protection; application-level encryption is not claimed.

## Next milestone

Begin Milestone 5 only after review of this boundary. Keep evaluation and optimizer logic observational and deterministic: it must never grant authority, silently promote a prompt, change provider consent, or mutate a canonical workflow without a separate explicit user decision.

## Primary references

- OpenAI Responses API: https://platform.openai.com/docs/api-reference/responses
- OpenAI API quickstart/authentication: https://platform.openai.com/docs/quickstart/make-your-first-api-request
- OpenAI endpoint data controls: https://platform.openai.com/docs/models/default-usage-policies-by-endpoint
- Anthropic Messages API: https://platform.claude.com/docs/en/api/messages/create
- Anthropic authentication: https://platform.claude.com/docs/en/manage-claude/authentication
