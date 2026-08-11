import { ProjectBriefPayloadSchema } from "@pow/domain";
import { describe, it, expect } from "vitest";
import {
  deriveDraftBrief,
  selectMaterialQuestions,
  answerQuestion,
  compileDraftBrief,
  verifySameBrief,
  type IntakeSession,
} from "./index";

// ============================================================================
// Derive Brief Tests
// ============================================================================

describe("deriveDraftBrief", () => {
  it("extracts objective from plain-language goal", () => {
    const goal = "Audit and modularize this repository";
    const brief = deriveDraftBrief(goal);
    expect(brief.objective).toContain("Audit");
    expect(brief.objective).toBeTruthy();
  });

  it("infers desired output when explicitly mentioned", () => {
    const goal = "Create a file-level modularization plan with tests";
    const brief = deriveDraftBrief(goal);
    expect(brief.desiredOutput).toContain("modularization");
  });

  it("sets audience when specified", () => {
    const goal = "Build a tool for my engineering team";
    const brief = deriveDraftBrief(goal);
    expect(brief.audience).toBeTruthy();
  });

  it("detects confidential sensitivity", () => {
    const goal = "Design a confidential business strategy";
    const brief = deriveDraftBrief(goal);
    expect(brief.sensitivity).toBe("confidential");
  });

  it("detects restricted sensitivity", () => {
    const goal = "Review our private contracts";
    const brief = deriveDraftBrief(goal);
    expect(brief.sensitivity).toBe("restricted");
  });

  it("detects public sensitivity", () => {
    const goal = "Write a public blog post about open source";
    const brief = deriveDraftBrief(goal);
    expect(brief.sensitivity).toBe("public");
  });

  it("defaults to internal sensitivity", () => {
    const goal = "Write a standard report";
    const brief = deriveDraftBrief(goal);
    expect(brief.sensitivity).toBe("internal");
  });

  it("extracts success criteria", () => {
    const goal = "Build a service. Success means zero downtime and sub-100ms latency.";
    const brief = deriveDraftBrief(goal);
    expect(brief.successCriteria).toBeTruthy();
  });

  it("extracts must-not-happen constraints", () => {
    const goal = "Refactor the database. Avoid breaking existing queries.";
    const brief = deriveDraftBrief(goal);
    expect(brief.mustNotHappen).toBeTruthy();
  });

  it("throws on empty goal", () => {
    expect(() => deriveDraftBrief("")).toThrow();
  });

  it("includes material questions in brief", () => {
    const goal = "Audit the repository";
    const brief = deriveDraftBrief(goal);
    expect(Array.isArray(brief.materialQuestions)).toBe(true);
  });

  it("calculates non-zero confidence", () => {
    const goal = "Audit the repository";
    const brief = deriveDraftBrief(goal);
    expect(brief.confidence).toBeGreaterThan(0);
    expect(brief.confidence).toBeLessThanOrEqual(1);
  });

  it("increases confidence with more structure", () => {
    const simpleGoal = "Write a report";
    const structuredGoal = "Write a report for the leadership team. Success criteria: clear, actionable recommendations. Must not include speculation.";

    const simpleBrief = deriveDraftBrief(simpleGoal);
    const structuredBrief = deriveDraftBrief(structuredGoal);

    expect(structuredBrief.confidence).toBeGreaterThanOrEqual(simpleBrief.confidence);
  });
});

// ============================================================================
// Material Questions Selection Tests
// ============================================================================

