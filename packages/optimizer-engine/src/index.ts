import { canonicalJson, contentHash, ContentHashSchema, IdSchema, JsonValueSchema, type JsonValue } from "@pow/domain";
import {
  compilePrompt,
  parsePromptSpec,
  promptSpecHash,
  PromptSpecSchema,
  runDeterministicMock,
  type PromptModule,
  type PromptModuleKind,
  type PromptSpec,
  type VariableInputs,
} from "@pow/prompt-engine";
import { calculateCostMicrousd, estimateInputTokens, ModelProfileSchema, type ModelProfile } from "@pow/providers";
import { z } from "zod";

/**
 * M6 implements exactly one optimizer mode. This is a literal, not an enum, so no other mode
 * is representable in this milestone — automatic promotion has no code path to opt into.
 */
export const OptimizerModeSchema = z.literal("PROPOSE_ONLY");
export type OptimizerMode = z.infer<typeof OptimizerModeSchema>;

// A bare `extends Error {}` leaves `.name` at the inherited "Error" — every API route's
// error-to-HTTP-status mapping keys off `.name`, so an unset name silently misroutes every one of
// these to a generic 500 instead of its intended status (found live during M7 smoke testing: a
// genuine PromotionBlockedError was reaching the client as an opaque 500). Every custom error class
// in this file sets its own name explicitly, matching the pattern @pow/application and
// @pow/storage-sqlite already use correctly elsewhere.
export class ProtectedPathViolationError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "ProtectedPathViolationError";
  }
}
export class UnsafeMonotoneChangeError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "UnsafeMonotoneChangeError";
  }
}

export type PathTier = "protected" | "monotone" | "mutable";

// Whole-subtree rules: any leaf under these prefixes is protected regardless of what fields
// PromptSpecSchema adds to them later. This is what keeps classification forward-compatible
// rather than a hand-maintained list that silently falls behind the schema.
const PROTECTED_PREFIXES = ["contextPolicy.", "evidenceRules.", "failurePolicy.", "toolPolicy.", "outputContract."] as const;
const PROTECTED_EXACT = new Set<string>(["schemaVersion", "name"]);
const PROTECTED_MODEL_CONFIG_EXACT = new Set<string>(["modelConfig.capabilityTier", "modelConfig.costTier"]);
const PROTECTED_VARIABLE_FIELDS = new Set<string>(["scope", "type", "required", "name"]);
const AUTHORITY_TEXT_PATH = "modules[kind=authority].text";

const MONOTONE_EXACT = new Set<string>(["modelConfig.maxOutputTokens", "modelConfig.reasoningEffort"]);

const MUTABLE_EXACT = new Set<string>([
  "purpose",
  "task",
  "modelConfig.temperatureBps",
  "modules[kind=objective].text",
  "modules[kind=constraints].items",
  "modules[kind=procedure].steps",
  "modules[kind=examples].examples",
  "modules[kind=quality].checks",
]);
const MUTABLE_VARIABLE_FIELDS = new Set<string>(["description", "defaultValue"]);

const VARIABLE_FIELD_PATTERN = /^variables\[name=[^[\]]+]\.([a-zA-Z0-9_]+)(?:\.|$)/;
const MODULE_FIELD_PATTERN = /^modules\[kind=[^[\]]+]\.([a-zA-Z0-9_]+)(?:\.|$)/;

/**
 * Classifies a single leaf path in canonical PromptSpec shape. Returns null when no rule
 * matches — callers must treat null as "unclassified" and fail closed, never as "mutable".
 */
