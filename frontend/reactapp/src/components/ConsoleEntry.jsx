import { memo, useMemo } from "react";
import Anser from "anser";

function getTextColorClass(type) {
  switch (type) {
    case "error":
      return "text-red-400";
    case "shell_input":
      return "text-blue-300";
    case "input":
      return "text-blue-400";
    case "input_prompt":
      return "text-cyan-300";
    case "system":
      return "text-yellow-400";
    default:
      return "text-gray-100";
  }
}

const ConsoleEntry = memo(function ConsoleEntry({
  entry,
  showTimestamp = false,
  showIcon = true,
  compact = false,
}) {
  const rawText = entry.content ?? entry.text ?? "";

  const { html, estimatedHeight } = useMemo(() => {
    const escaped = rawText
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");
    let lines = 1;
    for (let i = 0; i < rawText.length; i++) {
      if (rawText.charCodeAt(i) === 10) lines++;
    }
    return {
      html: Anser.ansiToHtml(escaped),
      estimatedHeight: Math.max(20, lines * 20),
    };
  }, [rawText]);

  const colorClass = getTextColorClass(entry.type);
  const containmentStyle = useMemo(
    () => ({
      contentVisibility: "auto",
      containIntrinsicSize: `auto ${estimatedHeight}px`,
      contain: "layout style",
    }),
    [estimatedHeight]
  );

  if (compact) {
    return (
      <div className="py-0.5" style={containmentStyle}>
        <div
          className={`whitespace-pre-wrap break-words font-mono text-xs md:text-sm ${colorClass}`}
          dangerouslySetInnerHTML={{ __html: html }}
        />
      </div>
    );
  }

  return (
    <div className="flex items-start space-x-2 py-1" style={containmentStyle}>
      {showTimestamp && entry.timestamp && (
        <span className="text-gray-500 text-xs mt-0.5 min-w-[60px]">
          {entry.timestamp.toLocaleTimeString([], {
            hour12: false,
            hour: "2-digit",
            minute: "2-digit",
            second: "2-digit",
          })}
        </span>
      )}
      {showIcon && (
        <span className="text-xs mt-0.5">
          {entry.type === "error"
            ? "❌"
            : entry.type === "input"
              ? "▶️"
              : entry.type === "system"
                ? "⚙️"
                : ""}
        </span>
      )}
      <div
        className={`flex-1 whitespace-pre-wrap break-words font-mono text-sm ${colorClass}`}
        dangerouslySetInnerHTML={{ __html: html }}
      />
    </div>
  );
});

export default ConsoleEntry;
