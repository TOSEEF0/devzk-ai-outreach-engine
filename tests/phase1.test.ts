import { describe, expect, it } from 'vitest';
import {
  YOUTUBE_QUOTA_COSTS,
  YouTubeApiError,
  YouTubeDataApiClient,
  estimateCampaignQuota,
} from '../server/integrations/youtubeApi.ts';
import { isSafePublicUrl } from '../server/integrations/publicPageResearch.ts';
import { executeDiscoveryStep } from '../server/services/discoveryStep.ts';
import { DiscoveryWorkerService } from '../server/services/discoveryWorkerService.ts';
import { generateLeadsCsv, generateLeadsExcelBuffer } from '../server/services/exportService.ts';
import { buildLocationEvidence } from '../server/services/locationEvidence.ts';
import {
  extractPublicWebsiteFromDescription,
  extractYoutubeChannelId,
  matchesSubscriberFilter,
  normalizeChannelUrl,
  parseIso8601DurationToSeconds,
} from '../server/services/normalization.ts';
import { buildExpandedQueryQueue } from '../server/services/queryExpander.ts';
import { scoreChannelLead } from '../server/services/scoring.ts';
import {
  buildCanonicalChannelDocId,
  mergeExistingChannelData,
} from '../src/firebase/firestoreService.ts';
import type { ChannelRecord, DiscoveredChannelPayload } from '../shared/types.ts';

function mockJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('DEVZK AI Outreach Engine — Phase 1 + Firebase Migration Suite', () => {
  // 1. YouTube API Client & Error / Retry Handling
  it('connects, fetches channels, and retries transient 503 errors with backoff', async () => {
    let attempts = 0;
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      attempts += 1;
      if (url.includes('/i18nRegions')) {
        if (attempts === 1) {
          return mockJsonResponse(
            { error: { message: 'Temporary backend error', errors: [{ reason: 'backendError' }] } },
            503
          );
        }
        return mockJsonResponse({ items: [{ id: 'US' }, { id: 'GB' }] });
      }
      if (url.includes('/channels')) {
        return mockJsonResponse({
          items: [
            {
              id: 'UC1234567890123456789012',
              snippet: {
                title: 'Founder Podcast Lab',
                description:
                  'Weekly business podcast interviews. Visit https://founderlab.example.com',
                customUrl: '@founderlab',
                country: 'US',
                publishedAt: '2021-01-10T00:00:00Z',
              },
              statistics: {
                subscriberCount: '24500',
                hiddenSubscriberCount: false,
                videoCount: '112',
                viewCount: '950000',
              },
              contentDetails: { relatedPlaylists: { uploads: 'UU1234567890123456789012' } },
              topicDetails: { topicCategories: ['https://en.wikipedia.org/wiki/Business'] },
            },
          ],
        });
      }
      return mockJsonResponse({}, 404);
    };

    const client = new YouTubeDataApiClient({
      apiKey: 'TEST_MOCK_KEY',
      fetchFn: mockFetch,
      sleepFn: async () => {},
      maxRetries: 2,
    });

    const conn = await client.testConnection();
    expect(conn.ok).toBe(true);
    expect(conn.regionsCount).toBe(2);
    expect(conn.quotaCost).toBe(YOUTUBE_QUOTA_COSTS.I18N_REGIONS_LIST);
    expect(attempts).toBe(2);

    const chRes = await client.getChannelsByIds(['UC1234567890123456789012']);
    expect(chRes.channels).toHaveLength(1);
    expect(chRes.channels[0].subscriberCount).toBe(24500);
    expect(chRes.quotaCost).toBe(YOUTUBE_QUOTA_COSTS.CHANNELS_LIST);
  });

  it('detects YouTube API quotaExceeded errors without retrying', async () => {
    let calls = 0;
    const mockFetch: typeof fetch = async () => {
      calls += 1;
      return mockJsonResponse(
        {
          error: {
            code: 403,
            message: 'The request cannot be completed because you have exceeded your quota.',
            errors: [{ reason: 'quotaExceeded' }],
          },
        },
        403
      );
    };

    const client = new YouTubeDataApiClient({
      apiKey: 'TEST_MOCK_KEY',
      fetchFn: mockFetch,
      sleepFn: async () => {},
      maxRetries: 3,
    });

    await expect(client.search({ query: 'business podcast', type: 'video' })).rejects.toThrow(
      YouTubeApiError
    );
    expect(calls).toBe(1);
  });

  // 2. Channel Normalization & Duration Parsing
  it('normalizes YouTube channel URLs, parses ISO durations, and extracts non-social websites', () => {
    expect(normalizeChannelUrl('UCabc1234567890123456789')).toBe(
      'https://www.youtube.com/channel/UCabc1234567890123456789'
    );
    expect(
      extractYoutubeChannelId('https://www.youtube.com/channel/UCabc1234567890123456789')
    ).toBe('UCabc1234567890123456789');
    expect(parseIso8601DurationToSeconds('PT1H15M30S')).toBe(4530);
    expect(parseIso8601DurationToSeconds('PT18M4S')).toBe(1084);
    expect(parseIso8601DurationToSeconds('PT45S')).toBe(45);

    const site = extractPublicWebsiteFromDescription(
      'Follow on https://instagram.com/show and visit https://mybusinesspodcast.com/episodes for notes.'
    );
    expect(site).toBe('https://mybusinesspodcast.com/episodes');
  });

  // 3. Subscriber Filtering
  it('enforces minimum, maximum, and hidden subscriber count filters accurately', () => {
    expect(
      matchesSubscriberFilter({
        subscriberCount: 15000,
        hiddenSubscriberCount: false,
        minimumSubscribers: 1000,
        maximumSubscribers: 100000,
        includeHiddenSubscribers: false,
      }).matches
    ).toBe(true);

    expect(
      matchesSubscriberFilter({
        subscriberCount: 500,
        hiddenSubscriberCount: false,
        minimumSubscribers: 1000,
        maximumSubscribers: 100000,
        includeHiddenSubscribers: false,
      }).matches
    ).toBe(false);

    expect(
      matchesSubscriberFilter({
        subscriberCount: null,
        hiddenSubscriberCount: true,
        minimumSubscribers: 1000,
        maximumSubscribers: 100000,
        includeHiddenSubscribers: false,
      }).matches
    ).toBe(false);

    expect(
      matchesSubscriberFilter({
        subscriberCount: null,
        hiddenSubscriberCount: true,
        minimumSubscribers: 1000,
        maximumSubscribers: 100000,
        includeHiddenSubscribers: true,
      }).matches
    ).toBe(true);
  });

  // 4. Location Evidence Classification
  it('distinguishes channel-reported country, stated business location, search context, and unknown', () => {
    const reported = buildLocationEvidence({
      reportedCountry: 'US',
      channelDescription: 'Weekly podcast episodes about SaaS.',
      searchContextCountry: 'US',
      searchContextCities: ['Austin'],
      noGeoRestriction: false,
    });
    expect(reported.evidenceType).toBe('channel_reported_country');
    expect(reported.detail.reported_country).toBe('US');

    const stated = buildLocationEvidence({
      reportedCountry: null,
      channelDescription: 'We are a podcast studio based in Toronto, Canada.',
      searchContextCountry: 'CA',
      searchContextCities: ['Toronto'],
      noGeoRestriction: false,
    });
    expect(stated.evidenceType).toBe('public_business_location');
    expect(stated.detail.stated_business_location).toContain('Toronto');

    const contextOnly = buildLocationEvidence({
      reportedCountry: null,
      channelDescription: 'In episode 42 we talk about real estate trends in Miami.',
      searchContextCountry: 'US',
      searchContextCities: ['Miami'],
      noGeoRestriction: false,
    });
    expect(contextOnly.evidenceType).toBe('search_location_context');
    expect(contextOnly.detail.stated_business_location).toBeNull();

    const unknown = buildLocationEvidence({
      reportedCountry: null,
      channelDescription: 'General tips and interviews.',
      searchContextCountry: null,
      searchContextCities: [],
      noGeoRestriction: true,
    });
    expect(unknown.evidenceType).toBe('unknown');
  });

  // 5. Relevance Scoring Engine
  it('produces explainable 100-point relevance scores from observed channel characteristics', () => {
    const now = new Date('2026-11-27T12:00:00Z');
    const score = scoreChannelLead({
      channelName: 'The Business Podcast Weekly',
      description: 'Entrepreneurship and marketing founder interviews every week.',
      topicCategories: ['https://en.wikipedia.org/wiki/Business'],
      recentVideoTitles: ['Startup Founder Interview #88'],
      niche: 'Business Podcast',
      hashtags: ['#businesspodcast', '#entrepreneurship', '#marketing'],
      keywords: ['founder interviews'],
      subscriberCount: 32000,
      hiddenSubscriberCount: false,
      minimumSubscribers: 1000,
      maximumSubscribers: 100000,
      lastUploadDate: '2026-11-22T12:00:00Z',
      videoCount: 95,
      recentLongFormVideos: 4,
      avgRecentVideoDurationSec: 2700,
      now,
    });

    expect(score.total).toBeGreaterThanOrEqual(85);
    expect(score.total).toBeLessThanOrEqual(100);
    expect(score.niche_relevance.points).toBe(30);
    expect(score.subscriber_match.points).toBe(15);
    expect(score.activity.points).toBe(15);
    expect(score.long_form_opportunity.points).toBe(20);
    expect(score.keyword_hashtag_relevance.matched_terms.length).toBeGreaterThanOrEqual(2);
  });

  // 6. Firestore Canonical Duplicate Protection & Non-Destructive Merge
  it('generates canonical Firestore channel doc IDs and merges missing fields without overwriting discovered_at', () => {
    const uid = 'user_abc123';
    const ytId = 'UCdupTestChannel00000001';
    expect(buildCanonicalChannelDocId(uid, ytId)).toBe('user_abc123_UCdupTestChannel00000001');

    const existing: ChannelRecord = {
      id: buildCanonicalChannelDocId(uid, ytId),
      ownerId: uid,
      youtube_channel_id: ytId,
      channel_name: 'Growth Podcast',
      channel_url: normalizeChannelUrl(ytId),
      custom_url: null,
      description: '',
      subscriber_count: 12000,
      hidden_subscriber_count: false,
      video_count: 40,
      view_count: 120000,
      reported_country: null,
      location_evidence_type: 'unknown',
      location_evidence: {
        type: 'unknown',
        reported_country: null,
        stated_business_location: null,
        search_context_country: null,
        search_context_cities: [],
        summary: 'Unknown',
      },
      channel_created_at: null,
      last_upload_date: null,
      recent_long_form_videos: 0,
      avg_recent_video_duration_sec: null,
      niche: 'Podcast',
      relevance_score: 55,
      score_explanation: null,
      discovery_source: 'youtube_api_v3',
      research_status: 'discovered',
      public_website_url: null,
      previously_contacted: false,
      matched_subscriber_filter: true,
      campaign_ids: ['camp_1'],
      discovered_at: '2026-10-01T00:00:00.000Z',
      last_updated_at: '2026-10-01T00:00:00.000Z',
    };

    const incoming: DiscoveredChannelPayload = {
      youtube_channel_id: ytId,
      channel_name: 'Growth Podcast',
      channel_url: normalizeChannelUrl(ytId),
      custom_url: '@growthpodcast',
      description: 'Weekly podcast on founder growth.',
      subscriber_count: 12500,
      hidden_subscriber_count: false,
      video_count: 42,
      view_count: 130000,
      reported_country: 'US',
      location_evidence_type: 'channel_reported_country',
      location_evidence: {
        type: 'channel_reported_country',
        reported_country: 'US',
        stated_business_location: null,
        search_context_country: 'US',
        search_context_cities: [],
        summary: 'Channel reports US',
      },
      channel_created_at: '2022-01-01T00:00:00Z',
      last_upload_date: '2026-11-20T00:00:00Z',
      recent_long_form_videos: 3,
      avg_recent_video_duration_sec: 2400,
      niche: 'Podcast',
      relevance_score: 82,
      score_explanation: {
        total: 82,
        max_score: 100,
        niche_relevance: { points: 30, max: 30, reason: 'Matched niche podcast' },
        keyword_hashtag_relevance: {
          points: 15,
          max: 20,
          matched_terms: ['podcast'],
          reason: 'Matched podcast',
        },
        subscriber_match: { points: 15, max: 15, reason: 'Within subscriber range' },
        activity: { points: 10, max: 15, reason: 'Uploaded recently' },
        long_form_opportunity: { points: 12, max: 20, reason: 'Long-form episodes observed' },
      },
      discovery_source: 'youtube_api_v3',
      research_status: 'qualified',
      public_website_url: 'https://growthpodcast.example.com',
      matched_subscriber_filter: true,
    };

    const merged = mergeExistingChannelData(existing, incoming, 'camp_2');
    expect(merged.newlyLinkedToCampaign).toBe(true);
    expect(merged.updatePayload.campaign_ids).toEqual(['camp_1', 'camp_2']);
    expect(merged.updatePayload.description).toBe('Weekly podcast on founder growth.');
    expect(merged.updatePayload.reported_country).toBe('US');
    expect(merged.updatePayload.relevance_score).toBe(82);
    expect(merged.updatePayload.discovered_at).toBeUndefined();
  });

  // 7. Paginated Multi-Query Discovery Step, Deduplication & Subscriber Filtering
  it('executes paginated YouTube discovery steps, skips known duplicates, and returns nextPageToken', async () => {
    const queries = buildExpandedQueryQueue({
      niche: 'Business Podcast',
      hashtags: ['#businesspodcast'],
      keywords: ['founder interviews'],
      cities: ['Austin'],
      noGeoRestriction: false,
      maxQueries: 8,
    });
    expect(queries.length).toBeGreaterThanOrEqual(4);

    const mockFetch: typeof fetch = async (input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/search')) {
        const pageToken = url.searchParams.get('pageToken');
        if (!pageToken) {
          return mockJsonResponse({
            nextPageToken: 'PAGE_2_TOKEN',
            items: [
              { snippet: { channelId: 'UCpageChannel00000000001' } },
              { snippet: { channelId: 'UCpageChannel00000000001' } }, // duplicate on page 1
              { snippet: { channelId: 'UCalreadyKnown0000000001' } }, // already in Firestore
            ],
          });
        }
        return mockJsonResponse({
          items: [
            { snippet: { channelId: 'UCpageChannel00000000002' } },
            { snippet: { channelId: 'UCtooSmallChannel0000001' } }, // below subscriber min
          ],
        });
      }
      if (url.pathname.endsWith('/channels')) {
        const ids = (url.searchParams.get('id') || '').split(',');
        return mockJsonResponse({
          items: ids.map((id) => ({
            id,
            snippet: {
              title: `Business Podcast Show ${id.slice(-1)}`,
              description: 'Founder interviews and #businesspodcast episodes.',
              country: 'US',
              publishedAt: '2021-05-01T00:00:00Z',
            },
            statistics: {
              subscriberCount: id.includes('tooSmall') ? '150' : '25000',
              hiddenSubscriberCount: false,
              videoCount: '45',
              viewCount: '300000',
            },
            contentDetails: { relatedPlaylists: { uploads: `UU${id.slice(2)}` } },
          })),
        });
      }
      if (url.pathname.endsWith('/playlistItems')) {
        return mockJsonResponse({
          items: [{ contentDetails: { videoId: 'VID_001' } }],
        });
      }
      if (url.pathname.endsWith('/videos')) {
        return mockJsonResponse({
          items: [
            {
              id: 'VID_001',
              snippet: {
                title: 'Business Podcast Founder Interview',
                publishedAt: '2026-11-20T00:00:00Z',
              },
              contentDetails: { duration: 'PT42M10S' },
              statistics: { viewCount: '4500' },
            },
          ],
        });
      }
      return mockJsonResponse({}, 404);
    };

    const client = new YouTubeDataApiClient({
      apiKey: 'MOCK_KEY',
      fetchFn: mockFetch,
      sleepFn: async () => {},
    });

    const campaignConfig = {
      niche: 'Business Podcast',
      hashtags: ['#businesspodcast'],
      keywords: ['founder interviews'],
      country: 'US',
      cities: [],
      no_geo_restriction: false,
      minimum_subscribers: 1000,
      maximum_subscribers: 100000,
      include_hidden_subscribers: false,
      upload_activity_preference: 'any' as const,
      min_public_videos: 5,
      require_niche_match: true,
      exclude_previously_discovered: true,
      exclude_previously_contacted: true,
    };

    const page1 = await executeDiscoveryStep(
      {
        query: queries[0].query,
        search_type: queries[0].searchType,
        page_token: null,
        campaign: campaignConfig,
        skip_youtube_channel_ids: ['UCalreadyKnown0000000001'],
        contacted_youtube_channel_ids: [],
        browser_research_enabled: false,
        qualified_score_threshold: 60,
        remaining_quota_units: 5000,
      },
      { client }
    );

    expect(page1.quota_exceeded).toBe(false);
    expect(page1.next_page_token).toBe('PAGE_2_TOKEN');
    expect(page1.channels).toHaveLength(1);
    expect(page1.channels[0].youtube_channel_id).toBe('UCpageChannel00000000001');
    expect(page1.duplicates_skipped).toBe(1);
    expect(page1.quota_cost).toBeGreaterThanOrEqual(YOUTUBE_QUOTA_COSTS.SEARCH_LIST);

    const page2 = await executeDiscoveryStep(
      {
        query: queries[0].query,
        search_type: queries[0].searchType,
        page_token: page1.next_page_token,
        campaign: campaignConfig,
        skip_youtube_channel_ids: ['UCalreadyKnown0000000001', 'UCpageChannel00000000001'],
        contacted_youtube_channel_ids: [],
        browser_research_enabled: false,
        qualified_score_threshold: 60,
        remaining_quota_units: 5000 - page1.quota_cost,
      },
      { client }
    );

    expect(page2.next_page_token).toBeNull();
    expect(page2.channels).toHaveLength(1);
    expect(page2.channels[0].youtube_channel_id).toBe('UCpageChannel00000000002');
    expect(page2.filtered_out_count).toBe(1);
  });

  // 8. API Quota Guard Exhaustion Handling
  it('halts discovery cleanly without calling YouTube when daily quota guard is below 100 units', async () => {
    let networkCalled = false;
    const client = new YouTubeDataApiClient({
      apiKey: 'MOCK_KEY',
      fetchFn: async () => {
        networkCalled = true;
        return mockJsonResponse({});
      },
    });

    const step = await executeDiscoveryStep(
      {
        query: 'finance channel',
        search_type: 'channel',
        page_token: null,
        campaign: {
          niche: 'Finance',
          hashtags: ['#finance'],
          keywords: [],
          country: 'US',
          cities: [],
          no_geo_restriction: false,
          minimum_subscribers: 1000,
          maximum_subscribers: 50000,
          include_hidden_subscribers: false,
          upload_activity_preference: 'any',
          min_public_videos: 1,
          require_niche_match: false,
          exclude_previously_discovered: true,
          exclude_previously_contacted: true,
        },
        skip_youtube_channel_ids: [],
        contacted_youtube_channel_ids: [],
        browser_research_enabled: false,
        qualified_score_threshold: 60,
        remaining_quota_units: 50,
      },
      { client }
    );

    expect(step.quota_exceeded).toBe(true);
    expect(step.quota_cost).toBe(0);
    expect(networkCalled).toBe(false);

    const estimate = estimateCampaignQuota({
      plannedQueries: 12,
      maxPagesPerQuery: 3,
      requestedLeadCount: 200,
      dailyQuotaLimit: 10000,
      quotaUsedToday: 9500,
    });
    expect(estimate.warning).not.toBeNull();
  });

  // 9. Export Safety (CSV + Excel) & SSRF Protection
  it('exports CSV and Excel safely with formula injection protection and blocks private URLs', async () => {
    const channel: ChannelRecord = {
      id: 'user1_UCexportTest000000000001',
      ownerId: 'user1',
      youtube_channel_id: 'UCexportTest000000000001',
      channel_name: '=CMD() Malicious Name',
      channel_url: normalizeChannelUrl('UCexportTest000000000001'),
      custom_url: '@test',
      description: 'Podcast channel',
      subscriber_count: 15000,
      hidden_subscriber_count: false,
      video_count: 50,
      view_count: 250000,
      reported_country: 'GB',
      location_evidence_type: 'channel_reported_country',
      location_evidence: {
        type: 'channel_reported_country',
        reported_country: 'GB',
        stated_business_location: null,
        search_context_country: 'GB',
        search_context_cities: [],
        summary: 'Channel reports GB',
      },
      channel_created_at: '2021-01-01T00:00:00Z',
      last_upload_date: '2026-11-25T00:00:00Z',
      recent_long_form_videos: 4,
      avg_recent_video_duration_sec: 1900,
      niche: 'Podcast',
      relevance_score: 88,
      score_explanation: null,
      discovery_source: 'youtube_api_v3',
      research_status: 'qualified',
      public_website_url: 'https://example.com',
      previously_contacted: false,
      matched_subscriber_filter: true,
      campaign_ids: ['camp_1'],
      discovered_at: '2026-11-25T00:00:00Z',
      last_updated_at: '2026-11-25T00:00:00Z',
    };

    const csv = generateLeadsCsv([channel]);
    expect(csv).toContain("'=CMD() Malicious Name");
    expect(csv).not.toMatch(/email/i);

    const xlsxBuffer = await generateLeadsExcelBuffer([channel]);
    expect(xlsxBuffer.byteLength).toBeGreaterThan(1000);

    expect(isSafePublicUrl('https://example.com/about')).toBe(true);
    expect(isSafePublicUrl('http://127.0.0.1:8080/admin')).toBe(false);
    expect(isSafePublicUrl('http://169.254.169.254/latest/meta-data')).toBe(false);
    expect(isSafePublicUrl('http://192.168.1.10/')).toBe(false);
    expect(isSafePublicUrl('javascript:alert(1)')).toBe(false);
  });

  // 10. Batched videos.list Discovery Optimization & Quota-Exhausted Resume Integrity
  it('batches videos.list across multiple discovered channels and avoids skipping quota-exhausted pages on resume', async () => {
    const deepQueries = buildExpandedQueryQueue({
      niche: 'Technology',
      hashtags: ['#tech'],
      keywords: ['developer tutorial'],
      cities: [],
      noGeoRestriction: true,
      maxQueries: 12,
    });
    expect(deepQueries.some((q) => q.videoDuration === 'long' || q.order === 'date')).toBe(true);

    let videosApiCalls = 0;
    const mockFetch: typeof fetch = async (input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/search')) {
        return mockJsonResponse({
          items: [
            { snippet: { channelId: 'UCbatchChan000000000001' } },
            { snippet: { channelId: 'UCbatchChan000000000002' } },
            { snippet: { channelId: 'UCbatchChan000000000003' } },
          ],
        });
      }
      if (url.pathname.endsWith('/channels')) {
        const ids = (url.searchParams.get('id') || '').split(',');
        return mockJsonResponse({
          items: ids.map((id) => ({
            id,
            snippet: {
              title: `Tech Creator ${id.slice(-1)}`,
              description: 'Software engineering & developer tutorial channel.',
              country: 'US',
              publishedAt: '2022-01-01T00:00:00Z',
            },
            statistics: {
              subscriberCount: '18000',
              hiddenSubscriberCount: false,
              videoCount: '40',
              viewCount: '250000',
            },
            contentDetails: { relatedPlaylists: { uploads: `UU${id.slice(2)}` } },
          })),
        });
      }
      if (url.pathname.endsWith('/playlistItems')) {
        const pid = url.searchParams.get('playlistId') ?? 'UU';
        return mockJsonResponse({
          items: [{ contentDetails: { videoId: `VID_${pid.slice(-1)}` } }],
        });
      }
      if (url.pathname.endsWith('/videos')) {
        videosApiCalls += 1;
        const ids = (url.searchParams.get('id') || '').split(',');
        return mockJsonResponse({
          items: ids.map((vid) => ({
            id: vid,
            snippet: {
              title: 'Developer Tutorial Episode',
              publishedAt: '2026-11-25T00:00:00Z',
            },
            contentDetails: { duration: 'PT22M00S' },
            statistics: { viewCount: '5000' },
          })),
        });
      }
      return mockJsonResponse({}, 404);
    };

    const client = new YouTubeDataApiClient({
      apiKey: 'MOCK_KEY',
      fetchFn: mockFetch,
      sleepFn: async () => {},
    });

    const stepRes = await executeDiscoveryStep(
      {
        query: 'software engineering tutorial',
        search_type: 'video',
        page_token: null,
        video_duration: 'long',
        order: 'date',
        campaign: {
          niche: 'Technology',
          hashtags: ['#tech'],
          keywords: ['developer tutorial'],
          country: 'US',
          cities: [],
          no_geo_restriction: true,
          minimum_subscribers: 1000,
          maximum_subscribers: 100000,
          include_hidden_subscribers: false,
          upload_activity_preference: 'any',
          min_public_videos: 5,
          require_niche_match: true,
          exclude_previously_discovered: false,
          exclude_previously_contacted: false,
        },
        skip_youtube_channel_ids: [],
        contacted_youtube_channel_ids: [],
        browser_research_enabled: false,
        qualified_score_threshold: 60,
        remaining_quota_units: 5000,
      },
      { client }
    );

    expect(stepRes.channels).toHaveLength(3);
    // All 3 channels' video IDs fetched in a single batched videos.list call (1 unit total vs 3 units)
    expect(videosApiCalls).toBe(1);
    expect(stepRes.quota_breakdown?.videos_units).toBe(1);

    // Ensure quota_exceeded search step does not mark executedKeys so Resume retries the same query
    let failQuota = true;
    const workerFetch: typeof fetch = async (input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/search') && failQuota) {
        return mockJsonResponse(
          { error: { code: 403, message: 'Quota exceeded', errors: [{ reason: 'quotaExceeded' }] } },
          403
        );
      }
      return mockFetch(input);
    };

    const tempStatePath = `${process.cwd()}/tests/.tmp-worker-${Date.now()}.json`;
    const fs = await import('node:fs');
    try {
      const worker = new DiscoveryWorkerService({
        stateFilePath: tempStatePath,
        stepDelayMs: 0,
        sleepFn: async () => {},
        getApiKey: () => 'MOCK_KEY',
        createYoutubeClient: (key) =>
          new YouTubeDataApiClient({ apiKey: key, fetchFn: workerFetch, sleepFn: async () => {} }),
        autoRecoverOnInit: false,
      });

      worker.startOrResumeJob({
        ownerId: 'owner_test',
        jobId: 'job_quota_resume',
        campaignId: 'camp_quota_resume',
        campaignName: 'Tech Resume Test',
        campaignConfig: {
          niche: 'Technology',
          hashtags: ['#tech'],
          keywords: ['developer tutorial'],
          country: null,
          cities: [],
          no_geo_restriction: true,
          strict_country_match: false,
          minimum_subscribers: 1000,
          maximum_subscribers: 100000,
          include_hidden_subscribers: false,
          requested_lead_count: 10,
          upload_activity_preference: 'any',
          min_public_videos: 5,
          require_niche_match: true,
          exclude_previously_discovered: false,
          exclude_previously_contacted: false,
        },
        queryQueue: [{ query: 'developer tutorial', searchType: 'video', source: 'youtube_api_v3' }],
        maxPagesPerQuery: 1,
        qualifiedScoreThreshold: 60,
        browserResearchEnabled: false,
        dailyQuotaLimit: 10000,
        quotaUsedTodayBase: 0,
      });

      await worker.waitForJobIdle('job_quota_resume');
      const pausedState = worker.getJobForOwner('owner_test', 'job_quota_resume');
      expect(pausedState?.status).toBe('quota_exhausted');

      // Resume once quota is available again — should retry that exact query instead of skipping it!
      failQuota = false;
      worker.resumeJob('owner_test', 'job_quota_resume');
      await worker.waitForJobIdle('job_quota_resume');
      const completedState = worker.getJobForOwner('owner_test', 'job_quota_resume');
      expect(completedState?.status).toBe('completed');
      expect(completedState?.channelsDiscovered).toBe(3);

      // Verify 2-lane parallel multi-query discovery executes distinct queries concurrently and deduplicates shared channels
      const multiWorker = new DiscoveryWorkerService({
        stateFilePath: tempStatePath,
        stepDelayMs: 0,
        sleepFn: async () => {},
        getApiKey: () => 'MOCK_KEY',
        createYoutubeClient: (key) =>
          new YouTubeDataApiClient({ apiKey: key, fetchFn: mockFetch, sleepFn: async () => {} }),
        autoRecoverOnInit: false,
      });

      multiWorker.startOrResumeJob({
        ownerId: 'owner_test',
        jobId: 'job_parallel_pair',
        campaignId: 'camp_parallel_pair',
        campaignName: 'Parallel Tech Test',
        campaignConfig: {
          niche: 'Technology',
          hashtags: ['#tech'],
          keywords: ['developer tutorial'],
          country: null,
          cities: [],
          no_geo_restriction: true,
          strict_country_match: false,
          minimum_subscribers: 1000,
          maximum_subscribers: 100000,
          include_hidden_subscribers: false,
          requested_lead_count: 50,
          upload_activity_preference: 'any',
          min_public_videos: 5,
          require_niche_match: true,
          exclude_previously_discovered: true,
          exclude_previously_contacted: false,
        },
        queryQueue: [
          { query: 'tech review channel', searchType: 'channel', source: 'youtube_api_v3' },
          { query: 'developer tutorial', searchType: 'video', order: 'date', source: 'youtube_api_v3' },
        ],
        maxPagesPerQuery: 1,
        qualifiedScoreThreshold: 60,
        browserResearchEnabled: false,
        dailyQuotaLimit: 10000,
        quotaUsedTodayBase: 0,
      });

      await multiWorker.waitForJobIdle('job_parallel_pair');
      const parallelDone = multiWorker.getJobForOwner('owner_test', 'job_parallel_pair');
      expect(parallelDone?.status).toBe('completed');
      expect(parallelDone?.channelsDiscovered).toBe(3);
      expect(parallelDone?.pagesProcessed).toBe(2);
      expect(parallelDone?.duplicatesSkipped).toBe(3);
    } finally {
      if (fs.existsSync(tempStatePath)) {
        fs.unlinkSync(tempStatePath);
      }
    }
  });
});
