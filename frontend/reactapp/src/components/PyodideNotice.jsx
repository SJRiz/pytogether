import { useEffect, useState } from "react";
import { Gamepad2, AppWindow, Sparkles, X } from "lucide-react";

const NOTICE_STORAGE_KEY = "guiSupportNoticeShown_v1";

export default function PyodideNotice() {
  const [open, setOpen] = useState(false);

  useEffect(() => {
    try {
      const hasSeen = localStorage.getItem(NOTICE_STORAGE_KEY);
      if (!hasSeen) {
        setOpen(true);
      }
    } catch {
      // Ignore storage access errors in restricted contexts
    }
  }, []);

  const handleClose = () => {
    try {
      localStorage.setItem(NOTICE_STORAGE_KEY, "true");
    } catch {
      // Ignore storage access errors
    }
    setOpen(false);
  };

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e) => {
      if (e.key === "Escape") {
        handleClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-4"
      onClick={handleClose}
      role="dialog"
      aria-modal="true"
      aria-labelledby="gui-notice-title"
    >
      <div
        className="bg-gray-900 rounded-2xl shadow-2xl p-6 sm:p-8 max-w-lg w-full border border-gray-700 relative overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="absolute top-0 right-0 w-64 h-64 bg-blue-500 opacity-10 rounded-full blur-3xl -mr-32 -mt-32 pointer-events-none" />

        <button
          type="button"
          onClick={handleClose}
          className="absolute top-4 right-4 p-1.5 text-gray-400 hover:text-white hover:bg-gray-800 rounded-lg transition-colors"
          aria-label="Close notice"
          title="Close"
        >
          <X className="w-5 h-5" />
        </button>

        <div className="relative">
          <div className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-blue-500/15 border border-blue-500/30 text-blue-300 text-xs font-semibold mb-3">
            <Sparkles className="w-3.5 h-3.5" />
            New in PyTogether
          </div>

          <h2 id="gui-notice-title" className="text-2xl sm:text-3xl font-bold mb-2 text-white">
            Pygame, Tkinter &amp; Turtle Support
          </h2>

          <p className="text-gray-300 mb-6 text-sm sm:text-base">
            We&apos;re introducing interactive GUI and graphics support directly in your browser—just <code className="px-1.5 py-0.5 bg-gray-800 rounded text-blue-300 text-xs">import</code> and run.
          </p>

          <div className="space-y-3 mb-6">
            <div className="flex items-start gap-3 bg-gray-800/60 p-3.5 rounded-lg border border-gray-700">
              <Gamepad2 className="w-5 h-5 text-green-400 mt-0.5 flex-shrink-0" />
              <div>
                <div className="font-semibold text-white text-sm mb-0.5">Pygame</div>
                <div className="text-xs sm:text-sm text-gray-400">
                  Run 2D games and animations with live canvas rendering, keyboard/mouse input, and sound.
                </div>
              </div>
            </div>

            <div className="flex items-start gap-3 bg-gray-800/60 p-3.5 rounded-lg border border-gray-700">
              <AppWindow className="w-5 h-5 text-blue-400 mt-0.5 flex-shrink-0" />
              <div>
                <div className="font-semibold text-white text-sm mb-0.5">Tkinter</div>
                <div className="text-xs sm:text-sm text-gray-400">
                  Build interactive desktop-style windows, buttons, dialogs, and resizable apps right in the pane.
                </div>
              </div>
            </div>

            <div className="flex items-start gap-3 bg-gray-800/60 p-3.5 rounded-lg border border-gray-700">
              <Sparkles className="w-5 h-5 text-amber-400 mt-0.5 flex-shrink-0" />
              <div>
                <div className="font-semibold text-white text-sm mb-0.5">Turtle</div>
                <div className="text-xs sm:text-sm text-gray-400">
                  Create drawings and fractals with crisp SVG output, mouse clicks, timers, and animations.
                </div>
              </div>
            </div>
          </div>

          <p className="text-xs text-gray-500 text-center mb-4">
            Packages install automatically on first import.
          </p>

          <button
            type="button"
            onClick={handleClose}
            className="w-full px-6 py-2.5 bg-blue-600 text-white font-semibold rounded-lg hover:bg-blue-500 transition-colors shadow-lg"
          >
            Got it!
          </button>
        </div>
      </div>
    </div>
  );
}
