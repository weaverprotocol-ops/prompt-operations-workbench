import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

import { canonicalJson, newId, nowInstant, ProjectBriefPayloadSchema, type JsonValue } from "@pow/domain";
import {
  compilePrompt,
  diffPromptSpecs,
  normalizeAuthoringDraft,
  previewProviderRequest,
  type PromptSpec,
} from "@pow/prompt-engine";
import {
  FileArtifactStore,
  NotFoundError,
  PowRepository,
  RevisionConflictError,
  type PromptTemplate,
  type PromptVersion,
  type RunArtifactInput,
  type WorkflowRun,
  type WorkflowRunArtifact,
  type WorkflowTemplate,
  type WorkflowVersion,
} from "@pow/storage-sqlite";
import {
  executeLocalWorkflow,
  makeTerminalRunEvent,
  WorkflowSpecSchema,
  type WorkflowRunEvent,
  type WorkflowStep,
} from "@pow/workflow-engine";

type Sensitivity = "public" | "internal" | "confidential" | "restricted";

export interface ProjectSummary {
  readonly id: string;
  readonly title: string;
  readonly goal: string;
  readonly sensitivity: Sensitivity;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface CreateProjectCommand {
  readonly goal: string;
  readonly title?: string;
  readonly sensitivity: Sensitivity;
}

export interface ApplicationOptions {
  readonly dataDir?: string;
}

export interface PromptDraftVariable {
  readonly name: string;
  readonly description: string;
  readonly required: boolean;
  readonly defaultValue?: string;
}

export interface PromptDraftSpec {
  readonly objective: string;
  readonly task: string;
  readonly role: string;
  readonly constraints: readonly string[];
  readonly variables: readonly PromptDraftVariable[];
  readonly outputFormat: {
    readonly kind: "text" | "markdown" | "json";
    readonly instructions: string;
  };
}

export interface PromptSummary {
  readonly id: string;
  readonly versionId: string;
  readonly projectId: string;
  readonly name: string;
  readonly rowVersion: number;
  readonly revisionNumber: number;
  readonly updatedAt: string;
}

export type WorkflowStepDraft = WorkflowStep;

export interface WorkflowSummary {
  readonly id: string;
  readonly projectId: string;
  readonly name: string;
  readonly rowVersion: number;
  readonly revisionNumber: number;
  readonly stepCount: number;
  readonly updatedAt: string;
}

export interface WorkflowDetail {
  readonly template: WorkflowSummary;
  readonly description: string;
  readonly steps: readonly WorkflowStepDraft[];
  readonly history: readonly { readonly id: string; readonly revisionNumber: number; readonly changeNote: string; readonly createdAt: string }[];
}

export interface WorkflowRunView {
  readonly id: string;
  readonly workflowTemplateId: string;
  readonly workflowVersionId: string;
  readonly status: WorkflowRun["status"];
  readonly rowVersion: number;
  readonly currentStepIndex: number | null;
  readonly tokenTotal: number;
  readonly costMicrousdTotal: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly completedAt: string | null;
  readonly events: readonly {
    readonly id: string;
    readonly stepId: string | null;
    readonly type: string;
    readonly message: string;
    readonly status: string;
    readonly createdAt: string;
    readonly durationMs: number | null;
    readonly tokenCount: number;
    readonly costMicrousd: number;
  }[];
  readonly artifacts: readonly {
    readonly id: string;
    readonly stepId: string;
    readonly name: string;
    readonly mediaType: string;
    readonly byteSize: number;
    readonly contentHash: string;
    readonly preview: string | null;
  }[];
  readonly pendingApproval: { readonly stepId: string; readonly stepName: string } | null;
}

export interface PromptVersionView {
  readonly id: string;
  readonly revisionNumber: number;
  readonly spec: PromptDraftSpec;
  readonly changeNote: string | null;
  readonly createdAt: string;
}

export interface PromptDetail {
  readonly template: PromptSummary;
  readonly currentVersion: PromptVersionView;
  readonly history: readonly PromptVersionView[];
  readonly diffs: readonly {
    readonly fromRevision: number;
    readonly toRevision: number;
    readonly changes: readonly { readonly path: string; readonly before: string | null; readonly after: string | null }[];
  }[];
}

export class PromptNotFoundError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "PromptNotFoundError";
  }
}

