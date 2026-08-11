import { newId, nowInstant } from "@pow/domain";
import {
  EvaluationTargetSchema,
  evaluateCheckSuite,
  type CheckSuiteSpec,
  type EvaluationDatasetCase,
  type EvaluationTarget,
} from "@pow/evaluation-engine";
import {
  buildEligibilityReport,
  deriveProposals,
  evaluatePromotion,
  runOfflineExperimentCase,
  StalePromotionApprovalError,
  type ExperimentAggregate,
  type PromptArchitectInput,
  type ValidationCaseExperimentResult,
} from "@pow/optimizer-engine";
import type { ModelProfile } from "@pow/providers";
import type { FileArtifactStore, PowRepository, PromptTemplate } from "@pow/storage-sqlite";
import type { SqliteEvaluationRepository } from "@pow/storage-sqlite/evaluations";
import type { SqliteOptimizerRepository } from "@pow/storage-sqlite/optimizer";

import {
  OptimizerNotFoundError,
  OptimizerValidationError,
  type CandidateReviewQueueView,
  type ExperimentView,
  type GenerateProposalsCommand,
  type PreparePromotionCommand,
  type ProposalDecisionView,
  type ProposalSetView,
  type PromotionApprovalView,
  type PromotionRecordView,
  type RecordDecisionCommand,
  type RequestPromotionCommand,
  type RequestRollbackCommand,
  type RunExperimentCommand,
} from "./optimizer";

export interface CreateOptimizerServiceOptions {
  readonly repository: PowRepository;
  readonly artifactStore: FileArtifactStore;
  readonly workspaceId: string;
  readonly evaluationRepository: SqliteEvaluationRepository;
  readonly optimizerRepository: SqliteOptimizerRepository;
  readonly resolvePricingProfile: (profileId: string) => ModelProfile;
  readonly resolveProjectSensitivity: (projectId: string) => "public" | "internal" | "confidential" | "restricted";
}

const evaluateInstructionText = (
  checkSuiteSpec: CheckSuiteSpec,
  instructionText: string,
  target: EvaluationTarget,
): { passed: boolean; failedCheckIds: string[]; requiredFailure: boolean } => {
  const report = evaluateCheckSuite(checkSuiteSpec, target, instructionText);
  const failed = report.results.filter((result) => result.status === "fail");
  return { passed: report.passed, failedCheckIds: failed.map((result) => result.checkId), requiredFailure: failed.some((result) => result.required) };
};

/**
 * The sole application-layer caller of SqliteOptimizerRepository.recordPromotion /
 * recordRollback — the only two places in the entire codebase permitted to move a prompt
 * version into a non-draft state. Every other method here is read/propose/experiment only.
 */
