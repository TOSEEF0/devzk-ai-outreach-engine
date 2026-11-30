import fs from 'node:fs';
import path from 'node:path';
import { logger } from '../config/logger.ts';
import type { EmailProviderRegistry } from '../integrations/emailProviders.ts';
import type {
  EmailProviderId,
  QueueEmailStatus,
  SuppressionReason,
} from '../../shared/types.ts';
import { isValidEmailSyntax } from './emailValidationService.ts';
import {
  appendCompliantOptOutFooter,
  buildUnsubscribeUrl,
  normalizeEmail,
  type ServerSuppressionRecord,
} from './suppressionService.ts';

export interface DurableQueueJob {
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
  status: QueueEmailStatus;
  scheduled_at: string;
  sent_at: string | null;
  provider_message_id: string | null;
  thread_id: string | null;
  error_message: string | null;
  retry_count: number;
  max_retries: number;
  created_at: string;
  updated_at: string;
}

export interface DurableFollowupPlan {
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
}

export interface SchedulerConfigState {
  daily_send_limit: number;
  min_delay_between_sends_sec: number;
  sending_window_start_hour: number;
  sending_window_end_hour: number;
  sending_timezone: string;
  paused_campaign_ids: string[];
  global_paused: boolean;
}

interface PersistedSchedulerState {
  version: number;
  config: SchedulerConfigState;
  last_sent_at: string | null;
  sent_counts_by_date: Record<string, number>;
  sent_counts_by_campaign_date: Record<string, number>;
  completed_idempotency_keys: string[];
  suppressions: Record<string, ServerSuppressionRecord>;
  jobs: Record<string, DurableQueueJob>;
  followups: Record<string, DurableFollowupPlan>;
}

const DEFAULT_CONFIG: SchedulerConfigState = {
  daily_send_limit: 40,
  min_delay_between_sends_sec: 150, // 2.5 minutes between sends
  sending_window_start_hour: 8,
  sending_window_end_hour: 19,
  sending_timezone: 'UTC',
  paused_campaign_ids: [],
  global_paused: false,
};

function createEmptyState(): PersistedSchedulerState {
  return {
    version: 1,
    config: { ...DEFAULT_CONFIG },
    last_sent_at: null,
    sent_counts_by_date: {},
    sent_counts_by_campaign_date: {},
    completed_idempotency_keys: [],
    suppressions: {},
    jobs: {},
    followups: {},
  };
}

export function isWithinSendingWindow(
  now: Date,
  startHour: number,
  endHour: number,
  timeZone: string
): boolean {
  let hour = now.getUTCHours();
  try {
    const formatted = new Intl.DateTimeFormat('en-US', {
      hour: 'numeric',
      hour12: false,
      timeZone: timeZone || 'UTC',
    }).format(now);
    const parsed = Number.parseInt(formatted, 10);
    if (!Number.isNaN(parsed)) {
      hour = parsed === 24 ? 0 : parsed;
    }
  } catch {
    hour = now.getUTCHours();
  }
  if (startHour === endHour) return true;
  if (startHour < endHour) {
    return hour >= startHour && hour < endHour;
  }
  // Overnight window
  return hour >= startHour || hour < endHour;
}

/**
 * Durable Backend Sending Queue & Follow-up Scheduler.
 * - Persists state atomically on disk (temp file + rename) so browser closes & server restarts never lose jobs.
 * - Enforces approval gating, global suppression, idempotency (no duplicate sends), sending windows,
 *   daily limits, polite 2-3 minute spacing, and immediate follow-up stop conditions.
 */
export class DurableSendingScheduler {
  public readonly stateFilePath: string;
  private readonly providerRegistry: EmailProviderRegistry;
  private state: PersistedSchedulerState;
  private timer: ReturnType<typeof setInterval> | null = null;
  private ticking = false;

  constructor(options: {
    stateFilePath?: string;
    providerRegistry: EmailProviderRegistry;
  }) {
    this.stateFilePath =
      options.stateFilePath ?? path.resolve(process.cwd(), 'data', 'scheduler-state.json');
    this.providerRegistry = options.providerRegistry;
    this.state = this.loadStateFromDisk();
    this.recoverOnStartup();
  }

