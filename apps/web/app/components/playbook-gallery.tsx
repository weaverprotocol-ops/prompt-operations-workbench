"use client";

import { useEffect, useState } from "react";

export interface PlaybookCatalogEntry {
  id: string;
  version: string;
  title: string;
  description: string;
  purpose: string;
  stepCount: number;
  promptCount: number;
  contentHash: string;
  stepTypes: string[];
}

export interface MaterializedPlaybookResult {
  playbook: PlaybookCatalogEntry;
  workflowTemplateId: string;
  workflowName: string;
  promptCount: number;
}

export interface PlaybookGalleryProps {
  selectedProjectId: string;
  selectedProjectTitle: string;
  csrfToken: string;
  /** Called after a playbook lands so the parent can refresh its prompt and workflow lists. */
  onMaterialized: (result: MaterializedPlaybookResult) => void;
}

const stepTypeLabels: Record<string, string> = {
  user_input: "Collect input",
  context_select: "Select context",
  llm_run: "Run prompt",
  transform: "Transform",
  schema_validate: "Validate",
  evaluate: "Evaluate",
  human_approval: "Your approval",
  export_artifact: "Export",
};

export function PlaybookGallery({
  selectedProjectId,
  selectedProjectTitle,
  csrfToken,
  onMaterialized,
}: PlaybookGalleryProps) {
  const [playbooks, setPlaybooks] = useState<PlaybookCatalogEntry[]>([]);
  const [loadState, setLoadState] = useState<"loading" | "ready" | "error">("loading");
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [messageIsError, setMessageIsError] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    fetch("/api/v1/playbooks", { cache: "no-store", credentials: "same-origin", signal: controller.signal })
      .then(async (response) => {
        const payload = (await response.json()) as { playbooks?: PlaybookCatalogEntry[]; error?: { message?: string } };
        if (!response.ok || !payload.playbooks) throw new Error(payload.error?.message ?? "The starter playbooks could not be opened.");
        setPlaybooks(payload.playbooks);
        setLoadState("ready");
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setLoadState("error");
        setMessageIsError(true);
        setMessage(error instanceof Error ? error.message : "The starter playbooks could not be opened.");
      });
    return () => controller.abort();
  }, []);

  async function copyPlaybook(playbook: PlaybookCatalogEntry): Promise<void> {
    if (busyId || !selectedProjectId || !csrfToken) return;
    setBusyId(playbook.id);
    setMessage(null);
    setMessageIsError(false);
    try {
      const response = await fetch("/api/v1/playbooks", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json", "X-POW-CSRF": csrfToken },
        body: JSON.stringify({ action: "materialize", projectId: selectedProjectId, playbookId: playbook.id }),
      });
      const payload = (await response.json()) as {
        result?: {
          playbook: PlaybookCatalogEntry;
          workflow: { template: { id: string; name: string } };
          prompts: unknown[];
        };
        error?: { message?: string };
      };
      if (!response.ok || !payload.result) throw new Error(payload.error?.message ?? "That playbook was not copied.");
      const { result } = payload;
      onMaterialized({
        playbook: result.playbook,
        workflowTemplateId: result.workflow.template.id,
        workflowName: result.workflow.template.name,
        promptCount: result.prompts.length,
      });
      setMessage(
        `Copied “${result.workflow.template.name}” into ${selectedProjectTitle}: ${result.prompts.length} editable ${result.prompts.length === 1 ? "prompt" : "prompts"} and a ${playbook.stepCount}-step workflow. Everything is yours to change.`,
      );
    } catch (error) {
      setMessageIsError(true);
      setMessage(error instanceof Error ? error.message : "That playbook was not copied. Nothing was added to your project.");
    } finally {
      setBusyId(null);
    }
  }

  return (
    <section className="playbook-section" aria-labelledby="playbooks-heading">
      <div className="studio-heading">
        <div>
          <div className="eyebrow">Start here</div>
          <h2 id="playbooks-heading">Starter playbooks</h2>
          <p>Pick a proven starting point. POW copies its prompts and workflow into your project, where you can change anything.</p>
        </div>
        <div className="offline-badge">
          <span aria-hidden="true">●</span>
          <strong>Copied, not linked</strong>
          <small>Edits never touch the original</small>
        </div>
      </div>

      {!selectedProjectId ? (
        <div className="state-card"><strong>Select a project before copying a playbook.</strong></div>
      ) : (
        <>
          {loadState === "loading" ? (
            <div className="state-card" role="status"><span className="spinner" aria-hidden="true" />Opening the starter playbooks…</div>
          ) : null}
          {loadState === "error" ? (
            <div className="state-card error-state"><strong>Playbooks unavailable</strong><p>Your project was not changed. Reload this page to try again.</p></div>
          ) : null}

          {loadState === "ready" ? (
            <ul className="playbook-grid">
              {playbooks.map((playbook) => {
                const expanded = expandedId === playbook.id;
                return (
                  <li className="playbook-card" key={playbook.id}>
                    <div className="playbook-card-body">
                      <h3>{playbook.title}</h3>
                      <p className="playbook-description">{playbook.description}</p>
                      <div className="playbook-meta">
                        <span>{playbook.stepCount} steps</span>
                        <span>{playbook.promptCount} {playbook.promptCount === 1 ? "prompt" : "prompts"}</span>
                        <span className="playbook-version">v{playbook.version}</span>
                      </div>
                      <button
                        type="button"
                        className="text-button"
                        aria-expanded={expanded}
                        aria-controls={`playbook-detail-${playbook.id}`}
                        onClick={() => setExpandedId(expanded ? null : playbook.id)}
                      >
                        {expanded ? "Hide the steps" : "What it does"}
                      </button>
                      {expanded ? (
                        <div className="playbook-detail" id={`playbook-detail-${playbook.id}`}>
                          <p className="playbook-purpose">{playbook.purpose}</p>
                          <ol className="playbook-steps">
                            {playbook.stepTypes.map((type, index) => (
                              <li key={`${playbook.id}-${index}`}>
                                <span aria-hidden="true">{index + 1}</span>
                                {stepTypeLabels[type] ?? type.replaceAll("_", " ")}
                              </li>
                            ))}
                          </ol>
                          <p className="playbook-provenance">
                            <small>Seed identity <code title={playbook.contentHash}>{playbook.contentHash.slice(0, 18)}…</code></small>
                          </p>
                        </div>
                      ) : null}
                    </div>
                    <button
                      type="button"
                      className="primary-button playbook-use"
                      disabled={busyId !== null || !csrfToken}
                      onClick={() => void copyPlaybook(playbook)}
                    >
                      {busyId === playbook.id ? "Copying…" : "Use this playbook"}
                    </button>
                  </li>
                );
              })}
            </ul>
          ) : null}
        </>
      )}

      {message ? (
        <div className={`message ${messageIsError ? "message-error" : ""}`} role={messageIsError ? "alert" : "status"}>{message}</div>
      ) : null}
    </section>
  );
}
