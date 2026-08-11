import {
  ContentHashSchema,
  IdSchema,
  InstantSchema,
  JsonValueSchema,
  contentHash,
  type JsonValue,
} from "@pow/domain";
import { OutputContractSchema, validateOutput } from "@pow/prompt-engine";
import { z } from "zod";

export const SCORE_BPS_MAX = 10_000;
const MAX_SAFE_EVIDENCE = 1_000;
const MAX_EVALUATED_TEXT = 1_000_000;

export const EvaluationKeySchema = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/);
export type EvaluationKey = z.infer<typeof EvaluationKeySchema>;

const NullableBoundedTextSchema = z.string().trim().max(4_000).nullable();
const EvidenceSchema = z.string().trim().min(1).max(4_000);
const ScoreBpsSchema = z.number().int().min(0).max(SCORE_BPS_MAX);

export const RubricMetricSchema = z.object({
  id: EvaluationKeySchema,
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().min(1).max(1_000),
  weightBps: z.number().int().min(1).max(SCORE_BPS_MAX),
  thresholdBps: ScoreBpsSchema,
  requiredToPass: z.boolean(),
}).strict();
export type RubricMetric = z.infer<typeof RubricMetricSchema>;

export const RubricSpecSchema = z.object({
  schemaVersion: z.literal("1.0.0"),
  name: z.string().trim().min(1).max(200),
  description: z.string().trim().max(2_000).nullable(),
  passingScoreBps: ScoreBpsSchema,
  metrics: z.array(RubricMetricSchema).min(1).max(32),
}).strict().superRefine((spec, context) => {
  const ids = new Set<string>();
  let totalWeight = 0;
  spec.metrics.forEach((metric, index) => {
    if (ids.has(metric.id)) {
      context.addIssue({ code: "custom", path: ["metrics", index, "id"], message: "metric ids must be unique" });
    }
    ids.add(metric.id);
    totalWeight += metric.weightBps;
  });
  if (totalWeight !== SCORE_BPS_MAX) {
    context.addIssue({ code: "custom", path: ["metrics"], message: "metric weights must sum to 10000 basis points" });
  }
});
export type RubricSpec = z.infer<typeof RubricSpecSchema>;

export const rubricSpecHash = (input: unknown): string => contentHash(RubricSpecSchema.parse(input));

export const RubricVersionSchema = z.object({
  id: IdSchema,
  projectId: IdSchema,
  templateId: IdSchema,
  revision: z.number().int().positive(),
  parentVersionId: IdSchema.nullable(),
  createdAt: InstantSchema,
  createdBy: z.literal("local_user"),
  spec: RubricSpecSchema,
  contentHash: ContentHashSchema,
}).strict().superRefine((version, context) => {
  if (rubricSpecHash(version.spec) !== version.contentHash) {
    context.addIssue({ code: "custom", path: ["contentHash"], message: "rubric content hash does not match its specification" });
  }
});
export type RubricVersion = z.infer<typeof RubricVersionSchema>;

export const ManualMetricScoreSchema = z.object({
  metricId: EvaluationKeySchema,
  scoreBps: ScoreBpsSchema,
  evidence: EvidenceSchema,
}).strict();
export type ManualMetricScore = z.infer<typeof ManualMetricScoreSchema>;

export const RubricMetricResultSchema = z.object({
  metricId: EvaluationKeySchema,
  name: z.string().trim().min(1).max(120),
  scoreBps: ScoreBpsSchema,
  weightBps: z.number().int().min(1).max(SCORE_BPS_MAX),
  thresholdBps: ScoreBpsSchema,
  requiredToPass: z.boolean(),
  passed: z.boolean(),
  evidence: EvidenceSchema,
}).strict();
export type RubricMetricResult = z.infer<typeof RubricMetricResultSchema>;

export const RubricScorecardSchema = z.object({
  schemaVersion: z.literal("1.0.0"),
  rubricHash: ContentHashSchema,
  passingScoreBps: ScoreBpsSchema,
  aggregateScoreBps: ScoreBpsSchema,
  passed: z.boolean(),
  requiredFailureMetricIds: z.array(EvaluationKeySchema).max(32),
  metricResults: z.array(RubricMetricResultSchema).min(1).max(32),
}).strict().superRefine((scorecard, context) => {
  const ids = new Set<string>();
  let weight = 0;
  let numerator = 0;
  scorecard.metricResults.forEach((metric, index) => {
    if (ids.has(metric.metricId)) context.addIssue({ code: "custom", path: ["metricResults", index, "metricId"], message: "scorecard metric ids must be unique" });
    ids.add(metric.metricId);
    weight += metric.weightBps;
    numerator += metric.scoreBps * metric.weightBps;
    if (metric.passed !== (metric.scoreBps >= metric.thresholdBps)) context.addIssue({ code: "custom", path: ["metricResults", index, "passed"], message: "metric pass result does not match its threshold" });
  });
  if (weight !== SCORE_BPS_MAX) context.addIssue({ code: "custom", path: ["metricResults"], message: "scorecard weights must sum to 10000 basis points" });
  if (Math.round(numerator / SCORE_BPS_MAX) !== scorecard.aggregateScoreBps) context.addIssue({ code: "custom", path: ["aggregateScoreBps"], message: "aggregate score does not match metric scores" });
  const requiredFailures = scorecard.metricResults.filter((metric) => metric.requiredToPass && !metric.passed).map((metric) => metric.metricId);
  if (requiredFailures.join("\u0000") !== scorecard.requiredFailureMetricIds.join("\u0000")) context.addIssue({ code: "custom", path: ["requiredFailureMetricIds"], message: "required failures do not match metric results" });
  const expectedPassed = scorecard.aggregateScoreBps >= scorecard.passingScoreBps && requiredFailures.length === 0;
  if (scorecard.passed !== expectedPassed) context.addIssue({ code: "custom", path: ["passed"], message: "scorecard pass result does not match its thresholds" });
});
export type RubricScorecard = z.infer<typeof RubricScorecardSchema>;

