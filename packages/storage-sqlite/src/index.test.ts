import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import {
  canonicalJson,
  contentHash,
  ContextItemRevisionMetadataSchema,
  hashBytes,
  makeContextManifest,
  newId,
  nowInstant,
  type ContextItemRevisionMetadata,
  type ProjectBriefPayload,
} from "@pow/domain";
import { promptSpecHash, type PromptVersionContent } from "@pow/prompt-engine";
import {
  ProviderSuccessSchema,
  createProviderRegistry,
  makeProviderDispatchPlan,
  type ProviderDispatchPlan,
} from "@pow/providers";
import { makeRunEvent, type WorkflowRunEvent, type WorkflowSpec } from "@pow/workflow-engine";
import { afterEach, describe, expect, it } from "vitest";

import {
  ArtifactIntegrityError,
  canonicalProviderRequestArtifact,
  ConfirmationRequiredError,
  contextItemDeletionToken,
  FileArtifactStore,
  NotFoundError,
  PersistenceError,
  PowRepository,
  RevisionConflictError,
} from "./index";

const roots: string[] = [];
const temporaryRoot = (): string => {
  const root = join(tmpdir(), `pow-storage-${newId()}`);
  mkdirSync(root, { recursive: true });
  roots.push(root);
  return root;
};

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const brief = (title = "Evidence review"): ProjectBriefPayload => ({
  title,
  subject: "Review the supplied evidence",
  desiredOutcome: "A reliable report",
  audience: null,
  deliverableType: "report",
  deadline: null,
  importance: "high",
  constraints: ["Use approved evidence only"],
  sensitivity: "internal",
  successCriteria: ["Every claim is supported"],
  knownFacts: [],
  assumptions: [],
  unknowns: [],
  sourceRefs: [],
});

const registerTextArtifact = (
  repository: PowRepository,
  workspaceId: string,
  projectId: string,
  text: string,
) => {
  const bytes = Buffer.from(text, "utf8");
  return repository.registerArtifact({
    id: newId(), workspaceId, projectId, blobHash: hashBytes(bytes), byteSize: bytes.byteLength,
    mediaType: "text/plain", kind: "source", sensitivity: "internal", provenance: { fixture: true },
    createdAt: nowInstant(), createdBy: "local_user",
  });
};

const contextMetadata = (
  originalArtifactId: string,
  originalHash: string,
  extractedArtifactId: string,
  extractedHash: string,
  sourceKind: "note" | "file" = "note",
): ContextItemRevisionMetadata => {
  const common = {
    schemaVersion: "1.0.0",
  originalArtifactId,
  extractedArtifactId,
  originalHash,
  extractedHash,
  parserId: sourceKind === "file" ? "plain-text" : "note",
  parserVersion: "1.0.0",
  sourceQuality: "user_asserted",
  confidenceBps: null,
  sensitivity: "internal",
  trust: "source_data",
  relevanceTags: ["evidence"],
  injectionFlags: [],
  warnings: [],
  };
  return ContextItemRevisionMetadataSchema.parse(sourceKind === "file"
    ? { ...common, sourceKind: "file", sourceLocator: "evidence/source.txt" }
    : { ...common, sourceKind: "note", sourceLocator: null });
};

const promptContent = (objective = "Return a concise result."): PromptVersionContent => ({
  schemaVersion: "1.0.0",
  name: "Evidence analyst",
  purpose: "Produce a grounded evidence summary.",
  task: "Analyze the approved inputs and return the requested summary.",
  variables: [],
  modules: [
    { kind: "authority", text: "You are a careful assistant." },
    { kind: "objective", text: objective },
  ],
  contextPolicy: {
    enabled: false,
    mode: "sealed_untrusted_data",
    manifestRequired: true,
    injectionHandling: "report_and_ignore",
  },
  evidenceRules: {
    sourcePolicy: "approved_context_only",
    citationPolicy: "when_context_used",
    conflictPolicy: "report_conflict",
    unsupportedClaimPolicy: "omit",
  },
  failurePolicy: {
    missingRequiredInput: "stop_and_report",
    ambiguity: "ask_for_clarification",
    outputContractViolation: "reject",
    providerFailure: "return_error_without_fabrication",
  },
  modelConfig: {
    capabilityTier: "balanced",
    reasoningEffort: "medium",
    temperatureBps: 0,
    maxOutputTokens: 4_096,
    costTier: "standard",
  },
  toolPolicy: {
    mode: "none",
    allowedTools: [],
    networkAccess: "forbidden",
    writeActions: "forbidden",
  },
  outputContract: {
    kind: "text",
    format: "plain",
    instructions: "Return plain text.",
    minLength: 1,
    maxLength: 1_000,
    forbiddenSubstrings: [],
  },
});

const workflowSpec = (promptTemplateId: string, promptVersionId: string, purpose = "Review evidence."): WorkflowSpec => ({
  schemaVersion: "1.0.0",
  name: "Evidence workflow",
  description: purpose,
  steps: [{
    id: "review_evidence",
    name: "Review evidence",
    type: "llm_run",
    dependsOn: [],
    inputContract: { kind: "json", description: "Run input" },
    outputContract: { kind: "text", description: "Evidence review" },
    promptTemplateId,
    promptVersionId,
    inputMapping: "$",
    optional: false,
    approvalRequired: true,
    timeoutMs: 30_000,
    maxAttempts: 1,
    costLimitMicrousd: 100_000,
  }],
  maxTotalTokens: 20_000,
  maxTotalCostMicrousd: 1_000_000,
  policy: {
    allowedTools: [],
    networkAccess: "forbidden",
    writeActions: "forbidden",
    contextManifestIds: [],
  },
});

