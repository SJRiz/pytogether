import { useState, useEffect } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { Helmet } from 'react-helmet-async';
import {
  Terminal,
  Shield,
  FileImage,
  Check,
  CheckCircle2,
  Sparkles,
  ArrowRight,
  ArrowLeft,
  Lock,
  Mail,
  Loader2,
  Users,
  GraduationCap,
} from 'lucide-react';
import api from '../../axiosConfig';

const ROLE_OPTIONS = [
  { value: 'teach', label: 'Teach / tutor' },
  { value: 'interview', label: 'Interview / hire' },
  { value: 'learn', label: 'Learn' },
  { value: 'other', label: 'Other' },
];

const STUDENT_BAND_OPTIONS = [
  { value: '1-5', label: '1–5' },
  { value: '6-20', label: '6–20' },
  { value: '20+', label: '20+' },
  { value: 'na', label: 'n/a' },
];

const PLAN_OPTIONS = [
  { value: 'pro', label: 'Pro' },
  { value: 'classrooms', label: 'Classrooms' },
  { value: 'both', label: 'Both' },
];

const FREE_FEATURES = [
  'Real-time collaborative Python editor',
  'Zero-setup browser execution',
  'Shared drawing canvas & voice chat',
  'Groups, projects & share links',
];

const PRO_FEATURES = [
  { text: 'Everything in Free', badge: null },
  { text: 'Synced console output for every participant', badge: null },
  { text: 'View-only mode, hide projects from participants & instant session control', badge: null },
  { text: 'File I/O + images support & 5x larger file size limit', badge: null },
  { text: "Directly funds PyTogether's development and hosting — keeps it free for students", badge: null },
];

const CLASSROOMS_FEATURES = [
  { text: 'Everything in Pro', badge: null },
  { text: 'Class roster — every student and their projects, organized', badge: null },
  { text: 'Live view of every student\'s code as they work', badge: null },
  { text: 'Hand out starter code to the whole class in one click', badge: null },
];

