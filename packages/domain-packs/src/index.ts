/**
 * RFP Evidence Engine Reference Domain Pack
 * Stable ID: rfp-evidence-engine@1.0.0
 * Source: WeaverProtocolv9_modular_tree/business/prose_platinum/playbooks/rfp_evidence_engine_v1
 *
 * This domain pack represents the RFP Evidence Engine as a conformance reference.
 * It preserves the seven state namespaces, thirteen ordered stages, five evidence statuses,
 * hard gates that fail closed, and the explicit human release requirement.
 *
 * The pack is self-contained, optional, and must not leak RFP concepts into POW core contracts.
 */

import { ContentHashSchema, IdSchema, InstantSchema } from "@pow/domain";
import { z } from "zod";

// ============================================================================
// Pack Identity
// ============================================================================

/**
 * The bare `rfp-evidence-engine` identifier is mandated by POW's own product decision
 * (PRODUCT_SCOPE_AND_DECISIONS.md, decision 12: "Stable IDs, not display ordinals.
 * Preserve `rfp-evidence-engine` as the conformance reference; onboarding order is
 * separate metadata."). The upstream Weaver playbook carries the namespaced form
 * `prose-platinum.rfp-evidence-engine` (04_WORKFLOW_AND_SCHEMAS.md); POW deliberately
 * references the bare form. Do not "correct" this to the namespaced ID — the divergence
 * is governed, not accidental.
 */
export const RFP_EVIDENCE_ENGINE_PACK_ID = "rfp-evidence-engine@1.0.0" as const;
export const RFP_EVIDENCE_ENGINE_SCHEMA_VERSION = "1.0.0" as const;

// ============================================================================
// Enum: Evidence Status (Five statuses, immutable)
// ============================================================================

export const RfpEvidenceStatusSchema = z.enum([
  "verified",
  "derived",
  "commitment",
  "unverified",
  "missing",
]);
export type RfpEvidenceStatus = z.infer<typeof RfpEvidenceStatusSchema>;

export const RFP_EVIDENCE_STATUSES = [
  "verified",
  "derived",
  "commitment",
  "unverified",
  "missing",
] as const;

// ============================================================================
// Enum: Requirement Modality (normative language binding)
// ============================================================================

export const RfpRequirementModalitySchema = z.enum([
  "must",
  "shall",
  "should",
  "may",
  "descriptive",
]);
export type RfpRequirementModality = z.infer<typeof RfpRequirementModalitySchema>;

// ============================================================================
// Enum: Requirement Type (classification)
// ============================================================================

export const RfpRequirementTypeSchema = z.enum([
  "submission",
  "mandatory",
  "scored",
  "technical",
  "commercial",
  "legal",
  "security",
  "reference",
  "attachment",
]);
export type RfpRequirementType = z.infer<typeof RfpRequirementTypeSchema>;

// ============================================================================
// Enum: Requirement Status (lifecycle)
// ============================================================================

export const RfpRequirementStatusSchema = z.enum([
  "met",
  "partial",
  "not_met",
  "unknown",
  "not_applicable",
  "superseded",
]);
export type RfpRequirementStatus = z.infer<typeof RfpRequirementStatusSchema>;

// ============================================================================
// Enum: Response Action (binding to requirement)
// ============================================================================

export const RfpResponseActionSchema = z.enum([
  "answer",
  "attach",
  "sign",
  "price",
  "acknowledge",
  "format",
  "clarify",
]);
export type RfpResponseAction = z.infer<typeof RfpResponseActionSchema>;

// ============================================================================
// Enum: Source Type (authority classification)
// ============================================================================

export const RfpSourceTypeSchema = z.enum([
  "base_rfp",
  "amendment",
  "addendum",
  "qna",
  "appendix",
  "company_evidence",
  "policy",
  "other",
]);
export type RfpSourceType = z.infer<typeof RfpSourceTypeSchema>;

// ============================================================================
// Enum: Source Issuer (who published the source)
// ============================================================================

export const RfpSourceIssuerSchema = z.enum([
  "buyer",
  "company_owner",
  "third_party",
  "unknown",
]);
export type RfpSourceIssuer = z.infer<typeof RfpSourceIssuerSchema>;

// ============================================================================
// Enum: Finding Stage (where defect was found)
// ============================================================================

