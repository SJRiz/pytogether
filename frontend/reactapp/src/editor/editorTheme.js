import { EditorView, ViewPlugin, Decoration } from "@codemirror/view";
import { HighlightStyle, syntaxHighlighting, syntaxTree } from "@codemirror/language";
import { RangeSetBuilder } from "@codemirror/state";
import { tags } from "@lezer/highlight";

const palette = {
  background: "#0f172a",
  gutterBg: "#0f172a",
  gutterText: "#64748b",
  activeLine: "rgba(56, 189, 248, 0.06)",
  activeLineGutter: "#1e293b",
  selection: "#334155",
  cursor: "#60a5fa",
  panelBg: "#1e293b",
  tooltipBg: "#1e293b",
  border: "#334155",
  foreground: "#e2e8f0",
  brightFg: "#f8fafc",
  comment: "#94a3b8",
  keyword: "#c084fc",
  func: "#60a5fa",
  type: "#fbbf24",
  property: "#93c5fd",
  string: "#86efac",
  fstring: "#6ee7b7",
  docstring: "#fde047",
  number: "#fb923c",
  operator: "#38bdf8",
  punctuation: "#cbd5e1",
  escape: "#22d3ee",
  invalid: "#f87171",
};

const pyTogetherDarkTheme = EditorView.theme(
  {
    "&": {
      color: palette.foreground,
      backgroundColor: palette.background,
    },
    ".cm-content": {
      caretColor: palette.cursor,
    },
    ".cm-cursor, .cm-dropCursor": {
      borderLeftColor: palette.cursor,
      borderLeftWidth: "2px",
    },
    "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection": {
      backgroundColor: palette.selection,
    },
    ".cm-panels": {
      backgroundColor: palette.panelBg,
      color: palette.foreground,
    },
    ".cm-panels.cm-panels-top": {
      borderBottom: `1px solid ${palette.border}`,
    },
    ".cm-panels.cm-panels-bottom": {
      borderTop: `1px solid ${palette.border}`,
    },
    ".cm-searchMatch": {
      backgroundColor: "rgba(56, 189, 248, 0.25)",
      outline: "1px solid #38bdf8",
    },
    ".cm-searchMatch.cm-searchMatch-selected": {
      backgroundColor: "rgba(59, 130, 246, 0.45)",
    },
    ".cm-activeLine": {
      backgroundColor: palette.activeLine,
    },
    ".cm-selectionMatch": {
      backgroundColor: "rgba(134, 239, 172, 0.14)",
    },
    "&.cm-focused .cm-matchingBracket, &.cm-focused .cm-nonmatchingBracket": {
      backgroundColor: "rgba(96, 165, 250, 0.25)",
      outline: "1px solid rgba(96, 165, 250, 0.5)",
    },
    ".cm-gutters": {
      backgroundColor: palette.gutterBg,
      color: palette.gutterText,
      borderRight: `1px solid rgba(51, 65, 85, 0.5)`,
    },
    ".cm-activeLineGutter": {
      backgroundColor: palette.activeLineGutter,
      color: palette.foreground,
    },
    ".cm-foldPlaceholder": {
      backgroundColor: "#1e293b",
      border: `1px solid ${palette.border}`,
      color: palette.foreground,
      borderRadius: "4px",
      padding: "0 4px",
    },
    ".cm-tooltip": {
      border: `1px solid ${palette.border}`,
      backgroundColor: palette.tooltipBg,
      color: palette.foreground,
      borderRadius: "6px",
      boxShadow: "0 10px 25px rgba(0, 0, 0, 0.45)",
    },
    ".cm-tooltip .cm-tooltip-arrow:before": {
      borderTopColor: "transparent",
      borderBottomColor: "transparent",
    },
    ".cm-tooltip .cm-tooltip-arrow:after": {
      borderTopColor: palette.tooltipBg,
      borderBottomColor: palette.tooltipBg,
    },
    ".cm-tooltip-autocomplete": {
      "& > ul > li[aria-selected]": {
        backgroundColor: "#334155",
        color: palette.brightFg,
      },
    },
    ".cm-diagnostic-error": {
      borderLeft: "3px solid #f87171",
    },
    ".cm-diagnostic-warning": {
      borderLeft: "3px solid #fbbf24",
    },
    ".cm-diagnostic-info": {
      borderLeft: "3px solid #38bdf8",
    },
    ".cm-lintRange-error": {
      backgroundImage: `url("data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' width='6' height='3'><path d='m0 3 l2 -2 l1 0 l2 2 l1 0' stroke='%23f87171' fill='none' stroke-width='1.1'/></svg>")`,
    },
    ".cm-lintRange-warning": {
      backgroundImage: `url("data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' width='6' height='3'><path d='m0 3 l2 -2 l1 0 l2 2 l1 0' stroke='%23fbbf24' fill='none' stroke-width='1.1'/></svg>")`,
    },
    ".cm-docstring, .cm-docstring span": {
      color: `${palette.docstring} !important`,
      fontStyle: "italic",
    },
  },
  { dark: true }
);

