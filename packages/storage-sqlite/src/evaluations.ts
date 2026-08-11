import { canonicalJson, contentHash, newId, nowInstant } from "@pow/domain";
import {
  CheckSuiteReportSchema, CheckSuiteSpecSchema, CheckSuiteVersionSchema, ComparisonDecisionSchema, ComparisonReportSchema, DatasetSpecSchema,
  DatasetVersionSchema, EvaluationTargetSchema, ManualReviewSchema, RubricSpecSchema,
  RubricScorecardSchema, RubricVersionSchema, checkSuiteSpecHash, compareEvaluationSides, comparisonDecisionHash,
  comparisonReportHash, datasetSpecHash, evaluateCheckSuite, evaluationTargetHash,
  manualReviewHash, rubricSpecHash, scoreRubric,
  type CheckSuiteReport, type CheckSuiteSpec, type CheckSuiteVersion, type ComparisonDecision, type ComparisonObservation,
  type ComparisonReport, type DatasetSpec, type DatasetVersion, type EvaluationTarget,
  type ManualMetricScore, type ManualReview, type RubricScorecard, type RubricSpec, type RubricVersion,
} from "@pow/evaluation-engine";
import { workflowSpecHash } from "@pow/workflow-engine";

import { ArtifactIntegrityError, FileArtifactStore, NotFoundError, PersistenceError, PowRepository, RevisionConflictError } from "./index";

type Kind = "rubric" | "check_suite" | "dataset";
export interface EvaluationTemplateRecord { id:string; projectId:string; name:string; description:string|null; currentVersionId:string; rowVersion:number; createdAt:string; updatedAt:string }
export interface StoredComparisonRecord { id:string; projectId:string; name:string; report:ComparisonReport; reportHash:string; createdAt:string }
/**
 * "optimizer_candidate" is a third subject kind (M7): a proposal's proposedSpec never becomes a
 * real prompt_versions row (candidate isolation is structural — see ARCHITECTURE.md), so it has no
 * versionId/versionHash to report. Identity here is the base template plus the exact candidate
 * content hash. registerOfflineExperimentTarget is the only path that ever constructs this kind —
 * createEvaluationTarget's own Source union deliberately does not include it, so the general
 * /api/v1/evaluations target-registration action can never mint one.
 */
export type EvaluationTargetSubject =
  | {kind:"prompt_version";templateId:string;versionId:string;versionHash:string}
  | {kind:"workflow_version";templateId:string;versionId:string;versionHash:string}
  | {kind:"optimizer_candidate";templateId:string;basePromptVersionId:string;candidateSpecHash:string};
export interface StoredEvaluationTarget extends EvaluationTarget { datasetVersionId:string; caseId:string; label:string; subject:EvaluationTargetSubject; targetHash:string }
export interface StoredManualReview { review:ManualReview; rubricVersionId:string; scorecard:RubricScorecard; reviewHash:string }
export interface StoredDeterministicReport { id:string;projectId:string;targetId:string;rubricVersionId:string;datasetVersionId:string;caseId:string;checkSuiteVersionId:string;report:CheckSuiteReport;reportHash:string;createdAt:string }
type Source = {kind:"workflow";runId:string;runArtifactId?:string|null}|{kind:"provider_dispatch";planId:string};
export interface RegisterTargetInput { projectId:string;datasetVersionId:string;caseId:string;label:string;source:Source }
export interface RegisterOfflineExperimentTargetInput {
  projectId:string; datasetVersionId:string; caseId:string; label:string;
  experimentId:string; proposalDiffHash:string; basePromptVersionId:string; candidateSpecHash:string;
  artifactId:string; tokenCount:number|null; costMicrousd:number|null;
}
export interface ManualInput { projectId:string;targetId:string;rubricVersionId:string;rating:number;passed:boolean;notes:string|null;evidence:string;scores:readonly ManualMetricScore[];supersedesReviewId?:string|null }
export interface DeterministicInput { projectId:string;targetId:string;rubricVersionId:string;datasetVersionId:string;caseId:string;checkSuiteVersionId:string }
export interface ComparisonInput { projectId:string;name:string;rubricVersionId:string;datasetVersionId:string;checkSuiteVersionId:string;pairs:readonly {caseId:string;baselineTargetId:string;candidateTargetId:string}[] }
export interface SelectionInput { projectId:string;comparisonId:string;selection:"baseline"|"candidate"|"tie"|"neither";notes:string|null;evidence:string;supersedesSelectionId?:string|null }

