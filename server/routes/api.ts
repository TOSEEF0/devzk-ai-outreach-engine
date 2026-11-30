import express from 'express';
import { z } from 'zod';
import firebaseConfig from '../../firebase-applet-config.json' with { type: 'json' };
import { logger } from '../config/logger.ts';
import {
  getEnvYoutubeApiKey,
  getMaskedYoutubeApiKey,
  getYoutubeApiKey,
  getYoutubeApiKeySource,
  getYoutubeKeyDiagnostics,
  setSessionYoutubeApiKey,
} from '../config/settings.ts';
import { EmailProviderRegistry } from '../integrations/emailProviders.ts';
import { PublicPageResearchService } from '../integrations/publicPageResearch.ts';
import { createConfiguredWebSearchProvider } from '../integrations/webSearchProvider.ts';
import type { ZohoOAuthService } from '../integrations/zohoOAuthService.ts';
import {
  estimateCampaignQuota,
  YouTubeApiError,
  YouTubeDataApiClient,
} from '../integrations/youtubeApi.ts';
import {
  createFirebaseAuthMiddleware,
  isOwnerAuthorized,
  requireVerifiedUid,
  type AuthenticatedRequest,
  type IdTokenVerifier,
} from '../middleware/firebaseAuth.ts';
import { createRateLimiter } from '../middleware/rateLimit.ts';
import { executeDiscoveryStep } from '../services/discoveryStep.ts';
import { DiscoveryWorkerService } from '../services/discoveryWorkerService.ts';
import { executeLeadEmailResearch } from '../services/emailDiscoveryService.ts';
import {
  generateLeadsCsv,
  generateLeadsExcelBuffer,
  generateResearchLeadsCsv,
  generateResearchLeadsExcelBuffer,
} from '../services/exportService.ts';
import {
  classifyAndSuggestReply,
  GeminiPersonalizationError,
  generatePersonalizedDraft,
  getGeminiBackendStatus,
  getGeminiKeyDiagnostics,
  testGeminiConnection,
} from '../services/geminiPersonalizationService.ts';
import { evaluateProspectQualification } from '../services/prospectQualificationService.ts';
import { buildExpandedQueryQueue } from '../services/queryExpander.ts';
import { DurableSendingScheduler } from '../services/sendingSchedulerService.ts';
import {
  isUnsubscribeSecretConfigured,
  verifySignedUnsubscribeToken,
} from '../services/suppressionService.ts';
import type {
  ChannelRecord,
  EmailProviderId,
  EmailProvidersSummaryResponse,
  EmailResearchRecord,
  ProviderIntegrationStatus,
  ResearchExportRow,
  YoutubeBackendStatus,
} from '../../shared/types.ts';

const previewSchema = z.object({
  niche: z.string().trim().min(2).max(80),
  hashtags: z.array(z.string().trim().max(60)).max(30).default([]),
  keywords: z.array(z.string().trim().max(100)).max(30).default([]),
  cities: z.array(z.string().trim().max(60)).max(15).default([]),
  no_geo_restriction: z.boolean().default(false),
  requested_lead_count: z.number().int().min(1).max(2000).default(100),
  max_pages_per_query: z.number().int().min(1).max(10).default(3),
  max_queries_per_campaign: z.number().int().min(1).max(40).default(18),
  daily_quota_limit: z.number().int().min(100).max(1_000_000).default(10000),
  quota_used_today: z.number().int().min(0).default(0),
});

const discoverStepSchema = z.object({
  query: z.string().trim().min(1).max(240),
  search_type: z.enum(['video', 'channel']),
  page_token: z.string().max(256).nullable().default(null),
  order: z.enum(['relevance', 'date', 'viewCount']).optional(),
  video_duration: z.enum(['any', 'medium', 'long']).optional(),
  campaign: z.object({
    niche: z.string().trim().min(1).max(80),
    hashtags: z.array(z.string().max(60)).max(30).default([]),
    keywords: z.array(z.string().max(100)).max(30).default([]),
    country: z.string().max(2).nullable().default(null),
    cities: z.array(z.string().max(60)).max(15).default([]),
    no_geo_restriction: z.boolean().default(false),
    minimum_subscribers: z.number().int().min(0).default(0),
    maximum_subscribers: z.number().int().min(0).nullable().default(null),
    include_hidden_subscribers: z.boolean().default(false),
    upload_activity_preference: z
      .enum(['any', 'last_30_days', 'last_90_days', 'last_180_days', 'last_365_days'])
      .default('any'),
    min_public_videos: z.number().int().min(0).default(0),
    require_niche_match: z.boolean().default(true),
    strict_country_match: z.boolean().optional().default(false),
    exclude_previously_discovered: z.boolean().default(true),
    exclude_previously_contacted: z.boolean().default(true),
  }),
  skip_youtube_channel_ids: z.array(z.string().max(64)).max(5000).default([]),
  contacted_youtube_channel_ids: z.array(z.string().max(64)).max(5000).default([]),
  browser_research_enabled: z.boolean().default(false),
  qualified_score_threshold: z.number().int().min(0).max(100).default(60),
  remaining_quota_units: z.number().int().min(0).default(10000),
});

const startBackendDiscoverySchema = z.object({
  jobId: z.string().min(1).max(160),
  campaignId: z.string().min(1).max(160),
  campaignName: z.string().min(1).max(160),
  campaignConfig: z.object({
    niche: z.string().trim().min(1).max(80),
    hashtags: z.array(z.string().max(60)).max(30).default([]),
    keywords: z.array(z.string().max(100)).max(30).default([]),
    country: z.string().max(2).nullable().default(null),
    cities: z.array(z.string().max(60)).max(15).default([]),
    no_geo_restriction: z.boolean().default(false),
    strict_country_match: z.boolean().default(false),
    minimum_subscribers: z.number().int().min(0).default(0),
    maximum_subscribers: z.number().int().min(0).nullable().default(null),
    include_hidden_subscribers: z.boolean().default(false),
    requested_lead_count: z.number().int().min(1).max(2000).default(50),
    upload_activity_preference: z
      .enum(['any', 'last_30_days', 'last_90_days', 'last_180_days', 'last_365_days'])
      .default('any'),
    min_public_videos: z.number().int().min(0).default(0),
    require_niche_match: z.boolean().default(true),
    exclude_previously_discovered: z.boolean().default(true),
    exclude_previously_contacted: z.boolean().default(true),
  }),
  queryQueue: z
    .array(
      z.object({
        query: z.string().min(1).max(240),
        searchType: z.enum(['video', 'channel']),
        source: z.enum(['youtube_api_v3', 'public_page_research', 'web_search_provider']),
        order: z.enum(['relevance', 'date', 'viewCount']).optional(),
        videoDuration: z.enum(['any', 'medium', 'long']).optional(),
      })
    )
    .min(1)
    .max(60),
  maxPagesPerQuery: z.number().int().min(1).max(10).default(3),
  qualifiedScoreThreshold: z.number().int().min(0).max(100).default(60),
  browserResearchEnabled: z.boolean().default(false),
  dailyQuotaLimit: z.number().int().min(100).max(1_000_000).default(10000),
  quotaUsedTodayBase: z.number().int().min(0).default(0),
  currentQueryIndex: z.number().int().min(0).optional(),
  nextPageToken: z.string().max(256).nullable().optional(),
  currentPageNumber: z.number().int().min(1).optional(),
  completedQueries: z.number().int().min(0).optional(),
  pagesProcessed: z.number().int().min(0).optional(),
  channelsDiscovered: z.number().int().min(0).optional(),
  duplicatesSkipped: z.number().int().min(0).optional(),
  filteredOutCount: z.number().int().min(0).optional(),
  quotaUsed: z.number().int().min(0).optional(),
  pipelineCounters: z.any().nullable().optional(),
  rejectionReasons: z.record(z.string(), z.number()).nullable().optional(),
  knownYoutubeIds: z.array(z.string().max(64)).max(10000).default([]),
  contactedYoutubeIds: z.array(z.string().max(64)).max(10000).default([]),
  startedAt: z.string().max(64).nullable().optional(),
});

