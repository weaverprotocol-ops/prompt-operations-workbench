import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

import { canonicalJson, newId, nowInstant, ProjectBriefPayloadSchema, type ContextManifest, type JsonValue } from "@pow/domain";
import { allPlaybookSeeds, getPlaybookById, type PlaybookSeed } from "@pow/playbooks";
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
  type ProviderDispatchRecord,
  type RunArtifactInput,
  type WorkflowRun,
  type WorkflowRunArtifact,
  type WorkflowTemplate,
  type WorkflowVersion,
} from "@pow/storage-sqlite";
import { SqliteEvaluationRepository } from "@pow/storage-sqlite/evaluations";
import { SqliteOptimizerRepository } from "@pow/storage-sqlite/optimizer";
import {
  createFetchTransport,
  createProviderRegistry,
  dispatchProvider,
  getModelProfile,
  makeProviderDispatchPlan,
  providerRequestPreviewBytes,
  ProviderDispatchError,
  providerDispatchPlanHash,
  renderProviderRequestPreview,
  validateProviderDispatch,
  type ModelProfile,
  type ProviderRegistry,
  type ProviderTransport,
} from "@pow/providers";
import {
  executeLocalWorkflow,
  makeTerminalRunEvent,
  WorkflowSpecSchema,
  type WorkflowRunEvent,
  type WorkflowStep,
} from "@pow/workflow-engine";

import { createEvaluationService } from "./evaluation-service";
import { createOptimizerService } from "./optimizer-service";

export * from "./evaluation-service";
export * from "./evaluations";
export * from "./optimizer-service";
export * from "./optimizer";

type Sensitivity = "public" | "internal" | "confidential" | "restricted";

export interface ProjectSummary {
  readonly id: string;
  readonly title: string;
  readonly goal: string;
  readonly sensitivity: Sensitivity;
  readonly createdAt: string;
  readonly updatedAt: string;
  /**
   * The project's current optimistic-concurrency token. Callers that intend to
   * write must echo this back as `expectedRowVersion`; a stale value is rejected
   * with a RevisionConflictError rather than silently overwriting a newer brief.
   */
  readonly rowVersion: number;
}

export interface CreateProjectCommand {
  readonly goal: string;
  readonly title?: string;
  readonly sensitivity: Sensitivity;
}

export interface ApplicationOptions {
  readonly dataDir?: string;
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly providerTransport?: ProviderTransport;
  readonly now?: () => string;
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

export interface PlaybookCatalogEntry {
  readonly id: string;
  readonly version: string;
  readonly title: string;
  readonly description: string;
  readonly purpose: string;
  readonly stepCount: number;
  readonly promptCount: number;
  /** Identity of the immutable seed this copy came from, for provenance. */
  readonly contentHash: string;
  readonly stepTypes: readonly WorkflowStepDraft["type"][];
}

export interface MaterializedPlaybookView {
  readonly playbook: PlaybookCatalogEntry;
  readonly workflow: WorkflowDetail;
  readonly prompts: readonly PromptSummary[];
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

export interface ProviderProfileView {
  readonly id: string;
  readonly label: string;
  readonly provider: "openai" | "anthropic";
  readonly model: string;
  readonly inputMicrousdPerMillion: number;
  readonly outputMicrousdPerMillion: number;
  readonly configured: boolean;
}

export interface ContextManifestView {
  readonly id: string;
  readonly itemCount: number;
  readonly totalTokenEstimate: number;
  readonly sensitivities: readonly string[];
  readonly items: readonly {
    readonly order: number;
    readonly itemRevisionId: string;
    readonly hash: string;
    readonly sensitivity: string;
    readonly tokenEstimate: number;
  }[];
}

export interface ProviderDispatchPlanView {
  readonly planId: string;
  readonly expiresAt: string;
  readonly consentHash: string;
  readonly profile: ProviderProfileView;
  readonly prompt: { readonly templateId: string; readonly versionId: string; readonly revisionNumber: number; readonly name: string; readonly contentHash: string };
  readonly context: ContextManifestView | null;
  readonly instructionText: string;
  readonly dataText: string;
  readonly requestPreview: string;
  readonly settings: { readonly estimatedInputTokens: number; readonly maxInputTokens: number; readonly maxOutputTokens: number; readonly temperatureBps: number | null; readonly tools: readonly string[]; readonly networkAccess: string };
  readonly estimatedMaximumCostMicrousd: number;
  readonly approvedBudgetMicrousd: number;
}

export interface ProviderDispatchOutcomeView {
  readonly planId: string;
  readonly status: "succeeded" | "quarantined" | "failed";
  readonly output: string | null;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly costMicrousd: number;
  readonly latencyMs: number;
  readonly finishReason: string | null;
  readonly errorCode: string | null;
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

export class ProjectNotFoundError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "ProjectNotFoundError";
  }
}

export class ProjectConcurrencyError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "ProjectConcurrencyError";
  }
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

