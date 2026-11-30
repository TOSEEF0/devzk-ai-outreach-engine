import {
  collection,
  doc,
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
  ApprovalStatus,
  ChannelRecord,
  DiscoveredEmailRecord,
  DraftStatus,
  EmailResearchRecord,
  EmailTone,
  EmailValidationDetail,
  GenerateDraftResponse,
  LeadResearchResponse,
  PersonalizedDraftRecord,
  ResearchJobMode,
  ResearchJobRecord,
  ResearchJobStatus,
  SupportedGeminiModel,
} from '../../shared/types.ts';
import { db } from './firebase.ts';
import { handleFirestoreError, OperationType } from './firestoreError.ts';

function timestampToIso(val: unknown): string {
  if (val instanceof Timestamp) return val.toDate().toISOString();
  if (typeof val === 'string' && val.length > 0) return val;
  return new Date().toISOString();
}

function clampStr(val: string | null | undefined, maxLen: number): string {
  if (!val) return '';
  return val.trim().slice(0, maxLen);
}

function clampOptStr(val: string | null | undefined, maxLen: number): string | null {
  if (!val) return null;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed.slice(0, maxLen) : null;
}

function clampList(items: string[], maxItems: number, maxItemLen = 380): string[] {
  return Array.from(
    new Set(items.map((x) => x.trim().slice(0, maxItemLen)).filter((x) => x.length > 0))
  ).slice(0, maxItems);
}

function sanitizeEmailKey(emailNormalized: string): string {
  return emailNormalized
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '_')
    .replace(/_+/g, '_')
    .slice(0, 60);
}

export function buildCanonicalEmailDocId(channelDocId: string, emailNormalized: string): string {
  const raw = `${channelDocId}_${sanitizeEmailKey(emailNormalized)}`;
  return raw.slice(0, 120);
}

