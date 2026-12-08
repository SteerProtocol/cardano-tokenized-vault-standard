import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { builtinModules } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  BPS_DENOM,
  CIP67_FT_PREFIX_HEX,
  CIP67_REF_PREFIX_HEX,
  CVS_MAGIC_HEX,
  CVS_WIRE_VERSION,
  DATUM_TAGS,
  MAX_BATCH_HARD_CAP,
  MAX_CLAIMS_PER_TX,
  MAX_ENTRY_EXIT_BPS,
  MAX_MGMT_BPS,
  MAX_NAV_DEV_BPS,
  MAX_PERF_BPS,
  MAX_TEMPLATES,
  MAX_VALUATION_CLAIMS,
  MGMT_FEE_DENOM,
  MODE_ASYNC_ENTRY,
  MODE_ASYNC_EXIT,
  MODE_SYNC_ENTRY,
  MODE_SYNC_EXIT,
  MS_PER_YEAR,
  PAUSE_ASYNC_REQUEST,
  PAUSE_ENTRY,
  PAUSE_EXIT,
  PAUSE_STRATEGY,
  POSIX_MS_MAX,
  SQTY_MAX,
  SQTY_MIN,
  TOKEN_CONFIG_HEX,
  TOKEN_REGISTRY_HEX,
  TOKEN_STATE_HEX,
  UQTY_MAX,
  encodePlutusData,
  pdConstr,
  pdInt,
  type Address,
  type ClaimDatum,
  type ClaimEscrowDatum,
  type ConfigDatum,
  type Hash28,
  type Hash32,
  type ModuleSet,
  type PlutusData,
  type PositionSlotDatum,
  type RegistryDatum,
  type RequestDatum,
  type RequestEscrowDatum,
  type StateDatum,
} from "@cvs/core";
import {
  encodeAccountingProfile,
  encodeAdminAction,
  encodeCip68MetadataDatum,
  encodeClaimDatum,
  encodeClaimEscrowDatum,
  encodeConfigAction,
  encodeConfigDatum,
  encodeEpochLogicRedeemer,
  encodeFactoryMintRedeemer,
  encodeFeeClaimMode,
  encodeGuardRedeemer,
  encodeLifecycleLogicRedeemer,
  encodeManagedLogicRedeemer,
  encodeManagedState,
  encodeMetadataAction,
  encodeNavBasis,
  encodePositionSlotDatum,
  encodePriceAssertion,
  encodeRegistryDatum,
  encodeRegistrySpendRedeemer,
  encodeRequestDatum,
  encodeRequestEscrowDatum,
  encodeRequestWithdrawRedeemer,
  encodeSettlerConfig,
  encodeStateDatum,
  encodeSyncOp,
  encodeValuationClaim,
  encodeValuationEnvelope,
  encodeVaultMintRedeemer,
} from "@cvs/schemas";
import { CARDANO_SLOT_CONFIGS, slotToPosixMs } from "@cvs/tx";
import {
  CvsBlockIngestor,
  CvsIndexerDb,
  createFetchHandler,
  createIndexerRouter,
  encodeAddressBech32,
} from "@cvs/indexer";

// ----------------------------------------------------------------------------
// Workspace Paths
// ----------------------------------------------------------------------------

const HERE = dirname(fileURLToPath(import.meta.url));
const GREENFIELD_ROOT = resolve(HERE, "../../..");
const SPECS_DIR = join(GREENFIELD_ROOT, "specs");
const WIRE_CDDL_PATH = join(SPECS_DIR, "vectors/wire.cddl");
const SCHEMA_JSON_PATH = join(SPECS_DIR, "vectors/schema.json");
const OPENAPI_YAML_PATH = join(SPECS_DIR, "openapi/cvs-api-v1.yaml");
const AIKEN_TYPES_PATH = join(GREENFIELD_ROOT, "contracts/lib/cvs/types.ak");
const AIKEN_CONSTANTS_PATH = join(GREENFIELD_ROOT, "contracts/lib/cvs/constants.ak");
const PACKAGES_DIR = join(GREENFIELD_ROOT, "packages");

// ----------------------------------------------------------------------------
// Spec Parsing Utilities (Zero External Dependencies)
// ----------------------------------------------------------------------------

function cborTagToConstrTag(cborTag: number): number {
  if (cborTag >= 121 && cborTag <= 127) return cborTag - 121;
  if (cborTag >= 1280 && cborTag <= 1400) return cborTag - 1280 + 7;
  throw new Error(`Non-canonical Plutus Constr CBOR tag: #6.${cborTag}`);
}

function constrTagToCborTag(constrTag: number): number {
  if (constrTag >= 0 && constrTag <= 6) return 121 + constrTag;
  if (constrTag >= 7 && constrTag <= 127) return 1280 + (constrTag - 7);
  throw new Error(`Constr tag ${constrTag} outside direct CBOR tag range 0..127`);
}

/**
 * Extract top-level CDDL rule body `name = ...`, hardened against blank lines and inline
 * comments inside multi-line CDDL rules. Continues across blank/comment lines whenever the
 * next non-blank, non-comment line is indented or starts with `/`, `)`, or `]`.
 */
function extractCddlRule(cddl: string, ruleName: string): string {
  const lines = cddl.split(/\r?\n/);
  const startRe = new RegExp(`^${ruleName}\\s*=`);
  const nextRuleRe = /^[a-z][a-z0-9_<>]*\s*=/;
  let startIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    if (startRe.test(lines[i]!)) {
      startIdx = i;
      break;
    }
  }
  assert.ok(startIdx >= 0, `CDDL rule "${ruleName}" not found in wire.cddl`);

  const collected: string[] = [lines[startIdx]!];
  for (let i = startIdx + 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (nextRuleRe.test(line)) break;
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith(";")) {
      // Look ahead to see whether the rule continues after blank/comment lines
      let j = i + 1;
      while (j < lines.length) {
        const nextTrimmed = lines[j]!.trim();
        if (nextTrimmed !== "" && !nextTrimmed.startsWith(";")) break;
        j++;
      }
      if (j >= lines.length) break;
      const nextLine = lines[j]!;
      if (nextRuleRe.test(nextLine)) break;
      if (/^\s/.test(nextLine) || /^[/)\]]/.test(nextLine.trim())) {
        collected.push(line);
        continue;
      }
      break;
    }
    collected.push(line);
  }
  return collected.join("\n");
}

/** Extract all `#6.<tag>(` constructor tags declared at the top level of a CDDL union/struct rule. */
function extractCddlConstrTags(ruleBody: string): number[] {
  const stripped = ruleBody
    .split(/\r?\n/)
    .map((l) => l.replace(/;.*$/, ""))
    .join("\n");
  const tags: number[] = [];
  const re = /#6\.(\d+)\s*\(/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(stripped)) !== null) {
    tags.push(cborTagToConstrTag(Number(m[1])));
  }
  return tags;
}

/** Split a comma-separated field list at top level (ignoring commas inside nested brackets/parens/angles). */
function splitTopLevelCommas(body: string): string[] {
  const parts: string[] = [];
  let depthParen = 0;
  let depthBracket = 0;
  let depthBrace = 0;
  let depthAngle = 0;
  let start = 0;

  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!;
    if (ch === "(") depthParen++;
    else if (ch === ")") depthParen--;
    else if (ch === "[") depthBracket++;
    else if (ch === "]") depthBracket--;
    else if (ch === "{") depthBrace++;
    else if (ch === "}") depthBrace--;
    else if (ch === "<") depthAngle++;
    else if (ch === ">") depthAngle--;
    else if (
      ch === "," &&
      depthParen === 0 &&
      depthBracket === 0 &&
      depthBrace === 0 &&
      depthAngle === 0
    ) {
      parts.push(body.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(body.slice(start));
  return parts.map((p) => p.trim()).filter((p) => p.length > 0);
}

/**
 * Extract ordered positional field names from a CDDL constructor `#6.<tag>([ field: type, ... ])`.
 * If `targetCborTag` is supplied, matches that specific `#6.<targetCborTag>([` branch (e.g. union variants).
 */
function extractCddlConstrFields(ruleBody: string, targetCborTag?: number): string[] {
  const stripped = ruleBody
    .split(/\r?\n/)
    .map((l) => l.replace(/;.*$/, ""))
    .join("\n");
  const re =
    targetCborTag !== undefined
      ? new RegExp(`#6\\.${targetCborTag}\\s*\\(\\s*\\[`)
      : /#6\.\d+\s*\(\s*\[/;
  const m = re.exec(stripped);
  assert.ok(
    m !== null,
    `CDDL constructor bracket list not found${targetCborTag !== undefined ? ` for #6.${targetCborTag}` : ""}`,
  );
  const openIdx = m.index + m[0].length - 1;
  let depth = 0;
  let closeIdx = -1;
  for (let i = openIdx; i < stripped.length; i++) {
    const ch = stripped[i]!;
    if (ch === "[") depth++;
    else if (ch === "]") {
      depth--;
      if (depth === 0) {
        closeIdx = i;
        break;
      }
    }
  }
  assert.ok(closeIdx > openIdx, "Unclosed '[' in CDDL constructor field list");
  const inner = stripped.slice(openIdx + 1, closeIdx);
  const entries = splitTopLevelCommas(inner);
  return entries.map((entry) => {
    const fm = /^([a-z][a-z0-9_]*)\s*:/.exec(entry);
    assert.ok(fm !== null, `Could not parse CDDL field name from: ${entry}`);
    return fm[1]!;
  });
}

/** Strip trailing Aiken `// ...` comment outside double-quoted string/byte literals. */
function stripAikenLineComment(line: string): string {
  let inQuote = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (inQuote) {
      if (ch === "\\" && i + 1 < line.length) {
        i++;
        continue;
      }
      if (ch === '"') inQuote = false;
      continue;
    }
    if (ch === '"') {
      inQuote = true;
      continue;
    }
    if (ch === "/" && line[i + 1] === "/") {
      return line.slice(0, i);
    }
  }
  return line;
}

/** Parse Aiken `pub const <name>: <Type> = <value>` declarations (hardened against trailing `//` comments). */
function parseAikenConstants(src: string): Map<string, string> {
  const out = new Map<string, string>();
  const re = /^pub\s+const\s+([a-z0-9_]+)\s*:\s*[A-Za-z0-9_]+\s*=\s*(.+)$/gm;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src)) !== null) {
    out.set(m[1]!, stripAikenLineComment(m[2]!).trim());
  }
  return out;
}

function parseAikenInt(raw: string | undefined, name: string): bigint {
  assert.ok(raw !== undefined, `Missing Aiken constant "${name}"`);
  return BigInt(raw.replace(/_/g, ""));
}

function parseAikenHex(raw: string | undefined, name: string): string {
  assert.ok(raw !== undefined, `Missing Aiken constant "${name}"`);
  const m = /^#"([0-9a-fA-F]*)"$/.exec(raw);
  assert.ok(m !== null, `Expected Aiken ByteArray hex literal for "${name}", got: ${raw}`);
  return m[1]!.toLowerCase();
}

/** Extract constructor variant count of an Aiken `pub type <Name> { ... }` block. */
function extractAikenVariantCount(src: string, typeName: string): number {
  const lines = src.split(/\r?\n/);
  const startRe = new RegExp(`^pub\\s+type\\s+${typeName}\\s*\\{`);
  let inside = false;
  let braceDepth = 0;
  let variants = 0;

  for (const line of lines) {
    if (!inside) {
      if (startRe.test(line)) {
        inside = true;
        braceDepth = 1;
      }
      continue;
    }
    const clean = stripAikenLineComment(line);
    // Top-level variant starts at braceDepth === 1 with a capitalized identifier
    if (braceDepth === 1 && /^\s*[A-Z][A-Za-z0-9_]*/.test(clean)) {
      variants++;
    }
    for (const ch of clean) {
      if (ch === "{") braceDepth++;
      else if (ch === "}") braceDepth--;
    }
    if (braceDepth === 0) break;
  }
  assert.ok(inside, `Aiken type "${typeName}" not found in types.ak`);
  return variants;
}

/**
 * Extract ordered positional field names of a named constructor inside an Aiken
 * `pub type <typeName> { ... <ctorName> { field1: T1, field2: T2 } ... }` block.
 */
function extractAikenConstructorFields(
  src: string,
  typeName: string,
  ctorName: string = typeName,
): string[] {
  const lines = src.split(/\r?\n/);
  const startRe = new RegExp(`^pub\\s+type\\s+${typeName}\\s*\\{`);
  let startLine = -1;
  for (let i = 0; i < lines.length; i++) {
    if (startRe.test(lines[i]!)) {
      startLine = i;
      break;
    }
  }
  assert.ok(startLine >= 0, `Aiken type "${typeName}" not found in types.ak`);

  // Collect full type block body (comments stripped)
  const blockLines: string[] = [];
  let depth = 0;
  for (let i = startLine; i < lines.length; i++) {
    const clean = stripAikenLineComment(lines[i]!);
    blockLines.push(clean);
    for (const ch of clean) {
      if (ch === "{") depth++;
      else if (ch === "}") depth--;
    }
    if (depth === 0) break;
  }
  const blockText = blockLines.join("\n");
  const outerOpen = blockText.indexOf("{");
  const outerInner = blockText.slice(outerOpen + 1, blockText.lastIndexOf("}"));

  const ctorRe = new RegExp(`\\b${ctorName}\\s*\\{`);
  const cm = ctorRe.exec(outerInner);
  assert.ok(cm !== null, `Aiken constructor "${ctorName}" not found in type "${typeName}"`);

  const openBrace = cm.index + cm[0].length - 1;
  let cDepth = 0;
  let closeBrace = -1;
  for (let i = openBrace; i < outerInner.length; i++) {
    const ch = outerInner[i]!;
    if (ch === "{") cDepth++;
    else if (ch === "}") {
      cDepth--;
      if (cDepth === 0) {
        closeBrace = i;
        break;
      }
    }
  }
  assert.ok(closeBrace > openBrace, `Unclosed '{' in Aiken constructor ${typeName}.${ctorName}`);
  const inner = outerInner.slice(openBrace + 1, closeBrace);
  const entries = splitTopLevelCommas(inner);
  return entries.map((entry) => {
    const fm = /^([a-z][a-z0-9_]*)\s*:/.exec(entry);
    assert.ok(fm !== null, `Could not parse Aiken field name from ${typeName}.${ctorName}: ${entry}`);
    return fm[1]!;
  });
}

/** Resolve an internal JSON Pointer `#/...` inside a parsed JSON/YAML document. */
function resolveJsonPointer(root: unknown, pointer: string): unknown {
  assert.ok(pointer.startsWith("#/"), `Expected internal JSON pointer, got: ${pointer}`);
  const parts = pointer
    .slice(2)
    .split("/")
    .map((p) => p.replace(/~1/g, "/").replace(/~0/g, "~"));
  let cur: unknown = root;
  for (const part of parts) {
    if (typeof cur !== "object" || cur === null || !(part in cur)) {
      return undefined;
    }
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

/** Recursively walk any JSON value, invoking `cb` on every object node with its path. */
function walkJson(
  node: unknown,
  path: string,
  cb: (obj: Record<string, unknown>, nodePath: string) => void,
): void {
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) {
      walkJson(node[i], `${path}[${i}]`, cb);
    }
    return;
  }
  if (typeof node === "object" && node !== null) {
    const rec = node as Record<string, unknown>;
    cb(rec, path);
    for (const [k, v] of Object.entries(rec)) {
      walkJson(v, `${path}.${k}`, cb);
    }
  }
}

// ----------------------------------------------------------------------------
// Zero-Dependency YAML 1.2 Subset Parser (for cvs-api-v1.yaml)
// ----------------------------------------------------------------------------

function unescapeYamlDoubleQuoted(raw: string): string {
  assert.ok(raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2, `Bad YAML double-quoted string: ${raw}`);
  let out = "";
  for (let i = 1; i < raw.length - 1; i++) {
    const ch = raw[i]!;
    if (ch !== "\\") {
      out += ch;
      continue;
    }
    i++;
    assert.ok(i < raw.length - 1, `Trailing backslash in YAML string: ${raw}`);
    const esc = raw[i]!;
    switch (esc) {
      case '"':
        out += '"';
        break;
      case "\\":
        out += "\\";
        break;
      case "/":
        out += "/";
        break;
      case "n":
        out += "\n";
        break;
      case "r":
        out += "\r";
        break;
      case "t":
        out += "\t";
        break;
      case "b":
        out += "\b";
        break;
      case "f":
        out += "\f";
        break;
      case "0":
        out += "\0";
        break;
      case "u": {
        const hex = raw.slice(i + 1, i + 5);
        assert.ok(/^[0-9a-fA-F]{4}$/.test(hex), `Invalid \\u escape in YAML string: ${raw}`);
        out += String.fromCharCode(Number.parseInt(hex, 16));
        i += 4;
        break;
      }
      default:
        out += esc;
        break;
    }
  }
  return out;
}

function unescapeYamlSingleQuoted(raw: string): string {
  assert.ok(raw.startsWith("'") && raw.endsWith("'") && raw.length >= 2, `Bad YAML single-quoted string: ${raw}`);
  return raw.slice(1, -1).replace(/''/g, "'");
}

/** Strip an inline `# comment` from a YAML value fragment, ignoring `#` inside quotes or flow containers. */
function stripYamlInlineComment(text: string): string {
  let inSingle = false;
  let inDouble = false;
  let flowDepth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inDouble) {
      if (ch === "\\" && i + 1 < text.length) {
        i++;
        continue;
      }
      if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'") {
        if (text[i + 1] === "'") {
          i++;
          continue;
        }
        inSingle = false;
      }
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === "[" || ch === "{") {
      flowDepth++;
      continue;
    }
    if (ch === "]" || ch === "}") {
      flowDepth = Math.max(0, flowDepth - 1);
      continue;
    }
    if (ch === "#" && flowDepth === 0 && (i === 0 || text[i - 1] === " " || text[i - 1] === "\t")) {
      return text.slice(0, i).trimEnd();
    }
  }
  return text.trimEnd();
}

/** Find the index of the mapping-separating `:` on a YAML line (outside quotes/brackets/braces, followed by space or EOL). */
function findYamlMappingColon(text: string): number {
  let inSingle = false;
  let inDouble = false;
  let flowDepth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inDouble) {
      if (ch === "\\" && i + 1 < text.length) {
        i++;
        continue;
      }
      if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'") {
        if (text[i + 1] === "'") {
          i++;
          continue;
        }
        inSingle = false;
      }
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === "[" || ch === "{") {
      flowDepth++;
      continue;
    }
    if (ch === "]" || ch === "}") {
      flowDepth = Math.max(0, flowDepth - 1);
      continue;
    }
    if (ch === ":" && flowDepth === 0) {
      const next = text[i + 1];
      if (next === undefined || next === " " || next === "\t") {
        return i;
      }
    }
  }
  return -1;
}