export default function Pro() {
  const [searchParams] = useSearchParams();
  const sourceParam = searchParams.get('source');
  const source = [
    'pro_page',
    'in_app_modal',
    'in_app_banner',
    'pro_teaser_sync',
    'pro_teaser_permissions',
    'footer',
    'nav',
  ].includes(sourceParam)
    ? sourceParam
    : 'pro_page';

  const [billingCycle, setBillingCycle] = useState('monthly');
  const [email, setEmail] = useState('');
  const [role, setRole] = useState('');
  const [studentCountBand, setStudentCountBand] = useState('');
  const [featureRequest, setFeatureRequest] = useState('');
  const [planInterest, setPlanInterest] = useState('');
  const [classroomsContext, setClassroomsContext] = useState('');
  const [consented, setConsented] = useState(false);
  const [honeypot, setHoneypot] = useState('');

  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [submitted, setSubmitted] = useState(
    () => localStorage.getItem('pytogether_pro_waitlist_submitted') === 'true'
  );

  useEffect(() => {
    window.scrollTo(0, 0);
    if (window.umami) {
      window.umami.track('pro_page_view', { source });
    }
  }, [source]);

  const isHostRole = role === 'teach' || role === 'interview';
  const showClassroomsContext =
    planInterest === 'classrooms' || planInterest === 'both';

  const handlePlanChange = (nextPlan) => {
    setPlanInterest(nextPlan);
    if (nextPlan === 'pro') {
      setClassroomsContext('');
    }
  };

  const handleRoleSelect = (selectedRole) => {
    setRole((prev) => {
      const next = prev === selectedRole ? '' : selectedRole;
      if (next !== 'teach' && next !== 'interview') {
        setStudentCountBand('');
      }
      return next;
    });
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    setError('');

    const trimmedEmail = email.trim();
    if (!trimmedEmail) {
      setError('Please enter your email address.');
      return;
    }

    if (!planInterest) {
      setError("Please select which plan you're interested in.");
      return;
    }

    if (!consented) {
      setError('Please check the consent box so we can email you about PyTogether Pro.');
      return;
    }

    setIsSubmitting(true);
    try {
      await api.post('/api/pro-waitlist/', {
        email: trimmedEmail,
        role: role || null,
        student_count_band: isHostRole ? studentCountBand || null : null,
        feature_request: featureRequest.trim(),
        plan_interest: planInterest,
        classrooms_context: showClassroomsContext ? classroomsContext.trim() : '',
        source,
        consented: true,
        website: honeypot,
      });

      if (window.umami) {
        window.umami.track('pro_waitlist_submit', {
          source,
          plan_interest: planInterest,
          role: role || 'unspecified',
          student_count_band: isHostRole ? studentCountBand || 'unspecified' : 'n/a',
        });
      }

      localStorage.setItem('pytogether_pro_waitlist_submitted', 'true');
      setSubmitted(true);
    } catch (err) {
      const detail =
        err.response?.data?.detail ||
        err.response?.data?.email?.[0] ||
        err.response?.data?.plan_interest?.[0] ||
        err.response?.data?.classrooms_context?.[0] ||
        'Something went wrong while joining the waitlist. Please try again.';
      setError(detail);
    } finally {
      setIsSubmitting(false);
    }
  };

  const scrollToForm = () => {
    document.getElementById('waitlist-form')?.scrollIntoView({ behavior: 'smooth' });
  };

  return (
    <>
      <Helmet>
        <title>PyTogether Pro — Live Python Teaching & Technical Interviews</title>
        <meta
          name="description"
          content="PyTogether Pro adds synced console output, participant permissions, and file I/O + images for tutors and interviewers. Only the host needs Pro — everyone in your session benefits."
        />
      </Helmet>

      <div className="min-h-screen bg-[#0B0F17] text-slate-200 font-sans selection:bg-blue-500/30 selection:text-blue-200 overflow-x-hidden relative flex flex-col">
        {/* Subtle grid overlay */}
        <div className="fixed inset-0 pointer-events-none z-0 bg-[linear-gradient(to_right,#4f4f4f15_1px,transparent_1px),linear-gradient(to_bottom,#4f4f4f15_1px,transparent_1px)] bg-[size:24px_24px]" />

        {/* Navbar */}
        <nav className="sticky top-0 w-full z-50 border-b border-slate-800 bg-[#0B0F17]/90 backdrop-blur-md">
          <div className="max-w-6xl mx-auto px-4 sm:px-6 h-14 sm:h-16 flex items-center justify-between">
            <Link to="/" className="flex items-center gap-2.5">
              <div className="rounded-lg border border-gray-400/40 overflow-hidden">
                <img
                  src="/pytog.png"
                  alt="PyTogether"
                  className="h-7 w-7 sm:h-8 sm:w-8 object-cover"
                />
              </div>
              <span className="text-lg sm:text-xl font-bold text-white">
                PyTogether
              </span>
              <span className="px-2 py-0.5 text-[11px] font-bold uppercase tracking-wider rounded-full bg-indigo-500/15 text-indigo-300 border border-indigo-500/30">
                Pro
              </span>
            </Link>

            <div className="flex items-center gap-4">
              <Link
                to="/home"
                className="flex items-center gap-1.5 text-sm text-slate-400 hover:text-white transition-colors"
              >
                <ArrowLeft className="w-4 h-4" />
                <span className="hidden sm:inline">Back to App</span>
              </Link>
              <button
                type="button"
                onClick={scrollToForm}
                className="px-4 py-1.5 rounded-lg bg-indigo-500 hover:bg-indigo-400 text-white text-sm font-semibold transition-colors cursor-pointer"
              >
                Join Waitlist
              </button>
            </div>
          </div>
        </nav>

        <main className="relative z-10 flex-1">
          {/* Hero Section */}
          <section className="pt-16 pb-12 sm:pt-24 sm:pb-16 px-4 sm:px-6 max-w-4xl mx-auto text-center">

            <h1 className="text-4xl sm:text-5xl md:text-6xl font-bold tracking-tight text-white leading-[1.1] mb-6">
              The easiest, most affordable way to teach and interview in Python.
            </h1>

            <p className="text-lg sm:text-xl text-slate-300 max-w-2xl mx-auto leading-relaxed mb-4">
              PyTogether Pro adds the live session controls tutors and interviewers asked for.{' '}
              <span className="text-white font-semibold">Everything free today stays free.</span>
            </p>

            <p className="inline-flex items-center justify-center gap-2 text-sm sm:text-base text-indigo-300 font-medium mb-8">
              <Users className="w-4 h-4 shrink-0" />
              <span>Only the host needs Pro — everyone who joins your session benefits.</span>
            </p>

            <div className="flex flex-col sm:flex-row items-center justify-center gap-4 mb-10">
              <button
                type="button"
                onClick={scrollToForm}
                className="w-full sm:w-auto px-7 py-3.5 rounded-xl bg-indigo-500 hover:bg-indigo-400 text-white font-bold shadow-lg shadow-indigo-500/25 transition-colors flex items-center justify-center gap-2 cursor-pointer"
              >
                Reserve Founding Pricing
                <ArrowRight className="w-4 h-4" />
              </button>
              <a
                href="#pricing"
                className="w-full sm:w-auto px-7 py-3.5 rounded-xl bg-slate-800/60 hover:bg-slate-800 border border-slate-700 text-slate-200 font-semibold transition-colors"
              >
                Compare Free vs Pro
              </a>
            </div>

            {/* Social Proof Strip */}
            <div className="inline-flex flex-wrap items-center justify-center gap-x-4 gap-y-2 px-5 py-2.5 rounded-2xl bg-slate-900/70 border border-slate-800 text-sm text-slate-400">
              <span className="flex items-center gap-2 text-slate-200 font-medium">
                <span className="w-2 h-2 rounded-full bg-emerald-400" />
                20,000+ Users
              </span>
              <span className="text-slate-600">&middot;</span>
              <span>Used in live lessons worldwide</span>
            </div>
          </section>

          {/* Feature Blocks */}
          <section className="py-12 px-4 sm:px-6 max-w-6xl mx-auto">
            <div className="grid md:grid-cols-2 gap-6">
              {/* Synced console output */}
              <div className="p-7 rounded-2xl bg-slate-900/60 border border-slate-800 flex flex-col">
                <div className="w-11 h-11 rounded-xl bg-indigo-500/15 border border-indigo-500/30 flex items-center justify-center text-indigo-400 mb-5">
                  <Terminal className="w-5 h-5" />
                </div>
                <div className="flex items-center gap-2 mb-2">
                  <h2 className="text-xl font-bold text-white">Synced console output</h2>
                </div>
                <p className="text-slate-400 text-sm sm:text-base leading-relaxed">
                  Members see exactly what you see when you run code. No more screen-share lag or asking what their terminal printed.
                </p>
              </div>

              {/* Permissions */}
              <div className="p-7 rounded-2xl bg-slate-900/60 border border-slate-800 flex flex-col">
                <div className="w-11 h-11 rounded-xl bg-blue-500/15 border border-blue-500/30 flex items-center justify-center text-blue-400 mb-5">
                  <Shield className="w-5 h-5" />
                </div>
                <div className="flex items-center gap-2 mb-2">
                  <h2 className="text-xl font-bold text-white">Permissions</h2>
                </div>
                <p className="text-slate-400 text-sm sm:text-base leading-relaxed">
                  View-only mode, you stay in control. Hide projects until you&apos;re ready, lock editing when time is up, and immediately take control of a session with one click.
                </p>
              </div>

              {/* File I/O + images */}
              <div className="p-7 rounded-2xl bg-slate-900/60 border border-slate-800 flex flex-col">
                <div className="flex items-start justify-between gap-3 mb-5">
                  <div className="w-11 h-11 rounded-xl bg-emerald-500/15 border border-emerald-500/30 flex items-center justify-center text-emerald-400">
                    <FileImage className="w-5 h-5" />
                  </div>
                </div>
                <h2 className="text-xl font-bold text-white mb-2">File I/O + images</h2>
                <p className="text-slate-400 text-sm sm:text-base leading-relaxed">
                  Read and write files, load real datasets, and work with images right inside your browser — with a 5x larger file size limit.
                </p>
              </div>

              {/* Classrooms */}
              <div className="p-7 rounded-2xl bg-slate-900/60 border border-slate-800 flex flex-col">
                <div className="w-11 h-11 rounded-xl bg-purple-500/15 border border-purple-500/30 flex items-center justify-center text-purple-400 mb-5">
                  <GraduationCap className="w-5 h-5" />
                </div>
                <div className="flex items-center gap-2 mb-2">
                  <h2 className="text-xl font-bold text-white">Classrooms</h2>
                </div>
                <p className="text-slate-400 text-sm sm:text-base leading-relaxed">
                  Keep every student and their projects organized in one roster. Hand out starter code to the whole class in one click and view every student&apos;s code live as they work.
                </p>
              </div>
            </div>
          </section>

          {/* Pricing Comparison: Free vs Pro vs Classrooms */}
          <section id="pricing" className="py-16 px-4 sm:px-6 max-w-6xl mx-auto">
            <div className="text-center mb-10">
              <h2 className="text-3xl sm:text-4xl font-bold text-white mb-3">
                Simple, honest pricing
              </h2>
              <p className="text-slate-400 max-w-xl mx-auto mb-6">
                Join the waitlist now to lock in founding pricing for as long as you stay subscribed.
              </p>

              {/* Billing Cycle Toggle */}
              <div className="inline-flex items-center p-1 rounded-xl bg-slate-900 border border-slate-800">
                <button
                  type="button"
                  onClick={() => setBillingCycle('monthly')}
                  className={`px-4 py-2 rounded-lg text-sm font-semibold transition-all cursor-pointer ${
                    billingCycle === 'monthly'
                      ? 'bg-indigo-500 text-white shadow'
                      : 'text-slate-400 hover:text-white'
                  }`}
                >
                  Monthly
                </button>
                <button
                  type="button"
                  onClick={() => setBillingCycle('annual')}
                  className={`px-4 py-2 rounded-lg text-sm font-semibold transition-all cursor-pointer flex items-center gap-2 ${
                    billingCycle === 'annual'
                      ? 'bg-indigo-500 text-white shadow'
                      : 'text-slate-400 hover:text-white'
                  }`}
                >
                  Annual
                  <span
                    className={`text-xs px-2 py-0.5 rounded-full ${
                      billingCycle === 'annual'
                        ? 'bg-white/20 text-white'
                        : 'bg-emerald-500/15 text-emerald-300'
                    }`}
                  >
                    2 months free
                  </span>
                </button>
              </div>
            </div>

            <div className="grid lg:grid-cols-3 gap-6 items-stretch">
              {/* Free Card */}
              <div className="p-8 rounded-3xl bg-slate-900/50 border border-slate-800 flex flex-col">
                <div className="mb-6">
                  <div className="flex items-center justify-between gap-2 mb-2">
                    <h3 className="text-2xl font-bold text-white">Free</h3>
                    <span className="px-3 py-1 rounded-full text-xs font-semibold bg-emerald-500/10 text-emerald-300 border border-emerald-500/25">
                      Free forever, open source
                    </span>
                  </div>
                  <div className="flex items-baseline gap-1.5 mt-4">
                    <span className="text-4xl font-bold text-white">$0</span>
                    <span className="text-slate-400 text-sm">/ forever</span>
                  </div>
                  <p className="text-sm text-slate-400 mt-2">
                    Everything PyTogether offers today stays free for everyone.
                  </p>
                </div>

                <ul className="space-y-3.5 mb-8 flex-1">
                  {FREE_FEATURES.map((item) => (
                    <li key={item} className="flex items-start gap-3 text-sm text-slate-300">
                      <Check className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
                      <span>{item}</span>
                    </li>
                  ))}
                </ul>

                <Link
                  to="/home"
                  className="w-full py-3 px-4 rounded-xl bg-slate-800 hover:bg-slate-700 border border-slate-700 text-white text-sm font-semibold text-center transition-colors"
                >
                  Use PyTogether Free
                </Link>
              </div>

              {/* Pro Card */}
              <div className="p-8 rounded-3xl bg-slate-900/80 border border-indigo-500/50 shadow-2xl shadow-indigo-500/10 flex flex-col relative">
                <div className="mb-6">
                  <div className="flex items-center justify-between gap-2 mb-2">
                    <h3 className="text-2xl font-bold text-white">Pro</h3>
                    <span className="px-3 py-1 rounded-full text-xs font-semibold bg-indigo-500/20 text-indigo-300 border border-indigo-400/30 flex items-center gap-1.5">
                      <Lock className="w-3 h-3" />
                      Founding lock-in
                    </span>
                  </div>

                  {billingCycle === 'annual' ? (
                    <div className="mt-4">
                      <div className="flex items-baseline gap-2">
                        <span className="text-4xl font-bold text-white">$49.90</span>
                        <span className="text-slate-300 text-sm">USD / year</span>
                        <span className="text-slate-500 line-through text-lg ml-1">$69.90/yr</span>
                      </div>
                      <p className="text-xs text-indigo-300 mt-1.5 font-medium">
                        Waitlist founding offer ($4.16/mo), locked in as long as you stay subscribed. Standard: $69.90/year.
                      </p>
                      <p className="text-xs text-slate-400 mt-1.5">
                        Only the host needs Pro — everyone in your session benefits.
                      </p>
                    </div>
                  ) : (
                    <div className="mt-4">
                      <div className="flex items-baseline gap-2">
                        <span className="text-4xl font-bold text-white">$4.99</span>
                        <span className="text-slate-300 text-sm">USD / month</span>
                        <span className="text-slate-500 line-through text-lg ml-1">$6.99/mo</span>
                      </div>
                      <p className="text-xs text-indigo-300 mt-1.5 font-medium">
                        Waitlist founding offer, locked in as long as you stay subscribed. Standard: $6.99/month.
                      </p>
                      <p className="text-xs text-slate-400 mt-1.5">
                        Only the host needs Pro — everyone in your group benefits.
                      </p>
                    </div>
                  )}
                </div>

                <ul className="space-y-3.5 mb-8 flex-1">
                  {PRO_FEATURES.map((item) => (
                    <li key={item.text} className="flex items-start gap-3 text-sm text-slate-200">
                      <Check className="w-4 h-4 text-indigo-400 shrink-0 mt-0.5" />
                      <span className="flex flex-wrap items-center gap-2">
                        <span>{item.text}</span>
                        {item.badge && (
                          <span className="px-2 py-0.5 rounded-full text-[11px] font-medium bg-amber-500/10 text-amber-300 border border-amber-500/25">
                            {item.badge}
                          </span>
                        )}
                      </span>
                    </li>
                  ))}
                </ul>

                <button
                  type="button"
                  onClick={scrollToForm}
                  className="w-full py-3 px-4 rounded-xl bg-indigo-500 hover:bg-indigo-400 text-white text-sm font-bold text-center transition-colors cursor-pointer shadow-lg shadow-indigo-500/20"
                >
                  Reserve Founding Pricing
                </button>
                <p className="text-xs text-center text-slate-500 mt-3">
                  Comparable classroom and interview tools charge $20+/month.
                </p>
              </div>

              {/* Classrooms Card */}
              <div className="p-8 rounded-3xl bg-slate-900/80 border border-indigo-500/40 shadow-2xl shadow-indigo-500/10 flex flex-col relative">
                <div className="mb-6">
                  <div className="flex items-center justify-between gap-2 mb-2">
                    <h3 className="text-2xl font-bold text-white">Pro with Classrooms</h3>
                    <span className="px-3 py-1 rounded-full text-xs font-semibold bg-indigo-500/20 text-indigo-300 border border-indigo-400/30 flex items-center gap-1.5 shrink-0">
                      <Lock className="w-3 h-3" />
                      Founding lock-in
                    </span>
                  </div>
                  {billingCycle === 'annual' ? (
                    <div className="mt-4">
                      <div className="flex items-baseline gap-2">
                        <span className="text-4xl font-bold text-white">$149.90</span>
                        <span className="text-slate-300 text-sm">USD / year</span>
                        <span className="text-slate-500 line-through text-lg ml-1">$200/yr</span>
                      </div>
                      <p className="text-xs text-indigo-300 mt-1.5 font-medium">
                        Waitlist founding offer ($12.49/mo), locked in as long as you stay subscribed. Standard: $200/year.
                      </p>
                      <p className="text-xs text-slate-400 mt-1.5">
                        For teachers wanting better organization — students never pay.
                      </p>
                    </div>
                  ) : (
                    <div className="mt-4">
                      <div className="flex items-baseline gap-2">
                        <span className="text-4xl font-bold text-white">$14.99</span>
                        <span className="text-slate-300 text-sm">USD / month</span>
                        <span className="text-slate-500 line-through text-lg ml-1">$20/mo</span>
                      </div>
                      <p className="text-xs text-indigo-300 mt-1.5 font-medium">
                        Waitlist founding offer, locked in as long as you stay subscribed. Standard: $20/month.
                      </p>
                      <p className="text-xs text-slate-400 mt-1.5">
                        For teachers wanting better organization — students never pay.
                      </p>
                    </div>
                  )}
                </div>

                <ul className="space-y-3.5 mb-8 flex-1">
                  {CLASSROOMS_FEATURES.map((item) => (
                    <li key={item.text} className="flex items-start gap-3 text-sm text-slate-200">
                      <Check className="w-4 h-4 text-indigo-400 shrink-0 mt-0.5" />
                      <span className="flex flex-wrap items-center gap-2">
                        <span>{item.text}</span>
                        {item.badge && (
                          <span className="px-2 py-0.5 rounded-full text-[11px] font-medium bg-amber-500/10 text-amber-300 border border-amber-500/25">
                            {item.badge}
                          </span>
                        )}
                      </span>
                    </li>
                  ))}
                </ul>

                <button
                  type="button"
                  onClick={scrollToForm}
                  className="w-full py-3 px-4 rounded-xl bg-indigo-500 hover:bg-indigo-400 text-white text-sm font-bold text-center transition-colors cursor-pointer shadow-lg shadow-indigo-500/20"
                >
                  Reserve Founding Pricing
                </button>
                <p className="text-xs text-center text-slate-500 mt-3">
                  Reserving founding pricing for one plan locks it in for both.
                </p>
              </div>
            </div>
          </section>

          {/* Waitlist Form */}
          <section id="waitlist-form" className="py-12 pb-24 px-4 sm:px-6 max-w-2xl mx-auto">
            <div className="p-7 sm:p-10 rounded-3xl bg-slate-900/80 border border-slate-800 shadow-2xl">
              {submitted ? (
                <div className="text-center py-6">
                  <div className="w-14 h-14 rounded-2xl bg-emerald-500/15 border border-emerald-500/30 flex items-center justify-center text-emerald-400 mx-auto mb-5">
                    <CheckCircle2 className="w-8 h-8" />
                  </div>
                  <h2 className="text-2xl sm:text-3xl font-bold text-white mb-3">
                    You&apos;re on the list! founding pricing reserved.
                  </h2>
                  <br/>
                  {email && (
                    <div className="inline-flex items-center gap-2 text-xs text-slate-400 bg-slate-800/60 border border-slate-700/60 px-4 py-2 rounded-xl">
                      <Mail className="w-4 h-4 text-indigo-400" />
                      <span>Reserved for <strong className="text-slate-200">{email}</strong></span>
                    </div>
                  )}
                </div>
              ) : (
                <>
                  <div className="mb-7">
                    <h2 className="text-2xl sm:text-3xl font-bold text-white mb-2">
                      Join the PyTogether waitlist
                    </h2>
                    <p className="text-sm text-slate-400">
                      Lock in founding pricing.
                    </p>
                  </div>

                  <form onSubmit={handleSubmit} className="space-y-6" noValidate>
                    {/* Honeypot field for bot protection */}
                    <div
                      aria-hidden="true"
                      style={{
                        position: 'absolute',
                        left: '-9999px',
                        width: '1px',
                        height: '1px',
                        overflow: 'hidden',
                      }}
                    >
                      <label htmlFor="waitlist-website">Website</label>
                      <input
                        id="waitlist-website"
                        name="website"
                        type="text"
                        tabIndex={-1}
                        autoComplete="off"
                        value={honeypot}
                        onChange={(e) => setHoneypot(e.target.value)}
                      />
                    </div>

                    {/* Email (required) */}
                    <div>
                      <label htmlFor="waitlist-email" className="block text-sm font-medium text-slate-200 mb-2">
                        Email <span className="text-red-400">*</span>
                      </label>
                      <input
                        id="waitlist-email"
                        type="email"
                        required
                        value={email}
                        onChange={(e) => setEmail(e.target.value)}
                        placeholder="you@example.com"
                        className="w-full px-4 py-3 rounded-xl bg-[#0B0F17] border border-slate-700 focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20 text-white placeholder-slate-500 outline-none transition-all text-sm"
                      />
                    </div>

                    {/* Role */}
                    <div>
                      <span className="block text-sm font-medium text-slate-200 mb-2">
                        I mostly… <span className="text-slate-500 font-normal">(optional)</span>
                      </span>
                      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                        {ROLE_OPTIONS.map((option) => {
                          const active = role === option.value;
                          return (
                            <button
                              key={option.value}
                              type="button"
                              onClick={() => handleRoleSelect(option.value)}
                              className={`py-2.5 px-3 rounded-xl border text-sm font-medium transition-all cursor-pointer ${
                                active
                                  ? 'bg-indigo-500/20 border-indigo-400 text-white shadow-sm'
                                  : 'bg-[#0B0F17] border-slate-700 text-slate-300 hover:border-slate-500'
                              }`}
                            >
                              {option.label}
                            </button>
                          );
                        })}
                      </div>
                    </div>

                    {/* Students / Candidates band (shown if Teach or Interview) */}
                    {isHostRole && (
                      <div>
                        <span className="block text-sm font-medium text-slate-200 mb-2">
                          {role === 'interview' ? 'Candidates per month' : 'Students I teach'}{' '}
                          <span className="text-slate-500 font-normal">(optional)</span>
                        </span>
                        <div className="grid grid-cols-4 gap-2">
                          {STUDENT_BAND_OPTIONS.map((option) => {
                            const active = studentCountBand === option.value;
                            return (
                              <button
                                key={option.value}
                                type="button"
                                onClick={() =>
                                  setStudentCountBand((prev) =>
                                    prev === option.value ? '' : option.value
                                  )
                                }
                                className={`py-2 px-3 rounded-xl border text-sm font-medium transition-all cursor-pointer ${
                                  active
                                    ? 'bg-indigo-500/20 border-indigo-400 text-white'
                                    : 'bg-[#0B0F17] border-slate-700 text-slate-300 hover:border-slate-500'
                                }`}
                              >
                                {option.label}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    )}

                    {/* Feature request (optional) */}
                    <div>
                      <label htmlFor="waitlist-feature" className="block text-sm font-medium text-slate-200 mb-2">
                        What would make this worth it for you?{' '}
                        <span className="text-slate-500 font-normal">(optional)</span>
                      </label>
                      <textarea
                        id="waitlist-feature"
                        rows={3}
                        value={featureRequest}
                        onChange={(e) => setFeatureRequest(e.target.value)}
                        placeholder="e.g., view-only student mode, synced console, assignment templates..."
                        className="w-full px-4 py-3 rounded-xl bg-[#0B0F17] border border-slate-700 focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20 text-white placeholder-slate-500 outline-none transition-all text-sm resize-y"
                      />
                    </div>

                    {/* Plan interest selector (required, no default) */}
                    <fieldset>
                      <legend className="block text-sm font-medium text-slate-200 mb-2">
                        I&apos;m interested in: <span className="text-red-400">*</span>
                      </legend>
                      <div className="grid grid-cols-3 gap-2.5">
                        {PLAN_OPTIONS.map((option) => {
                          const active = planInterest === option.value;
                          return (
                            <label
                              key={option.value}
                              className={`flex items-center justify-center gap-2 py-2.5 px-3 rounded-xl border text-sm font-medium transition-all cursor-pointer ${
                                active
                                  ? 'bg-indigo-500/20 border-indigo-400 text-white shadow-sm'
                                  : 'bg-[#0B0F17] border-slate-700 text-slate-300 hover:border-slate-500'
                              }`}
                            >
                              <input
                                type="radio"
                                name="plan_interest"
                                value={option.value}
                                checked={active}
                                onChange={() => handlePlanChange(option.value)}
                                className="h-4 w-4 accent-indigo-500 cursor-pointer"
                              />
                              <span>{option.label}</span>
                            </label>
                          );
                        })}
                      </div>
                    </fieldset>

                    {/* Classrooms context (optional, shown for Classrooms or Both) */}
                    {showClassroomsContext && (
                      <div>
                        <label
                          htmlFor="waitlist-classrooms-context"
                          className="block text-sm font-medium text-slate-200 mb-2"
                        >
                          How many sections do you teach, and what do you use now?{' '}
                          <span className="text-slate-500 font-normal">(optional)</span>
                        </label>
                        <textarea
                          id="waitlist-classrooms-context"
                          rows={2}
                          maxLength={500}
                          value={classroomsContext}
                          onChange={(e) => setClassroomsContext(e.target.value)}
                          placeholder="e.g., 3 AP CS sections, currently using Google Classroom + Replit"
                          className="w-full px-4 py-3 rounded-xl bg-[#0B0F17] border border-slate-700 focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20 text-white placeholder-slate-500 outline-none transition-all text-sm resize-y"
                        />
                        <div className="text-right text-xs text-slate-500 mt-1">
                          {classroomsContext.length}/500
                        </div>
                      </div>
                    )}

                    {/* CASL Express Consent checkbox (unchecked by default) */}
                    <div>
                      <label className="flex items-start gap-3 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={consented}
                          onChange={(e) => setConsented(e.target.checked)}
                          required
                          className="mt-0.5 h-4 w-4 rounded border-slate-600 bg-[#0B0F17] text-indigo-500 focus:ring-indigo-500/30 cursor-pointer shrink-0"
                        />
                        <span className="text-sm text-slate-300">
                          Email me about PyTogether Pro when it launches.{' '}
                          <span className="text-red-400">*</span>
                        </span>
                      </label>
                    </div>

                    {error && (
                      <div className="p-3.5 rounded-xl bg-red-500/10 border border-red-500/30 text-red-300 text-sm">
                        {error}
                      </div>
                    )}

                    <button
                      type="submit"
                      disabled={isSubmitting}
                      className="w-full py-3.5 px-6 rounded-xl bg-indigo-500 hover:bg-indigo-400 disabled:opacity-60 disabled:cursor-not-allowed text-white font-bold text-base shadow-lg shadow-indigo-500/25 transition-all flex items-center justify-center gap-2 cursor-pointer"
                    >
                      {isSubmitting ? (
                        <>
                          <Loader2 className="w-4 h-4 animate-spin" />
                          Reserving your spot...
                        </>
                      ) : (
                        <>
                          Reserve Founding Pricing
                          <ArrowRight className="w-4 h-4" />
                        </>
                      )}
                    </button>

                    <p className="text-xs text-center text-slate-500">
                      No credit card or payment needed.
                    </p>
                  </form>
                </>
              )}
            </div>
          </section>
        </main>

        {/* Footer */}
        <footer className="border-t border-slate-800 bg-[#05080F] py-8 px-6 relative z-10">
          <div className="max-w-6xl mx-auto flex flex-col sm:flex-row items-center justify-between gap-4 text-sm text-slate-500">
            <p>
              &copy; {new Date().getFullYear()} PyTogether. Everything free today stays free forever.
            </p>
            <div className="flex items-center gap-6 text-slate-400">
              <Link to="/privacy" className="hover:text-blue-400 transition-colors">
                Privacy Policy
              </Link>
              <Link to="/terms" className="hover:text-blue-400 transition-colors">
                Terms of Service
              </Link>
              <a href="mailto:contact@pytogether.org" className="hover:text-blue-400 transition-colors">
                Contact
              </a>
            </div>
          </div>
        </footer>
      </div>
    </>
  );
}