const MIGRATION_ID="0004_m5_evaluations";
const SQL=`
CREATE TABLE IF NOT EXISTS evaluation_templates(id TEXT PRIMARY KEY,kind TEXT NOT NULL CHECK(kind IN ('rubric','check_suite','dataset')),project_id TEXT NOT NULL REFERENCES projects(id),name TEXT NOT NULL,description TEXT,current_version_id TEXT NOT NULL,row_version INTEGER NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS evaluation_versions(id TEXT PRIMARY KEY,kind TEXT NOT NULL,template_id TEXT NOT NULL REFERENCES evaluation_templates(id),project_id TEXT NOT NULL REFERENCES projects(id),revision INTEGER NOT NULL,parent_version_id TEXT,spec_json TEXT NOT NULL,content_hash TEXT NOT NULL,created_at TEXT NOT NULL,UNIQUE(template_id,revision));
CREATE TABLE IF NOT EXISTS evaluation_targets(id TEXT PRIMARY KEY,project_id TEXT NOT NULL REFERENCES projects(id),dataset_version_id TEXT NOT NULL,case_id TEXT NOT NULL,label TEXT NOT NULL,target_json TEXT NOT NULL,target_hash TEXT NOT NULL,created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS evaluation_manual_reviews(id TEXT PRIMARY KEY,project_id TEXT NOT NULL REFERENCES projects(id),target_id TEXT NOT NULL REFERENCES evaluation_targets(id),rubric_version_id TEXT NOT NULL,review_json TEXT NOT NULL,scorecard_json TEXT NOT NULL,review_hash TEXT NOT NULL,created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS evaluation_deterministic_results(id TEXT PRIMARY KEY,project_id TEXT NOT NULL REFERENCES projects(id),target_id TEXT NOT NULL REFERENCES evaluation_targets(id),rubric_version_id TEXT NOT NULL,dataset_version_id TEXT NOT NULL,case_id TEXT NOT NULL,check_suite_version_id TEXT NOT NULL,report_json TEXT NOT NULL,report_hash TEXT NOT NULL,created_at TEXT NOT NULL,UNIQUE(target_id,rubric_version_id,dataset_version_id,case_id,check_suite_version_id));
CREATE TABLE IF NOT EXISTS evaluation_comparisons(id TEXT PRIMARY KEY,project_id TEXT NOT NULL REFERENCES projects(id),name TEXT NOT NULL,report_json TEXT NOT NULL,report_hash TEXT NOT NULL,created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS evaluation_comparison_decisions(id TEXT PRIMARY KEY,project_id TEXT NOT NULL REFERENCES projects(id),comparison_id TEXT NOT NULL REFERENCES evaluation_comparisons(id),decision_json TEXT NOT NULL,decision_hash TEXT NOT NULL,created_at TEXT NOT NULL);
`;
const IMMUTABLE=["evaluation_versions","evaluation_targets","evaluation_manual_reviews","evaluation_deterministic_results","evaluation_comparisons","evaluation_comparison_decisions"];
const parse=<T>(value:string):T=>JSON.parse(value) as T;
const safeName=(value:string,label:string,max=200):string=>{const v=value.trim();if(!v||v.length>max)throw new PersistenceError(`${label} is invalid`);return v};

