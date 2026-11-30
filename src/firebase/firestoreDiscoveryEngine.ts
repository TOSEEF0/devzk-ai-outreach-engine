import { api } from '../api/client.ts';
import type {
  BackendDiscoveryWorkerJob,
  CampaignStatus,
  DiscoveryJobRecord,
} from '../../shared/types.ts';
import {
  addSearchHistoryEntry,
  getCampaignById,
  getJobById,
  getUserSettings,
  listAllUserChannels,
  recordQuotaUsage,
  updateCampaignState,
  updateJobCursorProgress,
  updateJobLifecycle,
  upsertDiscoveredChannel,
} from './firestoreService.ts';

// Track active server-side worker jobs for instant UI badges & rejection sample inspection
const cachedWorkerJobs = new Map<string, BackendDiscoveryWorkerJob>();
let reconcileInFlight: Promise<BackendDiscoveryWorkerJob[]> | null = null;

export function isJobActivelyRunningInBrowser(jobId: string): boolean {
  const job = cachedWorkerJobs.get(jobId);
  return Boolean(job && (job.activelyRunning || job.status === 'running'));
}

export function getCachedWorkerJob(jobId: string): BackendDiscoveryWorkerJob | null {
  return cachedWorkerJobs.get(jobId) ?? null;
}

export function hasAnyActiveBackendDiscoveryJob(): boolean {
  for (const job of cachedWorkerJobs.values()) {
    if (job.activelyRunning || job.status === 'running' || job.pendingChannels.length > 0 || job.pendingHistory.length > 0 || job.pendingQuotaDelta > 0) {
      return true;
    }
  }
  return false;
}

function mapJobStatusToCampaignStatus(status: DiscoveryJobRecord['status']): CampaignStatus {
  if (status === 'completed') return 'completed';
  if (status === 'paused') return 'paused';
  if (status === 'stopped') return 'stopped';
  if (status === 'failed') return 'failed';
  if (status === 'quota_exhausted') return 'quota_exhausted';
  return 'running';
}

export async function pauseDiscoveryJob(job: DiscoveryJobRecord): Promise<void> {
  try {
    const res = await api.pauseBackendDiscoveryJob(job.id);
    cachedWorkerJobs.set(res.job.jobId, res.job);
  } catch {
    // Job may not exist in backend worker memory (e.g., older Firestore-only job)
  }
  if (job.status !== 'completed') {
    await updateJobLifecycle(job.id, { status: 'paused', errorMessage: null });
    await updateCampaignState(job.campaign_id, 'paused');
  }
}

export async function stopDiscoveryJob(job: DiscoveryJobRecord): Promise<void> {
  try {
    const res = await api.stopBackendDiscoveryJob(job.id);
    cachedWorkerJobs.set(res.job.jobId, res.job);
  } catch {
    // Job may not exist in backend worker memory
  }
  if (job.status !== 'completed') {
    await updateJobLifecycle(job.id, {
      status: 'stopped',
      completedAt: new Date().toISOString(),
    });
    await updateCampaignState(job.campaign_id, 'stopped');
  }
}

/**
 * Starts or resumes a persistent server-side background discovery job.
 * Execution runs on the Node.js backend so it continues even if the user navigates away or refreshes the page.
 */