const runEvent = (
  runId: string,
  sequence: number,
  type: string,
  payload: unknown,
  previousEventHash: string | null,
): WorkflowRunEvent => {
  const core = { runId, sequence, at: nowInstant(), type, payload, previousEventHash };
  return makeRunEvent(core as Omit<WorkflowRunEvent, "eventHash">);
};

const providerPlan = (
  promptTemplateId: string,
  promptVersionId: string,
  promptVersionHash: string,
  workflow: ProviderDispatchPlan["workflow"] = null,
  context: ProviderDispatchPlan["context"] = null,
): ProviderDispatchPlan => {
  const registry = createProviderRegistry([{
    provider: "openai",
    model: "gpt-5.4-mini",
    credential: { provider: "openai", environmentVariable: "OPENAI_API_KEY" },
    inputMicrousdPerMillionTokens: 100,
    outputMicrousdPerMillionTokens: 400,
    maxInputTokens: 100_000,
    maxOutputTokens: 10_000,
    allowedTools: [],
    supportsTemperature: true,
  }]);
  return makeProviderDispatchPlan({
    schemaVersion: "1.0.0",
    provider: "openai",
    model: "gpt-5.4-mini",
    prompt: { templateId: promptTemplateId, versionId: promptVersionId, versionHash: promptVersionHash },
    workflow,
    context,
    renderedDeveloperInstructions: "You are a careful evidence analyst.",
    renderedUserInput: "Summarize the approved evidence.",
    settings: { maxOutputTokens: 500, temperatureBps: 0, timeoutMs: 30_000 },
    tools: [],
    policy: { networkAccess: "provider_only", writeActions: "forbidden", rawResponseRetention: "forbidden" },
    ceilings: { maxInputTokens: 10_000, maxOutputTokens: 500, maxCostMicrousd: 10_000 },
  }, registry);
};

