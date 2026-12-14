import { useState, useRef, useMemo, useCallback, useEffect } from "react";
import { python } from "@codemirror/lang-python";
import {
  DEFAULT_INDENT_SIZE,
  createIndentCompartment,
  getIndentExtensions,
  detectIndentSize,
} from "../editor/indentUtils";

/**
 * Shared CodeMirror configuration hook providing 4-space default indentation
 * with legacy 2-space auto-detection.
 */
export function usePythonEditor(editorViewRef) {
  const [indentSize, setIndentSize] = useState(DEFAULT_INDENT_SIZE);
  const indentSizeRef = useRef(DEFAULT_INDENT_SIZE);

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

  const baseExtensions = useMemo(
    () => [
      python(),
      indentCompartment.of(getIndentExtensions(DEFAULT_INDENT_SIZE)),
    ],
    [indentCompartment]
  );

  return {
    indentSize,
    baseExtensions,
    applyDetectedIndent,
    syncEditorIndentOnCreate,
    toggleIndentSize,
  };
}