export function createOptimizerService(options: CreateOptimizerServiceOptions) {
  const { repository, artifactStore, workspaceId, evaluationRepository, optimizerRepository, resolvePricingProfile, resolveProjectSensitivity } = options;

  const ownedProject = (projectId: string) => {
    const project = repository.getProject(projectId);
    if (project === null || project.workspaceId !== workspaceId) throw new OptimizerNotFoundError("project not found");
    return project;
  };

  const ownedTemplate = (templateId: string): PromptTemplate => {
    const template = repository.getPromptTemplate(templateId);
    if (template === null) throw new OptimizerNotFoundError("prompt template not found");
    ownedProject(template.projectId);
    return template;
  };

  /** Every read path must check project ownership, not just existence — a bare not-found check leaks cross-project content. */
  const proposalSetView = (id: string): ProposalSetView => {
    const set = optimizerRepository.getProposalSet(id);
    if (!set) throw new OptimizerNotFoundError("proposal set not found");
    ownedProject(set.projectId);
    return set;
  };

  const experimentView = (id: string): ExperimentView => {
    const experiment = optimizerRepository.getExperiment(id);
    if (!experiment) throw new OptimizerNotFoundError("experiment not found");
    ownedProject(experiment.projectId);
    return experiment;
  };

  /**
   * Resolves whether real, human rubric evidence exists RIGHT NOW — never from a stored flag or a
   * bare caller claim (M7 audit finding R1). A rubricReviewId that does not resolve to a real
   * ManualReview whose targetId is genuinely one of this experiment's own persisted validation
   * targets is treated exactly like null: not_run. Mirrored, independently, by
   * SqliteOptimizerRepository's own resolveRubricEvidenceStatus at the storage boundary — this
   * service-layer copy exists to produce a clear pre-check error, not as the only enforcement.
   */
  const resolveRubricEvidenceStatus = (experiment: ExperimentView, rubricReviewId: string | null): "not_run" | "reviewed" => {
    if (rubricReviewId === null) return "not_run";
    const targetIds = experiment.aggregate.validation
      .map((c) => c.targetId)
      .filter((id): id is string => id !== null);
    for (const targetId of targetIds) {
      if (evaluationRepository.listManualReviews(targetId).some((stored) => stored.review.id === rubricReviewId)) {
        return "reviewed";
      }
    }
    return "not_run";
  };

  return {
    proposalSets: {
      async list(templateId: string): Promise<readonly ProposalSetView[]> {
        ownedTemplate(templateId);
        return optimizerRepository.listProposalSets(templateId);
      },
      async get(id: string): Promise<ProposalSetView> { return proposalSetView(id); },

      /**
       * Wires the deterministic generator to a real base prompt version. Held-out isolation is
       * structural: PromptArchitectInputSchema is .strict() and this command has no field that
       * could carry held-out case content even if a caller tried to smuggle it in.
       */
      async generate(command: GenerateProposalsCommand): Promise<ProposalSetView> {
        ownedProject(command.projectId);
        const template = ownedTemplate(command.templateId);
        const baseVersion = repository.getPromptVersion(template.currentVersionId);
        if (!baseVersion) throw new OptimizerNotFoundError("base prompt version not found");
        const pricingProfile = resolvePricingProfile(command.pricingProfileId);
        const architectInput: PromptArchitectInput = {
          schemaVersion: "1.0.0",
          basePromptVersionId: baseVersion.id,
          baseSpec: baseVersion.content,
          pricingProfile,
          validationFailures: [...command.validationFailures],
          tokenEnvelopeMicrousd: command.tokenEnvelopeMicrousd,
        };
        const proposalSet = deriveProposals(architectInput);
        if (proposalSet.proposals.length === 0) {
          throw new OptimizerValidationError("No proposal could be generated from the supplied evidence.");
        }
        return optimizerRepository.createProposalSet({ projectId: command.projectId, templateId: command.templateId, set: proposalSet });
      },
    },

    decisions: {
      async record(command: RecordDecisionCommand): Promise<ProposalDecisionView> {
        ownedProject(command.projectId);
        return optimizerRepository.recordProposalDecision(command);
      },
      async list(proposalSetId: string): Promise<readonly ProposalDecisionView[]> {
        const set = proposalSetView(proposalSetId);
        ownedProject(set.projectId);
        return optimizerRepository.listProposalDecisions(proposalSetId);
      },
    },

    experiments: {
      async get(id: string): Promise<ExperimentView> { return experimentView(id); },
      async list(proposalSetId: string): Promise<readonly ExperimentView[]> {
        const set = proposalSetView(proposalSetId);
        ownedProject(set.projectId);
        return optimizerRepository.listExperiments(proposalSetId);
      },

      /**
       * Runs the offline mock across every dataset case, evaluates the compiled instruction text
       * (never the mock output — see optimizer-engine's module doc) against the check suite, and
       * persists an aggregate that keeps validation cases at full detail while collapsing
       * held-out cases to counts only.
       *
       * Validation-case output is registered as a real, reviewable EvaluationTarget via
       * evaluationRepository.registerOfflineExperimentTarget (M7 — previously this method built the
       * identical EvaluationTarget shape only to call evaluateCheckSuite with it and then discarded
       * it, so rubric evidence had nothing real to attach to; M6 audit finding R1). Held-out cases
       * deliberately do NOT get a persisted target — held-out isolation stays structural: nothing
       * about a held-out case is retained beyond the aggregate counts already collapsed below.
       */
      async run(command: RunExperimentCommand): Promise<ExperimentView> {
        ownedProject(command.projectId);
        const sensitivity = resolveProjectSensitivity(command.projectId);
        const set = proposalSetView(command.proposalSetId);
        if (set.projectId !== command.projectId) throw new OptimizerNotFoundError("proposal set not found");
        const proposal = set.set.proposals.find((candidate) => candidate.diffHash === command.diffHash);
        if (!proposal) throw new OptimizerNotFoundError("proposal not found in this set");

        const dataset = evaluationRepository.getDatasetVersion(command.datasetVersionId);
        if (!dataset || dataset.projectId !== command.projectId) throw new OptimizerNotFoundError("dataset version not found");
        const checkSuite = evaluationRepository.getCheckSuiteVersion(command.checkSuiteVersionId);
        if (!checkSuite || checkSuite.projectId !== command.projectId) throw new OptimizerNotFoundError("check suite version not found");

        const pricingProfile = resolvePricingProfile(command.pricingProfileId);
        const experimentId = newId();

        const validation: ValidationCaseExperimentResult[] = [];
        let heldOutCaseCount = 0, heldOutCompiled = 0, heldOutFailed = 0, heldOutPass = 0, heldOutFail = 0, heldOutRequiredFail = 0;

        const compiledArtifact = (testCase: EvaluationDatasetCase, instructionText: string) => {
          const bytes = Buffer.from(instructionText, "utf8");
          const blob = artifactStore.putBytes(bytes);
          return repository.registerArtifact({
            id: newId(), workspaceId, projectId: command.projectId, blobHash: blob.hash, byteSize: blob.byteSize,
            mediaType: "text/plain", kind: "optimizer_experiment_instruction_text", sensitivity,
            provenance: { experimentId, proposalDiffHash: proposal.diffHash, caseId: testCase.id },
            createdAt: nowInstant(), createdBy: "system",
          });
        };

        const runHeldOutCase = (testCase: EvaluationDatasetCase) => {
          const caseResult = runOfflineExperimentCase(proposal.proposedSpec, testCase.id, testCase.input, pricingProfile);
          if (caseResult.compileStatus === "failed" || caseResult.instructionText === null) return { caseResult, outcome: null };
          const artifact = compiledArtifact(testCase, caseResult.instructionText);
          // Ephemeral, in-memory-only target — never persisted. Held-out isolation is structural:
          // nothing case-identifying about a held-out case survives past this scoring call.
          const target = EvaluationTargetSchema.parse({
            schemaVersion: "1.0.0", id: newId(), projectId: command.projectId, status: "evaluable", notEvaluableReason: null,
            outputArtifactId: artifact.id, outputContentHash: artifact.blobHash,
            provenance: {
              source: "offline_experiment", experimentId, proposalDiffHash: proposal.diffHash,
              basePromptVersionId: set.set.basePromptVersionId, candidateSpecHash: proposal.proposedSpecHash,
              engine: "deterministic_offline_mock", signal: "hard",
            },
            metrics: { tokenCount: caseResult.tokenEstimate, costMicrousd: caseResult.estimatedCostMicrousd, latencyMs: 0 },
            createdAt: nowInstant(),
          });
          return { caseResult, outcome: evaluateInstructionText(checkSuite.spec, caseResult.instructionText, target) };
        };

        const runValidationCase = (testCase: EvaluationDatasetCase) => {
          const caseResult = runOfflineExperimentCase(proposal.proposedSpec, testCase.id, testCase.input, pricingProfile);
          if (caseResult.compileStatus === "failed" || caseResult.instructionText === null) return { caseResult, outcome: null, targetId: null as string | null };
          const artifact = compiledArtifact(testCase, caseResult.instructionText);
          const target = evaluationRepository.registerOfflineExperimentTarget({
            projectId: command.projectId, datasetVersionId: command.datasetVersionId, caseId: testCase.id,
            label: `Optimizer candidate — case ${testCase.id}`,
            experimentId, proposalDiffHash: proposal.diffHash, basePromptVersionId: set.set.basePromptVersionId,
            candidateSpecHash: proposal.proposedSpecHash, artifactId: artifact.id,
            tokenCount: caseResult.tokenEstimate, costMicrousd: caseResult.estimatedCostMicrousd,
          });
          // evaluateCheckSuite parses its target argument with EvaluationTargetSchema.strict() — the
          // StoredEvaluationTarget view carries extra storage-only fields (datasetVersionId, caseId,
          // label, subject, targetHash) that must be stripped first, matching the same pattern
          // evaluations.ts's own executeDeterministic uses.
          const { datasetVersionId: _datasetVersionId, caseId: _caseId, label: _label, subject: _subject, targetHash: _targetHash, ...evaluationTarget } = target;
          void _datasetVersionId; void _caseId; void _label; void _subject; void _targetHash;
          return { caseResult, outcome: evaluateInstructionText(checkSuite.spec, caseResult.instructionText, evaluationTarget), targetId: target.id };
        };

        for (const testCase of dataset.spec.cases) {
          if (testCase.split === "held_out") {
            const { outcome } = runHeldOutCase(testCase);
            heldOutCaseCount += 1;
            if (outcome === null) { heldOutFailed += 1; continue; }
            heldOutCompiled += 1;
            if (outcome.passed) heldOutPass += 1; else heldOutFail += 1;
            if (outcome.requiredFailure) heldOutRequiredFail += 1;
            continue;
          }
          const { caseResult, outcome, targetId } = runValidationCase(testCase);
          if (outcome === null) {
            validation.push({
              caseId: testCase.id, compileStatus: "failed", compileError: caseResult.compileError,
              estimatedCostMicrousd: null, checkSummary: null, contractSignal: "structural_only", targetId: null,
            });
            continue;
          }
          validation.push({
            caseId: testCase.id, compileStatus: "compiled", compileError: null, estimatedCostMicrousd: caseResult.estimatedCostMicrousd,
            checkSummary: { caseId: testCase.id, passed: outcome.passed, failedCheckIds: outcome.failedCheckIds, requiredFailure: outcome.requiredFailure },
            contractSignal: "structural_only", targetId,
          });
        }

        const aggregate: ExperimentAggregate = {
          schemaVersion: "1.0.0", basePromptVersionId: set.set.basePromptVersionId, proposalDiffHash: proposal.diffHash,
          validation,
          heldOut: { caseCount: heldOutCaseCount, compiledCount: heldOutCompiled, compileFailureCount: heldOutFailed, checkPassCount: heldOutPass, checkFailCount: heldOutFail, requiredCheckFailureCount: heldOutRequiredFail },
        };
        return optimizerRepository.createExperiment({
          id: experimentId, projectId: command.projectId, proposalSetId: command.proposalSetId, diffHash: command.diffHash,
          aggregate,
        });
      },
    },

    promotions: {
      async list(templateId: string): Promise<readonly PromotionRecordView[]> {
        ownedTemplate(templateId);
        return optimizerRepository.listPromotionRecords(templateId);
      },
      async canonicalVersionId(templateId: string): Promise<string | null> {
        ownedTemplate(templateId);
        return optimizerRepository.getCanonicalPromptVersion(templateId)?.id ?? null;
      },

      /**
       * Captures the exact facts (diff, weakening paths, base version/row, experiment hash,
       * rollback target) a human is about to approve as a persisted, hash-identified draft — the
       * "prepare" half of the two-phase flow that closes M7 audit finding R4. Returns the draft so
       * the UI can render exactly what the eventual approvalHash covers before the human confirms.
       */
      async prepare(command: PreparePromotionCommand): Promise<PromotionApprovalView> {
        ownedProject(command.projectId);
        ownedTemplate(command.templateId);
        const set = proposalSetView(command.proposalSetId);
        if (set.templateId !== command.templateId) throw new OptimizerNotFoundError("proposal set does not belong to this template");
        const proposal = set.set.proposals.find((candidate) => candidate.diffHash === command.diffHash);
        if (!proposal) throw new OptimizerNotFoundError("proposal not found in this set");
        const experiment = experimentView(command.experimentId);
        if (experiment.proposalSetId !== command.proposalSetId || experiment.diffHash !== command.diffHash) {
          throw new OptimizerNotFoundError("experiment does not match the proposal");
        }
        return optimizerRepository.preparePromotion(command);
      },

      /**
       * Confirms a previously prepared approval. Fails closed on every precondition independently
       * (evaluatePromotion, called here AND again inside recordPromotion — never trust a single
       * check). approvedX fields are read from the STORED draft, not rebuilt from a fresh read in
       * this call — a stale approval (the head moved since prepare) is now genuinely reachable and
       * distinct from an ineligible or unacknowledged-weakening block; see evaluatePromotion's doc.
       */
      async request(command: RequestPromotionCommand): Promise<PromotionRecordView> {
        ownedProject(command.projectId);
        const template = ownedTemplate(command.templateId);
        const approval = optimizerRepository.getPromotionApproval(command.approvalId);
        if (!approval || approval.projectId !== command.projectId || approval.templateId !== command.templateId) {
          throw new OptimizerNotFoundError("promotion approval not found");
        }
        if (approval.approvalHash !== command.approvalHash) {
          throw new OptimizerValidationError("submitted approval hash does not match the prepared draft");
        }
        if (approval.consumed) {
          throw new StalePromotionApprovalError("This promotion approval has already been used. Prepare a new one and re-review before promoting.");
        }
        if (Date.parse(approval.expiresAt) <= Date.parse(nowInstant())) {
          throw new StalePromotionApprovalError("This promotion approval has expired. Prepare a new one against the current state.");
        }
        const set = proposalSetView(approval.proposalSetId);
        const proposal = set.set.proposals.find((candidate) => candidate.diffHash === approval.diffHash);
        if (!proposal) throw new OptimizerNotFoundError("proposal not found in this set");
        const experiment = experimentView(approval.experimentId);
        // Null only ever legal for a template's genuine first-ever promotion (M7 bootstrap fix) —
        // resolved the same way storage's own recordPromotion resolves it, independently, per
        // "never trust a single check."
        const rollbackTarget = approval.draft.rollbackTargetVersionId === null ? null : repository.getPromptVersion(approval.draft.rollbackTargetVersionId);
        const rollbackTargetIsPromotedVersion = rollbackTarget !== null && rollbackTarget.templateId === command.templateId && rollbackTarget.state === "canonical";
        const templateHasCanonicalVersion = optimizerRepository.getCanonicalPromptVersion(command.templateId) !== null;

        // Resolved fresh, against live ManualReview state — never read off the experiment's own
        // (always "not_run" at creation) stored snapshot, and never trusted as a bare caller claim
        // (M7 audit finding R1). recordPromotion independently re-derives the same thing below;
        // this is the service-layer half of "never trust a single check."
        const rubricEvidenceStatus = resolveRubricEvidenceStatus(experiment, command.rubricReviewId);
        const eligibility = buildEligibilityReport(experiment.aggregate, rubricEvidenceStatus);

        const promotionApproval = {
          schemaVersion: "1.0.0" as const,
          approvedProposalDiffHash: approval.draft.approvedProposalDiffHash,
          approvedBasePromptVersionId: approval.draft.approvedBasePromptVersionId,
          approvedBaseTemplateRowVersion: approval.draft.approvedBaseTemplateRowVersion,
          approvedExperimentReportHash: approval.draft.approvedExperimentReportHash,
          rollbackTargetVersionId: approval.draft.rollbackTargetVersionId,
          weakeningAcknowledged: command.weakeningAcknowledged,
          authorityRef: command.authorityRef,
          rubricReviewId: command.rubricReviewId,
        };
        evaluatePromotion(promotionApproval, {
          schemaVersion: "1.0.0",
          currentBaseTemplateRowVersion: template.rowVersion,
          currentBasePromptVersionId: template.currentVersionId,
          proposalDiffHash: proposal.diffHash,
          experimentReportHash: experiment.aggregateHash,
          eligible: eligibility.eligible,
          hasWeakeningChanges: approval.draft.weakeningChangePaths.length > 0,
          rollbackTargetIsPromotedVersion,
          templateHasCanonicalVersion,
        });

        return optimizerRepository.recordPromotion({
          projectId: command.projectId, templateId: command.templateId, approvalId: command.approvalId,
          approvalHash: command.approvalHash, weakeningAcknowledged: command.weakeningAcknowledged,
          authorityRef: command.authorityRef, rubricReviewId: command.rubricReviewId,
        });
      },

      /**
       * Rollback bypasses protected-path validation by design (the target may legitimately
       * differ from the current head in protected fields). The definitive content-hash and
       * canonical-state check runs inside recordRollback, before any write — see its doc.
       */
      async rollback(command: RequestRollbackCommand): Promise<PromotionRecordView> {
        ownedProject(command.projectId);
        ownedTemplate(command.templateId);
        const target = repository.getPromptVersion(command.targetVersionId);
        if (!target || target.templateId !== command.templateId) throw new OptimizerNotFoundError("rollback target prompt version not found");
        return optimizerRepository.recordRollback(command);
      },
    },

    async candidateReviewQueue(templateId: string): Promise<CandidateReviewQueueView> {
      ownedTemplate(templateId);
      const proposalSets = optimizerRepository.listProposalSets(templateId);
      const decisionsBySet: Record<string, readonly ProposalDecisionView[]> = {};
      const experimentsBySet: Record<string, readonly ExperimentView[]> = {};
      for (const set of proposalSets) {
        decisionsBySet[set.id] = optimizerRepository.listProposalDecisions(set.id);
        experimentsBySet[set.id] = optimizerRepository.listExperiments(set.id);
      }
      return {
        templateId,
        canonicalVersionId: optimizerRepository.getCanonicalPromptVersion(templateId)?.id ?? null,
        proposalSets,
        decisionsBySet,
        experimentsBySet,
        promotionRecords: optimizerRepository.listPromotionRecords(templateId),
      };
    },
  };
}

export type OptimizerService = ReturnType<typeof createOptimizerService>;
