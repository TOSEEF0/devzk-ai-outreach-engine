import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  BackendDiscoveryWorkerJob,
  DiscoveredChannelPayload,
  DiscoveryCampaignConfigSnapshot,
  DiscoveryPipelineCounters,
  DiscoveryRejectionSample,
  JobStatus,
  PlannedQueryItem,
  WorkerSearchHistoryItem,
} from '../../shared/types.ts';
import { logger } from '../config/logger.ts';
import { getYoutubeApiKey } from '../config/settings.ts';
import { PublicPageResearchService } from '../integrations/publicPageResearch.ts';
import { YouTubeApiError, YouTubeDataApiClient } from '../integrations/youtubeApi.ts';
import { executeDiscoveryStep } from './discoveryStep.ts';

interface InternalWorkerJobRecord {
  jobId: string;
  ownerId: string;
  campaignId: string;
  campaignName: string;
  campaignConfig: DiscoveryCampaignConfigSnapshot;
  queryQueue: PlannedQueryItem[];
  maxPagesPerQuery: number;
  qualifiedScoreThreshold: number;
  browserResearchEnabled: boolean;
  dailyQuotaLimit: number;
  quotaUsedTodayBase: number;
  currentQuery: string | null;
  currentQueryIndex: number;
  nextPageToken: string | null;
  currentPageNumber: number;
  completedQueries: number;
  pagesProcessed: number;
  channelsDiscovered: number;
  duplicatesSkipped: number;
  filteredOutCount: number;
  quotaUsed: number;
  status: JobStatus;
  errorMessage: string | null;
  pipelineCounters: DiscoveryPipelineCounters;
  rejectionReasons: Record<string, number>;
  rejectionSamples: DiscoveryRejectionSample[];
  pendingChannels: DiscoveredChannelPayload[];
  pendingHistory: WorkerSearchHistoryItem[];
  pendingQuotaDelta: number;
  knownYoutubeIds: string[];
  contactedYoutubeIds: string[];
  executedKeys: string[];
  startedAt: string | null;
  completedAt: string | null;
  updatedAt: string;
}

interface PersistedWorkerState {
  version: number;
  jobs: Record<string, InternalWorkerJobRecord>;
}

export interface StartBackendDiscoveryJobInput {
  ownerId: string;
  jobId: string;
  campaignId: string;
  campaignName: string;
  campaignConfig: DiscoveryCampaignConfigSnapshot;
  queryQueue: PlannedQueryItem[];
  maxPagesPerQuery: number;
  qualifiedScoreThreshold: number;
  browserResearchEnabled: boolean;
  dailyQuotaLimit: number;
  quotaUsedTodayBase: number;
  currentQueryIndex?: number;
  nextPageToken?: string | null;
  currentPageNumber?: number;
  completedQueries?: number;
  pagesProcessed?: number;
  channelsDiscovered?: number;
  duplicatesSkipped?: number;
  filteredOutCount?: number;
  quotaUsed?: number;
  pipelineCounters?: DiscoveryPipelineCounters | null;
  rejectionReasons?: Record<string, number> | null;
  knownYoutubeIds?: string[];
  contactedYoutubeIds?: string[];
  startedAt?: string | null;
}

export interface DiscoveryWorkerOptions {
  stateFilePath?: string;
  stepDelayMs?: number;
  createYoutubeClient?: (apiKey: string) => YouTubeDataApiClient;
  getApiKey?: () => string | null;
  publicPageResearch?: PublicPageResearchService;
  sleepFn?: (ms: number) => Promise<void>;
  autoRecoverOnInit?: boolean;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createEmptyCounters(): DiscoveryPipelineCounters {
  return {
    raw_search_results: 0,
    extracted_channel_ids: 0,
    unique_channel_ids: 0,
    enriched_channels: 0,
    passed_subscriber_filter: 0,
    passed_geography_filter: 0,
    passed_activity_filter: 0,
    passed_niche_filter: 0,
    leads_saved: 0,
  };
}

function cloneCounters(input?: DiscoveryPipelineCounters | null): DiscoveryPipelineCounters {
  if (!input) return createEmptyCounters();
  return {
    raw_search_results: Number(input.raw_search_results) || 0,
    extracted_channel_ids: Number(input.extracted_channel_ids) || 0,
    unique_channel_ids: Number(input.unique_channel_ids) || 0,
    enriched_channels: Number(input.enriched_channels) || 0,
    passed_subscriber_filter: Number(input.passed_subscriber_filter) || 0,
    passed_geography_filter: Number(input.passed_geography_filter) || 0,
    passed_activity_filter: Number(input.passed_activity_filter) || 0,
    passed_niche_filter: Number(input.passed_niche_filter) || 0,
    leads_saved: Number(input.leads_saved) || 0,
  };
}

export class DiscoveryWorkerService {
  public readonly stateFilePath: string;
  private readonly stepDelayMs: number;
  private readonly createYoutubeClient: (apiKey: string) => YouTubeDataApiClient;
  private readonly getApiKey: () => string | null;
  private readonly publicPageResearch: PublicPageResearchService;
  private readonly sleepFn: (ms: number) => Promise<void>;

