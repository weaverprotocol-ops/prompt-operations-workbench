"use client";

import { useEffect, useMemo, useState } from "react";

type ProposalChange = { path: string; tier: "monotone" | "mutable"; before: unknown; after: unknown; weakening: boolean };
type ProposalDiff = { changes: ProposalChange[]; addedModuleKinds: string[] };
type ModelConfigChange = { changed: boolean; changes: Array<{ path: string; before: unknown; after: unknown }> };
type ProposalSource = { kind: "generator_rule"; ruleId: string } | { kind: "operator_submitted"; authorityRef: string };
type Proposal = {
  basePromptVersionId: string; baseSpecHash: string; proposedSpecHash: string;
  diff: ProposalDiff; diffHash: string; rationale: string; hypothesis: string; targetedMetricIds: string[];
  downside: string; modelConfigChange: ModelConfigChange; estimatedCostMicrousd: number;
  pricingProfileSummary: { provider: string; model: string };
  source: ProposalSource;
};
type ProposalSetView = { id: string; projectId: string; templateId: string; set: { basePromptVersionId: string; proposals: Proposal[] }; setHash: string; createdAt: string };
type ProposalDecisionView = { id: string; proposalSetId: string; diffHash: string; decision: "accepted" | "rejected"; notes: string | null; evidence: string; createdAt: string };
type EligibilityReport = { eligible: boolean; blockingReasons: string[]; advisoryNotes: string[] };
type CaseCheckSummary = { caseId: string; passed: boolean; failedCheckIds: string[]; requiredFailure: boolean };
type ValidationCaseResult = { caseId: string; compileStatus: "compiled" | "failed"; compileError: string | null; checkSummary: CaseCheckSummary | null; targetId: string | null };
type HeldOutAggregate = { caseCount: number; compiledCount: number; compileFailureCount: number; requiredCheckFailureCount: number };
type ExperimentAggregate = { validation: ValidationCaseResult[]; heldOut: HeldOutAggregate };
type ExperimentView = {
  id: string; proposalSetId: string; diffHash: string; aggregate: ExperimentAggregate; aggregateHash: string;
  eligibility: EligibilityReport; rubricEvidenceStatus: "not_run" | "reviewed"; createdAt: string;
};
type PromotionRecordView = {
  id: string; templateId: string; sequence: number; kind: "promotion" | "rollback";
  diffHash: string | null; promotedVersionId: string; rollbackTargetVersionId: string | null; authorityRef: string; createdAt: string;
};
type PromotionApprovalDraft = {
  approvedProposalDiffHash: string; approvedBasePromptVersionId: string; approvedBaseTemplateRowVersion: number;
  approvedExperimentReportHash: string; rollbackTargetVersionId: string | null; weakeningChangePaths: string[]; expiresAt: string;
};
type PromotionApprovalView = {
  id: string; templateId: string; proposalSetId: string; diffHash: string; experimentId: string;
  draft: PromotionApprovalDraft; approvalHash: string; consumed: boolean; createdAt: string; expiresAt: string;
};
type CandidateReviewQueueData = {
  templateId: string;
  canonicalVersionId: string | null;
  proposalSets: ProposalSetView[];
  decisionsBySet: Record<string, ProposalDecisionView[]>;
  experimentsBySet: Record<string, ExperimentView[]>;
  promotionRecords: PromotionRecordView[];
};
type Option = { id: string; label: string };

export interface CandidateReviewQueueProps {
  selectedProjectId: string;
  csrfToken: string;
  promptTemplateOptions: Option[];
  providerProfiles: Array<{ id: string; label: string; configured: boolean }>;
}

function messageFrom(payload: unknown, fallback: string): string {
  if (payload && typeof payload === "object" && "error" in payload) {
    const error = (payload as { error?: { message?: string } }).error;
    if (error?.message) return error.message;
  }
  return fallback;
}

function dollars(value: number): string { return `$${(value / 1_000_000).toFixed(6)}`; }

function jsonPreview(value: unknown): string {
  if (typeof value === "string") return value.length > 200 ? `${value.slice(0, 200)}…` : value;
  return JSON.stringify(value);
}