export class PromptConcurrencyError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "PromptConcurrencyError";
  }
}

export class WorkflowNotFoundError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "WorkflowNotFoundError";
  }
}

export class WorkflowConcurrencyError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "WorkflowConcurrencyError";
  }
}

export class WorkflowCommandError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "WorkflowCommandError";
  }
}

function platformDataDirectory(): string {
  if (process.platform === "win32") {
    return join(process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"), "PromptOperationsWorkbench");
  }
  if (process.platform === "darwin") {
    return join(homedir(), "Library", "Application Support", "PromptOperationsWorkbench");
  }
  return join(process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share"), "prompt-operations-workbench");
}

function resolveDataDirectory(options?: ApplicationOptions): string {
  const configured = options?.dataDir ?? process.env.POW_DATA_DIR;
  return resolve(/* turbopackIgnore: true */ configured ?? platformDataDirectory());
}

function suggestedTitle(goal: string): string {
  const firstLine = goal.split(/\r?\n/, 1)[0]?.trim() ?? "";
  const firstSentence = firstLine.split(/(?<=[.!?])\s/, 1)[0]?.trim() ?? "";
  const candidate = firstSentence || goal.trim();
  if (candidate.length <= 80) return candidate;
  const prefix = candidate.slice(0, 77);
  const wordBoundary = prefix.lastIndexOf(" ");
  return `${(wordBoundary >= 40 ? prefix.slice(0, wordBoundary) : prefix).trimEnd()}…`;
}

function promptOutputContract(spec: PromptDraftSpec) {
  const instructions = spec.outputFormat.instructions.trim() || (
    spec.outputFormat.kind === "json"
      ? "Return a JSON object with the requested result."
      : spec.outputFormat.kind === "markdown"
        ? "Return a clear Markdown response."
        : "Return a clear plain-text response."
  );
  if (spec.outputFormat.kind === "json") {
    return {
      kind: "json" as const,
      instructions,
      root: {
        type: "object" as const,
        properties: {
          result: { type: "string" as const, minLength: 0, maxLength: 100_000 },
        },
        required: ["result"],
      },
    };
  }
  return {
    kind: "text" as const,
    format: spec.outputFormat.kind === "markdown" ? "markdown" as const : "plain" as const,
    instructions,
    minLength: 1,
    maxLength: 100_000,
    forbiddenSubstrings: [],
  };
}

function canonicalPrompt(name: string, spec: PromptDraftSpec): PromptSpec {
  return normalizeAuthoringDraft({
    name,
    purpose: spec.objective,
    role: spec.role.trim() || "Perform only the approved task. Do not claim authority, tools, or access that were not granted.",
    objective: spec.objective,
    task: spec.task,
    constraints: [...spec.constraints],
    variables: spec.variables.map((variable) => ({
      name: variable.name,
      description: variable.description.trim() || `Runtime value for ${variable.name}.`,
      type: "string" as const,
      scope: "data" as const,
      required: variable.required,
      ...(variable.defaultValue !== undefined ? { defaultValue: variable.defaultValue } : {}),
    })),
    outputContract: promptOutputContract(spec),
    contextEnabled: false,
  });
}

function draftPrompt(spec: PromptSpec): PromptDraftSpec {
  const authority = spec.modules.find((module) => module.kind === "authority");
  const objective = spec.modules.find((module) => module.kind === "objective");
  const constraints = spec.modules.find((module) => module.kind === "constraints");
  return {
    objective: objective?.kind === "objective" ? objective.text : spec.purpose,
    task: spec.task,
    role: authority?.kind === "authority" ? authority.text : "",
    constraints: constraints?.kind === "constraints" ? [...constraints.items] : [],
    variables: spec.variables.map((variable) => ({
      name: variable.name,
      description: variable.description,
      required: variable.required,
      ...(variable.defaultValue !== undefined
        ? { defaultValue: typeof variable.defaultValue === "string" ? variable.defaultValue : canonicalJson(variable.defaultValue) }
        : {}),
    })),
    outputFormat: {
      kind: spec.outputContract.kind === "json"
        ? "json"
        : spec.outputContract.format === "markdown" ? "markdown" : "text",
      instructions: spec.outputContract.instructions,
    },
  };
}

function diffValue(value: JsonValue | undefined): string | null {
  if (value === undefined) return null;
  return typeof value === "string" ? value : canonicalJson(value);
}

export function createApplication(options?: ApplicationOptions) {
  const dataDir = resolveDataDirectory(options);
  mkdirSync(dataDir, { recursive: true });
  const repository = new PowRepository(join(dataDir, "pow.sqlite3"));
  const artifactStore = new FileArtifactStore(join(dataDir, "artifacts"));
  const workspace = repository.listWorkspaces()[0] ?? repository.createWorkspace("My private workspace");

  function ownedProject(projectId: string) {
    const project = repository.getProject(projectId);
    if (project === null || project.workspaceId !== workspace.id) throw new PromptNotFoundError("project not found");
    return project;
  }

  function ownedTemplate(templateId: string): PromptTemplate {
    const template = repository.getPromptTemplate(templateId);
    if (template === null) throw new PromptNotFoundError("prompt template not found");
    ownedProject(template.projectId);
    return template;
  }

  function promptSummary(template: PromptTemplate): PromptSummary {
    const version = repository.getPromptVersion(template.currentVersionId);
    if (version === null) throw new PromptNotFoundError("current prompt version not found");
    return {
      id: template.id,
      versionId: version.id,
      projectId: template.projectId,
      name: template.name,
      rowVersion: template.rowVersion,
      revisionNumber: version.revision,
      updatedAt: template.updatedAt,
    };
  }

  function versionView(version: PromptVersion): PromptVersionView {
    return {
      id: version.id,
      revisionNumber: version.revision,
      spec: draftPrompt(version.content),
      changeNote: version.revision === 1 && version.changeNote === "Initial version" ? null : version.changeNote,
      createdAt: version.createdAt,
    };
  }

  function promptDetail(templateId: string): PromptDetail {
    const template = ownedTemplate(templateId);
    const history = repository.listPromptVersions(template.id);
    const current = repository.getPromptVersion(template.currentVersionId);
    if (current === null) throw new PromptNotFoundError("current prompt version not found");
    const diffs = history.slice(1).map((version, index) => {
      const before = history[index];
      if (!before) throw new PromptNotFoundError("prompt version history is incomplete");
      return {
        fromRevision: before.revision,
        toRevision: version.revision,
        changes: diffPromptSpecs(before.content, version.content).map((change) => ({
          path: change.path || "/",
          before: diffValue(change.before),
          after: diffValue(change.after),
        })),
      };
    });
    return {
      template: promptSummary(template),
      currentVersion: versionView(current),
      history: history.map(versionView),
      diffs,
    };
  }

  function summary(projectId: string): ProjectSummary {
    const project = repository.getProject(projectId);
    if (project === null || project.currentBriefRevisionId === null) {
      throw new Error(`Project is missing its current brief: ${projectId}`);
    }
    const brief = repository.getBriefRevision(project.currentBriefRevisionId);
    if (brief === null) throw new Error(`Project brief was not found: ${project.currentBriefRevisionId}`);
    return {
      id: project.id,
      title: project.title,
      goal: brief.payload.desiredOutcome,
      sensitivity: brief.payload.sensitivity,
      createdAt: project.createdAt,
      updatedAt: project.updatedAt,
    };
  }

  function ownedWorkflow(templateId: string): WorkflowTemplate {
    const template = repository.getWorkflowTemplate(templateId);
    if (template === null) throw new WorkflowNotFoundError("workflow not found");
    ownedProject(template.projectId);
    return template;
  }

  function ownedRun(runId: string): WorkflowRun {
    const run = repository.getWorkflowRun(runId);
    if (run === null) throw new WorkflowNotFoundError("workflow run not found");
    ownedProject(run.projectId);
    return run;
  }

  function workflowSummary(template: WorkflowTemplate): WorkflowSummary {
    const version = repository.getWorkflowVersion(template.currentVersionId);
    if (version === null) throw new WorkflowNotFoundError("current workflow version not found");
    return {
      id: template.id,
      projectId: template.projectId,
      name: template.name,
      rowVersion: template.rowVersion,
      revisionNumber: version.revision,
      stepCount: version.spec.steps.length,
      updatedAt: template.updatedAt,
    };
  }

  function workflowDetail(templateId: string): WorkflowDetail {
    const template = ownedWorkflow(templateId);
    const current = repository.getWorkflowVersion(template.currentVersionId);
    if (current === null) throw new WorkflowNotFoundError("current workflow version not found");
    return {
      template: workflowSummary(template),
      description: current.spec.description ?? "",
      steps: current.spec.steps,
      history: repository.listWorkflowVersions(template.id).map((version) => ({
        id: version.id,
        revisionNumber: version.revision,
        changeNote: version.changeNote,
        createdAt: version.createdAt,
      })),
    };
  }

  function eventPayload(event: WorkflowRunEvent): Record<string, JsonValue> {
    return typeof event.payload === "object" && event.payload !== null && !Array.isArray(event.payload)
      ? event.payload as Record<string, JsonValue>
      : {};
  }

  function eventMessage(event: WorkflowRunEvent): string {
    const payload = eventPayload(event);
    const step = typeof payload.stepName === "string" ? payload.stepName
      : typeof payload.stepId === "string" ? payload.stepId.replaceAll("_", " ") : null;
    const explicit = typeof payload.message === "string" ? payload.message : null;
    if (explicit) return step ? `${step}: ${explicit}` : explicit;
    const labels: Record<WorkflowRunEvent["type"], string> = {
      run_started: "Run started from a frozen workflow revision",
      step_started: "Step started",
      step_completed: "Step completed",
      step_failed: "Step failed",
      step_retried: "Failed step restarted without replaying completed steps",
      approval_requested: "Human approval requested",
      approval_granted: "Human approval recorded",
      approval_rejected: "Human rejection recorded",
      artifact_created: "Artifact created",
      run_succeeded: "Run completed successfully",
      run_failed: "Run failed safely",
      run_cancelled: "Run cancelled by the local user",
    };
    return step ? `${labels[event.type]}: ${step}` : labels[event.type];
  }

  function artifactPreview(artifact: WorkflowRunArtifact): string | null {
    if (artifact.mediaType !== "application/json" && !artifact.mediaType.startsWith("text/")) return null;
    const registered = repository.getArtifact(artifact.artifactId);
    if (registered === null) throw new WorkflowNotFoundError("run artifact content not found");
    const text = artifactStore.readBytes(registered.blobHash).toString("utf8");
    return text.length > 1_200 ? `${text.slice(0, 1_197)}…` : text;
  }

  function runView(runId: string): WorkflowRunView {
    const run = ownedRun(runId);
    const version = repository.getWorkflowVersion(run.workflowVersionId);
    if (version === null) throw new WorkflowNotFoundError("frozen workflow version not found");
    const events = repository.listRunEvents(run.id);
    const pendingStep = run.status === "awaiting_approval" && run.currentStepIndex !== null
      ? version.spec.steps[run.currentStepIndex] : undefined;
    return {
      id: run.id,
      workflowTemplateId: run.workflowTemplateId,
      workflowVersionId: run.workflowVersionId,
      status: run.status,
      rowVersion: run.rowVersion,
      currentStepIndex: run.currentStepIndex,
      tokenTotal: run.tokenTotal,
      costMicrousdTotal: run.costMicrousdTotal,
      createdAt: run.createdAt,
      updatedAt: run.updatedAt,
      completedAt: run.completedAt,
      events: events.map((event) => {
        const payload = eventPayload(event);
        return {
          id: event.eventHash,
          stepId: typeof payload.stepId === "string" ? payload.stepId : null,
          type: event.type,
          message: eventMessage(event),
          status: event.type.endsWith("failed") ? "failed"
            : event.type === "approval_requested" ? "awaiting_approval"
              : event.type.endsWith("completed") || event.type === "run_succeeded" ? "completed" : "recorded",
          createdAt: event.at,
          durationMs: null,
          tokenCount: typeof payload.tokenCount === "number" ? payload.tokenCount : 0,
          costMicrousd: typeof payload.costMicrousd === "number" ? payload.costMicrousd : 0,
        };
      }),
      artifacts: repository.listRunArtifacts(run.id).map((artifact) => ({
        id: artifact.id,
        stepId: artifact.stepId,
        name: artifact.name,
        mediaType: artifact.mediaType,
        byteSize: artifact.byteSize,
        contentHash: artifact.contentHash,
        preview: artifactPreview(artifact),
      })),
      pendingApproval: pendingStep ? { stepId: pendingStep.id, stepName: pendingStep.name } : null,
    };
  }

  function loadOutputs(runId: string): Record<string, JsonValue> {
    const outputs: Record<string, JsonValue> = {};
    for (const runArtifact of repository.listRunArtifacts(runId)) {
      if (runArtifact.name !== `${runArtifact.stepId}.output.json`) continue;
      const artifact = repository.getArtifact(runArtifact.artifactId);
      if (artifact === null) throw new WorkflowNotFoundError("intermediate output artifact not found");
      outputs[runArtifact.stepId] = JSON.parse(artifactStore.readBytes(artifact.blobHash).toString("utf8")) as JsonValue;
    }
    return outputs;
  }

  function registerRunContent(
    run: WorkflowRun,
    stepId: string,
    name: string,
    mediaType: "application/json" | "text/plain",
    content: string,
  ): RunArtifactInput {
    const bytes = Buffer.from(content, "utf8");
    const blob = artifactStore.putBytes(bytes);
    const project = summary(run.projectId);
    const artifact = repository.registerArtifact({
      id: newId(),
      workspaceId: workspace.id,
      projectId: run.projectId,
      blobHash: blob.hash,
      byteSize: blob.byteSize,
      mediaType,
      kind: "workflow_run_output",
      sensitivity: project.sensitivity,
      provenance: { runId: run.id, workflowVersionId: run.workflowVersionId, stepId, localMock: true },
      createdAt: nowInstant(),
      createdBy: "system",
    });
    return { stepId, name, artifactId: artifact.id, mediaType, byteSize: artifact.byteSize, contentHash: artifact.blobHash };
  }

  function executeCheckpoint(
    run: WorkflowRun,
    version: WorkflowVersion,
    options: {
      startIndex: number;
      priorOutputs: Record<string, JsonValue>;
      approvedGateStepIds: string[];
      eventSequenceStart: number;
      previousEventHash: string | null;
      prefixEvents?: WorkflowRunEvent[];
      priorTokenTotal?: number;
      priorCostMicrousdTotal?: number;
    },
  ): WorkflowRunView {
    const result = executeLocalWorkflow({
      runId: run.id,
      spec: version.spec,
      input: run.input as JsonValue,
      startIndex: options.startIndex,
      priorOutputs: options.priorOutputs,
      approvedGateStepIds: options.approvedGateStepIds,
      priorTokenTotal: options.priorTokenTotal ?? run.tokenTotal,
      priorCostMicrousdTotal: options.priorCostMicrousdTotal ?? run.costMicrousdTotal,
      eventSequenceStart: options.eventSequenceStart,
      previousEventHash: options.previousEventHash,
      at: nowInstant(),
    });
    const existing = new Set(repository.listRunArtifacts(run.id).map((artifact) => `${artifact.stepId}\u0000${artifact.name}`));
    const artifacts: RunArtifactInput[] = [];
    for (const [stepId, output] of Object.entries(result.outputs)) {
      const name = `${stepId}.output.json`;
      if (!existing.has(`${stepId}\u0000${name}`)) artifacts.push(registerRunContent(run, stepId, name, "application/json", canonicalJson(output)));
    }
    for (const output of result.artifacts) {
      if (!existing.has(`${output.stepId}\u0000${output.name}`)) {
        artifacts.push(registerRunContent(run, output.stepId, output.name, output.mediaType, output.content));
      }
    }
    repository.applyRunCheckpoint(run.id, run.rowVersion, {
      status: result.status,
      currentStepIndex: result.currentStepIndex,
      tokenTotal: result.tokenTotal,
      costMicrousdTotal: result.costMicrousdTotal,
      events: [...(options.prefixEvents ?? []), ...result.events],
      artifacts,
    });
    return runView(run.id);
  }

  return {
    projects: {
      async list(): Promise<ProjectSummary[]> {
        return repository.listProjects(workspace.id).map((project) => summary(project.id)).reverse();
      },
      async create(command: CreateProjectCommand): Promise<ProjectSummary> {
        const goal = command.goal.trim();
        const title = command.title?.trim() || suggestedTitle(goal);
        const payload = ProjectBriefPayloadSchema.parse({
          title,
          subject: goal,
          desiredOutcome: goal,
          audience: null,
          deliverableType: null,
          deadline: null,
          importance: "normal",
          constraints: [],
          sensitivity: command.sensitivity,
          successCriteria: [],
          knownFacts: [],
          assumptions: [],
          unknowns: [],
          sourceRefs: [],
        });
        const created = repository.createProject(workspace.id, payload);
        return summary(created.project.id);
      },
    },
    prompts: {
      async list(projectId: string): Promise<PromptSummary[]> {
        ownedProject(projectId);
        return repository.listPromptTemplates(projectId).map(promptSummary).reverse();
      },
      async create(command: { projectId: string; name: string; spec: PromptDraftSpec }): Promise<PromptDetail> {
        ownedProject(command.projectId);
        const content = canonicalPrompt(command.name, command.spec);
        const created = repository.createPromptTemplate(command.projectId, content, {
          name: command.name,
          state: "draft",
          changeNote: "Initial version",
        });
        return promptDetail(created.template.id);
      },
      async revise(command: {
        templateId: string;
        expectedRowVersion: number;
        spec: PromptDraftSpec;
        changeNote: string;
      }): Promise<PromptDetail> {
        const template = ownedTemplate(command.templateId);
        try {
          repository.appendPromptVersion(
            template.id,
            canonicalPrompt(template.name, command.spec),
            command.expectedRowVersion,
            { changeNote: command.changeNote, state: "draft" },
          );
        } catch (error) {
          if (error instanceof RevisionConflictError) throw new PromptConcurrencyError(error.message);
          if (error instanceof NotFoundError) throw new PromptNotFoundError(error.message);
          throw error;
        }
        return promptDetail(template.id);
      },
      async detail(templateId: string): Promise<PromptDetail> {
        return promptDetail(templateId);
      },
      async preview(command: {
        spec: PromptDraftSpec;
        provider: "openai" | "claude" | "gemini";
        variables: Record<string, string>;
      }) {
        const canonical = canonicalPrompt("Unsaved prompt", command.spec);
        const unresolvedVariables: string[] = [];
        const data: Record<string, string> = {};
        for (const variable of command.spec.variables) {
          if (Object.hasOwn(command.variables, variable.name)) data[variable.name] = command.variables[variable.name] ?? "";
          else if (variable.defaultValue !== undefined) data[variable.name] = variable.defaultValue;
          else {
            data[variable.name] = `<required:${variable.name}>`;
            if (variable.required) unresolvedVariables.push(variable.name);
          }
        }
        const compiled = compilePrompt(canonical, { trusted: {}, data });
        const provider = command.provider === "openai" ? "openai_codex" : command.provider;
        const preview = previewProviderRequest(provider, `offline-${command.provider}-preview`, compiled);
        const warnings = [
          ...(unresolvedVariables.length > 0 ? ["Required preview values are still unresolved."] : []),
          ...(command.spec.outputFormat.kind === "json"
            ? ["The basic JSON contract uses a required string field named result; Expert Mode schema editing arrives later."]
            : []),
        ];
        return {
          provider: command.provider,
          mode: "offline" as const,
          rendered: JSON.stringify(preview.request, null, 2),
          unresolvedVariables,
          warnings,
        };
      },
    },
    workflows: {
      async list(projectId: string): Promise<WorkflowSummary[]> {
        ownedProject(projectId);
        return repository.listWorkflowTemplates(projectId).map(workflowSummary).reverse();
      },
      async create(command: {
        projectId: string;
        name: string;
        description: string;
        steps: WorkflowStepDraft[];
      }): Promise<WorkflowDetail> {
        ownedProject(command.projectId);
        const maxCost = Math.min(1_000_000_000, command.steps.reduce((total, step) => total + step.costLimitMicrousd, 0));
        const spec = WorkflowSpecSchema.parse({
          schemaVersion: "1.0.0",
          name: command.name,
          description: command.description.trim() || null,
          steps: command.steps,
          maxTotalTokens: 1_000_000,
          maxTotalCostMicrousd: maxCost,
          policy: { allowedTools: [], networkAccess: "forbidden", writeActions: "forbidden", contextManifestIds: [] },
        });
        const created = repository.createWorkflowTemplate(command.projectId, spec, {
          name: command.name,
          description: command.description,
          changeNote: "Initial version",
        });
        return workflowDetail(created.template.id);
      },
      async revise(command: {
        workflowId: string;
        expectedRowVersion: number;
        name: string;
        description: string;
        changeNote: string;
        steps: WorkflowStepDraft[];
      }): Promise<WorkflowDetail> {
        const template = ownedWorkflow(command.workflowId);
        if (command.name.trim() !== template.name) {
          throw new WorkflowCommandError("Workflow names are immutable; create a new workflow to use another name.");
        }
        const maxCost = Math.min(1_000_000_000, command.steps.reduce((total, step) => total + step.costLimitMicrousd, 0));
        const spec = WorkflowSpecSchema.parse({
          schemaVersion: "1.0.0",
          name: template.name,
          description: command.description.trim() || null,
          steps: command.steps,
          maxTotalTokens: 1_000_000,
          maxTotalCostMicrousd: maxCost,
          policy: { allowedTools: [], networkAccess: "forbidden", writeActions: "forbidden", contextManifestIds: [] },
        });
        try {
          repository.appendWorkflowVersion(template.id, spec, command.expectedRowVersion, { changeNote: command.changeNote });
        } catch (error) {
          if (error instanceof RevisionConflictError) throw new WorkflowConcurrencyError(error.message);
          if (error instanceof NotFoundError) throw new WorkflowNotFoundError(error.message);
          throw error;
        }
        return workflowDetail(template.id);
      },
      async detail(workflowId: string): Promise<WorkflowDetail> {
        return workflowDetail(workflowId);
      },
      async startRun(command: { workflowId: string; input: JsonValue }): Promise<WorkflowRunView> {
        const template = ownedWorkflow(command.workflowId);
        const version = repository.getWorkflowVersion(template.currentVersionId);
        if (version === null) throw new WorkflowNotFoundError("current workflow version not found");
        const run = repository.createWorkflowRun(template.projectId, template.id, version.id, command.input);
        const running = repository.applyRunCheckpoint(run.id, run.rowVersion, {
          status: "running", currentStepIndex: 0, tokenTotal: 0, costMicrousdTotal: 0, events: [],
        });
        return executeCheckpoint(running, version, {
          startIndex: 0,
          priorOutputs: {},
          approvedGateStepIds: [],
          eventSequenceStart: 1,
          previousEventHash: null,
        });
      },
      async run(runId: string): Promise<WorkflowRunView> {
        return runView(runId);
      },
      async commandRun(command: {
        command: "approve" | "reject" | "cancel" | "resume";
        runId: string;
        expectedRowVersion: number;
      }): Promise<WorkflowRunView> {
        const run = ownedRun(command.runId);
        if (run.rowVersion !== command.expectedRowVersion) throw new WorkflowConcurrencyError("workflow run revision is stale");
        const version = repository.getWorkflowVersion(run.workflowVersionId);
        if (version === null) throw new WorkflowNotFoundError("frozen workflow version not found");
        const events = repository.listRunEvents(run.id);
        const previous = events.at(-1);
        const sequence = (previous?.sequence ?? 0) + 1;
        const at = nowInstant();

        if (command.command === "cancel") {
          if (["succeeded", "failed", "cancelled"].includes(run.status)) throw new WorkflowCommandError("Only an active or paused run can be cancelled.");
          const event = makeTerminalRunEvent({
            runId: run.id, sequence, at, previousEventHash: previous?.eventHash ?? null,
            type: "run_cancelled", payload: { currentStepIndex: run.currentStepIndex, authority: "local_user" },
          });
          repository.applyRunCheckpoint(run.id, run.rowVersion, {
            status: "cancelled", currentStepIndex: run.currentStepIndex,
            tokenTotal: run.tokenTotal, costMicrousdTotal: run.costMicrousdTotal, events: [event],
          });
          return runView(run.id);
        }

        if (command.command === "approve" || command.command === "reject") {
          if (run.status !== "awaiting_approval" || run.currentStepIndex === null) {
            throw new WorkflowCommandError("This run is not waiting for a human decision.");
          }
          const gate = version.spec.steps[run.currentStepIndex];
          if (!gate) throw new WorkflowCommandError("The pending approval step is missing.");
          const approved = command.command === "approve";
          const event = makeTerminalRunEvent({
            runId: run.id, sequence, at, previousEventHash: previous?.eventHash ?? null,
            type: approved ? "approval_granted" : "approval_rejected",
            payload: { stepId: gate.id, stepName: gate.name, authority: "local_user" },
          });
          const recorded = repository.recordApprovalDecision(run.id, gate.id, {
            decision: approved ? "approved" : "rejected",
            authorityRef: "local_user:interactive_run_lab",
            expectedRunRowVersion: run.rowVersion,
            resultingStatus: approved ? "running" : "failed",
            currentStepIndex: run.currentStepIndex,
            event,
          });
          if (!approved) return runView(run.id);
          const approvedIds = repository.listApprovalDecisions(run.id)
            .filter((decision) => decision.decision === "approved").map((decision) => decision.gateStepId);
          return executeCheckpoint(recorded.run, version, {
            startIndex: run.currentStepIndex,
            priorOutputs: loadOutputs(run.id),
            approvedGateStepIds: approvedIds,
            eventSequenceStart: sequence + 1,
            previousEventHash: event.eventHash,
          });
        }

        if (run.status !== "failed" || run.currentStepIndex === null) {
          throw new WorkflowCommandError("Only a failed run can restart from its failed step.");
        }
        const replacement = repository.createWorkflowRun(
          run.projectId, run.workflowTemplateId, run.workflowVersionId, run.input,
        );
        const runningReplacement = repository.applyRunCheckpoint(replacement.id, replacement.rowVersion, {
          status: "running", currentStepIndex: run.currentStepIndex,
          tokenTotal: 0, costMicrousdTotal: 0, events: [],
        });
        const retry = makeTerminalRunEvent({
          runId: replacement.id, sequence: 1, at, previousEventHash: null,
          type: "step_retried", payload: { priorRunId: run.id, stepIndex: run.currentStepIndex },
        });
        const approvedIds = repository.listApprovalDecisions(run.id)
          .filter((decision) => decision.decision === "approved").map((decision) => decision.gateStepId);
        return executeCheckpoint(runningReplacement, version, {
          startIndex: run.currentStepIndex,
          priorOutputs: loadOutputs(run.id),
          approvedGateStepIds: approvedIds,
          eventSequenceStart: 2,
          previousEventHash: retry.eventHash,
          prefixEvents: [retry],
          priorTokenTotal: run.tokenTotal,
          priorCostMicrousdTotal: run.costMicrousdTotal,
        });
      },
    },
    async health() {
      repository.quickCheck();
      return { status: "ready" as const, mode: "local" as const, providerConfigured: false as const };
    },
    close(): void {
      repository.close();
    },
  };
}
