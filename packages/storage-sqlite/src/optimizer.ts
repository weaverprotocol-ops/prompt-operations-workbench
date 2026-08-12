import { canonicalJson, contentHash, newId, nowInstant } from "@pow/domain";
import {
  buildEligibilityReport, classifyDiff, classifyRollbackDisclosure, EligibilityReportSchema, ExperimentAggregateSchema, evaluatePromotion,
  promotionApprovalDraftHash, PromotionApprovalDraftSchema, PromotionBlockedError, ProposalSetSchema, StalePromotionApprovalError,
  validateRollback, verifySeal,
  type EligibilityReport, type ExperimentAggregate, type PromotionApprovalDraft, type Proposal, type ProposalSet,
} from "@pow/optimizer-engine";
import { promptSpecHash } from "@pow/prompt-engine";

import { SqliteEvaluationRepository } from "./evaluations";
import { NotFoundError, PersistenceError, PowRepository } from "./index";

export interface StoredProposalSet {
  id: string;
  projectId: string;
  templateId: string;
  set: ProposalSet;
  setHash: string;
  createdAt: string;
}

export type ProposalDecisionKind = "accepted" | "rejected";
export interface ProposalDecisionInput {
  projectId: string;
  proposalSetId: string;
  diffHash: string;
  decision: ProposalDecisionKind;
  notes: string | null;
  evidence: string;
}
export interface StoredProposalDecision {
  id: string;
  projectId: string;
  proposalSetId: string;
  diffHash: string;
  decision: ProposalDecisionKind;
  notes: string | null;
  evidence: string;
  createdAt: string;
}

export interface CreateExperimentInput {
  /** Pre-assigned by the caller when case-level provenance must reference this experiment before the row exists; generated otherwise. */
  id?: string;
  projectId: string;
  proposalSetId: string;
  diffHash: string;
  aggregate: ExperimentAggregate;
  /**
   * Optional and verified, never trusted: storage always derives the eligibility it persists from
   * `aggregate` + `rubricEvidenceStatus` via buildEligibilityReport (M7 audit finding R3 — M6 v1
   * stored this field as-is, so a caller could pass a truthful aggregate alongside a fabricated
   * `{eligible:true}` and have that fabrication durably recorded as evidence). If supplied, it must
   * match the derived report exactly — a mismatch is rejected rather than silently overwritten, so a
   * disagreement surfaces as a caller bug immediately instead of persisting silently-different data.
   */
  eligibility?: EligibilityReport;
}
export interface StoredExperiment {
  id: string;
  projectId: string;
  proposalSetId: string;
  diffHash: string;
  aggregate: ExperimentAggregate;
  aggregateHash: string;
  eligibility: EligibilityReport;
  rubricEvidenceStatus: "not_run" | "reviewed";
  createdAt: string;
}

export type PromotionRecordKind = "promotion" | "rollback";
export interface PromotionRecord {
  id: string;
  projectId: string;
  templateId: string;
  sequence: number;
  kind: PromotionRecordKind;
  proposalSetId: string | null;
  diffHash: string | null;
  baseVersionId: string;
  promotedVersionId: string;
  /** Null only ever occurs on a "promotion" record at sequence 1 — a template's first-ever promotion, which has nothing to roll back to (M7 bootstrap fix). Rollback records always carry a real target. */
  rollbackTargetVersionId: string | null;
  approvalHash: string | null;
  authorityRef: string;
  createdAt: string;
}

export interface PreparePromotionInput {
  projectId: string;
  templateId: string;
  proposalSetId: string;
  diffHash: string;
  experimentId: string;
  /** Null only legal when the template has no canonical version yet — see PromotionRecord's field of the same name. */
  rollbackTargetVersionId: string | null;
}
export interface StoredPromotionApproval {
  id: string;
  projectId: string;
  templateId: string;
  proposalSetId: string;
  diffHash: string;
  experimentId: string;
  draft: PromotionApprovalDraft;
  approvalHash: string;
  consumed: boolean;
  createdAt: string;
  expiresAt: string;
}

/** Minutes a prepared promotion approval remains valid before it must be re-prepared against live state. */
const PROMOTION_APPROVAL_TTL_MINUTES = 30;

export interface RequestPromotionInput {
  projectId: string;
  templateId: string;
  approvalId: string;
  /** The hash the human actually saw when reviewing the prepared draft — re-checked against the stored draft's own hash. */
  approvalHash: string;
  weakeningAcknowledged: boolean;
  authorityRef: string;
  rubricReviewId: string | null;
}

export interface RequestRollbackInput {
  projectId: string;
  templateId: string;
  targetVersionId: string;
  authorityRef: string;
  /**
   * Required when classifyRollbackDisclosure finds the target weaker than the current head in a
   * mutable field (e.g. a shrinking constraints list) — mirrors promotion's own weakening gate, so
   * rollback cannot silently reinstate a weaker prior state with no acknowledgment (M7 audit
   * finding R5). Ignored (but harmless) when the target has no weakening deltas.
   */
  weakeningAcknowledged: boolean;
}

