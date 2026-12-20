// Shared part classification and entry append helpers for Console and Shell.
// Console keeps consoleOutput, errorLine, and DisplayPane state; Shell keeps
// transcript, buffer, and history in shellState.js.

export function classifyPart(
  part,
  { showSystemExit = false, dropInputEcho = false, preserveInputType = false } = {}
) {
  if (!part || !part.type) return { kind: "drop" };
  if (part.type === "show_image") return { kind: "image", part };
  if (part.type === "system") return { kind: "entry", type: "system", text: part.text };
  if (part.type === "input_prompt") return { kind: "input_prompt", text: part.text };
  if (part.type === "input") {
    if (dropInputEcho) return { kind: "drop" };
    return {
      kind: "entry",
      type: preserveInputType ? "input" : "output",
      text: part.text,
    };
  }
  if (part.type === "internal_error" || part.type === "stderr") {
    const text = part.text || "";
    if (text.includes("TqdmMonitorWarning")) return { kind: "drop" };
    if (!text.trim()) return { kind: "drop" };
    if (!showSystemExit && text.includes("SystemExit:")) return { kind: "drop" };
    const isProgress = text.startsWith("\r");
    return {
      kind: "entry",
      type: isProgress ? "output" : "error",
      text,
      isProgress,
    };
  }
  return { kind: "entry", type: "output", text: part.text };
}

export function appendEntry(
  entries,
  content,
  type = "output",
  cap = Infinity,
  timestamp = new Date()
) {
  const text = content ?? "";
  const strippedContent = text.replace(/^\r+/, "");
  const entry = {
    id: Date.now() + Math.random(),
    content: strippedContent,
    type,
    timestamp,
  };

  let next;
  if (text.startsWith("\r") && strippedContent.trim() === "") {
    next = [...entries, entry];
  } else if (text.startsWith("\r") && entries.length > 0) {
    const lastEntry = entries[entries.length - 1];
    if (lastEntry.content.endsWith("\n")) {
      next = [...entries, entry];
    } else if (lastEntry.type === type) {
      next = [
        ...entries.slice(0, -1),
        { ...lastEntry, content: strippedContent, timestamp },
      ];
    } else {
      next = [...entries, entry];
    }
  } else {
    next = [...entries, entry];
  }

  return Number.isFinite(cap) && next.length > cap ? next.slice(-cap) : next;
}

export function extractErrorLine(text) {
  if (!text) return null;
  const matches = [...text.matchAll(/File "\/main\.py", line (\d+)/g)];
  return matches.length > 0 ? parseInt(matches[matches.length - 1][1], 10) : null;
}