export class SqliteEvaluationRepository {
  constructor(readonly repository:PowRepository,readonly artifactStore:FileArtifactStore){
    const migrationHash=contentHash({id:MIGRATION_ID,sql:SQL});
    const row=repository.sqlite.prepare("SELECT sha256 FROM pow_schema_migrations WHERE id=?").get(MIGRATION_ID) as {sha256:string}|undefined;
    if(row&&row.sha256!==migrationHash)throw new PersistenceError("applied evaluation migration changed");
    if(!row){repository.sqlite.exec("BEGIN IMMEDIATE");try{repository.sqlite.exec(SQL);for(const table of IMMUTABLE){repository.sqlite.exec(`CREATE TRIGGER IF NOT EXISTS ${table}_no_update BEFORE UPDATE ON ${table} BEGIN SELECT RAISE(ABORT,'immutable evaluation evidence'); END;CREATE TRIGGER IF NOT EXISTS ${table}_no_delete BEFORE DELETE ON ${table} BEGIN SELECT RAISE(ABORT,'immutable evaluation evidence'); END;`)}repository.sqlite.prepare("INSERT INTO pow_schema_migrations(id,sha256,applied_at,app_version) VALUES(?,?,?,?)").run(MIGRATION_ID,migrationHash,nowInstant(),"0.5.0-m5");repository.sqlite.exec("COMMIT")}catch(e){repository.sqlite.exec("ROLLBACK");throw e}}
  }
  private project(id:string){const p=this.repository.getProject(id);if(!p)throw new NotFoundError("project not found");return p}
  private template(row:Record<string,unknown>|undefined):EvaluationTemplateRecord|null{return row?{id:String(row.id),projectId:String(row.projectId),name:String(row.name),description:row.description as string|null,currentVersionId:String(row.currentVersionId),rowVersion:Number(row.rowVersion),createdAt:String(row.createdAt),updatedAt:String(row.updatedAt)}:null}
  private getTemplate(kind:Kind,id:string){return this.template(this.repository.sqlite.prepare("SELECT id,project_id projectId,name,description,current_version_id currentVersionId,row_version rowVersion,created_at createdAt,updated_at updatedAt FROM evaluation_templates WHERE kind=? AND id=?").get(kind,id) as Record<string,unknown>|undefined)}
  private listTemplates(kind:Kind,projectId:string){this.project(projectId);return (this.repository.sqlite.prepare("SELECT id,project_id projectId,name,description,current_version_id currentVersionId,row_version rowVersion,created_at createdAt,updated_at updatedAt FROM evaluation_templates WHERE kind=? AND project_id=? ORDER BY created_at,id").all(kind,projectId) as Record<string,unknown>[]).map(r=>this.template(r) as EvaluationTemplateRecord)}
  private createTemplate<T>(kind:Kind,projectId:string,name:string,description:string|null,spec:T,hash:(v:unknown)=>string){this.project(projectId);const id=newId(),versionId=newId(),at=nowInstant(),h=hash(spec);this.repository.sqlite.transaction(()=>{this.repository.sqlite.prepare("INSERT INTO evaluation_templates VALUES(?,?,?,?,?,?,?,?,?)").run(id,kind,projectId,safeName(name,"name"),description,versionId,0,at,at);this.repository.sqlite.prepare("INSERT INTO evaluation_versions VALUES(?,?,?,?,?,?,?,?,?)").run(versionId,kind,id,projectId,1,null,canonicalJson(spec),h,at)})();return{template:this.getTemplate(kind,id) as EvaluationTemplateRecord,versionId}}
  private appendVersion<T>(kind:Kind,id:string,expected:number,spec:T,hash:(v:unknown)=>string){const t=this.getTemplate(kind,id);if(!t)throw new NotFoundError("evaluation template not found");if(t.rowVersion!==expected)throw new RevisionConflictError("evaluation revision is stale");const versionId=newId(),at=nowInstant(),revision=expected+2;this.repository.sqlite.transaction(()=>{this.repository.sqlite.prepare("INSERT INTO evaluation_versions VALUES(?,?,?,?,?,?,?,?,?)").run(versionId,kind,id,t.projectId,revision,t.currentVersionId,canonicalJson(spec),hash(spec),at);const result=this.repository.sqlite.prepare("UPDATE evaluation_templates SET current_version_id=?,row_version=row_version+1,updated_at=? WHERE id=? AND row_version=?").run(versionId,at,id,expected);if(result.changes!==1)throw new RevisionConflictError("evaluation changed before save")})();return versionId}
  private versionRow(kind:Kind,id:string){return this.repository.sqlite.prepare("SELECT id,template_id templateId,project_id projectId,revision,parent_version_id parentVersionId,spec_json specJson,content_hash contentHash,created_at createdAt FROM evaluation_versions WHERE kind=? AND id=?").get(kind,id) as (Record<string,unknown>&{specJson:string})|undefined}
  private listVersionRows(kind:Kind,templateId:string){return this.repository.sqlite.prepare("SELECT id,template_id templateId,project_id projectId,revision,parent_version_id parentVersionId,spec_json specJson,content_hash contentHash,created_at createdAt FROM evaluation_versions WHERE kind=? AND template_id=? ORDER BY revision").all(kind,templateId) as (Record<string,unknown>&{specJson:string})[]}
  private rubric(row:(Record<string,unknown>&{specJson:string})|undefined): RubricVersion | null {
    if (!row) return null;
    const { specJson, ...record } = row;
    return RubricVersionSchema.parse({ ...record, spec:parse(specJson), createdBy:"local_user" });
  }
  private suite(row:(Record<string,unknown>&{specJson:string})|undefined): CheckSuiteVersion | null {
    if (!row) return null;
    const { specJson, ...record } = row;
    return CheckSuiteVersionSchema.parse({ ...record, spec:parse(specJson), createdBy:"local_user" });
  }
  private dataset(row:(Record<string,unknown>&{specJson:string})|undefined): DatasetVersion | null {
    if (!row) return null;
    const { specJson, ...record } = row;
    return DatasetVersionSchema.parse({ ...record, spec:parse(specJson), createdBy:"local_user" });
  }
  private assertDatasetAssociation(projectId: string, spec: DatasetSpec): void {
    if (spec.association.kind === "prompt") {
      const template = this.repository.getPromptTemplate(spec.association.promptTemplateId);
      if (!template || template.projectId !== projectId) throw new PersistenceError("dataset prompt association crosses the project boundary");
      return;
    }
    const template = this.repository.getWorkflowTemplate(spec.association.workflowTemplateId);
    if (!template || template.projectId !== projectId) throw new PersistenceError("dataset workflow association crosses the project boundary");
  }
  createRubric(projectId:string,name:string,description:string|null,specInput:RubricSpec){const spec=RubricSpecSchema.parse(specInput),r=this.createTemplate("rubric",projectId,name,description,spec,rubricSpecHash);return{template:r.template,version:this.getRubricVersion(r.versionId) as RubricVersion}}
  appendRubricVersion(id:string,e:number,_n:string,s:RubricSpec){return this.getRubricVersion(this.appendVersion("rubric",id,e,RubricSpecSchema.parse(s),rubricSpecHash)) as RubricVersion} getRubricTemplate(id:string){return this.getTemplate("rubric",id)} listRubricTemplates(p:string){return this.listTemplates("rubric",p)} getRubricVersion(id:string){return this.rubric(this.versionRow("rubric",id))} listRubricVersions(id:string){return this.listVersionRows("rubric",id).map(r=>this.rubric(r) as RubricVersion)}
  createCheckSuite(projectId:string,name:string,description:string|null,specInput:CheckSuiteSpec){const spec=CheckSuiteSpecSchema.parse(specInput),r=this.createTemplate("check_suite",projectId,name,description,spec,checkSuiteSpecHash);return{template:r.template,version:this.getCheckSuiteVersion(r.versionId) as CheckSuiteVersion}}
  appendCheckSuiteVersion(id:string,e:number,_n:string,s:CheckSuiteSpec){return this.getCheckSuiteVersion(this.appendVersion("check_suite",id,e,CheckSuiteSpecSchema.parse(s),checkSuiteSpecHash)) as CheckSuiteVersion} getCheckSuiteTemplate(id:string){return this.getTemplate("check_suite",id)} listCheckSuiteTemplates(p:string){return this.listTemplates("check_suite",p)} getCheckSuiteVersion(id:string){return this.suite(this.versionRow("check_suite",id))} listCheckSuiteVersions(id:string){return this.listVersionRows("check_suite",id).map(r=>this.suite(r) as CheckSuiteVersion)}
  createDataset(projectId:string,name:string,description:string|null,specInput:DatasetSpec){
    const spec=DatasetSpecSchema.parse(specInput);
    this.assertDatasetAssociation(projectId, spec);
    const r=this.createTemplate("dataset",projectId,name,description,spec,datasetSpecHash);
    return{template:r.template,version:this.getDatasetVersion(r.versionId) as DatasetVersion};
  }
  appendDatasetVersion(id:string,e:number,_n:string,s:DatasetSpec){
    const template = this.getDatasetTemplate(id);
    if (!template) throw new NotFoundError("dataset not found");
    const spec = DatasetSpecSchema.parse(s);
    this.assertDatasetAssociation(template.projectId, spec);
    return this.getDatasetVersion(this.appendVersion("dataset",id,e,spec,datasetSpecHash)) as DatasetVersion;
  }
  getDatasetTemplate(id:string){return this.getTemplate("dataset",id)} listDatasetTemplates(p:string){return this.listTemplates("dataset",p)} getDatasetVersion(id:string){return this.dataset(this.versionRow("dataset",id))} listDatasetVersions(id:string){return this.listVersionRows("dataset",id).map(r=>this.dataset(r) as DatasetVersion)}
  createEvaluationTarget(command: RegisterTargetInput): StoredEvaluationTarget {
    this.project(command.projectId);
    const dataset = this.getDatasetVersion(command.datasetVersionId);
    if (!dataset || dataset.projectId !== command.projectId || !dataset.spec.cases.some((item) => item.id === command.caseId)) {
      throw new PersistenceError("dataset case binding is invalid");
    }
    let target: EvaluationTarget;
    let subject: StoredEvaluationTarget["subject"];
    if (command.source.kind === "workflow") {
      const source = command.source;
      const run = this.repository.getWorkflowRun(source.runId);
      if (!run || run.projectId !== command.projectId) throw new NotFoundError("workflow run not found");
      const version = this.repository.getWorkflowVersion(run.workflowVersionId);
      const workflowTemplate = version ? this.repository.getWorkflowTemplate(version.templateId) : null;
      if (!version || workflowTemplate?.projectId !== command.projectId) throw new PersistenceError("workflow target crosses project boundary");
      const artifacts = this.repository.listRunArtifacts(run.id);
      const requestedArtifactId = source.runArtifactId ?? null;
      const ref = requestedArtifactId
        ? artifacts.find((item) => item.id === requestedArtifactId || item.artifactId === requestedArtifactId)
        : artifacts.at(-1);
      const artifact = ref ? this.repository.getArtifact(ref.artifactId) : null;
      const evaluable = run.status === "succeeded" && artifact !== null;
      if (artifact && artifact.projectId !== command.projectId) throw new PersistenceError("artifact crosses project boundary");
      if (artifact) this.artifactStore.verify(artifact.blobHash, artifact.byteSize);
      subject = { kind: "workflow_version", templateId: version.templateId, versionId: version.id, versionHash: workflowSpecHash(version.spec) };
      target = EvaluationTargetSchema.parse({
        schemaVersion: "1.0.0", id: newId(), projectId: command.projectId,
        status: evaluable ? "evaluable" : "not_evaluable",
        notEvaluableReason: evaluable ? null : `Workflow run ended ${run.status}.`,
        outputArtifactId: evaluable ? artifact?.id : null,
        outputContentHash: evaluable ? artifact?.blobHash : null,
        provenance: { source: "workflow_run", runId: run.id, workflowVersionId: version.id, promptVersionId: null },
        metrics: {
          tokenCount: run.tokenTotal,
          costMicrousd: run.costMicrousdTotal,
          latencyMs: Math.max(0, Date.parse(run.updatedAt) - Date.parse(run.createdAt)),
        },
        createdAt: nowInstant(),
      });
    } else {
      const plan = this.repository.getProviderDispatchPlan(command.source.planId);
      const outcome = this.repository.getProviderDispatchOutcome(command.source.planId);
      if (!plan || plan.projectId !== command.projectId) throw new NotFoundError("provider plan not found");
      const version = this.repository.getPromptVersion(plan.plan.prompt.versionId);
      const promptTemplate = version ? this.repository.getPromptTemplate(version.templateId) : null;
      if (!version || promptTemplate?.projectId !== command.projectId) throw new NotFoundError("prompt version not found");
      const ref = this.repository.listProviderDispatchArtifacts(plan.id).find((item) => item.role === "output");
      const artifact = ref ? this.repository.getArtifact(ref.artifactId) : null;
      const evaluable = outcome?.status === "succeeded" && artifact !== null;
      if (artifact?.projectId !== undefined && artifact.projectId !== command.projectId) throw new PersistenceError("artifact crosses project boundary");
      if (artifact) this.artifactStore.verify(artifact.blobHash, artifact.byteSize);
      subject = { kind: "prompt_version", templateId: version.templateId, versionId: version.id, versionHash: version.contentHash };
      target = EvaluationTargetSchema.parse({
        schemaVersion: "1.0.0", id: newId(), projectId: command.projectId,
        status: evaluable ? "evaluable" : "not_evaluable",
        notEvaluableReason: evaluable ? null : `Provider dispatch ended ${outcome?.status ?? plan.status}.`,
        outputArtifactId: evaluable ? artifact?.id : null,
        outputContentHash: evaluable ? artifact?.blobHash : null,
        provenance: {
          source: "provider_dispatch", planId: plan.id, runId: plan.runId,
          promptVersionId: version.id, workflowVersionId: plan.workflowVersionId,
          provider: plan.provider, model: plan.model, settingsHash: contentHash(plan.plan.settings),
        },
        metrics: {
          tokenCount: outcome ? outcome.inputTokens + outcome.outputTokens : null,
          costMicrousd: outcome?.costMicrousd ?? null,
          latencyMs: outcome?.latencyMs ?? null,
        },
        createdAt: nowInstant(),
      });
    }
    return this.finalizeTarget(command.projectId, command.datasetVersionId, command.caseId, command.label, dataset, target, subject);
  }

