import { randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";

import {
  ArtifactSchema,
  AuditEventSchema,
  canonicalJson,
  contentHash,
  ContextItemDeletionConfirmationSchema,
  ContextItemRevisionMetadataSchema,
  ContextItemRevisionSchema,
  ContextItemSchema,
  ContextManifestSchema,
  ContextPackSchema,
  ContextPackVersionItemsSchema,
  ContextPackVersionSchema,
  hashBytes,
  newId,
  nowInstant,
  ProjectBriefPayloadSchema,
  ProjectBriefRevisionSchema,
  ProjectSchema,
  WorkspaceSchema,
  type Artifact,
  type AuditEvent,
  type ContextItem,
  type ContextItemDeletionConfirmation,
  type ContextItemRevision,
  type ContextItemRevisionMetadata,
  type ContextManifest,
  type ContextPack,
  type ContextPackVersion,
  type ContextPackVersionItem,
  type Project,
  type ProjectBriefPayload,
  type ProjectBriefRevision,
  type Workspace,
} from "@pow/domain";
import {
  PromptVersionContentSchema,
  promptSpecHash,
  type PromptVersionContent,
} from "@pow/prompt-engine";
import {
  WorkflowSpecSchema,
  storedRunEventHash,
  workflowSpecHash,
  type WorkflowRunEvent,
  type WorkflowSpec,
} from "@pow/workflow-engine";
import Database from "better-sqlite3";
import { and, asc, eq } from "drizzle-orm";
import { drizzle, type BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import { integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

export class PersistenceError extends Error {}
export class RevisionConflictError extends PersistenceError {}
export class NotFoundError extends PersistenceError {}
export class ArtifactIntegrityError extends PersistenceError {}
export class ConfirmationRequiredError extends PersistenceError {}

export const contextItemDeletionToken = (itemId: string, rowVersion: number): string =>
  `DELETE_CONTEXT_ITEM:${itemId}:${rowVersion}`;

export const workspaces = sqliteTable("workspaces", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  currentSettingsRevisionId: text("current_settings_revision_id"),
  rowVersion: integer("row_version").notNull(),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

export const projects = sqliteTable("projects", {
  id: text("id").primaryKey(),
  workspaceId: text("workspace_id").notNull(),
  title: text("title").notNull(),
  lifecycle: text("lifecycle", { enum: ["active", "archived"] }).notNull(),
  currentBriefRevisionId: text("current_brief_revision_id"),
  rowVersion: integer("row_version").notNull(),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
}, (table) => [uniqueIndex("idx_projects_workspace_id").on(table.workspaceId, table.id)]);

export const projectBriefRevisions = sqliteTable("project_brief_revisions", {
  id: text("id").primaryKey(),
  projectId: text("project_id").notNull(),
  revision: integer("revision").notNull(),
  schemaVersion: text("schema_version").notNull(),
  parentVersionId: text("parent_version_id"),
  changeNote: text("change_note").notNull(),
  payloadJson: text("payload_json").notNull(),
  contentHash: text("content_hash").notNull(),
  createdAt: text("created_at").notNull(),
  createdBy: text("created_by", { enum: ["local_user", "system"] }).notNull(),
}, (table) => [uniqueIndex("uq_brief_project_revision").on(table.projectId, table.revision)]);

export const contextManifests = sqliteTable("context_manifests", {
  id: text("id").primaryKey(),
  contextPackVersionId: text("context_pack_version_id").notNull(),
  schemaVersion: text("schema_version").notNull(),
  totalTokenEstimate: integer("total_token_estimate").notNull(),
  manifestJson: text("manifest_json").notNull(),
  createdAt: text("created_at").notNull(),
  createdBy: text("created_by", { enum: ["local_user", "system"] }).notNull(),
});

export const blobs = sqliteTable("blobs", {
  sha256: text("sha256").primaryKey(),
  byteSize: integer("byte_size").notNull(),
  createdAt: text("created_at").notNull(),
  verifiedAt: text("verified_at"),
});

export const artifacts = sqliteTable("artifacts", {
  id: text("id").primaryKey(),
  workspaceId: text("workspace_id").notNull(),
  projectId: text("project_id"),
  blobHash: text("blob_hash").notNull(),
  byteSize: integer("byte_size").notNull(),
  mediaType: text("media_type").notNull(),
  kind: text("kind").notNull(),
  sensitivity: text("sensitivity", { enum: ["public", "internal", "confidential", "restricted"] }).notNull(),
  provenanceJson: text("provenance_json").notNull(),
  createdAt: text("created_at").notNull(),
  createdBy: text("created_by", { enum: ["local_user", "system"] }).notNull(),
});

export const schema = { workspaces, projects, projectBriefRevisions, contextManifests, blobs, artifacts };

const INITIAL_SCHEMA_SQL = `
CREATE TABLE workspace_settings_revisions (
  id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  schema_version TEXT NOT NULL, parent_version_id TEXT, change_note TEXT NOT NULL,
  settings_json TEXT NOT NULL CHECK(json_valid(settings_json)), content_hash TEXT NOT NULL,
  created_at TEXT NOT NULL, created_by TEXT NOT NULL CHECK(created_by IN ('local_user','system')),
  UNIQUE(workspace_id, content_hash)
);
CREATE TABLE context_items (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL, current_revision_id TEXT NOT NULL, row_version INTEGER NOT NULL CHECK(row_version >= 0),
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE context_item_revisions (
  id TEXT PRIMARY KEY, item_id TEXT NOT NULL REFERENCES context_items(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL CHECK(revision > 0), schema_version TEXT NOT NULL,
  source_kind TEXT NOT NULL, source_locator TEXT, original_artifact_id TEXT NOT NULL REFERENCES artifacts(id),
  extracted_artifact_id TEXT NOT NULL REFERENCES artifacts(id), original_hash TEXT NOT NULL,
  extracted_hash TEXT NOT NULL, parser_id TEXT NOT NULL, parser_version TEXT NOT NULL,
  source_quality TEXT NOT NULL, confidence_bps INTEGER CHECK(confidence_bps BETWEEN 0 AND 10000),
  sensitivity TEXT NOT NULL CHECK(sensitivity IN ('public','internal','confidential','restricted')),
  trust TEXT NOT NULL, relevance_tags_json TEXT NOT NULL CHECK(json_valid(relevance_tags_json)),
  injection_flags_json TEXT NOT NULL CHECK(json_valid(injection_flags_json)),
  warnings_json TEXT NOT NULL CHECK(json_valid(warnings_json)), content_hash TEXT NOT NULL, created_at TEXT NOT NULL,
  created_by TEXT NOT NULL CHECK(created_by IN ('local_user','system')), UNIQUE(item_id, revision)
);
CREATE TABLE context_packs (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL, current_version_id TEXT NOT NULL, row_version INTEGER NOT NULL CHECK(row_version >= 0),
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE context_pack_versions (
  id TEXT PRIMARY KEY, pack_id TEXT NOT NULL REFERENCES context_packs(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL CHECK(revision > 0), schema_version TEXT NOT NULL, parent_version_id TEXT,
  change_note TEXT NOT NULL, content_hash TEXT NOT NULL, created_at TEXT NOT NULL,
  created_by TEXT NOT NULL CHECK(created_by IN ('local_user','system')), UNIQUE(pack_id, revision)
);
CREATE TABLE context_pack_version_items (
  pack_version_id TEXT NOT NULL REFERENCES context_pack_versions(id) ON DELETE CASCADE,
  item_revision_id TEXT NOT NULL REFERENCES context_item_revisions(id) ON DELETE RESTRICT,
  order_index INTEGER NOT NULL CHECK(order_index >= 0), approval_state TEXT NOT NULL
    CHECK(approval_state IN ('approved','pending','excluded')),
  PRIMARY KEY(pack_version_id, item_revision_id), UNIQUE(pack_version_id, order_index)
);
CREATE TABLE redactions (
  id TEXT PRIMARY KEY, item_revision_id TEXT NOT NULL REFERENCES context_item_revisions(id) ON DELETE CASCADE,
  source_artifact_hash TEXT NOT NULL, start_offset INTEGER NOT NULL CHECK(start_offset >= 0),
  end_offset INTEGER NOT NULL CHECK(end_offset > start_offset), replacement TEXT NOT NULL,
  reason TEXT, created_at TEXT NOT NULL, created_by TEXT NOT NULL CHECK(created_by IN ('local_user','system'))
);
CREATE TABLE context_manifest_items (
  manifest_id TEXT NOT NULL REFERENCES context_manifests(id) ON DELETE CASCADE,
  order_index INTEGER NOT NULL CHECK(order_index >= 0),
  item_revision_id TEXT NOT NULL REFERENCES context_item_revisions(id) ON DELETE RESTRICT,
  artifact_hash TEXT NOT NULL, approved_excerpt_artifact_id TEXT NOT NULL REFERENCES artifacts(id),
  approved_excerpt_hash TEXT NOT NULL, sensitivity TEXT NOT NULL
    CHECK(sensitivity IN ('public','internal','confidential','restricted')),
  token_estimate INTEGER NOT NULL CHECK(token_estimate >= 0),
  PRIMARY KEY(manifest_id, order_index), UNIQUE(manifest_id, item_revision_id)
);
CREATE TABLE context_manifest_item_redactions (
  manifest_id TEXT NOT NULL, item_order_index INTEGER NOT NULL, redaction_id TEXT NOT NULL REFERENCES redactions(id),
  redaction_order INTEGER NOT NULL CHECK(redaction_order >= 0),
  PRIMARY KEY(manifest_id, item_order_index, redaction_order),
  FOREIGN KEY(manifest_id, item_order_index) REFERENCES context_manifest_items(manifest_id, order_index) ON DELETE CASCADE
);
CREATE TABLE export_bundles (
  id TEXT PRIMARY KEY, schema_version TEXT NOT NULL, workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  project_id TEXT REFERENCES projects(id), manifest_artifact_id TEXT NOT NULL REFERENCES artifacts(id),
  manifest_json TEXT NOT NULL CHECK(json_valid(manifest_json)), created_at TEXT NOT NULL,
  created_by TEXT NOT NULL CHECK(created_by IN ('local_user','system'))
);
CREATE TABLE export_bundle_items (
  bundle_id TEXT NOT NULL REFERENCES export_bundles(id) ON DELETE CASCADE,
  order_index INTEGER NOT NULL CHECK(order_index >= 0), logical_path TEXT NOT NULL,
  artifact_id TEXT NOT NULL REFERENCES artifacts(id), artifact_hash TEXT NOT NULL,
  byte_size INTEGER NOT NULL CHECK(byte_size >= 0), media_type TEXT NOT NULL,
  sensitivity TEXT NOT NULL CHECK(sensitivity IN ('public','internal','confidential','restricted')),
  PRIMARY KEY(bundle_id, order_index), UNIQUE(bundle_id, logical_path)
);
CREATE TABLE audit_events (
  sequence INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, workspace_id TEXT NOT NULL,
  project_id TEXT, event_type TEXT NOT NULL, actor TEXT NOT NULL CHECK(actor IN ('local_user','system')),
  subject_type TEXT NOT NULL, subject_id TEXT NOT NULL, subject_hash TEXT,
  safe_details_json TEXT NOT NULL CHECK(json_valid(safe_details_json)), created_at TEXT NOT NULL
);
CREATE INDEX idx_settings_workspace ON workspace_settings_revisions(workspace_id, created_at, id);
CREATE INDEX idx_context_items_project ON context_items(project_id, created_at, id);
CREATE INDEX idx_context_revisions_item ON context_item_revisions(item_id, revision);
CREATE INDEX idx_context_packs_project ON context_packs(project_id, created_at, id);
CREATE INDEX idx_pack_versions_pack ON context_pack_versions(pack_id, revision);
CREATE INDEX idx_artifacts_blob ON artifacts(blob_hash);
CREATE INDEX idx_artifacts_project ON artifacts(project_id, created_at, id);
CREATE INDEX idx_audit_workspace ON audit_events(workspace_id, sequence);
CREATE INDEX idx_audit_project ON audit_events(project_id, sequence);
CREATE TRIGGER project_brief_revisions_no_update BEFORE UPDATE ON project_brief_revisions
BEGIN SELECT RAISE(ABORT, 'brief revisions are immutable'); END;
CREATE TRIGGER context_item_revisions_no_update BEFORE UPDATE ON context_item_revisions
BEGIN SELECT RAISE(ABORT, 'context revisions are immutable'); END;
CREATE TRIGGER context_pack_versions_no_update BEFORE UPDATE ON context_pack_versions
BEGIN SELECT RAISE(ABORT, 'context pack versions are immutable'); END;
CREATE TRIGGER context_pack_version_items_no_update BEFORE UPDATE ON context_pack_version_items
BEGIN SELECT RAISE(ABORT, 'context pack membership is immutable'); END;
CREATE TRIGGER context_pack_version_items_no_delete BEFORE DELETE ON context_pack_version_items
BEGIN SELECT RAISE(ABORT, 'context pack membership is immutable'); END;
CREATE TRIGGER context_manifests_no_update BEFORE UPDATE ON context_manifests
BEGIN SELECT RAISE(ABORT, 'context manifests are immutable'); END;
CREATE TRIGGER audit_events_no_update BEFORE UPDATE ON audit_events
BEGIN SELECT RAISE(ABORT, 'audit events are append-only'); END;
CREATE TRIGGER audit_events_no_delete BEFORE DELETE ON audit_events
BEGIN SELECT RAISE(ABORT, 'audit events are append-only'); END;
`;

const BOOTSTRAP_SQL = `
CREATE TABLE IF NOT EXISTS pow_schema_migrations (
  id TEXT PRIMARY KEY,
  sha256 TEXT NOT NULL,
  applied_at TEXT NOT NULL,
  app_version TEXT NOT NULL
);
`;

const CORE_SCHEMA_SQL = `
CREATE TABLE workspaces (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, current_settings_revision_id TEXT,
  row_version INTEGER NOT NULL CHECK(row_version >= 0), created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE projects (
  id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  title TEXT NOT NULL, lifecycle TEXT NOT NULL CHECK(lifecycle IN ('active','archived')),
  current_brief_revision_id TEXT, row_version INTEGER NOT NULL CHECK(row_version >= 0),
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX idx_projects_workspace_id ON projects(workspace_id, id);
CREATE TABLE project_brief_revisions (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL CHECK(revision > 0), schema_version TEXT NOT NULL, parent_version_id TEXT,
  change_note TEXT NOT NULL, payload_json TEXT NOT NULL CHECK(json_valid(payload_json)), content_hash TEXT NOT NULL,
  created_at TEXT NOT NULL, created_by TEXT NOT NULL CHECK(created_by IN ('local_user','system')),
  UNIQUE(project_id, revision)
);
CREATE TABLE blobs (
  sha256 TEXT PRIMARY KEY, byte_size INTEGER NOT NULL CHECK(byte_size >= 0),
  created_at TEXT NOT NULL, verified_at TEXT
);
CREATE TABLE artifacts (
  id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  project_id TEXT REFERENCES projects(id) ON DELETE CASCADE, blob_hash TEXT NOT NULL REFERENCES blobs(sha256) ON DELETE RESTRICT,
  byte_size INTEGER NOT NULL CHECK(byte_size >= 0), media_type TEXT NOT NULL, kind TEXT NOT NULL,
  sensitivity TEXT NOT NULL CHECK(sensitivity IN ('public','internal','confidential','restricted')),
  provenance_json TEXT NOT NULL CHECK(json_valid(provenance_json)), created_at TEXT NOT NULL,
  created_by TEXT NOT NULL CHECK(created_by IN ('local_user','system'))
);
CREATE TABLE context_manifests (
  id TEXT PRIMARY KEY, context_pack_version_id TEXT NOT NULL, schema_version TEXT NOT NULL,
  total_token_estimate INTEGER NOT NULL CHECK(total_token_estimate >= 0),
  manifest_json TEXT NOT NULL CHECK(json_valid(manifest_json)), created_at TEXT NOT NULL,
  created_by TEXT NOT NULL CHECK(created_by IN ('local_user','system'))
);
`;

const MIGRATION_ID = "0000_m1_storage";
const MIGRATION_SQL = `${CORE_SCHEMA_SQL}${INITIAL_SCHEMA_SQL}`;
const MIGRATION_HASH = hashBytes(Buffer.from(MIGRATION_SQL, "utf8"));

const PROMPT_SCHEMA_SQL = `
CREATE TABLE prompt_templates (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL, description TEXT,
  current_version_id TEXT NOT NULL REFERENCES prompt_versions(id) DEFERRABLE INITIALLY DEFERRED,
  row_version INTEGER NOT NULL CHECK(row_version >= 0), created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE prompt_versions (
  id TEXT PRIMARY KEY, template_id TEXT NOT NULL REFERENCES prompt_templates(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL CHECK(revision > 0), schema_version TEXT NOT NULL,
  parent_version_id TEXT REFERENCES prompt_versions(id) ON DELETE RESTRICT, change_note TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('draft','candidate','canonical','archived')),
  content_json TEXT NOT NULL CHECK(json_valid(content_json)), content_hash TEXT NOT NULL,
  created_at TEXT NOT NULL, created_by TEXT NOT NULL CHECK(created_by IN ('local_user','system')),
  UNIQUE(template_id, revision)
);
CREATE INDEX idx_prompt_templates_project ON prompt_templates(project_id, created_at, id);
CREATE INDEX idx_prompt_versions_template ON prompt_versions(template_id, revision, id);
CREATE TRIGGER prompt_versions_no_update BEFORE UPDATE ON prompt_versions
BEGIN SELECT RAISE(ABORT, 'prompt versions are immutable'); END;
CREATE TRIGGER prompt_versions_no_delete BEFORE DELETE ON prompt_versions
BEGIN SELECT RAISE(ABORT, 'prompt versions are immutable'); END;
`;
const PROMPT_MIGRATION_ID = "0001_m2_prompt_versions";
const PROMPT_MIGRATION_HASH = hashBytes(Buffer.from(PROMPT_SCHEMA_SQL, "utf8"));

const WORKFLOW_SCHEMA_SQL = `
CREATE TABLE workflow_templates (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL, description TEXT,
  current_version_id TEXT NOT NULL REFERENCES workflow_versions(id) DEFERRABLE INITIALLY DEFERRED,
  row_version INTEGER NOT NULL CHECK(row_version >= 0), created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE workflow_versions (
  id TEXT PRIMARY KEY, template_id TEXT NOT NULL REFERENCES workflow_templates(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL CHECK(revision > 0), schema_version TEXT NOT NULL,
  parent_version_id TEXT REFERENCES workflow_versions(id) ON DELETE RESTRICT, change_note TEXT NOT NULL,
  spec_json TEXT NOT NULL CHECK(json_valid(spec_json)), spec_hash TEXT NOT NULL,
  created_at TEXT NOT NULL, created_by TEXT NOT NULL CHECK(created_by IN ('local_user','system')),
  UNIQUE(template_id, revision)
);
CREATE TABLE workflow_steps (
  workflow_version_id TEXT NOT NULL REFERENCES workflow_versions(id) ON DELETE CASCADE,
  order_index INTEGER NOT NULL CHECK(order_index >= 0), step_id TEXT NOT NULL,
  prompt_template_id TEXT REFERENCES prompt_templates(id) ON DELETE RESTRICT,
  prompt_version_id TEXT REFERENCES prompt_versions(id) ON DELETE RESTRICT,
  step_json TEXT NOT NULL CHECK(json_valid(step_json)), step_hash TEXT NOT NULL,
  PRIMARY KEY(workflow_version_id, order_index), UNIQUE(workflow_version_id, step_id)
);
CREATE TABLE workflow_runs (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  workflow_template_id TEXT NOT NULL REFERENCES workflow_templates(id) ON DELETE RESTRICT,
  workflow_version_id TEXT NOT NULL REFERENCES workflow_versions(id) ON DELETE RESTRICT,
  status TEXT NOT NULL CHECK(status IN ('queued','running','awaiting_approval','succeeded','failed','cancelled')),
  row_version INTEGER NOT NULL CHECK(row_version >= 0), current_step_index INTEGER CHECK(current_step_index >= 0),
  input_json TEXT NOT NULL CHECK(json_valid(input_json)), input_hash TEXT NOT NULL,
  token_total INTEGER NOT NULL CHECK(token_total >= 0), cost_microusd_total INTEGER NOT NULL CHECK(cost_microusd_total >= 0),
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, completed_at TEXT
);
CREATE TABLE workflow_run_events (
  id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES workflow_runs(id) ON DELETE CASCADE,
  sequence INTEGER NOT NULL CHECK(sequence > 0), at TEXT NOT NULL, event_type TEXT NOT NULL,
  payload_json TEXT NOT NULL CHECK(json_valid(payload_json)), previous_event_hash TEXT, event_hash TEXT NOT NULL,
  UNIQUE(run_id, sequence), UNIQUE(run_id, event_hash)
);
CREATE TABLE workflow_approval_decisions (
  id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES workflow_runs(id) ON DELETE CASCADE,
  gate_step_id TEXT NOT NULL, decision TEXT NOT NULL CHECK(decision IN ('approved','rejected')),
  authority_ref TEXT NOT NULL, actor TEXT NOT NULL CHECK(actor = 'local_user'),
  note TEXT, decision_hash TEXT NOT NULL, created_at TEXT NOT NULL,
  UNIQUE(run_id, gate_step_id)
);
CREATE TABLE workflow_run_artifacts (
  id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES workflow_runs(id) ON DELETE CASCADE,
  step_id TEXT NOT NULL, name TEXT NOT NULL, artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE RESTRICT,
  media_type TEXT NOT NULL, byte_size INTEGER NOT NULL CHECK(byte_size >= 0), content_hash TEXT NOT NULL,
  created_at TEXT NOT NULL, UNIQUE(run_id, step_id, name)
);
CREATE INDEX idx_workflow_templates_project ON workflow_templates(project_id, created_at, id);
CREATE INDEX idx_workflow_versions_template ON workflow_versions(template_id, revision, id);
CREATE INDEX idx_workflow_steps_version ON workflow_steps(workflow_version_id, order_index);
CREATE INDEX idx_workflow_runs_project ON workflow_runs(project_id, created_at, id);
CREATE INDEX idx_workflow_events_run ON workflow_run_events(run_id, sequence);
CREATE INDEX idx_workflow_artifacts_run ON workflow_run_artifacts(run_id, created_at, id);
CREATE TRIGGER workflow_steps_validate_scope BEFORE INSERT ON workflow_steps
BEGIN
  SELECT CASE WHEN (NEW.prompt_template_id IS NULL) <> (NEW.prompt_version_id IS NULL)
    THEN RAISE(ABORT, 'workflow step prompt references must be paired') END;
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM workflow_versions wv
    JOIN workflow_templates wt ON wt.id = wv.template_id
    JOIN prompt_versions pv ON pv.id = NEW.prompt_version_id
    JOIN prompt_templates pt ON pt.id = NEW.prompt_template_id
    WHERE wv.id = NEW.workflow_version_id AND pv.template_id = pt.id AND pt.project_id = wt.project_id
  ) AND NEW.prompt_template_id IS NOT NULL
    THEN RAISE(ABORT, 'workflow step prompt is outside workflow project scope') END;
END;
CREATE TRIGGER workflow_runs_validate_scope BEFORE INSERT ON workflow_runs
BEGIN
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM workflow_templates wt JOIN workflow_versions wv ON wv.template_id = wt.id
    WHERE wt.id = NEW.workflow_template_id AND wv.id = NEW.workflow_version_id
      AND wt.project_id = NEW.project_id
  ) THEN RAISE(ABORT, 'workflow run references are inconsistent') END;
END;
CREATE TRIGGER workflow_run_artifacts_validate BEFORE INSERT ON workflow_run_artifacts
BEGIN
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM workflow_runs wr JOIN projects p ON p.id = wr.project_id
    JOIN artifacts a ON a.id = NEW.artifact_id
    WHERE wr.id = NEW.run_id AND a.workspace_id = p.workspace_id
      AND (a.project_id IS NULL OR a.project_id = wr.project_id)
      AND a.blob_hash = NEW.content_hash AND a.byte_size = NEW.byte_size AND a.media_type = NEW.media_type
  ) THEN RAISE(ABORT, 'run artifact integrity or project scope mismatch') END;
END;
CREATE TRIGGER workflow_versions_no_update BEFORE UPDATE ON workflow_versions
BEGIN SELECT RAISE(ABORT, 'workflow versions are immutable'); END;
CREATE TRIGGER workflow_versions_no_delete BEFORE DELETE ON workflow_versions
BEGIN SELECT RAISE(ABORT, 'workflow versions are immutable'); END;
CREATE TRIGGER workflow_steps_no_update BEFORE UPDATE ON workflow_steps
BEGIN SELECT RAISE(ABORT, 'workflow steps are immutable'); END;
CREATE TRIGGER workflow_steps_no_delete BEFORE DELETE ON workflow_steps
BEGIN SELECT RAISE(ABORT, 'workflow steps are immutable'); END;
CREATE TRIGGER workflow_run_events_no_update BEFORE UPDATE ON workflow_run_events
BEGIN SELECT RAISE(ABORT, 'workflow run events are append-only'); END;
CREATE TRIGGER workflow_run_events_no_delete BEFORE DELETE ON workflow_run_events
BEGIN SELECT RAISE(ABORT, 'workflow run events are append-only'); END;
CREATE TRIGGER workflow_approval_decisions_no_update BEFORE UPDATE ON workflow_approval_decisions
BEGIN SELECT RAISE(ABORT, 'approval decisions are immutable'); END;
CREATE TRIGGER workflow_approval_decisions_no_delete BEFORE DELETE ON workflow_approval_decisions
BEGIN SELECT RAISE(ABORT, 'approval decisions are immutable'); END;
CREATE TRIGGER workflow_run_artifacts_no_update BEFORE UPDATE ON workflow_run_artifacts
BEGIN SELECT RAISE(ABORT, 'workflow run artifacts are immutable'); END;
CREATE TRIGGER workflow_run_artifacts_no_delete BEFORE DELETE ON workflow_run_artifacts
BEGIN SELECT RAISE(ABORT, 'workflow run artifacts are immutable'); END;
`;
const WORKFLOW_MIGRATION_ID = "0002_m3_workflow_runs";
const WORKFLOW_MIGRATION_HASH = hashBytes(Buffer.from(WORKFLOW_SCHEMA_SQL, "utf8"));

const parseJson = (value: string): unknown => JSON.parse(value) as unknown;

export const PROMPT_VERSION_STATES = ["draft", "candidate", "canonical", "archived"] as const;
export type PromptVersionState = (typeof PROMPT_VERSION_STATES)[number];

export interface PromptTemplate {
  id: string;
  projectId: string;
  name: string;
  description: string | null;
  currentVersionId: string;
  rowVersion: number;
  createdAt: string;
  updatedAt: string;
}

export interface PromptVersion {
  id: string;
  templateId: string;
  revision: number;
  schemaVersion: "1.0.0";
  parentVersionId: string | null;
  changeNote: string;
  state: PromptVersionState;
  content: PromptVersionContent;
  contentHash: string;
  createdAt: string;
  createdBy: "local_user" | "system";
}

export interface CreatePromptTemplateOptions {
  name: string;
  description?: string | null;
  state?: PromptVersionState;
  changeNote?: string;
}

export interface AppendPromptVersionOptions {
  /** An already-authorized lifecycle fact; persistence deliberately does not decide promotion eligibility. */
  state?: PromptVersionState;
  changeNote: string;
}

export interface WorkflowTemplate {
  id: string;
  projectId: string;
  name: string;
  description: string | null;
  currentVersionId: string;
  rowVersion: number;
  createdAt: string;
  updatedAt: string;
}

export interface WorkflowVersion {
  id: string;
  templateId: string;
  revision: number;
  schemaVersion: "1.0.0";
  parentVersionId: string | null;
  changeNote: string;
  spec: WorkflowSpec;
  specHash: string;
  createdAt: string;
  createdBy: "local_user" | "system";
}

export interface CreateWorkflowTemplateOptions {
  name: string;
  description?: string | null;
  changeNote?: string;
}

export interface AppendWorkflowVersionOptions {
  changeNote: string;
}

export const WORKFLOW_RUN_STATUSES = [
  "queued", "running", "awaiting_approval", "succeeded", "failed", "cancelled",
] as const;
export type WorkflowRunStatus = (typeof WORKFLOW_RUN_STATUSES)[number];

export interface WorkflowRun {
  id: string;
  projectId: string;
  workflowTemplateId: string;
  workflowVersionId: string;
  status: WorkflowRunStatus;
  rowVersion: number;
  currentStepIndex: number | null;
  input: unknown;
  inputHash: string;
  tokenTotal: number;
  costMicrousdTotal: number;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

export interface WorkflowApprovalDecision {
  id: string;
  runId: string;
  gateStepId: string;
  decision: "approved" | "rejected";
  /** External authority identity. Persistence records this fact and never determines authorization. */
  authorityRef: string;
  actor: "local_user";
  note: string | null;
  decisionHash: string;
  createdAt: string;
}

export interface WorkflowRunArtifact {
  id: string;
  runId: string;
  stepId: string;
  name: string;
  artifactId: string;
  mediaType: string;
  byteSize: number;
  contentHash: string;
  createdAt: string;
}

export interface RunArtifactInput {
  id?: string;
  stepId: string;
  name: string;
  artifactId: string;
  mediaType: string;
  byteSize: number;
  contentHash: string;
}

export interface RunCheckpointInput {
  status: WorkflowRunStatus;
  currentStepIndex: number | null;
  tokenTotal: number;
  costMicrousdTotal: number;
  events: WorkflowRunEvent[];
  artifacts?: RunArtifactInput[];
}

export interface RecordApprovalDecisionInput {
  decision: "approved" | "rejected";
  authorityRef: string;
  actor?: "local_user";
  note?: string | null;
  expectedRunRowVersion: number;
  /** The lifecycle result already selected by the workflow authority/runner. */
  resultingStatus: "running" | "failed" | "cancelled";
  currentStepIndex: number | null;
  event: WorkflowRunEvent;
}

const parsePromptVersionState = (value: unknown): PromptVersionState => {
  if (typeof value !== "string" || !PROMPT_VERSION_STATES.includes(value as PromptVersionState)) {
    throw new PersistenceError("invalid prompt version state");
  }
  return value as PromptVersionState;
};

const requireLabel = (value: string, field: string): string => {
  const normalized = value.trim();
  if (normalized.length === 0 || normalized.length > 200) {
    throw new PersistenceError(`${field} must contain 1 to 200 characters`);
  }
  return normalized;
};

const normalizeDescription = (value: string | null | undefined): string | null => {
  if (value === null || value === undefined) return null;
  const normalized = value.trim();
  if (normalized.length > 2_000) throw new PersistenceError("prompt template description is too long");
  return normalized.length === 0 ? null : normalized;
};

export interface ArtifactWriteResult {
  hash: string;
  byteSize: number;
}

export class FileArtifactStore {
  readonly root: string;

  constructor(root: string) {
    this.root = resolve(root);
    mkdirSync(join(this.root, "sha256"), { recursive: true });
  }

  private pathFor(hash: string): string {
    if (!/^[0-9a-f]{64}$/.test(hash)) throw new ArtifactIntegrityError("invalid artifact hash");
    return join(this.root, "sha256", hash.slice(0, 2), hash.slice(2, 4), hash);
  }

  putBytes(value: Uint8Array): ArtifactWriteResult {
    const bytes = Buffer.from(value);
    const hash = hashBytes(bytes);
    const target = this.pathFor(hash);
    mkdirSync(dirname(target), { recursive: true });
    if (existsSync(target)) {
      this.verify(hash, bytes.byteLength);
      return { hash, byteSize: bytes.byteLength };
    }
    const temporary = join(dirname(target), `.${hash}.${randomUUID()}.part`);
    let descriptor: number | undefined;
    try {
      descriptor = openSync(temporary, "wx", 0o600);
      writeFileSync(descriptor, bytes);
      closeSync(descriptor);
      descriptor = undefined;
      renameSync(temporary, target);
      this.verify(hash, bytes.byteLength);
      return { hash, byteSize: bytes.byteLength };
    } finally {
      if (descriptor !== undefined) closeSync(descriptor);
      rmSync(temporary, { force: true });
    }
  }

  readBytes(hash: string): Buffer {
    const bytes = readFileSync(this.pathFor(hash));
    if (hashBytes(bytes) !== hash) throw new ArtifactIntegrityError(`artifact hash mismatch: ${hash}`);
    return bytes;
  }

  verify(hash: string, expectedSize?: number): void {
    const path = this.pathFor(hash);
    const size = statSync(path).size;
    if (expectedSize !== undefined && size !== expectedSize) {
      throw new ArtifactIntegrityError(`artifact size mismatch: ${hash}`);
    }
    if (hashBytes(readFileSync(path)) !== hash) throw new ArtifactIntegrityError(`artifact hash mismatch: ${hash}`);
  }
}

export class PowRepository {
  readonly sqlite: Database.Database;
  readonly db: BetterSQLite3Database<typeof schema>;

  constructor(databasePath: string) {
    if (databasePath !== ":memory:") mkdirSync(dirname(resolve(databasePath)), { recursive: true });
    this.sqlite = new Database(databasePath, { timeout: 5_000 });
    this.sqlite.pragma("foreign_keys = ON");
    this.sqlite.pragma("trusted_schema = OFF");
    if (databasePath !== ":memory:") {
      this.sqlite.pragma("journal_mode = WAL");
      this.sqlite.pragma("synchronous = FULL");
    }
    this.runMigrations();
    this.db = drizzle(this.sqlite, { schema });
  }

  private runMigrations(): void {
    this.sqlite.exec(BOOTSTRAP_SQL);
    this.applyMigration(MIGRATION_ID, MIGRATION_HASH, MIGRATION_SQL, "0.1.0-m1");
    this.applyMigration(PROMPT_MIGRATION_ID, PROMPT_MIGRATION_HASH, PROMPT_SCHEMA_SQL, "0.2.0-m2");
    this.applyMigration(WORKFLOW_MIGRATION_ID, WORKFLOW_MIGRATION_HASH, WORKFLOW_SCHEMA_SQL, "0.3.0-m3");
  }

  private applyMigration(id: string, hash: string, sql: string, appVersion: string): void {
    const applied = this.sqlite.prepare("SELECT sha256 FROM pow_schema_migrations WHERE id = ?").get(id) as
      | { sha256: string }
      | undefined;
    if (applied !== undefined) {
      if (applied.sha256 !== hash) throw new PersistenceError(`applied migration changed: ${id}`);
      return;
    }
    this.sqlite.exec("BEGIN IMMEDIATE");
    try {
      this.sqlite.exec(sql);
      this.sqlite.prepare(
        "INSERT INTO pow_schema_migrations(id, sha256, applied_at, app_version) VALUES (?, ?, ?, ?)",
      ).run(id, hash, nowInstant(), appVersion);
      this.sqlite.exec("COMMIT");
    } catch (error) {
      if (this.sqlite.inTransaction) this.sqlite.exec("ROLLBACK");
      throw new PersistenceError(`migration failed (${id}): ${error instanceof Error ? error.message : "unknown error"}`);
    }
  }

  quickCheck(): void {
    const result = this.sqlite.pragma("quick_check", { simple: true });
    if (result !== "ok") throw new PersistenceError(`SQLite quick_check failed: ${String(result)}`);
  }

  async backup(destination: string): Promise<void> {
    mkdirSync(dirname(resolve(destination)), { recursive: true });
    await this.sqlite.backup(destination);
    const backup = new Database(destination, { readonly: true, fileMustExist: true });
    try {
      const result = backup.pragma("quick_check", { simple: true });
      if (result !== "ok") throw new PersistenceError(`backup quick_check failed: ${String(result)}`);
    } finally {
      backup.close();
    }
  }

  createWorkspace(name: string): Workspace {
    const timestamp = nowInstant();
    const workspace = WorkspaceSchema.parse({
      id: newId(), name, currentSettingsRevisionId: null, rowVersion: 0, createdAt: timestamp, updatedAt: timestamp,
    });
    this.db.insert(workspaces).values(workspace).run();
    return workspace;
  }

  getWorkspace(id: string): Workspace | null {
    const row = this.db.select().from(workspaces).where(eq(workspaces.id, id)).get();
    return row === undefined ? null : WorkspaceSchema.parse(row);
  }

  listWorkspaces(): Workspace[] {
    return this.db.select().from(workspaces)
      .orderBy(asc(workspaces.createdAt), asc(workspaces.id)).all()
      .map((row) => WorkspaceSchema.parse(row));
  }

  createProject(workspaceId: string, brief: ProjectBriefPayload): { project: Project; brief: ProjectBriefRevision } {
    if (this.getWorkspace(workspaceId) === null) throw new NotFoundError(`workspace not found: ${workspaceId}`);
    const timestamp = nowInstant();
    const projectId = newId();
    const briefId = newId();
    const parsedPayload = ProjectBriefPayloadSchema.parse(brief);
    const project = ProjectSchema.parse({
      id: projectId,
      workspaceId,
      title: parsedPayload.title,
      lifecycle: "active",
      currentBriefRevisionId: briefId,
      rowVersion: 0,
      createdAt: timestamp,
      updatedAt: timestamp,
    });
    const revision = ProjectBriefRevisionSchema.parse({
      id: briefId,
      projectId,
      revision: 1,
      schemaVersion: "1.0.0",
      parentVersionId: null,
      changeNote: "Initial brief",
      payload: parsedPayload,
      contentHash: contentHash(parsedPayload),
      createdAt: timestamp,
      createdBy: "local_user",
    });
    this.sqlite.transaction(() => {
      this.db.insert(projects).values(project).run();
      this.db.insert(projectBriefRevisions).values({
        ...revision,
        payloadJson: canonicalJson(revision.payload),
      }).run();
      this.appendAudit({
        workspaceId,
        projectId,
        eventType: "project.created",
        subjectType: "project",
        subjectId: projectId,
        subjectHash: revision.contentHash,
        safeDetails: { briefRevision: 1 },
      });
    })();
    return { project, brief: revision };
  }

  listProjects(workspaceId: string): Project[] {
    return this.db.select().from(projects)
      .where(eq(projects.workspaceId, workspaceId))
      .orderBy(asc(projects.createdAt), asc(projects.id)).all()
      .map((row) => ProjectSchema.parse(row));
  }

  getProject(id: string): Project | null {
    const row = this.db.select().from(projects).where(eq(projects.id, id)).get();
    return row === undefined ? null : ProjectSchema.parse(row);
  }

  appendBriefRevision(
    projectId: string,
    brief: ProjectBriefPayload,
    expectedRowVersion: number,
    changeNote: string,
  ): ProjectBriefRevision {
    const project = this.getProject(projectId);
    if (project === null) throw new NotFoundError(`project not found: ${projectId}`);
    if (project.rowVersion !== expectedRowVersion) throw new RevisionConflictError("project revision is stale");
    const parsedPayload = ProjectBriefPayloadSchema.parse(brief);
    const timestamp = nowInstant();
    const revision = ProjectBriefRevisionSchema.parse({
      id: newId(), projectId, revision: expectedRowVersion + 2, schemaVersion: "1.0.0",
      parentVersionId: project.currentBriefRevisionId, changeNote, payload: parsedPayload,
      contentHash: contentHash(parsedPayload), createdAt: timestamp, createdBy: "local_user",
    });
    this.sqlite.transaction(() => {
      this.db.insert(projectBriefRevisions).values({ ...revision, payloadJson: canonicalJson(revision.payload) }).run();
      const update = this.db.update(projects).set({
        title: parsedPayload.title,
        currentBriefRevisionId: revision.id,
        rowVersion: expectedRowVersion + 1,
        updatedAt: timestamp,
      }).where(and(eq(projects.id, projectId), eq(projects.rowVersion, expectedRowVersion))).run();
      if (update.changes !== 1) throw new RevisionConflictError("project changed before revision was saved");
      this.appendAudit({
        workspaceId: project.workspaceId,
        projectId,
        eventType: "project.brief_revised",
        subjectType: "project_brief_revision",
        subjectId: revision.id,
        subjectHash: revision.contentHash,
        safeDetails: { revision: revision.revision },
      });
    })();
    return revision;
  }

  getBriefRevision(id: string): ProjectBriefRevision | null {
    const row = this.db.select().from(projectBriefRevisions).where(eq(projectBriefRevisions.id, id)).get();
    if (row === undefined) return null;
    const { payloadJson, ...revision } = row;
    return ProjectBriefRevisionSchema.parse({ ...revision, payload: parseJson(payloadJson) });
  }

  private assertContextArtifacts(project: Project, metadata: ContextItemRevisionMetadata): void {
    const original = this.getArtifact(metadata.originalArtifactId);
    const extracted = this.getArtifact(metadata.extractedArtifactId);
    if (original === null) throw new NotFoundError(`original artifact not found: ${metadata.originalArtifactId}`);
    if (extracted === null) throw new NotFoundError(`extracted artifact not found: ${metadata.extractedArtifactId}`);
    for (const artifact of [original, extracted]) {
      if (artifact.workspaceId !== project.workspaceId || (artifact.projectId !== null && artifact.projectId !== project.id)) {
        throw new PersistenceError(`artifact is outside project scope: ${artifact.id}`);
      }
    }
    if (original.blobHash !== metadata.originalHash || extracted.blobHash !== metadata.extractedHash) {
      throw new ArtifactIntegrityError("context metadata does not match registered artifact hashes");
    }
  }

  private insertContextRevision(revision: ContextItemRevision): void {
    this.sqlite.prepare(
      `INSERT INTO context_item_revisions
       (id, item_id, revision, schema_version, source_kind, source_locator, original_artifact_id,
        extracted_artifact_id, original_hash, extracted_hash, parser_id, parser_version, source_quality,
        confidence_bps, sensitivity, trust, relevance_tags_json, injection_flags_json, warnings_json,
        content_hash, created_at, created_by)
       VALUES (@id, @itemId, @revision, @schemaVersion, @sourceKind, @sourceLocator, @originalArtifactId,
        @extractedArtifactId, @originalHash, @extractedHash, @parserId, @parserVersion, @sourceQuality,
        @confidenceBps, @sensitivity, @trust, @relevanceTagsJson, @injectionFlagsJson, @warningsJson,
        @contentHash, @createdAt, @createdBy)`,
    ).run({
      ...revision,
      relevanceTagsJson: canonicalJson(revision.relevanceTags),
      injectionFlagsJson: canonicalJson(revision.injectionFlags),
      warningsJson: canonicalJson(revision.warnings),
    });
  }

  private contextRevisionFromRow(row: Record<string, unknown>): ContextItemRevision {
    const { relevanceTagsJson, injectionFlagsJson, warningsJson, ...revision } = row;
    return ContextItemRevisionSchema.parse({
      ...revision,
      relevanceTags: parseJson(String(relevanceTagsJson)),
      injectionFlags: parseJson(String(injectionFlagsJson)),
      warnings: parseJson(String(warningsJson)),
    });
  }

  createContextItem(
    projectId: string,
    name: string,
    metadataInput: ContextItemRevisionMetadata,
  ): { item: ContextItem; revision: ContextItemRevision } {
    const project = this.getProject(projectId);
    if (project === null) throw new NotFoundError(`project not found: ${projectId}`);
    const metadata = ContextItemRevisionMetadataSchema.parse(metadataInput);
    this.assertContextArtifacts(project, metadata);
    const timestamp = nowInstant();
    const itemId = newId();
    const revisionId = newId();
    const item = ContextItemSchema.parse({
      id: itemId, projectId, name, currentRevisionId: revisionId, rowVersion: 0,
      createdAt: timestamp, updatedAt: timestamp,
    });
    const revision = ContextItemRevisionSchema.parse({
      id: revisionId, itemId, revision: 1, ...metadata, contentHash: contentHash(metadata),
      createdAt: timestamp, createdBy: "local_user",
    });
    this.sqlite.transaction(() => {
      this.sqlite.prepare(
        `INSERT INTO context_items(id, project_id, name, current_revision_id, row_version, created_at, updated_at)
         VALUES (@id, @projectId, @name, @currentRevisionId, @rowVersion, @createdAt, @updatedAt)`,
      ).run(item);
      this.insertContextRevision(revision);
      this.appendAudit({
        workspaceId: project.workspaceId, projectId, eventType: "context_item.created",
        subjectType: "context_item", subjectId: item.id, subjectHash: revision.contentHash,
        safeDetails: { revision: 1 },
      });
    })();
    return { item, revision };
  }

  getContextItem(id: string): ContextItem | null {
    const row = this.sqlite.prepare(
      `SELECT id, project_id AS projectId, name, current_revision_id AS currentRevisionId,
       row_version AS rowVersion, created_at AS createdAt, updated_at AS updatedAt
       FROM context_items WHERE id = ?`,
    ).get(id) as Record<string, unknown> | undefined;
    return row === undefined ? null : ContextItemSchema.parse(row);
  }

  listContextItems(projectId: string): ContextItem[] {
    const rows = this.sqlite.prepare(
      `SELECT id, project_id AS projectId, name, current_revision_id AS currentRevisionId,
       row_version AS rowVersion, created_at AS createdAt, updated_at AS updatedAt
       FROM context_items WHERE project_id = ? ORDER BY created_at, id`,
    ).all(projectId) as Record<string, unknown>[];
    return rows.map((row) => ContextItemSchema.parse(row));
  }

  getContextItemRevision(id: string): ContextItemRevision | null {
    const row = this.sqlite.prepare(
      `SELECT id, item_id AS itemId, revision, schema_version AS schemaVersion, source_kind AS sourceKind,
       source_locator AS sourceLocator, original_artifact_id AS originalArtifactId,
       extracted_artifact_id AS extractedArtifactId, original_hash AS originalHash, extracted_hash AS extractedHash,
       parser_id AS parserId, parser_version AS parserVersion, source_quality AS sourceQuality,
       confidence_bps AS confidenceBps, sensitivity, trust, relevance_tags_json AS relevanceTagsJson,
       injection_flags_json AS injectionFlagsJson, warnings_json AS warningsJson, content_hash AS contentHash,
       created_at AS createdAt, created_by AS createdBy FROM context_item_revisions WHERE id = ?`,
    ).get(id) as Record<string, unknown> | undefined;
    return row === undefined ? null : this.contextRevisionFromRow(row);
  }

  listContextItemRevisions(itemId: string): ContextItemRevision[] {
    const rows = this.sqlite.prepare(
      `SELECT id, item_id AS itemId, revision, schema_version AS schemaVersion, source_kind AS sourceKind,
       source_locator AS sourceLocator, original_artifact_id AS originalArtifactId,
       extracted_artifact_id AS extractedArtifactId, original_hash AS originalHash, extracted_hash AS extractedHash,
       parser_id AS parserId, parser_version AS parserVersion, source_quality AS sourceQuality,
       confidence_bps AS confidenceBps, sensitivity, trust, relevance_tags_json AS relevanceTagsJson,
       injection_flags_json AS injectionFlagsJson, warnings_json AS warningsJson, content_hash AS contentHash,
       created_at AS createdAt, created_by AS createdBy
       FROM context_item_revisions WHERE item_id = ? ORDER BY revision, id`,
    ).all(itemId) as Record<string, unknown>[];
    return rows.map((row) => this.contextRevisionFromRow(row));
  }

  appendContextItemRevision(
    itemId: string,
    metadataInput: ContextItemRevisionMetadata,
    expectedRowVersion: number,
    name?: string,
  ): { item: ContextItem; revision: ContextItemRevision } {
    const currentItem = this.getContextItem(itemId);
    if (currentItem === null) throw new NotFoundError(`context item not found: ${itemId}`);
    if (currentItem.rowVersion !== expectedRowVersion) throw new RevisionConflictError("context item revision is stale");
    const project = this.getProject(currentItem.projectId);
    if (project === null) throw new NotFoundError(`project not found: ${currentItem.projectId}`);
    const metadata = ContextItemRevisionMetadataSchema.parse(metadataInput);
    this.assertContextArtifacts(project, metadata);
    const priorRevision = this.getContextItemRevision(currentItem.currentRevisionId);
    if (priorRevision === null) throw new PersistenceError("current context revision is missing");
    const timestamp = nowInstant();
    const revision = ContextItemRevisionSchema.parse({
      id: newId(), itemId, revision: priorRevision.revision + 1, ...metadata,
      contentHash: contentHash(metadata), createdAt: timestamp, createdBy: "local_user",
    });
    const item = ContextItemSchema.parse({
      ...currentItem, name: name ?? currentItem.name, currentRevisionId: revision.id,
      rowVersion: expectedRowVersion + 1, updatedAt: timestamp,
    });
    this.sqlite.transaction(() => {
      this.insertContextRevision(revision);
      const result = this.sqlite.prepare(
        `UPDATE context_items SET name = ?, current_revision_id = ?, row_version = ?, updated_at = ?
         WHERE id = ? AND row_version = ?`,
      ).run(item.name, revision.id, item.rowVersion, timestamp, itemId, expectedRowVersion);
      if (result.changes !== 1) throw new RevisionConflictError("context item changed before revision was saved");
      this.appendAudit({
        workspaceId: project.workspaceId, projectId: project.id, eventType: "context_item.revised",
        subjectType: "context_item_revision", subjectId: revision.id, subjectHash: revision.contentHash,
        safeDetails: { revision: revision.revision },
      });
    })();
    return { item, revision };
  }

  deleteContextItem(id: string, confirmationInput: ContextItemDeletionConfirmation): void {
    let confirmation: ContextItemDeletionConfirmation;
    try {
      confirmation = ContextItemDeletionConfirmationSchema.parse(confirmationInput);
    } catch {
      throw new ConfirmationRequiredError("valid deletion confirmation is required");
    }
    const item = this.getContextItem(id);
    if (item === null) throw new NotFoundError(`context item not found: ${id}`);
    if (confirmation.itemId !== id || confirmation.confirmationToken !== contextItemDeletionToken(id, item.rowVersion)) {
      throw new ConfirmationRequiredError("deletion confirmation does not match the context item");
    }
    if (confirmation.expectedRowVersion !== item.rowVersion) throw new RevisionConflictError("context item revision is stale");
    const project = this.getProject(item.projectId);
    if (project === null) throw new NotFoundError(`project not found: ${item.projectId}`);
    try {
      this.sqlite.transaction(() => {
        const result = this.sqlite.prepare("DELETE FROM context_items WHERE id = ? AND row_version = ?")
          .run(id, confirmation.expectedRowVersion);
        if (result.changes !== 1) throw new RevisionConflictError("context item changed before deletion");
        this.appendAudit({
          workspaceId: project.workspaceId, projectId: project.id, eventType: "context_item.deleted",
          subjectType: "context_item", subjectId: id, subjectHash: null,
          safeDetails: { rowVersion: confirmation.expectedRowVersion },
        });
      })();
    } catch (error) {
      if (error instanceof PersistenceError) throw error;
      throw new PersistenceError(`context item deletion blocked: ${error instanceof Error ? error.message : "unknown error"}`);
    }
  }

  private validatePackItems(projectId: string, itemsInput: ContextPackVersionItem[]): ContextPackVersionItem[] {
    const items = ContextPackVersionItemsSchema.parse(itemsInput);
    const lookup = this.sqlite.prepare(
      `SELECT ci.project_id AS projectId FROM context_item_revisions cir
       JOIN context_items ci ON ci.id = cir.item_id WHERE cir.id = ?`,
    );
    for (const item of items) {
      const row = lookup.get(item.itemRevisionId) as { projectId: string } | undefined;
      if (row === undefined) throw new NotFoundError(`context revision not found: ${item.itemRevisionId}`);
      if (row.projectId !== projectId) throw new PersistenceError("context pack cannot cross project boundaries");
    }
    return items;
  }

  private insertPackVersion(version: ContextPackVersion): void {
    this.sqlite.prepare(
      `INSERT INTO context_pack_versions
       (id, pack_id, revision, schema_version, parent_version_id, change_note, content_hash, created_at, created_by)
       VALUES (@id, @packId, @revision, @schemaVersion, @parentVersionId, @changeNote, @contentHash, @createdAt, @createdBy)`,
    ).run(version);
    const insertItem = this.sqlite.prepare(
      `INSERT INTO context_pack_version_items(pack_version_id, item_revision_id, order_index, approval_state)
       VALUES (?, ?, ?, ?)`,
    );
    for (const item of version.items) {
      insertItem.run(version.id, item.itemRevisionId, item.order, item.approvalState);
    }
  }

  createContextPack(
    projectId: string,
    name: string,
    itemsInput: ContextPackVersionItem[],
  ): { pack: ContextPack; version: ContextPackVersion } {
    const project = this.getProject(projectId);
    if (project === null) throw new NotFoundError(`project not found: ${projectId}`);
    const items = this.validatePackItems(projectId, itemsInput);
    const timestamp = nowInstant();
    const packId = newId();
    const versionId = newId();
    const pack = ContextPackSchema.parse({
      id: packId, projectId, name, currentVersionId: versionId, rowVersion: 0,
      createdAt: timestamp, updatedAt: timestamp,
    });
    const version = ContextPackVersionSchema.parse({
      id: versionId, packId, revision: 1, schemaVersion: "1.0.0", parentVersionId: null,
      changeNote: "Initial context pack", items, contentHash: contentHash(items),
      createdAt: timestamp, createdBy: "local_user",
    });
    this.sqlite.transaction(() => {
      this.sqlite.prepare(
        `INSERT INTO context_packs(id, project_id, name, current_version_id, row_version, created_at, updated_at)
         VALUES (@id, @projectId, @name, @currentVersionId, @rowVersion, @createdAt, @updatedAt)`,
      ).run(pack);
      this.insertPackVersion(version);
      this.appendAudit({
        workspaceId: project.workspaceId, projectId, eventType: "context_pack.created",
        subjectType: "context_pack", subjectId: pack.id, subjectHash: version.contentHash,
        safeDetails: { revision: 1, approvedItems: items.filter((item) => item.approvalState === "approved").length },
      });
    })();
    return { pack, version };
  }

  getContextPack(id: string): ContextPack | null {
    const row = this.sqlite.prepare(
      `SELECT id, project_id AS projectId, name, current_version_id AS currentVersionId,
       row_version AS rowVersion, created_at AS createdAt, updated_at AS updatedAt
       FROM context_packs WHERE id = ?`,
    ).get(id) as Record<string, unknown> | undefined;
    return row === undefined ? null : ContextPackSchema.parse(row);
  }

  listContextPacks(projectId: string): ContextPack[] {
    const rows = this.sqlite.prepare(
      `SELECT id, project_id AS projectId, name, current_version_id AS currentVersionId,
       row_version AS rowVersion, created_at AS createdAt, updated_at AS updatedAt
       FROM context_packs WHERE project_id = ? ORDER BY created_at, id`,
    ).all(projectId) as Record<string, unknown>[];
    return rows.map((row) => ContextPackSchema.parse(row));
  }

  getContextPackVersion(id: string): ContextPackVersion | null {
    const row = this.sqlite.prepare(
      `SELECT id, pack_id AS packId, revision, schema_version AS schemaVersion,
       parent_version_id AS parentVersionId, change_note AS changeNote, content_hash AS contentHash,
       created_at AS createdAt, created_by AS createdBy FROM context_pack_versions WHERE id = ?`,
    ).get(id) as Record<string, unknown> | undefined;
    if (row === undefined) return null;
    const items = this.sqlite.prepare(
      `SELECT item_revision_id AS itemRevisionId, order_index AS "order", approval_state AS approvalState
       FROM context_pack_version_items WHERE pack_version_id = ? ORDER BY order_index, item_revision_id`,
    ).all(id) as ContextPackVersionItem[];
    return ContextPackVersionSchema.parse({ ...row, items });
  }

  listContextPackVersions(packId: string): ContextPackVersion[] {
    const ids = this.sqlite.prepare(
      "SELECT id FROM context_pack_versions WHERE pack_id = ? ORDER BY revision, id",
    ).all(packId) as { id: string }[];
    return ids.map(({ id }) => this.getContextPackVersion(id)).filter((value): value is ContextPackVersion => value !== null);
  }

  listApprovedContextPackItems(versionId: string): ContextPackVersionItem[] {
    const version = this.getContextPackVersion(versionId);
    if (version === null) throw new NotFoundError(`context pack version not found: ${versionId}`);
    return version.items.filter((item) => item.approvalState === "approved");
  }

  appendContextPackVersion(
    packId: string,
    itemsInput: ContextPackVersionItem[],
    expectedRowVersion: number,
    changeNote: string,
  ): ContextPackVersion {
    const pack = this.getContextPack(packId);
    if (pack === null) throw new NotFoundError(`context pack not found: ${packId}`);
    if (pack.rowVersion !== expectedRowVersion) throw new RevisionConflictError("context pack revision is stale");
    const project = this.getProject(pack.projectId);
    if (project === null) throw new NotFoundError(`project not found: ${pack.projectId}`);
    const items = this.validatePackItems(pack.projectId, itemsInput);
    const priorVersion = this.getContextPackVersion(pack.currentVersionId);
    if (priorVersion === null) throw new PersistenceError("current context pack version is missing");
    const timestamp = nowInstant();
    const version = ContextPackVersionSchema.parse({
      id: newId(), packId, revision: priorVersion.revision + 1, schemaVersion: "1.0.0",
      parentVersionId: priorVersion.id, changeNote, items, contentHash: contentHash(items),
      createdAt: timestamp, createdBy: "local_user",
    });
    this.sqlite.transaction(() => {
      this.insertPackVersion(version);
      const result = this.sqlite.prepare(
        `UPDATE context_packs SET current_version_id = ?, row_version = ?, updated_at = ?
         WHERE id = ? AND row_version = ?`,
      ).run(version.id, expectedRowVersion + 1, timestamp, packId, expectedRowVersion);
      if (result.changes !== 1) throw new RevisionConflictError("context pack changed before version was saved");
      this.appendAudit({
        workspaceId: project.workspaceId, projectId: project.id, eventType: "context_pack.versioned",
        subjectType: "context_pack_version", subjectId: version.id, subjectHash: version.contentHash,
        safeDetails: {
          revision: version.revision,
          approvedItems: items.filter((item) => item.approvalState === "approved").length,
        },
      });
    })();
    return version;
  }

  private promptTemplateFromRow(row: Record<string, unknown>): PromptTemplate {
    if (
      typeof row.id !== "string"
      || typeof row.projectId !== "string"
      || typeof row.name !== "string"
      || (row.description !== null && typeof row.description !== "string")
      || typeof row.currentVersionId !== "string"
      || typeof row.rowVersion !== "number"
      || !Number.isSafeInteger(row.rowVersion)
      || row.rowVersion < 0
      || typeof row.createdAt !== "string"
      || typeof row.updatedAt !== "string"
    ) {
      throw new PersistenceError("invalid prompt template row");
    }
    return {
      id: row.id,
      projectId: row.projectId,
      name: row.name,
      description: row.description,
      currentVersionId: row.currentVersionId,
      rowVersion: row.rowVersion,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  private promptVersionFromRow(row: Record<string, unknown>): PromptVersion {
    if (
      typeof row.id !== "string"
      || typeof row.templateId !== "string"
      || typeof row.revision !== "number"
      || !Number.isSafeInteger(row.revision)
      || row.revision < 1
      || row.schemaVersion !== "1.0.0"
      || (row.parentVersionId !== null && typeof row.parentVersionId !== "string")
      || typeof row.changeNote !== "string"
      || typeof row.contentJson !== "string"
      || typeof row.contentHash !== "string"
      || typeof row.createdAt !== "string"
      || (row.createdBy !== "local_user" && row.createdBy !== "system")
    ) {
      throw new PersistenceError("invalid prompt version row");
    }
    const content = PromptVersionContentSchema.parse(parseJson(row.contentJson));
    if (promptSpecHash(content) !== row.contentHash) {
      throw new PersistenceError(`prompt version hash mismatch: ${row.id}`);
    }
    return {
      id: row.id,
      templateId: row.templateId,
      revision: row.revision,
      schemaVersion: row.schemaVersion,
      parentVersionId: row.parentVersionId,
      changeNote: row.changeNote,
      state: parsePromptVersionState(row.state),
      content,
      contentHash: row.contentHash,
      createdAt: row.createdAt,
      createdBy: row.createdBy,
    };
  }

  private insertPromptVersion(version: PromptVersion): void {
    this.sqlite.prepare(
      `INSERT INTO prompt_versions
       (id, template_id, revision, schema_version, parent_version_id, change_note, state,
        content_json, content_hash, created_at, created_by)
       VALUES (@id, @templateId, @revision, @schemaVersion, @parentVersionId, @changeNote, @state,
        @contentJson, @contentHash, @createdAt, @createdBy)`,
    ).run({ ...version, contentJson: canonicalJson(version.content) });
  }

  createPromptTemplate(
    projectId: string,
    contentInput: PromptVersionContent,
    options: CreatePromptTemplateOptions,
  ): { template: PromptTemplate; version: PromptVersion } {
    const project = this.getProject(projectId);
    if (project === null) throw new NotFoundError(`project not found: ${projectId}`);
    const content = PromptVersionContentSchema.parse(contentInput);
    const timestamp = nowInstant();
    const templateId = newId();
    const versionId = newId();
    const template: PromptTemplate = {
      id: templateId,
      projectId,
      name: requireLabel(options.name, "prompt template name"),
      description: normalizeDescription(options.description),
      currentVersionId: versionId,
      rowVersion: 0,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    const version: PromptVersion = {
      id: versionId,
      templateId,
      revision: 1,
      schemaVersion: "1.0.0",
      parentVersionId: null,
      changeNote: requireLabel(options.changeNote ?? "Initial version", "change note"),
      state: parsePromptVersionState(options.state ?? "draft"),
      content,
      contentHash: promptSpecHash(content),
      createdAt: timestamp,
      createdBy: "local_user",
    };
    this.sqlite.transaction(() => {
      this.sqlite.prepare(
        `INSERT INTO prompt_templates
         (id, project_id, name, description, current_version_id, row_version, created_at, updated_at)
         VALUES (@id, @projectId, @name, @description, @currentVersionId, @rowVersion, @createdAt, @updatedAt)`,
      ).run(template);
      this.insertPromptVersion(version);
      this.appendAudit({
        workspaceId: project.workspaceId,
        projectId: project.id,
        eventType: "prompt_template.created",
        subjectType: "prompt_version",
        subjectId: version.id,
        subjectHash: version.contentHash,
        safeDetails: { revision: version.revision, state: version.state },
      });
    })();
    return { template, version };
  }

  getPromptTemplate(id: string): PromptTemplate | null {
    const row = this.sqlite.prepare(
      `SELECT id, project_id AS projectId, name, description, current_version_id AS currentVersionId,
       row_version AS rowVersion, created_at AS createdAt, updated_at AS updatedAt
       FROM prompt_templates WHERE id = ?`,
    ).get(id) as Record<string, unknown> | undefined;
    return row === undefined ? null : this.promptTemplateFromRow(row);
  }

  listPromptTemplates(projectId: string): PromptTemplate[] {
    const rows = this.sqlite.prepare(
      `SELECT id, project_id AS projectId, name, description, current_version_id AS currentVersionId,
       row_version AS rowVersion, created_at AS createdAt, updated_at AS updatedAt
       FROM prompt_templates WHERE project_id = ? ORDER BY created_at, id`,
    ).all(projectId) as Record<string, unknown>[];
    return rows.map((row) => this.promptTemplateFromRow(row));
  }

  getPromptVersion(id: string): PromptVersion | null {
    const row = this.sqlite.prepare(
      `SELECT id, template_id AS templateId, revision, schema_version AS schemaVersion,
       parent_version_id AS parentVersionId, change_note AS changeNote, state,
       content_json AS contentJson, content_hash AS contentHash, created_at AS createdAt, created_by AS createdBy
       FROM prompt_versions WHERE id = ?`,
    ).get(id) as Record<string, unknown> | undefined;
    return row === undefined ? null : this.promptVersionFromRow(row);
  }

  listPromptVersions(templateId: string): PromptVersion[] {
    const rows = this.sqlite.prepare(
      `SELECT id, template_id AS templateId, revision, schema_version AS schemaVersion,
       parent_version_id AS parentVersionId, change_note AS changeNote, state,
       content_json AS contentJson, content_hash AS contentHash, created_at AS createdAt, created_by AS createdBy
       FROM prompt_versions WHERE template_id = ? ORDER BY revision, id`,
    ).all(templateId) as Record<string, unknown>[];
    return rows.map((row) => this.promptVersionFromRow(row));
  }

  appendPromptVersion(
    templateId: string,
    contentInput: PromptVersionContent,
    expectedRowVersion: number,
    options: AppendPromptVersionOptions,
  ): PromptVersion {
    const template = this.getPromptTemplate(templateId);
    if (template === null) throw new NotFoundError(`prompt template not found: ${templateId}`);
    if (template.rowVersion !== expectedRowVersion) throw new RevisionConflictError("prompt template revision is stale");
    const project = this.getProject(template.projectId);
    if (project === null) throw new NotFoundError(`project not found: ${template.projectId}`);
    const parent = this.getPromptVersion(template.currentVersionId);
    if (parent === null) throw new PersistenceError("current prompt version is missing");
    const content = PromptVersionContentSchema.parse(contentInput);
    const timestamp = nowInstant();
    const version: PromptVersion = {
      id: newId(),
      templateId,
      revision: parent.revision + 1,
      schemaVersion: "1.0.0",
      parentVersionId: parent.id,
      changeNote: requireLabel(options.changeNote, "change note"),
      state: parsePromptVersionState(options.state ?? "draft"),
      content,
      contentHash: promptSpecHash(content),
      createdAt: timestamp,
      createdBy: "local_user",
    };
    this.sqlite.transaction(() => {
      const result = this.sqlite.prepare(
        `UPDATE prompt_templates SET current_version_id = ?, row_version = ?, updated_at = ?
         WHERE id = ? AND row_version = ?`,
      ).run(version.id, expectedRowVersion + 1, timestamp, templateId, expectedRowVersion);
      if (result.changes !== 1) throw new RevisionConflictError("prompt template changed before version was saved");
      this.insertPromptVersion(version);
      this.appendAudit({
        workspaceId: project.workspaceId,
        projectId: project.id,
        eventType: "prompt_template.versioned",
        subjectType: "prompt_version",
        subjectId: version.id,
        subjectHash: version.contentHash,
        safeDetails: { revision: version.revision, state: version.state },
      });
    })();
    return version;
  }

  private workflowTemplateFromRow(row: Record<string, unknown>): WorkflowTemplate {
    if (
      typeof row.id !== "string" || typeof row.projectId !== "string" || typeof row.name !== "string"
      || (row.description !== null && typeof row.description !== "string")
      || typeof row.currentVersionId !== "string" || typeof row.rowVersion !== "number"
      || !Number.isSafeInteger(row.rowVersion) || row.rowVersion < 0
      || typeof row.createdAt !== "string" || typeof row.updatedAt !== "string"
    ) throw new PersistenceError("invalid workflow template row");
    return row as unknown as WorkflowTemplate;
  }

  private workflowVersionFromRow(row: Record<string, unknown>): WorkflowVersion {
    if (
      typeof row.id !== "string" || typeof row.templateId !== "string" || typeof row.revision !== "number"
      || row.schemaVersion !== "1.0.0" || (row.parentVersionId !== null && typeof row.parentVersionId !== "string")
      || typeof row.changeNote !== "string" || typeof row.specJson !== "string" || typeof row.specHash !== "string"
      || typeof row.createdAt !== "string" || (row.createdBy !== "local_user" && row.createdBy !== "system")
    ) throw new PersistenceError("invalid workflow version row");
    const spec = WorkflowSpecSchema.parse(parseJson(row.specJson));
    if (workflowSpecHash(spec) !== row.specHash) throw new PersistenceError(`workflow version hash mismatch: ${row.id}`);
    const storedSteps = this.sqlite.prepare(
      `SELECT order_index AS orderIndex, step_id AS stepId, step_json AS stepJson, step_hash AS stepHash
       FROM workflow_steps WHERE workflow_version_id = ? ORDER BY order_index`,
    ).all(row.id) as { orderIndex: number; stepId: string; stepJson: string; stepHash: string }[];
    if (storedSteps.length !== spec.steps.length) throw new PersistenceError(`workflow step count mismatch: ${row.id}`);
    storedSteps.forEach((stored, order) => {
      const canonicalStep = canonicalJson(spec.steps[order]);
      if (stored.orderIndex !== order || stored.stepId !== spec.steps[order]?.id
        || stored.stepJson !== canonicalStep || stored.stepHash !== hashBytes(Buffer.from(canonicalStep, "utf8"))) {
        throw new PersistenceError(`workflow step integrity mismatch: ${row.id}:${order}`);
      }
    });
    return {
      id: row.id, templateId: row.templateId, revision: row.revision, schemaVersion: row.schemaVersion,
      parentVersionId: row.parentVersionId, changeNote: row.changeNote, spec, specHash: row.specHash,
      createdAt: row.createdAt, createdBy: row.createdBy,
    };
  }

  private validateWorkflowPromptScope(projectId: string, spec: WorkflowSpec): void {
    const lookup = this.sqlite.prepare(
      `SELECT pt.project_id AS projectId, pv.template_id AS templateId FROM prompt_versions pv
       JOIN prompt_templates pt ON pt.id = pv.template_id WHERE pv.id = ?`,
    );
    for (const step of spec.steps) {
      const promptVersionId = "promptVersionId" in step ? step.promptVersionId : null;
      const promptTemplateId = "promptTemplateId" in step ? step.promptTemplateId : null;
      if (typeof promptVersionId !== "string" || typeof promptTemplateId !== "string") continue;
      const row = lookup.get(promptVersionId) as { projectId: string; templateId: string } | undefined;
      if (row === undefined) throw new NotFoundError(`prompt version not found: ${promptVersionId}`);
      if (row.projectId !== projectId || row.templateId !== promptTemplateId) {
        throw new PersistenceError("workflow cannot reference prompts outside its project");
      }
    }
  }

  private insertWorkflowVersion(version: WorkflowVersion): void {
    this.sqlite.prepare(
      `INSERT INTO workflow_versions
       (id, template_id, revision, schema_version, parent_version_id, change_note, spec_json, spec_hash, created_at, created_by)
       VALUES (@id, @templateId, @revision, @schemaVersion, @parentVersionId, @changeNote,
        @specJson, @specHash, @createdAt, @createdBy)`,
    ).run({ ...version, specJson: canonicalJson(version.spec) });
    const insertStep = this.sqlite.prepare(
      `INSERT INTO workflow_steps
       (workflow_version_id, order_index, step_id, prompt_template_id, prompt_version_id, step_json, step_hash)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    version.spec.steps.forEach((step: WorkflowSpec["steps"][number], order: number) => {
      const promptTemplateId = "promptTemplateId" in step && typeof step.promptTemplateId === "string"
        ? step.promptTemplateId : null;
      const promptVersionId = "promptVersionId" in step && typeof step.promptVersionId === "string"
        ? step.promptVersionId : null;
      const stepJson = canonicalJson(step);
      insertStep.run(
        version.id, order, step.id, promptTemplateId, promptVersionId,
        stepJson, hashBytes(Buffer.from(stepJson, "utf8")),
      );
    });
  }

  createWorkflowTemplate(
    projectId: string,
    specInput: WorkflowSpec,
    options: CreateWorkflowTemplateOptions,
  ): { template: WorkflowTemplate; version: WorkflowVersion } {
    const project = this.getProject(projectId);
    if (project === null) throw new NotFoundError(`project not found: ${projectId}`);
    const spec = WorkflowSpecSchema.parse(specInput);
    this.validateWorkflowPromptScope(projectId, spec);
    const timestamp = nowInstant();
    const templateId = newId();
    const versionId = newId();
    const template: WorkflowTemplate = {
      id: templateId, projectId, name: requireLabel(options.name, "workflow template name"),
      description: normalizeDescription(options.description), currentVersionId: versionId,
      rowVersion: 0, createdAt: timestamp, updatedAt: timestamp,
    };
    const version: WorkflowVersion = {
      id: versionId, templateId, revision: 1, schemaVersion: "1.0.0", parentVersionId: null,
      changeNote: requireLabel(options.changeNote ?? "Initial version", "change note"),
      spec, specHash: workflowSpecHash(spec), createdAt: timestamp, createdBy: "local_user",
    };
    this.sqlite.transaction(() => {
      this.sqlite.prepare(
        `INSERT INTO workflow_templates
         (id, project_id, name, description, current_version_id, row_version, created_at, updated_at)
         VALUES (@id, @projectId, @name, @description, @currentVersionId, @rowVersion, @createdAt, @updatedAt)`,
      ).run(template);
      this.insertWorkflowVersion(version);
      this.appendAudit({
        workspaceId: project.workspaceId, projectId, eventType: "workflow_template.created",
        subjectType: "workflow_version", subjectId: version.id, subjectHash: version.specHash,
        safeDetails: { revision: 1, stepCount: spec.steps.length },
      });
    })();
    return { template, version };
  }

  getWorkflowTemplate(id: string): WorkflowTemplate | null {
    const row = this.sqlite.prepare(
      `SELECT id, project_id AS projectId, name, description, current_version_id AS currentVersionId,
       row_version AS rowVersion, created_at AS createdAt, updated_at AS updatedAt
       FROM workflow_templates WHERE id = ?`,
    ).get(id) as Record<string, unknown> | undefined;
    return row === undefined ? null : this.workflowTemplateFromRow(row);
  }

  listWorkflowTemplates(projectId: string): WorkflowTemplate[] {
    const rows = this.sqlite.prepare(
      `SELECT id, project_id AS projectId, name, description, current_version_id AS currentVersionId,
       row_version AS rowVersion, created_at AS createdAt, updated_at AS updatedAt
       FROM workflow_templates WHERE project_id = ? ORDER BY created_at, id`,
    ).all(projectId) as Record<string, unknown>[];
    return rows.map((row) => this.workflowTemplateFromRow(row));
  }

  getWorkflowVersion(id: string): WorkflowVersion | null {
    const row = this.sqlite.prepare(
      `SELECT id, template_id AS templateId, revision, schema_version AS schemaVersion,
       parent_version_id AS parentVersionId, change_note AS changeNote, spec_json AS specJson,
       spec_hash AS specHash, created_at AS createdAt, created_by AS createdBy
       FROM workflow_versions WHERE id = ?`,
    ).get(id) as Record<string, unknown> | undefined;
    return row === undefined ? null : this.workflowVersionFromRow(row);
  }

  listWorkflowVersions(templateId: string): WorkflowVersion[] {
    const rows = this.sqlite.prepare(
      `SELECT id, template_id AS templateId, revision, schema_version AS schemaVersion,
       parent_version_id AS parentVersionId, change_note AS changeNote, spec_json AS specJson,
       spec_hash AS specHash, created_at AS createdAt, created_by AS createdBy
       FROM workflow_versions WHERE template_id = ? ORDER BY revision, id`,
    ).all(templateId) as Record<string, unknown>[];
    return rows.map((row) => this.workflowVersionFromRow(row));
  }

  appendWorkflowVersion(
    templateId: string,
    specInput: WorkflowSpec,
    expectedRowVersion: number,
    options: AppendWorkflowVersionOptions,
  ): WorkflowVersion {
    const template = this.getWorkflowTemplate(templateId);
    if (template === null) throw new NotFoundError(`workflow template not found: ${templateId}`);
    if (template.rowVersion !== expectedRowVersion) throw new RevisionConflictError("workflow template revision is stale");
    const project = this.getProject(template.projectId);
    if (project === null) throw new NotFoundError(`project not found: ${template.projectId}`);
    const parent = this.getWorkflowVersion(template.currentVersionId);
    if (parent === null) throw new PersistenceError("current workflow version is missing");
    const spec = WorkflowSpecSchema.parse(specInput);
    this.validateWorkflowPromptScope(template.projectId, spec);
    const timestamp = nowInstant();
    const version: WorkflowVersion = {
      id: newId(), templateId, revision: parent.revision + 1, schemaVersion: "1.0.0",
      parentVersionId: parent.id, changeNote: requireLabel(options.changeNote, "change note"),
      spec, specHash: workflowSpecHash(spec), createdAt: timestamp, createdBy: "local_user",
    };
    this.sqlite.transaction(() => {
      const update = this.sqlite.prepare(
        `UPDATE workflow_templates SET current_version_id = ?, row_version = ?, updated_at = ?
         WHERE id = ? AND row_version = ?`,
      ).run(version.id, expectedRowVersion + 1, timestamp, templateId, expectedRowVersion);
      if (update.changes !== 1) throw new RevisionConflictError("workflow changed before version was saved");
      this.insertWorkflowVersion(version);
      this.appendAudit({
        workspaceId: project.workspaceId, projectId: project.id, eventType: "workflow_template.versioned",
        subjectType: "workflow_version", subjectId: version.id, subjectHash: version.specHash,
        safeDetails: { revision: version.revision, stepCount: spec.steps.length },
      });
    })();
    return version;
  }

  private workflowRunFromRow(row: Record<string, unknown>): WorkflowRun {
    if (
      typeof row.id !== "string" || typeof row.projectId !== "string"
      || typeof row.workflowTemplateId !== "string" || typeof row.workflowVersionId !== "string"
      || typeof row.status !== "string" || !WORKFLOW_RUN_STATUSES.includes(row.status as WorkflowRunStatus)
      || typeof row.rowVersion !== "number" || typeof row.inputJson !== "string" || typeof row.inputHash !== "string"
      || typeof row.tokenTotal !== "number" || typeof row.costMicrousdTotal !== "number"
      || typeof row.createdAt !== "string" || typeof row.updatedAt !== "string"
      || (row.completedAt !== null && typeof row.completedAt !== "string")
      || (row.currentStepIndex !== null && typeof row.currentStepIndex !== "number")
    ) throw new PersistenceError("invalid workflow run row");
    const input = parseJson(row.inputJson);
    if (contentHash(input) !== row.inputHash) throw new PersistenceError(`workflow run input hash mismatch: ${row.id}`);
    return {
      id: row.id, projectId: row.projectId, workflowTemplateId: row.workflowTemplateId,
      workflowVersionId: row.workflowVersionId, status: row.status as WorkflowRunStatus,
      rowVersion: row.rowVersion, currentStepIndex: row.currentStepIndex as number | null, input,
      inputHash: row.inputHash, tokenTotal: row.tokenTotal, costMicrousdTotal: row.costMicrousdTotal,
      createdAt: row.createdAt, updatedAt: row.updatedAt, completedAt: row.completedAt,
    };
  }

  createWorkflowRun(
    projectId: string,
    workflowTemplateId: string,
    workflowVersionId: string,
    input: unknown,
  ): WorkflowRun {
    const project = this.getProject(projectId);
    if (project === null) throw new NotFoundError(`project not found: ${projectId}`);
    const template = this.getWorkflowTemplate(workflowTemplateId);
    const version = this.getWorkflowVersion(workflowVersionId);
    if (template === null || version === null) throw new NotFoundError("workflow template or version not found");
    if (template.projectId !== projectId || version.templateId !== workflowTemplateId) {
      throw new PersistenceError("workflow run references are outside project scope");
    }
    const inputJson = canonicalJson(input);
    const timestamp = nowInstant();
    const run: WorkflowRun = {
      id: newId(), projectId, workflowTemplateId, workflowVersionId, status: "queued", rowVersion: 0,
      currentStepIndex: null, input, inputHash: hashBytes(Buffer.from(inputJson, "utf8")), tokenTotal: 0,
      costMicrousdTotal: 0, createdAt: timestamp, updatedAt: timestamp, completedAt: null,
    };
    this.sqlite.transaction(() => {
      this.sqlite.prepare(
        `INSERT INTO workflow_runs
         (id, project_id, workflow_template_id, workflow_version_id, status, row_version, current_step_index,
          input_json, input_hash, token_total, cost_microusd_total, created_at, updated_at, completed_at)
         VALUES (@id, @projectId, @workflowTemplateId, @workflowVersionId, @status, @rowVersion, @currentStepIndex,
          @inputJson, @inputHash, @tokenTotal, @costMicrousdTotal, @createdAt, @updatedAt, @completedAt)`,
      ).run({ ...run, inputJson });
      this.appendAudit({
        workspaceId: project.workspaceId, projectId, eventType: "workflow_run.created", subjectType: "workflow_run",
        subjectId: run.id, subjectHash: run.inputHash, safeDetails: { workflowVersionId },
      });
    })();
    return run;
  }

  getWorkflowRun(id: string): WorkflowRun | null {
    const row = this.sqlite.prepare(
      `SELECT id, project_id AS projectId, workflow_template_id AS workflowTemplateId,
       workflow_version_id AS workflowVersionId, status, row_version AS rowVersion,
       current_step_index AS currentStepIndex, input_json AS inputJson, input_hash AS inputHash,
       token_total AS tokenTotal, cost_microusd_total AS costMicrousdTotal,
       created_at AS createdAt, updated_at AS updatedAt, completed_at AS completedAt
       FROM workflow_runs WHERE id = ?`,
    ).get(id) as Record<string, unknown> | undefined;
    return row === undefined ? null : this.workflowRunFromRow(row);
  }

  listWorkflowRuns(projectId: string): WorkflowRun[] {
    const rows = this.sqlite.prepare(
      `SELECT id, project_id AS projectId, workflow_template_id AS workflowTemplateId,
       workflow_version_id AS workflowVersionId, status, row_version AS rowVersion,
       current_step_index AS currentStepIndex, input_json AS inputJson, input_hash AS inputHash,
       token_total AS tokenTotal, cost_microusd_total AS costMicrousdTotal,
       created_at AS createdAt, updated_at AS updatedAt, completed_at AS completedAt
       FROM workflow_runs WHERE project_id = ? ORDER BY created_at, id`,
    ).all(projectId) as Record<string, unknown>[];
    return rows.map((row) => this.workflowRunFromRow(row));
  }

  private assertRunTransition(current: WorkflowRunStatus, next: WorkflowRunStatus, viaApproval = false): void {
    if (current === next) return;
    const allowed: Record<WorkflowRunStatus, readonly WorkflowRunStatus[]> = {
      queued: ["running", "awaiting_approval", "failed", "cancelled"],
      running: ["awaiting_approval", "succeeded", "failed", "cancelled"],
      awaiting_approval: viaApproval ? ["running", "failed", "cancelled"] : ["cancelled"],
      succeeded: [], failed: [], cancelled: [],
    };
    if (!allowed[current].includes(next)) throw new PersistenceError(`invalid run transition: ${current} -> ${next}`);
  }

  private appendRunEventUnchecked(runId: string, event: WorkflowRunEvent): void {
    if (event.runId !== runId) throw new PersistenceError("run event belongs to a different run");
    const previous = this.sqlite.prepare(
      `SELECT sequence, event_hash AS eventHash FROM workflow_run_events
       WHERE run_id = ? ORDER BY sequence DESC LIMIT 1`,
    ).get(runId) as { sequence: number; eventHash: string } | undefined;
    const expectedSequence = (previous?.sequence ?? 0) + 1;
    if (event.sequence !== expectedSequence) throw new PersistenceError(`run event sequence must be ${expectedSequence}`);
    if (event.previousEventHash !== (previous?.eventHash ?? null)) throw new PersistenceError("run event hash chain is broken");
    const { eventHash, ...hashInput } = event;
    if (storedRunEventHash(hashInput) !== eventHash) throw new PersistenceError("run event hash is invalid");
    this.sqlite.prepare(
      `INSERT INTO workflow_run_events
       (id, run_id, sequence, at, event_type, payload_json, previous_event_hash, event_hash)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(newId(), runId, event.sequence, event.at, event.type, canonicalJson(event.payload), event.previousEventHash, event.eventHash);
  }

  appendRunEvent(runId: string, event: WorkflowRunEvent): WorkflowRunEvent {
    if (this.getWorkflowRun(runId) === null) throw new NotFoundError(`workflow run not found: ${runId}`);
    this.appendRunEventUnchecked(runId, event);
    return event;
  }

  listRunEvents(runId: string): WorkflowRunEvent[] {
    if (this.getWorkflowRun(runId) === null) throw new NotFoundError(`workflow run not found: ${runId}`);
    const rows = this.sqlite.prepare(
      `SELECT run_id AS runId, sequence, at, event_type AS type, payload_json AS payloadJson,
       previous_event_hash AS previousEventHash, event_hash AS eventHash
       FROM workflow_run_events WHERE run_id = ? ORDER BY sequence`,
    ).all(runId) as (Omit<WorkflowRunEvent, "payload"> & { payloadJson: string })[];
    let previousEventHash: string | null = null;
    return rows.map(({ payloadJson, ...stored }, index) => {
      const event = { ...stored, payload: parseJson(payloadJson) } as WorkflowRunEvent;
      if (event.sequence !== index + 1 || event.previousEventHash !== previousEventHash) {
        throw new PersistenceError(`workflow run event chain is invalid at sequence ${event.sequence}`);
      }
      const { eventHash, ...hashInput } = event;
      if (storedRunEventHash(hashInput) !== eventHash) {
        throw new PersistenceError(`workflow run event hash mismatch at sequence ${event.sequence}`);
      }
      previousEventHash = event.eventHash;
      return event;
    });
  }

  private putRunArtifactUnchecked(run: WorkflowRun, input: RunArtifactInput): WorkflowRunArtifact {
    const artifact = this.getArtifact(input.artifactId);
    if (artifact === null) throw new NotFoundError(`artifact not found: ${input.artifactId}`);
    const project = this.getProject(run.projectId);
    if (project === null) throw new NotFoundError(`project not found: ${run.projectId}`);
    const version = this.getWorkflowVersion(run.workflowVersionId);
    if (version === null) throw new NotFoundError(`workflow version not found: ${run.workflowVersionId}`);
    if (!version.spec.steps.some((step: WorkflowSpec["steps"][number]) => step.id === input.stepId)) {
      throw new PersistenceError(`artifact step is not in the frozen workflow version: ${input.stepId}`);
    }
    if (artifact.workspaceId !== project.workspaceId || (artifact.projectId !== null && artifact.projectId !== run.projectId)
      || artifact.blobHash !== input.contentHash || artifact.byteSize !== input.byteSize
      || artifact.mediaType !== input.mediaType) {
      throw new ArtifactIntegrityError("run artifact does not match its registered content or project scope");
    }
    const value: WorkflowRunArtifact = {
      id: input.id ?? newId(), runId: run.id, stepId: requireLabel(input.stepId, "artifact step id"),
      name: requireLabel(input.name, "artifact name"), artifactId: input.artifactId,
      mediaType: input.mediaType, byteSize: input.byteSize, contentHash: input.contentHash, createdAt: nowInstant(),
    };
    this.sqlite.prepare(
      `INSERT INTO workflow_run_artifacts
       (id, run_id, step_id, name, artifact_id, media_type, byte_size, content_hash, created_at)
       VALUES (@id, @runId, @stepId, @name, @artifactId, @mediaType, @byteSize, @contentHash, @createdAt)`,
    ).run(value);
    return value;
  }

  putRunArtifact(runId: string, input: RunArtifactInput): WorkflowRunArtifact {
    const run = this.getWorkflowRun(runId);
    if (run === null) throw new NotFoundError(`workflow run not found: ${runId}`);
    return this.putRunArtifactUnchecked(run, input);
  }

  getRunArtifact(id: string): WorkflowRunArtifact | null {
    const row = this.sqlite.prepare(
      `SELECT id, run_id AS runId, step_id AS stepId, name, artifact_id AS artifactId,
       media_type AS mediaType, byte_size AS byteSize, content_hash AS contentHash, created_at AS createdAt
       FROM workflow_run_artifacts WHERE id = ?`,
    ).get(id) as WorkflowRunArtifact | undefined;
    if (row === undefined) return null;
    const artifact = this.getArtifact(row.artifactId);
    if (artifact === null || artifact.blobHash !== row.contentHash || artifact.byteSize !== row.byteSize
      || artifact.mediaType !== row.mediaType) {
      throw new ArtifactIntegrityError(`run artifact integrity mismatch: ${id}`);
    }
    return row;
  }

  listRunArtifacts(runId: string): WorkflowRunArtifact[] {
    const rows = this.sqlite.prepare(
      `SELECT id FROM workflow_run_artifacts WHERE run_id = ? ORDER BY created_at, id`,
    ).all(runId) as { id: string }[];
    return rows.map(({ id }) => this.getRunArtifact(id)).filter((value): value is WorkflowRunArtifact => value !== null);
  }

  applyRunCheckpoint(runId: string, expectedRowVersion: number, input: RunCheckpointInput): WorkflowRun {
    const run = this.getWorkflowRun(runId);
    if (run === null) throw new NotFoundError(`workflow run not found: ${runId}`);
    if (run.rowVersion !== expectedRowVersion) throw new RevisionConflictError("workflow run revision is stale");
    this.assertRunTransition(run.status, input.status);
    const version = this.getWorkflowVersion(run.workflowVersionId);
    if (version === null) throw new PersistenceError("workflow run version is missing");
    if (input.currentStepIndex !== null
      && (!Number.isSafeInteger(input.currentStepIndex) || input.currentStepIndex < 0
        || input.currentStepIndex >= version.spec.steps.length)) {
      throw new PersistenceError("current workflow step index is invalid");
    }
    if (!Number.isSafeInteger(input.tokenTotal) || input.tokenTotal < run.tokenTotal
      || !Number.isSafeInteger(input.costMicrousdTotal) || input.costMicrousdTotal < run.costMicrousdTotal) {
      throw new PersistenceError("run usage totals must be nonnegative and monotonic");
    }
    const timestamp = nowInstant();
    const terminal = ["succeeded", "failed", "cancelled"].includes(input.status);
    const project = this.getProject(run.projectId);
    if (project === null) throw new NotFoundError(`project not found: ${run.projectId}`);
    const updated: WorkflowRun = {
      ...run, status: input.status, rowVersion: expectedRowVersion + 1, currentStepIndex: input.currentStepIndex,
      tokenTotal: input.tokenTotal, costMicrousdTotal: input.costMicrousdTotal,
      updatedAt: timestamp, completedAt: terminal ? timestamp : null,
    };
    this.sqlite.transaction(() => {
      for (const event of input.events) this.appendRunEventUnchecked(runId, event);
      for (const artifact of input.artifacts ?? []) this.putRunArtifactUnchecked(run, artifact);
      const update = this.sqlite.prepare(
        `UPDATE workflow_runs SET status = ?, row_version = ?, current_step_index = ?, token_total = ?,
         cost_microusd_total = ?, updated_at = ?, completed_at = ? WHERE id = ? AND row_version = ?`,
      ).run(updated.status, updated.rowVersion, updated.currentStepIndex, updated.tokenTotal,
        updated.costMicrousdTotal, updated.updatedAt, updated.completedAt, runId, expectedRowVersion);
      if (update.changes !== 1) throw new RevisionConflictError("workflow run changed before checkpoint was saved");
      this.appendAudit({
        workspaceId: project.workspaceId, projectId: project.id, eventType: "workflow_run.checkpointed",
        subjectType: "workflow_run", subjectId: run.id,
        subjectHash: input.events.at(-1)?.eventHash ?? run.inputHash,
        safeDetails: {
          status: updated.status, rowVersion: updated.rowVersion,
          currentStepIndex: updated.currentStepIndex, eventCount: input.events.length,
          artifactCount: input.artifacts?.length ?? 0,
        },
      });
    })();
    return updated;
  }

  recordApprovalDecision(
    runId: string,
    gateStepId: string,
    input: RecordApprovalDecisionInput,
  ): { run: WorkflowRun; decision: WorkflowApprovalDecision } {
    const run = this.getWorkflowRun(runId);
    if (run === null) throw new NotFoundError(`workflow run not found: ${runId}`);
    if (run.rowVersion !== input.expectedRunRowVersion) throw new RevisionConflictError("workflow run revision is stale");
    if (run.status !== "awaiting_approval") throw new PersistenceError("run is not awaiting approval");
    const version = this.getWorkflowVersion(run.workflowVersionId);
    if (version === null
      || !version.spec.steps.some((step: WorkflowSpec["steps"][number]) => step.id === gateStepId)) {
      throw new PersistenceError("approval gate is not in the frozen workflow version");
    }
    if (input.currentStepIndex !== null
      && (!Number.isSafeInteger(input.currentStepIndex) || input.currentStepIndex < 0
        || input.currentStepIndex >= version.spec.steps.length)) {
      throw new PersistenceError("current workflow step index is invalid");
    }
    if (input.actor !== undefined && input.actor !== "local_user") {
      throw new PersistenceError("only the local human user may record an approval decision");
    }
    const expectedEventType = input.decision === "approved" ? "approval_granted" : "approval_rejected";
    if (input.event.type !== expectedEventType) throw new PersistenceError(`approval decision requires ${expectedEventType} event`);
    if (input.decision === "approved" && input.resultingStatus !== "running") {
      throw new PersistenceError("an approved gate must resume the run");
    }
    if (input.decision === "rejected" && input.resultingStatus === "running") {
      throw new PersistenceError("a rejected gate cannot resume the run");
    }
    this.assertRunTransition(run.status, input.resultingStatus, true);
    const timestamp = nowInstant();
    const authorityRef = requireLabel(input.authorityRef, "approval authority reference");
    const note = input.note?.trim() || null;
    const decisionCore = {
      runId, gateStepId: requireLabel(gateStepId, "approval gate step id"),
      decision: input.decision, authorityRef, actor: input.actor ?? "local_user", note,
    };
    const decision: WorkflowApprovalDecision = {
      id: newId(), ...decisionCore, decisionHash: contentHash(decisionCore), createdAt: timestamp,
    };
    const terminal = input.resultingStatus !== "running";
    const updated: WorkflowRun = {
      ...run, status: input.resultingStatus, rowVersion: run.rowVersion + 1,
      currentStepIndex: input.currentStepIndex, updatedAt: timestamp, completedAt: terminal ? timestamp : null,
    };
    const project = this.getProject(run.projectId);
    if (project === null) throw new NotFoundError(`project not found: ${run.projectId}`);
    this.sqlite.transaction(() => {
      this.appendRunEventUnchecked(runId, input.event);
      this.sqlite.prepare(
        `INSERT INTO workflow_approval_decisions
         (id, run_id, gate_step_id, decision, authority_ref, actor, note, decision_hash, created_at)
         VALUES (@id, @runId, @gateStepId, @decision, @authorityRef, @actor, @note, @decisionHash, @createdAt)`,
      ).run(decision);
      const update = this.sqlite.prepare(
        `UPDATE workflow_runs SET status = ?, row_version = ?, current_step_index = ?, updated_at = ?, completed_at = ?
         WHERE id = ? AND row_version = ?`,
      ).run(updated.status, updated.rowVersion, updated.currentStepIndex, updated.updatedAt,
        updated.completedAt, runId, input.expectedRunRowVersion);
      if (update.changes !== 1) throw new RevisionConflictError("workflow run changed before approval was saved");
      this.appendAudit({
        workspaceId: project.workspaceId, projectId: project.id, eventType: "workflow_run.approval_recorded",
        subjectType: "workflow_approval_decision", subjectId: decision.id, subjectHash: decision.decisionHash,
        safeDetails: { gateStepId: decision.gateStepId, decision: decision.decision, authorityRef },
      });
    })();
    return { run: updated, decision };
  }

  getApprovalDecision(id: string): WorkflowApprovalDecision | null {
    const row = this.sqlite.prepare(
      `SELECT id, run_id AS runId, gate_step_id AS gateStepId, decision, authority_ref AS authorityRef,
       actor, note, decision_hash AS decisionHash, created_at AS createdAt
       FROM workflow_approval_decisions WHERE id = ?`,
    ).get(id) as WorkflowApprovalDecision | undefined;
    if (row === undefined) return null;
    const { id: ignoredId, decisionHash, createdAt: ignoredCreatedAt, ...core } = row;
    void ignoredId; void ignoredCreatedAt;
    if (contentHash(core) !== decisionHash) throw new PersistenceError(`approval decision hash mismatch: ${id}`);
    return row;
  }

  listApprovalDecisions(runId: string): WorkflowApprovalDecision[] {
    const rows = this.sqlite.prepare(
      `SELECT id FROM workflow_approval_decisions WHERE run_id = ? ORDER BY created_at, id`,
    ).all(runId) as { id: string }[];
    return rows.map(({ id }) => this.getApprovalDecision(id))
      .filter((value): value is WorkflowApprovalDecision => value !== null);
  }

  saveContextManifest(manifestInput: ContextManifest): ContextManifest {
    const manifest = ContextManifestSchema.parse(manifestInput);
    this.db.insert(contextManifests).values({
      id: manifest.id,
      contextPackVersionId: manifest.contextPackVersionId,
      schemaVersion: manifest.schemaVersion,
      totalTokenEstimate: manifest.totalTokenEstimate,
      manifestJson: canonicalJson(manifest),
      createdAt: manifest.createdAt,
      createdBy: manifest.createdBy,
    }).onConflictDoNothing().run();
    return manifest;
  }

  getContextManifest(id: string): ContextManifest | null {
    const row = this.db.select().from(contextManifests).where(eq(contextManifests.id, id)).get();
    return row === undefined ? null : ContextManifestSchema.parse(parseJson(row.manifestJson));
  }

  registerArtifact(input: Artifact): Artifact {
    const artifact = ArtifactSchema.parse(input);
    this.sqlite.transaction(() => {
      this.db.insert(blobs).values({
        sha256: artifact.blobHash,
        byteSize: artifact.byteSize,
        createdAt: artifact.createdAt,
        verifiedAt: artifact.createdAt,
      }).onConflictDoNothing().run();
      const blob = this.db.select().from(blobs).where(eq(blobs.sha256, artifact.blobHash)).get();
      if (blob === undefined || blob.byteSize !== artifact.byteSize) {
        throw new ArtifactIntegrityError(`blob metadata mismatch: ${artifact.blobHash}`);
      }
      this.db.insert(artifacts).values({
        ...artifact,
        provenanceJson: canonicalJson(artifact.provenance),
      }).run();
    })();
    return artifact;
  }

  getArtifact(id: string): Artifact | null {
    const row = this.db.select().from(artifacts).where(eq(artifacts.id, id)).get();
    if (row === undefined) return null;
    const { provenanceJson, ...artifact } = row;
    return ArtifactSchema.parse({ ...artifact, provenance: parseJson(provenanceJson) });
  }

  appendAudit(input: Omit<AuditEvent, "id" | "sequence" | "actor" | "createdAt">): AuditEvent {
    const event = AuditEventSchema.parse({
      ...input, id: newId(), sequence: null, actor: "local_user", createdAt: nowInstant(),
    });
    const result = this.sqlite.prepare(
      `INSERT INTO audit_events
       (id, workspace_id, project_id, event_type, actor, subject_type, subject_id, subject_hash, safe_details_json, created_at)
       VALUES (@id, @workspaceId, @projectId, @eventType, @actor, @subjectType, @subjectId, @subjectHash, @safeDetailsJson, @createdAt)`,
    ).run({ ...event, safeDetailsJson: canonicalJson(event.safeDetails) });
    return AuditEventSchema.parse({ ...event, sequence: Number(result.lastInsertRowid) });
  }

  close(): void {
    this.sqlite.close();
  }
}
