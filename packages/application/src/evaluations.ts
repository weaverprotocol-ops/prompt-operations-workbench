import type {
  CheckSuiteReport,
  CheckSuiteSpec,
  CheckSuiteVersion,
  ComparisonDecision,
  ComparisonReport,
  DatasetSpec,
  DatasetVersion,
  EvaluationTargetMetrics,
  EvaluationTargetProvenance,
  ManualMetricScore,
  ManualReview,
  RubricScorecard,
  RubricSpec,
  RubricVersion,
} from "@pow/evaluation-engine";

export class EvaluationNotFoundError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "EvaluationNotFoundError";
  }
}

export class EvaluationValidationError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "EvaluationValidationError";
  }
}

export class EvaluationConflictError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "EvaluationConflictError";
  }
}

export interface EvaluationTemplateSummaryView {
  readonly id: string;
  readonly projectId: string;
  readonly name: string;
  readonly description: string | null;
  readonly currentVersionId: string;
  readonly rowVersion: number;
  readonly revision: number;
  readonly updatedAt: string;
}

export interface RubricSummaryView extends EvaluationTemplateSummaryView {
  readonly metricCount: number;
}

export interface CheckSuiteSummaryView extends EvaluationTemplateSummaryView {
  readonly checkCount: number;
}

export interface DatasetSummaryView extends EvaluationTemplateSummaryView {
  readonly caseCount: number;
  readonly splitCounts: {
    readonly development: number;
    readonly validation: number;
    readonly held_out: number;
  };
}

export interface RubricDetailView {
  readonly summary: RubricSummaryView;
  readonly currentVersion: RubricVersion;
  readonly history: readonly RubricVersion[];
}

export interface CheckSuiteDetailView {
  readonly summary: CheckSuiteSummaryView;
  readonly currentVersion: CheckSuiteVersion;
  readonly history: readonly CheckSuiteVersion[];
}

export interface DatasetDetailView {
  readonly summary: DatasetSummaryView;
  readonly currentVersion: DatasetVersion;
  readonly history: readonly DatasetVersion[];
}

/**
 * "optimizer_candidate" (M7) mirrors storage's EvaluationTargetSubject: a proposal's proposedSpec
 * never becomes a real prompt_versions row, so it has no versionId/versionHash to show — only the
 * base template plus the exact candidate content hash it was compiled from. This lets the Evaluation
 * Lab render optimizer experiment targets (registerOfflineExperimentTarget) without a cast.
 */
export type EvaluationSubjectView =
  | { readonly kind: "prompt_version"; readonly templateId: string; readonly versionId: string; readonly versionHash: string }
  | { readonly kind: "workflow_version"; readonly templateId: string; readonly versionId: string; readonly versionHash: string }
  | { readonly kind: "optimizer_candidate"; readonly templateId: string; readonly basePromptVersionId: string; readonly candidateSpecHash: string };

export interface EvaluationTargetView {
  readonly id: string;
  readonly projectId: string;
  readonly datasetVersionId: string;
  readonly caseId: string;
  readonly label: string;
  readonly subject: EvaluationSubjectView;
  readonly status: "evaluable" | "not_evaluable";
  readonly notEvaluableReason: string | null;
  readonly outputArtifactId: string | null;
  readonly outputContentHash: string | null;
  readonly provenance: EvaluationTargetProvenance;
  readonly metrics: EvaluationTargetMetrics;
  readonly targetHash: string;
  readonly createdAt: string;
}

export interface ManualReviewView {
  readonly review: ManualReview;
  readonly rubricVersionId: string;
  readonly scorecard: RubricScorecard;
  readonly reviewHash: string;
}

export interface DeterministicEvaluationView {
  readonly id: string;
  readonly projectId: string;
  readonly targetId: string;
  readonly rubricVersionId: string;
  readonly datasetVersionId: string;
  readonly caseId: string;
  readonly checkSuiteVersionId: string;
  readonly report: CheckSuiteReport;
  readonly reportHash: string;
  readonly createdAt: string;
}