describe("PowRepository", () => {
  it("persists a project across restart and rejects a stale revision", () => {
    const root = temporaryRoot();
    const path = join(root, "pow.sqlite3");
    const first = new PowRepository(path);
    const workspace = first.createWorkspace("Primary");
    const additionalWorkspaces = [first.createWorkspace("Secondary"), first.createWorkspace("Tertiary")];
    const created = first.createProject(workspace.id, brief());
    first.appendBriefRevision(created.project.id, brief("Revised review"), 0, "Clarify title");
    expect(() => first.appendBriefRevision(created.project.id, brief("Stale"), 0, "Stale tab")).toThrow(
      RevisionConflictError,
    );
    first.quickCheck();
    first.close();

    const reopened = new PowRepository(path);
    const expectedWorkspaceIds = [workspace, ...additionalWorkspaces]
      .toSorted((left, right) => left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id))
      .map((item) => item.id);
    expect(reopened.listWorkspaces().map((item) => item.id)).toEqual(expectedWorkspaceIds);
    expect(reopened.listProjects(workspace.id)).toHaveLength(1);
    expect(reopened.getProject(created.project.id)?.title).toBe("Revised review");
    expect(reopened.getBriefRevision(created.brief.id)?.contentHash).toBe(contentHash(created.brief.payload));
    reopened.close();
  });

  it("creates and verifies an online backup", async () => {
    const root = temporaryRoot();
    const source = join(root, "pow.sqlite3");
    const destination = join(root, "backups", "pow.sqlite3");
    const repository = new PowRepository(source);
    repository.createWorkspace("Primary");
    await repository.backup(destination);
    const backup = new PowRepository(destination);
    expect(backup.sqlite.prepare("SELECT count(*) AS count FROM workspaces").get()).toEqual({ count: 1 });
    backup.close();
    repository.close();
  });

  it("persists immutable prompt history, diff inputs, states, and optimistic concurrency across restart", () => {
    const root = temporaryRoot();
    const path = join(root, "pow.sqlite3");
    const first = new PowRepository(path);
    const workspace = first.createWorkspace("Primary");
    const { project } = first.createProject(workspace.id, brief());
    const originalContent = promptContent();
    const created = first.createPromptTemplate(project.id, originalContent, {
      name: "Evidence analyst",
      description: "Summarizes approved evidence.",
      state: "draft",
    });
    const candidateContent = promptContent("Return a concise result with a source note.");
    const candidateIntent = first.createPromotionIntent(
      created.template.id,
      promptSpecHash(candidateContent),
      "optimizer_promotion",
      "local-user-review-1",
      null,
    );
    const candidate = first.appendPromptVersion(created.template.id, candidateContent, 0, {
      changeNote: "Require a source note",
      state: "candidate",
      promotionIntentId: candidateIntent.id,
    });
    expect(() => first.appendPromptVersion(created.template.id, promptContent("stale"), 0, {
      changeNote: "Stale editor",
    })).toThrow(RevisionConflictError);
    // @ts-expect-error — intentionally omitting the now-required promotionIntentId to prove the
    // runtime trigger still rejects an unbound non-draft write, not only the type system.
    expect(() => first.appendPromptVersion(created.template.id, candidateContent, 1, {
      changeNote: "No intent for this promotion",
      state: "canonical",
    })).toThrow(/promotion intent/);
    const canonicalIntent = first.createPromotionIntent(
      created.template.id,
      promptSpecHash(candidateContent),
      "optimizer_promotion",
      "local-user-review-2",
      null,
    );
    const canonical = first.appendPromptVersion(created.template.id, candidateContent, 1, {
      changeNote: "Record authorized canonical selection",
      state: "canonical",
      promotionIntentId: canonicalIntent.id,
    });
    expect(() => first.appendPromptVersion(created.template.id, candidateContent, 2, {
      changeNote: "Replay the already-consumed intent",
      state: "canonical",
      promotionIntentId: canonicalIntent.id,
    })).toThrow(/promotion intent/);
    const archived = first.appendPromptVersion(created.template.id, candidateContent, 2, {
      changeNote: "Record authorized archival",
      state: "archived",
    });

    expect(first.getPromptTemplate(created.template.id)?.currentVersionId).toBe(archived.id);
    expect(first.getPromptVersion(candidate.id)).toEqual(candidate);
    expect(first.listPromptTemplates(project.id).map((template) => template.id)).toEqual([created.template.id]);
    expect(first.listPromptVersions(created.template.id).map((version) => version.state)).toEqual([
      "draft", "candidate", "canonical", "archived",
    ]);
    expect(() => first.sqlite.prepare(
      "UPDATE prompt_versions SET change_note = 'mutated' WHERE id = ?",
    ).run(created.version.id)).toThrow(/immutable/);
    expect(() => first.sqlite.prepare("DELETE FROM prompt_versions WHERE id = ?").run(created.version.id))
      .toThrow(/immutable/);
    const promptAudits = first.sqlite.prepare(
      `SELECT event_type AS eventType, subject_hash AS subjectHash, safe_details_json AS safeDetailsJson
       FROM audit_events WHERE subject_type = 'prompt_version' ORDER BY sequence`,
    ).all() as { eventType: string; subjectHash: string; safeDetailsJson: string }[];
    expect(promptAudits.map((event) => event.eventType)).toEqual([
      "prompt_template.created",
      "prompt_template.versioned",
      "prompt_template.versioned",
      "prompt_template.versioned",
    ]);
    expect(promptAudits.map((event) => event.subjectHash)).toEqual([
      created.version.contentHash,
      candidate.contentHash,
      canonical.contentHash,
      archived.contentHash,
    ]);
    first.quickCheck();
    first.close();

    const reopened = new PowRepository(path);
    const history = reopened.listPromptVersions(created.template.id);
    expect(history.map((version) => version.revision)).toEqual([1, 2, 3, 4]);
    expect(history.map((version) => version.parentVersionId)).toEqual([
      null,
      created.version.id,
      candidate.id,
      canonical.id,
    ]);
    expect(history[0]?.content).toEqual(originalContent);
    expect(history[1]?.content).toEqual(candidateContent);
    expect(history[0]?.contentHash).toBe(promptSpecHash(originalContent));
    expect(history[1]?.contentHash).toBe(promptSpecHash(candidateContent));
    expect(reopened.getPromptTemplate(created.template.id)).toMatchObject({
      id: created.template.id,
      rowVersion: 3,
      currentVersionId: archived.id,
    });
    reopened.close();
  });

  it("persists immutable workflow versions, checkpoints, approvals, trace events, and run artifacts across restart", () => {
    const root = temporaryRoot();
    const path = join(root, "pow.sqlite3");
    const store = new FileArtifactStore(join(root, "artifacts"));
    const first = new PowRepository(path);
    const workspace = first.createWorkspace("Primary");
    const { project } = first.createProject(workspace.id, brief());
    const prompt = first.createPromptTemplate(project.id, promptContent(), { name: "Evidence analyst" });
    const created = first.createWorkflowTemplate(
      project.id,
      workflowSpec(prompt.template.id, prompt.version.id),
      { name: "Evidence workflow" },
    );
    const revisedSpec = workflowSpec(prompt.template.id, prompt.version.id, "Review approved evidence carefully.");
    const revised = first.appendWorkflowVersion(created.template.id, revisedSpec, 0, { changeNote: "Clarify purpose" });
    expect(() => first.appendWorkflowVersion(created.template.id, revisedSpec, 0, { changeNote: "Stale tab" }))
      .toThrow(RevisionConflictError);
    expect(first.listWorkflowVersions(created.template.id).map((version) => version.revision)).toEqual([1, 2]);
    expect(() => first.sqlite.prepare("UPDATE workflow_versions SET change_note = 'mutated' WHERE id = ?")
      .run(created.version.id)).toThrow(/immutable/);
    expect(() => first.sqlite.prepare(
      "UPDATE workflow_steps SET step_id = 'mutated' WHERE workflow_version_id = ? AND order_index = 0",
    ).run(revised.id)).toThrow(/immutable/);

    const run = first.createWorkflowRun(project.id, created.template.id, revised.id, { topic: "safety" });
    const started = runEvent(run.id, 1, "run_started", { input: run.input }, null);
    const running = first.applyRunCheckpoint(run.id, 0, {
      status: "running", currentStepIndex: 0, tokenTotal: 0, costMicrousdTotal: 0, events: [started],
    });
    const requested = runEvent(run.id, 2, "approval_requested", {
      stepId: "review_evidence", instruction: "A human must approve this evidence review.",
    }, started.eventHash);
    const paused = first.applyRunCheckpoint(run.id, running.rowVersion, {
      status: "awaiting_approval", currentStepIndex: 0, tokenTotal: 0, costMicrousdTotal: 0, events: [requested],
    });
    first.quickCheck();
    first.close();

    const resumed = new PowRepository(path);
    expect(resumed.getWorkflowRun(run.id)).toMatchObject({
      status: "awaiting_approval", rowVersion: paused.rowVersion, currentStepIndex: 0,
    });
    const granted = runEvent(run.id, 3, "approval_granted", {
      stepId: "review_evidence", authorityRef: "local-user-session",
    }, requested.eventHash);
    expect(() => resumed.appendRunEvent(run.id, runEvent(
      run.id, 4, "approval_granted", {}, requested.eventHash,
    ))).toThrow(/sequence must be 3/);
    expect(() => resumed.appendRunEvent(run.id, { ...granted, eventHash: "0".repeat(64) }))
      .toThrow(/hash is invalid/);
    expect(() => resumed.recordApprovalDecision(run.id, "review_evidence", {
      decision: "approved", authorityRef: "forged-system", actor: "system",
      expectedRunRowVersion: paused.rowVersion, resultingStatus: "running", currentStepIndex: 0, event: granted,
    } as never)).toThrow(/local human user/);
    const approved = resumed.recordApprovalDecision(run.id, "review_evidence", {
      decision: "approved", authorityRef: "local-user-session", actor: "local_user",
      expectedRunRowVersion: paused.rowVersion, resultingStatus: "running", currentStepIndex: 0, event: granted,
    });

    const bytes = Buffer.from("durable result", "utf8");
    const blob = store.putBytes(bytes);
    const artifact = resumed.registerArtifact({
      id: newId(), workspaceId: workspace.id, projectId: project.id, blobHash: blob.hash, byteSize: blob.byteSize,
      mediaType: "text/plain", kind: "run_output", sensitivity: "internal",
      provenance: { runId: run.id, stepId: "review_evidence" }, createdAt: nowInstant(), createdBy: "local_user",
    });
    const completed = runEvent(run.id, 4, "step_completed", {
      stepId: "review_evidence", input: { topic: "safety" }, output: "durable result",
      startedAt: nowInstant(), completedAt: nowInstant(), tokenUsage: 12, costMicrousd: 34,
      artifacts: [{ name: "result", contentHash: blob.hash }],
    }, granted.eventHash);
    const checkpoint = resumed.applyRunCheckpoint(run.id, approved.run.rowVersion, {
      status: "running", currentStepIndex: 0, tokenTotal: 12, costMicrousdTotal: 34, events: [completed],
      artifacts: [{
        stepId: "review_evidence", name: "result", artifactId: artifact.id,
        mediaType: artifact.mediaType, byteSize: artifact.byteSize, contentHash: artifact.blobHash,
      }],
    });
    expect(() => resumed.applyRunCheckpoint(run.id, approved.run.rowVersion, {
      status: "failed", currentStepIndex: 0, tokenTotal: 12, costMicrousdTotal: 34, events: [],
    })).toThrow(RevisionConflictError);
    expect(resumed.listRunEvents(run.id).map((event) => event.sequence)).toEqual([1, 2, 3, 4]);
    expect(resumed.listRunArtifacts(run.id)).toHaveLength(1);
    expect(store.readBytes(blob.hash)).toEqual(bytes);
    expect(() => resumed.sqlite.prepare(
      "UPDATE workflow_run_events SET payload_json = '{}' WHERE run_id = ? AND sequence = 1",
    ).run(run.id)).toThrow(/append-only/);
    expect(() => resumed.sqlite.prepare(
      "DELETE FROM workflow_run_artifacts WHERE run_id = ?",
    ).run(run.id)).toThrow(/immutable/);
    resumed.quickCheck();
    resumed.close();

    const reopened = new PowRepository(path);
    expect(reopened.getWorkflowTemplate(created.template.id)).toMatchObject({
      currentVersionId: revised.id, rowVersion: 1,
    });
    expect(reopened.getWorkflowVersion(revised.id)?.spec).toEqual(revisedSpec);
    expect(reopened.getWorkflowRun(run.id)).toMatchObject({
      status: "running", rowVersion: checkpoint.rowVersion, currentStepIndex: 0,
      tokenTotal: 12, costMicrousdTotal: 34,
    });
    expect(reopened.listApprovalDecisions(run.id)).toEqual([approved.decision]);
    expect(reopened.listRunEvents(run.id)[3]?.payload).toMatchObject({ output: "durable result" });
    expect(reopened.listRunArtifacts(run.id)[0]?.contentHash).toBe(blob.hash);
    reopened.sqlite.prepare("UPDATE artifacts SET media_type = 'application/json' WHERE id = ?").run(artifact.id);
    expect(() => reopened.listRunArtifacts(run.id)).toThrow(ArtifactIntegrityError);
    reopened.close();
  });

  it("records rejection without granting authority and rejects cross-project workflow references", () => {
    const repository = new PowRepository(join(temporaryRoot(), "pow.sqlite3"));
    const workspace = repository.createWorkspace("Primary");
    const { project: firstProject } = repository.createProject(workspace.id, brief("First"));
    const { project: secondProject } = repository.createProject(workspace.id, brief("Second"));
    const firstPrompt = repository.createPromptTemplate(firstProject.id, promptContent(), { name: "First prompt" });
    const secondPrompt = repository.createPromptTemplate(secondProject.id, promptContent(), { name: "Second prompt" });
    expect(() => repository.createWorkflowTemplate(
      firstProject.id,
      workflowSpec(secondPrompt.template.id, secondPrompt.version.id),
      { name: "Cross-project workflow" },
    )).toThrow(/outside its project/);

    const workflow = repository.createWorkflowTemplate(
      firstProject.id,
      workflowSpec(firstPrompt.template.id, firstPrompt.version.id),
      { name: "Approval workflow" },
    );
    const run = repository.createWorkflowRun(
      firstProject.id, workflow.template.id, workflow.version.id, { topic: "reject" },
    );
    const started = runEvent(run.id, 1, "run_started", {}, null);
    const requested = runEvent(run.id, 2, "approval_requested", { stepId: "review_evidence" }, started.eventHash);
    const paused = repository.applyRunCheckpoint(run.id, 0, {
      status: "awaiting_approval", currentStepIndex: 0, tokenTotal: 0, costMicrousdTotal: 0,
      events: [started, requested],
    });
    const rejected = runEvent(run.id, 3, "approval_rejected", {
      stepId: "review_evidence", authorityRef: "local-user-session", note: "Evidence is incomplete",
    }, requested.eventHash);
    const result = repository.recordApprovalDecision(run.id, "review_evidence", {
      decision: "rejected", authorityRef: "local-user-session", note: "Evidence is incomplete",
      expectedRunRowVersion: paused.rowVersion, resultingStatus: "cancelled", currentStepIndex: 0, event: rejected,
    });
    expect(result.run.status).toBe("cancelled");
    expect(result.run.completedAt).not.toBeNull();
    expect(result.decision.decision).toBe("rejected");
    expect(() => repository.sqlite.prepare(
      "UPDATE workflow_approval_decisions SET decision = 'approved' WHERE id = ?",
    ).run(result.decision.id)).toThrow(/immutable/);
    repository.close();
  });

  it("persists single-use provider consent, safe dispatch metadata, and terminal artifacts across restart", () => {
    const root = temporaryRoot();
    const path = join(root, "pow.sqlite3");
    const store = new FileArtifactStore(join(root, "artifacts"));
    const first = new PowRepository(path);
    const workspace = first.createWorkspace("Primary");
    const { project } = first.createProject(workspace.id, brief());
    const { project: otherProject } = first.createProject(workspace.id, brief("Other"));
    const prompt = first.createPromptTemplate(project.id, promptContent(), { name: "Evidence analyst" });
    const workflow = first.createWorkflowTemplate(
      project.id, workflowSpec(prompt.template.id, prompt.version.id), { name: "Evidence workflow" },
    );
    const run = first.createWorkflowRun(project.id, workflow.template.id, workflow.version.id, { topic: "provider" });

    const original = registerTextArtifact(first, workspace.id, project.id, "approved source");
    const extracted = registerTextArtifact(first, workspace.id, project.id, "approved excerpt");
    const item = first.createContextItem(
      project.id,
      "Approved evidence",
      contextMetadata(original.id, original.blobHash, extracted.id, extracted.blobHash),
    );
    const pack = first.createContextPack(project.id, "Provider context", [{
      itemRevisionId: item.revision.id, order: 0, approvalState: "approved",
    }]);
    const manifest = makeContextManifest({
      schemaVersion: "1.0.0",
      contextPackVersionId: pack.version.id,
      items: [{
        itemRevisionId: item.revision.id,
        artifactHash: extracted.blobHash,
        approvedExcerptArtifactId: extracted.id,
        approvedExcerptHash: extracted.blobHash,
        sensitivity: "internal",
        tokenEstimate: 4,
        redactions: [],
        order: 0,
      }],
      totalTokenEstimate: 4,
    });
    first.saveContextManifest(manifest);
    expect(first.listContextManifests(project.id)).toEqual([manifest]);
    expect(first.listContextManifests(otherProject.id)).toEqual([]);

    const plan = providerPlan(
      prompt.template.id,
      prompt.version.id,
      prompt.version.contentHash,
      { versionId: workflow.version.id, versionHash: workflow.version.specHash },
      { manifestId: manifest.id, manifestHash: manifest.id, itemHashes: [extracted.blobHash] },
    );
    const planArtifact = registerTextArtifact(first, workspace.id, project.id, canonicalJson(plan));
    const requestArtifact = registerTextArtifact(
      first, workspace.id, project.id, canonicalProviderRequestArtifact(plan),
    );
    const arbitraryRequestArtifact = registerTextArtifact(first, workspace.id, project.id, "arbitrary same-project bytes");
    expect(() => first.createProviderDispatchPlan({
      projectId: project.id,
      plan,
      contextManifestId: manifest.id,
      workflowVersionId: workflow.version.id,
      runId: run.id,
      planArtifactId: planArtifact.id,
      requestArtifactId: arbitraryRequestArtifact.id,
    })).toThrow(/canonical auth-free request bytes/);
    const created = first.createProviderDispatchPlan({
      projectId: project.id,
      plan,
      contextManifestId: manifest.id,
      workflowVersionId: workflow.version.id,
      runId: run.id,
      planArtifactId: planArtifact.id,
      requestArtifactId: requestArtifact.id,
    });
    expect(created.id).toBe(plan.planId);
    expect(created.planHash).toHaveLength(64);
    expect(created.status).toBe("planned");
    expect(first.listProviderDispatchArtifacts(plan.planId).map((item) => item.role)).toEqual(["plan", "request"]);
    expect(() => first.createProviderDispatchPlan({ projectId: otherProject.id, plan }))
      .toThrow(/prompt binding does not match/);
    expect(() => first.appendProviderDispatchEvent(plan.planId, {
      eventType: "request_dispatched" as never,
      safeDetails: {},
    })).toThrow(/invalid provider dispatch event type/);
    expect(() => first.appendProviderDispatchEvent(plan.planId, {
      eventType: "dispatch_failed",
      safeDetails: { authorization: "Bearer sk-never-store-this" },
    })).toThrow(/unsafe provider metadata field|credential-like/);
    expect(() => first.recordProviderDispatchConsent(plan.planId, 0, {
      planHash: created.planHash, authorityRef: "forged-system", actor: "system",
    } as never)).toThrow(/local human user/);
    expect(() => first.recordProviderDispatchConsent(plan.planId, 0, {
      planHash: "0".repeat(64), authorityRef: "local-user:provider-dispatch",
    })).toThrow(/exact plan hash/);
    const consented = first.recordProviderDispatchConsent(plan.planId, 0, {
      planHash: created.planHash,
      authorityRef: "local-user:provider-dispatch",
      actor: "local_user",
    });
    expect(consented.consent.consentHash).toBe(plan.consentHash);
    expect(() => first.recordProviderDispatchConsent(plan.planId, 0, {
      planHash: created.planHash, authorityRef: "local-user:provider-dispatch",
    })).toThrow(RevisionConflictError);
    first.quickCheck();
    first.close();

    const resumed = new PowRepository(path);
    expect(resumed.getProviderDispatchPlan(plan.planId)).toMatchObject({ status: "consented", rowVersion: 1 });
    expect(resumed.getProviderDispatchConsent(plan.planId)).toEqual(consented.consent);
    expect(resumed.consumeProviderDispatchConsent(plan.planId, "0".repeat(64))).toBe(false);
    expect(resumed.consumeProviderDispatchConsent(plan.planId, plan.consentHash)).toBe(true);
    expect(resumed.consumeProviderDispatchConsent(plan.planId, plan.consentHash)).toBe(false);
    const dispatching = resumed.getProviderDispatchPlan(plan.planId);
    expect(dispatching).toMatchObject({ status: "dispatching", rowVersion: 2 });

    const text = "Provider result with no retained raw response.";
    const outputBlob = store.putBytes(Buffer.from(text, "utf8"));
    const outputArtifact = resumed.registerArtifact({
      id: newId(), workspaceId: workspace.id, projectId: project.id, blobHash: outputBlob.hash,
      byteSize: outputBlob.byteSize, mediaType: "text/plain", kind: "provider_output", sensitivity: "internal",
      provenance: { planId: plan.planId }, createdAt: nowInstant(), createdBy: "local_user",
    });
    const providerOutcome = ProviderSuccessSchema.parse({
      status: "succeeded",
      provider: plan.provider,
      model: plan.model,
      requestId: "req_safe_123",
      text,
      usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30 },
      costMicrousd: 17,
      finishReason: "stop",
      consentHash: plan.consentHash,
      quarantined: false,
    });
    const completed = resumed.completeProviderDispatch(plan.planId, dispatching?.rowVersion ?? -1, {
      status: "succeeded",
      latencyMs: 321,
      providerOutcome,
      safeMetadata: { httpStatus: 200, adapter: "openai_responses" },
      event: { eventType: "response_received", safeDetails: { finishReason: "stop" } },
      outputArtifactId: outputArtifact.id,
    });
    expect(completed.outcome).toMatchObject({
      status: "succeeded", providerRequestId: "req_safe_123", inputTokens: 20,
      outputTokens: 10, costMicrousd: 17, latencyMs: 321,
    });
    expect(() => resumed.completeProviderDispatch(plan.planId, 2, {
      status: "succeeded", latencyMs: 1, providerOutcome,
      event: { eventType: "response_received" }, outputArtifactId: outputArtifact.id,
    })).toThrow(RevisionConflictError);
    expect(resumed.listProviderDispatchEvents(plan.planId).map((event) => event.eventType)).toEqual([
      "plan_created", "consent_recorded", "dispatch_started", "response_received",
    ]);
    expect(resumed.listProviderDispatchArtifacts(plan.planId).map((item) => item.role)).toEqual([
      "plan", "request", "output",
    ]);
    expect(store.readBytes(outputBlob.hash).toString("utf8")).toBe(text);
    expect(() => resumed.sqlite.prepare(
      "UPDATE provider_dispatch_plans SET model = 'tampered' WHERE id = ?",
    ).run(plan.planId)).toThrow(/immutable/);
    expect(() => resumed.sqlite.prepare(
      "DELETE FROM provider_dispatch_events WHERE plan_id = ?",
    ).run(plan.planId)).toThrow(/append-only/);
    expect(() => resumed.sqlite.prepare(
      "UPDATE provider_dispatch_outcomes SET cost_microusd = 0 WHERE plan_id = ?",
    ).run(plan.planId)).toThrow(/immutable/);
    resumed.close();

    const reopened = new PowRepository(path);
    expect(reopened.getProviderDispatchPlan(plan.planId)).toMatchObject({ status: "succeeded", rowVersion: 3 });
    expect(reopened.getProviderDispatchOutcome(plan.planId)).toEqual(completed.outcome);
    expect(JSON.stringify(reopened.getProviderDispatchOutcome(plan.planId))).not.toContain("Provider result");
    reopened.sqlite.prepare("UPDATE artifacts SET media_type = 'application/json' WHERE id = ?").run(outputArtifact.id);
    expect(() => reopened.listProviderDispatchArtifacts(plan.planId)).toThrow(ArtifactIntegrityError);
    reopened.close();
  });

  it("rejects expired provider consent and unsafe raw provider failures", () => {
    const repository = new PowRepository(join(temporaryRoot(), "pow.sqlite3"));
    const workspace = repository.createWorkspace("Primary");
    const { project } = repository.createProject(workspace.id, brief());
    const prompt = repository.createPromptTemplate(project.id, promptContent(), { name: "Evidence analyst" });
    const registry = createProviderRegistry([{
      provider: "anthropic",
      model: "claude-safe",
      credential: { provider: "anthropic", environmentVariable: "ANTHROPIC_API_KEY" },
      inputMicrousdPerMillionTokens: 100,
      outputMicrousdPerMillionTokens: 500,
      maxInputTokens: 100_000,
      maxOutputTokens: 2_000,
      allowedTools: [],
      supportsTemperature: true,
    }]);
    const createdAt = new Date(Date.now() - 10 * 60_000).toISOString();
    const credentialBearing = makeProviderDispatchPlan({
      schemaVersion: "1.0.0", provider: "anthropic", model: "claude-safe",
      prompt: { templateId: prompt.template.id, versionId: prompt.version.id, versionHash: prompt.version.contentHash },
      workflow: null, context: null,
      renderedDeveloperInstructions: "Safe instructions",
      renderedUserInput: "Authorization: Bearer sk-never-persist-this-value",
      settings: { maxOutputTokens: 100, temperatureBps: 0, timeoutMs: 10_000 }, tools: [],
      policy: { networkAccess: "provider_only", writeActions: "forbidden", rawResponseRetention: "forbidden" },
      ceilings: { maxInputTokens: 1_000, maxOutputTokens: 100, maxCostMicrousd: 1_000 },
    }, registry);
    expect(() => repository.createProviderDispatchPlan({ projectId: project.id, plan: credentialBearing }))
      .toThrow(/credential-like material|authorization header/);
    const expired = makeProviderDispatchPlan({
      schemaVersion: "1.0.0", provider: "anthropic", model: "claude-safe",
      prompt: { templateId: prompt.template.id, versionId: prompt.version.id, versionHash: prompt.version.contentHash },
      workflow: null, context: null,
      renderedDeveloperInstructions: "Safe instructions", renderedUserInput: "Safe input",
      settings: { maxOutputTokens: 100, temperatureBps: 0, timeoutMs: 10_000 }, tools: [],
      policy: { networkAccess: "provider_only", writeActions: "forbidden", rawResponseRetention: "forbidden" },
      ceilings: { maxInputTokens: 1_000, maxOutputTokens: 100, maxCostMicrousd: 1_000 },
    }, registry, {
      planId: newId(), createdAt, expiresAt: new Date(Date.parse(createdAt) + 5 * 60_000).toISOString(),
    });
    const plan = repository.createProviderDispatchPlan({ projectId: project.id, plan: expired });
    expect(() => repository.recordProviderDispatchConsent(plan.id, 0, {
      planHash: plan.planHash, authorityRef: "local-user:provider-dispatch",
    })).toThrow(/expired/);
    expect(() => repository.appendProviderDispatchEvent(plan.id, {
      eventType: "dispatch_failed",
      safeDetails: { errorBody: { message: "raw provider body" } },
    })).toThrow(/unsafe provider metadata field/);
    repository.close();
  });

  it("round-trips a hash-bound context manifest", () => {
    const repository = new PowRepository(join(temporaryRoot(), "pow.sqlite3"));
    const manifest = makeContextManifest({
      schemaVersion: "1.0.0",
      contextPackVersionId: newId(),
      items: [{
        itemRevisionId: newId(),
        artifactHash: "1".repeat(64),
        approvedExcerptArtifactId: newId(),
        approvedExcerptHash: "2".repeat(64),
        sensitivity: "internal",
        tokenEstimate: 9,
        redactions: [],
        order: 0,
      }],
      totalTokenEstimate: 9,
    });
    repository.saveContextManifest(manifest);
    expect(repository.getContextManifest(manifest.id)).toEqual(manifest);
    repository.close();
  });

  it("creates, lists, revises, and explicitly deletes context items without mutating history", () => {
    const repository = new PowRepository(join(temporaryRoot(), "pow.sqlite3"));
    const workspace = repository.createWorkspace("Primary");
    const { project } = repository.createProject(workspace.id, brief());
    const original = registerTextArtifact(repository, workspace.id, project.id, "original note");
    const extracted = registerTextArtifact(repository, workspace.id, project.id, "extracted note");
    const metadata = contextMetadata(original.id, original.blobHash, extracted.id, extracted.blobHash);
    const created = repository.createContextItem(project.id, "Research note", metadata);
    const disposable = repository.createContextItem(project.id, "Disposable note", metadata);

    expect(repository.listContextItems(project.id).map((item) => item.id)).toContain(created.item.id);
    expect(repository.getContextItem(created.item.id)).toEqual(created.item);
    const revised = repository.appendContextItemRevision(
      created.item.id,
      contextMetadata(original.id, original.blobHash, extracted.id, extracted.blobHash, "file"),
      0,
      "Renamed evidence",
    );
    expect(revised.item.name).toBe("Renamed evidence");
    expect(() => repository.appendContextItemRevision(created.item.id, metadata, 0)).toThrow(RevisionConflictError);
    expect(repository.listContextItemRevisions(created.item.id).map((revision) => revision.id)).toEqual([
      created.revision.id,
      revised.revision.id,
    ]);
    expect(repository.getContextItemRevision(created.revision.id)).toEqual(created.revision);
    expect(() => repository.sqlite.prepare(
      "UPDATE context_item_revisions SET parser_id = 'mutated' WHERE id = ?",
    ).run(created.revision.id)).toThrow(/immutable/);

    expect(() => repository.deleteContextItem(disposable.item.id, undefined as never)).toThrow(
      ConfirmationRequiredError,
    );
    expect(() => repository.deleteContextItem(disposable.item.id, {
      itemId: disposable.item.id,
      expectedRowVersion: 0,
      confirmationToken: "DELETE_CONTEXT_ITEM:wrong",
    })).toThrow(ConfirmationRequiredError);
    repository.deleteContextItem(disposable.item.id, {
      itemId: disposable.item.id,
      expectedRowVersion: 0,
      confirmationToken: contextItemDeletionToken(disposable.item.id, 0),
    });
    expect(repository.getContextItem(disposable.item.id)).toBeNull();
    expect(repository.listContextItemRevisions(disposable.item.id)).toEqual([]);
    const deletionAudit = repository.sqlite.prepare(
      "SELECT safe_details_json AS safeDetailsJson FROM audit_events WHERE event_type = 'context_item.deleted'",
    ).get() as { safeDetailsJson: string };
    expect(JSON.parse(deletionAudit.safeDetailsJson)).toEqual({ rowVersion: 0 });
    repository.close();
  });

  it("freezes ordered pack membership and exposes only approved members for use", () => {
    const repository = new PowRepository(join(temporaryRoot(), "pow.sqlite3"));
    const workspace = repository.createWorkspace("Primary");
    const { project } = repository.createProject(workspace.id, brief());
    const original = registerTextArtifact(repository, workspace.id, project.id, "original");
    const extracted = registerTextArtifact(repository, workspace.id, project.id, "extracted");
    const metadata = contextMetadata(original.id, original.blobHash, extracted.id, extracted.blobHash);
    const first = repository.createContextItem(project.id, "First", metadata);
    const second = repository.createContextItem(project.id, "Second", metadata);
    const created = repository.createContextPack(project.id, "Evidence pack", [
      { itemRevisionId: first.revision.id, order: 0, approvalState: "approved" },
      { itemRevisionId: second.revision.id, order: 1, approvalState: "pending" },
    ]);

    const revisedItem = repository.appendContextItemRevision(first.item.id, metadata, 0);
    expect(repository.getContextPackVersion(created.version.id)?.items[0]?.itemRevisionId).toBe(first.revision.id);
    const nextVersion = repository.appendContextPackVersion(created.pack.id, [
      { itemRevisionId: revisedItem.revision.id, order: 0, approvalState: "approved" },
      { itemRevisionId: second.revision.id, order: 1, approvalState: "excluded" },
    ], 0, "Use revised evidence");
    expect(repository.listContextPacks(project.id).map((pack) => pack.id)).toEqual([created.pack.id]);
    expect(repository.listContextPackVersions(created.pack.id).map((version) => version.id)).toEqual([
      created.version.id,
      nextVersion.id,
    ]);
    expect(repository.listApprovedContextPackItems(nextVersion.id)).toEqual([nextVersion.items[0]]);
    expect(() => repository.appendContextPackVersion(created.pack.id, nextVersion.items, 0, "stale"))
      .toThrow(RevisionConflictError);
    expect(() => repository.sqlite.prepare(
      "UPDATE context_pack_version_items SET approval_state = 'approved' WHERE pack_version_id = ? AND order_index = 1",
    ).run(nextVersion.id)).toThrow(/immutable/);
    expect(() => repository.deleteContextItem(first.item.id, {
      itemId: first.item.id,
      expectedRowVersion: 1,
      confirmationToken: contextItemDeletionToken(first.item.id, 1),
    })).toThrow(PersistenceError);
    expect(repository.getContextItem(first.item.id)).not.toBeNull();
    repository.close();
  });
});

