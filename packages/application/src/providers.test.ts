import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ProviderHttpRequest, ProviderTransport } from "@pow/providers";
import { afterEach, describe, expect, it } from "vitest";

import { createApplication } from "./index";

const cleanup: string[] = [];
const applications: Array<{ close(): void }> = [];

afterEach(() => {
  for (const application of applications.splice(0)) application.close();
  for (const directory of cleanup.splice(0)) rmSync(directory, { force: true, recursive: true });
});

const providerEnvironment = (overrides: Record<string, string | undefined> = {}) => ({
  OPENAI_API_KEY: "sk-test-value-never-persist",
  POW_PROVIDER_PROFILES_JSON: JSON.stringify([{
    provider: "openai",
    model: "gpt-test",
    inputMicrousdPerMillion: 1_000_000,
    outputMicrousdPerMillion: 1_000_000,
    maxInputTokens: 100_000,
    maxOutputTokens: 2_000,
    supportsTemperature: true,
  }]),
  ...overrides,
});

async function fixture(transport: ProviderTransport, environment = providerEnvironment()) {
  const dataDir = mkdtempSync(join(tmpdir(), "pow-provider-application-"));
  cleanup.push(dataDir);
  const application = createApplication({ dataDir, environment, providerTransport: transport });
  applications.push(application);
  const project = await application.projects.create({
    goal: "Review a provider response under explicit local consent.",
    sensitivity: "confidential",
  });
  const prompt = await application.prompts.create({
    projectId: project.id,
    name: "Consent-bound reviewer",
    spec: {
      objective: "Return a concise governed review.",
      task: "Review the supplied subject.",
      role: "Act as a careful reviewer.",
      constraints: ["Do not invent facts."],
      variables: [{ name: "subject", description: "The subject to review.", required: true }],
      outputFormat: { kind: "text", instructions: "Return concise plain text." },
    },
  });
  return { application, project, prompt };
}

async function planFor(application: ReturnType<typeof createApplication>, promptVersionId: string) {
  return application.providers.plan({
    promptVersionId,
    profileId: "openai:gpt-test",
    variables: { subject: "A local release decision." },
    contextManifestId: null,
    maxOutputTokens: 100,
    approvedBudgetMicrousd: 10_000,
  });
}

const openAiSuccess = (inputTokens = 50, outputTokens = 10) => ({
  status: 200,
  body: {
    id: "resp_safe_123",
    status: "completed",
    model: "gpt-test",
    output: [{ type: "message", content: [{ type: "output_text", text: "The reviewed decision is ready." }] }],
    usage: { input_tokens: inputTokens, output_tokens: outputTokens, total_tokens: inputTokens + outputTokens },
  },
});

describe("consent-bound provider application", () => {
  it("builds a complete credential-free preview without egress, then sends exactly once", async () => {
    const requests: ProviderHttpRequest[] = [];
    const { application, prompt } = await fixture(async (request) => {
      requests.push(request);
      return openAiSuccess();
    });

    const plan = await planFor(application, prompt.currentVersion.id);
    expect(requests).toHaveLength(0);
    expect(plan.requestPreview).toContain("https://api.openai.com/v1/responses");
    expect(plan.requestPreview).toContain("\"store\":false");
    expect(plan.requestPreview).not.toContain("sk-test-value-never-persist");
    expect(plan.instructionText).toContain("TASK");
    expect(plan.dataText).toContain("A local release decision.");
    expect(plan.settings).toMatchObject({ maxOutputTokens: 100, tools: [], networkAccess: "provider_only" });

    const outcome = await application.providers.execute({ planId: plan.planId, consentHash: plan.consentHash });
    expect(outcome).toMatchObject({ status: "succeeded", output: "The reviewed decision is ready." });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.headers.authorization).toBe("Bearer sk-test-value-never-persist");
    await expect(application.providers.execute({ planId: plan.planId, consentHash: plan.consentHash }))
      .rejects.toMatchObject({ name: "ProviderPlanError" });
  });

  it("records provider failures using safe codes without exposing raw response bodies", async () => {
    const { application, prompt } = await fixture(async () => ({
      status: 500,
      body: { error: { message: "raw provider failure sk-should-never-return" } },
    }));
    const plan = await planFor(application, prompt.currentVersion.id);
    const outcome = await application.providers.execute({ planId: plan.planId, consentHash: plan.consentHash });
    expect(outcome).toMatchObject({ status: "failed", output: null, errorCode: "provider_failure" });
    expect(JSON.stringify(outcome)).not.toContain("raw provider failure");
    expect(JSON.stringify(outcome)).not.toContain("sk-should-never-return");
  });

  it("quarantines and withholds responses whose reported usage exceeds consent", async () => {
    const { application, prompt } = await fixture(async () => openAiSuccess(100_001, 10));
    const plan = await planFor(application, prompt.currentVersion.id);
    const outcome = await application.providers.execute({ planId: plan.planId, consentHash: plan.consentHash });
    expect(outcome).toMatchObject({ status: "quarantined", output: null, inputTokens: 100_001 });
    expect(JSON.stringify(outcome)).not.toContain("The reviewed decision is ready.");
  });

  it("fails closed for invalid profiles and never invokes transport", async () => {
    let calls = 0;
    const transport: ProviderTransport = async () => {
      calls += 1;
      return openAiSuccess();
    };
    const invalidEnvironment = providerEnvironment({ POW_PROVIDER_PROFILES_JSON: "[{\"provider\":\"openai\",\"unknown\":true}]" });
    const { application, prompt, project } = await fixture(transport, invalidEnvironment);
    await expect(planFor(application, prompt.currentVersion.id)).rejects.toMatchObject({ name: "ProviderConfigurationError" });
    expect(await application.providers.status(project.id)).toMatchObject({ configured: false, configurationValid: false, profiles: [] });
    expect(calls).toBe(0);
  });
});