  private state: PersistedWorkerState = { version: 1, jobs: {} };
  private readonly activeControllers = new Map<string, AbortController>();
  private readonly activePromises = new Map<string, Promise<void>>();
  private shuttingDown = false;

  constructor(options: DiscoveryWorkerOptions = {}) {
    this.stateFilePath =
      options.stateFilePath ??
      path.resolve(process.cwd(), 'data', 'discovery-worker-state.json');
    this.stepDelayMs = options.stepDelayMs ?? 25;
    this.createYoutubeClient =
      options.createYoutubeClient ?? ((apiKey) => new YouTubeDataApiClient({ apiKey }));
    this.getApiKey = options.getApiKey ?? getYoutubeApiKey;
    this.publicPageResearch = options.publicPageResearch ?? new PublicPageResearchService();
    this.sleepFn = options.sleepFn ?? defaultSleep;

    this.loadState();

    if (options.autoRecoverOnInit !== false) {
      this.recoverInterruptedJobs();
    }
  }

  private loadState(): void {
    try {
      if (!fs.existsSync(this.stateFilePath)) return;
      const raw = fs.readFileSync(this.stateFilePath, 'utf8');
      if (!raw.trim()) return;
      const parsed = JSON.parse(raw) as Partial<PersistedWorkerState>;
      if (parsed && typeof parsed === 'object' && parsed.jobs && typeof parsed.jobs === 'object') {
        this.state = {
          version: 1,
          jobs: parsed.jobs,
        };
      }
    } catch (err) {
      logger.warn('Failed to load discovery worker state file; starting fresh', {
        path: this.stateFilePath,
        error: err instanceof Error ? err.message : String(err),
      });
      this.state = { version: 1, jobs: {} };
    }
  }

