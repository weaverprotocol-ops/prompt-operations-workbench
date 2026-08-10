import type {
  CheckSuiteSpec,
  CheckSuiteVersion,
  ComparisonDecision,
  ComparisonReport,
  DatasetSpec,
  DatasetVersion,
  ManualReview,
  RubricSpec,
  RubricVersion,
} from "@pow/evaluation-engine";
import type { FileArtifactStore, PowRepository } from "@pow/storage-sqlite";

import {
  EvaluationNotFoundError,
  type AppendManualReviewCommand,
  type CheckSuiteDetailView,
  type CheckSuiteSummaryView,
  type ComparisonDetailView,
  type ComparisonSummaryView,
  type CreateCheckSuiteCommand,
  type CreateComparisonCommand,
  type CreateDatasetCommand,
  type CreateRubricCommand,
  type DatasetDetailView,
  type DatasetSummaryView,
  type DeterministicEvaluationView,
  type EvaluationDashboardView,
  type EvaluationTargetView,
  type ExecuteDeterministicCommand,
  type ManualReviewView,
  type RegisterEvaluationTargetCommand,
  type ReviseCheckSuiteCommand,
  type ReviseDatasetCommand,
  type ReviseRubricCommand,
  type RubricDetailView,
  type RubricSummaryView,
  type SelectComparisonCommand,
} from "./evaluations";

export interface EvaluationTemplateRecord {
  readonly id: string;
  readonly projectId: string;
  readonly name: string;
  readonly description: string | null;
  readonly currentVersionId: string;
  readonly rowVersion: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface StoredComparisonRecord {
  readonly id: string;
  readonly projectId: string;
  readonly name: string;
  readonly report: ComparisonReport;
  readonly reportHash: string;
  readonly createdAt: string;
}

/**
 * Structural boundary implemented by @pow/storage-sqlite/evaluations. The
 * application owns use-case authorization and views; persistence owns exact
 * artifact/provenance verification and immutable writes.
 */
export interface EvaluationPersistence {
  createRubric(projectId: string, name: string, description: string | null, spec: RubricSpec): { template: EvaluationTemplateRecord; version: RubricVersion };
  appendRubricVersion(templateId: string, expectedRowVersion: number, changeNote: string, spec: RubricSpec): RubricVersion;
  getRubricTemplate(id: string): EvaluationTemplateRecord | null;
  listRubricTemplates(projectId: string): readonly EvaluationTemplateRecord[];
  getRubricVersion(id: string): RubricVersion | null;
  listRubricVersions(templateId: string): readonly RubricVersion[];

  createCheckSuite(projectId: string, name: string, description: string | null, spec: CheckSuiteSpec): { template: EvaluationTemplateRecord; version: CheckSuiteVersion };
  appendCheckSuiteVersion(templateId: string, expectedRowVersion: number, changeNote: string, spec: CheckSuiteSpec): CheckSuiteVersion;
  getCheckSuiteTemplate(id: string): EvaluationTemplateRecord | null;
  listCheckSuiteTemplates(projectId: string): readonly EvaluationTemplateRecord[];
  getCheckSuiteVersion(id: string): CheckSuiteVersion | null;
  listCheckSuiteVersions(templateId: string): readonly CheckSuiteVersion[];

  createDataset(projectId: string, name: string, description: string | null, spec: DatasetSpec): { template: EvaluationTemplateRecord; version: DatasetVersion };
  appendDatasetVersion(templateId: string, expectedRowVersion: number, changeNote: string, spec: DatasetSpec): DatasetVersion;
  getDatasetTemplate(id: string): EvaluationTemplateRecord | null;
  listDatasetTemplates(projectId: string): readonly EvaluationTemplateRecord[];
  getDatasetVersion(id: string): DatasetVersion | null;
  listDatasetVersions(templateId: string): readonly DatasetVersion[];

  createEvaluationTarget(command: RegisterEvaluationTargetCommand): EvaluationTargetView;
  getEvaluationTarget(id: string): EvaluationTargetView | null;
  listEvaluationTargets(projectId: string): readonly EvaluationTargetView[];

  appendManualReview(command: AppendManualReviewCommand): ManualReviewView;
  listManualReviews(targetId: string): readonly ManualReviewView[];

  executeDeterministic(command: ExecuteDeterministicCommand): DeterministicEvaluationView;
  listDeterministicReports(targetId: string): readonly DeterministicEvaluationView[];

