import { describe, expect, it } from "vitest";

import {
  canonicalJson,
  contentHash,
  ContextManifestSchema,
  makeContextManifest,
  newId,
  ProjectBriefRevisionSchema,
} from "./index";

describe("canonical JSON", () => {
  it("matches the existing Python canonicalization profile", () => {
    const value = { unicode: "café", b: 1, a: [3, 2, 1], nested: { z: true, a: null } };
    expect(canonicalJson(value)).toBe(
      '{"a":[3,2,1],"b":1,"nested":{"a":null,"z":true},"unicode":"café"}',
    );
    expect(contentHash(value)).toBe("b0fa3e784b4723d9f65115f9de2aa281a89206fd5f1cfc5bf01510dcb0d2e989");
  });

  it.each([1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1])(
    "rejects a non-canonical number: %s",
    (value) => expect(() => canonicalJson({ value })).toThrow(TypeError),
  );

  it("rejects unsupported and cyclic values", () => {
    expect(() => canonicalJson({ value: undefined })).toThrow(TypeError);
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(() => canonicalJson(cyclic)).toThrow(/cycles/);
  });
});

describe("strict immutable contracts", () => {
  it("rejects unknown fields and a false brief hash", () => {
    const payload = {
      title: "Review",
      subject: "A subject",
      desiredOutcome: "A reliable answer",
      audience: null,
      deliverableType: null,
      deadline: null,
      importance: "normal",
      constraints: [],
      sensitivity: "internal",
      successCriteria: [],
      knownFacts: [],
      assumptions: [],
      unknowns: [],
      sourceRefs: [],
    };
    const result = ProjectBriefRevisionSchema.safeParse({
      id: newId(),
      projectId: newId(),
      revision: 1,
      schemaVersion: "1.0.0",
      createdAt: "2026-08-08T12:00:00.000Z",
      createdBy: "local_user",
      parentVersionId: null,
      changeNote: "Initial brief",
      payload,
      contentHash: "0".repeat(64),
      unexpected: true,
    });
    expect(result.success).toBe(false);
  });

  it("hash-binds a context manifest while excluding its timestamp", () => {
    const itemRevisionId = newId();
    const excerptArtifactId = newId();
    const identity = {
      schemaVersion: "1.0.0",
      contextPackVersionId: newId(),
      items: [{
        itemRevisionId,
        artifactHash: "1".repeat(64),
        approvedExcerptArtifactId: excerptArtifactId,
        approvedExcerptHash: "2".repeat(64),
        sensitivity: "internal" as const,
        tokenEstimate: 12,
        redactions: [],
        order: 0,
      }],
      totalTokenEstimate: 12,
    };
    const first = makeContextManifest(identity, "local_user", "2026-08-08T12:00:00.000Z");
    const second = makeContextManifest(identity, "local_user", "2026-08-09T12:00:00.000Z");
    expect(first.id).toBe(second.id);
    expect(ContextManifestSchema.parse(first)).toEqual(first);
  });
});
