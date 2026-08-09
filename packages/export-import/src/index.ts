import { Buffer } from "node:buffer";

import { canonicalJson, contentHash, hashBytes, type JsonValue } from "@pow/domain";

export type PortableSensitivity = "public" | "internal" | "confidential" | "restricted";
export type PortableEntityKind =
  | "workspace"
  | "project"
  | "brief_revision"
  | "context_item_revision"
  | "context_pack_version"
  | "context_manifest"
  | "artifact"
  | "export_bundle";

export interface PortableEntity {
  readonly kind: PortableEntityKind;
  readonly id: string;
  readonly parentId?: string;
  readonly sensitivity: PortableSensitivity;
  readonly value: Readonly<Record<string, JsonValue>>;
}

export interface PortableArtifact {
  readonly hash: string;
  readonly mediaType: string;
  readonly sensitivity: PortableSensitivity;
  readonly bytesBase64: string;
}

export interface PortableBundleSource {
  readonly rootWorkspaceId: string;
  readonly entities: readonly PortableEntity[];
  readonly artifacts: readonly PortableArtifact[];
}

export interface PortableBundle {
  readonly formatVersion: "pow-portable-json-v1";
  readonly rootWorkspaceId: string;
  readonly entities: readonly PortableEntity[];
  readonly artifacts: readonly PortableArtifact[];
  readonly contentHash: string;
}

export interface DraftImportedEntity extends PortableEntity {
  readonly importTrust: "evidence_only";
  readonly state: "draft";
}

export interface DraftImport {
  readonly sourceHash: string;
  readonly rootWorkspaceId: string;
  readonly entities: readonly DraftImportedEntity[];
  readonly artifacts: readonly PortableArtifact[];
}

export class PortableBundleError extends Error {
  public constructor(
    public readonly code:
      | "BUNDLE_TOO_LARGE"
      | "INVALID_JSON"
      | "INVALID_SCHEMA"
      | "FORBIDDEN_AUTHORITY"
      | "HASH_MISMATCH"
      | "DUPLICATE_ID"
      | "MISSING_REFERENCE",
    message: string,
  ) {
    super(message);
    this.name = "PortableBundleError";
  }
}

const SENSITIVITIES = new Set<PortableSensitivity>(["public", "internal", "confidential", "restricted"]);
const ENTITY_KINDS = new Set<PortableEntityKind>([
  "workspace",
  "project",
  "brief_revision",
  "context_item_revision",
  "context_pack_version",
  "context_manifest",
  "artifact",
  "export_bundle",
]);
const FORBIDDEN_KEY_PARTS = ["secret", "credential", "apikey", "password", "providerconfig"] as const;
const MAXIMUM_BUNDLE_BYTES = 512 * 1024 * 1024;
const MAXIMUM_ENTITIES = 100_000;
const MAXIMUM_ARTIFACTS = 10_000;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value) as object | null;
  return prototype === Object.prototype || prototype === null;
}

function exactKeys(value: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []): boolean {
  const accepted = new Set([...required, ...optional]);
  return required.every((key) => Object.hasOwn(value, key)) && Object.keys(value).every((key) => accepted.has(key));
}

function assertJsonValue(value: unknown, path = "$"): asserts value is JsonValue {
  if (value === null || typeof value === "string" || typeof value === "boolean") return;
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) throw new PortableBundleError("INVALID_SCHEMA", `${path} contains a non-safe integer.`);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertJsonValue(item, `${path}[${String(index)}]`));
    return;
  }
  if (!isPlainObject(value)) throw new PortableBundleError("INVALID_SCHEMA", `${path} is not portable JSON.`);
  for (const [key, child] of Object.entries(value)) {
    if (key === "__proto__" || key === "prototype" || key === "constructor") {
      throw new PortableBundleError("INVALID_SCHEMA", `${path} contains a prototype-mutation key.`);
    }
    const normalizedKey = key.replaceAll(/[_-]/g, "").toLowerCase();
    if (FORBIDDEN_KEY_PARTS.some((part) => normalizedKey.includes(part))) {
      throw new PortableBundleError("FORBIDDEN_AUTHORITY", `${path}.${key} contains authority or secret material.`);
    }
    assertJsonValue(child, `${path}.${key}`);
  }
}

