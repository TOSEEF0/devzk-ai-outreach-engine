import { logger } from '../config/logger.ts';
import type { QuotaEstimate, YoutubeDiagnosticCategory } from '../../shared/types.ts';

/**
 * Official YouTube Data API v3 quota unit costs (per Google Developers documentation):
 * - search.list: 100 units
 * - channels.list: 1 unit (supports up to 50 channel IDs per request)
 * - playlistItems.list: 1 unit
 * - videos.list: 1 unit (supports up to 50 video IDs per request)
 * - i18nRegions.list: 1 unit
 * Default free project allocation: 10,000 units per day (Pacific Time reset).
 */
export const YOUTUBE_QUOTA_COSTS = {
  SEARCH_LIST: 100,
  CHANNELS_LIST: 1,
  PLAYLIST_ITEMS_LIST: 1,
  VIDEOS_LIST: 1,
  I18N_REGIONS_LIST: 1,
} as const;

export interface YouTubeSearchResultItem {
  kind: string;
  videoId?: string;
  channelId: string;
  title: string;
  description: string;
  publishedAt?: string;
  channelTitle?: string;
}

export interface YouTubeSearchResponse {
  items: YouTubeSearchResultItem[];
  rawItemCount: number;
  nextPageToken: string | null;
  totalResults: number;
  quotaCost: number;
}

export interface YouTubeChannelDetail {
  id: string;
  title: string;
  description: string;
  customUrl: string | null;
  publishedAt: string | null;
  country: string | null;
  subscriberCount: number | null;
  hiddenSubscriberCount: boolean;
  videoCount: number;
  viewCount: number;
  uploadsPlaylistId: string | null;
  topicCategories: string[];
}

export interface YouTubeRecentVideoDetail {
  id: string;
  title: string;
  description?: string;
  publishedAt: string | null;
  durationIso: string | null;
  viewCount: number;
}

export class YouTubeApiError extends Error {
  public readonly status: number;
  public readonly googleStatus: string | null;
  public readonly reason: string;
  public readonly errorInfoReason: string | null;
  public readonly domain: string | null;
  public readonly service: string | null;
  public readonly consumerProject: string | null;
  public readonly rawGoogleMessage: string;
  public readonly diagnosticCategory: YoutubeDiagnosticCategory;
  public readonly correctiveAction: string;
  public readonly isQuotaExceeded: boolean;
  public readonly isRetryable: boolean;

  constructor(
    message: string,
    opts: {
      status: number;
      googleStatus?: string | null;
      reason: string;
      errorInfoReason?: string | null;
      domain?: string | null;
      service?: string | null;
      consumerProject?: string | null;
      rawGoogleMessage?: string;
      diagnosticCategory?: YoutubeDiagnosticCategory;
      correctiveAction?: string;
      isQuotaExceeded?: boolean;
      isRetryable?: boolean;
    }
  ) {
    super(message);
    this.name = 'YouTubeApiError';
    this.status = opts.status;
    this.googleStatus = opts.googleStatus ?? null;
    this.reason = opts.reason;
    this.errorInfoReason = opts.errorInfoReason ?? null;
    this.domain = opts.domain ?? null;
    this.service = opts.service ?? null;
    this.consumerProject = opts.consumerProject ?? null;
    this.rawGoogleMessage = opts.rawGoogleMessage ?? message;
    this.diagnosticCategory = opts.diagnosticCategory ?? 'project_permission';
    this.correctiveAction =
      opts.correctiveAction ??
      'Verify that YouTube Data API v3 is enabled in your Google Cloud project and that YOUTUBE_API_KEY has valid server-side permissions.';
    this.isQuotaExceeded = Boolean(opts.isQuotaExceeded);
    this.isRetryable = Boolean(opts.isRetryable);
  }
}

export interface YouTubeClientOptions {
  apiKey: string;
  fetchFn?: typeof fetch;
  sleepFn?: (ms: number) => Promise<void>;
  timeoutMs?: number;
  maxRetries?: number;
  baseBackoffMs?: number;
}

