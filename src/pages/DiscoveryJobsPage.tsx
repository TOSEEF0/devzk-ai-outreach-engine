import { useState } from 'react';
import { ChevronDown, ChevronRight, Pause, Play, RotateCcw, Square } from 'lucide-react';
import type { NavSection } from '../api/client.ts';
import { EmptyState } from '../components/EmptyState.tsx';
import { useFirebase } from '../firebase/FirebaseContext.tsx';
import {
  getCachedWorkerJob,
  isJobActivelyRunningInBrowser,
  pauseDiscoveryJob,
  startOrResumeDiscoveryJob,
  stopDiscoveryJob,
} from '../firebase/firestoreDiscoveryEngine.ts';
import { listSearchHistoryForJob } from '../firebase/firestoreService.ts';
import type {
  BackendDiscoveryWorkerJob,
  DiscoveryJobRecord,
  SearchHistoryRecord,
} from '../../shared/types.ts';

interface DiscoveryJobsPageProps {
  onNavigate: (section: NavSection | 'find-leads' | 'discovery-jobs' | 'all-leads') => void;
  jobs: DiscoveryJobRecord[];
  workerJobsById?: Record<string, BackendDiscoveryWorkerJob>;
  loading: boolean;
}

function formatStatus(status: string): string {
  return status.replace(/_/g, ' ').replace(/\b\w/g, (m) => m.toUpperCase());
}

function statusClass(status: string): string {
  switch (status) {
    case 'running':
    case 'completed':
      return 'text-green-700';
    case 'paused':
    case 'quota_exhausted':
      return 'text-amber-700';
    case 'failed':
      return 'text-red-700';
    default:
      return 'text-neutral-600';
  }
}

function formatRejectionReason(reason: string): string {
  return reason.replace(/_/g, ' ').replace(/\b\w/g, (m) => m.toUpperCase());
}

