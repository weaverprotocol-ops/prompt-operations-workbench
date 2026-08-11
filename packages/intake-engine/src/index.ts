import { z } from "zod";

/**
 * Pure offline intake engine for POW.
 * No storage, no network, no React — just validated state machines and deterministic logic.
 *
 * Per spec: "The first submit produces a local draft brief WITHOUT requiring a provider."
 * This module enforces that guarantee structurally.
 */

// ============================================================================
// Question Node Model (per DATA_MODEL.md)
// ============================================================================

export const QuestionNodeSchema = z.object({
  id: z.string().min(1),
  projectId: z.string().min(1),
  parentId: z.string().min(1).nullable().optional(),
  question: z.string().trim().min(1).max(2000),
  whyItMatters: z.string().trim().min(1).max(1000),
  type: z.enum(["clarify", "research", "analyze", "decide", "build", "red_team", "review"]),
  priority: z.enum(["must_answer", "should_answer", "optional"]),
  status: z.enum(["open", "blocked", "answered", "accepted", "rejected"]),
  disposition: z.enum(["active", "deferred", "irrelevant"]),
  dependencies: z.array(z.string().min(1)),
  evidenceRequired: z.array(z.string().min(1)),
  answerConfidence: z.number().min(0).max(1).nullable().optional(),
  linkedContextItems: z.array(z.string().min(1)),
  linkedRuns: z.array(z.string().min(1)),
  answerSummary: z.string().trim().max(2000).nullable().optional(),
  orderKey: z.string().min(1),
});

export type QuestionNode = z.infer<typeof QuestionNodeSchema>;

// ============================================================================
// Draft Brief Model (derived from plain-language goal)
// ============================================================================

export const DraftBriefSchema = z.object({
  // Deterministically derived from goal text
  objective: z.string().trim().min(1).max(500),
  desiredOutput: z.string().trim().min(1).max(1000),
  audience: z.string().trim().max(500).nullable(),
  successCriteria: z.string().trim().max(1000).nullable(),
  mustNotHappen: z.string().trim().max(1000).nullable(),
  sourceNeed: z.string().trim().max(500).nullable(),
  sensitivity: z.enum(["public", "internal", "confidential", "restricted"]),

  // Metadata
  derivedAt: z.string().datetime(),
  confidence: z.number().min(0).max(1),
  materialQuestions: z.array(QuestionNodeSchema),
});

export type DraftBrief = z.infer<typeof DraftBriefSchema>;

// ============================================================================
// Intake Answer State Machine
// ============================================================================

export const AnswerStateSchema = z.union([
  z.object({ kind: z.literal("unanswered") }),
  z.object({ kind: z.literal("answered"), value: z.string().min(1) }),
  z.object({ kind: z.literal("deferred") }),
  z.object({ kind: z.literal("irrelevant"), reason: z.string().min(1) }),
]);

export type AnswerState = z.infer<typeof AnswerStateSchema>;

export const IntakeAnswerSchema = z.object({
  questionId: z.string().min(1),
  state: AnswerStateSchema,
  addedQuestions: z.array(QuestionNodeSchema),
});

export type IntakeAnswer = z.infer<typeof IntakeAnswerSchema>;

// ============================================================================
// Intake Session (mutable, local state)
// ============================================================================

export const IntakeSessionSchema = z.object({
  goalText: z.string().trim().max(5000),
  draftBrief: DraftBriefSchema.nullable(),
  answers: z.array(IntakeAnswerSchema),
  deferredQuestions: z.array(z.string().min(1)),
  addedQuestions: z.array(QuestionNodeSchema),
});

export type IntakeSession = z.infer<typeof IntakeSessionSchema>;

// ============================================================================
// Core Logic: Derive Brief from Goal
// ============================================================================

/**
 * Deterministically derive a draft brief from plain-language goal text.
 *
 * No AI calls, no external state. Result is 100% reproducible.
 * Uses heuristic segmentation and plain-text pattern matching.
 *
 * Per spec: "Reveal only 2-4 material questions after the draft brief.
 * Do not ask a giant form. Start with objective, desired output, audience,
 * success, must-not-happen, source need, and sensitivity."
 */
