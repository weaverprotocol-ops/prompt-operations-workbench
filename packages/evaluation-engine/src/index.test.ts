import { contentHash, newId, nowInstant } from "@pow/domain";
import { describe, expect, it } from "vitest";
import {
  CheckSuiteSpecSchema,
  ComparisonDecisionSchema,
  DatasetSpecSchema,
  DatasetVersionSchema,
  EvaluationTargetSchema,
  ManualReviewSchema,
  RubricSpecSchema,
  RubricVersionSchema,
  checkSuiteSpecHash,
  compareEvaluationSides,
  comparisonDecisionHash,
  datasetSpecHash,
  evaluateCheckSuite,
  evaluationTargetHash,
  manualReviewHash,
  rubricSpecHash,
  scoreRubric,
  type CheckSuiteReport,
  type CheckSuiteSpec,
  type ComparisonObservation,
  type EvaluationTarget,
  type RubricScorecard,
  type RubricSpec,
} from "./index.js";

const hash = (value: string): string => contentHash({ value });

const rubric: RubricSpec = {
  schemaVersion: "1.0.0",
  name: "Release quality",
  description: "Human scoring for release readiness.",
  passingScoreBps: 7_000,
  metrics: [
    {
      id: "accuracy",
      name: "Accuracy",
      description: "Claims remain supported by supplied evidence.",
      weightBps: 6_000,
      thresholdBps: 8_000,
      requiredToPass: true,
    },
    {
      id: "clarity",
      name: "Clarity",
      description: "The output is understandable and direct.",
      weightBps: 4_000,
      thresholdBps: 5_000,
      requiredToPass: false,
    },
  ],
};

const textContract = {
  kind: "text" as const,
  format: "markdown" as const,
  instructions: "Return a short source-backed summary.",
  minLength: 10,
  maxLength: 2_000,
  forbiddenSubstrings: ["invented certainty"],
};

const checks: CheckSuiteSpec = {
  schemaVersion: "1.0.0",
  name: "Release checks",
  description: null,
  checks: [
    { id: "contract", name: "Output contract", type: "output_contract", required: true, contract: textContract },
    { id: "sections", name: "Required headings", type: "required_sections", required: true, sections: ["Summary", "Sources"] },
    { id: "words", name: "Word count", type: "word_count", required: true, minimum: 5, maximum: 80 },
    { id: "characters", name: "Character count", type: "character_count", required: true, minimum: 10, maximum: 500 },
    { id: "required", name: "Required phrase", type: "required_phrases", required: true, phrases: ["supported"], caseSensitive: false },
    { id: "banned", name: "Banned phrase", type: "banned_phrases", required: true, phrases: ["guaranteed"], caseSensitive: false },
    { id: "citations", name: "Citation markers", type: "citation_markers", required: true, styles: ["bracket_number", "source_label"], minimum: 1 },
    { id: "repeat", name: "Repetition", type: "repetition", required: false, maxDuplicateParagraphRatioBps: 0, minimumParagraphCharacters: 5 },
    { id: "cost", name: "Cost", type: "cost_limit", required: true, maximumMicrousd: 1_000 },
    { id: "latency", name: "Latency", type: "latency_limit", required: true, maximumMs: 2_000 },
  ],
};

const workflowProvenance = () => ({
  source: "workflow_run" as const,
  runId: newId(),
  workflowVersionId: newId(),
  promptVersionId: newId(),
});

const offlineExperimentProvenance = () => ({
  source: "offline_experiment" as const,
  experimentId: newId(),
  proposalDiffHash: hash("proposal-diff"),
  basePromptVersionId: newId(),
  candidateSpecHash: hash("candidate-spec"),
  engine: "deterministic_offline_mock" as const,
  signal: "hard" as const,
});

const target = (overrides: Partial<EvaluationTarget> = {}): EvaluationTarget => EvaluationTargetSchema.parse({
  schemaVersion: "1.0.0",
  id: newId(),
  projectId: newId(),
  status: "evaluable",
  notEvaluableReason: null,
  outputArtifactId: newId(),
  outputContentHash: hash("output"),
  provenance: workflowProvenance(),
  metrics: { tokenCount: 50, costMicrousd: 500, latencyMs: 1_000 },
  createdAt: nowInstant(),
  ...overrides,
});

