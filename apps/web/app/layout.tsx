import type { Metadata } from "next";
import type { ReactNode } from "react";

import "./globals.css";

export const metadata: Metadata = {
  title: "Prompt Operations Workbench",
  description: "A private workspace for governed prompts, explainable workflows, and consent-bound provider dispatch.",
};

export default function RootLayout({ children }: Readonly<{ children: ReactNode }>) {
  return (
    <html lang="en">
      <body>
        <a className="skip-link" href="#main-content">
          Skip to main content
        </a>
        <header className="app-header">
          <div className="brand-lockup" aria-label="Prompt Operations Workbench">
            <span className="brand-mark" aria-hidden="true">
              P
            </span>
            <span>
              <strong>POW</strong>
              <small>Prompt Operations Workbench</small>
            </span>
          </div>
          <div className="local-pill" title="Prompt previews and workflow simulations stay local; no provider connection or telemetry is enabled">
            <span className="status-dot" aria-hidden="true" />
            Local only
          </div>
        </header>
        {children}
      </body>
    </html>
  );
}