export class PlaybookNotFoundError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "PlaybookNotFoundError";
  }
}

export class ProviderConfigurationError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "ProviderConfigurationError";
  }
}

export class ProviderPlanError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "ProviderPlanError";
  }
}

interface ProviderConfiguration {
  registry: ProviderRegistry | null;
  profiles: ModelProfile[];
  invalid: boolean;
}

function providerProfileId(profile: Pick<ModelProfile, "provider" | "model">): string {
  return `${profile.provider}:${profile.model}`;
}

function readProviderConfiguration(environment: Readonly<Record<string, string | undefined>>): ProviderConfiguration {
  const raw = environment.POW_PROVIDER_PROFILES_JSON?.trim();
  if (!raw) return { registry: null, profiles: [], invalid: false };
  try {
    const input = JSON.parse(raw) as unknown;
    if (!Array.isArray(input) || input.length < 1 || input.length > 100) throw new Error("invalid profile list");
    const profiles = input.map((value): ModelProfile => {
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid profile");
      const item = value as Record<string, unknown>;
      const allowed = new Set(["provider", "model", "inputMicrousdPerMillion", "outputMicrousdPerMillion", "maxInputTokens", "maxOutputTokens", "supportsTemperature"]);
      if (Object.keys(item).some((key) => !allowed.has(key))) throw new Error("unknown profile field");
      if ((item.provider !== "openai" && item.provider !== "anthropic") || typeof item.model !== "string") throw new Error("invalid provider profile");
      if (!Number.isSafeInteger(item.inputMicrousdPerMillion) || (item.inputMicrousdPerMillion as number) < 0
        || !Number.isSafeInteger(item.outputMicrousdPerMillion) || (item.outputMicrousdPerMillion as number) < 0) throw new Error("invalid provider price");
      if (!Number.isSafeInteger(item.maxInputTokens) || (item.maxInputTokens as number) < 1
        || !Number.isSafeInteger(item.maxOutputTokens) || (item.maxOutputTokens as number) < 1
        || typeof item.supportsTemperature !== "boolean") throw new Error("invalid provider limits");
      return {
        provider: item.provider,
        model: item.model,
        credential: { provider: item.provider, environmentVariable: item.provider === "openai" ? "OPENAI_API_KEY" : "ANTHROPIC_API_KEY" },
        inputMicrousdPerMillionTokens: item.inputMicrousdPerMillion as number,
        outputMicrousdPerMillionTokens: item.outputMicrousdPerMillion as number,
        maxInputTokens: item.maxInputTokens as number,
        maxOutputTokens: item.maxOutputTokens as number,
        allowedTools: [],
        supportsTemperature: item.supportsTemperature,
      };
    });
    return { registry: createProviderRegistry(profiles), profiles, invalid: false };
  } catch {
    return { registry: null, profiles: [], invalid: true };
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

function playbookEntry(seed: PlaybookSeed): PlaybookCatalogEntry {
  return {
    id: seed.id,
    version: seed.version,
    title: seed.title,
    description: seed.description,
    purpose: seed.purpose,
    stepCount: seed.spec.steps.length,
    promptCount: seed.prompts.length,
    contentHash: seed.contentHash,
    stepTypes: seed.spec.steps.map((step) => step.type),
  };
}

/**
 * Prompt and workflow names are not unique in storage, so materializing the same
 * playbook twice would otherwise produce two identically named entries in the library
 * with no way to tell them apart. Suffix instead, and record the name as taken so a
 * single materialization cannot collide with itself.
 */
function uniqueLabel(preferred: string, taken: Set<string>): string {
  let candidate = preferred;
  let ordinal = 2;
  while (taken.has(candidate)) {
    candidate = `${preferred} (${ordinal})`;
    ordinal += 1;
  }
  taken.add(candidate);
  return candidate;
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
  const environment = options?.environment ?? process.env;
  const configuredProviders = (): ProviderConfiguration => readProviderConfiguration(environment);
  const providerTransport = options?.providerTransport ?? createFetchTransport();
  const currentInstant = options?.now ?? nowInstant;
  const workspace = repository.listWorkspaces()[0] ?? repository.createWorkspace("My private workspace");
  const evaluationRepository = new SqliteEvaluationRepository(repository, artifactStore);
  const evaluationService = createEvaluationService({
    repository,
    artifactStore,
    workspaceId: workspace.id,
    evaluationRepository,
  });
  const optimizerRepository = new SqliteOptimizerRepository(repository, evaluationRepository);
  const optimizerService = createOptimizerService({
    repository,
    artifactStore,
    workspaceId: workspace.id,
    evaluationRepository,
    optimizerRepository,
    resolvePricingProfile: (profileId: string): ModelProfile => {
      const configuration = configuredProviders();
      if (configuration.invalid || configuration.registry === null) {
        throw new ProviderConfigurationError("Provider profiles are missing or invalid; the optimizer cannot price a proposal.");
      }
      const profile = configuration.profiles.find((candidate) => providerProfileId(candidate) === profileId);
      if (!profile) throw new ProviderConfigurationError("That provider model is not allowlisted.");
      return profile;
    },
    resolveProjectSensitivity: (projectId: string) => summary(projectId).sensitivity,
  });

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
      rowVersion: project.rowVersion,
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

  function profileView(profile: ModelProfile): ProviderProfileView {
    const secret = environment[profile.credential.environmentVariable];
    return {
      id: providerProfileId(profile),
      label: `${profile.provider === "openai" ? "OpenAI" : "Anthropic"} / ${profile.model}`,
      provider: profile.provider,
      model: profile.model,
      inputMicrousdPerMillion: profile.inputMicrousdPerMillionTokens,
      outputMicrousdPerMillion: profile.outputMicrousdPerMillionTokens,
      configured: typeof secret === "string" && secret.trim().length > 0,
    };
  }

  function contextView(manifest: ContextManifest): ContextManifestView {
    return {
      id: manifest.id,
      itemCount: manifest.items.length,
      totalTokenEstimate: manifest.totalTokenEstimate,
      sensitivities: [...new Set(manifest.items.map((item) => item.sensitivity))].sort(),
      items: manifest.items.toSorted((left, right) => left.order - right.order).map((item) => ({
        order: item.order,
        itemRevisionId: item.itemRevisionId,
        hash: item.approvedExcerptHash,
        sensitivity: item.sensitivity,
        tokenEstimate: item.tokenEstimate,
      })),
    };
  }

  function compileManifest(manifest: ContextManifest) {
    const rendered: string[] = [];
    const hashes: string[] = [];
    for (const item of manifest.items.toSorted((left, right) => left.order - right.order)) {
      const artifact = repository.getArtifact(item.approvedExcerptArtifactId);
      if (artifact === null || artifact.blobHash !== item.approvedExcerptHash) {
        throw new ProviderPlanError("Frozen context artifact integrity check failed.");
      }
      const text = artifactStore.readBytes(artifact.blobHash).toString("utf8");
      rendered.push(`[CONTEXT_ITEM ${item.order + 1} | ${item.itemRevisionId} | ${item.sensitivity}]\n${text}`);
      hashes.push(item.approvedExcerptHash);
    }
    return { manifestId: manifest.id, renderedText: rendered.join("\n\n"), itemHashes: hashes };
  }

  function registerProviderArtifact(projectId: string, kind: string, content: string, mediaType: string): string {
    const bytes = Buffer.from(content, "utf8");
    const blob = artifactStore.putBytes(bytes);
    return repository.registerArtifact({
      id: newId(), workspaceId: workspace.id, projectId, blobHash: blob.hash, byteSize: blob.byteSize,
      mediaType, kind, sensitivity: summary(projectId).sensitivity,
      provenance: { localDispatch: true, kind }, createdAt: currentInstant(), createdBy: "system",
    }).id;
  }

  function planView(record: ProviderDispatchRecord): ProviderDispatchPlanView {
    const template = ownedTemplate(record.plan.prompt.templateId);
    const version = repository.getPromptVersion(record.plan.prompt.versionId);
    if (version === null) throw new ProviderPlanError("Frozen prompt version no longer exists.");
    const configuration = configuredProviders();
    if (configuration.registry === null) throw new ProviderConfigurationError("Provider profiles are not configured.");
    const profile = getModelProfile(configuration.registry, record.plan.provider, record.plan.model);
    const manifest = record.contextManifestId ? repository.getContextManifest(record.contextManifestId) : null;
    return {
      planId: record.id,
      expiresAt: record.expiresAt,
      consentHash: record.plan.consentHash,
      profile: profileView(profile),
      prompt: {
        templateId: template.id, versionId: version.id, revisionNumber: version.revision,
        name: template.name, contentHash: version.contentHash,
      },
      context: manifest ? contextView(manifest) : null,
      instructionText: record.plan.renderedDeveloperInstructions,
      dataText: record.plan.renderedUserInput,
      requestPreview: canonicalJson(renderProviderRequestPreview(record.plan) as unknown as JsonValue),
      settings: {
        estimatedInputTokens: record.plan.estimate.inputTokens,
        maxInputTokens: record.plan.ceilings.maxInputTokens,
        maxOutputTokens: record.plan.settings.maxOutputTokens,
        temperatureBps: record.plan.settings.temperatureBps,
        tools: record.plan.tools,
        networkAccess: record.plan.policy.networkAccess,
      },
      estimatedMaximumCostMicrousd: record.plan.estimate.maximumCostMicrousd,
      approvedBudgetMicrousd: record.plan.ceilings.maxCostMicrousd,
    };
  }

  function providerOutcomeView(
    planId: string,
    outcome: { status: "succeeded" | "quarantined" | "failed" | "cancelled"; inputTokens: number; outputTokens: number; costMicrousd: number; latencyMs: number; finishReason: string | null; errorCode: string | null },
    output: string | null,
  ): ProviderDispatchOutcomeView {
    if (outcome.status === "cancelled") throw new ProviderPlanError("A cancelled plan cannot be returned as an executed provider outcome.");
    return {
      planId, status: outcome.status, output, inputTokens: outcome.inputTokens, outputTokens: outcome.outputTokens,
      costMicrousd: outcome.costMicrousd, latencyMs: outcome.latencyMs,
      finishReason: outcome.finishReason, errorCode: outcome.errorCode,
    };
  }

  return {
    evaluations: evaluationService,
    optimizer: optimizerService,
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
      async appendBrief(command: {
        projectId: string;
        expectedRowVersion: number;
        brief: Record<string, unknown>;
        changeNote: string;
      }): Promise<ProjectSummary> {
        ownedProject(command.projectId);
        try {
          const validated = ProjectBriefPayloadSchema.parse(command.brief);
          // Pass the CALLER's expected row version, never the one just read from
          // live storage. Re-reading it here would make the comparison always
          // succeed, turning optimistic concurrency into decoration and leaving
          // the RevisionConflictError branch below unreachable.
          repository.appendBriefRevision(
            command.projectId,
            validated,
            command.expectedRowVersion,
            command.changeNote
          );
        } catch (error) {
          if (error instanceof RevisionConflictError) throw new ProjectConcurrencyError(error.message);
          if (error instanceof NotFoundError) throw new ProjectNotFoundError(error.message);
          throw error;
        }
        return summary(command.projectId);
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
    playbooks: {
      catalog(): PlaybookCatalogEntry[] {
        return allPlaybookSeeds.map(playbookEntry);
      },
      /**
       * Copies a seed playbook into a project as ordinary, fully editable prompts and a
       * workflow. The whole copy runs inside one SQLite transaction: a playbook either
       * lands complete or not at all, so a failure part-way through cannot strand prompt
       * templates that no workflow references.
       */
      async materialize(command: { projectId: string; playbookId: string }): Promise<MaterializedPlaybookView> {
        ownedProject(command.projectId);
        const seed = getPlaybookById(command.playbookId);
        if (seed === undefined) throw new PlaybookNotFoundError(`playbook not found: ${command.playbookId}`);

        const takenPromptNames = new Set(repository.listPromptTemplates(command.projectId).map((template) => template.name));
        const takenWorkflowNames = new Set(repository.listWorkflowTemplates(command.projectId).map((template) => template.name));

        const created = repository.sqlite.transaction(() => {
          // Seed prompt IDs are authoring-time labels, not storage IDs. Bind the workflow
          // to the IDs SQLite just assigned, or the workflow's prompt-scope check fails.
          const bindings = new Map<string, { templateId: string; versionId: string }>();
          const promptTemplateIds: string[] = [];
          for (const promptSeed of seed.prompts) {
            const record = repository.createPromptTemplate(command.projectId, promptSeed.spec, {
              name: uniqueLabel(promptSeed.spec.name, takenPromptNames),
              state: "draft",
              changeNote: `Seeded from playbook ${seed.id}@${seed.version}`,
            });
            bindings.set(promptSeed.id, { templateId: record.template.id, versionId: record.version.id });
            promptTemplateIds.push(record.template.id);
          }

          const spec = WorkflowSpecSchema.parse({
            ...structuredClone(seed.spec),
            name: uniqueLabel(seed.spec.name, takenWorkflowNames),
            steps: seed.spec.steps.map((step) => {
              const binding = step.promptTemplateId === null ? undefined : bindings.get(step.promptTemplateId);
              return {
                ...structuredClone(step),
                promptTemplateId: binding?.templateId ?? null,
                promptVersionId: binding?.versionId ?? null,
              };
            }),
          });
          const workflow = repository.createWorkflowTemplate(command.projectId, spec, {
            name: spec.name,
            description: seed.description,
            changeNote: `Seeded from playbook ${seed.id}@${seed.version}`,
          });
          return { workflowTemplateId: workflow.template.id, promptTemplateIds };
        })();

        return {
          playbook: playbookEntry(seed),
          workflow: workflowDetail(created.workflowTemplateId),
          prompts: created.promptTemplateIds.map((templateId) => promptSummary(ownedTemplate(templateId))),
        };
      },
    },
    providers: {
      async status(projectId?: string) {
        const configuration = configuredProviders();
        const profiles = configuration.profiles.map(profileView);
        const contexts = projectId ? repository.listContextManifests(ownedProject(projectId).id).map(contextView).reverse() : [];
        return {
          configured: !configuration.invalid && profiles.some((profile) => profile.configured),
          configurationValid: !configuration.invalid,
          handles: {
            openai: typeof environment.OPENAI_API_KEY === "string" && environment.OPENAI_API_KEY.trim().length > 0,
            anthropic: typeof environment.ANTHROPIC_API_KEY === "string" && environment.ANTHROPIC_API_KEY.trim().length > 0,
          },
          profiles,
          contexts,
        };
      },
      async plan(command: {
        promptVersionId: string;
        profileId: string;
        variables: Record<string, string>;
        contextManifestId: string | null;
        maxOutputTokens: number;
        approvedBudgetMicrousd: number;
      }): Promise<ProviderDispatchPlanView> {
        const configuration = configuredProviders();
        if (configuration.invalid || configuration.registry === null) throw new ProviderConfigurationError("Provider profiles are missing or invalid; dispatch is disabled.");
        const profile = configuration.profiles.find((candidate) => providerProfileId(candidate) === command.profileId);
        if (!profile) throw new ProviderConfigurationError("That provider model is not allowlisted.");
        if (!environment[profile.credential.environmentVariable]?.trim()) throw new ProviderConfigurationError("That provider is not configured on this server.");
        if (!Number.isSafeInteger(command.maxOutputTokens) || command.maxOutputTokens < 1 || command.maxOutputTokens > profile.maxOutputTokens) {
          throw new ProviderPlanError("Maximum output tokens exceed the selected profile.");
        }
        if (!Number.isSafeInteger(command.approvedBudgetMicrousd) || command.approvedBudgetMicrousd < 0) {
          throw new ProviderPlanError("The provider budget is invalid.");
        }
        const version = repository.getPromptVersion(command.promptVersionId);
        if (version === null) throw new PromptNotFoundError("Frozen prompt version not found.");
        const template = ownedTemplate(version.templateId);
        if (version.content.toolPolicy.mode !== "none" || version.content.toolPolicy.allowedTools.length > 0) {
          throw new ProviderPlanError("Provider tools are disabled for this dispatch surface.");
        }
        const manifest = command.contextManifestId === null ? null : repository.getContextManifest(command.contextManifestId);
        if (command.contextManifestId !== null) {
          const allowed = repository.listContextManifests(template.projectId).some((candidate) => candidate.id === command.contextManifestId);
          if (manifest === null || !allowed) throw new ProviderPlanError("Frozen context manifest is outside this project.");
        }
        if (version.content.contextPolicy.enabled !== (manifest !== null)) {
          throw new ProviderPlanError(version.content.contextPolicy.enabled
            ? "This prompt requires an exact frozen context manifest."
            : "This prompt does not permit context to be attached.");
        }
        const compiled = compilePrompt(
          version.content,
          { trusted: {}, data: command.variables },
          manifest ? compileManifest(manifest) : undefined,
        );
        const createdAt = currentInstant();
        const expiresAt = new Date(Date.parse(createdAt) + 5 * 60_000).toISOString();
        const plan = makeProviderDispatchPlan({
          schemaVersion: "1.0.0",
          provider: profile.provider,
          model: profile.model,
          prompt: { templateId: template.id, versionId: version.id, versionHash: version.contentHash },
          workflow: null,
          context: manifest ? { manifestId: manifest.id, manifestHash: manifest.id, itemHashes: manifest.items.toSorted((a, b) => a.order - b.order).map((item) => item.approvedExcerptHash) } : null,
          renderedDeveloperInstructions: compiled.instructionText,
          renderedUserInput: compiled.dataText,
          settings: {
            maxOutputTokens: command.maxOutputTokens,
            temperatureBps: profile.supportsTemperature ? version.content.modelConfig.temperatureBps : null,
            timeoutMs: 60_000,
          },
          tools: [],
          policy: { networkAccess: "provider_only", writeActions: "forbidden", rawResponseRetention: "forbidden" },
          ceilings: {
            maxInputTokens: profile.maxInputTokens,
            maxOutputTokens: command.maxOutputTokens,
            maxCostMicrousd: command.approvedBudgetMicrousd,
          },
        }, configuration.registry, { planId: newId(), createdAt, expiresAt });
        if (plan.estimate.maximumCostMicrousd > command.approvedBudgetMicrousd) {
          throw new ProviderPlanError("The maximum estimated cost exceeds the approved budget.");
        }
        const planArtifactId = registerProviderArtifact(template.projectId, "provider_dispatch_plan", canonicalJson(plan), "application/json");
        const requestArtifactId = registerProviderArtifact(template.projectId, "provider_dispatch_request", Buffer.from(providerRequestPreviewBytes(plan)).toString("utf8"), "application/json");
        const record = repository.createProviderDispatchPlan({
          projectId: template.projectId,
          plan,
          promptTemplateId: template.id,
          promptVersionId: version.id,
          contextManifestId: manifest?.id ?? null,
          planArtifactId,
          requestArtifactId,
        });
        return planView(record);
      },
      async execute(command: { planId: string; consentHash: string }): Promise<ProviderDispatchOutcomeView> {
        const record = repository.getProviderDispatchPlan(command.planId);
        if (record === null) throw new ProviderPlanError("Provider dispatch plan not found.");
        ownedProject(record.projectId);
        if (record.status !== "planned" || repository.getProviderDispatchOutcome(record.id) !== null) {
          throw new ProviderPlanError("That one-shot plan has already been used. Build a fresh review.");
        }
        const configuration = configuredProviders();
        if (configuration.invalid || configuration.registry === null) throw new ProviderConfigurationError("Provider configuration changed; build a fresh review.");
        const version = repository.getPromptVersion(record.plan.prompt.versionId);
        if (version === null || version.contentHash !== record.plan.prompt.versionHash) throw new ProviderPlanError("The frozen prompt binding no longer matches.");
        if (record.contextManifestId) {
          const manifest = repository.getContextManifest(record.contextManifestId);
          const hashes = manifest?.items.toSorted((a, b) => a.order - b.order).map((item) => item.approvedExcerptHash);
          if (!manifest || manifest.id !== record.plan.context?.manifestHash || canonicalJson(hashes) !== canonicalJson(record.plan.context.itemHashes)) {
            throw new ProviderPlanError("The frozen context binding no longer matches.");
          }
        }
        const { planId: _planId, createdAt, expiresAt, credential: _credential, renderedInstructionsHash: _instructionsHash,
          renderedInputHash: _inputHash, estimate: _estimate, consentHash: _consentHash, ...planInput } = record.plan;
        const refreshed = makeProviderDispatchPlan(planInput, configuration.registry, { planId: record.id, createdAt, expiresAt });
        if (providerDispatchPlanHash(refreshed) !== record.planHash) throw new ProviderPlanError("Provider profile or pricing changed; build a fresh review.");
        validateProviderDispatch({ plan: refreshed, presentedConsentHash: command.consentHash, outputContract: version.content.outputContract }, configuration.registry, currentInstant());
        repository.recordProviderDispatchConsent(record.id, record.rowVersion, {
          planHash: record.planHash, authorityRef: "local_user:provider_dispatch", actor: "local_user",
        });
        const started = Date.now();
        try {
          const result = await dispatchProvider({
            plan: refreshed,
            presentedConsentHash: command.consentHash,
            outputContract: version.content.outputContract,
          }, {
            registry: configuration.registry,
            transport: providerTransport,
            resolveCredential: (name) => environment[name],
            consumeConsent: (planId, consentHash) => repository.consumeProviderDispatchConsent(planId, consentHash),
            now: currentInstant,
          });
          const latencyMs = Math.max(0, Date.now() - started);
          let outputArtifactId: string | undefined;
          if (result.status === "succeeded") {
            outputArtifactId = registerProviderArtifact(record.projectId, "provider_dispatch_output", result.text, "text/plain");
          }
          const dispatching = repository.getProviderDispatchPlan(record.id);
          if (dispatching === null) throw new ProviderPlanError("Consumed dispatch plan is missing.");
          const completed = repository.completeProviderDispatch(record.id, dispatching.rowVersion, {
            status: result.status,
            latencyMs,
            providerOutcome: result,
            ...(outputArtifactId ? { outputArtifactId } : {}),
            event: {
              eventType: result.status === "succeeded" ? "response_received" : "dispatch_quarantined",
              safeDetails: { status: result.status, inputTokens: result.usage.inputTokens, outputTokens: result.usage.outputTokens, costMicrousd: result.costMicrousd },
            },
          });
          return providerOutcomeView(record.id, completed.outcome, result.status === "succeeded" ? result.text : null);
        } catch (error) {
          const dispatching = repository.getProviderDispatchPlan(record.id);
          if (dispatching?.status !== "dispatching") throw error;
          const providerError = error instanceof ProviderDispatchError
            ? error : new ProviderDispatchError("provider_failure", record.plan.provider, "Provider dispatch failed.", false);
          const latencyMs = Math.max(0, Date.now() - started);
          const completed = repository.completeProviderDispatch(record.id, dispatching.rowVersion, {
            status: "failed",
            latencyMs,
            errorCategory: "provider_dispatch",
            errorCode: providerError.code,
            retryable: providerError.retryable,
            safeMetadata: { provider: providerError.provider, httpStatus: providerError.httpStatus },
            event: { eventType: "dispatch_failed", safeDetails: { errorCode: providerError.code, retryable: providerError.retryable } },
          });
          return providerOutcomeView(record.id, completed.outcome, null);
        }
      },
    },
    async health() {
      repository.quickCheck();
      const configuration = configuredProviders();
      const providerConfigured = !configuration.invalid && configuration.profiles.some((profile) => {
        const value = environment[profile.credential.environmentVariable];
        return typeof value === "string" && value.trim().length > 0;
      });
      return { status: "ready" as const, mode: "local" as const, providerConfigured };
    },
    close(): void {
      repository.close();
    },
  };
}