  /**
   * Registers an offline optimizer experiment's compiled case output as a real, reviewable
   * EvaluationTarget with `offline_experiment` provenance (M7 — previously optimizer-service.ts
   * built this exact EvaluationTarget shape in memory purely to call evaluateCheckSuite and then
   * discarded it, so rubric evidence had no real target to attach to; see the M6 audit's finding
   * R1). Deliberately not exposed through RegisterTargetInput's Source union or the general
   * /api/v1/evaluations route — this is the only constructor for an "optimizer_candidate" subject,
   * and only packages/application/src/optimizer-service.ts calls it.
   */
  registerOfflineExperimentTarget(command: RegisterOfflineExperimentTargetInput): StoredEvaluationTarget {
    this.project(command.projectId);
    const dataset = this.getDatasetVersion(command.datasetVersionId);
    if (!dataset || dataset.projectId !== command.projectId || !dataset.spec.cases.some((item) => item.id === command.caseId)) {
      throw new PersistenceError("dataset case binding is invalid");
    }
    const baseVersion = this.repository.getPromptVersion(command.basePromptVersionId);
    const template = baseVersion ? this.repository.getPromptTemplate(baseVersion.templateId) : null;
    if (!baseVersion || !template || template.projectId !== command.projectId) {
      throw new PersistenceError("offline experiment target's base prompt version is outside this project");
    }
    const artifact = this.repository.getArtifact(command.artifactId);
    if (!artifact || artifact.projectId !== command.projectId) throw new NotFoundError("offline experiment artifact not found");
    this.artifactStore.verify(artifact.blobHash, artifact.byteSize);
    const subject: StoredEvaluationTarget["subject"] = {
      kind: "optimizer_candidate", templateId: template.id,
      basePromptVersionId: command.basePromptVersionId, candidateSpecHash: command.candidateSpecHash,
    };
    const target = EvaluationTargetSchema.parse({
      schemaVersion: "1.0.0", id: newId(), projectId: command.projectId,
      status: "evaluable", notEvaluableReason: null,
      outputArtifactId: artifact.id, outputContentHash: artifact.blobHash,
      provenance: {
        source: "offline_experiment", experimentId: command.experimentId, proposalDiffHash: command.proposalDiffHash,
        basePromptVersionId: command.basePromptVersionId, candidateSpecHash: command.candidateSpecHash,
        engine: "deterministic_offline_mock", signal: "hard",
      },
      metrics: { tokenCount: command.tokenCount, costMicrousd: command.costMicrousd, latencyMs: 0 },
      createdAt: nowInstant(),
    });
    return this.finalizeTarget(command.projectId, command.datasetVersionId, command.caseId, command.label, dataset, target, subject);
  }

