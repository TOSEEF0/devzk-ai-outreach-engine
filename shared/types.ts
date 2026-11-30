export type LocationEvidenceType =
  | 'channel_reported_country'
  | 'public_business_location'
  | 'search_location_context'
  | 'unknown';

export type DiscoverySource =
  | 'youtube_api_v3'
  | 'public_page_research'
  | 'web_search_provider';

export type ResearchStatus =
  | 'discovered'
  | 'enriched'
  | 'qualified'
  | 'below_threshold'
  | 'contacted';

export type CampaignStatus =
  | 'draft'
  | 'running'
  | 'paused'
  | 'completed'
  | 'stopped'
  | 'failed'
  | 'quota_exhausted';

export type JobStatus =
  | 'pending'
  | 'running'
  | 'paused'
  | 'completed'
  | 'stopped'
  | 'failed'
  | 'quota_exhausted';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export type UploadActivityPreference =
  | 'any'
  | 'last_30_days'
  | 'last_90_days'
  | 'last_180_days'
  | 'last_365_days';

// ==================== PHASE 2 TYPES ====================

export type SupportedGeminiModel = 'gemini-4-hydrogen' | 'gemini-3.1-flash-lite';

export type EmailSourceType = 'youtube' | 'official_website' | 'public_web_page';

export type EmailValidationStatus =
  | 'Publicly Found'
  | 'Syntax Valid'
  | 'Domain Valid'
  | 'MX Available'
  | 'Needs Review'
  | 'Invalid'
  | 'Duplicate'
  | 'Not Found';

export type EmailConfidenceLevel = 'high' | 'medium' | 'low' | 'none';

export type LeadResearchProgressStatus =
  | 'pending'
  | 'in_progress'
  | 'completed'
  | 'failed'
  | 'skipped_dnc';

export type DraftStatus =
  | 'not_generated'
  | 'generated'
  | 'needs_manual_review'
  | 'edited'
  | 'failed';

export type ResearchJobMode =
  | 'all'
  | 'selected'
  | 'without_email'
  | 'retry_failed'
  | 'drafts_only';

export type ResearchJobStatus =
  | 'pending'
  | 'running'
  | 'paused'
  | 'completed'
  | 'cancelled'
  | 'failed';

export interface PlannedQueryItem {
  query: string;
  searchType: 'video' | 'channel';
  source: DiscoverySource;
  order?: 'relevance' | 'date' | 'viewCount';
  videoDuration?: 'any' | 'medium' | 'long';
}

export interface ScoreBreakdown {
  total: number;
  max_score: 100;
  niche_relevance: {
    points: number;
    max: 30;
    reason: string;
  };
  keyword_hashtag_relevance: {
    points: number;
    max: 20;
    reason: string;
    matched_terms: string[];
  };
  subscriber_match: {
    points: number;
    max: 15;
    reason: string;
  };
  activity: {
    points: number;
    max: 15;
    reason: string;
  };
  long_form_opportunity: {
    points: number;
    max: 20;
    reason: string;
  };
}

export interface LocationEvidenceDetail {
  type: LocationEvidenceType;
  reported_country: string | null;
  stated_business_location: string | null;
  search_context_country: string | null;
  search_context_cities: string[];
  summary: string;
}

export interface ChannelRecord {
  id: string;
  ownerId?: string;
  youtube_channel_id: string;
  channel_name: string;
  channel_url: string;
  custom_url: string | null;
  description: string;
  subscriber_count: number | null;
  hidden_subscriber_count: boolean;
  video_count: number;
  view_count: number;
  reported_country: string | null;
  location_evidence_type: LocationEvidenceType;
  location_evidence: LocationEvidenceDetail;
  channel_created_at: string | null;
  last_upload_date: string | null;
  recent_long_form_videos: number;
  avg_recent_video_duration_sec: number | null;
  niche: string;
  relevance_score: number;
  score_explanation: ScoreBreakdown | null;
  discovery_source: DiscoverySource;
  research_status: ResearchStatus;
  public_website_url: string | null;
  previously_contacted: boolean;
  do_not_contact?: boolean;
  crm_stage?: CrmStage;
  qualification_score?: number | null;
  lead_category?: LeadCategory | null;
  qualification_breakdown?: ProspectQualificationResult | null;
  crm_notes?: string;
  matched_subscriber_filter: boolean;
  campaign_ids: string[];
  discovered_at: string;
  last_updated_at: string;
}