const YOUTUBE_API_BASE = 'https://www.googleapis.com/youtube/v3';

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Parses an HTTP Retry-After header (either delta-seconds or HTTP-date) into milliseconds,
 * capped safely at 30 seconds so background workers never stall indefinitely.
 */
export function parseRetryAfterMs(headerValue: string | null, nowMs = Date.now()): number | null {
  if (!headerValue) return null;
  const trimmed = headerValue.trim();
  if (!trimmed) return null;
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number.parseInt(trimmed, 10);
    if (!Number.isNaN(seconds) && seconds >= 0) {
      return Math.min(30_000, seconds * 1000);
    }
  }
  const dateMs = Date.parse(trimmed);
  if (!Number.isNaN(dateMs)) {
    return Math.min(30_000, Math.max(0, dateMs - nowMs));
  }
  return null;
}

/**
 * Computes exponential backoff with ±25% jitter, honoring Retry-After if present and larger.
 */
export function computeRetryDelayMs(params: {
  attempt: number;
  baseBackoffMs: number;
  retryAfterMs?: number | null;
  maxDelayMs?: number;
  randomFn?: () => number;
}): number {
  const maxDelay = params.maxDelayMs ?? 30_000;
  const rand = params.randomFn ?? Math.random;
  const exp = params.baseBackoffMs * Math.pow(2, Math.max(0, params.attempt - 1));
  const jitterFactor = 0.75 + rand() * 0.5; // 0.75x to 1.25x
  const jittered = Math.round(exp * jitterFactor);
  const candidate =
    params.retryAfterMs !== null && params.retryAfterMs !== undefined
      ? Math.max(jittered, params.retryAfterMs)
      : jittered;
  return Math.max(50, Math.min(maxDelay, candidate));
}

export function estimateCampaignQuota(params: {
  plannedQueries: number;
  maxPagesPerQuery: number;
  requestedLeadCount: number;
  dailyQuotaLimit: number;
  quotaUsedToday: number;
}): QuotaEstimate {
  const { plannedQueries, maxPagesPerQuery, requestedLeadCount, dailyQuotaLimit, quotaUsedToday } =
    params;

  // Estimate realistic search calls needed based on requested leads (assuming ~12–18 unique matching channels per search page)
  const maxPossibleSearchCalls = plannedQueries * maxPagesPerQuery;
  const estimatedSearchCalls = Math.min(
    maxPossibleSearchCalls,
    Math.max(plannedQueries, Math.ceil(requestedLeadCount / 10))
  );
  // 1 channels.list call covers up to 50 channel IDs
  const estimatedChannelBatchCalls = Math.max(1, Math.ceil(requestedLeadCount / 25));
  // 1 playlistItems.list per channel (~1u) + batched videos.list (~1u per 50 videos / page)
  const estimatedVideoCheckCalls = Math.min(requestedLeadCount + estimatedSearchCalls, 100);

  const estimatedTotalUnits =
    estimatedSearchCalls * YOUTUBE_QUOTA_COSTS.SEARCH_LIST +
    estimatedChannelBatchCalls * YOUTUBE_QUOTA_COSTS.CHANNELS_LIST +
    estimatedVideoCheckCalls * YOUTUBE_QUOTA_COSTS.PLAYLIST_ITEMS_LIST;

  const quotaRemainingToday = Math.max(0, dailyQuotaLimit - quotaUsedToday);

  let warning: string | null = null;
  if (estimatedTotalUnits > quotaRemainingToday) {
    warning = `Estimated worst-case quota (${estimatedTotalUnits.toLocaleString()} units) exceeds remaining daily quota (${quotaRemainingToday.toLocaleString()} units). Search requests cost 100 units each; the job will pause automatically if quota is exhausted.`;
  } else if (estimatedTotalUnits > dailyQuotaLimit * 0.6) {
    warning = `This campaign may consume up to ${estimatedTotalUnits.toLocaleString()} units (${Math.round(
      (estimatedTotalUnits / dailyQuotaLimit) * 100
    )}% of your daily ${dailyQuotaLimit.toLocaleString()} unit allowance).`;
  }

  return {
    planned_queries: plannedQueries,
    max_pages_per_query: maxPagesPerQuery,
    estimated_search_calls: estimatedSearchCalls,
    estimated_channel_batch_calls: estimatedChannelBatchCalls,
    estimated_video_check_calls: estimatedVideoCheckCalls,
    estimated_total_units: estimatedTotalUnits,
    daily_quota_limit: dailyQuotaLimit,
    quota_used_today: quotaUsedToday,
    quota_remaining_today: quotaRemainingToday,
    warning,
  };
}

