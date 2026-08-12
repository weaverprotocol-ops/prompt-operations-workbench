"use client";

import { type FormEvent, useEffect, useMemo, useState } from "react";

import { CandidateReviewQueue } from "./components/candidate-review-queue";
import { EvaluationLab } from "./components/evaluation-lab";
import { DomainPackReference } from "./components/domain-pack-reference";
import { GuidedIntake, type ConfirmedBriefPayload } from "./components/guided-intake";
import { PlaybookGallery, type MaterializedPlaybookResult } from "./components/playbook-gallery";
import { QuestionTree } from "./components/question-tree";
import type { QuestionNode } from "@pow/intake-engine";

type Sensitivity = "public" | "internal" | "confidential" | "restricted";
type Provider = "openai" | "claude" | "gemini";
type OutputKind = "text" | "markdown" | "json";

interface ProjectSummary {
  id: string;
  title: string;
  goal: string;
  sensitivity: Sensitivity;
  createdAt: string;
  updatedAt: string;
  /** Optimistic-concurrency token; echo back as `expectedRowVersion` when writing. */
  rowVersion: number;
}

interface PromptVariable {
  name: string;
  description: string;
  required: boolean;
  defaultValue?: string;
}

interface PromptSpec {
  objective: string;
  task: string;
  role: string;
  constraints: string[];
  variables: PromptVariable[];
  outputFormat: { kind: OutputKind; instructions: string };
}

interface PromptSummary {
  id: string;
  versionId: string;
  projectId: string;
  name: string;
  rowVersion: number;
  revisionNumber: number;
  updatedAt: string;
}

interface PromptVersion {
  id: string;
  revisionNumber: number;
  spec: PromptSpec;
  changeNote: string | null;
  createdAt: string;
}

interface PromptDiff {
  fromRevision: number;
  toRevision: number;
  changes: Array<{ path: string; before: string | null; after: string | null }>;
}

interface PromptDetail {
  template: PromptSummary;
  currentVersion: PromptVersion;
  history: PromptVersion[];
  diffs: PromptDiff[];
}

interface PromptPreview {
  provider: Provider;
  mode: "offline";
  rendered: string;
  unresolvedVariables: string[];
  warnings: string[];
}

type WorkflowStepType =
  | "user_input"
  | "context_select"
  | "llm_run"
  | "transform"
  | "schema_validate"
  | "evaluate"
  | "human_approval"
  | "export_artifact";

type RunStatus = "queued" | "running" | "awaiting_approval" | "succeeded" | "failed" | "cancelled";

interface WorkflowStepDraft {
  id: string;
  name: string;
  type: WorkflowStepType;
  dependsOn: string[];
  inputContract: { kind: "text" | "json"; description: string };
  outputContract: { kind: "text" | "json"; description: string };
  promptTemplateId: string | null;
  promptVersionId: string | null;
  inputMapping: string;
  optional: boolean;
  approvalRequired: boolean;
  timeoutMs: number;
  maxAttempts: number;
  costLimitMicrousd: number;
}

interface WorkflowSummary {
  id: string;
  projectId: string;
  name: string;
  rowVersion: number;
  revisionNumber: number;
  stepCount: number;
  updatedAt: string;
}

interface WorkflowDetail {
  template: WorkflowSummary;
  description: string;
  steps: WorkflowStepDraft[];
  history: Array<{ id: string; revisionNumber: number; changeNote: string; createdAt: string }>;
}

interface RunTraceEvent {
  id: string;
  stepId: string | null;
  type: string;
  message: string;
  status: string;
  createdAt: string;
  durationMs: number | null;
  tokenCount: number;
  costMicrousd: number;
}

interface RunArtifactView {
  id: string;
  stepId: string;
  name: string;
  mediaType: string;
  byteSize: number;
  contentHash: string;
  preview: string | null;
}

interface WorkflowRunView {
  id: string;
  workflowTemplateId: string;
  workflowVersionId: string;
  status: RunStatus;
  rowVersion: number;
  currentStepIndex: number | null;
  tokenTotal: number;
  costMicrousdTotal: number;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
  events: RunTraceEvent[];
  artifacts: RunArtifactView[];
  pendingApproval: { stepId: string; stepName: string } | null;
}

interface ProviderProfileView {
  id: string;
  label: string;
  provider: "openai" | "anthropic";
  model: string;
  inputMicrousdPerMillion: number;
  outputMicrousdPerMillion: number;
  configured: boolean;
}

interface ContextManifestView {
  id: string;
  itemCount: number;
  totalTokenEstimate: number;
  sensitivities: string[];
  items: Array<{ order: number; itemRevisionId: string; hash: string; sensitivity: string; tokenEstimate: number }>;
}

interface ProviderDispatchPlanView {
  planId: string;
  expiresAt: string;
  consentHash: string;
  profile: ProviderProfileView;
  prompt: { templateId: string; versionId: string; revisionNumber: number; name: string; contentHash: string };
  context: ContextManifestView | null;
  instructionText: string;
  dataText: string;
  requestPreview: string;
  settings: { estimatedInputTokens: number; maxInputTokens: number; maxOutputTokens: number; temperatureBps: number | null; tools: string[]; networkAccess: string };
  estimatedMaximumCostMicrousd: number;
  approvedBudgetMicrousd: number;
}

interface ProviderDispatchOutcomeView {
  planId: string;
  status: "succeeded" | "quarantined" | "failed";
  output: string | null;
  inputTokens: number;
  outputTokens: number;
  costMicrousd: number;
  latencyMs: number;
  finishReason: string | null;
  errorCode: string | null;
}

interface ApiError {
  error?: { code?: string; message?: string };
}

const emptySpec: PromptSpec = {
  objective: "",
  task: "",
  role: "",
  constraints: [],
  variables: [],
  outputFormat: { kind: "markdown", instructions: "" },
};

const stepLabels: Record<WorkflowStepType, string> = {
  user_input: "Collect input",
  context_select: "Select context",
  llm_run: "Run prompt locally",
  transform: "Transform result",
  schema_validate: "Validate structure",
  evaluate: "Evaluate quality",
  human_approval: "Human approval",
  export_artifact: "Export artifact",
};

const defaultStep = (type: WorkflowStepType, index: number): WorkflowStepDraft => ({
  id: `step_${index + 1}`,
  name: stepLabels[type],
  type,
  dependsOn: index === 0 ? [] : [`step_${index}`],
  inputContract: { kind: index === 0 ? "text" : "json", description: index === 0 ? "The user-approved run request." : "The dependency step's structured output." },
  outputContract: { kind: type === "export_artifact" ? "text" : "json", description: type === "human_approval" ? "An explicit approved or rejected decision." : type === "export_artifact" ? "An immutable local artifact reference." : "A structured local step result." },
  promptTemplateId: null,
  promptVersionId: null,
  inputMapping: index === 0 ? "run.input -> step.input" : `step_${index}.output -> step.input`,
  optional: false,
  approvalRequired: type === "human_approval",
  timeoutMs: type === "llm_run" ? 120_000 : 30_000,
  maxAttempts: type === "llm_run" ? 2 : 1,
  costLimitMicrousd: 0,
});

function formatDate(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? "Recently updated"
    : new Intl.DateTimeFormat(undefined, { dateStyle: "medium" }).format(date);
}

function apiMessage(payload: ApiError, fallback: string): string {
  return payload.error?.message ?? fallback;
}

function cloneSpec(spec: PromptSpec): PromptSpec {
  return {
    ...spec,
    constraints: [...spec.constraints],
    variables: spec.variables.map((variable) => ({ ...variable })),
    outputFormat: { ...spec.outputFormat },
  };
}

function cleanSpec(spec: PromptSpec): PromptSpec {
  return {
    objective: spec.objective.trim(),
    task: spec.task.trim(),
    role: spec.role.trim(),
    constraints: spec.constraints.map((item) => item.trim()).filter(Boolean),
    variables: spec.variables.map((variable) => ({
      name: variable.name.trim(),
      description: variable.description.trim(),
      required: variable.required,
      ...(variable.defaultValue?.trim() ? { defaultValue: variable.defaultValue.trim() } : {}),
    })),
    outputFormat: {
      kind: spec.outputFormat.kind,
      instructions: spec.outputFormat.instructions.trim(),
    },
  };
}