function currentDecision(decisions: ProposalDecisionView[], diffHash: string): ProposalDecisionView | null {
  const forHash = decisions.filter((item) => item.diffHash === diffHash);
  return forHash.length > 0 ? (forHash[forHash.length - 1] as ProposalDecisionView) : null;
}

function latestExperiment(experiments: ExperimentView[], diffHash: string): ExperimentView | null {
  const forHash = experiments.filter((item) => item.diffHash === diffHash);
  return forHash.length > 0 ? (forHash[forHash.length - 1] as ExperimentView) : null;
}

export function CandidateReviewQueue({ selectedProjectId, csrfToken, promptTemplateOptions, providerProfiles }: CandidateReviewQueueProps) {
  const [templateId, setTemplateId] = useState("");
  const [queue, setQueue] = useState<CandidateReviewQueueData | null>(null);
  const [datasets, setDatasets] = useState<Option[]>([]);
  const [checkSuites, setCheckSuites] = useState<Option[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [pricingProfileId, setPricingProfileId] = useState("");
  const [failureLines, setFailureLines] = useState("no_banned_phrase|banned_phrases|example phrase to forbid");
  const [tokenEnvelope, setTokenEnvelope] = useState("");

  /** Keyed by diffHash — dataset selection per proposal for offline experiments. */
  const [datasetId, setDatasetId] = useState<Record<string, string>>({});
  /** Keyed by diffHash — check suite selection per proposal for offline experiments. */
  const [checkSuiteId, setCheckSuiteId] = useState<Record<string, string>>({});

  /** Keyed by diffHash — authority reference per proposal, for that proposal's promotion only. */
  const [authorityRef, setAuthorityRef] = useState<Record<string, string>>({});
  /** Keyed by diffHash — rollback target version per proposal for promotion preparation. */
  const [rollbackTargetVersionId, setRollbackTargetVersionId] = useState<Record<string, string>>({});
  const [acknowledgedWeakening, setAcknowledgedWeakening] = useState<Record<string, boolean>>({});
  /** Keyed by diffHash — rubric review ID per proposal for promotion confirmation. */
  const [rubricReviewId, setRubricReviewId] = useState<Record<string, string>>({});
  /** Keyed by diffHash — the prepared, hash-identified draft the human is about to confirm (M7 two-phase promotion). */
  const [preparedApprovals, setPreparedApprovals] = useState<Record<string, PromotionApprovalView>>({});
  /** Keyed by promotion-record id — rollback's own weakening acknowledgment (M7, mirrors promotion's). */
  const [rollbackWeakeningAcknowledged, setRollbackWeakeningAcknowledged] = useState<Record<string, boolean>>({});
  /**
   * Keyed by promotion-record id — rollback's own authority reference. Deliberately separate
   * from `authorityRef`: a rollback is a distinct governance decision about a distinct object,
   * and its authority lands in an append-only ledger. Borrowing a proposal's value would write
   * whichever proposal the reviewer happened to fill in first.
   */
  const [rollbackAuthorityRef, setRollbackAuthorityRef] = useState<Record<string, string>>({});

  const effectiveTemplateId = templateId || promptTemplateOptions[0]?.id || "";

  async function loadQueue(forTemplateId: string) {
    if (!forTemplateId) { setQueue(null); return; }
    try {
      const response = await fetch(`/api/v1/optimizer?action=candidate_review_queue&templateId=${encodeURIComponent(forTemplateId)}`, { cache: "no-store", credentials: "same-origin" });
      const payload = (await response.json()) as { queue?: CandidateReviewQueueData };
      if (!response.ok || !payload.queue) throw new Error(messageFrom(payload, "Candidate review queue could not be opened."));
      setQueue(payload.queue);
    } catch (caught) { setError(caught instanceof Error ? caught.message : "Candidate review queue could not be opened."); }
  }

  useEffect(() => {
    async function openQueue() {
      if (!effectiveTemplateId) { setQueue(null); return; }
      await loadQueue(effectiveTemplateId);
    }
    void openQueue();
  }, [effectiveTemplateId]);

  useEffect(() => {
    async function loadEvaluationOptions() {
      if (!selectedProjectId) { setDatasets([]); setCheckSuites([]); return; }
      try {
        const [datasetResponse, checkSuiteResponse] = await Promise.all([
          fetch(`/api/v1/evaluations?action=datasets&projectId=${encodeURIComponent(selectedProjectId)}`, { cache: "no-store", credentials: "same-origin" }),
          fetch(`/api/v1/evaluations?action=check_suites&projectId=${encodeURIComponent(selectedProjectId)}`, { cache: "no-store", credentials: "same-origin" }),
        ]);
        const datasetPayload = (await datasetResponse.json()) as { datasets?: Array<{ id: string; name: string; currentVersionId: string }> };
        const checkSuitePayload = (await checkSuiteResponse.json()) as { checkSuites?: Array<{ id: string; name: string; currentVersionId: string }> };
        setDatasets((datasetPayload.datasets ?? []).map((item) => ({ id: item.currentVersionId, label: item.name })));
        setCheckSuites((checkSuitePayload.checkSuites ?? []).map((item) => ({ id: item.currentVersionId, label: item.name })));
      } catch { /* Options are optional; forms simply stay empty until Evaluation Lab has data. */ }
    }
    void loadEvaluationOptions();
  }, [selectedProjectId]);

  async function post<T>(body: Record<string, unknown>, key: string): Promise<T> {
    setBusy(true); setError(null); setNotice(null);
    try {
      const response = await fetch("/api/v1/optimizer", {
        method: "POST", credentials: "same-origin",
        headers: { "Content-Type": "application/json", "X-POW-CSRF": csrfToken },
        body: JSON.stringify(body),
      });
      const payload = (await response.json()) as Record<string, unknown>;
      if (!response.ok || !payload[key]) throw new Error(messageFrom(payload, "The optimizer action was rejected safely."));
      return payload[key] as T;
    } finally { setBusy(false); }
  }

  async function generateProposals() {
    const validationFailures = failureLines.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean).map((line) => {
      const [checkId, checkType, detail] = line.split("|").map((part) => part.trim());
      return { caseId: "operator_supplied", checkId: checkId || "check", checkType: checkType || "banned_phrases", summary: "Operator-supplied failure evidence.", detail: detail || null };
    });
    try {
      await post({
        action: "generate_proposals", projectId: selectedProjectId, templateId: effectiveTemplateId,
        pricingProfileId, validationFailures,
        tokenEnvelopeMicrousd: tokenEnvelope.trim() ? Number(tokenEnvelope) : null,
      }, "proposalSet");
      setNotice("Proposal set generated. Every proposal was validated against protected fields before it was stored.");
      await loadQueue(effectiveTemplateId);
    } catch (caught) { setError(caught instanceof Error ? caught.message : "Proposals could not be generated."); }
  }

  async function recordDecision(proposalSetId: string, diffHash: string, decision: "accepted" | "rejected") {
    try {
      const evidence = decision === "accepted"
        ? "Reviewed the exact diff, rationale, hypothesis, and downside; the tradeoff is acceptable."
        : "Reviewed the exact diff, rationale, hypothesis, and downside; the tradeoff is not favorable.";
      await post({ action: "record_decision", projectId: selectedProjectId, proposalSetId, diffHash, decision, notes: null, evidence }, "decision");
      setNotice(decision === "accepted" ? "Acceptance recorded. This is not a promotion." : "Rejection recorded. The proposal remains traceable in this queue.");
      await loadQueue(effectiveTemplateId);
    } catch (caught) { setError(caught instanceof Error ? caught.message : "Decision could not be recorded."); }
  }

  async function runExperiment(proposalSetId: string, diffHash: string) {
    const effectiveDatasetId = datasetId[diffHash] ?? "";
    const effectiveCheckSuiteId = checkSuiteId[diffHash] ?? "";
    if (!effectiveDatasetId || !effectiveCheckSuiteId) { setError("Choose a dataset and check suite before running an experiment."); return; }
    try {
      await post({
        action: "run_experiment", projectId: selectedProjectId, proposalSetId, diffHash,
        datasetVersionId: effectiveDatasetId, checkSuiteVersionId: effectiveCheckSuiteId, pricingProfileId,
      }, "experiment");
      setNotice("Offline experiment complete. Structural signals only — see the eligibility report before treating anything here as quality evidence.");
      await loadQueue(effectiveTemplateId);
    } catch (caught) { setError(caught instanceof Error ? caught.message : "Experiment could not be run."); }
  }

  /**
   * Two-phase promotion (M7): prepare captures the exact facts — diff, weakening paths, base
   * version/row, experiment hash, rollback target — as a persisted, hash-identified draft. Nothing
   * is written yet. The UI must render this draft (below) before the human confirms it.
   */
  async function preparePromotion(proposalSetId: string, proposal: Proposal, experiment: ExperimentView) {
    // A rollback target is required once this template has any canonical version — but its
    // genuine first-ever promotion has nothing to roll back to yet, so null is the correct value,
    // not a missing one (M7 bootstrap fix). The server independently re-verifies this live; the
    // client-side branch here only decides which error message is actionable.
    const isFirstPromotion = queue?.canonicalVersionId == null;
    const effectiveRollbackTargetVersionId = rollbackTargetVersionId[proposal.diffHash] ?? "";
    if (!effectiveRollbackTargetVersionId && !isFirstPromotion) {
      setError("Choose a rollback target — a version that was previously promoted to canonical.");
      return;
    }
    try {
      const approval = await post<PromotionApprovalView>({
        action: "prepare_promotion", projectId: selectedProjectId, templateId: effectiveTemplateId, proposalSetId,
        diffHash: proposal.diffHash, experimentId: experiment.id, rollbackTargetVersionId: effectiveRollbackTargetVersionId || null,
      }, "approval");
      setPreparedApprovals((current) => ({ ...current, [proposal.diffHash]: approval }));
      setNotice("Promotion prepared. Review the exact facts below, then confirm.");
    } catch (caught) { setError(caught instanceof Error ? caught.message : "Promotion could not be prepared."); }
  }

  /** Submits the approvalId/approvalHash exactly as prepare_promotion returned them — the server re-derives and compares against live state itself. */
  async function confirmPromotion(proposal: Proposal, approval: PromotionApprovalView) {
    const hasWeakening = approval.draft.weakeningChangePaths.length > 0;
    if (hasWeakening && !acknowledgedWeakening[proposal.diffHash]) {
      setError("This proposal weakens an existing constraint or check. Acknowledge the weakening warning before confirming promotion.");
      return;
    }
    const effectiveAuthorityRef = authorityRef[proposal.diffHash] ?? "local-user-review";
    const effectiveRubricReviewId = rubricReviewId[proposal.diffHash] ?? "";
    try {
      const record = await post<PromotionRecordView>({
        action: "request_promotion", projectId: selectedProjectId, templateId: effectiveTemplateId,
        approvalId: approval.id, approvalHash: approval.approvalHash,
        weakeningAcknowledged: Boolean(acknowledgedWeakening[proposal.diffHash]), authorityRef: effectiveAuthorityRef,
        rubricReviewId: effectiveRubricReviewId.trim() || null,
      }, "promotion");
      setNotice(record.rollbackTargetVersionId === null
        ? `Promoted to canonical version ${record.promotedVersionId}. This was the template's first promotion, so no rollback target was needed.`
        : `Promoted to canonical version ${record.promotedVersionId}. Rollback target recorded: ${record.rollbackTargetVersionId}.`);
      setPreparedApprovals((current) => { const next = { ...current }; delete next[proposal.diffHash]; return next; });
      setAuthorityRef((current) => { const next = { ...current }; delete next[proposal.diffHash]; return next; });
      setRollbackTargetVersionId((current) => { const next = { ...current }; delete next[proposal.diffHash]; return next; });
      setRubricReviewId((current) => { const next = { ...current }; delete next[proposal.diffHash]; return next; });
      await loadQueue(effectiveTemplateId);
    } catch (caught) { setError(caught instanceof Error ? caught.message : "Promotion was blocked."); }
  }

  async function requestRollback(recordId: string, targetVersionId: string) {
    // Rollback carries its own authority, keyed by the ledger record being rolled back. It must
    // never borrow a proposal's value: that is a different governance decision about a different
    // object, and picking "whichever proposal was typed into first" would write an arbitrary
    // reviewer reference into an append-only ledger.
    const effectiveAuthorityRef = (rollbackAuthorityRef[recordId] ?? "").trim() || "local-user-review";
    try {
      const record = await post<PromotionRecordView>({
        action: "request_rollback", projectId: selectedProjectId, templateId: effectiveTemplateId, targetVersionId, authorityRef: effectiveAuthorityRef,
        weakeningAcknowledged: Boolean(rollbackWeakeningAcknowledged[recordId]),
      }, "rollback");
      setNotice(`Rolled back to a version reproducing content from ${record.rollbackTargetVersionId}.`);
      await loadQueue(effectiveTemplateId);
    } catch (caught) { setError(caught instanceof Error ? caught.message : "Rollback could not be completed — if it weakens the current head, acknowledge that first."); }
  }

  const promotedVersionOptions = useMemo(() => (queue?.promotionRecords ?? []).map((record) => ({
    id: record.promotedVersionId,
    label: `${record.kind === "promotion" ? "Promoted" : "Rolled back to"} · sequence ${record.sequence} · ${record.promotedVersionId.slice(0, 8)}…`,
  })), [queue]);
  const initialCanonicalOption = queue?.canonicalVersionId && promotedVersionOptions.length === 0
    ? [{ id: queue.canonicalVersionId, label: `Established canonical version · ${queue.canonicalVersionId.slice(0, 8)}…` }]
    : [];
  const rollbackOptions = [...initialCanonicalOption, ...promotedVersionOptions];

  if (!selectedProjectId) return <div className="state-card"><strong>Select a project before reviewing candidates.</strong></div>;

  return <div className="optimizer-queue">
    <aside className="evaluation-boundary"><strong>Propose only</strong><p>The optimizer can never write canonical state or protected fields — enforced by a database trigger, not just this screen. Protected fields (safety policy, tools, output contract, authority text, variable identity) can never appear in a proposal. Promotion always requires a visible diff, real experiment results, no unacknowledged safety regression, a rollback target, and your explicit approval.</p></aside>
    {error ? <div className="message message-error" role="alert">{error}</div> : null}
    {notice ? <div className="message" role="status">{notice}</div> : null}

    <div className="evaluation-card">
      <div className="field"><label htmlFor="optimizer-template">Prompt template</label>
        <select id="optimizer-template" value={effectiveTemplateId} onChange={(event) => setTemplateId(event.target.value)}>
          <option value="">Choose a prompt</option>
          {promptTemplateOptions.map((option) => <option key={option.id} value={option.id}>{option.label}</option>)}
        </select>
      </div>
      {queue ? <p><small>Current canonical version: </small><code>{queue.canonicalVersionId ?? "none yet — this template's first promotion needs no rollback target"}</code></p> : null}
    </div>

    <form className="evaluation-card evaluation-card-wide" onSubmit={(event) => { event.preventDefault(); void generateProposals(); }}>
      <div className="evaluation-card-heading"><span>1</span><div><h3>Generate up to three proposals</h3><p>Evidence is operator-supplied for this milestone — not auto-discovered from held-out data, which the generator can never see.</p></div></div>
      <div className="evaluation-inline">
        <div className="field"><label htmlFor="optimizer-pricing-profile">Pricing profile</label>
          <select id="optimizer-pricing-profile" value={pricingProfileId} onChange={(event) => setPricingProfileId(event.target.value)}>
            <option value="">Choose a configured profile</option>
            {providerProfiles.map((profile) => <option key={profile.id} value={profile.id} disabled={!profile.configured}>{profile.label}{profile.configured ? "" : " (not configured)"}</option>)}
          </select>
        </div>
        <div className="field"><label htmlFor="optimizer-token-envelope">Cost envelope (micro-USD) <span>Optional</span></label>
          <input id="optimizer-token-envelope" type="number" min={1} value={tokenEnvelope} onChange={(event) => setTokenEnvelope(event.target.value)} />
        </div>
      </div>
      <div className="field"><label htmlFor="optimizer-failures">Known failing checks <span>One per line: checkId|checkType|detail</span></label>
        <textarea id="optimizer-failures" rows={3} value={failureLines} onChange={(event) => setFailureLines(event.target.value)} />
      </div>
      <button className="primary-button" type="submit" disabled={busy || !effectiveTemplateId || !pricingProfileId}>Generate proposals</button>
    </form>

    {(queue?.proposalSets ?? []).slice().reverse().map((set) => <section key={set.id} className="evaluation-card evaluation-card-wide">
      <div className="evaluation-card-heading"><span>{set.set.proposals.length}</span><div><h3>Proposal set</h3><p>Base version {set.set.basePromptVersionId.slice(0, 8)}… · created {new Date(set.createdAt).toLocaleString()}</p></div></div>
      {set.set.proposals.map((proposal) => {
        const decision = currentDecision(queue?.decisionsBySet[set.id] ?? [], proposal.diffHash);
        const experiment = latestExperiment(queue?.experimentsBySet[set.id] ?? [], proposal.diffHash);
        return <article key={proposal.diffHash} className="optimizer-proposal">
          <div className="optimizer-proposal-heading">
            <strong>{proposal.source.kind === "generator_rule" ? `Generator rule ${proposal.source.ruleId}` : "Operator-submitted"}</strong>
            <code>{proposal.diffHash.slice(0, 16)}…</code>
            {decision ? <span className={`optimizer-decision-badge optimizer-decision-${decision.decision}`}>{decision.decision}</span> : null}
          </div>
          <p><strong>Rationale:</strong> {proposal.rationale}</p>
          <p><strong>Hypothesis:</strong> {proposal.hypothesis}</p>
          <p><strong>Downside:</strong> {proposal.downside}</p>
          <p><strong>Targeted:</strong> {proposal.targetedMetricIds.join(", ")}</p>
          <p><strong>Estimated worst-case cost:</strong> {dollars(proposal.estimatedCostMicrousd)} ({proposal.pricingProfileSummary.provider}/{proposal.pricingProfileSummary.model})</p>
          {proposal.modelConfigChange.changed ? <p><strong>Model/config change:</strong> {proposal.modelConfigChange.changes.map((change) => `${change.path}: ${jsonPreview(change.before)} → ${jsonPreview(change.after)}`).join("; ")}</p> : <p><small>No model/config change.</small></p>}

          <details className="exact-section" open>
            <summary>Exact diff ({proposal.diff.changes.length} field{proposal.diff.changes.length === 1 ? "" : "s"}{proposal.diff.addedModuleKinds.length ? `, +${proposal.diff.addedModuleKinds.length} module` : ""})</summary>
            <ul className="optimizer-diff-list">
              {proposal.diff.changes.map((change) => <li key={change.path} className={change.weakening ? "optimizer-diff-weakening" : ""}>
                <code>{change.path}</code> <span className="optimizer-diff-tier">{change.tier}</span>{change.weakening ? <span className="optimizer-weakening-badge">⚠ weakening</span> : null}
                <div className="optimizer-diff-values"><span>{jsonPreview(change.before)}</span><span aria-hidden="true">→</span><span>{jsonPreview(change.after)}</span></div>
              </li>)}
              {proposal.diff.addedModuleKinds.map((kind) => <li key={kind}><code>modules[kind={kind}]</code> <span className="optimizer-diff-tier">added</span></li>)}
            </ul>
          </details>

          {!decision ? <div className="form-actions">
            <button className="secondary-button" type="button" disabled={busy} onClick={() => void recordDecision(set.id, proposal.diffHash, "rejected")}>Reject</button>
            <button className="secondary-button" type="button" disabled={busy} onClick={() => void recordDecision(set.id, proposal.diffHash, "accepted")}>Accept</button>
          </div> : null}

          <div className="evaluation-inline">
            <div className="field"><label htmlFor={`optimizer-dataset-${proposal.diffHash}`}>Dataset</label>
              <select id={`optimizer-dataset-${proposal.diffHash}`} value={datasetId[proposal.diffHash] ?? ""} onChange={(event) => setDatasetId((current) => ({ ...current, [proposal.diffHash]: event.target.value }))}>
                <option value="">Choose dataset</option>{datasets.map((option) => <option key={option.id} value={option.id}>{option.label}</option>)}
              </select>
            </div>
            <div className="field"><label htmlFor={`optimizer-checksuite-${proposal.diffHash}`}>Check suite</label>
              <select id={`optimizer-checksuite-${proposal.diffHash}`} value={checkSuiteId[proposal.diffHash] ?? ""} onChange={(event) => setCheckSuiteId((current) => ({ ...current, [proposal.diffHash]: event.target.value }))}>
                <option value="">Choose checks</option>{checkSuites.map((option) => <option key={option.id} value={option.id}>{option.label}</option>)}
              </select>
            </div>
          </div>
          <button className="secondary-button" type="button" disabled={busy || !(datasetId[proposal.diffHash] ?? "") || !(checkSuiteId[proposal.diffHash] ?? "")} onClick={() => void runExperiment(set.id, proposal.diffHash)}>Run offline experiment</button>

          {experiment ? <div className="optimizer-experiment">
            <p><strong>Structural eligibility:</strong> <span className={experiment.eligibility.eligible ? "evaluation-positive" : "message-error"}>{experiment.eligibility.eligible ? "Clean" : "Blocked"}</span></p>
            {experiment.eligibility.blockingReasons.length > 0 ? <ul>{experiment.eligibility.blockingReasons.map((reason, index) => <li key={index}>{reason}</li>)}</ul> : null}
            <p><small>{experiment.eligibility.advisoryNotes.join(" ")}</small></p>
            <p><small>Validation: {experiment.aggregate.validation.filter((c) => c.compileStatus === "compiled").length}/{experiment.aggregate.validation.length} compiled · Held out: {experiment.aggregate.heldOut.compiledCount}/{experiment.aggregate.heldOut.caseCount} compiled, {experiment.aggregate.heldOut.requiredCheckFailureCount} required failures</small></p>

            <div className="field">
              <label htmlFor={`optimizer-rubric-review-${proposal.diffHash}`}>Rubric review ID <span>Score a compiled validation target in the Evaluation Lab, then paste its review ID here</span></label>
              <input id={`optimizer-rubric-review-${proposal.diffHash}`} value={rubricReviewId[proposal.diffHash] ?? ""} onChange={(event) => setRubricReviewId((current) => ({ ...current, [proposal.diffHash]: event.target.value }))} placeholder="No review yet — promotion will be blocked" />
              <ul>
                {experiment.aggregate.validation.filter((c) => c.targetId !== null).map((c) => <li key={c.caseId}><small>Case <code>{c.caseId}</code> → target <code>{c.targetId}</code> — review it in the Evaluation Lab</small></li>)}
              </ul>
            </div>

            <div className="evaluation-inline">
              <div className="field"><label htmlFor={`optimizer-rollback-${proposal.diffHash}`}>Rollback target</label>
                {queue?.canonicalVersionId == null
                  ? <p><small>No rollback target needed — this is this template&apos;s first promotion, so there is nothing prior to roll back to.</small></p>
                  : <select id={`optimizer-rollback-${proposal.diffHash}`} value={rollbackTargetVersionId[proposal.diffHash] ?? ""} onChange={(event) => setRollbackTargetVersionId((current) => ({ ...current, [proposal.diffHash]: event.target.value }))}>
                      <option value="">Choose a previously promoted version</option>
                      {rollbackOptions.map((option) => <option key={option.id} value={option.id}>{option.label}</option>)}
                    </select>}
              </div>
              <div className="field"><label htmlFor={`optimizer-authority-${proposal.diffHash}`}>Your authority reference</label>
                <input id={`optimizer-authority-${proposal.diffHash}`} value={authorityRef[proposal.diffHash] ?? ""} onChange={(event) => setAuthorityRef((current) => ({ ...current, [proposal.diffHash]: event.target.value }))} />
              </div>
            </div>

            {!preparedApprovals[proposal.diffHash] ? <>
              <button className="secondary-button" type="button" disabled={busy || (!(rollbackTargetVersionId[proposal.diffHash] ?? "") && queue?.canonicalVersionId != null)} onClick={() => void preparePromotion(set.id, proposal, experiment)}>Prepare promotion</button>
              <p><small>Prepare captures the exact diff, base version, and rollback target as a hash-identified draft — nothing is written yet. You confirm the exact hash you see below.</small></p>
            </> : (() => {
              const approval = preparedApprovals[proposal.diffHash] as PromotionApprovalView;
              const draftWeakening = approval.draft.weakeningChangePaths.length > 0;
              return <div className="optimizer-prepared-approval">
                <p><strong>Prepared approval</strong> <code>{approval.approvalHash.slice(0, 16)}…</code> <small>expires {new Date(approval.expiresAt).toLocaleTimeString()}</small></p>
                {draftWeakening ? <ul className="optimizer-diff-list">
                  <li><small>Weakening changes disclosed in this draft:</small></li>
                  {approval.draft.weakeningChangePaths.map((path) => <li key={path} className="optimizer-diff-weakening"><code>{path}</code></li>)}
                </ul> : <p><small>No weakening changes in this draft.</small></p>}
                {draftWeakening ? <label className="check-field"><input type="checkbox" checked={Boolean(acknowledgedWeakening[proposal.diffHash])} onChange={(event) => setAcknowledgedWeakening((current) => ({ ...current, [proposal.diffHash]: event.target.checked }))} />I acknowledge this prepared draft weakens an existing constraint or check</label> : null}
                <button className="primary-button" type="button" disabled={busy || !(authorityRef[proposal.diffHash] ?? "").trim()} onClick={() => void confirmPromotion(proposal, approval)}>Confirm promotion</button>
                <p><small>Confirm re-checks eligibility fresh against the rubric review ID above and re-derives every fact in this draft against live state — a stale draft (state changed since prepare, or already used) is rejected rather than silently reused.</small></p>
              </div>;
            })()}
          </div> : null}
        </article>;
      })}
    </section>)}

    {queue && queue.promotionRecords.length > 0 ? <div className="evaluation-card evaluation-card-wide">
      <div className="evaluation-card-heading"><span>{queue.promotionRecords.length}</span><div><h3>Promotion ledger</h3><p>Append-only. Canonical is always the highest sequence number, never inferred from row order.</p></div></div>
      <ul className="optimizer-ledger">
        {queue.promotionRecords.slice().reverse().map((record) => <li key={record.id}>
          <span>#{record.sequence} {record.kind}</span> <code>{record.promotedVersionId.slice(0, 8)}…</code> <small>{record.authorityRef} · {new Date(record.createdAt).toLocaleString()}</small>
          {record.kind === "promotion" && record.rollbackTargetVersionId !== null ? <>
            <label className="check-field"><input type="checkbox" checked={Boolean(rollbackWeakeningAcknowledged[record.id])} onChange={(event) => setRollbackWeakeningAcknowledged((current) => ({ ...current, [record.id]: event.target.checked }))} />I acknowledge this rollback may weaken a constraint or check relative to the current head</label>
            <label className="field"><small>Who authorizes this rollback?</small><input maxLength={200} value={rollbackAuthorityRef[record.id] ?? "local-user-review"} onChange={(event) => setRollbackAuthorityRef((current) => ({ ...current, [record.id]: event.target.value }))} /></label>
            <button className="text-button" type="button" disabled={busy || !(rollbackAuthorityRef[record.id] ?? "local-user-review").trim()} onClick={() => void requestRollback(record.id, record.rollbackTargetVersionId as string)}>Roll back to prior version</button>
          </> : null}
          {record.kind === "promotion" && record.rollbackTargetVersionId === null ? <p><small>This was the template&apos;s first promotion — there is no prior version to roll back to.</small></p> : null}
        </li>)}
      </ul>
    </div> : null}
  </div>;
}
