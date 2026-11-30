import { useMemo, useState } from 'react';
import { Check, RefreshCw, Send, Sparkles, XCircle } from 'lucide-react';
import type {
  ChannelRecord,
  EmailProviderPolicyStatus,
  EmailResearchRecord,
  EmailTone,
  PersonalizedDraftRecord,
  UserSettingsRecord,
} from '../../shared/types.ts';
import { api } from '../api/client.ts';
import { EmptyState } from '../components/EmptyState.tsx';
import {
  createFollowupScheduleDoc,
  createSendingQueueDoc,
  generateOutreachId,
  logCrmActivity,
} from '../firebase/firestoreOutreachService.ts';
import {
  saveGeneratedDraft,
  updateDraftManualEditAndApproval,
} from '../firebase/firestoreResearchService.ts';
import {
  incrementGeminiCallsUsed,
  updateChannelCrmAndQualification,
} from '../firebase/firestoreService.ts';

const TONES: EmailTone[] = ['professional', 'friendly', 'direct', 'premium', 'concise'];

interface EmailDraftsPageProps {
  uid: string;
  channels: ChannelRecord[];
  researchByChannelId: Record<string, EmailResearchRecord>;
  drafts: PersonalizedDraftRecord[];
  settings: UserSettingsRecord;
  suppressedEmailSet: Set<string>;
  activeProvider: EmailProviderPolicyStatus | null;
  onSelectProspect: (channelId: string) => void;
  onNavigateResearch: () => void;
}

