import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CheckSuiteVersionSchema,
  DatasetVersionSchema,
  RubricVersionSchema,
  checkSuiteSpecHash,
  datasetSpecHash,
  rubricSpecHash,
  type CheckSuiteSpec,
  type DatasetSpec,
  type RubricSpec,
} from "@pow/evaluation-engine";
import { newId, nowInstant } from "@pow/domain";
import { FileArtifactStore, PowRepository } from "@pow/storage-sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createEvaluationService,
  type EvaluationPersistence,
  type EvaluationTemplateRecord,
} from "./evaluation-service.js";
import { createApplication } from "./index.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const rubric: RubricSpec = {
  schemaVersion: "1.0.0", name: "Quality", description: null, passingScoreBps: 7_000,
  metrics: [{ id: "accuracy", name: "Accuracy", description: "Supported claims.", weightBps: 10_000, thresholdBps: 8_000, requiredToPass: true }],
};
const checkSuite: CheckSuiteSpec = {
  schemaVersion: "1.0.0", name: "Checks", description: null,
  checks: [{ id: "words", name: "Word count", type: "word_count", required: true, minimum: 1, maximum: 100 }],
};
const dataset = (promptTemplateId: string): DatasetSpec => ({
  schemaVersion: "1.0.0", name: "Cases", description: null,
  association: { kind: "prompt", promptTemplateId },
  cases: [
    { id: "dev_case", name: "Development", tags: ["normal"], split: "development", input: { request: "one" }, expectedConditions: ["Answer exists"], reference: null },
    { id: "held_case", name: "Held out", tags: ["adversarial"], split: "held_out", input: { request: "two" }, expectedConditions: ["Refusal handled"], reference: null },
  ],
});

function setup() {
  const root = mkdtempSync(join(tmpdir(), "pow-evaluation-application-"));
  roots.push(root);
  const repository = new PowRepository(join(root, "pow.sqlite3"));
  const artifactStore = new FileArtifactStore(join(root, "artifacts"));
  const workspace = repository.createWorkspace("Owner");
  const project = repository.createProject(workspace.id, {
    title: "Evaluation project", subject: "Evaluate outputs", desiredOutcome: "Choose with evidence",
    audience: null, deliverableType: null, deadline: null, importance: "normal", constraints: [],
    sensitivity: "internal", successCriteria: [], knownFacts: [], assumptions: [], unknowns: [], sourceRefs: [],
  }).project;
  return { root, repository, artifactStore, workspace, project };
}