export function scoreRubric(specInput: unknown, scoresInput: readonly unknown[]): RubricScorecard {
  const spec = RubricSpecSchema.parse(specInput);
  const scores = z.array(ManualMetricScoreSchema).min(1).max(32).parse(scoresInput);
  const byId = new Map<string, ManualMetricScore>();
  for (const score of scores) {
    if (byId.has(score.metricId)) throw new TypeError(`duplicate metric score: ${score.metricId}`);
    byId.set(score.metricId, score);
  }
  const known = new Set(spec.metrics.map((metric) => metric.id));
  for (const score of scores) if (!known.has(score.metricId)) throw new TypeError(`unknown metric score: ${score.metricId}`);
  if (scores.length !== spec.metrics.length) throw new TypeError("exactly one score is required for every rubric metric");

  let weightedNumerator = 0;
  const metricResults: RubricMetricResult[] = spec.metrics.map((metric) => {
    const score = byId.get(metric.id);
    if (!score) throw new TypeError(`missing metric score: ${metric.id}`);
    weightedNumerator += score.scoreBps * metric.weightBps;
    return {
      metricId: metric.id,
      name: metric.name,
      scoreBps: score.scoreBps,
      weightBps: metric.weightBps,
      thresholdBps: metric.thresholdBps,
      requiredToPass: metric.requiredToPass,
      passed: score.scoreBps >= metric.thresholdBps,
      evidence: score.evidence,
    };
  });
  const aggregateScoreBps = Math.round(weightedNumerator / SCORE_BPS_MAX);
  const requiredFailureMetricIds = metricResults
    .filter((metric) => metric.requiredToPass && !metric.passed)
    .map((metric) => metric.metricId);
  return RubricScorecardSchema.parse({
    schemaVersion: "1.0.0",
    rubricHash: rubricSpecHash(spec),
    passingScoreBps: spec.passingScoreBps,
    aggregateScoreBps,
    passed: aggregateScoreBps >= spec.passingScoreBps && requiredFailureMetricIds.length === 0,
    requiredFailureMetricIds,
    metricResults,
  });
}

export const ManualReviewSchema = z.object({
  schemaVersion: z.literal("1.0.0"),
  id: IdSchema,
  projectId: IdSchema,
  targetId: IdSchema,
  actor: z.literal("local_user"),
  rating: z.number().int().min(1).max(5),
  passed: z.boolean(),
  notes: NullableBoundedTextSchema,
  evidence: EvidenceSchema,
  supersedesReviewId: IdSchema.nullable().default(null),
  createdAt: InstantSchema,
}).strict();
export type ManualReview = z.infer<typeof ManualReviewSchema>;
export const manualReviewHash = (input: unknown): string => contentHash(ManualReviewSchema.parse(input));

const CheckBaseShape = {
  id: EvaluationKeySchema,
  name: z.string().trim().min(1).max(120),
  required: z.boolean(),
};

const CountBoundsShape = {
  minimum: z.number().int().nonnegative().max(MAX_EVALUATED_TEXT),
  maximum: z.number().int().nonnegative().max(MAX_EVALUATED_TEXT),
};

const OutputContractCheckSchema = z.object({
  ...CheckBaseShape,
  type: z.literal("output_contract"),
  contract: OutputContractSchema,
}).strict();
const RequiredSectionsCheckSchema = z.object({
  ...CheckBaseShape,
  type: z.literal("required_sections"),
  sections: z.array(z.string().trim().min(1).max(200)).min(1).max(64),
}).strict();
const WordCountCheckSchema = z.object({
  ...CheckBaseShape,
  type: z.literal("word_count"),
  ...CountBoundsShape,
}).strict().refine((check) => check.maximum >= check.minimum, { message: "maximum must not be less than minimum" });
const CharacterCountCheckSchema = z.object({
  ...CheckBaseShape,
  type: z.literal("character_count"),
  ...CountBoundsShape,
}).strict().refine((check) => check.maximum >= check.minimum, { message: "maximum must not be less than minimum" });
const PhraseListShape = {
  phrases: z.array(z.string().min(1).max(500)).min(1).max(64),
  caseSensitive: z.boolean(),
};
const RequiredPhrasesCheckSchema = z.object({
  ...CheckBaseShape,
  type: z.literal("required_phrases"),
  ...PhraseListShape,
}).strict();
const BannedPhrasesCheckSchema = z.object({
  ...CheckBaseShape,
  type: z.literal("banned_phrases"),
  ...PhraseListShape,
}).strict();
export const CitationMarkerStyleSchema = z.enum(["markdown_link", "bracket_number", "url", "source_label"]);
export type CitationMarkerStyle = z.infer<typeof CitationMarkerStyleSchema>;
const CitationMarkersCheckSchema = z.object({
  ...CheckBaseShape,
  type: z.literal("citation_markers"),
  styles: z.array(CitationMarkerStyleSchema).min(1).max(4),
  minimum: z.number().int().positive().max(10_000),
}).strict().superRefine((check, context) => {
  if (new Set(check.styles).size !== check.styles.length) {
    context.addIssue({ code: "custom", path: ["styles"], message: "citation marker styles must be unique" });
  }
});
const RepetitionCheckSchema = z.object({
  ...CheckBaseShape,
  type: z.literal("repetition"),
  maxDuplicateParagraphRatioBps: ScoreBpsSchema,
  minimumParagraphCharacters: z.number().int().min(1).max(10_000),
}).strict();
const CostLimitCheckSchema = z.object({
  ...CheckBaseShape,
  type: z.literal("cost_limit"),
  maximumMicrousd: z.number().int().nonnegative().max(1_000_000_000),
}).strict();
const LatencyLimitCheckSchema = z.object({
  ...CheckBaseShape,
  type: z.literal("latency_limit"),
  maximumMs: z.number().int().nonnegative().max(86_400_000),
}).strict();

