import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { hashBytes, newId, nowInstant, type ProjectBriefPayload } from "@pow/domain";
import type { CheckSuiteSpec, DatasetSpec, RubricSpec } from "@pow/evaluation-engine";
import { makeRunEvent, type WorkflowRunEvent, type WorkflowSpec } from "@pow/workflow-engine";
import { afterEach, describe, expect, it } from "vitest";

import { FileArtifactStore, PowRepository, RevisionConflictError } from "./index";
import { SqliteEvaluationRepository } from "./evaluations";

const roots: string[] = [];
const repositories: PowRepository[] = [];
const temporaryRoot = (): string => {
  const root = join(tmpdir(), `pow-evaluations-${newId()}`);
  mkdirSync(root, { recursive: true });
  roots.push(root);
  return root;
};
afterEach(() => {
  for (const repository of repositories.splice(0)) {
    try { repository.close(); } catch { /* The test may already have closed it for a restart. */ }
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const brief = (title: string): ProjectBriefPayload => ({
  title, subject: "Compare frozen workflow outputs", desiredOutcome: "A reproducible evaluation report",
  audience: null, deliverableType: "report", deadline: null, importance: "high",
  constraints: ["Remain offline"], sensitivity: "internal",
  successCriteria: ["Every score binds immutable evidence"], knownFacts: [], assumptions: [], unknowns: [], sourceRefs: [],
});
const rubric = (name = "Quality rubric"): RubricSpec => ({
  schemaVersion: "1.0.0", name, description: "One required quality metric.", passingScoreBps: 6_000,
  metrics: [{ id: "quality", name: "Quality", description: "The result is useful and grounded.", weightBps: 10_000, thresholdBps: 6_000, requiredToPass: true }],
});
const checkSuite = (name = "Release checks"): CheckSuiteSpec => ({
  schemaVersion: "1.0.0", name, description: "Required literal and accounting checks.",
  checks: [
    { id: "approved_phrase", name: "Approved phrase", type: "required_phrases", required: true, phrases: ["approved"], caseSensitive: false },
    { id: "cost_ceiling", name: "Cost ceiling", type: "cost_limit", required: true, maximumMicrousd: 100 },
  ],
});
const workflowSpec = (name: string): WorkflowSpec => ({
  schemaVersion: "1.0.0", name, description: "Export one deterministic evaluation artifact.",
  steps: [{
    id: "export_result", name: "Export result", type: "export_artifact", dependsOn: [],
    inputContract: { kind: "text", description: "Exact output text" },
    outputContract: { kind: "text", description: "Exact exported output" },
    promptTemplateId: null, promptVersionId: null, inputMapping: "run.input -> step.input",
    optional: false, approvalRequired: false, timeoutMs: 30_000, maxAttempts: 1, costLimitMicrousd: 0,
  }],
  maxTotalTokens: 1_000, maxTotalCostMicrousd: 100,
  policy: { networkAccess: "forbidden", writeActions: "forbidden", allowedTools: [], contextManifestIds: [] },
});
const dataset = (workflowTemplateId: string, name = "Comparison dataset"): DatasetSpec => ({
  schemaVersion: "1.0.0", name, description: "One complete paired comparison case.",
  association: { kind: "workflow", workflowTemplateId },
  cases: [{ id: "case_one", name: "Primary case", tags: ["primary"], split: "validation",
    input: { request: "Return an approved result." }, expectedConditions: ["The output contains approved."], reference: null }],
});

interface Fixture { root:string;path:string;store:FileArtifactStore;repository:PowRepository;evaluations:SqliteEvaluationRepository;workspaceId:string;projectId:string }
const fixture = (): Fixture => {
  const root = temporaryRoot(), path = join(root, "pow.sqlite3"), store = new FileArtifactStore(join(root, "artifacts"));
  const repository = new PowRepository(path), workspace = repository.createWorkspace("Primary");
  repositories.push(repository);
  const { project } = repository.createProject(workspace.id, brief("Evaluation project"));
  return { root, path, store, repository, evaluations: new SqliteEvaluationRepository(repository, store), workspaceId: workspace.id, projectId: project.id };
};
const event = (runId:string,sequence:number,type:WorkflowRunEvent["type"],previousEventHash:string|null):WorkflowRunEvent =>
  makeRunEvent({ runId, sequence, at: nowInstant(), type, payload: {}, previousEventHash });
const completedRun = (f:Fixture,workflowTemplateId:string,workflowVersionId:string,text:string) => {
  const run = f.repository.createWorkflowRun(f.projectId, workflowTemplateId, workflowVersionId, { request: text });
  const started = event(run.id, 1, "run_started", null);
  const running = f.repository.applyRunCheckpoint(run.id, 0, { status: "running", currentStepIndex: 0, tokenTotal: 0, costMicrousdTotal: 0, events: [started] });
  const bytes = Buffer.from(text, "utf8"), blob = f.store.putBytes(bytes);
  const artifact = f.repository.registerArtifact({
    id: newId(), workspaceId: f.workspaceId, projectId: f.projectId, blobHash: blob.hash, byteSize: blob.byteSize,
    mediaType: "text/plain", kind: "workflow_output", sensitivity: "internal", provenance: { runId: run.id },
    createdAt: nowInstant(), createdBy: "system",
  });
  const artifactCreated = event(run.id, 2, "artifact_created", started.eventHash), succeeded = event(run.id, 3, "run_succeeded", artifactCreated.eventHash);
  const finished = f.repository.applyRunCheckpoint(run.id, running.rowVersion, {
    status: "succeeded", currentStepIndex: null, tokenTotal: 10, costMicrousdTotal: 5, events: [artifactCreated, succeeded],
    artifacts: [{ stepId: "export_result", name: "result", artifactId: artifact.id, mediaType: artifact.mediaType, byteSize: artifact.byteSize, contentHash: artifact.blobHash }],
  });
  const runArtifact = f.repository.listRunArtifacts(run.id)[0];
  if (!runArtifact) throw new Error("fixture run artifact missing");
  return { run: finished, runArtifact };
};

describe("SQLite evaluation repository", () => {
  it("persists versioned definitions, rejects stale writes, and enforces immutable evidence across restart", () => {
    const f = fixture();
    const workflow = f.repository.createWorkflowTemplate(f.projectId, workflowSpec("Baseline"), { name: "Workflow" });
    const createdRubric = f.evaluations.createRubric(f.projectId, "Quality", "Scoring", rubric());
    const createdSuite = f.evaluations.createCheckSuite(f.projectId, "Checks", "Deterministic", checkSuite());
    const createdDataset = f.evaluations.createDataset(f.projectId, "Cases", "Validation", dataset(workflow.template.id));
    const revisedRubric = f.evaluations.appendRubricVersion(createdRubric.template.id, 0, "Clarify", rubric("Quality rubric v2"));
    const revisedSuite = f.evaluations.appendCheckSuiteVersion(createdSuite.template.id, 0, "Clarify", checkSuite("Release checks v2"));
    const revisedDataset = f.evaluations.appendDatasetVersion(createdDataset.template.id, 0, "Clarify", dataset(workflow.template.id, "Dataset v2"));
    expect(() => f.evaluations.appendRubricVersion(createdRubric.template.id, 0, "Stale", rubric())).toThrow(RevisionConflictError);
    expect(() => f.repository.sqlite.prepare("UPDATE evaluation_versions SET content_hash=? WHERE id=?").run("0".repeat(64), revisedRubric.id)).toThrow(/immutable evaluation evidence/);
    expect(() => f.repository.sqlite.prepare("DELETE FROM evaluation_versions WHERE id=?").run(revisedSuite.id)).toThrow(/immutable evaluation evidence/);
    f.repository.close();
    const reopenedRepository = new PowRepository(f.path), reopened = new SqliteEvaluationRepository(reopenedRepository, f.store);
    repositories.push(reopenedRepository);
    expect(reopened.listRubricVersions(createdRubric.template.id).map((value) => value.revision)).toEqual([1, 2]);
    expect(reopened.getRubricVersion(revisedRubric.id)?.contentHash).toBe(revisedRubric.contentHash);
    expect(reopened.getCheckSuiteVersion(revisedSuite.id)?.spec.name).toBe("Release checks v2");
    expect(reopened.getDatasetVersion(revisedDataset.id)?.spec.name).toBe("Dataset v2");
    reopenedRepository.close();
  });

  it("detects hash tampering and rejects cross-project dataset associations and targets", () => {
    const f = fixture();
    const workflow = f.repository.createWorkflowTemplate(f.projectId, workflowSpec("Baseline"), { name: "Workflow" });
    const created = f.evaluations.createRubric(f.projectId, "Quality", null, rubric());
    f.repository.sqlite.exec("DROP TRIGGER evaluation_versions_no_update");
    f.repository.sqlite.prepare("UPDATE evaluation_versions SET content_hash=? WHERE id=?").run("0".repeat(64), created.version.id);
    expect(() => f.evaluations.getRubricVersion(created.version.id)).toThrow();
    const second = f.repository.createProject(f.workspaceId, brief("Second project")).project;
    expect(() => f.evaluations.createDataset(second.id, "Foreign", null, dataset(workflow.template.id, "Foreign association"))).toThrow(/project|association|boundary/i);
  });

  it("binds exact artifacts, scores offline, compares complete pairs, and records a non-promoting selection", () => {
    const f = fixture();
    const baselineWorkflow = f.repository.createWorkflowTemplate(f.projectId, workflowSpec("Baseline"), { name: "Workflow" });
    const candidateVersion = f.repository.appendWorkflowVersion(baselineWorkflow.template.id, workflowSpec("Candidate"), 0, { changeNote: "Candidate wording" });
    const rubricRecord = f.evaluations.createRubric(f.projectId, "Quality", null, rubric());
    const suiteRecord = f.evaluations.createCheckSuite(f.projectId, "Checks", null, checkSuite());
    const datasetRecord = f.evaluations.createDataset(f.projectId, "Cases", null, dataset(baselineWorkflow.template.id));
    const baselineRun = completedRun(f, baselineWorkflow.template.id, baselineWorkflow.version.id, "approved baseline result");
    const candidateRun = completedRun(f, baselineWorkflow.template.id, candidateVersion.id, "approved candidate result");
    const baseline = f.evaluations.createEvaluationTarget({ projectId:f.projectId,datasetVersionId:datasetRecord.version.id,caseId:"case_one",label:"Baseline",source:{kind:"workflow",runId:baselineRun.run.id,runArtifactId:baselineRun.runArtifact.id} });
    const candidate = f.evaluations.createEvaluationTarget({ projectId:f.projectId,datasetVersionId:datasetRecord.version.id,caseId:"case_one",label:"Candidate",source:{kind:"workflow",runId:candidateRun.run.id,runArtifactId:candidateRun.runArtifact.id} });
    expect(baseline.outputContentHash).toBe(hashBytes(Buffer.from("approved baseline result", "utf8")));
    expect(candidate.subject.kind).toBe("workflow_version");
    expect(candidate.subject.kind === "workflow_version" && candidate.subject.versionId).toBe(candidateVersion.id);
    const addReview = (targetId:string,scoreBps:number) => f.evaluations.appendManualReview({
      projectId:f.projectId,targetId,rubricVersionId:rubricRecord.version.id,rating:4,passed:true,notes:null,
      evidence:"The exact output was reviewed.",scores:[{metricId:"quality",scoreBps,evidence:"The bound output meets the metric."}],
    });
    expect(addReview(baseline.id, 7_000).scorecard.aggregateScoreBps).toBe(7_000);
    addReview(candidate.id, 8_000);
    const execute = (targetId:string,caseId="case_one") => f.evaluations.executeDeterministic({
      projectId:f.projectId,targetId,rubricVersionId:rubricRecord.version.id,datasetVersionId:datasetRecord.version.id,caseId,checkSuiteVersionId:suiteRecord.version.id,
    });
    expect(() => execute(baseline.id, "wrong_case")).toThrow(/binding/);
    expect(execute(baseline.id).report.passed).toBe(true);
    execute(candidate.id);
    const comparison = f.evaluations.createComparison({
      projectId:f.projectId,name:"Baseline versus candidate",rubricVersionId:rubricRecord.version.id,
      datasetVersionId:datasetRecord.version.id,checkSuiteVersionId:suiteRecord.version.id,
      pairs:[{caseId:"case_one",baselineTargetId:baseline.id,candidateTargetId:candidate.id}],
    });
    expect(comparison.report).toMatchObject({ completeCoverage:true, delta:{averageScoreBps:1_000} });
    const decision = f.evaluations.appendComparisonDecision({
      projectId:f.projectId,comparisonId:comparison.id,selection:"candidate",notes:"Human preference only",
      evidence:"The candidate improved the frozen rubric score.",
    });
    expect(decision.authority).toBe("evaluation_selection_only");
    expect(f.evaluations.listComparisonDecisions(comparison.id)).toEqual([decision]);
    f.repository.close();
  });

  it("records failed workflow outcomes as non-evaluable and refuses scoring", () => {
    const f = fixture();
    const workflow = f.repository.createWorkflowTemplate(f.projectId, workflowSpec("Failure"), { name: "Workflow" });
    const rubricRecord = f.evaluations.createRubric(f.projectId, "Quality", null, rubric());
    const suiteRecord = f.evaluations.createCheckSuite(f.projectId, "Checks", null, checkSuite());
    const datasetRecord = f.evaluations.createDataset(f.projectId, "Cases", null, dataset(workflow.template.id));
    const run = f.repository.createWorkflowRun(f.projectId, workflow.template.id, workflow.version.id, { request: "fail" });
    const started = event(run.id, 1, "run_started", null);
    const running = f.repository.applyRunCheckpoint(run.id, 0, { status:"running",currentStepIndex:0,tokenTotal:0,costMicrousdTotal:0,events:[started] });
    const failed = event(run.id, 2, "run_failed", started.eventHash);
    f.repository.applyRunCheckpoint(run.id, running.rowVersion, { status:"failed",currentStepIndex:0,tokenTotal:0,costMicrousdTotal:0,events:[failed] });
    const target = f.evaluations.createEvaluationTarget({ projectId:f.projectId,datasetVersionId:datasetRecord.version.id,caseId:"case_one",label:"Failed output",source:{kind:"workflow",runId:run.id} });
    expect(target).toMatchObject({ status:"not_evaluable",outputArtifactId:null,outputContentHash:null });
    expect(() => f.evaluations.appendManualReview({
      projectId:f.projectId,targetId:target.id,rubricVersionId:rubricRecord.version.id,rating:1,passed:false,notes:null,
      evidence:"No releasable output exists.",scores:[{metricId:"quality",scoreBps:0,evidence:"No output."}],
    })).toThrow(/binding/);
    expect(() => f.evaluations.executeDeterministic({
      projectId:f.projectId,targetId:target.id,rubricVersionId:rubricRecord.version.id,datasetVersionId:datasetRecord.version.id,
      caseId:"case_one",checkSuiteVersionId:suiteRecord.version.id,
    })).toThrow(/binding/);
    f.repository.close();
  });
});
