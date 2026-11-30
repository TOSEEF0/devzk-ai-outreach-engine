import { useMemo, useState } from 'react';
import { Pause, Play, RefreshCw, RotateCcw, XCircle } from 'lucide-react';
import type {
  EmailProvidersSummaryResponse,
  FollowupScheduleRecord,
  QueueEmailStatus,
  SendingQueueItemRecord,
} from '../../shared/types.ts';
import { api, type SchedulerStateResponse } from '../api/client.ts';
import { EmptyState } from '../components/EmptyState.tsx';
import { updateSendingQueueDoc } from '../firebase/firestoreOutreachService.ts';

const QUEUE_STATUSES: Array<'all' | QueueEmailStatus> = [
  'all',
  'draft',
  'pending_approval',
  'approved',
  'scheduled',
  'sending',
  'sent',
  'failed',
  'cancelled',
  'replied',
  'bounced',
  'unsubscribed',
  'suppressed',
];

interface SendingQueuePageProps {
  queueItems: SendingQueueItemRecord[];
  followups: FollowupScheduleRecord[];
  schedulerState: SchedulerStateResponse | null;
  providersSummary: EmailProvidersSummaryResponse | null;
  onSyncScheduler: () => Promise<void>;
  onNavigateDrafts: () => void;
}

export function SendingQueuePage({
  queueItems,
  followups,
  schedulerState,
  providersSummary,
  onSyncScheduler,
  onNavigateDrafts,
}: SendingQueuePageProps) {
  const [statusFilter, setStatusFilter] = useState<'all' | QueueEmailStatus>('all');
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const filteredQueue = useMemo(() => {
    if (statusFilter === 'all') return queueItems;
    return queueItems.filter((item) => item.status === statusFilter);
  }, [queueItems, statusFilter]);

  const handleToggleGlobalPause = async () => {
    if (!schedulerState) return;
    setBusy('pause');
    setMessage(null);
    try {
      const nextPaused = !schedulerState.config.global_paused;
      await api.updateSchedulerConfig({ global_paused: nextPaused });
      await onSyncScheduler();
      setMessage(
        nextPaused
          ? 'Durable sending scheduler paused globally.'
          : 'Durable sending scheduler resumed.'
      );
    } catch (err) {
      setMessage(err instanceof Error ? err.message : 'Failed to update scheduler state.');
    } finally {
      setBusy(null);
    }
  };

  const handleRunTick = async () => {
    setBusy('tick');
    setMessage(null);
    try {
      const res = await api.runSchedulerTick();
      await onSyncScheduler();
      setMessage(
        `Scheduler cycle result: ${res.status}${res.reason ? ` — ${res.reason}` : ''}${res.dispatchedJobId ? ` (Job ${res.dispatchedJobId})` : ''}`
      );
    } catch (err) {
      setMessage(err instanceof Error ? err.message : 'Scheduler tick failed.');
    } finally {
      setBusy(null);
    }
  };

  const handleCancelJob = async (item: SendingQueueItemRecord) => {
    setBusy(item.id);
    setMessage(null);
    try {
      await api.cancelQueueJob(item.id, 'Cancelled from Sending Queue UI').catch(() => null);
      await updateSendingQueueDoc(item.id, {
        status: 'cancelled',
        error_message: 'Cancelled by user.',
      });
      await onSyncScheduler();
      setMessage(`Cancelled queued email to ${item.recipient_email}.`);
    } catch (err) {
      setMessage(err instanceof Error ? err.message : 'Cancel failed.');
    } finally {
      setBusy(null);
    }
  };

  const handleRetryJob = async (item: SendingQueueItemRecord) => {
    setBusy(item.id);
    setMessage(null);
    try {
      const res = await api.retryQueueJob(item.id);
      if (!res.ok) {
        setMessage(res.reason || 'Retry rejected.');
      } else {
        await updateSendingQueueDoc(item.id, { status: 'scheduled', error_message: null });
        setMessage(`Re-scheduled failed email to ${item.recipient_email}.`);
      }
      await onSyncScheduler();
    } catch (err) {
      setMessage(err instanceof Error ? err.message : 'Retry failed.');
    } finally {
      setBusy(null);
    }
  };

  const cfg = schedulerState?.config;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h2 className="text-lg font-semibold text-neutral-900">
            Durable Sending Queue &amp; Follow-Up Scheduler
          </h2>
          <p className="mt-0.5 text-sm text-neutral-600">
            Persistent backend scheduler continues dispatching approved scheduled outreach across
            browser sessions and recovers cleanly after server restarts without duplicate sends.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={busy !== null}
            onClick={() => void handleToggleGlobalPause()}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium border border-neutral-300 rounded-md bg-white text-neutral-900 hover:bg-neutral-50 disabled:opacity-50"
          >
            {cfg?.global_paused ? <Play className="w-3.5 h-3.5" /> : <Pause className="w-3.5 h-3.5" />}
            {cfg?.global_paused ? 'Resume Scheduler' : 'Pause Scheduler'}
          </button>
          <button
            type="button"
            disabled={busy !== null}
            onClick={() => void handleRunTick()}
            className="px-3 py-1.5 text-xs font-medium border border-neutral-300 rounded-md bg-white text-neutral-900 hover:bg-neutral-50 disabled:opacity-50"
          >
            {busy === 'tick' ? 'Running Cycle...' : 'Run Scheduler Cycle'}
          </button>
          <button
            type="button"
            disabled={busy !== null}
            onClick={() => {
              setBusy('sync');
              void onSyncScheduler().finally(() => setBusy(null));
            }}
            className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium bg-neutral-900 text-white rounded-md hover:bg-neutral-800 disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${busy === 'sync' ? 'animate-spin' : ''}`} />
            Sync State
          </button>
        </div>
      </div>

      {/* Scheduler Health Strip */}
      <section className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 border border-neutral-200 rounded-md divide-y sm:divide-y-0 sm:divide-x divide-neutral-200 bg-white text-xs">
        <div className="p-4">
          <div className="text-neutral-500">Backend Scheduler Loop</div>
          <div className="mt-1 font-mono font-semibold text-neutral-900">
            {cfg?.global_paused
              ? 'Paused (Global)'
              : schedulerState?.running
                ? 'Active (15s durable tick)'
                : 'Standby'}
          </div>
        </div>
        <div className="p-4">
          <div className="text-neutral-500">Active Email Provider</div>
          <div className="mt-1 font-mono font-semibold text-neutral-900">
            {providersSummary?.active_provider_id
              ? providersSummary.active_provider_id.replace(/_/g, ' ')
              : 'None configured'}
          </div>
        </div>
        <div className="p-4">
          <div className="text-neutral-500">Sending Window &amp; Spacing</div>
          <div className="mt-1 font-mono text-neutral-900">
            {cfg
              ? `${cfg.sending_window_start_hour}:00–${cfg.sending_window_end_hour}:00 ${cfg.sending_timezone} · ${cfg.min_delay_between_sends_sec}s gap`
              : 'Loading...'}
          </div>
        </div>
        <div className="p-4">
          <div className="text-neutral-500">Daily Sending Limit</div>
          <div className="mt-1 font-mono text-neutral-900">
            {cfg ? `${cfg.daily_send_limit} approved emails / day` : 'Loading...'}
          </div>
        </div>
      </section>

      {message && (
        <div className="border border-neutral-300 rounded-md bg-white px-4 py-3 text-xs text-neutral-800">
          {message}
        </div>
      )}

      {/* Status Filter */}
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <select
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value as 'all' | QueueEmailStatus)}
          className="border border-neutral-300 rounded-md px-3 py-1.5 bg-white text-neutral-900"
        >
          {QUEUE_STATUSES.map((st) => (
            <option key={st} value={st}>
              Status: {st.replace(/_/g, ' ')}
            </option>
          ))}
        </select>
        <span className="text-neutral-500">
          Showing {filteredQueue.length} of {queueItems.length} queued outreach message(s)
        </span>
      </div>

      {/* Queue Table */}
      {queueItems.length === 0 ? (
        <EmptyState
          title="Sending queue is empty"
          description="Approve a personalized draft in Email Drafts and confirm scheduling to populate the durable sending queue."
          actionLabel="Review Email Drafts"
          onAction={onNavigateDrafts}
        />
      ) : (
        <div className="border border-neutral-200 rounded-md overflow-x-auto bg-white">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-neutral-200 text-neutral-500">
                <th className="py-2.5 px-4 font-medium">Channel / Recipient</th>
                <th className="py-2.5 px-4 font-medium">Subject</th>
                <th className="py-2.5 px-4 font-medium">Step</th>
                <th className="py-2.5 px-4 font-medium">Provider</th>
                <th className="py-2.5 px-4 font-medium">Status</th>
                <th className="py-2.5 px-4 font-medium">Scheduled / Sent</th>
                <th className="py-2.5 px-4 font-medium text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-neutral-200">
              {filteredQueue.map((item) => (
                <tr key={item.id} className="hover:bg-neutral-50">
                  <td className="py-3 px-4">
                    <div className="font-medium text-neutral-900">{item.channel_name}</div>
                    <div className="font-mono text-[11px] text-neutral-500">
                      {item.recipient_email}
                    </div>
                  </td>
                  <td className="py-3 px-4 max-w-xs">
                    <div className="text-neutral-900 truncate">{item.subject}</div>
                    {item.error_message && (
                      <div className="text-[11px] text-red-700 truncate">{item.error_message}</div>
                    )}
                    {item.provider_message_id && (
                      <div className="text-[11px] font-mono text-neutral-400 truncate">
                        ID: {item.provider_message_id}
                      </div>
                    )}
                  </td>
                  <td className="py-3 px-4 font-mono text-neutral-700">
                    {item.followup_step === 0 ? 'Initial' : `Follow-Up ${item.followup_step}`}
                  </td>
                  <td className="py-3 px-4 font-mono text-neutral-600">{item.provider_id}</td>
                  <td className="py-3 px-4 font-mono text-neutral-900">
                    {item.status.replace(/_/g, ' ')}
                  </td>
                  <td className="py-3 px-4 font-mono text-[11px] text-neutral-500">
                    {item.sent_at
                      ? `Sent ${new Date(item.sent_at).toLocaleString()}`
                      : item.scheduled_at
                        ? `Due ${new Date(item.scheduled_at).toLocaleString()}`
                        : '—'}
                  </td>
                  <td className="py-3 px-4 text-right whitespace-nowrap space-x-2">
                    {item.status === 'failed' && (
                      <button
                        type="button"
                        disabled={busy !== null}
                        onClick={() => void handleRetryJob(item)}
                        className="inline-flex items-center gap-1 text-neutral-900 underline underline-offset-2"
                      >
                        <RotateCcw className="w-3 h-3" />
                        Retry
                      </button>
                    )}
                    {['scheduled', 'pending_approval', 'approved'].includes(item.status) && (
                      <button
                        type="button"
                        disabled={busy !== null}
                        onClick={() => void handleCancelJob(item)}
                        className="inline-flex items-center gap-1 text-red-700 underline underline-offset-2"
                      >
                        <XCircle className="w-3 h-3" />
                        Cancel
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* Follow-Up Schedules Section */}
      <section className="space-y-3">
        <h3 className="text-sm font-semibold text-neutral-900">
          Automated Follow-Up Schedules ({followups.length})
        </h3>
        {followups.length === 0 ? (
          <div className="border border-neutral-200 rounded-md bg-white p-4 text-xs text-neutral-500">
            No follow-ups scheduled yet. Polite follow-ups stop automatically the moment a prospect
            replies, bounces, unsubscribes, or is marked Do Not Contact.
          </div>
        ) : (
          <div className="border border-neutral-200 rounded-md overflow-x-auto bg-white">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-neutral-200 text-neutral-500">
                  <th className="py-2.5 px-4 font-medium">Recipient</th>
                  <th className="py-2.5 px-4 font-medium">Follow-Up Step</th>
                  <th className="py-2.5 px-4 font-medium">Subject</th>
                  <th className="py-2.5 px-4 font-medium">Scheduled For</th>
                  <th className="py-2.5 px-4 font-medium">Status</th>
                  <th className="py-2.5 px-4 font-medium">Stop Reason</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-neutral-200">
                {followups.map((f) => (
                  <tr key={f.id} className="hover:bg-neutral-50">
                    <td className="py-2.5 px-4 font-mono text-neutral-900">{f.recipient_email}</td>
                    <td className="py-2.5 px-4 font-mono text-neutral-700">
                      Step {f.step_number} (+{f.delay_days}d)
                    </td>
                    <td className="py-2.5 px-4 text-neutral-800 max-w-xs truncate">{f.subject}</td>
                    <td className="py-2.5 px-4 font-mono text-[11px] text-neutral-500">
                      {new Date(f.scheduled_for).toLocaleString()}
                    </td>
                    <td className="py-2.5 px-4 font-mono text-neutral-900">{f.status}</td>
                    <td className="py-2.5 px-4 text-neutral-600">{f.stop_reason ?? '—'}</td>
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
