import { useMemo, useState, type FormEvent } from 'react';
import { Ban, CheckCircle2, Search, ShieldAlert } from 'lucide-react';
import type { SuppressionReason, SuppressionRecord } from '../../shared/types.ts';
import { api } from '../api/client.ts';
import { EmptyState } from '../components/EmptyState.tsx';
import { addPermanentSuppressionDoc } from '../firebase/firestoreOutreachService.ts';

interface SuppressionListPageProps {
  uid: string;
  suppressions: SuppressionRecord[];
  onSyncScheduler: () => Promise<void>;
}

const SUPPRESSION_REASONS: Array<{ value: SuppressionReason; label: string }> = [
  { value: 'do_not_contact', label: 'Do Not Contact' },
  { value: 'unsubscribe', label: 'Recipient Unsubscribed' },
  { value: 'reply_opt_out', label: 'Reply Opt-Out / Not Interested' },
  { value: 'bounce', label: 'Hard Bounce / Undeliverable' },
  { value: 'manual', label: 'Manual Suppression' },
];

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export function SuppressionListPage({
  uid,
  suppressions,
  onSyncScheduler,
}: SuppressionListPageProps) {
  const [emailInput, setEmailInput] = useState('');
  const [reason, setReason] = useState<SuppressionReason>('do_not_contact');
  const [notes, setNotes] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null);

  const [checkInput, setCheckInput] = useState('');
  const [searchQuery, setSearchQuery] = useState('');

  const suppressedMap = useMemo(() => {
    const map = new Map<string, SuppressionRecord>();
    for (const s of suppressions) {
      map.set(s.email_normalized, s);
    }
    return map;
  }, [suppressions]);

  const checkResult = useMemo(() => {
    const normalized = normalizeEmail(checkInput);
    if (!normalized || !normalized.includes('@')) return null;
    const match = suppressedMap.get(normalized);
    return {
      normalized,
      suppressed: Boolean(match),
      record: match ?? null,
    };
  }, [checkInput, suppressedMap]);

  const filteredList = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return suppressions;
    return suppressions.filter(
      (s) =>
        s.email_normalized.includes(q) ||
        s.reason.toLowerCase().includes(q) ||
        s.notes.toLowerCase().includes(q) ||
        (s.channel_name ?? '').toLowerCase().includes(q)
    );
  }, [suppressions, searchQuery]);

  const handleAddSuppression = async (e: FormEvent) => {
    e.preventDefault();
    const cleaned = normalizeEmail(emailInput);
    if (!cleaned || !cleaned.includes('@') || !cleaned.includes('.')) {
      setFeedback({ ok: false, text: 'Enter a valid email address to suppress.' });
      return;
    }

    setSubmitting(true);
    setFeedback(null);
    try {
      await addPermanentSuppressionDoc(uid, {
        email: cleaned,
        reason,
        source: 'manual_suppression_page',
        notes: notes.trim() || 'Added manually by workspace operator.',
      });

      await api.addServerSuppression({
        email: cleaned,
        reason,
        source: 'manual_suppression_page',
        notes: notes.trim() || 'Added manually by workspace operator.',
      });

      await onSyncScheduler();

      setEmailInput('');
      setNotes('');
      setFeedback({
        ok: true,
        text: `${cleaned} has been permanently added to the global suppression ledger and all pending outreach/follow-ups for this address were halted.`,
      });
    } catch (err) {
      setFeedback({
        ok: false,
        text: err instanceof Error ? err.message : 'Failed to record suppression.',
      });
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-lg font-semibold text-neutral-900">Suppression List</h2>
        <p className="mt-0.5 text-sm text-neutral-600">
          Permanent global Do-Not-Contact, unsubscribe, and bounce ledger enforced before every
          queued send and follow-up.
        </p>
      </div>

      {/* Compliance Permanence Notice */}
      <div className="border border-neutral-300 rounded-md bg-white p-4 flex items-start gap-3 text-xs text-neutral-700">
        <ShieldAlert className="w-4 h-4 text-neutral-900 shrink-0 mt-0.5" />
        <div>
          <span className="font-semibold text-neutral-900">Permanent Compliance Enforcement:</span>{' '}
          Suppression records are immutable and cannot be deleted (enforced in both Cloud Firestore
          security rules and the backend sending scheduler). Any recipient who clicks an
          unsubscribe link, replies with opt-out language, or hard-bounces is automatically added
          here and excluded from all future campaigns.
        </div>
      </div>

      {feedback && (
        <div
          className={`border rounded-md p-3.5 text-xs bg-white ${
            feedback.ok ? 'border-green-300 text-green-800' : 'border-red-300 text-red-700'
          }`}
        >
          {feedback.text}
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {/* Manual Add Form */}
        <form
          onSubmit={(e) => void handleAddSuppression(e)}
          className="border border-neutral-200 rounded-md bg-white p-5 space-y-4"
        >
          <div>
            <h3 className="text-sm font-semibold text-neutral-900">
              Add Email to Permanent Suppression List
            </h3>
            <p className="mt-0.5 text-xs text-neutral-500">
              Immediately cancels any scheduled outreach or pending follow-ups for this email.
            </p>
          </div>

          <div className="space-y-3">
            <div>
              <label htmlFor="sup-email" className="block text-xs font-medium text-neutral-700">
                Email Address
              </label>
              <input
                id="sup-email"
                type="email"
                required
                value={emailInput}
                onChange={(e) => setEmailInput(e.target.value)}
                placeholder="creator@example.com"
                className="mt-1 w-full border border-neutral-300 rounded-md px-3 py-2 text-xs font-mono text-neutral-900 focus:outline-none focus:border-neutral-900"
              />
            </div>

            <div>
              <label htmlFor="sup-reason" className="block text-xs font-medium text-neutral-700">
                Suppression Reason
              </label>
              <select
                id="sup-reason"
                value={reason}
                onChange={(e) => setReason(e.target.value as SuppressionReason)}
                className="mt-1 w-full border border-neutral-300 rounded-md px-3 py-2 text-xs text-neutral-900 bg-white focus:outline-none focus:border-neutral-900"
              >
                {SUPPRESSION_REASONS.map((r) => (
                  <option key={r.value} value={r.value}>
                    {r.label}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label htmlFor="sup-notes" className="block text-xs font-medium text-neutral-700">
                Notes (optional)
              </label>
              <input
                id="sup-notes"
                type="text"
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                placeholder="Context for audit trail (e.g., requested removal via LinkedIn)"
                className="mt-1 w-full border border-neutral-300 rounded-md px-3 py-2 text-xs text-neutral-900 focus:outline-none focus:border-neutral-900"
              />
            </div>
          </div>

          <button
            type="submit"
            disabled={submitting}
            className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium bg-neutral-900 text-white rounded-md hover:bg-neutral-800 disabled:opacity-50"
          >
            <Ban className="w-3.5 h-3.5" />
            {submitting ? 'Adding to Ledger...' : 'Permanently Suppress Email'}
          </button>
        </form>

        {/* Pre-Send Suppression Checker */}
        <div className="border border-neutral-200 rounded-md bg-white p-5 space-y-4">
          <div>
            <h3 className="text-sm font-semibold text-neutral-900">Pre-Send Suppression Check</h3>
            <p className="mt-0.5 text-xs text-neutral-500">
              Verify whether an email address is blocked before approving or scheduling outreach.
            </p>
          </div>

          <div>
            <label htmlFor="sup-check" className="block text-xs font-medium text-neutral-700">
              Check Email Address
            </label>
            <input
              id="sup-check"
              type="text"
              value={checkInput}
              onChange={(e) => setCheckInput(e.target.value)}
              placeholder="Paste email address to test..."
              className="mt-1 w-full border border-neutral-300 rounded-md px-3 py-2 text-xs font-mono text-neutral-900 focus:outline-none focus:border-neutral-900"
            />
          </div>

          {checkResult && (
            <div
              className={`border rounded-md p-3.5 text-xs flex items-start gap-2.5 ${
                checkResult.suppressed
                  ? 'border-red-300 text-red-800 bg-white'
                  : 'border-green-300 text-green-800 bg-white'
              }`}
            >
              {checkResult.suppressed ? (
                <Ban className="w-4 h-4 shrink-0 mt-0.5" />
              ) : (
                <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
              )}
              <div className="space-y-1">
                <div className="font-semibold">
                  {checkResult.suppressed
                    ? `BLOCKED — ${checkResult.normalized} is permanently suppressed`
                    : `CLEAR — ${checkResult.normalized} is not on the suppression list`}
                </div>
                {checkResult.record && (
                  <div className="text-neutral-700">
                    Reason: <span className="font-mono">{checkResult.record.reason}</span> · Source:{' '}
                    {checkResult.record.source} · Added{' '}
                    {new Date(checkResult.record.created_at).toLocaleString()}
                  </div>
                )}
              </div>
            </div>
          )}

          <div className="border-t border-neutral-100 pt-3 flex items-center justify-between text-xs text-neutral-600">
            <span>Total permanently suppressed addresses</span>
            <span className="font-mono font-semibold text-neutral-900">
              {suppressions.length.toLocaleString()}
            </span>
          </div>
        </div>
      </div>

      {/* Suppression Ledger Table */}
      <section className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h3 className="text-sm font-semibold text-neutral-900">
            Global Suppression Ledger ({filteredList.length})
          </h3>
          <div className="relative min-w-[240px]">
            <Search className="w-3.5 h-3.5 text-neutral-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search suppressed emails..."
              className="w-full border border-neutral-300 rounded-md pl-8 pr-3 py-1.5 text-xs text-neutral-900 focus:outline-none focus:border-neutral-900"
            />
          </div>
        </div>

        {filteredList.length === 0 ? (
          <EmptyState
            title="No suppressed email addresses"
            description="Unsubscribes, hard bounces, opt-out replies, and manual Do-Not-Contact entries will appear permanently in this ledger."
          />
        ) : (
          <div className="border border-neutral-200 rounded-md bg-white overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-neutral-200 text-neutral-500">
                  <th className="py-2.5 px-4 font-medium">Email Address</th>
                  <th className="py-2.5 px-4 font-medium">Reason</th>
                  <th className="py-2.5 px-4 font-medium">Source</th>
                  <th className="py-2.5 px-4 font-medium">Channel</th>
                  <th className="py-2.5 px-4 font-medium">Notes</th>
                  <th className="py-2.5 px-4 font-medium text-right">Suppressed At</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-neutral-200">
                {filteredList.map((s) => (
                  <tr key={s.id} className="hover:bg-neutral-50">
                    <td className="py-2.5 px-4 font-mono text-neutral-900">{s.email_normalized}</td>
                    <td className="py-2.5 px-4 font-mono text-red-700">{s.reason}</td>
                    <td className="py-2.5 px-4 text-neutral-700">{s.source}</td>
                    <td className="py-2.5 px-4 text-neutral-600">{s.channel_name || '—'}</td>
                    <td className="py-2.5 px-4 text-neutral-600 max-w-xs truncate">{s.notes || '—'}</td>
                    <td className="py-2.5 px-4 text-right font-mono tabular-nums text-neutral-500 whitespace-nowrap">
                      {new Date(s.created_at).toLocaleString()}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