export function classifyPath(path: string): PathTier | null {
  if (PROTECTED_PREFIXES.some((prefix) => path.startsWith(prefix))) return "protected";
  if (PROTECTED_EXACT.has(path)) return "protected";
  if (PROTECTED_MODEL_CONFIG_EXACT.has(path)) return "protected";
  if (path === AUTHORITY_TEXT_PATH) return "protected";

  const variableMatch = VARIABLE_FIELD_PATTERN.exec(path);
  if (variableMatch) {
    const field = variableMatch[1];
    if (field === undefined) return null;
    if (PROTECTED_VARIABLE_FIELDS.has(field)) return "protected";
    if (MUTABLE_VARIABLE_FIELDS.has(field)) return "mutable";
    return null;
  }

  if (MONOTONE_EXACT.has(path)) return "monotone";
  if (MUTABLE_EXACT.has(path)) return "mutable";

  const moduleMatch = MODULE_FIELD_PATTERN.exec(path);
  if (moduleMatch && moduleMatch[1] === "kind") return "protected";

  return null;
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Walks a parsed PromptSpec into a flat leaf-path -> value map. Generic over object/array shape
 * (except the two known keyed collections) so a field added to PromptSpecSchema later still
 * surfaces as a leaf here — and therefore still gets checked by classifyPath's default-deny.
 */
export function leafMap(spec: PromptSpec): Map<string, unknown> {
  const out = new Map<string, unknown>();
  const walk = (value: unknown, path: string): void => {
    if (path === "variables" && Array.isArray(value)) {
      for (const item of value as Record<string, unknown>[]) {
        const name = typeof item.name === "string" ? item.name : "?";
        for (const key of Object.keys(item).sort()) walk(item[key], `variables[name=${name}].${key}`);
      }
      return;
    }
    if (path === "modules" && Array.isArray(value)) {
      for (const item of value as Record<string, unknown>[]) {
        const kind = typeof item.kind === "string" ? item.kind : "?";
        for (const key of Object.keys(item).sort()) walk(item[key], `modules[kind=${kind}].${key}`);
      }
      return;
    }
    if (isPlainObject(value)) {
      for (const key of Object.keys(value).sort()) walk(value[key], path === "" ? key : `${path}.${key}`);
      return;
    }
    out.set(path, value);
  };
  walk(spec, "");
  return out;
}

export const leafPaths = (spec: PromptSpec): string[] => [...leafMap(spec).keys()];

export interface PromptSpecChange {
  readonly path: string;
  readonly tier: "monotone" | "mutable";
  readonly before: unknown;
  readonly after: unknown;
  readonly weakening: boolean;
  /** True when this leaf only exists because it belongs to a newly added module (no prior value to compare against). */
  readonly added: boolean;
  /** True when this is a variable defaultValue change on an instruction-scoped variable — that default is
   *  interpolated into the approved instruction channel, so an edit here is effectively instruction-channel
   *  text even though its path lives under `variables`, not `modules`. Disclosure only; still mutable. */
  readonly instructionChannel: boolean;
}

export interface PromptSpecDiff {
  readonly changes: readonly PromptSpecChange[];
  readonly addedModuleKinds: readonly PromptModuleKind[];
}

const REASONING_RANK: Record<string, number> = { low: 0, medium: 1, high: 2 };

const isWeakening = (path: string, before: unknown, after: unknown): boolean => {
  if (path === "purpose") return true;
  if (path === "modelConfig.temperatureBps") return typeof before === "number" && typeof after === "number" && after > before;
  if (path === "modules[kind=constraints].items" || path === "modules[kind=quality].checks") {
    return Array.isArray(before) && Array.isArray(after) && after.length < before.length;
  }
  return false;
};

const equalJson = (a: unknown, b: unknown): boolean => canonicalJson(a as JsonValue) === canonicalJson(b as JsonValue);

const isInstructionChannelChange = (path: string, instructionScopedVariables: ReadonlySet<string>): boolean => {
  const match = VARIABLE_FIELD_PATTERN.exec(path);
  if (!match || match[1] !== "defaultValue") return false;
  const nameMatch = /^variables\[name=([^[\]]+)]\./.exec(path);
  const name = nameMatch?.[1];
  return name !== undefined && instructionScopedVariables.has(name);
};

/**
 * The single entry point for evaluating a proposed PromptSpec against a base one. Throws on any
 * protected-field delta or unsafe monotone direction; returns the classified, allowed changes
 * otherwise. Both `sealProposal` (proposals) and rollback validation must run every candidate
 * through this — there must be no other path that can silently pass a protected diff.
 *
 * Walks both directions: base-only-vs-proposed leaves (ordinary edits) AND proposed-only leaves
 * (content newly introduced by an added module). M6 v1 only classified the former — an added
 * module's entire content leaked through unclassified as bare `addedModuleKinds`, which meant a
 * hand-built proposal could smuggle arbitrary content into a "new" module without any per-field
 * check (M7 audit finding R9). Every leaf that exists in the proposed spec is now classified.
 */
export function classifyDiff(baseInput: unknown, proposedInput: unknown): PromptSpecDiff {
  const base = parsePromptSpec(baseInput);
  const proposed = parsePromptSpec(proposedInput);

  const baseModuleKinds = new Set(base.modules.map((module) => module.kind));
  const proposedModuleKinds = new Set(proposed.modules.map((module) => module.kind));
  for (const kind of baseModuleKinds) {
    if (!proposedModuleKinds.has(kind)) throw new ProtectedPathViolationError(`module removed: ${kind}`);
  }
  const addedModuleKinds = [...proposedModuleKinds].filter((kind) => !baseModuleKinds.has(kind)) as PromptModuleKind[];

  const baseVariableNames = new Set(base.variables.map((variable) => variable.name));
  const proposedVariableNames = new Set(proposed.variables.map((variable) => variable.name));
  const variableSetChanged = baseVariableNames.size !== proposedVariableNames.size
    || [...baseVariableNames].some((name) => !proposedVariableNames.has(name));
  if (variableSetChanged) throw new ProtectedPathViolationError("variable set changed (add, remove, or rename)");

  // Variable identity (including scope) is protected — see PROTECTED_VARIABLE_FIELDS — so base and
  // proposed agree on every variable's scope; either spec is a valid source for this lookup.
  const instructionScopedVariables = new Set(
    proposed.variables.filter((variable) => variable.scope === "instruction").map((variable) => variable.name),
  );

  const baseLeaves = leafMap(base);
  const proposedLeaves = leafMap(proposed);
  const changes: PromptSpecChange[] = [];

  const classifyMonotoneDirection = (path: string, before: unknown, after: unknown): void => {
    if (path === "modelConfig.maxOutputTokens") {
      if (!(typeof before === "number" && typeof after === "number" && after < before)) {
        throw new UnsafeMonotoneChangeError(`${path}: only a decrease is allowed`);
      }
    } else if (path === "modelConfig.reasoningEffort") {
      const beforeRank = REASONING_RANK[String(before)] ?? Number.POSITIVE_INFINITY;
      const afterRank = REASONING_RANK[String(after)] ?? Number.POSITIVE_INFINITY;
      if (!(afterRank < beforeRank)) throw new UnsafeMonotoneChangeError(`${path}: only a decrease is allowed`);
    } else {
      throw new UnsafeMonotoneChangeError(`unhandled monotone path: ${path}`);
    }
  };

  for (const path of baseLeaves.keys()) {
    if (!proposedLeaves.has(path)) continue; // only possible under an added module's own new content
    const before = baseLeaves.get(path);
    const after = proposedLeaves.get(path);
    if (equalJson(before, after)) continue;

    const tier = classifyPath(path);
    if (tier === null) throw new ProtectedPathViolationError(`unclassified path changed: ${path}`);
    if (tier === "protected") throw new ProtectedPathViolationError(path);

    if (tier === "monotone") {
      classifyMonotoneDirection(path, before, after);
      changes.push({ path, tier: "monotone", before, after, weakening: false, added: false, instructionChannel: false });
      continue;
    }

    changes.push({
      path, tier: "mutable", before, after, weakening: isWeakening(path, before, after),
      added: false, instructionChannel: isInstructionChannelChange(path, instructionScopedVariables),
    });
  }

  // A module-kind identity leaf (e.g. `modules[kind=quality].kind`) for a genuinely new module is
  // implied by addedModuleKinds already — it identifies the module, it does not "change" anything,
  // so it is intentionally not surfaced a second time as a diff entry.
  for (const path of proposedLeaves.keys()) {
    if (baseLeaves.has(path)) continue;
    const moduleKindMatch = MODULE_FIELD_PATTERN.exec(path);
    if (moduleKindMatch && moduleKindMatch[1] === "kind") continue;

    const after = proposedLeaves.get(path);
    const tier = classifyPath(path);
    if (tier === null) throw new ProtectedPathViolationError(`unclassified path added: ${path}`);
    if (tier === "protected") throw new ProtectedPathViolationError(`${path} (introduced by an added module)`);
    if (tier === "monotone") {
      // No baseline exists to validate a direction against — a brand-new leaf cannot safely claim
      // to be a "decrease". Not reachable via the M6 generator or the current module schema (no
      // monotone-tiered path lives outside modelConfig, which is never part of a module), but this
      // keeps the classifier fail-closed if that ever changes.
      throw new UnsafeMonotoneChangeError(`${path}: a newly introduced field cannot be validated as monotone`);
    }
    changes.push({ path, tier: "mutable", before: null, after, weakening: false, added: true, instructionChannel: false });
  }

  return { changes, addedModuleKinds };
}

// ---------------------------------------------------------------------------
// Proposals and sealing
// ---------------------------------------------------------------------------

export class EmptyProposalError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "EmptyProposalError";
  }
}