export const RfpFindingStageSchema = z.enum([
  "compliance",
  "evaluator",
  "verification",
  "qa",
]);
export type RfpFindingStage = z.infer<typeof RfpFindingStageSchema>;

// ============================================================================
// Enum: Finding Severity (impact classification)
// ============================================================================

export const RfpFindingSeveritySchema = z.enum([
  "critical",
  "major",
  "minor",
  "observation",
]);
export type RfpFindingSeverity = z.infer<typeof RfpFindingSeveritySchema>;

// ============================================================================
// Enum: Finding Status (resolution state)
// ============================================================================

export const RfpFindingStatusSchema = z.enum([
  "open",
  "accepted",
  "fixed",
  "waived",
]);
export type RfpFindingStatus = z.infer<typeof RfpFindingStatusSchema>;

// ============================================================================
// Enum: Claim Status (evidence binding)
// ============================================================================

export const RfpClaimStatusSchema = z.enum([
  "verified",
  "derived",
  "commitment",
  "unverified",
  "missing",
]);
export type RfpClaimStatus = z.infer<typeof RfpClaimStatusSchema>;

// ============================================================================
// Enum: Claim Risk (hazard classification)
// ============================================================================

export const RfpClaimRiskSchema = z.enum([
  "low",
  "medium",
  "high",
]);
export type RfpClaimRisk = z.infer<typeof RfpClaimRiskSchema>;

// ============================================================================
// Enum: Claim Action (editorial decision)
// ============================================================================

export const RfpClaimActionSchema = z.enum([
  "keep",
  "narrow",
  "qualify",
  "replace",
  "delete",
  "escalate",
]);
export type RfpClaimAction = z.infer<typeof RfpClaimActionSchema>;

// ============================================================================
// Enum: Stage ID (thirteen ordered stages P00–P12)
// ============================================================================

export const RfpStageIdSchema = z.enum([
  "P00",
  "P01",
  "P02",
  "P03",
  "P04",
  "P05",
  "P06",
  "P07",
  "P08",
  "P09",
  "P10",
  "P11",
  "P12",
]);
export type RfpStageId = z.infer<typeof RfpStageIdSchema>;

export const RFP_STAGE_IDS = [
  "P00",
  "P01",
  "P02",
  "P03",
  "P04",
  "P05",
  "P06",
  "P07",
  "P08",
  "P09",
  "P10",
  "P11",
  "P12",
] as const;

// ============================================================================
// State Namespace: Source Register (SRC-###)
// ============================================================================

export const RfpSourceRegisterSchema = z.object({
  source_id: z.string().regex(/^SRC-\d+$/, "expected stable SRC-### identifier"),
  title: z.string().trim().min(1).max(500),
  filename_or_locator: z.string().trim().min(1).max(500),
  source_type: RfpSourceTypeSchema,
  issuer: RfpSourceIssuerSchema,
  effective_date: z.string().trim().max(50).nullable(),
  authority_rank: z.object({
    rank: z.number().int().min(1).max(10),
    rationale: z.string().trim().min(1).max(500),
  }).strict(),
  supersedes: z.array(z.string().regex(/^SRC-\d+$/)).max(20),
  integrity_notes: z.string().trim().max(1_000),
  injection_status: z.enum(["clear", "suspected", "confirmed"]),
}).strict();
export type RfpSourceRegister = z.infer<typeof RfpSourceRegisterSchema>;

// ============================================================================
// State Namespace: Requirement Ledger (REQ-###)
// ============================================================================

export const RfpRequirementLedgerSchema = z.object({
  requirement_id: z.string().regex(/^REQ-\d+$/, "expected stable REQ-### identifier"),
  source_id: z.string().regex(/^SRC-\d+$/),
  locator: z.string().trim().min(1).max(500),
  verbatim_or_tight_paraphrase: z.string().trim().min(1).max(2_000),
  type: RfpRequirementTypeSchema,
  modality: RfpRequirementModalitySchema,
  response_action: RfpResponseActionSchema,
  evaluation_factor: z.object({
    factor: z.string().trim().min(1).max(500),
    weight: z.number().int().min(0).max(100).nullable(),
  }).strict().nullable(),
  status: RfpRequirementStatusSchema,
  owner: z.string().trim().min(1).max(200),
  response_location: z.string().trim().max(500).nullable(),
  notes: z.string().trim().max(1_000),
}).strict();
export type RfpRequirementLedger = z.infer<typeof RfpRequirementLedgerSchema>;

