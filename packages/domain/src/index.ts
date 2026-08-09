import { createHash } from "node:crypto";
import { v7 as uuidv7 } from "uuid";
import { z } from "zod";

export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue };

const compareCodePoints = (left: string, right: string): number => {
  const a = Array.from(left, (character) => character.codePointAt(0) ?? 0);
  const b = Array.from(right, (character) => character.codePointAt(0) ?? 0);
  for (let index = 0; index < Math.min(a.length, b.length); index += 1) {
    const delta = (a[index] ?? 0) - (b[index] ?? 0);
    if (delta !== 0) return delta;
  }
  return a.length - b.length;
};

const assertValidString = (value: string): void => {
  for (let index = 0; index < value.length; index += 1) {
    const unit = value.charCodeAt(index);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (next < 0xdc00 || next > 0xdfff) {
        throw new TypeError("canonical JSON rejects unpaired UTF-16 surrogates");
      }
      index += 1;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      throw new TypeError("canonical JSON rejects unpaired UTF-16 surrogates");
    }
  }
};

const serializeCanonical = (value: unknown, ancestors: Set<object>): string => {
  if (value === null) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "string") {
    assertValidString(value);
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) {
      throw new TypeError("canonical JSON accepts only safe integers; use scaled integers or decimal strings");
    }
    return Object.is(value, -0) ? "0" : String(value);
  }
  if (typeof value !== "object") {
    throw new TypeError(`unsupported canonical JSON value: ${typeof value}`);
  }
  if (ancestors.has(value)) throw new TypeError("canonical JSON rejects cycles");
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      return `[${value.map((item) => serializeCanonical(item, ancestors)).join(",")}]`;
    }
    const prototype = Object.getPrototypeOf(value) as object | null;
    if (prototype !== Object.prototype && prototype !== null) {
      throw new TypeError("canonical JSON accepts only plain objects");
    }
    const record = value as Record<string, unknown>;
    const entries = Object.keys(record)
      .sort(compareCodePoints)
      .map((key) => {
        assertValidString(key);
        return `${JSON.stringify(key)}:${serializeCanonical(record[key], ancestors)}`;
      });
    return `{${entries.join(",")}}`;
  } finally {
    ancestors.delete(value);
  }
};

export const canonicalJson = (value: unknown): string => serializeCanonical(value, new Set());

export const contentHash = (value: unknown): string =>
  createHash("sha256").update(canonicalJson(value), "utf8").digest("hex");

export const hashBytes = (value: Uint8Array): string =>
  createHash("sha256").update(value).digest("hex");

export const newId = (): string => uuidv7();
export const nowInstant = (): string => new Date().toISOString();

export const IdSchema = z.string().regex(
  /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  "expected a lowercase UUIDv7",
);
export const ContentHashSchema = z.string().regex(/^[0-9a-f]{64}$/, "expected a lowercase SHA-256 hash");
export const InstantSchema = z.string().regex(
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/,
  "expected a millisecond-precision UTC instant",
);
export const SchemaVersionSchema = z.string().regex(/^\d+\.\d+\.\d+$/);
export const SensitivitySchema = z.enum(["public", "internal", "confidential", "restricted"]);
export const ActorSchema = z.enum(["local_user", "system"]);
export const JsonValueSchema: z.ZodType<JsonValue> = z.lazy(() =>
  z.union([
    z.null(),
    z.boolean(),
    z.number().safe().int(),
    z.string(),
    z.array(JsonValueSchema),
    z.record(z.string(), JsonValueSchema),
  ]),
);

const VersionMetadataShape = {
  schemaVersion: SchemaVersionSchema,
  createdAt: InstantSchema,
  createdBy: ActorSchema,
  parentVersionId: IdSchema.nullable(),
  changeNote: z.string().trim().min(1).max(500),
} as const;

export const WorkspaceSchema = z.object({
  id: IdSchema,
  name: z.string().trim().min(1).max(120),
  currentSettingsRevisionId: IdSchema.nullable(),
  rowVersion: z.number().int().nonnegative(),
  createdAt: InstantSchema,
  updatedAt: InstantSchema,
}).strict();
export type Workspace = z.infer<typeof WorkspaceSchema>;

export const WorkspaceSettingsRevisionSchema = z.object({
  id: IdSchema,
  workspaceId: IdSchema,
  ...VersionMetadataShape,
  settings: z.object({
    rawResponseRetention: z.enum(["forbidden", "redacted", "allowed"]),
    defaultSensitivity: SensitivitySchema,
    providerSecretRefs: z.array(z.string().trim().min(1).max(120)),
  }).strict(),
  contentHash: ContentHashSchema,
}).strict();
export type WorkspaceSettingsRevision = z.infer<typeof WorkspaceSettingsRevisionSchema>;

