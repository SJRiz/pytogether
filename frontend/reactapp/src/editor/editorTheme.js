import { EditorView, ViewPlugin, Decoration } from "@codemirror/view";
import { HighlightStyle, syntaxHighlighting, syntaxTree } from "@codemirror/language";
import { RangeSetBuilder } from "@codemirror/state";
import { tags } from "@lezer/highlight";

const palette = {
  background: "#1e222eff",
  gutterBg: "#1e222eff",
  gutterBorder: "#2b3040",
  gutterText: "#5c637a",
  activeLine: "rgba(255, 255, 255, 0.04)",
  activeLineGutter: "#262b3a",
  selection: "#32384c",
  cursor: "#6cb6ff",
  panelBg: "#181b25",
  tooltipBg: "#252a38",
  border: "#32384a",
  foreground: "#dce3ee",
  brightFg: "#f3f6fb",
  comment: "#7f89a3",
  keyword: "#c792ea",
  func: "#6cb6ff",
  type: "#f6c177",
  property: "#9ac4f8",
  string: "#8bd49c",
  fstring: "#6fd6b8",
  docstring: "#ffe073",
  number: "#f39c6b",
  operator: "#64d2e8",
  punctuation: "#b8c2d6",
  escape: "#56d4dd",
  invalid: "#f47067",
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
      backgroundColor: "rgba(108, 182, 255, 0.22)",
      outline: "1px solid #6cb6ff",
    },
    ".cm-searchMatch.cm-searchMatch-selected": {
      backgroundColor: "rgba(108, 182, 255, 0.38)",
    },
    ".cm-activeLine": {
      backgroundColor: palette.activeLine,
    },
    ".cm-selectionMatch": {
      backgroundColor: "rgba(139, 212, 156, 0.14)",
    },
    "&.cm-focused .cm-matchingBracket, &.cm-focused .cm-nonmatchingBracket": {
      backgroundColor: "rgba(108, 182, 255, 0.22)",
      outline: "1px solid rgba(108, 182, 255, 0.45)",
    },
    ".cm-gutters": {
      backgroundColor: palette.gutterBg,
      color: palette.gutterText,
      borderRight: `1px solid ${palette.gutterBorder}`,
    },
    ".cm-activeLineGutter": {
      backgroundColor: palette.activeLineGutter,
      color: palette.foreground,
    },
    ".cm-foldPlaceholder": {
      backgroundColor: palette.activeLineGutter,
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
        backgroundColor: palette.selection,
        color: palette.brightFg,
      },
    },
    ".cm-diagnostic-error": {
      borderLeft: `3px solid ${palette.invalid}`,
    },
    ".cm-diagnostic-warning": {
      borderLeft: `3px solid ${palette.type}`,
    },
    ".cm-diagnostic-info": {
      borderLeft: `3px solid ${palette.operator}`,
    },
    ".cm-lintRange-error": {
      backgroundImage: `url("data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' width='6' height='3'><path d='m0 3 l2 -2 l1 0 l2 2 l1 0' stroke='%23f47067' fill='none' stroke-width='1.1'/></svg>")`,
    },
    ".cm-lintRange-warning": {
      backgroundImage: `url("data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' width='6' height='3'><path d='m0 3 l2 -2 l1 0 l2 2 l1 0' stroke='%23f6c177' fill='none' stroke-width='1.1'/></svg>")`,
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
