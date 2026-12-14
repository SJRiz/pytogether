import { useState, useEffect } from "react";
import { AlertTriangle, X } from "lucide-react";

/**
 * Guarded modal for permanent account deletion.
 * Requires the user to type "DELETE" to confirm, supporting both password and OAuth logins.
 */
export const DeleteAccountModal = ({ isOpen, isDeleting, error, onClose, onConfirm }) => {
  const [confirmText, setConfirmText] = useState("");

  useEffect(() => {
    if (!isOpen) {
      setConfirmText("");
    }
  }, [isOpen]);

  if (!isOpen) return null;

  const isConfirmed = confirmText.trim() === "DELETE";

  const handleSubmit = (e) => {
    e.preventDefault();
    if (isConfirmed && !isDeleting) {
      onConfirm();
    }
  };

  return (
    <div
      className="fixed inset-0 bg-black/70 backdrop-blur-sm flex items-center justify-center z-[100] p-4"
      onClick={() => !isDeleting && onClose()}
    >
      <div
        className="bg-gray-900 border border-red-500/30 rounded-xl p-6 w-full max-w-md animate-scaleIn shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex justify-between items-start gap-4 mb-4">
          <div className="flex items-center gap-3">
            <div className="p-2 rounded-lg bg-red-500/10 border border-red-500/20 text-red-400">
              <AlertTriangle className="h-5 w-5" />
            </div>
            <h3 className="text-lg font-semibold text-white">Delete Account</h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={isDeleting}
            className="p-1 text-gray-400 hover:text-white hover:bg-gray-800 rounded-lg transition-colors disabled:opacity-50"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="space-y-3 mb-5 text-sm text-gray-300 leading-relaxed">
          <p>
            This action is <strong className="text-white">permanent and cannot be undone</strong>.
          </p>
          <ul className="list-disc pl-5 space-y-1 text-xs text-gray-400">
            <li>Your account and feedback data will be permanently removed.</li>
            <li>Solo groups where you are the only member—and all projects inside them—will be deleted.</li>
            <li>Shared groups you own will transfer ownership to another remaining member.</li>
          </ul>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
            <label className="block text-xs font-medium text-gray-400 mb-1.5">
              Type <span className="font-mono font-bold text-red-400">DELETE</span> to confirm
            </label>
            <input
              type="text"
              value={confirmText}
              onChange={(e) => setConfirmText(e.target.value)}
              placeholder="DELETE"
              autoFocus
              disabled={isDeleting}
              className="w-full px-3.5 py-2.5 bg-gray-800 border border-gray-700 rounded-lg text-white placeholder-gray-500 text-sm focus:outline-none focus:ring-2 focus:ring-red-500/50 focus:border-red-500"
            />
          </div>

          {error && (
            <p className="text-xs text-red-400 bg-red-500/10 border border-red-500/20 rounded-lg px-3 py-2">
              {error}
            </p>
          )}

          <div className="flex justify-end gap-3 pt-1">
            <button
              type="button"
              onClick={onClose}
              disabled={isDeleting}
              className="px-4 py-2 bg-gray-800 text-gray-200 rounded-lg hover:bg-gray-700 text-sm font-medium transition-colors disabled:opacity-50"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={!isConfirmed || isDeleting}
              className="px-4 py-2 bg-red-600 text-white rounded-lg hover:bg-red-500 disabled:bg-red-900/40 disabled:text-gray-400 disabled:cursor-not-allowed text-sm font-semibold transition-all"
            >
              {isDeleting ? "Deleting..." : "Delete Account"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
