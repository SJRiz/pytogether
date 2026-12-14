import { useState, useRef, useMemo, useCallback, useEffect } from "react";
import { python } from "@codemirror/lang-python";
import { forceLinting } from "@codemirror/lint";
import {
  DEFAULT_INDENT_SIZE,
  createIndentCompartment,
  getIndentExtensions,
  detectIndentSize,
  applyMinimalTextChange,
} from "../editor/indentUtils";
import { createPythonLinter, formatPythonCode } from "../editor/ruffLinter";

/**
 * Shared CodeMirror configuration hook providing 4-space default indentation
 * with legacy 2-space auto-detection, live Ruff WASM linting, and formatting.
 */
export function usePythonEditor(editorViewRef) {
  const [indentSize, setIndentSize] = useState(DEFAULT_INDENT_SIZE);
  const indentSizeRef = useRef(DEFAULT_INDENT_SIZE);
  const [isFormatting, setIsFormatting] = useState(false);
  const [formatNotice, setFormatNotice] = useState(null);
  const noticeTimerRef = useRef(null);

  const indentCompartment = useMemo(() => createIndentCompartment(), []);

  useEffect(() => {
    indentSizeRef.current = indentSize;
    const view = editorViewRef.current;
    if (view) {
      view.dispatch({
        effects: indentCompartment.reconfigure(getIndentExtensions(indentSize)),
      });
    }
  }, [indentSize, editorViewRef, indentCompartment]);

  useEffect(() => {
    return () => {
      if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
    };
  }, []);

  const showNotice = useCallback((message, type = "info") => {
    setFormatNotice({ message, type });
    if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
    noticeTimerRef.current = setTimeout(() => setFormatNotice(null), 3500);
  }, []);

  const applyDetectedIndent = useCallback(
    (code) => {
      const detected = detectIndentSize(code);
      indentSizeRef.current = detected;
      setIndentSize(detected);
      const view = editorViewRef.current;
      if (view) {
        view.dispatch({
          effects: indentCompartment.reconfigure(getIndentExtensions(detected)),
        });
      }
      return detected;
    },
    [editorViewRef, indentCompartment]
  );

  const syncEditorIndentOnCreate = useCallback(
    (view) => {
      if (!view) return;
      view.dispatch({
        effects: indentCompartment.reconfigure(getIndentExtensions(indentSizeRef.current)),
      });
    },
    [indentCompartment]
  );

  const toggleIndentSize = useCallback(() => {
    setIndentSize((prev) => (prev === 4 ? 2 : 4));
  }, []);

  const formatCurrentCode = useCallback(async () => {
    const view = editorViewRef.current;
    if (!view || isFormatting) return;

    const currentCode = view.state.doc.toString();
    setIsFormatting(true);
    try {
      const formatted = await formatPythonCode(currentCode, indentSizeRef.current);
      if (formatted === currentCode) {
        showNotice("Already formatted", "info");
      } else {
        applyMinimalTextChange(view, formatted, "format");
        forceLinting(view);
      }
    } catch (err) {
      console.warn("Formatting skipped:", err);
      showNotice("Fix syntax errors before formatting", "error");
    } finally {
      setIsFormatting(false);
    }
  }, [editorViewRef, isFormatting, showNotice]);

  const baseExtensions = useMemo(
    () => [
      python(),
      indentCompartment.of(getIndentExtensions(DEFAULT_INDENT_SIZE)),
      ...createPythonLinter(() => indentSizeRef.current),
    ],
    [indentCompartment]
  );

  return {
    indentSize,
    isFormatting,
    formatNotice,
    baseExtensions,
    applyDetectedIndent,
    syncEditorIndentOnCreate,
    toggleIndentSize,
    formatCurrentCode,
  };
}