export interface ComparisonSummaryView {
  readonly id: string;
  readonly projectId: string;
  readonly name: string;
  readonly reportHash: string;
  readonly baselineSubjectVersionId: string;
  readonly candidateSubjectVersionId: string;
  readonly caseCount: number;
  readonly regressionCount: number;
  readonly createdAt: string;
}

export interface ComparisonDetailView {
  readonly summary: ComparisonSummaryView;
  readonly report: ComparisonReport;
  readonly selections: readonly ComparisonDecision[];
}

export interface EvaluationDashboardView {
  readonly projectId: string;
  readonly summary: {
    readonly rubricCount: number;
    readonly checkSuiteCount: number;
    readonly datasetCount: number;
    readonly targetCount: number;
    readonly evaluableTargetCount: number;
    readonly nonEvaluableTargetCount: number;
    readonly comparisonCount: number;
  };
  readonly rubrics: readonly RubricSummaryView[];
  readonly checkSuites: readonly CheckSuiteSummaryView[];
  readonly datasets: readonly DatasetSummaryView[];
  readonly targets: readonly EvaluationTargetView[];
  readonly comparisons: readonly ComparisonSummaryView[];
}

export interface CreateRubricCommand {
  readonly projectId: string;
  readonly name: string;
  readonly description: string | null;
  readonly content: RubricSpec;
}

export interface ReviseRubricCommand {
  readonly rubricId: string;
  readonly expectedRowVersion: number;
  readonly changeNote: string;
  readonly content: RubricSpec;
}

export interface CreateCheckSuiteCommand {
  readonly projectId: string;
  readonly name: string;
  readonly description: string | null;
  readonly content: CheckSuiteSpec;
}

export interface ReviseCheckSuiteCommand {
  readonly checkSuiteId: string;
  readonly expectedRowVersion: number;
  readonly changeNote: string;
  readonly content: CheckSuiteSpec;
}

export interface CreateDatasetCommand {
  readonly projectId: string;
  readonly name: string;
  readonly description: string | null;
  readonly content: DatasetSpec;
}

export interface ReviseDatasetCommand {
  readonly datasetId: string;
  readonly expectedRowVersion: number;
  readonly changeNote: string;
  readonly content: DatasetSpec;
}

export interface RegisterEvaluationTargetCommand {
  readonly projectId: string;
  readonly datasetVersionId: string;
  readonly caseId: string;
  readonly label: string;
  readonly source:
    | { readonly kind: "workflow"; readonly runId: string; readonly runArtifactId?: string | null }
    | { readonly kind: "provider_dispatch"; readonly planId: string };
}

export interface AppendManualReviewCommand {
  readonly projectId: string;
  readonly targetId: string;
  readonly rubricVersionId: string;
  readonly rating: number;
  readonly passed: boolean;
  readonly notes: string | null;
  readonly evidence: string;
  readonly scores: readonly ManualMetricScore[];
  readonly supersedesReviewId?: string | null;
}

export interface ExecuteDeterministicCommand {
  readonly projectId: string;
  readonly targetId: string;
  readonly rubricVersionId: string;
  readonly datasetVersionId: string;
  readonly caseId: string;
  readonly checkSuiteVersionId: string;
}

export interface CreateComparisonCommand {
  readonly projectId: string;
  readonly name: string;
  readonly rubricVersionId: string;
  readonly datasetVersionId: string;
  readonly checkSuiteVersionId: string;
  readonly pairs: readonly {
    readonly caseId: string;
    readonly baselineTargetId: string;
    readonly candidateTargetId: string;
  }[];
}

export interface SelectComparisonCommand {
  readonly projectId: string;
  readonly comparisonId: string;
  readonly selection: "baseline" | "candidate" | "tie" | "neither";
  readonly notes: string | null;
  readonly evidence: string;
  readonly supersedesSelectionId?: string | null;
}