function demoteImportedAuthority(value: JsonValue): JsonValue {
  if (Array.isArray(value)) return value.map((child) => demoteImportedAuthority(child));
  if (value === null || typeof value !== "object") return value;
  const output: Record<string, JsonValue> = Object.create(null) as Record<string, JsonValue>;
  for (const [key, child] of Object.entries(value)) {
    const normalizedKey = key.replaceAll(/[_-]/g, "").toLowerCase();
    if (normalizedKey === "state" && child === "canonical") {
      output[key] = "draft";
    } else if (normalizedKey === "approvalstate" && child === "approved") {
      output[key] = "pending";
    } else if (normalizedKey === "canonical" && typeof child === "boolean") {
      output[key] = false;
    } else {
      output[key] = demoteImportedAuthority(child);
    }
  }
  return output;
}

function validateArtifact(value: unknown, path: string): PortableArtifact {
  if (!isPlainObject(value) || !exactKeys(value, ["hash", "mediaType", "sensitivity", "bytesBase64"])) {
    throw new PortableBundleError("INVALID_SCHEMA", `${path} is not a valid portable artifact.`);
  }
  const { hash, mediaType, sensitivity, bytesBase64 } = value;
  if (
    typeof hash !== "string" ||
    !/^[a-f0-9]{64}$/.test(hash) ||
    typeof mediaType !== "string" ||
    typeof sensitivity !== "string" ||
    !SENSITIVITIES.has(sensitivity as PortableSensitivity) ||
    typeof bytesBase64 !== "string" ||
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(bytesBase64)
  ) {
    throw new PortableBundleError("INVALID_SCHEMA", `${path} contains invalid artifact fields.`);
  }
  const bytes = Buffer.from(bytesBase64, "base64");
  if (hashBytes(bytes) !== hash) throw new PortableBundleError("HASH_MISMATCH", `${path} content hash does not match its bytes.`);
  return { hash, mediaType, sensitivity: sensitivity as PortableSensitivity, bytesBase64 };
}

function validateEntity(value: unknown, path: string): PortableEntity {
  if (!isPlainObject(value) || !exactKeys(value, ["kind", "id", "sensitivity", "value"], ["parentId"])) {
    throw new PortableBundleError("INVALID_SCHEMA", `${path} is not a valid portable entity.`);
  }
  const { kind, id, parentId, sensitivity, value: entityValue } = value;
  if (
    typeof kind !== "string" ||
    !ENTITY_KINDS.has(kind as PortableEntityKind) ||
    typeof id !== "string" ||
    id.length === 0 ||
    (parentId !== undefined && typeof parentId !== "string") ||
    typeof sensitivity !== "string" ||
    !SENSITIVITIES.has(sensitivity as PortableSensitivity) ||
    !isPlainObject(entityValue)
  ) {
    throw new PortableBundleError("INVALID_SCHEMA", `${path} contains invalid entity fields.`);
  }
  assertJsonValue(entityValue, `${path}.value`);
  return {
    kind: kind as PortableEntityKind,
    id,
    ...(typeof parentId === "string" ? { parentId } : {}),
    sensitivity: sensitivity as PortableSensitivity,
    value: entityValue as Readonly<Record<string, JsonValue>>,
  };
}

function stableBundle(source: PortableBundleSource): Omit<PortableBundle, "contentHash"> {
  const entities = [...source.entities].sort((left, right) => left.kind.localeCompare(right.kind) || left.id.localeCompare(right.id));
  const artifacts = [...source.artifacts].sort((left, right) => left.hash.localeCompare(right.hash));
  return {
    formatVersion: "pow-portable-json-v1",
    rootWorkspaceId: source.rootWorkspaceId,
    entities,
    artifacts,
  };
}

export function createPortableBundle(source: PortableBundleSource): { readonly bundle: PortableBundle; readonly json: string } {
  const ids = new Set<string>();
  for (const [index, rawEntity] of source.entities.entries()) {
    const entity = validateEntity(rawEntity, `$.entities[${String(index)}]`);
    if (ids.has(entity.id)) throw new PortableBundleError("DUPLICATE_ID", `Duplicate entity ID: ${entity.id}.`);
    ids.add(entity.id);
  }
  const artifactHashes = new Set<string>();
  for (const [index, rawArtifact] of source.artifacts.entries()) {
    const artifact = validateArtifact(rawArtifact, `$.artifacts[${String(index)}]`);
    if (artifactHashes.has(artifact.hash)) throw new PortableBundleError("DUPLICATE_ID", `Duplicate artifact hash: ${artifact.hash}.`);
    artifactHashes.add(artifact.hash);
  }
  if (!ids.has(source.rootWorkspaceId)) {
    throw new PortableBundleError("MISSING_REFERENCE", "The root workspace is not included in the portable entity graph.");
  }
  for (const entity of source.entities) {
    if (entity.parentId !== undefined && !ids.has(entity.parentId)) {
      throw new PortableBundleError("MISSING_REFERENCE", `Entity ${entity.id} refers to a missing parent.`);
    }
  }
  const stable = stableBundle(source);
  const bundle = { ...stable, contentHash: contentHash(stable) } satisfies PortableBundle;
  return { bundle, json: canonicalJson(bundle) };
}

