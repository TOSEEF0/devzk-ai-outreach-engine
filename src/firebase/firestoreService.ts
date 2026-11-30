import type { User } from 'firebase/auth';
import {
  collection,
  doc,
  getDoc,
  getDocFromServer,
  getDocs,
  onSnapshot,
  query,
  runTransaction,
  serverTimestamp,
  setDoc,
  Timestamp,
  updateDoc,
  where,
  type Unsubscribe,
} from 'firebase/firestore';
import type {
  CampaignStatus,
  ChannelRecord,
  CreateCampaignInput,
  CrmStage,
  DiscoveredChannelPayload,
  DiscoveryCampaignConfigSnapshot,
  DiscoveryCampaignRecord,
  DiscoveryJobRecord,
  DiscoveryPipelineCounters,
  EmailTone,
  JobStatus,
  LeadCategory,
  LocationEvidenceDetail,
  PlannedQueryItem,
  ProspectQualificationResult,
  ResearchStatus,
  ScoreBreakdown,
  SearchHistoryRecord,
  UserSettingsRecord,
} from '../../shared/types.ts';
import { db } from './firebase.ts';
import { handleFirestoreError, OperationType } from './firestoreError.ts';

function generateDocId(prefix: string): string {
  const random =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().replace(/-/g, '')
      : `${Date.now()}_${Math.random().toString(36).slice(2, 12)}`;
  return `${prefix}_${random}`;
}

export function todayUtcDate(): string {
  return new Date().toISOString().slice(0, 10);
}

function timestampToIso(val: unknown): string {
  if (val instanceof Timestamp) {
    return val.toDate().toISOString();
  }
  if (typeof val === 'string' && val.length > 0) {
    return val;
  }
  return new Date().toISOString();
}

function clampString(val: string | null | undefined, maxLen: number): string {
  if (!val) return '';
  return val.trim().slice(0, maxLen);
}

function clampOptionalString(val: string | null | undefined, maxLen: number): string | null {
  if (!val) return null;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed.slice(0, maxLen) : null;
}

function clampStringArray(items: string[], maxItems: number, maxItemLen = 120): string[] {
  return Array.from(
    new Set(
      items
        .map((s) => s.trim().slice(0, maxItemLen))
        .filter((s) => s.length > 0)
    )
  ).slice(0, maxItems);
}

export const DEFAULT_USER_SETTINGS: Omit<UserSettingsRecord, 'ownerId'> = {
  dailyQuotaLimit: 10000,
  quotaUsageDate: todayUtcDate(),
  quotaUsedToday: 0,
  browserResearchEnabled: false,
  maxPagesPerQuery: 3,
  maxQueriesPerCampaign: 18,
  qualifiedScoreThreshold: 60,
  lastConnectivityCheckAt: null,
};

// ==================== USER & SETTINGS ====================

const initInFlight = new Map<string, Promise<void>>();

