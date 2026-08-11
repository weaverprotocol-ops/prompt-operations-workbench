"use client";

import { type FormEvent, useEffect, useState } from "react";
import {
  deriveDraftBrief,
  compileDraftBrief,
  type DraftBrief,
  type AnswerState,
  type IntakeSession,
} from "@pow/intake-engine";

/**
 * Derived from `compileDraftBrief` rather than restated by hand. This shape must
 * satisfy ProjectBriefPayloadSchema, which is `.strict()` — an omitted key is a
 * runtime ZodError at the API boundary, not a compile error. Three hand-copied
 * versions of this type previously drifted and `deadline` went missing from all
 * of them, so confirming a brief failed silently. Keep it derived.
 */
export type ConfirmedBriefPayload = ReturnType<typeof compileDraftBrief>;

export interface GuidedIntakeProps {
  selectedProjectId: string;
  csrfToken: string;
  onBriefConfirmed: (briefPayload: ConfirmedBriefPayload) => void;
}

export function GuidedIntake({
  selectedProjectId,
  csrfToken,
  onBriefConfirmed,
}: GuidedIntakeProps) {
  const [goalText, setGoalText] = useState("");
  const [draftBrief, setDraftBrief] = useState<DraftBrief | null>(null);
  const [questionAnswers, setQuestionAnswers] = useState<
    Record<string, AnswerState>
  >({});
  const [submitState, setSubmitState] = useState<"idle" | "submitting">(
    "idle"
  );
  const [message, setMessage] = useState<string | null>(null);
  const [messageIsError, setMessageIsError] = useState(false);

  // Derive brief whenever goal text changes
  // This pattern derives and stores state from goalText (the source of truth).
  // Both brief and answers are needed for rendering, so this pattern is acceptable.
  // The cascading render warning is known and acceptable for this derived state case.
  useEffect(() => {
    if (goalText.trim()) {
      try {
        const brief = deriveDraftBrief(goalText);
        // eslint-disable-next-line react-hooks/set-state-in-effect
        setDraftBrief(brief);

        // Initialize answer states for all material questions
        const initialAnswers: Record<string, AnswerState> = {};
        for (const q of brief.materialQuestions) {
          initialAnswers[q.id] = { kind: "unanswered" };
        }
        setQuestionAnswers(initialAnswers);
      } catch {
        setDraftBrief(null);
      }
    } else {
      setDraftBrief(null);
      setQuestionAnswers({});
    }
  }, [goalText]);

  function updateQuestionAnswer(
    questionId: string,
    newState: AnswerState
  ): void {
    setQuestionAnswers((current) => ({
      ...current,
      [questionId]: newState,
    }));
  }

  function handleAnswerChange(
    questionId: string,
    value: string
  ): void {
    if (value === "") {
      updateQuestionAnswer(questionId, { kind: "unanswered" });
    } else if (value === "deferred") {
      updateQuestionAnswer(questionId, { kind: "deferred" });
    } else if (value === "irrelevant") {
      updateQuestionAnswer(questionId, { kind: "irrelevant", reason: "Not applicable to this project" });
    } else {
      updateQuestionAnswer(questionId, { kind: "answered", value });
    }
  }

  async function handleConfirmBrief(event: FormEvent): Promise<void> {
    event.preventDefault();

    if (!draftBrief || !selectedProjectId || !csrfToken) {
      setMessage("Cannot confirm brief: missing required data");
      setMessageIsError(true);
      return;
    }

    setSubmitState("submitting");
    setMessage(null);

    try {
      const session: IntakeSession = {
        goalText,
        draftBrief,
        answers: Object.entries(questionAnswers).map(([questionId, state]) => ({
          questionId,
          state,
          addedQuestions: [],
        })),
        deferredQuestions: Object.entries(questionAnswers)
          .filter(([, state]) => state.kind === "deferred")
          .map(([questionId]) => questionId),
        addedQuestions: [],
      };

      const briefPayload = compileDraftBrief(session);

      // Call parent callback with the compiled brief
      onBriefConfirmed(briefPayload);
    } catch (error) {
      setMessage(
        error instanceof Error
          ? error.message
          : "Failed to compile brief. Please review your answers."
      );
      setMessageIsError(true);
    } finally {
      setSubmitState("idle");
    }
  }

  const allMustAnswerQuestionsAnswered =
    draftBrief &&
    draftBrief.materialQuestions
      .filter((q) => q.priority === "must_answer")
      .every(
        (q) => questionAnswers[q.id]?.kind === "answered" || questionAnswers[q.id]?.kind === "deferred"
      );

  return (
    <section className="guided-intake-section" aria-labelledby="guided-intake-heading">
      <div className="intake-heading">
        <div>
          <div className="eyebrow">Milestone 1</div>
          <h2 id="guided-intake-heading">Guided Intake</h2>
          <p>
            Start with one sentence. We&apos;ll derive a brief and ask the material
            questions.
          </p>
        </div>
        <div className="offline-badge">
          <span aria-hidden="true">●</span>
          <strong>Fully offline</strong>
          <small>No provider required</small>
        </div>
      </div>

      <form className="guided-intake-form" onSubmit={handleConfirmBrief}>
        {/* Goal input */}
        <div className="intake-goal-section">
          <div className="field">
            <label htmlFor="intake-goal">Goal</label>
            <textarea
              id="intake-goal"
              rows={3}
              maxLength={5000}
              value={goalText}
              onChange={(event) => setGoalText(event.target.value)}
              placeholder="Describe a goal in your own words. Example: Audit and modularize this repository"
              aria-describedby="goal-hint"
            />
            <small id="goal-hint">
              Use plain language. No prompt-engineering vocabulary needed.
            </small>
          </div>
        </div>

        {/* Draft brief display */}
        {draftBrief && (
          <div className="draft-brief-display" aria-labelledby="brief-heading">
            <h3 id="brief-heading">Here is what we understood</h3>

            <div className="brief-grid">
              <div className="brief-item">
                <label>Outcome</label>
                <div className="brief-value">{draftBrief.desiredOutput}</div>
              </div>

              {draftBrief.audience && (
                <div className="brief-item">
                  <label>Audience</label>
                  <div className="brief-value">{draftBrief.audience}</div>
                </div>
              )}

              <div className="brief-item">
                <label>Success</label>
                <div className="brief-value">
                  {draftBrief.successCriteria ||
                    "We'll define this from your answers."}
                </div>
              </div>

              <div className="brief-item">
                <label>Privacy</label>
                <div className="brief-value">
                  <select
                    value={draftBrief.sensitivity}
                    onChange={(_event) => {
                      // Sensitivity is read-only in this view; user confirms it
                    }}
                    disabled
                  >
                    <option value="public">Public</option>
                    <option value="internal">Internal</option>
                    <option value="confidential">Confidential</option>
                    <option value="restricted">Restricted</option>
                  </select>
                  {/* Sensitivity explanation link */}
                  <button
                    type="button"
                    className="text-button"
                    onClick={(event) => {
                      event.preventDefault();
                      alert(
                        `${draftBrief.sensitivity}: Data handling level for this project.`
                      );
                    }}
                  >
                    What this means
                  </button>
                </div>
              </div>
            </div>

            {/* Confidence display */}
            <div className="confidence-note">
              <small>
                Confidence: {(draftBrief.confidence * 100).toFixed(0)}%. More
                answers improve clarity.
              </small>
            </div>
          </div>
        )}

        {/* Material questions */}
        {draftBrief && draftBrief.materialQuestions.length > 0 && (
          <div className="material-questions-section" aria-labelledby="questions-heading">
            <h3 id="questions-heading">
              {draftBrief.materialQuestions.length} answers would materially
              improve the plan
            </h3>

            <ol className="material-questions-list">
              {draftBrief.materialQuestions.map((question, index) => {
                const answer = questionAnswers[question.id];

                return (
                  <li key={question.id} className="material-question-item">
                    <div className="question-header">
                      <div>
                        <span className="question-number">{index + 1}.</span>
                        <span className="question-text">{question.question}</span>
                      </div>
                      <span className="question-priority">
                        {question.priority === "must_answer" ? "Required" : "Optional"}
                      </span>
                    </div>

                    <small className="question-reason">
                      {question.whyItMatters}
                    </small>

                    <div className="question-answer-input">
                      {answer?.kind === "answered" && "value" in answer ? (
                        <div className="answer-display">
                          <div className="answer-value">{answer.value}</div>
                          <button
                            type="button"
                            className="text-button"
                            onClick={() =>
                              updateQuestionAnswer(question.id, {
                                kind: "unanswered",
                              })
                            }
                          >
                            Change
                          </button>
                        </div>
                      ) : answer?.kind === "deferred" ? (
                        <div className="answer-deferred">
                          <strong>Answer later</strong>
                          <button
                            type="button"
                            className="text-button"
                            onClick={() =>
                              updateQuestionAnswer(question.id, {
                                kind: "unanswered",
                              })
                            }
                          >
                            Change
                          </button>
                        </div>
                      ) : answer?.kind === "irrelevant" ? (
                        <div className="answer-irrelevant">
                          <strong>Not applicable</strong>
                          <small>{answer.reason}</small>
                          <button
                            type="button"
                            className="text-button"
                            onClick={() =>
                              updateQuestionAnswer(question.id, {
                                kind: "unanswered",
                              })
                            }
                          >
                            Change
                          </button>
                        </div>
                      ) : (
                        <div className="answer-input-group">
                          <input
                            type="text"
                            placeholder="Your answer"
                            maxLength={500}
                            value={answer?.kind === "unanswered" ? "" : ""}
                            onChange={(event) =>
                              handleAnswerChange(question.id, event.target.value)
                            }
                          />
                          <div className="answer-actions">
                            <button
                              type="button"
                              className="text-button"
                              onClick={() =>
                                handleAnswerChange(question.id, "deferred")
                              }
                            >
                              Answer later
                            </button>
                            {question.priority !== "must_answer" && (
                              <button
                                type="button"
                                className="text-button"
                                onClick={() =>
                                  handleAnswerChange(question.id, "irrelevant")
                                }
                              >
                                Not applicable
                              </button>
                            )}
                          </div>
                        </div>
                      )}
                    </div>
                  </li>
                );
              })}
            </ol>
          </div>
        )}

        {/* Action buttons */}
        {draftBrief && (
          <div className="intake-actions">
            <div className="intake-note">
              <small>
                {allMustAnswerQuestionsAnswered
                  ? "Ready to create draft brief."
                  : "Answer all required questions to confirm."}
              </small>
            </div>
            <div className="button-group">
              <button
                type="submit"
                className="primary-button"
                disabled={!allMustAnswerQuestionsAnswered || submitState === "submitting"}
              >
                {submitState === "submitting"
                  ? "Creating brief…"
                  : "Confirm this brief"}
              </button>
            </div>
          </div>
        )}

        {message && (
          <div
            className={`message ${messageIsError ? "message-error" : ""}`}
            role={messageIsError ? "alert" : "status"}
          >
            {message}
          </div>
        )}
      </form>
    </section>
  );
}