export async function startOrResumeDiscoveryJob(uid: string, jobId: string): Promise<void> {
  const job = await getJobById(jobId);
  if (!job) throw new Error('Discovery job not found.');
  if (job.status === 'completed') {
    throw new Error('Completed discovery jobs cannot be restarted.');
  }

  const campaign = await getCampaignById(job.campaign_id);
  if (!campaign) throw new Error('Parent campaign not found.');

  const [settings, existingChannels] = await Promise.all([
    getUserSettings(uid),
    listAllUserChannels(uid),
  ]);

  const knownYoutubeIds = existingChannels.map((c) => c.youtube_channel_id);
  const contactedYoutubeIds = existingChannels
    .filter((c) => c.previously_contacted)
    .map((c) => c.youtube_channel_id);

  const nowIso = new Date().toISOString();
  const startRes = await api.startBackendDiscoveryJob({
    jobId: job.id,
    campaignId: campaign.id,
    campaignName: campaign.campaign_name,
    campaignConfig: job.campaign_config ?? {
      niche: campaign.niche,
      hashtags: campaign.hashtags,
      keywords: campaign.keywords,
      country: campaign.country,
      cities: campaign.cities,
      no_geo_restriction: campaign.no_geo_restriction,
      strict_country_match: Boolean(campaign.strict_country_match),
      minimum_subscribers: campaign.minimum_subscribers,
      maximum_subscribers: campaign.maximum_subscribers,
      include_hidden_subscribers: campaign.include_hidden_subscribers,
      requested_lead_count: campaign.requested_lead_count,
      upload_activity_preference: campaign.upload_activity_preference,
      min_public_videos: campaign.min_public_videos,
      require_niche_match: campaign.require_niche_match,
      exclude_previously_discovered: campaign.exclude_previously_discovered,
      exclude_previously_contacted: campaign.exclude_previously_contacted,
    },
    queryQueue: job.query_queue,
    maxPagesPerQuery: settings.maxPagesPerQuery,
    qualifiedScoreThreshold: settings.qualifiedScoreThreshold,
    browserResearchEnabled: settings.browserResearchEnabled,
    dailyQuotaLimit: settings.dailyQuotaLimit,
    quotaUsedTodayBase: settings.quotaUsedToday,
    currentQueryIndex: job.current_query_index,
    nextPageToken: job.next_page_token,
    currentPageNumber: Math.max(1, job.current_page_number || 1),
    completedQueries: job.completed_queries,
    pagesProcessed: job.pages_processed,
    channelsDiscovered: job.channels_discovered,
    duplicatesSkipped: job.duplicates_skipped,
    filteredOutCount: job.filtered_out_count,
    quotaUsed: job.quota_used,
    pipelineCounters: job.pipeline_counters ?? null,
    rejectionReasons: job.rejection_reasons ?? null,
    knownYoutubeIds,
    contactedYoutubeIds,
    startedAt: job.started_at ?? nowIso,
  });

  cachedWorkerJobs.set(startRes.job.jobId, startRes.job);

  await updateJobLifecycle(jobId, {
    status: 'running',
    errorMessage: null,
    startedAt: job.started_at ?? nowIso,
    completedAt: null,
  });
  await updateCampaignState(campaign.id, 'running');
}

/**
 * Reconciles persistent backend background discovery worker output idempotently into Cloud Firestore.
 * Safe to invoke on mount, page reload, and on a fast interval while jobs are active.
 */