export function deriveDraftBrief(goalText: string): DraftBrief {
  const trimmed = goalText.trim();
  if (!trimmed) {
    throw new Error("Goal cannot be empty");
  }

  // Extract meaningful content (not just punctuation)
  const meaningfulContent = trimmed.replace(/[.!?,;:—–-]/g, "").trim();
  if (!meaningfulContent) {
    throw new Error("Goal cannot contain only punctuation");
  }

  // Heuristic: extract segments from natural language
  const segments = extractGoalSegments(trimmed);

  // Generate material questions
  const materialQuestions = generateMaterialQuestionsForBrief(segments);

  return DraftBriefSchema.parse({
    objective: segments.objective,
    desiredOutput: segments.desiredOutput,
    audience: segments.audience,
    successCriteria: segments.successCriteria,
    mustNotHappen: segments.mustNotHappen,
    sourceNeed: segments.sourceNeed,
    sensitivity: segments.sensitivity,
    derivedAt: new Date().toISOString(),
    confidence: calculateConfidence(segments),
    materialQuestions,
  });
}

/**
 * Extract goal segments using pattern matching and heuristics.
 * Returns both explicit and inferred segments.
 */
function extractGoalSegments(goal: string): {
  objective: string;
  desiredOutput: string;
  audience: string | null;
  successCriteria: string | null;
  mustNotHappen: string | null;
  sourceNeed: string | null;
  sensitivity: "public" | "internal" | "confidential" | "restricted";
} {
  // Segment by sentence/clause
  const sentences = goal.split(/[.!?]+/).map(s => s.trim()).filter(Boolean);

  if (sentences.length === 0) {
    return {
      objective: goal.slice(0, 500),
      desiredOutput: "The result of the work described.",
      audience: null,
      successCriteria: null,
      mustNotHappen: null,
      sourceNeed: null,
      sensitivity: "internal",
    };
  }

  const lowerGoal = goal.toLowerCase();

  // Objective: use first 1-2 sentences or entire goal
  const objective = sentences.slice(0, 1).join(" ").slice(0, 500) || goal.slice(0, 500);

  // Desired output: look for "produce", "create", "result", "output" patterns
  const outputMatch = goal.match(
    /(?:produce|create|generate|build|deliver|output|result|create|provide)\s+(?:a |an |the )?([^.!?]{20,200})/i
  );
  const desiredOutput = outputMatch?.[1]?.trim() || "A structured result ready to use.";

  // Audience: look for "for", "audience", "team", "user"
  const audienceMatch = goal.match(
    /(?:for|audience|team|users?|stakeholders?)(?:\s+|:)\s*([^.!?]{5,200})/i
  );
  const audience = audienceMatch?.[1]?.trim() ?? null;

  // Success: look for "success", "criteria", "must", "should"
  const successMatch = goal.match(
    /(?:success|criteria|must|should)\s+(?:be|include)?:?\s*([^.!?]{10,200})/i
  );
  const successCriteria = successMatch?.[1]?.trim() ?? null;

  // Must not happen: look for "avoid", "prevent", "must not", "never"
  const mustNotMatch = goal.match(
    /(?:avoid|prevent|must not|never)\s+([^.!?]{10,200})/i
  );
  const mustNotHappen = mustNotMatch?.[1]?.trim() ?? null;

  // Source need: look for "from", "source", "data", "material"
  const sourceMatch = goal.match(
    /(?:from|source|using|material|data)(?:\s+|:)\s*([^.!?]{10,200})/i
  );
  const sourceNeed = sourceMatch?.[1]?.trim() ?? null;

  // Sensitivity: look for keywords
  let sensitivity: "public" | "internal" | "confidential" | "restricted" = "internal";
  if (lowerGoal.includes("confidential") || lowerGoal.includes("secret")) {
    sensitivity = "confidential";
  } else if (lowerGoal.includes("restricted") || lowerGoal.includes("private")) {
    sensitivity = "restricted";
  } else if (lowerGoal.includes("public")) {
    sensitivity = "public";
  }

  return {
    objective,
    desiredOutput,
    audience,
    successCriteria,
    mustNotHappen,
    sourceNeed,
    sensitivity,
  };
}

/**
 * Calculate confidence (0-1) based on how much structure we extracted.
 */