function splitYamlFlowItems(inner: string): string[] {
  const items: string[] = [];
  let inSingle = false;
  let inDouble = false;
  let depth = 0;
  let start = 0;

  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (inDouble) {
      if (ch === "\\" && i + 1 < inner.length) {
        i++;
        continue;
      }
      if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'") {
        if (inner[i + 1] === "'") {
          i++;
          continue;
        }
        inSingle = false;
      }
      continue;
    }
    if (ch === '"') inDouble = true;
    else if (ch === "'") inSingle = true;
    else if (ch === "[" || ch === "{") depth++;
    else if (ch === "]" || ch === "}") depth--;
    else if (ch === "," && depth === 0) {
      items.push(inner.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = inner.slice(start).trim();
  if (tail.length > 0) items.push(tail);
  return items;
}

function parseYamlKey(rawKey: string): string {
  const k = rawKey.trim();
  if (k.startsWith('"') && k.endsWith('"')) return unescapeYamlDoubleQuoted(k);
  if (k.startsWith("'") && k.endsWith("'")) return unescapeYamlSingleQuoted(k);
  return k;
}

function parseYamlScalarOrFlow(rawValue: string): unknown {
  const v = stripYamlInlineComment(rawValue).trim();
  if (v === "") return null;

  // Flow sequence
  if (v.startsWith("[") && v.endsWith("]")) {
    const inner = v.slice(1, -1).trim();
    if (inner === "") return [];
    return splitYamlFlowItems(inner).map((item) => parseYamlScalarOrFlow(item));
  }

  // Flow mapping
  if (v.startsWith("{") && v.endsWith("}")) {
    const inner = v.slice(1, -1).trim();
    const obj: Record<string, unknown> = {};
    if (inner === "") return obj;
    for (const pair of splitYamlFlowItems(inner)) {
      const colonIdx = findYamlMappingColon(pair);
      assert.ok(colonIdx >= 0, `Malformed YAML flow object entry: ${pair}`);
      const key = parseYamlKey(pair.slice(0, colonIdx));
      const val = parseYamlScalarOrFlow(pair.slice(colonIdx + 1));
      obj[key] = val;
    }
    return obj;
  }

  // Quoted scalars
  if (v.startsWith('"') && v.endsWith('"')) return unescapeYamlDoubleQuoted(v);
  if (v.startsWith("'") && v.endsWith("'")) return unescapeYamlSingleQuoted(v);

  // Unquoted scalars
  if (v === "true") return true;
  if (v === "false") return false;
  if (v === "null" || v === "~") return null;
  if (/^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?$/.test(v)) {
    return Number(v);
  }
  return v;
}

function parseYamlDocument(src: string): unknown {
  const lines = src.split(/\r?\n/);
  let pos = 0;

  const indentOf = (line: string): number => {
    let n = 0;
    while (n < line.length && line[n] === " ") n++;
    return n;
  };

  const skipIgnored = (): void => {
    while (pos < lines.length) {
      const trimmed = lines[pos]!.trim();
      if (trimmed === "" || trimmed.startsWith("#")) {
        pos++;
        continue;
      }
      break;
    }
  };

  const parseBlockScalar = (parentIndent: number, header: string): string => {
    const style = header[0]!; // '|' or '>'
    const chomp = header.includes("-") ? "strip" : header.includes("+") ? "keep" : "clip";
    const collected: string[] = [];
    let contentIndent: number | null = null;

    while (pos < lines.length) {
      const line = lines[pos]!;
      if (line.trim() === "") {
        collected.push("");
        pos++;
        continue;
      }
      const ind = indentOf(line);
      if (contentIndent === null) {
        if (ind <= parentIndent) break;
        contentIndent = ind;
      }
      if (ind < contentIndent) break;
      collected.push(line.slice(contentIndent));
      pos++;
    }

    // Separate trailing blank lines for chomping behavior
    let trailingBlanks = 0;
    while (collected.length > 0 && collected[collected.length - 1] === "") {
      collected.pop();
      trailingBlanks++;
    }

    let body: string;
    if (style === "|") {
      body = collected.join("\n");
    } else {
      // Folded scalar `>`
      const outParts: string[] = [];
      for (let i = 0; i < collected.length; i++) {
        const cur = collected[i]!;
        if (i === 0) {
          outParts.push(cur);
          continue;
        }
        const prev = collected[i - 1]!;
        if (cur === "") {
          outParts.push("\n");
        } else if (prev === "" || prev.startsWith(" ") || cur.startsWith(" ")) {
          outParts.push(prev === "" ? cur : `\n${cur}`);
        } else {
          outParts.push(` ${cur}`);
        }
      }
      body = outParts.join("");
    }

    if (chomp === "strip") return body;
    if (chomp === "keep") return body + "\n" + "\n".repeat(trailingBlanks);
    return collected.length === 0 ? "" : `${body}\n`;
  };

  const parseValueAfterColon = (parentIndent: number, rawRest: string): unknown => {
    const rest = stripYamlInlineComment(rawRest).trim();
    if (/^[|>][+-]?$/.test(rest)) {
      return parseBlockScalar(parentIndent, rest);
    }
    if (rest !== "") {
      return parseYamlScalarOrFlow(rest);
    }
    skipIgnored();
    if (pos >= lines.length) return null;
    const nextInd = indentOf(lines[pos]!);
    if (nextInd <= parentIndent) return null;
    return parseNode(nextInd);
  };

  const parseMapping = (baseIndent: number): Record<string, unknown> => {
    const obj: Record<string, unknown> = {};
    while (pos < lines.length) {
      skipIgnored();
      if (pos >= lines.length) break;
      const line = lines[pos]!;
      const ind = indentOf(line);
      if (ind < baseIndent) break;
      assert.equal(ind, baseIndent, `Unexpected YAML mapping indentation at line ${pos + 1}: ${line}`);
      const content = line.slice(ind);
      if (content === "-" || content.startsWith("- ")) break;
      const colonIdx = findYamlMappingColon(content);
      assert.ok(colonIdx >= 0, `Expected YAML key: value at line ${pos + 1}: ${line}`);
      const key = parseYamlKey(content.slice(0, colonIdx));
      const rawRest = content.slice(colonIdx + 1);
      pos++;
      obj[key] = parseValueAfterColon(baseIndent, rawRest);
    }
    return obj;
  };

  const parseSequence = (baseIndent: number): unknown[] => {
    const arr: unknown[] = [];
    while (pos < lines.length) {
      skipIgnored();
      if (pos >= lines.length) break;
      const line = lines[pos]!;
      const ind = indentOf(line);
      if (ind < baseIndent) break;
      if (ind > baseIndent) {
        throw new Error(`Unexpected YAML sequence indentation at line ${pos + 1}: ${line}`);
      }
      const content = line.slice(ind);
      if (!(content === "-" || content.startsWith("- "))) break;

      const afterDash = content.length === 1 ? "" : content.slice(2);
      const itemIndent = ind + 2;
      pos++;

      const trimmedAfterDash = stripYamlInlineComment(afterDash).trim();
      if (trimmedAfterDash === "") {
        skipIgnored();
        if (pos >= lines.length || indentOf(lines[pos]!) <= baseIndent) {
          arr.push(null);
        } else {
          arr.push(parseNode(indentOf(lines[pos]!)));
        }
        continue;
      }

      if (/^[|>][+-]?$/.test(trimmedAfterDash)) {
        arr.push(parseBlockScalar(baseIndent, trimmedAfterDash));
        continue;
      }

      // Check if sequence item is an inline block mapping (`- key: val` followed by keys at itemIndent)
      const colonIdx = findYamlMappingColon(afterDash);
      if (colonIdx >= 0) {
        const obj: Record<string, unknown> = {};
        const firstKey = parseYamlKey(afterDash.slice(0, colonIdx));
        const firstRest = afterDash.slice(colonIdx + 1);
        obj[firstKey] = parseValueAfterColon(itemIndent, firstRest);
        // Merge any sibling keys aligned at itemIndent
        while (pos < lines.length) {
          skipIgnored();
          if (pos >= lines.length) break;
          const nextLine = lines[pos]!;
          const nextInd = indentOf(nextLine);
          if (nextInd !== itemIndent) break;
          const nextContent = nextLine.slice(nextInd);
          if (nextContent === "-" || nextContent.startsWith("- ")) break;
          const nextColon = findYamlMappingColon(nextContent);
          assert.ok(nextColon >= 0, `Expected YAML mapping entry at line ${pos + 1}: ${nextLine}`);
          const k = parseYamlKey(nextContent.slice(0, nextColon));
          const r = nextContent.slice(nextColon + 1);
          pos++;
          obj[k] = parseValueAfterColon(itemIndent, r);
        }
        arr.push(obj);
        continue;
      }

      arr.push(parseYamlScalarOrFlow(afterDash));
    }
    return arr;
  };

  const parseNode = (expectedIndent: number): unknown => {
    skipIgnored();
    if (pos >= lines.length) return null;
    const line = lines[pos]!;
    const ind = indentOf(line);
    const content = line.slice(ind);
    if (content === "-" || content.startsWith("- ")) {
      return parseSequence(ind);
    }
    if (findYamlMappingColon(content) >= 0) {
      return parseMapping(ind);
    }
    assert.equal(ind, expectedIndent);
    pos++;
    return parseYamlScalarOrFlow(content);
  };

  skipIgnored();
  if (pos >= lines.length) return null;
  return parseNode(indentOf(lines[pos]!));
}

// ----------------------------------------------------------------------------
// OpenAPI 3.1 / JSON Schema 2020-12 Recursive Validator
// ----------------------------------------------------------------------------

function deepEqualJson(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    return a.every((v, i) => deepEqualJson(v, b[i]));
  }
  if (typeof a === "object" && typeof b === "object" && !Array.isArray(a) && !Array.isArray(b)) {
    const ka = Object.keys(a as Record<string, unknown>);
    const kb = Object.keys(b as Record<string, unknown>);
    if (ka.length !== kb.length) return false;
    return ka.every(
      (k) =>
        Object.prototype.hasOwnProperty.call(b, k) &&
        deepEqualJson((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]),
    );
  }
  return false;
}

function matchesJsonSchemaType(typeName: string, value: unknown): boolean {
  switch (typeName) {
    case "null":
      return value === null;
    case "boolean":
      return typeof value === "boolean";
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "string":
      return typeof value === "string";
    case "array":
      return Array.isArray(value);
    case "object":
      return typeof value === "object" && value !== null && !Array.isArray(value);
    default:
      return false;
  }
}

function validateOpenApiSchema(
  doc: Record<string, unknown>,
  schema: Record<string, unknown>,
  value: unknown,
  path: string,
): string[] {
  const errors: string[] = [];

  // 1. $ref resolution (OpenAPI 3.1 allows sibling keywords alongside $ref)
  if (typeof schema["$ref"] === "string") {
    const ref = schema["$ref"];
    const target = resolveJsonPointer(doc, ref);
    if (typeof target !== "object" || target === null || Array.isArray(target)) {
      errors.push(`${path}: unresolved $ref "${ref}"`);
      return errors;
    }
    errors.push(...validateOpenApiSchema(doc, target as Record<string, unknown>, value, path));
  }

  // 2. type (string or string[])
  if (schema["type"] !== undefined) {
    const allowedTypes = Array.isArray(schema["type"])
      ? (schema["type"] as string[])
      : [String(schema["type"])];
    const typeOk = allowedTypes.some((t) => matchesJsonSchemaType(t, value));
    if (!typeOk) {
      errors.push(
        `${path}: expected type ${JSON.stringify(schema["type"])}, got ${value === null ? "null" : Array.isArray(value) ? "array" : typeof value} (${JSON.stringify(value)})`,
      );
      return errors;
    }
  }

  // 3. const
  if ("const" in schema && !deepEqualJson(value, schema["const"])) {
    errors.push(`${path}: expected const ${JSON.stringify(schema["const"])}, got ${JSON.stringify(value)}`);
  }

  // 4. enum
  if (Array.isArray(schema["enum"])) {
    const allowed = schema["enum"] as unknown[];
    if (!allowed.some((candidate) => deepEqualJson(value, candidate))) {
      errors.push(`${path}: value ${JSON.stringify(value)} not in enum ${JSON.stringify(allowed)}`);
    }
  }

  // 5. oneOf / anyOf / allOf
  if (Array.isArray(schema["oneOf"])) {
    const branches = schema["oneOf"] as Record<string, unknown>[];
    const branchErrors = branches.map((b) => validateOpenApiSchema(doc, b, value, path));
    const passingCount = branchErrors.filter((e) => e.length === 0).length;
    if (passingCount !== 1) {
      errors.push(
        `${path}: expected exactly 1 oneOf branch to match, matched ${passingCount} (branch errors: ${branchErrors.map((be, i) => `[${i}: ${be.join("; ")}]`).join(" | ")})`,
      );
    }
  }
  if (Array.isArray(schema["anyOf"])) {
    const branches = schema["anyOf"] as Record<string, unknown>[];
    const branchErrors = branches.map((b) => validateOpenApiSchema(doc, b, value, path));
    if (!branchErrors.some((e) => e.length === 0)) {
      errors.push(
        `${path}: matched 0 anyOf branches (branch errors: ${branchErrors.map((be, i) => `[${i}: ${be.join("; ")}]`).join(" | ")})`,
      );
    }
  }
  if (Array.isArray(schema["allOf"])) {
    const branches = schema["allOf"] as Record<string, unknown>[];
    for (const b of branches) {
      errors.push(...validateOpenApiSchema(doc, b, value, path));
    }
  }

  // 6. String constraints
  if (typeof value === "string") {
    if (typeof schema["minLength"] === "number" && value.length < schema["minLength"]) {
      errors.push(`${path}: string length ${value.length} < minLength ${schema["minLength"]}`);
    }
    if (typeof schema["maxLength"] === "number" && value.length > schema["maxLength"]) {
      errors.push(`${path}: string length ${value.length} > maxLength ${schema["maxLength"]}`);
    }
    if (typeof schema["pattern"] === "string") {
      const re = new RegExp(schema["pattern"]);
      if (!re.test(value)) {
        errors.push(`${path}: string ${JSON.stringify(value)} does not match pattern /${schema["pattern"]}/`);
      }
    }
  }

  // 7. Numeric constraints
  if (typeof value === "number") {
    if (typeof schema["minimum"] === "number" && value < schema["minimum"]) {
      errors.push(`${path}: number ${value} < minimum ${schema["minimum"]}`);
    }
    if (typeof schema["maximum"] === "number" && value > schema["maximum"]) {
      errors.push(`${path}: number ${value} > maximum ${schema["maximum"]}`);
    }
  }

  // 8. Array constraints
  if (Array.isArray(value)) {
    if (typeof schema["minItems"] === "number" && value.length < schema["minItems"]) {
      errors.push(`${path}: array length ${value.length} < minItems ${schema["minItems"]}`);
    }
    if (typeof schema["maxItems"] === "number" && value.length > schema["maxItems"]) {
      errors.push(`${path}: array length ${value.length} > maxItems ${schema["maxItems"]}`);
    }
    if (schema["uniqueItems"] === true) {
      for (let i = 0; i < value.length; i++) {
        for (let j = i + 1; j < value.length; j++) {
          if (deepEqualJson(value[i], value[j])) {
            errors.push(`${path}: duplicate items at [${i}] and [${j}] violate uniqueItems`);
          }
        }
      }
    }
    if (typeof schema["items"] === "object" && schema["items"] !== null && !Array.isArray(schema["items"])) {
      const itemSchema = schema["items"] as Record<string, unknown>;
      for (let i = 0; i < value.length; i++) {
        errors.push(...validateOpenApiSchema(doc, itemSchema, value[i], `${path}[${i}]`));
      }
    }
  }

  // 9. Object constraints
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    const rec = value as Record<string, unknown>;
    const props =
      typeof schema["properties"] === "object" && schema["properties"] !== null && !Array.isArray(schema["properties"])
        ? (schema["properties"] as Record<string, Record<string, unknown>>)
        : undefined;

    if (Array.isArray(schema["required"])) {
      for (const reqKey of schema["required"] as string[]) {
        if (!Object.prototype.hasOwnProperty.call(rec, reqKey) || rec[reqKey] === undefined) {
          errors.push(`${path}: missing required property "${reqKey}"`);
        }
      }
    }

    if (props !== undefined) {
      for (const [k, propSchema] of Object.entries(props)) {
        if (Object.prototype.hasOwnProperty.call(rec, k) && rec[k] !== undefined) {
          errors.push(...validateOpenApiSchema(doc, propSchema, rec[k], `${path}.${k}`));
        }
      }
    }

    if (schema["additionalProperties"] === false) {
      const allowedKeys = new Set(props ? Object.keys(props) : []);
      for (const k of Object.keys(rec)) {
        if (!allowedKeys.has(k)) {
          errors.push(`${path}: unexpected additional property "${k}" (additionalProperties: false)`);
        }
      }
    } else if (
      typeof schema["additionalProperties"] === "object" &&
      schema["additionalProperties"] !== null &&
      !Array.isArray(schema["additionalProperties"])
    ) {
      const addSchema = schema["additionalProperties"] as Record<string, unknown>;
      const knownKeys = new Set(props ? Object.keys(props) : []);
      for (const [k, v] of Object.entries(rec)) {
        if (!knownKeys.has(k) && v !== undefined) {
          errors.push(...validateOpenApiSchema(doc, addSchema, v, `${path}.${k}`));
        }
      }
    }
  }

  return errors;
}

function getOpenApiResponseObject(
  doc: Record<string, unknown>,
  pathKey: string,
  method: "get" | "post",
  statusCode: number,
): Record<string, unknown> {
  const paths = doc["paths"] as Record<string, Record<string, Record<string, unknown>>>;
  const op = paths[pathKey]?.[method];
  assert.ok(op !== undefined, `OpenAPI operation ${method.toUpperCase()} ${pathKey} not found`);
  const responses = op["responses"] as Record<string, Record<string, unknown>>;
  let resp = responses[String(statusCode)];
  assert.ok(resp !== undefined, `OpenAPI response ${statusCode} missing for ${method.toUpperCase()} ${pathKey}`);
  if (typeof resp["$ref"] === "string") {
    const resolved = resolveJsonPointer(doc, resp["$ref"]);
    assert.ok(
      typeof resolved === "object" && resolved !== null && !Array.isArray(resolved),
      `Unresolved response $ref ${resp["$ref"]}`,
    );
    resp = resolved as Record<string, unknown>;
  }
  return resp;
}

function getOpenApiResponseSchema(
  doc: Record<string, unknown>,
  pathKey: string,
  method: "get" | "post",
  statusCode: number,
): Record<string, unknown> {
  const resp = getOpenApiResponseObject(doc, pathKey, method, statusCode);
  const content = resp["content"] as Record<string, Record<string, unknown>> | undefined;
  const jsonMedia = content?.["application/json"];
  assert.ok(jsonMedia !== undefined, `Missing application/json media type for ${method.toUpperCase()} ${pathKey} ${statusCode}`);
  const schema = jsonMedia["schema"] as Record<string, unknown> | undefined;
  assert.ok(schema !== undefined, `Missing JSON schema for ${method.toUpperCase()} ${pathKey} ${statusCode}`);
  return schema;
}

function assertConformsToOpenApi(
  doc: Record<string, unknown>,
  schema: Record<string, unknown>,
  value: unknown,
  label: string,
): void {
  const errs = validateOpenApiSchema(doc, schema, value, label);
  assert.deepEqual(errs, [], `OpenAPI schema conformance failed for ${label}:\n  - ${errs.join("\n  - ")}`);
}

// ----------------------------------------------------------------------------
// Stack-Based Lexer-Accurate JS/TS Purity Scanner (Zero External Dependencies)
// ----------------------------------------------------------------------------

const SOURCE_FILE_EXTENSIONS = [".ts", ".mts", ".js", ".mjs", ".cjs"] as const;

/** Recursively collect `.ts`, `.mts`, `.js`, `.mjs`, `.cjs` files under `dir`. */
function walkSourceFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const results: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      results.push(...walkSourceFiles(full));
    } else if (st.isFile() && SOURCE_FILE_EXTENSIONS.some((ext) => full.endsWith(ext))) {
      results.push(full);
    }
  }
  return results.sort();
}

const REGEX_PRECEDING_KEYWORDS = new Set([
  "return",
  "throw",
  "case",
  "delete",
  "void",
  "typeof",
  "yield",
  "await",
  "in",
  "instanceof",
  "of",
  "new",
  "else",
  "do",
  "export",
  "default",
]);

const CONTROL_PAREN_KEYWORDS = new Set(["if", "while", "for", "with"]);

interface ScannedModuleSpecifier {
  readonly kind: "static" | "dynamic_import" | "require";
  readonly specifier: string;
}

interface ScannedSource {
  /** Source with `//` and `/* ... *\/` comments stripped, preserving strings/templates/regexes/code. */
  readonly noComments: string;
  /**
   * Source with comments stripped AND non-interpolation string/template text & regex bodies blanked,
   * while preserving ALL code inside template literal `${ ... }` interpolations verbatim!
   */
  readonly codeOnly: string;
  /** Lexer-extracted module specifiers from static `import`/`export ... from`, dynamic `import(...)`, and `require(...)`. */
  readonly moduleSpecifiers: readonly ScannedModuleSpecifier[];
  /** Lexer-detected `globalThis["Buffer"]` / `` globalThis[`process`] `` computed accesses. */
  readonly globalThisComputedAccesses: readonly string[];
}

function isIdentStart(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    ch === "_" ||
    ch === "$" ||
    code > 127
  );
}

function isIdentContinue(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return isIdentStart(ch) || (code >= 48 && code <= 57);
}

/**
 * Stack-based JS/TS lexical scanner:
 * - Tracks template literal `${ ... }` interpolations with nested brace depths so code inside `${...}`
 *   is NEVER blanked out.
 * - Properly distinguishes JS/TS regex literals from division `/` (handling quote and slash-star regexes).
 * - Strips only `//` and block comments while keeping line numbers intact.
 * - Extracts static `import`/`export ... from`, dynamic `import(...)` (single, double, backtick),
 *   `require(...)`, and `globalThis["Buffer"|"process"]` directly from the token stream.
 */