export function DiscoveryJobsPage({
  onNavigate,
  jobs,
  workerJobsById,
  loading,
}: DiscoveryJobsPageProps) {
  const { user } = useFirebase();
  const [error, setError] = useState<string | null>(null);
  const [busyJobId, setBusyJobId] = useState<string | null>(null);
  const [expandedJobId, setExpandedJobId] = useState<string | null>(null);
  const [expandedSamplesJobId, setExpandedSamplesJobId] = useState<string | null>(null);
  const [historyByJob, setHistoryByJob] = useState<Record<string, SearchHistoryRecord[]>>({});
  const [loadingHistoryJobId, setLoadingHistoryJobId] = useState<string | null>(null);

  const loadJobHistory = async (jobId: string) => {
    if (!user) return;
    setLoadingHistoryJobId(jobId);
    try {
      const items = await listSearchHistoryForJob(user.uid, jobId);
      setHistoryByJob((prev) => ({ ...prev, [jobId]: items }));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load search execution history.');
    } finally {
      setLoadingHistoryJobId((prev) => (prev === jobId ? null : prev));
    }
  };

  const handleAction = async (
    job: DiscoveryJobRecord,
    action: 'start' | 'pause' | 'resume' | 'stop' | 'retry'
  ) => {
    if (!user) return;
    setBusyJobId(job.id);
    setError(null);
    try {
      if (action === 'pause') {
        await pauseDiscoveryJob(job);
      } else if (action === 'stop') {
        await stopDiscoveryJob(job);
      } else {
        await startOrResumeDiscoveryJob(user.uid, job.id);
      }
      if (expandedJobId === job.id) {
        await loadJobHistory(job.id);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : `Failed to ${action} job.`);
    } finally {
      setBusyJobId(null);
    }
  };

  const toggleExpand = (jobId: string) => {
    if (expandedJobId === jobId) {
      setExpandedJobId(null);
    } else {
      setExpandedJobId(jobId);
      void loadJobHistory(jobId);
    }
  };

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-lg font-semibold text-neutral-900">Discovery Jobs</h2>
        <p className="mt-0.5 text-sm text-neutral-600">
          Persistent server-side background discovery jobs synced to Cloud Firestore. Active jobs
          continue running on the backend even if you switch tabs or refresh the page.
        </p>
      </div>

      {error && (
        <div className="border border-red-300 bg-white rounded-md p-4 text-sm text-red-700">
          {error}
        </div>
      )}

      {loading ? (
        <div className="border border-neutral-200 rounded-md p-8 text-sm text-neutral-500">
          Loading discovery jobs from Cloud Firestore...
        </div>
      ) : jobs.length === 0 ? (
        <EmptyState
          title="No discovery jobs created yet"
          description="Start a new campaign in Find YouTube Leads to generate multi-query discovery jobs."
          actionLabel="Create Discovery Campaign"
          onAction={() => onNavigate('find-leads')}
        />
      ) : (
        <div className="space-y-4">
          {jobs.map((job) => {
            const isExpanded = expandedJobId === job.id;
            const samplesExpanded = expandedSamplesJobId === job.id;
            const history = historyByJob[job.id] ?? [];
            const workerJob = workerJobsById?.[job.id] ?? getCachedWorkerJob(job.id);
            const activelyRunningOnServer =
              Boolean(workerJob && (workerJob.activelyRunning || workerJob.status === 'running')) ||
              isJobActivelyRunningInBrowser(job.id);
            const interrupted = job.status === 'running' && !activelyRunningOnServer;
            const counters = workerJob?.pipelineCounters ?? job.pipeline_counters ?? null;
            const rejectionReasons = workerJob?.rejectionReasons ?? job.rejection_reasons ?? null;
            const rejectionEntries = rejectionReasons
              ? Object.entries(rejectionReasons)
                  .filter(([, count]) => count > 0)
                  .sort((a, b) => b[1] - a[1])
              : [];
            const rejectionSamples = workerJob?.rejectionSamples ?? [];
            const cfg = job.campaign_config ?? workerJob?.campaignConfig ?? null;

            const completedQueries = workerJob?.completedQueries ?? job.completed_queries;
            const pagesProcessed = workerJob?.pagesProcessed ?? job.pages_processed;
            const channelsDiscovered = workerJob?.channelsDiscovered ?? job.channels_discovered;
            const duplicatesSkipped = workerJob?.duplicatesSkipped ?? job.duplicates_skipped;
            const quotaUsed = workerJob?.quotaUsed ?? job.quota_used;
            const currentQuery = workerJob?.currentQuery ?? job.current_query;

            const progressPct =
              job.total_planned_queries > 0
                ? Math.min(100, Math.round((completedQueries / job.total_planned_queries) * 100))
                : 0;

            return (
              <div key={job.id} className="border border-neutral-200 rounded-md bg-white">
                <div className="p-5 space-y-4">
                  {/* Top Row */}
                  <div className="flex flex-wrap items-start justify-between gap-4">
                    <div>
                      <div className="flex flex-wrap items-center gap-2">
                        <h3 className="text-sm font-semibold text-neutral-900">
                          {job.campaign_name || `Campaign ${job.campaign_id}`}
                        </h3>
                        <span className="text-xs text-neutral-400">·</span>
                        <span className="text-xs font-mono text-neutral-500">
                          {job.id.slice(0, 12)}
                        </span>
                        <span className="text-xs text-neutral-400">·</span>
                        <span className={`text-xs font-medium ${statusClass(job.status)}`}>
                          {interrupted
                            ? 'Interrupted (Resume Ready)'
                            : job.status === 'running' && activelyRunningOnServer
                              ? 'Running on Server (Background)'
                              : formatStatus(job.status)}
                        </span>
                      </div>
                      <p className="mt-1 text-xs text-neutral-600">
                        Current query:{' '}
                        <span className="font-mono text-neutral-900">
                          {currentQuery || 'Idle / Complete'}
                        </span>
                      </p>
                      {cfg && (
                        <div className="mt-2 flex flex-wrap items-center gap-2 text-[11px] text-neutral-600">
                          <span className="border border-neutral-200 rounded px-2 py-0.5 bg-neutral-50 text-neutral-800">
                            Niche: {cfg.niche}
                          </span>
                          <span className="border border-neutral-200 rounded px-2 py-0.5 bg-neutral-50">
                            Geo:{' '}
                            {cfg.no_geo_restriction
                              ? 'Global'
                              : `${cfg.country || 'Any'}${cfg.strict_country_match ? ' (Strict)' : ''}`}
                          </span>
                          <span className="border border-neutral-200 rounded px-2 py-0.5 bg-neutral-50 font-mono">
                            Subs: {cfg.minimum_subscribers.toLocaleString()}–
                            {cfg.maximum_subscribers !== null
                              ? cfg.maximum_subscribers.toLocaleString()
                              : '∞'}
                          </span>
                          <span className="border border-neutral-200 rounded px-2 py-0.5 bg-neutral-50">
                            Activity: {formatStatus(cfg.upload_activity_preference)}
                          </span>
                          <span className="border border-neutral-200 rounded px-2 py-0.5 bg-neutral-50 font-mono">
                            Target: {cfg.requested_lead_count}
                          </span>
                        </div>
                      )}
                    </div>

                    {/* Job controls */}
                    <div className="flex flex-wrap items-center gap-2">
                      {job.status === 'pending' && (
                        <button
                          type="button"
                          disabled={busyJobId === job.id}
                          onClick={() => void handleAction(job, 'start')}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-neutral-900 text-white rounded-md hover:bg-neutral-800 disabled:opacity-50"
                        >
                          <Play className="w-3.5 h-3.5" />
                          Start
                        </button>
                      )}
                      {job.status === 'running' && activelyRunningOnServer && (
                        <>
                          <button
                            type="button"
                            disabled={busyJobId === job.id}
                            onClick={() => void handleAction(job, 'pause')}
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium border border-neutral-300 bg-white text-neutral-900 rounded-md hover:bg-neutral-50 disabled:opacity-50"
                          >
                            <Pause className="w-3.5 h-3.5" />
                            Pause
                          </button>
                          <button
                            type="button"
                            disabled={busyJobId === job.id}
                            onClick={() => void handleAction(job, 'stop')}
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium border border-neutral-300 bg-white text-red-700 rounded-md hover:bg-neutral-50 disabled:opacity-50"
                          >
                            <Square className="w-3.5 h-3.5" />
                            Stop
                          </button>
                        </>
                      )}
                      {(job.status === 'paused' ||
                        job.status === 'quota_exhausted' ||
                        interrupted) && (
                        <>
                          <button
                            type="button"
                            disabled={busyJobId === job.id}
                            onClick={() => void handleAction(job, 'resume')}
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-neutral-900 text-white rounded-md hover:bg-neutral-800 disabled:opacity-50"
                          >
                            <Play className="w-3.5 h-3.5" />
                            Resume
                          </button>
                          <button
                            type="button"
                            disabled={busyJobId === job.id}
                            onClick={() => void handleAction(job, 'stop')}
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium border border-neutral-300 bg-white text-red-700 rounded-md hover:bg-neutral-50 disabled:opacity-50"
                          >
                            <Square className="w-3.5 h-3.5" />
                            Stop
                          </button>
                        </>
                      )}
                      {(job.status === 'failed' || job.status === 'stopped') && (
                        <button
                          type="button"
                          disabled={busyJobId === job.id}
                          onClick={() => void handleAction(job, 'retry')}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium border border-neutral-300 bg-white text-neutral-900 rounded-md hover:bg-neutral-50 disabled:opacity-50"
                        >
                          <RotateCcw className="w-3.5 h-3.5" />
                          Retry Job
                        </button>
                      )}
                    </div>
                  </div>

                  {/* Progress bar */}
                  <div className="h-1.5 w-full bg-neutral-100 rounded-sm overflow-hidden">
                    <div
                      className={`h-full ${
                        job.status === 'failed'
                          ? 'bg-red-600'
                          : job.status === 'quota_exhausted'
                            ? 'bg-amber-600'
                            : 'bg-neutral-900'
                      }`}
                      style={{ width: `${job.status === 'completed' ? 100 : progressPct}%` }}
                    />
                  </div>

                  {/* Metrics Grid */}
                  <dl className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-4 pt-1 text-xs">
                    <div>
                      <dt className="text-neutral-500">Queries Completed</dt>
                      <dd className="mt-1 font-mono tabular-nums font-semibold text-neutral-900">
                        {completedQueries} / {job.total_planned_queries}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-neutral-500">Pages Processed</dt>
                      <dd className="mt-1 font-mono tabular-nums font-semibold text-neutral-900">
                        {pagesProcessed}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-neutral-500">Channels Discovered</dt>
                      <dd className="mt-1 font-mono tabular-nums font-semibold text-neutral-900">
                        {channelsDiscovered.toLocaleString()}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-neutral-500">Duplicates Skipped</dt>
                      <dd className="mt-1 font-mono tabular-nums font-semibold text-neutral-900">
                        {duplicatesSkipped.toLocaleString()}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-neutral-500">Quota Consumed</dt>
                      <dd className="mt-1 font-mono tabular-nums font-semibold text-neutral-900">
                        {quotaUsed.toLocaleString()} u
                      </dd>
                    </div>
                    <div>
                      <dt className="text-neutral-500">Remaining Queries</dt>
                      <dd className="mt-1 font-mono tabular-nums font-semibold text-neutral-900">
                        {job.status === 'completed' || job.status === 'stopped'
                          ? '0'
                          : Math.max(0, job.total_planned_queries - completedQueries)}
                      </dd>
                    </div>
                  </dl>

                  {/* 9-Stage Pipeline Funnel */}
                  {counters && (
                    <div className="border-t border-neutral-100 pt-3 space-y-2.5">
                      <div className="text-[11px] font-semibold uppercase tracking-wide text-neutral-500">
                        Discovery Pipeline Funnel (9 Stages)
                      </div>
                      <dl className="grid grid-cols-3 sm:grid-cols-5 lg:grid-cols-9 gap-2 text-[11px]">
                        {[
                          { label: 'Raw Results', value: counters.raw_search_results },
                          { label: 'Extracted IDs', value: counters.extracted_channel_ids },
                          { label: 'Unique IDs', value: counters.unique_channel_ids },
                          { label: 'Enriched', value: counters.enriched_channels },
                          { label: 'Passed Subs', value: counters.passed_subscriber_filter },
                          { label: 'Passed Geo', value: counters.passed_geography_filter },
                          { label: 'Passed Activity', value: counters.passed_activity_filter },
                          { label: 'Passed Niche', value: counters.passed_niche_filter },
                          { label: 'Leads Saved', value: counters.leads_saved },
                        ].map((stage) => (
                          <div
                            key={stage.label}
                            className="border border-neutral-200 rounded px-2 py-1.5 bg-neutral-50/70"
                          >
                            <dt className="text-neutral-500 truncate">{stage.label}</dt>
                            <dd className="mt-0.5 font-mono tabular-nums font-semibold text-neutral-900">
                              {stage.value.toLocaleString()}
                            </dd>
                          </div>
                        ))}
                      </dl>

                      {counters.raw_search_results > 0 && counters.leads_saved === 0 && (
                        <div className="border border-amber-300 rounded-md p-2.5 text-xs text-amber-800 bg-white">
                          Search returned {counters.raw_search_results.toLocaleString()} raw items
                          but 0 leads passed all active filters. Inspect the rejection reasons below
                          to see which filter removed candidates.
                        </div>
                      )}

                      {rejectionEntries.length > 0 && (
                        <div className="space-y-1.5">
                          <div className="flex flex-wrap items-center gap-2 text-[11px] text-neutral-600">
                            <span className="font-medium text-neutral-700">Rejections:</span>
                            {rejectionEntries.map(([reason, count]) => (
                              <span
                                key={reason}
                                className="border border-neutral-200 rounded px-2 py-0.5 font-mono bg-white text-neutral-700"
                              >
                                {formatRejectionReason(reason)}: {count}
                              </span>
                            ))}
                            {rejectionSamples.length > 0 && (
                              <button
                                type="button"
                                onClick={() =>
                                  setExpandedSamplesJobId(samplesExpanded ? null : job.id)
                                }
                                className="text-neutral-600 underline underline-offset-2 hover:text-neutral-900 ml-1"
                              >
                                {samplesExpanded
                                  ? 'Hide Rejected Samples'
                                  : `Inspect Sampled Rejections (${rejectionSamples.length})`}
                              </button>
                            )}
                          </div>

                          {samplesExpanded && rejectionSamples.length > 0 && (
                            <div className="border border-neutral-200 rounded-md p-2.5 bg-neutral-50/60 max-h-44 overflow-y-auto space-y-1 text-[11px]">
                              {rejectionSamples.map((s, idx) => (
                                <div
                                  key={`${s.channel_id}-${idx}`}
                                  className="flex flex-wrap items-center justify-between gap-2 border-b border-neutral-100 last:border-b-0 pb-1 last:pb-0"
                                >
                                  <span className="font-medium text-neutral-900">
                                    {s.channel_name}{' '}
                                    <span className="font-mono text-neutral-400">
                                      ({s.channel_id})
                                    </span>
                                  </span>
                                  <span className="text-neutral-600">
                                    <span className="font-mono text-amber-800">
                                      [{formatRejectionReason(s.stage)}]
                                    </span>{' '}
                                    {s.reason}
                                  </span>
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  )}

                  {job.error_message && (
                    <div className="border border-red-200 rounded-md p-3 text-xs text-red-700 bg-white">
                      {job.error_message}
                    </div>
                  )}

                  {/* Search History Toggle */}
                  <div className="pt-2 border-t border-neutral-100 flex items-center justify-between">
                    <button
                      type="button"
                      onClick={() => toggleExpand(job.id)}
                      className="inline-flex items-center gap-1 text-xs font-medium text-neutral-700 hover:text-neutral-900"
                    >
                      {isExpanded ? (
                        <ChevronDown className="w-3.5 h-3.5" />
                      ) : (
                        <ChevronRight className="w-3.5 h-3.5" />
                      )}
                      Search Execution Log
                    </button>
                    <button
                      type="button"
                      onClick={() => onNavigate('all-leads')}
                      className="text-xs text-neutral-600 underline underline-offset-2 hover:text-neutral-900"
                    >
                      Inspect Leads
                    </button>
                  </div>
                </div>

                {/* Expandable Search History */}
                {isExpanded && (
                  <div className="border-t border-neutral-200 px-5 py-4 bg-white overflow-x-auto space-y-2">
                    {loadingHistoryJobId === job.id ? (
                      <p className="text-xs text-neutral-500">
                        Loading search execution log from Cloud Firestore...
                      </p>
                    ) : history.length === 0 ? (
                      <p className="text-xs text-neutral-500">
                        No search queries executed for this job yet.
                      </p>
                    ) : (
                      <>
                        <div className="text-[11px] text-neutral-500 flex flex-wrap items-center justify-between gap-2">
                          <span>{history.length} logged search step(s)</span>
                          <span className="font-mono tabular-nums text-neutral-700">
                            Total logged quota:{' '}
                            {history
                              .reduce((sum, item) => sum + (item.quota_cost || 0), 0)
                              .toLocaleString()}{' '}
                            u
                          </span>
                        </div>
                        <table className="w-full text-left border-collapse text-xs">
                        <thead>
                          <tr className="border-b border-neutral-200 text-neutral-500">
                            <th className="py-2 pr-4 font-medium">Query</th>
                            <th className="py-2 pr-4 font-medium">Type</th>
                            <th className="py-2 pr-4 font-medium text-right">Page</th>
                            <th className="py-2 pr-4 font-medium text-right">Results</th>
                            <th className="py-2 pr-4 font-medium text-right">Quota</th>
                            <th className="py-2 pr-4 font-medium">Status</th>
                            <th className="py-2 font-medium text-right">Time</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-neutral-100">
                          {history.map((h) => (
                            <tr key={h.id}>
                              <td className="py-2 pr-4 font-mono text-neutral-900">
                                {h.search_query}
                              </td>
                              <td className="py-2 pr-4 text-neutral-600">{h.search_type}</td>
                              <td className="py-2 pr-4 text-right font-mono tabular-nums">
                                {h.page_number}
                              </td>
                              <td className="py-2 pr-4 text-right font-mono tabular-nums">
                                {h.results_found}
                              </td>
                              <td className="py-2 pr-4 text-right font-mono tabular-nums">
                                {h.quota_cost} u
                              </td>
                              <td
                                className={`py-2 pr-4 font-medium ${statusClass(h.execution_status)}`}
                              >
                                {formatStatus(h.execution_status)}
                              </td>
                              <td className="py-2 text-right font-mono tabular-nums text-neutral-500">
                                {new Date(h.created_at).toLocaleTimeString()}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                        </table>
                      </>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