  private persistState(): void {
    try {
      const dir = path.dirname(this.stateFilePath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      const tempFile = `${this.stateFilePath}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tempFile, JSON.stringify(this.state, null, 2), 'utf8');
      fs.renameSync(tempFile, this.stateFilePath);
    } catch (err) {
      logger.error('Failed to persist discovery worker state', {
        path: this.stateFilePath,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private toPublicJob(job: InternalWorkerJobRecord): BackendDiscoveryWorkerJob {
    return {
      jobId: job.jobId,
      ownerId: job.ownerId,
      campaignId: job.campaignId,
      campaignName: job.campaignName,
      campaignConfig: job.campaignConfig,
      queryQueue: job.queryQueue,
      maxPagesPerQuery: job.maxPagesPerQuery,
      qualifiedScoreThreshold: job.qualifiedScoreThreshold,
      browserResearchEnabled: job.browserResearchEnabled,
      dailyQuotaLimit: job.dailyQuotaLimit,
      quotaUsedTodayBase: job.quotaUsedTodayBase,
      currentQuery: job.currentQuery,
      currentQueryIndex: job.currentQueryIndex,
      nextPageToken: job.nextPageToken,
      currentPageNumber: job.currentPageNumber,
      completedQueries: job.completedQueries,
      pagesProcessed: job.pagesProcessed,
      channelsDiscovered: job.channelsDiscovered,
      duplicatesSkipped: job.duplicatesSkipped,
      filteredOutCount: job.filteredOutCount,
      quotaUsed: job.quotaUsed,
      status: job.status,
      errorMessage: job.errorMessage,
      pipelineCounters: cloneCounters(job.pipelineCounters),
      rejectionReasons: { ...job.rejectionReasons },
      rejectionSamples: job.rejectionSamples.slice(0, 20),
      pendingChannels: job.pendingChannels,
      pendingHistory: job.pendingHistory,
      pendingQuotaDelta: job.pendingQuotaDelta,
      startedAt: job.startedAt,
      completedAt: job.completedAt,
      updatedAt: job.updatedAt,
      activelyRunning: this.activeControllers.has(job.jobId),
    };
  }

  public recoverInterruptedJobs(): number {
    let recovered = 0;
    const apiKey = this.getApiKey();
    for (const job of Object.values(this.state.jobs)) {
      if (job.status === 'running' && !this.activeControllers.has(job.jobId)) {
        if (apiKey) {
          logger.info('Resuming interrupted background discovery job on startup', {
            jobId: job.jobId,
            campaignId: job.campaignId,
            currentQueryIndex: job.currentQueryIndex,
            pagesProcessed: job.pagesProcessed,
          });
          this.launchLoop(job.jobId);
          recovered += 1;
        } else {
          job.status = 'paused';
          job.errorMessage =
            'Paused on server restart because YOUTUBE_API_KEY was not yet configured. Resume once ready.';
          job.updatedAt = new Date().toISOString();
          this.persistState();
        }
      }
    }
    return recovered;
  }

  public startOrResumeJob(input: StartBackendDiscoveryJobInput): BackendDiscoveryWorkerJob {
    const existing = this.state.jobs[input.jobId];
    if (existing && existing.ownerId !== input.ownerId) {
      throw new Error('Forbidden: discovery job belongs to another user.');
    }

    const now = new Date().toISOString();

    if (existing) {
      // Merge newly known IDs & update config/quota caps when resuming
      const knownSet = new Set([...existing.knownYoutubeIds, ...(input.knownYoutubeIds ?? [])]);
      const contactedSet = new Set([
        ...existing.contactedYoutubeIds,
        ...(input.contactedYoutubeIds ?? []),
      ]);
      existing.knownYoutubeIds = Array.from(knownSet);
      existing.contactedYoutubeIds = Array.from(contactedSet);
      existing.dailyQuotaLimit = input.dailyQuotaLimit;
      existing.quotaUsedTodayBase = input.quotaUsedTodayBase;
      existing.maxPagesPerQuery = input.maxPagesPerQuery;
      existing.qualifiedScoreThreshold = input.qualifiedScoreThreshold;
      existing.browserResearchEnabled = input.browserResearchEnabled;
      existing.errorMessage = null;
      existing.status = 'running';
      existing.completedAt = null;
      existing.startedAt = existing.startedAt ?? now;
      existing.updatedAt = now;
      this.persistState();
      this.launchLoop(existing.jobId);
      return this.toPublicJob(existing);
    }

    const record: InternalWorkerJobRecord = {
      jobId: input.jobId,
      ownerId: input.ownerId,
      campaignId: input.campaignId,
      campaignName: input.campaignName,
      campaignConfig: input.campaignConfig,
      queryQueue: input.queryQueue,
      maxPagesPerQuery: Math.max(1, Math.min(10, input.maxPagesPerQuery || 3)),
      qualifiedScoreThreshold: input.qualifiedScoreThreshold,
      browserResearchEnabled: input.browserResearchEnabled,
      dailyQuotaLimit: input.dailyQuotaLimit,
      quotaUsedTodayBase: input.quotaUsedTodayBase,
      currentQuery: input.queryQueue[input.currentQueryIndex ?? 0]?.query ?? null,
      currentQueryIndex: input.currentQueryIndex ?? 0,
      nextPageToken: input.nextPageToken ?? null,
      currentPageNumber: input.currentPageNumber ?? 1,
      completedQueries: input.completedQueries ?? 0,
      pagesProcessed: input.pagesProcessed ?? 0,
      channelsDiscovered: input.channelsDiscovered ?? 0,
      duplicatesSkipped: input.duplicatesSkipped ?? 0,
      filteredOutCount: input.filteredOutCount ?? 0,
      quotaUsed: input.quotaUsed ?? 0,
      status: 'running',
      errorMessage: null,
      pipelineCounters: cloneCounters(input.pipelineCounters),
      rejectionReasons: input.rejectionReasons ? { ...input.rejectionReasons } : {},
      rejectionSamples: [],
      pendingChannels: [],
      pendingHistory: [],
      pendingQuotaDelta: 0,
      knownYoutubeIds: Array.from(new Set(input.knownYoutubeIds ?? [])),
      contactedYoutubeIds: Array.from(new Set(input.contactedYoutubeIds ?? [])),
      executedKeys: [],
      startedAt: input.startedAt ?? now,
      completedAt: null,
      updatedAt: now,
    };

    this.state.jobs[record.jobId] = record;
    this.persistState();
    this.launchLoop(record.jobId);
    return this.toPublicJob(record);
  }

  public pauseJob(ownerId: string, jobId: string): BackendDiscoveryWorkerJob | null {
    const job = this.state.jobs[jobId];
    if (!job || job.ownerId !== ownerId) return null;
    this.activeControllers.get(jobId)?.abort();
    if (job.status === 'running' || job.status === 'pending') {
      job.status = 'paused';
      job.updatedAt = new Date().toISOString();
      this.persistState();
    }
    return this.toPublicJob(job);
  }

  public resumeJob(ownerId: string, jobId: string): BackendDiscoveryWorkerJob | null {
    const job = this.state.jobs[jobId];
    if (!job || job.ownerId !== ownerId) return null;
    if (job.status === 'completed' || job.status === 'stopped') {
      return this.toPublicJob(job);
    }
    job.status = 'running';
    job.errorMessage = null;
    job.updatedAt = new Date().toISOString();
    this.persistState();
    this.launchLoop(jobId);
    return this.toPublicJob(job);
  }

  public stopJob(ownerId: string, jobId: string): BackendDiscoveryWorkerJob | null {
    const job = this.state.jobs[jobId];
    if (!job || job.ownerId !== ownerId) return null;
    this.activeControllers.get(jobId)?.abort();
    job.status = 'stopped';
    job.completedAt = new Date().toISOString();
    job.updatedAt = job.completedAt;
    this.persistState();
    return this.toPublicJob(job);
  }

  public getJobForOwner(ownerId: string, jobId: string): BackendDiscoveryWorkerJob | null {
    const job = this.state.jobs[jobId];
    if (!job || job.ownerId !== ownerId) return null;
    return this.toPublicJob(job);
  }

  public listJobsForOwner(ownerId: string): BackendDiscoveryWorkerJob[] {
    return Object.values(this.state.jobs)
      .filter((job) => job.ownerId === ownerId)
      .sort((a, b) => (b.updatedAt > a.updatedAt ? 1 : -1))
      .map((job) => this.toPublicJob(job));
  }

  public acknowledgeSync(
    ownerId: string,
    jobId: string,
    payload: {
      syncedChannelIds?: string[];
      syncedHistoryIds?: string[];
      syncedQuotaDelta?: number;
    }
  ): BackendDiscoveryWorkerJob | null {
    const job = this.state.jobs[jobId];
    if (!job || job.ownerId !== ownerId) return null;

    if (payload.syncedChannelIds && payload.syncedChannelIds.length > 0) {
      const ackSet = new Set(payload.syncedChannelIds);
      job.pendingChannels = job.pendingChannels.filter(
        (ch) => !ackSet.has(ch.youtube_channel_id)
      );
    }
    if (payload.syncedHistoryIds && payload.syncedHistoryIds.length > 0) {
      const ackHist = new Set(payload.syncedHistoryIds);
      job.pendingHistory = job.pendingHistory.filter((h) => !ackHist.has(h.id));
    }
    if (typeof payload.syncedQuotaDelta === 'number' && payload.syncedQuotaDelta > 0) {
      job.pendingQuotaDelta = Math.max(0, job.pendingQuotaDelta - payload.syncedQuotaDelta);
    }

    // Prune very old finished jobs once fully synced (keep latest 25 per owner)
    const ownerJobs = Object.values(this.state.jobs)
      .filter((j) => j.ownerId === ownerId)
      .sort((a, b) => (b.updatedAt > a.updatedAt ? 1 : -1));
    for (const oldJob of ownerJobs.slice(25)) {
      if (
        oldJob.jobId !== jobId &&
        !this.activeControllers.has(oldJob.jobId) &&
        oldJob.pendingChannels.length === 0 &&
        oldJob.pendingHistory.length === 0 &&
        oldJob.pendingQuotaDelta === 0 &&
        (oldJob.status === 'completed' || oldJob.status === 'stopped' || oldJob.status === 'failed')
      ) {
        delete this.state.jobs[oldJob.jobId];
      }
    }

    this.persistState();
    return this.toPublicJob(job);
  }

  public async waitForJobIdle(jobId: string): Promise<void> {
    const promise = this.activePromises.get(jobId);
    if (promise) {
      await promise;
    }
  }

  public stopAll(): void {
    this.shuttingDown = true;
    for (const controller of this.activeControllers.values()) {
      controller.abort();
    }
    this.activeControllers.clear();
  }

  private launchLoop(jobId: string): void {
    if (this.shuttingDown) return;
    if (this.activeControllers.has(jobId)) return;

    const controller = new AbortController();
    this.activeControllers.set(jobId, controller);

    const runPromise = this.runJobLoop(jobId, controller.signal).finally(() => {
      this.activeControllers.delete(jobId);
      this.activePromises.delete(jobId);
    });
    this.activePromises.set(jobId, runPromise);
  }

  private async runJobLoop(jobId: string, signal: AbortSignal): Promise<void> {
    const job = this.state.jobs[jobId];
    if (!job) return;

    const apiKey = this.getApiKey();
    if (!apiKey) {
      job.status = 'failed';
      job.errorMessage =
        'YouTube Data API v3 key is not configured on the backend server. Configure YOUTUBE_API_KEY in Settings > Secrets.';
      job.updatedAt = new Date().toISOString();
      this.persistState();
      return;
    }

    const client = this.createYoutubeClient(apiKey);
    const knownSet = new Set(job.knownYoutubeIds);
    const executedSet = new Set(job.executedKeys);

    logger.info('Background discovery worker started', {
      jobId: job.jobId,
      campaignId: job.campaignId,
      campaignName: job.campaignName,
      niche: job.campaignConfig.niche,
      country: job.campaignConfig.country,
      plannedQueries: job.queryQueue.length,
      requestedLeads: job.campaignConfig.requested_lead_count,
    });

    while (!signal.aborted && !this.shuttingDown) {
      if (job.status !== 'running') break;

      if (job.channelsDiscovered >= job.campaignConfig.requested_lead_count) {
        job.status = 'completed';
        job.completedAt = new Date().toISOString();
        job.updatedAt = job.completedAt;
        this.persistState();
        break;
      }

      if (job.currentQueryIndex >= job.queryQueue.length) {
        job.status = 'completed';
        job.completedAt = new Date().toISOString();
        job.updatedAt = job.completedAt;
        this.persistState();
        break;
      }

      const remainingQuota = Math.max(
        0,
        job.dailyQuotaLimit - (job.quotaUsedTodayBase + job.quotaUsed)
      );
      if (remainingQuota < 101) {
        job.status = 'quota_exhausted';
        job.errorMessage = `Daily YouTube API quota limit reached (${job.quotaUsedTodayBase + job.quotaUsed}/${job.dailyQuotaLimit} units used today). Progress saved for automatic resume.`;
        job.updatedAt = new Date().toISOString();
        this.persistState();
        break;
      }

      const remainingLeadsNeeded = Math.max(
        0,
        job.campaignConfig.requested_lead_count - job.channelsDiscovered
      );
      // Run 2 fresh queries in parallel when starting cleanly at page 1 with ample quota & >15 leads still needed
      const canParallelPair =
        job.currentPageNumber === 1 &&
        !job.nextPageToken &&
        job.currentQueryIndex + 1 < job.queryQueue.length &&
        remainingQuota >= 250 &&
        remainingLeadsNeeded > 15;

      const laneCount = canParallelPair ? 2 : 1;
      const laneStates = Array.from({ length: laneCount }, (_, offset) => {
        const qIndex = job.currentQueryIndex + offset;
        return {
          qIndex,
          planned: job.queryQueue[qIndex],
          pageNumber: offset === 0 ? job.currentPageNumber : 1,
          pageToken: offset === 0 ? job.nextPageToken : null,
          done: false,
        };
      });

      const buildDedupKey = (
        planned: PlannedQueryItem,
        pageNumber: number,
        pageToken: string | null
      ) =>
        `${planned.searchType}|${planned.order ?? 'relevance'}|${planned.videoDuration ?? 'any'}|${planned.query.toLowerCase()}|p${pageNumber}|${pageToken ?? 'first'}`;

      const applyStepResult = (
        lane: (typeof laneStates)[number],
        step: Awaited<ReturnType<typeof executeDiscoveryStep>>
      ) => {
        const dedupKey = buildDedupKey(lane.planned, lane.pageNumber, lane.pageToken);
        if (!step.quota_exceeded && !step.error_message) {
          executedSet.add(dedupKey);
          job.executedKeys = Array.from(executedSet);
        }

        job.quotaUsed += step.quota_cost;
        job.pendingQuotaDelta += step.quota_cost;

        job.pendingHistory.push({
          id: `${job.jobId}_q${lane.qIndex}_p${lane.pageNumber}_${crypto.randomBytes(3).toString('hex')}`,
          campaignId: job.campaignId,
          jobId: job.jobId,
          searchQuery: lane.planned.query,
          searchType: lane.planned.searchType,
          pageNumber: lane.pageNumber,
          resultsFound: step.raw_results_count,
          quotaCost: step.quota_cost,
          executionStatus: step.quota_exceeded
            ? 'quota_exceeded'
            : step.error_message
              ? 'error'
              : step.raw_results_count === 0
                ? 'empty'
                : 'success',
          errorMessage: step.error_message,
          createdAt: new Date().toISOString(),
        });

        if (step.pipeline_counters) {
          job.pipelineCounters.raw_search_results += step.pipeline_counters.raw_search_results;
          job.pipelineCounters.extracted_channel_ids += step.pipeline_counters.extracted_channel_ids;
          job.pipelineCounters.unique_channel_ids += step.pipeline_counters.unique_channel_ids;
          job.pipelineCounters.enriched_channels += step.pipeline_counters.enriched_channels;
          job.pipelineCounters.passed_subscriber_filter +=
            step.pipeline_counters.passed_subscriber_filter;
          job.pipelineCounters.passed_geography_filter +=
            step.pipeline_counters.passed_geography_filter;
          job.pipelineCounters.passed_activity_filter +=
            step.pipeline_counters.passed_activity_filter;
          job.pipelineCounters.passed_niche_filter += step.pipeline_counters.passed_niche_filter;
        }

        if (step.rejection_reasons) {
          for (const [reason, count] of Object.entries(step.rejection_reasons)) {
            job.rejectionReasons[reason] = (job.rejectionReasons[reason] ?? 0) + count;
          }
        }
        if (step.rejection_samples && step.rejection_samples.length > 0) {
          for (const sample of step.rejection_samples) {
            if (job.rejectionSamples.length < 20) {
              job.rejectionSamples.push(sample);
            }
          }
        }

        let savedThisStep = 0;
        for (const ch of step.channels) {
          if (job.channelsDiscovered >= job.campaignConfig.requested_lead_count) break;
          if (knownSet.has(ch.youtube_channel_id)) {
            job.duplicatesSkipped += 1;
            continue;
          }
          knownSet.add(ch.youtube_channel_id);
          job.knownYoutubeIds.push(ch.youtube_channel_id);
          job.pendingChannels.push(ch);
          job.channelsDiscovered += 1;
          savedThisStep += 1;
        }
        job.pipelineCounters.leads_saved += savedThisStep;

        job.pagesProcessed += 1;
        job.duplicatesSkipped += step.duplicates_skipped;
        job.filteredOutCount += step.filtered_out_count;

        if (step.quota_exceeded) {
          return { quotaExceeded: true, errorMessage: step.error_message };
        }
        if (step.next_page_token && lane.pageNumber < job.maxPagesPerQuery) {
          lane.pageToken = step.next_page_token;
          lane.pageNumber += 1;
        } else {
          lane.done = true;
        }
        return { quotaExceeded: false, errorMessage: null as string | null };
      };

      if (laneCount === 1) {
        const lane = laneStates[0];
        const dedupKey = buildDedupKey(lane.planned, lane.pageNumber, lane.pageToken);
        if (executedSet.has(dedupKey)) {
          job.currentQueryIndex += 1;
          job.completedQueries = Math.min(job.queryQueue.length, job.currentQueryIndex);
          job.currentPageNumber = 1;
          job.nextPageToken = null;
          job.currentQuery = job.queryQueue[job.currentQueryIndex]?.query ?? null;
          job.updatedAt = new Date().toISOString();
          this.persistState();
          continue;
        }

        job.currentQuery = lane.planned.query;
        try {
          const step = await executeDiscoveryStep(
            {
              query: lane.planned.query,
              search_type: lane.planned.searchType,
              page_token: lane.pageToken,
              order: lane.planned.order,
              video_duration: lane.planned.videoDuration,
              campaign: {
                niche: job.campaignConfig.niche,
                hashtags: job.campaignConfig.hashtags,
                keywords: job.campaignConfig.keywords,
                country: job.campaignConfig.country,
                cities: job.campaignConfig.cities,
                no_geo_restriction: job.campaignConfig.no_geo_restriction,
                strict_country_match: job.campaignConfig.strict_country_match,
                minimum_subscribers: job.campaignConfig.minimum_subscribers,
                maximum_subscribers: job.campaignConfig.maximum_subscribers,
                include_hidden_subscribers: job.campaignConfig.include_hidden_subscribers,
                upload_activity_preference: job.campaignConfig.upload_activity_preference,
                min_public_videos: job.campaignConfig.min_public_videos,
                require_niche_match: job.campaignConfig.require_niche_match,
                exclude_previously_discovered: job.campaignConfig.exclude_previously_discovered,
                exclude_previously_contacted: job.campaignConfig.exclude_previously_contacted,
              },
              skip_youtube_channel_ids: job.campaignConfig.exclude_previously_discovered
                ? Array.from(knownSet).slice(-4500)
                : [],
              contacted_youtube_channel_ids: job.contactedYoutubeIds.slice(-4500),
              browser_research_enabled: job.browserResearchEnabled,
              qualified_score_threshold: job.qualifiedScoreThreshold,
              remaining_quota_units: remainingQuota,
            },
            {
              client,
              publicPageResearch: this.publicPageResearch,
            }
          );

          const outcome = applyStepResult(lane, step);
          if (outcome.quotaExceeded) {
            job.status = 'quota_exhausted';
            job.errorMessage =
              outcome.errorMessage ??
              'YouTube Data API v3 daily quota exceeded. Progress saved for automatic resume.';
            job.updatedAt = new Date().toISOString();
            this.persistState();
            break;
          }

          if (!lane.done && job.channelsDiscovered < job.campaignConfig.requested_lead_count) {
            job.nextPageToken = lane.pageToken;
            job.currentPageNumber = lane.pageNumber;
          } else {
            job.currentQueryIndex += 1;
            job.completedQueries = Math.min(job.queryQueue.length, job.currentQueryIndex);
            job.currentPageNumber = 1;
            job.nextPageToken = null;
            job.currentQuery = job.queryQueue[job.currentQueryIndex]?.query ?? null;
          }

          job.updatedAt = new Date().toISOString();
          this.persistState();

          if (this.stepDelayMs > 0 && !signal.aborted) {
            await this.sleepFn(this.stepDelayMs);
          }
        } catch (err) {
          const message = err instanceof Error ? err.message : 'Discovery step failed.';
          const isQuota =
            (err instanceof YouTubeApiError && err.isQuotaExceeded) ||
            message.toLowerCase().includes('quotaexceeded');

          job.pendingHistory.push({
            id: `${job.jobId}_err_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`,
            campaignId: job.campaignId,
            jobId: job.jobId,
            searchQuery: lane.planned.query,
            searchType: lane.planned.searchType,
            pageNumber: lane.pageNumber,
            resultsFound: 0,
            quotaCost: 0,
            executionStatus: isQuota ? 'quota_exceeded' : 'error',
            errorMessage: message,
            createdAt: new Date().toISOString(),
          });

          job.status = isQuota ? 'quota_exhausted' : 'failed';
          job.errorMessage = message;
          job.updatedAt = new Date().toISOString();
          this.persistState();

          logger.error('Background discovery worker encountered error', {
            jobId: job.jobId,
            status: job.status,
            error: message,
          });
          break;
        }
      } else {
        // 2-lane parallel pair execution across two distinct queries
        job.currentQuery = `${laneStates[0].planned.query} (+1 parallel)`;
        const pairStartIndex = job.currentQueryIndex;
        let hitQuotaOrStop = false;
        let fatalError: string | null = null;
        let isQuotaFatal = false;

        while (
          !signal.aborted &&
          !this.shuttingDown &&
          job.status === 'running' &&
          job.channelsDiscovered < job.campaignConfig.requested_lead_count
        ) {
          const activeLanes = laneStates.filter((l) => !l.done);
          if (activeLanes.length === 0) break;

          const currentRemQuota = Math.max(
            0,
            job.dailyQuotaLimit - (job.quotaUsedTodayBase + job.quotaUsed)
          );
          if (currentRemQuota < activeLanes.length * 101) {
            hitQuotaOrStop = true;
            job.status = 'quota_exhausted';
            job.errorMessage = `Daily YouTube API quota limit reached (${job.quotaUsedTodayBase + job.quotaUsed}/${job.dailyQuotaLimit} units used today). Progress saved for automatic resume.`;
            break;
          }

          // Skip any lane page already completed in executedKeys (safe on Resume)
          let skippedAny = false;
          for (const lane of activeLanes) {
            const dk = buildDedupKey(lane.planned, lane.pageNumber, lane.pageToken);
            if (executedSet.has(dk)) {
              lane.done = true;
              skippedAny = true;
            }
          }
          if (skippedAny) continue;

          const perLaneQuotaBudget = Math.floor(currentRemQuota / activeLanes.length);
          const skipIdsSnapshot = job.campaignConfig.exclude_previously_discovered
            ? Array.from(knownSet).slice(-4500)
            : [];
          const contactedSnapshot = job.contactedYoutubeIds.slice(-4500);

          const results = await Promise.allSettled(
            activeLanes.map((lane) =>
              executeDiscoveryStep(
                {
                  query: lane.planned.query,
                  search_type: lane.planned.searchType,
                  page_token: lane.pageToken,
                  order: lane.planned.order,
                  video_duration: lane.planned.videoDuration,
                  campaign: {
                    niche: job.campaignConfig.niche,
                    hashtags: job.campaignConfig.hashtags,
                    keywords: job.campaignConfig.keywords,
                    country: job.campaignConfig.country,
                    cities: job.campaignConfig.cities,
                    no_geo_restriction: job.campaignConfig.no_geo_restriction,
                    strict_country_match: job.campaignConfig.strict_country_match,
                    minimum_subscribers: job.campaignConfig.minimum_subscribers,
                    maximum_subscribers: job.campaignConfig.maximum_subscribers,
                    include_hidden_subscribers: job.campaignConfig.include_hidden_subscribers,
                    upload_activity_preference: job.campaignConfig.upload_activity_preference,
                    min_public_videos: job.campaignConfig.min_public_videos,
                    require_niche_match: job.campaignConfig.require_niche_match,
                    exclude_previously_discovered: job.campaignConfig.exclude_previously_discovered,
                    exclude_previously_contacted: job.campaignConfig.exclude_previously_contacted,
                  },
                  skip_youtube_channel_ids: skipIdsSnapshot,
                  contacted_youtube_channel_ids: contactedSnapshot,
                  browser_research_enabled: job.browserResearchEnabled,
                  qualified_score_threshold: job.qualifiedScoreThreshold,
                  remaining_quota_units: perLaneQuotaBudget,
                },
                {
                  client,
                  publicPageResearch: this.publicPageResearch,
                }
              )
            )
          );

          for (let idx = 0; idx < activeLanes.length; idx += 1) {
            const lane = activeLanes[idx];
            const settled = results[idx];
            if (settled.status === 'fulfilled') {
              const outcome = applyStepResult(lane, settled.value);
              if (outcome.quotaExceeded) {
                hitQuotaOrStop = true;
                job.status = 'quota_exhausted';
                job.errorMessage =
                  outcome.errorMessage ??
                  'YouTube Data API v3 daily quota exceeded. Progress saved for automatic resume.';
              }
            } else {
              const message =
                settled.reason instanceof Error
                  ? settled.reason.message
                  : 'Discovery step failed.';
              const isQuota =
                (settled.reason instanceof YouTubeApiError && settled.reason.isQuotaExceeded) ||
                message.toLowerCase().includes('quotaexceeded');
              job.pendingHistory.push({
                id: `${job.jobId}_err_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`,
                campaignId: job.campaignId,
                jobId: job.jobId,
                searchQuery: lane.planned.query,
                searchType: lane.planned.searchType,
                pageNumber: lane.pageNumber,
                resultsFound: 0,
                quotaCost: 0,
                executionStatus: isQuota ? 'quota_exceeded' : 'error',
                errorMessage: message,
                createdAt: new Date().toISOString(),
              });
              fatalError = message;
              if (isQuota) isQuotaFatal = true;
            }
          }

          if (fatalError) {
            job.status = isQuotaFatal ? 'quota_exhausted' : 'failed';
            job.errorMessage = fatalError;
            job.currentQueryIndex = pairStartIndex;
            job.currentPageNumber = 1;
            job.nextPageToken = null;
            job.updatedAt = new Date().toISOString();
            this.persistState();
            break;
          }

          if (hitQuotaOrStop) {
            job.currentQueryIndex = pairStartIndex;
            job.currentPageNumber = 1;
            job.nextPageToken = null;
            job.updatedAt = new Date().toISOString();
            this.persistState();
            break;
          }

          job.updatedAt = new Date().toISOString();
          this.persistState();

          if (this.stepDelayMs > 0 && !signal.aborted) {
            await this.sleepFn(this.stepDelayMs);
          }
        }

        if (fatalError || hitQuotaOrStop || signal.aborted || this.shuttingDown || job.status !== 'running') {
          break;
        }

        if (laneStates.every((l) => l.done) || job.channelsDiscovered >= job.campaignConfig.requested_lead_count) {
          job.currentQueryIndex = Math.min(job.queryQueue.length, pairStartIndex + laneCount);
          job.completedQueries = Math.min(job.queryQueue.length, job.currentQueryIndex);
          job.currentPageNumber = 1;
          job.nextPageToken = null;
          job.currentQuery = job.queryQueue[job.currentQueryIndex]?.query ?? null;
          job.updatedAt = new Date().toISOString();
          this.persistState();
        }
      }
    }

    logger.info('Background discovery worker loop ended', {
      jobId: job.jobId,
      status: job.status,
      channelsDiscovered: job.channelsDiscovered,
      pagesProcessed: job.pagesProcessed,
      quotaUsed: job.quotaUsed,
      counters: job.pipelineCounters,
    });
  }
}