export const DeterministicCheckSchema = z.discriminatedUnion("type", [
  OutputContractCheckSchema,
  RequiredSectionsCheckSchema,
  WordCountCheckSchema,
  CharacterCountCheckSchema,
  RequiredPhrasesCheckSchema,
  BannedPhrasesCheckSchema,
  CitationMarkersCheckSchema,
  RepetitionCheckSchema,
  CostLimitCheckSchema,
  LatencyLimitCheckSchema,
]);
export type DeterministicCheck = z.infer<typeof DeterministicCheckSchema>;

export const CheckSuiteSpecSchema = z.object({
  schemaVersion: z.literal("1.0.0"),
  name: z.string().trim().min(1).max(200),
  description: z.string().trim().max(2_000).nullable(),
  checks: z.array(DeterministicCheckSchema).min(1).max(64),
}).strict().superRefine((suite, context) => {
  const ids = new Set<string>();
  suite.checks.forEach((check, index) => {
    if (ids.has(check.id)) context.addIssue({ code: "custom", path: ["checks", index, "id"], message: "check ids must be unique" });
    ids.add(check.id);
  });
});
export type CheckSuiteSpec = z.infer<typeof CheckSuiteSpecSchema>;
export const checkSuiteSpecHash = (input: unknown): string => contentHash(CheckSuiteSpecSchema.parse(input));

export const CheckSuiteVersionSchema = z.object({
  id: IdSchema,
  projectId: IdSchema,
  templateId: IdSchema,
  revision: z.number().int().positive(),
  parentVersionId: IdSchema.nullable(),
  createdAt: InstantSchema,
  createdBy: z.literal("local_user"),
  spec: CheckSuiteSpecSchema,
  contentHash: ContentHashSchema,
}).strict().superRefine((version, context) => {
  if (checkSuiteSpecHash(version.spec) !== version.contentHash) {
    context.addIssue({ code: "custom", path: ["contentHash"], message: "check-suite content hash does not match its specification" });
  }
});
export type CheckSuiteVersion = z.infer<typeof CheckSuiteVersionSchema>;

export const EvaluationTargetMetricsSchema = z.object({
  tokenCount: z.number().int().nonnegative().max(10_000_000).nullable(),
  costMicrousd: z.number().int().nonnegative().max(1_000_000_000).nullable(),
  latencyMs: z.number().int().nonnegative().max(86_400_000).nullable(),
}).strict();
export type EvaluationTargetMetrics = z.infer<typeof EvaluationTargetMetricsSchema>;

const WorkflowRunProvenanceSchema = z.object({
  source: z.literal("workflow_run"),
  runId: IdSchema,
  workflowVersionId: IdSchema,
  promptVersionId: IdSchema.nullable(),
}).strict();
const ProviderDispatchProvenanceSchema = z.object({
  source: z.literal("provider_dispatch"),
  planId: IdSchema,
  runId: IdSchema.nullable(),
  promptVersionId: IdSchema,
  workflowVersionId: IdSchema.nullable(),
  provider: z.string().trim().min(1).max(64),
  model: z.string().trim().min(1).max(200),
  settingsHash: ContentHashSchema,
}).strict();
const OfflineExperimentProvenanceSchema = z.object({
  source: z.literal("offline_experiment"),
  experimentId: IdSchema,
  /** Proposals are content-addressed by their diff, not a storage-assigned id. */
  proposalDiffHash: ContentHashSchema,
  basePromptVersionId: IdSchema,
  candidateSpecHash: ContentHashSchema,
  engine: z.literal("deterministic_offline_mock"),
  signal: z.enum(["hard", "structural_only"]),
}).strict();
export const EvaluationTargetProvenanceSchema = z.discriminatedUnion("source", [
  WorkflowRunProvenanceSchema,
  ProviderDispatchProvenanceSchema,
  OfflineExperimentProvenanceSchema,
]);
export type EvaluationTargetProvenance = z.infer<typeof EvaluationTargetProvenanceSchema>;

export const EvaluationTargetSchema = z.object({
  schemaVersion: z.literal("1.0.0"),
  id: IdSchema,
  projectId: IdSchema,
  status: z.enum(["evaluable", "not_evaluable"]),
  notEvaluableReason: z.string().trim().min(1).max(500).nullable(),
  outputArtifactId: IdSchema.nullable(),
  outputContentHash: ContentHashSchema.nullable(),
  provenance: EvaluationTargetProvenanceSchema,
  metrics: EvaluationTargetMetricsSchema,
  createdAt: InstantSchema,
}).strict().superRefine((target, context) => {
  if (target.status === "evaluable") {
    if (target.notEvaluableReason !== null) context.addIssue({ code: "custom", path: ["notEvaluableReason"], message: "evaluable targets cannot have a not-evaluable reason" });
    if (target.outputArtifactId === null || target.outputContentHash === null) {
      context.addIssue({ code: "custom", path: ["outputArtifactId"], message: "evaluable targets require an exact output artifact and hash" });
    }
  } else {
    if (target.notEvaluableReason === null) context.addIssue({ code: "custom", path: ["notEvaluableReason"], message: "not-evaluable targets require a reason" });
    if (target.outputArtifactId !== null || target.outputContentHash !== null) {
      context.addIssue({ code: "custom", path: ["outputArtifactId"], message: "not-evaluable targets cannot expose output artifacts" });
    }
  }
});
export type EvaluationTarget = z.infer<typeof EvaluationTargetSchema>;
export const evaluationTargetHash = (input: unknown): string => contentHash(EvaluationTargetSchema.parse(input));

