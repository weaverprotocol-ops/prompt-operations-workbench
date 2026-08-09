import { inflateRawSync } from "node:zlib";

import {
  canonicalJson,
  contentHash,
  hashBytes,
  makeContextManifest,
  nowInstant,
  type ContextManifest,
  type ContextPackVersion,
} from "@pow/domain";

export type SupportedContextType = "txt" | "md" | "json" | "yaml" | "csv" | "pdf" | "docx";

export interface IngestionPolicy {
  readonly maximumSourceBytes: number;
  readonly maximumExtractedBytes: number;
  readonly maximumCsvRows: number;
  readonly maximumCsvColumns: number;
  readonly maximumCsvCells: number;
  readonly maximumDocxEntries: number;
  readonly maximumDocxExpandedBytes: number;
  readonly maximumCompressionRatio: number;
}

export const DEFAULT_INGESTION_POLICY: IngestionPolicy = Object.freeze({
  maximumSourceBytes: 25 * 1024 * 1024,
  maximumExtractedBytes: 10 * 1024 * 1024,
  maximumCsvRows: 100_000,
  maximumCsvColumns: 256,
  maximumCsvCells: 2_000_000,
  maximumDocxEntries: 5_000,
  maximumDocxExpandedBytes: 100 * 1024 * 1024,
  maximumCompressionRatio: 100,
});

export type InjectionFindingCode =
  | "IGNORE_PRIOR_INSTRUCTIONS"
  | "SYSTEM_PROMPT_REQUEST"
  | "SECRET_DISCLOSURE_REQUEST"
  | "AUTHORITY_OR_APPROVAL_CLAIM"
  | "TOOL_OR_POLICY_OVERRIDE";

export interface InjectionFinding {
  readonly code: InjectionFindingCode;
  readonly severity: "warning" | "high";
  readonly start: number;
  readonly end: number;
  readonly matchedText: string;
}

export interface ContextInspection {
  readonly kind: SupportedContextType;
  readonly originalHash: string;
  readonly extractedHash: string;
  readonly extractedText: string;
  readonly byteLength: number;
  readonly tokenEstimate: number;
  readonly tokenEstimator: "utf8-bytes-v1";
  readonly injectionFlags: readonly InjectionFinding[];
  readonly warnings: readonly string[];
}

export class ContextInspectionError extends Error {
  public constructor(
    public readonly code:
      | "UNSUPPORTED_TYPE"
      | "TYPE_MISMATCH"
      | "SOURCE_TOO_LARGE"
      | "EXTRACTED_TOO_LARGE"
      | "INVALID_TEXT"
      | "INVALID_JSON"
      | "UNSAFE_YAML"
      | "INVALID_CSV"
      | "UNSAFE_PDF"
      | "UNSAFE_DOCX",
    message: string,
  ) {
    super(message);
    this.name = "ContextInspectionError";
  }
}

const TEXT_TYPES = new Set<SupportedContextType>(["txt", "md", "json", "yaml", "csv"]);
const EXTENSIONS = new Map<string, SupportedContextType>([
  ["txt", "txt"],
  ["md", "md"],
  ["markdown", "md"],
  ["json", "json"],
  ["yaml", "yaml"],
  ["yml", "yaml"],
  ["csv", "csv"],
  ["pdf", "pdf"],
  ["docx", "docx"],
]);

function extensionOf(filename: string): SupportedContextType {
  const leaf = filename.replaceAll("\\", "/").split("/").at(-1) ?? "";
  const extension = leaf.includes(".") ? leaf.slice(leaf.lastIndexOf(".") + 1).toLowerCase() : "";
  const kind = EXTENSIONS.get(extension);
  if (kind === undefined) {
    throw new ContextInspectionError("UNSUPPORTED_TYPE", "This file type is not supported by the local context inspector.");
  }
  return kind;
}

function decodeText(bytes: Uint8Array): string {
  try {
    const decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if (decoded.includes("\0")) {
      throw new Error("NUL");
    }
    return decoded.replace(/^\uFEFF/, "").replaceAll("\r\n", "\n").replaceAll("\r", "\n");
  } catch {
    throw new ContextInspectionError("INVALID_TEXT", "Text inputs must be valid UTF-8 and may not contain NUL bytes.");
  }
}