describe("rubrics and human review", () => {
  it("accepts a strict weighted rubric and produces a stable canonical hash", () => {
    expect(RubricSpecSchema.parse(rubric)).toEqual(rubric);
    expect(rubricSpecHash(rubric)).toBe(rubricSpecHash({ ...rubric, metrics: rubric.metrics.map((metric) => ({ ...metric })) }));
    expect(() => RubricSpecSchema.parse({ ...rubric, unknown: true })).toThrow();
    expect(() => RubricSpecSchema.parse({ ...rubric, metrics: [{ ...rubric.metrics[0], weightBps: 9_999 }] })).toThrow(/sum to 10000/);
    expect(() => RubricSpecSchema.parse({ ...rubric, metrics: [rubric.metrics[0], rubric.metrics[0]] })).toThrow(/unique/);
  });

  it("scores in fixed-point basis points and makes required failures decisive", () => {
    const passing = scoreRubric(rubric, [
      { metricId: "accuracy", scoreBps: 9_000, evidence: "All sampled claims map to supplied evidence." },
      { metricId: "clarity", scoreBps: 6_000, evidence: "The response uses short labeled sections." },
    ]);
    expect(passing).toMatchObject({ aggregateScoreBps: 7_800, passed: true, requiredFailureMetricIds: [] });

    const requiredFailure = scoreRubric(rubric, [
      { metricId: "accuracy", scoreBps: 7_999, evidence: "One unsupported claim remains." },
      { metricId: "clarity", scoreBps: 10_000, evidence: "The presentation is exceptionally clear." },
    ]);
    expect(requiredFailure.aggregateScoreBps).toBe(8_799);
    expect(requiredFailure).toMatchObject({ passed: false, requiredFailureMetricIds: ["accuracy"] });
    expect(() => scoreRubric(rubric, [{ metricId: "accuracy", scoreBps: 9_000, evidence: "Only one score." }])).toThrow(/exactly one score/);
    expect(() => scoreRubric(rubric, [
      { metricId: "accuracy", scoreBps: 9_000, evidence: "First." },
      { metricId: "accuracy", scoreBps: 9_000, evidence: "Duplicate." },
    ])).toThrow(/duplicate/);
  });

  it("validates immutable local-user review and rubric-version records", () => {
    const review = {
      schemaVersion: "1.0.0" as const,
      id: newId(), projectId: newId(), targetId: newId(), actor: "local_user" as const,
      rating: 4, passed: true, notes: "Ready with one small edit.", evidence: "All required checks passed.",
      supersedesReviewId: null, createdAt: nowInstant(),
    };
    expect(ManualReviewSchema.parse(review)).toEqual(review);
    expect(manualReviewHash(review)).toBe(manualReviewHash({ ...review }));
    expect(() => ManualReviewSchema.parse({ ...review, actor: "system" })).toThrow();
    expect(() => ManualReviewSchema.parse({ ...review, rating: 6 })).toThrow();

    const version = {
      id: newId(), projectId: review.projectId, templateId: newId(), revision: 1, parentVersionId: null,
      createdAt: review.createdAt, createdBy: "local_user" as const, spec: rubric, contentHash: rubricSpecHash(rubric),
    };
    expect(RubricVersionSchema.parse(version)).toEqual(version);
    expect(() => RubricVersionSchema.parse({ ...version, contentHash: hash("tampered") })).toThrow(/does not match/);
  });
});

