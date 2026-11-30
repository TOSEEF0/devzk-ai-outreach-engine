import { useMemo, useState, type FormEvent } from 'react';
import { Inbox, Plus, RefreshCw, Send } from 'lucide-react';
import type {
  ChannelRecord,
  EmailProviderPolicyStatus,
  EmailResearchRecord,
  FollowupScheduleRecord,
  ReplyRecord,
  SendingQueueItemRecord,
  UserSettingsRecord,
} from '../../shared/types.ts';
import { api } from '../api/client.ts';
import { EmptyState } from '../components/EmptyState.tsx';
import {
  addPermanentSuppressionDoc,
  createReplyDoc,
  createSendingQueueDoc,
  generateOutreachId,
  logCrmActivity,
  updateFollowupScheduleDoc,
  updateReplyDoc,
} from '../firebase/firestoreOutreachService.ts';
import {
  incrementGeminiCallsUsed,
  toggleChannelDoNotContact,
  updateChannelCrmAndQualification,
} from '../firebase/firestoreService.ts';

interface InboxRepliesPageProps {
  uid: string;
  channels: ChannelRecord[];
  researchByChannelId: Record<string, EmailResearchRecord>;
  queueItems: SendingQueueItemRecord[];
  followups: FollowupScheduleRecord[];
  replies: ReplyRecord[];
  settings: UserSettingsRecord;
  activeProvider: EmailProviderPolicyStatus | null;
  onSyncScheduler: () => Promise<void>;
}