const ackDiscoverySyncSchema = z.object({
  syncedChannelIds: z.array(z.string().max(64)).max(2000).default([]),
  syncedHistoryIds: z.array(z.string().max(200)).max(2000).default([]),
  syncedQuotaDelta: z.number().int().min(0).default(0),
});

const setYoutubeKeySchema = z.object({
  api_key: z.string().trim().max(200).nullable(),
});

const exportChannelsSchema = z.object({
  channels: z.array(z.any()).max(5000),
});

const exportResearchSchema = z.object({
  rows: z.array(z.any()).max(5000),
});

const researchLeadSchema = z.object({
  channel: z.object({
    id: z.string().min(1).max(160),
    youtube_channel_id: z.string().min(1).max(64),
    channel_name: z.string().min(1).max(200),
    channel_url: z.string().min(1).max(500),
    custom_url: z.string().max(200).nullable().default(null),
    description: z.string().max(15000).default(''),
    niche: z.string().max(120).default(''),
    subscriber_count: z.number().int().min(0).nullable().default(null),
    public_website_url: z.string().max(500).nullable().default(null),
  }),
  existing_emails_in_workspace: z.array(z.string().max(320)).max(5000).default([]),
  enable_public_web_research: z.boolean().default(true),
  enable_youtube_video_context: z.boolean().default(true),
  research_depth: z.enum(['standard', 'deep', 'maximum']).default('standard'),
});

const geminiTestSchema = z.object({
  model: z.enum(['gemini-4-hydrogen', 'gemini-3.1-flash-lite']).default('gemini-4-hydrogen'),
});

const generateDraftSchema = z.object({
  model: z.enum(['gemini-4-hydrogen', 'gemini-3.1-flash-lite']).default('gemini-4-hydrogen'),
  tone: z.enum(['professional', 'friendly', 'direct', 'premium', 'concise']).default('professional'),
  business_website: z.string().trim().max(400).nullable().default(null),
  lead: z.object({
    channel_name: z.string().min(1).max(200),
    channel_url: z.string().min(1).max(500),
    niche: z.string().max(120).default(''),
    subscriber_count: z.number().int().min(0).nullable().default(null),
    hidden_subscriber_count: z.boolean().default(false),
    video_count: z.number().int().min(0).default(0),
    recent_long_form_videos: z.number().int().min(0).default(0),
    avg_recent_video_duration_sec: z.number().min(0).nullable().default(null),
    description: z.string().max(15000).default(''),
    official_website_url: z.string().max(500).nullable().default(null),
    public_business_summary: z.string().max(4000).default(''),
    recent_video_titles: z.array(z.string().max(300)).max(10).default([]),
    recent_video_descriptions: z.array(z.string().max(600)).max(10).default([]),
    primary_email: z.string().max(320).nullable().default(null),
  }),
});

const classifyReplySchema = z.object({
  model: z.enum(['gemini-4-hydrogen', 'gemini-3.1-flash-lite']).default('gemini-4-hydrogen'),
  channel_name: z.string().min(1).max(200),
  original_subject: z.string().max(300).default(''),
  original_body: z.string().max(6000).default(''),
  reply_subject: z.string().max(300).default(''),
  reply_content: z.string().min(1).max(8000),
  business_website: z.string().max(400).nullable().default(null),
});

const qualificationSchema = z.object({
  channel: z.any(),
  research: z.any().nullable().optional(),
  isSuppressed: z.boolean().optional(),
  weights: z
    .object({
      niche_relevance: z.number().min(0).max(100).optional(),
      editing_fit: z.number().min(0).max(100).optional(),
      contact_availability: z.number().min(0).max(100).optional(),
      recent_activity: z.number().min(0).max(100).optional(),
      publishing_frequency: z.number().min(0).max(100).optional(),
      commercial_activity: z.number().min(0).max(100).optional(),
      research_evidence: z.number().min(0).max(100).optional(),
      devzk_service_fit: z.number().min(0).max(100).optional(),
    })
    .optional(),
});

const providerTestSchema = z.object({
  provider_id: z.enum(['zoho_mail', 'smtp', 'microsoft_graph', 'gmail', 'sandbox']),
});

const schedulerConfigSchema = z.object({
  daily_send_limit: z.number().int().min(1).max(500).optional(),
  min_delay_between_sends_sec: z.number().int().min(0).max(3600).optional(),
  sending_window_start_hour: z.number().int().min(0).max(23).optional(),
  sending_window_end_hour: z.number().int().min(0).max(23).optional(),
  sending_timezone: z.string().min(1).max(80).optional(),
  global_paused: z.boolean().optional(),
});

