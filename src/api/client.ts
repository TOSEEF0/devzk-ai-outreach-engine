import { auth } from '../firebase/firebase.ts';
import type {
  BackendDiscoveryWorkerJob,
  ChannelRecord,
  ClassifyReplyRequest,
  ClassifyReplyResponse,
  DiscoveryCampaignConfigSnapshot,
  DiscoveryPipelineCounters,
  DiscoverStepRequest,
  DiscoverStepResponse,
  EmailProviderId,
  EmailProvidersSummaryResponse,
  EmailResearchRecord,
  GeminiBackendStatus,
  GeminiDiagnosticCode,
  GenerateDraftRequest,
  GenerateDraftResponse,
  LeadResearchRequest,
  LeadResearchResponse,
  PlannedQueryItem,
  ProspectQualificationResult,
  QuotaEstimate,
  ResearchExportRow,
  ScoringWeights,
  SupportedGeminiModel,
  SuppressionReason,
  YoutubeBackendStatus,
  YoutubeDiagnoseResponse,
  YoutubeDiagnosticCategory,
  YoutubeGoogleErrorDetail,
  ZohoDataCenter,
  ZohoOAuthStatusResponse,
} from '../../shared/types.ts';

export type NavSection =
  | 'dashboard'
  | 'lead-discovery'
  | 'email-research'
  | 'qualified-leads'
  | 'email-drafts'
  | 'campaigns'
  | 'sending-queue'
  | 'inbox-replies'
  | 'crm-pipeline'
  | 'analytics'
  | 'suppression-list'
  | 'settings';

export interface PreviewRequest {
  niche: string;
  hashtags: string[];
  keywords: string[];
  cities: string[];
  no_geo_restriction: boolean;
  requested_lead_count: number;
  max_pages_per_query: number;
  max_queries_per_campaign: number;
  daily_quota_limit: number;
  quota_used_today: number;
}

export interface PreviewResponse {
  planned_queries: PlannedQueryItem[];
  quota_estimate: QuotaEstimate;
}

export interface SchedulerStateResponse {
  running: boolean;
  config: {
    daily_send_limit: number;
    min_delay_between_sends_sec: number;
    sending_window_start_hour: number;
    sending_window_end_hour: number;
    sending_timezone: string;
    paused_campaign_ids: string[];
    global_paused: boolean;
  };
  jobs: Array<{
    id: string;
    ownerId: string;
    channelDocId: string;
    youtube_channel_id: string;
    channel_name: string;
    campaign_id: string | null;
    recipient_email: string;
    recipient_normalized: string;
    sender_account: string;
    provider_id: EmailProviderId;
    subject: string;
    body: string;
    followup_step: number;
    parent_queue_id: string | null;
    idempotency_key: string;
    approval_status: 'pending_approval' | 'approved' | 'rejected';
    status: string;
    scheduled_at: string;
    sent_at: string | null;
    provider_message_id: string | null;
    thread_id: string | null;
    error_message: string | null;
    retry_count: number;
    max_retries: number;
    created_at: string;
    updated_at: string;
  }>;
  followups: Array<{
    id: string;
    ownerId: string;
    channelDocId: string;
    campaign_id: string | null;
    initial_queue_id: string;
    recipient_email: string;
    recipient_normalized: string;
    step_number: number;
    subject: string;
    body: string;
    delay_days: number;
    scheduled_for: string;
    status: 'scheduled' | 'queued' | 'sent' | 'stopped' | 'cancelled';
    stop_reason: string | null;
    created_at: string;
    updated_at: string;
  }>;
  suppressions: Array<{
    email: string;
    email_normalized: string;
    reason: SuppressionReason;
    source: string;
    notes: string;
    campaign_id: string | null;
    channelDocId: string | null;
    created_at: string;
  }>;
}

async function getFirebaseAuthHeader(forceRefresh = false): Promise<Record<string, string>> {
  if (typeof auth.authStateReady === 'function') {
    await auth.authStateReady();
  }
  const currentUser = auth.currentUser;
  if (!currentUser) {
    throw new Error('Authentication required. Please sign in with your Google account.');
  }
  const idToken = (await currentUser.getIdToken(forceRefresh))?.trim();
  if (!idToken || idToken.split('.').length !== 3) {
    throw new Error('Authentication session expired. Please sign in again with your Google account.');
  }
  return {
    Authorization: `Bearer ${idToken}`,
  };
}

