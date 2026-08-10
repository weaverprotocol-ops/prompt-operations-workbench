"use client";

import { type FormEvent, useEffect, useMemo, useState } from "react";

type TemplateSummary = {
  id: string; projectId: string; name: string; description: string | null; currentVersionId: string;
  rowVersion: number; revision: number; updatedAt: string;
};
type RubricSummary = TemplateSummary & { metricCount: number };
type CheckSuiteSummary = TemplateSummary & { checkCount: number };
type DatasetSummary = TemplateSummary & {
  caseCount: number;
  splitCounts: { development: number; validation: number; held_out: number };
};
type Metric = { id: string; name: string; description: string; weightBps: number; thresholdBps: number; requiredToPass: boolean };
type RubricDetail = { summary: RubricSummary; currentVersion: { id: string; spec: { metrics: Metric[] } } };
type DatasetCase = { id: string; name: string; tags: string[]; split: "development" | "validation" | "held_out"; input: unknown; expectedConditions: string[]; reference: null };
type DatasetDetail = { summary: DatasetSummary; currentVersion: { id: string; spec: { cases: DatasetCase[] } } };
type Target = {
  id: string; projectId: string; datasetVersionId: string; caseId: string; label: string;
  subject: { kind: "prompt_version" | "workflow_version"; templateId: string; versionId: string; versionHash: string };
  status: "evaluable" | "not_evaluable"; notEvaluableReason: string | null;
  provenance: { source: "workflow_run" | "provider_dispatch" };
  metrics: { tokenCount: number | null; costMicrousd: number | null; latencyMs: number | null };
  createdAt: string;
};
type ComparisonSummary = {
  id: string; projectId: string; name: string; reportHash: string; baselineSubjectVersionId: string;
  candidateSubjectVersionId: string; caseCount: number; regressionCount: number; createdAt: string;
};
type ComparisonDetail = {
  summary: ComparisonSummary;
  report: {
    baseline: { averageScoreBps: number; passRateBps: number; totalCostMicrousd: number; averageLatencyMs: number };
    candidate: { averageScoreBps: number; passRateBps: number; totalCostMicrousd: number; averageLatencyMs: number };
    delta: { averageScoreBps: number; passRateBps: number; totalCostMicrousd: number; averageLatencyMs: number };
    regressions: Array<{ kind: string; caseId: string | null; metricId: string | null; message: string }>;
    cases: Array<{ caseId: string; baselineScoreBps: number; candidateScoreBps: number; baselinePassed: boolean; candidatePassed: boolean; baselineCostMicrousd: number; candidateCostMicrousd: number; baselineLatencyMs: number; candidateLatencyMs: number }>;
  };
  selections: Array<{ id: string; selection: "baseline" | "candidate" | "tie" | "neither"; notes: string | null; evidence: string; createdAt: string }>;
};
type Dashboard = {
  projectId: string;
  summary: { rubricCount: number; checkSuiteCount: number; datasetCount: number; targetCount: number; evaluableTargetCount: number; nonEvaluableTargetCount: number; comparisonCount: number };
  rubrics: RubricSummary[]; checkSuites: CheckSuiteSummary[]; datasets: DatasetSummary[]; targets: Target[]; comparisons: ComparisonSummary[];
};
type Option = { templateId: string; versionId: string; label: string };
type RunOption = { id: string; artifacts: Array<{ id: string; name: string }> };
type PairDraft = { caseId: string; baselineTargetId: string; candidateTargetId: string };

export interface EvaluationLabProps {
  selectedProjectId: string;
  csrfToken: string;
  promptOptions: Option[];
  workflowOptions: Option[];
  currentRun: RunOption | null;
  currentProviderPlanId: string | null;
}

const starterMetrics: Metric[] = [
  { id: "accuracy", name: "Accuracy", description: "Claims remain faithful to the supplied material.", weightBps: 4000, thresholdBps: 7500, requiredToPass: true },
  { id: "completeness", name: "Completeness", description: "The output covers every required part of the task.", weightBps: 3500, thresholdBps: 7000, requiredToPass: true },
  { id: "usefulness", name: "Usefulness", description: "The result is clear, specific, and ready to use.", weightBps: 2500, thresholdBps: 6500, requiredToPass: false },
];

function lines(value: string): string[] {
  return value.split(/\r?\n/u).map((item) => item.trim()).filter(Boolean);
}

function messageFrom(payload: unknown, fallback: string): string {
  if (payload && typeof payload === "object" && "error" in payload) {
    const error = (payload as { error?: { message?: string } }).error;
    if (error?.message) return error.message;
  }
  return fallback;
}

function percentage(bps: number): string { return `${(bps / 100).toFixed(1)}%`; }
function dollars(value: number): string { return `$${(value / 1_000_000).toFixed(6)}`; }