  private loadStateFromDisk(): PersistedSchedulerState {
    try {
      if (fs.existsSync(this.stateFilePath)) {
        const raw = fs.readFileSync(this.stateFilePath, 'utf8');
        const parsed = JSON.parse(raw) as Partial<PersistedSchedulerState>;
        return {
          ...createEmptyState(),
          ...parsed,
          config: { ...DEFAULT_CONFIG, ...(parsed.config ?? {}) },
          suppressions: parsed.suppressions ?? {},
          jobs: parsed.jobs ?? {},
          followups: parsed.followups ?? {},
          completed_idempotency_keys: Array.isArray(parsed.completed_idempotency_keys)
            ? parsed.completed_idempotency_keys
            : [],
        };
      }
    } catch (err) {
      logger.error('Failed to read scheduler state from disk; starting clean', {
        path: this.stateFilePath,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return createEmptyState();
  }

  private persistState(): void {
    const dir = path.dirname(this.stateFilePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmpPath = `${this.stateFilePath}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmpPath, JSON.stringify(this.state, null, 2), 'utf8');
    fs.renameSync(tmpPath, this.stateFilePath);
  }

  /**
   * Called on backend startup/restart: recovers interrupted 'sending' jobs safely without sending duplicates.
   */
  public recoverOnStartup(): { recoveredCount: number; alreadySentCount: number } {
    let recoveredCount = 0;
    let alreadySentCount = 0;
    const completedSet = new Set(this.state.completed_idempotency_keys);
    const nowIso = new Date().toISOString();

    for (const job of Object.values(this.state.jobs)) {
      if (job.status === 'sending') {
        if (completedSet.has(job.idempotency_key) || job.provider_message_id) {
          job.status = 'sent';
          job.updated_at = nowIso;
          alreadySentCount += 1;
        } else {
          // Safely requeue interrupted job for retry
          job.status = 'scheduled';
          job.error_message = 'Recovered after backend restart before provider confirmation.';
          job.updated_at = nowIso;
          recoveredCount += 1;
        }
      }
    }

    if (recoveredCount > 0 || alreadySentCount > 0) {
      this.persistState();
      logger.info('Durable scheduler startup recovery completed', {
        recoveredCount,
        alreadySentCount,
      });
    }

    return { recoveredCount, alreadySentCount };
  }

  public startBackgroundLoop(intervalMs = 15000): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick();
    }, intervalMs);
    this.timer.unref();
    logger.info('Durable outreach scheduler background loop started', { intervalMs });
  }

  public stopBackgroundLoop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  public isRunning(): boolean {
    return this.timer !== null;
  }

  public getConfig(): SchedulerConfigState {
    return { ...this.state.config };
  }

  public updateConfig(patch: Partial<SchedulerConfigState>): SchedulerConfigState {
    this.state.config = {
      ...this.state.config,
      ...patch,
      daily_send_limit: Math.max(1, Math.min(500, patch.daily_send_limit ?? this.state.config.daily_send_limit)),
      min_delay_between_sends_sec: Math.max(
        0,
        Math.min(3600, patch.min_delay_between_sends_sec ?? this.state.config.min_delay_between_sends_sec)
      ),
    };
    this.persistState();
    return this.getConfig();
  }

  public addSuppression(entry: {
    ownerId?: string | null;
    email: string;
    reason: SuppressionReason;
    source: string;
    notes: string;
    campaign_id?: string | null;
    channelDocId?: string | null;
  }): ServerSuppressionRecord {
    const normalized = normalizeEmail(entry.email);
    const existing = this.state.suppressions[normalized];
    if (existing) {
      // Still cancel any active queued jobs & follow-ups for this recipient
      this.haltAllOutreachForRecipient(normalized, `Suppressed (${entry.reason})`, entry.ownerId ?? undefined);
      return existing;
    }
    const record: ServerSuppressionRecord = {
      ownerId: entry.ownerId ?? null,
      email: entry.email.trim(),
      email_normalized: normalized,
      reason: entry.reason,
      source: entry.source,
      notes: entry.notes,
      campaign_id: entry.campaign_id ?? null,
      channelDocId: entry.channelDocId ?? null,
      created_at: new Date().toISOString(),
    };
    this.state.suppressions[normalized] = record;
    this.haltAllOutreachForRecipient(normalized, `Suppressed (${entry.reason})`, entry.ownerId ?? undefined);
    this.persistState();
    return record;
  }

  public isSuppressed(email: string): boolean {
    return Boolean(this.state.suppressions[normalizeEmail(email)]);
  }

  public listSuppressions(ownerId?: string): ServerSuppressionRecord[] {
    return Object.values(this.state.suppressions)
      .filter((s) => !ownerId || !s.ownerId || s.ownerId === ownerId)
      .sort((a, b) => b.created_at.localeCompare(a.created_at));
  }

  public getJob(jobId: string): DurableQueueJob | null {
    return this.state.jobs[jobId] ?? null;
  }

  public enqueueApprovedEmail(params: {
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
  }): { accepted: boolean; reason?: string; job?: DurableQueueJob; followups?: DurableFollowupPlan[] } {
    const normalized = normalizeEmail(params.recipient_email);
    const nowIso = new Date().toISOString();

    // 1. Approval gate
    if (params.approval_status !== 'approved') {
      return {
        accepted: false,
        reason: 'Email draft must be explicitly approved before entering the sending queue.',
      };
    }

    // 2. Recipient syntax check
    if (!isValidEmailSyntax(normalized)) {
      return {
        accepted: false,
        reason: `Invalid recipient email address: ${params.recipient_email}`,
      };
    }

    // 3. Global suppression check
    if (this.isSuppressed(normalized)) {
      return {
        accepted: false,
        reason: `Recipient ${normalized} is on the permanent global suppression list.`,
      };
    }

    // 4. Duplicate idempotency protection
    if (
      this.state.completed_idempotency_keys.includes(params.idempotency_key) ||
      Object.values(this.state.jobs).some(
        (j) =>
          j.idempotency_key === params.idempotency_key &&
          j.status !== 'cancelled' &&
          j.status !== 'failed'
      )
    ) {
      return {
        accepted: false,
        reason: `Duplicate queue job blocked by idempotency key (${params.idempotency_key}).`,
      };
    }

    // 5. Cross-campaign duplicate lead outreach protection (unless explicitly re-authorized & not suppressed)
    if (!params.allow_recontact_same_lead && (params.followup_step ?? 0) === 0) {
      const priorLeadSend = Object.values(this.state.jobs).find(
        (j) =>
          j.recipient_normalized === normalized &&
          j.followup_step === 0 &&
          ['scheduled', 'sending', 'sent', 'replied'].includes(j.status)
      );
      if (priorLeadSend) {
        return {
          accepted: false,
          reason: `Recipient ${normalized} was already queued or contacted (${priorLeadSend.status}). Explicitly authorize re-contact to override.`,
        };
      }
    }

    const job: DurableQueueJob = {
      id: params.id,
      ownerId: params.ownerId,
      channelDocId: params.channelDocId,
      youtube_channel_id: params.youtube_channel_id,
      channel_name: params.channel_name,
      campaign_id: params.campaign_id,
      recipient_email: params.recipient_email.trim(),
      recipient_normalized: normalized,
      sender_account: params.sender_account,
      provider_id: params.provider_id,
      subject: params.subject.trim(),
      body: params.body.trim(),
      followup_step: params.followup_step ?? 0,
      parent_queue_id: params.parent_queue_id ?? null,
      idempotency_key: params.idempotency_key,
      approval_status: 'approved',
      status: 'scheduled',
      scheduled_at: params.scheduled_at ?? nowIso,
      sent_at: null,
      provider_message_id: null,
      thread_id: null,
      error_message: null,
      retry_count: 0,
      max_retries: 2,
      created_at: nowIso,
      updated_at: nowIso,
    };

    this.state.jobs[job.id] = job;

    const createdFollowups: DurableFollowupPlan[] = [];
    if (params.followups && params.followups.length > 0) {
      const baseTime = new Date(job.scheduled_at).getTime();
      for (const f of params.followups) {
        const scheduledFor = new Date(baseTime + f.delay_days * 24 * 60 * 60 * 1000).toISOString();
        const plan: DurableFollowupPlan = {
          id: f.id,
          ownerId: params.ownerId,
          channelDocId: params.channelDocId,
          campaign_id: params.campaign_id,
          initial_queue_id: job.id,
          recipient_email: job.recipient_email,
          recipient_normalized: normalized,
          step_number: f.step_number,
          subject: f.subject.trim(),
          body: f.body.trim(),
          delay_days: f.delay_days,
          scheduled_for: scheduledFor,
          status: 'scheduled',
          stop_reason: null,
          created_at: nowIso,
          updated_at: nowIso,
        };
        this.state.followups[plan.id] = plan;
        createdFollowups.push(plan);
      }
    }

    this.persistState();
    return { accepted: true, job, followups: createdFollowups };
  }

  public cancelJob(jobId: string, reason = 'Cancelled by user'): DurableQueueJob | null {
    const job = this.state.jobs[jobId];
    if (!job || job.status === 'sent') return null;
    job.status = 'cancelled';
    job.error_message = reason;
    job.updated_at = new Date().toISOString();
    // Cancel child follow-ups too
    for (const f of Object.values(this.state.followups)) {
      if (f.initial_queue_id === jobId && f.status === 'scheduled') {
        f.status = 'cancelled';
        f.stop_reason = reason;
        f.updated_at = job.updated_at;
      }
    }
    this.persistState();
    return job;
  }

  public retryFailedJob(jobId: string): { ok: boolean; job?: DurableQueueJob; reason?: string } {
    const job = this.state.jobs[jobId];
    if (!job) return { ok: false, reason: 'Queue job not found.' };
    if (job.status !== 'failed') {
      return { ok: false, reason: `Only failed jobs can be retried (current status: ${job.status}).` };
    }
    if (this.isSuppressed(job.recipient_normalized)) {
      job.status = 'suppressed';
      job.error_message = 'Recipient is on the global suppression list.';
      job.updated_at = new Date().toISOString();
      this.persistState();
      return { ok: false, reason: 'Cannot retry: recipient is suppressed.' };
    }
    job.status = 'scheduled';
    job.error_message = null;
    job.scheduled_at = new Date().toISOString();
    job.updated_at = new Date().toISOString();
    this.persistState();
    return { ok: true, job };
  }

  public pauseCampaign(campaignId: string): void {
    if (!this.state.config.paused_campaign_ids.includes(campaignId)) {
      this.state.config.paused_campaign_ids.push(campaignId);
      this.persistState();
    }
  }

  public resumeCampaign(campaignId: string): void {
    this.state.config.paused_campaign_ids = this.state.config.paused_campaign_ids.filter(
      (id) => id !== campaignId
    );
    this.persistState();
  }

  public haltAllOutreachForRecipient(
    recipientEmail: string,
    reason: string,
    ownerId?: string
  ): {
    stoppedFollowups: number;
    cancelledQueued: number;
  } {
    const normalized = normalizeEmail(recipientEmail);
    const nowIso = new Date().toISOString();
    let stoppedFollowups = 0;
    let cancelledQueued = 0;

    for (const f of Object.values(this.state.followups)) {
      if (ownerId && f.ownerId !== ownerId) continue;
      if (f.recipient_normalized === normalized && (f.status === 'scheduled' || f.status === 'queued')) {
        f.status = 'stopped';
        f.stop_reason = reason;
        f.updated_at = nowIso;
        stoppedFollowups += 1;
      }
    }

    for (const j of Object.values(this.state.jobs)) {
      if (ownerId && j.ownerId !== ownerId) continue;
      if (
        j.recipient_normalized === normalized &&
        (j.status === 'scheduled' || j.status === 'approved' || j.status === 'pending_approval')
      ) {
        j.status = reason.toLowerCase().includes('suppressed') ? 'suppressed' : 'cancelled';
        j.error_message = reason;
        j.updated_at = nowIso;
        cancelledQueued += 1;
      }
    }

    if (stoppedFollowups > 0 || cancelledQueued > 0) {
      this.persistState();
    }
    return { stoppedFollowups, cancelledQueued };
  }

  public recordReplyReceived(params: {
    ownerId?: string;
    recipientEmail: string;
    suppressRecipient?: boolean;
    reason?: string;
  }): { stoppedFollowups: number; cancelledQueued: number } {
    const normalized = normalizeEmail(params.recipientEmail);
    const nowIso = new Date().toISOString();
    for (const j of Object.values(this.state.jobs)) {
      if (params.ownerId && j.ownerId !== params.ownerId) continue;
      if (j.recipient_normalized === normalized && j.status === 'sent') {
        j.status = params.suppressRecipient ? 'unsubscribed' : 'replied';
        j.updated_at = nowIso;
      }
    }
    if (params.suppressRecipient) {
      this.addSuppression({
        ownerId: params.ownerId ?? null,
        email: normalized,
        reason: 'reply_opt_out',
        source: 'reply_classification',
        notes: params.reason ?? 'Recipient requested to unsubscribe / opt out in reply.',
      });
    }
    const stopped = this.haltAllOutreachForRecipient(
      normalized,
      params.reason ?? 'Recipient replied — follow-ups automatically stopped.',
      params.ownerId
    );
    this.persistState();
    return stopped;
  }

  public listJobs(ownerId?: string): DurableQueueJob[] {
    return Object.values(this.state.jobs)
      .filter((j) => !ownerId || j.ownerId === ownerId)
      .sort((a, b) => b.created_at.localeCompare(a.created_at));
  }

  public listFollowups(ownerId?: string): DurableFollowupPlan[] {
    return Object.values(this.state.followups)
      .filter((f) => !ownerId || f.ownerId === ownerId)
      .sort((a, b) => a.scheduled_for.localeCompare(b.scheduled_for));
  }

  /**
   * Executes one scheduler cycle: promotes due follow-ups, checks sending window, spacing, daily limits,
   * suppression, and dispatches at most ONE due approved email per tick to honor spacing strictly.
   */
  public async tick(now: Date = new Date()): Promise<{
    dispatchedJobId: string | null;
    status: string;
    reason?: string;
  }> {
    if (this.ticking) {
      return { dispatchedJobId: null, status: 'busy' };
    }
    this.ticking = true;
    try {
      const cfg = this.state.config;
      if (cfg.global_paused) {
        return { dispatchedJobId: null, status: 'paused', reason: 'Global sending scheduler is paused.' };
      }

      // 1. Promote due follow-ups whose initial email was sent and no stop condition fired
      const nowMs = now.getTime();
      for (const f of Object.values(this.state.followups)) {
        if (f.status !== 'scheduled') continue;
        if (new Date(f.scheduled_for).getTime() > nowMs) continue;

        if (this.isSuppressed(f.recipient_normalized)) {
          f.status = 'stopped';
          f.stop_reason = 'Recipient is on the global suppression list.';
          f.updated_at = now.toISOString();
          continue;
        }

        const initial = this.state.jobs[f.initial_queue_id];
        if (!initial) {
          f.status = 'cancelled';
          f.stop_reason = 'Initial email job missing.';
          f.updated_at = now.toISOString();
          continue;
        }
        if (initial.status === 'replied' || initial.status === 'bounced' || initial.status === 'unsubscribed' || initial.status === 'suppressed') {
          f.status = 'stopped';
          f.stop_reason = `Initial outreach status is "${initial.status}".`;
          f.updated_at = now.toISOString();
          continue;
        }
        if (initial.status !== 'sent') {
          // Wait until initial outreach is actually sent
          continue;
        }

        // Promote to sending queue as an approved follow-up
        const followupJobId = `q_${f.id}`;
        const idempKey = `${f.ownerId}:${f.channelDocId}:step${f.step_number}:${f.initial_queue_id}`;
        if (!this.state.jobs[followupJobId] && !this.state.completed_idempotency_keys.includes(idempKey)) {
          this.state.jobs[followupJobId] = {
            id: followupJobId,
            ownerId: f.ownerId,
            channelDocId: f.channelDocId,
            youtube_channel_id: initial.youtube_channel_id,
            channel_name: initial.channel_name,
            campaign_id: f.campaign_id,
            recipient_email: f.recipient_email,
            recipient_normalized: f.recipient_normalized,
            sender_account: initial.sender_account,
            provider_id: initial.provider_id,
            subject: f.subject,
            body: f.body,
            followup_step: f.step_number,
            parent_queue_id: initial.id,
            idempotency_key: idempKey,
            approval_status: 'approved',
            status: 'scheduled',
            scheduled_at: now.toISOString(),
            sent_at: null,
            provider_message_id: null,
            thread_id: initial.thread_id,
            error_message: null,
            retry_count: 0,
            max_retries: 2,
            created_at: now.toISOString(),
            updated_at: now.toISOString(),
          };
          f.status = 'queued';
          f.updated_at = now.toISOString();
        }
      }

      // 2. Sending window check
      if (
        !isWithinSendingWindow(
          now,
          cfg.sending_window_start_hour,
          cfg.sending_window_end_hour,
          cfg.sending_timezone
        )
      ) {
        return {
          dispatchedJobId: null,
          status: 'outside_window',
          reason: `Outside configured sending window (${cfg.sending_window_start_hour}:00–${cfg.sending_window_end_hour}:00 ${cfg.sending_timezone}).`,
        };
      }

      // 3. Daily sending limit check
      const dateKey = now.toISOString().slice(0, 10);
      const sentToday = this.state.sent_counts_by_date[dateKey] ?? 0;
      if (sentToday >= cfg.daily_send_limit) {
        return {
          dispatchedJobId: null,
          status: 'daily_limit_reached',
          reason: `Daily sending limit reached (${sentToday}/${cfg.daily_send_limit}).`,
        };
      }

      // 4. Inter-message spacing check
      if (this.state.last_sent_at && cfg.min_delay_between_sends_sec > 0) {
        const elapsedSec = (nowMs - new Date(this.state.last_sent_at).getTime()) / 1000;
        if (elapsedSec < cfg.min_delay_between_sends_sec) {
          return {
            dispatchedJobId: null,
            status: 'spacing_wait',
            reason: `Respecting ${cfg.min_delay_between_sends_sec}s spacing between messages.`,
          };
        }
      }

      // 5. Pick oldest due approved scheduled job
      const dueJobs = Object.values(this.state.jobs)
        .filter((j) => {
          if (j.status !== 'scheduled') return false;
          if (j.approval_status !== 'approved') return false;
          if (j.campaign_id && cfg.paused_campaign_ids.includes(j.campaign_id)) return false;
          return new Date(j.scheduled_at).getTime() <= nowMs;
        })
        .sort((a, b) => a.scheduled_at.localeCompare(b.scheduled_at));

      const nextJob = dueJobs[0];
      if (!nextJob) {
        this.persistState();
        return { dispatchedJobId: null, status: 'idle' };
      }

      // 6. Final pre-send suppression & duplicate check
      if (this.isSuppressed(nextJob.recipient_normalized)) {
        nextJob.status = 'suppressed';
        nextJob.error_message = 'Blocked immediately prior to send: recipient is on the suppression list.';
        nextJob.updated_at = now.toISOString();
        this.persistState();
        return { dispatchedJobId: nextJob.id, status: 'suppressed' };
      }

      if (this.state.completed_idempotency_keys.includes(nextJob.idempotency_key)) {
        nextJob.status = 'cancelled';
        nextJob.error_message = 'Duplicate send prevented by idempotency ledger.';
        nextJob.updated_at = now.toISOString();
        this.persistState();
        return { dispatchedJobId: nextJob.id, status: 'duplicate_prevented' };
      }

      const adapter = this.providerRegistry.getAdapter(nextJob.provider_id);
      if (!adapter) {
        nextJob.status = 'failed';
        nextJob.error_message = `Email provider "${nextJob.provider_id}" is not registered.`;
        nextJob.updated_at = now.toISOString();
        this.persistState();
        return { dispatchedJobId: nextJob.id, status: 'failed', reason: nextJob.error_message };
      }

      // Transition to sending and flush to disk BEFORE network call
      nextJob.status = 'sending';
      nextJob.updated_at = now.toISOString();
      this.persistState();

      const unsubscribeUrl = buildUnsubscribeUrl({
        email: nextJob.recipient_email,
        campaignId: nextJob.campaign_id,
        channelDocId: nextJob.channelDocId,
      });
      const finalBody = appendCompliantOptOutFooter(nextJob.body, unsubscribeUrl);

      const sendResult = await adapter.sendEmail({
        to: nextJob.recipient_email,
        subject: nextJob.subject,
        textBody: finalBody,
        fromAddress: nextJob.sender_account,
        inReplyToMessageId: nextJob.thread_id,
        unsubscribeUrl,
        idempotencyKey: nextJob.idempotency_key,
      });

      const doneIso = new Date().toISOString();
      if (sendResult.ok) {
        nextJob.status = 'sent';
        nextJob.sent_at = sendResult.sent_at;
        nextJob.provider_message_id = sendResult.provider_message_id;
        nextJob.thread_id = sendResult.thread_id;
        nextJob.error_message = null;
        nextJob.updated_at = doneIso;

        this.state.last_sent_at = sendResult.sent_at;
        this.state.sent_counts_by_date[dateKey] = sentToday + 1;
        if (nextJob.campaign_id) {
          const campKey = `${nextJob.campaign_id}:${dateKey}`;
          this.state.sent_counts_by_campaign_date[campKey] =
            (this.state.sent_counts_by_campaign_date[campKey] ?? 0) + 1;
        }
        this.state.completed_idempotency_keys.push(nextJob.idempotency_key);

        // If this was a promoted follow-up, mark follow-up plan as sent
        if (nextJob.followup_step > 0 && nextJob.parent_queue_id) {
          for (const f of Object.values(this.state.followups)) {
            if (f.initial_queue_id === nextJob.parent_queue_id && f.step_number === nextJob.followup_step) {
              f.status = 'sent';
              f.updated_at = doneIso;
            }
          }
        }

        this.persistState();
        return { dispatchedJobId: nextJob.id, status: 'sent' };
      }

      // Handle bounce immediately with permanent suppression + follow-up stop
      if (sendResult.is_bounce) {
        nextJob.status = 'bounced';
        nextJob.error_message = sendResult.error_message ?? 'Recipient email bounced.';
        nextJob.updated_at = doneIso;
        this.addSuppression({
          email: nextJob.recipient_email,
          reason: 'bounce',
          source: nextJob.provider_id,
          notes: nextJob.error_message,
          campaign_id: nextJob.campaign_id,
          channelDocId: nextJob.channelDocId,
        });
        this.persistState();
        return { dispatchedJobId: nextJob.id, status: 'bounced', reason: nextJob.error_message };
      }

      // Transient vs permanent failure
      nextJob.retry_count += 1;
      nextJob.error_message = sendResult.error_message ?? 'Email delivery failed.';
      if (!sendResult.is_auth_error && nextJob.retry_count <= nextJob.max_retries) {
        // Exponential retry delay (5m, 15m)
        const retryAt = new Date(Date.now() + nextJob.retry_count * 5 * 60 * 1000).toISOString();
        nextJob.status = 'scheduled';
        nextJob.scheduled_at = retryAt;
      } else {
        nextJob.status = 'failed';
      }
      nextJob.updated_at = doneIso;
      this.persistState();
      return { dispatchedJobId: nextJob.id, status: nextJob.status, reason: nextJob.error_message };
    } finally {
      this.ticking = false;
    }
  }
}
