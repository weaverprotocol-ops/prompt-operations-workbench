import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { CheckSuiteSpec, DatasetSpec, RubricSpec } from "@pow/evaluation-engine";
import { PromotionBlockedError, StalePromotionApprovalError } from "@pow/optimizer-engine";
import { promptSpecHash, type PromptVersionContent } from "@pow/prompt-engine";
import type { ModelProfile } from "@pow/providers";
import { FileArtifactStore, PowRepository } from "@pow/storage-sqlite";
import { SqliteEvaluationRepository } from "@pow/storage-sqlite/evaluations";
import { SqliteOptimizerRepository } from "@pow/storage-sqlite/optimizer";
import { afterEach, describe, expect, it } from "vitest";

import { OptimizerNotFoundError } from "./optimizer";
import { createOptimizerService } from "./optimizer-service";

const roots: string[] = [];
const repositories: PowRepository[] = [];
afterEach(() => {
  for (const repository of repositories.splice(0)) {
    try { repository.close(); } catch { /* already closed */ }
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const promptContent = (objective = "Produce a grounded, concise summary."): PromptVersionContent => ({
  schemaVersion: "1.0.0",
  name: "Optimizer service analyst",
  purpose: "Summarize approved evidence.",
  task: "Summarize {{topic}} using only approved evidence.",
  variables: [{ name: "topic", description: "The topic to summarize.", type: "string", scope: "instruction", required: true }],
  modules: [
    { kind: "authority", text: "You are a careful evidence analyst." },
    { kind: "objective", text: objective },
    { kind: "constraints", items: ["Never invent facts."] },
  ],
  contextPolicy: { enabled: false, mode: "sealed_untrusted_data", manifestRequired: true, injectionHandling: "report_and_ignore" },
  evidenceRules: { sourcePolicy: "approved_context_only", citationPolicy: "when_context_used", conflictPolicy: "report_conflict", unsupportedClaimPolicy: "omit" },
  failurePolicy: { missingRequiredInput: "stop_and_report", ambiguity: "ask_for_clarification", outputContractViolation: "reject", providerFailure: "return_error_without_fabrication" },
  modelConfig: { capabilityTier: "balanced", reasoningEffort: "medium", temperatureBps: 0, maxOutputTokens: 4_096, costTier: "standard" },
  toolPolicy: { mode: "none", allowedTools: [], networkAccess: "forbidden", writeActions: "forbidden" },
  outputContract: { kind: "text", format: "plain", instructions: "Return plain text.", minLength: 1, maxLength: 1_000, forbiddenSubstrings: [] },
});

const pricingProfile: ModelProfile = {
  provider: "openai", model: "gpt-5-test",
  credential: { provider: "openai", environmentVariable: "OPENAI_API_KEY" },
  inputMicrousdPerMillionTokens: 500, outputMicrousdPerMillionTokens: 1_500,
  maxInputTokens: 100_000, maxOutputTokens: 4_096, allowedTools: [], supportsTemperature: true,
};

// Passes against the fixture's default objective ("...grounded, concise summary."): only checks
// for a phrase that is present. Used by the eligible-candidate ("happy path") tests.
const checkSuite = (): CheckSuiteSpec => ({
  schemaVersion: "1.0.0", name: "Instruction checks", description: null,
  checks: [
    { id: "must_be_grounded", name: "Mentions grounded", type: "required_phrases", required: true, phrases: ["grounded"], caseSensitive: false },
  ],
});

// Additionally forbids "concise" — which the default objective always contains, and which R1
// (constraint addition only) can never remove. Used by tests that deliberately prove a real,
// unfakeable required-check failure.
const checkSuiteWithBannedPhrase = (): CheckSuiteSpec => ({
  schemaVersion: "1.0.0", name: "Instruction checks with a banned phrase", description: null,
  checks: [
    { id: "must_be_grounded", name: "Mentions grounded", type: "required_phrases", required: true, phrases: ["grounded"], caseSensitive: false },
    { id: "no_concise", name: "Forbids concise", type: "banned_phrases", required: true, phrases: ["concise"], caseSensitive: false },
  ],
});

const dataset = (promptTemplateId: string): DatasetSpec => ({
  schemaVersion: "1.0.0", name: "Service coverage cases", description: null,
  association: { kind: "prompt", promptTemplateId },
  cases: [
    { id: "validation_ok", name: "Validation", tags: [], split: "validation", input: { topic: "quarterly revenue" }, expectedConditions: ["Answer exists"], reference: null },
    { id: "validation_missing_variable", name: "Missing variable", tags: [], split: "validation", input: {}, expectedConditions: ["Answer exists"], reference: null },
    { id: "held_out_ok", name: "Held out", tags: [], split: "held_out", input: { topic: "annual guidance" }, expectedConditions: ["Answer exists"], reference: null },
  ],
});

// No deliberate compile failure — used by tests that need eligibility to be genuinely reachable.
const cleanDataset = (promptTemplateId: string): DatasetSpec => ({
  schemaVersion: "1.0.0", name: "Clean coverage cases", description: null,
  association: { kind: "prompt", promptTemplateId },
  cases: [
    { id: "validation_ok", name: "Validation", tags: [], split: "validation", input: { topic: "quarterly revenue" }, expectedConditions: ["Answer exists"], reference: null },
    { id: "held_out_ok", name: "Held out", tags: [], split: "held_out", input: { topic: "annual guidance" }, expectedConditions: ["Answer exists"], reference: null },
  ],
});

const rubricSpec = (): RubricSpec => ({
  schemaVersion: "1.0.0", name: "Optimizer quality rubric", description: "One required quality metric.", passingScoreBps: 6_000,
  metrics: [{ id: "quality", name: "Quality", description: "The candidate output is useful and grounded.", weightBps: 10_000, thresholdBps: 6_000, requiredToPass: true }],
});

function setup() {
  const root = mkdtempSync(join(tmpdir(), "pow-optimizer-service-"));
  roots.push(root);
  const repository = new PowRepository(join(root, "pow.sqlite3"));
  repositories.push(repository);
  const artifactStore = new FileArtifactStore(join(root, "artifacts"));
  const workspace = repository.createWorkspace("Owner");
  const { project } = repository.createProject(workspace.id, {
    title: "Optimizer service project", subject: "Prove the orchestration works", desiredOutcome: "A real experiment record",
    audience: null, deliverableType: null, deadline: null, importance: "normal", constraints: [],
    sensitivity: "internal", successCriteria: [], knownFacts: [], assumptions: [], unknowns: [], sourceRefs: [],
  });
  const created = repository.createPromptTemplate(project.id, promptContent(), { name: "Optimizer service analyst", state: "draft" });
  // Direct low-level seed (bypasses the optimizer service entirely) so most tests below can start
  // from "this template already has promotion history." The bootstrap flow itself is exercised
  // through the real service in bootstrapSetup()/the "first-promotion bootstrap" tests further down.
  const intent = repository.createPromotionIntent(created.template.id, promptSpecHash(promptContent()), "optimizer_promotion", "setup-authority", null);
  const canonical = repository.appendPromptVersion(created.template.id, promptContent(), 0, {
    changeNote: "Seed an initial canonical version for fixture setup", state: "canonical", promotionIntentId: intent.id,
  });
  const evaluationRepository = new SqliteEvaluationRepository(repository, artifactStore);
  const optimizerRepository = new SqliteOptimizerRepository(repository, evaluationRepository);
  const service = createOptimizerService({
    repository, artifactStore, workspaceId: workspace.id, evaluationRepository, optimizerRepository,
    resolvePricingProfile: () => pricingProfile,
    resolveProjectSensitivity: () => "internal",
  });
  const datasetVersion = evaluationRepository.createDataset(project.id, "Coverage dataset", null, dataset(created.template.id)).version;
  const cleanDatasetVersion = evaluationRepository.createDataset(project.id, "Clean coverage dataset", null, cleanDataset(created.template.id)).version;
  const checkSuiteVersion = evaluationRepository.createCheckSuite(project.id, "Coverage checks", null, checkSuite()).version;
  const checkSuiteWithBannedPhraseVersion = evaluationRepository.createCheckSuite(project.id, "Coverage checks with a banned phrase", null, checkSuiteWithBannedPhrase()).version;
  const rubricVersion = evaluationRepository.createRubric(project.id, "Quality", null, rubricSpec()).version;
  return {
    repository, artifactStore, evaluationRepository, service, projectId: project.id, templateId: created.template.id, canonicalVersionId: canonical.id,
    datasetVersion, cleanDatasetVersion, checkSuiteVersion, checkSuiteWithBannedPhraseVersion, rubricVersion,
  };
}

/**
 * Same as setup() but skips the canonical seed — the template has only its M2 draft version, which
 * is what every real template looks like before its first-ever promotion. `canonicalVersionId` on
 * the returned object actually holds the DRAFT version's id here; eligibleExperiment/prepareApproval
 * only use it generically as "the base version id," so reusing the field name lets them work
 * unchanged (M7 bootstrap fix).
 */
function bootstrapSetup() {
  const root = mkdtempSync(join(tmpdir(), "pow-optimizer-service-bootstrap-"));
  roots.push(root);
  const repository = new PowRepository(join(root, "pow.sqlite3"));
  repositories.push(repository);
  const artifactStore = new FileArtifactStore(join(root, "artifacts"));
  const workspace = repository.createWorkspace("Owner");
  const { project } = repository.createProject(workspace.id, {
    title: "Optimizer service bootstrap project", subject: "Prove the first promotion works", desiredOutcome: "A real canonical version with no prior history",
    audience: null, deliverableType: null, deadline: null, importance: "normal", constraints: [],
    sensitivity: "internal", successCriteria: [], knownFacts: [], assumptions: [], unknowns: [], sourceRefs: [],
  });
  const created = repository.createPromptTemplate(project.id, promptContent(), { name: "Optimizer service analyst", state: "draft" });
  const evaluationRepository = new SqliteEvaluationRepository(repository, artifactStore);
  const optimizerRepository = new SqliteOptimizerRepository(repository, evaluationRepository);
  const service = createOptimizerService({
    repository, artifactStore, workspaceId: workspace.id, evaluationRepository, optimizerRepository,
    resolvePricingProfile: () => pricingProfile,
    resolveProjectSensitivity: () => "internal",
  });
  const datasetVersion = evaluationRepository.createDataset(project.id, "Coverage dataset", null, dataset(created.template.id)).version;
  const cleanDatasetVersion = evaluationRepository.createDataset(project.id, "Clean coverage dataset", null, cleanDataset(created.template.id)).version;
  const checkSuiteVersion = evaluationRepository.createCheckSuite(project.id, "Coverage checks", null, checkSuite()).version;
  const checkSuiteWithBannedPhraseVersion = evaluationRepository.createCheckSuite(project.id, "Coverage checks with a banned phrase", null, checkSuiteWithBannedPhrase()).version;
  const rubricVersion = evaluationRepository.createRubric(project.id, "Quality", null, rubricSpec()).version;
  return {
    repository, artifactStore, evaluationRepository, service, projectId: project.id, templateId: created.template.id, canonicalVersionId: created.version.id,
    datasetVersion, cleanDatasetVersion, checkSuiteVersion, checkSuiteWithBannedPhraseVersion, rubricVersion,
  };
}

/** Scores a passing rubric review against a validation case's persisted target, returning the reviewId a promotion approval must supply to become eligible. */
function scoreRubric(f: ReturnType<typeof setup>, targetId: string, scoreBps = 8_000): string {
  return f.evaluationRepository.appendManualReview({
    projectId: f.projectId, targetId, rubricVersionId: f.rubricVersion.id, rating: 4, passed: true, notes: null,
    evidence: "Reviewed the compiled candidate instruction text.",
    scores: [{ metricId: "quality", scoreBps, evidence: "Meets the quality bar." }],
  }).review.id;
}

describe("proposalSets.generate", () => {
  it("derives a proposal set from operator-supplied failure evidence bound to the live base version", async () => {
    const f = setup();
    const set = await f.service.proposalSets.generate({
      projectId: f.projectId, templateId: f.templateId, pricingProfileId: "openai:gpt-5-test",
      validationFailures: [{ caseId: "case_a", checkId: "no_concise", checkType: "banned_phrases", summary: "used a banned phrase", detail: "concise" }],
      tokenEnvelopeMicrousd: null,
    });
    expect(set.set.basePromptVersionId).toBe(f.canonicalVersionId);
    expect(set.set.proposals).toHaveLength(1);
    expect(set.set.proposals[0]?.source).toEqual({ kind: "generator_rule", ruleId: "R1_banned_phrase" });
  });

  it("throws OptimizerValidationError rather than persisting an empty set when no evidence applies", async () => {
    const f = setup();
    await expect(f.service.proposalSets.generate({
      projectId: f.projectId, templateId: f.templateId, pricingProfileId: "openai:gpt-5-test",
      validationFailures: [], tokenEnvelopeMicrousd: null,
    })).rejects.toThrow(/No proposal could be generated/);
  });
});

describe("experiments.run — real orchestration", () => {
  it("compiles, creates artifacts, evaluates the check suite against the compiled instruction text, and separates validation from held-out", async () => {
    const f = setup();
    const set = await f.service.proposalSets.generate({
      projectId: f.projectId, templateId: f.templateId, pricingProfileId: "openai:gpt-5-test",
      validationFailures: [{ caseId: "x", checkId: "no_concise", checkType: "banned_phrases", summary: "s", detail: "concise" }],
      tokenEnvelopeMicrousd: null,
    });
    const diffHash = set.set.proposals[0]?.diffHash as string;

    const experiment = await f.service.experiments.run({
      projectId: f.projectId, proposalSetId: set.id, diffHash,
      datasetVersionId: f.datasetVersion.id, checkSuiteVersionId: f.checkSuiteWithBannedPhraseVersion.id,
      pricingProfileId: "openai:gpt-5-test",
    });

    expect(experiment.aggregate.validation).toHaveLength(2);
    const ok = experiment.aggregate.validation.find((c) => c.caseId === "validation_ok");
    const missing = experiment.aggregate.validation.find((c) => c.caseId === "validation_missing_variable");
    expect(ok?.compileStatus).toBe("compiled");
    // The candidate constraints module now forbids "concise" — the objective module still says it, so the check must fail.
    expect(ok?.checkSummary?.passed).toBe(false);
    expect(ok?.checkSummary?.failedCheckIds).toContain("no_concise");
    expect(ok?.checkSummary?.requiredFailure).toBe(true);
    // A real, reviewable target was registered for the compiled case (M7 — see optimizer-engine's
    // targetId doc) but not for the one that failed to compile.
    expect(ok?.targetId).toEqual(expect.any(String));
    expect(missing?.compileStatus).toBe("failed");
    expect(missing?.checkSummary).toBeNull();
    expect(missing?.targetId).toBeNull();
    expect(experiment.aggregate.heldOut.caseCount).toBe(1);
    expect(experiment.aggregate.heldOut.compiledCount).toBe(1);
    // A required-check failure on a validation case blocks eligibility on its own; rubric evidence
    // is always not_run at creation time regardless (M7 — see resolveRubricEvidenceStatus).
    expect(experiment.eligibility.eligible).toBe(false);
    expect(experiment.rubricEvidenceStatus).toBe("not_run");
    expect(experiment.eligibility.blockingReasons.some((r) => r.includes("required deterministic check"))).toBe(true);
  });

  it("persists a real content-addressed artifact per compiled case, not a placeholder", async () => {
    const f = setup();
    const set = await f.service.proposalSets.generate({
      projectId: f.projectId, templateId: f.templateId, pricingProfileId: "openai:gpt-5-test",
      validationFailures: [{ caseId: "x", checkId: "no_fabrication", checkType: "banned_phrases", summary: "s", detail: "fabricated" }],
      tokenEnvelopeMicrousd: null,
    });
    const diffHash = set.set.proposals[0]?.diffHash as string;
    await f.service.experiments.run({
      projectId: f.projectId, proposalSetId: set.id, diffHash,
      datasetVersionId: f.datasetVersion.id, checkSuiteVersionId: f.checkSuiteVersion.id,
      pricingProfileId: "openai:gpt-5-test",
    });
    const artifactCount = f.repository.sqlite.prepare("SELECT COUNT(*) AS n FROM artifacts WHERE kind = 'optimizer_experiment_instruction_text'").get() as { n: number };
    // validation_ok + held_out_ok compile; validation_missing_variable does not.
    expect(artifactCount.n).toBe(2);
  });
});

describe("promotion and rollback — service wiring", () => {
  /**
   * R1 (banned-phrase) only ADDS a new, unrelated constraint — it never removes existing text —
   * so pairing it with the "grounded-only" check suite (no banned-phrase check on anything R1
   * would add) is what makes the resulting candidate structurally eligible. Eligibility itself is
   * only ever resolved fresh at promotion time (M7): this also scores a real rubric review against
   * the experiment's one persisted validation target and returns the reviewId a promotion approval
   * must supply.
   */
  async function eligibleExperiment(f: ReturnType<typeof setup>) {
    const set = await f.service.proposalSets.generate({
      projectId: f.projectId, templateId: f.templateId, pricingProfileId: "openai:gpt-5-test",
      validationFailures: [{ caseId: "x", checkId: "no_fabrication", checkType: "banned_phrases", summary: "s", detail: "fabricated" }],
      tokenEnvelopeMicrousd: null,
    });
    const diffHash = set.set.proposals[0]?.diffHash as string;
    const experiment = await f.service.experiments.run({
      projectId: f.projectId, proposalSetId: set.id, diffHash,
      datasetVersionId: f.cleanDatasetVersion.id, checkSuiteVersionId: f.checkSuiteVersion.id,
      pricingProfileId: "openai:gpt-5-test",
    });
    const targetId = experiment.aggregate.validation.find((c) => c.caseId === "validation_ok")?.targetId as string;
    const reviewId = scoreRubric(f, targetId);
    return { set, diffHash, experiment, reviewId };
  }

  /** Two-phase (M7): prepare captures the draft, request confirms it with a rubricReviewId. */
  async function prepareApproval(
    f: ReturnType<typeof setup>, set: Awaited<ReturnType<typeof f.service.proposalSets.generate>>, diffHash: string, experimentId: string,
    rollbackTargetVersionId: string | null = f.canonicalVersionId,
  ) {
    return f.service.promotions.prepare({
      projectId: f.projectId, templateId: f.templateId, proposalSetId: set.id, diffHash, experimentId,
      rollbackTargetVersionId,
    });
  }

  it("promotes an eligible candidate end to end and exposes it via the candidate review queue", async () => {
    const f = setup();
    const { set, diffHash, experiment, reviewId } = await eligibleExperiment(f);
    expect(experiment.eligibility.eligible).toBe(false); // honest creation-time snapshot: not_run

    const approval = await prepareApproval(f, set, diffHash, experiment.id);
    const record = await f.service.promotions.request({
      projectId: f.projectId, templateId: f.templateId, approvalId: approval.id, approvalHash: approval.approvalHash,
      weakeningAcknowledged: false, authorityRef: "local-user-review", rubricReviewId: reviewId,
    });
    expect(await f.service.promotions.canonicalVersionId(f.templateId)).toBe(record.promotedVersionId);

    const queue = await f.service.candidateReviewQueue(f.templateId);
    expect(queue.canonicalVersionId).toBe(record.promotedVersionId);
    expect(queue.proposalSets.map((s) => s.id)).toContain(set.id);
    expect(queue.promotionRecords).toHaveLength(1);
  });

  it("promotes a template's genuine first candidate end to end with no rollback target — there is nothing to roll back to yet (M7 bootstrap fix)", async () => {
    const f = bootstrapSetup();
    expect(await f.service.promotions.canonicalVersionId(f.templateId)).toBeNull();
    const { set, diffHash, experiment, reviewId } = await eligibleExperiment(f);
    const approval = await prepareApproval(f, set, diffHash, experiment.id, null);
    expect(approval.draft.rollbackTargetVersionId).toBeNull();
    const record = await f.service.promotions.request({
      projectId: f.projectId, templateId: f.templateId, approvalId: approval.id, approvalHash: approval.approvalHash,
      weakeningAcknowledged: false, authorityRef: "local-user-review", rubricReviewId: reviewId,
    });
    expect(record.rollbackTargetVersionId).toBeNull();
    expect(await f.service.promotions.canonicalVersionId(f.templateId)).toBe(record.promotedVersionId);
    const queue = await f.service.candidateReviewQueue(f.templateId);
    expect(queue.canonicalVersionId).toBe(record.promotedVersionId);
  });

  it("rejects a null rollback target once the template already has a canonical version (M7 bootstrap fix)", async () => {
    const f = setup(); // the normal fixture already seeds a canonical version
    const { set, diffHash, experiment } = await eligibleExperiment(f);
    await expect(prepareApproval(f, set, diffHash, experiment.id, null)).rejects.toThrow();
  });

  it("blocks promotion with PromotionBlockedError when rubricReviewId is null, even with every structural signal clean (R1)", async () => {
    const f = setup();
    const { set, diffHash, experiment } = await eligibleExperiment(f);
    const approval = await prepareApproval(f, set, diffHash, experiment.id);
    await expect(f.service.promotions.request({
      projectId: f.projectId, templateId: f.templateId, approvalId: approval.id, approvalHash: approval.approvalHash,
      weakeningAcknowledged: false, authorityRef: "local-user-review", rubricReviewId: null,
    })).rejects.toThrow(PromotionBlockedError);
  });

  it("blocks promotion with PromotionBlockedError when the experiment was not structurally eligible", async () => {
    const f = setup();
    const set = await f.service.proposalSets.generate({
      projectId: f.projectId, templateId: f.templateId, pricingProfileId: "openai:gpt-5-test",
      validationFailures: [{ caseId: "x", checkId: "no_concise", checkType: "banned_phrases", summary: "s", detail: "concise" }],
      tokenEnvelopeMicrousd: null,
    });
    const diffHash = set.set.proposals[0]?.diffHash as string;
    const experiment = await f.service.experiments.run({
      projectId: f.projectId, proposalSetId: set.id, diffHash,
      datasetVersionId: f.datasetVersion.id, checkSuiteVersionId: f.checkSuiteWithBannedPhraseVersion.id,
      pricingProfileId: "openai:gpt-5-test",
    });
    expect(experiment.eligibility.eligible).toBe(false); // this candidate forbids "concise" while the objective still says it
    // Score a real review anyway, to isolate this test to the structural (required-check) block —
    // rubricReviewId being present must not be enough on its own.
    const targetId = experiment.aggregate.validation.find((c) => c.caseId === "validation_ok")?.targetId as string;
    const reviewId = scoreRubric(f, targetId);
    const approval = await prepareApproval(f, set, diffHash, experiment.id);
    await expect(f.service.promotions.request({
      projectId: f.projectId, templateId: f.templateId, approvalId: approval.id, approvalHash: approval.approvalHash,
      weakeningAcknowledged: false, authorityRef: "local-user-review", rubricReviewId: reviewId,
    })).rejects.toThrow(PromotionBlockedError);
  });

  it("throws StalePromotionApprovalError, not a generic error, when the template changed after the approval was prepared (R4)", async () => {
    const f = setup();
    const { set, diffHash, experiment, reviewId } = await eligibleExperiment(f);
    const approval = await prepareApproval(f, set, diffHash, experiment.id);
    // Move the head via the normal draft-edit flow, *after* prepare captured the draft.
    f.repository.appendPromptVersion(f.templateId, promptContent("A materially different objective now."), f.repository.getPromptTemplate(f.templateId)?.rowVersion as number, { changeNote: "Unrelated edit" });
    await expect(f.service.promotions.request({
      projectId: f.projectId, templateId: f.templateId, approvalId: approval.id, approvalHash: approval.approvalHash,
      weakeningAcknowledged: false, authorityRef: "local-user-review", rubricReviewId: reviewId,
    })).rejects.toThrow(StalePromotionApprovalError);
  });

  it("throws StalePromotionApprovalError when the same approval is submitted twice (single-use, R4)", async () => {
    const f = setup();
    const { set, diffHash, experiment, reviewId } = await eligibleExperiment(f);
    const approval = await prepareApproval(f, set, diffHash, experiment.id);
    const confirm = () => f.service.promotions.request({
      projectId: f.projectId, templateId: f.templateId, approvalId: approval.id, approvalHash: approval.approvalHash,
      weakeningAcknowledged: false, authorityRef: "local-user-review", rubricReviewId: reviewId,
    });
    await confirm();
    await expect(confirm()).rejects.toThrow(StalePromotionApprovalError);
  });

  it("rolls back to prior canonical content and the queue reflects the new head", async () => {
    const f = setup();
    const { set, diffHash, experiment, reviewId } = await eligibleExperiment(f);
    const approval = await prepareApproval(f, set, diffHash, experiment.id);
    const promoted = await f.service.promotions.request({
      projectId: f.projectId, templateId: f.templateId, approvalId: approval.id, approvalHash: approval.approvalHash,
      weakeningAcknowledged: false, authorityRef: "local-user-review", rubricReviewId: reviewId,
    });
    const rolledBack = await f.service.promotions.rollback({
      // eligibleExperiment's R1-derived candidate ADDS a constraint, so the current head has more
      // constraints than the original canonical target — rolling back to it is a real shrink.
      projectId: f.projectId, templateId: f.templateId, targetVersionId: f.canonicalVersionId, authorityRef: "local-user-rollback", weakeningAcknowledged: true,
    });
    expect(rolledBack.kind).toBe("rollback");
    expect(await f.service.promotions.canonicalVersionId(f.templateId)).toBe(rolledBack.promotedVersionId);
    expect(await f.service.promotions.canonicalVersionId(f.templateId)).not.toBe(promoted.promotedVersionId);
  });
});

describe("rejection traceability", () => {
  it("keeps a rejected proposal listed and its content retrievable — it is never silently dropped", async () => {
    const f = setup();
    const set = await f.service.proposalSets.generate({
      projectId: f.projectId, templateId: f.templateId, pricingProfileId: "openai:gpt-5-test",
      validationFailures: [{ caseId: "x", checkId: "no_concise", checkType: "banned_phrases", summary: "s", detail: "concise" }],
      tokenEnvelopeMicrousd: null,
    });
    const diffHash = set.set.proposals[0]?.diffHash as string;
    await f.service.decisions.record({ projectId: f.projectId, proposalSetId: set.id, diffHash, decision: "rejected", notes: "Not worth it.", evidence: "The tradeoff is not favorable." });

    const stillListed = await f.service.proposalSets.get(set.id);
    expect(stillListed.set.proposals.some((p) => p.diffHash === diffHash)).toBe(true);
    const decisions = await f.service.decisions.list(set.id);
    expect(decisions.at(-1)?.decision).toBe("rejected");
  });
});

describe("read-authorization parity (R7)", () => {
  it("proposalSets.get and experiments.get reject a caller from a different workspace, matching every sibling read method", async () => {
    const f = setup();
    const set = await f.service.proposalSets.generate({
      projectId: f.projectId, templateId: f.templateId, pricingProfileId: "openai:gpt-5-test",
      validationFailures: [{ caseId: "x", checkId: "no_fabrication", checkType: "banned_phrases", summary: "s", detail: "fabricated" }],
      tokenEnvelopeMicrousd: null,
    });
    const diffHash = set.set.proposals[0]?.diffHash as string;
    const experiment = await f.service.experiments.run({
      projectId: f.projectId, proposalSetId: set.id, diffHash,
      datasetVersionId: f.cleanDatasetVersion.id, checkSuiteVersionId: f.checkSuiteVersion.id, pricingProfileId: "openai:gpt-5-test",
    });

    // A second service instance bound to a DIFFERENT workspace, sharing the same underlying
    // repositories — exactly the boundary ownedProject checks. M6 v1's proposalSets.get/
    // experiments.get skipped this check (unlike list, which already had it), so a caller from
    // any other workspace could read another workspace's full candidate content, including the
    // complete proposedSpec (M7 audit finding R7).
    const otherWorkspace = f.repository.createWorkspace("Other workspace");
    const otherService = createOptimizerService({
      repository: f.repository, artifactStore: f.artifactStore,
      workspaceId: otherWorkspace.id, evaluationRepository: f.evaluationRepository,
      optimizerRepository: new SqliteOptimizerRepository(f.repository, f.evaluationRepository),
      resolvePricingProfile: () => pricingProfile, resolveProjectSensitivity: () => "internal",
    });

    await expect(otherService.proposalSets.get(set.id)).rejects.toThrow(OptimizerNotFoundError);
    await expect(otherService.experiments.get(experiment.id)).rejects.toThrow(OptimizerNotFoundError);
  });
});