  createComparison(command: CreateComparisonCommand): StoredComparisonRecord;
  getComparison(id: string): StoredComparisonRecord | null;
  listComparisons(projectId: string): readonly StoredComparisonRecord[];
  appendComparisonDecision(command: SelectComparisonCommand): ComparisonDecision;
  listComparisonDecisions(comparisonId: string): readonly ComparisonDecision[];
}

export interface CreateEvaluationServiceOptions {
  readonly repository: PowRepository;
  readonly artifactStore: FileArtifactStore;
  readonly workspaceId: string;
  readonly evaluationRepository: EvaluationPersistence;
}

const splitCounts = (version: DatasetVersion): DatasetSummaryView["splitCounts"] => ({
  development: version.spec.cases.filter((testCase) => testCase.split === "development").length,
  validation: version.spec.cases.filter((testCase) => testCase.split === "validation").length,
  held_out: version.spec.cases.filter((testCase) => testCase.split === "held_out").length,
});

export function createEvaluationService(options: CreateEvaluationServiceOptions) {
  const { repository, artifactStore, workspaceId, evaluationRepository: evaluations } = options;
  void artifactStore;

  const ownedProject = (projectId: string): void => {
    const project = repository.getProject(projectId);
    if (project === null || project.workspaceId !== workspaceId) throw new EvaluationNotFoundError("project not found");
  };

  const ownedTemplate = (template: EvaluationTemplateRecord | null, label: string): EvaluationTemplateRecord => {
    if (template === null) throw new EvaluationNotFoundError(`${label} not found`);
    ownedProject(template.projectId);
    return template;
  };

  const rubricSummary = (template: EvaluationTemplateRecord): RubricSummaryView => {
    const version = evaluations.getRubricVersion(template.currentVersionId);
    if (version === null) throw new EvaluationNotFoundError("rubric version not found");
    return { ...template, revision: version.revision, metricCount: version.spec.metrics.length };
  };

  const checkSuiteSummary = (template: EvaluationTemplateRecord): CheckSuiteSummaryView => {
    const version = evaluations.getCheckSuiteVersion(template.currentVersionId);
    if (version === null) throw new EvaluationNotFoundError("check-suite version not found");
    return { ...template, revision: version.revision, checkCount: version.spec.checks.length };
  };

  const datasetSummary = (template: EvaluationTemplateRecord): DatasetSummaryView => {
    const version = evaluations.getDatasetVersion(template.currentVersionId);
    if (version === null) throw new EvaluationNotFoundError("dataset version not found");
    return { ...template, revision: version.revision, caseCount: version.spec.cases.length, splitCounts: splitCounts(version) };
  };

  const comparisonSummary = (record: StoredComparisonRecord): ComparisonSummaryView => ({
    id: record.id,
    projectId: record.projectId,
    name: record.name,
    reportHash: record.reportHash,
    baselineSubjectVersionId: record.report.baselineSubjectVersionId,
    candidateSubjectVersionId: record.report.candidateSubjectVersionId,
    caseCount: record.report.cases.length,
    regressionCount: record.report.regressions.length,
    createdAt: record.createdAt,
  });

  const rubricDetail = (id: string): RubricDetailView => {
    const template = ownedTemplate(evaluations.getRubricTemplate(id), "rubric");
    const currentVersion = evaluations.getRubricVersion(template.currentVersionId);
    if (currentVersion === null) throw new EvaluationNotFoundError("rubric version not found");
    return { summary: rubricSummary(template), currentVersion, history: evaluations.listRubricVersions(template.id) };
  };

  const checkSuiteDetail = (id: string): CheckSuiteDetailView => {
    const template = ownedTemplate(evaluations.getCheckSuiteTemplate(id), "check suite");
    const currentVersion = evaluations.getCheckSuiteVersion(template.currentVersionId);
    if (currentVersion === null) throw new EvaluationNotFoundError("check-suite version not found");
    return { summary: checkSuiteSummary(template), currentVersion, history: evaluations.listCheckSuiteVersions(template.id) };
  };

  const datasetDetail = (id: string): DatasetDetailView => {
    const template = ownedTemplate(evaluations.getDatasetTemplate(id), "dataset");
    const currentVersion = evaluations.getDatasetVersion(template.currentVersionId);
    if (currentVersion === null) throw new EvaluationNotFoundError("dataset version not found");
    return { summary: datasetSummary(template), currentVersion, history: evaluations.listDatasetVersions(template.id) };
  };

  const comparisonDetail = (id: string): ComparisonDetailView => {
    const comparison = evaluations.getComparison(id);
    if (comparison === null) throw new EvaluationNotFoundError("comparison not found");
    ownedProject(comparison.projectId);
    return {
      summary: comparisonSummary(comparison),
      report: comparison.report,
      selections: evaluations.listComparisonDecisions(comparison.id),
    };
  };

  return {
    async dashboard(projectId: string): Promise<EvaluationDashboardView> {
      ownedProject(projectId);
      const rubrics = evaluations.listRubricTemplates(projectId).map(rubricSummary);
      const checkSuites = evaluations.listCheckSuiteTemplates(projectId).map(checkSuiteSummary);
      const datasets = evaluations.listDatasetTemplates(projectId).map(datasetSummary);
      const targets = [...evaluations.listEvaluationTargets(projectId)];
      const comparisons = evaluations.listComparisons(projectId).map(comparisonSummary);
      return {
        projectId,
        summary: {
          rubricCount: rubrics.length,
          checkSuiteCount: checkSuites.length,
          datasetCount: datasets.length,
          targetCount: targets.length,
          evaluableTargetCount: targets.filter((target) => target.status === "evaluable").length,
          nonEvaluableTargetCount: targets.filter((target) => target.status === "not_evaluable").length,
          comparisonCount: comparisons.length,
        },
        rubrics,
        checkSuites,
        datasets,
        targets,
        comparisons,
      };
    },
    rubrics: {
      async list(projectId: string): Promise<readonly RubricSummaryView[]> {
        ownedProject(projectId);
        return evaluations.listRubricTemplates(projectId).map(rubricSummary);
      },
      async detail(id: string): Promise<RubricDetailView> { return rubricDetail(id); },
      async create(command: CreateRubricCommand): Promise<RubricDetailView> {
        ownedProject(command.projectId);
        const created = evaluations.createRubric(command.projectId, command.name, command.description, command.content);
        return rubricDetail(created.template.id);
      },
      async revise(command: ReviseRubricCommand): Promise<RubricDetailView> {
        const template = ownedTemplate(evaluations.getRubricTemplate(command.rubricId), "rubric");
        evaluations.appendRubricVersion(template.id, command.expectedRowVersion, command.changeNote, command.content);
        return rubricDetail(template.id);
      },
    },
    checkSuites: {
      async list(projectId: string): Promise<readonly CheckSuiteSummaryView[]> {
        ownedProject(projectId);
        return evaluations.listCheckSuiteTemplates(projectId).map(checkSuiteSummary);
      },
      async detail(id: string): Promise<CheckSuiteDetailView> { return checkSuiteDetail(id); },
      async create(command: CreateCheckSuiteCommand): Promise<CheckSuiteDetailView> {
        ownedProject(command.projectId);
        const created = evaluations.createCheckSuite(command.projectId, command.name, command.description, command.content);
        return checkSuiteDetail(created.template.id);
      },
      async revise(command: ReviseCheckSuiteCommand): Promise<CheckSuiteDetailView> {
        const template = ownedTemplate(evaluations.getCheckSuiteTemplate(command.checkSuiteId), "check suite");
        evaluations.appendCheckSuiteVersion(template.id, command.expectedRowVersion, command.changeNote, command.content);
        return checkSuiteDetail(template.id);
      },
    },
    datasets: {
      async list(projectId: string): Promise<readonly DatasetSummaryView[]> {
        ownedProject(projectId);
        return evaluations.listDatasetTemplates(projectId).map(datasetSummary);
      },
      async detail(id: string): Promise<DatasetDetailView> { return datasetDetail(id); },
      async create(command: CreateDatasetCommand): Promise<DatasetDetailView> {
        ownedProject(command.projectId);
        const created = evaluations.createDataset(command.projectId, command.name, command.description, command.content);
        return datasetDetail(created.template.id);
      },
      async revise(command: ReviseDatasetCommand): Promise<DatasetDetailView> {
        const template = ownedTemplate(evaluations.getDatasetTemplate(command.datasetId), "dataset");
        evaluations.appendDatasetVersion(template.id, command.expectedRowVersion, command.changeNote, command.content);
        return datasetDetail(template.id);
      },
    },
    targets: {
      async list(projectId: string): Promise<readonly EvaluationTargetView[]> {
        ownedProject(projectId);
        return evaluations.listEvaluationTargets(projectId);
      },
      async register(command: RegisterEvaluationTargetCommand): Promise<EvaluationTargetView> {
        ownedProject(command.projectId);
        return evaluations.createEvaluationTarget(command);
      },
    },
    manualReviews: {
      async append(command: AppendManualReviewCommand): Promise<ManualReviewView> {
        ownedProject(command.projectId);
        return evaluations.appendManualReview(command);
      },
      async list(targetId: string): Promise<readonly ManualReviewView[]> {
        const target = evaluations.getEvaluationTarget(targetId);
        if (target === null) throw new EvaluationNotFoundError("evaluation target not found");
        ownedProject(target.projectId);
        return evaluations.listManualReviews(targetId);
      },
    },
    deterministic: {
      async execute(command: ExecuteDeterministicCommand): Promise<DeterministicEvaluationView> {
        ownedProject(command.projectId);
        return evaluations.executeDeterministic(command);
      },
      async list(targetId: string): Promise<readonly DeterministicEvaluationView[]> {
        const target = evaluations.getEvaluationTarget(targetId);
        if (target === null) throw new EvaluationNotFoundError("evaluation target not found");
        ownedProject(target.projectId);
        return evaluations.listDeterministicReports(targetId);
      },
    },
    comparisons: {
      async list(projectId: string): Promise<readonly ComparisonSummaryView[]> {
        ownedProject(projectId);
        return evaluations.listComparisons(projectId).map(comparisonSummary);
      },
      async detail(id: string): Promise<ComparisonDetailView> { return comparisonDetail(id); },
      async create(command: CreateComparisonCommand): Promise<ComparisonDetailView> {
        ownedProject(command.projectId);
        const created = evaluations.createComparison(command);
        return comparisonDetail(created.id);
      },
    },
    comparisonSelections: {
      async append(command: SelectComparisonCommand): Promise<ComparisonDecision> {
        ownedProject(command.projectId);
        return evaluations.appendComparisonDecision(command);
      },
    },
  };
}

export type EvaluationService = ReturnType<typeof createEvaluationService>;

// Keep these imported public record types visible to structural implementations.
export type EvaluationManualReviewRecord = ManualReview;