function scanJsTsSource(src: string): ScannedSource {
  let noComments = "";
  let codeOnly = "";
  const moduleSpecifiers: ScannedModuleSpecifier[] = [];
  const globalThisComputedAccesses: string[] = [];

  const n = src.length;
  let i = 0;

  // Stack of brace depths for active template-literal `${ ... }` interpolations.
  // Each entry counts nested `{` opened inside that interpolation; closing `}` at depth 0 resumes template text.
  const templateBraceDepths: number[] = [];
  // Stack of `(` kinds to distinguish `if (x) /re/` (control -> regex allowed after `)`) from `(a+b) / 2` (division).
  const parenStack: ("control" | "expr")[] = [];

  let regexAllowed = true;
  type TokKind = "none" | "ident" | "punct" | "value";
  const tok = {
    prevKind: "none" as TokKind,
    prevText: "",
    prev2Kind: "none" as TokKind,
    prev2Text: "",
    prev3Kind: "none" as TokKind,
    prev3Text: "",
  };

  const pushToken = (kind: "ident" | "punct" | "value", text: string): void => {
    tok.prev3Kind = tok.prev2Kind;
    tok.prev3Text = tok.prev2Text;
    tok.prev2Kind = tok.prevKind;
    tok.prev2Text = tok.prevText;
    tok.prevKind = kind;
    tok.prevText = text;
  };

  const BANNED_COMPUTED_GLOBAL_PROPS = new Set<string>([
    "Buffer",
    "process",
    "require",
    "__dirname",
    "__filename",
    "WebAssembly",
  ]);

  const readJsEscape = (startIdx: number): { readonly raw: string; readonly decoded: string; readonly nextIdx: number } => {
    const ch = src[startIdx + 1]!;
    if (ch === "\n") return { raw: "\\\n", decoded: "", nextIdx: startIdx + 2 };
    if (ch === "\r" && src[startIdx + 2] === "\n") return { raw: "\\\r\n", decoded: "", nextIdx: startIdx + 3 };
    if (ch === "x" && startIdx + 3 < n && /^[0-9a-fA-F]{2}$/.test(src.slice(startIdx + 2, startIdx + 4))) {
      const hex = src.slice(startIdx + 2, startIdx + 4);
      return { raw: `\\x${hex}`, decoded: String.fromCodePoint(Number.parseInt(hex, 16)), nextIdx: startIdx + 4 };
    }
    if (ch === "u") {
      if (src[startIdx + 2] === "{") {
        const closeBrace = src.indexOf("}", startIdx + 3);
        if (closeBrace !== -1) {
          const hex = src.slice(startIdx + 3, closeBrace);
          if (/^[0-9a-fA-F]{1,6}$/.test(hex)) {
            const cp = Number.parseInt(hex, 16);
            if (cp <= 0x10ffff) {
              return { raw: src.slice(startIdx, closeBrace + 1), decoded: String.fromCodePoint(cp), nextIdx: closeBrace + 1 };
            }
          }
        }
      } else if (startIdx + 5 < n && /^[0-9a-fA-F]{4}$/.test(src.slice(startIdx + 2, startIdx + 6))) {
        const hex = src.slice(startIdx + 2, startIdx + 6);
        return { raw: `\\u${hex}`, decoded: String.fromCharCode(Number.parseInt(hex, 16)), nextIdx: startIdx + 6 };
      }
    }
    return { raw: `\\${ch}`, decoded: ch, nextIdx: startIdx + 2 };
  };

  const recordSpecifierIfApplicable = (strVal: string): void => {
    if (tok.prevKind === "ident" && (tok.prevText === "from" || tok.prevText === "import")) {
      moduleSpecifiers.push({ kind: "static", specifier: strVal });
    } else if (tok.prev2Kind === "ident" && tok.prev2Text === "import" && tok.prevKind === "punct" && tok.prevText === "(") {
      moduleSpecifiers.push({ kind: "dynamic_import", specifier: strVal });
    } else if (tok.prev2Kind === "ident" && tok.prev2Text === "require" && tok.prevKind === "punct" && tok.prevText === "(") {
      moduleSpecifiers.push({ kind: "require", specifier: strVal });
    } else if (
      tok.prevKind === "punct" &&
      tok.prevText === "[" &&
      ((tok.prev2Kind === "ident" && tok.prev2Text === "globalThis") ||
        (tok.prev3Kind === "ident" && tok.prev3Text === "globalThis" && tok.prev2Kind === "punct" && tok.prev2Text === "?.")) &&
      BANNED_COMPUTED_GLOBAL_PROPS.has(strVal)
    ) {
      globalThisComputedAccesses.push(strVal);
    }
  };

  const scanTemplateChunk = (isStartOfTemplate: boolean): void => {
    const startPrevTokKind = tok.prevKind;
    const startPrevTokText = tok.prevText;
    const startPrev2TokKind = tok.prev2Kind;
    const startPrev2TokText = tok.prev2Text;
    let rawChunk = "";

    while (i < n) {
      const ch = src[i]!;
      if (ch === "\\" && i + 1 < n) {
        const esc = readJsEscape(i);
        noComments += esc.raw;
        codeOnly += esc.raw.replace(/[^\n]/g, " ");
        rawChunk += esc.decoded;
        i = esc.nextIdx;
        continue;
      }
      if (ch === "`") {
        noComments += "`";
        codeOnly += "`";
        i++;
        if (isStartOfTemplate) {
          // Simple template literal without `${...}` interpolation
          recordSpecifierIfApplicable(rawChunk);
        }
        pushToken("value", "`");
        regexAllowed = false;
        return;
      }
      if (ch === "$" && src[i + 1] === "{") {
        // Template interpolation starts: preserve `${` and all code inside `${ ... }`!
        if (isStartOfTemplate && rawChunk.startsWith("node:")) {
          if (startPrev2TokKind === "ident" && startPrev2TokText === "import" && startPrevTokKind === "punct" && startPrevTokText === "(") {
            moduleSpecifiers.push({ kind: "dynamic_import", specifier: rawChunk });
          } else if (startPrev2TokKind === "ident" && startPrev2TokText === "require" && startPrevTokKind === "punct" && startPrevTokText === "(") {
            moduleSpecifiers.push({ kind: "require", specifier: rawChunk });
          }
        }
        noComments += "${";
        codeOnly += "${";
        i += 2;
        templateBraceDepths.push(0);
        pushToken("punct", "${");
        regexAllowed = true;
        return;
      }
      noComments += ch;
      codeOnly += ch === "\n" ? "\n" : " ";
      rawChunk += ch;
      i++;
    }
  };

  while (i < n) {
    const c = src[i]!;
    const next = src[i + 1];

    // Whitespace (preserve verbatim; does not change prevTok or regexAllowed)
    if (c === " " || c === "\t" || c === "\r" || c === "\n" || c === "\f" || c === "\v") {
      noComments += c;
      codeOnly += c;
      i++;
      continue;
    }

    // Line comment `// ...`
    if (c === "/" && next === "/") {
      i += 2;
      while (i < n && src[i] !== "\n") i++;
      continue;
    }

    // Block comment `/* ... */`
    if (c === "/" && next === "*") {
      i += 2;
      while (i < n && !(src[i] === "*" && src[i + 1] === "/")) {
        if (src[i] === "\n") {
          noComments += "\n";
          codeOnly += "\n";
        }
        i++;
      }
      if (i < n) i += 2;
      continue;
    }

    // Regex literal vs division `/`
    if (c === "/" && regexAllowed) {
      // Scan regex literal `/body/flags`
      noComments += "/";
      codeOnly += "/";
      i++;
      let inCharClass = false;
      while (i < n) {
        const ch = src[i]!;
        if (ch === "\\" && i + 1 < n) {
          const esc = src[i + 1]!;
          noComments += ch + esc;
          codeOnly += esc === "\n" ? " \n" : "  ";
          i += 2;
          continue;
        }
        if (ch === "[") {
          inCharClass = true;
          noComments += ch;
          codeOnly += " ";
          i++;
          continue;
        }
        if (ch === "]") {
          inCharClass = false;
          noComments += ch;
          codeOnly += " ";
          i++;
          continue;
        }
        if (ch === "/" && !inCharClass) {
          noComments += "/";
          codeOnly += "/";
          i++;
          // Consume regex flags (e.g. g, i, m, u, v, s, d, y)
          while (i < n && /[a-zA-Z]/.test(src[i]!)) {
            noComments += src[i]!;
            codeOnly += src[i]!;
            i++;
          }
          break;
        }
        if (ch === "\n" || ch === "\r") {
          // Guard against malformed / non-regex line break
          noComments += ch;
          codeOnly += ch;
          i++;
          break;
        }
        noComments += ch;
        codeOnly += " ";
        i++;
      }
      pushToken("value", "/regex/");
      regexAllowed = false;
      continue;
    }

    // Single or double-quoted string literal
    if (c === "'" || c === '"') {
      const quote = c;
      noComments += quote;
      codeOnly += quote;
      i++;
      let strVal = "";
      while (i < n) {
        const ch = src[i]!;
        if (ch === "\\" && i + 1 < n) {
          const esc = readJsEscape(i);
          noComments += esc.raw;
          codeOnly += esc.raw.replace(/[^\n]/g, " ");
          strVal += esc.decoded;
          i = esc.nextIdx;
          continue;
        }
        if (ch === quote) {
          noComments += quote;
          codeOnly += quote;
          i++;
          break;
        }
        noComments += ch;
        codeOnly += ch === "\n" ? "\n" : " ";
        strVal += ch;
        i++;
      }
      recordSpecifierIfApplicable(strVal);
      pushToken("value", quote);
      regexAllowed = false;
      continue;
    }

    // Template literal start `` ` ``
    if (c === "`") {
      noComments += "`";
      codeOnly += "`";
      i++;
      scanTemplateChunk(true);
      continue;
    }

    // Braces `{` and `}` (tracking template interpolation brace depths!)
    if (c === "{") {
      noComments += "{";
      codeOnly += "{";
      i++;
      if (templateBraceDepths.length > 0) {
        templateBraceDepths[templateBraceDepths.length - 1]! += 1;
      }
      pushToken("punct", "{");
      regexAllowed = true;
      continue;
    }

    if (c === "}") {
      noComments += "}";
      codeOnly += "}";
      i++;
      if (templateBraceDepths.length > 0) {
        const top = templateBraceDepths[templateBraceDepths.length - 1]!;
        if (top === 0) {
          templateBraceDepths.pop();
          // Immediately resume scanning template literal text after `}`!
          scanTemplateChunk(false);
          continue;
        }
        templateBraceDepths[templateBraceDepths.length - 1] = top - 1;
      }
      pushToken("punct", "}");
      regexAllowed = true;
      continue;
    }

    // Parentheses `(` and `)`
    if (c === "(") {
      noComments += "(";
      codeOnly += "(";
      i++;
      parenStack.push(tok.prevKind === "ident" && CONTROL_PAREN_KEYWORDS.has(tok.prevText) ? "control" : "expr");
      pushToken("punct", "(");
      regexAllowed = true;
      continue;
    }

    if (c === ")") {
      noComments += ")";
      codeOnly += ")";
      i++;
      const kind = parenStack.pop() ?? "expr";
      pushToken("punct", ")");
      regexAllowed = kind === "control";
      continue;
    }

    // Brackets `[` and `]`
    if (c === "[") {
      noComments += "[";
      codeOnly += "[";
      i++;
      pushToken("punct", "[");
      regexAllowed = true;
      continue;
    }

    if (c === "]") {
      noComments += "]";
      codeOnly += "]";
      i++;
      pushToken("punct", "]");
      regexAllowed = false;
      continue;
    }

    // Identifiers and keywords
    if (isIdentStart(c)) {
      const start = i;
      i++;
      while (i < n && isIdentContinue(src[i]!)) i++;
      const word = src.slice(start, i);
      const afterDot = tok.prevKind === "punct" && (tok.prevText === "." || tok.prevText === "?.");
      noComments += word;
      codeOnly += word;
      pushToken("ident", word);
      regexAllowed = !afterDot && REGEX_PRECEDING_KEYWORDS.has(word);
      continue;
    }

    // Numbers
    if (c >= "0" && c <= "9") {
      const start = i;
      i++;
      while (i < n && /[0-9a-zA-Z_.]/.test(src[i]!)) i++;
      const num = src.slice(start, i);
      noComments += num;
      codeOnly += num;
      pushToken("value", num);
      regexAllowed = false;
      continue;
    }

    // Multi-char operators that affect regexAllowed (`++`, `--`, `=>`, `...`)
    if ((c === "+" && next === "+") || (c === "-" && next === "-")) {
      const op = c + next;
      noComments += op;
      codeOnly += op;
      i += 2;
      pushToken("punct", op);
      regexAllowed = false;
      continue;
    }
    if (c === "=" && next === ">") {
      noComments += "=>";
      codeOnly += "=>";
      i += 2;
      pushToken("punct", "=>");
      regexAllowed = true;
      continue;
    }

    if (c === "?" && next === ".") {
      noComments += "?.";
      codeOnly += "?.";
      i += 2;
      pushToken("punct", "?.");
      regexAllowed = false;
      continue;
    }

    // Other punctuation / operators (including division `/`, `,`, `;`, `:`, `?`, `=`, `+`, `-`, `*`, `&`, `|`, `!`, `<`, `>`, `.`)
    noComments += c;
    codeOnly += c;
    i++;
    pushToken("punct", c);
    // Preserve prior `regexAllowed` across `!` so prefix `!/re/` stays true while TS postfix `x! / y` stays false!
    if (c !== "!") {
      regexAllowed = c !== ".";
    }
  }

  return { noComments, codeOnly, moduleSpecifiers, globalThisComputedAccesses };
}

/** Complete set of Node built-in module specifiers (both bare `"fs"` and `"node:fs"` forms). */
const NODE_BUILTIN_SPECIFIERS: ReadonlySet<string> = (() => {
  const s = new Set<string>();
  for (const mod of builtinModules) {
    const bare = mod.replace(/^node:/, "");
    s.add(mod);
    s.add(bare);
    s.add(`node:${bare}`);
  }
  return s;
})();

function isNodeBuiltinSpecifier(specifier: string): boolean {
  return specifier.startsWith("node:") || NODE_BUILTIN_SPECIFIERS.has(specifier);
}

/**
 * Extract the npm package name (`@scope/pkg` or `pkg`) from a bare or scoped module specifier.
 * Returns `null` for relative paths, absolute/file URLs, or Node built-in modules.
 */
function extractPackageName(specifier: string): string | null {
  if (
    specifier === "" ||
    specifier.startsWith(".") ||
    specifier.startsWith("/") ||
    specifier.startsWith("file:") ||
    isNodeBuiltinSpecifier(specifier)
  ) {
    return null;
  }
  if (specifier.startsWith("@")) {
    const parts = specifier.split("/");
    return parts.length >= 2 && parts[1]!.length > 0 ? `${parts[0]}/${parts[1]}` : specifier;
  }
  const slashIdx = specifier.indexOf("/");
  return slashIdx === -1 ? specifier : specifier.slice(0, slashIdx);
}

const PURE_PACKAGES = ["core", "schemas", "client", "tx", "keeper"] as const;
const NODE_PACKAGES = ["indexer", "testing", "deploy"] as const;
const FORBIDDEN_TRANSITIVE_PACKAGES = ["@cvs/indexer", "@cvs/testing", "@cvs/deploy"] as const;
const FORBIDDEN_WASM_SPECIFIER_RE =
  /(?:(?:^|[-/@])wasm(?:$|[-/])|wasm-bindgen|cardano-serialization-lib|cardano-multiplatform-lib|cardano-message-signing|lucid-cardano|@lucid-evolution\/uplc|libsodium|\.wasm(?:\b|$))/i;

interface PurityCheckOptions {
  readonly checkNodeGlobalsAndImports: boolean;
  readonly checkWasm: boolean;
  /**
   * When provided, every non-relative, non-Node-builtin module specifier (`@scope/pkg` or `pkg`)
   * must be declared in this package's own `dependencies`, `peerDependencies`, or `optionalDependencies`.
   */
  readonly declaredDependencies?: ReadonlySet<string>;
}