export function EvaluationLab({ selectedProjectId, csrfToken, promptOptions, workflowOptions, currentRun, currentProviderPlanId }: EvaluationLabProps) {
  const [dashboard, setDashboard] = useState<Dashboard | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [rubricName, setRubricName] = useState("Practical output quality");
  const [rubricMetrics, setRubricMetrics] = useState<Metric[]>(starterMetrics);
  const [sectionNames, setSectionNames] = useState("Summary\nEvidence\nNext steps");
  const [wordMaximum, setWordMaximum] = useState(1200);
  const [bannedPhrases, setBannedPhrases] = useState("as an ai language model");
  const [requireCitationMarkers, setRequireCitationMarkers] = useState(false);

  const [associationKind, setAssociationKind] = useState<"prompt" | "workflow">("prompt");
  const [associationId, setAssociationId] = useState("");
  const [datasetName, setDatasetName] = useState("Evaluation cases");
  const [caseDrafts, setCaseDrafts] = useState<Array<{ id: string; name: string; split: DatasetCase["split"]; input: string; expected: string; tags: string }>>([
    { id: "normal_case", name: "Normal case", split: "development", input: "Describe the approved test input.", expected: "Produces a complete answer grounded in the input.", tags: "normal" },
  ]);

  const [rubricId, setRubricId] = useState("");
  const [rubricDetail, setRubricDetail] = useState<RubricDetail | null>(null);
  const [checkSuiteId, setCheckSuiteId] = useState("");
  const [datasetId, setDatasetId] = useState("");
  const [datasetDetail, setDatasetDetail] = useState<DatasetDetail | null>(null);
  const [caseId, setCaseId] = useState("");
  const [sourceKind, setSourceKind] = useState<"workflow" | "provider_dispatch">("workflow");
  const [runId, setRunId] = useState("");
  const [runArtifactId, setRunArtifactId] = useState("");
  const [planId, setPlanId] = useState("");
  const [targetLabel, setTargetLabel] = useState("Saved output");
  const [targetId, setTargetId] = useState("");
  const [rating, setRating] = useState(3);
  const [manualPassed, setManualPassed] = useState(true);
  const [reviewNotes, setReviewNotes] = useState("");
  const [reviewEvidence, setReviewEvidence] = useState("Reviewed the saved output against every rubric metric.");
  const [metricRatings, setMetricRatings] = useState<Record<string, number>>({});
  const [metricEvidence, setMetricEvidence] = useState<Record<string, string>>({});

  const [comparisonName, setComparisonName] = useState("Baseline versus candidate");
  const [pairs, setPairs] = useState<PairDraft[]>([{ caseId: "", baselineTargetId: "", candidateTargetId: "" }]);
  const [comparison, setComparison] = useState<ComparisonDetail | null>(null);
  const [selection, setSelection] = useState<"baseline" | "candidate" | "tie" | "neither">("candidate");
  const [selectionNotes, setSelectionNotes] = useState("");
  const [selectionEvidence, setSelectionEvidence] = useState("Selection reflects the visible evaluation evidence only.");

  const sourceOptions = associationKind === "prompt" ? promptOptions : workflowOptions;
  const selectedDataset = dashboard?.datasets.find((item) => item.id === datasetId);
  const selectedRubric = dashboard?.rubrics.find((item) => item.id === rubricId);
  const selectedSuite = dashboard?.checkSuites.find((item) => item.id === checkSuiteId);
  const eligibleTargets = useMemo(() => (dashboard?.targets ?? []).filter((item) => item.datasetVersionId === selectedDataset?.currentVersionId), [dashboard, selectedDataset]);

  async function loadDashboard(signal?: AbortSignal) {
    if (!selectedProjectId) { setDashboard(null); return; }
    setLoading(true);
    try {
      const response = await fetch(`/api/v1/evaluations?action=dashboard&projectId=${encodeURIComponent(selectedProjectId)}`, { cache: "no-store", credentials: "same-origin", signal: signal ?? null });
      const payload = (await response.json()) as { dashboard?: Dashboard };
      if (!response.ok || !payload.dashboard) throw new Error(messageFrom(payload, "Evaluation records could not be opened."));
      setDashboard(payload.dashboard);
    } catch (caught) {
      if (caught instanceof DOMException && caught.name === "AbortError") return;
      setError(caught instanceof Error ? caught.message : "Evaluation records could not be opened.");
    } finally { setLoading(false); }
  }

  useEffect(() => {
    const controller = new AbortController();
    async function openDashboard() {
      if (!selectedProjectId) { setDashboard(null); return; }
      setLoading(true);
      try {
        const response = await fetch(`/api/v1/evaluations?action=dashboard&projectId=${encodeURIComponent(selectedProjectId)}`, { cache: "no-store", credentials: "same-origin", signal: controller.signal });
        const payload = (await response.json()) as { dashboard?: Dashboard };
        if (!response.ok || !payload.dashboard) throw new Error(messageFrom(payload, "Evaluation records could not be opened."));
        setDashboard(payload.dashboard);
      } catch (caught) {
        if (controller.signal.aborted) return;
        setError(caught instanceof Error ? caught.message : "Evaluation records could not be opened.");
      } finally { if (!controller.signal.aborted) setLoading(false); }
    }
    void openDashboard();
    return () => controller.abort();
  }, [selectedProjectId]);

  async function getDetail<T>(action: string, id: string, key: string): Promise<T | null> {
    if (!id) return null;
    const response = await fetch(`/api/v1/evaluations?action=${action}&id=${encodeURIComponent(id)}`, { cache: "no-store", credentials: "same-origin" });
    const payload = (await response.json()) as Record<string, unknown>;
    if (!response.ok || !payload[key]) throw new Error(messageFrom(payload, "Evaluation detail could not be opened."));
    return payload[key] as T;
  }

  useEffect(() => { void getDetail<RubricDetail>("rubric", rubricId, "rubric").then(setRubricDetail).catch((caught: unknown) => setError(caught instanceof Error ? caught.message : "Rubric unavailable.")); }, [rubricId]);
  useEffect(() => { void getDetail<DatasetDetail>("dataset", datasetId, "dataset").then((detail) => { setDatasetDetail(detail); setCaseId(detail?.currentVersion.spec.cases[0]?.id ?? ""); }).catch((caught: unknown) => setError(caught instanceof Error ? caught.message : "Dataset unavailable.")); }, [datasetId]);

  async function post<T>(body: Record<string, unknown>, key: string): Promise<T> {
    setBusy(true); setError(null); setNotice(null);
    try {
      const response = await fetch("/api/v1/evaluations", {
        method: "POST", credentials: "same-origin",
        headers: { "Content-Type": "application/json", "X-POW-CSRF": csrfToken },
        body: JSON.stringify(body),
      });
      const payload = (await response.json()) as Record<string, unknown>;
      if (!response.ok || !payload[key]) throw new Error(messageFrom(payload, "The evaluation action was rejected safely."));
      return payload[key] as T;
    } finally { setBusy(false); }
  }

  async function createRubric(event: FormEvent) {
    event.preventDefault();
    try {
      await post({ action: "create_rubric", projectId: selectedProjectId, name: rubricName, description: "Weighted human review with required quality gates.", content: { schemaVersion: "1.0.0", name: rubricName, description: "Plain-language quality criteria.", passingScoreBps: 7000, metrics: rubricMetrics } }, "rubric");
      setNotice("Rubric saved as an immutable version."); await loadDashboard();
    } catch (caught) { setError(caught instanceof Error ? caught.message : "Rubric could not be saved."); }
  }

  async function createCheckSuite(event: FormEvent) {
    event.preventDefault();
    const checks: unknown[] = [
      { id: "required_sections", name: "Required sections", type: "required_sections", required: true, sections: lines(sectionNames) },
      { id: "word_limit", name: "Word limit", type: "word_count", required: true, minimum: 1, maximum: wordMaximum },
    ];
    const banned = lines(bannedPhrases);
    if (banned.length) checks.push({ id: "banned_phrases", name: "Banned phrases", type: "banned_phrases", required: true, phrases: banned, caseSensitive: false });
    if (requireCitationMarkers) checks.push({ id: "citation_markers", name: "Citation markers", type: "citation_markers", required: true, styles: ["markdown_link", "bracket_number", "url", "source_label"], minimum: 1 });
    try {
      await post({ action: "create_check_suite", projectId: selectedProjectId, name: "Release checks", description: "Deterministic checks that make no model call.", content: { schemaVersion: "1.0.0", name: "Release checks", description: "Required structure, length, phrase, and citation-marker checks.", checks } }, "checkSuite");
      setNotice("Deterministic check suite saved."); await loadDashboard();
    } catch (caught) { setError(caught instanceof Error ? caught.message : "Check suite could not be saved."); }
  }

  async function createDataset(event: FormEvent) {
    event.preventDefault();
    try {
      const selectedAssociationId = associationId || sourceOptions[0]?.templateId || "";
      const association = associationKind === "prompt" ? { kind: "prompt", promptTemplateId: selectedAssociationId } : { kind: "workflow", workflowTemplateId: selectedAssociationId };
      const cases = caseDrafts.map((item) => ({ id: item.id, name: item.name, tags: item.tags.split(",").map((tag) => tag.trim()).filter(Boolean), split: item.split, input: { request: item.input }, expectedConditions: lines(item.expected), reference: null }));
      await post({ action: "create_dataset", projectId: selectedProjectId, name: datasetName, description: "Versioned cases for fair baseline and candidate comparison.", content: { schemaVersion: "1.0.0", name: datasetName, description: "Inputs are frozen before evaluation.", association, cases } }, "dataset");
      setNotice("Dataset and case splits saved as an immutable version."); await loadDashboard();
    } catch (caught) { setError(caught instanceof Error ? caught.message : "Dataset could not be saved."); }
  }

  async function registerTarget(event: FormEvent) {
    event.preventDefault();
    const selectedRunId = runId || currentRun?.id || "";
    const selectedArtifactId = runArtifactId || currentRun?.artifacts.at(-1)?.id || null;
    const selectedPlanId = planId || currentProviderPlanId || "";
    const source = sourceKind === "workflow" ? { kind: "workflow", runId: selectedRunId, runArtifactId: selectedArtifactId } : { kind: "provider_dispatch", planId: selectedPlanId };
    try {
      const target = await post<Target>({ action: "register_target", projectId: selectedProjectId, datasetVersionId: selectedDataset?.currentVersionId, caseId, label: targetLabel, source }, "target");
      setTargetId(target.id); setNotice(target.status === "evaluable" ? "Exact saved output registered for evaluation." : "The source outcome was recorded as not evaluable; no output was exposed."); await loadDashboard();
    } catch (caught) { setError(caught instanceof Error ? caught.message : "Saved output could not be registered."); }
  }

  async function appendReview(event: FormEvent) {
    event.preventDefault();
    if (!rubricDetail) return;
    const scores = rubricDetail.currentVersion.spec.metrics.map((metric) => ({ metricId: metric.id, scoreBps: ((metricRatings[metric.id] ?? 3) - 1) * 2500, evidence: metricEvidence[metric.id]?.trim() || `Human rating recorded for ${metric.name}.` }));
    try {
      await post({ action: "append_manual_review", projectId: selectedProjectId, targetId, rubricVersionId: selectedRubric?.currentVersionId, rating, passed: manualPassed, notes: reviewNotes.trim() || null, evidence: reviewEvidence, scores, supersedesReviewId: null }, "review");
      setNotice("Human review and weighted scorecard recorded immutably.");
    } catch (caught) { setError(caught instanceof Error ? caught.message : "Review could not be recorded."); }
  }

  async function runChecks() {
    try {
      await post({ action: "execute_deterministic", projectId: selectedProjectId, targetId, rubricVersionId: selectedRubric?.currentVersionId, datasetVersionId: selectedDataset?.currentVersionId, caseId, checkSuiteVersionId: selectedSuite?.currentVersionId }, "result");
      setNotice("Deterministic checks completed locally against the exact saved output.");
    } catch (caught) { setError(caught instanceof Error ? caught.message : "Checks could not be completed."); }
  }

  async function createComparison(event: FormEvent) {
    event.preventDefault();
    try {
      const detail = await post<ComparisonDetail>({ action: "create_comparison", projectId: selectedProjectId, name: comparisonName, rubricVersionId: selectedRubric?.currentVersionId, datasetVersionId: selectedDataset?.currentVersionId, checkSuiteVersionId: selectedSuite?.currentVersionId, pairs }, "comparison");
      setComparison(detail); setNotice("Comparison report recomputed from stored evidence."); await loadDashboard();
    } catch (caught) { setError(caught instanceof Error ? caught.message : "Comparison could not be created."); }
  }

  async function openComparison(id: string) {
    try { setComparison(await getDetail<ComparisonDetail>("comparison", id, "comparison")); }
    catch (caught) { setError(caught instanceof Error ? caught.message : "Comparison could not be opened."); }
  }

  async function saveSelection(event: FormEvent) {
    event.preventDefault(); if (!comparison) return;
    try {
      await post({ action: "select_comparison", projectId: selectedProjectId, comparisonId: comparison.summary.id, selection, notes: selectionNotes.trim() || null, evidence: selectionEvidence, supersedesSelectionId: null }, "selection");
      setComparison(await getDetail<ComparisonDetail>("comparison", comparison.summary.id, "comparison")); setNotice("Human preference recorded. No prompt was promoted or changed.");
    } catch (caught) { setError(caught instanceof Error ? caught.message : "Selection could not be recorded."); }
  }

  if (!selectedProjectId) return <div className="state-card"><strong>Select a project before evaluating outputs.</strong></div>;

  return <div className="evaluation-lab">
    <div className="evaluation-summary" aria-label="Evaluation evidence summary">
      {([ ["Rubrics", dashboard?.summary.rubricCount ?? 0], ["Check suites", dashboard?.summary.checkSuiteCount ?? 0], ["Datasets", dashboard?.summary.datasetCount ?? 0], ["Saved outputs", dashboard?.summary.targetCount ?? 0], ["Comparisons", dashboard?.summary.comparisonCount ?? 0] ] as const).map(([label, count]) => <span key={label}><small>{label}</small><strong>{count}</strong></span>)}
    </div>
    <aside className="evaluation-boundary"><strong>Evidence, not promotion</strong><p>Evaluation records measure saved outputs. They cannot change a canonical prompt, workflow, provider permission, approval gate, or budget. Every provider call still requires its own exact-send review and consent.</p></aside>
    {loading ? <div className="state-card" role="status">Opening local evaluation evidence…</div> : null}
    {error ? <div className="message message-error" role="alert">{error}</div> : null}
    {notice ? <div className="message" role="status">{notice}</div> : null}

    <div className="evaluation-grid">
      <form className="evaluation-card" onSubmit={createRubric}><div className="evaluation-card-heading"><span>1</span><div><h3>Define what good means</h3><p>Start with three weighted, editable criteria.</p></div></div>
        <div className="field"><label htmlFor="evaluation-rubric-name">Rubric name</label><input id="evaluation-rubric-name" maxLength={120} value={rubricName} onChange={(event) => setRubricName(event.target.value)} /></div>
        {rubricMetrics.map((metric, index) => <div className="metric-editor" key={metric.id}><div className="field"><label htmlFor={`metric-name-${index}`}>Criterion</label><input id={`metric-name-${index}`} maxLength={120} value={metric.name} onChange={(event) => setRubricMetrics((current) => current.map((item, itemIndex) => itemIndex === index ? { ...item, name: event.target.value } : item))} /></div><div className="field"><label htmlFor={`metric-threshold-${index}`}>Pass threshold</label><select id={`metric-threshold-${index}`} value={metric.thresholdBps} onChange={(event) => setRubricMetrics((current) => current.map((item, itemIndex) => itemIndex === index ? { ...item, thresholdBps: Number(event.target.value) } : item))}><option value={5000}>3 of 5</option><option value={7500}>4 of 5</option><option value={10000}>5 of 5</option></select></div><label className="check-field"><input type="checkbox" checked={metric.requiredToPass} onChange={(event) => setRubricMetrics((current) => current.map((item, itemIndex) => itemIndex === index ? { ...item, requiredToPass: event.target.checked } : item))} />Required</label></div>)}
        <button className="secondary-button" disabled={busy || !csrfToken} type="submit">Save starter rubric</button>
      </form>

      <form className="evaluation-card" onSubmit={createCheckSuite}><div className="evaluation-card-heading"><span>2</span><div><h3>Add checks a computer can prove</h3><p>These run locally with no model call.</p></div></div>
        <div className="field"><label htmlFor="required-sections">Required Markdown headings <span>One per line</span></label><textarea id="required-sections" rows={3} value={sectionNames} onChange={(event) => setSectionNames(event.target.value)} /></div>
        <div className="field"><label htmlFor="word-maximum">Maximum words</label><input id="word-maximum" type="number" min={1} max={1000000} value={wordMaximum} onChange={(event) => setWordMaximum(Number(event.target.value))} /></div>
        <div className="field"><label htmlFor="banned-phrases">Banned phrases <span>One per line</span></label><textarea id="banned-phrases" rows={2} value={bannedPhrases} onChange={(event) => setBannedPhrases(event.target.value)} /></div>
        <label className="check-field"><input type="checkbox" checked={requireCitationMarkers} onChange={(event) => setRequireCitationMarkers(event.target.checked)} />Require at least one citation marker <small>Checks marker presence, not source truth.</small></label>
        <button className="secondary-button" disabled={busy || !csrfToken || lines(sectionNames).length === 0} type="submit">Save deterministic checks</button>
      </form>
    </div>

    <form className="evaluation-card evaluation-card-wide" onSubmit={createDataset}><div className="evaluation-card-heading"><span>3</span><div><h3>Freeze fair test cases</h3><p>Separate development, validation, and held-out cases before comparing versions.</p></div></div>
      <div className="evaluation-inline"><div className="field"><label htmlFor="dataset-name">Dataset name</label><input id="dataset-name" maxLength={120} value={datasetName} onChange={(event) => setDatasetName(event.target.value)} /></div><div className="field"><label htmlFor="association-kind">What is being tested?</label><select id="association-kind" value={associationKind} onChange={(event) => { const kind = event.target.value as "prompt" | "workflow"; setAssociationKind(kind); setAssociationId((kind === "prompt" ? promptOptions : workflowOptions)[0]?.templateId ?? ""); }}><option value="prompt">Prompt</option><option value="workflow">Workflow</option></select></div><div className="field"><label htmlFor="association-id">Saved version family</label><select id="association-id" value={associationId || sourceOptions[0]?.templateId || ""} onChange={(event) => setAssociationId(event.target.value)}><option value="">Choose one</option>{sourceOptions.map((option) => <option key={option.templateId} value={option.templateId}>{option.label}</option>)}</select></div></div>
      <div className="case-editor-list">{caseDrafts.map((testCase, index) => <fieldset className="case-editor" key={index}><legend>Case {index + 1}</legend><div className="evaluation-inline"><div className="field"><label htmlFor={`case-id-${index}`}>Short ID</label><input id={`case-id-${index}`} pattern="[a-z][a-z0-9_]{0,63}" value={testCase.id} onChange={(event) => setCaseDrafts((current) => current.map((item, itemIndex) => itemIndex === index ? { ...item, id: event.target.value } : item))} /></div><div className="field"><label htmlFor={`case-name-${index}`}>Name</label><input id={`case-name-${index}`} value={testCase.name} onChange={(event) => setCaseDrafts((current) => current.map((item, itemIndex) => itemIndex === index ? { ...item, name: event.target.value } : item))} /></div><div className="field"><label htmlFor={`case-split-${index}`}>Split</label><select id={`case-split-${index}`} value={testCase.split} onChange={(event) => setCaseDrafts((current) => current.map((item, itemIndex) => itemIndex === index ? { ...item, split: event.target.value as DatasetCase["split"] } : item))}><option value="development">Development</option><option value="validation">Validation</option><option value="held_out">Held out</option></select></div></div><div className="field"><label htmlFor={`case-input-${index}`}>Test input</label><textarea id={`case-input-${index}`} rows={2} value={testCase.input} onChange={(event) => setCaseDrafts((current) => current.map((item, itemIndex) => itemIndex === index ? { ...item, input: event.target.value } : item))} /></div><div className="field"><label htmlFor={`case-expected-${index}`}>Expected conditions <span>One per line</span></label><textarea id={`case-expected-${index}`} rows={2} value={testCase.expected} onChange={(event) => setCaseDrafts((current) => current.map((item, itemIndex) => itemIndex === index ? { ...item, expected: event.target.value } : item))} /></div>{caseDrafts.length > 1 ? <button className="text-button" type="button" onClick={() => setCaseDrafts((current) => current.filter((_, itemIndex) => itemIndex !== index))}>Remove case</button> : null}</fieldset>)}</div>
      <div className="form-actions"><button className="secondary-button" type="button" onClick={() => setCaseDrafts((current) => [...current, { id: `case_${current.length + 1}`, name: `Case ${current.length + 1}`, split: "validation", input: "", expected: "", tags: "" }])}>Add case</button><button className="primary-button" disabled={busy || !(associationId || sourceOptions[0]?.templateId) || !csrfToken} type="submit">Save versioned dataset</button></div>
    </form>

    <div className="evaluation-grid evaluation-workbench">
      <form className="evaluation-card" onSubmit={registerTarget}><div className="evaluation-card-heading"><span>4</span><div><h3>Register an exact saved output</h3><p>POW resolves its artifact and provenance; you never paste result text here.</p></div></div>
        <div className="field"><label htmlFor="target-dataset">Dataset</label><select id="target-dataset" value={datasetId} onChange={(event) => setDatasetId(event.target.value)}><option value="">Choose dataset</option>{dashboard?.datasets.map((item) => <option key={item.id} value={item.id}>{item.name} · {item.caseCount} cases</option>)}</select></div>
        <div className="field"><label htmlFor="target-case">Case</label><select id="target-case" value={caseId} onChange={(event) => setCaseId(event.target.value)}><option value="">Choose case</option>{datasetDetail?.currentVersion.spec.cases.map((item) => <option key={item.id} value={item.id}>{item.name} · {item.split.replace("_", " ")}</option>)}</select></div>
        <div className="field"><label htmlFor="target-label">Output label</label><input id="target-label" value={targetLabel} onChange={(event) => setTargetLabel(event.target.value)} /></div>
        <div className="field"><label htmlFor="source-kind">Saved source</label><select id="source-kind" value={sourceKind} onChange={(event) => setSourceKind(event.target.value as "workflow" | "provider_dispatch")}><option value="workflow">Workflow run</option><option value="provider_dispatch">Provider dispatch</option></select></div>
        {sourceKind === "workflow" ? <><div className="field"><label htmlFor="run-id">Run ID</label><input id="run-id" value={runId || currentRun?.id || ""} onChange={(event) => setRunId(event.target.value)} /></div><div className="field"><label htmlFor="run-artifact">Output artifact <span>Optional if the run has one clear output</span></label><select id="run-artifact" value={runArtifactId || currentRun?.artifacts.at(-1)?.id || ""} onChange={(event) => setRunArtifactId(event.target.value)}><option value="">Let POW choose the exact output</option>{currentRun?.artifacts.map((artifact) => <option key={artifact.id} value={artifact.id}>{artifact.name}</option>)}</select></div></> : <div className="field"><label htmlFor="plan-id">Provider plan ID</label><input id="plan-id" value={planId || currentProviderPlanId || ""} onChange={(event) => setPlanId(event.target.value)} /></div>}
        <button className="primary-button" disabled={busy || !datasetId || !caseId || (sourceKind === "workflow" ? !(runId || currentRun?.id) : !(planId || currentProviderPlanId))} type="submit">Register saved output</button>
      </form>

      <form className="evaluation-card" onSubmit={appendReview}><div className="evaluation-card-heading"><span>5</span><div><h3>Review and run local checks</h3><p>Human judgment and deterministic evidence stay distinct.</p></div></div>
        <div className="evaluation-inline"><div className="field"><label htmlFor="review-target">Saved output</label><select id="review-target" value={targetId} onChange={(event) => setTargetId(event.target.value)}><option value="">Choose output</option>{dashboard?.targets.map((item) => <option key={item.id} value={item.id} disabled={item.status !== "evaluable"}>{item.label}{item.status === "evaluable" ? "" : " (not evaluable)"}</option>)}</select></div><div className="field"><label htmlFor="review-rubric">Rubric</label><select id="review-rubric" value={rubricId} onChange={(event) => setRubricId(event.target.value)}><option value="">Choose rubric</option>{dashboard?.rubrics.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></div><div className="field"><label htmlFor="review-suite">Check suite</label><select id="review-suite" value={checkSuiteId} onChange={(event) => setCheckSuiteId(event.target.value)}><option value="">Choose checks</option>{dashboard?.checkSuites.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></div></div>
        {rubricDetail?.currentVersion.spec.metrics.map((metric) => <div className="manual-metric" key={metric.id}><div><strong>{metric.name}</strong><small>{metric.requiredToPass ? "Required to pass" : "Weighted quality signal"}</small></div><label>Human score <select value={metricRatings[metric.id] ?? 3} onChange={(event) => setMetricRatings((current) => ({ ...current, [metric.id]: Number(event.target.value) }))}>{[1,2,3,4,5].map((value) => <option key={value} value={value}>{value} of 5</option>)}</select></label><label>Evidence <input value={metricEvidence[metric.id] ?? ""} onChange={(event) => setMetricEvidence((current) => ({ ...current, [metric.id]: event.target.value }))} placeholder="What in the output supports this score?" /></label></div>)}
        <div className="evaluation-inline"><div className="field"><label htmlFor="overall-rating">Overall rating</label><select id="overall-rating" value={rating} onChange={(event) => setRating(Number(event.target.value))}>{[1,2,3,4,5].map((value) => <option key={value} value={value}>{value} of 5</option>)}</select></div><label className="check-field"><input type="checkbox" checked={manualPassed} onChange={(event) => setManualPassed(event.target.checked)} />Human pass</label></div>
        <div className="field"><label htmlFor="review-evidence">Overall evidence</label><textarea id="review-evidence" rows={2} value={reviewEvidence} onChange={(event) => setReviewEvidence(event.target.value)} /></div><div className="field"><label htmlFor="review-notes">Reviewer notes <span>Optional</span></label><textarea id="review-notes" rows={2} value={reviewNotes} onChange={(event) => setReviewNotes(event.target.value)} /></div>
        <div className="form-actions"><button className="secondary-button" type="button" disabled={busy || !targetId || !checkSuiteId || !rubricId || !datasetId || !caseId} onClick={() => void runChecks()}>Run deterministic checks</button><button className="primary-button" type="submit" disabled={busy || !targetId || !rubricDetail || !reviewEvidence.trim()}>Record human review</button></div>
      </form>
    </div>

    <form className="evaluation-card evaluation-card-wide" onSubmit={createComparison}><div className="evaluation-card-heading"><span>6</span><div><h3>Compare baseline and candidate</h3><p>Every pair must already have a human scorecard and deterministic check report.</p></div></div>
      <div className="evaluation-inline"><div className="field"><label htmlFor="comparison-name">Comparison name</label><input id="comparison-name" value={comparisonName} onChange={(event) => setComparisonName(event.target.value)} /></div><div className="field"><label htmlFor="comparison-rubric">Rubric</label><select id="comparison-rubric" value={rubricId} onChange={(event) => setRubricId(event.target.value)}><option value="">Choose rubric</option>{dashboard?.rubrics.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></div><div className="field"><label htmlFor="comparison-suite">Check suite</label><select id="comparison-suite" value={checkSuiteId} onChange={(event) => setCheckSuiteId(event.target.value)}><option value="">Choose checks</option>{dashboard?.checkSuites.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></div></div>
      <div className="comparison-pairs">{pairs.map((pair, index) => <div className="comparison-pair" key={index}><div className="field"><label htmlFor={`pair-case-${index}`}>Case</label><select id={`pair-case-${index}`} value={pair.caseId} onChange={(event) => setPairs((current) => current.map((item, itemIndex) => itemIndex === index ? { ...item, caseId: event.target.value } : item))}><option value="">Choose case</option>{datasetDetail?.currentVersion.spec.cases.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></div><div className="field"><label htmlFor={`pair-baseline-${index}`}>Baseline output</label><select id={`pair-baseline-${index}`} value={pair.baselineTargetId} onChange={(event) => setPairs((current) => current.map((item, itemIndex) => itemIndex === index ? { ...item, baselineTargetId: event.target.value } : item))}><option value="">Choose baseline</option>{eligibleTargets.filter((item) => !pair.caseId || item.caseId === pair.caseId).map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}</select></div><div className="field"><label htmlFor={`pair-candidate-${index}`}>Candidate output</label><select id={`pair-candidate-${index}`} value={pair.candidateTargetId} onChange={(event) => setPairs((current) => current.map((item, itemIndex) => itemIndex === index ? { ...item, candidateTargetId: event.target.value } : item))}><option value="">Choose candidate</option>{eligibleTargets.filter((item) => !pair.caseId || item.caseId === pair.caseId).map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}</select></div>{pairs.length > 1 ? <button className="text-button" type="button" onClick={() => setPairs((current) => current.filter((_, itemIndex) => itemIndex !== index))}>Remove</button> : null}</div>)}</div>
      <div className="form-actions"><button className="secondary-button" type="button" onClick={() => setPairs((current) => [...current, { caseId: "", baselineTargetId: "", candidateTargetId: "" }])}>Add case pair</button><button className="primary-button" type="submit" disabled={busy || !datasetId || !rubricId || !checkSuiteId || pairs.some((pair) => !pair.caseId || !pair.baselineTargetId || !pair.candidateTargetId)}>Build evidence comparison</button></div>
    </form>

    {dashboard && dashboard.comparisons.length > 0 ? <div className="comparison-library"><strong>Saved comparisons</strong>{dashboard.comparisons.map((item) => <button type="button" key={item.id} onClick={() => void openComparison(item.id)}><span>{item.name}</span><small>{item.caseCount} cases · {item.regressionCount} regressions</small></button>)}</div> : null}
    {comparison ? <section className="comparison-report" aria-labelledby="comparison-report-heading"><div className="panel-heading"><div><small>Recomputed from immutable evidence</small><h3 id="comparison-report-heading">{comparison.summary.name}</h3></div><span className={`regression-count ${comparison.report.regressions.length ? "regression-count-alert" : ""}`}>{comparison.report.regressions.length} regressions</span></div>
      <div className="comparison-sides"><article><small>Baseline</small><strong>{percentage(comparison.report.baseline.averageScoreBps)}</strong><span>{percentage(comparison.report.baseline.passRateBps)} pass rate</span><span>{dollars(comparison.report.baseline.totalCostMicrousd)} total · {comparison.report.baseline.averageLatencyMs} ms average</span></article><article><small>Candidate</small><strong>{percentage(comparison.report.candidate.averageScoreBps)}</strong><span>{percentage(comparison.report.candidate.passRateBps)} pass rate</span><span>{dollars(comparison.report.candidate.totalCostMicrousd)} total · {comparison.report.candidate.averageLatencyMs} ms average</span></article><article className="comparison-delta"><small>Candidate change</small><strong>{comparison.report.delta.averageScoreBps >= 0 ? "+" : ""}{percentage(comparison.report.delta.averageScoreBps)}</strong><span>{comparison.report.delta.passRateBps >= 0 ? "+" : ""}{percentage(comparison.report.delta.passRateBps)} pass-rate change</span><span>{dollars(comparison.report.delta.totalCostMicrousd)} cost change · {comparison.report.delta.averageLatencyMs} ms latency change</span></article></div>
      {comparison.report.regressions.length ? <div className="regression-list"><h4>Regressions to inspect</h4><ul>{comparison.report.regressions.map((item, index) => <li key={`${item.kind}-${item.caseId}-${item.metricId}-${index}`}><strong>{item.kind.replaceAll("_", " ")}</strong><span>{item.message}</span>{item.caseId ? <small>Case: {item.caseId}</small> : null}</li>)}</ul></div> : <p className="evaluation-positive">No regression flags were found in the complete compared evidence.</p>}
      <div className="comparison-cases"><h4>Case-by-case evidence</h4>{comparison.report.cases.map((item) => <div key={item.caseId}><strong>{item.caseId}</strong><span>Baseline {percentage(item.baselineScoreBps)} · {item.baselinePassed ? "passed" : "failed"}</span><span>Candidate {percentage(item.candidateScoreBps)} · {item.candidatePassed ? "passed" : "failed"}</span><small>{dollars(item.baselineCostMicrousd)} → {dollars(item.candidateCostMicrousd)} · {item.baselineLatencyMs} → {item.candidateLatencyMs} ms</small></div>)}</div>
      <form className="comparison-selection" onSubmit={saveSelection}><div><strong>Human best-output selection</strong><p>This records a preference about this report only. It is not a promotion.</p></div><div className="field"><label htmlFor="selection">Best supported choice</label><select id="selection" value={selection} onChange={(event) => setSelection(event.target.value as typeof selection)}><option value="baseline">Baseline</option><option value="candidate">Candidate</option><option value="tie">Tie</option><option value="neither">Neither</option></select></div><div className="field"><label htmlFor="selection-evidence">Evidence</label><textarea id="selection-evidence" rows={2} value={selectionEvidence} onChange={(event) => setSelectionEvidence(event.target.value)} /></div><div className="field"><label htmlFor="selection-notes">Notes <span>Optional</span></label><textarea id="selection-notes" rows={2} value={selectionNotes} onChange={(event) => setSelectionNotes(event.target.value)} /></div><button className="primary-button" type="submit" disabled={busy || !selectionEvidence.trim()}>Record human selection</button>{comparison.selections.length ? <p className="selection-history">Latest recorded selection: <strong>{comparison.selections.at(-1)?.selection}</strong></p> : null}</form>
    </section> : null}
  </div>;
}