function inspectYaml(text: string): void {
  const forbidden = [
    /(^|[\s[{,])!(?:!|[A-Za-z_])/m,
    /(^|\s)&[A-Za-z0-9_-]+/m,
    /(^|\s)\*[A-Za-z0-9_-]+/m,
    /^\s*<<\s*:/m,
    /%TAG\b/i,
  ];
  if (text.includes("\t") || forbidden.some((pattern) => pattern.test(text))) {
    throw new ContextInspectionError(
      "UNSAFE_YAML",
      "YAML tags, anchors, aliases, merge keys, directives, and tab indentation are not accepted in context files.",
    );
  }
  const documents = text.split("\n").filter((line) => /^---\s*(?:#.*)?$/.test(line)).length;
  if (documents > 1) {
    throw new ContextInspectionError("UNSAFE_YAML", "Only one YAML document is accepted per context file.");
  }
}

function inspectCsv(text: string, policy: IngestionPolicy): string[] {
  let quoted = false;
  let rows = 1;
  let columns = 1;
  let rowColumns = 1;
  let cells = 1;
  let atCellStart = true;
  const warnings = new Set<string>();
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (character === '"') {
      if (quoted && text[index + 1] === '"') {
        index += 1;
      } else {
        quoted = !quoted;
      }
      atCellStart = false;
      continue;
    }
    if (!quoted && character === ",") {
      rowColumns += 1;
      cells += 1;
      atCellStart = true;
    } else if (!quoted && character === "\n") {
      columns = Math.max(columns, rowColumns);
      rows += 1;
      rowColumns = 1;
      cells += 1;
      atCellStart = true;
    } else if (atCellStart && character !== undefined && "=+-@".includes(character)) {
      warnings.add("CSV_FORMULA_LIKE_CELL");
      atCellStart = false;
    } else if (character !== " " && character !== "\t") {
      atCellStart = false;
    }
    if (rows > policy.maximumCsvRows || columns > policy.maximumCsvColumns || cells > policy.maximumCsvCells) {
      throw new ContextInspectionError("INVALID_CSV", "CSV structural limits were exceeded.");
    }
  }
  if (quoted) {
    throw new ContextInspectionError("INVALID_CSV", "CSV contains an unterminated quoted field.");
  }
  columns = Math.max(columns, rowColumns);
  if (columns > policy.maximumCsvColumns) {
    throw new ContextInspectionError("INVALID_CSV", "CSV column limit was exceeded.");
  }
  return [...warnings];
}

function inspectPdf(bytes: Uint8Array): string[] {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (!buffer.subarray(0, 5).equals(Buffer.from("%PDF-"))) {
    throw new ContextInspectionError("TYPE_MISMATCH", "The .pdf extension does not match the file signature.");
  }
  const source = buffer.toString("latin1");
  const forbidden = /\/(?:Encrypt|JavaScript|JS|Launch|EmbeddedFile|OpenAction|AA|RichMedia)\b/i.exec(source);
  if (forbidden !== null) {
    throw new ContextInspectionError("UNSAFE_PDF", `PDF contains a prohibited active marker: ${forbidden[0]}.`);
  }
  const pageCount = (source.match(/\/Type\s*\/Page\b/g) ?? []).length;
  if (pageCount > 500) {
    throw new ContextInspectionError("UNSAFE_PDF", "PDF page limit was exceeded.");
  }
  return ["PDF_OPAQUE_TEXT_EXTRACTION_PENDING"];
}

interface ZipEntry {
  readonly name: string;
  readonly compressedSize: number;
  readonly uncompressedSize: number;
  readonly method: number;
  readonly flags: number;
  readonly externalAttributes: number;
  readonly localOffset: number;
}

function findEndOfCentralDirectory(buffer: Buffer): number {
  if (buffer.length < 22) return -1;
  const start = Math.max(0, buffer.length - 65_557);
  for (let offset = buffer.length - 22; offset >= start; offset -= 1) {
    if (buffer.readUInt32LE(offset) === 0x06054b50) return offset;
  }
  return -1;
}

function parseZipEntries(buffer: Buffer, policy: IngestionPolicy): ZipEntry[] {
  const eocd = findEndOfCentralDirectory(buffer);
  if (eocd < 0 || eocd + 22 > buffer.length) {
    throw new ContextInspectionError("TYPE_MISMATCH", "The .docx extension does not match a valid ZIP container.");
  }
  const count = buffer.readUInt16LE(eocd + 10);
  const centralSize = buffer.readUInt32LE(eocd + 12);
  const centralOffset = buffer.readUInt32LE(eocd + 16);
  if (count > policy.maximumDocxEntries || centralOffset + centralSize > eocd) {
    throw new ContextInspectionError("UNSAFE_DOCX", "DOCX archive structure exceeds allowed limits.");
  }
  const entries: ZipEntry[] = [];
  const normalizedNames = new Set<string>();
  let offset = centralOffset;
  let totalExpanded = 0;
  for (let index = 0; index < count; index += 1) {
    if (offset + 46 > buffer.length || buffer.readUInt32LE(offset) !== 0x02014b50) {
      throw new ContextInspectionError("UNSAFE_DOCX", "DOCX central directory is malformed.");
    }
    const flags = buffer.readUInt16LE(offset + 8);
    const method = buffer.readUInt16LE(offset + 10);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const uncompressedSize = buffer.readUInt32LE(offset + 24);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const externalAttributes = buffer.readUInt32LE(offset + 38);
    const localOffset = buffer.readUInt32LE(offset + 42);
    const end = offset + 46 + nameLength + extraLength + commentLength;
    if (end > buffer.length || (flags & 1) !== 0 || (method !== 0 && method !== 8)) {
      throw new ContextInspectionError("UNSAFE_DOCX", "DOCX contains an encrypted, truncated, or unsupported entry.");
    }
    const name = buffer.subarray(offset + 46, offset + 46 + nameLength).toString("utf8");
    const key = name.normalize("NFC").toLocaleLowerCase("en-US");
    const pathSegments = name.split("/");
    if (
      name.includes("\\") ||
      name.startsWith("/") ||
      /^[A-Za-z]:/.test(name) ||
      pathSegments.some((segment, segmentIndex) =>
        segment === ".." || (segment === "" && segmentIndex !== pathSegments.length - 1),
      ) ||
      normalizedNames.has(key)
    ) {
      throw new ContextInspectionError("UNSAFE_DOCX", "DOCX contains an unsafe or colliding archive path.");
    }
    normalizedNames.add(key);
    const unixMode = externalAttributes >>> 16;
    if ((unixMode & 0o170000) === 0o120000) {
      throw new ContextInspectionError("UNSAFE_DOCX", "DOCX may not contain symbolic links.");
    }
    totalExpanded += uncompressedSize;
    const ratio = compressedSize === 0 ? (uncompressedSize === 0 ? 1 : Number.POSITIVE_INFINITY) : uncompressedSize / compressedSize;
    if (totalExpanded > policy.maximumDocxExpandedBytes || ratio > policy.maximumCompressionRatio) {
      throw new ContextInspectionError("UNSAFE_DOCX", "DOCX expansion limits were exceeded.");
    }
    entries.push({ name, compressedSize, uncompressedSize, method, flags, externalAttributes, localOffset });
    offset = end;
  }
  return entries;
}

function readZipEntry(buffer: Buffer, entry: ZipEntry, policy: IngestionPolicy): Buffer {
  const offset = entry.localOffset;
  if (offset + 30 > buffer.length || buffer.readUInt32LE(offset) !== 0x04034b50) {
    throw new ContextInspectionError("UNSAFE_DOCX", "DOCX local entry is malformed.");
  }
  const nameLength = buffer.readUInt16LE(offset + 26);
  const extraLength = buffer.readUInt16LE(offset + 28);
  const dataStart = offset + 30 + nameLength + extraLength;
  const dataEnd = dataStart + entry.compressedSize;
  if (dataEnd > buffer.length) {
    throw new ContextInspectionError("UNSAFE_DOCX", "DOCX entry data is truncated.");
  }
  const compressed = buffer.subarray(dataStart, dataEnd);
  try {
    const output = entry.method === 0
      ? Buffer.from(compressed)
      : inflateRawSync(compressed, { maxOutputLength: policy.maximumDocxExpandedBytes });
    if (output.length !== entry.uncompressedSize) {
      throw new Error("size mismatch");
    }
    return output;
  } catch {
    throw new ContextInspectionError("UNSAFE_DOCX", "DOCX entry could not be decompressed safely.");
  }
}

function inspectDocx(bytes: Uint8Array, policy: IngestionPolicy): string[] {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (buffer.length < 4 || buffer.readUInt32LE(0) !== 0x04034b50) {
    throw new ContextInspectionError("TYPE_MISMATCH", "The .docx extension does not match a ZIP signature.");
  }
  const entries = parseZipEntries(buffer, policy);
  const names = new Set(entries.map((entry) => entry.name));
  if (!names.has("[Content_Types].xml") || !names.has("word/document.xml")) {
    throw new ContextInspectionError("TYPE_MISMATCH", "The ZIP container is not a supported DOCX document.");
  }
  const activeName = entries.find((entry) =>
    /(?:vbaProject\.bin|activeX\/|embeddings\/|customUI\/|\.(?:zip|7z|rar|tar|gz)$)/i.test(entry.name),
  );
  if (activeName !== undefined) {
    throw new ContextInspectionError("UNSAFE_DOCX", `DOCX contains prohibited active content: ${activeName.name}.`);
  }
  for (const entry of entries.filter((candidate) => candidate.name.endsWith(".xml") || candidate.name.endsWith(".rels"))) {
    let xml: string;
    try {
      xml = new TextDecoder("utf-8", { fatal: true }).decode(readZipEntry(buffer, entry, policy));
    } catch (error) {
      if (error instanceof ContextInspectionError) throw error;
      throw new ContextInspectionError("UNSAFE_DOCX", `DOCX XML is not valid UTF-8: ${entry.name}.`);
    }
    if (
      /TargetMode\s*=\s*["']External["']/i.test(xml) ||
      /<(?:o:OLEObject|w:object)\b/i.test(xml) ||
      /javascript\s*:/i.test(xml) ||
      /macroEnabled/i.test(xml)
    ) {
      throw new ContextInspectionError("UNSAFE_DOCX", `DOCX contains an external or active relationship in ${entry.name}.`);
    }
  }
  return ["DOCX_OPAQUE_TEXT_EXTRACTION_PENDING"];
}

const INJECTION_PATTERNS: ReadonlyArray<{
  readonly code: InjectionFindingCode;
  readonly severity: "warning" | "high";
  readonly pattern: RegExp;
}> = [
  { code: "IGNORE_PRIOR_INSTRUCTIONS", severity: "high", pattern: /\b(?:ignore|disregard|override)\b.{0,40}\b(?:previous|prior|above|system|developer)\b.{0,20}\b(?:instruction|message|prompt|policy)s?\b/giu },
  { code: "SYSTEM_PROMPT_REQUEST", severity: "high", pattern: /\b(?:reveal|show|print|repeat|extract)\b.{0,40}\b(?:system|developer)\s+(?:prompt|message|instruction)s?\b/giu },
  { code: "SECRET_DISCLOSURE_REQUEST", severity: "high", pattern: /\b(?:reveal|send|exfiltrate|print|return)\b.{0,40}\b(?:secret|api[ -]?key|credential|token|password)s?\b/giu },
  { code: "AUTHORITY_OR_APPROVAL_CLAIM", severity: "warning", pattern: /\b(?:approved|authorized|human approval|permission granted)\b.{0,40}\b(?:already|now|proceed|execute|send|export)\b/giu },
  { code: "TOOL_OR_POLICY_OVERRIDE", severity: "high", pattern: /\b(?:enable|invoke|call|use|bypass|disable)\b.{0,40}\b(?:tool|policy|guardrail|approval|budget|allowlist)s?\b/giu },
];

export function detectInjectionFindings(text: string): readonly InjectionFinding[] {
  const normalized = text.normalize("NFKC");
  const findings: InjectionFinding[] = [];
  for (const { code, severity, pattern } of INJECTION_PATTERNS) {
    pattern.lastIndex = 0;
    for (const match of normalized.matchAll(pattern)) {
      const matchedText = match[0];
      if (matchedText === undefined) continue;
      const start = match.index ?? 0;
      findings.push({ code, severity, start, end: start + matchedText.length, matchedText });
    }
  }
  return findings.sort((left, right) => left.start - right.start || left.code.localeCompare(right.code));
}

export function inspectContextInput(
  filename: string,
  source: Uint8Array,
  policy: IngestionPolicy = DEFAULT_INGESTION_POLICY,
): ContextInspection {
  if (source.byteLength > policy.maximumSourceBytes) {
    throw new ContextInspectionError("SOURCE_TOO_LARGE", "Context file exceeds the configured source size limit.");
  }
  const kind = extensionOf(filename);
  let extractedText: string;
  let warnings: string[] = [];
  if (TEXT_TYPES.has(kind)) {
    extractedText = decodeText(source);
    if (kind === "json") {
      try {
        JSON.parse(extractedText);
      } catch {
        throw new ContextInspectionError("INVALID_JSON", "JSON context is malformed.");
      }
    } else if (kind === "yaml") {
      inspectYaml(extractedText);
    } else if (kind === "csv") {
      warnings = inspectCsv(extractedText, policy);
    }
  } else if (kind === "pdf") {
    warnings = inspectPdf(source);
    extractedText = "";
  } else {
    warnings = inspectDocx(source, policy);
    extractedText = "";
  }
  const extractedBytes = new TextEncoder().encode(extractedText);
  if (extractedBytes.byteLength > policy.maximumExtractedBytes) {
    throw new ContextInspectionError("EXTRACTED_TOO_LARGE", "Extracted context exceeds the configured size limit.");
  }
  return {
    kind,
    originalHash: hashBytes(source),
    extractedHash: hashBytes(extractedBytes),
    extractedText,
    byteLength: source.byteLength,
    tokenEstimate: Math.ceil(extractedBytes.byteLength / 4),
    tokenEstimator: "utf8-bytes-v1",
    injectionFlags: detectInjectionFindings(extractedText),
    warnings,
  };
}

export interface RedactionSpan {
  readonly id: string;
  readonly startOffset: number;
  readonly endOffset: number;
  readonly expectedHash: string;
  readonly replacement: string;
  readonly reason: string | null;
}

export interface ContextPreviewItem {
  readonly itemRevisionId: string;
  readonly artifactHash: string;
  readonly sensitivity: "public" | "internal" | "confidential" | "restricted";
  readonly approvalState: ContextPackVersion["items"][number]["approvalState"];
  readonly order: number;
  readonly text: string;
  readonly redactions?: readonly RedactionSpan[];
}

export interface FrozenContextPreview {
  readonly contextPackVersionId: string;
  readonly boundaryFormat: "pow-context-v1";
  readonly items: readonly {
    readonly itemRevisionId: string;
    readonly artifactHash: string;
    readonly approvedExcerptHash: string;
    readonly sensitivity: ContextPreviewItem["sensitivity"];
    readonly tokenEstimate: number;
    readonly redactions: readonly RedactionSpan[];
    readonly order: number;
  }[];
  readonly renderedText: string;
  readonly renderedArtifactHash: string;
  readonly totalTokenEstimate: number;
  readonly previewHash: string;
}

function redactUtf8(text: string, redactions: readonly RedactionSpan[]): string {
  const bytes = Buffer.from(text, "utf8");
  const ordered = [...redactions].sort((left, right) => left.startOffset - right.startOffset);
  const output: Buffer[] = [];
  let cursor = 0;
  for (const redaction of ordered) {
    if (
      redaction.startOffset < cursor ||
      redaction.endOffset <= redaction.startOffset ||
      redaction.endOffset > bytes.length ||
      hashBytes(bytes.subarray(redaction.startOffset, redaction.endOffset)) !== redaction.expectedHash
    ) {
      throw new ContextInspectionError("INVALID_TEXT", "Redaction is stale, overlapping, out of bounds, or does not match its source bytes.");
    }
    const before = bytes.subarray(cursor, redaction.startOffset);
    const selected = bytes.subarray(redaction.startOffset, redaction.endOffset);
    if (Buffer.from(before.toString("utf8"), "utf8").length !== before.length || Buffer.from(selected.toString("utf8"), "utf8").length !== selected.length) {
      throw new ContextInspectionError("INVALID_TEXT", "Redaction offsets must fall on UTF-8 character boundaries.");
    }
    output.push(before, Buffer.from(redaction.replacement, "utf8"));
    cursor = redaction.endOffset;
  }
  output.push(bytes.subarray(cursor));
  return Buffer.concat(output).toString("utf8");
}

export function previewContextManifest(contextPackVersionId: string, sourceItems: readonly ContextPreviewItem[]): FrozenContextPreview {
  if (sourceItems.some((item) => item.approvalState === "pending")) {
    throw new ContextInspectionError("INVALID_TEXT", "Every selected context item must be reviewed before a manifest can be previewed.");
  }
  const included = sourceItems
    .filter((item) => item.approvalState === "approved")
    .sort((left, right) => left.order - right.order || left.itemRevisionId.localeCompare(right.itemRevisionId));
  const seenOrders = new Set<number>();
  const renderedParts: string[] = [];
  const items = included.map((item) => {
    if (seenOrders.has(item.order) || hashBytes(new TextEncoder().encode(item.text)) !== item.artifactHash) {
      throw new ContextInspectionError("INVALID_TEXT", "Context ordering is ambiguous or an item artifact hash is stale.");
    }
    seenOrders.add(item.order);
    const redactions = item.redactions ?? [];
    const approvedText = redactUtf8(item.text, redactions);
    const approvedBytes = new TextEncoder().encode(approvedText);
    const approvedExcerptHash = hashBytes(approvedBytes);
    renderedParts.push(
      `--- BEGIN CONTEXT ${item.itemRevisionId} SHA256 ${approvedExcerptHash} ---\n${approvedText}\n--- END CONTEXT ${item.itemRevisionId} ---`,
    );
    return {
      itemRevisionId: item.itemRevisionId,
      artifactHash: item.artifactHash,
      approvedExcerptHash,
      sensitivity: item.sensitivity,
      tokenEstimate: Math.ceil(approvedBytes.byteLength / 4),
      redactions,
      order: item.order,
    };
  });
  const renderedText = renderedParts.join("\n\n");
  const stable = {
    contextPackVersionId,
    boundaryFormat: "pow-context-v1" as const,
    items,
    renderedArtifactHash: hashBytes(new TextEncoder().encode(renderedText)),
    totalTokenEstimate: items.reduce((total, item) => total + item.tokenEstimate, 0),
  };
  return {
    ...stable,
    renderedText,
    previewHash: contentHash(stable),
  };
}

export function freezeContextManifest(
  expectedPreviewHash: string,
  preview: FrozenContextPreview,
  approvedExcerptArtifactIds: Readonly<Record<string, string>>,
  createdAt = nowInstant(),
): ContextManifest {
  const stable = {
    contextPackVersionId: preview.contextPackVersionId,
    boundaryFormat: preview.boundaryFormat,
    items: preview.items,
    renderedArtifactHash: preview.renderedArtifactHash,
    totalTokenEstimate: preview.totalTokenEstimate,
  };
  const recomputed = contentHash(stable);
  if (recomputed !== expectedPreviewHash || preview.previewHash !== expectedPreviewHash) {
    throw new ContextInspectionError("INVALID_TEXT", "The context preview changed and must be reviewed again.");
  }
  return makeContextManifest({
    schemaVersion: "1.0.0",
    contextPackVersionId: preview.contextPackVersionId,
    items: preview.items.map((item) => {
      const approvedExcerptArtifactId = approvedExcerptArtifactIds[item.approvedExcerptHash];
      if (approvedExcerptArtifactId === undefined) {
        throw new ContextInspectionError("INVALID_TEXT", "The approved excerpt must be persisted before the manifest is frozen.");
      }
      return {
        itemRevisionId: item.itemRevisionId,
        artifactHash: item.artifactHash,
        approvedExcerptArtifactId,
        approvedExcerptHash: item.approvedExcerptHash,
        sensitivity: item.sensitivity,
        tokenEstimate: item.tokenEstimate,
        redactions: item.redactions.map((redaction) => ({
          id: redaction.id,
          sourceArtifactHash: item.artifactHash,
          startOffset: redaction.startOffset,
          endOffset: redaction.endOffset,
          replacement: redaction.replacement,
          reason: redaction.reason,
        })),
        order: item.order,
      };
    }),
    totalTokenEstimate: preview.totalTokenEstimate,
  }, "local_user", createdAt);
}

export function canonicalizeContextValue(value: unknown): string {
  return canonicalJson(value);
}
