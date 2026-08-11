import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const SCAN_ROOTS = ["packages", "apps"];
const NON_DRAFT_STATE_PATTERN = /state:\s*"(candidate|canonical|archived)"/g;
const EXCLUDED_DIR_NAMES = new Set(["node_modules", ".next", "dist", "build", ".turbo", ".git"]);

function walk(dir: string, files: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (EXCLUDED_DIR_NAMES.has(entry)) continue;
    const full = join(dir, entry);
    const stats = statSync(full);
    if (stats.isDirectory()) { walk(full, files); continue; }
    if (/\.(ts|tsx)$/.test(entry) && !/\.test\.tsx?$/.test(entry)) files.push(full);
  }
  return files;
}

/**
 * M6's own plan named this "one of the two tests that matter most" and it was never built (M7
 * audit finding R10). It scans every non-test .ts/.tsx file under packages/ and apps/ for a literal
 * non-draft prompt_versions.state assignment and asserts the file -> match-count map equals a
 * pinned allowlist. Any new code path that writes (or even types) a non-draft state — accidentally
 * or otherwise — changes this map and fails the test. That is the point: authority to promote must
 * never be gained merely by changing application code (see SECURITY.md's write-authority claim).
 *
 * This is a coarse text tripwire, not an AST analysis — it deliberately also catches the type alias
 * declaring the shape callers must supply (see the index.ts entry below), not only literal writes.
 * A change to either count demands a human look at exactly what changed and why, which is the
 * intended friction.
 */
describe("write-authority allowlist (T2)", () => {
  it("only two files in the entire repository ever reference a non-draft prompt_versions.state, at a pinned count each", () => {
    const files = SCAN_ROOTS.flatMap((root) => walk(join(REPO_ROOT, root)));
    const counts: Record<string, number> = {};
    for (const file of files) {
      const text = readFileSync(file, "utf8");
      const matches = text.match(NON_DRAFT_STATE_PATTERN);
      if (matches && matches.length > 0) {
        const relative = file.slice(REPO_ROOT.length).replace(/\\/g, "/");
        counts[relative] = matches.length;
      }
    }
    expect(counts).toEqual({
      // The NonDraftPromptOptions type alias — declares the option shape a non-draft write must
      // supply (and that the DB trigger then enforces); not itself a write.
      "packages/storage-sqlite/src/index.ts": 1,
      // recordPromotion + recordRollback — the only two places in the codebase that ever append a
      // prompt_versions row with a non-draft state. See optimizer.ts's own class-level doc comment.
      "packages/storage-sqlite/src/optimizer.ts": 2,
    });
  });
});