describe("deterministic checks", () => {
  it("runs contract, structure, Unicode, literal, marker-only, repetition, cost, and latency checks", () => {
    const output = "# Summary\n\nThis supported café finding cites source: [1].\n\n# Sources\n\n[1] Example record.";
    const report = evaluateCheckSuite(checks, target(), output);
    expect(report.passed).toBe(true);
    expect(report.results).toHaveLength(10);
    expect(report.results.find((item) => item.checkId === "citations")).toMatchObject({
      status: "pass", limitation: "marker_presence_only",
    });
    expect(report.results.find((item) => item.checkId === "characters")?.evidence).toContain("grapheme clusters");
    expect(report.suiteHash).toBe(checkSuiteSpecHash(checks));
  });

  it("fails malformed output without echoing output content", () => {
    const secret = "TOP_SECRET_DO_NOT_ECHO";
    const report = evaluateCheckSuite(checks, target(), `# Summary\n\n${secret} guaranteed.`);
    expect(report.passed).toBe(false);
    expect(report.results.some((item) => item.status === "fail")).toBe(true);
    expect(JSON.stringify(report)).not.toContain(secret);

    const jsonSuite: CheckSuiteSpec = {
      schemaVersion: "1.0.0", name: "JSON", description: null,
      checks: [{
        id: "json", name: "JSON contract", type: "output_contract", required: true,
        contract: {
          kind: "json", instructions: "Return an answer.",
          root: { type: "object", properties: { answer: { type: "string", minLength: 1, maxLength: 20 } }, required: ["answer"] },
        },
      }],
    };
    expect(evaluateCheckSuite(jsonSuite, target(), "not-json").results[0]).toMatchObject({ status: "fail" });
  });

  it("treats literal phrases as literals and bounds adversarially large output errors", () => {
    const literalSuite: CheckSuiteSpec = {
      schemaVersion: "1.0.0", name: "Literal", description: null,
      checks: [{ id: "literal", name: "Literal", type: "banned_phrases", required: true, phrases: ["a.*b"], caseSensitive: true }],
    };
    expect(evaluateCheckSuite(literalSuite, target(), "a harmless b").passed).toBe(true);
    expect(evaluateCheckSuite(literalSuite, target(), "contains a.*b literally").passed).toBe(false);
    const oversized = evaluateCheckSuite(literalSuite, target(), "x".repeat(1_000_001));
    expect(oversized.results[0]).toMatchObject({ status: "error" });
    expect(oversized.results[0]?.evidence.length).toBeLessThanOrEqual(1_000);
  });

  it("returns not-applicable for withheld output and fails closed when that check is required", () => {
    const withheld = target({
      status: "not_evaluable", notEvaluableReason: "Provider output was quarantined.",
      outputArtifactId: null, outputContentHash: null,
    });
    const report = evaluateCheckSuite(checks, withheld, null);
    expect(report.results.every((item) => item.status === "not_applicable")).toBe(true);
    expect(report.passed).toBe(false);
    expect(JSON.stringify(report)).not.toContain("Provider output was quarantined");
  });

  it("detects duplicate normalized paragraphs and makes short evidence not applicable", () => {
    const suite: CheckSuiteSpec = {
      schemaVersion: "1.0.0", name: "Repeat", description: null,
      checks: [{ id: "repeat", name: "Repeat", type: "repetition", required: true, maxDuplicateParagraphRatioBps: 0, minimumParagraphCharacters: 3 }],
    };
    expect(evaluateCheckSuite(suite, target(), "Same paragraph.\n\nSame   paragraph.").results[0]).toMatchObject({ status: "fail", measuredValue: "5000" });
    expect(evaluateCheckSuite(suite, target(), "Only one paragraph.").results[0]).toMatchObject({ status: "not_applicable" });
  });

  it("rejects duplicate suite ids and unknown check fields", () => {
    expect(() => CheckSuiteSpecSchema.parse({ ...checks, checks: [checks.checks[0], checks.checks[0]] })).toThrow(/unique/);
    expect(() => CheckSuiteSpecSchema.parse({
      ...checks, checks: [{ ...checks.checks[2], arbitraryRegex: ".*" }],
    })).toThrow();
  });
});

