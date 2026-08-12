"use client";

import { useEffect, useState } from "react";

interface RfpStageView {
  id: string;
  name: string;
  description: string;
  gateName: string;
  gateDescription: string;
  gateFailClosed: boolean;
}

interface RfpPackView {
  id: string;
  schemaVersion: string;
  stateNamespaces: Record<string, string>;
  evidenceStatuses: string[];
  releaseRequirements: {
    human_approval_required: boolean;
    weighted_score_override_allowed: boolean;
    gates_fail_closed: boolean;
  };
  stages: RfpStageView[];
}

const namespaceLabels: Record<string, string> = {
  source_register: "Sources",
  requirement_ledger: "Requirements",
  evidence_ledger: "Evidence",
  decision_log: "Decisions",
  clarification_log: "Clarifications",
  finding_register: "Findings",
  claim_ledger: "Claims",
};

export function DomainPackReference() {
  const [pack, setPack] = useState<RfpPackView | null>(null);
  const [loadState, setLoadState] = useState<"loading" | "ready" | "error">("loading");
  const [expanded, setExpanded] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    fetch("/api/v1/domain-packs", { cache: "no-store", credentials: "same-origin", signal: controller.signal })
      .then(async (response) => {
        const payload = (await response.json()) as { pack?: RfpPackView; error?: { message?: string } };
        if (!response.ok || !payload.pack) throw new Error(payload.error?.message ?? "The conformance pack could not be opened.");
        setPack(payload.pack);
        setLoadState("ready");
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setLoadState("error");
        void error;
      });
    return () => controller.abort();
  }, []);

  return (
    <section className="domain-pack-section" aria-labelledby="domain-pack-heading">
      <div className="studio-heading">
        <div>
          <div className="eyebrow">Conformance reference</div>
          <h2 id="domain-pack-heading">RFP Evidence Engine</h2>
          <p>
            The evidence law an RFP response must satisfy: thirteen ordered stages, each with a
            gate that fails closed, and a release that only a named human can grant.
          </p>
        </div>
        <div className="offline-badge">
          <span aria-hidden="true">§</span>
          <strong>Reference only</strong>
          <small>Nothing to copy or run</small>
        </div>
      </div>

      {loadState === "loading" ? (
        <div className="state-card" role="status"><span className="spinner" aria-hidden="true" />Opening the conformance pack…</div>
      ) : null}
      {loadState === "error" ? (
        <div className="state-card error-state"><strong>Reference unavailable</strong><p>Nothing in your project was changed. Reload this page to try again.</p></div>
      ) : null}

      {pack ? (
        <div className="domain-pack-body">
          <p className="domain-pack-note">
            This pack is a <strong>conformance contract, not a template</strong>. Unlike a starter
            playbook there is no workflow or prompt to copy — it defines what a compliant RFP
            process must record and prove. Build your own workflow against it.
          </p>

          <div className="domain-pack-facts">
            <div>
              <small>State namespaces</small>
              <ul className="domain-pack-chips">
                {Object.entries(pack.stateNamespaces).map(([key, code]) => (
                  <li key={key}><code>{code}</code>{namespaceLabels[key] ?? key.replaceAll("_", " ")}</li>
                ))}
              </ul>
            </div>
            <div>
              <small>Evidence statuses</small>
              <ul className="domain-pack-chips">
                {pack.evidenceStatuses.map((status) => (
                  <li key={status}>{status.replaceAll("_", " ")}</li>
                ))}
              </ul>
            </div>
            <div>
              <small>Release requirements</small>
              <ul className="domain-pack-rules">
                <li>{pack.releaseRequirements.human_approval_required ? "A named human must approve release" : "No human approval required"}</li>
                <li>{pack.releaseRequirements.weighted_score_override_allowed ? "A weighted score may override a gate" : "No score may override a gate"}</li>
                <li>{pack.releaseRequirements.gates_fail_closed ? "Every gate fails closed" : "Gates may fail open"}</li>
              </ul>
            </div>
          </div>

          <button
            type="button"
            className="secondary-button"
            aria-expanded={expanded}
            aria-controls="rfp-stage-list"
            onClick={() => setExpanded((current) => !current)}
          >
            {expanded ? "Hide the thirteen stages" : `Show the thirteen stages`}
          </button>

          {expanded ? (
            <ol className="domain-pack-stages" id="rfp-stage-list">
              {pack.stages.map((stage) => (
                <li key={stage.id}>
                  <div className="stage-headline">
                    <code>{stage.id}</code>
                    <strong>{stage.name.replaceAll("_", " ")}</strong>
                  </div>
                  <p>{stage.description}</p>
                  <p className="stage-gate">
                    <span className={stage.gateFailClosed ? "gate-closed" : "gate-open"}>
                      {stage.gateFailClosed ? "Fails closed" : "Fails open"}
                    </span>
                    <code>{stage.gateName}</code> — {stage.gateDescription}
                  </p>
                </li>
              ))}
            </ol>
          ) : null}

          <p className="domain-pack-provenance">
            <small>Pack identity <code>{pack.id}</code> · schema {pack.schemaVersion}</small>
          </p>
        </div>
      ) : null}
    </section>
  );
}