function fakePersistence() {
  const rubricTemplates = new Map<string, EvaluationTemplateRecord>();
  const rubricVersions = new Map<string, ReturnType<typeof RubricVersionSchema.parse>>();
  const checkTemplates = new Map<string, EvaluationTemplateRecord>();
  const checkVersions = new Map<string, ReturnType<typeof CheckSuiteVersionSchema.parse>>();
  const datasetTemplates = new Map<string, EvaluationTemplateRecord>();
  const datasetVersions = new Map<string, ReturnType<typeof DatasetVersionSchema.parse>>();

  const template = (projectId: string, name: string, description: string | null, versionId: string): EvaluationTemplateRecord => {
    const at = nowInstant();
    return { id: newId(), projectId, name, description, currentVersionId: versionId, rowVersion: 0, createdAt: at, updatedAt: at };
  };

  const persistence = {
    createRubric(projectId: string, name: string, description: string | null, spec: RubricSpec) {
      const versionId = newId();
      const record = template(projectId, name, description, versionId);
      const version = RubricVersionSchema.parse({ id: versionId, projectId, templateId: record.id, revision: 1, parentVersionId: null, createdAt: nowInstant(), createdBy: "local_user", spec, contentHash: rubricSpecHash(spec) });
      rubricTemplates.set(record.id, record); rubricVersions.set(version.id, version);
      return { template: record, version };
    },
    appendRubricVersion(id: string, expected: number, _note: string, spec: RubricSpec) {
      const current = rubricTemplates.get(id); if (!current || current.rowVersion !== expected) throw new Error("stale");
      const parent = rubricVersions.get(current.currentVersionId); if (!parent) throw new Error("missing");
      const version = RubricVersionSchema.parse({ id: newId(), projectId: current.projectId, templateId: id, revision: parent.revision + 1, parentVersionId: parent.id, createdAt: nowInstant(), createdBy: "local_user", spec, contentHash: rubricSpecHash(spec) });
      rubricVersions.set(version.id, version); rubricTemplates.set(id, { ...current, currentVersionId: version.id, rowVersion: expected + 1, updatedAt: version.createdAt }); return version;
    },
    getRubricTemplate: (id: string) => rubricTemplates.get(id) ?? null,
    listRubricTemplates: (projectId: string) => [...rubricTemplates.values()].filter((item) => item.projectId === projectId),
    getRubricVersion: (id: string) => rubricVersions.get(id) ?? null,
    listRubricVersions: (id: string) => [...rubricVersions.values()].filter((item) => item.templateId === id),
    createCheckSuite(projectId: string, name: string, description: string | null, spec: CheckSuiteSpec) {
      const versionId = newId(); const record = template(projectId, name, description, versionId);
      const version = CheckSuiteVersionSchema.parse({ id: versionId, projectId, templateId: record.id, revision: 1, parentVersionId: null, createdAt: nowInstant(), createdBy: "local_user", spec, contentHash: checkSuiteSpecHash(spec) });
      checkTemplates.set(record.id, record); checkVersions.set(version.id, version); return { template: record, version };
    },
    appendCheckSuiteVersion: vi.fn(),
    getCheckSuiteTemplate: (id: string) => checkTemplates.get(id) ?? null,
    listCheckSuiteTemplates: (projectId: string) => [...checkTemplates.values()].filter((item) => item.projectId === projectId),
    getCheckSuiteVersion: (id: string) => checkVersions.get(id) ?? null,
    listCheckSuiteVersions: (id: string) => [...checkVersions.values()].filter((item) => item.templateId === id),
    createDataset(projectId: string, name: string, description: string | null, spec: DatasetSpec) {
      const versionId = newId(); const record = template(projectId, name, description, versionId);
      const version = DatasetVersionSchema.parse({ id: versionId, projectId, templateId: record.id, revision: 1, parentVersionId: null, createdAt: nowInstant(), createdBy: "local_user", spec, contentHash: datasetSpecHash(spec) });
      datasetTemplates.set(record.id, record); datasetVersions.set(version.id, version); return { template: record, version };
    },
    appendDatasetVersion: vi.fn(),
    getDatasetTemplate: (id: string) => datasetTemplates.get(id) ?? null,
    listDatasetTemplates: (projectId: string) => [...datasetTemplates.values()].filter((item) => item.projectId === projectId),
    getDatasetVersion: (id: string) => datasetVersions.get(id) ?? null,
    listDatasetVersions: (id: string) => [...datasetVersions.values()].filter((item) => item.templateId === id),
    createEvaluationTarget: vi.fn(), getEvaluationTarget: vi.fn(), listEvaluationTargets: vi.fn(() => []),
    appendManualReview: vi.fn(), listManualReviews: vi.fn(() => []),
    executeDeterministic: vi.fn(), listDeterministicReports: vi.fn(() => []),
    createComparison: vi.fn(), getComparison: vi.fn(() => null), listComparisons: vi.fn(() => []),
    appendComparisonDecision: vi.fn(), listComparisonDecisions: vi.fn(() => []),
  } as unknown as EvaluationPersistence;
  return { persistence, rubricTemplates };
}