/** Deliberately duplicates evaluation-engine's key pattern rather than depending on that package. */
const MetricIdSchema = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/);

export const ProposalSourceSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("generator_rule"),
    ruleId: z.enum(["R1_banned_phrase", "R2_token_envelope", "R3_missing_required_section"]),
  }).strict(),
  z.object({
    kind: z.literal("operator_submitted"),
    authorityRef: z.string().trim().min(1).max(200),
  }).strict(),
]);
export type ProposalSource = z.infer<typeof ProposalSourceSchema>;

const ProposalChangeSchema = z.object({
  path: z.string().min(1).max(300),
  tier: z.enum(["monotone", "mutable"]),
  before: JsonValueSchema,
  after: JsonValueSchema,
  weakening: z.boolean(),
  added: z.boolean(),
  instructionChannel: z.boolean(),
}).strict();

const ProposalDiffSchema = z.object({
  changes: z.array(ProposalChangeSchema).max(64),
  addedModuleKinds: z.array(z.string()).max(6),
}).strict();

const ModelConfigChangeSchema = z.object({
  changed: z.boolean(),
  changes: z.array(z.object({
    path: z.string(),
    before: JsonValueSchema,
    after: JsonValueSchema,
  }).strict()).max(5),
}).strict();
export type ModelConfigChange = z.infer<typeof ModelConfigChangeSchema>;

/**
 * Pure, hash-identified content — no id or timestamp. Storage assigns identity at insert time,
 * mirroring how RubricSpec/DatasetSpec carry no id while their storage-facing *Version wrappers do.
 * That keeps sealProposal a deterministic function of its input, which determinism tests rely on.
 */
export const ProposalSchema = z.object({
  schemaVersion: z.literal("1.0.0"),
  basePromptVersionId: IdSchema,
  baseSpecHash: ContentHashSchema,
  proposedSpec: PromptSpecSchema,
  proposedSpecHash: ContentHashSchema,
  diff: ProposalDiffSchema,
  diffHash: ContentHashSchema,
  rationale: z.string().trim().min(1).max(2_000),
  hypothesis: z.string().trim().min(1).max(2_000),
  targetedMetricIds: z.array(MetricIdSchema).min(1).max(16),
  downside: z.string().trim().min(1).max(2_000),
  modelConfigChange: ModelConfigChangeSchema,
  estimatedCostMicrousd: z.number().int().nonnegative().max(1_000_000_000),
  pricingProfileSummary: z.object({ provider: z.string().min(1).max(64), model: z.string().min(1).max(200) }).strict(),
  source: ProposalSourceSchema,
  sealHash: ContentHashSchema,
}).strict();
export type Proposal = z.infer<typeof ProposalSchema>;

export const ProposalSetSchema = z.object({
  schemaVersion: z.literal("1.0.0"),
  basePromptVersionId: IdSchema,
  proposals: z.array(ProposalSchema).max(3),
}).strict().superRefine((set, context) => {
  const seenDiffHashes = new Set<string>();
  set.proposals.forEach((proposal, index) => {
    if (proposal.basePromptVersionId !== set.basePromptVersionId) {
      context.addIssue({ code: "custom", path: ["proposals", index, "basePromptVersionId"], message: "proposal base version does not match the set" });
    }
    if (seenDiffHashes.has(proposal.diffHash)) {
      context.addIssue({ code: "custom", path: ["proposals", index, "diffHash"], message: "duplicate proposal diff within a set" });
    }
    seenDiffHashes.add(proposal.diffHash);
  });
});
export type ProposalSet = z.infer<typeof ProposalSetSchema>;

const MODULE_TEXT_FIELDS: Record<PromptModuleKind, (module: PromptModule) => readonly string[]> = {
  authority: (m) => (m.kind === "authority" ? [m.text] : []),
  objective: (m) => (m.kind === "objective" ? [m.text] : []),
  constraints: (m) => (m.kind === "constraints" ? m.items : []),
  procedure: (m) => (m.kind === "procedure" ? m.steps : []),
  examples: (m) => (m.kind === "examples" ? m.examples.flatMap((example) => [example.input, example.output]) : []),
  quality: (m) => (m.kind === "quality" ? m.checks : []),
};