export const ProjectBriefPayloadSchema = z.object({
  title: z.string().trim().min(1).max(200),
  subject: z.string().trim().min(1).max(2_000),
  desiredOutcome: z.string().trim().min(1).max(10_000),
  audience: z.string().trim().max(2_000).nullable(),
  deliverableType: z.string().trim().max(200).nullable(),
  deadline: z.string().trim().max(100).nullable(),
  importance: z.enum(["low", "normal", "high", "critical"]),
  constraints: z.array(z.string().trim().min(1).max(2_000)),
  sensitivity: SensitivitySchema,
  successCriteria: z.array(z.string().trim().min(1).max(2_000)),
  knownFacts: z.array(z.string().trim().min(1).max(4_000)),
  assumptions: z.array(z.string().trim().min(1).max(4_000)),
  unknowns: z.array(z.string().trim().min(1).max(2_000)),
  sourceRefs: z.array(IdSchema),
}).strict();
export type ProjectBriefPayload = z.infer<typeof ProjectBriefPayloadSchema>;

export const ProjectSchema = z.object({
  id: IdSchema,
  workspaceId: IdSchema,
  title: z.string().trim().min(1).max(200),
  lifecycle: z.enum(["active", "archived"]),
  currentBriefRevisionId: IdSchema.nullable(),
  rowVersion: z.number().int().nonnegative(),
  createdAt: InstantSchema,
  updatedAt: InstantSchema,
}).strict();
export type Project = z.infer<typeof ProjectSchema>;

export const ProjectBriefRevisionSchema = z.object({
  id: IdSchema,
  projectId: IdSchema,
  revision: z.number().int().positive(),
  ...VersionMetadataShape,
  payload: ProjectBriefPayloadSchema,
  contentHash: ContentHashSchema,
}).strict().superRefine((revision, context) => {
  if (contentHash(revision.payload) !== revision.contentHash) {
    context.addIssue({ code: "custom", path: ["contentHash"], message: "brief content hash mismatch" });
  }
});
export type ProjectBriefRevision = z.infer<typeof ProjectBriefRevisionSchema>;

export const ContextItemSchema = z.object({
  id: IdSchema,
  projectId: IdSchema,
  name: z.string().trim().min(1).max(200),
  currentRevisionId: IdSchema,
  rowVersion: z.number().int().nonnegative(),
  createdAt: InstantSchema,
  updatedAt: InstantSchema,
}).strict();
export type ContextItem = z.infer<typeof ContextItemSchema>;

const ContextItemRevisionMetadataShape = {
  originalArtifactId: IdSchema,
  extractedArtifactId: IdSchema,
  originalHash: ContentHashSchema,
  extractedHash: ContentHashSchema,
  parserId: z.string().trim().min(1).max(100),
  parserVersion: z.string().trim().min(1).max(100),
  sourceQuality: z.enum(["primary", "secondary", "user_asserted", "generated", "unknown"]),
  confidenceBps: z.number().int().min(0).max(10_000).nullable(),
  sensitivity: SensitivitySchema,
  trust: z.enum(["control", "user_requirement", "source_data", "tool_output", "generated_proposal"]),
  relevanceTags: z.array(z.string().trim().min(1).max(100)),
  injectionFlags: z.array(z.string().trim().min(1).max(200)),
  warnings: z.array(z.string().trim().min(1).max(1_000)),
} as const;

export const ContextNoteMetadataSchema = z.object({
  schemaVersion: SchemaVersionSchema,
  sourceKind: z.literal("note"),
  sourceLocator: z.null(),
  ...ContextItemRevisionMetadataShape,
}).strict();
export type ContextNoteMetadata = z.infer<typeof ContextNoteMetadataSchema>;

export const ContextFileMetadataSchema = z.object({
  schemaVersion: SchemaVersionSchema,
  sourceKind: z.literal("file"),
  sourceLocator: z.string().trim().min(1).max(4_000),
  ...ContextItemRevisionMetadataShape,
}).strict();
export type ContextFileMetadata = z.infer<typeof ContextFileMetadataSchema>;

const OtherContextMetadataSchema = z.object({
  schemaVersion: SchemaVersionSchema,
  sourceKind: z.enum(["url_metadata", "fact", "prior_output", "instruction", "example"]),
  sourceLocator: z.string().max(4_000).nullable(),
  ...ContextItemRevisionMetadataShape,
}).strict();