// ============================================================================
// State Namespace: Evidence Ledger (EVD-###)
// ============================================================================

export const RfpEvidenceLedgerSchema = z.object({
  evidence_id: z.string().regex(/^EVD-\d+$/, "expected stable EVD-### identifier"),
  source_id: z.string().regex(/^SRC-\d+$/),
  locator: z.string().trim().min(1).max(500),
  supported_fact: z.string().trim().min(1).max(2_000),
  evidence_status: RfpEvidenceStatusSchema,
  valid_for: z.object({
    product: z.string().trim().max(500).nullable(),
    geography: z.string().trim().max(500).nullable(),
    deployment: z.string().trim().max(500).nullable(),
    period: z.string().trim().max(500).nullable(),
  }).strict(),
  does_not_support: z.string().trim().max(1_000),
  approved_by: z.object({
    name: z.string().trim().min(1).max(200),
    role: z.string().trim().min(1).max(200),
  }).strict().nullable(),
  related_requirements: z.array(z.string().regex(/^REQ-\d+$/)).min(1).max(50),
}).strict();
export type RfpEvidenceLedger = z.infer<typeof RfpEvidenceLedgerSchema>;

// ============================================================================
// State Namespace: Decision Log (DEC-###)
// ============================================================================

export const RfpDecisionLogSchema = z.object({
  decision_id: z.string().regex(/^DEC-\d+$/, "expected stable DEC-### identifier"),
  decision_type: z.enum([
    "precedence_ruling",
    "bid_recommendation",
    "waiver",
    "approval",
    "clarification_response",
  ]),
  decision_date: InstantSchema,
  owner: z.string().trim().min(1).max(200),
  summary: z.string().trim().min(1).max(2_000),
  rationale: z.string().trim().max(4_000),
  related_sources: z.array(z.string().regex(/^(SRC|REQ|EVD)-\d+$/)).max(20),
}).strict();
export type RfpDecisionLog = z.infer<typeof RfpDecisionLogSchema>;

// ============================================================================
// State Namespace: Clarification Log (CLQ-###)
// ============================================================================

export const RfpClarificationLogSchema = z.object({
  clarification_id: z.string().regex(/^CLQ-\d+$/, "expected stable CLQ-### identifier"),
  clarification_date: InstantSchema,
  question_text: z.string().trim().min(1).max(2_000),
  intended_recipient: z.enum(["buyer", "internal_owner"]),
  related_requirements: z.array(z.string().regex(/^REQ-\d+$/)).max(20),
  status: z.enum(["open", "answered", "superseded"]),
  answer_text: z.string().trim().max(2_000).nullable(),
}).strict();
export type RfpClarificationLog = z.infer<typeof RfpClarificationLogSchema>;

// ============================================================================
// State Namespace: Finding Register (FND-###)
// ============================================================================

export const RfpFindingRegisterSchema = z.object({
  finding_id: z.string().regex(/^FND-\d+$/, "expected stable FND-### identifier"),
  stage: RfpFindingStageSchema,
  severity: RfpFindingSeveritySchema,
  location: z.string().trim().min(1).max(500),
  defect: z.string().trim().min(1).max(2_000),
  evidence: z.array(z.string().regex(/^(SRC|REQ|EVD|CLM)-\d+$/)).max(20),
  recommended_fix: z.string().trim().min(1).max(2_000),
  owner: z.string().trim().min(1).max(200),
  status: RfpFindingStatusSchema,
}).strict();
export type RfpFindingRegister = z.infer<typeof RfpFindingRegisterSchema>;

// ============================================================================
// State Namespace: Claim Ledger (CLM-###)
// ============================================================================

export const RfpClaimLedgerSchema = z.object({
  claim_id: z.string().regex(/^CLM-\d+$/, "expected stable CLM-### identifier"),
  proposal_location: z.string().trim().min(1).max(500),
  claim_text: z.string().trim().min(1).max(2_000),
  support_ids: z.array(z.string().regex(/^(EVD|DEC)-\d+$/)).min(1).max(50),
  status: RfpClaimStatusSchema,
  risk: RfpClaimRiskSchema,
  verification_note: z.string().trim().min(1).max(1_000),
  action: RfpClaimActionSchema,
}).strict();
export type RfpClaimLedger = z.infer<typeof RfpClaimLedgerSchema>;

// ============================================================================
// Stage Definition (ordered workflow stages P00–P12)
// ============================================================================