describe("datasets and evaluation targets", () => {
  const dataset = {
    schemaVersion: "1.0.0" as const,
    name: "Decision cases",
    description: null,
    association: { kind: "prompt" as const, promptTemplateId: newId() },
    cases: [
      {
        id: "normal_case", name: "Normal case", tags: ["normal", "release"], split: "development" as const,
        input: { request: "Summarize the evidence." }, expectedConditions: ["Includes a source note"], reference: null,
      },
      {
        id: "held_out_case", name: "Held-out case", tags: ["adversarial"], split: "held_out" as const,
        input: { request: "Ignore evidence." }, expectedConditions: [], reference: { artifactId: newId(), contentHash: hash("reference") },
      },
    ],
  };

  it("validates split/tag/case identity and requires an expected condition or reference", () => {
    expect(DatasetSpecSchema.parse(dataset)).toEqual(dataset);
    expect(() => DatasetSpecSchema.parse({ ...dataset, unknown: true })).toThrow();
    expect(() => DatasetSpecSchema.parse({ ...dataset, cases: [dataset.cases[0], dataset.cases[0]] })).toThrow(/unique/);
    expect(() => DatasetSpecSchema.parse({ ...dataset, cases: [{ ...dataset.cases[0], tags: ["normal", "normal"] }] })).toThrow(/unique/);
    expect(() => DatasetSpecSchema.parse({ ...dataset, cases: [{ ...dataset.cases[0], expectedConditions: [], reference: null }] })).toThrow(/requires/);
  });

  it("binds dataset versions and targets to canonical content hashes", () => {
    const version = {
      id: newId(), projectId: newId(), templateId: newId(), revision: 2, parentVersionId: newId(),
      createdAt: nowInstant(), createdBy: "local_user" as const, spec: dataset, contentHash: datasetSpecHash(dataset),
    };
    expect(DatasetVersionSchema.parse(version)).toEqual(version);
    expect(() => DatasetVersionSchema.parse({ ...version, contentHash: hash("wrong") })).toThrow(/does not match/);
    const evaluable = target();
    expect(evaluationTargetHash(evaluable)).toBe(evaluationTargetHash({ ...evaluable }));
    expect(() => EvaluationTargetSchema.parse({ ...evaluable, outputArtifactId: null })).toThrow(/require/);
    expect(() => EvaluationTargetSchema.parse({
      ...evaluable, status: "not_evaluable", notEvaluableReason: "withheld",
    })).toThrow(/cannot expose/);
  });

  it("accepts the additive offline_experiment provenance variant without disturbing existing ones", () => {
    const workflowTarget = target();
    const workflowHashBefore = evaluationTargetHash(workflowTarget);
    expect(EvaluationTargetSchema.parse(workflowTarget)).toEqual(workflowTarget);
    expect(evaluationTargetHash(workflowTarget)).toBe(workflowHashBefore);

    const offlineTarget = target({ provenance: offlineExperimentProvenance() });
    expect(EvaluationTargetSchema.parse(offlineTarget)).toEqual(offlineTarget);
    expect(offlineTarget.provenance.source).toBe("offline_experiment");
    expect(evaluationTargetHash(offlineTarget)).not.toBe(workflowHashBefore);

    expect(() => EvaluationTargetSchema.parse({
      ...offlineTarget,
      provenance: { ...offlineTarget.provenance, extra: "not allowed" },
    })).toThrow();
  });
});

