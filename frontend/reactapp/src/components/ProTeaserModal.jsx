import { Sparkles, Terminal, Shield, CheckCircle2, X } from 'lucide-react';
import { useNavigate } from 'react-router-dom';

const TEASER_FEATURES = {
  sync: {
    icon: Terminal,
    title: 'Synced console output',
    description:
      'Members see the exact console output you see whenever you run code.  No screen-share lag or asking what their terminal printed.',
    source: 'pro_teaser_sync',
  },
  shell_sync: {
    icon: Terminal,
    title: 'Shared interactive shell',
    description:
      'Run live Python shell commands together — room members follow your REPL session and output in real time, and you can hand off control whenever you want.',
    source: 'pro_teaser_sync',
  },
  permissions: {
    icon: Shield,
    title: 'Permissions & session control',
    description:
      "Keep demos clean with view-only participants, hide projects until you're ready, and immediately take control of a session with one click.",
    source: 'pro_teaser_permissions',
  },
};

export default function ProTeaserModal({ feature, isOpen, onClose, alreadySignedUp = false }) {
  const navigate = useNavigate();

  if (!isOpen || !feature || !TEASER_FEATURES[feature]) return null;

  const info = TEASER_FEATURES[feature];
  const FeatureIcon = info.icon;
  const isAlreadyOnWaitlist =
    alreadySignedUp || localStorage.getItem('pytogether_pro_waitlist_submitted') === 'true';

  const handleJoinClick = () => {
    if (window.umami) {
      window.umami.track('pro_teaser_waitlist_click', { feature });
    }
    onClose();
    navigate(`/pro?source=${info.source}`);
  };

  return (
    <div className="fixed inset-0 bg-black/60 z-50 flex items-center justify-center p-4" onClick={onClose}>
      <div
        className="bg-gray-800 border border-gray-700 rounded-xl shadow-2xl w-full max-w-md overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex justify-between items-center p-5 border-b border-gray-700">
          <div className="flex items-center gap-2">
            <Sparkles className="w-5 h-5 text-indigo-400" />
            <h2 className="text-lg font-bold text-white">PyTogether Pro</h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close modal"
            className="text-gray-400 hover:text-white transition-colors cursor-pointer"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="p-6 space-y-5">
          <div>
            <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-xs font-semibold bg-indigo-500/15 text-indigo-300 border border-indigo-500/30 mb-3">
              <FeatureIcon className="w-3.5 h-3.5" />
              Coming in Pro
            </span>
            <h3 className="text-xl font-bold text-white leading-snug mb-2">
              {info.title}
            </h3>
            <p className="text-sm text-gray-300 leading-relaxed">
              {info.description}
            </p>
          </div>

          <div className="rounded-xl bg-indigo-950/40 border border-indigo-500/40 p-4 space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-semibold uppercase tracking-wider text-indigo-300">
                Founding price
              </span>
              <span className="text-xs text-gray-400">
                vs <span className="line-through">$20+/mo</span> elsewhere
              </span>
            </div>
            <div className="flex items-baseline gap-1.5">
              <span className="text-3xl font-bold text-white tracking-tight">$4.99</span>
              <span className="text-sm font-medium text-indigo-200">/month</span>
            </div>
            <p className="text-xs text-gray-300">
              Locked while you stay subscribed. Only the host needs Pro. No credit card to join.
            </p>
          </div>

          {isAlreadyOnWaitlist ? (
            <div className="space-y-3">
              <div className="flex items-center gap-2 text-xs text-emerald-300 bg-emerald-500/10 border border-emerald-500/30 rounded-lg px-3 py-2.5">
                <CheckCircle2 className="w-4 h-4 shrink-0" />
                <span>You&apos;re already on the waitlist.</span>
              </div>
              <button
                type="button"
                onClick={onClose}
                className="w-full bg-gray-700 hover:bg-gray-600 text-gray-200 font-semibold py-2.5 px-4 rounded-lg text-sm transition-colors cursor-pointer"
              >
                Close
              </button>
            </div>
          ) : (
            <div className="flex items-center gap-3 pt-1">
              <button
                type="button"
                onClick={handleJoinClick}
                className="flex-1 bg-indigo-500 hover:bg-indigo-400 text-white font-semibold py-2.5 px-4 rounded-lg text-sm transition-colors cursor-pointer"
              >
                Join waitlist
              </button>
              <button
                type="button"
                onClick={onClose}
                className="flex-1 bg-gray-700 hover:bg-gray-600 text-gray-200 font-semibold py-2.5 px-4 rounded-lg text-sm transition-colors cursor-pointer"
              >
                Not now
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