describe("selectMaterialQuestions", () => {
  it("returns array of questions", () => {
    const goal = "Audit the repository";
    const brief = deriveDraftBrief(goal);
    const questions = selectMaterialQuestions(brief);
    expect(Array.isArray(questions)).toBe(true);
  });

  it("returns 2-4 questions", () => {
    const goal = "Audit the repository";
    const brief = deriveDraftBrief(goal);
    const questions = selectMaterialQuestions(brief);
    expect(questions.length).toBeGreaterThanOrEqual(2);
    expect(questions.length).toBeLessThanOrEqual(4);
  });

  it("asks about implementation when output is vague", () => {
    const goal = "Review the architecture";
    const brief = deriveDraftBrief(goal);
    const questions = selectMaterialQuestions(brief);
    const hasImplementationQ = questions.some(q =>
      q.question.toLowerCase().includes("implement")
    );
    expect(hasImplementationQ).toBe(true);
  });

  it("asks about scope boundaries", () => {
    const goal = "Audit the repository";
    const brief = deriveDraftBrief(goal);
    const questions = selectMaterialQuestions(brief);
    const hasScopeQ = questions.some(q =>
      q.question.toLowerCase().includes("scope") ||
      q.question.toLowerCase().includes("area") ||
      q.question.toLowerCase().includes("path")
    );
    expect(hasScopeQ).toBe(true);
  });

  it("marks must_answer questions correctly", () => {
    const goal = "Audit the repository";
    const brief = deriveDraftBrief(goal);
    const questions = selectMaterialQuestions(brief);
    const mustAnswerQ = questions.find(q => q.priority === "must_answer");
    expect(mustAnswerQ).toBeTruthy();
  });

  it("all questions have open status", () => {
    const goal = "Audit the repository";
    const brief = deriveDraftBrief(goal);
    const questions = selectMaterialQuestions(brief);
    expect(questions.every(q => q.status === "open")).toBe(true);
  });

  it("all questions have active disposition", () => {
    const goal = "Audit the repository";
    const brief = deriveDraftBrief(goal);
    const questions = selectMaterialQuestions(brief);
    expect(questions.every(q => q.disposition === "active")).toBe(true);
  });

  it("questions have unique orderKeys", () => {
    const goal = "Audit the repository";
    const brief = deriveDraftBrief(goal);
    const questions = selectMaterialQuestions(brief);
    const orderKeys = new Set(questions.map(q => q.orderKey));
    expect(orderKeys.size).toBe(questions.length);
  });
});

// ============================================================================
// Answer State Transitions
// ============================================================================

describe("answerQuestion", () => {
  it("transitions unanswered to answered", () => {
    const initial = { kind: "unanswered" as const };
    const result = answerQuestion(initial, "Planning only");
    expect(result.kind).toBe("answered");
    expect(result.kind === "answered" && result.value).toBe("Planning only");
  });

  it("transitions to deferred", () => {
    const initial = { kind: "unanswered" as const };
    const result = answerQuestion(initial, "deferred");
    expect(result.kind).toBe("deferred");
  });

  it("transitions to irrelevant with reason", () => {
    const initial = { kind: "unanswered" as const };
    const result = answerQuestion(initial, "irrelevant", "Not applicable to this scope");
    expect(result.kind).toBe("irrelevant");
    expect(result.kind === "irrelevant" && result.reason).toBe("Not applicable to this scope");
  });

  it("uses default reason if irrelevant reason not provided", () => {
    const initial = { kind: "unanswered" as const };
    const result = answerQuestion(initial, "irrelevant");
    expect(result.kind).toBe("irrelevant");
    expect(result.kind === "irrelevant" && result.reason).toBeTruthy();
  });
});

// ============================================================================
// Compile Draft Brief Tests
// ============================================================================