export interface DiscoveredChannelPayload {
  youtube_channel_id: string;
  channel_name: string;
  channel_url: string;
  custom_url: string | null;
  description: string;
  subscriber_count: number | null;
  hidden_subscriber_count: boolean;
  video_count: number;
  view_count: number;
  reported_country: string | null;
  location_evidence_type: LocationEvidenceType;
  location_evidence: LocationEvidenceDetail;
  channel_created_at: string | null;
  last_upload_date: string | null;
  recent_long_form_videos: number;
  avg_recent_video_duration_sec: number | null;
  niche: string;
  relevance_score: number;
  score_explanation: ScoreBreakdown;
  discovery_source: DiscoverySource;
  research_status: ResearchStatus;
  public_website_url: string | null;
  matched_subscriber_filter: boolean;
}

export interface DiscoveryCampaignRecord {
  id: string;
  ownerId: string;
  campaign_name: string;
  niche: string;
  hashtags: string[];
  keywords: string[];
  country: string | null;
  cities: string[];
  no_geo_restriction: boolean;
  minimum_subscribers: number;
  maximum_subscribers: number | null;
  include_hidden_subscribers: boolean;
  requested_lead_count: number;
  discovered_count: number;
  upload_activity_preference: UploadActivityPreference;
  min_public_videos: number;
  require_niche_match: boolean;
  strict_country_match?: boolean;
  exclude_previously_discovered: boolean;
  exclude_previously_contacted: boolean;
  status: CampaignStatus;
  outreach_paused?: boolean;
  daily_send_limit?: number;
  followup_enabled?: boolean;
  followup_1_days?: number;
  followup_2_days?: number;
  email_tone?: EmailTone;
  created_at: string;
  updated_at: string;
}

export interface DiscoveryPipelineCounters {
  raw_search_results: number;
  extracted_channel_ids: number;
  unique_channel_ids: number;
  enriched_channels: number;
  passed_subscriber_filter: number;
  passed_geography_filter: number;
  passed_activity_filter: number;
  passed_niche_filter: number;
  leads_saved: number;
}

export interface DiscoveryRejectionSample {
  channel_id: string;
  channel_name: string;
  stage: 'dedup' | 'subscribers' | 'min_videos' | 'geography' | 'activity' | 'niche';
  reason: string;
}

export interface DiscoveryQuotaBreakdown {
  search_units: number;
  channels_units: number;
  playlist_items_units: number;
  videos_units: number;
}

export interface DiscoveryCampaignConfigSnapshot {
  niche: string;
  hashtags: string[];
  keywords: string[];
  country: string | null;
  cities: string[];
  no_geo_restriction: boolean;
  strict_country_match: boolean;
  minimum_subscribers: number;
  maximum_subscribers: number | null;
  include_hidden_subscribers: boolean;
  requested_lead_count: number;
  upload_activity_preference: UploadActivityPreference;
  min_public_videos: number;
  require_niche_match: boolean;
  exclude_previously_discovered: boolean;
  exclude_previously_contacted: boolean;
}

