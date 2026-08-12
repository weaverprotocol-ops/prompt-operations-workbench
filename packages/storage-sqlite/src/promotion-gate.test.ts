import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { newId, type ProjectBriefPayload } from "@pow/domain";
import { promptSpecHash, type PromptVersionContent } from "@pow/prompt-engine";
import { afterEach, describe, expect, it } from "vitest";

import { NotFoundError, PowRepository } from "./index";

const roots: string[] = [];
const temporaryRoot = (): string => {
  const root = join(tmpdir(), `pow-promotion-gate-${newId()}`);
  mkdirSync(root, { recursive: true });
  roots.push(root);
  return root;
};

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const brief = (): ProjectBriefPayload => ({
  title: "Promotion gate coverage",
  subject: "Prompt promotion",
  desiredOutcome: "Prove the gate cannot be bypassed",
  audience: null,
  deliverableType: null,
  deadline: null,
  importance: "normal",
  constraints: [],
  sensitivity: "internal",
  successCriteria: [],
  knownFacts: [],
  assumptions: [],
  unknowns: [],
  sourceRefs: [],
});

const promptContent = (objective = "Return a concise result."): PromptVersionContent => ({
  schemaVersion: "1.0.0",
  name: "Gate analyst",
  purpose: "Produce a grounded evidence summary.",
  task: "Analyze the approved inputs and return the requested summary.",
  variables: [],
  modules: [
    { kind: "authority", text: "You are a careful assistant." },
    { kind: "objective", text: objective },
  ],
  contextPolicy: { enabled: false, mode: "sealed_untrusted_data", manifestRequired: true, injectionHandling: "report_and_ignore" },
  evidenceRules: { sourcePolicy: "approved_context_only", citationPolicy: "when_context_used", conflictPolicy: "report_conflict", unsupportedClaimPolicy: "omit" },
  failurePolicy: { missingRequiredInput: "stop_and_report", ambiguity: "ask_for_clarification", outputContractViolation: "reject", providerFailure: "return_error_without_fabrication" },
  modelConfig: { capabilityTier: "balanced", reasoningEffort: "medium", temperatureBps: 0, maxOutputTokens: 4_096, costTier: "standard" },
  toolPolicy: { mode: "none", allowedTools: [], networkAccess: "forbidden", writeActions: "forbidden" },
  outputContract: { kind: "text", format: "plain", instructions: "Return plain text.", minLength: 1, maxLength: 1_000, forbiddenSubstrings: [] },
});

const setup = () => {
  const path = join(temporaryRoot(), "pow.sqlite3");
  const repository = new PowRepository(path);
  const workspace = repository.createWorkspace("Primary");
  const { project } = repository.createProject(workspace.id, brief());
  const created = repository.createPromptTemplate(project.id, promptContent(), { name: "Gate analyst", state: "draft" });
  return { path, repository, project, created };
};

describe("prompt promotion gate", () => {
  it("blocks createPromptTemplate at a non-draft state with no intent", () => {
    const { repository, project } = setup();
    // @ts-expect-error — intentionally omitting the now-required promotionIntentId to prove the
    // runtime trigger still rejects an unbound non-draft write, not only the type system.
    expect(() => repository.createPromptTemplate(project.id, promptContent("direct canonical"), {
      name: "Bypass attempt",
      state: "canonical",
    })).toThrow(/promotion intent/);
    repository.close();
  });

  it("requires the intent's content hash to match the exact version being written", () => {
    const { repository, created } = setup();
    const wrongContent = promptContent("this is not what was reviewed");
    const intent = repository.createPromotionIntent(
      created.template.id,
      promptSpecHash(promptContent("what was actually reviewed")),
      "optimizer_promotion",
      "local-user-review",
      null,
    );
    expect(() => repository.appendPromptVersion(created.template.id, wrongContent, 0, {
      changeNote: "Attempt to reuse an intent for different content",
      state: "canonical",
      promotionIntentId: intent.id,
    })).toThrow(/promotion intent/);
    repository.close();
  });

  it("rejects an intent for an unknown template", () => {
    const { repository } = setup();
    expect(() => repository.createPromotionIntent(
      "missing-template",
      promptSpecHash(promptContent()),
      "optimizer_promotion",
      "local-user-review",
      null,
    )).toThrow(NotFoundError);
    repository.close();
  });

  it("consumes an intent exactly once; a second use fails even against fresh matching content", () => {
    const { repository, created } = setup();
    const content = promptContent("candidate for promotion");
    const intent = repository.createPromotionIntent(created.template.id, promptSpecHash(content), "optimizer_promotion", "local-user-review", null);
    repository.appendPromptVersion(created.template.id, content, 0, {
      changeNote: "First promotion",
      state: "candidate",
      promotionIntentId: intent.id,
    });
    expect(repository.getPromotionIntent(intent.id)?.consumed).toBe(true);
    expect(() => repository.appendPromptVersion(created.template.id, content, 1, {
      changeNote: "Replay",
      state: "candidate",
      promotionIntentId: intent.id,
    })).toThrow(/promotion intent/);
    repository.close();
  });

  it("keeps promotion intents append-only except for the single legal consumption transition", () => {
    const { repository, created } = setup();
    const content = promptContent("append-only coverage");
    const intent = repository.createPromotionIntent(created.template.id, promptSpecHash(content), "optimizer_rollback", "local-user-review", null);

    expect(() => repository.sqlite.prepare(
      "UPDATE prompt_promotion_intents SET authority_ref = 'tampered' WHERE id = ?",
    ).run(intent.id)).toThrow(/must consume the intent/);
    expect(() => repository.sqlite.prepare(
      "UPDATE prompt_promotion_intents SET consumed = 1, consumed_at = '2026-01-01T00:00:00.000Z', authority_ref = 'tampered' WHERE id = ?",
    ).run(intent.id)).toThrow(/immutable except consumption/);
    expect(() => repository.sqlite.prepare("DELETE FROM prompt_promotion_intents WHERE id = ?").run(intent.id))
      .toThrow(/immutable/);

    repository.appendPromptVersion(created.template.id, content, 0, {
      changeNote: "Legitimate consumption",
      state: "candidate",
      promotionIntentId: intent.id,
    });
    expect(() => repository.sqlite.prepare(
      "UPDATE prompt_promotion_intents SET consumed = 0, consumed_at = NULL WHERE id = ?",
    ).run(intent.id)).toThrow(/already consumed/);
    repository.close();
  });

  it("still enforces the gate on a freshly reopened repository that never touches optimizer-specific tables", () => {
    const { path, repository, created } = setup();
    repository.close();
    const reopened = new PowRepository(path);
    // @ts-expect-error — intentionally omitting the now-required promotionIntentId to prove the
    // runtime trigger still rejects an unbound non-draft write, not only the type system.
    expect(() => reopened.appendPromptVersion(created.template.id, promptContent("bypass on reopen"), 0, {
      changeNote: "Bypass attempt after restart",
      state: "canonical",
    })).toThrow(/promotion intent/);
    reopened.close();
  });

  it("does not gate archival, which is lifecycle rather than promotion", () => {
    const { repository, created } = setup();
    expect(() => repository.appendPromptVersion(created.template.id, promptContent("archived without intent"), 0, {
      changeNote: "Archive directly",
      state: "archived",
    })).not.toThrow();
    repository.close();
  });
});