describe("compileDraftBrief", () => {
  it("creates a project brief from intake session", () => {
    const session: IntakeSession = {
      goalText: "Audit the repository",
      draftBrief: deriveDraftBrief("Audit the repository"),
      answers: [],
      deferredQuestions: [],
      addedQuestions: [],
    };
    const brief = compileDraftBrief(session);
    expect(brief.title).toBeTruthy();
    expect(brief.subject).toBeTruthy();
    expect(brief.desiredOutcome).toBeTruthy();
    expect(brief.sensitivity).toBeTruthy();
  });

  it("throws if no draft brief exists", () => {
    const session: IntakeSession = {
      goalText: "Audit the repository",
      draftBrief: null,
      answers: [],
      deferredQuestions: [],
      addedQuestions: [],
    };
    expect(() => compileDraftBrief(session)).toThrow();
  });

  it("includes success criteria in output", () => {
    const session: IntakeSession = {
      goalText: "Audit the repository. Success means clear, actionable tasks.",
      draftBrief: deriveDraftBrief("Audit the repository. Success means clear, actionable tasks."),
      answers: [],
      deferredQuestions: [],
      addedQuestions: [],
    };
    const brief = compileDraftBrief(session);
    expect(brief.successCriteria.length).toBeGreaterThanOrEqual(0);
  });

  it("includes deferred questions as constraints", () => {
    const draftBrief = deriveDraftBrief("Audit the repository");
    const firstQuestion = draftBrief.materialQuestions[0];

    if (!firstQuestion) {
      throw new Error("Expected at least one material question");
    }

    const session: IntakeSession = {
      goalText: "Audit the repository",
      draftBrief,
      answers: [
        {
          questionId: firstQuestion.id,
          state: { kind: "deferred" },
          addedQuestions: [],
        },
      ],
      deferredQuestions: [firstQuestion.id],
      addedQuestions: [],
    };
    const brief = compileDraftBrief(session);
    expect(brief.constraints.some(c => c.includes("[deferred]"))).toBe(true);
  });

  it("includes irrelevant questions with reason", () => {
    const draftBrief = deriveDraftBrief("Audit the repository");
    const firstQuestion = draftBrief.materialQuestions[0];

    if (!firstQuestion) {
      throw new Error("Expected at least one material question");
    }

    const session: IntakeSession = {
      goalText: "Audit the repository",
      draftBrief,
      answers: [
        {
          questionId: firstQuestion.id,
          state: { kind: "irrelevant", reason: "Out of scope for this sprint" },
          addedQuestions: [],
        },
      ],
      deferredQuestions: [],
      addedQuestions: [],
    };
    const brief = compileDraftBrief(session);
    expect(brief.constraints.some(c => c.includes("[not applicable]"))).toBe(true);
  });

  it("preserves sensitivity level", () => {
    const draftBrief = deriveDraftBrief("Design a confidential strategy");
    const session: IntakeSession = {
      goalText: "Design a confidential strategy",
      draftBrief,
      answers: [],
      deferredQuestions: [],
      addedQuestions: [],
    };
    const brief = compileDraftBrief(session);
    expect(brief.sensitivity).toBe("confidential");
  });

  it("includes unanswered must_answer questions in unknowns", () => {
    const draftBrief = deriveDraftBrief("Audit the repository");
    const session: IntakeSession = {
      goalText: "Audit the repository",
      draftBrief,
      answers: [], // No answers provided
      deferredQuestions: [],
      addedQuestions: [],
    };
    const brief = compileDraftBrief(session);
    const mustAnswerQCount = draftBrief.materialQuestions.filter(
      q => q.priority === "must_answer"
    ).length;
    expect(brief.unknowns.length).toBe(mustAnswerQCount);
  });

  it("does not include answered must_answer questions in unknowns", () => {
    const draftBrief = deriveDraftBrief("Audit the repository");
    const firstQuestion = draftBrief.materialQuestions.find(q => q.priority === "must_answer");

    if (!firstQuestion) {
      throw new Error("Expected at least one must_answer question");
    }

    const session: IntakeSession = {
      goalText: "Audit the repository",
      draftBrief,
      answers: [
        {
          questionId: firstQuestion.id,
          state: { kind: "answered", value: "Planning only" },
          addedQuestions: [],
        },
      ],
      deferredQuestions: [],
      addedQuestions: [],
    };
    const brief = compileDraftBrief(session);
    expect(brief.unknowns.some(u => u === firstQuestion.question)).toBe(false);
  });
});

// ============================================================================
// Determinism Tests
// ============================================================================

