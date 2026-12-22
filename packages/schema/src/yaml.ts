import { LineCounter, parseDocument, stringify, isNode, type Document } from "yaml";
import { canonicalize } from "./canonical.js";
import type { Diagnostic, WorkflowDef } from "./types.js";
import { validateWorkflow, type ValidateOptions, hasErrors } from "./validate.js";

export type ParseResult =
  | { workflow: WorkflowDef; diagnostics: Diagnostic[] }
  | { workflow?: undefined; diagnostics: Diagnostic[] };

/** All external definitions go through this boundary before they can be resolved or stored. */
export function parseWorkflow(input: unknown, opts: ValidateOptions = {}): ParseResult {
  const diagnostics = validateWorkflow(input, opts);
  if (hasErrors(diagnostics)) return { diagnostics };
  // Validation covers the entire definition. Canonicalization converts numeric timeouts to duration strings.
  return { workflow: canonicalize(input as WorkflowDef), diagnostics };
}

/** Find the closest node in the document for a path and return its 1-based line/col. */
function locate(doc: Document, lc: LineCounter, path: (string | number)[]): { line: number; col: number } | undefined {
  for (let n = path.length; n >= 0; n--) {
    const sub = path.slice(0, n);
    const node = sub.length ? doc.getIn(sub, true) : doc.contents;
    if (isNode(node) && node.range) {
      // Prefer the key position for mapping entries
      let offset = node.range[0];
      if (n === path.length && sub.length) {
        const parent = sub.length > 1 ? doc.getIn(sub.slice(0, -1), true) : doc.contents;
        const pair = (parent as { items?: { key?: { value?: unknown; range?: number[] } }[] } | null)?.items?.find(
          (it) => it.key && (it.key as { value?: unknown }).value === sub[sub.length - 1],
        );
        if (pair?.key?.range) offset = pair.key.range[0];
      }
      const pos = lc.linePos(offset);
      return { line: pos.line, col: pos.col };
    }
  }
  return undefined;
}

export function parseWorkflowYaml(text: string, opts: ValidateOptions = {}): ParseResult {
  const lc = new LineCounter();
  const doc = parseDocument(text, { lineCounter: lc, prettyErrors: false, uniqueKeys: true });
  const diagnostics: Diagnostic[] = [];
  for (const e of doc.errors) {
    const pos = e.linePos?.[0] ?? (e.pos ? lc.linePos(e.pos[0]) : undefined);
    diagnostics.push({
      severity: "error",
      code: "yaml_syntax",
      message: e.message.split("\n")[0],
      path: [],
      line: pos?.line,
      col: pos?.col,
    });
  }
  if (diagnostics.length) return { diagnostics };
  if (doc.contents === null) return { diagnostics: [{ severity: "error", code: "empty", message: "document is empty", path: [] }] };
  let value: unknown;
  try {
    value = doc.toJS({ maxAliasCount: 50 });
  } catch (e) {
    return { diagnostics: [{ severity: "error", code: "yaml_syntax", message: (e as Error).message, path: [] }] };
  }
  const result = parseWorkflow(value, opts);
  for (const diagnostic of result.diagnostics) {
    Object.assign(diagnostic, locate(doc, lc, diagnostic.path));
  }
  return result;
}

export function stringifyWorkflow(def: WorkflowDef): string {
  return stringify(canonicalize(def), { lineWidth: 0, blockQuote: "literal", aliasDuplicateObjects: false });
}

export function formatDiagnostic(d: Diagnostic): string {
  const loc = d.line ? `${d.line}:${d.col} ` : "";
  const path = d.path.length ? `${d.path.join(".")}: ` : "";
  return `${loc}${d.severity}: ${path}${d.message} [${d.code}]`;
}

/**
 * Set one value in a workflow's YAML text, keeping the rest of the file (comments, order, formatting) as it was.
 * Used by `oridag apply --dir` to point an imported workflow at a folder on this machine.
 */
export function setYamlValue(text: string, path: (string | number)[], value: unknown): string {
  const doc = parseDocument(text);
  if (doc.errors.length) throw new Error(doc.errors[0].message);
  doc.setIn(path, value);
  return doc.toString();
}
