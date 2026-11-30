import { logger } from '../config/logger.ts';
import { PublicPageResearchService } from '../integrations/publicPageResearch.ts';
import {
  YOUTUBE_QUOTA_COSTS,
  YouTubeApiError,
  YouTubeDataApiClient,
  type YouTubeChannelDetail,
  type YouTubeRecentVideoDetail,
} from '../integrations/youtubeApi.ts';
import type {
  DiscoverStepRequest,
  DiscoverStepResponse,
  DiscoveredChannelPayload,
  DiscoveryPipelineCounters,
  DiscoveryQuotaBreakdown,
  DiscoveryRejectionSample,
  UploadActivityPreference,
} from '../../shared/types.ts';
import { buildLocationEvidence, extractStatedBusinessLocation } from './locationEvidence.ts';
import {
  extractPublicWebsiteFromDescription,
  matchesSubscriberFilter,
  normalizeChannelUrl,
  parseIso8601DurationToSeconds,
} from './normalization.ts';
import { scoreChannelLead } from './scoring.ts';

export function createEmptyPipelineCounters(): DiscoveryPipelineCounters {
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

export function getPublishedAfterIso(
  pref: UploadActivityPreference,
  now = new Date()
): string | null {
  const daysMap: Record<UploadActivityPreference, number | null> = {
    any: null,
    last_30_days: 30,
    last_90_days: 90,
    last_180_days: 180,
    last_365_days: 365,
  };
  const days = daysMap[pref];
  if (!days) return null;
  return new Date(now.getTime() - days * 86400000).toISOString();
}

export function passesUploadActivityFilter(
  lastUploadDate: string | null,
  pref: UploadActivityPreference,
  now = new Date()
): boolean {
  if (pref === 'any') return true;
  if (!lastUploadDate) return false;
  const uploadedMs = Date.parse(lastUploadDate);
  if (Number.isNaN(uploadedMs)) return false;
  const cutoffIso = getPublishedAfterIso(pref, now);
  if (!cutoffIso) return true;
  return uploadedMs >= Date.parse(cutoffIso);
}

const COUNTRY_NAME_HINTS: Record<string, string[]> = {
  US: ['united states', 'usa', 'u.s.', 'u.s.a', 'america', 'california', 'texas', 'new york', 'florida', 'los angeles', 'chicago', 'austin', 'seattle', 'miami', 'boston'],
  GB: ['united kingdom', 'uk', 'u.k.', 'england', 'london', 'scotland', 'wales', 'britain', 'manchester'],
  CA: ['canada', 'toronto', 'vancouver', 'montreal', 'calgary', 'ottawa'],
  AU: ['australia', 'sydney', 'melbourne', 'brisbane', 'perth'],
  DE: ['germany', 'deutschland', 'berlin', 'munich', 'hamburg'],
  FR: ['france', 'paris', 'lyon', 'marseille'],
  NL: ['netherlands', 'holland', 'amsterdam', 'rotterdam'],
  AE: ['united arab emirates', 'uae', 'dubai', 'abu dhabi'],
  SG: ['singapore'],
  IN: ['india', 'mumbai', 'delhi', 'bangalore', 'bengaluru', 'hyderabad'],
  PK: ['pakistan', 'karachi', 'lahore', 'islamabad'],
  BR: ['brazil', 'brasil', 'sao paulo', 'rio de janeiro'],
  MX: ['mexico', 'ciudad de mexico', 'guadalajara', 'monterrey'],
  ES: ['spain', 'espana', 'madrid', 'barcelona'],
  IE: ['ireland', 'dublin', 'cork'],
  NZ: ['new zealand', 'auckland', 'wellington'],
};

/**
 * Evaluates channel geography cleanly while separating YouTube `regionCode` (viewer search hint)
 * from official `channel.country` metadata:
 * - If no_geo_restriction or no target country -> always passes.
 * - If channel explicitly reports a DIFFERENT country (e.g. GB when targeting US) -> rejected (`country_mismatch`).
 * - If channel reports target country -> passes (`channel_reported_country`).
 * - If channel country is unreported (null, very common on YouTube):
 *   - Passes unless `strictCountryMatch` is true and no stated business location hints at the target country.
 */
export function evaluateGeographyFilter(params: {
  reportedCountry: string | null;
  statedBusinessLocation: string | null;
  targetCountry: string | null;
  noGeoRestriction: boolean;
  strictCountryMatch: boolean;
}): { passed: boolean; reason?: string; code?: string } {
  if (params.noGeoRestriction || !params.targetCountry) {
    return { passed: true };
  }

  const target = params.targetCountry.trim().toUpperCase();
  const reported = params.reportedCountry ? params.reportedCountry.trim().toUpperCase() : null;

  if (reported) {
    if (reported === target) {
      return { passed: true };
    }
    return {
      passed: false,
      code: 'country_mismatch',
      reason: `Channel-reported country "${reported}" does not match target country "${target}".`,
    };
  }

  // Country is not set on the YouTube channel profile
  if (!params.strictCountryMatch) {
    return { passed: true };
  }

  const statedLower = (params.statedBusinessLocation ?? '').toLowerCase();
  const hints = COUNTRY_NAME_HINTS[target] ?? [];
  if (statedLower && hints.some((h) => statedLower.includes(h))) {
    return { passed: true };
  }

  return {
    passed: false,
    code: 'country_unreported_strict',
    reason: `Channel does not report country on YouTube and strict country verification is enabled for "${target}".`,
  };
}

async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  const limit = Math.max(1, Math.min(concurrency, items.length));
  let cursor = 0;

  async function runWorker(): Promise<void> {
    while (true) {
      const idx = cursor;
      cursor += 1;
      if (idx >= items.length) return;
      results[idx] = await worker(items[idx], idx);
    }
  }

  await Promise.all(Array.from({ length: limit }, () => runWorker()));
  return results;
}