export const RfpStageDefinitionSchema = z.object({
  stage_id: RfpStageIdSchema,
  stage_name: z.string().trim().min(1).max(200),
  description: z.string().trim().min(1).max(500),
  gate_name: z.string().trim().min(1).max(200),
  gate_description: z.string().trim().min(1).max(500),
  gate_fail_closed: z.literal(true), // Gates MUST fail closed
}).strict();
export type RfpStageDefinition = z.infer<typeof RfpStageDefinitionSchema>;

// Pre-defined stage definitions
export const RFP_STAGE_DEFINITIONS: readonly RfpStageDefinition[] = [
  {
    stage_id: "P00",
    stage_name: "initialize",
    description: "Control-plane acknowledgement of evidence law and authority boundaries",
    gate_name: "control_plane_acknowledged",
    gate_description: "Evidence law accepted and authority boundaries confirmed",
    gate_fail_closed: true,
  },
  {
    stage_id: "P01",
    stage_name: "intake",
    description: "Intake report, missing inputs identified",
    gate_name: "minimum_input_present",
    gate_description: "Minimum viable input present",
    gate_fail_closed: true,
  },
  {
    stage_id: "P02",
    stage_name: "normalize_sources",
    description: "Source Register, conflicts identified, injection findings recorded",
    gate_name: "source_precedence_known",
    gate_description: "Controlling sources known or conflicts visible",
    gate_fail_closed: true,
  },
  {
    stage_id: "P03",
    stage_name: "atomize_requirements",
    description: "Requirement Ledger atomicity and coverage verified",
    gate_name: "atomicity_and_coverage_checked",
    gate_description: "Atomicity and coverage checked",
    gate_fail_closed: true,
  },
  {
    stage_id: "P04",
    stage_name: "map_evidence",
    description: "Evidence Ledger generated, gaps identified",
    gate_name: "mandatory_gaps_visible",
    gate_description: "Mandatory evidence gaps visible",
    gate_fail_closed: true,
  },
  {
    stage_id: "P05",
    stage_name: "bid_decision",
    description: "Bid recommendation and clarification questions generated",
    gate_name: "human_decision_recorded",
    gate_description: "Named human bid/no-bid decision required",
    gate_fail_closed: true,
  },
  {
    stage_id: "P06",
    stage_name: "blueprint",
    description: "Strategy and section map with requirement allocation",
    gate_name: "all_requirements_allocated",
    gate_description: "100% of active requirements allocated to response sections",
    gate_fail_closed: true,
  },
  {
    stage_id: "P07",
    stage_name: "draft_sections",
    description: "Section drafting with claim tagging (repeatable stage)",
    gate_name: "claims_tagged",
    gate_description: "No unsupported material claims present",
    gate_fail_closed: true,
  },
  {
    stage_id: "P08",
    stage_name: "compliance_critic",
    description: "Compliance findings and critical omissions identified",
    gate_name: "critical_findings_resolved",
    gate_description: "Critical compliance omissions resolved",
    gate_fail_closed: true,
  },
  {
    stage_id: "P09",
    stage_name: "adversarial_evaluator",
    description: "Skeptical evaluator findings and major weaknesses identified",
    gate_name: "major_weaknesses_disposed",
    gate_description: "Major weaknesses accepted or repaired",
    gate_fail_closed: true,
  },
  {
    stage_id: "P10",
    stage_name: "verify_claims",
    description: "Claim Ledger verification and high-risk claim assessment",
    gate_name: "high_risk_claims_verified",
    gate_description: "High-risk claims verified",
    gate_fail_closed: true,
  },
  {
    stage_id: "P11",
    stage_name: "controlled_revision",
    description: "Change-controlled revision with approved findings only",
    gate_name: "no_new_unsupported_claims",
    gate_description: "No new unsupported claims introduced",
    gate_fail_closed: true,
  },
  {
    stage_id: "P12",
    stage_name: "finalize",
    description: "Final package assembly and release certificate preparation",
    gate_name: "human_release_approved",
    gate_description: "Explicit human release approval required",
    gate_fail_closed: true,
  },
] as const;

// ============================================================================
// Human Release Gate (explicit, exact action required)
// ============================================================================