export function InboxRepliesPage({
  uid,
  channels,
  researchByChannelId,
  queueItems,
  followups,
  replies,
  settings,
  activeProvider,
  onSyncScheduler,
}: InboxRepliesPageProps) {
  const [selectedReplyId, setSelectedReplyId] = useState<string | null>(replies[0]?.id ?? null);
  const [showLogForm, setShowLogForm] = useState(false);

  // Manual/inbound reply intake form state
  const [intakeChannelId, setIntakeChannelId] = useState(channels[0]?.id ?? '');
  const [intakeSubject, setIntakeSubject] = useState('');
  const [intakeContent, setIntakeContent] = useState('');

  // Editable suggested reply state (NEVER auto-sent!)
  const [replyDraftSubject, setReplyDraftSubject] = useState('');
  const [replyDraftBody, setReplyDraftBody] = useState('');
  const [confirmSendReply, setConfirmSendReply] = useState(false);

  const [busy, setBusy] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  const activeReply = replies.find((r) => r.id === selectedReplyId) ?? replies[0] ?? null;
  const channelById = useMemo(() => new Map(channels.map((c) => [c.id, c])), [channels]);

  const handleSelectReply = (r: ReplyRecord) => {
    setSelectedReplyId(r.id);
    setReplyDraftSubject(r.suggested_reply_subject);
    setReplyDraftBody(r.suggested_reply_body);
    if (r.conversation_status === 'unread') {
      void updateReplyDoc(r.id, { conversation_status: 'reviewed' });
    }
  };

  const stopFollowupsAndRecordReply = async (params: {
    channel: ChannelRecord;
    senderEmail: string;
    subject: string;
    content: string;
    messageId: string;
    threadId: string | null;
    receivedAt: string;
  }) => {
    const relatedQueue = queueItems.find(
      (q) => q.channelDocId === params.channel.id && q.followup_step === 0
    );

    // 1. Classify with Gemini on backend (or honest fallback if Gemini unconfigured)
    let classification: ReplyRecord['classification'] = 'Unclear';
    let confidence = 50;
    let summary = 'Reply logged for human review.';
    let suggestedSubject = `Re: ${params.subject}`;
    let suggestedBody = `Hi ${params.channel.channel_name} team,\n\nThank you for getting back to me!`;
    let shouldSuppress = /\b(unsubscribe|remove me|stop emailing|opt out)\b/i.test(params.content);
    let suggestedStage: ChannelRecord['crm_stage'] = shouldSuppress ? 'Do Not Contact' : 'Replied';

    try {
      const cls = await api.classifyReply({
        model: settings.geminiModel ?? 'gemini-4-hydrogen',
        channel_name: params.channel.channel_name,
        original_subject: relatedQueue?.subject ?? '',
        original_body: relatedQueue?.body ?? '',
        reply_subject: params.subject,
        reply_content: params.content,
        business_website: settings.businessWebsite ?? null,
      });
      classification = cls.classification;
      confidence = cls.confidence;
      summary = cls.summary;
      suggestedSubject = cls.suggested_reply_subject;
      suggestedBody = cls.suggested_reply_body;
      shouldSuppress = cls.should_suppress;
      suggestedStage = cls.suggested_crm_stage;
      await incrementGeminiCallsUsed(uid, 1);
    } catch {
      if (shouldSuppress) {
        classification = 'Unsubscribe';
        summary = 'Prospect requested to unsubscribe / opt out.';
      }
    }

    // 2. Immediately stop all pending follow-ups in durable backend scheduler + Firestore
    await api.recordReplyStopInScheduler({
      recipient_email: params.senderEmail,
      suppress_recipient: shouldSuppress,
      reason: `Reply classified as "${classification}" — follow-ups halted automatically.`,
    });

    const pendingFollowups = followups.filter(
      (f) =>
        f.recipient_normalized === params.senderEmail.trim().toLowerCase() &&
        (f.status === 'scheduled' || f.status === 'queued')
    );
    for (const f of pendingFollowups) {
      await updateFollowupScheduleDoc(f.id, {
        status: 'stopped',
        stop_reason: `Reply received (${classification}).`,
      });
    }

    // 3. If Unsubscribe, permanently suppress & mark DNC
    if (shouldSuppress) {
      await toggleChannelDoNotContact(params.channel.id, true);
      await addPermanentSuppressionDoc(uid, {
        email: params.senderEmail,
        reason: 'reply_opt_out',
        source: 'reply_classification',
        notes: summary,
        channelDocId: params.channel.id,
        channel_name: params.channel.channel_name,
        campaign_id: params.channel.campaign_ids[0] ?? null,
      });
    } else if (suggestedStage) {
      await updateChannelCrmAndQualification(params.channel.id, {
        crm_stage: suggestedStage,
      });
    }

    // 4. Persist reply document
    const replyId = await createReplyDoc(uid, {
      channelDocId: params.channel.id,
      youtube_channel_id: params.channel.youtube_channel_id,
      channel_name: params.channel.channel_name,
      campaign_id: params.channel.campaign_ids[0] ?? null,
      queue_item_id: relatedQueue?.id ?? null,
      sender_email: params.senderEmail,
      recipient_email: activeProvider?.sender_address ?? 'team@devzk.dev',
      subject: params.subject,
      message_id: params.messageId,
      thread_id: params.threadId,
      received_at: params.receivedAt,
      reply_content: params.content,
      classification,
      classification_confidence: confidence,
      classification_summary: summary,
      suggested_reply_subject: suggestedSubject,
      suggested_reply_body: suggestedBody,
      followups_stopped: true,
    });

    await logCrmActivity(uid, {
      channelDocId: params.channel.id,
      youtube_channel_id: params.channel.youtube_channel_id,
      channel_name: params.channel.channel_name,
      campaign_id: params.channel.campaign_ids[0] ?? null,
      activity_type: 'reply_received',
      title: `Reply classified: ${classification} (${confidence}%)`,
      details: `${summary} Pending follow-ups automatically stopped.`,
      previous_stage: params.channel.crm_stage ?? 'Contacted',
      new_stage: suggestedStage ?? 'Replied',
    });

    await onSyncScheduler();
    return { replyId, classification, suggestedSubject, suggestedBody };
  };

  const handleLogManualReply = async (e: FormEvent) => {
    e.preventDefault();
    const channel = channelById.get(intakeChannelId);
    if (!channel || !intakeContent.trim()) return;
    const senderEmail =
      researchByChannelId[channel.id]?.primary_email ||
      queueItems.find((q) => q.channelDocId === channel.id)?.recipient_email;
    if (!senderEmail) {
      setStatusMessage({
        kind: 'err',
        text: 'Selected channel has no recorded email address. Research or assign an email first.',
      });
      return;
    }

    setBusy('log');
    setStatusMessage(null);
    try {
      const res = await stopFollowupsAndRecordReply({
        channel,
        senderEmail,
        subject: intakeSubject.trim() || `Re: Outreach to ${channel.channel_name}`,
        content: intakeContent.trim(),
        messageId: `manual_${Date.now()}`,
        threadId: queueItems.find((q) => q.channelDocId === channel.id)?.thread_id ?? null,
        receivedAt: new Date().toISOString(),
      });
      setSelectedReplyId(res.replyId);
      setReplyDraftSubject(res.suggestedSubject);
      setReplyDraftBody(res.suggestedBody);
      setIntakeSubject('');
      setIntakeContent('');
      setShowLogForm(false);
      setStatusMessage({
        kind: 'ok',
        text: `Reply logged, classified as "${res.classification}", and all pending follow-ups halted immediately.`,
      });
    } catch (err) {
      setStatusMessage({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Failed to log reply.',
      });
    } finally {
      setBusy(null);
    }
  };

  const handleSyncProviderInbox = async () => {
    if (!activeProvider || !activeProvider.supports_reply_sync) {
      setStatusMessage({
        kind: 'err',
        text: 'Active email provider does not support automatic inbox sync (SMTP is send-only; Gmail is disabled per your preference). Connect Zoho Mail OAuth 2.0 or Microsoft Graph in Settings, or use "Log Incoming Reply" below.',
      });
      return;
    }
    setBusy('sync');
    setStatusMessage(null);
    try {
      const res = await api.syncProviderReplies(activeProvider.id);
      if (!res.ok) {
        setStatusMessage({ kind: 'err', text: res.message });
        return;
      }
      const existingMsgIds = new Set(replies.map((r) => r.message_id));
      let imported = 0;
      for (const msg of res.replies) {
        if (existingMsgIds.has(msg.message_id)) continue;
        const matchedChannel = channels.find(
          (c) =>
            researchByChannelId[c.id]?.primary_email?.toLowerCase() === msg.from_email.toLowerCase()
        );
        if (!matchedChannel) continue;
        await stopFollowupsAndRecordReply({
          channel: matchedChannel,
          senderEmail: msg.from_email,
          subject: msg.subject,
          content: msg.body_text,
          messageId: msg.message_id,
          threadId: msg.thread_id,
          receivedAt: msg.received_at,
        });
        imported += 1;
      }
      setStatusMessage({
        kind: 'ok',
        text: `${res.message} Matched and classified ${imported} new prospect reply(ies).`,
      });
    } catch (err) {
      setStatusMessage({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Inbox sync failed.',
      });
    } finally {
      setBusy(null);
    }
  };

  const handleConfirmQueueApprovedReply = async () => {
    if (!activeReply) return;
    if (!activeProvider) {
      setStatusMessage({
        kind: 'err',
        text: 'No permitted email provider is configured. Configure Custom Domain SMTP or Microsoft Graph in Settings.',
      });
      setConfirmSendReply(false);
      return;
    }
    setBusy('send-reply');
    setStatusMessage(null);
    try {
      const subject = replyDraftSubject.trim() || activeReply.suggested_reply_subject;
      const body = replyDraftBody.trim() || activeReply.suggested_reply_body;
      const queueId = generateOutreachId('qrep');
      const nowIso = new Date().toISOString();
      const idempotencyKey = `${uid}:${activeReply.channelDocId}:reply:${activeReply.id}`;

      const enqueue = await api.enqueueApprovedEmail({
        id: queueId,
        ownerId: uid,
        channelDocId: activeReply.channelDocId,
        youtube_channel_id: activeReply.youtube_channel_id,
        channel_name: activeReply.channel_name,
        campaign_id: activeReply.campaign_id,
        recipient_email: activeReply.sender_email,
        sender_account: activeProvider.sender_address || 'team@devzk.dev',
        provider_id: activeProvider.id,
        subject,
        body,
        followup_step: 0,
        parent_queue_id: activeReply.queue_item_id,
        idempotency_key: idempotencyKey,
        approval_status: 'approved',
        scheduled_at: nowIso,
        allow_recontact_same_lead: true,
      });
      if (!enqueue.accepted) {
        throw new Error(enqueue.reason || 'Failed to queue response.');
      }
      await createSendingQueueDoc(uid, {
        id: queueId,
        channelDocId: activeReply.channelDocId,
        youtube_channel_id: activeReply.youtube_channel_id,
        channel_name: activeReply.channel_name,
        campaign_id: activeReply.campaign_id,
        recipient_email: activeReply.sender_email,
        sender_account: activeProvider.sender_address || 'team@devzk.dev',
        provider_id: activeProvider.id,
        subject,
        body,
        followup_step: 0,
        parent_queue_id: activeReply.queue_item_id,
        idempotency_key: idempotencyKey,
        approval_status: 'approved',
        status: 'scheduled',
        scheduled_at: nowIso,
      });
      await updateReplyDoc(activeReply.id, {
        suggested_reply_subject: subject,
        suggested_reply_body: body,
        conversation_status: 'responded',
      });
      setStatusMessage({
        kind: 'ok',
        text: `Human-approved reply queued for delivery to ${activeReply.sender_email}.`,
      });
    } catch (err) {
      setStatusMessage({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Failed to queue reply.',
      });
    } finally {
      setConfirmSendReply(false);
      setBusy(null);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h2 className="text-lg font-semibold text-neutral-900">Inbox &amp; Reply Management</h2>
          <p className="mt-0.5 text-sm text-neutral-600">
            Classifies replies with Gemini into 10 categories, automatically halts pending
            follow-ups, and prepares human-editable response drafts. Suggested responses are NEVER
            auto-sent.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={busy !== null}
            onClick={() => void handleSyncProviderInbox()}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium border border-neutral-300 rounded-md bg-white text-neutral-900 hover:bg-neutral-50 disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${busy === 'sync' ? 'animate-spin' : ''}`} />
            Sync Provider Inbox
          </button>
          <button
            type="button"
            onClick={() => setShowLogForm((v) => !v)}
            className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium bg-neutral-900 text-white rounded-md hover:bg-neutral-800"
          >
            <Plus className="w-3.5 h-3.5" />
            Log Incoming Reply
          </button>
        </div>
      </div>

      {statusMessage && (
        <div
          className={`border rounded-md p-3 text-xs bg-white ${
            statusMessage.kind === 'ok'
              ? 'border-neutral-300 text-neutral-800'
              : 'border-red-300 text-red-700'
          }`}
        >
          {statusMessage.text}
        </div>
      )}

      {showLogForm && (
        <form
          onSubmit={(e) => void handleLogManualReply(e)}
          className="border border-neutral-300 rounded-md bg-white p-5 space-y-3 text-xs"
        >
          <div className="font-semibold text-neutral-900">
            Log Incoming Prospect Reply (Classifies with Gemini &amp; Stops Follow-Ups)
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-[11px] text-neutral-500 mb-1">Prospect Channel</label>
              <select
                value={intakeChannelId}
                onChange={(e) => setIntakeChannelId(e.target.value)}
                required
                className="w-full border border-neutral-300 rounded-md px-3 py-1.5 bg-white text-neutral-900"
              >
                {channels.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.channel_name} ({researchByChannelId[c.id]?.primary_email ?? 'no email'})
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-[11px] text-neutral-500 mb-1">Reply Subject</label>
              <input
                type="text"
                value={intakeSubject}
                onChange={(e) => setIntakeSubject(e.target.value)}
                placeholder="Re: Video editing for your channel"
                className="w-full border border-neutral-300 rounded-md px-3 py-1.5 text-neutral-900"
              />
            </div>
          </div>
          <div>
            <label className="block text-[11px] text-neutral-500 mb-1">Prospect Reply Content</label>
            <textarea
              rows={4}
              required
              value={intakeContent}
              onChange={(e) => setIntakeContent(e.target.value)}
              placeholder="Paste the creator's reply message here..."
              className="w-full border border-neutral-300 rounded-md px-3 py-2 text-neutral-900"
            />
          </div>
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setShowLogForm(false)}
              className="px-3 py-1.5 border border-neutral-300 rounded-md text-neutral-700"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={busy !== null}
              className="px-4 py-1.5 bg-neutral-900 text-white rounded-md font-medium hover:bg-neutral-800 disabled:opacity-50"
            >
              {busy === 'log' ? 'Classifying & Saving...' : 'Classify Reply & Stop Follow-Ups'}
            </button>
          </div>
        </form>
      )}

      {replies.length === 0 ? (
        <EmptyState
          title="No prospect replies recorded yet"
          description="When prospects reply via a synced mailbox (Microsoft Graph) or when you log an incoming reply from your custom-domain inbox, Gemini classifies it here and immediately stops follow-ups."
          actionLabel="Log Incoming Reply"
          onAction={() => setShowLogForm(true)}
        />
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          <div className="lg:col-span-4 border border-neutral-200 rounded-md bg-white divide-y divide-neutral-200 max-h-[640px] overflow-y-auto">
            {replies.map((r) => (
              <div
                key={r.id}
                onClick={() => handleSelectReply(r)}
                className={`p-3.5 cursor-pointer hover:bg-neutral-50 ${
                  activeReply?.id === r.id ? 'bg-neutral-50' : ''
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-neutral-900 truncate">
                    {r.channel_name}
                  </span>
                  <span className="font-mono text-[11px] text-neutral-700 shrink-0">
                    {r.classification}
                  </span>
                </div>
                <div className="mt-0.5 text-[11px] text-neutral-600 truncate">{r.subject}</div>
                <div className="mt-1 flex items-center justify-between text-[11px] text-neutral-400">
                  <span className="font-mono">{r.conversation_status}</span>
                  <span>{new Date(r.received_at).toLocaleDateString()}</span>
                </div>
              </div>
            ))}
          </div>

          <div className="lg:col-span-8 border border-neutral-200 rounded-md bg-white p-5 space-y-4 text-xs">
            {activeReply ? (
              <>
                <div className="flex flex-wrap items-start justify-between gap-3 border-b border-neutral-200 pb-3">
                  <div>
                    <div className="flex items-center gap-2">
                      <Inbox className="w-4 h-4 text-neutral-700" />
                      <h3 className="text-sm font-semibold text-neutral-900">
                        {activeReply.channel_name}
                      </h3>
                    </div>
                    <p className="mt-0.5 text-neutral-500 font-mono">
                      From: {activeReply.sender_email} · {new Date(activeReply.received_at).toLocaleString()}
                    </p>
                  </div>
                  <div className="text-right">
                    <div className="font-mono font-semibold text-neutral-900">
                      {activeReply.classification} ({activeReply.classification_confidence}%)
                    </div>
                    <div className="text-[11px] text-neutral-500">
                      {activeReply.followups_stopped
                        ? 'Pending follow-ups automatically stopped'
                        : 'Follow-ups active'}
                    </div>
                  </div>
                </div>

                <div className="border border-neutral-200 rounded-md p-3.5 space-y-1.5">
                  <div className="font-semibold text-neutral-900">{activeReply.subject}</div>
                  <p className="text-neutral-800 whitespace-pre-wrap leading-relaxed">
                    {activeReply.reply_content}
                  </p>
                </div>

                <div className="text-neutral-600 border-l-2 border-neutral-300 pl-3">
                  <strong>Gemini Classification Summary:</strong> {activeReply.classification_summary}
                </div>

                {/* Human-editable suggested response */}
                <div className="border-t border-neutral-200 pt-4 space-y-3">
                  <div className="font-semibold text-neutral-900">
                    Suggested Response Draft (Requires Explicit Human Approval)
                  </div>
                  <input
                    type="text"
                    value={replyDraftSubject || activeReply.suggested_reply_subject}
                    onChange={(e) => setReplyDraftSubject(e.target.value)}
                    className="w-full border border-neutral-300 rounded-md px-3 py-1.5 text-xs text-neutral-900"
                  />
                  <textarea
                    rows={5}
                    value={replyDraftBody || activeReply.suggested_reply_body}
                    onChange={(e) => setReplyDraftBody(e.target.value)}
                    className="w-full border border-neutral-300 rounded-md px-3 py-2 text-xs text-neutral-900"
                  />
                  <div className="flex justify-end gap-2">
                    <button
                      type="button"
                      disabled={activeReply.classification === 'Unsubscribe' || busy !== null}
                      onClick={() => setConfirmSendReply(true)}
                      className="inline-flex items-center gap-1.5 px-4 py-1.5 bg-neutral-900 text-white rounded-md font-medium hover:bg-neutral-800 disabled:opacity-50"
                    >
                      <Send className="w-3.5 h-3.5" />
                      Approve &amp; Queue Reply
                    </button>
                  </div>
                </div>
              </>
            ) : (
              <p className="text-neutral-500">Select a reply thread to inspect.</p>
            )}
          </div>
        </div>
      )}

      {confirmSendReply && activeReply && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-neutral-950/40 px-4">
          <div className="w-full max-w-md bg-white border border-neutral-300 rounded-md p-5 space-y-4">
            <h4 className="text-sm font-semibold text-neutral-900">
              Confirm Queuing Human-Approved Reply
            </h4>
            <p className="text-xs text-neutral-600">
              Send your reviewed response to{' '}
              <span className="font-mono text-neutral-900">{activeReply.sender_email}</span> via{' '}
              <strong>{activeProvider?.name ?? 'unconfigured provider'}</strong>?
            </p>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setConfirmSendReply(false)}
                className="px-3.5 py-1.5 text-xs border border-neutral-300 rounded-md text-neutral-700"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={busy !== null}
                onClick={() => void handleConfirmQueueApprovedReply()}
                className="px-4 py-1.5 text-xs font-medium bg-neutral-900 text-white rounded-md hover:bg-neutral-800"
              >
                Confirm &amp; Queue Reply
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