export function importPortableBundle(serialized: string): DraftImport {
  if (Buffer.byteLength(serialized, "utf8") > MAXIMUM_BUNDLE_BYTES) {
    throw new PortableBundleError("BUNDLE_TOO_LARGE", "Portable bundle exceeds the configured size limit.");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(serialized);
  } catch {
    throw new PortableBundleError("INVALID_JSON", "Portable bundle is not valid JSON.");
  }
  if (
    !isPlainObject(parsed) ||
    !exactKeys(parsed, ["formatVersion", "rootWorkspaceId", "entities", "artifacts", "contentHash"]) ||
    parsed.formatVersion !== "pow-portable-json-v1" ||
    typeof parsed.rootWorkspaceId !== "string" ||
    !Array.isArray(parsed.entities) ||
    !Array.isArray(parsed.artifacts) ||
    typeof parsed.contentHash !== "string" ||
    parsed.entities.length > MAXIMUM_ENTITIES ||
    parsed.artifacts.length > MAXIMUM_ARTIFACTS
  ) {
    throw new PortableBundleError("INVALID_SCHEMA", "Portable bundle envelope is invalid or unsupported.");
  }
  const entities = parsed.entities.map((entity, index) => validateEntity(entity, `$.entities[${String(index)}]`));
  const artifacts = parsed.artifacts.map((artifact, index) => validateArtifact(artifact, `$.artifacts[${String(index)}]`));
  const verified = createPortableBundle({ rootWorkspaceId: parsed.rootWorkspaceId, entities, artifacts }).bundle;
  if (verified.contentHash !== parsed.contentHash) {
    throw new PortableBundleError("HASH_MISMATCH", "Portable bundle manifest hash does not match its content.");
  }
  return {
    sourceHash: parsed.contentHash,
    rootWorkspaceId: parsed.rootWorkspaceId,
    entities: entities.map((entity) => ({
      ...entity,
      value: demoteImportedAuthority(entity.value) as Readonly<Record<string, JsonValue>>,
      importTrust: "evidence_only",
      state: "draft",
    })),
    artifacts,
  };
}

function yamlScalar(value: string): string {
  return JSON.stringify(value);
}

function toYaml(value: JsonValue, depth = 0): string {
  const indentation = "  ".repeat(depth);
  if (value === null || typeof value === "boolean" || typeof value === "number") return String(value);
  if (typeof value === "string") return yamlScalar(value);
  if (Array.isArray(value)) {
    if (value.length === 0) return "[]";
    return value.map((item) => `${indentation}- ${toYaml(item, depth + 1).trimStart()}`).join("\n");
  }
  const entries = Object.entries(value).sort(([left], [right]) => left.localeCompare(right));
  if (entries.length === 0) return "{}";
  return entries
    .map(([key, child]) => {
      const rendered = toYaml(child, depth + 1);
      return typeof child === "object" && child !== null && (Array.isArray(child) ? child.length > 0 : Object.keys(child).length > 0)
        ? `${indentation}${yamlScalar(key)}:\n${rendered}`
        : `${indentation}${yamlScalar(key)}: ${rendered}`;
    })
    .join("\n");
}

export function createHumanReadableExports(title: string, value: JsonValue): {
  readonly json: string;
  readonly yaml: string;
  readonly markdown: string;
  readonly contentHash: string;
} {
  assertJsonValue(value);
  const json = canonicalJson(value);
  const yaml = `${toYaml(value)}\n`;
  const markdown = `# ${title.replaceAll(/[\r\n#]/g, " ").trim()}\n\n\`\`\`json\n${json}\n\`\`\`\n`;
  return { json, yaml, markdown, contentHash: contentHash(value) };
}