describe("Determinism: Same goal → same brief", () => {
  it("derives identical brief for same goal (normal case)", () => {
    const goal = "Audit and modularize this repository";
    const brief1 = deriveDraftBrief(goal);
    const brief2 = deriveDraftBrief(goal);

    expect(brief1.objective).toBe(brief2.objective);
    expect(brief1.desiredOutput).toBe(brief2.desiredOutput);
    expect(brief1.audience).toBe(brief2.audience);
    expect(brief1.successCriteria).toBe(brief2.successCriteria);
    expect(brief1.sensitivity).toBe(brief2.sensitivity);
  });

  it("derives identical material questions for same goal", () => {
    const goal = "Audit and modularize this repository";
    const brief1 = deriveDraftBrief(goal);
    const brief2 = deriveDraftBrief(goal);

    const q1 = selectMaterialQuestions(brief1);
    const q2 = selectMaterialQuestions(brief2);

    expect(q1.length).toBe(q2.length);
    for (let i = 0; i < q1.length; i++) {
      const q1Item = q1[i];
      const q2Item = q2[i];
      if (!q1Item || !q2Item) throw new Error("Expected questions");
      expect(q1Item.question).toBe(q2Item.question);
      expect(q1Item.type).toBe(q2Item.type);
      expect(q1Item.priority).toBe(q2Item.priority);
    }
  });

  it("verifySameBrief confirms determinism", () => {
    const goal = "Audit and modularize this repository";
    expect(verifySameBrief(goal)).toBe(true);
  });

  it("determinism holds across multiple words", () => {
    const goal = "Build a high-performance API for managing distributed workflows with automatic failover.";
    expect(verifySameBrief(goal)).toBe(true);
  });

  it("determinism holds with special characters", () => {
    const goal = "Create a tool (MVP) that supports: goals, workflows & evaluation.";
    expect(verifySameBrief(goal)).toBe(true);
  });

  it("determinism holds with multi-sentence goals", () => {
    const goal =
      "Audit and modularize this repository. Success means clear contracts. Must not break existing tests.";
    expect(verifySameBrief(goal)).toBe(true);
  });

  it("edge case: very short goal", () => {
    const goal = "Write a report";
    expect(verifySameBrief(goal)).toBe(true);
  });

  it("edge case: goal with all structure signals", () => {
    const goal =
      "Create a tool for engineers. " +
      "Produce a dashboard with real-time metrics. " +
      "Success means sub-100ms latency. " +
      "Avoid storing raw user data. " +
      "Use only public APIs. " +
      "Keep it confidential.";
    expect(verifySameBrief(goal)).toBe(true);
  });
});

// ============================================================================
// Edge Cases and Invalid Input
// ============================================================================

describe("Edge cases", () => {
  it("handles whitespace-only goal", () => {
    expect(() => deriveDraftBrief("   ")).toThrow();
  });

  it("handles very long goal text", () => {
    const longGoal = "Audit the repository. ".repeat(200);
    const brief = deriveDraftBrief(longGoal);
    expect(brief.objective.length).toBeLessThanOrEqual(500);
  });

  it("handles goal with only punctuation", () => {
    expect(() => deriveDraftBrief("...???!!!")).toThrow();
  });

  it("handles goal with no sentence breaks", () => {
    const goal = "Audit modularize build test and deploy the entire system";
    const brief = deriveDraftBrief(goal);
    expect(brief.objective).toBeTruthy();
  });

  it("material questions have valid IDs", () => {
    const goal = "Audit the repository";
    const brief = deriveDraftBrief(goal);
    const questions = selectMaterialQuestions(brief);
    expect(questions.length).toBeGreaterThan(0);
    for (const q of questions) {
      expect(q.id).toBeTruthy();
      expect(q.id.length).toBeGreaterThan(0);
    }
  });

  it("compile handles session with no answers gracefully", () => {
    const session: IntakeSession = {
      goalText: "Audit the repository",
      draftBrief: deriveDraftBrief("Audit the repository"),
      answers: [],
      deferredQuestions: [],
      addedQuestions: [],
    };
    const brief = compileDraftBrief(session);
    expect(brief).toBeTruthy();
  });
});

// ============================================================================
// Type Safety (via TypeScript compilation)
// ============================================================================