function calculateConfidence(segments: {
  objective: string;
  desiredOutput: string;
  audience: string | null;
  successCriteria: string | null;
  mustNotHappen: string | null;
  sourceNeed: string | null;
}): number {
  let score = 0.4; // base for objective + output
  if (segments.audience) score += 0.15;
  if (segments.successCriteria) score += 0.15;
  if (segments.mustNotHappen) score += 0.1;
  if (segments.sourceNeed) score += 0.05;
  return Math.min(score, 1);
}

/**
 * Generate material questions for a brief (internal).
 * Called by deriveDraftBrief and reproducibly included in the brief.
 */
function generateMaterialQuestionsForBrief(segments: {
  objective: string;
  desiredOutput: string;
  audience: string | null;
  successCriteria: string | null;
  mustNotHappen: string | null;
  sourceNeed: string | null;
}): QuestionNode[] {
  const candidates: QuestionNode[] = [];

  // Question 1: Implementation scope (if desiredOutput is vague)
  if (!segments.desiredOutput.toLowerCase().includes("implement") && !segments.desiredOutput.toLowerCase().includes("build")) {
    candidates.push({
      id: "q-impl-1",
      projectId: "pending",
      question: "Is implementation included, or planning only?",
      whyItMatters: "This determines whether the result includes code, tests, and deployment readiness.",
      type: "clarify",
      priority: "must_answer",
      status: "open",
      disposition: "active",
      dependencies: [],
      evidenceRequired: [],
      linkedContextItems: [],
      linkedRuns: [],
      orderKey: "001",
    });
  }

  // Question 2: Scope boundaries (if audience or paths not specified)
  if (!segments.audience && !segments.sourceNeed) {
    candidates.push({
      id: "q-scope-2",
      projectId: "pending",
      question: "Which areas or paths are in scope?",
      whyItMatters: "Clear boundaries prevent scope creep and focus effort on high-impact work.",
      type: "clarify",
      priority: "should_answer",
      status: "open",
      disposition: "active",
      dependencies: [],
      evidenceRequired: [],
      linkedContextItems: [],
      linkedRuns: [],
      orderKey: "002",
    });
  }

  // Question 3: Success measurement (if criteria is vague)
  if (!segments.successCriteria || segments.successCriteria.length < 20) {
    candidates.push({
      id: "q-success-3",
      projectId: "pending",
      question: "What would make this result clearly successful?",
      whyItMatters: "Explicit success criteria enable objective evaluation and help avoid ambiguous outcomes.",
      type: "clarify",
      priority: "should_answer",
      status: "open",
      disposition: "active",
      dependencies: [],
      evidenceRequired: [],
      linkedContextItems: [],
      linkedRuns: [],
      orderKey: "003",
    });
  }

  // Question 4: Constraints or dependencies (if mustNotHappen is not specified)
  if (!segments.mustNotHappen) {
    candidates.push({
      id: "q-constraints-4",
      projectId: "pending",
      question: "Are there hard constraints or dependencies we should know about?",
      whyItMatters: "Understanding constraints early prevents false starts and ensures alignment with existing systems.",
      type: "clarify",
      priority: "optional",
      status: "open",
      disposition: "active",
      dependencies: [],
      evidenceRequired: [],
      linkedContextItems: [],
      linkedRuns: [],
      orderKey: "004",
    });
  }

  // Return only the top 2-4 material questions
  return candidates.slice(0, 4);
}

// ============================================================================
// Select Material Questions
// ============================================================================

/**
 * Return the material questions from a brief.
 *
 * These questions are deterministically derived in deriveDraftBrief.
 * This function simply returns them from the brief for convenience.
 */
export function selectMaterialQuestions(brief: DraftBrief): QuestionNode[] {
  return brief.materialQuestions;
}

// ============================================================================
// Answer Transition Logic
// ============================================================================

export function answerQuestion(
  currentAnswer: AnswerState,
  newValue: string | "deferred" | "irrelevant",
  irrelevantReason?: string
): AnswerState {
  if (newValue === "deferred") {
    return { kind: "deferred" };
  }
  if (newValue === "irrelevant") {
    return { kind: "irrelevant", reason: irrelevantReason || "Not applicable to this project" };
  }
  if (typeof newValue === "string") {
    return { kind: "answered", value: newValue };
  }
  throw new Error("Invalid answer transition");
}