const instructionBearingText = (spec: PromptSpec): string => [
  spec.task,
  ...spec.modules.flatMap((module) => MODULE_TEXT_FIELDS[module.kind](module)),
].join("\n");

/** A conservative preflight estimate, not a promise of actual provider billing. */
export const estimateProposalCost = (spec: PromptSpec, pricingProfile: ModelProfile): number =>
  calculateCostMicrousd(pricingProfile, estimateInputTokens(instructionBearingText(spec)), spec.modelConfig.maxOutputTokens);

const summarizeModelConfigChange = (diff: PromptSpecDiff): ModelConfigChange => {
  const changes = diff.changes
    .filter((change) => change.path.startsWith("modelConfig."))
    .map((change) => ({ path: change.path, before: change.before as JsonValue, after: change.after as JsonValue }));
  return { changed: changes.length > 0, changes };
};

export interface SealProposalInput {
  readonly basePromptVersionId: string;
  readonly baseSpec: unknown;
  readonly proposedSpec: unknown;
  readonly rationale: string;
  readonly hypothesis: string;
  readonly targetedMetricIds: readonly string[];
  readonly downside: string;
  readonly pricingProfile: ModelProfile;
  readonly source: ProposalSource;
}

/**
 * The only constructor for a persistable Proposal. Both the deterministic generator and operator
 * submission route through this: parse -> classify diff (throws on protected/unsafe) -> price ->
 * seal. Storage re-verifies sealHash on insert, so a hand-built object cannot be persisted.
 */
export function sealProposal(input: SealProposalInput): Proposal {
  const base = parsePromptSpec(input.baseSpec);
  const proposed = parsePromptSpec(input.proposedSpec);
  const diff = classifyDiff(base, proposed);
  if (diff.changes.length === 0 && diff.addedModuleKinds.length === 0) {
    throw new EmptyProposalError("a proposal must change at least one mutable or monotone field");
  }
  const pricingProfile = ModelProfileSchema.parse(input.pricingProfile);
  const targetedMetricIds = [...new Set(input.targetedMetricIds)].sort();
  const core = {
    schemaVersion: "1.0.0" as const,
    basePromptVersionId: input.basePromptVersionId,
    baseSpecHash: promptSpecHash(base),
    proposedSpec: proposed,
    proposedSpecHash: promptSpecHash(proposed),
    diff: { changes: diff.changes, addedModuleKinds: diff.addedModuleKinds },
    diffHash: contentHash({ changes: diff.changes, addedModuleKinds: diff.addedModuleKinds }),
    rationale: input.rationale,
    hypothesis: input.hypothesis,
    targetedMetricIds,
    downside: input.downside,
    modelConfigChange: summarizeModelConfigChange(diff),
    estimatedCostMicrousd: estimateProposalCost(proposed, pricingProfile),
    pricingProfileSummary: { provider: pricingProfile.provider, model: pricingProfile.model },
    source: input.source,
  };
  const sealHash = contentHash(core);
  return ProposalSchema.parse({ ...core, sealHash });
}

export function verifySeal(proposal: Proposal): boolean {
  const { sealHash, ...core } = ProposalSchema.parse(proposal);
  return contentHash(core) === sealHash;
}

// ---------------------------------------------------------------------------
// Prompt Architect input contract and deterministic generator
// ---------------------------------------------------------------------------

const CaseIdSchema = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/);

const ValidationCaseFailureSchema = z.object({
  caseId: CaseIdSchema,
  checkId: MetricIdSchema,
  checkType: z.string().trim().min(1).max(64),
  summary: z.string().trim().min(1).max(500),
  /** The concrete offending value (e.g. the banned phrase or the missing section name), when the check exposes one. */
  detail: z.string().trim().min(1).max(500).nullable(),
}).strict();
export type ValidationCaseFailure = z.infer<typeof ValidationCaseFailureSchema>;

/**
 * strict() is load-bearing: an unrecognized key (e.g. a caller trying to smuggle held-out case
 * detail through an "heldOut" field) is rejected outright rather than silently ignored.
 */
export const PromptArchitectInputSchema = z.object({
  schemaVersion: z.literal("1.0.0"),
  basePromptVersionId: IdSchema,
  baseSpec: PromptSpecSchema,
  pricingProfile: ModelProfileSchema,
  validationFailures: z.array(ValidationCaseFailureSchema).max(256),
  tokenEnvelopeMicrousd: z.number().int().positive().max(1_000_000_000).nullable(),
}).strict();
export type PromptArchitectInput = z.infer<typeof PromptArchitectInputSchema>;

const withModuleUpdate = <K extends PromptModuleKind>(
  spec: PromptSpec,
  kind: K,
  update: (module: Extract<PromptModule, { kind: K }>) => Extract<PromptModule, { kind: K }> | null,
): PromptSpec | null => {
  let changed = false;
  const modules = spec.modules.map((module) => {
    if (module.kind !== kind) return module;
    const next = update(module as Extract<PromptModule, { kind: K }>);
    if (next === null) return module;
    changed = true;
    return next;
  });
  return changed ? { ...spec, modules } : null;
};

/**
 * Each rule fires on an already-existing target module only — it never invents a new module's
 * insertion position, which would require reproducing prompt-engine's private canonical order.
 * That is a deliberate scope limit for the M6 v1 generator, not an oversight.
 */
