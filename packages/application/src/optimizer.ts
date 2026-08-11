import type { EligibilityReport, ExperimentAggregate, PromotionApprovalDraft, ProposalSet } from "@pow/optimizer-engine";

export class OptimizerNotFoundError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "OptimizerNotFoundError";
  }
}

export class OptimizerValidationError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "OptimizerValidationError";
  }
}

export class OptimizerConflictError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "OptimizerConflictError";
  }
}

export interface ValidationFailureInput {
  readonly caseId: string;
  readonly checkId: string;
  readonly checkType: string;
  readonly summary: string;
  readonly detail: string | null;
}

/**
 * v1 scope note: failure evidence is operator-supplied (the human, having reviewed prior results
 * elsewhere, e.g. in the Evaluation Lab or manually) rather than auto-discovered by a pre-flight
 * experiment run against the base prompt. Auto-discovery would use the exact same
 * runOfflineExperimentCase + evaluateCheckSuite pipeline already built for candidate experiments;
 * it was cut for this milestone's time budget, not for a safety reason.
 */
export interface GenerateProposalsCommand {
  readonly projectId: string;
  readonly templateId: string;
  readonly pricingProfileId: string;
  readonly validationFailures: readonly ValidationFailureInput[];
  readonly tokenEnvelopeMicrousd: number | null;
}

export interface RecordDecisionCommand {
  readonly projectId: string;
  readonly proposalSetId: string;
  readonly diffHash: string;
  readonly decision: "accepted" | "rejected";
  readonly notes: string | null;
  readonly evidence: string;
}

export interface RunExperimentCommand {
  readonly projectId: string;
  readonly proposalSetId: string;
  readonly diffHash: string;
  readonly datasetVersionId: string;
  readonly checkSuiteVersionId: string;
  readonly pricingProfileId: string;
}

/**
 * Prepare/confirm two-phase promotion (M7 — closes audit finding R4). Prepare captures the exact
 * facts a human is about to approve as a persisted, hash-identified draft; confirm submits back the
 * approvalId and the hash the human actually saw. See PromotionApprovalDraft's doc for why this
 * split — rather than a single call building both the "approval" and its comparison "context" from
 * the same live reads — is what makes staleness genuinely detectable.
 */
export interface PreparePromotionCommand {
  readonly projectId: string;
  readonly templateId: string;
  readonly proposalSetId: string;
  readonly diffHash: string;
  readonly experimentId: string;
  /** Null only legal for a template's genuine first-ever promotion — there is nothing to roll back to yet (M7 bootstrap fix). */
  readonly rollbackTargetVersionId: string | null;
}

export interface PromotionApprovalView {
  readonly id: string;
  readonly projectId: string;
  readonly templateId: string;
  readonly proposalSetId: string;
  readonly diffHash: string;
  readonly experimentId: string;
  readonly draft: PromotionApprovalDraft;
  readonly approvalHash: string;
  readonly consumed: boolean;
  readonly createdAt: string;
  readonly expiresAt: string;
}

export interface RequestPromotionCommand {
  readonly projectId: string;
  readonly templateId: string;
  /** The id returned by promotions.prepare — the artifact this confirm call is approving. */
  readonly approvalId: string;
  /** The hash the human actually saw when reviewing the prepared draft; re-checked against the stored draft's own hash. */
  readonly approvalHash: string;
  readonly weakeningAcknowledged: boolean;
  readonly authorityRef: string;
  /**
   * A ManualReview id (see @pow/evaluation-engine) scored in the Evaluation Lab against one of this
   * experiment's own persisted validation targets, or null when no review has been completed yet.
   * The service resolves and verifies this — a review of an unrelated target, or an id that does not
   * resolve to a real review at all, is treated exactly like null (M7 audit finding R1).
   */
  readonly rubricReviewId: string | null;
}

export interface RequestRollbackCommand {
  readonly projectId: string;
  readonly templateId: string;
  readonly targetVersionId: string;
  readonly authorityRef: string;
  /** Required when the target weakens the current head in a mutable field — mirrors promotion's weakening gate (M7 audit finding R5). */
  readonly weakeningAcknowledged: boolean;
}

export interface ProposalSetView {
  readonly id: string;
  readonly projectId: string;
  readonly templateId: string;
  readonly set: ProposalSet;
  readonly setHash: string;
  readonly createdAt: string;
}

export interface ProposalDecisionView {
  readonly id: string;
  readonly projectId: string;
  readonly proposalSetId: string;
  readonly diffHash: string;
  readonly decision: "accepted" | "rejected";
  readonly notes: string | null;
  readonly evidence: string;
  readonly createdAt: string;
}

export interface ExperimentView {
  readonly id: string;
  readonly projectId: string;
  readonly proposalSetId: string;
  readonly diffHash: string;
  readonly aggregate: ExperimentAggregate;
  readonly aggregateHash: string;
  readonly eligibility: EligibilityReport;
  readonly rubricEvidenceStatus: "not_run" | "reviewed";
  readonly createdAt: string;
}

export interface PromotionRecordView {
  readonly id: string;
  readonly projectId: string;
  readonly templateId: string;
  readonly sequence: number;
  readonly kind: "promotion" | "rollback";
  readonly proposalSetId: string | null;
  readonly diffHash: string | null;
  readonly baseVersionId: string;
  readonly promotedVersionId: string;
  /** Null only ever occurs on a "promotion" record at sequence 1 — a template's first-ever promotion (M7 bootstrap fix). */
  readonly rollbackTargetVersionId: string | null;
  readonly authorityRef: string;
  readonly createdAt: string;
}

export interface CandidateReviewQueueView {
  readonly templateId: string;
  readonly canonicalVersionId: string | null;
  readonly proposalSets: readonly ProposalSetView[];
  readonly decisionsBySet: Readonly<Record<string, readonly ProposalDecisionView[]>>;
  readonly experimentsBySet: Readonly<Record<string, readonly ExperimentView[]>>;
  readonly promotionRecords: readonly PromotionRecordView[];
}