async function authenticatedFetch(url: string, init?: RequestInit): Promise<Response> {
  const authHeader = await getFirebaseAuthHeader(false);
  let response = await fetch(url, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers ?? {}),
      ...authHeader,
    },
  });

  // Retry once with a refreshed Firebase ID token if the token expired mid-session
  if (response.status === 401 && auth.currentUser) {
    const freshHeader = await getFirebaseAuthHeader(true);
    response = await fetch(url, {
      ...init,
      headers: {
        'Content-Type': 'application/json',
        ...(init?.headers ?? {}),
        ...freshHeader,
      },
    });
  }

  return response;
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await authenticatedFetch(url, init);

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message =
      (data as { error?: string; message?: string; reason?: string }).error ||
      (data as { message?: string }).message ||
      (data as { reason?: string }).reason ||
      `Request failed (${response.status})`;
    throw new Error(message);
  }
  return data as T;
}

function triggerBrowserDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

export const api = {
  // ---- Phase 1: YouTube Discovery ----
  getYoutubeStatus: (browserResearchEnabled = false) =>
    requestJson<YoutubeBackendStatus>(
      `/api/youtube/status?browser_research=${browserResearchEnabled ? 'true' : 'false'}`
    ),

  setYoutubeKey: (apiKey: string | null) =>
    requestJson<YoutubeBackendStatus>('/api/youtube/key', {
      method: 'POST',
      body: JSON.stringify({ api_key: apiKey }),
    }),

  testYoutubeConnection: async (): Promise<{
    ok: boolean;
    message: string;
    quota_cost?: number;
    diagnostic_code?: string;
    diagnostic_category?: YoutubeDiagnosticCategory;
    corrective_action?: string;
    is_quota_exceeded?: boolean;
    google_error?: YoutubeGoogleErrorDetail;
  }> => {
    const response = await authenticatedFetch('/api/youtube/test', { method: 'POST' });
    const data = (await response.json().catch(() => ({}))) as Partial<YoutubeDiagnoseResponse> & {
      error?: string;
    };
    return {
      ok: Boolean(response.ok && data.ok),
      message: data.message || data.error || `YouTube API test failed (${response.status}).`,
      quota_cost: data.quota_cost,
      diagnostic_code: data.diagnostic_code,
      diagnostic_category: data.diagnostic_category,
      corrective_action: data.corrective_action,
      is_quota_exceeded: data.is_quota_exceeded,
      google_error: data.google_error,
    };
  },

  diagnoseYoutubeConnection: async (
    source: 'active' | 'env' = 'active'
  ): Promise<YoutubeDiagnoseResponse> => {
    const url =
      source === 'env' ? '/api/youtube/diagnose?source=env' : '/api/youtube/diagnose';
    const response = await authenticatedFetch(url, { method: 'GET' });
    const data = (await response.json().catch(() => ({}))) as Partial<YoutubeDiagnoseResponse> & {
      error?: string;
    };
    return {
      ok: Boolean(response.ok && data.ok),
      endpoint: data.endpoint ?? 'youtube/v3/i18nRegions.list',
      http_status: data.http_status ?? response.status,
      quota_cost: data.quota_cost ?? 0,
      regions_count: data.regions_count,
      message: data.message || data.error || `YouTube diagnostic failed (${response.status}).`,
      expected_gcp_project: data.expected_gcp_project ?? {
        project_id: '',
        project_number: '',
      },
      key_diagnostics: data.key_diagnostics ?? {
        configured: false,
        source: 'none',
        looks_like_google_api_key: false,
        has_internal_whitespace: false,
      },
      diagnostic_code: data.diagnostic_code,
      diagnostic_category: data.diagnostic_category,
      corrective_action: data.corrective_action,
      is_quota_exceeded: data.is_quota_exceeded,
      google_error: data.google_error,
    };
  },

  previewCampaign: (input: PreviewRequest) =>
    requestJson<PreviewResponse>('/api/youtube/preview', {
      method: 'POST',
      body: JSON.stringify(input),
    }),

  executeDiscoverStep: (payload: DiscoverStepRequest) =>
    requestJson<DiscoverStepResponse>('/api/youtube/discover-step', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  // ---- Persistent Server-Side Background Discovery Worker ----
  getBackendDiscoveryState: () =>
    requestJson<{ jobs: BackendDiscoveryWorkerJob[] }>('/api/discovery/jobs/state'),

  startBackendDiscoveryJob: (payload: {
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
    knownYoutubeIds: string[];
    contactedYoutubeIds: string[];
    startedAt?: string | null;
  }) =>
    requestJson<{ job: BackendDiscoveryWorkerJob }>('/api/discovery/jobs/start', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  pauseBackendDiscoveryJob: (jobId: string) =>
    requestJson<{ job: BackendDiscoveryWorkerJob }>(
      `/api/discovery/jobs/${encodeURIComponent(jobId)}/pause`,
      { method: 'POST' }
    ),

  resumeBackendDiscoveryJob: (jobId: string) =>
    requestJson<{ job: BackendDiscoveryWorkerJob }>(
      `/api/discovery/jobs/${encodeURIComponent(jobId)}/resume`,
      { method: 'POST' }
    ),

  stopBackendDiscoveryJob: (jobId: string) =>
    requestJson<{ job: BackendDiscoveryWorkerJob }>(
      `/api/discovery/jobs/${encodeURIComponent(jobId)}/stop`,
      { method: 'POST' }
    ),

  ackBackendDiscoverySync: (
    jobId: string,
    payload: {
      syncedChannelIds: string[];
      syncedHistoryIds: string[];
      syncedQuotaDelta: number;
    }
  ) =>
    requestJson<{ job: BackendDiscoveryWorkerJob }>(
      `/api/discovery/jobs/${encodeURIComponent(jobId)}/ack-sync`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      }
    ),

  // ---- Phase 2: Public Email Research & Gemini Personalization ----
  getGeminiStatus: () => requestJson<GeminiBackendStatus>('/api/gemini/status'),

  testGeminiConnection: async (
    model: SupportedGeminiModel
  ): Promise<{
    ok: boolean;
    model: string;
    message: string;
    diagnostic_code?: GeminiDiagnosticCode;
    corrective_action?: string;
  }> => {
    const response = await authenticatedFetch('/api/gemini/test', {
      method: 'POST',
      body: JSON.stringify({ model }),
    });
    const data = (await response.json().catch(() => ({}))) as {
      ok?: boolean;
      model?: string;
      message?: string;
      error?: string;
      diagnostic_code?: GeminiDiagnosticCode;
      corrective_action?: string;
    };
    return {
      ok: Boolean(response.ok && data.ok),
      model: data.model ?? model,
      message: data.message || data.error || `Gemini API test failed (${response.status}).`,
      diagnostic_code: data.diagnostic_code,
      corrective_action: data.corrective_action,
    };
  },

  researchLead: (payload: LeadResearchRequest) =>
    requestJson<LeadResearchResponse>('/api/research/lead', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  generatePersonalizedDraft: (payload: GenerateDraftRequest) =>
    requestJson<GenerateDraftResponse>('/api/gemini/generate-draft', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  classifyReply: (payload: ClassifyReplyRequest) =>
    requestJson<ClassifyReplyResponse>('/api/gemini/classify-reply', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  evaluateQualification: (payload: {
    channel: ChannelRecord;
    research?: EmailResearchRecord | null;
    isSuppressed?: boolean;
    weights?: Partial<ScoringWeights>;
  }) =>
    requestJson<ProspectQualificationResult>('/api/qualification/evaluate', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  // ---- Phase 3: Providers, Zoho Mail OAuth 2.0, Durable Queue, Replies & Suppression ----
  getZohoAuthStatus: () => requestJson<ZohoOAuthStatusResponse>('/api/auth/zoho/status'),

  getZohoAuthUrl: (dc?: ZohoDataCenter) =>
    requestJson<{ url: string; redirect_uri: string; dc: ZohoDataCenter }>(
      dc ? `/api/auth/zoho/url?dc=${encodeURIComponent(dc)}` : '/api/auth/zoho/url'
    ),

  testZohoConnection: () =>
    requestJson<{ ok: boolean; message: string; status: ZohoOAuthStatusResponse }>(
      '/api/auth/zoho/test',
      { method: 'POST' }
    ),

  disconnectZoho: () =>
    requestJson<{ ok: boolean; message: string; status: ZohoOAuthStatusResponse }>(
      '/api/auth/zoho/disconnect',
      { method: 'POST' }
    ),

  getProvidersStatus: () => requestJson<EmailProvidersSummaryResponse>('/api/providers/status'),

  testEmailProvider: (providerId: EmailProviderId) =>
    requestJson<{ ok: boolean; message: string }>('/api/providers/test', {
      method: 'POST',
      body: JSON.stringify({ provider_id: providerId }),
    }),

  getSchedulerState: (ownerId?: string) =>
    requestJson<SchedulerStateResponse>(
      ownerId
        ? `/api/outreach/scheduler/state?ownerId=${encodeURIComponent(ownerId)}`
        : '/api/outreach/scheduler/state'
    ),

  updateSchedulerConfig: (config: {
    daily_send_limit?: number;
    min_delay_between_sends_sec?: number;
    sending_window_start_hour?: number;
    sending_window_end_hour?: number;
    sending_timezone?: string;
    global_paused?: boolean;
  }) =>
    requestJson<{ config: SchedulerStateResponse['config'] }>('/api/outreach/scheduler/config', {
      method: 'POST',
      body: JSON.stringify(config),
    }),

  enqueueApprovedEmail: (payload: {
    id: string;
    ownerId: string;
    channelDocId: string;
    youtube_channel_id: string;
    channel_name: string;
    campaign_id: string | null;
    recipient_email: string;
    sender_account: string;
    provider_id: EmailProviderId;
    subject: string;
    body: string;
    followup_step?: number;
    parent_queue_id?: string | null;
    idempotency_key: string;
    approval_status: 'pending_approval' | 'approved' | 'rejected';
    scheduled_at?: string | null;
    allow_recontact_same_lead?: boolean;
    followups?: Array<{
      id: string;
      step_number: number;
      delay_days: number;
      subject: string;
      body: string;
    }>;
  }) =>
    requestJson<{ accepted: boolean; reason?: string; job?: unknown; followups?: unknown[] }>(
      '/api/outreach/queue/enqueue',
      {
        method: 'POST',
        body: JSON.stringify(payload),
      }
    ),

  cancelQueueJob: (jobId: string, reason?: string) =>
    requestJson<{ job: unknown }>('/api/outreach/queue/cancel', {
      method: 'POST',
      body: JSON.stringify({ job_id: jobId, reason }),
    }),

  retryQueueJob: (jobId: string) =>
    requestJson<{ ok: boolean; job?: unknown; reason?: string }>('/api/outreach/queue/retry', {
      method: 'POST',
      body: JSON.stringify({ job_id: jobId }),
    }),

  runSchedulerTick: () =>
    requestJson<{ dispatchedJobId: string | null; status: string; reason?: string }>(
      '/api/outreach/queue/tick',
      { method: 'POST' }
    ),

  pauseCampaignOutreach: (campaignId: string) =>
    requestJson<{ ok: boolean }>('/api/outreach/campaign/pause', {
      method: 'POST',
      body: JSON.stringify({ campaign_id: campaignId }),
    }),

  resumeCampaignOutreach: (campaignId: string) =>
    requestJson<{ ok: boolean }>('/api/outreach/campaign/resume', {
      method: 'POST',
      body: JSON.stringify({ campaign_id: campaignId }),
    }),

  syncProviderReplies: (providerId: EmailProviderId, sinceIso?: string) =>
    requestJson<{
      ok: boolean;
      replies: Array<{
        message_id: string;
        thread_id: string | null;
        from_email: string;
        to_email: string;
        subject: string;
        body_text: string;
        received_at: string;
      }>;
      message: string;
    }>('/api/outreach/replies/sync', {
      method: 'POST',
      body: JSON.stringify({ provider_id: providerId, since_iso: sinceIso }),
    }),

  recordReplyStopInScheduler: (payload: {
    recipient_email: string;
    suppress_recipient: boolean;
    reason?: string;
  }) =>
    requestJson<{ ok: boolean; stoppedFollowups: number; cancelledQueued: number }>(
      '/api/outreach/replies/record-stop',
      {
        method: 'POST',
        body: JSON.stringify(payload),
      }
    ),

  addServerSuppression: (payload: {
    email: string;
    reason: SuppressionReason;
    source: string;
    notes: string;
    campaign_id?: string | null;
    channelDocId?: string | null;
  }) =>
    requestJson<{ ok: boolean }>('/api/outreach/suppressions/add', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  // ---- Exports ----
  exportLeads: async (format: 'csv' | 'excel', channels: ChannelRecord[]): Promise<void> => {
    const response = await authenticatedFetch(`/api/exports/${format}`, {
      method: 'POST',
      body: JSON.stringify({ channels }),
    });
    if (!response.ok) {
      const errData = await response.json().catch(() => ({}));
      throw new Error((errData as { error?: string }).error || 'Export failed.');
    }
    const blob = await response.blob();
    const ext = format === 'csv' ? 'csv' : 'xlsx';
    triggerBrowserDownload(blob, `devzk-youtube-leads-${new Date().toISOString().slice(0, 10)}.${ext}`);
  },

  exportResearchLeads: async (format: 'csv' | 'excel', rows: ResearchExportRow[]): Promise<void> => {
    const response = await authenticatedFetch(`/api/exports/research/${format}`, {
      method: 'POST',
      body: JSON.stringify({ rows }),
    });
    if (!response.ok) {
      const errData = await response.json().catch(() => ({}));
      throw new Error((errData as { error?: string }).error || 'Research export failed.');
    }
    const blob = await response.blob();
    const ext = format === 'csv' ? 'csv' : 'xlsx';
    triggerBrowserDownload(
      blob,
      `devzk-prospects-outreach-${new Date().toISOString().slice(0, 10)}.${ext}`
    );
  },
};