export function EmailDraftsPage({
  uid,
  channels,
  researchByChannelId,
  drafts,
  settings,
  suppressedEmailSet,
  activeProvider,
  onSelectProspect,
  onNavigateResearch,
}: EmailDraftsPageProps) {
  const channelById = useMemo(() => new Map(channels.map((c) => [c.id, c])), [channels]);

  const [approvalFilter, setApprovalFilter] = useState<'all' | 'pending_approval' | 'approved' | 'rejected' | 'needs_review'>('all');
  const [selectedDraftIds, setSelectedDraftIds] = useState<string[]>([]);
  const [activeDraftId, setActiveDraftId] = useState<string | null>(drafts[0]?.id ?? null);

  const [editSubject, setEditSubject] = useState('');
  const [editBody, setEditBody] = useState('');
  const [editFollowupSubject, setEditFollowupSubject] = useState('');
  const [editFollowupBody, setEditFollowupBody] = useState('');
  const [regenTone, setRegenTone] = useState<EmailTone>(settings.defaultEmailTone ?? 'professional');
  const [busy, setBusy] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const [confirmBulkQueue, setConfirmBulkQueue] = useState(false);

  const filteredDrafts = useMemo(() => {
    return drafts.filter((d) => {
      if (approvalFilter === 'needs_review') return d.needs_manual_personalization;
      if (approvalFilter !== 'all' && (d.approval_status ?? 'pending_approval') !== approvalFilter) {
        return false;
      }
      return true;
    });
  }, [drafts, approvalFilter]);

  const activeDraft =
    filteredDrafts.find((d) => d.id === activeDraftId) ?? filteredDrafts[0] ?? null;

  const selectDraft = (d: PersonalizedDraftRecord) => {
    setActiveDraftId(d.id);
    setEditSubject(d.subject);
    setEditBody(d.body);
    setEditFollowupSubject(d.followup_subject ?? '');
    setEditFollowupBody(d.followup_body ?? '');
    setRegenTone(d.tone ?? settings.defaultEmailTone ?? 'professional');
    setFeedback(null);
  };

  // Initialize editor fields when activeDraft first loads
  const currentSubject = activeDraft && editSubject === '' && activeDraft.id === activeDraftId ? activeDraft.subject : editSubject || activeDraft?.subject || '';
  const currentBody = activeDraft && editBody === '' && activeDraft.id === activeDraftId ? activeDraft.body : editBody || activeDraft?.body || '';
  const currentFupSubject = activeDraft ? (editFollowupSubject || activeDraft.followup_subject || '') : '';
  const currentFupBody = activeDraft ? (editFollowupBody || activeDraft.followup_body || '') : '';

  const toggleSelect = (id: string) => {
    setSelectedDraftIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  const handleRegenerate = async () => {
    if (!activeDraft) return;
    const channel = channelById.get(activeDraft.channelDocId);
    if (!channel) return;
    const research = researchByChannelId[channel.id];
    setBusy('regen');
    setFeedback(null);
    try {
      const res = await api.generatePersonalizedDraft({
        model: settings.geminiModel ?? 'gemini-4-hydrogen',
        tone: regenTone,
        business_website: settings.businessWebsite ?? null,
        lead: {
          channel_name: channel.channel_name,
          channel_url: channel.channel_url,
          niche: channel.niche,
          subscriber_count: channel.subscriber_count,
          hidden_subscriber_count: channel.hidden_subscriber_count,
          video_count: channel.video_count,
          recent_long_form_videos: channel.recent_long_form_videos,
          avg_recent_video_duration_sec: channel.avg_recent_video_duration_sec,
          description: channel.description,
          official_website_url: research?.official_website_url ?? channel.public_website_url,
          public_business_summary: research?.public_business_summary ?? '',
          recent_video_titles: research?.recent_video_titles ?? [],
          recent_video_descriptions: research?.recent_video_descriptions ?? [],
          primary_email: research?.primary_email ?? null,
        },
      });
      await saveGeneratedDraft(uid, channel, res);
      await incrementGeminiCallsUsed(uid, 1);
      setEditSubject(res.subject);
      setEditBody(res.body);
      setEditFollowupSubject(res.followup_subject);
      setEditFollowupBody(res.followup_body);
      setFeedback({ kind: 'ok', text: `Regenerated draft (${regenTone} tone) via ${res.model_used}.` });
    } catch (err) {
      setFeedback({ kind: 'err', text: err instanceof Error ? err.message : 'Regeneration failed.' });
    } finally {
      setBusy(null);
    }
  };

  const handleSaveStatus = async (status: 'edited' | 'approved' | 'rejected') => {
    if (!activeDraft) return;
    const channel = channelById.get(activeDraft.channelDocId);
    setBusy(status);
    setFeedback(null);
    try {
      await updateDraftManualEditAndApproval(activeDraft.channelDocId, {
        subject: currentSubject,
        body: currentBody,
        followup_subject: currentFupSubject,
        followup_body: currentFupBody,
        draft_status: 'edited',
        approval_status:
          status === 'approved'
            ? 'approved'
            : status === 'rejected'
              ? 'rejected'
              : activeDraft.approval_status ?? 'pending_approval',
        needs_manual_personalization: status === 'approved' ? false : activeDraft.needs_manual_personalization,
      });
      if (status === 'approved' && channel) {
        await updateChannelCrmAndQualification(channel.id, { crm_stage: 'Approved' });
        await logCrmActivity(uid, {
          channelDocId: channel.id,
          youtube_channel_id: channel.youtube_channel_id,
          channel_name: channel.channel_name,
          campaign_id: channel.campaign_ids[0] ?? null,
          activity_type: 'draft_approved',
          title: 'Email draft approved',
          details: `Approved subject: "${currentSubject}"`,
          previous_stage: channel.crm_stage ?? 'Draft Ready',
          new_stage: 'Approved',
        });
      }
      setFeedback({
        kind: 'ok',
        text:
          status === 'approved'
            ? 'Draft approved for sending queue.'
            : status === 'rejected'
              ? 'Draft rejected.'
              : 'Draft edits saved.',
      });
    } catch (err) {
      setFeedback({ kind: 'err', text: err instanceof Error ? err.message : 'Save failed.' });
    } finally {
      setBusy(null);
    }
  };

  const handleBulkApproveSelected = async () => {
    if (selectedDraftIds.length === 0) return;
    setBusy('bulk-approve');
    setFeedback(null);
    let count = 0;
    try {
      for (const id of selectedDraftIds) {
        await updateDraftManualEditAndApproval(id, {
          approval_status: 'approved',
          needs_manual_personalization: false,
        });
        await updateChannelCrmAndQualification(id, { crm_stage: 'Approved' });
        count += 1;
      }
      setFeedback({ kind: 'ok', text: `Approved ${count} selected draft(s).` });
      setSelectedDraftIds([]);
    } catch (err) {
      setFeedback({ kind: 'err', text: err instanceof Error ? err.message : 'Bulk approve failed.' });
    } finally {
      setBusy(null);
    }
  };

  const approvedReadyToQueue = useMemo(() => {
    return drafts.filter((d) => {
      if (d.approval_status !== 'approved') return false;
      const channel = channelById.get(d.channelDocId);
      const research = researchByChannelId[d.channelDocId];
      if (!channel || channel.do_not_contact || !research?.primary_email) return false;
      if (suppressedEmailSet.has(research.primary_email.toLowerCase())) return false;
      return true;
    });
  }, [drafts, channelById, researchByChannelId, suppressedEmailSet]);

  const handleQueueApprovedDrafts = async () => {
    if (!activeProvider) {
      setFeedback({
        kind: 'err',
        text: 'No permitted email provider is configured. Configure Custom Domain SMTP or Microsoft Graph in Settings first.',
      });
      setConfirmBulkQueue(false);
      return;
    }
    setBusy('bulk-queue');
    setFeedback(null);
    let queued = 0;
    let skipped = 0;
    const f1Days = settings.followup1Days ?? 4;
    const f2Days = settings.followup2Days ?? 9;

    try {
      for (const d of approvedReadyToQueue) {
        const channel = channelById.get(d.channelDocId);
        const research = researchByChannelId[d.channelDocId];
        if (!channel || !research?.primary_email) continue;

        const queueId = generateOutreachId('q');
        const nowIso = new Date().toISOString();
        const idempotencyKey = `${uid}:${channel.id}:step0:${d.version}`;
        const followups = d.followup_body
          ? [
              {
                id: generateOutreachId('fup'),
                step_number: 1,
                delay_days: f1Days,
                subject: d.followup_subject || `Re: ${d.subject}`,
                body: d.followup_body,
              },
              {
                id: generateOutreachId('fup'),
                step_number: 2,
                delay_days: f2Days,
                subject: d.followup_subject || `Re: ${d.subject}`,
                body: `Hi ${channel.channel_name} team,\n\nFinal brief follow-up regarding video editing or short-form repurposing support from Devzk. Reply "unsubscribe" anytime and I will immediately remove your address.\n\nBest,\nDevzk`,
              },
            ]
          : [];

        try {
          const res = await api.enqueueApprovedEmail({
            id: queueId,
            ownerId: uid,
            channelDocId: channel.id,
            youtube_channel_id: channel.youtube_channel_id,
            channel_name: channel.channel_name,
            campaign_id: channel.campaign_ids[0] ?? null,
            recipient_email: research.primary_email,
            sender_account: activeProvider.sender_address || 'team@devzk.dev',
            provider_id: activeProvider.id,
            subject: d.subject,
            body: d.body,
            followup_step: 0,
            parent_queue_id: null,
            idempotency_key: idempotencyKey,
            approval_status: 'approved',
            scheduled_at: nowIso,
            followups,
          });
          if (!res.accepted) {
            skipped += 1;
            continue;
          }
          await createSendingQueueDoc(uid, {
            id: queueId,
            channelDocId: channel.id,
            youtube_channel_id: channel.youtube_channel_id,
            channel_name: channel.channel_name,
            campaign_id: channel.campaign_ids[0] ?? null,
            recipient_email: research.primary_email,
            sender_account: activeProvider.sender_address || 'team@devzk.dev',
            provider_id: activeProvider.id,
            subject: d.subject,
            body: d.body,
            followup_step: 0,
            parent_queue_id: null,
            idempotency_key: idempotencyKey,
            approval_status: 'approved',
            status: 'scheduled',
            scheduled_at: nowIso,
          });
          for (const f of followups) {
            await createFollowupScheduleDoc(uid, {
              id: f.id,
              channelDocId: channel.id,
              campaign_id: channel.campaign_ids[0] ?? null,
              initial_queue_id: queueId,
              recipient_email: research.primary_email,
              step_number: f.step_number,
              subject: f.subject,
              body: f.body,
              delay_days: f.delay_days,
              scheduled_for: new Date(Date.now() + f.delay_days * 24 * 60 * 60 * 1000).toISOString(),
            });
          }
          queued += 1;
        } catch {
          skipped += 1;
        }
      }
      setFeedback({
        kind: 'ok',
        text: `Queued ${queued} approved draft(s) in the durable sending queue (${skipped} skipped/already queued).`,
      });
    } finally {
      setConfirmBulkQueue(false);
      setBusy(null);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h2 className="text-lg font-semibold text-neutral-900">Email Drafts &amp; Human Approval</h2>
          <p className="mt-0.5 text-sm text-neutral-600">
            Review verified public fact basis, edit initial and follow-up drafts, and approve before
            scheduling. No outreach email is sent without explicit human approval.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={selectedDraftIds.length === 0 || busy !== null}
            onClick={() => void handleBulkApproveSelected()}
            className="px-3 py-1.5 text-xs font-medium border border-neutral-300 rounded-md bg-white text-neutral-900 hover:bg-neutral-50 disabled:opacity-50"
          >
            Approve Selected ({selectedDraftIds.length})
          </button>
          <button
            type="button"
            disabled={approvedReadyToQueue.length === 0 || busy !== null}
            onClick={() => setConfirmBulkQueue(true)}
            className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium bg-neutral-900 text-white rounded-md hover:bg-neutral-800 disabled:opacity-50"
          >
            <Send className="w-3.5 h-3.5" />
            Queue Approved Drafts ({approvedReadyToQueue.length})
          </button>
        </div>
      </div>

      {feedback && (
        <div
          className={`border rounded-md p-3 text-xs bg-white ${
            feedback.kind === 'ok' ? 'border-neutral-300 text-neutral-800' : 'border-red-300 text-red-700'
          }`}
        >
          {feedback.text}
        </div>
      )}

      <div className="flex items-center gap-2 text-xs">
        {(['all', 'pending_approval', 'approved', 'needs_review', 'rejected'] as const).map((tab) => (
          <button
            key={tab}
            type="button"
            onClick={() => setApprovalFilter(tab)}
            className={`px-3 py-1.5 rounded-md border transition-colors ${
              approvalFilter === tab
                ? 'border-neutral-900 bg-neutral-100 text-neutral-900 font-medium'
                : 'border-neutral-200 bg-white text-neutral-600 hover:text-neutral-900'
            }`}
          >
            {tab.replace(/_/g, ' ').replace(/\b\w/g, (m) => m.toUpperCase())}
          </button>
        ))}
      </div>

      {drafts.length === 0 ? (
        <EmptyState
          title="No personalized drafts generated yet"
          description="Run Public Email Research and generate grounded Gemini drafts for your discovered prospects."
          actionLabel="Go to Email Research"
          onAction={onNavigateResearch}
        />
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          {/* Draft List */}
          <div className="lg:col-span-4 border border-neutral-200 rounded-md bg-white divide-y divide-neutral-200 max-h-[680px] overflow-y-auto">
            {filteredDrafts.map((d) => {
              const r = researchByChannelId[d.channelDocId];
              const isActive = activeDraft?.id === d.id;
              return (
                <div
                  key={d.id}
                  className={`p-3.5 cursor-pointer hover:bg-neutral-50 ${
                    isActive ? 'bg-neutral-50' : ''
                  }`}
                  onClick={() => selectDraft(d)}
                >
                  <div className="flex items-start gap-2.5">
                    <input
                      type="checkbox"
                      checked={selectedDraftIds.includes(d.id)}
                      onClick={(e) => e.stopPropagation()}
                      onChange={() => toggleSelect(d.id)}
                      className="mt-0.5"
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-semibold text-neutral-900 truncate">
                          {d.channel_name}
                        </span>
                        <span className="font-mono text-[11px] text-neutral-600 shrink-0">
                          {(d.approval_status ?? 'pending_approval').replace(/_/g, ' ')}
                        </span>
                      </div>
                      <div className="mt-0.5 text-[11px] text-neutral-600 truncate">{d.subject}</div>
                      <div className="mt-1 text-[11px] font-mono text-neutral-500 truncate">
                        {r?.primary_email ?? 'No public email yet'}
                      </div>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>

          {/* Draft Editor & Fact Basis */}
          <div className="lg:col-span-8 border border-neutral-200 rounded-md bg-white p-5 space-y-4">
            {activeDraft ? (
              <>
                <div className="flex flex-wrap items-start justify-between gap-3 border-b border-neutral-200 pb-3">
                  <div>
                    <h3 className="text-sm font-semibold text-neutral-900">
                      {activeDraft.channel_name}
                    </h3>
                    <p className="text-xs text-neutral-500">
                      Recipient:{' '}
                      <span className="font-mono text-neutral-800">
                        {researchByChannelId[activeDraft.channelDocId]?.primary_email ?? 'None'}
                      </span>{' '}
                      · Model: <span className="font-mono">{activeDraft.model_used}</span> · v
                      {activeDraft.version}
                    </p>
                  </div>
                  <div className="flex items-center gap-2">
                    <select
                      value={regenTone}
                      onChange={(e) => setRegenTone(e.target.value as EmailTone)}
                      className="border border-neutral-300 rounded-md px-2 py-1.5 text-xs bg-white text-neutral-900"
                    >
                      {TONES.map((t) => (
                        <option key={t} value={t}>
                          {t}
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      disabled={busy !== null}
                      onClick={() => void handleRegenerate()}
                      className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium border border-neutral-300 rounded-md text-neutral-900 hover:bg-neutral-50 disabled:opacity-50"
                    >
                      <RefreshCw className={`w-3.5 h-3.5 ${busy === 'regen' ? 'animate-spin' : ''}`} />
                      Regenerate
                    </button>
                    <button
                      type="button"
                      onClick={() => onSelectProspect(activeDraft.channelDocId)}
                      className="text-xs font-medium text-neutral-700 underline underline-offset-2"
                    >
                      Full Prospect
                    </button>
                  </div>
                </div>

                {activeDraft.fact_basis.length > 0 && (
                  <div className="border border-neutral-200 rounded-md p-3 text-xs space-y-1">
                    <div className="font-medium text-neutral-900 flex items-center gap-1.5">
                      <Sparkles className="w-3.5 h-3.5" />
                      Verified Public Fact Basis (Zero Fabricated Claims)
                    </div>
                    <ul className="list-disc pl-4 text-[11px] text-neutral-600 space-y-0.5">
                      {activeDraft.fact_basis.map((f, i) => (
                        <li key={i}>{f}</li>
                      ))}
                    </ul>
                  </div>
                )}

                <div className="space-y-3 text-xs">
                  <div>
                    <label className="block text-[11px] font-medium text-neutral-600 mb-1">
                      Initial Subject
                    </label>
                    <input
                      type="text"
                      value={currentSubject}
                      onChange={(e) => setEditSubject(e.target.value)}
                      className="w-full border border-neutral-300 rounded-md px-3 py-2 text-xs text-neutral-900"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-medium text-neutral-600 mb-1">
                      Initial Email Body
                    </label>
                    <textarea
                      rows={8}
                      value={currentBody}
                      onChange={(e) => setEditBody(e.target.value)}
                      className="w-full border border-neutral-300 rounded-md px-3 py-2 text-xs text-neutral-900 leading-relaxed"
                    />
                  </div>
                  <div className="border-t border-neutral-100 pt-3 space-y-2">
                    <label className="block text-[11px] font-medium text-neutral-600">
                      Follow-Up 1 Draft (Sent after {settings.followup1Days ?? 4} days if no reply)
                    </label>
                    <input
                      type="text"
                      value={currentFupSubject}
                      onChange={(e) => setEditFollowupSubject(e.target.value)}
                      className="w-full border border-neutral-300 rounded-md px-3 py-1.5 text-xs text-neutral-900"
                    />
                    <textarea
                      rows={4}
                      value={currentFupBody}
                      onChange={(e) => setEditFollowupBody(e.target.value)}
                      className="w-full border border-neutral-300 rounded-md px-3 py-2 text-xs text-neutral-900"
                    />
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-neutral-200">
                  <button
                    type="button"
                    disabled={busy !== null}
                    onClick={() => void handleSaveStatus('rejected')}
                    className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium border border-red-300 text-red-700 rounded-md hover:bg-red-50"
                  >
                    <XCircle className="w-3.5 h-3.5" />
                    Reject Draft
                  </button>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={busy !== null}
                      onClick={() => void handleSaveStatus('edited')}
                      className="px-3.5 py-1.5 text-xs font-medium border border-neutral-300 rounded-md text-neutral-800 hover:bg-neutral-50"
                    >
                      Save Edits
                    </button>
                    <button
                      type="button"
                      disabled={busy !== null}
                      onClick={() => void handleSaveStatus('approved')}
                      className="inline-flex items-center gap-1 px-4 py-1.5 text-xs font-medium bg-neutral-900 text-white rounded-md hover:bg-neutral-800"
                    >
                      <Check className="w-3.5 h-3.5" />
                      Approve Draft
                    </button>
                  </div>
                </div>
              </>
            ) : (
              <p className="text-xs text-neutral-500">Select a draft from the list to inspect and edit.</p>
            )}
          </div>
        </div>
      )}

      {/* Confirmation modal for queueing approved drafts */}
      {confirmBulkQueue && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-neutral-950/40 px-4">
          <div className="w-full max-w-md bg-white border border-neutral-300 rounded-md p-5 space-y-4">
            <h4 className="text-sm font-semibold text-neutral-900">
              Confirm Scheduling {approvedReadyToQueue.length} Approved Email(s)
            </h4>
            <p className="text-xs text-neutral-600 leading-relaxed">
              Approved emails will be added to the durable backend sending queue via{' '}
              <strong>{activeProvider?.name ?? 'unconfigured provider'}</strong> (
              {activeProvider?.sender_address ?? 'no sender'}). Sending enforces your daily cap (
              {settings.dailySendLimit ?? 40}/day), {settings.minDelayBetweenSendsSec ?? 150}s
              spacing, sending window, and global suppression checks.
            </p>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setConfirmBulkQueue(false)}
                className="px-3.5 py-1.5 text-xs font-medium border border-neutral-300 rounded-md text-neutral-700 hover:bg-neutral-50"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={busy !== null}
                onClick={() => void handleQueueApprovedDrafts()}
                className="px-4 py-1.5 text-xs font-medium bg-neutral-900 text-white rounded-md hover:bg-neutral-800 disabled:opacity-50"
              >
                {busy === 'bulk-queue' ? 'Scheduling...' : 'Confirm & Schedule Queue'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
