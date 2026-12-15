import { Sparkles, Check, X } from 'lucide-react';
import { useNavigate } from 'react-router-dom';

const MODAL_FEATURES = [
  'Synced console output',
  'Group & project-wide permissions',
  'Session controls',
  'File I/O',
];

export default function ProModal({ isOpen, onClose }) {
  const navigate = useNavigate();

  if (!isOpen) return null;

  const handleJoinClick = () => {
    if (window.umami) {
      window.umami.track('pro_modal_click');
    }
    navigate('/pro?source=in_app_modal');
  };

  return (
    <div className="fixed inset-0 bg-black/60 z-50 flex items-center justify-center p-4">
      <div className="bg-gray-800 border border-gray-700 rounded-xl shadow-2xl w-full max-w-md overflow-hidden">
        <div className="flex justify-between items-center p-5 border-b border-gray-700">
          <div className="flex items-center gap-2">
            <Sparkles className="w-5 h-5 text-indigo-400" />
            <h2 className="text-lg font-bold text-white">PyTogether Pro</h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close PyTogether Pro modal"
            className="text-gray-400 hover:text-white transition-colors cursor-pointer"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="p-6 space-y-5">
          <div>
            <h3 className="text-xl font-bold text-white leading-snug mb-2">
              Live console and permissions are coming.
            </h3>
          </div>

          <ul className="space-y-2.5">
            {MODAL_FEATURES.map((feature) => (
              <li key={feature} className="flex items-center gap-2.5 text-sm text-gray-200">
                <Check className="w-4 h-4 text-emerald-400 shrink-0" />
                <span>{feature}</span>
              </li>
            ))}
          </ul>

          <p className="text-sm text-gray-300 leading-relaxed">
            Ideal for teaching and interviewing.
          </p>

          <div className="rounded-xl bg-indigo-950/40 border border-indigo-500/40 p-4 space-y-2">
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
            <p className="text-xs text-gray-200">
              Locked while you stay subscribed.
            </p>
            <p className="text-xs text-gray-400">
              Only the owner needs Pro. No credit card to join the waitlist.
            </p>
          </div>

          <div className="flex items-center gap-3 pt-1">
            <button
              type="button"
              onClick={handleJoinClick}
              className="flex-1 bg-indigo-500 hover:bg-indigo-400 text-white font-semibold py-2.5 px-4 rounded-lg text-sm transition-colors cursor-pointer"
            >
              Join the waitlist
            </button>
            <button
              type="button"
              onClick={onClose}
              className="flex-1 bg-gray-700 hover:bg-gray-600 text-gray-200 font-semibold py-2.5 px-4 rounded-lg text-sm transition-colors cursor-pointer"
            >
              Not now
            </button>
          </div>

          <p className="text-xs text-center text-gray-400">
            Everything free in PyTogether today will stay free.
          </p>
        </div>
      </div>
    </div>
  );
}