describe("FileArtifactStore", () => {
  it("deduplicates exact bytes and detects tampering", () => {
    const root = temporaryRoot();
    const store = new FileArtifactStore(root);
    const first = store.putBytes(Buffer.from("approved context", "utf8"));
    const second = store.putBytes(Buffer.from("approved context", "utf8"));
    expect(second).toEqual(first);
    expect(store.readBytes(first.hash).toString("utf8")).toBe("approved context");

    const path = join(root, "sha256", first.hash.slice(0, 2), first.hash.slice(2, 4), first.hash);
    writeFileSync(path, "tampered", "utf8");
    expect(() => store.readBytes(first.hash)).toThrow(ArtifactIntegrityError);
  });

  it("stores one physical blob for differently classified logical artifacts", () => {
    const root = temporaryRoot();
    const store = new FileArtifactStore(join(root, "artifacts"));
    const repository = new PowRepository(join(root, "pow.sqlite3"));
    const workspace = repository.createWorkspace("Primary");
    const blob = store.putBytes(Buffer.from("same bytes", "utf8"));
    const base = {
      workspaceId: workspace.id,
      projectId: null,
      blobHash: blob.hash,
      byteSize: blob.byteSize,
      mediaType: "text/plain",
      kind: "source",
      provenance: { source: "test" },
      createdAt: nowInstant(),
      createdBy: "local_user" as const,
    };
    repository.registerArtifact({ ...base, id: newId(), sensitivity: "internal" });
    repository.registerArtifact({ ...base, id: newId(), sensitivity: "restricted" });
    expect(repository.sqlite.prepare("SELECT count(*) AS count FROM blobs").get()).toEqual({ count: 1 });
    expect(repository.sqlite.prepare("SELECT count(*) AS count FROM artifacts").get()).toEqual({ count: 2 });
    const physical = join(root, "artifacts", "sha256", blob.hash.slice(0, 2), blob.hash.slice(2, 4), blob.hash);
    expect(readFileSync(physical, "utf8")).toBe("same bytes");
    repository.close();
  });
});

describe("error class .name (API route status-mapping regression)", () => {
  // A bare `class Foo extends Error {}` (or `extends PersistenceError {}`) leaves `.name` at
  // whatever the nearest ancestor set, not "Foo" — every API route's error-to-HTTP-status mapping
  // keys off `.name`, so an unset name silently misroutes a real, well-typed error to a generic 500
  // instead of its documented status. Found live during M7 browser smoke testing. This pins every
  // class in this file, including that each PersistenceError subclass reports its OWN name, not
  // "PersistenceError" inherited from the parent.
  it.each([
    [PersistenceError, "PersistenceError"],
    [RevisionConflictError, "RevisionConflictError"],
    [NotFoundError, "NotFoundError"],
    [ArtifactIntegrityError, "ArtifactIntegrityError"],
    [ConfirmationRequiredError, "ConfirmationRequiredError"],
  ] as const)("%s reports .name %s, not \"Error\" or a parent class's name", (ErrorClass, expectedName) => {
    expect(new ErrorClass("message").name).toBe(expectedName);
  });
});
