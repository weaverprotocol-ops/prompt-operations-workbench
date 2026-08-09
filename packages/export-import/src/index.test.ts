import { Buffer } from "node:buffer";

import { hashBytes } from "@pow/domain";
import { describe, expect, it } from "vitest";

import {
  PortableBundleError,
  createHumanReadableExports,
  createPortableBundle,
  importPortableBundle,
  type PortableBundleSource,
} from "./index.js";

function fixture(): PortableBundleSource {
  const bytes = Buffer.from("context bytes", "utf8");
  return {
    rootWorkspaceId: "workspace-1",
    entities: [
      { kind: "project", id: "project-1", parentId: "workspace-1", sensitivity: "internal", value: { title: "Project", state: "canonical" } },
      { kind: "workspace", id: "workspace-1", sensitivity: "internal", value: { name: "Local" } },
    ],
    artifacts: [{ hash: hashBytes(bytes), mediaType: "text/plain", sensitivity: "internal", bytesBase64: bytes.toString("base64") }],
  };
}

describe("portable bundles", () => {
  it("is deterministic, hash-bound, and imports every entity as draft evidence", () => {
    const first = createPortableBundle(fixture());
    const reversed = fixture();
    const second = createPortableBundle({ ...reversed, entities: [...reversed.entities].reverse() });
    expect(second.json).toBe(first.json);

    const imported = importPortableBundle(first.json);
    expect(imported.sourceHash).toBe(first.bundle.contentHash);
    expect(imported.entities).toHaveLength(2);
    expect(imported.entities.every((entity) => entity.state === "draft" && entity.importTrust === "evidence_only")).toBe(true);
    expect(imported.entities.find((entity) => entity.id === "project-1")?.value.state).toBe("draft");
  });

  it("rejects secret/authority fields, tampering, unknown fields, and missing parents", () => {
    const withSecret = fixture();
    expect(() => createPortableBundle({
      ...withSecret,
      entities: [{ kind: "workspace", id: "workspace-1", sensitivity: "restricted", value: { apiKey: "secret" } }],
    })).toThrowError(PortableBundleError);

    const valid = createPortableBundle(fixture());
    const tampered = JSON.parse(valid.json) as Record<string, unknown>;
    tampered.rootWorkspaceId = "other";
    expect(() => importPortableBundle(JSON.stringify(tampered))).toThrowError();

    const unknown = JSON.parse(valid.json) as Record<string, unknown>;
    unknown.unexpected = true;
    expect(() => importPortableBundle(JSON.stringify(unknown))).toThrowError(/envelope/);

    expect(() => createPortableBundle({
      rootWorkspaceId: "workspace-1",
      entities: [{ kind: "workspace", id: "workspace-1", parentId: "missing", sensitivity: "public", value: {} }],
      artifacts: [],
    })).toThrowError(/missing parent/);
  });

  it("rejects artifact byte tampering", () => {
    const source = fixture();
    expect(() => createPortableBundle({
      ...source,
      artifacts: [{ ...source.artifacts[0]!, bytesBase64: Buffer.from("different").toString("base64") }],
    })).toThrowError(/does not match/);
  });
});

describe("human-readable exports", () => {
  it("renders stable JSON, YAML, Markdown, and logical hash", () => {
    const first = createHumanReadableExports("Project #1\n", { z: 1, a: [true, "text"] });
    const second = createHumanReadableExports("Project #1\n", { z: 1, a: [true, "text"] });
    expect(first).toEqual(second);
    expect(first.json.indexOf('"a"')).toBeLessThan(first.json.indexOf('"z"'));
    expect(first.markdown).toContain("# Project  1");
    expect(first.yaml).toContain('"a":');
  });
});