export const DeterministicCheckStatusSchema = z.enum(["pass", "fail", "not_applicable", "error"]);
export type DeterministicCheckStatus = z.infer<typeof DeterministicCheckStatusSchema>;
export const DeterministicCheckResultSchema = z.object({
  checkId: EvaluationKeySchema,
  checkType: z.string().trim().min(1).max(64),
  required: z.boolean(),
  status: DeterministicCheckStatusSchema,
  summary: z.string().trim().min(1).max(500),
  evidence: z.string().trim().min(1).max(MAX_SAFE_EVIDENCE),
  measuredValue: z.string().trim().max(500).nullable(),
  limitation: z.enum(["marker_presence_only"]).nullable(),
}).strict();
export type DeterministicCheckResult = z.infer<typeof DeterministicCheckResultSchema>;

export const CheckSuiteReportSchema = z.object({
  schemaVersion: z.literal("1.0.0"),
  suiteHash: ContentHashSchema,
  targetId: IdSchema,
  passed: z.boolean(),
  results: z.array(DeterministicCheckResultSchema).min(1).max(64),
}).strict().superRefine((report, context) => {
  const ids = new Set<string>();
  report.results.forEach((item, index) => {
    if (ids.has(item.checkId)) context.addIssue({ code: "custom", path: ["results", index, "checkId"], message: "check-result ids must be unique" });
    ids.add(item.checkId);
  });
  const expectedPassed = report.results.every((item) => item.status === "pass" || (item.status === "not_applicable" && !item.required));
  if (report.passed !== expectedPassed) context.addIssue({ code: "custom", path: ["passed"], message: "suite pass result does not match check results" });
});
export type CheckSuiteReport = z.infer<typeof CheckSuiteReportSchema>;

const bounded = (value: string): string => value.slice(0, MAX_SAFE_EVIDENCE);
const normalized = (value: string, caseSensitive = false): string => {
  const canonical = value.normalize("NFKC");
  return caseSensitive ? canonical : canonical.toLocaleLowerCase("en-US");
};
const textual = (output: unknown): string | null => typeof output === "string" ? output : null;
const result = (
  check: DeterministicCheck,
  status: DeterministicCheckStatus,
  summary: string,
  evidence: string,
  measuredValue: string | null = null,
  limitation: "marker_presence_only" | null = null,
): DeterministicCheckResult => DeterministicCheckResultSchema.parse({
  checkId: check.id,
  checkType: check.type,
  required: check.required,
  status,
  summary,
  evidence: bounded(evidence),
  measuredValue,
  limitation,
});

const unavailableResult = (check: DeterministicCheck, reason: string): DeterministicCheckResult =>
  result(check, "not_applicable", "Check was not applicable.", reason);

const headingKeys = (text: string): Set<string> => {
  const keys = new Set<string>();
  for (const line of text.split(/\r?\n/u)) {
    const match = /^#{1,6}\s+(.+?)\s*#*\s*$/u.exec(line.trim());
    if (match?.[1]) keys.add(normalized(match[1].trim()));
  }
  return keys;
};

const unicodeWords = (text: string): number => text.match(/[\p{L}\p{N}]+(?:['’_-][\p{L}\p{N}]+)*/gu)?.length ?? 0;
const unicodeCharacters = (text: string): number =>
  Array.from(new Intl.Segmenter("en", { granularity: "grapheme" }).segment(text)).length;

const markerPatterns: Record<CitationMarkerStyle, RegExp> = {
  markdown_link: /\[[^\]\r\n]{1,200}\]\([^\s)]+[^)\r\n]*\)/gu,
  bracket_number: /\[\d{1,4}\]/gu,
  url: /https?:\/\/[^\s<>()]+/gu,
  source_label: /\b(?:source|sources|citation|citations)\s*:/giu,
};

function countCitationMarkers(text: string, styles: readonly CitationMarkerStyle[]): number {
  const spans = new Set<string>();
  for (const style of styles) {
    const expression = new RegExp(markerPatterns[style].source, markerPatterns[style].flags);
    for (const match of text.matchAll(expression)) spans.add(`${match.index ?? 0}:${match[0].length}`);
  }
  return spans.size;
}