export const ContextItemRevisionMetadataSchema = z.union([
  ContextNoteMetadataSchema,
  ContextFileMetadataSchema,
  OtherContextMetadataSchema,
]);
export type ContextItemRevisionMetadata = z.infer<typeof ContextItemRevisionMetadataSchema>;

export const ContextItemRevisionSchema = z.object({
  id: IdSchema,
  itemId: IdSchema,
  revision: z.number().int().positive(),
  schemaVersion: SchemaVersionSchema,
  sourceKind: z.enum(["note", "file", "url_metadata", "fact", "prior_output", "instruction", "example"]),
  sourceLocator: z.string().max(4_000).nullable(),
  ...ContextItemRevisionMetadataShape,
  contentHash: ContentHashSchema,
  createdAt: InstantSchema,
  createdBy: ActorSchema,
}).strict().superRefine((revision, context) => {
  const { id: _id, itemId: _itemId, revision: _revision, contentHash: expected, createdAt: _createdAt,
    createdBy: _createdBy, ...metadata } = revision;
  const parsed = ContextItemRevisionMetadataSchema.safeParse(metadata);
  if (!parsed.success) {
    context.addIssue({ code: "custom", path: ["sourceKind"], message: "invalid context revision metadata" });
  } else if (contentHash(parsed.data) !== expected) {
    context.addIssue({ code: "custom", path: ["contentHash"], message: "context revision hash mismatch" });
  }
});
export type ContextItemRevision = z.infer<typeof ContextItemRevisionSchema>;

export const ContextPackVersionItemSchema = z.object({
  itemRevisionId: IdSchema,
  order: z.number().int().nonnegative(),
  approvalState: z.enum(["approved", "pending", "excluded"]),
}).strict();
export type ContextPackVersionItem = z.infer<typeof ContextPackVersionItemSchema>;

export const ContextPackVersionItemsSchema = z.array(ContextPackVersionItemSchema).superRefine((items, context) => {
  const ids = new Set<string>();
  for (const [index, item] of items.entries()) {
    if (item.order !== index) {
      context.addIssue({ code: "custom", path: [index, "order"], message: "pack item order must be contiguous" });
    }
    if (ids.has(item.itemRevisionId)) {
      context.addIssue({ code: "custom", path: [index, "itemRevisionId"], message: "duplicate item revision" });
    }
    ids.add(item.itemRevisionId);
  }
});

export const ContextPackSchema = z.object({
  id: IdSchema,
  projectId: IdSchema,
  name: z.string().trim().min(1).max(200),
  currentVersionId: IdSchema,
  rowVersion: z.number().int().nonnegative(),
  createdAt: InstantSchema,
  updatedAt: InstantSchema,
}).strict();
export type ContextPack = z.infer<typeof ContextPackSchema>;

export const ContextPackVersionSchema = z.object({
  id: IdSchema,
  packId: IdSchema,
  revision: z.number().int().positive(),
  ...VersionMetadataShape,
  items: ContextPackVersionItemsSchema,
  contentHash: ContentHashSchema,
}).strict().superRefine((version, context) => {
  if (contentHash(version.items) !== version.contentHash) {
    context.addIssue({ code: "custom", path: ["contentHash"], message: "context pack version hash mismatch" });
  }
});
export type ContextPackVersion = z.infer<typeof ContextPackVersionSchema>;

export const ContextItemDeletionConfirmationSchema = z.object({
  itemId: IdSchema,
  expectedRowVersion: z.number().int().nonnegative(),
  confirmationToken: z.string().min(1).max(200),
}).strict();
export type ContextItemDeletionConfirmation = z.infer<typeof ContextItemDeletionConfirmationSchema>;

export const RedactionSchema = z.object({
  id: IdSchema,
  sourceArtifactHash: ContentHashSchema,
  startOffset: z.number().int().nonnegative(),
  endOffset: z.number().int().positive(),
  replacement: z.string().max(200),
  reason: z.string().trim().max(500).nullable(),
}).strict().refine((value) => value.endOffset > value.startOffset, {
  path: ["endOffset"],
  message: "redaction end must follow start",
});
export type Redaction = z.infer<typeof RedactionSchema>;