export async function reconcileBackendDiscoveryState(
  uid: string
): Promise<BackendDiscoveryWorkerJob[]> {
  if (reconcileInFlight) {
    return reconcileInFlight;
  }

  const run = (async (): Promise<BackendDiscoveryWorkerJob[]> => {
    const stateRes = await api.getBackendDiscoveryState();
    const jobs = stateRes.jobs ?? [];

    cachedWorkerJobs.clear();
    for (const workerJob of jobs) {
      cachedWorkerJobs.set(workerJob.jobId, workerJob);
    }

    for (const workerJob of jobs) {
      const hasPendingWork =
        workerJob.pendingChannels.length > 0 ||
        workerJob.pendingHistory.length > 0 ||
        workerJob.pendingQuotaDelta > 0;

      const syncedChannelIds: string[] = [];
      const syncedHistoryIds: string[] = [];
      let syncedQuotaDelta = 0;

      // 1. Idempotently upsert newly discovered channels into Cloud Firestore (canonical key {uid}_{youtube_channel_id})
      for (const ch of workerJob.pendingChannels) {
        try {
          await upsertDiscoveredChannel(uid, ch, workerJob.campaignId);
          syncedChannelIds.push(ch.youtube_channel_id);
        } catch (err) {
          console.error(
            `Failed to persist channel ${ch.youtube_channel_id} into Firestore:`,
            err
          );
        }
      }

      // 2. Persist search history entries into Cloud Firestore
      for (const hist of workerJob.pendingHistory) {
        try {
          await addSearchHistoryEntry(uid, {
            campaignId: hist.campaignId,
            jobId: hist.jobId,
            searchQuery: hist.searchQuery,
            searchType: hist.searchType,
            pageNumber: hist.pageNumber,
            resultsFound: hist.resultsFound,
            quotaCost: hist.quotaCost,
            executionStatus: hist.executionStatus,
            errorMessage: hist.errorMessage,
          });
          syncedHistoryIds.push(hist.id);
        } catch (err) {
          console.error(`Failed to persist search history ${hist.id} into Firestore:`, err);
        }
      }

      // 3. Record exact quota delta into user_settings
      if (workerJob.pendingQuotaDelta > 0) {
        try {
          await recordQuotaUsage(uid, workerJob.pendingQuotaDelta);
          syncedQuotaDelta = workerJob.pendingQuotaDelta;
        } catch (err) {
          console.error('Failed to record discovery quota delta into Firestore:', err);
        }
      }

      // 4. Sync job cursor, 9-stage pipeline counters, rejection reasons, and campaign status into Firestore
      try {
        const fsJob = await getJobById(workerJob.jobId);
        if (fsJob && fsJob.status !== 'completed') {
          const needsJobUpdate =
            hasPendingWork ||
            fsJob.status !== workerJob.status ||
            fsJob.pages_processed !== workerJob.pagesProcessed ||
            fsJob.channels_discovered !== workerJob.channelsDiscovered ||
            fsJob.completed_queries !== workerJob.completedQueries ||
            fsJob.quota_used !== workerJob.quotaUsed ||
            fsJob.current_query !== workerJob.currentQuery ||
            (fsJob.pipeline_counters?.raw_search_results ?? -1) !==
              workerJob.pipelineCounters.raw_search_results;

          if (needsJobUpdate) {
            await updateJobCursorProgress(workerJob.jobId, {
              currentQuery: workerJob.currentQuery,
              currentQueryIndex: workerJob.currentQueryIndex,
              nextPageToken: workerJob.nextPageToken,
              currentPageNumber: workerJob.currentPageNumber,
              completedQueries: workerJob.completedQueries,
              pagesProcessed: workerJob.pagesProcessed,
              channelsDiscovered: workerJob.channelsDiscovered,
              duplicatesSkipped: workerJob.duplicatesSkipped,
              filteredOutCount: workerJob.filteredOutCount,
              quotaUsed: workerJob.quotaUsed,
              pipelineCounters: workerJob.pipelineCounters,
              rejectionReasons: workerJob.rejectionReasons,
              status: workerJob.status,
              errorMessage: workerJob.errorMessage,
              startedAt: workerJob.startedAt,
              completedAt: workerJob.completedAt,
            });
            await updateCampaignState(
              workerJob.campaignId,
              mapJobStatusToCampaignStatus(workerJob.status),
              workerJob.channelsDiscovered
            );
          }
        }
      } catch (err) {
        console.error(`Failed to sync discovery job ${workerJob.jobId} progress into Firestore:`, err);
      }

      // 5. Acknowledge synced items back to backend worker so they are not re-written
      if (syncedChannelIds.length > 0 || syncedHistoryIds.length > 0 || syncedQuotaDelta > 0) {
        try {
          const ackRes = await api.ackBackendDiscoverySync(workerJob.jobId, {
            syncedChannelIds,
            syncedHistoryIds,
            syncedQuotaDelta,
          });
          cachedWorkerJobs.set(ackRes.job.jobId, ackRes.job);
        } catch (err) {
          console.error(`Failed to acknowledge discovery sync for job ${workerJob.jobId}:`, err);
        }
      }
    }

    return Array.from(cachedWorkerJobs.values());
  })().finally(() => {
    reconcileInFlight = null;
  });

  reconcileInFlight = run;
  return run;
}