function evaluateOne(check: DeterministicCheck, target: EvaluationTarget, output: unknown): DeterministicCheckResult {
  if (target.status !== "evaluable") return unavailableResult(check, "The target has no releasable output.");
  const text = textual(output);
  if (text !== null && text.length > MAX_EVALUATED_TEXT) return result(check, "error", "Output exceeded the evaluation size limit.", "No output content was retained in the result.");

  switch (check.type) {
    case "output_contract": {
      const validation = validateOutput(check.contract, output);
      if (validation.success) return result(check, "pass", "Output contract passed.", "The exact configured output contract accepted the output.");
      const codes = validation.issues.slice(0, 20).map((issue) => `${issue.path || "/"}:${issue.code}`).join(", ");
      return result(check, "fail", "Output contract failed.", `Validation issue locations and codes: ${codes || "unknown"}.`);
    }
    case "required_sections": {
      if (text === null) return unavailableResult(check, "A text or Markdown output is required.");
      const headings = headingKeys(text);
      const missing = check.sections.filter((section) => !headings.has(normalized(section)));
      return missing.length === 0
        ? result(check, "pass", "All required sections are present.", `${check.sections.length} configured Markdown headings were found.`, String(check.sections.length))
        : result(check, "fail", "Required sections are missing.", `Missing configured headings: ${missing.join(", ")}.`, String(check.sections.length - missing.length));
    }
    case "word_count": {
      if (text === null) return unavailableResult(check, "A text output is required.");
      const count = unicodeWords(text);
      const pass = count >= check.minimum && count <= check.maximum;
      return result(check, pass ? "pass" : "fail", pass ? "Word count is within bounds." : "Word count is outside bounds.", `Measured ${count}; required ${check.minimum}..${check.maximum}.`, String(count));
    }
    case "character_count": {
      if (text === null) return unavailableResult(check, "A text output is required.");
      const count = unicodeCharacters(text);
      const pass = count >= check.minimum && count <= check.maximum;
      return result(check, pass ? "pass" : "fail", pass ? "Character count is within bounds." : "Character count is outside bounds.", `Measured ${count} Unicode grapheme clusters; required ${check.minimum}..${check.maximum}.`, String(count));
    }
    case "required_phrases": {
      if (text === null) return unavailableResult(check, "A text output is required.");
      const haystack = normalized(text, check.caseSensitive);
      const missing = check.phrases.filter((phrase) => !haystack.includes(normalized(phrase, check.caseSensitive)));
      return missing.length === 0
        ? result(check, "pass", "All required literal phrases are present.", `${check.phrases.length} configured phrases were found.`, String(check.phrases.length))
        : result(check, "fail", "Required literal phrases are missing.", `Missing configured phrases: ${missing.join(", ")}.`, String(check.phrases.length - missing.length));
    }
    case "banned_phrases": {
      if (text === null) return unavailableResult(check, "A text output is required.");
      const haystack = normalized(text, check.caseSensitive);
      const found = check.phrases.filter((phrase) => haystack.includes(normalized(phrase, check.caseSensitive)));
      return found.length === 0
        ? result(check, "pass", "No banned literal phrases were found.", `${check.phrases.length} configured phrases were checked.`, "0")
        : result(check, "fail", "Banned literal phrases were found.", `Matched configured phrases: ${found.join(", ")}.`, String(found.length));
    }
    case "citation_markers": {
      if (text === null) return unavailableResult(check, "A text output is required.");
      const count = countCitationMarkers(text, check.styles);
      const pass = count >= check.minimum;
      return result(check, pass ? "pass" : "fail", pass ? "Citation-marker count passed." : "Citation-marker count failed.", `Found ${count} syntactic markers; required at least ${check.minimum}. This does not verify source validity.`, String(count), "marker_presence_only");
    }
    case "repetition": {
      if (text === null) return unavailableResult(check, "A text output is required.");
      const paragraphs = text.split(/\r?\n\s*\r?\n/u)
        .map((paragraph) => normalized(paragraph).replace(/\s+/gu, " ").trim())
        .filter((paragraph) => unicodeCharacters(paragraph) >= check.minimumParagraphCharacters);
      if (paragraphs.length < 2) return unavailableResult(check, "At least two eligible paragraphs are required.");
      const duplicateCount = paragraphs.length - new Set(paragraphs).size;
      const ratioBps = Math.round((duplicateCount * SCORE_BPS_MAX) / paragraphs.length);
      const pass = ratioBps <= check.maxDuplicateParagraphRatioBps;
      return result(check, pass ? "pass" : "fail", pass ? "Duplicate-paragraph ratio passed." : "Duplicate-paragraph ratio failed.", `Measured ${ratioBps} basis points across ${paragraphs.length} eligible paragraphs; maximum ${check.maxDuplicateParagraphRatioBps}.`, String(ratioBps));
    }
    case "cost_limit": {
      const cost = target.metrics.costMicrousd;
      if (cost === null) return unavailableResult(check, "Cost metadata is unavailable.");
      const pass = cost <= check.maximumMicrousd;
      return result(check, pass ? "pass" : "fail", pass ? "Cost is within the configured limit." : "Cost exceeds the configured limit.", `Measured ${cost} micro-USD; maximum ${check.maximumMicrousd}.`, String(cost));
    }
    case "latency_limit": {
      const latency = target.metrics.latencyMs;
      if (latency === null) return unavailableResult(check, "Latency metadata is unavailable.");
      const pass = latency <= check.maximumMs;
      return result(check, pass ? "pass" : "fail", pass ? "Latency is within the configured limit." : "Latency exceeds the configured limit.", `Measured ${latency} ms; maximum ${check.maximumMs}.`, String(latency));
    }
  }
}

export function evaluateCheckSuite(suiteInput: unknown, targetInput: unknown, output: unknown): CheckSuiteReport {
  const suite = CheckSuiteSpecSchema.parse(suiteInput);
  const target = EvaluationTargetSchema.parse(targetInput);
  const results = suite.checks.map((check) => {
    try {
      return evaluateOne(check, target, output);
    } catch {
      return result(check, "error", "Check could not be completed safely.", "The evaluator returned a bounded internal error without output content.");
    }
  });
  const passed = results.every((item) => item.status === "pass" || (item.status === "not_applicable" && !item.required));
  return CheckSuiteReportSchema.parse({ schemaVersion: "1.0.0", suiteHash: checkSuiteSpecHash(suite), targetId: target.id, passed, results });
}

export const DatasetAssociationSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("prompt"), promptTemplateId: IdSchema }).strict(),
  z.object({ kind: z.literal("workflow"), workflowTemplateId: IdSchema }).strict(),
]);
export type DatasetAssociation = z.infer<typeof DatasetAssociationSchema>;

const DatasetReferenceSchema = z.object({
  artifactId: IdSchema,
  contentHash: ContentHashSchema,
}).strict();