const proposeR1BannedPhrase = (input: PromptArchitectInput): Proposal | null => {
  const failure = input.validationFailures.find((f) => f.checkType === "banned_phrases" && f.detail !== null);
  if (!failure?.detail) return null;
  const constraintText = `Never use the phrase "${failure.detail}".`;
  const proposedSpec = withModuleUpdate(input.baseSpec, "constraints", (module) => {
    if (module.items.includes(constraintText) || module.items.length >= 100) return null;
    return { ...module, items: [...module.items, constraintText] };
  });
  if (proposedSpec === null) return null;
  return sealProposal({
    basePromptVersionId: input.basePromptVersionId,
    baseSpec: input.baseSpec,
    proposedSpec,
    rationale: `Case ${failure.caseId} failed the "${failure.checkId}" deterministic check by using a banned phrase.`,
    hypothesis: `Explicitly forbidding "${failure.detail}" in the constraints module reduces the chance the response repeats it.`,
    targetedMetricIds: [failure.checkId],
    downside: "Adds one more constraint line the model must track; does not address why the phrase was used in the first place.",
    pricingProfile: input.pricingProfile,
    source: { kind: "generator_rule", ruleId: "R1_banned_phrase" },
  });
};

const proposeR2TokenEnvelope = (input: PromptArchitectInput): Proposal | null => {
  if (input.tokenEnvelopeMicrousd === null) return null;
  const currentCost = estimateProposalCost(input.baseSpec, input.pricingProfile);
  if (currentCost <= input.tokenEnvelopeMicrousd) return null;
  const proposedSpec = withModuleUpdate(input.baseSpec, "examples", (module) => {
    if (module.examples.length < 2) return null; // the schema requires at least one example remain
    const largestIndex = module.examples.reduce(
      (best, example, index) => (example.input.length + example.output.length > (module.examples[best]?.input.length ?? 0) + (module.examples[best]?.output.length ?? 0) ? index : best),
      0,
    );
    return { ...module, examples: module.examples.filter((_, index) => index !== largestIndex) };
  });
  if (proposedSpec === null) return null;
  return sealProposal({
    basePromptVersionId: input.basePromptVersionId,
    baseSpec: input.baseSpec,
    proposedSpec,
    rationale: `Estimated worst-case cost (${currentCost} micro-USD) exceeds the declared envelope (${input.tokenEnvelopeMicrousd} micro-USD).`,
    hypothesis: "Removing the single largest example reduces the instruction token count and worst-case cost while keeping at least one example.",
    targetedMetricIds: ["cost_envelope"],
    downside: "Fewer examples may reduce output quality or consistency for the cases the removed example covered.",
    pricingProfile: input.pricingProfile,
    source: { kind: "generator_rule", ruleId: "R2_token_envelope" },
  });
};

const proposeR3MissingRequiredSection = (input: PromptArchitectInput): Proposal | null => {
  const failure = input.validationFailures.find(
    (f) => (f.checkType === "required_sections" || f.checkType === "required_phrases") && f.detail !== null,
  );
  if (!failure?.detail) return null;
  const checkText = `Confirm the response includes: ${failure.detail}.`;
  const proposedSpec = withModuleUpdate(input.baseSpec, "quality", (module) => {
    if (module.checks.includes(checkText) || module.checks.length >= 100) return null;
    return { ...module, checks: [...module.checks, checkText] };
  });
  if (proposedSpec === null) return null;
  return sealProposal({
    basePromptVersionId: input.basePromptVersionId,
    baseSpec: input.baseSpec,
    proposedSpec,
    rationale: `Case ${failure.caseId} failed the "${failure.checkId}" deterministic check for a missing required section.`,
    hypothesis: `Naming "${failure.detail}" explicitly in the quality module makes the omission easier for the model to self-correct against.`,
    targetedMetricIds: [failure.checkId],
    downside: "Adds one more quality check line; does not guarantee the underlying content is actually present or correct.",
    pricingProfile: input.pricingProfile,
    source: { kind: "generator_rule", ruleId: "R3_missing_required_section" },
  });
};

/**
 * Deterministic: a pure function of its input, with no id/timestamp generation, so identical
 * input always yields byte-identical (canonicalJson-equal) output. Zero proposals is a valid,
 * non-erroneous result — the generator does not fabricate an issue just to have something to say.
 */
export function deriveProposals(input: unknown): ProposalSet {
  const parsed = PromptArchitectInputSchema.parse(input);
  const proposals = [proposeR1BannedPhrase(parsed), proposeR2TokenEnvelope(parsed), proposeR3MissingRequiredSection(parsed)]
    .filter((proposal): proposal is Proposal => proposal !== null);
  return ProposalSetSchema.parse({
    schemaVersion: "1.0.0",
    basePromptVersionId: parsed.basePromptVersionId,
    proposals,
  });
}

// ---------------------------------------------------------------------------
// Offline experiments
//
// Running the deterministic offline mock (prompt-engine:609-617) produces text derived from a
// hash, not from prompt quality — scoring it with a check suite would measure the hash, not the
// candidate. So this package computes only what genuinely varies: whether the case compiles, its
// cost envelope, and the compiled instruction text a check suite can be run against downstream.
// Actually invoking evaluateCheckSuite requires a real evaluation-engine EvaluationTarget bound to
// a stored artifact, which this package deliberately has no access to (no storage dependency) —
// that binding is an application-layer responsibility (mirrors M5's own service/engine split).
// ---------------------------------------------------------------------------

export interface OfflineExperimentCaseResult {
  readonly caseId: string;
  readonly compileStatus: "compiled" | "failed";
  readonly compileError: string | null;
  readonly instructionText: string | null;
  readonly dataText: string | null;
  readonly mockOutputText: string | null;
  readonly tokenEstimate: number | null;
  readonly estimatedCostMicrousd: number | null;
}