  private finalizeTarget(
    projectId: string, datasetVersionId: string, caseId: string, label: string,
    dataset: DatasetVersion, target: EvaluationTarget, subject: StoredEvaluationTarget["subject"],
  ): StoredEvaluationTarget {
    const associationMatches = dataset.spec.association.kind === "prompt"
      ? (subject.kind === "prompt_version" || subject.kind === "optimizer_candidate") && subject.templateId === dataset.spec.association.promptTemplateId
      : subject.kind === "workflow_version" && subject.templateId === dataset.spec.association.workflowTemplateId;
    if (!associationMatches) throw new PersistenceError("evaluation target does not match the dataset association");
    const view: StoredEvaluationTarget = {
      ...target,
      datasetVersionId,
      caseId,
      label: safeName(label, "target label", 160),
      subject,
      targetHash: evaluationTargetHash(target),
    };
    this.repository.sqlite.prepare("INSERT INTO evaluation_targets VALUES(?,?,?,?,?,?,?,?)")
      .run(target.id, projectId, datasetVersionId, caseId, view.label, canonicalJson(view), view.targetHash, target.createdAt);
    return view;
  }
  getEvaluationTarget(id: string): StoredEvaluationTarget | null {
    const row = this.repository.sqlite.prepare("SELECT target_json targetJson,target_hash targetHash FROM evaluation_targets WHERE id=?")
      .get(id) as { targetJson: string; targetHash: string } | undefined;
    if (!row) return null;
    const view = parse<StoredEvaluationTarget>(row.targetJson);
    const { datasetVersionId, caseId, label, subject, targetHash, ...targetInput } = view;
    void datasetVersionId; void caseId; void label; void subject; void targetHash;
    const target = EvaluationTargetSchema.parse(targetInput);
    if (evaluationTargetHash(target) !== row.targetHash || view.targetHash !== row.targetHash) {
      throw new PersistenceError("evaluation target hash mismatch");
    }
    if (view.outputContentHash) this.artifactStore.verify(view.outputContentHash);
    return view;
  }
  listEvaluationTargets(projectId: string): StoredEvaluationTarget[] {
    this.project(projectId);
    return (this.repository.sqlite.prepare("SELECT id FROM evaluation_targets WHERE project_id=? ORDER BY created_at,id")
      .all(projectId) as { id: string }[]).map(({ id }) => {
        const target = this.getEvaluationTarget(id);
        if (!target) throw new PersistenceError("evaluation target disappeared");
        return target;
      });
  }
  appendManualReview(c: ManualInput): StoredManualReview {
    const target = this.getEvaluationTarget(c.targetId);
    const rubric = this.getRubricVersion(c.rubricVersionId);
    if (!target || !rubric || target.projectId !== c.projectId || rubric.projectId !== c.projectId || target.status !== "evaluable") {
      throw new PersistenceError("manual review binding is invalid");
    }
    const existing = this.listManualReviews(c.targetId);
    const supersedesReviewId = c.supersedesReviewId ?? null;
    if (supersedesReviewId !== null) {
      const prior = existing.find((item) => item.review.id === supersedesReviewId);
      if (!prior || prior.rubricVersionId !== c.rubricVersionId) throw new PersistenceError("superseded review is outside this target and rubric");
      if (existing.some((item) => item.review.supersedesReviewId === supersedesReviewId)) throw new PersistenceError("manual review has already been superseded");
    }
    const review = ManualReviewSchema.parse({
      schemaVersion:"1.0.0", id:newId(), projectId:c.projectId, targetId:c.targetId, actor:"local_user",
      rating:c.rating, passed:c.passed, notes:c.notes, evidence:c.evidence, supersedesReviewId, createdAt:nowInstant(),
    });
    const scorecard = scoreRubric(rubric.spec, c.scores);
    const reviewHash = manualReviewHash(review);
    this.repository.sqlite.prepare("INSERT INTO evaluation_manual_reviews VALUES(?,?,?,?,?,?,?,?)")
      .run(review.id, c.projectId, c.targetId, c.rubricVersionId, canonicalJson(review), canonicalJson(scorecard), reviewHash, review.createdAt);
    return { review, rubricVersionId:c.rubricVersionId, scorecard, reviewHash };
  }
  listManualReviews(targetId: string): StoredManualReview[] {
    return (this.repository.sqlite.prepare("SELECT review_json reviewJson,rubric_version_id rubricVersionId,scorecard_json scorecardJson,review_hash reviewHash FROM evaluation_manual_reviews WHERE target_id=? ORDER BY created_at,id")
      .all(targetId) as { reviewJson:string; rubricVersionId:string; scorecardJson:string; reviewHash:string }[]).map((row) => {
        const review = ManualReviewSchema.parse(parse(row.reviewJson));
        const scorecard = RubricScorecardSchema.parse(parse(row.scorecardJson));
        if (manualReviewHash(review) !== row.reviewHash) throw new PersistenceError("manual review hash mismatch");
        return { review, rubricVersionId: row.rubricVersionId, scorecard, reviewHash: row.reviewHash };
      });
  }
  executeDeterministic(c: DeterministicInput): StoredDeterministicReport {
    const target = this.getEvaluationTarget(c.targetId);
    const suite = this.getCheckSuiteVersion(c.checkSuiteVersionId);
    const rubric = this.getRubricVersion(c.rubricVersionId);
    if (!target || !suite || !rubric || target.projectId !== c.projectId
      || suite.projectId !== c.projectId || rubric.projectId !== c.projectId
      || target.status !== "evaluable" || target.outputArtifactId === null
      || target.datasetVersionId !== c.datasetVersionId || target.caseId !== c.caseId) {
      throw new PersistenceError("deterministic evaluation binding is invalid");
    }
    const artifact = this.repository.getArtifact(target.outputArtifactId);
    if (!artifact) throw new ArtifactIntegrityError("evaluation artifact missing");
    const output = this.artifactStore.readBytes(artifact.blobHash).toString("utf8");
    const { datasetVersionId: ignoredDatasetVersionId, caseId: ignoredCaseId, label: ignoredLabel,
      subject: ignoredSubject, targetHash: ignoredTargetHash, ...evaluationTarget } = target;
    void ignoredDatasetVersionId; void ignoredCaseId; void ignoredLabel; void ignoredSubject; void ignoredTargetHash;
    const report = evaluateCheckSuite(suite.spec, evaluationTarget, output);
    const reportHash = contentHash(report);
    const record: StoredDeterministicReport = {
      id: newId(), projectId: c.projectId, targetId: c.targetId, rubricVersionId: c.rubricVersionId,
      datasetVersionId: c.datasetVersionId, caseId: c.caseId, checkSuiteVersionId: c.checkSuiteVersionId,
      report, reportHash, createdAt: nowInstant(),
    };
    this.repository.sqlite.prepare("INSERT INTO evaluation_deterministic_results VALUES(?,?,?,?,?,?,?,?,?,?)")
      .run(record.id, record.projectId, record.targetId, record.rubricVersionId, record.datasetVersionId,
        record.caseId, record.checkSuiteVersionId, canonicalJson(record.report), record.reportHash, record.createdAt);
    return record;
  }
  listDeterministicReports(targetId: string): StoredDeterministicReport[] {
    return (this.repository.sqlite.prepare("SELECT id,project_id projectId,target_id targetId,rubric_version_id rubricVersionId,dataset_version_id datasetVersionId,case_id caseId,check_suite_version_id checkSuiteVersionId,report_json reportJson,report_hash reportHash,created_at createdAt FROM evaluation_deterministic_results WHERE target_id=? ORDER BY created_at,id")
      .all(targetId) as (Omit<StoredDeterministicReport,"report"> & { reportJson:string })[]).map((row) => {
        const report = CheckSuiteReportSchema.parse(parse(row.reportJson));
        if (contentHash(report) !== row.reportHash) throw new PersistenceError("deterministic report hash mismatch");
        const { reportJson, ...record } = row;
        void reportJson;
        return { ...record, report };
      });
  }
  createComparison(c: ComparisonInput): StoredComparisonRecord {
    this.project(c.projectId);
    const dataset = this.getDatasetVersion(c.datasetVersionId);
    const rubric = this.getRubricVersion(c.rubricVersionId);
    const suite = this.getCheckSuiteVersion(c.checkSuiteVersionId);
    if (!dataset || !rubric || !suite || dataset.projectId !== c.projectId
      || rubric.projectId !== c.projectId || suite.projectId !== c.projectId) {
      throw new PersistenceError("comparison definitions cross the project boundary");
    }
    const observation = (targetId:string, caseId:string): ComparisonObservation => {
      const target = this.getEvaluationTarget(targetId);
      if (!target || target.projectId !== c.projectId || target.datasetVersionId !== c.datasetVersionId || target.caseId !== caseId) {
        throw new PersistenceError("comparison target is outside the project, dataset, or case");
      }
      const review = this.listManualReviews(targetId).filter((item) => item.rubricVersionId === c.rubricVersionId).at(-1);
      const deterministic = this.listDeterministicReports(targetId)
        .filter((item) => item.rubricVersionId === c.rubricVersionId && item.datasetVersionId === c.datasetVersionId
          && item.checkSuiteVersionId === c.checkSuiteVersionId && item.caseId === caseId).at(-1);
      if (!review || !deterministic) throw new PersistenceError("comparison requires complete review and deterministic evidence");
      return {
        caseId, targetId, datasetVersionId:c.datasetVersionId, rubricVersionId:c.rubricVersionId,
        checkSuiteVersionId:c.checkSuiteVersionId, scorecard:review.scorecard, checkReport:deterministic.report,
        costMicrousd:target.metrics.costMicrousd ?? 0, latencyMs:target.metrics.latencyMs ?? 0,
      };
    };
    const baselineTargets = c.pairs.map((pair) => this.getEvaluationTarget(pair.baselineTargetId));
    const candidateTargets = c.pairs.map((pair) => this.getEvaluationTarget(pair.candidateTargetId));
    if (baselineTargets.some((target) => !target) || candidateTargets.some((target) => !target)) {
      throw new PersistenceError("comparison target missing");
    }
    // Comparisons are not defined for optimizer candidate targets (M7 non-goal: rubric-comparison
    // wiring for experiments is a future milestone) — a candidate has no promoted versionId to
    // compare by, only a content hash, which compareEvaluationSides' subjectVersionId is not shaped
    // for. Fails closed with a clear error rather than silently comparing by a substituted value.
    const subjectVersionId = (subject: StoredEvaluationTarget["subject"]): string => {
      if (subject.kind === "optimizer_candidate") throw new PersistenceError("comparisons are not defined for optimizer candidate targets");
      return subject.versionId;
    };
    const baselineSubject = baselineTargets[0] ? subjectVersionId(baselineTargets[0].subject) : undefined;
    const candidateSubject = candidateTargets[0] ? subjectVersionId(candidateTargets[0].subject) : undefined;
    if (!baselineSubject || !candidateSubject
      || baselineTargets.some((target) => target && subjectVersionId(target.subject) !== baselineSubject)
      || candidateTargets.some((target) => target && subjectVersionId(target.subject) !== candidateSubject)) {
      throw new PersistenceError("comparison sides must each bind one subject version");
    }
    const report = compareEvaluationSides({
      schemaVersion:"1.0.0", projectId:c.projectId, datasetVersionId:c.datasetVersionId,
      rubricVersionId:c.rubricVersionId, checkSuiteVersionId:c.checkSuiteVersionId,
      expectedCaseIds:dataset.spec.cases.map((testCase) => testCase.id),
      baseline:{ subjectVersionId:baselineSubject, observations:c.pairs.map((pair) => observation(pair.baselineTargetId, pair.caseId)) },
      candidate:{ subjectVersionId:candidateSubject, observations:c.pairs.map((pair) => observation(pair.candidateTargetId, pair.caseId)) },
    });
    const record: StoredComparisonRecord = {
      id:newId(), projectId:c.projectId, name:safeName(c.name,"comparison name",160),
      report, reportHash:comparisonReportHash(report), createdAt:nowInstant(),
    };
    this.repository.sqlite.prepare("INSERT INTO evaluation_comparisons VALUES(?,?,?,?,?,?)")
      .run(record.id,record.projectId,record.name,canonicalJson(record.report),record.reportHash,record.createdAt);
    return record;
  }
  getComparison(id: string): StoredComparisonRecord | null {
    const row = this.repository.sqlite.prepare("SELECT id,project_id projectId,name,report_json reportJson,report_hash reportHash,created_at createdAt FROM evaluation_comparisons WHERE id=?")
      .get(id) as { id:string; projectId:string; name:string; reportJson:string; reportHash:string; createdAt:string } | undefined;
    if (!row) return null;
    const report = ComparisonReportSchema.parse(parse(row.reportJson));
    if (comparisonReportHash(report) !== row.reportHash) throw new PersistenceError("comparison hash mismatch");
    return { id:row.id, projectId:row.projectId, name:row.name, report, reportHash:row.reportHash, createdAt:row.createdAt };
  }
  listComparisons(projectId:string){this.project(projectId);return (this.repository.sqlite.prepare("SELECT id FROM evaluation_comparisons WHERE project_id=? ORDER BY created_at,id").all(projectId) as {id:string}[]).map(r=>this.getComparison(r.id) as StoredComparisonRecord)}
  appendComparisonDecision(c: SelectionInput): ComparisonDecision {
    const comparison = this.getComparison(c.comparisonId);
    if (!comparison || comparison.projectId !== c.projectId) throw new PersistenceError("comparison selection binding invalid");
    const existing = this.listComparisonDecisions(c.comparisonId);
    const supersedesDecisionId = c.supersedesSelectionId ?? null;
    if (supersedesDecisionId !== null) {
      const prior = existing.find((item) => item.id === supersedesDecisionId);
      if (!prior || prior.projectId !== c.projectId || prior.comparisonReportHash !== comparison.reportHash) {
        throw new PersistenceError("superseded comparison selection is outside this comparison");
      }
      if (existing.some((item) => item.supersedesDecisionId === supersedesDecisionId)) {
        throw new PersistenceError("comparison selection has already been superseded");
      }
    }
    const decision = ComparisonDecisionSchema.parse({
      schemaVersion:"1.0.0", id:newId(), projectId:c.projectId, comparisonReportId:c.comparisonId,
      comparisonReportHash:comparison.reportHash, actor:"local_user", selection:c.selection,
      notes:c.notes, evidence:c.evidence, supersedesDecisionId,
      authority:"evaluation_selection_only", createdAt:nowInstant(),
    });
    const decisionHash = comparisonDecisionHash(decision);
    this.repository.sqlite.prepare("INSERT INTO evaluation_comparison_decisions VALUES(?,?,?,?,?,?)")
      .run(decision.id,c.projectId,c.comparisonId,canonicalJson(decision),decisionHash,decision.createdAt);
    return decision;
  }
  listComparisonDecisions(id: string): ComparisonDecision[] {
    return (this.repository.sqlite.prepare("SELECT decision_json decisionJson,decision_hash decisionHash FROM evaluation_comparison_decisions WHERE comparison_id=? ORDER BY created_at,id")
      .all(id) as { decisionJson:string; decisionHash:string }[]).map((row) => {
        const decision = ComparisonDecisionSchema.parse(parse(row.decisionJson));
        if (comparisonDecisionHash(decision) !== row.decisionHash) throw new PersistenceError("comparison decision hash mismatch");
        return decision;
      });
  }
}
