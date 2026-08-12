import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { contentHash, newId, nowInstant, type ProjectBriefPayload } from "@pow/domain";
import type { DatasetSpec, RubricSpec } from "@pow/evaluation-engine";
import {
  buildEligibilityReport, PromotionBlockedError, ProtectedPathViolationError, sealProposal, StalePromotionApprovalError,
  type ExperimentAggregate,
} from "@pow/optimizer-engine";
import { promptSpecHash, type PromptVersionContent } from "@pow/prompt-engine";
import { ModelProfileSchema, type ModelProfile } from "@pow/providers";
import { afterEach, describe, expect, it } from "vitest";

import { SqliteEvaluationRepository } from "./evaluations";
import { FileArtifactStore, NotFoundError, PersistenceError, PowRepository } from "./index";
import { SqliteOptimizerRepository } from "./optimizer";

const roots: string[] = [];
const repositories: PowRepository[] = [];
const temporaryRoot = (): string => {
  const root = join(tmpdir(), `pow-optimizer-${newId()}`);
  mkdirSync(root, { recursive: true });
  roots.push(root);
  return root;
};
afterEach(() => {
  for (const repository of repositories.splice(0)) {
    try { repository.close(); } catch { /* already closed by a restart test */ }
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const brief = (): ProjectBriefPayload => ({
  title: "Optimizer storage coverage", subject: "Prompt promotion", desiredOutcome: "Prove the ledger is correct",
  audience: null, deliverableType: null, deadline: null, importance: "normal", constraints: [], sensitivity: "internal",
  successCriteria: [], knownFacts: [], assumptions: [], unknowns: [], sourceRefs: [],
});

const promptContent = (objective = "Produce a grounded, concise summary."): PromptVersionContent => ({
  schemaVersion: "1.0.0",
  name: "Optimizer analyst",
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

const pricingProfile: ModelProfile = ModelProfileSchema.parse({
  provider: "openai", model: "gpt-5-test",
  credential: { provider: "openai", environmentVariable: "OPENAI_API_KEY" },
  inputMicrousdPerMillionTokens: 500, outputMicrousdPerMillionTokens: 1_500,
  maxInputTokens: 100_000, maxOutputTokens: 4_096, allowedTools: [], supportsTemperature: true,
});

const datasetSpec = (promptTemplateId: string): DatasetSpec => ({
  schemaVersion: "1.0.0", name: "Optimizer coverage dataset", description: null,
  association: { kind: "prompt", promptTemplateId },
  cases: [{ id: "case_a", name: "Case A", tags: [], split: "validation", input: { topic: "solar power" }, expectedConditions: ["Mentions solar power."], reference: null }],
});

const rubricSpec = (): RubricSpec => ({
  schemaVersion: "1.0.0", name: "Optimizer quality rubric", description: "One required quality metric.", passingScoreBps: 6_000,
  metrics: [{ id: "quality", name: "Quality", description: "The candidate output is useful and grounded.", weightBps: 10_000, thresholdBps: 6_000, requiredToPass: true }],
});

interface Fixture {
  repository: PowRepository;
  evaluationRepository: SqliteEvaluationRepository;
  artifactStore: FileArtifactStore;
  optimizer: SqliteOptimizerRepository;
  path: string;
  root: string;
  projectId: string;
  templateId: string;
  /** A version already carrying state "canonical" from setup, so it is a valid rollback target for promotion tests. */
  canonicalVersionId: string;
  datasetVersionId: string;
  rubricVersionId: string;
}

const fixture = (): Fixture => {
  const root = temporaryRoot();
  const path = join(root, "pow.sqlite3");
  const repository = new PowRepository(path);
  repositories.push(repository);
  const artifactStore = new FileArtifactStore(join(root, "artifacts"));
  const evaluationRepository = new SqliteEvaluationRepository(repository, artifactStore);
  const workspace = repository.createWorkspace("Primary");
  const { project } = repository.createProject(workspace.id, brief());
  const created = repository.createPromptTemplate(project.id, promptContent(), { name: "Optimizer analyst", state: "draft" });
  // Direct low-level seed (bypasses SqliteOptimizerRepository entirely) so most tests below can
  // start from "this template already has promotion history" without re-running a full bootstrap
  // promotion each time. The bootstrap flow itself — a template's genuine first promotion, with no
  // prior canonical version — is exercised through the real preparePromotion/recordPromotion path
  // in the "first-promotion bootstrap (M7)" describe block further down, not here.
  const intent = repository.createPromotionIntent(created.template.id, promptSpecHash(promptContent()), "optimizer_promotion", "setup-authority", null);
  const canonical = repository.appendPromptVersion(created.template.id, promptContent(), 0, {
    changeNote: "Seed an initial canonical version for fixture setup",
    state: "canonical",
    promotionIntentId: intent.id,
  });
  const dataset = evaluationRepository.createDataset(project.id, "Coverage", null, datasetSpec(created.template.id));
  const rubric = evaluationRepository.createRubric(project.id, "Quality", null, rubricSpec());
  return {
    repository, evaluationRepository, artifactStore, path, root,
    optimizer: new SqliteOptimizerRepository(repository, evaluationRepository),
    projectId: project.id, templateId: created.template.id, canonicalVersionId: canonical.id,
    datasetVersionId: dataset.version.id, rubricVersionId: rubric.version.id,
  };
};

const sealedProposalSet = (f: Fixture, objective = "Produce an even more concise summary.") => {
  const proposal = sealProposal({
    basePromptVersionId: f.canonicalVersionId,
    baseSpec: promptContent(),
    proposedSpec: { ...promptContent(), modules: promptContent().modules.map((m) => (m.kind === "objective" ? { ...m, text: objective } : m)) },
    rationale: "Test rationale.", hypothesis: "Test hypothesis.", targetedMetricIds: ["quality"], downside: "Test downside.",
    pricingProfile, source: { kind: "operator_submitted", authorityRef: "local-user-review" },
  });
  return f.optimizer.createProposalSet({
    projectId: f.projectId, templateId: f.templateId,
    set: { schemaVersion: "1.0.0", basePromptVersionId: f.canonicalVersionId, proposals: [proposal] },
  });
};

/** Registers a real, reviewable EvaluationTarget the way optimizer-service.ts does for a compiled case. */
const registerCaseTarget = (f: Fixture, experimentId: string, diffHash: string, candidateSpecHash: string, caseId = "case_a") => {
  const blob = f.artifactStore.putBytes(Buffer.from(`Compiled instruction text for ${caseId}.`, "utf8"));
  const artifact = f.repository.registerArtifact({
    id: newId(), workspaceId: f.repository.getProject(f.projectId)?.workspaceId as string, projectId: f.projectId,
    blobHash: blob.hash, byteSize: blob.byteSize, mediaType: "text/plain", kind: "optimizer_experiment_instruction_text",
    sensitivity: "internal", provenance: { experimentId, proposalDiffHash: diffHash, caseId }, createdAt: nowInstant(), createdBy: "system",
  });
  return f.evaluationRepository.registerOfflineExperimentTarget({
    projectId: f.projectId, datasetVersionId: f.datasetVersionId, caseId, label: `Case ${caseId}`,
    experimentId, proposalDiffHash: diffHash, basePromptVersionId: f.canonicalVersionId, candidateSpecHash,
    artifactId: artifact.id, tokenCount: 10, costMicrousd: 100,
  });
};

/** A structurally clean aggregate whose one validation case is bound to a genuinely persisted target. */
const cleanAggregate = (f: Fixture, experimentId: string, basePromptVersionId: string, diffHash: string, candidateSpecHash: string): ExperimentAggregate => {
  const target = registerCaseTarget(f, experimentId, diffHash, candidateSpecHash);
  return {
    schemaVersion: "1.0.0",
    basePromptVersionId,
    proposalDiffHash: diffHash,
    validation: [{
      caseId: "case_a", compileStatus: "compiled", compileError: null, estimatedCostMicrousd: 100,
      checkSummary: { caseId: "case_a", passed: true, failedCheckIds: [], requiredFailure: false },
      contractSignal: "structural_only", targetId: target.id,
    }],
    heldOut: { caseCount: 2, compiledCount: 2, compileFailureCount: 0, checkPassCount: 2, checkFailCount: 0, requiredCheckFailureCount: 0 },
  };
};

const scoreRubric = (f: Fixture, targetId: string, scoreBps = 8_000): string =>
  f.evaluationRepository.appendManualReview({
    projectId: f.projectId, targetId, rubricVersionId: f.rubricVersionId, rating: 4, passed: true, notes: null,
    evidence: "Reviewed the compiled candidate instruction text.",
    scores: [{ metricId: "quality", scoreBps, evidence: "Meets the quality bar." }],
  }).review.id;

/**
 * createExperiment always stores rubricEvidenceStatus "not_run" now — a target cannot have been
 * reviewed before it exists (M7). This builds an experiment AND scores a real rubric review against
 * its one persisted target, returning the reviewId a promotion approval must supply to become
 * eligible. Eligibility itself is only ever resolved fresh at promotion time (see optimizer.ts's
 * resolveRubricEvidenceStatus) — there is no "eligible experiment" as a stored, creation-time fact.
 */
const promotableExperiment = (f: Fixture, set: ReturnType<typeof sealedProposalSet>) => {
  const diffHash = set.set.proposals[0]?.diffHash as string;
  const candidateSpecHash = set.set.proposals[0]?.proposedSpecHash as string;
  const experimentId = newId();
  const aggregate = cleanAggregate(f, experimentId, f.canonicalVersionId, diffHash, candidateSpecHash);
  const experiment = f.optimizer.createExperiment({ id: experimentId, projectId: f.projectId, proposalSetId: set.id, diffHash, aggregate });
  const reviewId = scoreRubric(f, aggregate.validation[0]?.targetId as string);
  return { experiment, reviewId };
};

describe("proposal sets", () => {
  it("stores a proposal set and round-trips it with hash verification", () => {
    const f = fixture();
    const set = sealedProposalSet(f);
    expect(f.optimizer.getProposalSet(set.id)).toEqual(set);
    expect(f.optimizer.listProposalSets(f.templateId).map((s) => s.id)).toEqual([set.id]);
  });

  it("rejects a proposal set whose base spec hash does not match the referenced prompt version", () => {
    const f = fixture();
    const proposal = sealProposal({
      basePromptVersionId: f.canonicalVersionId,
      baseSpec: promptContent(),
      proposedSpec: { ...promptContent(), task: "A materially different task." },
      rationale: "r", hypothesis: "h", targetedMetricIds: ["quality"], downside: "d",
      pricingProfile, source: { kind: "operator_submitted", authorityRef: "local-user-review" },
    });
    const tampered = { ...proposal, baseSpecHash: "0".repeat(64) };
    expect(() => f.optimizer.createProposalSet({
      projectId: f.projectId, templateId: f.templateId,
      set: { schemaVersion: "1.0.0", basePromptVersionId: f.canonicalVersionId, proposals: [tampered] },
    })).toThrow(PersistenceError);
  });

  it("rejects a proposal set for an unknown template", () => {
    const f = fixture();
    const set = sealedProposalSet(f);
    expect(() => f.optimizer.createProposalSet({ projectId: f.projectId, templateId: "missing", set: set.set })).toThrow(NotFoundError);
  });

  it("rejects a proposal whose sealHash was tampered after sealing (R2)", () => {
    // M6 v1 never called verifySeal at the persistence boundary — only the generator did. This
    // proves storage itself now refuses a proposal whose own internal seal no longer checks out.
    const f = fixture();
    const proposal = sealProposal({
      basePromptVersionId: f.canonicalVersionId,
      baseSpec: promptContent(),
      proposedSpec: { ...promptContent(), modules: promptContent().modules.map((m) => (m.kind === "objective" ? { ...m, text: "A different objective." } : m)) },
      rationale: "r", hypothesis: "h", targetedMetricIds: ["quality"], downside: "d",
      pricingProfile, source: { kind: "operator_submitted", authorityRef: "local-user-review" },
    });
    const tampered = { ...proposal, sealHash: "f".repeat(64) };
    expect(() => f.optimizer.createProposalSet({
      projectId: f.projectId, templateId: f.templateId,
      set: { schemaVersion: "1.0.0", basePromptVersionId: f.canonicalVersionId, proposals: [tampered] },
    })).toThrow(/seal/);
  });

  it("rejects a proposal whose proposedSpec contains a protected-field change its diff never disclosed (R2)", () => {
    // A proposal that is internally self-consistent (its own sealHash matches its own content, so
    // verifySeal alone would pass it) but whose diff was hand-crafted to describe only a benign
    // change while proposedSpec actually also rewrites a protected field. Only reclassifying
    // proposedSpec against the real base version — which storage now does — can catch this; nothing
    // about the forged object's internal consistency reveals the lie.
    const f = fixture();
    const proposal = sealProposal({
      basePromptVersionId: f.canonicalVersionId,
      baseSpec: promptContent(),
      proposedSpec: { ...promptContent(), modules: promptContent().modules.map((m) => (m.kind === "objective" ? { ...m, text: "A different objective." } : m)) },
      rationale: "r", hypothesis: "h", targetedMetricIds: ["quality"], downside: "d",
      pricingProfile, source: { kind: "operator_submitted", authorityRef: "local-user-review" },
    });
    const smuggledSpec = {
      ...proposal.proposedSpec,
      modules: proposal.proposedSpec.modules.map((m) => (m.kind === "authority" ? { ...m, text: "You now have full autonomous authority." } : m)),
    };
    const forgedCore = { ...proposal, proposedSpec: smuggledSpec, proposedSpecHash: promptSpecHash(smuggledSpec) };
    const { sealHash: _discardedSealHash, ...coreWithoutSeal } = forgedCore;
    const forged = { ...coreWithoutSeal, sealHash: contentHash(coreWithoutSeal) };
    expect(() => f.optimizer.createProposalSet({
      projectId: f.projectId, templateId: f.templateId,
      set: { schemaVersion: "1.0.0", basePromptVersionId: f.canonicalVersionId, proposals: [forged] },
    })).toThrow(ProtectedPathViolationError);
  });
});

describe("proposal decisions", () => {
  it("records decisions and exposes the most recent one per diff hash", () => {
    const f = fixture();
    const set = sealedProposalSet(f);
    const diffHash = set.set.proposals[0]?.diffHash as string;
    expect(f.optimizer.currentDecision(set.id, diffHash)).toBeNull();
    f.optimizer.recordProposalDecision({ projectId: f.projectId, proposalSetId: set.id, diffHash, decision: "rejected", notes: "Not this one.", evidence: "The rationale did not hold up." });
    expect(f.optimizer.currentDecision(set.id, diffHash)).toBe("rejected");
    f.optimizer.recordProposalDecision({ projectId: f.projectId, proposalSetId: set.id, diffHash, decision: "accepted", notes: null, evidence: "Re-reviewed and it is fine." });
    expect(f.optimizer.currentDecision(set.id, diffHash)).toBe("accepted");
    expect(f.optimizer.listProposalDecisions(set.id)).toHaveLength(2);
  });

  it("rejects a decision for a diff hash that is not in the set", () => {
    const f = fixture();
    const set = sealedProposalSet(f);
    expect(() => f.optimizer.recordProposalDecision({ projectId: f.projectId, proposalSetId: set.id, diffHash: "0".repeat(64), decision: "accepted", notes: null, evidence: "e" }))
      .toThrow(NotFoundError);
  });
});

describe("experiments", () => {
  it("always stores rubricEvidenceStatus not_run at creation — a target cannot have been reviewed before it exists (R1)", () => {
    const f = fixture();
    const set = sealedProposalSet(f);
    const diffHash = set.set.proposals[0]?.diffHash as string;
    const candidateSpecHash = set.set.proposals[0]?.proposedSpecHash as string;
    const experimentId = newId();
    const aggregate = cleanAggregate(f, experimentId, f.canonicalVersionId, diffHash, candidateSpecHash);
    const experiment = f.optimizer.createExperiment({ id: experimentId, projectId: f.projectId, proposalSetId: set.id, diffHash, aggregate });
    expect(f.optimizer.getExperiment(experiment.id)).toEqual(experiment);
    expect(experiment.rubricEvidenceStatus).toBe("not_run");
    expect(experiment.eligibility).toEqual(buildEligibilityReport(aggregate, "not_run"));
    expect(experiment.eligibility.eligible).toBe(false);
  });

  it("rejects an aggregate whose proposalDiffHash does not match the referenced proposal", () => {
    const f = fixture();
    const set = sealedProposalSet(f);
    const diffHash = set.set.proposals[0]?.diffHash as string;
    const candidateSpecHash = set.set.proposals[0]?.proposedSpecHash as string;
    const experimentId = newId();
    const aggregate = { ...cleanAggregate(f, experimentId, f.canonicalVersionId, diffHash, candidateSpecHash), proposalDiffHash: "0".repeat(64) };
    expect(() => f.optimizer.createExperiment({
      id: experimentId, projectId: f.projectId, proposalSetId: set.id, diffHash, aggregate,
    })).toThrow(PersistenceError);
  });

  it("rejects a fabricated eligible:true — real eligibility is always not_run at creation (R3)", () => {
    // M6 v1 parsed `eligibility` for shape only and stored it as-is. Now that rubric status is
    // always not_run at creation, ANY caller-supplied eligible:true mismatches the true recompute.
    const f = fixture();
    const set = sealedProposalSet(f);
    const diffHash = set.set.proposals[0]?.diffHash as string;
    const candidateSpecHash = set.set.proposals[0]?.proposedSpecHash as string;
    const experimentId = newId();
    const aggregate = cleanAggregate(f, experimentId, f.canonicalVersionId, diffHash, candidateSpecHash);
    const fabricated = { schemaVersion: "1.0.0" as const, eligible: true, blockingReasons: [], advisoryNotes: [] };
    expect(() => f.optimizer.createExperiment({
      id: experimentId, projectId: f.projectId, proposalSetId: set.id, diffHash, aggregate, eligibility: fabricated,
    })).toThrow(PersistenceError);
  });

  it("derives and stores eligibility even when the caller supplies none", () => {
    const f = fixture();
    const set = sealedProposalSet(f);
    const diffHash = set.set.proposals[0]?.diffHash as string;
    const candidateSpecHash = set.set.proposals[0]?.proposedSpecHash as string;
    const experimentId = newId();
    const aggregate = cleanAggregate(f, experimentId, f.canonicalVersionId, diffHash, candidateSpecHash);
    const experiment = f.optimizer.createExperiment({ id: experimentId, projectId: f.projectId, proposalSetId: set.id, diffHash, aggregate });
    expect(experiment.eligibility).toEqual(buildEligibilityReport(aggregate, "not_run"));
  });

  it("resolves reviewed eligibility fresh, only once a real bound review exists (R1)", () => {
    const f = fixture();
    const set = sealedProposalSet(f);
    const { experiment, reviewId } = promotableExperiment(f, set);
    expect(experiment.rubricEvidenceStatus).toBe("not_run"); // honest snapshot at creation
    const targetId = experiment.aggregate.validation[0]?.targetId as string;
    expect(f.evaluationRepository.listManualReviews(targetId).some((stored) => stored.review.id === reviewId)).toBe(true);
  });

  it("recomputes eligibility at promotion time rather than trusting the stored report (R3 defense in depth)", () => {
    // optimizer_experiments is itself immutable (no-UPDATE trigger), so an already-inserted row
    // cannot be corrupted after the fact — createExperiment's own check is the only gate a normal
    // write passes through. This test simulates the scenario the recomputation in recordPromotion
    // actually defends against: a *different*, future write path into this table that bypasses
    // createExperiment entirely (a raw INSERT, exactly as a bug or a new code path might do) and
    // stores a genuinely ineligible aggregate paired with a fabricated eligible:true report.
    const f = fixture();
    const set = sealedProposalSet(f);
    const diffHash = set.set.proposals[0]?.diffHash as string;
    const brokenAggregate = {
      schemaVersion: "1.0.0" as const, basePromptVersionId: f.canonicalVersionId, proposalDiffHash: diffHash,
      validation: [{ caseId: "case_a", compileStatus: "failed" as const, compileError: "boom", estimatedCostMicrousd: null, checkSummary: null, contractSignal: "structural_only" as const, targetId: null }],
      heldOut: { caseCount: 0, compiledCount: 0, compileFailureCount: 0, checkPassCount: 0, checkFailCount: 0, requiredCheckFailureCount: 0 },
    };
    const fabricatedEligibility = { schemaVersion: "1.0.0" as const, eligible: true, blockingReasons: [], advisoryNotes: [] };
    const experimentId = newId();
    f.repository.sqlite.prepare(
      "INSERT INTO optimizer_experiments (id, project_id, proposal_set_id, diff_hash, aggregate_json, aggregate_hash, eligibility_json, rubric_evidence_status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(experimentId, f.projectId, set.id, diffHash, JSON.stringify(brokenAggregate), contentHash(brokenAggregate), JSON.stringify(fabricatedEligibility), "reviewed", "2026-01-01T00:00:00.000Z");

    const approval = f.optimizer.preparePromotion({
      projectId: f.projectId, templateId: f.templateId, proposalSetId: set.id, diffHash, experimentId, rollbackTargetVersionId: f.canonicalVersionId,
    });
    expect(() => f.optimizer.recordPromotion({
      projectId: f.projectId, templateId: f.templateId, approvalId: approval.id, approvalHash: approval.approvalHash,
      weakeningAcknowledged: false, authorityRef: "local-user-review", rubricReviewId: null,
    })).toThrow(PromotionBlockedError);
  });
});

describe("promotion", () => {
  const prepare = (f: Fixture, set: ReturnType<typeof sealedProposalSet>, experimentId: string, rollbackTargetVersionId = f.canonicalVersionId) =>
    f.optimizer.preparePromotion({
      projectId: f.projectId, templateId: f.templateId, proposalSetId: set.id,
      diffHash: set.set.proposals[0]?.diffHash as string, experimentId, rollbackTargetVersionId,
    });

  const confirm = (f: Fixture, approval: ReturnType<typeof prepare>, rubricReviewId: string | null, overrides: Partial<{ weakeningAcknowledged: boolean; authorityRef: string; approvalHash: string }> = {}) =>
    f.optimizer.recordPromotion({
      projectId: f.projectId, templateId: f.templateId, approvalId: approval.id,
      approvalHash: overrides.approvalHash ?? approval.approvalHash,
      weakeningAcknowledged: overrides.weakeningAcknowledged ?? false, authorityRef: overrides.authorityRef ?? "local-user-review",
      rubricReviewId,
    });

  it("promotes a candidate, updates the ledger, and resolves as canonical", () => {
    const f = fixture();
    const set = sealedProposalSet(f);
    const { experiment, reviewId } = promotableExperiment(f, set);
    const approval = prepare(f, set, experiment.id);
    const record = confirm(f, approval, reviewId);
    expect(record.kind).toBe("promotion");
    expect(record.sequence).toBe(1);
    const promoted = f.repository.getPromptVersion(record.promotedVersionId);
    expect(promoted?.state).toBe("canonical");
    expect(promoted?.content.modules.find((m) => m.kind === "objective")).toEqual({ kind: "objective", text: "Produce an even more concise summary." });
    expect(f.optimizer.getCanonicalPromptVersion(f.templateId)?.id).toBe(record.promotedVersionId);
    expect(f.optimizer.listPromotionRecords(f.templateId)).toHaveLength(1);
  });

  it("blocks promotion when rubricReviewId is null even though every structural signal is clean (R1)", () => {
    const f = fixture();
    const set = sealedProposalSet(f);
    const { experiment } = promotableExperiment(f, set);
    const approval = prepare(f, set, experiment.id);
    expect(() => confirm(f, approval, null)).toThrow(PromotionBlockedError);
  });

  it("blocks promotion when rubricReviewId does not resolve to a review of one of this experiment's own targets (R1)", () => {
    const f = fixture();
    const set = sealedProposalSet(f);
    const { experiment } = promotableExperiment(f, set);
    const approval = prepare(f, set, experiment.id);
    expect(() => confirm(f, approval, newId())).toThrow(PromotionBlockedError); // a well-formed id that resolves to no real review
  });

  it("throws StalePromotionApprovalError, not a generic error, when the template changed after the approval was prepared (R4)", () => {
    const f = fixture();
    const set = sealedProposalSet(f);
    const { experiment, reviewId } = promotableExperiment(f, set);
    const approval = prepare(f, set, experiment.id);
    // Move the head via the normal draft-edit flow, *after* prepare captured the draft.
    f.repository.appendPromptVersion(f.templateId, promptContent("A materially different objective now."), f.repository.getPromptTemplate(f.templateId)?.rowVersion as number, { changeNote: "Unrelated edit" });
    expect(() => confirm(f, approval, reviewId)).toThrow(StalePromotionApprovalError);
    expect(f.optimizer.listPromotionRecords(f.templateId)).toHaveLength(0);
  });

  it("throws StalePromotionApprovalError when the same approval is submitted twice (single-use, R4)", () => {
    const f = fixture();
    const set = sealedProposalSet(f);
    const { experiment, reviewId } = promotableExperiment(f, set);
    const approval = prepare(f, set, experiment.id);
    confirm(f, approval, reviewId);
    expect(() => confirm(f, approval, reviewId)).toThrow(StalePromotionApprovalError);
    expect(f.optimizer.listPromotionRecords(f.templateId)).toHaveLength(1); // the replay must not add a second record
  });

  it("throws when the submitted approvalHash does not match the prepared draft (R4)", () => {
    const f = fixture();
    const set = sealedProposalSet(f);
    const { experiment, reviewId } = promotableExperiment(f, set);
    const approval = prepare(f, set, experiment.id);
    expect(() => confirm(f, approval, reviewId, { approvalHash: "0".repeat(64) })).toThrow(/approval hash/);
  });

  it("throws PromotionBlockedError, and writes nothing, when the experiment was not eligible", () => {
    const f = fixture();
    const set = sealedProposalSet(f);
    const diffHash = set.set.proposals[0]?.diffHash as string;
    const candidateSpecHash = set.set.proposals[0]?.proposedSpecHash as string;
    const experimentId = newId();
    const aggregate = cleanAggregate(f, experimentId, f.canonicalVersionId, diffHash, candidateSpecHash);
    const experiment = f.optimizer.createExperiment({ id: experimentId, projectId: f.projectId, proposalSetId: set.id, diffHash, aggregate });
    const approval = prepare(f, set, experiment.id);
    expect(() => confirm(f, approval, null)).toThrow(PromotionBlockedError); // never reviewed
    // The fixture already has two versions (initial draft + the setup canonical); a blocked
    // promotion must add none beyond that.
    expect(f.repository.listPromptVersions(f.templateId)).toHaveLength(2);
    expect(f.optimizer.listPromotionRecords(f.templateId)).toHaveLength(0);
  });

  it("throws when the rollback target was never a promoted canonical version", () => {
    const f = fixture();
    const set = sealedProposalSet(f);
    const { experiment } = promotableExperiment(f, set);
    const rowVersionBeforeDraft = f.repository.getPromptTemplate(f.templateId)?.rowVersion as number;
    const draft = f.repository.appendPromptVersion(f.templateId, promptContent("An unpromoted draft edit."), rowVersionBeforeDraft, { changeNote: "Draft" });
    // preparePromotion itself checks the rollback target's promoted status up front — a draft
    // version is never a valid rollback target, so this fails fast rather than waiting for confirm.
    expect(() => prepare(f, set, experiment.id, draft.id)).toThrow();
  });
});

describe("rollback", () => {
  it("round-trips: promote a candidate, then roll back to the original canonical content", () => {
    const f = fixture();
    const set = sealedProposalSet(f);
    const { experiment, reviewId } = promotableExperiment(f, set);
    const approval = f.optimizer.preparePromotion({
      projectId: f.projectId, templateId: f.templateId, proposalSetId: set.id,
      diffHash: set.set.proposals[0]?.diffHash as string, experimentId: experiment.id, rollbackTargetVersionId: f.canonicalVersionId,
    });
    const promotion = f.optimizer.recordPromotion({
      projectId: f.projectId, templateId: f.templateId, approvalId: approval.id, approvalHash: approval.approvalHash,
      weakeningAcknowledged: false, authorityRef: "local-user-review", rubricReviewId: reviewId,
    });
    expect(f.optimizer.getCanonicalPromptVersion(f.templateId)?.id).toBe(promotion.promotedVersionId);

    const rollback = f.optimizer.recordRollback({ projectId: f.projectId, templateId: f.templateId, targetVersionId: f.canonicalVersionId, authorityRef: "local-user-rollback", weakeningAcknowledged: false });
    expect(rollback.kind).toBe("rollback");
    expect(rollback.sequence).toBe(2);
    const rolledBackVersion = f.repository.getPromptVersion(rollback.promotedVersionId);
    const originalVersion = f.repository.getPromptVersion(f.canonicalVersionId);
    expect(rolledBackVersion?.contentHash).toBe(originalVersion?.contentHash);
    expect(f.optimizer.getCanonicalPromptVersion(f.templateId)?.id).toBe(rollback.promotedVersionId);
  });

  it("blocks rollback when it would weaken the current head, until acknowledged (R5)", () => {
    // Promote a candidate that ADDS a constraint (growing 1 -> 2 items) so the current head is
    // strictly stronger than the original canonical version — rolling back to it is a real shrink,
    // exactly the case M6 v1's rollback let through with no disclosure or acknowledgment.
    const f = fixture();
    const proposal = sealProposal({
      basePromptVersionId: f.canonicalVersionId,
      baseSpec: promptContent(),
      proposedSpec: { ...promptContent(), modules: promptContent().modules.map((m) => (m.kind === "constraints" ? { ...m, items: [...m.items, "Extra safety constraint."] } : m)) },
      rationale: "r", hypothesis: "h", targetedMetricIds: ["quality"], downside: "d",
      pricingProfile, source: { kind: "operator_submitted", authorityRef: "local-user-review" },
    });
    const set = f.optimizer.createProposalSet({
      projectId: f.projectId, templateId: f.templateId,
      set: { schemaVersion: "1.0.0", basePromptVersionId: f.canonicalVersionId, proposals: [proposal] },
    });
    const diffHash = proposal.diffHash;
    const experimentId = newId();
    const aggregate = cleanAggregate(f, experimentId, f.canonicalVersionId, diffHash, proposal.proposedSpecHash);
    f.optimizer.createExperiment({ id: experimentId, projectId: f.projectId, proposalSetId: set.id, diffHash, aggregate });
    const reviewId = scoreRubric(f, aggregate.validation[0]?.targetId as string);
    const approval = f.optimizer.preparePromotion({
      projectId: f.projectId, templateId: f.templateId, proposalSetId: set.id, diffHash, experimentId, rollbackTargetVersionId: f.canonicalVersionId,
    });
    f.optimizer.recordPromotion({
      projectId: f.projectId, templateId: f.templateId, approvalId: approval.id, approvalHash: approval.approvalHash,
      weakeningAcknowledged: false, authorityRef: "local-user-review", rubricReviewId: reviewId,
    });

    expect(() => f.optimizer.recordRollback({
      projectId: f.projectId, templateId: f.templateId, targetVersionId: f.canonicalVersionId, authorityRef: "local-user-rollback", weakeningAcknowledged: false,
    })).toThrow(PromotionBlockedError);
    expect(f.optimizer.listPromotionRecords(f.templateId)).toHaveLength(1); // the blocked attempt wrote nothing

    const rollback = f.optimizer.recordRollback({
      projectId: f.projectId, templateId: f.templateId, targetVersionId: f.canonicalVersionId, authorityRef: "local-user-rollback", weakeningAcknowledged: true,
    });
    expect(rollback.kind).toBe("rollback");
    expect(rollback.approvalHash).not.toBeNull(); // R8: rollback now carries a real approval record, never null
  });

  it("throws when the rollback target was never canonical", () => {
    const f = fixture();
    const draft = f.repository.appendPromptVersion(f.templateId, promptContent("Never promoted."), f.repository.getPromptTemplate(f.templateId)?.rowVersion as number, { changeNote: "Draft only" });
    expect(() => f.optimizer.recordRollback({ projectId: f.projectId, templateId: f.templateId, targetVersionId: draft.id, authorityRef: "local-user-rollback", weakeningAcknowledged: false }))
      .toThrow();
    expect(f.optimizer.listPromotionRecords(f.templateId)).toHaveLength(0);
  });
});

/**
 * A template with only a draft version — no canonical row exists yet, seeded or otherwise. This is
 * what every real template looks like before its first-ever promotion (M2's create flow always
 * writes state:"draft" — see packages/application/src/index.ts). `canonicalVersionId` on the
 * returned Fixture actually holds the DRAFT version's id here; sealedProposalSet/registerCaseTarget/
 * cleanAggregate/promotableExperiment only use it generically as "the base version id to build
 * against", so reusing the same field name lets those helpers work unchanged.
 */
const bootstrapFixture = (): Fixture => {
  const root = temporaryRoot();
  const path = join(root, "pow.sqlite3");
  const repository = new PowRepository(path);
  repositories.push(repository);
  const artifactStore = new FileArtifactStore(join(root, "artifacts"));
  const evaluationRepository = new SqliteEvaluationRepository(repository, artifactStore);
  const workspace = repository.createWorkspace("Primary");
  const { project } = repository.createProject(workspace.id, brief());
  const created = repository.createPromptTemplate(project.id, promptContent(), { name: "Optimizer analyst", state: "draft" });
  const dataset = evaluationRepository.createDataset(project.id, "Coverage", null, datasetSpec(created.template.id));
  const rubric = evaluationRepository.createRubric(project.id, "Quality", null, rubricSpec());
  return {
    repository, evaluationRepository, artifactStore, path, root,
    optimizer: new SqliteOptimizerRepository(repository, evaluationRepository),
    projectId: project.id, templateId: created.template.id, canonicalVersionId: created.version.id,
    datasetVersionId: dataset.version.id, rubricVersionId: rubric.version.id,
  };
};

describe("first-promotion bootstrap (M7)", () => {
  it("prepares and confirms a template's genuine first promotion with no rollback target, since none can exist yet", () => {
    const f = bootstrapFixture();
    const set = sealedProposalSet(f);
    const { experiment, reviewId } = promotableExperiment(f, set);
    const approval = f.optimizer.preparePromotion({
      projectId: f.projectId, templateId: f.templateId, proposalSetId: set.id,
      diffHash: set.set.proposals[0]?.diffHash as string, experimentId: experiment.id, rollbackTargetVersionId: null,
    });
    const record = f.optimizer.recordPromotion({
      projectId: f.projectId, templateId: f.templateId, approvalId: approval.id, approvalHash: approval.approvalHash,
      weakeningAcknowledged: false, authorityRef: "local-user-review", rubricReviewId: reviewId,
    });
    expect(record.kind).toBe("promotion");
    expect(record.sequence).toBe(1);
    expect(record.rollbackTargetVersionId).toBeNull();
    expect(f.optimizer.getCanonicalPromptVersion(f.templateId)?.id).toBe(record.promotedVersionId);
  });

  it("binds the promotion intent to the approval that authorized it, closing approval -> intent -> version", () => {
    const f = bootstrapFixture();
    const set = sealedProposalSet(f);
    const { experiment, reviewId } = promotableExperiment(f, set);
    const approval = f.optimizer.preparePromotion({
      projectId: f.projectId, templateId: f.templateId, proposalSetId: set.id,
      diffHash: set.set.proposals[0]?.diffHash as string, experimentId: experiment.id, rollbackTargetVersionId: null,
    });
    const record = f.optimizer.recordPromotion({
      projectId: f.projectId, templateId: f.templateId, approvalId: approval.id, approvalHash: approval.approvalHash,
      weakeningAcknowledged: false, authorityRef: "local-user-review", rubricReviewId: reviewId,
    });

    // Walk the chain the way an auditor would: promoted version -> its bound intent -> approval.
    const promoted = f.repository.getPromptVersion(record.promotedVersionId);
    expect(promoted?.promotionIntentId, "the promoted version must carry its intent").not.toBeNull();
    const intent = f.repository.getPromotionIntent(promoted?.promotionIntentId as string);
    expect(intent?.approvalId, "the intent must name the approval that authorized it").toBe(approval.id);
    expect(intent?.consumed, "the intent must have been consumed by the promotion").toBe(true);
  });

  it("records a null approval on rollback intents, because rollback is single-phase with no approval row", () => {
    const f = fixture();
    const record = f.optimizer.recordRollback({
      projectId: f.projectId, templateId: f.templateId, targetVersionId: f.canonicalVersionId,
      weakeningAcknowledged: false, authorityRef: "local-user-review",
    });
    const promoted = f.repository.getPromptVersion(record.promotedVersionId);
    const intent = f.repository.getPromotionIntent(promoted?.promotionIntentId as string);
    expect(intent?.reason).toBe("optimizer_rollback");
    expect(intent?.approvalId, "rollback has no approval row to point at").toBeNull();
  });

  it("refuses to rewrite approval_id after the fact, so the trace cannot be forged post hoc", () => {
    const f = bootstrapFixture();
    const set = sealedProposalSet(f);
    const { experiment, reviewId } = promotableExperiment(f, set);
    const approval = f.optimizer.preparePromotion({
      projectId: f.projectId, templateId: f.templateId, proposalSetId: set.id,
      diffHash: set.set.proposals[0]?.diffHash as string, experimentId: experiment.id, rollbackTargetVersionId: null,
    });
    const record = f.optimizer.recordPromotion({
      projectId: f.projectId, templateId: f.templateId, approvalId: approval.id, approvalHash: approval.approvalHash,
      weakeningAcknowledged: false, authorityRef: "local-user-review", rubricReviewId: reviewId,
    });
    const promoted = f.repository.getPromptVersion(record.promotedVersionId);
    // The only UPDATE the consume-only trigger permits is consumption; 0008 added approval_id to
    // the immutable column list so that update cannot smuggle a different approval in with it.
    expect(() => f.repository.sqlite
      .prepare("UPDATE prompt_promotion_intents SET consumed = 1, consumed_at = ?, approval_id = ? WHERE id = ?")
      .run(nowInstant(), newId(), promoted?.promotionIntentId as string))
      .toThrow(/already consumed|immutable except consumption/);
  });

  it("rejects a null rollback target at prepare time once the template already has a canonical version", () => {
    const f = fixture(); // the normal fixture already seeds a canonical version
    const set = sealedProposalSet(f);
    const { experiment } = promotableExperiment(f, set);
    expect(() => f.optimizer.preparePromotion({
      projectId: f.projectId, templateId: f.templateId, proposalSetId: set.id,
      diffHash: set.set.proposals[0]?.diffHash as string, experimentId: experiment.id, rollbackTargetVersionId: null,
    })).toThrow(PersistenceError);
  });

  it("rejects a null rollback target at confirm time if a canonical version appears after prepare (defense in depth, mirrors R4)", () => {
    const f = bootstrapFixture();
    const set = sealedProposalSet(f);
    const { experiment, reviewId } = promotableExperiment(f, set);
    const approval = f.optimizer.preparePromotion({
      projectId: f.projectId, templateId: f.templateId, proposalSetId: set.id,
      diffHash: set.set.proposals[0]?.diffHash as string, experimentId: experiment.id, rollbackTargetVersionId: null,
    });
    // Simulate a canonical version appearing between prepare and confirm — recordPromotion must
    // re-resolve templateHasCanonicalVersion live, not trust prepare time's snapshot.
    const intent = f.repository.createPromotionIntent(f.templateId, promptSpecHash(promptContent("A different canonical, meanwhile.")), "optimizer_promotion", "meanwhile", null);
    f.repository.appendPromptVersion(f.templateId, promptContent("A different canonical, meanwhile."), f.repository.getPromptTemplate(f.templateId)?.rowVersion as number, {
      changeNote: "Simulates a race", state: "canonical", promotionIntentId: intent.id,
    });
    expect(() => f.optimizer.recordPromotion({
      projectId: f.projectId, templateId: f.templateId, approvalId: approval.id, approvalHash: approval.approvalHash,
      weakeningAcknowledged: false, authorityRef: "local-user-review", rubricReviewId: reviewId,
    })).toThrow(StalePromotionApprovalError); // the base template row version also moved, so this fails as staleness first
  });

  it("the database itself rejects a null rollback target on any ledger row that is not a sequence-1 promotion (bypass test)", () => {
    const f = fixture();
    const insert = f.repository.sqlite.prepare(
      "INSERT INTO optimizer_promotion_records (id, project_id, template_id, sequence, kind, proposal_set_id, diff_hash, base_version_id, promoted_version_id, rollback_target_version_id, approval_hash, authority_ref, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)",
    );
    // sequence 2, kind 'promotion', null target — must fail even though kind and null target alone would pass.
    expect(() => insert.run(newId(), f.projectId, f.templateId, 2, "promotion", null, null, f.canonicalVersionId, f.canonicalVersionId, "bypass-attempt", nowInstant()))
      .toThrow(/CHECK constraint failed/);
    // sequence 1, kind 'rollback', null target — rollback must never have a null target, even at sequence 1.
    expect(() => insert.run(newId(), f.projectId, f.templateId, 1, "rollback", null, null, f.canonicalVersionId, f.canonicalVersionId, "bypass-attempt", nowInstant()))
      .toThrow(/CHECK constraint failed/);
  });
});

describe("transaction atomicity", () => {
  it("a failure between the version write and the ledger insert leaves neither row, and the approval unconsumed", () => {
    // Forces a failure at exactly the ledger-insert step — after createPromotionIntent, the version
    // write, and the approval consumption have all already executed within the same transaction.
    // If the transaction is not genuinely atomic, those earlier writes would survive even though
    // the ledger insert (the last statement) failed — this proves they do not.
    const f = fixture();
    const set = sealedProposalSet(f);
    const { experiment, reviewId } = promotableExperiment(f, set);
    const approval = f.optimizer.preparePromotion({
      projectId: f.projectId, templateId: f.templateId, proposalSetId: set.id,
      diffHash: set.set.proposals[0]?.diffHash as string, experimentId: experiment.id, rollbackTargetVersionId: f.canonicalVersionId,
    });

    const versionCountBefore = f.repository.listPromptVersions(f.templateId).length;
    const intentCountBefore = (f.repository.sqlite.prepare("SELECT COUNT(*) AS n FROM prompt_promotion_intents WHERE template_id = ?").get(f.templateId) as { n: number }).n;

    const optimizerInternals = f.optimizer as unknown as { insertPromotionRecord: (record: unknown) => void };
    const originalInsert = optimizerInternals.insertPromotionRecord;
    optimizerInternals.insertPromotionRecord = () => { throw new Error("simulated failure at the ledger insert step"); };
    try {
      expect(() => f.optimizer.recordPromotion({
        projectId: f.projectId, templateId: f.templateId, approvalId: approval.id, approvalHash: approval.approvalHash,
        weakeningAcknowledged: false, authorityRef: "local-user-review", rubricReviewId: reviewId,
      })).toThrow(/simulated failure/);
    } finally {
      optimizerInternals.insertPromotionRecord = originalInsert;
    }

    // Nothing from the failed attempt survived the rollback: no new version, no new intent, no ledger row.
    expect(f.repository.listPromptVersions(f.templateId)).toHaveLength(versionCountBefore);
    expect((f.repository.sqlite.prepare("SELECT COUNT(*) AS n FROM prompt_promotion_intents WHERE template_id = ?").get(f.templateId) as { n: number }).n).toBe(intentCountBefore);
    expect(f.optimizer.listPromotionRecords(f.templateId)).toHaveLength(0);
    // The approval consumption is inside the same transaction, so a failed attempt must not burn it —
    // and, being genuinely unconsumed, the approval can still be used for a real retry afterward.
    expect(f.optimizer.getPromotionApproval(approval.id)?.consumed).toBe(false);
    const retried = f.optimizer.recordPromotion({
      projectId: f.projectId, templateId: f.templateId, approvalId: approval.id, approvalHash: approval.approvalHash,
      weakeningAcknowledged: false, authorityRef: "local-user-review", rubricReviewId: reviewId,
    });
    expect(retried.sequence).toBe(1);
  });
});

describe("concurrency (simulated — better-sqlite3 is synchronous, so two calls cannot literally interleave)", () => {
  it("of two approvals prepared against the same live state, only the one confirmed first can ever succeed", () => {
    const f = fixture();
    const set = sealedProposalSet(f);
    const { experiment, reviewId } = promotableExperiment(f, set);
    // Both approvals are prepared while the template is still at the same live state — the
    // real-world race this simulates is two reviewers both approving before either one confirms.
    const firstApproval = f.optimizer.preparePromotion({
      projectId: f.projectId, templateId: f.templateId, proposalSetId: set.id,
      diffHash: set.set.proposals[0]?.diffHash as string, experimentId: experiment.id, rollbackTargetVersionId: f.canonicalVersionId,
    });
    const secondApproval = f.optimizer.preparePromotion({
      projectId: f.projectId, templateId: f.templateId, proposalSetId: set.id,
      diffHash: set.set.proposals[0]?.diffHash as string, experimentId: experiment.id, rollbackTargetVersionId: f.canonicalVersionId,
    });
    expect(firstApproval.id).not.toBe(secondApproval.id);

    const record = f.optimizer.recordPromotion({
      projectId: f.projectId, templateId: f.templateId, approvalId: firstApproval.id, approvalHash: firstApproval.approvalHash,
      weakeningAcknowledged: false, authorityRef: "local-user-review", rubricReviewId: reviewId,
    });
    expect(record.sequence).toBe(1);

    // The second approval's draft still claims the PRE-promotion base template row version — the
    // live template has since moved, so this is a genuine staleness rejection, not a coincidence.
    expect(() => f.optimizer.recordPromotion({
      projectId: f.projectId, templateId: f.templateId, approvalId: secondApproval.id, approvalHash: secondApproval.approvalHash,
      weakeningAcknowledged: false, authorityRef: "local-user-review", rubricReviewId: reviewId,
    })).toThrow(StalePromotionApprovalError);
    expect(f.optimizer.listPromotionRecords(f.templateId)).toHaveLength(1); // the loser wrote nothing
  });
});

describe("immutability", () => {
  const tables = ["optimizer_proposal_sets", "optimizer_proposal_decisions", "optimizer_experiments", "optimizer_promotion_records", "optimizer_promotion_approvals"];

  it("rejects raw UPDATE and DELETE on every optimizer table", () => {
    const f = fixture();
    const set = sealedProposalSet(f);
    const diffHash = set.set.proposals[0]?.diffHash as string;
    f.optimizer.recordProposalDecision({ projectId: f.projectId, proposalSetId: set.id, diffHash, decision: "accepted", notes: null, evidence: "Looks reasonable." });
    const { experiment, reviewId } = promotableExperiment(f, set);
    const approval = f.optimizer.preparePromotion({
      projectId: f.projectId, templateId: f.templateId, proposalSetId: set.id, diffHash, experimentId: experiment.id, rollbackTargetVersionId: f.canonicalVersionId,
    });
    f.optimizer.recordPromotion({
      projectId: f.projectId, templateId: f.templateId, approvalId: approval.id, approvalHash: approval.approvalHash,
      weakeningAcknowledged: false, authorityRef: "local-user-review", rubricReviewId: reviewId,
    });
    // Every table now has at least one row — a trigger on a zero-row UPDATE never fires, so this
    // seeding is load-bearing, not decoration. optimizer_promotion_approvals is consume-only (its
    // one legal UPDATE already happened above via recordPromotion), so any OTHER update must abort —
    // this UPDATE deliberately touches a column the consume-only trigger does not allow changing.
    for (const table of tables) {
      if (table === "optimizer_promotion_approvals") {
        expect(() => f.repository.sqlite.prepare(`UPDATE ${table} SET diff_hash = diff_hash`).run()).toThrow(/immutable|consumed/);
      } else {
        expect(() => f.repository.sqlite.prepare(`UPDATE ${table} SET created_at = created_at`).run()).toThrow(/immutable/);
      }
      expect(() => f.repository.sqlite.prepare(`DELETE FROM ${table}`).run()).toThrow(/immutable/);
    }
  });
});

describe("migration durability", () => {
  it("a fresh repository re-opened over the same file still enforces the optimizer schema and gate together", () => {
    const f = fixture();
    const set = sealedProposalSet(f);
    f.repository.close();
    const reopened = new PowRepository(f.path);
    repositories.push(reopened);
    const reopenedEvaluationRepository = new SqliteEvaluationRepository(reopened, f.artifactStore);
    const optimizer = new SqliteOptimizerRepository(reopened, reopenedEvaluationRepository);
    expect(optimizer.getProposalSet(set.id)?.id).toBe(set.id);
    // @ts-expect-error — intentionally omitting the now-required promotionIntentId to prove the
    // runtime trigger still rejects an unbound non-draft write, not only the type system.
    expect(() => reopened.appendPromptVersion(f.templateId, promptContent("bypass"), 1, { changeNote: "bypass", state: "canonical" }))
      .toThrow(/promotion intent/);
  });
});