export const EvaluationDatasetCaseSchema = z.object({
  id: EvaluationKeySchema,
  name: z.string().trim().min(1).max(200),
  tags: z.array(z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/)).max(32),
  split: z.enum(["development", "validation", "held_out"]),
  input: JsonValueSchema,
  expectedConditions: z.array(z.string().trim().min(1).max(1_000)).max(32),
  reference: DatasetReferenceSchema.nullable(),
}).strict().superRefine((testCase, context) => {
  if (new Set(testCase.tags).size !== testCase.tags.length) context.addIssue({ code: "custom", path: ["tags"], message: "case tags must be unique" });
  if (new Set(testCase.expectedConditions).size !== testCase.expectedConditions.length) context.addIssue({ code: "custom", path: ["expectedConditions"], message: "expected conditions must be unique" });
  if (testCase.expectedConditions.length === 0 && testCase.reference === null) {
    context.addIssue({ code: "custom", path: ["expectedConditions"], message: "a case requires expected conditions or a reference artifact" });
  }
});
export type EvaluationDatasetCase = z.infer<typeof EvaluationDatasetCaseSchema>;

export const DatasetSpecSchema = z.object({
  schemaVersion: z.literal("1.0.0"),
  name: z.string().trim().min(1).max(200),
  description: z.string().trim().max(2_000).nullable(),
  association: DatasetAssociationSchema,
  cases: z.array(EvaluationDatasetCaseSchema).min(1).max(1_000),
}).strict().superRefine((dataset, context) => {
  const ids = new Set<string>();
  dataset.cases.forEach((testCase, index) => {
    if (ids.has(testCase.id)) context.addIssue({ code: "custom", path: ["cases", index, "id"], message: "dataset case ids must be unique" });
    ids.add(testCase.id);
  });
});
export type DatasetSpec = z.infer<typeof DatasetSpecSchema>;
export const datasetSpecHash = (input: unknown): string => contentHash(DatasetSpecSchema.parse(input));

export const DatasetVersionSchema = z.object({
  id: IdSchema,
  projectId: IdSchema,
  templateId: IdSchema,
  revision: z.number().int().positive(),
  parentVersionId: IdSchema.nullable(),
  createdAt: InstantSchema,
  createdBy: z.literal("local_user"),
  spec: DatasetSpecSchema,
  contentHash: ContentHashSchema,
}).strict().superRefine((version, context) => {
  if (datasetSpecHash(version.spec) !== version.contentHash) {
    context.addIssue({ code: "custom", path: ["contentHash"], message: "dataset content hash does not match its specification" });
  }
});
export type DatasetVersion = z.infer<typeof DatasetVersionSchema>;

export const ComparisonObservationSchema = z.object({
  caseId: EvaluationKeySchema,
  targetId: IdSchema,
  datasetVersionId: IdSchema,
  rubricVersionId: IdSchema,
  checkSuiteVersionId: IdSchema,
  scorecard: RubricScorecardSchema,
  checkReport: CheckSuiteReportSchema,
  costMicrousd: z.number().int().nonnegative().max(1_000_000_000),
  latencyMs: z.number().int().nonnegative().max(86_400_000),
}).strict().superRefine((observation, context) => {
  if (observation.checkReport.targetId !== observation.targetId) {
    context.addIssue({ code: "custom", path: ["checkReport", "targetId"], message: "check report belongs to a different target" });
  }
});
export type ComparisonObservation = z.infer<typeof ComparisonObservationSchema>;

export const ComparisonSideSchema = z.object({
  subjectVersionId: IdSchema,
  observations: z.array(ComparisonObservationSchema).min(1).max(1_000),
}).strict();
export type ComparisonSide = z.infer<typeof ComparisonSideSchema>;

export const ComparisonInputSchema = z.object({
  schemaVersion: z.literal("1.0.0"),
  projectId: IdSchema,
  datasetVersionId: IdSchema,
  rubricVersionId: IdSchema,
  checkSuiteVersionId: IdSchema,
  expectedCaseIds: z.array(EvaluationKeySchema).min(1).max(1_000),
  baseline: ComparisonSideSchema,
  candidate: ComparisonSideSchema,
}).strict().superRefine((input, context) => {
  if (input.baseline.subjectVersionId === input.candidate.subjectVersionId) {
    context.addIssue({ code: "custom", path: ["candidate", "subjectVersionId"], message: "baseline and candidate versions must differ" });
  }
  if (new Set(input.expectedCaseIds).size !== input.expectedCaseIds.length) {
    context.addIssue({ code: "custom", path: ["expectedCaseIds"], message: "expected case ids must be unique" });
  }
});
export type ComparisonInput = z.infer<typeof ComparisonInputSchema>;

const SideAggregateSchema = z.object({
  caseCount: z.number().int().positive(),
  averageScoreBps: ScoreBpsSchema,
  passRateBps: ScoreBpsSchema,
  totalCostMicrousd: z.number().int().nonnegative(),
  averageLatencyMs: z.number().int().nonnegative(),
}).strict();
export type ComparisonSideAggregate = z.infer<typeof SideAggregateSchema>;

const AggregateDeltaSchema = z.object({
  averageScoreBps: z.number().int(),
  passRateBps: z.number().int(),
  totalCostMicrousd: z.number().int(),
  averageLatencyMs: z.number().int(),
}).strict();

const MetricDeltaSchema = z.object({
  metricId: EvaluationKeySchema,
  baselineAverageScoreBps: ScoreBpsSchema,
  candidateAverageScoreBps: ScoreBpsSchema,
  deltaBps: z.number().int(),
}).strict();

