import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import {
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
import { makeRunEvent, type WorkflowRunEvent, type WorkflowSpec } from "@pow/workflow-engine";
import { afterEach, describe, expect, it } from "vitest";

import {
  ArtifactIntegrityError,
  ConfirmationRequiredError,
  contextItemDeletionToken,
  FileArtifactStore,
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
    const candidate = first.appendPromptVersion(created.template.id, candidateContent, 0, {
      changeNote: "Require a source note",
      state: "candidate",
    });
    expect(() => first.appendPromptVersion(created.template.id, promptContent("stale"), 0, {
      changeNote: "Stale editor",
    })).toThrow(RevisionConflictError);
    const canonical = first.appendPromptVersion(created.template.id, candidateContent, 1, {
      changeNote: "Record authorized canonical selection",
      state: "canonical",
    });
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