function generateId(prefix: string): string {
  const rand =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().replace(/-/g, '')
      : `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  return `${prefix}_${rand}`.slice(0, 100);
}

// ==================== MAPPERS ====================

function mapEmailResearchDoc(id: string, d: Record<string, unknown>): EmailResearchRecord {
  return {
    id,
    ownerId: String(d.ownerId ?? ''),
    channelDocId: String(d.channelDocId ?? id),
    youtube_channel_id: String(d.youtube_channel_id ?? ''),
    channel_name: String(d.channel_name ?? ''),
    official_website_url: (d.official_website_url as string | null) ?? null,
    contact_page_urls: Array.isArray(d.contact_page_urls) ? (d.contact_page_urls as string[]) : [],
    public_business_summary: String(d.public_business_summary ?? ''),
    recent_video_titles: Array.isArray(d.recent_video_titles) ? (d.recent_video_titles as string[]) : [],
    recent_video_descriptions: Array.isArray(d.recent_video_descriptions)
      ? (d.recent_video_descriptions as string[])
      : [],
    primary_email: (d.primary_email as string | null) ?? null,
    primary_email_source_url: (d.primary_email_source_url as string | null) ?? null,
    primary_email_source_type:
      (d.primary_email_source_type as EmailResearchRecord['primary_email_source_type']) ?? null,
    primary_validation_status:
      (d.primary_validation_status as EmailResearchRecord['primary_validation_status']) || 'Not Found',
    emails_found_count: Number(d.emails_found_count ?? 0),
    sources_checked: Array.isArray(d.sources_checked) ? (d.sources_checked as string[]) : [],
    research_progress:
      (d.research_progress as EmailResearchRecord['research_progress']) || 'pending',
    retry_count: Number(d.retry_count ?? 0),
    error_message: (d.error_message as string | null) ?? null,
    research_notes: String(d.research_notes ?? ''),
    last_researched_at: (d.last_researched_at as string | null) ?? null,
    created_at: timestampToIso(d.createdAt),
    updated_at: timestampToIso(d.updatedAt),
  };
}

function mapDiscoveredEmailDoc(id: string, d: Record<string, unknown>): DiscoveredEmailRecord {
  return {
    id,
    ownerId: String(d.ownerId ?? ''),
    channelDocId: String(d.channelDocId ?? ''),
    youtube_channel_id: String(d.youtube_channel_id ?? ''),
    channel_name: String(d.channel_name ?? ''),
    email: String(d.email ?? ''),
    email_normalized: String(d.email_normalized ?? ''),
    source_url: String(d.source_url ?? ''),
    source_type: (d.source_type as DiscoveredEmailRecord['source_type']) || 'youtube',
    validation_status:
      (d.validation_status as DiscoveredEmailRecord['validation_status']) || 'Publicly Found',
    confidence_level: (d.confidence_level as DiscoveredEmailRecord['confidence_level']) || 'low',
    research_notes: String(d.research_notes ?? ''),
    is_primary: Boolean(d.is_primary),
    discovered_at: String(d.discovered_at ?? timestampToIso(d.createdAt)),
    updated_at: timestampToIso(d.updatedAt),
  };
}

function mapEmailValidationDoc(id: string, d: Record<string, unknown>): EmailValidationDetail {
  return {
    id,
    ownerId: String(d.ownerId ?? ''),
    channelDocId: String(d.channelDocId ?? ''),
    emailDocId: String(d.emailDocId ?? id),
    email: String(d.email ?? ''),
    syntax_valid: Boolean(d.syntax_valid),
    domain_valid: Boolean(d.domain_valid),
    mx_available: Boolean(d.mx_available),
    mx_records: Array.isArray(d.mx_records) ? (d.mx_records as string[]) : [],
    is_disposable: Boolean(d.is_disposable),
    is_duplicate: Boolean(d.is_duplicate),
    smtp_checked: Boolean(d.smtp_checked),
    validation_status:
      (d.validation_status as EmailValidationDetail['validation_status']) || 'Publicly Found',
    notes: String(d.notes ?? ''),
    validated_at: String(d.validated_at ?? timestampToIso(d.updatedAt)),
    updated_at: timestampToIso(d.updatedAt),
  };
}

function mapDraftDoc(id: string, d: Record<string, unknown>): PersonalizedDraftRecord {
  return {
    id,
    ownerId: String(d.ownerId ?? ''),
    channelDocId: String(d.channelDocId ?? id),
    youtube_channel_id: String(d.youtube_channel_id ?? ''),
    channel_name: String(d.channel_name ?? ''),
    model_used: String(d.model_used ?? 'gemini-4-hydrogen'),
    tone: (d.tone as EmailTone | undefined) ?? 'professional',
    subject: String(d.subject ?? ''),
    greeting: String(d.greeting ?? ''),
    opening: String(d.opening ?? ''),
    observation: String(d.observation ?? ''),
    editing_opportunity: typeof d.editing_opportunity === 'string' ? d.editing_opportunity : '',
    service_intro: String(d.service_intro ?? ''),
    cta: String(d.cta ?? ''),
    closing: String(d.closing ?? ''),
    body: String(d.body ?? ''),
    followup_subject: typeof d.followup_subject === 'string' ? d.followup_subject : '',
    followup_body: typeof d.followup_body === 'string' ? d.followup_body : '',
    draft_status: (d.draft_status as DraftStatus) || 'not_generated',
    approval_status: (d.approval_status as ApprovalStatus | undefined) ?? 'pending_approval',
    needs_manual_personalization: Boolean(d.needs_manual_personalization),
    personalization_notes: String(d.personalization_notes ?? ''),
    fact_basis: Array.isArray(d.fact_basis) ? (d.fact_basis as string[]) : [],
    version: Number(d.version ?? 1),
    error_message: (d.error_message as string | null) ?? null,
    created_at: timestampToIso(d.createdAt),
    updated_at: timestampToIso(d.updatedAt),
  };
}

function mapResearchJobDoc(id: string, d: Record<string, unknown>): ResearchJobRecord {
  return {
    id,
    ownerId: String(d.ownerId ?? ''),
    mode: (d.mode as ResearchJobMode) || 'all',
    lead_ids: Array.isArray(d.lead_ids) ? (d.lead_ids as string[]) : [],
    total_leads: Number(d.total_leads ?? 0),
    current_index: Number(d.current_index ?? 0),
    processed_count: Number(d.processed_count ?? 0),
    emails_found_count: Number(d.emails_found_count ?? 0),
    drafts_generated_count: Number(d.drafts_generated_count ?? 0),
    failed_count: Number(d.failed_count ?? 0),
    batch_size: Number(d.batch_size ?? 3),
    delay_ms: Number(d.delay_ms ?? 1200),
    generate_drafts: Boolean(d.generate_drafts),
    gemini_model:
      d.gemini_model === 'gemini-3.1-flash-lite' ? 'gemini-3.1-flash-lite' : 'gemini-4-hydrogen',
    status: (d.status as ResearchJobStatus) || 'pending',
    current_channel_name: (d.current_channel_name as string | null) ?? null,
    error_message: (d.error_message as string | null) ?? null,
    started_at: (d.startedAt as string | null) ?? null,
    completed_at: (d.completedAt as string | null) ?? null,
    created_at: timestampToIso(d.createdAt),
    updated_at: timestampToIso(d.updatedAt),
  };
}

// ==================== SUBSCRIPTIONS ====================

export function subscribeEmailResearch(
  uid: string,
  onData: (records: EmailResearchRecord[]) => void
): Unsubscribe {
  const q = query(collection(db, 'email_research'), where('ownerId', '==', uid));
  return onSnapshot(
    q,
    (snap) => {
      const list = snap.docs.map((d) => mapEmailResearchDoc(d.id, d.data() as Record<string, unknown>));
      onData(list);
    },
    (err) => handleFirestoreError(err, OperationType.LIST, 'email_research')
  );
}

export function subscribeDiscoveredEmails(
  uid: string,
  onData: (records: DiscoveredEmailRecord[]) => void
): Unsubscribe {
  const q = query(collection(db, 'discovered_emails'), where('ownerId', '==', uid));
  return onSnapshot(
    q,
    (snap) => {
      const list = snap.docs.map((d) => mapDiscoveredEmailDoc(d.id, d.data() as Record<string, unknown>));
      onData(list);
    },
    (err) => handleFirestoreError(err, OperationType.LIST, 'discovered_emails')
  );
}

export function subscribeEmailValidations(
  uid: string,
  onData: (records: EmailValidationDetail[]) => void
): Unsubscribe {
  const q = query(collection(db, 'email_validation'), where('ownerId', '==', uid));
  return onSnapshot(
    q,
    (snap) => {
      const list = snap.docs.map((d) => mapEmailValidationDoc(d.id, d.data() as Record<string, unknown>));
      onData(list);
    },
    (err) => handleFirestoreError(err, OperationType.LIST, 'email_validation')
  );
}

export function subscribePersonalizedDrafts(
  uid: string,
  onData: (records: PersonalizedDraftRecord[]) => void
): Unsubscribe {
  const q = query(collection(db, 'personalized_drafts'), where('ownerId', '==', uid));
  return onSnapshot(
    q,
    (snap) => {
      const list = snap.docs.map((d) => mapDraftDoc(d.id, d.data() as Record<string, unknown>));
      onData(list);
    },
    (err) => handleFirestoreError(err, OperationType.LIST, 'personalized_drafts')
  );
}

export function subscribeResearchJobs(
  uid: string,
  onData: (records: ResearchJobRecord[]) => void
): Unsubscribe {
  const q = query(collection(db, 'research_jobs'), where('ownerId', '==', uid));
  return onSnapshot(
    q,
    (snap) => {
      const list = snap.docs
        .map((d) => mapResearchJobDoc(d.id, d.data() as Record<string, unknown>))
        .sort((a, b) => b.created_at.localeCompare(a.created_at));
      onData(list);
    },
    (err) => handleFirestoreError(err, OperationType.LIST, 'research_jobs')
  );
}

// ==================== PERSISTENCE WRITERS ====================

export async function markLeadResearchInProgress(
  uid: string,
  channel: ChannelRecord,
  existingRetryCount = 0
): Promise<void> {
  const ref = doc(db, 'email_research', channel.id);
  const path = `email_research/${channel.id}`;
  try {
    await runTransaction(db, async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists()) {
        tx.set(ref, {
          ownerId: uid,
          channelDocId: channel.id,
          youtube_channel_id: clampStr(channel.youtube_channel_id, 64),
          channel_name: clampStr(channel.channel_name, 200),
          official_website_url: clampOptStr(channel.public_website_url, 400),
          contact_page_urls: [],
          public_business_summary: '',
          recent_video_titles: [],
          recent_video_descriptions: [],
          primary_email: null,
          primary_email_source_url: null,
          primary_email_source_type: null,
          primary_validation_status: 'Not Found',
          emails_found_count: 0,
          sources_checked: [],
          research_progress: 'in_progress',
          retry_count: Math.min(50, existingRetryCount),
          error_message: null,
          research_notes: 'Researching public business contact sources...',
          last_researched_at: null,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      } else {
        tx.update(ref, {
          research_progress: 'in_progress',
          retry_count: Math.min(50, existingRetryCount),
          error_message: null,
          updatedAt: serverTimestamp(),
        });
      }
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, path);
  }
}

export async function markLeadResearchFailed(
  uid: string,
  channel: ChannelRecord,
  errorMessage: string,
  retryCount: number
): Promise<void> {
  const ref = doc(db, 'email_research', channel.id);
  const path = `email_research/${channel.id}`;
  try {
    await runTransaction(db, async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists()) {
        tx.set(ref, {
          ownerId: uid,
          channelDocId: channel.id,
          youtube_channel_id: clampStr(channel.youtube_channel_id, 64),
          channel_name: clampStr(channel.channel_name, 200),
          official_website_url: clampOptStr(channel.public_website_url, 400),
          contact_page_urls: [],
          public_business_summary: '',
          recent_video_titles: [],
          recent_video_descriptions: [],
          primary_email: null,
          primary_email_source_url: null,
          primary_email_source_type: null,
          primary_validation_status: 'Not Found',
          emails_found_count: 0,
          sources_checked: [],
          research_progress: 'failed',
          retry_count: Math.min(50, retryCount),
          error_message: clampOptStr(errorMessage, 1000),
          research_notes: clampStr(errorMessage, 2000),
          last_researched_at: new Date().toISOString(),
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      } else {
        tx.update(ref, {
          research_progress: 'failed',
          retry_count: Math.min(50, retryCount),
          error_message: clampOptStr(errorMessage, 1000),
          updatedAt: serverTimestamp(),
        });
      }
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, path);
  }
}

export async function saveLeadResearchResult(
  uid: string,
  channel: ChannelRecord,
  result: LeadResearchResponse,
  retryCount = 0
): Promise<EmailResearchRecord> {
  const nowIso = new Date().toISOString();
  const researchRef = doc(db, 'email_research', channel.id);

  // 1. Upsert email_research summary document
  try {
    await runTransaction(db, async (tx) => {
      const snap = await tx.get(researchRef);
      const commonFields = {
        channel_name: clampStr(channel.channel_name, 200),
        official_website_url: clampOptStr(result.official_website_url, 400),
        contact_page_urls: clampList(result.contact_page_urls, 15, 380),
        public_business_summary: clampStr(result.public_business_summary, 4000),
        recent_video_titles: clampList(result.recent_video_titles, 10, 300),
        recent_video_descriptions: clampList(result.recent_video_descriptions, 10, 380),
        primary_email: clampOptStr(result.primary_email, 254),
        primary_email_source_url: clampOptStr(result.primary_email_source_url, 500),
        primary_email_source_type: result.primary_email_source_type ?? null,
        primary_validation_status: result.primary_validation_status,
        emails_found_count: Math.min(50, result.discovered_emails.length),
        sources_checked: clampList(result.sources_checked, 20, 350),
        research_progress: 'completed' as const,
        retry_count: Math.min(50, retryCount),
        error_message: null,
        research_notes: clampStr(result.research_notes, 2000),
        last_researched_at: nowIso,
        updatedAt: serverTimestamp(),
      };
      if (!snap.exists()) {
        tx.set(researchRef, {
          ownerId: uid,
          channelDocId: channel.id,
          youtube_channel_id: clampStr(channel.youtube_channel_id, 64),
          ...commonFields,
          createdAt: serverTimestamp(),
        });
      } else {
        tx.update(researchRef, commonFields);
      }
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, `email_research/${channel.id}`);
  }

  // 2. Sequentially persist discovered_emails FIRST, then email_validation (satisfies Firestore exists() rule)
  for (let i = 0; i < result.discovered_emails.length; i += 1) {
    const candidate = result.discovered_emails[i];
    const emailDocId = buildCanonicalEmailDocId(channel.id, candidate.email_normalized);
    const emailRef = doc(db, 'discovered_emails', emailDocId);
    const validationRef = doc(db, 'email_validation', emailDocId);

    try {
      await runTransaction(db, async (tx) => {
        const snap = await tx.get(emailRef);
        if (!snap.exists()) {
          tx.set(emailRef, {
            ownerId: uid,
            channelDocId: channel.id,
            youtube_channel_id: clampStr(channel.youtube_channel_id, 64),
            channel_name: clampStr(channel.channel_name, 200),
            email: clampStr(candidate.email, 254),
            email_normalized: clampStr(candidate.email_normalized, 254),
            source_url: clampStr(candidate.source_url, 500),
            source_type: candidate.source_type,
            validation_status: candidate.validation_status,
            confidence_level: candidate.confidence_level,
            research_notes: clampStr(candidate.research_notes, 1000),
            is_primary: i === 0,
            discovered_at: nowIso,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        } else {
          tx.update(emailRef, {
            source_url: clampStr(candidate.source_url, 500),
            source_type: candidate.source_type,
            validation_status: candidate.validation_status,
            confidence_level: candidate.confidence_level,
            research_notes: clampStr(candidate.research_notes, 1000),
            is_primary: i === 0,
            updatedAt: serverTimestamp(),
          });
        }
      });
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, `discovered_emails/${emailDocId}`);
    }

    try {
      await runTransaction(db, async (tx) => {
        const snap = await tx.get(validationRef);
        const valFields = {
          syntax_valid: Boolean(candidate.syntax_valid),
          domain_valid: Boolean(candidate.domain_valid),
          mx_available: Boolean(candidate.mx_available),
          mx_records: clampList(candidate.mx_records, 10, 200),
          is_disposable: Boolean(candidate.is_disposable),
          is_duplicate: Boolean(candidate.is_duplicate),
          smtp_checked: Boolean(candidate.smtp_checked),
          validation_status: candidate.validation_status,
          notes: clampStr(candidate.validation_notes, 1000),
          validated_at: nowIso,
          updatedAt: serverTimestamp(),
        };
        if (!snap.exists()) {
          tx.set(validationRef, {
            ownerId: uid,
            channelDocId: channel.id,
            emailDocId,
            email: clampStr(candidate.email, 254),
            ...valFields,
            createdAt: serverTimestamp(),
          });
        } else {
          tx.update(validationRef, valFields);
        }
      });
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, `email_validation/${emailDocId}`);
    }
  }

  return {
    id: channel.id,
    ownerId: uid,
    channelDocId: channel.id,
    youtube_channel_id: channel.youtube_channel_id,
    channel_name: channel.channel_name,
    official_website_url: result.official_website_url,
    contact_page_urls: result.contact_page_urls,
    public_business_summary: result.public_business_summary,
    recent_video_titles: result.recent_video_titles,
    recent_video_descriptions: result.recent_video_descriptions,
    primary_email: result.primary_email,
    primary_email_source_url: result.primary_email_source_url,
    primary_email_source_type: result.primary_email_source_type,
    primary_validation_status: result.primary_validation_status,
    emails_found_count: result.discovered_emails.length,
    sources_checked: result.sources_checked,
    research_progress: 'completed',
    retry_count: retryCount,
    error_message: null,
    research_notes: result.research_notes,
    last_researched_at: nowIso,
    created_at: nowIso,
    updated_at: nowIso,
  };
}

export async function saveGeneratedDraft(
  uid: string,
  channel: ChannelRecord,
  draft: GenerateDraftResponse
): Promise<void> {
  const ref = doc(db, 'personalized_drafts', channel.id);
  const path = `personalized_drafts/${channel.id}`;
  const status: DraftStatus = draft.needs_manual_personalization
    ? 'needs_manual_review'
    : 'generated';

  try {
    await runTransaction(db, async (tx) => {
      const snap = await tx.get(ref);
      const nextVersion = snap.exists() ? Math.min(1000, Number(snap.data()?.version ?? 0) + 1) : 1;
      const fields = {
        model_used: clampStr(draft.model_used, 80),
        tone: draft.tone,
        subject: clampStr(draft.subject, 240),
        greeting: clampStr(draft.greeting, 200),
        opening: clampStr(draft.opening, 1000),
        observation: clampStr(draft.observation, 1500),
        editing_opportunity: clampStr(draft.editing_opportunity, 1500),
        service_intro: clampStr(draft.service_intro, 1000),
        cta: clampStr(draft.cta, 600),
        closing: clampStr(draft.closing, 400),
        body: clampStr(draft.body, 6000),
        followup_subject: clampStr(draft.followup_subject, 240),
        followup_body: clampStr(draft.followup_body, 4000),
        draft_status: status,
        approval_status: 'pending_approval' as ApprovalStatus,
        needs_manual_personalization: Boolean(draft.needs_manual_personalization),
        personalization_notes: clampStr(draft.personalization_notes, 1000),
        fact_basis: clampList(draft.fact_basis, 15, 350),
        version: nextVersion,
        error_message: null,
        updatedAt: serverTimestamp(),
      };
      if (!snap.exists()) {
        tx.set(ref, {
          ownerId: uid,
          channelDocId: channel.id,
          youtube_channel_id: clampStr(channel.youtube_channel_id, 64),
          channel_name: clampStr(channel.channel_name, 200),
          ...fields,
          createdAt: serverTimestamp(),
        });
      } else {
        tx.update(ref, fields);
      }
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, path);
  }
}

export async function updateDraftManualEditAndApproval(
  channelDocId: string,
  patch: {
    subject?: string;
    body?: string;
    followup_subject?: string;
    followup_body?: string;
    draft_status?: DraftStatus;
    approval_status?: ApprovalStatus;
    needs_manual_personalization?: boolean;
  }
): Promise<void> {
  const path = `personalized_drafts/${channelDocId}`;
  try {
    const payload: Record<string, unknown> = {
      updatedAt: serverTimestamp(),
    };
    if (patch.subject !== undefined) payload.subject = clampStr(patch.subject, 240);
    if (patch.body !== undefined) payload.body = clampStr(patch.body, 6000);
    if (patch.followup_subject !== undefined)
      payload.followup_subject = clampStr(patch.followup_subject, 240);
    if (patch.followup_body !== undefined)
      payload.followup_body = clampStr(patch.followup_body, 4000);
    if (patch.draft_status !== undefined) payload.draft_status = patch.draft_status;
    if (patch.approval_status !== undefined) payload.approval_status = patch.approval_status;
    if (patch.needs_manual_personalization !== undefined) {
      payload.needs_manual_personalization = Boolean(patch.needs_manual_personalization);
    }
    await updateDoc(doc(db, 'personalized_drafts', channelDocId), payload);
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
  }
}

// ==================== RESEARCH JOBS ====================

export async function createResearchJobDoc(
  uid: string,
  params: {
    mode: ResearchJobMode;
    leadIds: string[];
    batchSize: number;
    delayMs: number;
    generateDrafts: boolean;
    geminiModel: SupportedGeminiModel;
  }
): Promise<string> {
  const jobId = generateId('rjob');
  const boundedIds = params.leadIds.slice(0, 500);
  const path = `research_jobs/${jobId}`;
  try {
    await setDoc(doc(db, 'research_jobs', jobId), {
      ownerId: uid,
      mode: params.mode,
      lead_ids: boundedIds,
      total_leads: boundedIds.length,
      current_index: 0,
      processed_count: 0,
      emails_found_count: 0,
      drafts_generated_count: 0,
      failed_count: 0,
      batch_size: Math.max(1, Math.min(50, Math.floor(params.batchSize))),
      delay_ms: Math.max(0, Math.min(30000, Math.floor(params.delayMs))),
      generate_drafts: Boolean(params.generateDrafts),
      gemini_model: params.geminiModel,
      status: 'running',
      current_channel_name: null,
      error_message: null,
      startedAt: new Date().toISOString(),
      completedAt: null,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    return jobId;
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, path);
  }
}

export async function updateResearchJobProgress(
  jobId: string,
  patch: {
    current_index: number;
    processed_count: number;
    emails_found_count: number;
    drafts_generated_count: number;
    failed_count: number;
    status: ResearchJobStatus;
    current_channel_name: string | null;
    error_message: string | null;
    startedAt?: string | null;
    completedAt?: string | null;
  }
): Promise<void> {
  const path = `research_jobs/${jobId}`;
  try {
    const payload: Record<string, unknown> = {
      current_index: Math.max(0, Math.min(500, patch.current_index)),
      processed_count: Math.max(0, Math.min(500, patch.processed_count)),
      emails_found_count: Math.max(0, Math.min(500, patch.emails_found_count)),
      drafts_generated_count: Math.max(0, Math.min(500, patch.drafts_generated_count)),
      failed_count: Math.max(0, Math.min(500, patch.failed_count)),
      status: patch.status,
      current_channel_name: clampOptStr(patch.current_channel_name, 200),
      error_message: clampOptStr(patch.error_message, 1000),
      updatedAt: serverTimestamp(),
    };
    if (patch.startedAt !== undefined) payload.startedAt = clampOptStr(patch.startedAt, 64);
    if (patch.completedAt !== undefined) payload.completedAt = clampOptStr(patch.completedAt, 64);
    await updateDoc(doc(db, 'research_jobs', jobId), payload);
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
  }
}