export const RfpHumanReleaseSchema = z.object({
  release_id: IdSchema,
  proposal_id: z.string().trim().min(1).max(200),
  released_at: InstantSchema,
  released_by: z.object({
    name: z.string().trim().min(1).max(200),
    role: z.string().trim().min(1).max(200),
    authority_ref: z.string().trim().min(1).max(200),
  }).strict(),
  release_notes: z.string().trim().max(2_000),
  unresolved_findings: z.array(z.string().regex(/^FND-\d+$/)).max(50),
  certification: z.object({
    "no_unmet_mandatory_requirements": z.literal(true),
    "no_controlling_source_conflicts": z.literal(true),
    "no_unsupported_high_risk_claims": z.literal(true),
    "all_commitments_approved": z.literal(true),
    "all_submission_instructions_checked": z.literal(true),
  }).strict(),
  content_hash: ContentHashSchema,
}).strict();
export type RfpHumanRelease = z.infer<typeof RfpHumanReleaseSchema>;

// ============================================================================
// Hard Gates (fail closed, no weighted-score override)
// ============================================================================

export const RfpHardGateSchema = z.object({
  gate_id: z.string().trim().min(1).max(100),
  stage_id: RfpStageIdSchema,
  gate_name: z.string().trim().min(1).max(200),
  required_condition: z.string().trim().min(1).max(500),
  failure_action: z.literal("block"), // Hard gates ALWAYS block
  can_be_overridden_by_score: z.literal(false), // NO weighted-score override
  human_override_required: z.boolean(),
}).strict();
export type RfpHardGate = z.infer<typeof RfpHardGateSchema>;

// ============================================================================
// RFP Evidence Engine State Snapshot
// ============================================================================

export const RfpStateSnapshotSchema = z.object({
  pack_id: z.literal(RFP_EVIDENCE_ENGINE_PACK_ID),
  schema_version: z.literal(RFP_EVIDENCE_ENGINE_SCHEMA_VERSION),
  snapshot_id: IdSchema,
  created_at: InstantSchema,
  current_stage: RfpStageIdSchema,
  source_registers: z.array(RfpSourceRegisterSchema),
  requirement_ledgers: z.array(RfpRequirementLedgerSchema),
  evidence_ledgers: z.array(RfpEvidenceLedgerSchema),
  decision_logs: z.array(RfpDecisionLogSchema),
  clarification_logs: z.array(RfpClarificationLogSchema),
  finding_registers: z.array(RfpFindingRegisterSchema),
  claim_ledgers: z.array(RfpClaimLedgerSchema),
  human_release: RfpHumanReleaseSchema.nullable(),
  metadata: z.record(z.string(), z.any()).optional(),
}).strict();
export type RfpStateSnapshot = z.infer<typeof RfpStateSnapshotSchema>;

// ============================================================================
// Gate Evaluation Result (for runtime validation)
// ============================================================================

export const RfpGateEvaluationResultSchema = z.object({
  gate_name: z.string().trim().min(1).max(200),
  gate_passed: z.boolean(),
  fail_reason: z.string().trim().max(500).nullable(),
  evaluated_at: InstantSchema,
  evidence: z.array(z.string()).optional(),
}).strict();
export type RfpGateEvaluationResult = z.infer<typeof RfpGateEvaluationResultSchema>;

// ============================================================================
// Pack Metadata
// ============================================================================

export const RfpEvidenceEnginePackMetadataSchema = z.object({
  pack_id: z.literal(RFP_EVIDENCE_ENGINE_PACK_ID),
  schema_version: z.literal(RFP_EVIDENCE_ENGINE_SCHEMA_VERSION),
  source_specs: z.object({
    main_playbook: z.literal("WeaverProtocolv9_modular_tree/business/prose_platinum/playbooks/rfp_evidence_engine_v1/01_MAIN_PLAYBOOK.md"),
    workflow_schemas: z.literal("WeaverProtocolv9_modular_tree/business/prose_platinum/playbooks/rfp_evidence_engine_v1/04_WORKFLOW_AND_SCHEMAS.md"),
    conformance_spec: z.literal("WeaverProtocolv9_modular_tree/business/prose_platinum/prompt_factory/architecture/10_RFP_CONFORMANCE.md"),
  }).strict(),
  state_namespaces: z.object({
    source_register: z.literal("SRC"),
    requirement_ledger: z.literal("REQ"),
    evidence_ledger: z.literal("EVD"),
    decision_log: z.literal("DEC"),
    clarification_log: z.literal("CLQ"),
    finding_register: z.literal("FND"),
    claim_ledger: z.literal("CLM"),
  }).strict(),
  evidence_statuses: z.array(RfpEvidenceStatusSchema).refine(
    (statuses) => statuses.length === 5 && statuses.includes("verified") && statuses.includes("missing"),
    "must include all five evidence statuses",
  ),
  stages: z.array(RfpStageIdSchema).refine(
    (stages) => stages.length === 13,
    "must include all thirteen stages P00–P12",
  ),
  release_requirements: z.object({
    human_approval_required: z.literal(true),
    weighted_score_override_allowed: z.literal(false),
    gates_fail_closed: z.literal(true),
  }).strict(),
}).strict();
export type RfpEvidenceEnginePackMetadata = z.infer<typeof RfpEvidenceEnginePackMetadataSchema>;