const MIGRATION_ID = "0006_m6_optimizer";
const SQL = `
CREATE TABLE IF NOT EXISTS optimizer_proposal_sets(
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), template_id TEXT NOT NULL REFERENCES prompt_templates(id),
  base_prompt_version_id TEXT NOT NULL REFERENCES prompt_versions(id),
  set_json TEXT NOT NULL, set_hash TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS optimizer_proposal_decisions(
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id),
  proposal_set_id TEXT NOT NULL REFERENCES optimizer_proposal_sets(id), diff_hash TEXT NOT NULL,
  decision TEXT NOT NULL CHECK(decision IN ('accepted','rejected')), notes TEXT, evidence TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS optimizer_experiments(
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id),
  proposal_set_id TEXT NOT NULL REFERENCES optimizer_proposal_sets(id), diff_hash TEXT NOT NULL,
  aggregate_json TEXT NOT NULL, aggregate_hash TEXT NOT NULL,
  eligibility_json TEXT NOT NULL, rubric_evidence_status TEXT NOT NULL CHECK(rubric_evidence_status IN ('not_run','reviewed')),
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS optimizer_promotion_records(
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), template_id TEXT NOT NULL REFERENCES prompt_templates(id),
  sequence INTEGER NOT NULL CHECK(sequence > 0), kind TEXT NOT NULL CHECK(kind IN ('promotion','rollback')),
  proposal_set_id TEXT REFERENCES optimizer_proposal_sets(id), diff_hash TEXT,
  base_version_id TEXT NOT NULL REFERENCES prompt_versions(id), promoted_version_id TEXT NOT NULL REFERENCES prompt_versions(id),
  rollback_target_version_id TEXT NOT NULL REFERENCES prompt_versions(id),
  approval_hash TEXT, authority_ref TEXT NOT NULL, created_at TEXT NOT NULL,
  UNIQUE(template_id, sequence), UNIQUE(promoted_version_id)
);
CREATE INDEX IF NOT EXISTS idx_optimizer_proposal_sets_template ON optimizer_proposal_sets(template_id, created_at, id);
CREATE INDEX IF NOT EXISTS idx_optimizer_decisions_set ON optimizer_proposal_decisions(proposal_set_id, diff_hash, created_at);
CREATE INDEX IF NOT EXISTS idx_optimizer_experiments_set ON optimizer_experiments(proposal_set_id, diff_hash, created_at);
CREATE INDEX IF NOT EXISTS idx_optimizer_promotion_records_template ON optimizer_promotion_records(template_id, sequence);
`;
const IMMUTABLE = ["optimizer_proposal_sets", "optimizer_proposal_decisions", "optimizer_experiments", "optimizer_promotion_records"];

// M7 (closes audit finding R4): 0006's promotion write path let the application layer synthesize
// a PromotionApproval and its comparison context from the same live reads in one call, so three of
// the four "bindings" evaluatePromotion checks could never fail. This table is the persisted,
// single-use artifact that makes prepare (read state, hash it, store it) and confirm (read state
// again, compare) two genuinely separate moments in time — modeled directly on the
// prompt_promotion_intents consume-only pattern from 0005/0007.
const APPROVALS_MIGRATION_ID = "0008_m7_promotion_approvals";
const APPROVALS_SQL = `
CREATE TABLE optimizer_promotion_approvals(
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), template_id TEXT NOT NULL REFERENCES prompt_templates(id),
  proposal_set_id TEXT NOT NULL REFERENCES optimizer_proposal_sets(id), diff_hash TEXT NOT NULL,
  experiment_id TEXT NOT NULL REFERENCES optimizer_experiments(id),
  draft_json TEXT NOT NULL, approval_hash TEXT NOT NULL,
  consumed INTEGER NOT NULL DEFAULT 0 CHECK(consumed IN (0, 1)),
  created_at TEXT NOT NULL, expires_at TEXT NOT NULL, consumed_at TEXT
);
CREATE INDEX idx_optimizer_promotion_approvals_lookup ON optimizer_promotion_approvals(id, consumed);
CREATE TRIGGER optimizer_promotion_approvals_consume_only BEFORE UPDATE ON optimizer_promotion_approvals
BEGIN
  SELECT CASE
    WHEN OLD.consumed = 1 THEN RAISE(ABORT, 'promotion approval already consumed')
    WHEN NEW.consumed <> 1 THEN RAISE(ABORT, 'promotion approval update must consume it')
    WHEN NEW.id <> OLD.id OR NEW.project_id <> OLD.project_id OR NEW.template_id <> OLD.template_id
      OR NEW.proposal_set_id <> OLD.proposal_set_id OR NEW.diff_hash <> OLD.diff_hash OR NEW.experiment_id <> OLD.experiment_id
      OR NEW.draft_json <> OLD.draft_json OR NEW.approval_hash <> OLD.approval_hash
      OR NEW.created_at <> OLD.created_at OR NEW.expires_at <> OLD.expires_at
      THEN RAISE(ABORT, 'promotion approval fields are immutable except consumption')
    WHEN NEW.consumed_at IS NULL THEN RAISE(ABORT, 'consumed_at is required when consuming')
    ELSE NULL
  END;
END;
CREATE TRIGGER optimizer_promotion_approvals_no_delete BEFORE DELETE ON optimizer_promotion_approvals
BEGIN SELECT RAISE(ABORT, 'promotion approvals are immutable except consumption'); END;
`;