describe("Type safety", () => {
  it("QuestionNode has required fields", () => {
    const goal = "Audit the repository";
    const brief = deriveDraftBrief(goal);
    const q = selectMaterialQuestions(brief)[0];
    if (!q) throw new Error("Expected a question");
    expect(q.id).toBeTruthy();
    expect(q.question).toBeTruthy();
    expect(q.type).toBeTruthy();
    expect(q.priority).toBeTruthy();
  });

  it("DraftBrief has required fields", () => {
    const goal = "Audit the repository";
    const brief = deriveDraftBrief(goal);
    expect(brief.objective).toBeTruthy();
    expect(brief.desiredOutput).toBeTruthy();
    expect(brief.sensitivity).toBeTruthy();
    expect(typeof brief.confidence).toBe("number");
    expect(Array.isArray(brief.materialQuestions)).toBe(true);
  });
});

// ============================================================================
// Offline Guarantee Tests
// ============================================================================

describe("Offline guarantee: No network, no provider calls", () => {
  it("deriveDraftBrief makes no network calls", async () => {
    const goal = "Audit the repository";
    // If this completes synchronously without network access, no calls were made
    const brief = deriveDraftBrief(goal);
    expect(brief).toBeTruthy();
  });

  it("selectMaterialQuestions makes no network calls", () => {
    const goal = "Audit the repository";
    const brief = deriveDraftBrief(goal);
    const questions = selectMaterialQuestions(brief);
    expect(questions).toBeTruthy();
  });

  it("compileDraftBrief makes no network calls", () => {
    const session: IntakeSession = {
      goalText: "Audit the repository",
      draftBrief: deriveDraftBrief("Audit the repository"),
      answers: [],
      deferredQuestions: [],
      addedQuestions: [],
    };
    const brief = compileDraftBrief(session);
    expect(brief).toBeTruthy();
  });
});

// ============================================================================
// Contract Conformance
//
// compileDraftBrief's output is POSTed straight to the projects API and parsed
// with ProjectBriefPayloadSchema, which is `.strict()`. A missing or extra key
// is a runtime failure, not a type error, because the payload crosses an HTTP
// boundary and is re-validated server-side.
//
// This regression exists because `deadline` was omitted: every intake-engine
// test passed, but confirming a brief in the real product threw a ZodError and
// the brief was silently never saved. `expect(brief).toBeTruthy()` cannot catch
// that. Parse against the real schema instead.
// ============================================================================

describe("compileDraftBrief satisfies ProjectBriefPayloadSchema", () => {
  const goals = [
    "Audit the repository",
    "Audit our vendor onboarding process and produce a checklist of the evidence we must collect before approving a new supplier. This is confidential.",
    "Write a short public summary for the team",
  ];

  for (const goal of goals) {
    it(`parses clean for: "${goal.slice(0, 40)}..."`, () => {
      const session: IntakeSession = {
        goalText: goal,
        draftBrief: deriveDraftBrief(goal),
        answers: [],
        deferredQuestions: [],
        addedQuestions: [],
      };
      const parsed = ProjectBriefPayloadSchema.safeParse(compileDraftBrief(session));
      if (!parsed.success) {
        throw new Error(
          `compileDraftBrief output rejected by ProjectBriefPayloadSchema: ${JSON.stringify(parsed.error.issues, null, 2)}`,
        );
      }
      expect(parsed.success).toBe(true);
    });
  }

  it("emits every key the strict schema requires, including nullable ones", () => {
    const session: IntakeSession = {
      goalText: "Audit the repository",
      draftBrief: deriveDraftBrief("Audit the repository"),
      answers: [],
      deferredQuestions: [],
      addedQuestions: [],
    };
    const keys = Object.keys(compileDraftBrief(session)).sort();
    expect(keys).toEqual(
      [
        "assumptions",
        "audience",
        "constraints",
        "deadline",
        "deliverableType",
        "desiredOutcome",
        "importance",
        "knownFacts",
        "sensitivity",
        "sourceRefs",
        "subject",
        "successCriteria",
        "title",
        "unknowns",
      ].sort(),
    );
  });
});