const pyTogetherHighlightStyle = HighlightStyle.define([
  {
    tag: [
      tags.keyword,
      tags.controlKeyword,
      tags.definitionKeyword,
      tags.moduleKeyword,
      tags.operatorKeyword,
    ],
    color: palette.keyword,
  },
  {
    tag: [
      tags.function(tags.variableName),
      tags.function(tags.propertyName),
      tags.function(tags.definition(tags.variableName)),
      tags.labelName,
    ],
    color: palette.func,
  },
  {
    tag: [
      tags.className,
      tags.typeName,
      tags.definition(tags.className),
      tags.changed,
      tags.annotation,
      tags.modifier,
      tags.self,
      tags.namespace,
      tags.meta,
    ],
    color: palette.type,
  },
  {
    tag: [tags.propertyName, tags.macroName],
    color: palette.property,
  },
  {
    tag: [tags.variableName, tags.name],
    color: palette.foreground,
  },
  {
    tag: [tags.definition(tags.variableName), tags.definition(tags.name)],
    color: palette.brightFg,
  },
  {
    tag: [tags.punctuation, tags.separator, tags.paren, tags.squareBracket, tags.brace],
    color: palette.punctuation,
  },
  {
    tag: [
      tags.operator,
      tags.arithmeticOperator,
      tags.bitwiseOperator,
      tags.compareOperator,
      tags.definitionOperator,
      tags.updateOperator,
      tags.derefOperator,
      tags.regexp,
    ],
    color: palette.operator,
  },
  {
    tag: [tags.number, tags.bool, tags.null, tags.atom, tags.constant(tags.name), tags.standard(tags.name), tags.special(tags.variableName)],
    color: palette.number,
  },
  {
    tag: [tags.string, tags.inserted],
    color: palette.string,
  },
  {
    tag: tags.special(tags.string),
    color: palette.fstring,
  },
  {
    tag: tags.escape,
    color: palette.escape,
  },
  {
    tag: [tags.comment, tags.lineComment],
    color: palette.comment,
    fontStyle: "italic",
  },
  {
    tag: tags.deleted,
    color: palette.invalid,
  },
  {
    tag: tags.strong,
    fontWeight: "bold",
  },
  {
    tag: tags.emphasis,
    fontStyle: "italic",
  },
  {
    tag: tags.strikethrough,
    textDecoration: "line-through",
  },
  {
    tag: tags.link,
    color: palette.operator,
    textDecoration: "underline",
  },
  {
    tag: tags.invalid,
    color: palette.invalid,
    textDecoration: "underline wavy",
  },
]);

const docstringMark = Decoration.mark({ class: "cm-docstring" });

/**
 * Checks whether a Lezer Python `String` node represents a module, class, or function docstring
 * (the first non-comment statement inside `Script` or a `FunctionDefinition`/`ClassDefinition` `Body`).
 */
export function isDocstringNode(stringNode) {
  if (!stringNode || stringNode.name !== "String") return false;

  const exprStmt = stringNode.parent;
  if (!exprStmt || exprStmt.name !== "ExpressionStatement") return false;

  // Ensure the ExpressionStatement contains only this String (plus optional comments)
  for (let child = exprStmt.firstChild; child; child = child.nextSibling) {
    if (child.from === stringNode.from && child.to === stringNode.to) continue;
    if (child.name === "Comment") continue;
    return false;
  }

  const container = exprStmt.parent;
  if (!container) return false;

  const isDocstringScope =
    container.name === "Script" ||
    (container.name === "Body" &&
      (container.parent?.name === "FunctionDefinition" ||
        container.parent?.name === "ClassDefinition"));

  if (!isDocstringScope) return false;

  for (let prev = exprStmt.prevSibling; prev; prev = prev.prevSibling) {
    if (prev.name === "Comment" || prev.name === ":" || prev.type.isAnonymous) continue;
    return false;
  }

  return true;
}

function buildDocstringDecorations(view) {
  const builder = new RangeSetBuilder();
  const tree = syntaxTree(view.state);
  let lastAddedTo = -1;

  for (const { from, to } of view.visibleRanges) {
    tree.iterate({
      from,
      to,
      enter(node) {
        if (node.name === "String") {
          if (node.to > lastAddedTo && isDocstringNode(node.node)) {
            builder.add(node.from, node.to, docstringMark);
            lastAddedTo = node.to;
          }
          return false;
        }
      },
    });
  }

  return builder.finish();
}

const docstringHighlightPlugin = ViewPlugin.fromClass(
  class {
    constructor(view) {
      this.decorations = buildDocstringDecorations(view);
    }

    update(update) {
      if (
        update.docChanged ||
        update.viewportChanged ||
        syntaxTree(update.startState) !== syntaxTree(update.state)
      ) {
        this.decorations = buildDocstringDecorations(update.view);
      }
    }
  },
  {
    decorations: (v) => v.decorations,
  }
);

export const pyTogetherEditorTheme = [
  pyTogetherDarkTheme,
  syntaxHighlighting(pyTogetherHighlightStyle),
  docstringHighlightPlugin,
];