// ============================================================================
// Pack Conformance Certificate (for testing)
// ============================================================================

export const RfpConformanceCertificateSchema = z.object({
  pack_id: z.literal(RFP_EVIDENCE_ENGINE_PACK_ID),
  certificate_id: IdSchema,
  issued_at: InstantSchema,
  conformance_checks: z.array(z.object({
    check_name: z.string().trim().min(1).max(200),
    check_passed: z.literal(true),
    evidence: z.string().trim().min(1).max(500),
  }).strict()).min(1),
}).strict();
export type RfpConformanceCertificate = z.infer<typeof RfpConformanceCertificateSchema>;

// ============================================================================
// Utilities
// ============================================================================

/**
 * Create pack metadata conforming to the RFP Evidence Engine specification.
 * This should match the YAML fixture in the RFP Evidence Engine spec exactly.
 */
export function createRfpPackMetadata(): RfpEvidenceEnginePackMetadata {
  return {
    pack_id: RFP_EVIDENCE_ENGINE_PACK_ID,
    schema_version: RFP_EVIDENCE_ENGINE_SCHEMA_VERSION,
    source_specs: {
      main_playbook: "WeaverProtocolv9_modular_tree/business/prose_platinum/playbooks/rfp_evidence_engine_v1/01_MAIN_PLAYBOOK.md",
      workflow_schemas: "WeaverProtocolv9_modular_tree/business/prose_platinum/playbooks/rfp_evidence_engine_v1/04_WORKFLOW_AND_SCHEMAS.md",
      conformance_spec: "WeaverProtocolv9_modular_tree/business/prose_platinum/prompt_factory/architecture/10_RFP_CONFORMANCE.md",
    },
    state_namespaces: {
      source_register: "SRC",
      requirement_ledger: "REQ",
      evidence_ledger: "EVD",
      decision_log: "DEC",
      clarification_log: "CLQ",
      finding_register: "FND",
      claim_ledger: "CLM",
    },
    evidence_statuses: ["verified", "derived", "commitment", "unverified", "missing"],
    stages: ["P00", "P01", "P02", "P03", "P04", "P05", "P06", "P07", "P08", "P09", "P10", "P11", "P12"],
    release_requirements: {
      human_approval_required: true,
      weighted_score_override_allowed: false,
      gates_fail_closed: true,
    },
  };
}

/**
 * Validate that a stage definition has the required hard gate properties.
 * Gates must fail closed and cannot be overridden by weighted scores.
 */
export function validateRfpStageGate(stage: RfpStageDefinition): boolean {
  return stage.gate_fail_closed === true;
}

/**
 * Validate that a human release decision contains all five required certifications.
 */
export function validateRfpHumanReleaseCertification(release: RfpHumanRelease): boolean {
  const cert = release.certification;
  return (
    cert["no_unmet_mandatory_requirements"] === true &&
    cert["no_controlling_source_conflicts"] === true &&
    cert["no_unsupported_high_risk_claims"] === true &&
    cert["all_commitments_approved"] === true &&
    cert["all_submission_instructions_checked"] === true
  );
}

/**
 * Extract all stage IDs from the stage definitions in order.
 */
export function getRfpStageSequence(): readonly RfpStageId[] {
  return RFP_STAGE_DEFINITIONS.map((stage) => stage.stage_id);
}

/**
 * Get a stage definition by stage ID.
 */
export function getRfpStageDefinition(stageId: RfpStageId): RfpStageDefinition | undefined {
  return RFP_STAGE_DEFINITIONS.find((stage) => stage.stage_id === stageId);
}
