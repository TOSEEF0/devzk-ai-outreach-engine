import { useFirebase } from '../firebase/FirebaseContext.tsx';

export function AuthGate() {
  const { signingIn, authError, connection, projectId, signInWithGoogle } = useFirebase();

  return (
    <div className="min-h-screen bg-white text-neutral-900 flex items-center justify-center p-6">
      <div className="w-full max-w-md border border-neutral-200 rounded-md p-8 space-y-6 bg-white">
        <div className="space-y-1.5">
          <div className="text-xs font-mono text-neutral-500">DEVZK AI Outreach Engine</div>
          <h1 className="text-xl font-semibold tracking-tight text-neutral-900">
            Sign in to your workspace
          </h1>
          <p className="text-sm text-neutral-600 leading-relaxed">
            Your YouTube discovery campaigns, deduplicated creator leads, jobs, and settings sync
            securely to Cloud Firestore under your Google account.
          </p>
        </div>

        <div className="border-y border-neutral-200 py-3.5 text-xs space-y-1.5">
          <div className="flex items-center justify-between">
            <span className="text-neutral-500">Cloud Backend</span>
            <span className="font-mono text-neutral-900">
              {connection === null
                ? 'Checking Firebase...'
                : connection.online
                  ? 'Connected'
                  : 'Offline'}
            </span>
          </div>
          <div className="flex items-center justify-between">
            <span className="text-neutral-500">Firebase Project</span>
            <span className="font-mono text-neutral-700 truncate max-w-[220px]">{projectId}</span>
          </div>
        </div>

        {authError && (
          <div className="border border-red-300 rounded-md p-3 text-xs text-red-700 bg-white">
            {authError}
          </div>
        )}

        <button
          type="button"
          disabled={signingIn}
          onClick={() => void signInWithGoogle()}
          className="w-full px-4 py-2.5 text-sm font-medium bg-neutral-900 text-white rounded-md hover:bg-neutral-800 disabled:opacity-50 transition-colors"
        >
          {signingIn ? 'Signing in with Google...' : 'Continue with Google'}
        </button>

        <p className="text-xs text-neutral-500 leading-relaxed">
          All Firestore collections enforce per-user security rules so only your authenticated
          account can read or modify your campaigns and leads.
        </p>
      </div>
    </div>
  );
}
