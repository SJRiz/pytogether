import { Compartment, EditorState, Transaction } from "@codemirror/state";
import { indentUnit } from "@codemirror/language";

export const DEFAULT_INDENT_SIZE = 4;

/**
 * Returns CodeMirror extensions setting both the indent unit and tab display width.
 */
export function getIndentExtensions(size = DEFAULT_INDENT_SIZE) {
  const indentStr = " ".repeat(size);
  return [indentUnit.of(indentStr), EditorState.tabSize.of(size)];
}

/**
 * Creates a Compartment and helper to dynamically adjust indent size for a single editor view.
 */
export function createIndentCompartment() {
  return new Compartment();
}

/**
 * Infers whether an existing Python file uses 2-space or 4-space indentation.
 * Defaults to 4 spaces for empty, top-level-only, or 4-space files.
 */
export function detectIndentSize(code) {
  if (!code || typeof code !== "string") return DEFAULT_INDENT_SIZE;

  const lines = code.split(/\r?\n/);
  let twoSpaceSignals = 0;
  let fourSpaceSignals = 0;
  let prevWasBlockHeader = false;
  let prevHeaderIndent = 0;
  let inTripleQuote = null;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();

    if (inTripleQuote) {
      // Track exit from multiline triple-quoted string
      const idx = rawLine.indexOf(inTripleQuote);
      if (idx !== -1) {
        inTripleQuote = null;
      }
      prevWasBlockHeader = false;
      continue;
    }

    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }

    const leadingSpacesMatch = rawLine.match(/^( +)(?=\S)/);
    const indent = leadingSpacesMatch ? leadingSpacesMatch[1].length : 0;

    if (prevWasBlockHeader && indent > prevHeaderIndent) {
      const delta = indent - prevHeaderIndent;
      if (delta === 2) twoSpaceSignals += 3;
      else if (delta === 4) fourSpaceSignals += 3;
    }

    if (indent > 0 && !rawLine.startsWith("\t")) {
      if (indent % 4 === 2) twoSpaceSignals += 1;
      else if (indent % 4 === 0) fourSpaceSignals += 1;
    }

    // Track single-line openings into multiline strings
    const tripleDoubleCount = (trimmed.match(/"""/g) || []).length;
    const tripleSingleCount = (trimmed.match(/'''/g) || []).length;
    if (tripleDoubleCount % 2 === 1) {
      inTripleQuote = '"""';
    } else if (tripleSingleCount % 2 === 1) {
      inTripleQuote = "'''";
    }

    // Strip trailing inline comment before checking for block-opening colon
    const withoutComment = trimmed.replace(/#.*$/, "").trimEnd();
    prevWasBlockHeader = withoutComment.endsWith(":");
    prevHeaderIndent = indent;
  }

  if (twoSpaceSignals > fourSpaceSignals) {
    return 2;
  }
  return DEFAULT_INDENT_SIZE;
}

/**
 * Applies a formatted replacement string using a minimal prefix/suffix diff
 * so cursor stability and collaborative Yjs CRDT diffs stay clean.
 */
export function applyMinimalTextChange(view, newCode, userEventName = "format") {
  if (!view || typeof newCode !== "string") return false;
  const currentCode = view.state.doc.toString();
  if (currentCode === newCode) return false;

  let start = 0;
  const minLen = Math.min(currentCode.length, newCode.length);
  while (start < minLen && currentCode.charCodeAt(start) === newCode.charCodeAt(start)) {
    start++;
  }

  let endOld = currentCode.length;
  let endNew = newCode.length;
  while (
    endOld > start &&
    endNew > start &&
    currentCode.charCodeAt(endOld - 1) === newCode.charCodeAt(endNew - 1)
  ) {
    endOld--;
    endNew--;
  }

  view.dispatch({
    changes: {
      from: start,
      to: endOld,
      insert: newCode.slice(start, endNew),
    },
    annotations: Transaction.userEvent.of(userEventName),
  });
  return true;
}