/**
 * Executes a single paginated YouTube Data API v3 discovery step on the backend
 * with full 9-stage pipeline counters, explicit rejection tracking, bounded concurrency
 * for recent upload checks, and accurate quota accounting.
 */
export async function executeDiscoveryStep(
  req: DiscoverStepRequest,
  deps: {
    client: YouTubeDataApiClient;
    publicPageResearch?: PublicPageResearchService;
    uploadFetchConcurrency?: number;
    now?: Date;
  }
): Promise<DiscoverStepResponse> {
  const { client } = deps;
  const publicPageResearch = deps.publicPageResearch ?? new PublicPageResearchService();
  const uploadConcurrency = Math.max(1, Math.min(10, deps.uploadFetchConcurrency ?? 8));
  const now = deps.now ?? new Date();

  const counters = createEmptyPipelineCounters();
  const rejectionReasons: Record<string, number> = {};
  const rejectionSamples: DiscoveryRejectionSample[] = [];
  const quotaBreakdown: DiscoveryQuotaBreakdown = {
    search_units: 0,
    channels_units: 0,
    playlist_items_units: 0,
    videos_units: 0,
  };

  const recordRejection = (
    code: string,
    stage: DiscoveryRejectionSample['stage'],
    channelId: string,
    channelName: string,
    reason: string
  ) => {
    rejectionReasons[code] = (rejectionReasons[code] ?? 0) + 1;
    if (rejectionSamples.length < 15) {
      rejectionSamples.push({
        channel_id: channelId,
        channel_name: channelName,
        stage,
        reason,
      });
    }
  };

  const regionCodeUsed = req.campaign.no_geo_restriction ? null : req.campaign.country || null;

  if (req.remaining_quota_units < YOUTUBE_QUOTA_COSTS.SEARCH_LIST) {
    return {
      channels: [],
      next_page_token: req.page_token,
      raw_results_count: 0,
      duplicates_skipped: 0,
      filtered_out_count: 0,
      quota_cost: 0,
      quota_exceeded: true,
      error_message:
        'Daily YouTube API quota guard reached. Resume after your daily quota resets.',
      pipeline_counters: counters,
      rejection_reasons: rejectionReasons,
      rejection_samples: rejectionSamples,
      quota_breakdown: quotaBreakdown,
      youtube_region_code_used: regionCodeUsed,
    };
  }

  let searchRes;
  try {
    searchRes = await client.search({
      query: req.query,
      type: req.search_type,
      pageToken: req.page_token,
      regionCode: regionCodeUsed,
      publishedAfter: getPublishedAfterIso(req.campaign.upload_activity_preference, now),
      maxResults: 50,
      order: req.order,
      videoDuration: req.video_duration,
    });
  } catch (err) {
    if (err instanceof YouTubeApiError && err.isQuotaExceeded) {
      quotaBreakdown.search_units = YOUTUBE_QUOTA_COSTS.SEARCH_LIST;
      return {
        channels: [],
        next_page_token: req.page_token,
        raw_results_count: 0,
        duplicates_skipped: 0,
        filtered_out_count: 0,
        quota_cost: YOUTUBE_QUOTA_COSTS.SEARCH_LIST,
        quota_exceeded: true,
        error_message: `YouTube API quota exceeded: ${err.message}`,
        pipeline_counters: counters,
        rejection_reasons: rejectionReasons,
        rejection_samples: rejectionSamples,
        quota_breakdown: quotaBreakdown,
        youtube_region_code_used: regionCodeUsed,
      };
    }
    throw err;
  }

  quotaBreakdown.search_units += searchRes.quotaCost;
  let totalQuota = searchRes.quotaCost;

  // Stage 1–3 counters: raw results -> extracted channel IDs -> unique channel IDs
  counters.raw_search_results = searchRes.rawItemCount ?? searchRes.items.length;
  counters.extracted_channel_ids = searchRes.items.length;

  // Preserve observed video upload dates & titles from video search results as a reliable fallback
  // when a channel's uploads playlist is private/empty or unavailable.
  const searchObservedUploadByChannel = new Map<string, string>();
  const searchObservedTitlesByChannel = new Map<string, string[]>();
  for (const item of searchRes.items) {
    if (req.search_type === 'video' && item.publishedAt) {
      const prev = searchObservedUploadByChannel.get(item.channelId);
      if (!prev || Date.parse(item.publishedAt) > Date.parse(prev)) {
        searchObservedUploadByChannel.set(item.channelId, item.publishedAt);
      }
      if (item.title) {
        const list = searchObservedTitlesByChannel.get(item.channelId) ?? [];
        if (list.length < 3 && !list.includes(item.title)) {
          list.push(item.title);
          searchObservedTitlesByChannel.set(item.channelId, list);
        }
      }
    }
  }

  const skipSet = new Set(req.skip_youtube_channel_ids);
  const contactedSet = new Set(req.contacted_youtube_channel_ids);

  const uniqueCandidateIds = Array.from(new Set(searchRes.items.map((item) => item.channelId)));
  counters.unique_channel_ids = uniqueCandidateIds.length;

  const idsToFetch: string[] = [];
  let duplicatesSkipped = 0;
  let filteredOutCount = 0;

  for (const ytId of uniqueCandidateIds) {
    if (req.campaign.exclude_previously_contacted && contactedSet.has(ytId)) {
      filteredOutCount += 1;
      recordRejection('previously_contacted', 'dedup', ytId, ytId, 'Channel was previously contacted.');
      continue;
    }
    if (req.campaign.exclude_previously_discovered && skipSet.has(ytId)) {
      duplicatesSkipped += 1;
      recordRejection('previously_discovered', 'dedup', ytId, ytId, 'Channel was already discovered.');
      continue;
    }
    idsToFetch.push(ytId);
  }

  const discovered: DiscoveredChannelPayload[] = [];

  if (idsToFetch.length > 0) {
    const detailsRes = await client.getChannelsByIds(idsToFetch);
    totalQuota += detailsRes.quotaCost;
    quotaBreakdown.channels_units += detailsRes.quotaCost;
    counters.enriched_channels = detailsRes.channels.length;

    // Pass 1 (synchronous, zero extra quota): subscriber filter, min videos, geography filter
    const eligibleForUploadCheck: Array<{
      ch: YouTubeChannelDetail;
      subMatches: boolean;
      statedBusinessLocation: string | null;
    }> = [];

    for (const ch of detailsRes.channels) {
      const subEval = matchesSubscriberFilter({
        subscriberCount: ch.subscriberCount,
        hiddenSubscriberCount: ch.hiddenSubscriberCount,
        minimumSubscribers: req.campaign.minimum_subscribers,
        maximumSubscribers: req.campaign.maximum_subscribers,
        includeHiddenSubscribers: req.campaign.include_hidden_subscribers,
      });

      if (!subEval.matches) {
        filteredOutCount += 1;
        const code = ch.hiddenSubscriberCount
          ? 'hidden_subscribers_excluded'
          : ch.subscriberCount !== null && ch.subscriberCount < req.campaign.minimum_subscribers
            ? 'subscribers_below_min'
            : 'subscribers_above_max';
        recordRejection(code, 'subscribers', ch.id, ch.title, subEval.reason);
        continue;
      }

      counters.passed_subscriber_filter += 1;

      if (ch.videoCount < req.campaign.min_public_videos) {
        filteredOutCount += 1;
        recordRejection(
          'min_videos_not_met',
          'min_videos',
          ch.id,
          ch.title,
          `Channel has ${ch.videoCount} public video(s), below minimum ${req.campaign.min_public_videos}.`
        );
        continue;
      }

      const statedBusinessLocation = extractStatedBusinessLocation(ch.description);
      const geoEval = evaluateGeographyFilter({
        reportedCountry: ch.country,
        statedBusinessLocation,
        targetCountry: req.campaign.country,
        noGeoRestriction: req.campaign.no_geo_restriction,
        strictCountryMatch: Boolean(req.campaign.strict_country_match),
      });

      if (!geoEval.passed) {
        filteredOutCount += 1;
        recordRejection(
          geoEval.code ?? 'country_mismatch',
          'geography',
          ch.id,
          ch.title,
          geoEval.reason ?? 'Channel geography did not match target country.'
        );
        continue;
      }

      counters.passed_geography_filter += 1;
      eligibleForUploadCheck.push({
        ch,
        subMatches: subEval.matches,
        statedBusinessLocation,
      });
    }

    // Pass 2 (bounded high-concurrency + batched videos.list):
    // Fetch recent upload playlist IDs concurrently, then batch all video IDs into 1 unit per 50 videos.
    const availableForUploads = Math.max(0, req.remaining_quota_units - totalQuota);
    const canBatchVideos =
      typeof client.getRecentPlaylistVideoIds === 'function' &&
      typeof client.getVideoDetailsByIds === 'function';

    const uploadVideosByIndex: YouTubeRecentVideoDetail[][] = eligibleForUploadCheck.map(() => []);
    const playlistLatestPublishedByIndex: Array<string | null> = eligibleForUploadCheck.map(() => null);

    if (canBatchVideos) {
      // Reserve a couple units for batched videos.list calls
      const maxPlaylistChecks =
        availableForUploads <= 1 ? 0 : Math.max(1, availableForUploads - Math.ceil(availableForUploads / 12));

      const playlistResults = await mapWithConcurrency(
        eligibleForUploadCheck,
        uploadConcurrency,
        async (entry, idx) => {
          if (!entry.ch.uploadsPlaylistId || idx >= maxPlaylistChecks) {
            return { videoIds: [] as string[], latestPublishedAt: null as string | null, quotaCost: 0 };
          }
          try {
            return await client.getRecentPlaylistVideoIds(entry.ch.uploadsPlaylistId, 5);
          } catch (uploadErr) {
            logger.debug('Skipped recent upload playlist check for channel', {
              channelId: entry.ch.id,
              error: uploadErr instanceof Error ? uploadErr.message : String(uploadErr),
            });
            return { videoIds: [] as string[], latestPublishedAt: null as string | null, quotaCost: 0 };
          }
        }
      );

      const allVideoIds: string[] = [];
      for (let i = 0; i < playlistResults.length; i += 1) {
        const pl = playlistResults[i];
        totalQuota += pl.quotaCost;
        quotaBreakdown.playlist_items_units += pl.quotaCost;
        playlistLatestPublishedByIndex[i] = pl.latestPublishedAt;
        for (const vid of pl.videoIds) {
          allVideoIds.push(vid);
        }
      }

      const remainingAfterPlaylists = Math.max(0, req.remaining_quota_units - totalQuota);
      const maxBatchedVideos = remainingAfterPlaylists * 50;
      const idsToLookup = Array.from(new Set(allVideoIds)).slice(0, maxBatchedVideos);

      if (idsToLookup.length > 0) {
        try {
          const batchedVideos = await client.getVideoDetailsByIds(idsToLookup);
          totalQuota += batchedVideos.quotaCost;
          quotaBreakdown.videos_units += batchedVideos.quotaCost;

          for (let i = 0; i < playlistResults.length; i += 1) {
            uploadVideosByIndex[i] = playlistResults[i].videoIds
              .map((vid) => batchedVideos.videosById.get(vid))
              .filter((v): v is YouTubeRecentVideoDetail => Boolean(v));
          }
        } catch (batchErr) {
          logger.debug('Skipped batched video metadata lookup', {
            videoCount: idsToLookup.length,
            error: batchErr instanceof Error ? batchErr.message : String(batchErr),
          });
        }
      }
    } else {
      const maxUploadChecks = Math.floor(availableForUploads / 2);
      const legacyResults = await mapWithConcurrency(
        eligibleForUploadCheck,
        uploadConcurrency,
        async (entry, idx): Promise<{ videos: YouTubeRecentVideoDetail[]; quotaCost: number }> => {
          if (!entry.ch.uploadsPlaylistId || idx >= maxUploadChecks) {
            return { videos: [], quotaCost: 0 };
          }
          try {
            return await client.getRecentUploads(entry.ch.uploadsPlaylistId, 5);
          } catch (uploadErr) {
            logger.debug('Skipped recent upload inspection for channel', {
              channelId: entry.ch.id,
              error: uploadErr instanceof Error ? uploadErr.message : String(uploadErr),
            });
            return { videos: [], quotaCost: 0 };
          }
        }
      );

      for (let i = 0; i < legacyResults.length; i += 1) {
        const uploads = legacyResults[i];
        uploadVideosByIndex[i] = uploads.videos;
        totalQuota += uploads.quotaCost;
        if (uploads.quotaCost >= 2) {
          quotaBreakdown.playlist_items_units += YOUTUBE_QUOTA_COSTS.PLAYLIST_ITEMS_LIST;
          quotaBreakdown.videos_units += YOUTUBE_QUOTA_COSTS.VIDEOS_LIST;
        } else if (uploads.quotaCost === 1) {
          quotaBreakdown.playlist_items_units += YOUTUBE_QUOTA_COSTS.PLAYLIST_ITEMS_LIST;
        }
      }
    }

    // Pass 3a: Activity filter + concurrent public website location lookup
    const activeCandidates: Array<{
      ch: YouTubeChannelDetail;
      subMatches: boolean;
      lastUploadDate: string | null;
      recentVideoTitles: string[];
      recentLongFormVideos: number;
      avgRecentDurationSec: number | null;
      publicWebsiteUrl: string | null;
    }> = [];

    for (let i = 0; i < eligibleForUploadCheck.length; i += 1) {
      const { ch, subMatches } = eligibleForUploadCheck[i];
      const videos = uploadVideosByIndex[i] ?? [];

      const sortedDates = videos
        .map((v) => v.publishedAt)
        .filter((d): d is string => Boolean(d))
        .sort()
        .reverse();

      // Fallback chain: detailed video date -> playlist publishedAt -> video search observed date
      const lastUploadDate =
        sortedDates[0] ??
        playlistLatestPublishedByIndex[i] ??
        searchObservedUploadByChannel.get(ch.id) ??
        null;

      const recentVideoTitles =
        videos.length > 0
          ? videos.map((v) => v.title).filter(Boolean)
          : searchObservedTitlesByChannel.get(ch.id) ?? [];

      let recentLongFormVideos = 0;
      let avgRecentDurationSec: number | null = null;
      const durations = videos
        .map((v) => parseIso8601DurationToSeconds(v.durationIso))
        .filter((d): d is number => d !== null && d > 0);
      if (durations.length > 0) {
        recentLongFormVideos = durations.filter((sec) => sec >= 600).length;
        avgRecentDurationSec = Math.round(
          durations.reduce((acc, s) => acc + s, 0) / durations.length
        );
      }

      if (!passesUploadActivityFilter(lastUploadDate, req.campaign.upload_activity_preference, now)) {
        filteredOutCount += 1;
        recordRejection(
          lastUploadDate ? 'upload_activity_too_old' : 'upload_activity_unknown',
          'activity',
          ch.id,
          ch.title,
          lastUploadDate
            ? `Last public upload (${lastUploadDate.slice(0, 10)}) is outside "${req.campaign.upload_activity_preference}".`
            : `No recent upload timestamp available for activity filter "${req.campaign.upload_activity_preference}".`
        );
        continue;
      }

      counters.passed_activity_filter += 1;
      activeCandidates.push({
        ch,
        subMatches,
        lastUploadDate,
        recentVideoTitles,
        recentLongFormVideos,
        avgRecentDurationSec,
        publicWebsiteUrl: extractPublicWebsiteFromDescription(ch.description),
      });
    }

    const publicLocationByUrl = new Map<string, string | null>();
    if (req.browser_research_enabled) {
      const uniqueSiteUrls = Array.from(
        new Set(
          activeCandidates
            .map((c) => c.publicWebsiteUrl)
            .filter((u): u is string => Boolean(u))
        )
      );
      await mapWithConcurrency(uniqueSiteUrls, 6, async (siteUrl) => {
        const pageRes = await Promise.race([
          publicPageResearch.inspectPublicWebsite(siteUrl),
          new Promise<{ fetched: false; statedLocationSnippet: null }>((resolve) =>
            setTimeout(() => resolve({ fetched: false, statedLocationSnippet: null }), 3500)
          ),
        ]);
        publicLocationByUrl.set(
          siteUrl,
          pageRes.fetched && pageRes.statedLocationSnippet ? pageRes.statedLocationSnippet : null
        );
      });
    }

    // Pass 3b: Location evidence, niche scoring, and payload assembly
    for (const candidate of activeCandidates) {
      const {
        ch,
        subMatches,
        lastUploadDate,
        recentVideoTitles,
        recentLongFormVideos,
        avgRecentDurationSec,
        publicWebsiteUrl,
      } = candidate;
      const publicPageLocation = publicWebsiteUrl
        ? publicLocationByUrl.get(publicWebsiteUrl) ?? null
        : null;

      const location = buildLocationEvidence({
        reportedCountry: ch.country,
        channelDescription: ch.description,
        publicPageStatedLocation: publicPageLocation,
        searchContextCountry: req.campaign.country,
        searchContextCities: req.campaign.cities,
        noGeoRestriction: req.campaign.no_geo_restriction,
      });

      const score = scoreChannelLead({
        channelName: ch.title,
        description: ch.description,
        topicCategories: ch.topicCategories,
        recentVideoTitles,
        niche: req.campaign.niche,
        hashtags: req.campaign.hashtags,
        keywords: req.campaign.keywords,
        subscriberCount: ch.subscriberCount,
        hiddenSubscriberCount: ch.hiddenSubscriberCount,
        minimumSubscribers: req.campaign.minimum_subscribers,
        maximumSubscribers: req.campaign.maximum_subscribers,
        lastUploadDate,
        videoCount: ch.videoCount,
        recentLongFormVideos,
        avgRecentVideoDurationSec: avgRecentDurationSec,
        now,
      });

      if (
        req.campaign.require_niche_match &&
        score.niche_relevance.points === 0 &&
        score.keyword_hashtag_relevance.points === 0
      ) {
        filteredOutCount += 1;
        recordRejection(
          'niche_mismatch',
          'niche',
          ch.id,
          ch.title,
          score.niche_relevance.reason
        );
        continue;
      }

      counters.passed_niche_filter += 1;

      const researchStatus =
        score.total >= req.qualified_score_threshold ? 'qualified' : 'enriched';

      discovered.push({
        youtube_channel_id: ch.id,
        channel_name: ch.title.slice(0, 200),
        channel_url: normalizeChannelUrl(ch.id),
        custom_url: ch.customUrl ? ch.customUrl.slice(0, 120) : null,
        description: ch.description.slice(0, 10000),
        subscriber_count: ch.subscriberCount,
        hidden_subscriber_count: ch.hiddenSubscriberCount,
        video_count: ch.videoCount,
        view_count: ch.viewCount,
        reported_country: ch.country,
        location_evidence_type: location.evidenceType,
        location_evidence: location.detail,
        channel_created_at: ch.publishedAt,
        last_upload_date: lastUploadDate,
        recent_long_form_videos: recentLongFormVideos,
        avg_recent_video_duration_sec: avgRecentDurationSec,
        niche: req.campaign.niche.slice(0, 80),
        relevance_score: score.total,
        score_explanation: score,
        discovery_source: 'youtube_api_v3',
        research_status: researchStatus,
        public_website_url: publicWebsiteUrl ? publicWebsiteUrl.slice(0, 400) : null,
        matched_subscriber_filter: subMatches,
      });
    }
  }

  counters.leads_saved = discovered.length;

  logger.info('YouTube discovery step completed', {
    query: req.query,
    searchType: req.search_type,
    regionCodeUsed,
    quotaCost: totalQuota,
    quotaBreakdown,
    counters,
    rejectionReasons,
  });

  return {
    channels: discovered,
    next_page_token: searchRes.nextPageToken,
    raw_results_count: counters.raw_search_results,
    duplicates_skipped: duplicatesSkipped,
    filtered_out_count: filteredOutCount,
    quota_cost: totalQuota,
    quota_exceeded: false,
    error_message: null,
    pipeline_counters: counters,
    rejection_reasons: rejectionReasons,
    rejection_samples: rejectionSamples,
    quota_breakdown: quotaBreakdown,
    youtube_region_code_used: regionCodeUsed,
  };
}