const splitCaseInputs = (spec: PromptSpec, caseInput: unknown): VariableInputs => {
  const record = (typeof caseInput === "object" && caseInput !== null && !Array.isArray(caseInput))
    ? caseInput as Record<string, JsonValue>
    : {};
  const scopeByName = new Map(spec.variables.map((variable) => [variable.name, variable.scope]));
  const trusted: Record<string, JsonValue> = {};
  const data: Record<string, JsonValue> = {};
  for (const [key, value] of Object.entries(record)) {
    if (scopeByName.get(key) === "instruction") trusted[key] = value;
    else data[key] = value;
  }
  return { trusted, data };
};

/**
 * Case input must be an object whose keys are declared variable names. A case that fails to
 * compile (missing required variable, wrong scope, wrong type) records compileStatus "failed" as
 * a RESULT, not a thrown exception — a candidate failing 3 of 20 cases is exactly the signal the
 * eligibility gate should see. Does not supply a frozen context manifest: a spec with
 * contextPolicy.enabled=true will report every case as a compile failure, identically for base
 * and candidate (contextPolicy is protected and so never differs between them) — a known M6 v1
 * limitation, not a differential bug.
 */
export function runOfflineExperimentCase(
  spec: PromptSpec,
  caseId: string,
  caseInput: unknown,
  pricingProfile: ModelProfile,
): OfflineExperimentCaseResult {
  try {
    const compiled = compilePrompt(spec, splitCaseInputs(spec, caseInput));
    const mock = runDeterministicMock(compiled);
    const tokenEstimate = estimateInputTokens(compiled.instructionText, compiled.dataText);
    return {
      caseId,
      compileStatus: "compiled",
      compileError: null,
      instructionText: compiled.instructionText,
      dataText: compiled.dataText,
      mockOutputText: mock.rawText,
      tokenEstimate,
      estimatedCostMicrousd: calculateCostMicrousd(pricingProfile, tokenEstimate, spec.modelConfig.maxOutputTokens),
    };
  } catch (error) {
    return {
      caseId,
      compileStatus: "failed",
      compileError: error instanceof Error ? error.message.slice(0, 2_000) : "unknown compile error",
      instructionText: null,
      dataText: null,
      mockOutputText: null,
      tokenEstimate: null,
      estimatedCostMicrousd: null,
    };
  }
}

// ---------------------------------------------------------------------------
// Experiment aggregate and eligibility
//
// Deliberately does not embed evaluation-engine's CheckSuiteReport type — that would pull a real
// evaluation-engine dependency into this package for a type only used as a display artifact. The
// application layer runs evaluateCheckSuite and reduces its results into the generic pass/fail
// shape below before calling buildEligibilityReport.
// ---------------------------------------------------------------------------

const CaseCheckSummarySchema = z.object({
  caseId: CaseIdSchema,
  passed: z.boolean(),
  failedCheckIds: z.array(MetricIdSchema).max(64),
  requiredFailure: z.boolean(),
}).strict();
export type CaseCheckSummary = z.infer<typeof CaseCheckSummarySchema>;

export const ValidationCaseExperimentResultSchema = z.object({
  caseId: CaseIdSchema,
  compileStatus: z.enum(["compiled", "failed"]),
  compileError: z.string().max(2_000).nullable(),
  estimatedCostMicrousd: z.number().int().nonnegative().nullable(),
  /** null only when compileStatus is "failed" — there is nothing to check suite against. */
  checkSummary: CaseCheckSummarySchema.nullable(),
  /** Always "structural_only" in M6 v1: the mock's contract satisfaction is by construction, not evidence of quality. */
  contractSignal: z.literal("structural_only"),
  /**
   * The real, persisted EvaluationTarget this case's compiled output was registered as (M7 —
   * previously the compiled artifact was created but never bound to a reviewable target, so rubric
   * evidence had nothing real to point at). Null only when compileStatus is "failed" — a failed
   * compile has no output to register a target for.
   */
  targetId: IdSchema.nullable(),
}).strict().superRefine((result, context) => {
  if (result.compileStatus === "failed" && result.checkSummary !== null) {
    context.addIssue({ code: "custom", path: ["checkSummary"], message: "a failed compile cannot carry a check summary" });
  }
  if (result.compileStatus === "compiled" && result.checkSummary === null) {
    context.addIssue({ code: "custom", path: ["checkSummary"], message: "a compiled case requires a check summary" });
  }
  if (result.compileStatus === "failed" && result.targetId !== null) {
    context.addIssue({ code: "custom", path: ["targetId"], message: "a failed compile cannot carry a target" });
  }
  if (result.compileStatus === "compiled" && result.targetId === null) {
    context.addIssue({ code: "custom", path: ["targetId"], message: "a compiled case requires a registered target" });
  }
});
export type ValidationCaseExperimentResult = z.infer<typeof ValidationCaseExperimentResultSchema>;

/** Held-out cases are represented as counts only — no case ids, no evidence text, no per-case detail. */
export const HeldOutAggregateSchema = z.object({
  caseCount: z.number().int().nonnegative(),
  compiledCount: z.number().int().nonnegative(),
  compileFailureCount: z.number().int().nonnegative(),
  checkPassCount: z.number().int().nonnegative(),
  checkFailCount: z.number().int().nonnegative(),
  requiredCheckFailureCount: z.number().int().nonnegative(),
}).strict();
export type HeldOutAggregate = z.infer<typeof HeldOutAggregateSchema>;

export const ExperimentAggregateSchema = z.object({
  schemaVersion: z.literal("1.0.0"),
  basePromptVersionId: IdSchema,
  proposalDiffHash: ContentHashSchema,
  validation: z.array(ValidationCaseExperimentResultSchema).max(1_000),
  heldOut: HeldOutAggregateSchema,
}).strict();
export type ExperimentAggregate = z.infer<typeof ExperimentAggregateSchema>;
export const experimentAggregateHash = (input: unknown): string => contentHash(ExperimentAggregateSchema.parse(input));