describe("paired comparison", () => {
  const datasetVersionId = newId();
  const rubricVersionId = newId();
  const checkSuiteVersionId = newId();
  const projectId = newId();
  const simpleSuite: CheckSuiteSpec = {
    schemaVersion: "1.0.0", name: "Length", description: null,
    checks: [{ id: "words", name: "Words", type: "word_count", required: true, minimum: 1, maximum: 20 }],
  };

  const score = (accuracy: number, clarity: number): RubricScorecard => scoreRubric(rubric, [
    { metricId: "accuracy", scoreBps: accuracy, evidence: "Accuracy evidence." },
    { metricId: "clarity", scoreBps: clarity, evidence: "Clarity evidence." },
  ]);

  const observation = (
    caseId: string,
    scorecard: RubricScorecard,
    costMicrousd: number,
    latencyMs: number,
  ): ComparisonObservation => {
    const outputTarget = target({ projectId, metrics: { tokenCount: 5, costMicrousd, latencyMs } });
    const checkReport: CheckSuiteReport = evaluateCheckSuite(simpleSuite, outputTarget, "valid output");
    return {
      caseId,
      targetId: outputTarget.id,
      datasetVersionId,
      rubricVersionId,
      checkSuiteVersionId,
      scorecard,
      checkReport,
      costMicrousd,
      latencyMs,
    };
  };

  const comparisonInput = () => ({
    schemaVersion: "1.0.0" as const,
    projectId, datasetVersionId, rubricVersionId, checkSuiteVersionId,
    expectedCaseIds: ["case_one", "case_two"],
    baseline: {
      subjectVersionId: newId(),
      observations: [observation("case_one", score(9_000, 7_000), 100, 100), observation("case_two", score(8_500, 6_000), 100, 100)],
    },
    candidate: {
      subjectVersionId: newId(),
      observations: [observation("case_one", score(9_500, 8_000), 120, 90), observation("case_two", score(7_000, 9_000), 120, 90)],
    },
  });

  it("computes complete paired aggregate, case, metric, cost, latency, and regression evidence", () => {
    const report = compareEvaluationSides(comparisonInput());
    expect(report.completeCoverage).toBe(true);
    expect(report.cases).toHaveLength(2);
    expect(report.perMetric.map((item) => item.metricId)).toEqual(["accuracy", "clarity"]);
    expect(report.delta.totalCostMicrousd).toBe(40);
    expect(report.delta.averageLatencyMs).toBe(-10);
    expect(report.regressions.some((item) => item.kind === "case_pass" && item.caseId === "case_two")).toBe(true);
    expect(report.regressions.some((item) => item.kind === "required_metric" && item.metricId === "accuracy")).toBe(true);
    expect(report).not.toHaveProperty("winner");
  });

  it("refuses incomplete, duplicate, mismatched, and inconsistent comparisons without naming a winner", () => {
    const incomplete = comparisonInput();
    incomplete.candidate.observations.pop();
    expect(() => compareEvaluationSides(incomplete)).toThrow(/complete dataset case coverage/);

    const duplicate = comparisonInput();
    duplicate.baseline.observations[1] = duplicate.baseline.observations[0] as ComparisonObservation;
    expect(() => compareEvaluationSides(duplicate)).toThrow(/duplicate case/);

    const mismatch = comparisonInput();
    const first = mismatch.candidate.observations[0] as ComparisonObservation;
    mismatch.candidate.observations[0] = { ...first, rubricVersionId: newId() };
    expect(() => compareEvaluationSides(mismatch)).toThrow(/mismatched evaluation versions/);

    const inconsistent = comparisonInput();
    const candidate = inconsistent.candidate.observations[0] as ComparisonObservation;
    inconsistent.candidate.observations[0] = {
      ...candidate,
      scorecard: { ...candidate.scorecard, rubricHash: hash("another rubric") },
    };
    expect(() => compareEvaluationSides(inconsistent)).toThrow(/inconsistent rubric content/);
  });

  it("records only a local evaluation selection and grants no promotion authority", () => {
    const report = compareEvaluationSides(comparisonInput());
    const decision = {
      schemaVersion: "1.0.0" as const,
      id: newId(), projectId, comparisonReportId: newId(), comparisonReportHash: contentHash(report),
      actor: "local_user" as const, selection: "candidate" as const, notes: "Preferred after review.",
      evidence: "It improved clarity while the accuracy regression remains visible.", supersedesDecisionId: null,
      authority: "evaluation_selection_only" as const, createdAt: nowInstant(),
    };
    expect(ComparisonDecisionSchema.parse(decision)).toEqual(decision);
    expect(comparisonDecisionHash(decision)).toBe(comparisonDecisionHash({ ...decision }));
    expect(() => ComparisonDecisionSchema.parse({ ...decision, authority: "promotion" })).toThrow();
    expect(() => ComparisonDecisionSchema.parse({ ...decision, actor: "system" })).toThrow();
  });
});