/** Run the lexer-accurate purity checks over a single JS/TS source text. */
function checkSourcePurity(rel: string, raw: string, opts: PurityCheckOptions): string[] {
  const scanned = scanJsTsSource(raw);
  const violations: string[] = [];

  if (opts.checkNodeGlobalsAndImports) {
    // 1. Module specifiers: static import/export ... from, dynamic import(...), require(...)
    for (const ms of scanned.moduleSpecifiers) {
      if (isNodeBuiltinSpecifier(ms.specifier)) {
        violations.push(`${rel}: forbidden Node built-in ${ms.kind} "${ms.specifier}"`);
      }
      for (const forbiddenPkg of FORBIDDEN_TRANSITIVE_PACKAGES) {
        if (ms.specifier === forbiddenPkg || ms.specifier.startsWith(`${forbiddenPkg}/`)) {
          violations.push(`${rel}: forbidden transitive import of ${ms.specifier}`);
        }
      }
    }

    // 2. Banned Node global identifiers (codeOnly preserves `${...}` interpolations & blanks string/template text)
    if (/\bprocess\b/.test(scanned.codeOnly)) {
      violations.push(`${rel}: forbidden Node global identifier process`);
    }
    if (/\bBuffer\b/.test(scanned.codeOnly)) {
      violations.push(`${rel}: forbidden Node global identifier Buffer`);
    }
    if (/\brequire\b/.test(scanned.codeOnly)) {
      violations.push(`${rel}: forbidden CommonJS/Node identifier require`);
    }
    if (/\b__dirname\b/.test(scanned.codeOnly)) {
      violations.push(`${rel}: forbidden Node global __dirname`);
    }
    if (/\b__filename\b/.test(scanned.codeOnly)) {
      violations.push(`${rel}: forbidden Node global __filename`);
    }

    // 3. Computed globalThis["Buffer"|"process"|"require"|"__dirname"|"__filename"] (incl. optional chaining)
    for (const prop of scanned.globalThisComputedAccesses) {
      if (prop !== "WebAssembly") {
        violations.push(`${rel}: forbidden computed globalThis["${prop}"] access`);
      }
    }
    if (
      scanned.globalThisComputedAccesses.filter((p) => p !== "WebAssembly").length === 0 &&
      /\bglobalThis\s*(?:\?\.\s*)?\[\s*["'`](Buffer|process|require|__dirname|__filename)["'`]\s*\]/.test(
        scanned.noComments,
      )
    ) {
      violations.push(`${rel}: forbidden computed globalThis[NodeGlobal] access`);
    }
  }

  if (opts.checkWasm) {
    if (/\bWebAssembly\b/.test(scanned.codeOnly)) {
      violations.push(`${rel}: forbidden WebAssembly reference`);
    }
    if (
      scanned.globalThisComputedAccesses.includes("WebAssembly") ||
      /\bglobalThis\s*(?:\?\.\s*)?\[\s*["'`]WebAssembly["'`]\s*\]/.test(scanned.noComments)
    ) {
      violations.push(`${rel}: forbidden computed globalThis["WebAssembly"] access`);
    }
    if (/\.wasm\b/i.test(scanned.noComments)) {
      violations.push(`${rel}: forbidden .wasm reference`);
    }
    for (const ms of scanned.moduleSpecifiers) {
      if (FORBIDDEN_WASM_SPECIFIER_RE.test(ms.specifier)) {
        violations.push(`${rel}: forbidden WASM package ${ms.kind} "${ms.specifier}"`);
      }
    }
  }

  if (opts.declaredDependencies !== undefined) {
    for (const ms of scanned.moduleSpecifiers) {
      const pkgName = extractPackageName(ms.specifier);
      if (pkgName !== null && !opts.declaredDependencies.has(pkgName)) {
        violations.push(
          `${rel}: undeclared phantom dependency ${ms.kind} "${ms.specifier}" ` +
            `(package "${pkgName}" missing from package.json dependencies/peerDependencies/optionalDependencies)`,
        );
      }
    }
  }

  return violations;
}

// ----------------------------------------------------------------------------
// 1. wire.cddl vs @cvs/core, schema.json, @cvs/schemas & Aiken contracts/lib/cvs/*
// ----------------------------------------------------------------------------

describe("Spec-Drift #1: wire.cddl vs @cvs/core, schema.json, @cvs/schemas & Aiken contracts/lib/cvs/*", () => {
  const cddl = readFileSync(WIRE_CDDL_PATH, "utf8");
  const aikenConstSrc = readFileSync(AIKEN_CONSTANTS_PATH, "utf8");
  const aikenTypesSrc = readFileSync(AIKEN_TYPES_PATH, "utf8");
  const schemaJson = JSON.parse(readFileSync(SCHEMA_JSON_PATH, "utf8")) as Record<string, unknown>;
  const schemaDefs = schemaJson["$defs"] as Record<string, Record<string, unknown>>;
  const aikenConsts = parseAikenConstants(aikenConstSrc);
  const aikenTypeConsts = parseAikenConstants(aikenTypesSrc);

  it("hardens extractCddlRule against blank lines and parseAikenConstants against trailing // comments", () => {
    const sampleCddl = [
      "sample_rule = #6.121([",
      "  a: uint,",
      "",
      "  ; comment inside multi-line rule",
      "  b: uint",
      "])",
      "",
      "next_rule = 42",
    ].join("\n");
    const extracted = extractCddlRule(sampleCddl, "sample_rule");
    assert.deepEqual(extractCddlConstrFields(extracted), ["a", "b"]);

    const sampleAiken = [
      "pub const foo: Int = 1_000 // trailing comment",
      'pub const bar: ByteArray = #"43545653" // magic comment',
    ].join("\n");
    const parsed = parseAikenConstants(sampleAiken);
    assert.equal(parseAikenInt(parsed.get("foo"), "foo"), 1000n);
    assert.equal(parseAikenHex(parsed.get("bar"), "bar"), "43545653");
  });

  it("matches magic, wire version, beacon names, CIP-67 prefixes, and economic bounds across wire.cddl, constants.ak, schema.json, and @cvs/core", () => {
    // Magic & wire_version from wire.cddl rules
    const magicRule = extractCddlRule(cddl, "magic_bytes");
    const magicMatch = /h'([0-9a-fA-F]+)'/.exec(magicRule);
    assert.ok(magicMatch !== null, "magic_bytes hex literal missing in wire.cddl");
    const cddlMagic = magicMatch[1]!.toLowerCase();
    assert.equal(cddlMagic, CVS_MAGIC_HEX);
    assert.equal(parseAikenHex(aikenConsts.get("magic"), "magic"), CVS_MAGIC_HEX);

    const wireVerRule = extractCddlRule(cddl, "wire_version");
    const wireVerMatch = /=\s*(\d+)/.exec(wireVerRule);
    assert.ok(wireVerMatch !== null, "wire_version int literal missing in wire.cddl");
    assert.equal(Number(wireVerMatch[1]), CVS_WIRE_VERSION);
    assert.equal(Number(parseAikenInt(aikenConsts.get("wire_version"), "wire_version")), CVS_WIRE_VERSION);

    // Header domain constants in wire.cddl vs constants.ak vs @cvs/core
    const parseCddlHeaderHex = (key: string): string => {
      const m = new RegExp(`;\\s+${key}\\s*=\\s*h'([0-9a-fA-F]+)'`).exec(cddl);
      assert.ok(m !== null, `Missing ${key} in wire.cddl header`);
      return m[1]!.toLowerCase();
    };
    const parseCddlHeaderInt = (key: string): bigint => {
      const m = new RegExp(`;\\s+${key}\\s*=\\s*(\\d+)`).exec(cddl);
      assert.ok(m !== null, `Missing ${key} in wire.cddl header`);
      return BigInt(m[1]!);
    };

    assert.equal(parseCddlHeaderHex("MAGIC"), CVS_MAGIC_HEX);
    assert.equal(parseCddlHeaderHex("TOKEN_CONFIG"), TOKEN_CONFIG_HEX);
    assert.equal(parseAikenHex(aikenConsts.get("token_config"), "token_config"), TOKEN_CONFIG_HEX);
    assert.equal(parseCddlHeaderHex("TOKEN_STATE"), TOKEN_STATE_HEX);
    assert.equal(parseAikenHex(aikenConsts.get("token_state"), "token_state"), TOKEN_STATE_HEX);
    assert.equal(parseCddlHeaderHex("TOKEN_REGISTRY"), TOKEN_REGISTRY_HEX);
    assert.equal(parseAikenHex(aikenConsts.get("token_registry"), "token_registry"), TOKEN_REGISTRY_HEX);
    assert.equal(parseCddlHeaderHex("CIP67_REF_PREFIX"), CIP67_REF_PREFIX_HEX);
    assert.equal(parseAikenHex(aikenConsts.get("cip67_ref_prefix"), "cip67_ref_prefix"), CIP67_REF_PREFIX_HEX);
    assert.equal(parseCddlHeaderHex("CIP67_FT_PREFIX"), CIP67_FT_PREFIX_HEX);
    assert.equal(parseAikenHex(aikenConsts.get("cip67_ft_prefix"), "cip67_ft_prefix"), CIP67_FT_PREFIX_HEX);

    assert.equal(parseCddlHeaderInt("BPS_DENOM"), BPS_DENOM);
    assert.equal(parseAikenInt(aikenConsts.get("bps_denom"), "bps_denom"), BPS_DENOM);
    assert.equal(parseCddlHeaderInt("SECONDS_PER_YEAR"), MS_PER_YEAR / 1000n);
    assert.equal(parseAikenInt(aikenConsts.get("seconds_per_year"), "seconds_per_year"), MS_PER_YEAR / 1000n);
    assert.equal(parseAikenInt(aikenConsts.get("seconds_per_year"), "seconds_per_year") * 1000n, MS_PER_YEAR);
    assert.equal(parseCddlHeaderInt("MS_PER_YEAR"), MS_PER_YEAR);
    assert.equal(parseAikenInt(aikenConsts.get("ms_per_year"), "ms_per_year"), MS_PER_YEAR);
    assert.equal(parseCddlHeaderInt("MGMT_FEE_DENOM"), MGMT_FEE_DENOM);
    assert.equal(parseAikenInt(aikenConsts.get("mgmt_fee_denom"), "mgmt_fee_denom"), MGMT_FEE_DENOM);
    assert.equal(BPS_DENOM * MS_PER_YEAR, MGMT_FEE_DENOM);

    // Numeric range rules in wire.cddl vs constants.ak vs @cvs/core
    const parseCddlMax = (ruleName: string): bigint => {
      const rule = extractCddlRule(cddl, ruleName);
      const m = /\d+\.\.(\d+)/.exec(rule);
      assert.ok(m !== null, `Range missing in wire.cddl rule "${ruleName}"`);
      return BigInt(m[1]!);
    };

    assert.equal(parseCddlMax("bps"), MAX_ENTRY_EXIT_BPS);
    assert.equal(parseCddlMax("bps"), MAX_NAV_DEV_BPS);
    assert.equal(parseAikenInt(aikenConsts.get("max_entry_exit_bps"), "max_entry_exit_bps"), MAX_ENTRY_EXIT_BPS);
    assert.equal(parseCddlMax("mgmt_bps"), MAX_MGMT_BPS);
    assert.equal(parseAikenInt(aikenConsts.get("max_mgmt_bps"), "max_mgmt_bps"), MAX_MGMT_BPS);
    assert.equal(parseCddlMax("perf_bps"), MAX_PERF_BPS);
    assert.equal(parseAikenInt(aikenConsts.get("max_perf_bps"), "max_perf_bps"), MAX_PERF_BPS);
    assert.equal(parseCddlMax("posix_ms"), POSIX_MS_MAX);
    assert.equal(parseAikenInt(aikenConsts.get("posix_ms_max"), "posix_ms_max"), POSIX_MS_MAX);

    // 128-bit UQTY / SQTY bounds
    assert.ok(cddl.includes(UQTY_MAX.toString()), "wire.cddl missing 2^128 - 1 UQTY_MAX");
    assert.equal(parseAikenInt(aikenConsts.get("uqty_max"), "uqty_max"), UQTY_MAX);
    assert.equal(SQTY_MAX, UQTY_MAX);
    assert.equal(SQTY_MIN, -UQTY_MAX);

    // Operational caps & bitmasks
    const vaultTermsRule = extractCddlRule(cddl, "vault_terms");
    assert.ok(/max_batch:\s*1\.\.32/.test(vaultTermsRule), "vault_terms.max_batch must be 1..32");
    assert.equal(MAX_BATCH_HARD_CAP, 32);
    assert.equal(Number(parseAikenInt(aikenConsts.get("max_batch_hard_cap"), "max_batch_hard_cap")), MAX_BATCH_HARD_CAP);

    assert.equal(Number(parseAikenInt(aikenConsts.get("max_claim_delivery"), "max_claim_delivery")), MAX_CLAIMS_PER_TX);
    assert.equal(Number(parseAikenInt(aikenConsts.get("max_valuation_claims"), "max_valuation_claims")), MAX_VALUATION_CLAIMS);
    assert.equal(Number(parseAikenInt(aikenConsts.get("max_approved_templates"), "max_approved_templates")), MAX_TEMPLATES);

    // Cross-check max_position_slots & max_allowlist_entries across wire.cddl, constants.ak, schema.json, and @cvs/schemas
    const maxPositionSlots = Number(parseAikenInt(aikenConsts.get("max_position_slots"), "max_position_slots"));
    const maxAllowlistEntries = Number(parseAikenInt(aikenConsts.get("max_allowlist_entries"), "max_allowlist_entries"));
    assert.equal(maxPositionSlots, 16);
    assert.equal(maxAllowlistEntries, 16);

    const managedStateRule = extractCddlRule(cddl, "managed_state");
    assert.ok(
      new RegExp(`0\\.\\.${maxPositionSlots}`).test(managedStateRule),
      `wire.cddl managed_state must document 0..${maxPositionSlots} position_slots`,
    );
    const settlerPolicyRule = extractCddlRule(cddl, "settler_policy");
    assert.ok(
      new RegExp(`1\\.\\.${maxAllowlistEntries}`).test(settlerPolicyRule),
      `wire.cddl settler_policy must document 1..${maxAllowlistEntries} allowed entries`,
    );
    const acctProfileRule = extractCddlRule(cddl, "accounting_profile");
    assert.ok(
      new RegExp(`0\\.\\.${maxAllowlistEntries}`).test(acctProfileRule),
      `wire.cddl accounting_profile must document 0..${maxAllowlistEntries} allowed_adapters`,
    );

    const managedProps = schemaDefs["managed_state"]!["properties"] as Record<string, Record<string, unknown>>;
    assert.equal(managedProps["position_slots"]!["maxItems"], maxPositionSlots);
    const settlerAllowlistProps = (schemaDefs["settler_policy"]!["oneOf"] as Record<string, unknown>[])[1]![
      "properties"
    ] as Record<string, Record<string, unknown>>;
    assert.equal(settlerAllowlistProps["allowed"]!["maxItems"], maxAllowlistEntries);
    const managedAcctProps = (schemaDefs["accounting_profile"]!["oneOf"] as Record<string, unknown>[])[1]![
      "properties"
    ] as Record<string, Record<string, unknown>>;
    assert.equal(managedAcctProps["allowed_adapters"]!["maxItems"], maxAllowlistEntries);

    // Verify @cvs/schemas live boundary enforcement for max_position_slots & max_allowlist_entries
    const h28 = "aa".repeat(28);
    const h32 = "bb".repeat(32);
    const makeSlots = (count: number) =>
      Array.from({ length: count }, () => ({
        slotId: h32,
        adapterHash: h28,
        deployedPrincipal: 1n,
        deadlinePosixMs: null,
      }));
    encodeManagedState({
      strategyNonce: 1n,
      deployedValue: 0n,
      liabilities: 0n,
      navAnchorNum: 1n,
      navAnchorDen: 1n,
      positionSlots: makeSlots(maxPositionSlots),
    });
    assert.throws(() =>
      encodeManagedState({
        strategyNonce: 1n,
        deployedValue: 0n,
        liabilities: 0n,
        navAnchorNum: 1n,
        navAnchorDen: 1n,
        positionSlots: makeSlots(maxPositionSlots + 1),
      }),
    );

    const makeAllowlist = (count: number) =>
      Array.from({ length: count }, () => ({ kind: "Key" as const, vkh: h28 }));
    encodeSettlerConfig({ kind: "AllowlistedSettlers", allowed: makeAllowlist(maxAllowlistEntries) });
    assert.throws(() =>
      encodeSettlerConfig({ kind: "AllowlistedSettlers", allowed: makeAllowlist(maxAllowlistEntries + 1) }),
    );
    encodeAccountingProfile({
      kind: "ManagedVault",
      valuationValidator: h28,
      maxValuationAgeMs: 60_000n,
      maxNavDeviationBps: 500n,
      allowedAdapters: Array.from({ length: maxAllowlistEntries }, () => h28),
    });
    assert.throws(() =>
      encodeAccountingProfile({
        kind: "ManagedVault",
        valuationValidator: h28,
        maxValuationAgeMs: 60_000n,
        maxNavDeviationBps: 500n,
        allowedAdapters: Array.from({ length: maxAllowlistEntries + 1 }, () => h28),
      }),
    );

    // Valuation claims 1..16 in wire.cddl comment
    const valEnvRule = extractCddlRule(cddl, "valuation_envelope");
    assert.ok(/1\.\.16\s+claims/.test(valEnvRule), "valuation_envelope must document 1..16 claims");

    // Mode & Pause bit flags
    assert.equal(Number(parseAikenInt(aikenConsts.get("mode_sync_entry"), "mode_sync_entry")), MODE_SYNC_ENTRY);
    assert.equal(Number(parseAikenInt(aikenConsts.get("mode_sync_exit"), "mode_sync_exit")), MODE_SYNC_EXIT);
    assert.equal(Number(parseAikenInt(aikenConsts.get("mode_async_entry"), "mode_async_entry")), MODE_ASYNC_ENTRY);
    assert.equal(Number(parseAikenInt(aikenConsts.get("mode_async_exit"), "mode_async_exit")), MODE_ASYNC_EXIT);
    assert.equal(Number(parseAikenInt(aikenConsts.get("pause_entry"), "pause_entry")), PAUSE_ENTRY);
    assert.equal(Number(parseAikenInt(aikenConsts.get("pause_exit"), "pause_exit")), PAUSE_EXIT);
    assert.equal(Number(parseAikenInt(aikenConsts.get("pause_strategy"), "pause_strategy")), PAUSE_STRATEGY);
    assert.equal(Number(parseAikenInt(aikenConsts.get("pause_async_request"), "pause_async_request")), PAUSE_ASYNC_REQUEST);
  });

  it("matches all 8 datum tags (0..7 -> #6.121..#6.127 + #6.1280) across wire.cddl, DATUM_TAGS, and types.ak", () => {
    const datumSpecs: readonly {
      readonly cddlRule: string;
      readonly coreKey: keyof typeof DATUM_TAGS;
      readonly aikenConst: string;
      readonly expectedTag: number;
      readonly expectedCborTag: number;
    }[] = [
      { cddlRule: "config_datum", coreKey: "ConfigDatum", aikenConst: "tag_config_datum", expectedTag: 0, expectedCborTag: 121 },
      { cddlRule: "state_datum", coreKey: "StateDatum", aikenConst: "tag_state_datum", expectedTag: 1, expectedCborTag: 122 },
      { cddlRule: "request_datum", coreKey: "RequestDatum", aikenConst: "tag_request_datum", expectedTag: 2, expectedCborTag: 123 },
      { cddlRule: "claim_datum", coreKey: "ClaimDatum", aikenConst: "tag_claim_datum", expectedTag: 3, expectedCborTag: 124 },
      { cddlRule: "registry_datum", coreKey: "RegistryDatum", aikenConst: "tag_registry_datum", expectedTag: 4, expectedCborTag: 125 },
      { cddlRule: "position_slot_datum", coreKey: "PositionSlotDatum", aikenConst: "tag_position_slot_datum", expectedTag: 5, expectedCborTag: 126 },
      { cddlRule: "request_escrow_datum", coreKey: "RequestEscrowDatum", aikenConst: "tag_request_escrow_datum", expectedTag: 6, expectedCborTag: 127 },
      { cddlRule: "claim_escrow_datum", coreKey: "ClaimEscrowDatum", aikenConst: "tag_claim_escrow_datum", expectedTag: 7, expectedCborTag: 1280 },
    ];

    assert.equal(Object.keys(DATUM_TAGS).length, datumSpecs.length);

    const cvsDatumRule = extractCddlRule(cddl, "cvs_datum");
    for (const spec of datumSpecs) {
      const rule = extractCddlRule(cddl, spec.cddlRule);
      const tagMatch = /=\s*#6\.(\d+)\s*\(/.exec(rule);
      assert.ok(tagMatch !== null, `Missing CBOR tag in wire.cddl rule "${spec.cddlRule}"`);
      const cborTag = Number(tagMatch[1]);
      assert.equal(cborTag, spec.expectedCborTag, `${spec.cddlRule} CBOR tag drift`);
      assert.equal(cborTagToConstrTag(cborTag), spec.expectedTag, `${spec.cddlRule} Constr tag drift`);
      assert.equal(DATUM_TAGS[spec.coreKey], spec.expectedTag, `DATUM_TAGS.${spec.coreKey} drift`);
      assert.equal(
        Number(parseAikenInt(aikenTypeConsts.get(spec.aikenConst), spec.aikenConst)),
        spec.expectedTag,
        `types.ak ${spec.aikenConst} drift`,
      );
      assert.ok(
        new RegExp(`\\b${spec.cddlRule}\\b`).test(cvsDatumRule),
        `cvs_datum union missing ${spec.cddlRule}`,
      );
    }
  });

  it("enforces exact 1-to-1 ordered field-list parity across wire.cddl, types.ak, and schema.json for all 8 datums and 10 key nested records", () => {
    const fieldOrderSpecs: readonly {
      readonly label: string;
      readonly cddlRule: string;
      readonly cddlCborTag?: number;
      readonly aikenType: string;
      readonly aikenCtor: string;
      readonly schemaDef: string;
      readonly schemaOneOfIndex?: number;
    }[] = [
      // All 8 top-level datums (Tags 0..7)
      { label: "ConfigDatum", cddlRule: "config_datum", aikenType: "ConfigDatum", aikenCtor: "ConfigDatum", schemaDef: "config_datum" },
      { label: "StateDatum", cddlRule: "state_datum", aikenType: "StateDatum", aikenCtor: "StateDatum", schemaDef: "state_datum" },
      { label: "RequestDatum", cddlRule: "request_datum", aikenType: "RequestDatum", aikenCtor: "RequestDatum", schemaDef: "request_datum" },
      { label: "ClaimDatum", cddlRule: "claim_datum", aikenType: "ClaimDatum", aikenCtor: "ClaimDatum", schemaDef: "claim_datum" },
      { label: "RegistryDatum", cddlRule: "registry_datum", aikenType: "RegistryDatum", aikenCtor: "RegistryDatum", schemaDef: "registry_datum" },
      { label: "PositionSlotDatum", cddlRule: "position_slot_datum", aikenType: "PositionSlotDatum", aikenCtor: "PositionSlotDatum", schemaDef: "position_slot_datum" },
      { label: "RequestEscrowDatum", cddlRule: "request_escrow_datum", aikenType: "RequestEscrowDatum", aikenCtor: "RequestEscrowDatum", schemaDef: "request_escrow_datum" },
      { label: "ClaimEscrowDatum", cddlRule: "claim_escrow_datum", aikenType: "ClaimEscrowDatum", aikenCtor: "ClaimEscrowDatum", schemaDef: "claim_escrow_datum" },
      // Key nested records (10)
      { label: "VaultTerms", cddlRule: "vault_terms", aikenType: "VaultTerms", aikenCtor: "VaultTerms", schemaDef: "vault_terms" },
      { label: "FeeSchedule", cddlRule: "fee_schedule", aikenType: "FeeSchedule", aikenCtor: "FeeSchedule", schemaDef: "fee_schedule" },
      { label: "FeeState", cddlRule: "fee_state", aikenType: "FeeState", aikenCtor: "FeeState", schemaDef: "fee_state" },
      { label: "ManagedState", cddlRule: "managed_state", aikenType: "ManagedState", aikenCtor: "ManagedState", schemaDef: "managed_state" },
      { label: "EpochState", cddlRule: "epoch_state", aikenType: "EpochState", aikenCtor: "EpochState", schemaDef: "epoch_state" },
      { label: "ModuleSet", cddlRule: "module_set", aikenType: "ModuleSet", aikenCtor: "ModuleSet", schemaDef: "module_set" },
      { label: "GovernanceConfig", cddlRule: "governance_config", aikenType: "GovernanceConfig", aikenCtor: "GovernanceConfig", schemaDef: "governance_config" },
      { label: "RecoveryHeader", cddlRule: "recovery_header", aikenType: "RecoveryHeader", aikenCtor: "RecoveryHeader", schemaDef: "recovery_header" },
      { label: "RequestBody", cddlRule: "request_body", aikenType: "RequestBody", aikenCtor: "RequestBody", schemaDef: "request_body" },
      {
        label: "PortfolioNAV",
        cddlRule: "valuation_claim",
        cddlCborTag: 122,
        aikenType: "ValuationClaim",
        aikenCtor: "PortfolioNAV",
        schemaDef: "valuation_claim",
        schemaOneOfIndex: 1,
      },
    ];

    for (const spec of fieldOrderSpecs) {
      const ruleBody = extractCddlRule(cddl, spec.cddlRule);
      const cddlFields = extractCddlConstrFields(ruleBody, spec.cddlCborTag);
      const aikenFields = extractAikenConstructorFields(aikenTypesSrc, spec.aikenType, spec.aikenCtor);

      assert.ok(cddlFields.length > 0, `${spec.label}: expected non-empty CDDL field list`);
      assert.deepEqual(
        aikenFields,
        cddlFields,
        `${spec.label}: field order/count drift between wire.cddl and types.ak`,
      );

      const schemaNode =
        spec.schemaOneOfIndex !== undefined
          ? (schemaDefs[spec.schemaDef]!["oneOf"] as Record<string, unknown>[])[spec.schemaOneOfIndex]!
          : schemaDefs[spec.schemaDef]!;
      const schemaFields = schemaNode["x-plutus-fields"];
      assert.ok(Array.isArray(schemaFields), `${spec.label}: missing x-plutus-fields in schema.json`);
      assert.deepEqual(
        schemaFields,
        cddlFields,
        `${spec.label}: field order/count drift between wire.cddl and schema.json x-plutus-fields`,
      );
    }
  });

  it("matches ALL 25 union types and live @cvs/schemas encoder Constr tags & arities across wire.cddl, types.ak, and @cvs/schemas", () => {
    const unionChecks: readonly { readonly cddlRule: string; readonly aikenType: string; readonly expectedTags: readonly number[] }[] = [
      // 9 core domain union types
      { cddlRule: "health_state", aikenType: "HealthState", expectedTags: [0, 1, 2, 3] },
      { cddlRule: "asset", aikenType: "Asset", expectedTags: [0, 1] },
      { cddlRule: "role_auth", aikenType: "RoleAuth", expectedTags: [0, 1, 2] },
      { cddlRule: "settler_policy", aikenType: "SettlerPolicy", expectedTags: [0, 1] },
      { cddlRule: "share_token_profile", aikenType: "ShareTokenProfile", expectedTags: [0, 1] },
      { cddlRule: "accounting_profile", aikenType: "AccountingProfile", expectedTags: [0, 1] },
      { cddlRule: "epoch_phase", aikenType: "EpochPhase", expectedTags: [0, 1, 2, 3] },
      { cddlRule: "request_kind", aikenType: "RequestKind", expectedTags: [0, 1] },
      { cddlRule: "delivery_mode", aikenType: "DeliveryMode", expectedTags: [0, 1] },
      // 16 redeemer, action & valuation union types
      { cddlRule: "guard_redeemer", aikenType: "GuardRedeemer", expectedTags: [0, 1, 2] },
      { cddlRule: "request_withdraw_redeemer", aikenType: "RequestWithdrawRedeemer", expectedTags: [0, 1] },
      { cddlRule: "vault_mint_redeemer", aikenType: "VaultMintRedeemer", expectedTags: [0, 1, 2] },
      { cddlRule: "factory_mint_redeemer", aikenType: "FactoryMintRedeemer", expectedTags: [0, 1, 2] },
      { cddlRule: "registry_spend_redeemer", aikenType: "RegistrySpendRedeemer", expectedTags: [0, 1, 2] },
      { cddlRule: "sync_op", aikenType: "SyncOp", expectedTags: [0, 1, 2, 3] },
      { cddlRule: "lifecycle_action", aikenType: "LifecycleAction", expectedTags: [0, 1] },
      { cddlRule: "admin_action", aikenType: "AdminAction", expectedTags: [0, 1, 2, 3, 4, 5] },
      { cddlRule: "managed_action", aikenType: "ManagedAction", expectedTags: [0, 1, 2, 3, 4] },
      { cddlRule: "config_action", aikenType: "ConfigAction", expectedTags: [0, 1, 2, 3] },
      { cddlRule: "metadata_action", aikenType: "MetadataAction", expectedTags: [0, 1] },
      { cddlRule: "epoch_action", aikenType: "EpochAction", expectedTags: [0, 1, 2, 3, 4] },
      { cddlRule: "fee_claim_mode", aikenType: "FeeClaimMode", expectedTags: [0, 1] },
      { cddlRule: "nav_basis", aikenType: "NavBasis", expectedTags: [0, 1, 2] },
      { cddlRule: "valuation_claim", aikenType: "ValuationClaim", expectedTags: [0, 1] },
      { cddlRule: "price_assertion", aikenType: "PriceAssertion", expectedTags: [0, 1, 2, 3, 4, 5] },
    ];

    for (const u of unionChecks) {
      const rule = extractCddlRule(cddl, u.cddlRule);
      const tags = extractCddlConstrTags(rule);
      assert.deepEqual(tags, [...u.expectedTags], `wire.cddl ${u.cddlRule} tags drifted`);
      const aikenCount = extractAikenVariantCount(aikenTypesSrc, u.aikenType);
      assert.equal(aikenCount, u.expectedTags.length, `types.ak ${u.aikenType} variant count drifted`);
    }

    // Verify top-level wrapper redeemers are Constr 0 (#6.121) in wire.cddl & single-variant in types.ak
    const wrapperRedeemers: readonly [string, string][] = [
      ["vault_withdraw_redeemer", "VaultWithdrawRedeemer"],
      ["vault_publish_redeemer", "VaultPublishRedeemer"],
      ["sync_logic_redeemer", "SyncLogicRedeemer"],
      ["batch_logic_redeemer", "BatchLogicRedeemer"],
      ["claim_logic_redeemer", "ClaimLogicRedeemer"],
      ["init_vault_redeemer", "InitVaultRedeemer"],
      ["lifecycle_logic_redeemer", "LifecycleLogicRedeemer"],
      ["admin_logic_redeemer", "AdminLogicRedeemer"],
      ["managed_logic_redeemer", "ManagedLogicRedeemer"],
      ["epoch_logic_redeemer", "EpochLogicRedeemer"],
    ];
    for (const [cddlRule, aikenType] of wrapperRedeemers) {
      const rule = extractCddlRule(cddl, cddlRule);
      assert.deepEqual(extractCddlConstrTags(rule), [0], `wire.cddl ${cddlRule} must be Constr 0`);
      assert.equal(extractAikenVariantCount(aikenTypesSrc, aikenType), 1, `types.ak ${aikenType} variant count`);
    }

    // Live @cvs/schemas encoder Constr tag + exact field-arity verification
    const assertConstr = (pd: PlutusData, expectedTag: number, expectedArity: number, label: string): readonly PlutusData[] => {
      assert.equal(pd.kind, "constr", `${label}: expected constr`);
      assert.equal(pd.tag, expectedTag, `${label}: expected tag ${expectedTag}, got ${pd.tag}`);
      assert.equal(pd.fields.length, expectedArity, `${label}: expected ${expectedArity} fields, got ${pd.fields.length}`);
      return pd.fields;
    };

    const h28: Hash28 = "aa".repeat(28);
    const h32: Hash32 = "bb".repeat(32);
    const outRef = { transactionId: h32, outputIndex: 0 };
    const addr: Address = { paymentCredential: { type: "VerificationKey", hash: h28 }, stakeCredential: null };
    const modules: ModuleSet = {
      stateGuard: h28,
      requestGuard: h28,
      claimScript: h28,
      configGuard: h28,
      metadataGuard: h28,
      lifecycleLogic: h28,
      adminLogic: h28,
      syncLogic: h28,
      batchLogic: h28,
      managedLogic: null,
      epochLogic: null,
    };
    const terms: ConfigDatum["terms"] = {
      networkDomain: h32,
      underlying: { kind: "Ada" },
      underlyingCip113: null,
      shareProfile: { kind: "Cip68Default", label: "637673" },
      accountingProfile: { kind: "DirectCustody" },
      stakeRef: null,
      virtualShares: 1n,
      virtualAssets: 1n,
      maxBacking: null,
      fees: { entryBps: 0n, exitBps: 0n, managementBps: 0n, performanceBps: 0n, feeRecipient: addr },
      settlers: { kind: "OpenAnySettler" },
      executionModes: MODE_SYNC_ENTRY | MODE_SYNC_EXIT,
      maxBatch: 8,
      maxRequestTtlMs: 3_600_000n,
      maxTxValidityMs: 600_000n,
      epochDrainTimeoutMs: 0n,
      minPartialRemainder: 0n,
      descriptorHash: null,
    };
    const governance: ConfigDatum["governance"] = {
      admin: { kind: "Key", vkh: h28 },
      pauseAuthority: null,
      manager: null,
      metadataAuthority: null,
      timelockDelayMs: 60_000n,
      maxPauseDurationMs: 60_000n,
      minReserveTopupLovelace: 2_000_000n,
    };
    const recovery = {
      vaultId: h28,
      controller: { kind: "Key" as const, vkh: h28 },
      refundAddress: addr,
      deadlinePosixMs: 1_700_000_000_000n,
    };

    // ALL 8 Datum encoders (Tags 0..7 + exact field counts)
    const sampleConfigDatum: ConfigDatum = {
      magic: CVS_MAGIC_HEX,
      wireVersion: CVS_WIRE_VERSION,
      vaultId: h28,
      factoryPolicy: null,
      seed: outRef,
      configVersion: 1n,
      terms,
      modules,
      governance,
      pendingUpdate: null,
      storageLovelace: 2_000_000n,
    };
    assertConstr(encodeConfigDatum(sampleConfigDatum), 0, 11, "ConfigDatum");

    const sampleStateDatum: StateDatum = {
      magic: CVS_MAGIC_HEX,
      wireVersion: CVS_WIRE_VERSION,
      vaultId: h28,
      configVersion: 1n,
      sequence: 0n,
      idleAssets: 0n,
      economicSupply: 0n,
      storageLovelace: 2_000_000n,
      health: { kind: "Healthy" },
      pause: null,
      fees: null,
      managed: null,
      epoch: null,
    };
    assertConstr(encodeStateDatum(sampleStateDatum), 1, 13, "StateDatum");

    const sampleRequestDatum: RequestDatum = {
      magic: CVS_MAGIC_HEX,
      wireVersion: CVS_WIRE_VERSION,
      recovery,
      economicBody: {
        configVersion: 1n,
        kind: "DepositExactGross",
        offered: 1_000_000n,
        minimumOutput: 1n,
        receiver: addr,
        deliveryMode: "FundedClaim",
        carryLovelace: 2_000_000n,
        settlerFee: 0n,
        allowPartialFill: false,
        epochId: null,
      },
    };
    assertConstr(encodeRequestDatum(sampleRequestDatum), 2, 4, "RequestDatum");

    const sampleClaimDatum: ClaimDatum = {
      magic: CVS_MAGIC_HEX,
      wireVersion: CVS_WIRE_VERSION,
      vaultId: h28,
      requestRef: outRef,
      stateRef: outRef,
      asset: { kind: "Ada" },
      economicQuantity: 1_000_000n,
      receiver: addr,
      carriedLovelace: 2_000_000n,
    };
    assertConstr(encodeClaimDatum(sampleClaimDatum), 3, 9, "ClaimDatum");

    const sampleRegistryDatum: RegistryDatum = {
      magic: CVS_MAGIC_HEX,
      wireVersion: CVS_WIRE_VERSION,
      factoryPolicy: h28,
      admin: { kind: "Key", vkh: h28 },
      deployer: null,
      approvedTemplates: [{ templateVersion: 1n, modules, active: true }],
      metadataUri: "https://example.org/registry.json",
    };
    assertConstr(encodeRegistryDatum(sampleRegistryDatum), 4, 7, "RegistryDatum");

    const samplePositionSlotDatum: PositionSlotDatum = {
      magic: CVS_MAGIC_HEX,
      wireVersion: CVS_WIRE_VERSION,
      vaultId: h28,
      slotId: h32,
      adapterHash: h28,
      adapterState: pdConstr(0, []),
    };
    assertConstr(encodePositionSlotDatum(samplePositionSlotDatum), 5, 6, "PositionSlotDatum");

    const sampleRequestEscrowDatum: RequestEscrowDatum = {
      magic: CVS_MAGIC_HEX,
      wireVersion: CVS_WIRE_VERSION,
      pairOutputIndex: 0,
      recovery,
    };
    assertConstr(encodeRequestEscrowDatum(sampleRequestEscrowDatum), 6, 4, "RequestEscrowDatum");

    const sampleClaimEscrowDatum: ClaimEscrowDatum = {
      magic: CVS_MAGIC_HEX,
      wireVersion: CVS_WIRE_VERSION,
      claimOutputIndex: 0,
      requestRef: outRef,
    };
    assertConstr(encodeClaimEscrowDatum(sampleClaimEscrowDatum), 7, 4, "ClaimEscrowDatum");

    // Guard / RequestWithdraw / VaultMint / FactoryMint / RegistrySpend / SyncOp
    assertConstr(encodeGuardRedeemer({ kind: "DelegateToLogic", logicScript: h28 }), 0, 1, "GuardRedeemer.DelegateToLogic");
    assertConstr(encodeGuardRedeemer({ kind: "CancelRequest", refundOutput: 0 }), 1, 1, "GuardRedeemer.CancelRequest");
    assertConstr(encodeGuardRedeemer({ kind: "ExpiryRefund", refundOutput: 0 }), 2, 1, "GuardRedeemer.ExpiryRefund");

    assertConstr(encodeRequestWithdrawRedeemer({ kind: "RecoveryConservation" }), 0, 0, "RequestWithdrawRedeemer.RecoveryConservation");
    assertConstr(encodeRequestWithdrawRedeemer({ kind: "SettlementConservation", batchLogic: h28 }), 1, 1, "RequestWithdrawRedeemer.SettlementConservation");

    assertConstr(encodeVaultMintRedeemer({ kind: "InitializeVaultMint", configOutput: 0, stateOutput: 1, metadataOutput: null }), 0, 3, "VaultMintRedeemer.InitializeVaultMint");
    assertConstr(encodeVaultMintRedeemer({ kind: "DelegateSupplyUpdate", stateInputRef: outRef }), 1, 1, "VaultMintRedeemer.DelegateSupplyUpdate");
    assertConstr(encodeVaultMintRedeemer({ kind: "BurnTerminalBeacons", stateInputRef: outRef }), 2, 1, "VaultMintRedeemer.BurnTerminalBeacons");

    assertConstr(encodeFactoryMintRedeemer({ kind: "InitRegistry", registryOutput: 0 }), 0, 1, "FactoryMintRedeemer.InitRegistry");
    assertConstr(encodeFactoryMintRedeemer({ kind: "RegisterVault", vaultId: h28, templateVersion: 1n, configOutput: 0 }), 1, 3, "FactoryMintRedeemer.RegisterVault");
    assertConstr(encodeFactoryMintRedeemer({ kind: "BurnVaultBeacon", vaultId: h28 }), 2, 1, "FactoryMintRedeemer.BurnVaultBeacon");

    assertConstr(encodeRegistrySpendRedeemer({ kind: "UpdateTemplates", registryOutput: 0 }), 0, 1, "RegistrySpendRedeemer.UpdateTemplates");
    assertConstr(encodeRegistrySpendRedeemer({ kind: "RotateAdmin", registryOutput: 0 }), 1, 1, "RegistrySpendRedeemer.RotateAdmin");
    assertConstr(encodeRegistrySpendRedeemer({ kind: "RotateDeployer", registryOutput: 0 }), 2, 1, "RegistrySpendRedeemer.RotateDeployer");

    assertConstr(encodeSyncOp({ kind: "Deposit", grossAssets: 1n, minShares: 1n }), 0, 2, "SyncOp.Deposit");
    assertConstr(encodeSyncOp({ kind: "Mint", exactShares: 1n, maxAssets: 1n }), 1, 2, "SyncOp.Mint");
    assertConstr(encodeSyncOp({ kind: "Withdraw", netAssets: 1n, maxShares: 1n }), 2, 2, "SyncOp.Withdraw");
    assertConstr(encodeSyncOp({ kind: "Redeem", exactShares: 1n, minAssets: 1n }), 3, 2, "SyncOp.Redeem");

    // FeeClaimMode (Tags 0..1, arity 2)
    assertConstr(encodeFeeClaimMode({ kind: "ClaimUnderlying", amount: 1n, feeOutput: 0 }), 0, 2, "FeeClaimMode.ClaimUnderlying");
    assertConstr(encodeFeeClaimMode({ kind: "ClaimFeeShares", amount: 1n, feeOutput: 0 }), 1, 2, "FeeClaimMode.ClaimFeeShares");

    // AdminAction (Tags 0..5)
    assertConstr(encodeAdminAction({ kind: "CollectFees", claim: { kind: "ClaimUnderlying", amount: 1n, feeOutput: 0 } }), 0, 1, "AdminAction.CollectFees");
    assertConstr(encodeAdminAction({ kind: "TopUpReserve", addedLovelace: 1n }), 1, 1, "AdminAction.TopUpReserve");
    assertConstr(encodeAdminAction({ kind: "SetPause", newFlags: 0, expiresAt: null }), 2, 2, "AdminAction.SetPause");
    assertConstr(encodeAdminAction({ kind: "SetHealth", newHealth: { kind: "Healthy" } }), 3, 1, "AdminAction.SetHealth");
    assertConstr(encodeAdminAction({ kind: "InsolventWipeoutRedeem", exactShares: 1n, receiverOutput: null }), 4, 2, "AdminAction.InsolventWipeoutRedeem");
    assertConstr(encodeAdminAction({ kind: "Recapitalize", amount: 1n }), 5, 1, "AdminAction.Recapitalize");

    // ConfigAction (ALL 4 tags including ProposeUpdate = 0)
    assertConstr(
      encodeConfigAction({
        kind: "ProposeUpdate",
        update: { proposedTerms: terms, proposedModules: modules, proposedGovernance: governance, executableAfter: 1_700_000_000_000n },
        configOutput: 0,
        addedStorageLovelace: 0n,
      }),
      0,
      3,
      "ConfigAction.ProposeUpdate",
    );
    assertConstr(encodeConfigAction({ kind: "CancelUpdate", configOutput: 0 }), 1, 1, "ConfigAction.CancelUpdate");
    assertConstr(encodeConfigAction({ kind: "DelegateExecuteUpdate", stateInputRef: outRef }), 2, 1, "ConfigAction.DelegateExecuteUpdate");
    assertConstr(encodeConfigAction({ kind: "ConfigBurnOnClose", stateInputRef: outRef }), 3, 1, "ConfigAction.ConfigBurnOnClose");

    // MetadataAction (Tags 0..1)
    assertConstr(encodeMetadataAction({ kind: "UpdateMetadata", metadataOutput: 0 }), 0, 1, "MetadataAction.UpdateMetadata");
    assertConstr(encodeMetadataAction({ kind: "MetadataBurnOnClose", stateInputRef: outRef }), 1, 1, "MetadataAction.MetadataBurnOnClose");

    // LifecycleAction (via encodeLifecycleLogicRedeemer: outer tag 0 arity 6, inner action tags 0..1)
    const lfExec = assertConstr(
      encodeLifecycleLogicRedeemer({
        magic: CVS_MAGIC_HEX,
        wireVersion: CVS_WIRE_VERSION,
        vaultId: h28,
        stateInputRef: outRef,
        stateOutput: 0,
        action: { kind: "ExecuteUpdate", configInputRef: outRef, configOutput: 1 },
      }),
      0,
      6,
      "LifecycleLogicRedeemer(ExecuteUpdate)",
    );
    assertConstr(lfExec[5]!, 0, 2, "LifecycleAction.ExecuteUpdate");
    const lfClose = assertConstr(
      encodeLifecycleLogicRedeemer({
        magic: CVS_MAGIC_HEX,
        wireVersion: CVS_WIRE_VERSION,
        vaultId: h28,
        stateInputRef: outRef,
        stateOutput: null,
        action: { kind: "FinalizeClose", sweepOutput: 0 },
      }),
      0,
      6,
      "LifecycleLogicRedeemer(FinalizeClose)",
    );
    assertConstr(lfClose[5]!, 1, 1, "LifecycleAction.FinalizeClose");

    // ManagedAction (via encodeManagedLogicRedeemer: outer tag 0 arity 6, inner action tags 0..4)
    const managedBase = {
      magic: CVS_MAGIC_HEX,
      wireVersion: CVS_WIRE_VERSION,
      vaultId: h28,
      stateInputRef: outRef,
      stateOutput: 0,
    };
    assertConstr(
      assertConstr(
        encodeManagedLogicRedeemer({
          ...managedBase,
          action: { kind: "Allocate", adapterHash: h28, amount: 1n, newSlot: null, adapterOutput: 1, addedStorageLovelace: 0n },
        }),
        0,
        6,
        "ManagedLogicRedeemer(Allocate)",
      )[5]!,
      0,
      5,
      "ManagedAction.Allocate",
    );
    assertConstr(
      assertConstr(
        encodeManagedLogicRedeemer({
          ...managedBase,
          action: { kind: "Unwind", adapterHash: h28, returnedAssets: 0n, closedSlotId: null, newOrUpdatedSlot: null },
        }),
        0,
        6,
        "ManagedLogicRedeemer(Unwind)",
      )[5]!,
      1,
      4,
      "ManagedAction.Unwind",
    );
    assertConstr(
      assertConstr(
        encodeManagedLogicRedeemer({
          ...managedBase,
          action: { kind: "Harvest", adapterHash: h28, harvestedAssets: 1n, isNewYield: true },
        }),
        0,
        6,
        "ManagedLogicRedeemer(Harvest)",
      )[5]!,
      2,
      3,
      "ManagedAction.Harvest",
    );
    assertConstr(
      assertConstr(
        encodeManagedLogicRedeemer({
          ...managedBase,
          action: { kind: "Rebalance", adapterHash: h28, closedSlotId: null, newSlot: null },
        }),
        0,
        6,
        "ManagedLogicRedeemer(Rebalance)",
      )[5]!,
      3,
      3,
      "ManagedAction.Rebalance",
    );
    assertConstr(
      assertConstr(
        encodeManagedLogicRedeemer({
          ...managedBase,
          action: { kind: "CheckpointNAV", feeClaim: null },
        }),
        0,
        6,
        "ManagedLogicRedeemer(CheckpointNAV)",
      )[5]!,
      4,
      1,
      "ManagedAction.CheckpointNAV",
    );

    // EpochAction (via encodeEpochLogicRedeemer: outer tag 0 arity 6, inner action tags 0..4)
    const epochBase = {
      magic: CVS_MAGIC_HEX,
      wireVersion: CVS_WIRE_VERSION,
      vaultId: h28,
      stateInputRef: outRef,
      stateOutput: 0,
    };
    assertConstr(
      assertConstr(
        encodeEpochLogicRedeemer({ ...epochBase, action: { kind: "SealEpoch", sealedDeposits: 0n, sealedRedemptions: 0n } }),
        0,
        6,
        "EpochLogicRedeemer(SealEpoch)",
      )[5]!,
      0,
      2,
      "EpochAction.SealEpoch",
    );
    assertConstr(
      assertConstr(
        encodeEpochLogicRedeemer({ ...epochBase, action: { kind: "BeginRealizing" } }),
        0,
        6,
        "EpochLogicRedeemer(BeginRealizing)",
      )[5]!,
      1,
      0,
      "EpochAction.BeginRealizing",
    );
    assertConstr(
      assertConstr(
        encodeEpochLogicRedeemer({ ...epochBase, action: { kind: "LockEpochReady", exitLiquidity: 0n, fillNum: 1n, fillDen: 1n } }),
        0,
        6,
        "EpochLogicRedeemer(LockEpochReady)",
      )[5]!,
      2,
      3,
      "EpochAction.LockEpochReady",
    );
    assertConstr(
      assertConstr(
        encodeEpochLogicRedeemer({ ...epochBase, action: { kind: "CompleteEpoch" } }),
        0,
        6,
        "EpochLogicRedeemer(CompleteEpoch)",
      )[5]!,
      3,
      0,
      "EpochAction.CompleteEpoch",
    );
    assertConstr(
      assertConstr(
        encodeEpochLogicRedeemer({ ...epochBase, action: { kind: "AbortEpoch" } }),
        0,
        6,
        "EpochLogicRedeemer(AbortEpoch)",
      )[5]!,
      4,
      0,
      "EpochAction.AbortEpoch",
    );

    // ValuationEnvelope, ValuationClaim, NavBasis, PriceAssertion
    assertConstr(encodeNavBasis({ kind: "OnChainSnapshot", stateRef: outRef }), 0, 1, "NavBasis.OnChainSnapshot");
    assertConstr(encodeNavBasis({ kind: "StrategyNonceExternal", strategyNonce: 1n }), 1, 1, "NavBasis.StrategyNonceExternal");
    assertConstr(encodeNavBasis({ kind: "EpochAttested", epochId: 1n, sealedSeq: 2n, strategyNonce: 3n }), 2, 3, "NavBasis.EpochAttested");

    assertConstr(encodePriceAssertion({ kind: "ConvertToShares", assetsIn: 1n, sharesOut: 1n }), 0, 2, "PriceAssertion.ConvertToShares");
    assertConstr(encodePriceAssertion({ kind: "ConvertToAssets", sharesIn: 1n, assetsOut: 1n }), 1, 2, "PriceAssertion.ConvertToAssets");
    assertConstr(encodePriceAssertion({ kind: "PreviewDeposit", grossIn: 1n, sharesOut: 1n }), 2, 2, "PriceAssertion.PreviewDeposit");
    assertConstr(encodePriceAssertion({ kind: "PreviewMint", sharesOut: 1n, grossIn: 1n }), 3, 2, "PriceAssertion.PreviewMint");
    assertConstr(encodePriceAssertion({ kind: "PreviewWithdraw", netOut: 1n, sharesIn: 1n }), 4, 2, "PriceAssertion.PreviewWithdraw");
    assertConstr(encodePriceAssertion({ kind: "PreviewRedeem", sharesIn: 1n, netOut: 1n }), 5, 2, "PriceAssertion.PreviewRedeem");

    const validity = { validFrom: 1000n, validTo: 2000n };
    const assetPriceClaim = {
      kind: "AssetPrice" as const,
      marketId: { kind: "Ada" as const },
      subjectAsset: { kind: "Ada" as const },
      denomAsset: { kind: "Ada" as const },
      validity,
      assertions: [{ kind: "ConvertToShares" as const, assetsIn: 100n, sharesOut: 100n }],
    };
    const portfolioNavClaim = {
      kind: "PortfolioNAV" as const,
      vaultId: h28,
      denomAsset: { kind: "Ada" as const },
      basis: { kind: "StrategyNonceExternal" as const, strategyNonce: 1n },
      validity,
      grossAssets: 100n,
      totalLiabilities: 10n,
      netEquity: 90n,
    };
    assertConstr(encodeValuationClaim(assetPriceClaim), 0, 5, "ValuationClaim.AssetPrice");
    assertConstr(encodeValuationClaim(portfolioNavClaim), 1, 7, "ValuationClaim.PortfolioNAV");
    assertConstr(
      encodeValuationEnvelope({
        magic: CVS_MAGIC_HEX,
        wireVersion: CVS_WIRE_VERSION,
        claims: [assetPriceClaim, portfolioNavClaim],
        evidence: pdInt(0),
      }),
      0,
      4,
      "ValuationEnvelope",
    );
  });
});

// ----------------------------------------------------------------------------
// 2. schema.json Integrity & Bounds Parity
// ----------------------------------------------------------------------------

describe("Spec-Drift #2: specs/vectors/schema.json integrity & bounds parity", () => {
  const schema = JSON.parse(readFileSync(SCHEMA_JSON_PATH, "utf8")) as Record<string, unknown>;
  const defs = schema["$defs"] as Record<string, Record<string, unknown>>;

  it("has zero broken or non-local $refs and strictly paired x-plutus-constr <-> x-cbor-tag mappings", () => {
    const brokenRefs: string[] = [];
    const nonLocalRefs: string[] = [];
    const badTagPairs: string[] = [];
    const unpairedTags: string[] = [];
    let refCount = 0;
    let constrCount = 0;

    walkJson(schema, "$", (obj, nodePath) => {
      if (typeof obj["$ref"] === "string") {
        refCount++;
        const ref = obj["$ref"];
        if (!ref.startsWith("#/")) {
          nonLocalRefs.push(`${nodePath} -> ${ref}`);
        } else {
          const target = resolveJsonPointer(schema, ref);
          if (target === undefined) {
            brokenRefs.push(`${nodePath} -> ${ref}`);
          }
        }
      }
      const hasConstr = Object.prototype.hasOwnProperty.call(obj, "x-plutus-constr");
      const hasCborTag = Object.prototype.hasOwnProperty.call(obj, "x-cbor-tag");
      if (hasConstr !== hasCborTag) {
        unpairedTags.push(`${nodePath}: x-plutus-constr=${String(obj["x-plutus-constr"])}, x-cbor-tag=${String(obj["x-cbor-tag"])}`);
      } else if (hasConstr && hasCborTag) {
        if (typeof obj["x-plutus-constr"] !== "number" || typeof obj["x-cbor-tag"] !== "number") {
          badTagPairs.push(`${nodePath}: non-numeric constr/cbor tags`);
        } else {
          constrCount++;
          const expectedCbor = constrTagToCborTag(obj["x-plutus-constr"]);
          if (obj["x-cbor-tag"] !== expectedCbor) {
            badTagPairs.push(`${nodePath}: constr=${obj["x-plutus-constr"]} cbor=${obj["x-cbor-tag"]} (expected ${expectedCbor})`);
          }
        }
      }
    });

    assert.ok(refCount > 50, `Expected >50 $refs in schema.json, found ${refCount}`);
    assert.ok(constrCount > 50, `Expected >50 x-plutus-constr nodes in schema.json, found ${constrCount}`);
    assert.deepEqual(nonLocalRefs, [], `Non-local $refs in schema.json: ${nonLocalRefs.join("; ")}`);
    assert.deepEqual(brokenRefs, [], `Broken $refs in schema.json: ${brokenRefs.join("; ")}`);
    assert.deepEqual(unpairedTags, [], `Unpaired x-plutus-constr/x-cbor-tag in schema.json: ${unpairedTags.join("; ")}`);
    assert.deepEqual(badTagPairs, [], `Mismatched x-plutus-constr/x-cbor-tag: ${badTagPairs.join("; ")}`);
  });

  it("matches x-constants, all 8 datum tags, and every numeric/collection bound against @cvs/core", () => {
    const xc = schema["x-constants"] as Record<string, unknown>;
    assert.equal(xc["MAGIC"], CVS_MAGIC_HEX);
    assert.equal(xc["WIRE_VERSION"], CVS_WIRE_VERSION);
    assert.equal(xc["TOKEN_CONFIG"], TOKEN_CONFIG_HEX);
    assert.equal(xc["TOKEN_STATE"], TOKEN_STATE_HEX);
    assert.equal(xc["TOKEN_REGISTRY"], TOKEN_REGISTRY_HEX);
    assert.equal(xc["CIP67_REF_PREFIX"], CIP67_REF_PREFIX_HEX);
    assert.equal(xc["CIP67_FT_PREFIX"], CIP67_FT_PREFIX_HEX);
    assert.equal(BigInt(String(xc["BPS_DENOM"])), BPS_DENOM);
    assert.equal(BigInt(String(xc["SECONDS_PER_YEAR"])), MS_PER_YEAR / 1000n);
    assert.equal(BigInt(String(xc["MS_PER_YEAR"])), MS_PER_YEAR);
    assert.equal(BigInt(String(xc["MGMT_FEE_DENOM"])), MGMT_FEE_DENOM);

    // Magic & wire_version defs
    assert.equal(defs["magic_bytes"]!["const"], CVS_MAGIC_HEX);
    assert.equal(defs["wire_version"]!["const"], CVS_WIRE_VERSION);

    // All 8 datum tags 0..7
    const datumMap: readonly [string, keyof typeof DATUM_TAGS][] = [
      ["config_datum", "ConfigDatum"],
      ["state_datum", "StateDatum"],
      ["request_datum", "RequestDatum"],
      ["claim_datum", "ClaimDatum"],
      ["registry_datum", "RegistryDatum"],
      ["position_slot_datum", "PositionSlotDatum"],
      ["request_escrow_datum", "RequestEscrowDatum"],
      ["claim_escrow_datum", "ClaimEscrowDatum"],
    ];
    const cvsDatumOneOf = defs["cvs_datum"]!["oneOf"] as { $ref: string }[];
    assert.equal(cvsDatumOneOf.length, datumMap.length);
    for (const [defName, coreKey] of datumMap) {
      const expectedTag = DATUM_TAGS[coreKey];
      const def = defs[defName]!;
      assert.equal(def["x-plutus-constr"], expectedTag, `schema.json ${defName} constr tag`);
      assert.equal(def["x-cbor-tag"], constrTagToCborTag(expectedTag), `schema.json ${defName} CBOR tag`);
      assert.ok(
        cvsDatumOneOf.some((entry) => entry.$ref === `#/$defs/${defName}`),
        `cvs_datum.oneOf missing #/$defs/${defName}`,
      );
    }

    // Numeric & collection bounds
    assert.equal(defs["uqty"]!["x-min"], "0");
    assert.equal(defs["uqty"]!["x-max"], UQTY_MAX.toString());
    assert.equal(defs["uqty_pos"]!["x-min"], "1");
    assert.equal(defs["uqty_pos"]!["x-max"], UQTY_MAX.toString());
    assert.equal(defs["sqty"]!["x-min"], SQTY_MIN.toString());
    assert.equal(defs["sqty"]!["x-max"], SQTY_MAX.toString());
    assert.equal(BigInt(Number(defs["posix_ms"]!["maximum"])), POSIX_MS_MAX);

    assert.equal(BigInt(Number(defs["bps"]!["maximum"])), MAX_ENTRY_EXIT_BPS);
    assert.equal(BigInt(Number(defs["mgmt_bps"]!["maximum"])), MAX_MGMT_BPS);
    assert.equal(BigInt(Number(defs["perf_bps"]!["maximum"])), MAX_PERF_BPS);

    // max_nav_deviation_bps references bps (0..9999 == MAX_NAV_DEV_BPS)
    const managedProfile = (defs["accounting_profile"]!["oneOf"] as Record<string, unknown>[])[1]!;
    const managedProps = managedProfile["properties"] as Record<string, Record<string, unknown>>;
    assert.equal(managedProps["max_nav_deviation_bps"]!["$ref"], "#/$defs/bps");
    assert.equal(BigInt(Number(defs["bps"]!["maximum"])), MAX_NAV_DEV_BPS);

    // Collection caps
    const vaultTermsProps = defs["vault_terms"]!["properties"] as Record<string, Record<string, unknown>>;
    assert.equal(vaultTermsProps["max_batch"]!["minimum"], 1);
    assert.equal(vaultTermsProps["max_batch"]!["maximum"], MAX_BATCH_HARD_CAP);
    assert.equal(vaultTermsProps["execution_modes"]!["minimum"], 3);
    assert.equal(vaultTermsProps["execution_modes"]!["maximum"], 15);

    const valEnvProps = defs["valuation_envelope"]!["properties"] as Record<string, Record<string, unknown>>;
    assert.equal(valEnvProps["claims"]!["maxItems"], MAX_VALUATION_CLAIMS);

    const claimLogicProps = defs["claim_logic_redeemer"]!["properties"] as Record<string, Record<string, unknown>>;
    assert.equal(claimLogicProps["entries"]!["maxItems"], MAX_CLAIMS_PER_TX);

    const regProps = defs["registry_datum"]!["properties"] as Record<string, Record<string, unknown>>;
    assert.equal(regProps["approved_templates"]!["maxItems"], MAX_TEMPLATES);
  });
});

// ----------------------------------------------------------------------------
// 3. cvs-api-v1.yaml Schema-Driven OpenAPI 3.1 Contract & Live HTTP Conformance
// ----------------------------------------------------------------------------

describe("Spec-Drift #3: cvs-api-v1.yaml OpenAPI 3.1 contract & schema-driven live HTTP conformance", () => {
  const yamlSrc = readFileSync(OPENAPI_YAML_PATH, "utf8");
  const openapiDoc = parseYamlDocument(yamlSrc) as Record<string, unknown>;

  it("parses cvs-api-v1.yaml cleanly (openapi 3.1.0, 10 paths, 71 schemas) with zero broken or non-local $refs", () => {
    assert.equal(openapiDoc["openapi"], "3.1.0");
    assert.equal(openapiDoc["jsonSchemaDialect"], "https://json-schema.org/draft/2020-12/schema");

    const paths = openapiDoc["paths"] as Record<string, Record<string, unknown>>;
    const expectedPaths: readonly [string, "get" | "post"][] = [
      ["/v1/health/live", "get"],
      ["/v1/health/ready", "get"],
      ["/v1/status", "get"],
      ["/v1/vaults", "get"],
      ["/v1/vaults/{vaultId}", "get"],
      ["/v1/vaults/{vaultId}/read", "post"],
      ["/v1/vaults/{vaultId}/requests", "get"],
      ["/v1/vaults/{vaultId}/claims", "get"],
      ["/v1/vaults/{vaultId}/nav", "get"],
      ["/v1/discover", "get"],
    ];

    assert.equal(Object.keys(paths).length, 10, `Expected 10 OpenAPI paths, got ${Object.keys(paths).length}`);
    for (const [p, method] of expectedPaths) {
      assert.ok(Object.prototype.hasOwnProperty.call(paths, p), `cvs-api-v1.yaml missing path ${p}`);
      assert.ok(
        Object.prototype.hasOwnProperty.call(paths[p], method),
        `cvs-api-v1.yaml path ${p} missing method ${method}`,
      );
    }

    const components = openapiDoc["components"] as Record<string, Record<string, unknown>>;
    const schemas = components["schemas"]!;
    assert.equal(Object.keys(schemas).length, 71, `Expected 71 OpenAPI schemas, got ${Object.keys(schemas).length}`);

    // Walk entire parsed AST so BOTH quoted and unquoted $refs are validated
    const brokenRefs: string[] = [];
    const nonLocalRefs: string[] = [];
    let totalRefs = 0;

    walkJson(openapiDoc, "$", (obj, nodePath) => {
      if (typeof obj["$ref"] === "string") {
        totalRefs++;
        const ref = obj["$ref"];
        if (!ref.startsWith("#/components/")) {
          nonLocalRefs.push(`${nodePath} -> ${ref}`);
        } else if (resolveJsonPointer(openapiDoc, ref) === undefined) {
          brokenRefs.push(`${nodePath} -> ${ref}`);
        }
      }
    });

    assert.ok(totalRefs > 40, `Expected >40 OpenAPI $refs, found ${totalRefs}`);
    assert.deepEqual(nonLocalRefs, [], `Non-component OpenAPI $refs: ${nonLocalRefs.join(", ")}`);
    assert.deepEqual(brokenRefs, [], `Broken OpenAPI $refs: ${brokenRefs.join(", ")}`);

    // Self-test validator rejects malformed values (proving validator is strictly enforced)
    const basisSchema = resolveJsonPointer(openapiDoc, "#/components/schemas/BasisCursor") as Record<string, unknown>;
    assert.ok(
      validateOpenApiSchema(
        openapiDoc,
        basisSchema,
        {
          slot: 1,
          blockHash: "ab".repeat(32),
          stateRef: null,
          sequence: "1",
          configVersion: 1,
          strategyNonce: "0",
          extraForbiddenKey: true,
        },
        "selfTest.extraKey",
      ).length > 0,
      "Validator must reject additionalProperties: false violations",
    );
    assert.ok(
      validateOpenApiSchema(
        openapiDoc,
        basisSchema,
        {
          slot: -1,
          blockHash: "not-hex",
          stateRef: "bad-ref",
          sequence: "01",
          configVersion: 1,
          strategyNonce: "0",
        },
        "selfTest.badFields",
      ).length >= 4,
      "Validator must enforce minimum, pattern, and oneOf",
    );
  });

  it("validates EVERY live HTTP response across all 10 endpoints + 400/404/405/409/413/503 directly against parsed cvs-api-v1.yaml schemas", async () => {
    const SLOT_CFG = CARDANO_SLOT_CONFIGS.preprod;
    const VAULT_ID: Hash28 = "a1".repeat(28);
    const FACTORY_ID: Hash28 = "f1".repeat(28);
    const SHARE_LABEL = "6d435653"; // "mCVS"
    const SHARE_NAME = `${CIP67_FT_PREFIX_HEX}${SHARE_LABEL}`;
    const REF_NFT_NAME = `${CIP67_REF_PREFIX_HEX}${SHARE_LABEL}`;
    const VAL_VALIDATOR: Hash28 = "61".repeat(28);
    const ADAPTER_HASH: Hash28 = "62".repeat(28);
    const SLOT_ID_1: Hash32 = "71".repeat(32);
    const ALICE_VKH: Hash28 = "51".repeat(28);
    const FEE_VKH: Hash28 = "53".repeat(28);
    const ADMIN_VKH: Hash28 = "41".repeat(28);

    const MODULES: ModuleSet = {
      stateGuard: "21".repeat(28),
      requestGuard: "22".repeat(28),
      claimScript: "23".repeat(28),
      configGuard: "24".repeat(28),
      metadataGuard: "25".repeat(28),
      lifecycleLogic: "26".repeat(28),
      adminLogic: "27".repeat(28),
      syncLogic: "28".repeat(28),
      batchLogic: "29".repeat(28),
      managedLogic: "2a".repeat(28),
      epochLogic: null,
    };

    const scriptAddr = (hash: Hash28): Address => ({
      paymentCredential: { type: "Script", hash },
      stakeCredential: null,
    });
    const aliceAddr: Address = {
      paymentCredential: { type: "VerificationKey", hash: ALICE_VKH },
      stakeCredential: null,
    };
    const feeAddr: Address = {
      paymentCredential: { type: "VerificationKey", hash: FEE_VKH },
      stakeCredential: null,
    };

    const db = new CvsIndexerDb(":memory:");
    let dbClosed = false;
    try {
      const ingestor = new CvsBlockIngestor({
        db,
        networkId: 0,
        networkMagic: 1,
        slotConfig: SLOT_CFG,
        trackedVaults: [VAULT_ID],
        trackedFactories: [FACTORY_ID],
        trackAllVaults: true,
        maxReadyLagSlots: 60,
      });

      const slot1 = 100_000;
      const slot2 = 100_010;
      const t1Ms = slotToPosixMs(BigInt(slot1), SLOT_CFG);
      const t2Ms = slotToPosixMs(BigInt(slot2), SLOT_CFG);

      const configDatum: ConfigDatum = {
        magic: CVS_MAGIC_HEX,
        wireVersion: CVS_WIRE_VERSION,
        vaultId: VAULT_ID,
        factoryPolicy: FACTORY_ID,
        seed: { transactionId: "10".repeat(32), outputIndex: 0 },
        configVersion: 1n,
        terms: {
          networkDomain: "01".repeat(32),
          underlying: { kind: "Ada" },
          underlyingCip113: null,
          shareProfile: { kind: "Cip68Default", label: SHARE_LABEL },
          accountingProfile: {
            kind: "ManagedVault",
            valuationValidator: VAL_VALIDATOR,
            maxValuationAgeMs: 600_000n,
            maxNavDeviationBps: 500n,
            allowedAdapters: [ADAPTER_HASH],
          },
          stakeRef: null,
          virtualShares: 1_000n,
          virtualAssets: 1n,
          maxBacking: 1_000_000_000_000n,
          fees: {
            entryBps: 50n,
            exitBps: 25n,
            managementBps: 100n,
            performanceBps: 1_000n,
            feeRecipient: feeAddr,
          },
          settlers: { kind: "OpenAnySettler" },
          executionModes: MODE_SYNC_ENTRY | MODE_SYNC_EXIT | MODE_ASYNC_ENTRY | MODE_ASYNC_EXIT,
          maxBatch: 16,
          maxRequestTtlMs: 86_400_000n,
          maxTxValidityMs: 600_000n,
          epochDrainTimeoutMs: 0n,
          minPartialRemainder: 0n,
          descriptorHash: null,
        },
        modules: MODULES,
        governance: {
          admin: { kind: "Key", vkh: ADMIN_VKH },
          pauseAuthority: { kind: "Key", vkh: ADMIN_VKH },
          manager: { kind: "Key", vkh: ADMIN_VKH },
          metadataAuthority: { kind: "Key", vkh: ADMIN_VKH },
          timelockDelayMs: 3_600_000n,
          maxPauseDurationMs: 86_400_000n,
          minReserveTopupLovelace: 2_000_000n,
        },
        pendingUpdate: null,
        storageLovelace: 2_000_000n,
      };

      const stateDatum: StateDatum = {
        magic: CVS_MAGIC_HEX,
        wireVersion: CVS_WIRE_VERSION,
        vaultId: VAULT_ID,
        configVersion: 1n,
        sequence: 1n,
        idleAssets: 50_000_000n,
        economicSupply: 100_000_000n,
        storageLovelace: 2_000_000n,
        health: { kind: "Healthy" },
        pause: null,
        fees: {
          owedFees: 0n,
          feeMgmtRem: 0n,
          lastFeeTimestamp: t1Ms,
          hwmNum: 100_000_001n,
          hwmDen: 100_001_000n,
        },
        managed: {
          strategyNonce: 1n,
          deployedValue: 50_000_000n,
          liabilities: 0n,
          navAnchorNum: 100_000_001n,
          navAnchorDen: 100_001_000n,
          positionSlots: [
            {
              slotId: SLOT_ID_1,
              adapterHash: ADAPTER_HASH,
              deployedPrincipal: 50_000_000n,
              deadlinePosixMs: t2Ms + 86_400_000n,
            },
          ],
        },
        epoch: null,
      };

      const metaPd = encodeCip68MetadataDatum({
        name: "Managed ADA Vault",
        ticker: "mCVS",
        decimals: 6,
        description: "OpenAPI conformance test vault",
        logo: "https://example.org/logo.png",
        vaultId: VAULT_ID,
        underlying: { kind: "Ada" },
        factoryPolicy: FACTORY_ID,
      });

      const tx1Id: Hash32 = "c1".repeat(32);
      ingestor.applyBlock({
        slot: slot1,
        blockHash: "b1".repeat(32),
        height: 1,
        transactions: [
          {
            txId: tx1Id,
            inputs: ["10".repeat(32) + "#0"],
            outputs: [
              {
                address: scriptAddr(MODULES.configGuard),
                value: {
                  lovelace: 2_000_000n,
                  assets: {
                    [`${VAULT_ID}.${TOKEN_CONFIG_HEX}`]: 1n,
                    [`${FACTORY_ID}.${VAULT_ID}`]: 1n,
                  },
                },
                inlineDatumCbor: encodePlutusData(encodeConfigDatum(configDatum)),
              },
              {
                address: scriptAddr(MODULES.stateGuard),
                value: {
                  lovelace: 52_000_000n,
                  assets: { [`${VAULT_ID}.${TOKEN_STATE_HEX}`]: 1n },
                },
                inlineDatumCbor: encodePlutusData(encodeStateDatum(stateDatum)),
              },
              {
                address: scriptAddr(MODULES.metadataGuard),
                value: {
                  lovelace: 2_000_000n,
                  assets: { [`${VAULT_ID}.${REF_NFT_NAME}`]: 1n },
                },
                inlineDatumCbor: encodePlutusData(metaPd),
              },
              {
                address: aliceAddr,
                value: {
                  lovelace: 2_000_000n,
                  assets: { [`${VAULT_ID}.${SHARE_NAME}`]: 100_000_000n },
                },
              },
            ],
            mint: {
              [`${VAULT_ID}.${TOKEN_CONFIG_HEX}`]: 1n,
              [`${VAULT_ID}.${TOKEN_STATE_HEX}`]: 1n,
              [`${VAULT_ID}.${REF_NFT_NAME}`]: 1n,
              [`${VAULT_ID}.${SHARE_NAME}`]: 100_000_000n,
            },
          },
        ],
      });

      // Block 2: Submit two async RequestDatum UTxOs (output 0 stays open; output 1 settled in Block 3)
      const tx2Id: Hash32 = "c2".repeat(32);
      const requestDatum: RequestDatum = {
        magic: CVS_MAGIC_HEX,
        wireVersion: CVS_WIRE_VERSION,
        recovery: {
          vaultId: VAULT_ID,
          controller: { kind: "Key", vkh: ALICE_VKH },
          refundAddress: aliceAddr,
          deadlinePosixMs: t2Ms + 3_600_000n,
        },
        economicBody: {
          configVersion: 1n,
          kind: "DepositExactGross",
          offered: 10_000_000n,
          minimumOutput: 9_000_000n,
          receiver: aliceAddr,
          deliveryMode: "FundedClaim",
          carryLovelace: 2_000_000n,
          settlerFee: 500_000n,
          allowPartialFill: false,
          epochId: null,
        },
      };

      const reqCbor = encodePlutusData(encodeRequestDatum(requestDatum));
      ingestor.applyBlock({
        slot: slot2,
        blockHash: "b2".repeat(32),
        height: 2,
        transactions: [
          {
            txId: tx2Id,
            inputs: ["11".repeat(32) + "#0"],
            outputs: [
              {
                address: scriptAddr(MODULES.requestGuard),
                value: { lovelace: 12_500_000n },
                inlineDatumCbor: reqCbor,
              },
              {
                address: scriptAddr(MODULES.requestGuard),
                value: { lovelace: 12_500_000n },
                inlineDatumCbor: reqCbor,
              },
            ],
          },
        ],
      });

      // Block 3: Settle Request #2 (tx2Id#1) against StateDatum (tx1Id#1) -> continuing StateDatum + Funded ClaimDatum
      const slot3 = 100_020;
      const t3Ms = slotToPosixMs(BigInt(slot3), SLOT_CFG);
      const tx3Id: Hash32 = "c3".repeat(32);
      const stateDatum2: StateDatum = {
        ...stateDatum,
        sequence: 2n,
        idleAssets: stateDatum.idleAssets + 10_000_000n,
        economicSupply: stateDatum.economicSupply + 9_500_000n,
      };
      const claimDatum: ClaimDatum = {
        magic: CVS_MAGIC_HEX,
        wireVersion: CVS_WIRE_VERSION,
        vaultId: VAULT_ID,
        requestRef: { transactionId: tx2Id, outputIndex: 1 },
        stateRef: { transactionId: tx1Id, outputIndex: 1 },
        asset: { kind: "NativeAsset", policy: VAULT_ID, name: SHARE_NAME },
        economicQuantity: 9_500_000n,
        receiver: aliceAddr,
        carriedLovelace: 2_000_000n,
      };

      ingestor.applyBlock({
        slot: slot3,
        blockHash: "b3".repeat(32),
        height: 3,
        transactions: [
          {
            txId: tx3Id,
            inputs: [`${tx1Id}#1`, `${tx2Id}#1`],
            outputs: [
              {
                address: scriptAddr(MODULES.stateGuard),
                value: {
                  lovelace: 62_000_000n,
                  assets: { [`${VAULT_ID}.${TOKEN_STATE_HEX}`]: 1n },
                },
                inlineDatumCbor: encodePlutusData(encodeStateDatum(stateDatum2)),
              },
              {
                address: scriptAddr(MODULES.claimScript!),
                value: {
                  lovelace: 2_000_000n,
                  assets: { [`${VAULT_ID}.${SHARE_NAME}`]: 9_500_000n },
                },
                inlineDatumCbor: encodePlutusData(encodeClaimDatum(claimDatum)),
              },
            ],
            mint: { [`${VAULT_ID}.${SHARE_NAME}`]: 9_500_000n },
          },
        ],
      });

      // Seed Mode 2 pull-oracle NAV snapshot with open position mark
      ingestor.ingestNavSnapshot({
        vaultId: VAULT_ID,
        basisKind: "strategy_nonce_external",
        basisKey: "strategy_nonce:1",
        strategyNonce: 1n,
        asOfSlot: slot3,
        validFrom: Number(t3Ms) - 60_000,
        validTo: Number(t3Ms) + 300_000,
        grossAssets: 52_000_000n,
        totalLiabilities: 1_000_000n,
        netEquity: 51_000_000n,
        provenance: "pull_oracle",
        positions: [
          {
            slotId: SLOT_ID_1,
            adapterHash: ADAPTER_HASH,
            deployedPrincipal: 50_000_000n,
            markedValue: 52_000_000n,
            deadlinePosixMs: Number(t3Ms) + 86_400_000,
          },
        ],
      });

      const router = createIndexerRouter(ingestor, { serverVersion: "0.1.0-spec-drift" });

      // 1. GET /v1/health/live (200)
      const rLive = await router.handleRequest({ method: "GET", url: "/v1/health/live" });
      assert.equal(rLive.status, 200);
      assertConformsToOpenApi(openapiDoc, getOpenApiResponseSchema(openapiDoc, "/v1/health/live", "get", 200), rLive.body, "GET /v1/health/live 200");

      // 2. GET /v1/health/ready (200)
      const rReady = await router.handleRequest({ method: "GET", url: "/v1/health/ready" });
      assert.equal(rReady.status, 200);
      assertConformsToOpenApi(openapiDoc, getOpenApiResponseSchema(openapiDoc, "/v1/health/ready", "get", 200), rReady.body, "GET /v1/health/ready 200");
      assert.equal((rReady.body as Record<string, unknown>)["dbHealthy"], true);

      // 3. GET /v1/status (200)
      const rStatus = await router.handleRequest({ method: "GET", url: "/v1/status" });
      assert.equal(rStatus.status, 200);
      assertConformsToOpenApi(openapiDoc, getOpenApiResponseSchema(openapiDoc, "/v1/status", "get", 200), rStatus.body, "GET /v1/status 200");
      assert.equal((rStatus.body as Record<string, unknown>)["wireVersion"], "CVS-WIRE-3");
      assert.equal((rStatus.body as Record<string, unknown>)["activeVaults"], 1);

      // 4. GET /v1/vaults (200)
      const rVaults = await router.handleRequest({ method: "GET", url: "/v1/vaults?limit=10" });
      assert.equal(rVaults.status, 200);
      assertConformsToOpenApi(openapiDoc, getOpenApiResponseSchema(openapiDoc, "/v1/vaults", "get", 200), rVaults.body, "GET /v1/vaults 200");
      assert.equal(((rVaults.body as Record<string, unknown>)["items"] as unknown[]).length, 1);

      // 5. GET /v1/vaults/{vaultId} (200) — explicitly assert non-null metadata & populated nav.totals.sharePrice
      const rDetail = await router.handleRequest({ method: "GET", url: `/v1/vaults/${VAULT_ID}` });
      assert.equal(rDetail.status, 200);
      assertConformsToOpenApi(openapiDoc, getOpenApiResponseSchema(openapiDoc, "/v1/vaults/{vaultId}", "get", 200), rDetail.body, "GET /v1/vaults/{vaultId} 200");
      const bDetail = rDetail.body as Record<string, unknown>;
      assert.ok(bDetail["metadata"] !== null && typeof bDetail["metadata"] === "object", "VaultDetailResponse.metadata must be populated");
      assertConformsToOpenApi(
        openapiDoc,
        resolveJsonPointer(openapiDoc, "#/components/schemas/VaultMetadata") as Record<string, unknown>,
        bDetail["metadata"],
        "VaultDetailResponse.metadata",
      );
      const detailNavTotals = (bDetail["nav"] as Record<string, unknown>)["totals"] as Record<string, unknown>;
      assert.ok(detailNavTotals["sharePrice"] !== undefined, "NavReport.totals.sharePrice must be populated");
      assertConformsToOpenApi(
        openapiDoc,
        resolveJsonPointer(openapiDoc, "#/components/schemas/NavSharePrice") as Record<string, unknown>,
        detailNavTotals["sharePrice"],
        "NavReport.totals.sharePrice",
      );

      // 6. POST /v1/vaults/{vaultId}/read (200 — all includes + all 6 quote ops + matching expectedBasis)
      const currentBasis = bDetail["basis"] as Record<string, unknown>;
      const rRead = await router.handleRequest({
        method: "POST",
        url: `/v1/vaults/${VAULT_ID}/read`,
        body: {
          expectedBasis: {
            stateRef: currentBasis["stateRef"],
            sequence: currentBasis["sequence"],
            configVersion: currentBasis["configVersion"],
            strategyNonce: currentBasis["strategyNonce"],
          },
          asOfPosixMs: Number(t3Ms),
          include: ["snapshot", "nav", "maxLimits", "ownership", "context"],
          owner: `vk:${ALICE_VKH}`,
          receiver: encodeAddressBech32(0, aliceAddr),
          quotes: [
            { op: "convertToShares", amount: "1000000" },
            { op: "convertToAssets", amount: "1000000" },
            { op: "previewDeposit", amount: "1000000" },
            { op: "previewMint", amount: "1000000" },
            { op: "previewWithdraw", amount: "1000000" },
            { op: "previewRedeem", amount: "1000000" },
          ],
        },
      });
      assert.equal(rRead.status, 200);
      assertConformsToOpenApi(openapiDoc, getOpenApiResponseSchema(openapiDoc, "/v1/vaults/{vaultId}/read", "post", 200), rRead.body, "POST /v1/vaults/{vaultId}/read 200");
      const bRead = rRead.body as Record<string, unknown>;
      assert.ok(bRead["snapshot"] !== undefined && bRead["nav"] !== undefined && bRead["maxLimits"] !== undefined);
      assert.ok(bRead["ownership"] !== undefined && bRead["context"] !== null && bRead["context"] !== undefined);
      const quotes = bRead["quotes"] as Record<string, unknown>[];
      assert.equal(quotes.length, 6);
      // Verify QuoteResponseItem outputs are populated (not just op+amount)
      const quoteByOp = new Map(quotes.map((q) => [String(q["op"]), q]));
      assert.ok(typeof quoteByOp.get("convertToShares")?.["shares"] === "string", "convertToShares must return shares");
      assert.ok(typeof quoteByOp.get("convertToAssets")?.["assets"] === "string", "convertToAssets must return assets");
      assert.ok(
        typeof quoteByOp.get("previewDeposit")?.["shares"] === "string" &&
          typeof quoteByOp.get("previewDeposit")?.["fee"] === "string",
        "previewDeposit must return shares + fee",
      );
      assert.ok(
        typeof quoteByOp.get("previewMint")?.["gross"] === "string" &&
          typeof quoteByOp.get("previewMint")?.["fee"] === "string",
        "previewMint must return gross + fee",
      );
      assert.ok(
        typeof quoteByOp.get("previewWithdraw")?.["shares"] === "string" &&
          typeof quoteByOp.get("previewWithdraw")?.["fee"] === "string",
        "previewWithdraw must return shares + fee",
      );
      assert.ok(
        typeof quoteByOp.get("previewRedeem")?.["net"] === "string" &&
          typeof quoteByOp.get("previewRedeem")?.["fee"] === "string",
        "previewRedeem must return net + fee",
      );

      // 7. GET /v1/vaults/{vaultId}/requests (200)
      const rReqs = await router.handleRequest({ method: "GET", url: `/v1/vaults/${VAULT_ID}/requests` });
      assert.equal(rReqs.status, 200);
      assertConformsToOpenApi(openapiDoc, getOpenApiResponseSchema(openapiDoc, "/v1/vaults/{vaultId}/requests", "get", 200), rReqs.body, "GET /v1/vaults/{vaultId}/requests 200");
      assert.equal(((rReqs.body as Record<string, unknown>)["items"] as unknown[]).length, 2);

      // 8. GET /v1/vaults/{vaultId}/claims (200)
      const rClaims = await router.handleRequest({ method: "GET", url: `/v1/vaults/${VAULT_ID}/claims` });
      assert.equal(rClaims.status, 200);
      assertConformsToOpenApi(openapiDoc, getOpenApiResponseSchema(openapiDoc, "/v1/vaults/{vaultId}/claims", "get", 200), rClaims.body, "GET /v1/vaults/{vaultId}/claims 200");
      assert.equal(((rClaims.body as Record<string, unknown>)["items"] as unknown[]).length, 1);

      // 9. GET /v1/vaults/{vaultId}/nav (200)
      const rNav = await router.handleRequest({ method: "GET", url: `/v1/vaults/${VAULT_ID}/nav` });
      assert.equal(rNav.status, 200);
      assertConformsToOpenApi(openapiDoc, getOpenApiResponseSchema(openapiDoc, "/v1/vaults/{vaultId}/nav", "get", 200), rNav.body, "GET /v1/vaults/{vaultId}/nav 200");

      // 10. GET /v1/discover?share={policy}.{assetName} (200)
      const rDisc = await router.handleRequest({
        method: "GET",
        url: `/v1/discover?share=${VAULT_ID}.${SHARE_NAME}`,
      });
      assert.equal(rDisc.status, 200);
      assertConformsToOpenApi(openapiDoc, getOpenApiResponseSchema(openapiDoc, "/v1/discover", "get", 200), rDisc.body, "GET /v1/discover 200");

      // Error 400: Bad Request
      const r400 = await router.handleRequest({ method: "GET", url: "/v1/vaults/not-a-hex-vault-id" });
      assert.equal(r400.status, 400);
      assertConformsToOpenApi(openapiDoc, getOpenApiResponseSchema(openapiDoc, "/v1/vaults/{vaultId}", "get", 400), r400.body, "GET /v1/vaults/{vaultId} 400");

      // Error 404: Not Found (unknown vault + unknown route)
      const r404Vault = await router.handleRequest({ method: "GET", url: `/v1/vaults/${"00".repeat(28)}` });
      assert.equal(r404Vault.status, 404);
      assertConformsToOpenApi(openapiDoc, getOpenApiResponseSchema(openapiDoc, "/v1/vaults/{vaultId}", "get", 404), r404Vault.body, "GET /v1/vaults/{vaultId} 404");

      const r404Route = await router.handleRequest({ method: "GET", url: "/v1/does-not-exist" });
      assert.equal(r404Route.status, 404);
      assertConformsToOpenApi(
        openapiDoc,
        resolveJsonPointer(openapiDoc, "#/components/schemas/ErrorResponse") as Record<string, unknown>,
        r404Route.body,
        "GET /v1/does-not-exist 404",
      );
      assert.equal((r404Route.body as Record<string, unknown>)["error"], "NOT_FOUND");

      // Error 405: Method Not Allowed + required Allow header (verified against OpenAPI response spec)
      const resp405LiveSpec = getOpenApiResponseObject(openapiDoc, "/v1/health/live", "get", 405);
      assert.equal(
        ((resp405LiveSpec["headers"] as Record<string, Record<string, unknown>>)["Allow"]!)["required"],
        true,
        "OpenAPI 405 must require Allow header",
      );
      const r405Live = await router.handleRequest({ method: "POST", url: "/v1/health/live" });
      assert.equal(r405Live.status, 405);
      assert.equal(r405Live.headers["allow"], "GET");
      assertConformsToOpenApi(openapiDoc, getOpenApiResponseSchema(openapiDoc, "/v1/health/live", "get", 405), r405Live.body, "POST /v1/health/live 405");
      assert.equal((r405Live.body as Record<string, unknown>)["error"], "METHOD_NOT_ALLOWED");

      const r405Read = await router.handleRequest({ method: "GET", url: `/v1/vaults/${VAULT_ID}/read` });
      assert.equal(r405Read.status, 405);
      assert.equal(r405Read.headers["allow"], "POST");
      assertConformsToOpenApi(openapiDoc, getOpenApiResponseSchema(openapiDoc, "/v1/vaults/{vaultId}/read", "post", 405), r405Read.body, "GET /v1/vaults/{vaultId}/read 405");
      assert.equal((r405Read.body as Record<string, unknown>)["error"], "METHOD_NOT_ALLOWED");

      // Error 409: BASIS_MISMATCH (additionalProperties: false, exact 3-key BasisMismatchError)
      const r409 = await router.handleRequest({
        method: "POST",
        url: `/v1/vaults/${VAULT_ID}/read`,
        body: { expectedBasis: { sequence: "999" } },
      });
      assert.equal(r409.status, 409);
      assertConformsToOpenApi(openapiDoc, getOpenApiResponseSchema(openapiDoc, "/v1/vaults/{vaultId}/read", "post", 409), r409.body, "POST /v1/vaults/{vaultId}/read 409");

      // Error 413: PAYLOAD_TOO_LARGE (> 1 MiB body via router & fetch handler)
      const hugePayload = `{"pad":"${"x".repeat(1_048_600)}"}`;
      const r413 = await router.handleRequest({
        method: "POST",
        url: `/v1/vaults/${VAULT_ID}/read`,
        body: hugePayload,
      });
      assert.equal(r413.status, 413);
      assertConformsToOpenApi(openapiDoc, getOpenApiResponseSchema(openapiDoc, "/v1/vaults/{vaultId}/read", "post", 413), r413.body, "POST /v1/vaults/{vaultId}/read 413");
      assert.equal((r413.body as Record<string, unknown>)["error"], "PAYLOAD_TOO_LARGE");

      const fetchFn = createFetchHandler(router);
      const f413 = await fetchFn(`http://indexer.local/v1/vaults/${VAULT_ID}/read`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: hugePayload,
      });
      assert.equal(f413.status, 413);
      const f413Body = await f413.json();
      assertConformsToOpenApi(openapiDoc, getOpenApiResponseSchema(openapiDoc, "/v1/vaults/{vaultId}/read", "post", 413), f413Body, "fetch POST /v1/vaults/{vaultId}/read 413");

      // Error 503: Unhealthy / closed DB on GET /v1/health/ready
      db.close();
      dbClosed = true;
      const r503 = await router.handleRequest({ method: "GET", url: "/v1/health/ready" });
      assert.equal(r503.status, 503);
      assertConformsToOpenApi(openapiDoc, getOpenApiResponseSchema(openapiDoc, "/v1/health/ready", "get", 503), r503.body, "GET /v1/health/ready 503");
      const b503 = r503.body as Record<string, unknown>;
      assert.equal(b503["status"], "not_ready");
      assert.equal(b503["dbHealthy"], false);
    } finally {
      if (!dbClosed) db.close();
    }
  });
});

// ----------------------------------------------------------------------------
// 4. Lexer-Accurate Runtime Purity Gate (Zero-Node-Globals & Zero-WASM)
// ----------------------------------------------------------------------------

describe("Spec-Drift #4: Lexer-Accurate Runtime Purity Gate (Zero-Node-Globals & Zero-WASM)", () => {
  it("self-tests the JS/TS scanner against template interpolations, regex edge cases, bare/node: builtins, and globals", () => {
    const checkAll = (code: string) =>
      checkSourcePurity("synthetic.ts", code, { checkNodeGlobalsAndImports: true, checkWasm: true });

    // Must CATCH template literal `${...}` interpolations (never blanked!)
    assert.ok(checkAll("const x = `${process.env.X}`;").length > 0, "must catch `${process.env.X}`");
    assert.ok(checkAll("const x = `${Buffer.from(y)}`;").length > 0, "must catch `${Buffer.from(x)}`");
    assert.ok(checkAll("const x = `${WebAssembly.compile(b)}`;").length > 0, "must catch `${WebAssembly.compile(b)}`");
    assert.ok(
      checkAll("const x = `outer ${ { a: `${Buffer.from(y)}` }.a }`;").length > 0,
      "must catch nested braces & nested templates inside `${...}`",
    );

    // Must CATCH code following tricky regex literals (`/['"]/`, `/\/*/`) without desynchronizing
    assert.ok(checkAll("const r = /['\"]/ ; Buffer.from(x);").length > 0, "must catch `/['\"]/ ; Buffer.from(x)`");
    assert.ok(checkAll("const r = /\\/*/ ; Buffer.from(x);").length > 0, "must catch `/\\/*/ ; Buffer.from(x)`");
    assert.ok(checkAll("if (ok) /['\"]/ .test(s); process.exit(1);").length > 0, "must handle regex after if (...)");

    // Must CATCH bare & node:-prefixed static/dynamic imports and require()
    assert.ok(checkAll('import fs from "fs";').length > 0, 'must catch `import fs from "fs"`');
    assert.ok(checkAll('export { randomBytes } from "crypto";').length > 0, 'must catch `export ... from "crypto"`');
    assert.ok(checkAll("const m = await import(`node:fs`);").length > 0, "must catch `import(`node:fs`)`");
    assert.ok(checkAll("const m = await import('buffer');").length > 0, "must catch dynamic `import('buffer')`");
    assert.ok(checkAll('const c = require("crypto");').length > 0, 'must catch `require("crypto")`');
    assert.ok(checkAll("const c = require(`path`);").length > 0, "must catch `` require(`path`) ``");

    // Must CATCH bare process, destructured process, __dirname, __filename, and computed globalThis accesses
    assert.ok(checkAll("const { env } = process;").length > 0, "must catch `const { env } = process`");
    assert.ok(checkAll("const d = __dirname;").length > 0, "must catch `__dirname`");
    assert.ok(checkAll("const f = __filename;").length > 0, "must catch `__filename`");
    assert.ok(checkAll('const B = globalThis["Buffer"];').length > 0, 'must catch `globalThis["Buffer"]`');
    assert.ok(checkAll("const p = globalThis[`process`];").length > 0, "must catch `` globalThis[`process`] ``");
    assert.ok(checkAll('const b = globalThis?.["Buffer"];').length > 0, 'must catch globalThis?.["Buffer"]');
    assert.ok(checkAll('const w = globalThis["WebAssembly"];').length > 0, 'must catch globalThis["WebAssembly"]');
    assert.ok(checkAll('const w = globalThis?.["WebAssembly"];').length > 0, 'must catch globalThis?.["WebAssembly"]');
    assert.ok(checkAll('const r = globalThis["require"];').length > 0, 'must catch globalThis["require"]');
    assert.ok(checkAll('const b = globalThis["\\x42uffer"];').length > 0, 'must catch \\x-escaped globalThis["\\x42uffer"]');
    assert.ok(checkAll('const p = globalThis["\\u0070rocess"];').length > 0, 'must catch \\u-escaped globalThis["\\u0070rocess"]');
    assert.ok(
      checkAll("const ratio = x! / y; const b = Buffer.from(z) / 2;").length > 0,
      "must catch Buffer after TS postfix non-null assertion `x! / y`",
    );
    assert.ok(
      checkAll("const ratio = obj.default / y; const b = Buffer.from(z) / 2;").length > 0,
      "must catch Buffer after member keyword `obj.default / y`",
    );
    assert.ok(checkAll('import { x } from "@cvs/indexer";').length > 0, "must catch @cvs/indexer transitive import");
    assert.ok(checkAll('import { x } from "@cvs/testing";').length > 0, "must catch @cvs/testing transitive import");
    assert.ok(checkAll('import { x } from "@cvs/deploy";').length > 0, "must catch @cvs/deploy transitive import");
    assert.ok(
      checkAll('import { x } from "cardano-serialization-lib";').length > 0,
      "must catch cardano-serialization-lib WASM import",
    );
    assert.ok(
      checkAll('import { x } from "cardano-multiplatform-lib";').length > 0,
      "must catch cardano-multiplatform-lib WASM import",
    );
    assert.ok(
      checkAll('import { x } from "cardano-message-signing";').length > 0,
      "must catch cardano-message-signing WASM import",
    );
    assert.ok(checkAll('import { x } from "lucid-cardano";').length > 0, "must catch lucid-cardano WASM import");
    assert.ok(
      checkAll('import { x } from "@lucid-evolution/uplc";').length > 0,
      "must catch @lucid-evolution/uplc WASM import",
    );
    assert.ok(checkAll('import { x } from "wasm-bindgen";').length > 0, "must catch wasm-bindgen WASM import");
    assert.ok(checkAll('import { x } from "blake2b-wasm";').length > 0, "must catch blake2b-wasm WASM import");
    assert.ok(
      checkAll('import sodium from "libsodium-wrappers-sumo";').length > 0,
      "must catch libsodium-wrappers-sumo WASM import",
    );

    // Must CATCH undeclared phantom hoisted imports (static & dynamic, bare & scoped)
    const declaredPure = new Set(["zod", "@noble/hashes"]);
    const checkWithDeclared = (code: string) =>
      checkSourcePurity("synthetic.ts", code, {
        checkNodeGlobalsAndImports: true,
        checkWasm: true,
        declaredDependencies: declaredPure,
      });
    assert.ok(
      checkWithDeclared('import { WebSocketServer } from "ws";').length > 0,
      'must catch phantom undeclared bare import "ws"',
    );
    assert.ok(
      checkWithDeclared('import { Blaze } from "@blaze-cardano/sdk";').length > 0,
      'must catch phantom undeclared scoped import "@blaze-cardano/sdk"',
    );
    assert.ok(
      checkWithDeclared('const m = await import("@blaze-cardano/ogmios");').length > 0,
      'must catch phantom undeclared dynamic import "@blaze-cardano/ogmios"',
    );

    // Must ALLOW declared vetted pure-JS external dependencies (and relative imports) in browser/edge SDKs
    assert.deepEqual(
      checkWithDeclared(`
        import { z } from "zod";
        import { blake2b } from "@noble/hashes/blake2b";
        import { helper } from "./local.ts";
        export const ok = [z, blake2b, helper];
      `),
      [],
      "Scanner must permit declared vetted pure-JS external dependencies and relative imports",
    );

    // Must NOT false-positive on comments, plain string/template text, or normal division
    assert.deepEqual(
      checkAll(`
        // Buffer.from(x); process.env.SECRET; import fs from "fs"; WebAssembly.compile(b);
        /* require("crypto"); globalThis["Buffer"]; __dirname; .wasm */
        const msg = "Cip113Programmable functions require Buffer or process explanation";
        const tpl = \`plain text mentioning Buffer and process without interpolation\`;
        const ratio = a / b / c;
        const arrBuf = new ArrayBuffer(8);
      `),
      [],
      "Scanner must not false-positive on comments, plain strings/templates, division, or ArrayBuffer",
    );
  });

  it("enforces ZERO Node built-in imports, globals, or forbidden transitive imports across packages/{core,schemas,client,tx,keeper}/src", () => {
    const violations: string[] = [];

    for (const pkg of PURE_PACKAGES) {
      const srcDir = join(PACKAGES_DIR, pkg, "src");
      const files = walkSourceFiles(srcDir);
      assert.ok(files.length > 0, `Expected source files in packages/${pkg}/src`);

      for (const file of files) {
        const raw = readFileSync(file, "utf8");
        const rel = relative(GREENFIELD_ROOT, file);
        violations.push(
          ...checkSourcePurity(rel, raw, { checkNodeGlobalsAndImports: true, checkWasm: false }),
        );
      }
    }

    assert.deepEqual(
      violations,
      [],
      `Runtime Purity Gate (Zero-Node-Globals) failed:\n  - ${violations.join("\n  - ")}`,
    );
  });

  it("enforces ZERO WASM references (WebAssembly, .wasm, wasm-bindgen, CSL, lucid-cardano) across ALL packages/*/src/**/*.{ts,mts,js,mjs,cjs}", () => {
    const violations: string[] = [];
    const pkgDirs = readdirSync(PACKAGES_DIR).filter((entry) =>
      statSync(join(PACKAGES_DIR, entry)).isDirectory(),
    );
    const expectedPackages: readonly string[] = [...PURE_PACKAGES, ...NODE_PACKAGES];
    assert.deepEqual(
      [...pkgDirs].sort(),
      [...expectedPackages].sort(),
      "Workspace package classification mismatch: every directory under greenfield/packages must be explicitly classified in PURE_PACKAGES or NODE_PACKAGES",
    );

    let scannedFiles = 0;
    for (const pkg of pkgDirs.sort()) {
      const files = walkSourceFiles(join(PACKAGES_DIR, pkg, "src"));
      for (const file of files) {
        scannedFiles++;
        const raw = readFileSync(file, "utf8");
        const rel = relative(GREENFIELD_ROOT, file);
        violations.push(
          ...checkSourcePurity(rel, raw, { checkNodeGlobalsAndImports: false, checkWasm: true }),
        );
      }
    }

    assert.ok(scannedFiles > 0, "Expected at least one source file scanned across packages/*/src");
    assert.deepEqual(
      violations,
      [],
      `Runtime Purity Gate (Zero-WASM) failed:\n  - ${violations.join("\n  - ")}`,
    );
  });

  it("audits every workspace package.json for dependency policy and forbids undeclared phantom hoisted imports in src/**/*.ts", () => {
    const violations: string[] = [];
    const pkgDirs = readdirSync(PACKAGES_DIR).filter((entry) =>
      statSync(join(PACKAGES_DIR, entry)).isDirectory(),
    );
    const allPackages: readonly string[] = [...PURE_PACKAGES, ...NODE_PACKAGES];
    assert.deepEqual(
      [...pkgDirs].sort(),
      [...allPackages].sort(),
      "Workspace package classification mismatch: every directory under greenfield/packages must be explicitly classified in PURE_PACKAGES or NODE_PACKAGES",
    );

    const declaredByPkg = new Map<string, Set<string>>();

    for (const pkg of PURE_PACKAGES) {
      const pkgJsonPath = join(PACKAGES_DIR, pkg, "package.json");
      const pkgJson = JSON.parse(readFileSync(pkgJsonPath, "utf8")) as Record<string, unknown>;
      const ownName = String(pkgJson["name"]);
      assert.equal(ownName, `@cvs/${pkg}`);
      const declared = new Set<string>();
      declaredByPkg.set(pkg, declared);

      for (const depField of ["dependencies", "optionalDependencies", "peerDependencies"] as const) {
        const deps = pkgJson[depField] as Record<string, string> | undefined;
        if (!deps) continue;
        for (const depName of Object.keys(deps)) {
          declared.add(depName);
          if (depName === ownName) {
            violations.push(`${ownName} (${depField}): self-dependency ${depName}`);
          } else if (isNodeBuiltinSpecifier(depName)) {
            violations.push(`${ownName} (${depField}): forbidden Node built-in dependency "${depName}"`);
          } else if (
            FORBIDDEN_TRANSITIVE_PACKAGES.some(
              (forbidden) => depName === forbidden || depName.startsWith(`${forbidden}/`),
            )
          ) {
            violations.push(
              `${ownName} (${depField}): forbidden Node-only workspace dependency "${depName}"`,
            );
          } else if (FORBIDDEN_WASM_SPECIFIER_RE.test(depName)) {
            violations.push(`${ownName} (${depField}): forbidden WASM dependency "${depName}"`);
          }
        }
      }
    }

    // Verify Node-only packages (@cvs/indexer, @cvs/testing, @cvs/deploy) are recognized workspace packages
    // with no self-dependencies or forbidden WASM bindings (standard OSS npm deps are freely allowed).
    for (const pkg of NODE_PACKAGES) {
      const pkgJsonPath = join(PACKAGES_DIR, pkg, "package.json");
      assert.ok(existsSync(pkgJsonPath), `Missing package.json for Node workspace package @cvs/${pkg}`);
      const pkgJson = JSON.parse(readFileSync(pkgJsonPath, "utf8")) as Record<string, unknown>;
      const ownName = String(pkgJson["name"]);
      assert.equal(ownName, `@cvs/${pkg}`);
      const declared = new Set<string>();
      declaredByPkg.set(pkg, declared);

      for (const depField of ["dependencies", "optionalDependencies", "peerDependencies"] as const) {
        const deps = pkgJson[depField] as Record<string, string> | undefined;
        if (!deps) continue;
        for (const depName of Object.keys(deps)) {
          declared.add(depName);
          if (depName === ownName) {
            violations.push(`${ownName} (${depField}): self-dependency ${depName}`);
          } else if (FORBIDDEN_WASM_SPECIFIER_RE.test(depName)) {
            violations.push(`${ownName} (${depField}): forbidden WASM dependency "${depName}"`);
          }
        }
      }
    }

    // Enforce zero phantom hoisted imports across EVERY workspace package (PURE_PACKAGES + NODE_PACKAGES)
    for (const pkg of allPackages) {
      const declared = declaredByPkg.get(pkg)!;
      const srcFiles = walkSourceFiles(join(PACKAGES_DIR, pkg, "src"));
      assert.ok(srcFiles.length > 0, `Expected source files in packages/${pkg}/src`);
      for (const file of srcFiles) {
        const raw = readFileSync(file, "utf8");
        const rel = relative(GREENFIELD_ROOT, file);
        violations.push(
          ...checkSourcePurity(rel, raw, {
            checkNodeGlobalsAndImports: false,
            checkWasm: false,
            declaredDependencies: declared,
          }),
        );
      }
    }

    assert.deepEqual(
      violations,
      [],
      `Workspace dependency policy & phantom-import audit failed:\n  - ${violations.join("\n  - ")}`,
    );
  });
});