export const EligibilityReportSchema = z.object({
  schemaVersion: z.literal("1.0.0"),
  eligible: z.boolean(),
  blockingReasons: z.array(z.string().min(1).max(300)).max(32),
  advisoryNotes: z.array(z.string().min(1).max(300)).max(32),
}).strict();
export type EligibilityReport = z.infer<typeof EligibilityReportSchema>;

export type RubricEvidenceStatus = "not_run" | "reviewed";

/**
 * Deterministic and fail-closed: absence of evidence (no validation cases, rubric not_run) blocks
 * exactly like adverse evidence does. Structural-only signal alone can never produce eligible=true
 * because rubric evidence — which is inherently human-only (evaluation-engine's scoreRubric
 * requires one manual score per metric) — is always required.
 */
export function buildEligibilityReport(aggregate: ExperimentAggregate, rubricEvidenceStatus: RubricEvidenceStatus): EligibilityReport {
  const blockingReasons: string[] = [];
  const advisoryNotes: string[] = ["Structural (mock-output) signals are not quality evidence."];

  if (aggregate.validation.length === 0) blockingReasons.push("No validation-split cases were executed.");

  const compileFailures = aggregate.validation.filter((c) => c.compileStatus === "failed");
  if (compileFailures.length > 0) {
    blockingReasons.push(`${compileFailures.length} of ${aggregate.validation.length} validation case(s) failed to compile.`);
  }

  const requiredCheckFailures = aggregate.validation.filter((c) => c.checkSummary?.requiredFailure === true);
  if (requiredCheckFailures.length > 0) {
    blockingReasons.push(`${requiredCheckFailures.length} validation case(s) failed a required deterministic check.`);
  }
  if (aggregate.heldOut.requiredCheckFailureCount > 0) {
    blockingReasons.push("A held-out case failed a required deterministic check.");
  }
  if (aggregate.heldOut.caseCount === 0) advisoryNotes.push("No held-out cases were available for this dataset.");

  if (rubricEvidenceStatus === "not_run") {
    blockingReasons.push("No human rubric review has been recorded for this candidate; quality evidence is not_run.");
  }

  return EligibilityReportSchema.parse({
    schemaVersion: "1.0.0",
    eligible: blockingReasons.length === 0,
    blockingReasons,
    advisoryNotes,
  });
}

// ---------------------------------------------------------------------------
// Promotion — the sole path that may ever produce a non-draft prompt_versions write, and only
// via the application layer's exclusive holder of promotion authority (packages/application).
// ---------------------------------------------------------------------------

export class StalePromotionApprovalError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "StalePromotionApprovalError";
  }
}
export class PromotionBlockedError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "PromotionBlockedError";
  }
}
export class RollbackIntegrityError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "RollbackIntegrityError";
  }
}

export const PromotionApprovalSchema = z.object({
  schemaVersion: z.literal("1.0.0"),
  approvedProposalDiffHash: ContentHashSchema,
  approvedBasePromptVersionId: IdSchema,
  approvedBaseTemplateRowVersion: z.number().int().nonnegative(),
  approvedExperimentReportHash: ContentHashSchema,
  /**
   * Null only ever validates for a template's first-ever promotion (M7 — closes a bootstrap gap
   * the audit missed): every prompt_versions write that could ever produce a canonical row requires
   * this promotion or a rollback, and rollback in turn requires an existing canonical version to
   * target — so a template's first promotion has structurally nothing to roll back to. Once any
   * canonical version exists, a null target is rejected exactly like a fabricated one would be.
   */
  rollbackTargetVersionId: IdSchema.nullable(),
  weakeningAcknowledged: z.boolean(),
  authorityRef: z.string().trim().min(1).max(200),
  /**
   * A human ManualReview id (see @pow/evaluation-engine), or null when no rubric review has been
   * completed yet. Null always yields a blocked promotion via buildEligibilityReport's rubric
   * blocking reason — the caller resolving this must independently verify the review is real and
   * targets one of this experiment's own persisted targets (M7 audit finding R1); this schema only
   * carries the id through, it does not itself prove the review exists.
   */
  rubricReviewId: IdSchema.nullable(),
}).strict();
export type PromotionApproval = z.infer<typeof PromotionApprovalSchema>;

/**
 * The exact, persisted artifact a human reviews before promoting (M7 — closes audit finding R4).
 * M6's single-phase flow synthesized a PromotionApproval and its comparison context from the same
 * live reads in one call, so three of its four "bindings" could never fail — approvedProposalDiffHash
 * always equaled proposalDiffHash by construction, etc. A draft is captured once, at prepare time,
 * by the storage layer (SqliteOptimizerRepository.preparePromotion) and persisted; the four
 * approvedX fields on the eventual PromotionApproval are read back from THIS stored draft at confirm
 * time, not rebuilt from a fresh read in the same call — so a head move between prepare and confirm
 * now genuinely produces a StalePromotionApprovalError instead of being structurally unreachable.
 * weakeningAcknowledged, authorityRef, and rubricReviewId are deliberately NOT part of the draft —
 * they are the human's actual confirm-time decision, not something to lock in ahead of time.
 */
export const PromotionApprovalDraftSchema = z.object({
  schemaVersion: z.literal("1.0.0"),
  approvedProposalDiffHash: ContentHashSchema,
  approvedBasePromptVersionId: IdSchema,
  approvedBaseTemplateRowVersion: z.number().int().nonnegative(),
  approvedExperimentReportHash: ContentHashSchema,
  /** Null only ever legal for a template's first-ever promotion — see PromotionApprovalSchema's field of the same name. */
  rollbackTargetVersionId: IdSchema.nullable(),
  /** The exact set of weakening-tagged diff paths disclosed at prepare time — what the human is being asked to acknowledge. */
  weakeningChangePaths: z.array(z.string().min(1).max(300)).max(64),
  expiresAt: z.string(),
}).strict();
export type PromotionApprovalDraft = z.infer<typeof PromotionApprovalDraftSchema>;
export const promotionApprovalDraftHash = (input: unknown): string => contentHash(PromotionApprovalDraftSchema.parse(input));