export interface DiscoveryJobRecord {
  id: string;
  ownerId: string;
  campaign_id: string;
  campaign_name: string;
  current_query: string | null;
  query_queue: PlannedQueryItem[];
  total_planned_queries: number;
  current_query_index: number;
  next_page_token: string | null;
  current_page_number: number;
  completed_queries: number;
  pages_processed: number;
  channels_discovered: number;
  duplicates_skipped: number;
  filtered_out_count: number;
  quota_used: number;
  estimated_remaining_queries: number;
  status: JobStatus;
  error_message: string | null;
  pipeline_counters?: DiscoveryPipelineCounters | null;
  rejection_reasons?: Record<string, number> | null;
  campaign_config?: DiscoveryCampaignConfigSnapshot | null;
  started_at: string | null;
  completed_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface SearchHistoryRecord {
  id: string;
  ownerId: string;
  campaign_id: string;
  job_id: string;
  search_query: string;
  search_type: 'video' | 'channel';
  search_source: DiscoverySource;
  page_number: number;
  results_found: number;
  quota_cost: number;
  execution_status: 'success' | 'empty' | 'error' | 'quota_exceeded';
  error_message: string | null;
  created_at: string;
}

export interface UserSettingsRecord {
  ownerId: string;
  dailyQuotaLimit: number;
  quotaUsageDate: string;
  quotaUsedToday: number;
  browserResearchEnabled: boolean;
  maxPagesPerQuery: number;
  maxQueriesPerCampaign: number;
  qualifiedScoreThreshold: number;
  lastConnectivityCheckAt: string | null;
  geminiModel?: SupportedGeminiModel;
  businessWebsite?: string | null;
  researchBatchSize?: number;
  researchDelayMs?: number;
  defaultResearchDepth?: ResearchDepth;
  defaultEmailTone?: EmailTone;
  dailySendLimit?: number;
  minDelayBetweenSendsSec?: number;
  sendingWindowStartHour?: number;
  sendingWindowEndHour?: number;
  sendingTimezone?: string;
  followup1Days?: number;
  followup2Days?: number;
  scoringWeights?: ScoringWeights;
  geminiCallsUsed?: number;
}

export interface CreateCampaignInput {
  campaign_name: string;
  niche: string;
  hashtags: string[];
  keywords: string[];
  country: string | null;
  cities: string[];
  no_geo_restriction: boolean;
  minimum_subscribers: number;
  maximum_subscribers: number | null;
  include_hidden_subscribers: boolean;
  requested_lead_count: number;
  upload_activity_preference: UploadActivityPreference;
  min_public_videos: number;
  require_niche_match: boolean;
  strict_country_match?: boolean;
  exclude_previously_discovered: boolean;
  exclude_previously_contacted: boolean;
  auto_start?: boolean;
}

export interface QuotaEstimate {
  planned_queries: number;
  max_pages_per_query: number;
  estimated_search_calls: number;
  estimated_channel_batch_calls: number;
  estimated_video_check_calls: number;
  estimated_total_units: number;
  daily_quota_limit: number;
  quota_used_today: number;
  quota_remaining_today: number;
  warning: string | null;
}

export interface ProviderIntegrationStatus {
  id: DiscoverySource;
  name: string;
  status: 'configured' | 'available' | 'disabled' | 'not_configured';
  summary: string;
  setup_instructions: string;
}

export type YoutubeDiagnosticCategory =
  | 'api_disabled'
  | 'api_restriction'
  | 'referrer_restriction'
  | 'ip_restriction'
  | 'invalid_key'
  | 'quota_exceeded'
  | 'project_permission'
  | 'network_error';

export interface YoutubeKeyDiagnostics {
  configured: boolean;
  source: 'environment' | 'session_memory' | 'none';
  env_configured?: boolean;
  session_override_active?: boolean;
  looks_like_google_api_key: boolean;
  has_internal_whitespace: boolean;
}

export interface YoutubeGoogleErrorDetail {
  http_status: number;
  google_status: string | null;
  reason: string;
  error_info_reason: string | null;
  domain: string | null;
  service: string | null;
  consumer_project: string | null;
  raw_message: string;
}

export interface YoutubeDiagnoseResponse {
  ok: boolean;
  endpoint: string;
  http_status: number;
  quota_cost: number;
  regions_count?: number;
  message: string;
  expected_gcp_project: {
    project_id: string;
    project_number: string;
  };
  key_diagnostics: YoutubeKeyDiagnostics;
  diagnostic_code?: string;
  diagnostic_category?: YoutubeDiagnosticCategory;
  corrective_action?: string;
  is_quota_exceeded?: boolean;
  google_error?: YoutubeGoogleErrorDetail;
}

export interface YoutubeBackendStatus {
  youtube_api_configured: boolean;
  youtube_api_source: 'environment' | 'session_memory' | 'none';
  youtube_api_masked: string | null;
  key_diagnostics?: YoutubeKeyDiagnostics;
  playwright_available: boolean;
  providers: ProviderIntegrationStatus[];
}

export interface DiscoverStepRequest {
  query: string;
  search_type: 'video' | 'channel';
  page_token: string | null;
  order?: 'relevance' | 'date' | 'viewCount';
  video_duration?: 'any' | 'medium' | 'long';
  campaign: {
    niche: string;
    hashtags: string[];
    keywords: string[];
    country: string | null;
    cities: string[];
    no_geo_restriction: boolean;
    minimum_subscribers: number;
    maximum_subscribers: number | null;
    include_hidden_subscribers: boolean;
    upload_activity_preference: UploadActivityPreference;
    min_public_videos: number;
    require_niche_match: boolean;
    strict_country_match?: boolean;
    exclude_previously_discovered: boolean;
    exclude_previously_contacted: boolean;
  };
  skip_youtube_channel_ids: string[];
  contacted_youtube_channel_ids: string[];
  browser_research_enabled: boolean;
  qualified_score_threshold: number;
  remaining_quota_units: number;
}

export interface DiscoverStepResponse {
  channels: DiscoveredChannelPayload[];
  next_page_token: string | null;
  raw_results_count: number;
  duplicates_skipped: number;
  filtered_out_count: number;
  quota_cost: number;
  quota_exceeded: boolean;
  error_message: string | null;
  pipeline_counters?: DiscoveryPipelineCounters;
  rejection_reasons?: Record<string, number>;
  rejection_samples?: DiscoveryRejectionSample[];
  quota_breakdown?: DiscoveryQuotaBreakdown;
  youtube_region_code_used?: string | null;
}

export interface WorkerSearchHistoryItem {
  id: string;
  campaignId: string;
  jobId: string;
  searchQuery: string;
  searchType: 'video' | 'channel';
  pageNumber: number;
  resultsFound: number;
  quotaCost: number;
  executionStatus: 'success' | 'empty' | 'error' | 'quota_exceeded';
  errorMessage: string | null;
  createdAt: string;
}

export interface BackendDiscoveryWorkerJob {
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
  startedAt: string | null;
  completedAt: string | null;
  updatedAt: string;
  activelyRunning: boolean;
}

// ==================== PHASE 2 PERSISTENT RECORDS ====================

export interface EmailValidationDetail {
  id: string;
  ownerId: string;
  channelDocId: string;
  emailDocId: string;
  email: string;
  syntax_valid: boolean;
  domain_valid: boolean;
  mx_available: boolean;
  mx_records: string[];
  is_disposable: boolean;
  is_duplicate: boolean;
  smtp_checked: boolean;
  validation_status: EmailValidationStatus;
  notes: string;
  validated_at: string;
  updated_at: string;
}

export interface DiscoveredEmailRecord {
  id: string;
  ownerId: string;
  channelDocId: string;
  youtube_channel_id: string;
  channel_name: string;
  email: string;
  email_normalized: string;
  source_url: string;
  source_type: EmailSourceType;
  validation_status: EmailValidationStatus;
  confidence_level: EmailConfidenceLevel;
  research_notes: string;
  is_primary: boolean;
  discovered_at: string;
  updated_at: string;
}

export interface EmailResearchRecord {
  id: string; // matches channelDocId ({ownerId}_{youtube_channel_id})
  ownerId: string;
  channelDocId: string;
  youtube_channel_id: string;
  channel_name: string;
  official_website_url: string | null;
  contact_page_urls: string[];
  public_business_summary: string;
  recent_video_titles: string[];
  recent_video_descriptions: string[];
  primary_email: string | null;
  primary_email_source_url: string | null;
  primary_email_source_type: EmailSourceType | null;
  primary_validation_status: EmailValidationStatus;
  emails_found_count: number;
  sources_checked: string[];
  research_progress: LeadResearchProgressStatus;
  retry_count: number;
  error_message: string | null;
  research_notes: string;
  last_researched_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface PersonalizedDraftRecord {
  id: string; // matches channelDocId ({ownerId}_{youtube_channel_id})
  ownerId: string;
  channelDocId: string;
  youtube_channel_id: string;
  channel_name: string;
  model_used: string;
  tone?: EmailTone;
  subject: string;
  greeting: string;
  opening: string;
  observation: string;
  editing_opportunity?: string;
  service_intro: string;
  cta: string;
  closing: string;
  body: string;
  followup_subject?: string;
  followup_body?: string;
  draft_status: DraftStatus;
  approval_status?: ApprovalStatus;
  needs_manual_personalization: boolean;
  personalization_notes: string;
  fact_basis: string[];
  version: number;
  error_message: string | null;
  created_at: string;
  updated_at: string;
}

export interface ResearchJobRecord {
  id: string;
  ownerId: string;
  mode: ResearchJobMode;
  lead_ids: string[];
  total_leads: number;
  current_index: number;
  processed_count: number;
  emails_found_count: number;
  drafts_generated_count: number;
  failed_count: number;
  batch_size: number;
  delay_ms: number;
  generate_drafts: boolean;
  gemini_model: SupportedGeminiModel;
  status: ResearchJobStatus;
  current_channel_name: string | null;
  error_message: string | null;
  started_at: string | null;
  completed_at: string | null;
  created_at: string;
  updated_at: string;
}

// ==================== PHASE 2 API PAYLOADS ====================

export type GeminiDiagnosticCode =
  | 'missing_key'
  | 'unsupported_credential_type'
  | 'invalid_key'
  | 'quota_exceeded'
  | 'model_unavailable'
  | 'permission_denied'
  | 'upstream_error';

export interface GeminiKeyDiagnostics {
  configured: boolean;
  key_format:
    | 'standard_google_api_key'
    | 'aq_express_or_vertex_token'
    | 'oauth_access_token'
    | 'unknown'
    | 'missing';
  has_internal_whitespace: boolean;
}

export interface GeminiBackendStatus {
  gemini_api_configured: boolean;
  key_diagnostics?: GeminiKeyDiagnostics;
  supported_models: Array<{
    id: SupportedGeminiModel;
    label: string;
    tier: 'free_tier_supported';
    description: string;
  }>;
  default_model: SupportedGeminiModel;
  notice: string;
}

export interface LeadResearchRequest {
  channel: {
    id: string;
    youtube_channel_id: string;
    channel_name: string;
    channel_url: string;
    custom_url: string | null;
    description: string;
    niche: string;
    subscriber_count: number | null;
    public_website_url: string | null;
  };
  existing_emails_in_workspace: string[];
  enable_public_web_research: boolean;
  enable_youtube_video_context: boolean;
  research_depth?: ResearchDepth;
}

export interface ValidatedEmailCandidate {
  email: string;
  email_normalized: string;
  source_url: string;
  exact_page_url?: string;
  source_type: EmailSourceType;
  evidence_snippet?: string;
  discovery_timestamp?: string;
  confidence_level: EmailConfidenceLevel;
  confidence_score?: number;
  research_notes: string;
  syntax_valid: boolean;
  domain_valid: boolean;
  mx_available: boolean;
  mx_records: string[];
  is_disposable: boolean;
  is_duplicate: boolean;
  smtp_checked: boolean;
  validation_status: EmailValidationStatus;
  validation_notes: string;
}

export interface LeadResearchResponse {
  official_website_url: string | null;
  contact_page_urls: string[];
  public_business_summary: string;
  recent_video_titles: string[];
  recent_video_descriptions: string[];
  discovered_emails: ValidatedEmailCandidate[];
  primary_email: string | null;
  primary_email_source_url: string | null;
  primary_email_source_type: EmailSourceType | null;
  primary_validation_status: EmailValidationStatus;
  sources_checked: string[];
  research_notes: string;
  playwright_used: boolean;
  research_depth?: ResearchDepth;
  public_profiles_found?: string[];
}

export interface GenerateDraftRequest {
  model: SupportedGeminiModel;
  tone?: EmailTone;
  business_website: string | null;
  lead: {
    channel_name: string;
    channel_url: string;
    niche: string;
    subscriber_count: number | null;
    hidden_subscriber_count: boolean;
    video_count: number;
    recent_long_form_videos: number;
    avg_recent_video_duration_sec: number | null;
    description: string;
    official_website_url: string | null;
    public_business_summary: string;
    recent_video_titles: string[];
    recent_video_descriptions: string[];
    primary_email: string | null;
  };
}

export interface GenerateDraftResponse {
  model_used: string;
  tone: EmailTone;
  subject: string;
  greeting: string;
  opening: string;
  observation: string;
  editing_opportunity: string;
  service_intro: string;
  cta: string;
  closing: string;
  body: string;
  followup_subject: string;
  followup_body: string;
  needs_manual_personalization: boolean;
  personalization_notes: string;
  fact_basis: string[];
}

export interface ResearchExportRow {
  channel_name: string;
  channel_url: string;
  subscriber_count: number | null;
  hidden_subscriber_count: boolean;
  niche: string;
  reported_country: string | null;
  location_evidence_summary: string;
  official_website_url: string | null;
  public_business_email: string | null;
  email_source_url: string | null;
  validation_status: EmailValidationStatus;
  research_status: LeadResearchProgressStatus;
  draft_subject: string | null;
  draft_body: string | null;
  crm_stage?: CrmStage;
  qualification_score?: number | null;
  lead_category?: LeadCategory | null;
  outreach_status?: QueueEmailStatus | 'not_queued';
  reply_classification?: ReplyClassification | null;
}

// ==================== PHASE 3 TYPES ====================

export type ResearchDepth = 'standard' | 'deep' | 'maximum';

export type EmailTone = 'professional' | 'friendly' | 'direct' | 'premium' | 'concise';

export type LeadCategory =
  | 'High Priority'
  | 'Good Potential'
  | 'Low Priority'
  | 'Needs Review'
  | 'Do Not Contact';

export type CrmStage =
  | 'New Lead'
  | 'Researched'
  | 'Contact Found'
  | 'Qualified'
  | 'Draft Ready'
  | 'Approved'
  | 'Contacted'
  | 'Replied'
  | 'Interested'
  | 'Negotiation'
  | 'Meeting Scheduled'
  | 'Won'
  | 'Lost'
  | 'Do Not Contact';

export type QueueEmailStatus =
  | 'draft'
  | 'pending_approval'
  | 'approved'
  | 'scheduled'
  | 'sending'
  | 'sent'
  | 'failed'
  | 'cancelled'
  | 'replied'
  | 'bounced'
  | 'unsubscribed'
  | 'suppressed';

export type ApprovalStatus = 'pending_approval' | 'approved' | 'rejected';

export type ReplyClassification =
  | 'Interested'
  | 'Wants Pricing'
  | 'Wants Portfolio'
  | 'Wants More Information'
  | 'Not Interested'
  | 'Not Now'
  | 'Meeting Request'
  | 'Unsubscribe'
  | 'Out of Office'
  | 'Unclear';

export type EmailProviderId = 'zoho_mail' | 'smtp' | 'microsoft_graph' | 'gmail' | 'sandbox';

export type ZohoDataCenter = 'us' | 'eu' | 'in' | 'au' | 'jp' | 'ca' | 'sa' | 'uk';

export interface ZohoSecretChecks {
  ZOHO_CLIENT_ID: boolean;
  ZOHO_CLIENT_SECRET: boolean;
  ZOHO_TOKEN_ENCRYPTION_KEY: boolean;
  ZOHO_DC_EXPLICIT: boolean;
}

export interface ZohoOAuthStatusResponse {
  credentials_configured: boolean;
  encryption_key_configured?: boolean;
  secret_checks?: ZohoSecretChecks;
  missing_required_secrets?: string[];
  connected: boolean;
  dc: ZohoDataCenter;
  accounts_base: string;
  mail_api_base: string;
  redirect_uri: string;
  account_email: string | null;
  account_id: string | null;
  account_display_name: string | null;
  has_refresh_token: boolean;
  token_expires_at: string | null;
  connected_at: string | null;
  last_verified_at: string | null;
  last_error: string | null;
  scopes: string[];
}

export type SuppressionReason =
  | 'unsubscribe'
  | 'bounce'
  | 'do_not_contact'
  | 'reply_opt_out'
  | 'manual';

export interface ScoringWeights {
  niche_relevance: number;
  editing_fit: number;
  contact_availability: number;
  recent_activity: number;
  publishing_frequency: number;
  commercial_activity: number;
  research_evidence: number;
  devzk_service_fit: number;
}

export interface QualificationFactorScore {
  id: keyof ScoringWeights;
  label: string;
  points: number;
  max_points: number;
  evidence: string;
}

export interface ProspectQualificationResult {
  overall_score: number;
  category: LeadCategory;
  factors: QualificationFactorScore[];
  supporting_evidence: string[];
  missing_information: string[];
  recommended_next_action: string;
  evaluated_at: string;
}

export interface EmailProviderPolicyStatus {
  id: EmailProviderId;
  name: string;
  configured: boolean;
  enabled: boolean;
  sender_address: string | null;
  supports_reply_sync: boolean;
  daily_limit_recommended: number;
  min_delay_sec_recommended: number;
  policy_status: 'permitted_with_compliance' | 'blocked_by_policy' | 'disabled_by_user' | 'not_configured' | 'test_only';
  policy_summary: string;
  restrictions: string[];
  auth_requirements: string[];
  setup_instructions: string;
}

export interface EmailProvidersSummaryResponse {
  active_provider_id: EmailProviderId | null;
  providers: EmailProviderPolicyStatus[];
  scheduler_running: boolean;
  scheduler_state_file: string;
  unsubscribe_secret_configured?: boolean;
  zoho_encryption_key_configured?: boolean;
}

export interface SendingQueueItemRecord {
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
  followup_step: number; // 0 = initial outreach, 1 = follow-up 1, 2 = follow-up 2
  parent_queue_id: string | null;
  idempotency_key: string;
  approval_status: ApprovalStatus;
  status: QueueEmailStatus;
  scheduled_at: string | null;
  sent_at: string | null;
  provider_message_id: string | null;
  thread_id: string | null;
  error_message: string | null;
  retry_count: number;
  max_retries: number;
  created_at: string;
  updated_at: string;
}

export interface FollowupScheduleRecord {
  id: string;
  ownerId: string;
  channelDocId: string;
  campaign_id: string | null;
  initial_queue_id: string;
  recipient_email: string;
  recipient_normalized: string;
  step_number: number; // 1 or 2
  subject: string;
  body: string;
  delay_days: number;
  scheduled_for: string;
  status: 'scheduled' | 'queued' | 'sent' | 'stopped' | 'cancelled';
  stop_reason: string | null;
  created_at: string;
  updated_at: string;
}

export interface ReplyRecord {
  id: string;
  ownerId: string;
  channelDocId: string;
  youtube_channel_id: string;
  channel_name: string;
  campaign_id: string | null;
  queue_item_id: string | null;
  sender_email: string;
  recipient_email: string;
  subject: string;
  message_id: string;
  thread_id: string | null;
  received_at: string;
  reply_content: string;
  classification: ReplyClassification;
  classification_confidence: number;
  classification_summary: string;
  suggested_reply_subject: string;
  suggested_reply_body: string;
  conversation_status: 'unread' | 'reviewed' | 'responded' | 'archived';
  followups_stopped: boolean;
  created_at: string;
  updated_at: string;
}

export interface SuppressionRecord {
  id: string; // canonical: {ownerId}_{emailHash}
  ownerId: string;
  email: string;
  email_normalized: string;
  channelDocId: string | null;
  channel_name: string | null;
  campaign_id: string | null;
  reason: SuppressionReason;
  source: string;
  notes: string;
  created_at: string;
}

export interface CrmActivityRecord {
  id: string;
  ownerId: string;
  channelDocId: string;
  youtube_channel_id: string;
  channel_name: string;
  campaign_id: string | null;
  activity_type:
    | 'stage_change'
    | 'note'
    | 'email_researched'
    | 'draft_generated'
    | 'draft_approved'
    | 'email_sent'
    | 'followup_scheduled'
    | 'followup_stopped'
    | 'reply_received'
    | 'suppressed'
    | 'bounced'
    | 'meeting_scheduled'
    | 'proposal_sent';
  title: string;
  details: string;
  previous_stage: CrmStage | null;
  new_stage: CrmStage | null;
  created_at: string;
}

export interface ClassifyReplyRequest {
  model: SupportedGeminiModel;
  channel_name: string;
  original_subject: string;
  original_body: string;
  reply_subject: string;
  reply_content: string;
  business_website: string | null;
}

export interface ClassifyReplyResponse {
  model_used: string;
  classification: ReplyClassification;
  confidence: number;
  summary: string;
  should_stop_followups: boolean;
  should_suppress: boolean;
  suggested_crm_stage: CrmStage;
  suggested_reply_subject: string;
  suggested_reply_body: string;
}

export interface OutreachAnalyticsSummary {
  date_from: string | null;
  date_to: string | null;
  campaign_id: string | null;
  discovery: {
    total_channels_discovered: number;
    total_leads_researched: number;
    public_business_emails_found: number;
    email_discovery_rate_pct: number;
    qualified_prospects: number;
  };
  outreach: {
    drafts_generated: number;
    drafts_approved: number;
    emails_sent: number;
    delivery_failures: number;
    bounces: number;
    replies: number;
    interested_prospects: number;
    unsubscribes: number;
    reply_rate_pct: number;
  };
  business: {
    meetings_scheduled: number;
    proposals_sent: number;
    clients_won: number;
    lost_opportunities: number;
    conversion_rate_pct: number;
  };
  formulas: Record<string, string>;
  open_tracking_notice: string;
}