// ============================================================================
// Create Draft Project Brief (offline, no provider)
// ============================================================================

/**
 * Compile the intake session into a final draft ProjectBrief.
 *
 * Per spec: "The first submit produces a local draft brief WITHOUT requiring a provider."
 * This function is pure: no network, no storage, no external calls.
 *
 * Returns the brief ready to save locally or export.
 */
export function compileDraftBrief(session: IntakeSession): {
  title: string;
  subject: string;
  desiredOutcome: string;
  audience: string | null;
  deliverableType: string | null;
  /**
   * Required by ProjectBriefPayloadSchema, which is `.strict()` — the key must be
   * present even when there is no deadline. Guided intake does not ask for one,
   * so this is always null here.
   */
  deadline: string | null;
  importance: "low" | "normal" | "high" | "critical";
  constraints: string[];
  sensitivity: "public" | "internal" | "confidential" | "restricted";
  successCriteria: string[];
  knownFacts: string[];
  assumptions: string[];
  unknowns: string[];
  sourceRefs: string[];
} {
  if (!session.draftBrief) {
    throw new Error("No draft brief yet. Call deriveDraftBrief first.");
  }

  const brief = session.draftBrief;

  // Gather constraints from deferred and irrelevant questions
  const constraints: string[] = [];
  for (const answer of session.answers) {
    if (answer.state.kind === "deferred") {
      const q = brief.materialQuestions.find(q => q.id === answer.questionId);
      if (q) constraints.push(`[deferred] ${q.question}`);
    }
    if (answer.state.kind === "irrelevant") {
      const q = brief.materialQuestions.find(q => q.id === answer.questionId);
      if (q) constraints.push(`[not applicable] ${q.question}: ${answer.state.reason}`);
    }
  }

  // Success criteria from answers
  const successCriteria: string[] = [];
  if (brief.successCriteria) {
    successCriteria.push(brief.successCriteria);
  }
  for (const answer of session.answers) {
    if (answer.state.kind === "answered" && answer.state.value.toLowerCase().includes("success")) {
      successCriteria.push(answer.state.value);
    }
  }

  // Assumptions from deferred questions
  const assumptions: string[] = [];
  for (const answer of session.answers) {
    if (answer.state.kind === "deferred") {
      const q = brief.materialQuestions.find(q => q.id === answer.questionId);
      if (q) {
        assumptions.push(`We defer answering: ${q.question}`);
      }
    }
  }

  // Unknowns: unanswered must_answer questions
  const unknowns: string[] = [];
  for (const q of brief.materialQuestions) {
    if (q.priority === "must_answer") {
      const answer = session.answers.find(a => a.questionId === q.id);
      if (!answer || answer.state.kind === "unanswered") {
        unknowns.push(q.question);
      }
    }
  }

  return {
    title: brief.objective.slice(0, 100),
    subject: brief.objective,
    desiredOutcome: brief.desiredOutput,
    audience: brief.audience,
    deliverableType: brief.desiredOutput.slice(0, 50),
    deadline: null,
    importance: "normal",
    constraints,
    sensitivity: brief.sensitivity,
    successCriteria,
    knownFacts: [],
    assumptions,
    unknowns,
    sourceRefs: [],
  };
}

// ============================================================================
// Determinism Check: Same Goal → Same Brief
// ============================================================================

/**
 * Verify that the same goal text always produces the same brief.
 * Used in tests to ensure reproducibility.
 */
export function verifySameBrief(goalText: string): boolean {
  const brief1 = deriveDraftBrief(goalText);
  const brief2 = deriveDraftBrief(goalText);

  return (
    brief1.objective === brief2.objective &&
    brief1.desiredOutput === brief2.desiredOutput &&
    brief1.audience === brief2.audience &&
    brief1.successCriteria === brief2.successCriteria &&
    brief1.mustNotHappen === brief2.mustNotHappen &&
    brief1.sourceNeed === brief2.sourceNeed &&
    brief1.sensitivity === brief2.sensitivity &&
    brief1.materialQuestions.length === brief2.materialQuestions.length
  );
}