const enqueueEmailSchema = z.object({
  id: z.string().min(1).max(160),
  ownerId: z.string().min(1).max(128).optional(),
  channelDocId: z.string().min(1).max(180),
  youtube_channel_id: z.string().min(1).max(64),
  channel_name: z.string().min(1).max(200),
  campaign_id: z.string().max(160).nullable().default(null),
  recipient_email: z.string().min(3).max(320),
  sender_account: z.string().min(1).max(320),
  provider_id: z.enum(['zoho_mail', 'smtp', 'microsoft_graph', 'gmail', 'sandbox']),
  subject: z.string().min(1).max(240),
  body: z.string().min(1).max(6000),
  followup_step: z.number().int().min(0).max(5).default(0),
  parent_queue_id: z.string().max(160).nullable().default(null),
  idempotency_key: z.string().min(1).max(240),
  approval_status: z.enum(['pending_approval', 'approved', 'rejected']),
  scheduled_at: z.string().max(64).nullable().optional(),
  allow_recontact_same_lead: z.boolean().optional(),
  followups: z
    .array(
      z.object({
        id: z.string().min(1).max(160),
        step_number: z.number().int().min(1).max(4),
        delay_days: z.number().int().min(1).max(60),
        subject: z.string().min(1).max(240),
        body: z.string().min(1).max(6000),
      })
    )
    .max(4)
    .optional(),
});

const jobActionSchema = z.object({
  job_id: z.string().min(1).max(160),
  reason: z.string().max(400).optional(),
});

const campaignToggleSchema = z.object({
  campaign_id: z.string().min(1).max(160),
});

const addSuppressionSchema = z.object({
  ownerId: z.string().min(1).max(128).optional(),
  email: z.string().min(3).max(320),
  reason: z.enum(['unsubscribe', 'bounce', 'do_not_contact', 'reply_opt_out', 'manual']),
  source: z.string().min(1).max(120).default('manual'),
  notes: z.string().max(1000).default(''),
  campaign_id: z.string().max(160).nullable().optional(),
  channelDocId: z.string().max(180).nullable().optional(),
});

const replySyncSchema = z.object({
  provider_id: z.enum(['zoho_mail', 'smtp', 'microsoft_graph', 'gmail', 'sandbox']),
  since_iso: z.string().max(64).optional(),
});

const recordReplyStopSchema = z.object({
  ownerId: z.string().min(1).max(128).optional(),
  recipient_email: z.string().min(3).max(320),
  suppress_recipient: z.boolean().default(false),
  reason: z.string().max(400).optional(),
});

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

