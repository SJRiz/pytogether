import { Shield, Lock } from 'lucide-react';

const PrivacyPolicy = () => {
  return (
    <div className={`min-h-screen p-8 flex justify-center ${'bg-slate-950 text-gray-300'}`}>
      
      <div className="max-w-3xl w-full">
        
        {/* Header */}
        <div className="border-b border-gray-800 pb-8 mb-8">
            <h1 className="text-3xl font-bold text-white mb-2 flex items-center gap-3">
                <Shield className="h-8 w-8 text-blue-500" />
                Privacy Policy
            </h1>
            <p className="text-gray-500">Last Updated: December 14, 2026</p>
        </div>
        
        {/* Content */}
        <div className="space-y-8 text-sm leading-relaxed">
          
          <section>
            <h2 className="text-xl font-semibold text-white mb-3">1. Introduction</h2>
            <p>
              Welcome to <strong>PyTogether</strong> ("we," "our," or "us"). We are committed to protecting your personal information and your right to privacy. 
              This Privacy Policy explains what information we collect, how we use it, and your rights in relation to it when you use our collaborative IDE platform.
            </p>
          </section>

          <section>
            <h2 className="text-xl font-semibold text-white mb-3">2. Information We Collect</h2>
            <ul className="list-disc pl-5 space-y-2 text-gray-400">
              <li>
                <strong>Account Information:</strong> When you register, we collect your email address and an encrypted version of your password. If you use Google Login, we collect your email address provided by Google.
              </li>
              <li>
                <strong>User Content (Code):</strong> We collect and store the code files, and project names you create within the IDE to provide the persistence and collaboration features.
              </li>
              <li>
                <strong>Pro Waitlist:</strong> If you join the PyTogether Pro waitlist, we collect your email address and, if you provide them, your role (for example teacher/tutor or interviewer), approximate class or candidate volume, and a feature request. We also record when you gave consent to be contacted about Pro. We use this only to email you about Pro's launch and related updates — at most a small number of messages — and never sell it.
              </li>
              <li>
                <strong>Collaboration Data:</strong> When you join a shared session, other participants can see your display name, cursor/selection, edits, chat messages, and drawings in that session. Voice chat is transmitted between participants and is not recorded by us.
              </li>
              <li>
                <strong>Usage Data:</strong> We may collect basic server logs including IP addresses and browser types to monitor the health and security of the application.
              </li>
            </ul>
          </section>

          <section>
            <h2 className="text-xl font-semibold text-white mb-3">3. How We Use Your Information</h2>
            <p className="mb-2">We use your information solely for the purpose of running the PyTogether service, specifically to:</p>
            <ul className="list-disc pl-5 space-y-2 text-gray-400">
              <li>Create and manage your account.</li>
              <li>Allow you to save, retrieve, and edit your code projects.</li>
              <li>Enable real-time collaboration with other users (e.g., syncing selections and text changes).</li>
              <li>Prevent fraudulent activity and ensure the security of the platform.</li>
            </ul>
          </section>

          <section>
            <h2 className="text-xl font-semibold text-white mb-3">4. Third-Party Services</h2>
            <p className="mb-2">
              We use a small number of service providers to run PyTogether. Each processes data only to provide its service to us:
            </p>
            <ul className="list-disc pl-5 space-y-2 text-gray-400">
              <li><strong>Supabase</strong> — database hosting for accounts, projects, and waitlist signups (United States).</li>
              <li><strong>Vercel</strong> — frontend hosting.</li>
              <li><strong>Contabo</strong> — backend server hosting (United States).</li>
              <li><strong>Google OAuth</strong> — optional sign-in; we receive your name and email address, nothing else. We do not access your contacts, calendar, or other Google data.</li>
              <li><strong>Umami</strong> — cookieless, aggregate analytics; no cross-site tracking and no advertising profiles.</li>
              <li><strong>Cloudflare</strong> — DNS and network services.</li>
            </ul>
            <p className="mt-3">
              We do not sell personal information and do not use it for advertising.
            </p>
          </section>

          <section>
            <h2 className="text-xl font-semibold text-white mb-3 flex items-center gap-2">
                <Lock className="h-5 w-5 text-blue-400" />
                5. Data Security & Code Safety
            </h2>
            <p className="mb-4">
              We implement reasonable security measures to protect your data (such as hashing passwords). However, please note:
            </p>
            <div className="bg-blue-900/20 border border-blue-500/30 p-4 rounded-lg">
                <p className="text-blue-200 font-medium mb-1">Important Note on Sensitive Data</p>
                <p className="text-gray-400">
                    <strong>Do not store sensitive credentials</strong> (such as API secrets, or passwords) inside your code files on this platform. We cannot guarantee that user-generated code will remain private in the event of a database breach.
                </p>
            </div>
          </section>

          <section>
            <h2 className="text-xl font-semibold text-white mb-3">6. Cookies, Local Storage & Analytics</h2>
            <p>
              We use HTTP cookies and browser Local Storage to maintain your logged-in session and preserve local editor preferences (such as offline playground code). You can control cookies through your browser settings, though disabling essential cookies may prevent you from logging in. We also use privacy-friendly, cookieless analytics (Umami) to understand aggregate usage without tracking you across sites.
            </p>
          </section>

          <section>
            <h2 className="text-xl font-semibold text-white mb-3">7. Data Retention & Deletion</h2>
            <p>
              We retain your code and account information indefinitely to provide the service. If you wish to delete your account and all associated data, please contact us at the email below, and we will remove your information from our database.
            </p>
            <p className="mt-2">
              Waitlist data is kept only until Pro launch communications are complete or you withdraw consent, whichever comes first, and is then deleted. Server logs are kept for a limited period for security and debugging.
            </p>
          </section>

          <section>
            <h2 className="text-xl font-semibold text-white mb-3">8. Legal Bases (EEA/UK Users)</h2>
            <p>
              If you are in the European Economic Area or the UK, we process your data under these legal bases: performance of a contract (providing your account, projects, and collaboration sessions); your consent (Pro waitlist emails — you can withdraw it at any time); and our legitimate interests (security, abuse prevention, and aggregate, cookieless analytics).
            </p>
          </section>

          <section>
            <h2 className="text-xl font-semibold text-white mb-3">9. International Transfers</h2>
            <p>
              PyTogether is operated from Canada, and your data is stored on servers in the United States (our database and backend hosting). Canada is recognised by the European Commission as providing adequate protection for commercial organisations subject to Canadian federal privacy law. For transfers from the EEA/UK to the United States, we rely on our providers' data-processing agreements, which include the European Commission's standard contractual clauses.
            </p>
          </section>

          <section>
            <h2 className="text-xl font-semibold text-white mb-3">10. Your Rights</h2>
            <p>
              You may request access to, correction of, export of, or deletion of your personal data, ask us to restrict or object to certain processing, and withdraw consent for waitlist emails at any time (every such email includes an unsubscribe link). Email us and we will respond within 30 days. If you are in the EEA/UK and believe we have not handled your data properly, you may also complain to your local data protection authority.
            </p>
          </section>

          <section>
            <h2 className="text-xl font-semibold text-white mb-3">11. Children</h2>
            <p>
              PyTogether accounts are for users aged 16 or older, or younger users with verifiable parental consent where required by local law. Teachers and tutors who invite students into a session are responsible for ensuring they have any consent their school or local law requires. If you believe a child has provided us personal data without appropriate consent, contact us and we will delete it.
            </p>
          </section>

          <section>
            <h2 className="text-xl font-semibold text-white mb-3">12. Contact Us</h2>
            <p>
              If you have questions about this Privacy Policy, please contact us at:
              <br />
              <a href="mailto:contact@pytogether.org" className="text-blue-400 hover:underline mt-2 inline-block">
                contact@pytogether.org
              </a>
            </p>
          </section>

        </div>
      </div>
    </div>
  );
};

export default PrivacyPolicy;