export default function CommandCenter() {
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [csrfToken, setCsrfToken] = useState("");
  const [loadState, setLoadState] = useState<"loading" | "ready" | "error">("loading");
  const [goal, setGoal] = useState("");
  const [title, setTitle] = useState("");
  const [sensitivity, setSensitivity] = useState<Sensitivity>("internal");
  const [savingProject, setSavingProject] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [messageIsError, setMessageIsError] = useState(false);

  const [selectedProjectId, setSelectedProjectId] = useState("");
  const [prompts, setPrompts] = useState<PromptSummary[]>([]);
  const [promptListState, setPromptListState] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const [selectedPrompt, setSelectedPrompt] = useState<PromptDetail | null>(null);
  const [promptName, setPromptName] = useState("");
  const [spec, setSpec] = useState<PromptSpec>(cloneSpec(emptySpec));
  const [constraintsText, setConstraintsText] = useState("");
  const [changeNote, setChangeNote] = useState("");
  const [savingPrompt, setSavingPrompt] = useState(false);
  const [studioMessage, setStudioMessage] = useState<string | null>(null);
  const [studioMessageIsError, setStudioMessageIsError] = useState(false);
  const [provider, setProvider] = useState<Provider>("openai");
  const [variableValues, setVariableValues] = useState<Record<string, string>>({});
  const [preview, setPreview] = useState<PromptPreview | null>(null);
  const [previewing, setPreviewing] = useState(false);

  const [workflows, setWorkflows] = useState<WorkflowSummary[]>([]);
  const [selectedWorkflow, setSelectedWorkflow] = useState<WorkflowDetail | null>(null);
  const [workflowName, setWorkflowName] = useState("");
  const [workflowDescription, setWorkflowDescription] = useState("");
  const [workflowSteps, setWorkflowSteps] = useState<WorkflowStepDraft[]>([]);
  const [workflowChangeNote, setWorkflowChangeNote] = useState("");
  const [runInput, setRunInput] = useState("Review the current project and produce a safe local demonstration.");
  const [currentRun, setCurrentRun] = useState<WorkflowRunView | null>(null);
  const [labBusy, setLabBusy] = useState(false);
  const [labMessage, setLabMessage] = useState<string | null>(null);
  const [labMessageIsError, setLabMessageIsError] = useState(false);

  const [providerProfiles, setProviderProfiles] = useState<ProviderProfileView[]>([]);
  const [providerHandles, setProviderHandles] = useState({ openai: false, anthropic: false });
  const [contextManifests, setContextManifests] = useState<ContextManifestView[]>([]);
  const [selectedProfileId, setSelectedProfileId] = useState("");
  const [dispatchContextId, setDispatchContextId] = useState("");
  const [dispatchBudgetMicrousd, setDispatchBudgetMicrousd] = useState(100_000);
  const [dispatchMaxOutputTokens, setDispatchMaxOutputTokens] = useState(2_048);
  const [dispatchPlan, setDispatchPlan] = useState<ProviderDispatchPlanView | null>(null);

  /**
   * Bumped whenever something outside the studio forms writes prompts or workflows —
   * copying a playbook creates both at once, and the lists are fetched per project, so
   * without this they would keep showing the pre-copy state until the project changed.
   */
  const [libraryVersion, setLibraryVersion] = useState(0);

  const [projectQuestions, setProjectQuestions] = useState<QuestionNode[]>([]);
  const [intakeCompleted, setIntakeCompleted] = useState(false);
  const [dispatchOutcome, setDispatchOutcome] = useState<ProviderDispatchOutcomeView | null>(null);
  const [dispatchConsent, setDispatchConsent] = useState(false);
  const [dispatchBusy, setDispatchBusy] = useState(false);
  const [dispatchMessage, setDispatchMessage] = useState<string | null>(null);
  const [dispatchMessageIsError, setDispatchMessageIsError] = useState(false);

  const selectedProject = useMemo(
    () => projects.find((project) => project.id === selectedProjectId),
    [projects, selectedProjectId],
  );

  useEffect(() => {
    const controller = new AbortController();
    async function bootstrap() {
      try {
        const response = await fetch("/api/v1/projects", {
          cache: "no-store",
          credentials: "same-origin",
          signal: controller.signal,
        });
        if (!response.ok) throw new Error("POW could not open its local workspace.");
        const payload = (await response.json()) as {
          projects: ProjectSummary[];
          csrfToken: string;
        };
        setProjects(payload.projects);
        setPromptListState(payload.projects.length > 0 ? "loading" : "idle");
        setSelectedProjectId(payload.projects[0]?.id ?? "");
        setCsrfToken(payload.csrfToken);
        setLoadState("ready");
      } catch (error) {
        if (controller.signal.aborted) return;
        setMessageIsError(true);
        setMessage(error instanceof Error ? error.message : "POW could not open its local workspace.");
        setLoadState("error");
      }
    }
    void bootstrap();
    return () => controller.abort();
  }, []);

  useEffect(() => {
    if (!selectedProjectId) return;
    const controller = new AbortController();
    fetch(`/api/v1/prompts?projectId=${encodeURIComponent(selectedProjectId)}`, {
      cache: "no-store",
      credentials: "same-origin",
      signal: controller.signal,
    })
      .then(async (response) => {
        const payload = (await response.json()) as { prompts?: PromptSummary[] } & ApiError;
        if (!response.ok || !payload.prompts) throw new Error(apiMessage(payload, "Prompts could not be opened."));
        setPrompts(payload.prompts);
        setPromptListState("ready");
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setPromptListState("error");
        setStudioMessageIsError(true);
        setStudioMessage(error instanceof Error ? error.message : "Prompts could not be opened.");
      });
    return () => controller.abort();
  }, [selectedProjectId, libraryVersion]);

  useEffect(() => {
    if (!selectedProjectId) return;
    const controller = new AbortController();
    fetch(`/api/v1/providers?projectId=${encodeURIComponent(selectedProjectId)}`, {
      cache: "no-store",
      credentials: "same-origin",
      signal: controller.signal,
    })
      .then(async (response) => {
        const payload = (await response.json()) as {
          handles?: { openai: boolean; anthropic: boolean };
          profiles?: ProviderProfileView[];
          contexts?: ContextManifestView[];
        } & ApiError;
        if (!response.ok || !payload.handles || !payload.profiles || !payload.contexts) {
          throw new Error(apiMessage(payload, "Provider configuration could not be checked."));
        }
        setProviderHandles(payload.handles);
        setProviderProfiles(payload.profiles);
        setContextManifests(payload.contexts);
        setSelectedProfileId((current) => current || payload.profiles?.find((profile) => profile.configured)?.id || "");
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setDispatchMessageIsError(true);
        setDispatchMessage(error instanceof Error ? error.message : "Provider configuration could not be checked.");
      });
    return () => controller.abort();
  }, [selectedProjectId]);

  useEffect(() => {
    if (!selectedProjectId) return;
    const controller = new AbortController();
    fetch(`/api/v1/workflows?projectId=${encodeURIComponent(selectedProjectId)}`, {
      cache: "no-store",
      credentials: "same-origin",
      signal: controller.signal,
    })
      .then(async (response) => {
        const payload = (await response.json()) as { workflows?: WorkflowSummary[] } & ApiError;
        if (!response.ok || !payload.workflows) throw new Error(apiMessage(payload, "Workflows could not be opened."));
        setWorkflows(payload.workflows);
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setLabMessageIsError(true);
        setLabMessage(error instanceof Error ? error.message : "Workflows could not be opened.");
      });
    return () => controller.abort();
  }, [selectedProjectId, libraryVersion]);

  async function createProject(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const normalizedGoal = goal.trim();
    if (!normalizedGoal || savingProject) return;
    setSavingProject(true);
    setMessage(null);
    setMessageIsError(false);
    try {
      const response = await fetch("/api/v1/projects", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json", "X-POW-CSRF": csrfToken },
        body: JSON.stringify({
          goal: normalizedGoal,
          ...(title.trim() ? { title: title.trim() } : {}),
          sensitivity,
        }),
      });
      const payload = (await response.json()) as { project?: ProjectSummary } & ApiError;
      if (!response.ok || !payload.project) throw new Error(apiMessage(payload, "The project was not created."));
      setProjects((current) => [payload.project as ProjectSummary, ...current]);
      setPrompts([]);
      setWorkflows([]);
      setPromptListState("loading");
      setSelectedPrompt(null);
      setSelectedWorkflow(null);
      setCurrentRun(null);
      setPreview(null);
      setSelectedProjectId(payload.project.id);
      setGoal("");
      setTitle("");
      setSensitivity("internal");
      setMessage(`Created “${payload.project.title}” locally.`);
    } catch (error) {
      setMessageIsError(true);
      setMessage(error instanceof Error ? error.message : "The project was not created.");
    } finally {
      setSavingProject(false);
    }
  }

  function startNewPrompt() {
    setSelectedPrompt(null);
    setPromptName("");
    setSpec(cloneSpec(emptySpec));
    setConstraintsText("");
    setChangeNote("");
    setVariableValues({});
    setPreview(null);
    setStudioMessage(null);
    invalidateDispatch();
  }

  function chooseProject(projectId: string) {
    if (projectId === selectedProjectId) return;
    setPrompts([]);
    setWorkflows([]);
    setPromptListState("loading");
    setSelectedPrompt(null);
    setSelectedWorkflow(null);
    setCurrentRun(null);
    setPreview(null);
    setStudioMessage(null);
    invalidateDispatch();
    setSelectedProjectId(projectId);
  }

  async function openPrompt(templateId: string) {
    setStudioMessage(null);
    setPreview(null);
    try {
      const response = await fetch(`/api/v1/prompts?templateId=${encodeURIComponent(templateId)}`, {
        cache: "no-store",
        credentials: "same-origin",
      });
      const payload = (await response.json()) as { prompt?: PromptDetail } & ApiError;
      if (!response.ok || !payload.prompt) throw new Error(apiMessage(payload, "That prompt could not be opened."));
      setSelectedPrompt(payload.prompt);
      setPromptName(payload.prompt.template.name);
      setSpec(cloneSpec(payload.prompt.currentVersion.spec));
      setConstraintsText(payload.prompt.currentVersion.spec.constraints.join("\n"));
      setChangeNote("");
      setVariableValues({});
      invalidateDispatch();
    } catch (error) {
      setStudioMessageIsError(true);
      setStudioMessage(error instanceof Error ? error.message : "That prompt could not be opened.");
    }
  }

  function assembledSpec(): PromptSpec {
    return cleanSpec({
      ...spec,
      constraints: constraintsText.split(/\r?\n/),
    });
  }

  async function savePrompt(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selectedProjectId || savingPrompt) return;
    setSavingPrompt(true);
    setStudioMessage(null);
    setStudioMessageIsError(false);
    const nextSpec = assembledSpec();
    const revising = Boolean(selectedPrompt);
    try {
      const requestBody = revising && selectedPrompt
        ? {
            action: "revise",
            templateId: selectedPrompt.template.id,
            expectedRowVersion: selectedPrompt.template.rowVersion,
            spec: nextSpec,
            changeNote: changeNote.trim(),
          }
        : {
            action: "create",
            projectId: selectedProjectId,
            name: promptName.trim(),
            spec: nextSpec,
          };
      const response = await fetch("/api/v1/prompts", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json", "X-POW-CSRF": csrfToken },
        body: JSON.stringify(requestBody),
      });
      const payload = (await response.json()) as { prompt?: PromptDetail } & ApiError;
      if (!response.ok || !payload.prompt) throw new Error(apiMessage(payload, "The prompt was not saved."));
      setSelectedPrompt(payload.prompt);
      setPromptName(payload.prompt.template.name);
      setSpec(cloneSpec(payload.prompt.currentVersion.spec));
      setConstraintsText(payload.prompt.currentVersion.spec.constraints.join("\n"));
      setChangeNote("");
      setPrompts((current) => [
        payload.prompt!.template,
        ...current.filter((item) => item.id !== payload.prompt!.template.id),
      ]);
      setStudioMessage(revising ? "Revision saved locally." : "Prompt created locally.");
    } catch (error) {
      setStudioMessageIsError(true);
      setStudioMessage(error instanceof Error ? error.message : "The prompt was not saved.");
    } finally {
      setSavingPrompt(false);
    }
  }

  async function renderPreview() {
    if (previewing) return;
    setPreviewing(true);
    setStudioMessage(null);
    setStudioMessageIsError(false);
    try {
      const response = await fetch("/api/v1/prompts", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json", "X-POW-CSRF": csrfToken },
        body: JSON.stringify({ action: "preview", spec: assembledSpec(), provider, variables: variableValues }),
      });
      const payload = (await response.json()) as { preview?: PromptPreview } & ApiError;
      if (!response.ok || !payload.preview) throw new Error(apiMessage(payload, "The preview could not be rendered."));
      setPreview(payload.preview);
    } catch (error) {
      setStudioMessageIsError(true);
      setStudioMessage(error instanceof Error ? error.message : "The preview could not be rendered.");
    } finally {
      setPreviewing(false);
    }
  }

  function updateVariable(index: number, patch: Partial<PromptVariable>) {
    setSpec((current) => ({
      ...current,
      variables: current.variables.map((variable, variableIndex) =>
        variableIndex === index ? { ...variable, ...patch } : variable,
      ),
    }));
    setPreview(null);
  }

  function newWorkflow() {
    setSelectedWorkflow(null);
    setWorkflowName("");
    setWorkflowDescription("");
    setWorkflowSteps([]);
    setWorkflowChangeNote("");
    setCurrentRun(null);
    setLabMessage(null);
  }

  async function openWorkflow(templateId: string) {
    setLabBusy(true);
    setLabMessage(null);
    try {
      const response = await fetch(`/api/v1/workflows?workflowId=${encodeURIComponent(templateId)}`, {
        cache: "no-store",
        credentials: "same-origin",
      });
      const payload = (await response.json()) as { workflow?: WorkflowDetail } & ApiError;
      if (!response.ok || !payload.workflow) throw new Error(apiMessage(payload, "That workflow could not be opened."));
      setSelectedWorkflow(payload.workflow);
      setWorkflowName(payload.workflow.template.name);
      setWorkflowDescription(payload.workflow.description);
      setWorkflowSteps(payload.workflow.steps);
      setWorkflowChangeNote("");
      setCurrentRun(null);
    } catch (error) {
      setLabMessageIsError(true);
      setLabMessage(error instanceof Error ? error.message : "That workflow could not be opened.");
    } finally {
      setLabBusy(false);
    }
  }

  function updateWorkflowStep(index: number, patch: Partial<WorkflowStepDraft>) {
    setWorkflowSteps((current) => current.map((step, stepIndex) => stepIndex === index ? { ...step, ...patch } : step));
  }

  function addWorkflowStep(type: WorkflowStepType) {
    setWorkflowSteps((current) => {
      const ids = new Set(current.map((step) => step.id));
      let ordinal = current.length + 1;
      while (ids.has(`step_${ordinal}`)) ordinal += 1;
      const next = defaultStep(type, ordinal - 1);
      const dependency = current.at(-1)?.id;
      return [...current, {
        ...next,
        dependsOn: dependency ? [dependency] : [],
        inputMapping: dependency ? `${dependency}.output -> step.input` : "run.input -> step.input",
      }];
    });
  }

  async function saveWorkflow(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selectedProjectId || labBusy || workflowSteps.length === 0) return;
    setLabBusy(true);
    setLabMessage(null);
    setLabMessageIsError(false);
    try {
      const revising = Boolean(selectedWorkflow);
      const body = revising && selectedWorkflow
        ? {
            action: "reviseWorkflow",
            workflowId: selectedWorkflow.template.id,
            expectedRowVersion: selectedWorkflow.template.rowVersion,
            changeNote: workflowChangeNote.trim(),
            name: workflowName.trim(),
            description: workflowDescription.trim(),
            steps: workflowSteps,
          }
        : {
            action: "createWorkflow",
            projectId: selectedProjectId,
            name: workflowName.trim(),
            description: workflowDescription.trim(),
            steps: workflowSteps,
          };
      const response = await fetch("/api/v1/workflows", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json", "X-POW-CSRF": csrfToken },
        body: JSON.stringify(body),
      });
      const payload = (await response.json()) as { workflow?: WorkflowDetail } & ApiError;
      if (!response.ok || !payload.workflow) throw new Error(apiMessage(payload, "The workflow was not saved."));
      setSelectedWorkflow(payload.workflow);
      setWorkflowSteps(payload.workflow.steps);
      setWorkflowChangeNote("");
      setWorkflows((current) => [
        payload.workflow!.template,
        ...current.filter((workflow) => workflow.id !== payload.workflow!.template.id),
      ]);
      setLabMessage(revising ? "Workflow revision saved locally." : "Workflow created locally.");
    } catch (error) {
      setLabMessageIsError(true);
      setLabMessage(error instanceof Error ? error.message : "The workflow was not saved.");
    } finally {
      setLabBusy(false);
    }
  }

  async function startLocalRun() {
    if (!selectedWorkflow || labBusy) return;
    setLabBusy(true);
    setLabMessage(null);
    setLabMessageIsError(false);
    try {
      const response = await fetch("/api/v1/workflows", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json", "X-POW-CSRF": csrfToken },
        body: JSON.stringify({
          action: "startRun",
          workflowId: selectedWorkflow.template.id,
          input: { request: runInput.trim() },
        }),
      });
      const payload = (await response.json()) as { run?: WorkflowRunView } & ApiError;
      if (!response.ok || !payload.run) throw new Error(apiMessage(payload, "The local run could not start."));
      setCurrentRun(payload.run);
      setLabMessage(payload.run.status === "awaiting_approval" ? "Run paused for your approval." : "Local mock run finished.");
    } catch (error) {
      setLabMessageIsError(true);
      setLabMessage(error instanceof Error ? error.message : "The local run could not start.");
    } finally {
      setLabBusy(false);
    }
  }

  async function commandRun(command: "approve" | "reject" | "cancel" | "resume") {
    if (!currentRun || labBusy) return;
    setLabBusy(true);
    setLabMessage(null);
    setLabMessageIsError(false);
    try {
      const response = await fetch("/api/v1/workflows", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json", "X-POW-CSRF": csrfToken },
        body: JSON.stringify({ action: command, runId: currentRun.id, expectedRowVersion: currentRun.rowVersion }),
      });
      const payload = (await response.json()) as { run?: WorkflowRunView } & ApiError;
      if (!response.ok || !payload.run) throw new Error(apiMessage(payload, "The run command was not applied."));
      setCurrentRun(payload.run);
      setLabMessage(`Run is now ${payload.run.status.replaceAll("_", " ")}.`);
    } catch (error) {
      setLabMessageIsError(true);
      setLabMessage(error instanceof Error ? error.message : "The run command was not applied.");
    } finally {
      setLabBusy(false);
    }
  }

  function invalidateDispatch() {
    setDispatchPlan(null);
    setDispatchOutcome(null);
    setDispatchConsent(false);
    setDispatchMessage(null);
  }

  async function buildDispatchPlan() {
    if (!selectedPrompt || !selectedProfileId || dispatchBusy) return;
    setDispatchBusy(true);
    setDispatchMessage(null);
    setDispatchMessageIsError(false);
    setDispatchConsent(false);
    setDispatchOutcome(null);
    try {
      const values = Object.fromEntries(selectedPrompt.currentVersion.spec.variables.map((variable) => [
        variable.name,
        variableValues[variable.name] ?? variable.defaultValue ?? "",
      ]));
      const response = await fetch("/api/v1/providers", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json", "X-POW-CSRF": csrfToken },
        body: JSON.stringify({
          action: "plan",
          promptVersionId: selectedPrompt.currentVersion.id,
          profileId: selectedProfileId,
          variables: values,
          contextManifestId: dispatchContextId || null,
          maxOutputTokens: dispatchMaxOutputTokens,
          approvedBudgetMicrousd: dispatchBudgetMicrousd,
        }),
      });
      const payload = (await response.json()) as { plan?: ProviderDispatchPlanView } & ApiError;
      if (!response.ok || !payload.plan) throw new Error(apiMessage(payload, "The exact-send review could not be built."));
      setDispatchPlan(payload.plan);
      setDispatchMessage("Exact-send review created. Nothing has been sent.");
    } catch (error) {
      setDispatchMessageIsError(true);
      setDispatchMessage(error instanceof Error ? error.message : "The exact-send review could not be built.");
    } finally {
      setDispatchBusy(false);
    }
  }

  async function executeDispatch() {
    if (!dispatchPlan || !dispatchConsent || dispatchBusy) return;
    setDispatchBusy(true);
    setDispatchMessage(null);
    setDispatchMessageIsError(false);
    try {
      const response = await fetch("/api/v1/providers", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json", "X-POW-CSRF": csrfToken },
        body: JSON.stringify({ action: "execute", planId: dispatchPlan.planId, consentHash: dispatchPlan.consentHash }),
      });
      const payload = (await response.json()) as { outcome?: ProviderDispatchOutcomeView } & ApiError;
      if (!response.ok || !payload.outcome) throw new Error(apiMessage(payload, "Provider dispatch did not complete."));
      setDispatchOutcome(payload.outcome);
      setDispatchConsent(false);
      setDispatchMessage(payload.outcome.status === "succeeded" ? "Provider dispatch completed and was recorded." : payload.outcome.status === "quarantined" ? "Provider response exceeded the approved ceiling. Output was withheld and the outcome was quarantined." : "Provider dispatch failed safely and was recorded.");
    } catch (error) {
      setDispatchConsent(false);
      setDispatchPlan(null);
      setDispatchMessageIsError(true);
      setDispatchMessage(error instanceof Error ? error.message : "Provider dispatch did not complete. Build a fresh review before retrying.");
    } finally {
      setDispatchBusy(false);
    }
  }

  async function handleBriefConfirmed(briefPayload: ConfirmedBriefPayload): Promise<void> {
    if (!selectedProject || !csrfToken) {
      setMessage("Cannot save brief: missing project or session.");
      setMessageIsError(true);
      return;
    }

    try {
      const response = await fetch("/api/v1/projects", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json", "X-POW-CSRF": csrfToken },
        body: JSON.stringify({
          action: "appendBrief",
          projectId: selectedProject.id,
          expectedRowVersion: selectedProject.rowVersion,
          brief: briefPayload,
          changeNote: "Guided intake completed",
        }),
      });

      const payload = (await response.json()) as { project?: ProjectSummary } & { error?: { message?: string } };

      if (!response.ok || !payload.project) {
        const error = payload.error?.message || "The brief could not be saved.";
        throw new Error(error);
      }

      // Update the selected project with new row version
      setProjects((current) =>
        current.map((p) => (p.id === selectedProject.id ? payload.project! : p))
      );

      setIntakeCompleted(true);
      setMessage("Brief saved. You can now refine it in Prompt Studio.");
      setMessageIsError(false);
    } catch (error) {
      setMessage(
        error instanceof Error
          ? error.message
          : "The brief could not be saved. Please try again."
      );
      setMessageIsError(true);
    }
  }

  function handlePlaybookMaterialized(result: MaterializedPlaybookResult): void {
    setLibraryVersion((current) => current + 1);
    void openWorkflow(result.workflowTemplateId);
  }

  return (
    <main id="main-content" className="command-center">
      <section className="hero" aria-labelledby="welcome-heading">
        <div className="eyebrow">Your private workbench</div>
        <h1 id="welcome-heading">What are you trying to get done?</h1>
        <p className="hero-copy">Start with the outcome in your own words. POW preserves it locally—nothing is sent anywhere.</p>

        <form className="goal-card" onSubmit={createProject}>
          <div className="field field-wide">
            <label htmlFor="goal">Your goal</label>
            <textarea id="goal" rows={4} maxLength={4000} required value={goal} onChange={(event) => setGoal(event.target.value)} placeholder="For example: Review our launch plan and identify the decisions that still need evidence." />
            <small>Use plain language. You can refine the brief later.</small>
          </div>
          <details className="project-options">
            <summary>Add a title and privacy label</summary>
            <div className="option-grid">
              <div className="field">
                <label htmlFor="title">Project title <span>Optional</span></label>
                <input id="title" maxLength={200} value={title} onChange={(event) => setTitle(event.target.value)} placeholder="POW will suggest one from your goal" />
              </div>
              <div className="field">
                <label htmlFor="sensitivity">Privacy label</label>
                <select id="sensitivity" value={sensitivity} onChange={(event) => setSensitivity(event.target.value as Sensitivity)}>
                  <option value="public">Public</option><option value="internal">Internal</option><option value="confidential">Confidential</option><option value="restricted">Restricted</option>
                </select>
              </div>
            </div>
          </details>
          <div className="goal-actions">
            <p><span aria-hidden="true">●</span> Saved only on this device</p>
            <button className="primary-button" type="submit" disabled={savingProject || !goal.trim() || !csrfToken}>{savingProject ? "Creating project…" : "Start a project"}</button>
          </div>
        </form>
        {message ? <div className={`message ${messageIsError ? "message-error" : ""}`} role={messageIsError ? "alert" : "status"}>{message}</div> : null}
      </section>

      <section className="workspace-section" aria-labelledby="projects-heading">
        <div className="section-heading"><div><div className="eyebrow">Continue your work</div><h2 id="projects-heading">Recent projects</h2></div><span className="count-label">{projects.length} local</span></div>
        {loadState === "loading" ? <div className="state-card" role="status"><span className="spinner" aria-hidden="true" />Opening your local workspace…</div> : null}
        {loadState === "error" ? <div className="state-card error-state"><strong>Workspace unavailable</strong><p>Your draft was not changed. Restart POW, then reload this page.</p></div> : null}
        {loadState === "ready" && projects.length === 0 ? <div className="empty-state"><div className="empty-icon" aria-hidden="true">01</div><div><h3>Your first project starts above</h3><p>Create a project before opening Prompt Studio.</p></div></div> : null}
        {projects.length > 0 ? (
          <ul className="project-grid">
            {projects.map((project) => (
              <li className={`project-card ${project.id === selectedProjectId ? "project-card-selected" : ""}`} key={project.id}>
                <button className="project-select" type="button" onClick={() => chooseProject(project.id)} aria-pressed={project.id === selectedProjectId}>
                  <span className="project-card-topline"><span className={`sensitivity sensitivity-${project.sensitivity}`}>{project.sensitivity}</span><time dateTime={project.updatedAt}>{formatDate(project.updatedAt)}</time></span>
                  <strong>{project.title}</strong><span className="project-goal">{project.goal}</span><span className="next-step">{project.id === selectedProjectId ? "Open in Prompt Studio" : "Select project"}</span>
                </button>
              </li>
            ))}
          </ul>
        ) : null}
      </section>

      {selectedProject && !intakeCompleted && (
        <GuidedIntake
          selectedProjectId={selectedProject.id}
          csrfToken={csrfToken}
          onBriefConfirmed={handleBriefConfirmed}
        />
      )}

      {selectedProject && intakeCompleted && projectQuestions.length > 0 && (
        <QuestionTree
          projectId={selectedProject.id}
          questions={projectQuestions}
          onQuestionsChange={setProjectQuestions}
        />
      )}

      <PlaybookGallery
        selectedProjectId={selectedProjectId}
        selectedProjectTitle={selectedProject?.title ?? ""}
        csrfToken={csrfToken}
        onMaterialized={handlePlaybookMaterialized}
      />

      <section className="studio-section" aria-labelledby="studio-heading">
        <div className="studio-heading">
          <div><div className="eyebrow">Milestone 2</div><h2 id="studio-heading">Prompt Studio</h2><p>Design, preview, and revise reusable prompts without making a provider call.</p></div>
          <div className="offline-badge"><span aria-hidden="true">○</span><strong>Offline preview</strong><small>No AI provider connected</small></div>
        </div>

        {!selectedProject ? <div className="state-card"><strong>Create or select a project to begin.</strong></div> : (
          <div className="studio-shell">
            <aside className="prompt-library" aria-label="Prompt library">
              <div className="library-heading"><div><small>Selected project</small><strong>{selectedProject.title}</strong></div><button type="button" className="secondary-button" onClick={startNewPrompt}>New prompt</button></div>
              {promptListState === "loading" ? <p className="quiet-state" role="status">Opening prompts…</p> : null}
              {promptListState === "error" ? <p className="quiet-state error-copy">Prompts are unavailable. Your drafts were not changed.</p> : null}
              {promptListState === "ready" && prompts.length === 0 ? <p className="quiet-state">No prompts yet. Build the first one in the studio.</p> : null}
              {prompts.length > 0 ? <ul className="prompt-list">{prompts.map((prompt) => <li key={prompt.id}><button type="button" className={selectedPrompt?.template.id === prompt.id ? "active" : ""} onClick={() => void openPrompt(prompt.id)}><strong>{prompt.name}</strong><span>Revision {prompt.revisionNumber} · {formatDate(prompt.updatedAt)}</span></button></li>)}</ul> : null}
            </aside>

            <div className="studio-workspace">
              <form className="prompt-form" onSubmit={savePrompt}>
                <div className="form-title"><div><small>{selectedPrompt ? `Editing revision ${selectedPrompt.template.revisionNumber}` : "New prompt"}</small><h3>{selectedPrompt ? promptName : "Build the instructions"}</h3></div>{selectedPrompt ? <button type="button" className="text-button" onClick={startNewPrompt}>Start fresh</button> : null}</div>
                <div className="field"><label htmlFor="prompt-name">Prompt name</label><input id="prompt-name" maxLength={200} required disabled={Boolean(selectedPrompt)} value={promptName} onChange={(event) => setPromptName(event.target.value)} placeholder="Launch plan reviewer" /></div>
                <div className="field"><label htmlFor="objective">Objective</label><textarea id="objective" rows={3} maxLength={4000} required value={spec.objective} onChange={(event) => setSpec((current) => ({ ...current, objective: event.target.value }))} placeholder="What should a successful answer accomplish?" /></div>
                <div className="field"><label htmlFor="task">Task instructions</label><textarea id="task" rows={6} maxLength={12000} required value={spec.task} onChange={(event) => setSpec((current) => ({ ...current, task: event.target.value }))} placeholder="Describe the work in the order it should happen." /></div>
                <div className="field"><label htmlFor="role">Role or point of view <span>Optional</span></label><textarea id="role" rows={2} maxLength={2000} value={spec.role} onChange={(event) => setSpec((current) => ({ ...current, role: event.target.value }))} placeholder="For example: Act as a rigorous product launch reviewer." /></div>
                <div className="field"><label htmlFor="constraints">Boundaries <span>One per line</span></label><textarea id="constraints" rows={4} maxLength={16000} value={constraintsText} onChange={(event) => setConstraintsText(event.target.value)} placeholder={"Use only the supplied evidence\nFlag uncertainty clearly\nDo not invent dates"} /></div>

                <fieldset className="variable-builder"><legend>Variables</legend><p>Give reusable inputs simple names, such as <code>audience</code> or <code>launch_date</code>.</p>
                  {spec.variables.map((variable, index) => <div className="variable-row" key={index}>
                    <div className="field"><label htmlFor={`variable-name-${index}`}>Name</label><input id={`variable-name-${index}`} value={variable.name} maxLength={64} pattern="[a-z][a-z0-9_]{0,63}" title="Use lowercase letters, numbers, and underscores; start with a letter." required onChange={(event) => updateVariable(index, { name: event.target.value })} placeholder="audience" /></div>
                    <div className="field variable-description"><label htmlFor={`variable-description-${index}`}>What it means</label><input id={`variable-description-${index}`} value={variable.description} maxLength={500} required onChange={(event) => updateVariable(index, { description: event.target.value })} placeholder="Who will read the result" /></div>
                    <label className="check-field"><input type="checkbox" checked={variable.required} onChange={(event) => updateVariable(index, { required: event.target.checked })} />Required</label>
                    <button type="button" className="remove-button" aria-label={`Remove variable ${variable.name || index + 1}`} onClick={() => setSpec((current) => ({ ...current, variables: current.variables.filter((_, variableIndex) => variableIndex !== index) }))}>Remove</button>
                  </div>)}
                  <button type="button" className="secondary-button add-variable" disabled={spec.variables.length >= 32} onClick={() => setSpec((current) => ({ ...current, variables: [...current.variables, { name: "", description: "", required: true }] }))}>Add variable</button>
                </fieldset>

                <div className="output-grid"><div className="field"><label htmlFor="output-kind">Output format</label><select id="output-kind" value={spec.outputFormat.kind} onChange={(event) => setSpec((current) => ({ ...current, outputFormat: { ...current.outputFormat, kind: event.target.value as OutputKind } }))}><option value="text">Plain text</option><option value="markdown">Structured Markdown</option><option value="json">JSON</option></select></div><div className="field"><label htmlFor="output-instructions">Format details <span>Optional</span></label><input id="output-instructions" maxLength={4000} value={spec.outputFormat.instructions} onChange={(event) => setSpec((current) => ({ ...current, outputFormat: { ...current.outputFormat, instructions: event.target.value } }))} placeholder="For example: Use a decision table and short action list" /></div></div>
                {selectedPrompt ? <div className="field"><label htmlFor="change-note">What changed?</label><input id="change-note" maxLength={500} required value={changeNote} onChange={(event) => setChangeNote(event.target.value)} placeholder="Clarified the evidence rules" /></div> : null}
                <div className="form-actions"><span>Every save creates an immutable revision.</span><button className="primary-button" type="submit" disabled={savingPrompt || !csrfToken || !promptName.trim() || !spec.objective.trim() || !spec.task.trim() || Boolean(selectedPrompt && !changeNote.trim())}>{savingPrompt ? "Saving…" : selectedPrompt ? "Save new revision" : "Create prompt"}</button></div>
              </form>

              {studioMessage ? <div className={`message ${studioMessageIsError ? "message-error" : ""}`} role={studioMessageIsError ? "alert" : "status"}>{studioMessage}</div> : null}

              <section className="preview-panel" aria-labelledby="preview-heading">
                <div className="panel-heading"><div><small>Provider-shaped, still offline</small><h3 id="preview-heading">Rendered preview</h3></div><select aria-label="Preview provider" value={provider} onChange={(event) => { setProvider(event.target.value as Provider); setPreview(null); }}><option value="openai">OpenAI</option><option value="claude">Claude</option><option value="gemini">Gemini</option></select></div>
                {spec.variables.length > 0 ? <div className="preview-variables">{spec.variables.filter((variable) => variable.name.trim()).map((variable, index) => <div className="field" key={index}><label htmlFor={`preview-variable-${index}`}>{variable.name}{variable.required ? " *" : ""}</label><input id={`preview-variable-${index}`} value={variableValues[variable.name] ?? variable.defaultValue ?? ""} onChange={(event) => { setVariableValues((current) => ({ ...current, [variable.name]: event.target.value })); invalidateDispatch(); }} placeholder={variable.description || "Preview value"} /></div>)}</div> : null}
                <div className="preview-action"><p><strong>No request will be sent.</strong> This shows the exact provider-specific message POW would prepare.</p><button type="button" className="secondary-button" onClick={() => void renderPreview()} disabled={previewing || !spec.objective.trim() || !spec.task.trim()}>{previewing ? "Rendering…" : "Render offline preview"}</button></div>
                {preview ? <div className="preview-result"><div className="preview-meta"><span>{preview.provider} · {preview.mode}</span>{preview.unresolvedVariables.length > 0 ? <span className="warning">Missing: {preview.unresolvedVariables.join(", ")}</span> : <span>All variables resolved</span>}</div>{preview.warnings.length > 0 ? <ul className="warning-list">{preview.warnings.map((warning) => <li key={warning}>{warning}</li>)}</ul> : null}<pre>{preview.rendered}</pre></div> : <div className="preview-empty">Choose a provider, add any sample values, then render a safe local preview.</div>}
              </section>

              {selectedPrompt ? <section className="history-panel" aria-labelledby="history-heading"><div className="panel-heading"><div><small>Immutable record</small><h3 id="history-heading">Version history</h3></div><span className="count-label">{selectedPrompt.history.length} revisions</span></div><ol className="history-list">{selectedPrompt.history.map((version) => <li key={version.id}><span className="revision-number">{version.revisionNumber}</span><div><strong>{version.changeNote ?? "Initial prompt"}</strong><time dateTime={version.createdAt}>{formatDate(version.createdAt)}</time></div></li>)}</ol>{selectedPrompt.diffs.length > 0 ? <div className="diff-list"><h4>What changed</h4>{selectedPrompt.diffs.map((diff) => <details key={`${diff.fromRevision}-${diff.toRevision}`}><summary>Revision {diff.fromRevision} → {diff.toRevision} · {diff.changes.length} changes</summary><ul>{diff.changes.map((change, index) => <li key={`${change.path}-${index}`}><strong>{change.path}</strong><span className="diff-before">− {change.before ?? "Not set"}</span><span className="diff-after">+ {change.after ?? "Removed"}</span></li>)}</ul></details>)}</div> : null}</section> : null}
            </div>
          </div>
        )}
      </section>

      <aside className="privacy-note" aria-label="Milestone 2 privacy status"><span className="privacy-icon" aria-hidden="true">⌂</span><div><strong>Local Prompt Studio</strong><p>Provider choices affect preview formatting only. No credentials, telemetry, remote media, cloud sync, or model calls are enabled.</p></div></aside>
      <section className="run-lab-section" aria-labelledby="run-lab-heading">
        <div className="studio-heading">
          <div><div className="eyebrow">Milestone 3</div><h2 id="run-lab-heading">Workflow Builder &amp; Run Lab</h2><p>Connect prompts into a governed sequence, then watch a deterministic local mock explain every step.</p></div>
          <div className="offline-badge"><span aria-hidden="true">▷</span><strong>Local mock runner</strong><small>Zero provider calls · $0 external spend</small></div>
        </div>
        {!selectedProject ? <div className="state-card"><strong>Select a project before building a workflow.</strong></div> : <div className="run-lab-shell">
          <aside className="workflow-library" aria-label="Workflow library">
            <div className="library-heading"><div><small>Selected project</small><strong>{selectedProject.title}</strong></div><button type="button" className="secondary-button" onClick={newWorkflow}>New workflow</button></div>
            {workflows.length === 0 ? <p className="quiet-state">No workflows yet. Build a clear sequence on the right.</p> : <ul className="prompt-list">{workflows.map((workflow) => <li key={workflow.id}><button type="button" className={selectedWorkflow?.template.id === workflow.id ? "active" : ""} onClick={() => void openWorkflow(workflow.id)}><strong>{workflow.name}</strong><span>{workflow.stepCount} steps · Revision {workflow.revisionNumber}</span></button></li>)}</ul>}
            <div className="run-state-key" aria-label="Possible run states"><small>Run states</small>{(["queued", "running", "awaiting_approval", "succeeded", "failed", "cancelled"] as RunStatus[]).map((status) => <span key={status} className={`run-status run-status-${status}`}>{status.replaceAll("_", " ")}</span>)}</div>
            <p className="decision-cues">Timeline decisions remain visible as <strong>paused</strong>, <strong>approved</strong>, <strong>rejected</strong>, <strong>failed</strong>, or <strong>completed</strong>.</p>
          </aside>
          <div className="run-lab-workspace">
            <form className="workflow-builder" onSubmit={saveWorkflow}>
              <div className="form-title"><div><small>{selectedWorkflow ? `Editing revision ${selectedWorkflow.template.revisionNumber}` : "New sequential workflow"}</small><h3>{selectedWorkflow ? workflowName : "Build the run path"}</h3></div>{selectedWorkflow ? <button className="text-button" type="button" onClick={newWorkflow}>Start fresh</button> : null}</div>
              <div className="workflow-meta-grid"><div className="field"><label htmlFor="workflow-name">Workflow name</label><input id="workflow-name" maxLength={200} required disabled={Boolean(selectedWorkflow)} value={workflowName} onChange={(event) => setWorkflowName(event.target.value)} placeholder="Evidence review pipeline" />{selectedWorkflow ? <small>The workflow identity stays fixed; save a new workflow to use another name.</small> : null}</div><div className="field"><label htmlFor="workflow-description">Outcome</label><input id="workflow-description" maxLength={1000} value={workflowDescription} onChange={(event) => setWorkflowDescription(event.target.value)} placeholder="What this sequence reliably produces" /></div></div>
              <ol className="workflow-step-list">{workflowSteps.map((step, index) => <li className="workflow-step" key={`${step.id}-${index}`}>
                <div className="step-rail"><span>{index + 1}</span>{index < workflowSteps.length - 1 ? <i aria-hidden="true" /> : null}</div>
                <div className="step-card">
                  <div className="step-card-heading"><div><span className="step-type">{stepLabels[step.type]}</span><strong>{step.name || `Step ${index + 1}`}</strong></div><button type="button" className="remove-button" onClick={() => setWorkflowSteps((current) => current.filter((_, stepIndex) => stepIndex !== index))}>Remove</button></div>
                  <div className="step-grid"><div className="field"><label htmlFor={`step-name-${index}`}>Step name</label><input id={`step-name-${index}`} maxLength={120} value={step.name} onChange={(event) => updateWorkflowStep(index, { name: event.target.value })} /></div><div className="field"><label htmlFor={`step-type-${index}`}>Step type</label><select id={`step-type-${index}`} value={step.type} onChange={(event) => { const type = event.target.value as WorkflowStepType; updateWorkflowStep(index, { type, approvalRequired: type === "human_approval", ...(type === "llm_run" ? {} : { promptTemplateId: null, promptVersionId: null }) }); }}>{Object.entries(stepLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></div></div>
                  {step.type === "llm_run" ? <div className="field"><label htmlFor={`step-prompt-${index}`}>Frozen prompt revision</label><select id={`step-prompt-${index}`} required value={step.promptTemplateId ?? ""} onChange={(event) => { const prompt = prompts.find((item) => item.id === event.target.value); updateWorkflowStep(index, { promptTemplateId: prompt?.id ?? null, promptVersionId: prompt?.versionId ?? null }); }}><option value="">Choose a prompt revision</option>{prompts.map((prompt) => <option key={prompt.id} value={prompt.id}>{prompt.name} · immutable revision {prompt.revisionNumber}</option>)}</select><small>{step.promptVersionId ? `Bound version: ${step.promptVersionId}` : "The saved workflow binds the exact immutable version, not the moving prompt."}</small></div> : null}
                  <div className="field"><label htmlFor={`step-map-${index}`}>Field mapping</label><input id={`step-map-${index}`} maxLength={500} value={step.inputMapping} onChange={(event) => updateWorkflowStep(index, { inputMapping: event.target.value })} /></div>
                  <div className="step-contract"><label><small>Depends on (step IDs)</small><input value={step.dependsOn.join(", ")} onChange={(event) => updateWorkflowStep(index, { dependsOn: event.target.value.split(",").map((item) => item.trim()).filter(Boolean) })} placeholder="None — uses run input" /></label><label><small>Input contract</small><select value={step.inputContract.kind} onChange={(event) => updateWorkflowStep(index, { inputContract: { ...step.inputContract, kind: event.target.value as "text" | "json" } })}><option value="text">Text</option><option value="json">JSON</option></select><input aria-label={`Input contract description for ${step.name}`} maxLength={500} value={step.inputContract.description} onChange={(event) => updateWorkflowStep(index, { inputContract: { ...step.inputContract, description: event.target.value } })} /></label><label><small>Output contract</small><select value={step.outputContract.kind} onChange={(event) => updateWorkflowStep(index, { outputContract: { ...step.outputContract, kind: event.target.value as "text" | "json" } })}><option value="text">Text</option><option value="json">JSON</option></select><input aria-label={`Output contract description for ${step.name}`} maxLength={500} value={step.outputContract.description} onChange={(event) => updateWorkflowStep(index, { outputContract: { ...step.outputContract, description: event.target.value } })} /></label></div>
                  <div className="step-controls"><label>Timeout <input aria-label={`Timeout for ${step.name}`} type="number" min={1000} max={600000} step={1000} value={step.timeoutMs} onChange={(event) => updateWorkflowStep(index, { timeoutMs: Number(event.target.value) })} /> ms</label><label>Attempts <input aria-label={`Attempts for ${step.name}`} type="number" min={1} max={3} value={step.maxAttempts} onChange={(event) => updateWorkflowStep(index, { maxAttempts: Number(event.target.value) })} /></label><label>Cost cap <input aria-label={`Cost cap for ${step.name}`} type="number" min={0} max={100000000} value={step.costLimitMicrousd} onChange={(event) => updateWorkflowStep(index, { costLimitMicrousd: Number(event.target.value) })} /> µUSD</label><label className="check-field"><input type="checkbox" checked={step.optional} onChange={(event) => updateWorkflowStep(index, { optional: event.target.checked })} />Optional</label><label className="check-field"><input type="checkbox" checked={step.approvalRequired} onChange={(event) => updateWorkflowStep(index, { approvalRequired: event.target.checked })} />Approval gate</label></div>
                </div>
              </li>)}</ol>
              <div className="step-palette"><strong>Add the next step</strong><div>{(Object.keys(stepLabels) as WorkflowStepType[]).map((type) => <button type="button" key={type} onClick={() => addWorkflowStep(type)}><span aria-hidden="true">+</span>{stepLabels[type]}</button>)}</div></div>
              {selectedWorkflow ? <div className="field"><label htmlFor="workflow-change-note">What changed?</label><input id="workflow-change-note" maxLength={500} required value={workflowChangeNote} onChange={(event) => setWorkflowChangeNote(event.target.value)} placeholder="Added an approval gate before export" /></div> : null}
              <div className="form-actions"><span>Dependencies, contracts, retries, timeouts, gates, prompt versions, and cost caps are frozen into every revision.</span><button className="primary-button" type="submit" disabled={labBusy || !csrfToken || !workflowName.trim() || workflowSteps.length === 0 || workflowSteps.some((step) => step.type === "llm_run" && (!step.promptTemplateId || !step.promptVersionId)) || Boolean(selectedWorkflow && !workflowChangeNote.trim())}>{labBusy ? "Saving…" : selectedWorkflow ? "Save workflow revision" : "Create workflow"}</button></div>
            </form>
            {labMessage ? <div className={`message ${labMessageIsError ? "message-error" : ""}`} role={labMessageIsError ? "alert" : "status"}>{labMessage}</div> : null}
            <section className="run-console" aria-labelledby="run-console-heading">
              <div className="panel-heading"><div><small>Explainable execution</small><h3 id="run-console-heading">Run Lab</h3></div>{currentRun ? <span className={`run-status run-status-${currentRun.status}`}>{currentRun.status.replaceAll("_", " ")}</span> : <span className="count-label">Ready for local mock</span>}</div>
              <div className="field"><label htmlFor="run-input">Run input</label><textarea id="run-input" rows={3} maxLength={16000} value={runInput} onChange={(event) => setRunInput(event.target.value)} placeholder="Describe the local sample request." /></div>
              <div className="run-actions"><button className="primary-button" type="button" onClick={() => void startLocalRun()} disabled={!selectedWorkflow || labBusy || !runInput.trim()}>{currentRun ? "Start a fresh local run" : "Run local mock"}</button>{currentRun && ["queued", "running", "awaiting_approval"].includes(currentRun.status) ? <button className="secondary-button" type="button" onClick={() => void commandRun("cancel")} disabled={labBusy}>Cancel</button> : null}{currentRun?.status === "awaiting_approval" ? <><button className="approve-button" type="button" onClick={() => void commandRun("approve")} disabled={labBusy}>Approve &amp; continue</button><button className="reject-button" type="button" onClick={() => void commandRun("reject")} disabled={labBusy}>Reject run</button></> : null}{currentRun?.status === "failed" ? <button className="secondary-button" type="button" onClick={() => void commandRun("resume")} disabled={labBusy}>Resume from failed step</button> : null}</div>
              {currentRun ? <div className="run-report"><div className="run-metrics"><span><small>Tokens</small><strong>{currentRun.tokenTotal.toLocaleString()}</strong></span><span><small>Recorded cost</small><strong>${(currentRun.costMicrousdTotal / 1_000_000).toFixed(4)}</strong></span><span><small>Latency</small><strong>{Math.max(0, new Date(currentRun.updatedAt).getTime() - new Date(currentRun.createdAt).getTime())} ms</strong></span><span><small>Completed steps</small><strong>{currentRun.events.filter((event) => event.status === "completed").length}/{workflowSteps.length}</strong></span><span><small>Replay cue</small><strong>Revision {selectedWorkflow?.template.revisionNumber ?? "frozen"}</strong></span></div>
                {currentRun.pendingApproval ? <div className="approval-banner" role="status"><span aria-hidden="true">!</span><div><strong>Human decision required</strong><p>{currentRun.pendingApproval.stepName} is paused. Completed steps will not repeat after approval.</p></div></div> : null}
                <div className="trace-layout"><div><h4>Timeline trace</h4>{currentRun.events.length === 0 ? <p className="quiet-state">No events recorded yet.</p> : <ol className="trace-list">{currentRun.events.map((event) => <li key={event.id} className={`trace-${event.status}`}><span aria-hidden="true" /><div><strong>{event.message}</strong><small>{event.type.replaceAll("_", " ")} · {event.durationMs === null ? "instant" : `${event.durationMs} ms`} · {event.tokenCount} tokens</small></div><time dateTime={event.createdAt}>{new Date(event.createdAt).toLocaleTimeString()}</time></li>)}</ol>}</div><div><h4>Outputs &amp; intermediate artifacts</h4>{currentRun.artifacts.length === 0 ? <p className="quiet-state">Artifacts appear here with their content hash and producing step.</p> : <ul className="artifact-list">{currentRun.artifacts.map((artifact) => <li key={artifact.id}><div><strong>{artifact.name}</strong><small>{artifact.mediaType} · {artifact.byteSize.toLocaleString()} bytes</small></div>{artifact.preview ? <p>{artifact.preview}</p> : null}<code title={artifact.contentHash}>{artifact.contentHash.slice(0, 18)}…</code></li>)}</ul>}</div></div>
              </div> : <div className="preview-empty">Save a workflow, add sample input, and run the deterministic local mock. No provider execution is available.</div>}
            </section>
          </div>
        </div>}
      </section>
      <section className="dispatch-section" aria-labelledby="dispatch-heading">
        <div className="studio-heading">
          <div><div className="eyebrow">Milestone 4</div><h2 id="dispatch-heading">Provider Dispatch</h2><p>Review the complete request, cost ceiling, and frozen evidence before granting one-shot consent.</p></div>
          <div className="dispatch-safety-badge"><span aria-hidden="true">*</span><strong>Nothing sends on preview</strong><small>Consent expires and can be used once</small></div>
        </div>
        <div className="provider-status-grid" aria-label="Provider configuration status">
          {(["openai", "anthropic"] as const).map((providerId) => <article key={providerId} className={`provider-card ${providerHandles[providerId] ? "provider-card-ready" : ""}`}><span className="provider-monogram" aria-hidden="true">{providerId === "openai" ? "O" : "A"}</span><div><strong>{providerId === "openai" ? "OpenAI" : "Anthropic"}</strong><p>{providerHandles[providerId] ? "Server credential handle configured" : "Not configured"}</p></div><span className={`provider-state ${providerHandles[providerId] ? "provider-state-ready" : ""}`}>{providerHandles[providerId] ? "Available" : "Disabled"}</span></article>)}
        </div>
        <div className="dispatch-shell">
          <section className="dispatch-controls" aria-labelledby="dispatch-controls-heading">
            <div className="panel-heading"><div><small>Server-only configuration</small><h3 id="dispatch-controls-heading">Build exact-send review</h3></div><span className="count-label">No keys exposed</span></div>
            {!selectedPrompt ? <div className="preview-empty">Open a saved prompt revision in Prompt Studio before planning a provider dispatch.</div> : <>
              <div className="dispatch-binding"><span><small>Prompt</small><strong>{selectedPrompt.template.name}</strong></span><span><small>Immutable version</small><strong>Revision {selectedPrompt.currentVersion.revisionNumber}</strong><code>{selectedPrompt.currentVersion.id}</code></span></div>
              <div className="dispatch-control-grid"><div className="field"><label htmlFor="dispatch-profile">Allowlisted model profile</label><select id="dispatch-profile" value={selectedProfileId} onChange={(event) => { setSelectedProfileId(event.target.value); invalidateDispatch(); }}><option value="">Choose a configured profile</option>{providerProfiles.map((profile) => <option key={profile.id} value={profile.id} disabled={!profile.configured}>{profile.label} / {profile.model}{profile.configured ? "" : " (not configured)"}</option>)}</select></div><div className="field"><label htmlFor="dispatch-context">Frozen context</label><select id="dispatch-context" value={dispatchContextId} onChange={(event) => { setDispatchContextId(event.target.value); invalidateDispatch(); }}><option value="">No context will be sent</option>{contextManifests.map((manifest) => <option key={manifest.id} value={manifest.id}>{manifest.itemCount} items / {manifest.totalTokenEstimate} estimated tokens / {manifest.id.slice(0, 12)}...</option>)}</select></div><div className="field"><label htmlFor="dispatch-max-tokens">Approved output-token ceiling</label><input id="dispatch-max-tokens" type="number" min={1} max={1000000} value={dispatchMaxOutputTokens} onChange={(event) => { setDispatchMaxOutputTokens(Number(event.target.value)); invalidateDispatch(); }} /></div><div className="field"><label htmlFor="dispatch-budget">Approved cost ceiling (micro-USD)</label><input id="dispatch-budget" type="number" min={0} max={1000000000} value={dispatchBudgetMicrousd} onChange={(event) => { setDispatchBudgetMicrousd(Number(event.target.value)); invalidateDispatch(); }} /><small>{dispatchBudgetMicrousd.toLocaleString()} micro-USD = ${(dispatchBudgetMicrousd / 1_000_000).toFixed(4)}. This controls preflight and output release, not provider billing.</small></div></div>
              {selectedPrompt.currentVersion.spec.variables.length > 0 ? <div className="dispatch-variables"><strong>Exact runtime variables</strong><div>{selectedPrompt.currentVersion.spec.variables.map((variable) => <div className="field" key={variable.name}><label htmlFor={`dispatch-${variable.name}`}>{variable.name}{variable.required ? " *" : ""}</label><input id={`dispatch-${variable.name}`} maxLength={8000} value={variableValues[variable.name] ?? variable.defaultValue ?? ""} onChange={(event) => { setVariableValues((current) => ({ ...current, [variable.name]: event.target.value })); invalidateDispatch(); }} /></div>)}</div></div> : <p className="dispatch-none">This prompt has no runtime variables.</p>}
              <button className="primary-button" type="button" onClick={() => void buildDispatchPlan()} disabled={dispatchBusy || !selectedProfileId || !csrfToken}>{dispatchBusy ? "Building review..." : "Preview exact send"}</button>
            </>}
            {dispatchMessage ? <div className={`message ${dispatchMessageIsError ? "message-error" : ""}`} role={dispatchMessageIsError ? "alert" : "status"}>{dispatchMessage}</div> : null}
          </section>

          <section className="exact-send-panel" aria-labelledby="exact-send-heading">
            <div className="panel-heading"><div><small>Complete request, never truncated</small><h3 id="exact-send-heading">Exact-send review</h3></div>{dispatchPlan ? <time className="expiry-pill" dateTime={dispatchPlan.expiresAt}>Expires {new Date(dispatchPlan.expiresAt).toLocaleTimeString()}</time> : null}</div>
            {!dispatchPlan ? <div className="preview-empty">Choose the exact model, context, variables, token ceiling, and budget. Previewing persists an immutable plan but makes no network request.</div> : <div className="dispatch-plan">
              <div className="dispatch-summary-grid"><span><small>Provider / model</small><strong>{dispatchPlan.profile.provider} / {dispatchPlan.profile.model}</strong></span><span><small>Frozen prompt</small><strong>Revision {dispatchPlan.prompt.revisionNumber}</strong><code>{dispatchPlan.prompt.versionId}</code></span><span><small>Estimated input / ceiling</small><strong>{dispatchPlan.settings.estimatedInputTokens.toLocaleString()} / {dispatchPlan.settings.maxInputTokens.toLocaleString()} tokens</strong><small>Output ceiling: {dispatchPlan.settings.maxOutputTokens.toLocaleString()} tokens</small></span><span><small>Maximum estimated cost</small><strong>${(dispatchPlan.estimatedMaximumCostMicrousd / 1_000_000).toFixed(6)}</strong><small>{dispatchPlan.estimatedMaximumCostMicrousd.toLocaleString()} micro-USD</small></span><span><small>Tools / network</small><strong>{dispatchPlan.settings.tools.length === 0 ? "No tools" : dispatchPlan.settings.tools.join(", ")}</strong><small>{dispatchPlan.settings.networkAccess}</small></span></div>
              <div className="context-review"><h4>Context being sent</h4>{dispatchPlan.context === null ? <div className="no-context"><strong>No context</strong><p>Only the rendered prompt and runtime variables will be sent.</p></div> : <><div className="context-review-meta"><code>{dispatchPlan.context.id}</code><span>{dispatchPlan.context.totalTokenEstimate} estimated tokens</span><span>{dispatchPlan.context.sensitivities.join(", ")}</span></div><ol>{dispatchPlan.context.items.map((item) => <li key={`${item.order}-${item.itemRevisionId}`}><span>{item.order + 1}</span><div><strong>{item.itemRevisionId}</strong><code>{item.hash}</code></div><small>{item.sensitivity} / {item.tokenEstimate} tokens</small></li>)}</ol></>}</div>
              <details className="exact-section" open><summary>Developer instructions / complete</summary><pre>{dispatchPlan.instructionText}</pre></details>
              <details className="exact-section" open><summary>User data and context / complete</summary><pre>{dispatchPlan.dataText}</pre></details>
              <details className="exact-section"><summary>Provider request body / complete</summary><pre>{dispatchPlan.requestPreview}</pre></details>
              <div className="consent-hash"><small>Consent hash</small><code>{dispatchPlan.consentHash}</code><small>Plan {dispatchPlan.planId}</small></div>
              {dispatchPlan.profile.provider === "openai" ? <p className="provider-policy-note"><strong>OpenAI request setting:</strong> <code>store: false</code>. This is a request setting, not a promise of zero provider-side retention. Review the provider’s current data-handling policy before dispatch.</p> : <p className="provider-policy-note">Provider-side processing and retention are governed by the provider’s current data-handling policy. Review it before dispatch.</p>}
              <label className="dispatch-consent"><input type="checkbox" checked={dispatchConsent} onChange={(event) => setDispatchConsent(event.target.checked)} /><span>I approve this exact one-shot request, frozen context, model, input/output token ceilings, and cost ceiling. The cost is a preflight estimate and post-response release limit, not a guaranteed provider billing cap. Any change requires a fresh review.</span></label>
              <button className="dispatch-button" type="button" onClick={() => void executeDispatch()} disabled={dispatchBusy || !dispatchConsent}>{dispatchBusy ? "Dispatching..." : `Consent and send once / ceiling $${(dispatchPlan.approvedBudgetMicrousd / 1_000_000).toFixed(4)}`}</button>
            </div>}
          </section>
        </div>
        {dispatchOutcome ? <section className={`dispatch-outcome dispatch-outcome-${dispatchOutcome.status}`} aria-labelledby="dispatch-outcome-heading"><div><small>Recorded provider outcome</small><h3 id="dispatch-outcome-heading">{dispatchOutcome.status === "succeeded" ? "Dispatch succeeded" : dispatchOutcome.status === "quarantined" ? "Response quarantined / output withheld" : "Dispatch failed safely"}</h3></div><div className="outcome-metrics"><span><small>Input tokens</small><strong>{dispatchOutcome.inputTokens.toLocaleString()}</strong></span><span><small>Output tokens</small><strong>{dispatchOutcome.outputTokens.toLocaleString()}</strong></span><span><small>Actual cost</small><strong>${(dispatchOutcome.costMicrousd / 1_000_000).toFixed(6)}</strong></span><span><small>Latency</small><strong>{dispatchOutcome.latencyMs} ms</strong></span><span><small>Finish</small><strong>{dispatchOutcome.finishReason ?? dispatchOutcome.errorCode ?? "Recorded"}</strong></span></div>{dispatchOutcome.output ? <div className="provider-output"><small>Validated output</small><pre>{dispatchOutcome.output}</pre></div> : dispatchOutcome.status === "quarantined" ? <p className="quarantine-note">The provider response was not released because actual tokens or cost exceeded the exact approved ceiling.</p> : null}</section> : null}
      </section>
      <section className="evaluation-section" aria-labelledby="evaluation-heading">
        <div className="studio-heading">
          <div><div className="eyebrow">Milestone 5</div><h2 id="evaluation-heading">Evaluation Lab</h2><p>Measure saved outputs with human judgment, deterministic checks, and complete baseline-versus-candidate evidence.</p></div>
          <div className="offline-badge"><span aria-hidden="true">✓</span><strong>Observational only</strong><small>No provider call or automatic promotion</small></div>
        </div>
        <EvaluationLab
          selectedProjectId={selectedProjectId}
          csrfToken={csrfToken}
          promptOptions={prompts.map((prompt) => ({ templateId: prompt.id, versionId: prompt.versionId, label: `${prompt.name} · revision ${prompt.revisionNumber}` }))}
          workflowOptions={workflows.map((workflow) => ({ templateId: workflow.id, versionId: "", label: `${workflow.name} · revision ${workflow.revisionNumber}` }))}
          currentRun={currentRun ? { id: currentRun.id, artifacts: currentRun.artifacts.map((artifact) => ({ id: artifact.id, name: artifact.name })) } : null}
          currentProviderPlanId={dispatchOutcome?.planId ?? dispatchPlan?.planId ?? null}
        />
      </section>
      <DomainPackReference />

      <section className="evaluation-section" aria-labelledby="optimizer-heading">
        <div className="studio-heading">
          <div><div className="eyebrow">Milestone 6</div><h2 id="optimizer-heading">Candidate Review Queue</h2><p>Proposal-only optimization. Up to three proposals per prompt, each with an exact diff, rationale, hypothesis, targeted metrics, downside, model/config change, and estimated cost.</p></div>
          <div className="offline-badge"><span aria-hidden="true">✓</span><strong>Propose only</strong><small>No automatic promotion, ever</small></div>
        </div>
        <CandidateReviewQueue
          selectedProjectId={selectedProjectId}
          csrfToken={csrfToken}
          promptTemplateOptions={prompts.map((prompt) => ({ id: prompt.id, label: `${prompt.name} · revision ${prompt.revisionNumber}` }))}
          providerProfiles={providerProfiles.map((profile) => ({ id: profile.id, label: profile.label, configured: profile.configured }))}
        />
      </section>
    </main>
  );
}