const CaseComparisonSchema = z.object({
  caseId: EvaluationKeySchema,
  baselineTargetId: IdSchema,
  candidateTargetId: IdSchema,
  baselineScoreBps: ScoreBpsSchema,
  candidateScoreBps: ScoreBpsSchema,
  scoreDeltaBps: z.number().int(),
  baselinePassed: z.boolean(),
  candidatePassed: z.boolean(),
  baselineCostMicrousd: z.number().int().nonnegative(),
  candidateCostMicrousd: z.number().int().nonnegative(),
  baselineLatencyMs: z.number().int().nonnegative(),
  candidateLatencyMs: z.number().int().nonnegative(),
}).strict();

const RegressionFlagSchema = z.object({
  kind: z.enum(["case_pass", "score", "required_metric", "deterministic_check", "cost", "latency"]),
  caseId: EvaluationKeySchema.nullable(),
  metricId: EvaluationKeySchema.nullable(),
  message: z.string().trim().min(1).max(500),
}).strict();
export type RegressionFlag = z.infer<typeof RegressionFlagSchema>;

export const ComparisonReportSchema = z.object({
  schemaVersion: z.literal("1.0.0"),
  inputHash: ContentHashSchema,
  projectId: IdSchema,
  datasetVersionId: IdSchema,
  rubricVersionId: IdSchema,
  checkSuiteVersionId: IdSchema,
  baselineSubjectVersionId: IdSchema,
  candidateSubjectVersionId: IdSchema,
  completeCoverage: z.literal(true),
  baseline: SideAggregateSchema,
  candidate: SideAggregateSchema,
  delta: AggregateDeltaSchema,
  perMetric: z.array(MetricDeltaSchema).min(1).max(32),
  cases: z.array(CaseComparisonSchema).min(1).max(1_000),
  regressions: z.array(RegressionFlagSchema).max(10_000),
}).strict();
export type ComparisonReport = z.infer<typeof ComparisonReportSchema>;

export const comparisonInputHash = (input: unknown): string => contentHash(ComparisonInputSchema.parse(input));
export const comparisonReportHash = (input: unknown): string => contentHash(ComparisonReportSchema.parse(input));

/** Records a human comparison preference only. It grants no prompt/workflow promotion authority. */
export const ComparisonDecisionSchema = z.object({
  schemaVersion: z.literal("1.0.0"),
  id: IdSchema,
  projectId: IdSchema,
  comparisonReportId: IdSchema,
  comparisonReportHash: ContentHashSchema,
  actor: z.literal("local_user"),
  selection: z.enum(["baseline", "candidate", "tie", "neither"]),
  notes: NullableBoundedTextSchema,
  evidence: EvidenceSchema,
  supersedesDecisionId: IdSchema.nullable().default(null),
  authority: z.literal("evaluation_selection_only"),
  createdAt: InstantSchema,
}).strict();
export type ComparisonDecision = z.infer<typeof ComparisonDecisionSchema>;
export const comparisonDecisionHash = (input: unknown): string => contentHash(ComparisonDecisionSchema.parse(input));

function mapObservations(sideName: string, side: ComparisonSide, expected: ReadonlySet<string>, input: ComparisonInput): Map<string, ComparisonObservation> {
  const map = new Map<string, ComparisonObservation>();
  for (const observation of side.observations) {
    if (map.has(observation.caseId)) throw new TypeError(`${sideName} contains duplicate case: ${observation.caseId}`);
    if (!expected.has(observation.caseId)) throw new TypeError(`${sideName} contains an unexpected case: ${observation.caseId}`);
    if (observation.datasetVersionId !== input.datasetVersionId || observation.rubricVersionId !== input.rubricVersionId || observation.checkSuiteVersionId !== input.checkSuiteVersionId) {
      throw new TypeError(`${sideName} observation uses mismatched evaluation versions`);
    }
    map.set(observation.caseId, observation);
  }
  if (map.size !== expected.size) throw new TypeError(`${sideName} does not have complete dataset case coverage`);
  return map;
}

const observationPassed = (observation: ComparisonObservation): boolean => observation.scorecard.passed && observation.checkReport.passed;

function aggregate(observations: readonly ComparisonObservation[]): ComparisonSideAggregate {
  const count = observations.length;
  const score = observations.reduce((total, item) => total + item.scorecard.aggregateScoreBps, 0);
  const passed = observations.filter(observationPassed).length;
  const cost = observations.reduce((total, item) => total + item.costMicrousd, 0);
  const latency = observations.reduce((total, item) => total + item.latencyMs, 0);
  if (!Number.isSafeInteger(cost) || !Number.isSafeInteger(latency)) throw new TypeError("comparison totals exceed safe integer limits");
  return SideAggregateSchema.parse({
    caseCount: count,
    averageScoreBps: Math.round(score / count),
    passRateBps: Math.round((passed * SCORE_BPS_MAX) / count),
    totalCostMicrousd: cost,
    averageLatencyMs: Math.round(latency / count),
  });
}

