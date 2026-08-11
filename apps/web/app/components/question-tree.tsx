"use client";

import { useState } from "react";
import type { QuestionNode } from "@pow/intake-engine";

/**
 * Question Tree Editor Component
 *
 * KNOWN LIMITATION (M8): The question tree is not persisted across page reloads.
 * This is session-scoped state. Question answers are preserved by being folded
 * into the persisted brief during intake confirmation, so work is not lost—
 * only the tree itself is ephemeral. A full implementation (M9+) would store
 * questions as a project artifact with full history and editing workflows.
 */

export interface QuestionTreeProps {
  projectId: string;
  questions: QuestionNode[];
  onQuestionsChange: (questions: QuestionNode[]) => void;
  readOnly?: boolean;
}

interface EditingQuestion {
  id: string;
  question: string;
  whyItMatters: string;
}

export function QuestionTree({
  projectId: _projectId,
  questions,
  onQuestionsChange,
  readOnly = false,
}: QuestionTreeProps) {
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingQuestion, setEditingQuestion] = useState<EditingQuestion | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [messageIsError, setMessageIsError] = useState(false);

  function startEdit(question: QuestionNode): void {
    setEditingId(question.id);
    setEditingQuestion({
      id: question.id,
      question: question.question,
      whyItMatters: question.whyItMatters,
    });
  }

  function cancelEdit(): void {
    setEditingId(null);
    setEditingQuestion(null);
  }

  function saveEdit(): void {
    if (!editingQuestion) return;

    const updated = questions.map((q) =>
      q.id === editingQuestion.id
        ? {
            ...q,
            question: editingQuestion.question.trim(),
            whyItMatters: editingQuestion.whyItMatters.trim(),
          }
        : q
    );
    onQuestionsChange(updated);
    setEditingId(null);
    setEditingQuestion(null);
    setMessage("Question updated.");
    setMessageIsError(false);
  }

  function updateDisposition(
    questionId: string,
    newDisposition: "active" | "deferred" | "irrelevant"
  ): void {
    const updated = questions.map((q) =>
      q.id === questionId ? { ...q, disposition: newDisposition } : q
    );
    onQuestionsChange(updated);
  }

  function removeQuestion(questionId: string): void {
    const updated = questions.filter((q) => q.id !== questionId);
    onQuestionsChange(updated);
    setMessage("Question removed.");
    setMessageIsError(false);
  }

  function moveQuestion(questionId: string, direction: "up" | "down"): void {
    const index = questions.findIndex((q) => q.id === questionId);
    if (index < 0) return;

    if (direction === "up" && index > 0) {
      const swapped = [...questions];
      const qAtIndex = swapped[index];
      const qAtPrev = swapped[index - 1];
      if (!qAtIndex || !qAtPrev) return;

      [swapped[index], swapped[index - 1]] = [qAtPrev, qAtIndex];

      // Update orderKeys to maintain sortable order
      for (let i = 0; i < swapped.length; i++) {
        const q = swapped[i];
        if (q) {
          swapped[i] = {
            ...q,
            orderKey: String(i + 1).padStart(3, "0"),
          };
        }
      }
      onQuestionsChange(swapped);
    } else if (direction === "down" && index < questions.length - 1) {
      const swapped = [...questions];
      const qAtIndex = swapped[index];
      const qAtNext = swapped[index + 1];
      if (!qAtIndex || !qAtNext) return;

      [swapped[index], swapped[index + 1]] = [qAtNext, qAtIndex];

      // Update orderKeys
      for (let i = 0; i < swapped.length; i++) {
        const q = swapped[i];
        if (q) {
          swapped[i] = {
            ...q,
            orderKey: String(i + 1).padStart(3, "0"),
          };
        }
      }
      onQuestionsChange(swapped);
    }
  }

  const activeQuestions = questions.filter((q) => q.disposition === "active");
  const deferredQuestions = questions.filter((q) => q.disposition === "deferred");
  const irrelevantQuestions = questions.filter((q) => q.disposition === "irrelevant");

  const renderQuestionRow = (question: QuestionNode, isEditing: boolean) => (
    <li
      key={question.id}
      className={`question-row question-${question.disposition} question-priority-${question.priority}`}
      role="treeitem"
      aria-label={question.question}
      aria-expanded={isEditing}
      aria-selected="false"
    >
      <div className="question-content">
        {isEditing && editingQuestion ? (
          <form
            className="question-edit-form"
            onSubmit={(e) => {
              e.preventDefault();
              saveEdit();
            }}
          >
            <div className="field">
              <label htmlFor={`edit-q-${question.id}`}>Question</label>
              <textarea
                id={`edit-q-${question.id}`}
                rows={2}
                maxLength={2000}
                value={editingQuestion.question}
                onChange={(event) =>
                  setEditingQuestion({
                    ...editingQuestion,
                    question: event.target.value,
                  })
                }
              />
            </div>
            <div className="field">
              <label htmlFor={`edit-why-${question.id}`}>Why it matters</label>
              <textarea
                id={`edit-why-${question.id}`}
                rows={2}
                maxLength={1000}
                value={editingQuestion.whyItMatters}
                onChange={(event) =>
                  setEditingQuestion({
                    ...editingQuestion,
                    whyItMatters: event.target.value,
                  })
                }
              />
            </div>
            <div className="edit-actions">
              <button type="submit" className="secondary-button">
                Save
              </button>
              <button
                type="button"
                className="text-button"
                onClick={cancelEdit}
              >
                Cancel
              </button>
            </div>
          </form>
        ) : (
          <>
            <div className="question-display">
              <div className="question-badges">
                <span className="badge badge-type" title={`Type: ${question.type}`}>
                  {question.type}
                </span>
                <span
                  className="badge badge-priority"
                  title={`Priority: ${question.priority}`}
                >
                  {question.priority === "must_answer"
                    ? "Required"
                    : question.priority === "should_answer"
                      ? "Important"
                      : "Optional"}
                </span>
                {question.disposition !== "active" && (
                  <span
                    className="badge badge-disposition"
                    title={`Disposition: ${question.disposition}`}
                  >
                    {question.disposition === "deferred"
                      ? "Deferred"
                      : "Not applicable"}
                  </span>
                )}
                {question.answerConfidence !== undefined &&
                  question.answerConfidence !== null && (
                    <span
                      className="badge badge-confidence"
                      title={`Confidence: ${(question.answerConfidence * 100).toFixed(0)}%`}
                    >
                      {(question.answerConfidence * 100).toFixed(0)}%
                    </span>
                  )}
              </div>
              <div className="question-text">
                <strong>{question.question}</strong>
                <small>{question.whyItMatters}</small>
              </div>
              {question.answerSummary && (
                <div className="answer-summary">
                  <small>
                    <strong>Answer:</strong> {question.answerSummary}
                  </small>
                </div>
              )}
            </div>

            {!readOnly && (
              <div className="question-actions">
                <button
                  type="button"
                  className="text-button"
                  onClick={() => startEdit(question)}
                  title="Edit question and reasoning"
                >
                  Edit
                </button>

                {question.disposition === "active" && (
                  <>
                    <button
                      type="button"
                      className="text-button"
                      onClick={() =>
                        updateDisposition(question.id, "deferred")
                      }
                      title="Defer this question for later"
                    >
                      Defer
                    </button>
                    {question.priority !== "must_answer" && (
                      <button
                        type="button"
                        className="text-button"
                        onClick={() =>
                          updateDisposition(question.id, "irrelevant")
                        }
                        title="Mark as not applicable to this project"
                      >
                        Not applicable
                      </button>
                    )}
                  </>
                )}

                {(question.disposition === "deferred" ||
                  question.disposition === "irrelevant") && (
                  <button
                    type="button"
                    className="text-button"
                    onClick={() =>
                      updateDisposition(question.id, "active")
                    }
                    title="Reactivate this question"
                  >
                    Reactivate
                  </button>
                )}

                <button
                  type="button"
                  className="text-button"
                  onClick={() => moveQuestion(question.id, "up")}
                  disabled={questions.indexOf(question) === 0}
                  title="Move up in order"
                >
                  ↑
                </button>
                <button
                  type="button"
                  className="text-button"
                  onClick={() => moveQuestion(question.id, "down")}
                  disabled={
                    questions.indexOf(question) === questions.length - 1
                  }
                  title="Move down in order"
                >
                  ↓
                </button>

                <button
                  type="button"
                  className="remove-button"
                  onClick={() => removeQuestion(question.id)}
                  title="Remove question from tree"
                >
                  Remove
                </button>
              </div>
            )}
          </>
        )}
      </div>
    </li>
  );

  return (
    <section className="question-tree-section" aria-labelledby="tree-heading">
      <div className="tree-heading">
        <div>
          <h3 id="tree-heading">Question Tree</h3>
          <p>
            Edit, defer, reject, add, and reorder questions. Changes are local
            until confirmed.
          </p>
        </div>
        <span className="count-label">
          {activeQuestions.length} active
          {deferredQuestions.length > 0 && `, ${deferredQuestions.length} deferred`}
          {irrelevantQuestions.length > 0 && `, ${irrelevantQuestions.length} not applicable`}
        </span>
      </div>

      {questions.length === 0 ? (
        <div className="empty-state">
          <p>No questions yet. Complete guided intake to begin.</p>
        </div>
      ) : (
        <>
          {activeQuestions.length > 0 && (
            <div className="question-list-group">
              <h4 className="list-group-title">Active questions</h4>
              <ol className="question-list" role="tree">
                {activeQuestions.map((q) =>
                  renderQuestionRow(q, editingId === q.id)
                )}
              </ol>
            </div>
          )}

          {deferredQuestions.length > 0 && (
            <div className="question-list-group">
              <h4 className="list-group-title">Deferred</h4>
              <ol className="question-list" role="tree">
                {deferredQuestions.map((q) =>
                  renderQuestionRow(q, editingId === q.id)
                )}
              </ol>
            </div>
          )}

          {irrelevantQuestions.length > 0 && (
            <div className="question-list-group">
              <h4 className="list-group-title">Not applicable</h4>
              <ol className="question-list" role="tree">
                {irrelevantQuestions.map((q) =>
                  renderQuestionRow(q, editingId === q.id)
                )}
              </ol>
            </div>
          )}
        </>
      )}

      {message && (
        <div
          className={`message ${messageIsError ? "message-error" : ""}`}
          role={messageIsError ? "alert" : "status"}
        >
          {message}
        </div>
      )}
    </section>
  );
}