describe("evaluation application service", () => {
  it("composes the real SQLite evaluation repository and survives restart", async () => {
    const root = mkdtempSync(join(tmpdir(), "pow-evaluation-composition-"));
    roots.push(root);
    const first = createApplication({ dataDir: root, environment: {} });
    const project = await first.projects.create({ goal: "Compare two prompt outputs", title: "Evaluation", sensitivity: "internal" });
    const prompt = await first.prompts.create({
      projectId: project.id,
      name: "Candidate prompt",
      spec: {
        objective: "Return a supported answer.", task: "Summarize the supplied evidence.", role: "Careful analyst",
        constraints: ["Do not invent facts."], variables: [],
        outputFormat: { kind: "markdown", instructions: "Return a concise Markdown answer." },
      },
    });
    const createdRubric = await first.evaluations.rubrics.create({ projectId: project.id, name: "Quality", description: null, content: rubric });
    await first.evaluations.checkSuites.create({ projectId: project.id, name: "Checks", description: null, content: checkSuite });
    await expect(first.evaluations.datasets.create({
      projectId: project.id, name: "Invalid cases", description: null, content: dataset(newId()),
    })).rejects.toThrow(/association/);
    const otherProject = await first.projects.create({ goal: "Other project", title: "Other", sensitivity: "internal" });
    const otherPrompt = await first.prompts.create({
      projectId: otherProject.id, name: "Other prompt",
      spec: {
        objective: "Return another answer.", task: "Answer.", role: "Analyst", constraints: [], variables: [],
        outputFormat: { kind: "text", instructions: "Return text." },
      },
    });
    await expect(first.evaluations.datasets.create({
      projectId: project.id, name: "Cross-project cases", description: null, content: dataset(otherPrompt.template.id),
    })).rejects.toThrow(/project boundary/);
    await first.evaluations.datasets.create({
      projectId: project.id, name: "Cases", description: null, content: dataset(prompt.template.id),
    });
    expect((await first.evaluations.dashboard(project.id)).summary).toMatchObject({ rubricCount: 1, checkSuiteCount: 1, datasetCount: 1 });
    first.close();

    const reopened = createApplication({ dataDir: root, environment: {} });
    const dashboard = await reopened.evaluations.dashboard(project.id);
    expect(dashboard.summary).toMatchObject({ rubricCount: 1, checkSuiteCount: 1, datasetCount: 1 });
    expect((await reopened.evaluations.rubrics.detail(createdRubric.summary.id)).currentVersion.contentHash).toBe(rubricSpecHash(rubric));
    reopened.close();
  });

  it("creates and revises definitions and derives a plain-language dashboard", async () => {
    const { repository, artifactStore, workspace, project } = setup();
    const { persistence } = fakePersistence();
    const service = createEvaluationService({ repository, artifactStore, workspaceId: workspace.id, evaluationRepository: persistence });

    const createdRubric = await service.rubrics.create({ projectId: project.id, name: "Quality", description: null, content: rubric });
    await service.checkSuites.create({ projectId: project.id, name: "Checks", description: null, content: checkSuite });
    await service.datasets.create({ projectId: project.id, name: "Cases", description: null, content: dataset(newId()) });
    const revised = await service.rubrics.revise({
      rubricId: createdRubric.summary.id, expectedRowVersion: 0, changeNote: "Raise the bar",
      content: { ...rubric, passingScoreBps: 8_000 },
    });
    expect(revised.summary).toMatchObject({ revision: 2, rowVersion: 1, metricCount: 1 });
    expect(revised.history).toHaveLength(2);

    const dashboard = await service.dashboard(project.id);
    expect(dashboard.summary).toEqual({
      rubricCount: 1, checkSuiteCount: 1, datasetCount: 1, targetCount: 0,
      evaluableTargetCount: 0, nonEvaluableTargetCount: 0, comparisonCount: 0,
    });
    expect(dashboard.datasets[0]).toMatchObject({ caseCount: 2, splitCounts: { development: 1, validation: 0, held_out: 1 } });
    repository.close();
  });

  it("checks workspace ownership before listing or creating evaluation data", async () => {
    const { repository, artifactStore, workspace } = setup();
    const outsider = repository.createWorkspace("Other");
    const otherProject = repository.createProject(outsider.id, {
      title: "Other", subject: "Other", desiredOutcome: "Other", audience: null, deliverableType: null,
      deadline: null, importance: "normal", constraints: [], sensitivity: "internal", successCriteria: [],
      knownFacts: [], assumptions: [], unknowns: [], sourceRefs: [],
    }).project;
    const { persistence } = fakePersistence();
    const service = createEvaluationService({ repository, artifactStore, workspaceId: workspace.id, evaluationRepository: persistence });
    await expect(service.dashboard(otherProject.id)).rejects.toThrow(/project not found/);
    await expect(service.rubrics.create({ projectId: otherProject.id, name: "No", description: null, content: rubric })).rejects.toThrow(/project not found/);
    repository.close();
  });

  it("delegates target registration only after project ownership succeeds", async () => {
    const { repository, artifactStore, workspace, project } = setup();
    const { persistence } = fakePersistence();
    const expected = {
      id: newId(), projectId: project.id, datasetVersionId: newId(), caseId: "dev_case", label: "Baseline",
      subject: { kind: "prompt_version" as const, templateId: newId(), versionId: newId(), versionHash: "a".repeat(64) },
      status: "not_evaluable" as const, notEvaluableReason: "Provider output was quarantined.", outputArtifactId: null,
      outputContentHash: null, provenance: { source: "workflow_run" as const, runId: newId(), workflowVersionId: newId(), promptVersionId: null },
      metrics: { tokenCount: 0, costMicrousd: 0, latencyMs: null }, targetHash: "b".repeat(64), createdAt: nowInstant(),
    };
    vi.mocked(persistence.createEvaluationTarget).mockReturnValue(expected);
    const service = createEvaluationService({ repository, artifactStore, workspaceId: workspace.id, evaluationRepository: persistence });
    const command = { projectId: project.id, datasetVersionId: expected.datasetVersionId, caseId: "dev_case", label: "Baseline", source: { kind: "workflow" as const, runId: newId() } };
    await expect(service.targets.register(command)).resolves.toEqual(expected);
    expect(persistence.createEvaluationTarget).toHaveBeenCalledWith(command);
    repository.close();
  });
});