// M7 bootstrap fix: 0006 made rollback_target_version_id NOT NULL, which made a template's
// first-ever promotion structurally impossible — rollback (the only other writer of a canonical
// prompt_versions row) always requires an existing canonical version to target, and a template's
// first promotion has nothing to roll back to. SQLite has no ALTER COLUMN, so this rebuilds the
// table with the column made nullable and a CHECK that keeps every OTHER row exactly as strict as
// before: a null target is only ever valid on a 'promotion' record at sequence 1 (append-only
// sequence numbering already guarantees that value can only mean "no prior ledger row exists for
// this template" — see nextSequence). Rollback records always carry a real target regardless.
const BOOTSTRAP_MIGRATION_ID = "0009_m7_first_promotion_bootstrap";
const BOOTSTRAP_SQL = `
CREATE TABLE optimizer_promotion_records_v2(
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), template_id TEXT NOT NULL REFERENCES prompt_templates(id),
  sequence INTEGER NOT NULL CHECK(sequence > 0), kind TEXT NOT NULL CHECK(kind IN ('promotion','rollback')),
  proposal_set_id TEXT REFERENCES optimizer_proposal_sets(id), diff_hash TEXT,
  base_version_id TEXT NOT NULL REFERENCES prompt_versions(id), promoted_version_id TEXT NOT NULL REFERENCES prompt_versions(id),
  rollback_target_version_id TEXT REFERENCES prompt_versions(id),
  approval_hash TEXT, authority_ref TEXT NOT NULL, created_at TEXT NOT NULL,
  UNIQUE(template_id, sequence), UNIQUE(promoted_version_id),
  CHECK (rollback_target_version_id IS NOT NULL OR (kind = 'promotion' AND sequence = 1))
);
INSERT INTO optimizer_promotion_records_v2 SELECT * FROM optimizer_promotion_records;
DROP TABLE optimizer_promotion_records;
ALTER TABLE optimizer_promotion_records_v2 RENAME TO optimizer_promotion_records;
CREATE INDEX IF NOT EXISTS idx_optimizer_promotion_records_template ON optimizer_promotion_records(template_id, sequence);
`;

const parse = <T>(value: string): T => JSON.parse(value) as T;
const requireEvidence = (value: string): string => {
  const v = value.trim();
  if (!v || v.length > 4_000) throw new PersistenceError("evidence text is invalid");
  return v;
};

/**
 * Never writes prompt_versions directly in the "mechanical" append sense of choosing content —
 * recordPromotion/recordRollback exist only to atomically pair an application-authorized
 * appendPromptVersion call with this package's own immutable ledger row, so a promotion can never
 * succeed in one table and silently vanish from the other. The application layer
 * (packages/application/src/optimizer-service.ts) is the only caller, and is the only place that
 * decides WHAT content gets promoted and under what approval — this class only makes that write atomic.
 */
export class SqliteOptimizerRepository {
  /**
   * evaluationRepository is a required dependency, not optional: resolveRubricEvidenceStatus below
   * independently re-verifies a promotion's rubricReviewId against real ManualReview rows before
   * trusting "reviewed" (M7 audit finding R1). Making it optional would let some future construction
   * site silently skip that check by omitting it — the same "never trust a single check" reasoning
   * that makes evaluatePromotion run at both the service and storage layers.
   */
  constructor(readonly repository: PowRepository, readonly evaluationRepository: SqliteEvaluationRepository) {
    this.applyMigration(MIGRATION_ID, SQL, IMMUTABLE, "0.6.0-m6");
    // APPROVALS_SQL already defines its own consume-only trigger (mirroring prompt_promotion_intents,
    // not a blanket no-update) — the generic immutableTables loop must NOT also add a plain
    // "_no_update" trigger here, or it would abort the one legitimate consumption update too.
    this.applyMigration(APPROVALS_MIGRATION_ID, APPROVALS_SQL, [], "0.7.0-m7");
    // BOOTSTRAP_SQL drops and recreates optimizer_promotion_records, which also drops the
    // no_update/no_delete triggers 0006 attached to it — passing the table here re-adds them
    // (CREATE TRIGGER IF NOT EXISTS) against the rebuilt table so immutability is never briefly absent.
    this.applyMigration(BOOTSTRAP_MIGRATION_ID, BOOTSTRAP_SQL, ["optimizer_promotion_records"], "0.7.0-m7");
  }

  /** Same lazy, hash-pinned, immutability-trigger pattern as the 0006 migration this class already applied — reused for 0008 rather than duplicated inline. */
  private applyMigration(id: string, sql: string, immutableTables: readonly string[], appVersion: string): void {
    const migrationHash = contentHash({ id, sql });
    const row = this.repository.sqlite.prepare("SELECT sha256 FROM pow_schema_migrations WHERE id = ?").get(id) as { sha256: string } | undefined;
    if (row && row.sha256 !== migrationHash) throw new PersistenceError(`applied optimizer migration changed: ${id}`);
    if (row) return;
    this.repository.sqlite.exec("BEGIN IMMEDIATE");
    try {
      this.repository.sqlite.exec(sql);
      for (const table of immutableTables) {
        this.repository.sqlite.exec(
          `CREATE TRIGGER IF NOT EXISTS ${table}_no_update BEFORE UPDATE ON ${table} BEGIN SELECT RAISE(ABORT,'immutable optimizer evidence'); END;`
          + `CREATE TRIGGER IF NOT EXISTS ${table}_no_delete BEFORE DELETE ON ${table} BEGIN SELECT RAISE(ABORT,'immutable optimizer evidence'); END;`,
        );
      }
      this.repository.sqlite.prepare("INSERT INTO pow_schema_migrations(id, sha256, applied_at, app_version) VALUES (?, ?, ?, ?)")
        .run(id, migrationHash, nowInstant(), appVersion);
      this.repository.sqlite.exec("COMMIT");
    } catch (error) {
      this.repository.sqlite.exec("ROLLBACK");
      throw error;
    }
  }

  private project(id: string) {
    const project = this.repository.getProject(id);
    if (!project) throw new NotFoundError("project not found");
    return project;
  }

  // -- Proposal sets ---------------------------------------------------------