export class YouTubeDataApiClient {
  private readonly apiKey: string;
  private readonly fetchFn: typeof fetch;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly baseBackoffMs: number;

  constructor(options: YouTubeClientOptions) {
    this.apiKey = options.apiKey;
    this.fetchFn = options.fetchFn ?? fetch;
    this.sleepFn = options.sleepFn ?? defaultSleep;
    this.timeoutMs = options.timeoutMs ?? 15000;
    this.maxRetries = options.maxRetries ?? 3;
    this.baseBackoffMs = options.baseBackoffMs ?? 500;
  }

  private async request<T>(endpoint: string, params: Record<string, string>): Promise<T> {
    const url = new URL(`${YOUTUBE_API_BASE}/${endpoint}`);
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== '') {
        url.searchParams.set(k, v);
      }
    }
    url.searchParams.set('key', this.apiKey);

    let attempt = 0;
    while (true) {
      attempt += 1;
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), this.timeoutMs);

      try {
        const response = await this.fetchFn(url.toString(), {
          method: 'GET',
          headers: { Accept: 'application/json' },
          signal: controller.signal,
        });
        clearTimeout(timeoutId);

        const bodyText = await response.text();
        let parsed: Record<string, unknown> = {};
        try {
          parsed = bodyText ? (JSON.parse(bodyText) as Record<string, unknown>) : {};
        } catch {
          parsed = {};
        }

        if (response.ok) {
          return parsed as T;
        }

        const apiError = (parsed.error as Record<string, unknown> | undefined) ?? {};
        const errorsList = Array.isArray(apiError.errors)
          ? (apiError.errors as Array<Record<string, unknown>>)
          : [];
        const detailsList = Array.isArray(apiError.details)
          ? (apiError.details as Array<Record<string, unknown>>)
          : [];
        const errorInfo = detailsList.find(
          (d) => typeof d['@type'] === 'string' && String(d['@type']).includes('ErrorInfo')
        );
        const errorInfoMetadata =
          errorInfo?.metadata && typeof errorInfo.metadata === 'object'
            ? (errorInfo.metadata as Record<string, unknown>)
            : null;
        const errorInfoReason =
          typeof errorInfo?.reason === 'string' && errorInfo.reason.trim()
            ? errorInfo.reason.trim()
            : null;
        const googleStatus =
          typeof apiError.status === 'string' && apiError.status.trim()
            ? apiError.status.trim()
            : null;
        const domain =
          typeof errorsList[0]?.domain === 'string' && errorsList[0].domain.trim()
            ? errorsList[0].domain.trim()
            : typeof errorInfo?.domain === 'string' && errorInfo.domain.trim()
              ? errorInfo.domain.trim()
              : null;
        const service =
          typeof errorInfoMetadata?.service === 'string' && errorInfoMetadata.service.trim()
            ? errorInfoMetadata.service.trim()
            : null;
        const consumerProject =
          typeof errorInfoMetadata?.consumer === 'string' && errorInfoMetadata.consumer.trim()
            ? errorInfoMetadata.consumer.trim()
            : null;
        const reason = String(errorsList[0]?.reason ?? errorInfoReason ?? googleStatus ?? 'httpError');
        const rawMessage = String(apiError.message ?? `YouTube API returned HTTP ${response.status}`);
        // Strip any accidental key echo from Google error messages
        const safeRawMessage = this.apiKey
          ? rawMessage.split(this.apiKey).join('[REDACTED]')
          : rawMessage;

        const isQuotaExceeded =
          reason === 'quotaExceeded' ||
          reason === 'dailyLimitExceeded' ||
          (reason === 'rateLimitExceeded' && response.status === 403 && /quota/i.test(safeRawMessage));

        let diagnosticMessage = safeRawMessage;
        let diagnosticCategory: YoutubeDiagnosticCategory = 'project_permission';
        let correctiveAction =
          'Open Google Cloud Console for the project owning YOUTUBE_API_KEY, enable YouTube Data API v3, set Application restrictions to None (no IP or HTTP Referrer restriction), and restrict APIs to YouTube Data API v3.';

        if (isQuotaExceeded) {
          diagnosticCategory = 'quota_exceeded';
          correctiveAction =
            'Your Google Cloud project daily YouTube Data API v3 quota is exhausted. Wait until quota resets at midnight Pacific Time or request a quota increase in Google Cloud Console.';
        } else if (errorInfoReason === 'SERVICE_DISABLED' || reason === 'accessNotConfigured') {
          diagnosticCategory = 'api_disabled';
          correctiveAction =
            'Open Google Cloud Console > APIs & Services > Library, select the project that owns YOUTUBE_API_KEY, and click Enable on "YouTube Data API v3".';
          diagnosticMessage = `${safeRawMessage} — YouTube Data API v3 is not enabled on the Google Cloud project that owns this key. Enable "YouTube Data API v3" in Google Cloud Console > APIs & Services > Library.`;
        } else if (errorInfoReason === 'API_KEY_SERVICE_BLOCKED') {
          diagnosticCategory = 'api_restriction';
          correctiveAction =
            'Open Google Cloud Console > APIs & Services > Credentials, edit this API key, and add "YouTube Data API v3" under API restrictions.';
          diagnosticMessage = `${safeRawMessage} — This API key's API restrictions do not allow YouTube Data API v3. In Google Cloud Console > Credentials, add "YouTube Data API v3" to the key's allowed APIs.`;
        } else if (
          errorInfoReason === 'API_KEY_IP_ADDRESS_BLOCKED' ||
          /requests from this ip|ip address restriction|not allowed to use this api key from ip/i.test(
            safeRawMessage
          )
        ) {
          diagnosticCategory = 'ip_restriction';
          correctiveAction =
            'Open Google Cloud Console > APIs & Services > Credentials, edit this API key, set Application restrictions to "None" (Cloud Run outbound IPs are dynamic), and restrict APIs to "YouTube Data API v3".';
          diagnosticMessage = `${safeRawMessage} — This API key has IP address restrictions that block requests from this server's outbound IP.`;
        } else if (
          errorInfoReason === 'API_KEY_HTTP_REFERRER_BLOCKED' ||
          reason === 'ipRefererBlocked' ||
          /referer|referrer/i.test(safeRawMessage)
        ) {
          diagnosticCategory = 'referrer_restriction';
          correctiveAction =
            'Open Google Cloud Console > APIs & Services > Credentials, edit this API key, and remove HTTP Referrer (website) restrictions by setting Application restrictions to "None" (backend server requests do not send a browser referrer).';
          diagnosticMessage = `${safeRawMessage} — This API key has HTTP Referrer (website) restrictions, which block backend server requests. Remove HTTP Referrer restrictions (use API restriction: YouTube Data API v3 instead).`;
        } else if (errorInfoReason === 'API_KEY_INVALID' || reason === 'keyInvalid') {
          diagnosticCategory = 'invalid_key';
          correctiveAction =
            'Create or copy a valid Google Cloud API key (starts with AIza...) and update YOUTUBE_API_KEY in Settings > Secrets.';
          diagnosticMessage = `${safeRawMessage} — The configured YOUTUBE_API_KEY was rejected as invalid by Google APIs.`;
        } else if (response.status === 403) {
          diagnosticCategory = 'project_permission';
          correctiveAction =
            'Verify in Google Cloud Console that (1) YouTube Data API v3 is enabled on the exact project owning YOUTUBE_API_KEY, (2) API restrictions include YouTube Data API v3, and (3) Application restrictions are set to None (no IP or HTTP Referrer restriction).';
          diagnosticMessage = `${safeRawMessage} (${errorInfoReason ?? reason}) — Verify that YouTube Data API v3 is enabled in the Google Cloud project that owns YOUTUBE_API_KEY, and that the key has no IP, HTTP Referrer, or API restriction blocking youtube.googleapis.com.`;
        }

        const isTransientRateLimit =
          !isQuotaExceeded &&
          response.status === 403 &&
          (reason === 'rateLimitExceeded' || reason === 'userRateLimitExceeded');

        const isRetryable =
          !isQuotaExceeded &&
          (response.status === 429 ||
            isTransientRateLimit ||
            response.status === 500 ||
            response.status === 502 ||
            response.status === 503 ||
            response.status === 504 ||
            reason === 'backendError');

        const retryAfterHeader =
          typeof response.headers?.get === 'function' ? response.headers.get('retry-after') : null;
        const retryAfterMs = parseRetryAfterMs(retryAfterHeader);

        const err = new YouTubeApiError(diagnosticMessage, {
          status: response.status,
          googleStatus,
          reason,
          errorInfoReason,
          domain,
          service,
          consumerProject,
          rawGoogleMessage: safeRawMessage,
          diagnosticCategory,
          correctiveAction,
          isQuotaExceeded,
          isRetryable,
        });

        if (isRetryable && attempt <= this.maxRetries) {
          const delayMs = computeRetryDelayMs({
            attempt,
            baseBackoffMs: this.baseBackoffMs,
            retryAfterMs,
          });
          logger.warn('Transient YouTube API error; retrying with jittered backoff', {
            endpoint,
            status: response.status,
            reason,
            attempt,
            retryAfterMs,
            delayMs,
          });
          await this.sleepFn(delayMs);
          continue;
        }

        throw err;
      } catch (err) {
        clearTimeout(timeoutId);
        if (err instanceof YouTubeApiError) {
          throw err;
        }
        const isAbort = err instanceof Error && err.name === 'AbortError';
        const message = isAbort
          ? `YouTube API request timed out after ${this.timeoutMs}ms`
          : err instanceof Error
            ? err.message
            : 'Network error calling YouTube Data API v3';

        if (attempt <= this.maxRetries) {
          const delayMs = computeRetryDelayMs({
            attempt,
            baseBackoffMs: this.baseBackoffMs,
          });
          logger.warn('YouTube API network error; retrying with jittered backoff', {
            endpoint,
            attempt,
            delayMs,
            error: message,
          });
          await this.sleepFn(delayMs);
          continue;
        }

        throw new YouTubeApiError(message, {
          status: isAbort ? 408 : 503,
          reason: isAbort ? 'timeout' : 'networkError',
          diagnosticCategory: 'network_error',
          correctiveAction:
            'Check server internet connectivity to www.googleapis.com and retry Test YouTube Connection.',
          isRetryable: true,
        });
      }
    }
  }

  /**
   * Lightweight 1-unit connectivity and credential test using i18nRegions.list.
   */
  public async testConnection(): Promise<{ ok: boolean; regionsCount: number; quotaCost: number }> {
    const data = await this.request<{ items?: unknown[] }>('i18nRegions', {
      part: 'snippet',
      hl: 'en_US',
    });
    return {
      ok: true,
      regionsCount: Array.isArray(data.items) ? data.items.length : 0,
      quotaCost: YOUTUBE_QUOTA_COSTS.I18N_REGIONS_LIST,
    };
  }

  /**
   * Executes a single paginated search.list request (100 quota units).
   */
  public async search(params: {
    query: string;
    type: 'video' | 'channel';
    pageToken?: string | null;
    regionCode?: string | null;
    publishedAfter?: string | null;
    maxResults?: number;
    order?: 'relevance' | 'date' | 'viewCount';
    videoDuration?: 'any' | 'medium' | 'long';
  }): Promise<YouTubeSearchResponse> {
    const queryParams: Record<string, string> = {
      part: 'snippet',
      q: params.query,
      type: params.type,
      maxResults: String(Math.max(1, Math.min(50, params.maxResults ?? 50))),
      order: params.order ?? 'relevance',
    };
    if (params.pageToken) {
      queryParams.pageToken = params.pageToken;
    }
    if (params.regionCode && /^[A-Z]{2}$/i.test(params.regionCode)) {
      queryParams.regionCode = params.regionCode.toUpperCase();
    }
    if (params.publishedAfter && params.type === 'video') {
      queryParams.publishedAfter = params.publishedAfter;
    }
    if (params.videoDuration && params.videoDuration !== 'any' && params.type === 'video') {
      queryParams.videoDuration = params.videoDuration;
    }

    const raw = await this.request<{
      nextPageToken?: string;
      pageInfo?: { totalResults?: number };
      items?: Array<{
        id?: { kind?: string; videoId?: string; channelId?: string };
        snippet?: {
          channelId?: string;
          title?: string;
          description?: string;
          publishedAt?: string;
          channelTitle?: string;
        };
      }>;
    }>('search', queryParams);

    const rawItems = Array.isArray(raw.items) ? raw.items : [];
    const items: YouTubeSearchResultItem[] = [];
    for (const item of rawItems) {
      // Video search items expose channelId on snippet.channelId; channel search items expose it on id.channelId (and snippet.channelId)
      const channelId =
        params.type === 'video'
          ? item.snippet?.channelId || item.id?.channelId
          : item.id?.channelId || item.snippet?.channelId;
      if (!channelId) continue;
      items.push({
        kind: item.id?.kind || (params.type === 'channel' ? 'youtube#channel' : 'youtube#video'),
        videoId: item.id?.videoId,
        channelId,
        title: item.snippet?.title ?? '',
        description: item.snippet?.description ?? '',
        publishedAt: item.snippet?.publishedAt,
        channelTitle: item.snippet?.channelTitle,
      });
    }

    return {
      items,
      rawItemCount: rawItems.length,
      nextPageToken: raw.nextPageToken ?? null,
      totalResults: Number(raw.pageInfo?.totalResults ?? items.length),
      quotaCost: YOUTUBE_QUOTA_COSTS.SEARCH_LIST,
    };
  }

  /**
   * Fetches full channel metadata & statistics in batches of up to 50 IDs (1 quota unit per batch).
   */
  public async getChannelsByIds(channelIds: string[]): Promise<{
    channels: YouTubeChannelDetail[];
    quotaCost: number;
  }> {
    const uniqueIds = Array.from(new Set(channelIds.filter(Boolean)));
    if (uniqueIds.length === 0) {
      return { channels: [], quotaCost: 0 };
    }

    const channels: YouTubeChannelDetail[] = [];
    let quotaCost = 0;

    for (let i = 0; i < uniqueIds.length; i += 50) {
      const batch = uniqueIds.slice(i, i + 50);
      const raw = await this.request<{
        items?: Array<{
          id?: string;
          snippet?: {
            title?: string;
            description?: string;
            customUrl?: string;
            publishedAt?: string;
            country?: string;
          };
          statistics?: {
            subscriberCount?: string;
            hiddenSubscriberCount?: boolean;
            videoCount?: string;
            viewCount?: string;
          };
          contentDetails?: {
            relatedPlaylists?: {
              uploads?: string;
            };
          };
          topicDetails?: {
            topicCategories?: string[];
          };
        }>;
      }>('channels', {
        part: 'snippet,statistics,contentDetails,topicDetails',
        id: batch.join(','),
        maxResults: '50',
      });
      quotaCost += YOUTUBE_QUOTA_COSTS.CHANNELS_LIST;

      for (const item of raw.items ?? []) {
        if (!item.id) continue;
        const hidden = Boolean(item.statistics?.hiddenSubscriberCount);
        const rawSub = item.statistics?.subscriberCount;
        const parsedSub =
          hidden || rawSub === undefined || rawSub === null
            ? null
            : Number.parseInt(rawSub, 10);

        channels.push({
          id: item.id,
          title: item.snippet?.title ?? 'Untitled Channel',
          description: item.snippet?.description ?? '',
          customUrl: item.snippet?.customUrl ?? null,
          publishedAt: item.snippet?.publishedAt ?? null,
          country: item.snippet?.country ? item.snippet.country.toUpperCase() : null,
          subscriberCount: parsedSub !== null && !Number.isNaN(parsedSub) ? parsedSub : null,
          hiddenSubscriberCount: hidden,
          videoCount: Number.parseInt(item.statistics?.videoCount ?? '0', 10) || 0,
          viewCount: Number.parseInt(item.statistics?.viewCount ?? '0', 10) || 0,
          uploadsPlaylistId: item.contentDetails?.relatedPlaylists?.uploads ?? null,
          topicCategories: item.topicDetails?.topicCategories ?? [],
        });
      }
    }

    return { channels, quotaCost };
  }

  /**
   * Fetches up to `maxVideos` recent video IDs from a channel's uploads playlist (1 quota unit).
   */
  public async getRecentPlaylistVideoIds(
    uploadsPlaylistId: string,
    maxVideos = 5
  ): Promise<{ videoIds: string[]; latestPublishedAt: string | null; quotaCost: number }> {
    const playlistRes = await this.request<{
      items?: Array<{
        contentDetails?: { videoId?: string; videoPublishedAt?: string };
        snippet?: { title?: string; publishedAt?: string };
      }>;
    }>('playlistItems', {
      part: 'snippet,contentDetails',
      playlistId: uploadsPlaylistId,
      maxResults: String(Math.max(1, Math.min(10, maxVideos))),
    });

    const items = playlistRes.items ?? [];
    const videoIds = items
      .map((item) => item.contentDetails?.videoId)
      .filter((id): id is string => Boolean(id));
    const dates = items
      .map((item) => item.contentDetails?.videoPublishedAt ?? item.snippet?.publishedAt ?? null)
      .filter((d): d is string => Boolean(d))
      .sort()
      .reverse();

    return {
      videoIds,
      latestPublishedAt: dates[0] ?? null,
      quotaCost: YOUTUBE_QUOTA_COSTS.PLAYLIST_ITEMS_LIST,
    };
  }

  /**
   * Batches video metadata & duration lookups in chunks of up to 50 IDs (1 quota unit per batch).
   */
  public async getVideoDetailsByIds(
    videoIds: string[]
  ): Promise<{ videosById: Map<string, YouTubeRecentVideoDetail>; quotaCost: number }> {
    const uniqueIds = Array.from(new Set(videoIds.filter(Boolean)));
    const videosById = new Map<string, YouTubeRecentVideoDetail>();
    if (uniqueIds.length === 0) {
      return { videosById, quotaCost: 0 };
    }

    let quotaCost = 0;
    for (let i = 0; i < uniqueIds.length; i += 50) {
      const batch = uniqueIds.slice(i, i + 50);
      const videosRes = await this.request<{
        items?: Array<{
          id?: string;
          snippet?: { title?: string; description?: string; publishedAt?: string };
          contentDetails?: { duration?: string };
          statistics?: { viewCount?: string };
        }>;
      }>('videos', {
        part: 'snippet,contentDetails,statistics',
        id: batch.join(','),
        maxResults: String(batch.length),
      });
      quotaCost += YOUTUBE_QUOTA_COSTS.VIDEOS_LIST;

      for (const v of videosRes.items ?? []) {
        if (!v.id) continue;
        const id = String(v.id);
        videosById.set(id, {
          id,
          title: v.snippet?.title ?? '',
          description: (v.snippet?.description ?? '').slice(0, 600),
          publishedAt: v.snippet?.publishedAt ?? null,
          durationIso: v.contentDetails?.duration ?? null,
          viewCount: Number.parseInt(v.statistics?.viewCount ?? '0', 10) || 0,
        });
      }
    }

    return { videosById, quotaCost };
  }

  /**
   * Retrieves recent uploads from a channel's uploads playlist and fetches video durations (2 quota units total).
   */
  public async getRecentUploads(
    uploadsPlaylistId: string,
    maxVideos = 5
  ): Promise<{ videos: YouTubeRecentVideoDetail[]; quotaCost: number }> {
    const pl = await this.getRecentPlaylistVideoIds(uploadsPlaylistId, maxVideos);
    if (pl.videoIds.length === 0) {
      return { videos: [], quotaCost: pl.quotaCost };
    }

    const details = await this.getVideoDetailsByIds(pl.videoIds);
    const videos: YouTubeRecentVideoDetail[] = pl.videoIds
      .map((id) => details.videosById.get(id))
      .filter((v): v is YouTubeRecentVideoDetail => Boolean(v));

    return { videos, quotaCost: pl.quotaCost + details.quotaCost };
  }
}