export const ContextManifestItemSchema = z.object({
  itemRevisionId: IdSchema,
  artifactHash: ContentHashSchema,
  approvedExcerptArtifactId: IdSchema,
  approvedExcerptHash: ContentHashSchema,
  sensitivity: SensitivitySchema,
  tokenEstimate: z.number().int().nonnegative(),
  redactions: z.array(RedactionSchema),
  order: z.number().int().nonnegative(),
}).strict();
export type ContextManifestItem = z.infer<typeof ContextManifestItemSchema>;

export const ContextManifestIdentitySchema = z.object({
  schemaVersion: SchemaVersionSchema,
  contextPackVersionId: IdSchema,
  items: z.array(ContextManifestItemSchema),
  totalTokenEstimate: z.number().int().nonnegative(),
}).strict();
export type ContextManifestIdentity = z.infer<typeof ContextManifestIdentitySchema>;
export const ContextManifestSchema = ContextManifestIdentitySchema.extend({
  id: ContentHashSchema,
  createdAt: InstantSchema,
  createdBy: ActorSchema,
}).strict().superRefine((manifest, context) => {
  const identity: ContextManifestIdentity = {
    schemaVersion: manifest.schemaVersion,
    contextPackVersionId: manifest.contextPackVersionId,
    items: manifest.items,
    totalTokenEstimate: manifest.totalTokenEstimate,
  };
  if (contentHash(identity) !== manifest.id) {
    context.addIssue({ code: "custom", path: ["id"], message: "manifest content hash mismatch" });
  }
});
export type ContextManifest = z.infer<typeof ContextManifestSchema>;

export const ArtifactSchema = z.object({
  id: IdSchema,
  workspaceId: IdSchema,
  projectId: IdSchema.nullable(),
  blobHash: ContentHashSchema,
  byteSize: z.number().int().nonnegative().safe(),
  mediaType: z.string().trim().min(1).max(200),
  kind: z.string().trim().min(1).max(100),
  sensitivity: SensitivitySchema,
  provenance: z.record(z.string(), JsonValueSchema),
  createdAt: InstantSchema,
  createdBy: ActorSchema,
}).strict();
export type Artifact = z.infer<typeof ArtifactSchema>;

export const ExportBundleItemSchema = z.object({
  logicalPath: z.string().trim().min(1).max(500),
  artifactId: IdSchema,
  artifactHash: ContentHashSchema,
  byteSize: z.number().int().nonnegative().safe(),
  mediaType: z.string().trim().min(1).max(200),
  sensitivity: SensitivitySchema,
  order: z.number().int().nonnegative(),
}).strict();
export const ExportBundleIdentitySchema = z.object({
  schemaVersion: SchemaVersionSchema,
  workspaceId: IdSchema,
  projectId: IdSchema.nullable(),
  items: z.array(ExportBundleItemSchema),
}).strict();
export const ExportBundleSchema = ExportBundleIdentitySchema.extend({
  id: ContentHashSchema,
  manifestArtifactId: IdSchema,
  createdAt: InstantSchema,
  createdBy: ActorSchema,
}).strict();
export type ExportBundle = z.infer<typeof ExportBundleSchema>;

export const AuditEventSchema = z.object({
  id: IdSchema,
  sequence: z.number().int().positive().nullable(),
  workspaceId: IdSchema,
  projectId: IdSchema.nullable(),
  eventType: z.string().trim().min(1).max(120),
  actor: ActorSchema,
  subjectType: z.string().trim().min(1).max(120),
  subjectId: z.string().trim().min(1).max(200),
  subjectHash: ContentHashSchema.nullable(),
  safeDetails: z.record(z.string(), JsonValueSchema),
  createdAt: InstantSchema,
}).strict();
export type AuditEvent = z.infer<typeof AuditEventSchema>;

export const makeContextManifest = (
  identityInput: ContextManifestIdentity,
  actor: z.infer<typeof ActorSchema> = "local_user",
  createdAt = nowInstant(),
): ContextManifest => {
  const identity = ContextManifestIdentitySchema.parse(identityInput);
  const seenOrders = new Set<number>();
  for (const item of identity.items) {
    if (seenOrders.has(item.order)) throw new TypeError(`duplicate manifest order: ${item.order}`);
    seenOrders.add(item.order);
  }
  if (identity.items.some((item) => item.tokenEstimate < 0)) throw new TypeError("negative token estimate");
  const expectedTotal = identity.items.reduce((total, item) => total + item.tokenEstimate, 0);
  if (identity.totalTokenEstimate !== expectedTotal) throw new TypeError("manifest token total mismatch");
  return ContextManifestSchema.parse({ ...identity, id: contentHash(identity), createdAt, createdBy: actor });
};