function safeJsonForInlineScript(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function renderOAuthCallbackHtml(payload: {
  ok: boolean;
  message: string;
  accountEmail?: string;
  dc?: string;
}): string {
  const safePayload = safeJsonForInlineScript({
    type: 'ZOHO_OAUTH_RESULT',
    ok: payload.ok,
    message: payload.message,
    accountEmail: payload.accountEmail ?? null,
    dc: payload.dc ?? null,
  });
  const heading = payload.ok ? 'Zoho Mail Authorized' : 'Zoho Mail Authorization Failed';
  const statusColor = payload.ok ? '#15803d' : '#b91c1c';
  const returnHref = `/?section=settings&zoho_oauth=${payload.ok ? 'success' : 'error'}`;

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(heading)} — Devzk</title>
</head>
<body style="font-family:system-ui,-apple-system,sans-serif;max-width:460px;margin:48px auto;padding:24px;background:#ffffff;color:#111111;border:1px solid #e5e7eb;border-radius:6px;">
  <h2 style="margin:0 0 8px 0;font-size:16px;color:${statusColor};">${escapeHtml(heading)}</h2>
  <p style="margin:0 0 16px 0;font-size:13px;line-height:1.5;color:#374151;">${escapeHtml(payload.message)}</p>
  <p id="zoho-cb-note" style="margin:0 0 14px 0;font-size:12px;color:#6b7280;">Returning to Devzk Settings...</p>
  <a href="${escapeHtml(returnHref)}" style="display:inline-block;padding:8px 14px;font-size:12px;font-weight:600;background:#111111;color:#ffffff;text-decoration:none;border-radius:6px;">Return to Devzk Settings</a>
  <script>
    (function () {
      var payload = ${safePayload};
      var returnUrl = ${safeJsonForInlineScript(returnHref)};
      var hasOpener = false;
      try {
        if (window.opener && !window.opener.closed) {
          hasOpener = true;
          window.opener.postMessage(payload, '*');
        }
      } catch (e) {}
      if (hasOpener) {
        setTimeout(function () {
          try { window.close(); } catch (e) {}
        }, ${payload.ok ? 600 : 1800});
      } else {
        setTimeout(function () {
          try { window.location.replace(returnUrl); } catch (e) {}
        }, ${payload.ok ? 900 : 2500});
      }
    })();
  </script>
</body>
</html>`;
}

export interface ApiRouterDependencies {
  providerRegistry?: EmailProviderRegistry;
  scheduler?: DurableSendingScheduler;
  discoveryWorker?: DiscoveryWorkerService;
  zohoOAuthService?: ZohoOAuthService;
  verifyIdToken?: IdTokenVerifier;
  youtubeFetchFn?: typeof fetch;
}

export function createApiRouter(deps: ApiRouterDependencies = {}): express.Router {
  const router = express.Router();
  const publicPageResearch = new PublicPageResearchService();
  const webSearchProvider = createConfiguredWebSearchProvider();
  const providerRegistry =
    deps.providerRegistry ?? new EmailProviderRegistry(undefined, deps.zohoOAuthService);
  const zohoOAuth = deps.zohoOAuthService ?? providerRegistry.zohoOAuthService;
  const scheduler = deps.scheduler ?? new DurableSendingScheduler({ providerRegistry });
  const discoveryWorker =
    deps.discoveryWorker ?? new DiscoveryWorkerService({ publicPageResearch });

  const apiLimiter = createRateLimiter({ windowMs: 60_000, maxRequests: 240 });
  const mutationLimiter = createRateLimiter({ windowMs: 60_000, maxRequests: 80 });
  const requireAuth = createFirebaseAuthMiddleware(deps.verifyIdToken);

  router.use(apiLimiter);

  // ==================== EXPLICITLY PUBLIC ROUTES ====================
  // 1. Service health probe (no user data)
  router.get('/health', (_req, res) => {
    res.json({
      ok: true,
      database: 'firebase_firestore',
      scheduler_running: scheduler.isRunning(),
      timestamp: new Date().toISOString(),
    });
  });

  // 2. Zoho OAuth 2.0 browser redirect callback (protected by single-use expiring CSRF state)
  router.get(['/auth/callback', '/auth/callback/'], async (req, res) => {
    const oauthError = typeof req.query.error === 'string' ? req.query.error.trim() : '';
    const oauthErrorDesc =
      typeof req.query.error_description === 'string' ? req.query.error_description.trim() : '';

    if (oauthError) {
      const msg = oauthErrorDesc
        ? `Zoho authorization cancelled or denied (${oauthError}): ${oauthErrorDesc}`
        : `Zoho authorization cancelled or denied (${oauthError}).`;
      res.status(400).type('html').send(renderOAuthCallbackHtml({ ok: false, message: msg }));
      return;
    }

    const code = typeof req.query.code === 'string' ? req.query.code : '';
    const state = typeof req.query.state === 'string' ? req.query.state : '';
    const location = typeof req.query.location === 'string' ? req.query.location : undefined;
    const accountsServer =
      typeof req.query['accounts-server'] === 'string' ? req.query['accounts-server'] : undefined;

    const exchange = await zohoOAuth.handleCallbackExchange({
      code,
      state,
      location,
      accountsServer,
    });

    res
      .status(exchange.ok ? 200 : 400)
      .type('html')
      .send(
        renderOAuthCallbackHtml({
          ok: exchange.ok,
          message: exchange.message,
          accountEmail: exchange.accountEmail,
          dc: exchange.dc,
        })
      );
  });

  // 3. Compliant one-click unsubscribe link (protected by HMAC-SHA256 signed token)
  router.get('/unsubscribe/:token', (req, res) => {
    const verified = verifySignedUnsubscribeToken(req.params.token ?? '');
    if (verified.reason === 'missing_secret') {
      res
        .status(503)
        .type('html')
        .send(
          `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Unsubscribe Unavailable</title></head><body style="font-family:system-ui,sans-serif;max-width:520px;margin:64px auto;color:#111;background:#fff;padding:24px;border:1px solid #e5e7eb;"><h2>One-click unsubscribe is temporarily unavailable</h2><p>Please reply directly with the word "unsubscribe" to stop all future outreach from Devzk immediately.</p></body></html>`
        );
      return;
    }
    if (!verified.valid || !verified.email) {
      res
        .status(400)
        .type('html')
        .send(
          `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Invalid Unsubscribe Link</title></head><body style="font-family:system-ui,sans-serif;max-width:520px;margin:64px auto;color:#111;background:#fff;padding:24px;border:1px solid #e5e7eb;"><h2>Invalid or expired unsubscribe link</h2><p>Please reply directly with the word "unsubscribe" to stop all future outreach from Devzk.</p></body></html>`
        );
      return;
    }

    scheduler.addSuppression({
      email: verified.email,
      reason: 'unsubscribe',
      source: 'unsubscribe_link',
      notes: 'Recipient clicked signed one-click unsubscribe link.',
      campaign_id: verified.campaignId ?? null,
      channelDocId: verified.channelDocId ?? null,
    });

    res
      .status(200)
      .type('html')
      .send(
        `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Unsubscribed — Devzk</title></head><body style="font-family:system-ui,sans-serif;max-width:520px;margin:64px auto;color:#111;background:#fff;padding:24px;border:1px solid #e5e7eb;"><h2>You have been unsubscribed</h2><p><strong>${escapeHtml(verified.email)}</strong> has been permanently added to the Devzk global suppression list. All pending follow-ups and future outreach have been stopped immediately.</p></body></html>`
      );
  });

  // ==================== AUTHENTICATION GATE ====================
  // Every route registered below requires a verified Firebase ID token (Authorization: Bearer <token>).
  router.use(requireAuth);

  function buildYoutubeStatus(browserResearchEnabled = false): YoutubeBackendStatus {
    const configured = Boolean(getYoutubeApiKey());
    const providers: ProviderIntegrationStatus[] = [
      {
        id: 'youtube_api_v3',
        name: 'Method A — Official YouTube Data API v3',
        status: configured ? 'configured' : 'not_configured',
        summary: configured
          ? 'Configured on the backend server for paginated channel and video discovery.'
          : 'YouTube Data API v3 key is not configured yet.',
        setup_instructions:
          'Enable YouTube Data API v3 in Google Cloud Console, create an API key, and apply it in the YouTube API Setup Wizard or your YOUTUBE_API_KEY secret.',
      },
      publicPageResearch.getStatus(browserResearchEnabled),
      webSearchProvider.getStatus(),
    ];

    return {
      youtube_api_configured: configured,
      youtube_api_source: getYoutubeApiKeySource(),
      youtube_api_masked: getMaskedYoutubeApiKey(),
      key_diagnostics: getYoutubeKeyDiagnostics(),
      playwright_available: publicPageResearch.playwrightAvailable,
      providers,
    };
  }

  // ==================== PHASE 1 ROUTES ====================

  router.get('/youtube/status', (req, res) => {
    const browserEnabled = req.query.browser_research === 'true';
    res.json(buildYoutubeStatus(browserEnabled));
  });

  router.post('/youtube/key', mutationLimiter, (req, res) => {
    const parsed = setYoutubeKeySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid API key payload.' });
      return;
    }
    setSessionYoutubeApiKey(parsed.data.api_key);
    logger.info('Updated server-memory YouTube API key configuration', {
      configured: Boolean(getYoutubeApiKey()),
      source: getYoutubeApiKeySource(),
    });
    res.json(buildYoutubeStatus());
  });

  async function runYoutubeDiagnosticCheck(sourceMode: 'active' | 'env' = 'active') {
    const useEnvOnly = sourceMode === 'env';
    const apiKey = useEnvOnly ? getEnvYoutubeApiKey() : getYoutubeApiKey();
    const resolvedSource: 'environment' | 'session_memory' | 'none' = useEnvOnly
      ? apiKey
        ? 'environment'
        : 'none'
      : getYoutubeApiKeySource();
    const keyDiagnostics = getYoutubeKeyDiagnostics(apiKey, resolvedSource);
    const expectedGcpProject = {
      project_id: firebaseConfig.projectId,
      project_number: firebaseConfig.messagingSenderId,
    };
    const endpoint = 'youtube/v3/i18nRegions.list';

    if (!apiKey) {
      return {
        httpStatus: 400,
        body: {
          ok: false,
          endpoint,
          http_status: 400,
          quota_cost: 0,
          message: useEnvOnly
            ? 'YOUTUBE_API_KEY is not set in server process.env. Add YOUTUBE_API_KEY in Settings > Secrets and apply changes.'
            : 'No YouTube Data API v3 key is configured on the server. Add YOUTUBE_API_KEY in Settings > Secrets or apply one in the Setup Wizard.',
          expected_gcp_project: expectedGcpProject,
          key_diagnostics: keyDiagnostics,
          diagnostic_code: 'MISSING_API_KEY',
          diagnostic_category: 'invalid_key' as const,
          corrective_action: `Create a server-side API key in Google Cloud project "${expectedGcpProject.project_id}" (Application restrictions: None; API restrictions: YouTube Data API v3) and set YOUTUBE_API_KEY in Secrets.`,
        },
      };
    }

    try {
      const client = new YouTubeDataApiClient({
        apiKey,
        fetchFn: deps.youtubeFetchFn,
        maxRetries: 1,
        timeoutMs: 10000,
      });
      const result = await client.testConnection();
      return {
        httpStatus: 200,
        body: {
          ok: true,
          endpoint,
          http_status: 200,
          quota_cost: result.quotaCost,
          regions_count: result.regionsCount,
          message: `Connected to YouTube Data API v3 (${result.regionsCount} regions returned; ${result.quotaCost} quota unit consumed).`,
          expected_gcp_project: expectedGcpProject,
          key_diagnostics: keyDiagnostics,
        },
      };
    } catch (err) {
      if (err instanceof YouTubeApiError) {
        const expectedConsumer = expectedGcpProject.project_number
          ? `projects/${expectedGcpProject.project_number}`
          : null;
        let correctiveAction = err.correctiveAction;
        if (
          err.consumerProject &&
          expectedConsumer &&
          err.consumerProject !== expectedConsumer
        ) {
          correctiveAction = `This API key belongs to Google Cloud consumer "${err.consumerProject}", not "${expectedGcpProject.project_id}" (${expectedConsumer}). Create a new key in project "${expectedGcpProject.project_id}" with Application restrictions set to None and API restrictions set to YouTube Data API v3, then update YOUTUBE_API_KEY in Secrets. ${correctiveAction}`;
        }

        return {
          httpStatus: err.status >= 400 && err.status < 500 ? 400 : 502,
          body: {
            ok: false,
            endpoint,
            http_status: err.status,
            quota_cost: 0,
            message: `YouTube API error (${err.errorInfoReason ?? err.reason}): ${err.message}`,
            expected_gcp_project: expectedGcpProject,
            key_diagnostics: keyDiagnostics,
            diagnostic_code: err.errorInfoReason ?? err.reason,
            diagnostic_category: err.diagnosticCategory,
            corrective_action: correctiveAction,
            is_quota_exceeded: err.isQuotaExceeded,
            google_error: {
              http_status: err.status,
              google_status: err.googleStatus,
              reason: err.reason,
              error_info_reason: err.errorInfoReason,
              domain: err.domain,
              service: err.service,
              consumer_project: err.consumerProject,
              raw_message: err.rawGoogleMessage,
            },
          },
        };
      }
      return {
        httpStatus: 502,
        body: {
          ok: false,
          endpoint,
          http_status: 502,
          quota_cost: 0,
          message: err instanceof Error ? err.message : 'Connection test failed.',
          expected_gcp_project: expectedGcpProject,
          key_diagnostics: keyDiagnostics,
          diagnostic_code: 'NETWORK_ERROR',
          diagnostic_category: 'network_error' as const,
          corrective_action:
            'Verify network connectivity to www.googleapis.com and retry Test YouTube Connection.',
        },
      };
    }
  }

  router.get('/youtube/diagnose', mutationLimiter, async (req, res) => {
    const sourceMode = req.query.source === 'env' ? 'env' : 'active';
    const diagnostic = await runYoutubeDiagnosticCheck(sourceMode);
    res.status(diagnostic.httpStatus).json(diagnostic.body);
  });

  router.post('/youtube/test', mutationLimiter, async (_req, res) => {
    const diagnostic = await runYoutubeDiagnosticCheck('active');
    res.status(diagnostic.httpStatus).json(diagnostic.body);
  });

  router.post('/youtube/preview', (req, res) => {
    const parsed = previewSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: parsed.error.issues[0]?.message ?? 'Invalid preview parameters.',
      });
      return;
    }

    const queries = buildExpandedQueryQueue({
      niche: parsed.data.niche,
      hashtags: parsed.data.hashtags,
      keywords: parsed.data.keywords,
      cities: parsed.data.cities,
      noGeoRestriction: parsed.data.no_geo_restriction,
      maxQueries: parsed.data.max_queries_per_campaign,
    });

    const quotaEstimate = estimateCampaignQuota({
      plannedQueries: queries.length,
      maxPagesPerQuery: parsed.data.max_pages_per_query,
      requestedLeadCount: parsed.data.requested_lead_count,
      dailyQuotaLimit: parsed.data.daily_quota_limit,
      quotaUsedToday: parsed.data.quota_used_today,
    });

    res.json({
      planned_queries: queries,
      quota_estimate: quotaEstimate,
    });
  });

  router.post('/youtube/discover-step', mutationLimiter, async (req, res) => {
    const parsed = discoverStepSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: parsed.error.issues[0]?.message ?? 'Invalid discovery step request.',
      });
      return;
    }

    const apiKey = getYoutubeApiKey();
    if (!apiKey) {
      res.status(400).json({
        error:
          'YouTube Data API v3 key is not configured on the backend. Open Settings to complete the YouTube API Setup Wizard.',
      });
      return;
    }

    try {
      const client = new YouTubeDataApiClient({ apiKey });
      const result = await executeDiscoveryStep(parsed.data, {
        client,
        publicPageResearch,
      });
      res.json(result);
    } catch (err) {
      if (err instanceof YouTubeApiError) {
        res.status(err.status >= 400 && err.status < 500 ? 400 : 502).json({
          error: `YouTube API error (${err.reason}): ${err.message}`,
          is_quota_exceeded: err.isQuotaExceeded,
        });
        return;
      }
      logger.error('YouTube discovery step failed', {
        error: err instanceof Error ? err.message : String(err),
      });
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Discovery step failed.',
      });
    }
  });

  // ==================== PERSISTENT BACKGROUND DISCOVERY WORKER ROUTES ====================

  router.get('/discovery/jobs/state', (req: AuthenticatedRequest, res) => {
    const uid = requireVerifiedUid(req);
    const jobs = discoveryWorker.listJobsForOwner(uid);
    res.json({ jobs });
  });

  router.post('/discovery/jobs/start', mutationLimiter, (req: AuthenticatedRequest, res) => {
    const uid = requireVerifiedUid(req);
    const parsed = startBackendDiscoverySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: parsed.error.issues[0]?.message ?? 'Invalid background discovery start request.',
      });
      return;
    }

    const apiKey = getYoutubeApiKey();
    if (!apiKey) {
      res.status(400).json({
        error:
          'YouTube Data API v3 key is not configured on the backend server. Configure YOUTUBE_API_KEY in Settings > Secrets.',
      });
      return;
    }

    try {
      const job = discoveryWorker.startOrResumeJob({
        ...parsed.data,
        ownerId: uid,
      });
      res.json({ job });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Unable to start background discovery job.';
      res.status(message.startsWith('Forbidden') ? 403 : 400).json({ error: message });
    }
  });

  router.post('/discovery/jobs/:jobId/pause', mutationLimiter, (req: AuthenticatedRequest, res) => {
    const uid = requireVerifiedUid(req);
    const job = discoveryWorker.pauseJob(uid, req.params.jobId);
    if (!job) {
      res.status(404).json({ error: 'Background discovery job not found.' });
      return;
    }
    res.json({ job });
  });

  router.post('/discovery/jobs/:jobId/resume', mutationLimiter, (req: AuthenticatedRequest, res) => {
    const uid = requireVerifiedUid(req);
    const job = discoveryWorker.resumeJob(uid, req.params.jobId);
    if (!job) {
      res.status(404).json({ error: 'Background discovery job not found.' });
      return;
    }
    res.json({ job });
  });

  router.post('/discovery/jobs/:jobId/stop', mutationLimiter, (req: AuthenticatedRequest, res) => {
    const uid = requireVerifiedUid(req);
    const job = discoveryWorker.stopJob(uid, req.params.jobId);
    if (!job) {
      res.status(404).json({ error: 'Background discovery job not found.' });
      return;
    }
    res.json({ job });
  });

  router.post('/discovery/jobs/:jobId/ack-sync', (req: AuthenticatedRequest, res) => {
    const uid = requireVerifiedUid(req);
    const parsed = ackDiscoverySyncSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid discovery sync acknowledgement payload.' });
      return;
    }
    const job = discoveryWorker.acknowledgeSync(uid, req.params.jobId, parsed.data);
    if (!job) {
      res.status(404).json({ error: 'Background discovery job not found.' });
      return;
    }
    res.json({ job });
  });

  // ==================== PHASE 2 ROUTES: EMAIL RESEARCH & GEMINI ====================

  router.get('/gemini/status', (_req, res) => {
    res.json(getGeminiBackendStatus());
  });

  router.post('/gemini/test', mutationLimiter, async (req, res) => {
    const parsed = geminiTestSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ ok: false, message: 'Invalid Gemini model selection.' });
      return;
    }
    const keyDiagnostics = getGeminiKeyDiagnostics();
    try {
      const result = await testGeminiConnection(parsed.data.model);
      res.json(result);
    } catch (err) {
      if (err instanceof GeminiPersonalizationError) {
        res.status(err.status >= 400 && err.status < 500 ? 400 : 502).json({
          ok: false,
          message: err.message,
          diagnostic_code: err.diagnosticCode,
          corrective_action: err.correctiveAction,
          key_diagnostics: keyDiagnostics,
        });
        return;
      }
      res.status(502).json({
        ok: false,
        message: err instanceof Error ? err.message : 'Gemini connection test failed.',
        diagnostic_code: 'upstream_error',
        corrective_action:
          'Check GEMINI_API_KEY in Settings > Secrets and retry Test Gemini Connection.',
        key_diagnostics: keyDiagnostics,
      });
    }
  });

  router.post('/gemini/generate-draft', mutationLimiter, async (req, res) => {
    const parsed = generateDraftSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: parsed.error.issues[0]?.message ?? 'Invalid draft generation request.',
      });
      return;
    }
    try {
      const result = await generatePersonalizedDraft(parsed.data);
      res.json(result);
    } catch (err) {
      if (err instanceof GeminiPersonalizationError) {
        res.status(err.status >= 400 && err.status < 500 ? 400 : 502).json({
          error: err.message,
        });
        return;
      }
      res.status(502).json({
        error: err instanceof Error ? err.message : 'Failed to generate personalized draft.',
      });
    }
  });

  router.post('/gemini/classify-reply', mutationLimiter, async (req, res) => {
    const parsed = classifyReplySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: parsed.error.issues[0]?.message ?? 'Invalid reply classification request.',
      });
      return;
    }
    try {
      const result = await classifyAndSuggestReply(parsed.data);
      res.json(result);
    } catch (err) {
      if (err instanceof GeminiPersonalizationError) {
        res.status(err.status >= 400 && err.status < 500 ? 400 : 502).json({
          error: err.message,
        });
        return;
      }
      res.status(502).json({
        error: err instanceof Error ? err.message : 'Failed to classify reply.',
      });
    }
  });

  router.post('/research/lead', mutationLimiter, async (req: AuthenticatedRequest, res) => {
    const uid = requireVerifiedUid(req);
    const suppliedOwner = (req.body as { channel?: { ownerId?: string } } | undefined)?.channel?.ownerId;
    if (!isOwnerAuthorized(uid, suppliedOwner)) {
      res.status(403).json({ error: 'Forbidden: cross-user lead research access denied.' });
      return;
    }
    const parsed = researchLeadSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: parsed.error.issues[0]?.message ?? 'Invalid lead research payload.',
      });
      return;
    }
    try {
      const result = await executeLeadEmailResearch(parsed.data, {
        playwrightAvailable: publicPageResearch.playwrightAvailable,
        webSearchProvider,
      });
      res.json(result);
    } catch (err) {
      logger.error('Lead email research failed', {
        channelId: parsed.data.channel.youtube_channel_id,
        error: err instanceof Error ? err.message : String(err),
      });
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Public email research failed.',
      });
    }
  });

  router.post('/qualification/evaluate', (req: AuthenticatedRequest, res) => {
    const uid = requireVerifiedUid(req);
    const suppliedOwner = (req.body as { channel?: { ownerId?: string } } | undefined)?.channel?.ownerId;
    if (!isOwnerAuthorized(uid, suppliedOwner)) {
      res.status(403).json({ error: 'Forbidden: cross-user qualification access denied.' });
      return;
    }
    const parsed = qualificationSchema.safeParse(req.body);
    if (!parsed.success || !parsed.data.channel) {
      res.status(400).json({ error: 'Invalid qualification evaluation payload.' });
      return;
    }
    const result = evaluateProspectQualification({
      channel: parsed.data.channel as ChannelRecord,
      research: (parsed.data.research ?? null) as EmailResearchRecord | null,
      isSuppressed: Boolean(parsed.data.isSuppressed),
      weights: parsed.data.weights,
    });
    res.json(result);
  });

  // ==================== PHASE 3 ROUTES: PROVIDERS, DURABLE SCHEDULER, REPLIES, SUPPRESSION ====================

  // ==================== ZOHO MAIL OAUTH 2.0 ROUTES (AUTHENTICATED) ====================

  router.get('/auth/zoho/status', (req: AuthenticatedRequest, res) => {
    const uid = requireVerifiedUid(req);
    res.json(zohoOAuth.getStatus(uid));
  });

  router.get('/auth/zoho/url', mutationLimiter, (req: AuthenticatedRequest, res) => {
    const uid = requireVerifiedUid(req);
    const existingOwner = zohoOAuth.getBundleOwnerId();
    if (existingOwner && existingOwner !== uid) {
      res.status(403).json({
        error: 'Forbidden: Zoho Mail OAuth connection is owned by another user.',
      });
      return;
    }
    const dc = typeof req.query.dc === 'string' ? req.query.dc : undefined;
    try {
      const result = zohoOAuth.buildAuthorizationUrl(dc, uid);
      res.json({
        url: result.url,
        redirect_uri: result.redirect_uri,
        dc: result.dc,
      });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Unable to create Zoho authorization URL.',
      });
    }
  });

  router.post('/auth/zoho/test', mutationLimiter, async (req: AuthenticatedRequest, res) => {
    const uid = requireVerifiedUid(req);
    const existingOwner = zohoOAuth.getBundleOwnerId();
    if (existingOwner && existingOwner !== uid) {
      res.status(403).json({
        ok: false,
        message: 'Forbidden: cannot test another user’s Zoho Mail connection.',
      });
      return;
    }
    const result = await zohoOAuth.verifyLiveConnection();
    res.status(result.ok ? 200 : 400).json({
      ok: result.ok,
      message: result.message,
      status: zohoOAuth.getStatus(uid),
    });
  });

  router.post('/auth/zoho/disconnect', mutationLimiter, async (req: AuthenticatedRequest, res) => {
    const uid = requireVerifiedUid(req);
    const existingOwner = zohoOAuth.getBundleOwnerId();
    if (existingOwner && existingOwner !== uid) {
      res.status(403).json({
        ok: false,
        message: 'Forbidden: cannot disconnect another user’s Zoho Mail connection.',
      });
      return;
    }
    const result = await zohoOAuth.disconnect();
    res.json({
      ok: result.ok,
      message: result.message,
      status: zohoOAuth.getStatus(uid),
    });
  });

  router.get('/providers/status', (_req, res) => {
    const active = providerRegistry.getActiveAdapter();
    const payload: EmailProvidersSummaryResponse = {
      active_provider_id: active ? active.id : null,
      providers: providerRegistry.listStatuses(),
      scheduler_running: scheduler.isRunning(),
      scheduler_state_file: scheduler.stateFilePath,
      unsubscribe_secret_configured: isUnsubscribeSecretConfigured(),
      zoho_encryption_key_configured: zohoOAuth.isEncryptionKeyConfigured(),
    };
    res.json(payload);
  });

  router.post('/providers/test', mutationLimiter, async (req: AuthenticatedRequest, res) => {
    const uid = requireVerifiedUid(req);
    const parsed = providerTestSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ ok: false, message: 'Invalid provider ID.' });
      return;
    }
    if (parsed.data.provider_id === 'zoho_mail') {
      const existingOwner = zohoOAuth.getBundleOwnerId();
      if (existingOwner && existingOwner !== uid) {
        res.status(403).json({
          ok: false,
          message: 'Forbidden: cannot test another user’s Zoho Mail provider.',
        });
        return;
      }
    }
    const adapter = providerRegistry.getAdapter(parsed.data.provider_id as EmailProviderId);
    if (!adapter) {
      res.status(404).json({ ok: false, message: `Provider "${parsed.data.provider_id}" not found.` });
      return;
    }
    const result = await adapter.verifyConnection();
    res.status(result.ok ? 200 : 400).json(result);
  });

  router.get('/outreach/scheduler/state', (req: AuthenticatedRequest, res) => {
    const uid = requireVerifiedUid(req);
    const requestedOwner =
      typeof req.query.ownerId === 'string' && req.query.ownerId.trim()
        ? req.query.ownerId.trim()
        : undefined;
    if (!isOwnerAuthorized(uid, requestedOwner)) {
      res.status(403).json({
        error: 'Forbidden: cannot query outreach scheduler state belonging to another user.',
      });
      return;
    }
    res.json({
      running: scheduler.isRunning(),
      config: scheduler.getConfig(),
      jobs: scheduler.listJobs(uid),
      followups: scheduler.listFollowups(uid),
      suppressions: scheduler.listSuppressions(uid),
    });
  });

  router.post('/outreach/scheduler/config', mutationLimiter, (req, res) => {
    const parsed = schedulerConfigSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid scheduler config.' });
      return;
    }
    const updated = scheduler.updateConfig(parsed.data);
    res.json({ config: updated });
  });

  router.post('/outreach/queue/enqueue', mutationLimiter, (req: AuthenticatedRequest, res) => {
    const uid = requireVerifiedUid(req);
    const parsed = enqueueEmailSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        accepted: false,
        reason: parsed.error.issues[0]?.message ?? 'Invalid queue enqueue payload.',
      });
      return;
    }
    if (!isOwnerAuthorized(uid, parsed.data.ownerId)) {
      res.status(403).json({
        accepted: false,
        error: 'Forbidden: cannot enqueue outreach emails under another user’s ownerId.',
      });
      return;
    }
    // Always bind ownerId to verified Firebase UID — never trust browser-supplied ownerId
    const result = scheduler.enqueueApprovedEmail({
      ...parsed.data,
      ownerId: uid,
    });
    res.status(result.accepted ? 200 : 400).json(result);
  });

  router.post('/outreach/queue/cancel', mutationLimiter, (req: AuthenticatedRequest, res) => {
    const uid = requireVerifiedUid(req);
    const parsed = jobActionSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid cancel job payload.' });
      return;
    }
    const existing = scheduler.getJob(parsed.data.job_id);
    if (existing && existing.ownerId !== uid) {
      res.status(403).json({ error: 'Forbidden: cannot cancel another user’s queue job.' });
      return;
    }
    const job = scheduler.cancelJob(parsed.data.job_id, parsed.data.reason);
    if (!job) {
      res.status(404).json({ error: 'Queue job not found or already sent.' });
      return;
    }
    res.json({ job });
  });

  router.post('/outreach/queue/retry', mutationLimiter, (req: AuthenticatedRequest, res) => {
    const uid = requireVerifiedUid(req);
    const parsed = jobActionSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid retry job payload.' });
      return;
    }
    const existing = scheduler.getJob(parsed.data.job_id);
    if (existing && existing.ownerId !== uid) {
      res.status(403).json({ error: 'Forbidden: cannot retry another user’s queue job.' });
      return;
    }
    const result = scheduler.retryFailedJob(parsed.data.job_id);
    res.status(result.ok ? 200 : 400).json(result);
  });

  router.post('/outreach/queue/tick', mutationLimiter, async (_req, res) => {
    const result = await scheduler.tick();
    res.json(result);
  });

  router.post('/outreach/campaign/pause', mutationLimiter, (req, res) => {
    const parsed = campaignToggleSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid campaign ID.' });
      return;
    }
    scheduler.pauseCampaign(parsed.data.campaign_id);
    res.json({ ok: true, config: scheduler.getConfig() });
  });

  router.post('/outreach/campaign/resume', mutationLimiter, (req, res) => {
    const parsed = campaignToggleSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid campaign ID.' });
      return;
    }
    scheduler.resumeCampaign(parsed.data.campaign_id);
    res.json({ ok: true, config: scheduler.getConfig() });
  });

  router.post('/outreach/replies/sync', mutationLimiter, async (req: AuthenticatedRequest, res) => {
    const uid = requireVerifiedUid(req);
    const parsed = replySyncSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ ok: false, replies: [], message: 'Invalid reply sync request.' });
      return;
    }
    if (parsed.data.provider_id === 'zoho_mail') {
      const existingOwner = zohoOAuth.getBundleOwnerId();
      if (existingOwner && existingOwner !== uid) {
        res.status(403).json({
          ok: false,
          replies: [],
          message: 'Forbidden: cannot sync another user’s Zoho Mail inbox.',
        });
        return;
      }
    }
    const adapter = providerRegistry.getAdapter(parsed.data.provider_id as EmailProviderId);
    if (!adapter || !adapter.syncReplies) {
      res.status(400).json({
        ok: false,
        replies: [],
        message: `Provider "${parsed.data.provider_id}" does not support automated inbox reply sync. Log incoming replies directly in Inbox & Replies.`,
      });
      return;
    }
    const result = await adapter.syncReplies(parsed.data.since_iso);
    res.status(result.ok ? 200 : 400).json(result);
  });

  router.post('/outreach/replies/record-stop', mutationLimiter, (req: AuthenticatedRequest, res) => {
    const uid = requireVerifiedUid(req);
    const parsed = recordReplyStopSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid reply stop payload.' });
      return;
    }
    if (!isOwnerAuthorized(uid, parsed.data.ownerId)) {
      res.status(403).json({
        error: 'Forbidden: cannot halt outreach belonging to another user.',
      });
      return;
    }
    const stopped = scheduler.recordReplyReceived({
      ownerId: uid,
      recipientEmail: parsed.data.recipient_email,
      suppressRecipient: parsed.data.suppress_recipient,
      reason: parsed.data.reason,
    });
    res.json({ ok: true, ...stopped });
  });

  router.get('/outreach/suppressions', (req: AuthenticatedRequest, res) => {
    const uid = requireVerifiedUid(req);
    const requestedOwner =
      typeof req.query.ownerId === 'string' && req.query.ownerId.trim()
        ? req.query.ownerId.trim()
        : undefined;
    if (!isOwnerAuthorized(uid, requestedOwner)) {
      res.status(403).json({
        error: 'Forbidden: cannot read suppressions belonging to another user.',
      });
      return;
    }
    res.json({ suppressions: scheduler.listSuppressions(uid) });
  });

  router.post('/outreach/suppressions/add', mutationLimiter, (req: AuthenticatedRequest, res) => {
    const uid = requireVerifiedUid(req);
    const parsed = addSuppressionSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid suppression payload.' });
      return;
    }
    if (!isOwnerAuthorized(uid, parsed.data.ownerId)) {
      res.status(403).json({
        error: 'Forbidden: cannot add suppression under another user’s ownerId.',
      });
      return;
    }
    const record = scheduler.addSuppression({
      ...parsed.data,
      ownerId: uid,
    });
    res.json({ ok: true, suppression: record });
  });

  // ==================== EXPORT ROUTES (PHASE 1 + PHASE 2/3) ====================

  router.post('/exports/csv', (req: AuthenticatedRequest, res) => {
    const uid = requireVerifiedUid(req);
    const parsed = exportChannelsSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid CSV export payload.' });
      return;
    }
    const channels = parsed.data.channels as ChannelRecord[];
    if (channels.some((c) => !isOwnerAuthorized(uid, c?.ownerId))) {
      res.status(403).json({ error: 'Forbidden: cannot export records belonging to another user.' });
      return;
    }
    const csv = generateLeadsCsv(channels);
    const stamp = new Date().toISOString().slice(0, 10);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="devzk-youtube-leads-${stamp}.csv"`);
    res.send(csv);
  });

  router.post('/exports/excel', async (req: AuthenticatedRequest, res) => {
    const uid = requireVerifiedUid(req);
    const parsed = exportChannelsSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid Excel export payload.' });
      return;
    }
    const channels = parsed.data.channels as ChannelRecord[];
    if (channels.some((c) => !isOwnerAuthorized(uid, c?.ownerId))) {
      res.status(403).json({ error: 'Forbidden: cannot export records belonging to another user.' });
      return;
    }
    try {
      const buffer = await generateLeadsExcelBuffer(channels);
      const stamp = new Date().toISOString().slice(0, 10);
      res.setHeader(
        'Content-Type',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
      );
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="devzk-youtube-leads-${stamp}.xlsx"`
      );
      res.send(buffer);
    } catch (err) {
      logger.error('Excel export failed', {
        error: err instanceof Error ? err.message : String(err),
      });
      res.status(500).json({ error: 'Failed to generate Excel workbook.' });
    }
  });

  router.post('/exports/research/csv', (req: AuthenticatedRequest, res) => {
    const uid = requireVerifiedUid(req);
    const parsed = exportResearchSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid research CSV export payload.' });
      return;
    }
    const rows = parsed.data.rows as Array<ResearchExportRow & { ownerId?: string }>;
    if (rows.some((r) => !isOwnerAuthorized(uid, r?.ownerId))) {
      res.status(403).json({ error: 'Forbidden: cannot export research rows belonging to another user.' });
      return;
    }
    const csv = generateResearchLeadsCsv(rows);
    const stamp = new Date().toISOString().slice(0, 10);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="devzk-prospects-outreach-${stamp}.csv"`);
    res.send(csv);
  });

  router.post('/exports/research/excel', async (req: AuthenticatedRequest, res) => {
    const uid = requireVerifiedUid(req);
    const parsed = exportResearchSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid research Excel export payload.' });
      return;
    }
    const rows = parsed.data.rows as Array<ResearchExportRow & { ownerId?: string }>;
    if (rows.some((r) => !isOwnerAuthorized(uid, r?.ownerId))) {
      res.status(403).json({ error: 'Forbidden: cannot export research rows belonging to another user.' });
      return;
    }
    try {
      const buffer = await generateResearchLeadsExcelBuffer(rows);
      const stamp = new Date().toISOString().slice(0, 10);
      res.setHeader(
        'Content-Type',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
      );
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="devzk-prospects-outreach-${stamp}.xlsx"`
      );
      res.send(buffer);
    } catch (err) {
      logger.error('Research Excel export failed', {
        error: err instanceof Error ? err.message : String(err),
      });
      res.status(500).json({ error: 'Failed to generate research Excel workbook.' });
    }
  });

  return router;
}