export function ensureUserInitialized(user: User): Promise<void> {
  const existingPromise = initInFlight.get(user.uid);
  if (existingPromise) {
    return existingPromise;
  }

  const run = (async () => {
    const userPath = `users/${user.uid}`;
    const userRef = doc(db, 'users', user.uid);
    const displayName = clampString(user.displayName || user.email || 'Workspace User', 120);
    const email = clampString(user.email || 'user@example.com', 254);
    const photoURL = clampOptionalString(user.photoURL, 500);

    try {
      await runTransaction(db, async (tx) => {
        const snap = await tx.get(userRef);
        if (!snap.exists()) {
          tx.set(userRef, {
            uid: user.uid,
            displayName,
            email,
            photoURL,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        } else {
          tx.update(userRef, {
            displayName,
            email,
            photoURL,
            updatedAt: serverTimestamp(),
          });
        }
      });
    } catch (error) {
      handleFirestoreError(error, OperationType.WRITE, userPath);
    }

    const settingsPath = `user_settings/${user.uid}`;
    const settingsRef = doc(db, 'user_settings', user.uid);
    try {
      await runTransaction(db, async (tx) => {
        const settingsSnap = await tx.get(settingsRef);
        if (!settingsSnap.exists()) {
          tx.set(settingsRef, {
            ownerId: user.uid,
            dailyQuotaLimit: DEFAULT_USER_SETTINGS.dailyQuotaLimit,
            quotaUsageDate: todayUtcDate(),
            quotaUsedToday: 0,
            browserResearchEnabled: DEFAULT_USER_SETTINGS.browserResearchEnabled,
            maxPagesPerQuery: DEFAULT_USER_SETTINGS.maxPagesPerQuery,
            maxQueriesPerCampaign: DEFAULT_USER_SETTINGS.maxQueriesPerCampaign,
            qualifiedScoreThreshold: DEFAULT_USER_SETTINGS.qualifiedScoreThreshold,
            lastConnectivityCheckAt: null,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        }
      });
    } catch (error) {
      handleFirestoreError(error, OperationType.WRITE, settingsPath);
    }
  })().finally(() => {
    initInFlight.delete(user.uid);
  });

  initInFlight.set(user.uid, run);
  return run;
}

function mapSettingsDoc(ownerId: string, data: Record<string, unknown>): UserSettingsRecord {
  const today = todayUtcDate();
  const storedDate = String(data.quotaUsageDate ?? today);
  const quotaUsedToday = storedDate === today ? Number(data.quotaUsedToday ?? 0) : 0;

  return {
    ownerId,
    dailyQuotaLimit: Number(data.dailyQuotaLimit ?? 10000),
    quotaUsageDate: today,
    quotaUsedToday,
    browserResearchEnabled: Boolean(data.browserResearchEnabled),
    maxPagesPerQuery: Number(data.maxPagesPerQuery ?? 3),
    maxQueriesPerCampaign: Number(data.maxQueriesPerCampaign ?? 18),
    qualifiedScoreThreshold: Number(data.qualifiedScoreThreshold ?? 60),
    lastConnectivityCheckAt: (data.lastConnectivityCheckAt as string | null) ?? null,
    geminiModel:
      data.geminiModel === 'gemini-3.1-flash-lite' ? 'gemini-3.1-flash-lite' : 'gemini-4-hydrogen',
    businessWebsite: (data.businessWebsite as string | null) ?? null,
    researchBatchSize: Number(data.researchBatchSize ?? 3),
    researchDelayMs: Number(data.researchDelayMs ?? 1200),
    defaultResearchDepth:
      data.defaultResearchDepth === 'deep' || data.defaultResearchDepth === 'maximum'
        ? data.defaultResearchDepth
        : 'standard',
    defaultEmailTone:
      data.defaultEmailTone === 'friendly' ||
      data.defaultEmailTone === 'direct' ||
      data.defaultEmailTone === 'premium' ||
      data.defaultEmailTone === 'concise'
        ? data.defaultEmailTone
        : 'professional',
    dailySendLimit: Number(data.dailySendLimit ?? 40),
    minDelayBetweenSendsSec: Number(data.minDelayBetweenSendsSec ?? 150),
    sendingWindowStartHour: Number(data.sendingWindowStartHour ?? 8),
    sendingWindowEndHour: Number(data.sendingWindowEndHour ?? 19),
    sendingTimezone: String(data.sendingTimezone ?? 'UTC'),
    followup1Days: Number(data.followup1Days ?? 4),
    followup2Days: Number(data.followup2Days ?? 9),
    scoringWeights: (data.scoringWeights as UserSettingsRecord['scoringWeights']) ?? undefined,
    geminiCallsUsed: Number(data.geminiCallsUsed ?? 0),
  };
}

export async function getUserSettings(uid: string): Promise<UserSettingsRecord> {
  const path = `user_settings/${uid}`;
  try {
    const snap = await getDoc(doc(db, 'user_settings', uid));
    if (!snap.exists()) {
      return { ownerId: uid, ...DEFAULT_USER_SETTINGS, quotaUsageDate: todayUtcDate() };
    }
    return mapSettingsDoc(uid, snap.data() as Record<string, unknown>);
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, path);
  }
}

export function subscribeUserSettings(
  uid: string,
  onData: (settings: UserSettingsRecord) => void
): Unsubscribe {
  const path = `user_settings/${uid}`;
  return onSnapshot(
    doc(db, 'user_settings', uid),
    (snap) => {
      if (snap.exists()) {
        onData(mapSettingsDoc(uid, snap.data() as Record<string, unknown>));
      } else {
        onData({ ownerId: uid, ...DEFAULT_USER_SETTINGS, quotaUsageDate: todayUtcDate() });
      }
    },
    (error) => handleFirestoreError(error, OperationType.GET, path)
  );
}

export async function updateUserSettingsPreferences(
  uid: string,
  patch: {
    dailyQuotaLimit: number;
    browserResearchEnabled: boolean;
    maxPagesPerQuery: number;
    maxQueriesPerCampaign: number;
    qualifiedScoreThreshold: number;
  }
): Promise<void> {
  const path = `user_settings/${uid}`;
  try {
    await updateDoc(doc(db, 'user_settings', uid), {
      dailyQuotaLimit: Math.max(100, Math.min(1000000, Math.floor(patch.dailyQuotaLimit))),
      browserResearchEnabled: Boolean(patch.browserResearchEnabled),
      maxPagesPerQuery: Math.max(1, Math.min(10, Math.floor(patch.maxPagesPerQuery))),
      maxQueriesPerCampaign: Math.max(1, Math.min(40, Math.floor(patch.maxQueriesPerCampaign))),
      qualifiedScoreThreshold: Math.max(0, Math.min(100, Math.floor(patch.qualifiedScoreThreshold))),
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function updatePhase2SettingsPreferences(
  uid: string,
  patch: {
    geminiModel: 'gemini-4-hydrogen' | 'gemini-3.1-flash-lite';
    businessWebsite: string | null;
    researchBatchSize: number;
    researchDelayMs: number;
    defaultResearchDepth: 'standard' | 'deep' | 'maximum';
    defaultEmailTone: 'professional' | 'friendly' | 'direct' | 'premium' | 'concise';
  }
): Promise<void> {
  const path = `user_settings/${uid}`;
  try {
    await updateDoc(doc(db, 'user_settings', uid), {
      geminiModel: patch.geminiModel,
      businessWebsite: clampOptionalString(patch.businessWebsite, 300),
      researchBatchSize: Math.max(1, Math.min(50, Math.floor(patch.researchBatchSize))),
      researchDelayMs: Math.max(0, Math.min(30000, Math.floor(patch.researchDelayMs))),
      defaultResearchDepth: patch.defaultResearchDepth,
      defaultEmailTone: patch.defaultEmailTone,
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function updatePhase3OutreachSettings(
  uid: string,
  patch: {
    dailySendLimit: number;
    minDelayBetweenSendsSec: number;
    sendingWindowStartHour: number;
    sendingWindowEndHour: number;
    sendingTimezone: string;
    followup1Days: number;
    followup2Days: number;
    scoringWeights?: UserSettingsRecord['scoringWeights'];
  }
): Promise<void> {
  const path = `user_settings/${uid}`;
  try {
    const payload: Record<string, unknown> = {
      dailySendLimit: Math.max(1, Math.min(500, Math.floor(patch.dailySendLimit))),
      minDelayBetweenSendsSec: Math.max(30, Math.min(3600, Math.floor(patch.minDelayBetweenSendsSec))),
      sendingWindowStartHour: Math.max(0, Math.min(23, Math.floor(patch.sendingWindowStartHour))),
      sendingWindowEndHour: Math.max(1, Math.min(24, Math.floor(patch.sendingWindowEndHour))),
      sendingTimezone: clampString(patch.sendingTimezone || 'UTC', 64),
      followup1Days: Math.max(1, Math.min(30, Math.floor(patch.followup1Days))),
      followup2Days: Math.max(1, Math.min(60, Math.floor(patch.followup2Days))),
      updatedAt: serverTimestamp(),
    };
    if (patch.scoringWeights) {
      payload.scoringWeights = patch.scoringWeights;
    }
    await updateDoc(doc(db, 'user_settings', uid), payload);
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function incrementGeminiCallsUsed(uid: string, delta = 1): Promise<void> {
  const path = `user_settings/${uid}`;
  const ref = doc(db, 'user_settings', uid);
  try {
    await runTransaction(db, async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists()) return;
      const current = Number(snap.data()?.geminiCallsUsed ?? 0);
      tx.update(ref, {
        geminiCallsUsed: Math.min(1000000, current + Math.max(1, Math.floor(delta))),
        updatedAt: serverTimestamp(),
      });
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function recordQuotaUsage(uid: string, addedUnits: number): Promise<number> {
  if (addedUnits <= 0) {
    const current = await getUserSettings(uid);
    return current.quotaUsedToday;
  }
  const path = `user_settings/${uid}`;
  const ref = doc(db, 'user_settings', uid);
  try {
    return await runTransaction(db, async (tx) => {
      const snap = await tx.get(ref);
      const today = todayUtcDate();
      const baseUsed = snap.exists()
        ? mapSettingsDoc(uid, snap.data() as Record<string, unknown>).quotaUsedToday
        : 0;
      const nextUsed = Math.min(2000000, baseUsed + Math.floor(addedUnits));
      if (!snap.exists()) {
        tx.set(ref, {
          ownerId: uid,
          dailyQuotaLimit: DEFAULT_USER_SETTINGS.dailyQuotaLimit,
          quotaUsageDate: today,
          quotaUsedToday: nextUsed,
          browserResearchEnabled: DEFAULT_USER_SETTINGS.browserResearchEnabled,
          maxPagesPerQuery: DEFAULT_USER_SETTINGS.maxPagesPerQuery,
          maxQueriesPerCampaign: DEFAULT_USER_SETTINGS.maxQueriesPerCampaign,
          qualifiedScoreThreshold: DEFAULT_USER_SETTINGS.qualifiedScoreThreshold,
          lastConnectivityCheckAt: null,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      } else {
        tx.update(ref, {
          quotaUsageDate: today,
          quotaUsedToday: nextUsed,
          updatedAt: serverTimestamp(),
        });
      }
      return nextUsed;
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

/**
 * Performs an end-to-end live Cloud Firestore write + server read verification on user_settings/{uid}.
 */
export async function verifyFirebaseReadWrite(uid: string): Promise<{
  ok: boolean;
  verifiedAt: string;
  latencyMs: number;
}> {
  const path = `user_settings/${uid}`;
  const start = performance.now();
  const stamp = new Date().toISOString();
  try {
    const ref = doc(db, 'user_settings', uid);
    await updateDoc(ref, {
      lastConnectivityCheckAt: stamp,
      updatedAt: serverTimestamp(),
    });
    const readBack = await getDocFromServer(ref);
    const ok = readBack.exists() && readBack.data()?.lastConnectivityCheckAt === stamp;
    return {
      ok,
      verifiedAt: stamp,
      latencyMs: Math.round(performance.now() - start),
    };
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

// ==================== CAMPAIGNS ====================

function mapCampaignDoc(id: string, data: Record<string, unknown>): DiscoveryCampaignRecord {
  return {
    id,
    ownerId: String(data.ownerId ?? ''),
    campaign_name: String(data.campaign_name ?? ''),
    niche: String(data.niche ?? ''),
    hashtags: Array.isArray(data.hashtags) ? (data.hashtags as string[]) : [],
    keywords: Array.isArray(data.keywords) ? (data.keywords as string[]) : [],
    country: (data.country as string | null) ?? null,
    cities: Array.isArray(data.cities) ? (data.cities as string[]) : [],
    no_geo_restriction: Boolean(data.no_geo_restriction),
    minimum_subscribers: Number(data.minimum_subscribers ?? 0),
    maximum_subscribers:
      data.maximum_subscribers === null || data.maximum_subscribers === undefined
        ? null
        : Number(data.maximum_subscribers),
    include_hidden_subscribers: Boolean(data.include_hidden_subscribers),
    requested_lead_count: Number(data.requested_lead_count ?? 100),
    discovered_count: Number(data.discovered_count ?? 0),
    upload_activity_preference:
      (data.upload_activity_preference as DiscoveryCampaignRecord['upload_activity_preference']) ||
      'any',
    min_public_videos: Number(data.min_public_videos ?? 0),
    require_niche_match: Boolean(data.require_niche_match),
    strict_country_match: Boolean(data.strict_country_match),
    exclude_previously_discovered: Boolean(data.exclude_previously_discovered),
    exclude_previously_contacted: Boolean(data.exclude_previously_contacted),
    status: (data.status as CampaignStatus) || 'draft',
    outreach_paused: Boolean(data.outreach_paused),
    daily_send_limit: data.daily_send_limit !== undefined ? Number(data.daily_send_limit) : 40,
    followup_enabled: data.followup_enabled !== undefined ? Boolean(data.followup_enabled) : true,
    followup_1_days: data.followup_1_days !== undefined ? Number(data.followup_1_days) : 4,
    followup_2_days: data.followup_2_days !== undefined ? Number(data.followup_2_days) : 9,
    email_tone: (data.email_tone as EmailTone | undefined) ?? 'professional',
    created_at: timestampToIso(data.createdAt),
    updated_at: timestampToIso(data.updatedAt),
  };
}

export function subscribeCampaigns(
  uid: string,
  onData: (campaigns: DiscoveryCampaignRecord[]) => void
): Unsubscribe {
  const path = 'campaigns';
  const q = query(collection(db, 'campaigns'), where('ownerId', '==', uid));
  return onSnapshot(
    q,
    (snapshot) => {
      const items = snapshot.docs
        .map((d) => mapCampaignDoc(d.id, d.data() as Record<string, unknown>))
        .sort((a, b) => b.created_at.localeCompare(a.created_at));
      onData(items);
    },
    (error) => handleFirestoreError(error, OperationType.LIST, path)
  );
}

export async function getCampaignById(campaignId: string): Promise<DiscoveryCampaignRecord | null> {
  const path = `campaigns/${campaignId}`;
  try {
    const snap = await getDoc(doc(db, 'campaigns', campaignId));
    return snap.exists() ? mapCampaignDoc(snap.id, snap.data() as Record<string, unknown>) : null;
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, path);
  }
}

export async function createCampaignAndJob(
  uid: string,
  input: CreateCampaignInput,
  plannedQueries: PlannedQueryItem[]
): Promise<{ campaign: DiscoveryCampaignRecord; job: DiscoveryJobRecord }> {
  const campaignId = generateDocId('camp');
  const jobId = generateDocId('job');
  const cleanName = clampString(input.campaign_name, 120);
  const cleanNiche = clampString(input.niche, 80);
  const cleanQueries = plannedQueries.slice(0, 40);

  const cleanHashtags = clampStringArray(input.hashtags, 30, 60);
  const cleanKeywords = clampStringArray(input.keywords, 30, 100);
  const cleanCountry = input.no_geo_restriction ? null : clampOptionalString(input.country, 2);
  const cleanCities = input.no_geo_restriction ? [] : clampStringArray(input.cities, 15, 60);
  const cleanMinSubs = Math.max(0, Math.min(500000000, Math.floor(input.minimum_subscribers)));
  const cleanMaxSubs =
    input.maximum_subscribers === null
      ? null
      : Math.max(0, Math.min(500000000, Math.floor(input.maximum_subscribers)));
  const cleanRequestedLeads = Math.max(1, Math.min(2000, Math.floor(input.requested_lead_count)));
  const cleanMinVideos = Math.max(0, Math.min(100000, Math.floor(input.min_public_videos)));
  const cleanStrictCountry = Boolean(input.strict_country_match);

  const campaignSnapshot: DiscoveryCampaignConfigSnapshot = {
    niche: cleanNiche,
    hashtags: cleanHashtags,
    keywords: cleanKeywords,
    country: cleanCountry,
    cities: cleanCities,
    no_geo_restriction: Boolean(input.no_geo_restriction),
    strict_country_match: cleanStrictCountry,
    minimum_subscribers: cleanMinSubs,
    maximum_subscribers: cleanMaxSubs,
    include_hidden_subscribers: Boolean(input.include_hidden_subscribers),
    requested_lead_count: cleanRequestedLeads,
    upload_activity_preference: input.upload_activity_preference,
    min_public_videos: cleanMinVideos,
    require_niche_match: Boolean(input.require_niche_match),
    exclude_previously_discovered: Boolean(input.exclude_previously_discovered),
    exclude_previously_contacted: Boolean(input.exclude_previously_contacted),
  };

  const campaignPath = `campaigns/${campaignId}`;
  try {
    await setDoc(doc(db, 'campaigns', campaignId), {
      ownerId: uid,
      campaign_name: cleanName,
      niche: cleanNiche,
      hashtags: cleanHashtags,
      keywords: cleanKeywords,
      country: cleanCountry,
      cities: cleanCities,
      no_geo_restriction: Boolean(input.no_geo_restriction),
      minimum_subscribers: cleanMinSubs,
      maximum_subscribers: cleanMaxSubs,
      include_hidden_subscribers: Boolean(input.include_hidden_subscribers),
      requested_lead_count: cleanRequestedLeads,
      discovered_count: 0,
      upload_activity_preference: input.upload_activity_preference,
      min_public_videos: cleanMinVideos,
      require_niche_match: Boolean(input.require_niche_match),
      ...(cleanStrictCountry ? { strict_country_match: true } : {}),
      exclude_previously_discovered: Boolean(input.exclude_previously_discovered),
      exclude_previously_contacted: Boolean(input.exclude_previously_contacted),
      status: 'draft',
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, campaignPath);
  }

  const jobPath = `discovery_jobs/${jobId}`;
  try {
    await setDoc(doc(db, 'discovery_jobs', jobId), {
      ownerId: uid,
      campaignId,
      campaignName: cleanName,
      currentQuery: cleanQueries[0]?.query ?? null,
      queryQueue: cleanQueries,
      totalPlannedQueries: cleanQueries.length,
      currentQueryIndex: 0,
      nextPageToken: null,
      currentPageNumber: 0,
      completedQueries: 0,
      pagesProcessed: 0,
      channelsDiscovered: 0,
      duplicatesSkipped: 0,
      filteredOutCount: 0,
      quotaUsed: 0,
      status: 'pending',
      errorMessage: null,
      pipelineCounters: {
        raw_search_results: 0,
        extracted_channel_ids: 0,
        unique_channel_ids: 0,
        enriched_channels: 0,
        passed_subscriber_filter: 0,
        passed_geography_filter: 0,
        passed_activity_filter: 0,
        passed_niche_filter: 0,
        leads_saved: 0,
      },
      rejectionReasons: {},
      campaignConfig: campaignSnapshot,
      startedAt: null,
      completedAt: null,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, jobPath);
  }

  const [campaign, job] = await Promise.all([getCampaignById(campaignId), getJobById(jobId)]);
  if (!campaign || !job) {
    throw new Error('Failed to load newly created campaign and job from Firestore.');
  }
  return { campaign, job };
}

export async function updateCampaignState(
  campaignId: string,
  status: CampaignStatus,
  discoveredCount?: number
): Promise<void> {
  const path = `campaigns/${campaignId}`;
  try {
    if (discoveredCount !== undefined) {
      await updateDoc(doc(db, 'campaigns', campaignId), {
        status,
        discovered_count: Math.max(0, Math.min(50000, Math.floor(discoveredCount))),
        updatedAt: serverTimestamp(),
      });
    } else {
      await updateDoc(doc(db, 'campaigns', campaignId), {
        status,
        updatedAt: serverTimestamp(),
      });
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function updateCampaignOutreachConfig(
  campaignId: string,
  patch: {
    outreach_paused?: boolean;
    daily_send_limit?: number;
    followup_enabled?: boolean;
    followup_1_days?: number;
    followup_2_days?: number;
    email_tone?: EmailTone;
  }
): Promise<void> {
  const path = `campaigns/${campaignId}`;
  try {
    const payload: Record<string, unknown> = { updatedAt: serverTimestamp() };
    if (patch.outreach_paused !== undefined) payload.outreach_paused = Boolean(patch.outreach_paused);
    if (patch.daily_send_limit !== undefined) {
      payload.daily_send_limit = Math.max(1, Math.min(500, Math.floor(patch.daily_send_limit)));
    }
    if (patch.followup_enabled !== undefined) payload.followup_enabled = Boolean(patch.followup_enabled);
    if (patch.followup_1_days !== undefined) {
      payload.followup_1_days = Math.max(1, Math.min(30, Math.floor(patch.followup_1_days)));
    }
    if (patch.followup_2_days !== undefined) {
      payload.followup_2_days = Math.max(1, Math.min(60, Math.floor(patch.followup_2_days)));
    }
    if (patch.email_tone !== undefined) payload.email_tone = patch.email_tone;
    await updateDoc(doc(db, 'campaigns', campaignId), payload);
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

// ==================== DISCOVERY JOBS ====================

function mapJobDoc(id: string, data: Record<string, unknown>): DiscoveryJobRecord {
  const queue = Array.isArray(data.queryQueue) ? (data.queryQueue as PlannedQueryItem[]) : [];
  const totalPlanned = Number(data.totalPlannedQueries ?? queue.length);
  const completed = Number(data.completedQueries ?? 0);
  return {
    id,
    ownerId: String(data.ownerId ?? ''),
    campaign_id: String(data.campaignId ?? ''),
    campaign_name: String(data.campaignName ?? ''),
    current_query: (data.currentQuery as string | null) ?? null,
    query_queue: queue,
    total_planned_queries: totalPlanned,
    current_query_index: Number(data.currentQueryIndex ?? 0),
    next_page_token: (data.nextPageToken as string | null) ?? null,
    current_page_number: Number(data.currentPageNumber ?? 0),
    completed_queries: completed,
    pages_processed: Number(data.pagesProcessed ?? 0),
    channels_discovered: Number(data.channelsDiscovered ?? 0),
    duplicates_skipped: Number(data.duplicatesSkipped ?? 0),
    filtered_out_count: Number(data.filteredOutCount ?? 0),
    quota_used: Number(data.quotaUsed ?? 0),
    estimated_remaining_queries: Math.max(0, totalPlanned - completed),
    status: (data.status as JobStatus) || 'pending',
    error_message: (data.errorMessage as string | null) ?? null,
    pipeline_counters: (data.pipelineCounters as DiscoveryPipelineCounters | null) ?? null,
    rejection_reasons: (data.rejectionReasons as Record<string, number> | null) ?? null,
    campaign_config: (data.campaignConfig as DiscoveryCampaignConfigSnapshot | null) ?? null,
    started_at: (data.startedAt as string | null) ?? null,
    completed_at: (data.completedAt as string | null) ?? null,
    created_at: timestampToIso(data.createdAt),
    updated_at: timestampToIso(data.updatedAt),
  };
}

export function subscribeJobs(
  uid: string,
  onData: (jobs: DiscoveryJobRecord[]) => void
): Unsubscribe {
  const path = 'discovery_jobs';
  const q = query(collection(db, 'discovery_jobs'), where('ownerId', '==', uid));
  return onSnapshot(
    q,
    (snapshot) => {
      const items = snapshot.docs
        .map((d) => mapJobDoc(d.id, d.data() as Record<string, unknown>))
        .sort((a, b) => b.created_at.localeCompare(a.created_at));
      onData(items);
    },
    (error) => handleFirestoreError(error, OperationType.LIST, path)
  );
}

export async function getJobById(jobId: string): Promise<DiscoveryJobRecord | null> {
  const path = `discovery_jobs/${jobId}`;
  try {
    const snap = await getDoc(doc(db, 'discovery_jobs', jobId));
    return snap.exists() ? mapJobDoc(snap.id, snap.data() as Record<string, unknown>) : null;
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, path);
  }
}

export async function updateJobLifecycle(
  jobId: string,
  patch: {
    status: JobStatus;
    errorMessage?: string | null;
    startedAt?: string | null;
    completedAt?: string | null;
  }
): Promise<void> {
  const path = `discovery_jobs/${jobId}`;
  try {
    const payload: Record<string, unknown> = {
      status: patch.status,
      updatedAt: serverTimestamp(),
    };
    if (patch.errorMessage !== undefined) {
      payload.errorMessage = clampOptionalString(patch.errorMessage, 1000);
    }
    if (patch.startedAt !== undefined) {
      payload.startedAt = clampOptionalString(patch.startedAt, 64);
    }
    if (patch.completedAt !== undefined) {
      payload.completedAt = clampOptionalString(patch.completedAt, 64);
    }
    await updateDoc(doc(db, 'discovery_jobs', jobId), payload);
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function updateJobCursorProgress(
  jobId: string,
  patch: {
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
    pipelineCounters?: DiscoveryPipelineCounters | null;
    rejectionReasons?: Record<string, number> | null;
    status: JobStatus;
    errorMessage: string | null;
    startedAt: string | null;
    completedAt: string | null;
  }
): Promise<void> {
  const path = `discovery_jobs/${jobId}`;
  try {
    const payload: Record<string, unknown> = {
      currentQuery: clampOptionalString(patch.currentQuery, 240),
      currentQueryIndex: Math.max(0, Math.min(40, patch.currentQueryIndex)),
      nextPageToken: clampOptionalString(patch.nextPageToken, 256),
      currentPageNumber: Math.max(0, Math.min(20, patch.currentPageNumber)),
      completedQueries: Math.max(0, Math.min(40, patch.completedQueries)),
      pagesProcessed: Math.max(0, Math.min(1000, patch.pagesProcessed)),
      channelsDiscovered: Math.max(0, Math.min(50000, patch.channelsDiscovered)),
      duplicatesSkipped: Math.max(0, Math.min(50000, patch.duplicatesSkipped)),
      filteredOutCount: Math.max(0, Math.min(50000, patch.filteredOutCount)),
      quotaUsed: Math.max(0, Math.min(2000000, patch.quotaUsed)),
      status: patch.status,
      errorMessage: clampOptionalString(patch.errorMessage, 1000),
      startedAt: clampOptionalString(patch.startedAt, 64),
      completedAt: clampOptionalString(patch.completedAt, 64),
      updatedAt: serverTimestamp(),
    };
    if (patch.pipelineCounters !== undefined) {
      payload.pipelineCounters = patch.pipelineCounters;
    }
    if (patch.rejectionReasons !== undefined) {
      payload.rejectionReasons = patch.rejectionReasons;
    }
    await updateDoc(doc(db, 'discovery_jobs', jobId), payload);
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

// ==================== SEARCH HISTORY ====================

function mapHistoryDoc(id: string, data: Record<string, unknown>): SearchHistoryRecord {
  return {
    id,
    ownerId: String(data.ownerId ?? ''),
    campaign_id: String(data.campaignId ?? ''),
    job_id: String(data.jobId ?? ''),
    search_query: String(data.searchQuery ?? ''),
    search_type: (data.searchType as 'video' | 'channel') || 'video',
    search_source: (data.searchSource as SearchHistoryRecord['search_source']) || 'youtube_api_v3',
    page_number: Number(data.pageNumber ?? 1),
    results_found: Number(data.resultsFound ?? 0),
    quota_cost: Number(data.quotaCost ?? 0),
    execution_status:
      (data.executionStatus as SearchHistoryRecord['execution_status']) || 'success',
    error_message: (data.errorMessage as string | null) ?? null,
    created_at: timestampToIso(data.createdAt),
  };
}

export async function listSearchHistoryForJob(
  uid: string,
  jobId: string
): Promise<SearchHistoryRecord[]> {
  const path = 'search_history';
  try {
    const q = query(collection(db, 'search_history'), where('ownerId', '==', uid));
    const snap = await getDocs(q);
    return snap.docs
      .map((d) => mapHistoryDoc(d.id, d.data() as Record<string, unknown>))
      .filter((h) => h.job_id === jobId)
      .sort((a, b) => b.created_at.localeCompare(a.created_at));
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export async function listSearchHistoryForCampaign(
  uid: string,
  campaignId: string
): Promise<SearchHistoryRecord[]> {
  const path = 'search_history';
  try {
    const q = query(collection(db, 'search_history'), where('ownerId', '==', uid));
    const snap = await getDocs(q);
    return snap.docs
      .map((d) => mapHistoryDoc(d.id, d.data() as Record<string, unknown>))
      .filter((h) => h.campaign_id === campaignId);
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export async function addSearchHistoryEntry(
  uid: string,
  entry: {
    campaignId: string;
    jobId: string;
    searchQuery: string;
    searchType: 'video' | 'channel';
    pageNumber: number;
    resultsFound: number;
    quotaCost: number;
    executionStatus: 'success' | 'empty' | 'error' | 'quota_exceeded';
    errorMessage?: string | null;
  }
): Promise<void> {
  const historyId = generateDocId('hist');
  const path = `search_history/${historyId}`;
  try {
    await setDoc(doc(db, 'search_history', historyId), {
      ownerId: uid,
      campaignId: entry.campaignId,
      jobId: entry.jobId,
      searchQuery: clampString(entry.searchQuery, 240),
      searchType: entry.searchType,
      searchSource: 'youtube_api_v3',
      pageNumber: Math.max(1, Math.min(50, entry.pageNumber)),
      resultsFound: Math.max(0, Math.min(100, entry.resultsFound)),
      quotaCost: Math.max(0, Math.min(1000, entry.quotaCost)),
      executionStatus: entry.executionStatus,
      errorMessage: clampOptionalString(entry.errorMessage, 1000),
      createdAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, path);
  }
}

// ==================== CHANNELS (DEDUPLICATED) ====================

function mapChannelDoc(id: string, data: Record<string, unknown>): ChannelRecord {
  const defaultEvidence: LocationEvidenceDetail = {
    type: (data.location_evidence_type as ChannelRecord['location_evidence_type']) || 'unknown',
    reported_country: (data.reported_country as string | null) ?? null,
    stated_business_location: null,
    search_context_country: null,
    search_context_cities: [],
    summary: 'No location evidence recorded.',
  };

  return {
    id,
    ownerId: String(data.ownerId ?? ''),
    youtube_channel_id: String(data.youtube_channel_id ?? ''),
    channel_name: String(data.channel_name ?? ''),
    channel_url: String(data.channel_url ?? ''),
    custom_url: (data.custom_url as string | null) ?? null,
    description: String(data.description ?? ''),
    subscriber_count:
      data.subscriber_count === null || data.subscriber_count === undefined
        ? null
        : Number(data.subscriber_count),
    hidden_subscriber_count: Boolean(data.hidden_subscriber_count),
    video_count: Number(data.video_count ?? 0),
    view_count: Number(data.view_count ?? 0),
    reported_country: (data.reported_country as string | null) ?? null,
    location_evidence_type:
      (data.location_evidence_type as ChannelRecord['location_evidence_type']) || 'unknown',
    location_evidence: (data.location_evidence as LocationEvidenceDetail) || defaultEvidence,
    channel_created_at: (data.channel_created_at as string | null) ?? null,
    last_upload_date: (data.last_upload_date as string | null) ?? null,
    recent_long_form_videos: Number(data.recent_long_form_videos ?? 0),
    avg_recent_video_duration_sec:
      data.avg_recent_video_duration_sec === null ||
      data.avg_recent_video_duration_sec === undefined
        ? null
        : Number(data.avg_recent_video_duration_sec),
    niche: String(data.niche ?? ''),
    relevance_score: Number(data.relevance_score ?? 0),
    score_explanation: (data.score_explanation as ScoreBreakdown | null) ?? null,
    discovery_source:
      (data.discovery_source as ChannelRecord['discovery_source']) || 'youtube_api_v3',
    research_status: (data.research_status as ResearchStatus) || 'discovered',
    public_website_url: (data.public_website_url as string | null) ?? null,
    previously_contacted: Boolean(data.previously_contacted),
    do_not_contact: Boolean(data.do_not_contact),
    crm_stage: (data.crm_stage as CrmStage | undefined) ?? 'New Lead',
    qualification_score:
      data.qualification_score === null || data.qualification_score === undefined
        ? null
        : Number(data.qualification_score),
    lead_category: (data.lead_category as LeadCategory | null) ?? null,
    qualification_breakdown:
      (data.qualification_breakdown as ProspectQualificationResult | null) ?? null,
    crm_notes: typeof data.crm_notes === 'string' ? data.crm_notes : '',
    matched_subscriber_filter: Boolean(data.matched_subscriber_filter),
    campaign_ids: Array.isArray(data.campaign_ids) ? (data.campaign_ids as string[]) : [],
    discovered_at: String(data.discovered_at ?? timestampToIso(data.createdAt)),
    last_updated_at: timestampToIso(data.updatedAt),
  };
}

export function subscribeChannels(
  uid: string,
  onData: (channels: ChannelRecord[]) => void
): Unsubscribe {
  const path = 'channels';
  const q = query(collection(db, 'channels'), where('ownerId', '==', uid));
  return onSnapshot(
    q,
    (snapshot) => {
      const items = snapshot.docs
        .map((d) => mapChannelDoc(d.id, d.data() as Record<string, unknown>))
        .sort((a, b) => b.relevance_score - a.relevance_score);
      onData(items);
    },
    (error) => handleFirestoreError(error, OperationType.LIST, path)
  );
}

export async function listAllUserChannels(uid: string): Promise<ChannelRecord[]> {
  const path = 'channels';
  try {
    const q = query(collection(db, 'channels'), where('ownerId', '==', uid));
    const snap = await getDocs(q);
    return snap.docs.map((d) => mapChannelDoc(d.id, d.data() as Record<string, unknown>));
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export function buildCanonicalChannelDocId(uid: string, youtubeChannelId: string): string {
  return `${uid}_${youtubeChannelId}`;
}

/**
 * Pure merge helper for deduplicated channel upserts (also directly unit-tested).
 */
export function mergeExistingChannelData(
  existing: ChannelRecord,
  incoming: DiscoveredChannelPayload,
  campaignId: string
): {
  newlyLinkedToCampaign: boolean;
  updatePayload: Record<string, unknown>;
} {
  const alreadyLinked = existing.campaign_ids.includes(campaignId);
  const nextCampaignIds = clampStringArray([...existing.campaign_ids, campaignId], 50, 128);

  const mergedDescription =
    existing.description.trim().length > 0
      ? existing.description
      : clampString(incoming.description, 10000);
  const mergedCountry = existing.reported_country || clampOptionalString(incoming.reported_country, 8);
  const mergedCustomUrl = existing.custom_url || clampOptionalString(incoming.custom_url, 120);
  const mergedCreatedAt = existing.channel_created_at || clampOptionalString(incoming.channel_created_at, 64);
  const mergedLastUpload = incoming.last_upload_date || existing.last_upload_date;
  const mergedWebsite = existing.public_website_url || clampOptionalString(incoming.public_website_url, 400);
  const mergedSubCount =
    incoming.subscriber_count !== null ? incoming.subscriber_count : existing.subscriber_count;
  const mergedLocationType =
    existing.location_evidence_type !== 'unknown'
      ? existing.location_evidence_type
      : incoming.location_evidence_type;
  const mergedLocationEvidence =
    existing.location_evidence_type !== 'unknown'
      ? existing.location_evidence
      : incoming.location_evidence;
  const mergedScore = Math.max(existing.relevance_score, incoming.relevance_score);
  const mergedExplanation =
    incoming.relevance_score >= existing.relevance_score
      ? incoming.score_explanation
      : existing.score_explanation;
  const mergedStatus =
    existing.research_status === 'contacted' ? 'contacted' : incoming.research_status;

  return {
    newlyLinkedToCampaign: !alreadyLinked,
    updatePayload: {
      channel_name: clampString(incoming.channel_name || existing.channel_name, 200),
      channel_url: clampString(incoming.channel_url || existing.channel_url, 300),
      custom_url: mergedCustomUrl,
      description: mergedDescription,
      subscriber_count: mergedSubCount,
      hidden_subscriber_count: Boolean(incoming.hidden_subscriber_count),
      video_count: Math.max(existing.video_count, incoming.video_count),
      view_count: Math.max(existing.view_count, incoming.view_count),
      reported_country: mergedCountry,
      location_evidence_type: mergedLocationType,
      location_evidence: mergedLocationEvidence,
      channel_created_at: mergedCreatedAt,
      last_upload_date: mergedLastUpload,
      recent_long_form_videos: Math.max(
        existing.recent_long_form_videos,
        incoming.recent_long_form_videos
      ),
      avg_recent_video_duration_sec:
        incoming.avg_recent_video_duration_sec ?? existing.avg_recent_video_duration_sec,
      niche: clampString(existing.niche || incoming.niche, 80),
      relevance_score: Math.max(0, Math.min(100, mergedScore)),
      score_explanation: mergedExplanation,
      research_status: mergedStatus,
      public_website_url: mergedWebsite,
      matched_subscriber_filter: existing.matched_subscriber_filter || incoming.matched_subscriber_filter,
      campaign_ids: nextCampaignIds,
    },
  };
}

/**
 * Deduplicated upsert into Cloud Firestore using canonical key {uid}_{youtube_channel_id}.
 */
export async function upsertDiscoveredChannel(
  uid: string,
  payload: DiscoveredChannelPayload,
  campaignId: string
): Promise<{ created: boolean; newlyLinkedToCampaign: boolean }> {
  const docId = buildCanonicalChannelDocId(uid, payload.youtube_channel_id);
  const path = `channels/${docId}`;
  const ref = doc(db, 'channels', docId);

  try {
    return await runTransaction(db, async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists()) {
        tx.set(ref, {
          ownerId: uid,
          youtube_channel_id: clampString(payload.youtube_channel_id, 64),
          channel_name: clampString(payload.channel_name || payload.youtube_channel_id, 200),
          channel_url: clampString(payload.channel_url, 300),
          custom_url: clampOptionalString(payload.custom_url, 120),
          description: clampString(payload.description, 10000),
          subscriber_count: payload.subscriber_count,
          hidden_subscriber_count: Boolean(payload.hidden_subscriber_count),
          video_count: Math.max(0, payload.video_count),
          view_count: Math.max(0, payload.view_count),
          reported_country: clampOptionalString(payload.reported_country, 8),
          location_evidence_type: payload.location_evidence_type,
          location_evidence: payload.location_evidence,
          channel_created_at: clampOptionalString(payload.channel_created_at, 64),
          last_upload_date: clampOptionalString(payload.last_upload_date, 64),
          recent_long_form_videos: Math.max(0, payload.recent_long_form_videos),
          avg_recent_video_duration_sec: payload.avg_recent_video_duration_sec,
          niche: clampString(payload.niche, 80),
          relevance_score: Math.max(0, Math.min(100, payload.relevance_score)),
          score_explanation: payload.score_explanation,
          discovery_source: payload.discovery_source,
          research_status: payload.research_status,
          public_website_url: clampOptionalString(payload.public_website_url, 400),
          previously_contacted: false,
          matched_subscriber_filter: Boolean(payload.matched_subscriber_filter),
          campaign_ids: [campaignId],
          discovered_at: new Date().toISOString(),
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
        return { created: true, newlyLinkedToCampaign: true };
      }

      const existing = mapChannelDoc(snap.id, snap.data() as Record<string, unknown>);
      const merged = mergeExistingChannelData(existing, payload, campaignId);
      tx.update(ref, {
        ...merged.updatePayload,
        updatedAt: serverTimestamp(),
      });
      return { created: false, newlyLinkedToCampaign: merged.newlyLinkedToCampaign };
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function updateChannelResearchStatus(
  channelDocId: string,
  status: ResearchStatus,
  existingPreviouslyContacted: boolean
): Promise<void> {
  const path = `channels/${channelDocId}`;
  try {
    await updateDoc(doc(db, 'channels', channelDocId), {
      research_status: status,
      previously_contacted: status === 'contacted' ? true : existingPreviouslyContacted,
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function toggleChannelDoNotContact(
  channelDocId: string,
  doNotContact: boolean
): Promise<void> {
  const path = `channels/${channelDocId}`;
  try {
    await updateDoc(doc(db, 'channels', channelDocId), {
      do_not_contact: Boolean(doNotContact),
      crm_stage: doNotContact ? 'Do Not Contact' : 'New Lead',
      lead_category: doNotContact ? 'Do Not Contact' : 'Needs Review',
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function updateChannelWebsiteFromResearch(
  channelDocId: string,
  publicWebsiteUrl: string | null,
  researchStatus: ResearchStatus,
  crmStage: CrmStage
): Promise<void> {
  const path = `channels/${channelDocId}`;
  const payload = {
    public_website_url: clampOptionalString(publicWebsiteUrl, 400),
    research_status: researchStatus,
    crm_stage: crmStage,
    updatedAt: serverTimestamp(),
  };
  try {
    await updateDoc(doc(db, 'channels', channelDocId), payload);
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function updateChannelCrmAndQualification(
  channelDocId: string,
  patch: {
    crm_stage?: CrmStage;
    crm_notes?: string;
    previously_contacted?: boolean;
    research_status?: ResearchStatus;
    qualification_score?: number | null;
    lead_category?: LeadCategory | null;
    qualification_breakdown?: ProspectQualificationResult | null;
  }
): Promise<void> {
  const path = `channels/${channelDocId}`;
  const payload: Record<string, unknown> = { updatedAt: serverTimestamp() };
  try {
    if (patch.crm_stage !== undefined) payload.crm_stage = patch.crm_stage;
    if (patch.crm_notes !== undefined) payload.crm_notes = clampString(patch.crm_notes, 4000);
    if (patch.previously_contacted !== undefined) {
      payload.previously_contacted = Boolean(patch.previously_contacted);
    }
    if (patch.research_status !== undefined) payload.research_status = patch.research_status;
    if (patch.qualification_score !== undefined) {
      payload.qualification_score =
        patch.qualification_score === null
          ? null
          : Math.max(0, Math.min(100, Math.round(patch.qualification_score)));
    }
    if (patch.lead_category !== undefined) payload.lead_category = patch.lead_category;
    if (patch.qualification_breakdown !== undefined) {
      payload.qualification_breakdown = patch.qualification_breakdown;
    }
    await updateDoc(doc(db, 'channels', channelDocId), payload);
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}
