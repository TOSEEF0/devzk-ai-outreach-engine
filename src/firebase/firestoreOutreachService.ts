import {
  collection,
  doc,
  getDoc,
  onSnapshot,
  query,
  serverTimestamp,
  setDoc,
  Timestamp,
  updateDoc,
  where,
  type Unsubscribe,
} from 'firebase/firestore';
import type {
  CrmActivityRecord,
  CrmStage,
  EmailProviderId,
  FollowupScheduleRecord,
  QueueEmailStatus,
  ReplyClassification,
  ReplyRecord,
  SendingQueueItemRecord,
  SuppressionReason,
  SuppressionRecord,
} from '../../shared/types.ts';
import type { SchedulerStateResponse } from '../api/client.ts';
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
  const t = val.trim();
  return t.length > 0 ? t.slice(0, maxLen) : null;
}

export function generateOutreachId(prefix: string): string {
  const rand =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().replace(/-/g, '')
      : `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  return `${prefix}_${rand}`.slice(0, 100);
}

export function normalizeEmailClient(email: string): string {
  return email.trim().toLowerCase();
}

/**
 * Deterministic alphanumeric hash for canonical suppression document IDs ({uid}_{emailHash}).
 * Satisfies Firestore rule `isValidId(email_hash)` and `suppressionId == uid + '_' + email_hash`.
 */
export async function computeEmailHashClient(email: string): Promise<string> {
  const normalized = normalizeEmailClient(email);
  if (typeof crypto !== 'undefined' && crypto.subtle) {
    const encoded = new TextEncoder().encode(normalized);
    const buf = await crypto.subtle.digest('SHA-256', encoded);
    return Array.from(new Uint8Array(buf))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('')
      .slice(0, 24);
  }
  let h = 2166136261;
  for (let i = 0; i < normalized.length; i += 1) {
    h ^= normalized.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `h${(h >>> 0).toString(16).padStart(8, '0')}`;
}

// ==================== MAPPERS ====================

function mapQueueDoc(id: string, d: Record<string, unknown>): SendingQueueItemRecord {
  return {
    id,
    ownerId: String(d.ownerId ?? ''),
    channelDocId: String(d.channelDocId ?? ''),
    youtube_channel_id: String(d.youtube_channel_id ?? ''),
    channel_name: String(d.channel_name ?? ''),
    campaign_id: (d.campaign_id as string | null) ?? null,
    recipient_email: String(d.recipient_email ?? ''),
    recipient_normalized: String(d.recipient_normalized ?? ''),
    sender_account: String(d.sender_account ?? ''),
    provider_id: (d.provider_id as EmailProviderId) || 'smtp',
    subject: String(d.subject ?? ''),
    body: String(d.body ?? ''),
    followup_step: Number(d.followup_step ?? 0),
    parent_queue_id: (d.parent_queue_id as string | null) ?? null,
    idempotency_key: String(d.idempotency_key ?? ''),
    approval_status: (d.approval_status as SendingQueueItemRecord['approval_status']) || 'pending_approval',
    status: (d.status as QueueEmailStatus) || 'pending_approval',
    scheduled_at: (d.scheduled_at as string | null) ?? null,
    sent_at: (d.sent_at as string | null) ?? null,
    provider_message_id: (d.provider_message_id as string | null) ?? null,
    thread_id: (d.thread_id as string | null) ?? null,
    error_message: (d.error_message as string | null) ?? null,
    retry_count: Number(d.retry_count ?? 0),
    max_retries: Number(d.max_retries ?? 2),
    created_at: timestampToIso(d.createdAt),
    updated_at: timestampToIso(d.updatedAt),
  };
}

function mapFollowupDoc(id: string, d: Record<string, unknown>): FollowupScheduleRecord {
  return {
    id,
    ownerId: String(d.ownerId ?? ''),
    channelDocId: String(d.channelDocId ?? ''),
    campaign_id: (d.campaign_id as string | null) ?? null,
    initial_queue_id: String(d.initial_queue_id ?? ''),
    recipient_email: String(d.recipient_email ?? ''),
    recipient_normalized: String(d.recipient_normalized ?? ''),
    step_number: Number(d.step_number ?? 1),
    subject: String(d.subject ?? ''),
    body: String(d.body ?? ''),
    delay_days: Number(d.delay_days ?? 4),
    scheduled_for: String(d.scheduled_for ?? ''),
    status: (d.status as FollowupScheduleRecord['status']) || 'scheduled',
    stop_reason: (d.stop_reason as string | null) ?? null,
    created_at: timestampToIso(d.createdAt),
    updated_at: timestampToIso(d.updatedAt),
  };
}

function mapReplyDoc(id: string, d: Record<string, unknown>): ReplyRecord {
  return {
    id,
    ownerId: String(d.ownerId ?? ''),
    channelDocId: String(d.channelDocId ?? ''),
    youtube_channel_id: String(d.youtube_channel_id ?? ''),
    channel_name: String(d.channel_name ?? ''),
    campaign_id: (d.campaign_id as string | null) ?? null,
    queue_item_id: (d.queue_item_id as string | null) ?? null,
    sender_email: String(d.sender_email ?? ''),
    recipient_email: String(d.recipient_email ?? ''),
    subject: String(d.subject ?? ''),
    message_id: String(d.message_id ?? ''),
    thread_id: (d.thread_id as string | null) ?? null,
    received_at: String(d.received_at ?? timestampToIso(d.createdAt)),
    reply_content: String(d.reply_content ?? ''),
    classification: (d.classification as ReplyClassification) || 'Unclear',
    classification_confidence: Number(d.classification_confidence ?? 0),
    classification_summary: String(d.classification_summary ?? ''),
    suggested_reply_subject: String(d.suggested_reply_subject ?? ''),
    suggested_reply_body: String(d.suggested_reply_body ?? ''),
    conversation_status: (d.conversation_status as ReplyRecord['conversation_status']) || 'unread',
    followups_stopped: Boolean(d.followups_stopped),
    created_at: timestampToIso(d.createdAt),
    updated_at: timestampToIso(d.updatedAt),
  };
}

function mapSuppressionDoc(id: string, d: Record<string, unknown>): SuppressionRecord {
  return {
    id,
    ownerId: String(d.ownerId ?? ''),
    email: String(d.email ?? ''),
    email_normalized: String(d.email_normalized ?? ''),
    channelDocId: (d.channelDocId as string | null) ?? null,
    channel_name: (d.channel_name as string | null) ?? null,
    campaign_id: (d.campaign_id as string | null) ?? null,
    reason: (d.reason as SuppressionReason) || 'manual',
    source: String(d.source ?? 'manual'),
    notes: String(d.notes ?? ''),
    created_at: timestampToIso(d.createdAt),
  };
}

function mapActivityDoc(id: string, d: Record<string, unknown>): CrmActivityRecord {
  return {
    id,
    ownerId: String(d.ownerId ?? ''),
    channelDocId: String(d.channelDocId ?? ''),
    youtube_channel_id: String(d.youtube_channel_id ?? ''),
    channel_name: String(d.channel_name ?? ''),
    campaign_id: (d.campaign_id as string | null) ?? null,
    activity_type: (d.activity_type as CrmActivityRecord['activity_type']) || 'note',
    title: String(d.title ?? ''),
    details: String(d.details ?? ''),
    previous_stage: (d.previous_stage as CrmStage | null) ?? null,
    new_stage: (d.new_stage as CrmStage | null) ?? null,
    created_at: timestampToIso(d.createdAt),
  };
}

// ==================== SUBSCRIPTIONS ====================

export function subscribeSendingQueue(
  uid: string,
  onData: (items: SendingQueueItemRecord[]) => void
): Unsubscribe {
  const q = query(collection(db, 'sending_queue'), where('ownerId', '==', uid));
  return onSnapshot(
    q,
    (snap) => {
      const list = snap.docs
        .map((d) => mapQueueDoc(d.id, d.data() as Record<string, unknown>))
        .sort((a, b) => b.created_at.localeCompare(a.created_at));
      onData(list);
    },
    (err) => handleFirestoreError(err, OperationType.LIST, 'sending_queue')
  );
}

export function subscribeFollowupSchedules(
  uid: string,
  onData: (items: FollowupScheduleRecord[]) => void
): Unsubscribe {
  const q = query(collection(db, 'followup_schedules'), where('ownerId', '==', uid));
  return onSnapshot(
    q,
    (snap) => {
      const list = snap.docs
        .map((d) => mapFollowupDoc(d.id, d.data() as Record<string, unknown>))
        .sort((a, b) => a.scheduled_for.localeCompare(b.scheduled_for));
      onData(list);
    },
    (err) => handleFirestoreError(err, OperationType.LIST, 'followup_schedules')
  );
}

export function subscribeReplies(uid: string, onData: (items: ReplyRecord[]) => void): Unsubscribe {
  const q = query(collection(db, 'replies'), where('ownerId', '==', uid));
  return onSnapshot(
    q,
    (snap) => {
      const list = snap.docs
        .map((d) => mapReplyDoc(d.id, d.data() as Record<string, unknown>))
        .sort((a, b) => b.received_at.localeCompare(a.received_at));
      onData(list);
    },
    (err) => handleFirestoreError(err, OperationType.LIST, 'replies')
  );
}

export function subscribeSuppressionList(
  uid: string,
  onData: (items: SuppressionRecord[]) => void
): Unsubscribe {
  const q = query(collection(db, 'suppression_list'), where('ownerId', '==', uid));
  return onSnapshot(
    q,
    (snap) => {
      const list = snap.docs
        .map((d) => mapSuppressionDoc(d.id, d.data() as Record<string, unknown>))
        .sort((a, b) => b.created_at.localeCompare(a.created_at));
      onData(list);
    },
    (err) => handleFirestoreError(err, OperationType.LIST, 'suppression_list')
  );
}

export function subscribeCrmActivities(
  uid: string,
  onData: (items: CrmActivityRecord[]) => void
): Unsubscribe {
  const q = query(collection(db, 'crm_activities'), where('ownerId', '==', uid));
  return onSnapshot(
    q,
    (snap) => {
      const list = snap.docs
        .map((d) => mapActivityDoc(d.id, d.data() as Record<string, unknown>))
        .sort((a, b) => b.created_at.localeCompare(a.created_at));
      onData(list);
    },
    (err) => handleFirestoreError(err, OperationType.LIST, 'crm_activities')
  );
}

// ==================== WRITERS ====================

export async function createSendingQueueDoc(
  uid: string,
  params: {
    id: string;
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
    status: QueueEmailStatus;
    scheduled_at: string | null;
  }
): Promise<void> {
  const path = `sending_queue/${params.id}`;
  try {
    await setDoc(doc(db, 'sending_queue', params.id), {
      ownerId: uid,
      channelDocId: params.channelDocId,
      youtube_channel_id: clampStr(params.youtube_channel_id, 64),
      channel_name: clampStr(params.channel_name, 200),
      campaign_id: clampOptStr(params.campaign_id, 128),
      recipient_email: clampStr(params.recipient_email, 254),
      recipient_normalized: clampStr(normalizeEmailClient(params.recipient_email), 254),
      sender_account: clampStr(params.sender_account, 254),
      provider_id: params.provider_id,
      subject: clampStr(params.subject, 240),
      body: clampStr(params.body, 6500),
      followup_step: Math.max(0, Math.min(5, params.followup_step ?? 0)),
      parent_queue_id: clampOptStr(params.parent_queue_id, 128),
      idempotency_key: clampStr(params.idempotency_key, 180),
      approval_status: params.approval_status,
      status: params.status,
      scheduled_at: clampOptStr(params.scheduled_at, 64),
      sent_at: null,
      provider_message_id: null,
      thread_id: null,
      error_message: null,
      retry_count: 0,
      max_retries: 2,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, path);
  }
}

export async function updateSendingQueueDoc(
  queueId: string,
  patch: Partial<{
    subject: string;
    body: string;
    approval_status: 'pending_approval' | 'approved' | 'rejected';
    status: QueueEmailStatus;
    scheduled_at: string | null;
    sent_at: string | null;
    provider_message_id: string | null;
    thread_id: string | null;
    error_message: string | null;
    retry_count: number;
    provider_id: EmailProviderId;
    sender_account: string;
  }>
): Promise<void> {
  const path = `sending_queue/${queueId}`;
  try {
    const payload: Record<string, unknown> = { updatedAt: serverTimestamp() };
    if (patch.subject !== undefined) payload.subject = clampStr(patch.subject, 240);
    if (patch.body !== undefined) payload.body = clampStr(patch.body, 6500);
    if (patch.approval_status !== undefined) payload.approval_status = patch.approval_status;
    if (patch.status !== undefined) payload.status = patch.status;
    if (patch.scheduled_at !== undefined) payload.scheduled_at = clampOptStr(patch.scheduled_at, 64);
    if (patch.sent_at !== undefined) payload.sent_at = clampOptStr(patch.sent_at, 64);
    if (patch.provider_message_id !== undefined)
      payload.provider_message_id = clampOptStr(patch.provider_message_id, 240);
    if (patch.thread_id !== undefined) payload.thread_id = clampOptStr(patch.thread_id, 240);
    if (patch.error_message !== undefined)
      payload.error_message = clampOptStr(patch.error_message, 1000);
    if (patch.retry_count !== undefined) payload.retry_count = Math.max(0, Math.min(10, patch.retry_count));
    if (patch.provider_id !== undefined) payload.provider_id = patch.provider_id;
    if (patch.sender_account !== undefined) payload.sender_account = clampStr(patch.sender_account, 254);

    await updateDoc(doc(db, 'sending_queue', queueId), payload);
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
  }
}

export async function createFollowupScheduleDoc(
  uid: string,
  params: {
    id: string;
    channelDocId: string;
    campaign_id: string | null;
    initial_queue_id: string;
    recipient_email: string;
    step_number: number;
    subject: string;
    body: string;
    delay_days: number;
    scheduled_for: string;
  }
): Promise<void> {
  const path = `followup_schedules/${params.id}`;
  try {
    await setDoc(doc(db, 'followup_schedules', params.id), {
      ownerId: uid,
      channelDocId: params.channelDocId,
      campaign_id: clampOptStr(params.campaign_id, 128),
      initial_queue_id: params.initial_queue_id,
      recipient_email: clampStr(params.recipient_email, 254),
      recipient_normalized: clampStr(normalizeEmailClient(params.recipient_email), 254),
      step_number: Math.max(1, Math.min(3, params.step_number)),
      subject: clampStr(params.subject, 240),
      body: clampStr(params.body, 6500),
      delay_days: Math.max(1, Math.min(60, params.delay_days)),
      scheduled_for: clampStr(params.scheduled_for, 64),
      status: 'scheduled',
      stop_reason: null,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, path);
  }
}

export async function updateFollowupScheduleDoc(
  followupId: string,
  patch: {
    status?: FollowupScheduleRecord['status'];
    stop_reason?: string | null;
    scheduled_for?: string;
  }
): Promise<void> {
  const path = `followup_schedules/${followupId}`;
  try {
    const payload: Record<string, unknown> = { updatedAt: serverTimestamp() };
    if (patch.status !== undefined) payload.status = patch.status;
    if (patch.stop_reason !== undefined) payload.stop_reason = clampOptStr(patch.stop_reason, 400);
    if (patch.scheduled_for !== undefined) payload.scheduled_for = clampStr(patch.scheduled_for, 64);
    await updateDoc(doc(db, 'followup_schedules', followupId), payload);
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
  }
}

export async function createReplyDoc(
  uid: string,
  params: {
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
    followups_stopped: boolean;
  }
): Promise<string> {
  const replyId = generateOutreachId('rep');
  const path = `replies/${replyId}`;
  try {
    await setDoc(doc(db, 'replies', replyId), {
      ownerId: uid,
      channelDocId: params.channelDocId,
      youtube_channel_id: clampStr(params.youtube_channel_id, 64),
      channel_name: clampStr(params.channel_name, 200),
      campaign_id: clampOptStr(params.campaign_id, 128),
      queue_item_id: clampOptStr(params.queue_item_id, 128),
      sender_email: clampStr(params.sender_email, 254),
      recipient_email: clampStr(params.recipient_email, 254),
      subject: clampStr(params.subject, 240),
      message_id: clampStr(params.message_id, 240),
      thread_id: clampOptStr(params.thread_id, 240),
      received_at: clampStr(params.received_at, 64),
      reply_content: clampStr(params.reply_content, 10000),
      classification: params.classification,
      classification_confidence: Math.max(0, Math.min(100, Math.round(params.classification_confidence))),
      classification_summary: clampStr(params.classification_summary, 1000),
      suggested_reply_subject: clampStr(params.suggested_reply_subject, 240),
      suggested_reply_body: clampStr(params.suggested_reply_body, 6000),
      conversation_status: 'unread',
      followups_stopped: Boolean(params.followups_stopped),
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    return replyId;
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, path);
  }
}

export async function updateReplyDoc(
  replyId: string,
  patch: Partial<{
    classification: ReplyClassification;
    classification_confidence: number;
    classification_summary: string;
    suggested_reply_subject: string;
    suggested_reply_body: string;
    conversation_status: ReplyRecord['conversation_status'];
    followups_stopped: boolean;
  }>
): Promise<void> {
  const path = `replies/${replyId}`;
  try {
    const payload: Record<string, unknown> = { updatedAt: serverTimestamp() };
    if (patch.classification !== undefined) payload.classification = patch.classification;
    if (patch.classification_confidence !== undefined) {
      payload.classification_confidence = Math.max(
        0,
        Math.min(100, Math.round(patch.classification_confidence))
      );
    }
    if (patch.classification_summary !== undefined) {
      payload.classification_summary = clampStr(patch.classification_summary, 1000);
    }
    if (patch.suggested_reply_subject !== undefined) {
      payload.suggested_reply_subject = clampStr(patch.suggested_reply_subject, 240);
    }
    if (patch.suggested_reply_body !== undefined) {
      payload.suggested_reply_body = clampStr(patch.suggested_reply_body, 6000);
    }
    if (patch.conversation_status !== undefined) {
      payload.conversation_status = patch.conversation_status;
    }
    if (patch.followups_stopped !== undefined) {
      payload.followups_stopped = Boolean(patch.followups_stopped);
    }
    await updateDoc(doc(db, 'replies', replyId), payload);
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
  }
}

/**
 * Permanently adds an email to the non-deletable global suppression ledger.
 * Safe/idempotent if the email is already suppressed.
 */
export async function addPermanentSuppressionDoc(
  uid: string,
  params: {
    email: string;
    reason: SuppressionReason;
    source: string;
    notes: string;
    channelDocId?: string | null;
    channel_name?: string | null;
    campaign_id?: string | null;
  }
): Promise<string> {
  const normalized = normalizeEmailClient(params.email);
  const emailHash = await computeEmailHashClient(normalized);
  const docId = `${uid}_${emailHash}`;
  const ref = doc(db, 'suppression_list', docId);
  const path = `suppression_list/${docId}`;

  try {
    const existing = await getDoc(ref);
    if (existing.exists()) {
      return docId;
    }
    await setDoc(ref, {
      ownerId: uid,
      email_hash: emailHash,
      email: clampStr(params.email, 254),
      email_normalized: clampStr(normalized, 254),
      channelDocId: clampOptStr(params.channelDocId, 128),
      channel_name: clampOptStr(params.channel_name, 200),
      campaign_id: clampOptStr(params.campaign_id, 128),
      reason: params.reason,
      source: clampStr(params.source || 'manual', 120),
      notes: clampStr(params.notes || '', 1000),
      createdAt: serverTimestamp(),
    });
    return docId;
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, path);
  }
}

export async function logCrmActivity(
  uid: string,
  params: {
    channelDocId: string;
    youtube_channel_id: string;
    channel_name: string;
    campaign_id?: string | null;
    activity_type: CrmActivityRecord['activity_type'];
    title: string;
    details: string;
    previous_stage?: CrmStage | null;
    new_stage?: CrmStage | null;
  }
): Promise<void> {
  const actId = generateOutreachId('act');
  const path = `crm_activities/${actId}`;
  try {
    await setDoc(doc(db, 'crm_activities', actId), {
      ownerId: uid,
      channelDocId: params.channelDocId,
      youtube_channel_id: clampStr(params.youtube_channel_id, 64),
      channel_name: clampStr(params.channel_name, 200),
      campaign_id: clampOptStr(params.campaign_id, 128),
      activity_type: params.activity_type,
      title: clampStr(params.title, 200),
      details: clampStr(params.details, 2000),
      previous_stage: params.previous_stage ?? null,
      new_stage: params.new_stage ?? null,
      createdAt: serverTimestamp(),
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, path);
  }
}

/**
 * Reconciles durable backend scheduler state (e.g., emails dispatched while browser was closed,
 * server-side bounces, or one-click unsubscribe link hits) back into Cloud Firestore.
 */
export async function reconcileBackendSchedulerState(params: {
  uid: string;
  schedulerState: SchedulerStateResponse;
  firestoreQueue: SendingQueueItemRecord[];
  firestoreFollowups: FollowupScheduleRecord[];
  firestoreSuppressions: SuppressionRecord[];
}): Promise<{ syncedJobs: number; syncedFollowups: number; syncedSuppressions: number }> {
  const queueById = new Map(params.firestoreQueue.map((q) => [q.id, q]));
  const followupById = new Map(params.firestoreFollowups.map((f) => [f.id, f]));
  const suppressedSet = new Set(params.firestoreSuppressions.map((s) => s.email_normalized));

  let syncedJobs = 0;
  let syncedFollowups = 0;
  let syncedSuppressions = 0;

  // 1. Sync any server-recorded suppressions (e.g. from /api/unsubscribe/:token or SMTP bounce)
  for (const sup of params.schedulerState.suppressions) {
    if (!suppressedSet.has(sup.email_normalized)) {
      await addPermanentSuppressionDoc(params.uid, {
        email: sup.email,
        reason: sup.reason,
        source: sup.source,
        notes: sup.notes,
        channelDocId: sup.channelDocId,
        campaign_id: sup.campaign_id,
      });
      suppressedSet.add(sup.email_normalized);
      syncedSuppressions += 1;
    }
  }

  // 2. Sync durable queue jobs back to Firestore
  for (const job of params.schedulerState.jobs) {
    if (job.ownerId !== params.uid) continue;
    const existing = queueById.get(job.id);
    if (!existing) {
      // Promoted follow-up job created on backend
      await createSendingQueueDoc(params.uid, {
        id: job.id,
        channelDocId: job.channelDocId,
        youtube_channel_id: job.youtube_channel_id,
        channel_name: job.channel_name,
        campaign_id: job.campaign_id,
        recipient_email: job.recipient_email,
        sender_account: job.sender_account,
        provider_id: job.provider_id,
        subject: job.subject,
        body: job.body,
        followup_step: job.followup_step,
        parent_queue_id: job.parent_queue_id,
        idempotency_key: job.idempotency_key,
        approval_status: job.approval_status,
        status: job.status as QueueEmailStatus,
        scheduled_at: job.scheduled_at,
      });
      if (job.sent_at || job.provider_message_id || job.error_message) {
        await updateSendingQueueDoc(job.id, {
          status: job.status as QueueEmailStatus,
          sent_at: job.sent_at,
          provider_message_id: job.provider_message_id,
          thread_id: job.thread_id,
          error_message: job.error_message,
          retry_count: job.retry_count,
        });
      }
      syncedJobs += 1;
      continue;
    }

    if (
      existing.status !== job.status ||
      existing.provider_message_id !== job.provider_message_id ||
      existing.error_message !== job.error_message ||
      existing.retry_count !== job.retry_count
    ) {
      if (existing.status === 'sent') {
        if (['replied', 'bounced', 'unsubscribed'].includes(job.status)) {
          await updateSendingQueueDoc(job.id, {
            status: job.status as QueueEmailStatus,
            error_message: job.error_message,
          });
          syncedJobs += 1;
        }
      } else {
        await updateSendingQueueDoc(job.id, {
          status: job.status as QueueEmailStatus,
          sent_at: job.sent_at,
          provider_message_id: job.provider_message_id,
          thread_id: job.thread_id,
          error_message: job.error_message,
          retry_count: job.retry_count,
        });
        syncedJobs += 1;
      }
    }
  }

  // 3. Sync follow-up schedules
  for (const f of params.schedulerState.followups) {
    if (f.ownerId !== params.uid) continue;
    const existing = followupById.get(f.id);
    if (existing && (existing.status !== f.status || existing.stop_reason !== f.stop_reason)) {
      await updateFollowupScheduleDoc(f.id, {
        status: f.status,
        stop_reason: f.stop_reason,
      });
      syncedFollowups += 1;
    }
  }

  return { syncedJobs, syncedFollowups, syncedSuppressions };
}