/** The live state to check the approval against, resolved by the caller from current storage. */
export const PromotionContextSchema = z.object({
  schemaVersion: z.literal("1.0.0"),
  currentBaseTemplateRowVersion: z.number().int().nonnegative(),
  currentBasePromptVersionId: IdSchema,
  proposalDiffHash: ContentHashSchema,
  experimentReportHash: ContentHashSchema,
  eligible: z.boolean(),
  hasWeakeningChanges: z.boolean(),
  rollbackTargetIsPromotedVersion: z.boolean(),
  /** Live fact, resolved by the caller from prompt_versions — never derived from the approval itself, so a null rollbackTargetVersionId can't be self-certifying. */
  templateHasCanonicalVersion: z.boolean(),
}).strict();
export type PromotionContext = z.infer<typeof PromotionContextSchema>;

/**
 * Throws rather than returning a boolean, and distinguishes staleness from a content-based block:
 * a stale approval (the head moved since review) is not safe to retry with the same approval —
 * the human must re-review against the new state, not resubmit. Fails closed on every precondition
 * independently so each has its own reachable, testable failure path.
 */
export function evaluatePromotion(approvalInput: unknown, contextInput: unknown): void {
  const approval = PromotionApprovalSchema.parse(approvalInput);
  const context = PromotionContextSchema.parse(contextInput);

  if (
    approval.approvedProposalDiffHash !== context.proposalDiffHash
    || approval.approvedBasePromptVersionId !== context.currentBasePromptVersionId
    || approval.approvedBaseTemplateRowVersion !== context.currentBaseTemplateRowVersion
    || approval.approvedExperimentReportHash !== context.experimentReportHash
  ) {
    throw new StalePromotionApprovalError(
      "The approved diff, base prompt version, or experiment results no longer match the current state. Re-review is required before promotion can proceed.",
    );
  }

  const reasons: string[] = [];
  if (!context.eligible) reasons.push("The candidate is not eligible for promotion.");
  if (context.hasWeakeningChanges && !approval.weakeningAcknowledged) reasons.push("Weakening changes require explicit acknowledgment.");
  if (approval.rollbackTargetVersionId === null) {
    // Legal only when this is genuinely the template's first-ever promotion — a live fact the
    // caller resolves independently of the approval, so this branch can't be talked into firing
    // by an approval that simply omits a target once real canonical history exists.
    if (context.templateHasCanonicalVersion) reasons.push("A rollback target is required once this template has any promoted version.");
  } else if (!context.rollbackTargetIsPromotedVersion) {
    reasons.push("The rollback target must be a version that was previously promoted.");
  }
  if (reasons.length > 0) throw new PromotionBlockedError(reasons.join(" "));
}

/**
 * Rollback bypasses protected-path validation deliberately — the target may legitimately differ
 * in protected fields from the current head. This content-hash equality assert is what makes that
 * safe: rollback can only reproduce an exact prior approved state, never synthesize one.
 */
export function validateRollback(rollbackTargetIsPromotedVersion: boolean, targetContentHash: string, proposedContentHash: string): void {
  if (!rollbackTargetIsPromotedVersion) {
    throw new RollbackIntegrityError("the rollback target was never a promoted canonical version");
  }
  if (targetContentHash !== proposedContentHash) {
    throw new RollbackIntegrityError("rollback content does not byte-match the target version's recorded content hash");
  }
}

export interface RollbackDisclosure {
  /** Leaves that differ from the current head and are protected (or unclassified) — legitimate for rollback, but must be shown, not silently reinstated. */
  readonly protectedPathsChanged: readonly string[];
  /** Mutable leaves that differ from the current head in the weakening direction — requires acknowledgment before rollback proceeds. */
  readonly weakeningChangePaths: readonly string[];
}

/**
 * Rollback deliberately bypasses classifyDiff's blocking behavior (a prior canonical version may
 * legitimately differ from the current head in protected fields — that's the whole reason rollback
 * exists as a separate path from promotion). But "bypasses blocking" must not mean "bypasses
 * disclosure": M6 v1's rollback showed the operator nothing about what reinstating the target would
 * actually change relative to the current head, including silently reinstating a weaker constraint
 * or check list with no acknowledgment step (M7 audit finding R5). This walks the same leaves
 * classifyDiff would, using the same tier/weakening rules, but only ever reports — never throws.
 */
export function classifyRollbackDisclosure(currentHeadInput: unknown, targetInput: unknown): RollbackDisclosure {
  const currentHead = parsePromptSpec(currentHeadInput);
  const target = parsePromptSpec(targetInput);
  const currentLeaves = leafMap(currentHead);
  const targetLeaves = leafMap(target);
  const allPaths = new Set([...currentLeaves.keys(), ...targetLeaves.keys()]);

  const protectedPathsChanged: string[] = [];
  const weakeningChangePaths: string[] = [];
  for (const path of allPaths) {
    const before = currentLeaves.get(path);
    const after = targetLeaves.get(path);
    if (currentLeaves.has(path) && targetLeaves.has(path) && equalJson(before, after)) continue;
    const tier = classifyPath(path);
    if (tier === "protected" || tier === null) {
      protectedPathsChanged.push(path);
      continue;
    }
    if (tier === "mutable" && currentLeaves.has(path) && targetLeaves.has(path) && isWeakening(path, before, after)) {
      weakeningChangePaths.push(path);
    }
  }
  return { protectedPathsChanged: protectedPathsChanged.sort(), weakeningChangePaths: weakeningChangePaths.sort() };
}