  /**
   * M6 v1 validated shape and the base-version reference here but never re-verified sealProposal's
   * own guarantees — verifySeal and classifyDiff were called only by the generator, never at the
   * persistence boundary, so a hand-constructed Proposal carrying a protected-field change in
   * proposedSpec but a benign, hand-crafted `diff` would have persisted unchallenged (M7 audit
   * finding R2). Storage is the one place every proposal must pass through regardless of how it
   * was produced, so this is where that guarantee has to actually be enforced.
   */
  createProposalSet(command: { projectId: string; templateId: string; set: unknown }): StoredProposalSet {
    this.project(command.projectId);
    const template = this.repository.getPromptTemplate(command.templateId);
    if (!template || template.projectId !== command.projectId) throw new NotFoundError("prompt template not found");
    const set = ProposalSetSchema.parse(command.set);
    const baseVersion = this.repository.getPromptVersion(set.basePromptVersionId);
    if (!baseVersion || baseVersion.templateId !== command.templateId) {
      throw new PersistenceError("proposal set base prompt version is outside this template");
    }
    for (const proposal of set.proposals) {
      if (proposal.baseSpecHash !== baseVersion.contentHash) {
        throw new PersistenceError("a proposal's base spec hash does not match the referenced prompt version's content");
      }
      if (!verifySeal(proposal)) {
        throw new PersistenceError("a proposal's seal does not match its own content — it was not produced by sealProposal");
      }
      // Re-run the same classifier sealProposal itself used, against the real base version's live
      // content, and require the recomputed diff to hash-match what the proposal claims. A tampered
      // `diff` that understates a protected change in `proposedSpec` cannot pass verifySeal (the
      // seal hash covers `diff` too) unless `diff` is regenerated to match — so this line is what
      // actually forces `diff` to be the true output of classifyDiff, not merely self-consistent.
      const recomputedDiff = classifyDiff(baseVersion.content, proposal.proposedSpec);
      const recomputedDiffHash = contentHash({ changes: recomputedDiff.changes, addedModuleKinds: recomputedDiff.addedModuleKinds });
      if (recomputedDiffHash !== proposal.diffHash) {
        throw new PersistenceError("a proposal's diff does not match reclassifying its base and proposed specs");
      }
    }
    const record: StoredProposalSet = {
      id: newId(), projectId: command.projectId, templateId: command.templateId,
      set, setHash: contentHash(set), createdAt: nowInstant(),
    };
    this.repository.sqlite.prepare(
      "INSERT INTO optimizer_proposal_sets (id, project_id, template_id, base_prompt_version_id, set_json, set_hash, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run(record.id, record.projectId, record.templateId, set.basePromptVersionId, canonicalJson(record.set), record.setHash, record.createdAt);
    return record;
  }

  getProposalSet(id: string): StoredProposalSet | null {
    const row = this.repository.sqlite.prepare(
      "SELECT id, project_id AS projectId, template_id AS templateId, set_json AS setJson, set_hash AS setHash, created_at AS createdAt FROM optimizer_proposal_sets WHERE id = ?",
    ).get(id) as { id: string; projectId: string; templateId: string; setJson: string; setHash: string; createdAt: string } | undefined;
    if (!row) return null;
    const set = ProposalSetSchema.parse(parse(row.setJson));
    if (contentHash(set) !== row.setHash) throw new PersistenceError("proposal set hash mismatch");
    return { id: row.id, projectId: row.projectId, templateId: row.templateId, set, setHash: row.setHash, createdAt: row.createdAt };
  }

  listProposalSets(templateId: string): StoredProposalSet[] {
    return (this.repository.sqlite.prepare("SELECT id FROM optimizer_proposal_sets WHERE template_id = ? ORDER BY created_at, id").all(templateId) as { id: string }[])
      .map(({ id }) => this.getProposalSet(id) as StoredProposalSet);
  }

  private findProposal(set: StoredProposalSet, diffHash: string): Proposal {
    const proposal = set.set.proposals.find((item) => item.diffHash === diffHash);
    if (!proposal) throw new NotFoundError("proposal not found in this set");
    return proposal;
  }

  // -- Decisions (rejected/failed candidates remain traceable) ---------------

  recordProposalDecision(command: ProposalDecisionInput): StoredProposalDecision {
    const set = this.getProposalSet(command.proposalSetId);
    if (!set || set.projectId !== command.projectId) throw new NotFoundError("proposal set not found");
    this.findProposal(set, command.diffHash);
    const record: StoredProposalDecision = {
      id: newId(), projectId: command.projectId, proposalSetId: command.proposalSetId, diffHash: command.diffHash,
      decision: command.decision, notes: command.notes, evidence: requireEvidence(command.evidence), createdAt: nowInstant(),
    };
    this.repository.sqlite.prepare(
      "INSERT INTO optimizer_proposal_decisions (id, project_id, proposal_set_id, diff_hash, decision, notes, evidence, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(record.id, record.projectId, record.proposalSetId, record.diffHash, record.decision, record.notes, record.evidence, record.createdAt);
    return record;
  }

  listProposalDecisions(proposalSetId: string): StoredProposalDecision[] {
    return this.repository.sqlite.prepare(
      "SELECT id, project_id AS projectId, proposal_set_id AS proposalSetId, diff_hash AS diffHash, decision, notes, evidence, created_at AS createdAt FROM optimizer_proposal_decisions WHERE proposal_set_id = ? ORDER BY created_at, id",
    ).all(proposalSetId) as StoredProposalDecision[];
  }

  /** The most recent decision per diffHash, or null when no decision has been recorded. */
  currentDecision(proposalSetId: string, diffHash: string): ProposalDecisionKind | null {
    return this.listProposalDecisions(proposalSetId).filter((d) => d.diffHash === diffHash).at(-1)?.decision ?? null;
  }

  // -- Experiments -------------------------------------------------------------

  createExperiment(command: CreateExperimentInput): StoredExperiment {
    const set = this.getProposalSet(command.proposalSetId);
    if (!set || set.projectId !== command.projectId) throw new NotFoundError("proposal set not found");
    const proposal = this.findProposal(set, command.diffHash);
    const aggregate = ExperimentAggregateSchema.parse(command.aggregate);
    if (aggregate.basePromptVersionId !== set.set.basePromptVersionId || aggregate.proposalDiffHash !== proposal.diffHash) {
      throw new PersistenceError("experiment aggregate does not match the referenced proposal");
    }
    // Derived, never accepted (R3): the report that gets stored is always this package's own
    // recomputation from the aggregate that was just validated above, not whatever the caller says.
    // rubricEvidenceStatus is always "not_run" at creation time — a target this experiment just
    // registered cannot possibly have a human review yet (M7: see resolveRubricEvidenceStatus,
    // which is what actually determines rubric evidence at promotion time, against live review
    // state, not this frozen creation-time snapshot).
    const eligibility = buildEligibilityReport(aggregate, "not_run");
    if (command.eligibility !== undefined) {
      const supplied = EligibilityReportSchema.parse(command.eligibility);
      if (contentHash(supplied) !== contentHash(eligibility)) {
        throw new PersistenceError("supplied eligibility report does not match recomputing it from the aggregate and rubric evidence status");
      }
    }
    const record: StoredExperiment = {
      id: command.id ?? newId(), projectId: command.projectId, proposalSetId: command.proposalSetId, diffHash: command.diffHash,
      aggregate, aggregateHash: contentHash(aggregate), eligibility, rubricEvidenceStatus: "not_run",
      createdAt: nowInstant(),
    };
    this.repository.sqlite.prepare(
      "INSERT INTO optimizer_experiments (id, project_id, proposal_set_id, diff_hash, aggregate_json, aggregate_hash, eligibility_json, rubric_evidence_status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(
      record.id, record.projectId, record.proposalSetId, record.diffHash,
      canonicalJson(record.aggregate), record.aggregateHash, canonicalJson(record.eligibility), record.rubricEvidenceStatus, record.createdAt,
    );
    return record;
  }

  getExperiment(id: string): StoredExperiment | null {
    const row = this.repository.sqlite.prepare(
      "SELECT id, project_id AS projectId, proposal_set_id AS proposalSetId, diff_hash AS diffHash, aggregate_json AS aggregateJson, aggregate_hash AS aggregateHash, eligibility_json AS eligibilityJson, rubric_evidence_status AS rubricEvidenceStatus, created_at AS createdAt FROM optimizer_experiments WHERE id = ?",
    ).get(id) as { id: string; projectId: string; proposalSetId: string; diffHash: string; aggregateJson: string; aggregateHash: string; eligibilityJson: string; rubricEvidenceStatus: "not_run" | "reviewed"; createdAt: string } | undefined;
    if (!row) return null;
    const aggregate = ExperimentAggregateSchema.parse(parse(row.aggregateJson));
    if (contentHash(aggregate) !== row.aggregateHash) throw new PersistenceError("experiment aggregate hash mismatch");
    const eligibility = EligibilityReportSchema.parse(parse(row.eligibilityJson));
    return {
      id: row.id, projectId: row.projectId, proposalSetId: row.proposalSetId, diffHash: row.diffHash,
      aggregate, aggregateHash: row.aggregateHash, eligibility, rubricEvidenceStatus: row.rubricEvidenceStatus, createdAt: row.createdAt,
    };
  }

  listExperiments(proposalSetId: string): StoredExperiment[] {
    return (this.repository.sqlite.prepare("SELECT id FROM optimizer_experiments WHERE proposal_set_id = ? ORDER BY created_at, id").all(proposalSetId) as { id: string }[])
      .map(({ id }) => this.getExperiment(id) as StoredExperiment);
  }

  // -- Promotion ledger --------------------------------------------------------

  getCanonicalPromptVersion(templateId: string) {
    const row = this.repository.sqlite.prepare(
      "SELECT promoted_version_id AS promotedVersionId FROM optimizer_promotion_records WHERE template_id = ? ORDER BY sequence DESC LIMIT 1",
    ).get(templateId) as { promotedVersionId: string } | undefined;
    return row ? this.repository.getPromptVersion(row.promotedVersionId) : null;
  }

  listPromotionRecords(templateId: string): PromotionRecord[] {
    return this.repository.sqlite.prepare(
      "SELECT id, project_id AS projectId, template_id AS templateId, sequence, kind, proposal_set_id AS proposalSetId, diff_hash AS diffHash, base_version_id AS baseVersionId, promoted_version_id AS promotedVersionId, rollback_target_version_id AS rollbackTargetVersionId, approval_hash AS approvalHash, authority_ref AS authorityRef, created_at AS createdAt FROM optimizer_promotion_records WHERE template_id = ? ORDER BY sequence",
    ).all(templateId) as PromotionRecord[];
  }

  private nextSequence(templateId: string): number {
    const row = this.repository.sqlite.prepare("SELECT MAX(sequence) AS maxSequence FROM optimizer_promotion_records WHERE template_id = ?").get(templateId) as { maxSequence: number | null };
    return (row.maxSequence ?? 0) + 1;
  }

  private insertPromotionRecord(record: PromotionRecord): void {
    this.repository.sqlite.prepare(
      "INSERT INTO optimizer_promotion_records (id, project_id, template_id, sequence, kind, proposal_set_id, diff_hash, base_version_id, promoted_version_id, rollback_target_version_id, approval_hash, authority_ref, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(
      record.id, record.projectId, record.templateId, record.sequence, record.kind, record.proposalSetId, record.diffHash,
      record.baseVersionId, record.promotedVersionId, record.rollbackTargetVersionId, record.approvalHash, record.authorityRef, record.createdAt,
    );
  }

  /**
   * Resolves whether real, human rubric evidence exists for this experiment RIGHT NOW — never from
   * a stored flag. A target could not have been reviewed before it existed, so
   * optimizer_experiments.rubric_evidence_status is always "not_run" at creation time (see
   * createExperiment); the only way "reviewed" can ever be true is a live ManualReview whose id
   * matches rubricReviewId AND whose targetId is genuinely one of this experiment's own persisted
   * validation targets (M7 audit finding R1 — M6 v1 accepted a bare "reviewed" string from the
   * caller with nothing behind it). A rubricReviewId that does not resolve to such a review is
   * treated exactly like null: not_run, which buildEligibilityReport always blocks on.
   */
  private resolveRubricEvidenceStatus(experiment: StoredExperiment, rubricReviewId: string | null): "not_run" | "reviewed" {
    if (rubricReviewId === null) return "not_run";
    const targetIds = experiment.aggregate.validation
      .map((c) => c.targetId)
      .filter((id): id is string => id !== null);
    for (const targetId of targetIds) {
      if (this.evaluationRepository.listManualReviews(targetId).some((stored) => stored.review.id === rubricReviewId)) {
        return "reviewed";
      }
    }
    return "not_run";
  }

  private rollbackTargetIsPromotedVersion(templateId: string, targetVersionId: string): boolean {
    const target = this.repository.getPromptVersion(targetVersionId);
    return target !== null && target.templateId === templateId && target.state === "canonical";
  }

  /** Live, resolved fresh from prompt_versions every call — the only fact that can legitimize a null rollback target (M7 bootstrap fix). */
  private templateHasCanonicalVersion(templateId: string): boolean {
    const row = this.repository.sqlite.prepare(
      "SELECT 1 FROM prompt_versions WHERE template_id = ? AND state = 'canonical' LIMIT 1",
    ).get(templateId);
    return row !== undefined;
  }

  /**
   * Captures the exact facts a human is about to approve, once, as a persisted, hash-identified
   * artifact (M7 — closes audit finding R4). This is the "prepare" half of a two-phase flow modeled
   * on M4's provider-dispatch plan/consent split: the four approvedX fields recordPromotion later
   * checks are read back from THIS row, not rebuilt from a fresh read in the same call as the
   * comparison — so a head move between prepare and confirm now genuinely produces staleness instead
   * of being structurally unreachable, the way M6 v1's single-phase flow made it.
   */
  preparePromotion(command: PreparePromotionInput): StoredPromotionApproval {
    this.project(command.projectId);
    const template = this.repository.getPromptTemplate(command.templateId);
    if (!template || template.projectId !== command.projectId) throw new NotFoundError("prompt template not found");
    const set = this.getProposalSet(command.proposalSetId);
    if (!set || set.projectId !== command.projectId || set.templateId !== command.templateId) throw new NotFoundError("proposal set not found");
    const proposal = this.findProposal(set, command.diffHash);
    const experiment = this.getExperiment(command.experimentId);
    if (!experiment || experiment.proposalSetId !== command.proposalSetId || experiment.diffHash !== proposal.diffHash) {
      throw new PersistenceError("experiment does not match the referenced proposal");
    }
    if (command.rollbackTargetVersionId === null) {
      // Legal only for a genuine first-ever promotion — nothing has ever been canonical for this
      // template yet, so there is structurally nothing to roll back to (M7 bootstrap fix).
      if (this.templateHasCanonicalVersion(command.templateId)) {
        throw new PersistenceError("a rollback target is required once this template has a promoted version");
      }
    } else if (!this.rollbackTargetIsPromotedVersion(command.templateId, command.rollbackTargetVersionId)) {
      throw new PersistenceError("the rollback target must be a version that was previously promoted");
    }

    const createdAt = nowInstant();
    const expiresAt = new Date(Date.parse(createdAt) + PROMOTION_APPROVAL_TTL_MINUTES * 60_000).toISOString();
    const draft = PromotionApprovalDraftSchema.parse({
      schemaVersion: "1.0.0",
      approvedProposalDiffHash: proposal.diffHash,
      approvedBasePromptVersionId: template.currentVersionId,
      approvedBaseTemplateRowVersion: template.rowVersion,
      approvedExperimentReportHash: experiment.aggregateHash,
      rollbackTargetVersionId: command.rollbackTargetVersionId,
      weakeningChangePaths: proposal.diff.changes.filter((change) => change.weakening).map((change) => change.path),
      expiresAt,
    });
    const record: StoredPromotionApproval = {
      id: newId(), projectId: command.projectId, templateId: command.templateId, proposalSetId: command.proposalSetId,
      diffHash: proposal.diffHash, experimentId: command.experimentId, draft, approvalHash: promotionApprovalDraftHash(draft),
      consumed: false, createdAt, expiresAt,
    };
    this.repository.sqlite.prepare(
      "INSERT INTO optimizer_promotion_approvals (id, project_id, template_id, proposal_set_id, diff_hash, experiment_id, draft_json, approval_hash, consumed, created_at, expires_at, consumed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, NULL)",
    ).run(
      record.id, record.projectId, record.templateId, record.proposalSetId, record.diffHash, record.experimentId,
      canonicalJson(record.draft), record.approvalHash, record.createdAt, record.expiresAt,
    );
    return record;
  }

  getPromotionApproval(id: string): StoredPromotionApproval | null {
    const row = this.repository.sqlite.prepare(
      "SELECT id, project_id AS projectId, template_id AS templateId, proposal_set_id AS proposalSetId, diff_hash AS diffHash, experiment_id AS experimentId, draft_json AS draftJson, approval_hash AS approvalHash, consumed, created_at AS createdAt, expires_at AS expiresAt FROM optimizer_promotion_approvals WHERE id = ?",
    ).get(id) as { id: string; projectId: string; templateId: string; proposalSetId: string; diffHash: string; experimentId: string; draftJson: string; approvalHash: string; consumed: number; createdAt: string; expiresAt: string } | undefined;
    if (!row) return null;
    const draft = PromotionApprovalDraftSchema.parse(parse(row.draftJson));
    if (promotionApprovalDraftHash(draft) !== row.approvalHash) throw new PersistenceError("promotion approval hash mismatch");
    return {
      id: row.id, projectId: row.projectId, templateId: row.templateId, proposalSetId: row.proposalSetId, diffHash: row.diffHash,
      experimentId: row.experimentId, draft, approvalHash: row.approvalHash, consumed: row.consumed === 1, createdAt: row.createdAt, expiresAt: row.expiresAt,
    };
  }

  /** Consumes the approval inside the caller's transaction, mirroring consumePromotionIntent's ordering and one-shot guarantee. */
  private consumePromotionApproval(id: string): void {
    const consumedAt = nowInstant();
    const result = this.repository.sqlite.prepare(
      "UPDATE optimizer_promotion_approvals SET consumed = 1, consumed_at = ? WHERE id = ? AND consumed = 0",
    ).run(consumedAt, id);
    if (result.changes !== 1) throw new PersistenceError("promotion approval could not be consumed");
  }

  /**
   * Loads the prepared approval by id, re-verifies every one of its bindings against LIVE state
   * (never trust a single check — evaluatePromotion is re-run here even though the application
   * layer must call it too), and only then performs the version write, approval consumption, and
   * ledger insert atomically.
   */
  recordPromotion(command: RequestPromotionInput): PromotionRecord {
    this.project(command.projectId);
    const template = this.repository.getPromptTemplate(command.templateId);
    if (!template || template.projectId !== command.projectId) throw new NotFoundError("prompt template not found");

    const approval = this.getPromotionApproval(command.approvalId);
    if (!approval || approval.projectId !== command.projectId || approval.templateId !== command.templateId) {
      throw new NotFoundError("promotion approval not found");
    }
    if (approval.approvalHash !== command.approvalHash) {
      throw new PersistenceError("submitted approval hash does not match the prepared draft");
    }
    if (approval.consumed) {
      throw new StalePromotionApprovalError("This promotion approval has already been used. Prepare a new one and re-review before promoting.");
    }
    if (Date.parse(approval.expiresAt) <= Date.parse(nowInstant())) {
      throw new StalePromotionApprovalError("This promotion approval has expired. Prepare a new one against the current state.");
    }

    const set = this.getProposalSet(approval.proposalSetId);
    if (!set || set.projectId !== command.projectId || set.templateId !== command.templateId) throw new NotFoundError("proposal set not found");
    const proposal = this.findProposal(set, approval.diffHash);
    const experiment = this.getExperiment(approval.experimentId);
    if (!experiment || experiment.proposalSetId !== approval.proposalSetId || experiment.diffHash !== proposal.diffHash) {
      throw new PersistenceError("experiment does not match the approved proposal");
    }

    // Recomputed from the stored aggregate and a freshly-resolved, artifact-bound rubric status
    // (R1, R3) — never read off experiment.eligibility.eligible or a caller-supplied claim.
    const rubricEvidenceStatus = this.resolveRubricEvidenceStatus(experiment, command.rubricReviewId);
    const recomputedEligibility = buildEligibilityReport(experiment.aggregate, rubricEvidenceStatus);

    // approvedX fields come from the STORED draft (captured at prepare time), not a fresh read here —
    // this is what makes the staleness comparison below genuinely able to fail (R4).
    const promotionApproval = {
      schemaVersion: "1.0.0" as const,
      approvedProposalDiffHash: approval.draft.approvedProposalDiffHash,
      approvedBasePromptVersionId: approval.draft.approvedBasePromptVersionId,
      approvedBaseTemplateRowVersion: approval.draft.approvedBaseTemplateRowVersion,
      approvedExperimentReportHash: approval.draft.approvedExperimentReportHash,
      rollbackTargetVersionId: approval.draft.rollbackTargetVersionId,
      weakeningAcknowledged: command.weakeningAcknowledged,
      authorityRef: command.authorityRef,
      rubricReviewId: command.rubricReviewId,
    };
    evaluatePromotion(promotionApproval, {
      schemaVersion: "1.0.0",
      currentBaseTemplateRowVersion: template.rowVersion,
      currentBasePromptVersionId: template.currentVersionId,
      proposalDiffHash: proposal.diffHash,
      experimentReportHash: experiment.aggregateHash,
      eligible: recomputedEligibility.eligible,
      hasWeakeningChanges: approval.draft.weakeningChangePaths.length > 0,
      rollbackTargetIsPromotedVersion: approval.draft.rollbackTargetVersionId === null
        ? false
        : this.rollbackTargetIsPromotedVersion(command.templateId, approval.draft.rollbackTargetVersionId),
      // Re-resolved live at confirm time, independently of prepare time (R4's own reasoning) — a
      // second promotion racing in between prepare and confirm would flip this true and correctly
      // fail a stale bootstrap approval that assumed no canonical version existed.
      templateHasCanonicalVersion: this.templateHasCanonicalVersion(command.templateId),
    });

    const approvalRecordHash = contentHash(promotionApproval);
    let record: PromotionRecord | undefined;
    this.repository.sqlite.transaction(() => {
      // Consumed inside the same transaction as the write it authorizes: a failure anywhere below
      // (e.g. a concurrent row_version conflict) rolls this back too, so a failed attempt never
      // burns an approval the human has not actually succeeded in using.
      this.consumePromotionApproval(approval.id);
      // Bound to the approval just consumed, completing the audit chain
      // approval -> intent -> prompt version. Without it a promoted version can be traced to
      // an intent but never to the human decision that authorized it.
      const intent = this.repository.createPromotionIntent(command.templateId, promptSpecHash(proposal.proposedSpec), "optimizer_promotion", command.authorityRef, approval.id);
      const version = this.repository.appendPromptVersion(command.templateId, proposal.proposedSpec, template.rowVersion, {
        changeNote: `Optimizer promotion of proposal ${proposal.diffHash.slice(0, 16)}`,
        state: "canonical",
        promotionIntentId: intent.id,
      });
      record = {
        id: newId(), projectId: command.projectId, templateId: command.templateId, sequence: this.nextSequence(command.templateId),
        kind: "promotion", proposalSetId: approval.proposalSetId, diffHash: proposal.diffHash,
        baseVersionId: template.currentVersionId, promotedVersionId: version.id, rollbackTargetVersionId: approval.draft.rollbackTargetVersionId,
        approvalHash: approvalRecordHash, authorityRef: command.authorityRef, createdAt: version.createdAt,
      };
      this.insertPromotionRecord(record);
    })();
    if (!record) throw new PersistenceError("promotion record was not created");
    return record;
  }

  /**
   * Rollback bypasses protected-path *blocking* by design (a prior canonical version may
   * legitimately differ from the current head in protected fields), but never disclosure or
   * weakening acknowledgment (M7 audit finding R5 — M6 v1's rollback required neither, so it was
   * the documented, reachable bypass of promotion's own weakening gate). Target validity stays
   * state-based (not ledger-based): requiring ledger membership would make a template's own first
   * promoted version an invalid rollback target purely because it predates the ledger row scheme,
   * which ARCHITECTURE.md and the M6 handoff both treat as a legitimate base state. Every canonical
   * version, including a template's first, is now reachable only through preparePromotion/
   * recordPromotion (M7 bootstrap fix — see rollbackTargetVersionId's doc there), never through any
   * authoring flow, so this is state-based purely for the reason above, not because some other path
   * can also produce canonical rows. validateRollback's content-hash assert is checked against
   * contentToWrite, the exact value handed to appendPromptVersion below, not merely the stored row's
   * own recorded hash (R8).
   */
  recordRollback(command: RequestRollbackInput): PromotionRecord {
    this.project(command.projectId);
    const template = this.repository.getPromptTemplate(command.templateId);
    if (!template || template.projectId !== command.projectId) throw new NotFoundError("prompt template not found");
    const target = this.repository.getPromptVersion(command.targetVersionId);
    if (!target || target.templateId !== command.templateId) throw new NotFoundError("rollback target prompt version not found");
    const currentHead = this.repository.getPromptVersion(template.currentVersionId);
    if (!currentHead) throw new PersistenceError("current prompt version is missing");

    const contentToWrite = target.content;
    validateRollback(target.state === "canonical", promptSpecHash(contentToWrite), target.contentHash);

    const disclosure = classifyRollbackDisclosure(currentHead.content, contentToWrite);
    if (disclosure.weakeningChangePaths.length > 0 && !command.weakeningAcknowledged) {
      throw new PromotionBlockedError(`Rolling back to this version weakens: ${disclosure.weakeningChangePaths.join(", ")}. Acknowledge the weakening before proceeding.`);
    }
    const approvalHash = contentHash({
      schemaVersion: "1.0.0", rollbackTargetVersionId: target.id,
      protectedPathsChanged: disclosure.protectedPathsChanged, weakeningChangePaths: disclosure.weakeningChangePaths,
      weakeningAcknowledged: command.weakeningAcknowledged, authorityRef: command.authorityRef,
    });

    let record: PromotionRecord | undefined;
    this.repository.sqlite.transaction(() => {
      // Null by design, not by omission: rollback is single-phase, so no PromotionApproval row
      // exists to point at. Its authority is captured by `approvalHash` on the promotion record.
      const intent = this.repository.createPromotionIntent(command.templateId, target.contentHash, "optimizer_rollback", command.authorityRef, null);
      const version = this.repository.appendPromptVersion(command.templateId, contentToWrite, template.rowVersion, {
        changeNote: `Rollback to version ${target.id}`,
        state: "canonical",
        promotionIntentId: intent.id,
      });
      record = {
        id: newId(), projectId: command.projectId, templateId: command.templateId, sequence: this.nextSequence(command.templateId),
        kind: "rollback", proposalSetId: null, diffHash: null,
        baseVersionId: template.currentVersionId, promotedVersionId: version.id, rollbackTargetVersionId: command.targetVersionId,
        approvalHash, authorityRef: command.authorityRef, createdAt: version.createdAt,
      };
      this.insertPromotionRecord(record);
    })();
    if (!record) throw new PersistenceError("rollback record was not created");
    return record;
  }
}