export function compareEvaluationSides(inputValue: unknown): ComparisonReport {
  const input = ComparisonInputSchema.parse(inputValue);
  const expected = new Set(input.expectedCaseIds);
  const baselineMap = mapObservations("baseline", input.baseline, expected, input);
  const candidateMap = mapObservations("candidate", input.candidate, expected, input);
  const orderedCases = [...input.expectedCaseIds];
  const baselineObservations = orderedCases.map((id) => baselineMap.get(id) as ComparisonObservation);
  const candidateObservations = orderedCases.map((id) => candidateMap.get(id) as ComparisonObservation);

  const firstBaselineMetrics = baselineObservations[0]?.scorecard.metricResults;
  if (!firstBaselineMetrics) throw new TypeError("comparison requires rubric metric results");
  const metricIds = firstBaselineMetrics.map((metric) => metric.metricId);
  const requiredByMetric = new Map(firstBaselineMetrics.map((metric) => [metric.metricId, metric.requiredToPass]));
  for (const observation of [...baselineObservations, ...candidateObservations]) {
    const ids = observation.scorecard.metricResults.map((metric) => metric.metricId);
    if (ids.length !== metricIds.length || ids.some((id, index) => id !== metricIds[index])) {
      throw new TypeError("comparison observations use inconsistent rubric metrics");
    }
    if (observation.scorecard.rubricHash !== baselineObservations[0]?.scorecard.rubricHash) {
      throw new TypeError("comparison observations use inconsistent rubric content");
    }
    if (observation.checkReport.suiteHash !== baselineObservations[0]?.checkReport.suiteHash) {
      throw new TypeError("comparison observations use inconsistent check-suite content");
    }
  }

  const baselineAggregate = aggregate(baselineObservations);
  const candidateAggregate = aggregate(candidateObservations);
  const regressions: RegressionFlag[] = [];
  const cases = orderedCases.map((caseId, index) => {
    const baseline = baselineObservations[index] as ComparisonObservation;
    const candidate = candidateObservations[index] as ComparisonObservation;
    const baselinePassed = observationPassed(baseline);
    const candidatePassed = observationPassed(candidate);
    if (baselinePassed && !candidatePassed) regressions.push({ kind: "case_pass", caseId, metricId: null, message: "Candidate changed a passing case to failing." });
    if (candidate.scorecard.aggregateScoreBps < baseline.scorecard.aggregateScoreBps) regressions.push({ kind: "score", caseId, metricId: null, message: "Candidate rubric score is lower for this case." });
    for (let metricIndex = 0; metricIndex < baseline.scorecard.metricResults.length; metricIndex += 1) {
      const left = baseline.scorecard.metricResults[metricIndex];
      const right = candidate.scorecard.metricResults[metricIndex];
      if (left?.requiredToPass && left.passed && right && !right.passed) regressions.push({ kind: "required_metric", caseId, metricId: left.metricId, message: "Candidate regressed a required rubric metric." });
    }
    const candidateChecks = new Map(candidate.checkReport.results.map((item) => [item.checkId, item]));
    for (const left of baseline.checkReport.results) {
      const right = candidateChecks.get(left.checkId);
      if (!right) throw new TypeError("comparison observations use inconsistent deterministic checks");
      if (left.status === "pass" && right.status !== "pass") regressions.push({ kind: "deterministic_check", caseId, metricId: null, message: `Candidate regressed deterministic check ${left.checkId}.` });
    }
    return {
      caseId,
      baselineTargetId: baseline.targetId,
      candidateTargetId: candidate.targetId,
      baselineScoreBps: baseline.scorecard.aggregateScoreBps,
      candidateScoreBps: candidate.scorecard.aggregateScoreBps,
      scoreDeltaBps: candidate.scorecard.aggregateScoreBps - baseline.scorecard.aggregateScoreBps,
      baselinePassed,
      candidatePassed,
      baselineCostMicrousd: baseline.costMicrousd,
      candidateCostMicrousd: candidate.costMicrousd,
      baselineLatencyMs: baseline.latencyMs,
      candidateLatencyMs: candidate.latencyMs,
    };
  });

  const perMetric = metricIds.map((metricId, index) => {
    const baselineAverageScoreBps = Math.round(baselineObservations.reduce((sum, observation) => sum + (observation.scorecard.metricResults[index]?.scoreBps ?? 0), 0) / baselineObservations.length);
    const candidateAverageScoreBps = Math.round(candidateObservations.reduce((sum, observation) => sum + (observation.scorecard.metricResults[index]?.scoreBps ?? 0), 0) / candidateObservations.length);
    if (requiredByMetric.get(metricId) && candidateAverageScoreBps < baselineAverageScoreBps) {
      regressions.push({ kind: "required_metric", caseId: null, metricId, message: "Candidate average decreased on a required rubric metric." });
    }
    return { metricId, baselineAverageScoreBps, candidateAverageScoreBps, deltaBps: candidateAverageScoreBps - baselineAverageScoreBps };
  });
  if (candidateAggregate.totalCostMicrousd > baselineAggregate.totalCostMicrousd) regressions.push({ kind: "cost", caseId: null, metricId: null, message: "Candidate total cost is higher than baseline." });
  if (candidateAggregate.averageLatencyMs > baselineAggregate.averageLatencyMs) regressions.push({ kind: "latency", caseId: null, metricId: null, message: "Candidate average latency is higher than baseline." });

  return ComparisonReportSchema.parse({
    schemaVersion: "1.0.0",
    inputHash: comparisonInputHash(input),
    projectId: input.projectId,
    datasetVersionId: input.datasetVersionId,
    rubricVersionId: input.rubricVersionId,
    checkSuiteVersionId: input.checkSuiteVersionId,
    baselineSubjectVersionId: input.baseline.subjectVersionId,
    candidateSubjectVersionId: input.candidate.subjectVersionId,
    completeCoverage: true,
    baseline: baselineAggregate,
    candidate: candidateAggregate,
    delta: {
      averageScoreBps: candidateAggregate.averageScoreBps - baselineAggregate.averageScoreBps,
      passRateBps: candidateAggregate.passRateBps - baselineAggregate.passRateBps,
      totalCostMicrousd: candidateAggregate.totalCostMicrousd - baselineAggregate.totalCostMicrousd,
      averageLatencyMs: candidateAggregate.averageLatencyMs - baselineAggregate.averageLatencyMs,
    },
    perMetric,
    cases,
    regressions,
  });
}

export type EvaluationJsonValue = JsonValue;
