import { useEffect, useState } from 'react';
import {
  Ban,
  Check,
  ExternalLink,
  Mail,
  RefreshCw,
  Send,
  Sparkles,
  X,
} from 'lucide-react';
import type {
  ChannelRecord,
  CrmActivityRecord,
  CrmStage,
  DiscoveredEmailRecord,
  EmailProviderPolicyStatus,
  EmailResearchRecord,
  EmailTone,
  EmailValidationDetail,
  PersonalizedDraftRecord,
  ResearchDepth,
  UserSettingsRecord,
} from '../../shared/types.ts';
import { api } from '../api/client.ts';
import {
  addPermanentSuppressionDoc,
  createFollowupScheduleDoc,
  createSendingQueueDoc,
  generateOutreachId,
  logCrmActivity,
} from '../firebase/firestoreOutreachService.ts';
import { researchAndScoreSingleLead } from '../firebase/firestoreResearchEngine.ts';
import {
  saveGeneratedDraft,
  updateDraftManualEditAndApproval,
} from '../firebase/firestoreResearchService.ts';
import {
  incrementGeminiCallsUsed,
  toggleChannelDoNotContact,
  updateChannelCrmAndQualification,
} from '../firebase/firestoreService.ts';

const ALL_CRM_STAGES: CrmStage[] = [
  'New Lead',
  'Researched',
  'Contact Found',
  'Qualified',
  'Draft Ready',
  'Approved',
  'Contacted',
  'Replied',
  'Interested',
  'Negotiation',
  'Meeting Scheduled',
  'Won',
  'Lost',
  'Do Not Contact',
];

const EMAIL_TONES: EmailTone[] = ['professional', 'friendly', 'direct', 'premium', 'concise'];

interface ProspectDetailDrawerProps {
  uid: string;
  channel: ChannelRecord;
  research: EmailResearchRecord | null;
  emails: DiscoveredEmailRecord[];
  validationsByEmailId: Record<string, EmailValidationDetail>;
  draft: PersonalizedDraftRecord | null;
  activities: CrmActivityRecord[];
  settings: UserSettingsRecord;
  existingWorkspaceEmails: string[];
  suppressedEmailSet: Set<string>;
  activeProvider: EmailProviderPolicyStatus | null;
  onClose: () => void;
}

export function ProspectDetailDrawer({
  uid,
  channel,
  research,
  emails,
  validationsByEmailId,
  draft,
  activities,
  settings,
  existingWorkspaceEmails,
  suppressedEmailSet,
  activeProvider,
  onClose,
}: ProspectDetailDrawerProps) {
  const [depth, setDepth] = useState<ResearchDepth>(settings.defaultResearchDepth ?? 'standard');
  const [tone, setTone] = useState<EmailTone>(draft?.tone ?? settings.defaultEmailTone ?? 'professional');
  const [subject, setSubject] = useState(draft?.subject ?? '');
  const [body, setBody] = useState(draft?.body ?? '');
  const [followupSubject, setFollowupSubject] = useState(draft?.followup_subject ?? '');
  const [followupBody, setFollowupBody] = useState(draft?.followup_body ?? '');
  const [crmStage, setCrmStage] = useState<CrmStage>(channel.crm_stage ?? 'New Lead');
  const [crmNotes, setCrmNotes] = useState(channel.crm_notes ?? '');
  const [scheduleFollowups, setScheduleFollowups] = useState(true);
  const [confirmQueueOpen, setConfirmQueueOpen] = useState(false);

  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  useEffect(() => {
    setSubject(draft?.subject ?? '');
    setBody(draft?.body ?? '');
    setFollowupSubject(draft?.followup_subject ?? '');
    setFollowupBody(draft?.followup_body ?? '');
    if (draft?.tone) setTone(draft.tone);
  }, [draft]);

  useEffect(() => {
    setCrmStage(channel.crm_stage ?? 'New Lead');
    setCrmNotes(channel.crm_notes ?? '');
  }, [channel.id, channel.crm_stage, channel.crm_notes]);

  const primaryEmail = research?.primary_email ?? emails[0]?.email ?? null;
  const isSuppressed = Boolean(primaryEmail && suppressedEmailSet.has(primaryEmail.toLowerCase()));
  const blockedFromOutreach = Boolean(channel.do_not_contact || isSuppressed);

  const handleResearchNow = async () => {
    setBusyAction('research');
    setFeedback(null);
    try {
      const res = await researchAndScoreSingleLead({
        uid,
        channel,
        existingResearch: research,
        existingWorkspaceEmails,
        suppressedEmailSet,
        researchDepth: depth,
        generateDraft: false,
        geminiModel: settings.geminiModel ?? 'gemini-4-hydrogen',
        emailTone: tone,
        businessWebsite: settings.businessWebsite ?? null,
        scoringWeights: settings.scoringWeights,
      });
      setFeedback({
        kind: 'ok',
        text: res.emailFound
          ? `Public research (${depth}) found ${res.research?.primary_email} (${res.research?.primary_validation_status}).`
          : `Public research (${depth}) completed; no public business email found.`,
      });
    } catch (err) {
      setFeedback({ kind: 'err', text: err instanceof Error ? err.message : 'Research failed.' });
    } finally {
      setBusyAction(null);
    }
  };

  const handleGenerateDraft = async () => {
    setBusyAction('draft');
    setFeedback(null);
    try {
      const draftRes = await api.generatePersonalizedDraft({
        model: settings.geminiModel ?? 'gemini-4-hydrogen',
        tone,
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
          primary_email: primaryEmail,
        },
      });
      await saveGeneratedDraft(uid, channel, draftRes);
      await incrementGeminiCallsUsed(uid, 1);
      await updateChannelCrmAndQualification(channel.id, { crm_stage: 'Draft Ready' });
      await logCrmActivity(uid, {
        channelDocId: channel.id,
        youtube_channel_id: channel.youtube_channel_id,
        channel_name: channel.channel_name,
        campaign_id: channel.campaign_ids[0] ?? null,
        activity_type: 'draft_generated',
        title: `Generated ${tone} Gemini draft`,
        details: `Subject: "${draftRes.subject}" (${draftRes.model_used})`,
        previous_stage: channel.crm_stage ?? 'New Lead',
        new_stage: 'Draft Ready',
      });
      setFeedback({ kind: 'ok', text: `Generated ${tone} draft grounded in verified public data.` });
    } catch (err) {
      setFeedback({ kind: 'err', text: err instanceof Error ? err.message : 'Draft generation failed.' });
    } finally {
      setBusyAction(null);
    }
  };

  const handleSaveDraft = async (approve = false) => {
    if (!draft) return;
    setBusyAction(approve ? 'approve' : 'save-draft');
    setFeedback(null);
    try {
      await updateDraftManualEditAndApproval(channel.id, {
        subject,
        body,
        followup_subject: followupSubject,
        followup_body: followupBody,
        draft_status: 'edited',
        approval_status: approve ? 'approved' : draft.approval_status ?? 'pending_approval',
        needs_manual_personalization: approve ? false : draft.needs_manual_personalization,
      });
      if (approve) {
        await updateChannelCrmAndQualification(channel.id, { crm_stage: 'Approved' });
        await logCrmActivity(uid, {
          channelDocId: channel.id,
          youtube_channel_id: channel.youtube_channel_id,
          channel_name: channel.channel_name,
          campaign_id: channel.campaign_ids[0] ?? null,
          activity_type: 'draft_approved',
          title: 'Outreach draft approved by user',
          details: `Approved subject: "${subject}"`,
          previous_stage: channel.crm_stage ?? 'Draft Ready',
          new_stage: 'Approved',
        });
      }
      setFeedback({
        kind: 'ok',
        text: approve ? 'Draft saved and approved for outreach.' : 'Draft edits saved to Firestore.',
      });
    } catch (err) {
      setFeedback({ kind: 'err', text: err instanceof Error ? err.message : 'Failed to save draft.' });
    } finally {
      setBusyAction(null);
    }
  };

  const handleConfirmQueueEmail = async () => {
    if (!primaryEmail || !draft) return;
    if (!activeProvider) {
      setFeedback({
        kind: 'err',
        text: 'No email sending provider is configured and permitted. Configure Custom Domain SMTP or Microsoft Graph in Settings first.',
      });
      setConfirmQueueOpen(false);
      return;
    }
    setBusyAction('queue');
    setFeedback(null);
    try {
      const queueId = generateOutreachId('q');
      const nowIso = new Date().toISOString();
      const idempotencyKey = `${uid}:${channel.id}:step0:${Date.now()}`;
      const f1Days = settings.followup1Days ?? 4;
      const f2Days = settings.followup2Days ?? 9;

      const followupsToCreate: Array<{
        id: string;
        step_number: number;
        delay_days: number;
        subject: string;
        body: string;
      }> = [];

      if (scheduleFollowups && followupBody.trim().length > 0) {
        followupsToCreate.push({
          id: generateOutreachId('fup'),
          step_number: 1,
          delay_days: f1Days,
          subject: followupSubject.trim() || `Re: ${subject.trim()}`,
          body: followupBody.trim(),
        });
        followupsToCreate.push({
          id: generateOutreachId('fup'),
          step_number: 2,
          delay_days: f2Days,
          subject: followupSubject.trim() || `Re: ${subject.trim()}`,
          body: `Hi ${channel.channel_name} team,\n\nSharing one final gentle check-in in case you are looking for editing or short-form repurposing support in the coming weeks. No pressure at all — if you prefer not to hear from me again, reply "unsubscribe" and I will remove your address immediately.\n\nBest,\nDevzk`,
        });
      }

      const enqueueRes = await api.enqueueApprovedEmail({
        id: queueId,
        ownerId: uid,
        channelDocId: channel.id,
        youtube_channel_id: channel.youtube_channel_id,
        channel_name: channel.channel_name,
        campaign_id: channel.campaign_ids[0] ?? null,
        recipient_email: primaryEmail,
        sender_account: activeProvider.sender_address || 'team@devzk.dev',
        provider_id: activeProvider.id,
        subject: subject.trim(),
        body: body.trim(),
        followup_step: 0,
        parent_queue_id: null,
        idempotency_key: idempotencyKey,
        approval_status: 'approved',
        scheduled_at: nowIso,
        followups: followupsToCreate,
      });

      if (!enqueueRes.accepted) {
        throw new Error(enqueueRes.reason || 'Queue rejected this outreach item.');
      }

      await createSendingQueueDoc(uid, {
        id: queueId,
        channelDocId: channel.id,
        youtube_channel_id: channel.youtube_channel_id,
        channel_name: channel.channel_name,
        campaign_id: channel.campaign_ids[0] ?? null,
        recipient_email: primaryEmail,
        sender_account: activeProvider.sender_address || 'team@devzk.dev',
        provider_id: activeProvider.id,
        subject: subject.trim(),
        body: body.trim(),
        followup_step: 0,
        parent_queue_id: null,
        idempotency_key: idempotencyKey,
        approval_status: 'approved',
        status: 'scheduled',
        scheduled_at: nowIso,
      });

      for (const f of followupsToCreate) {
        const scheduledFor = new Date(Date.now() + f.delay_days * 24 * 60 * 60 * 1000).toISOString();
        await createFollowupScheduleDoc(uid, {
          id: f.id,
          channelDocId: channel.id,
          campaign_id: channel.campaign_ids[0] ?? null,
          initial_queue_id: queueId,
          recipient_email: primaryEmail,
          step_number: f.step_number,
          subject: f.subject,
          body: f.body,
          delay_days: f.delay_days,
          scheduled_for: scheduledFor,
        });
      }

      await updateDraftManualEditAndApproval(channel.id, { approval_status: 'approved' });
      await updateChannelCrmAndQualification(channel.id, { crm_stage: 'Approved' });
      await logCrmActivity(uid, {
        channelDocId: channel.id,
        youtube_channel_id: channel.youtube_channel_id,
        channel_name: channel.channel_name,
        campaign_id: channel.campaign_ids[0] ?? null,
        activity_type: 'followup_scheduled',
        title: `Queued approved email to ${primaryEmail}`,
        details: `Scheduled via ${activeProvider.name}${followupsToCreate.length > 0 ? ` with ${followupsToCreate.length} follow-up(s)` : ''}.`,
        previous_stage: channel.crm_stage ?? 'Draft Ready',
        new_stage: 'Approved',
      });

      setConfirmQueueOpen(false);
      setFeedback({
        kind: 'ok',
        text: `Approved email queued in durable backend scheduler for ${primaryEmail}.`,
      });
    } catch (err) {
      setFeedback({ kind: 'err', text: err instanceof Error ? err.message : 'Queue failed.' });
    } finally {
      setBusyAction(null);
    }
  };

  const handleSaveCrm = async () => {
    setBusyAction('crm');
    setFeedback(null);
    try {
      const prevStage = channel.crm_stage ?? 'New Lead';
      await updateChannelCrmAndQualification(channel.id, {
        crm_stage: crmStage,
        crm_notes: crmNotes,
      });
      await logCrmActivity(uid, {
        channelDocId: channel.id,
        youtube_channel_id: channel.youtube_channel_id,
        channel_name: channel.channel_name,
        campaign_id: channel.campaign_ids[0] ?? null,
        activity_type: prevStage !== crmStage ? 'stage_change' : 'note',
        title: prevStage !== crmStage ? `CRM stage changed to ${crmStage}` : 'Updated CRM notes',
        details: crmNotes.trim() || `Stage set to ${crmStage}.`,
        previous_stage: prevStage,
        new_stage: crmStage,
      });
      setFeedback({ kind: 'ok', text: 'CRM stage and notes saved.' });
    } catch (err) {
      setFeedback({ kind: 'err', text: err instanceof Error ? err.message : 'Failed to save CRM.' });
    } finally {
      setBusyAction(null);
    }
  };

  const handleMarkDncAndSuppress = async () => {
    setBusyAction('dnc');
    setFeedback(null);
    try {
      await toggleChannelDoNotContact(channel.id, true);
      if (primaryEmail) {
        await api.addServerSuppression({
          email: primaryEmail,
          reason: 'do_not_contact',
          source: 'prospect_drawer',
          notes: `Marked Do Not Contact from prospect detail (${channel.channel_name}).`,
          campaign_id: channel.campaign_ids[0] ?? null,
          channelDocId: channel.id,
        });
        await addPermanentSuppressionDoc(uid, {
          email: primaryEmail,
          reason: 'do_not_contact',
          source: 'prospect_drawer',
          notes: `Marked Do Not Contact from prospect detail (${channel.channel_name}).`,
          channelDocId: channel.id,
          channel_name: channel.channel_name,
          campaign_id: channel.campaign_ids[0] ?? null,
        });
      }
      await logCrmActivity(uid, {
        channelDocId: channel.id,
        youtube_channel_id: channel.youtube_channel_id,
        channel_name: channel.channel_name,
        campaign_id: channel.campaign_ids[0] ?? null,
        activity_type: 'suppressed',
        title: 'Marked Do Not Contact',
        details: primaryEmail
          ? `Permanently suppressed ${primaryEmail} and halted pending follow-ups.`
          : 'Channel marked Do Not Contact.',
        previous_stage: channel.crm_stage ?? 'New Lead',
        new_stage: 'Do Not Contact',
      });
      setFeedback({ kind: 'ok', text: 'Marked Do Not Contact and permanently suppressed.' });
    } catch (err) {
      setFeedback({ kind: 'err', text: err instanceof Error ? err.message : 'Failed to mark DNC.' });
    } finally {
      setBusyAction(null);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-neutral-950/25">
      <div className="w-full max-w-2xl bg-white border-l border-neutral-200 h-full flex flex-col">
        {/* Header */}
        <div className="px-6 py-4 border-b border-neutral-200 flex items-start justify-between gap-4">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h3 className="text-base font-semibold text-neutral-900 truncate">
                {channel.channel_name}
              </h3>
              <a
                href={channel.channel_url}
                target="_blank"
                rel="noopener noreferrer"
                className="text-neutral-500 hover:text-neutral-900"
                title="Open YouTube channel"
              >
                <ExternalLink className="w-3.5 h-3.5" />
              </a>
            </div>
            <p className="mt-0.5 text-xs text-neutral-500">
              {channel.niche} ·{' '}
              {channel.hidden_subscriber_count || channel.subscriber_count === null
                ? 'Hidden subscribers'
                : `${channel.subscriber_count.toLocaleString()} subscribers`}{' '}
              · {channel.video_count.toLocaleString()} videos · Stage: {channel.crm_stage ?? 'New Lead'}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close prospect inspector"
            className="p-1.5 border border-neutral-200 rounded-md text-neutral-600 hover:text-neutral-900 hover:bg-neutral-50"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Scrollable Body */}
        <div className="flex-1 overflow-y-auto px-6 py-5 space-y-6 text-xs">
          {feedback && (
            <div
              className={`border rounded-md p-3 ${
                feedback.kind === 'ok'
                  ? 'border-neutral-300 text-neutral-800 bg-white'
                  : 'border-red-300 text-red-700 bg-white'
              }`}
            >
              {feedback.text}
            </div>
          )}

          {blockedFromOutreach && (
            <div className="border border-red-300 rounded-md p-3 text-red-700 bg-white">
              <strong>Outreach Blocked:</strong> This prospect is marked Do Not Contact or exists on
              the permanent global suppression list.
            </div>
          )}

          {/* Section 1: Public Email Research & 6-Stage Validation */}
          <section className="border border-neutral-200 rounded-md p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="font-semibold text-neutral-900 flex items-center gap-1.5">
                <Mail className="w-3.5 h-3.5" />
                Public Business Contact Research
              </div>
              <div className="flex items-center gap-2">
                <select
                  value={depth}
                  onChange={(e) => setDepth(e.target.value as ResearchDepth)}
                  className="border border-neutral-300 rounded-md px-2 py-1 text-xs bg-white text-neutral-900"
                >
                  <option value="standard">Standard Depth</option>
                  <option value="deep">Deep Depth</option>
                  <option value="maximum">Maximum Depth</option>
                </select>
                <button
                  type="button"
                  disabled={busyAction !== null || blockedFromOutreach}
                  onClick={() => void handleResearchNow()}
                  className="inline-flex items-center gap-1 px-3 py-1.5 font-medium border border-neutral-300 rounded-md text-neutral-900 hover:bg-neutral-50 disabled:opacity-50"
                >
                  <RefreshCw className={`w-3 h-3 ${busyAction === 'research' ? 'animate-spin' : ''}`} />
                  {busyAction === 'research' ? 'Researching...' : 'Run Research'}
                </button>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-neutral-700">
              <div>
                <div className="text-neutral-500">Official Website</div>
                <div className="mt-0.5 font-mono break-all">
                  {research?.official_website_url || channel.public_website_url ? (
                    <a
                      href={research?.official_website_url || channel.public_website_url || '#'}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="underline text-neutral-900"
                    >
                      {research?.official_website_url || channel.public_website_url}
                    </a>
                  ) : (
                    'None found'
                  )}
                </div>
              </div>
              <div>
                <div className="text-neutral-500">Primary Public Business Email</div>
                <div className="mt-0.5 font-mono text-neutral-900">
                  {primaryEmail ?? 'Not found'}
                  {research?.primary_validation_status && (
                    <span className="ml-2 text-neutral-600">
                      ({research.primary_validation_status})
                    </span>
                  )}
                </div>
              </div>
            </div>

            {emails.length > 0 && (
              <div className="border-t border-neutral-100 pt-3 space-y-2">
                <div className="text-neutral-500 font-medium">
                  Discovered Public Emails &amp; 6-Stage Validation Telemetry
                </div>
                {emails.map((em) => {
                  const v = validationsByEmailId[em.id];
                  return (
                    <div
                      key={em.id}
                      className="border border-neutral-200 rounded-md p-2.5 space-y-1 bg-white"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="font-mono font-semibold text-neutral-900">
                          {em.email} {em.is_primary ? '(Primary)' : ''}
                        </span>
                        <span className="font-mono text-neutral-700">
                          {em.validation_status} · {em.confidence_level} confidence
                        </span>
                      </div>
                      <div className="text-neutral-500 break-all">
                        Source ({em.source_type}):{' '}
                        <a
                          href={em.source_url}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="underline text-neutral-700"
                        >
                          {em.source_url}
                        </a>
                      </div>
                      {v && (
                        <div className="text-[11px] font-mono text-neutral-600">
                          Syntax: {v.syntax_valid ? 'Pass' : 'Fail'} · Domain:{' '}
                          {v.domain_valid ? 'Pass' : 'Fail'} · MX:{' '}
                          {v.mx_available ? `Available (${v.mx_records.slice(0, 2).join(', ')})` : 'None'} ·
                          Disposable: {v.is_disposable ? 'Yes' : 'No'} · Duplicate:{' '}
                          {v.is_duplicate ? 'Yes' : 'No'} · SMTP Probe: Disabled (policy)
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}

            {research?.research_notes && (
              <p className="text-[11px] text-neutral-500 leading-relaxed border-t border-neutral-100 pt-2">
                {research.research_notes}
              </p>
            )}
          </section>

          {/* Section 2: Explainable Qualification Score */}
          {channel.qualification_breakdown && (
            <section className="border border-neutral-200 rounded-md p-4 space-y-3">
              <div className="flex items-center justify-between">
                <div className="font-semibold text-neutral-900">
                  Prospect Qualification Breakdown
                </div>
                <div className="font-mono font-semibold text-neutral-900">
                  {channel.qualification_breakdown.overall_score}/100 ·{' '}
                  {channel.qualification_breakdown.category}
                </div>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                {channel.qualification_breakdown.factors.map((f) => (
                  <div key={f.id} className="border border-neutral-100 rounded p-2">
                    <div className="flex justify-between font-medium text-neutral-900">
                      <span>{f.label}</span>
                      <span className="font-mono">
                        {f.points}/{f.max_points}
                      </span>
                    </div>
                    <p className="mt-0.5 text-[11px] text-neutral-600">{f.evidence}</p>
                  </div>
                ))}
              </div>
              <div className="text-[11px] text-neutral-700 border-t border-neutral-100 pt-2">
                <strong>Recommended Next Action:</strong>{' '}
                {channel.qualification_breakdown.recommended_next_action}
              </div>
            </section>
          )}

          {/* Section 3: Gemini Personalized Email Draft & Human Approval */}
          <section className="border border-neutral-200 rounded-md p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="font-semibold text-neutral-900 flex items-center gap-1.5">
                <Sparkles className="w-3.5 h-3.5" />
                Gemini Personalized Outreach Draft
              </div>
              <div className="flex items-center gap-2">
                <select
                  value={tone}
                  onChange={(e) => setTone(e.target.value as EmailTone)}
                  className="border border-neutral-300 rounded-md px-2 py-1 text-xs bg-white text-neutral-900"
                >
                  {EMAIL_TONES.map((t) => (
                    <option key={t} value={t}>
                      Tone: {t}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  disabled={busyAction !== null || blockedFromOutreach}
                  onClick={() => void handleGenerateDraft()}
                  className="inline-flex items-center gap-1 px-3 py-1.5 font-medium bg-neutral-900 text-white rounded-md hover:bg-neutral-800 disabled:opacity-50"
                >
                  <Sparkles className="w-3 h-3" />
                  {busyAction === 'draft'
                    ? 'Generating...'
                    : draft
                      ? 'Regenerate Draft'
                      : 'Generate Draft'}
                </button>
              </div>
            </div>

            {draft && (
              <div className="space-y-3">
                {draft.needs_manual_personalization && (
                  <div className="border border-amber-300 rounded-md p-2.5 text-amber-800 bg-white">
                    <strong>Manual Review Flagged:</strong> {draft.personalization_notes}
                  </div>
                )}

                {draft.fact_basis.length > 0 && (
                  <div className="border border-neutral-100 rounded p-2.5 space-y-1">
                    <div className="text-[11px] font-medium text-neutral-500">
                      Verified Public Fact Basis ({draft.model_used} · v{draft.version})
                    </div>
                    <ul className="list-disc pl-4 space-y-0.5 text-[11px] text-neutral-700">
                      {draft.fact_basis.map((fact, idx) => (
                        <li key={idx}>{fact}</li>
                      ))}
                    </ul>
                  </div>
                )}

                <div>
                  <label className="block text-[11px] font-medium text-neutral-600 mb-1">
                    Initial Email Subject
                  </label>
                  <input
                    type="text"
                    value={subject}
                    onChange={(e) => setSubject(e.target.value)}
                    className="w-full border border-neutral-300 rounded-md px-3 py-2 text-xs text-neutral-900"
                  />
                </div>

                <div>
                  <label className="block text-[11px] font-medium text-neutral-600 mb-1">
                    Initial Email Body
                  </label>
                  <textarea
                    rows={7}
                    value={body}
                    onChange={(e) => setBody(e.target.value)}
                    className="w-full border border-neutral-300 rounded-md px-3 py-2 text-xs text-neutral-900 leading-relaxed"
                  />
                </div>

                <div className="grid grid-cols-1 gap-2 border-t border-neutral-100 pt-2">
                  <label className="block text-[11px] font-medium text-neutral-600">
                    Follow-Up 1 Subject &amp; Body (sent after {settings.followup1Days ?? 4} days if no reply)
                  </label>
                  <input
                    type="text"
                    value={followupSubject}
                    onChange={(e) => setFollowupSubject(e.target.value)}
                    placeholder="Follow-up subject"
                    className="w-full border border-neutral-300 rounded-md px-3 py-1.5 text-xs text-neutral-900"
                  />
                  <textarea
                    rows={3}
                    value={followupBody}
                    onChange={(e) => setFollowupBody(e.target.value)}
                    placeholder="Follow-up body"
                    className="w-full border border-neutral-300 rounded-md px-3 py-1.5 text-xs text-neutral-900"
                  />
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={busyAction !== null}
                      onClick={() => void handleSaveDraft(false)}
                      className="px-3 py-1.5 border border-neutral-300 rounded-md font-medium text-neutral-800 hover:bg-neutral-50"
                    >
                      Save Edits
                    </button>
                    <button
                      type="button"
                      disabled={busyAction !== null || blockedFromOutreach}
                      onClick={() => void handleSaveDraft(true)}
                      className="inline-flex items-center gap-1 px-3 py-1.5 border border-neutral-900 rounded-md font-medium text-neutral-900 hover:bg-neutral-50 disabled:opacity-50"
                    >
                      <Check className="w-3.5 h-3.5" />
                      {draft.approval_status === 'approved' ? 'Approved' : 'Approve Draft'}
                    </button>
                  </div>
                  <button
                    type="button"
                    disabled={busyAction !== null || blockedFromOutreach || !primaryEmail}
                    onClick={() => setConfirmQueueOpen(true)}
                    className="inline-flex items-center gap-1.5 px-3.5 py-1.5 bg-neutral-900 text-white rounded-md font-medium hover:bg-neutral-800 disabled:opacity-50"
                  >
                    <Send className="w-3.5 h-3.5" />
                    Queue for Sending
                  </button>
                </div>
              </div>
            )}

            {!draft && (
              <p className="text-neutral-500">
                No personalized draft generated yet. Click "Generate Draft" to create a grounded email
                draft using Gemini on the backend server.
              </p>
            )}
          </section>

          {/* Section 4: CRM Stage, Notes & Do Not Contact */}
          <section className="border border-neutral-200 rounded-md p-4 space-y-3">
            <div className="flex items-center justify-between">
              <div className="font-semibold text-neutral-900">CRM Stage &amp; Notes</div>
              {!channel.do_not_contact && (
                <button
                  type="button"
                  disabled={busyAction !== null}
                  onClick={() => void handleMarkDncAndSuppress()}
                  className="inline-flex items-center gap-1 px-2.5 py-1 border border-red-300 text-red-700 rounded-md hover:bg-red-50"
                >
                  <Ban className="w-3 h-3" />
                  Mark Do Not Contact
                </button>
              )}
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-[11px] text-neutral-500 mb-1">CRM Pipeline Stage</label>
                <select
                  value={crmStage}
                  onChange={(e) => setCrmStage(e.target.value as CrmStage)}
                  className="w-full border border-neutral-300 rounded-md px-2.5 py-1.5 text-xs bg-white text-neutral-900"
                >
                  {ALL_CRM_STAGES.map((st) => (
                    <option key={st} value={st}>
                      {st}
                    </option>
                  ))}
                </select>
              </div>
              <div className="flex items-end">
                <button
                  type="button"
                  disabled={busyAction !== null}
                  onClick={() => void handleSaveCrm()}
                  className="px-4 py-1.5 bg-neutral-900 text-white rounded-md font-medium hover:bg-neutral-800 disabled:opacity-50"
                >
                  Save CRM Update
                </button>
              </div>
            </div>
            <textarea
              rows={3}
              value={crmNotes}
              onChange={(e) => setCrmNotes(e.target.value)}
              placeholder="Internal prospect notes, pricing discussions, editing scope..."
              className="w-full border border-neutral-300 rounded-md px-3 py-2 text-xs text-neutral-900"
            />
          </section>

          {/* Section 5: Activity History */}
          <section className="border border-neutral-200 rounded-md p-4 space-y-2.5">
            <div className="font-semibold text-neutral-900">
              Activity History ({activities.length})
            </div>
            {activities.length === 0 ? (
              <p className="text-neutral-500">No CRM activity recorded for this prospect yet.</p>
            ) : (
              <div className="divide-y divide-neutral-100">
                {activities.slice(0, 15).map((act) => (
                  <div key={act.id} className="py-2 flex items-start justify-between gap-3">
                    <div>
                      <div className="font-medium text-neutral-900">{act.title}</div>
                      <div className="text-[11px] text-neutral-600">{act.details}</div>
                    </div>
                    <div className="text-[11px] font-mono text-neutral-400 whitespace-nowrap">
                      {new Date(act.created_at).toLocaleString()}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>
      </div>

      {/* Explicit Human Confirmation Modal before Queuing / Sending */}
      {confirmQueueOpen && (
        <div className="fixed inset-0 z-60 flex items-center justify-center bg-neutral-950/40 px-4">
          <div className="w-full max-w-md bg-white border border-neutral-300 rounded-md p-5 space-y-4">
            <h4 className="text-sm font-semibold text-neutral-900">
              Confirm Approval &amp; Queue Outreach Email
            </h4>
            <p className="text-xs text-neutral-600 leading-relaxed">
              This will schedule an approved email in the durable backend sending queue. A compliant
              unsubscribe footer and <span className="font-mono">List-Unsubscribe</span> header will
              be appended automatically.
            </p>
            <dl className="border border-neutral-200 rounded-md p-3 text-xs space-y-1.5">
              <div className="flex justify-between gap-2">
                <dt className="text-neutral-500">Recipient</dt>
                <dd className="font-mono text-neutral-900">{primaryEmail}</dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt className="text-neutral-500">Provider</dt>
                <dd className="font-mono text-neutral-900">
                  {activeProvider ? `${activeProvider.name} (${activeProvider.sender_address})` : 'Not configured'}
                </dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt className="text-neutral-500">Subject</dt>
                <dd className="text-neutral-900 truncate max-w-[230px]">{subject}</dd>
              </div>
            </dl>
            <label className="flex items-center gap-2 text-xs text-neutral-800 cursor-pointer">
              <input
                type="checkbox"
                checked={scheduleFollowups}
                onChange={(e) => setScheduleFollowups(e.target.checked)}
                className="rounded border-neutral-300"
              />
              Schedule polite Follow-Up 1 ({settings.followup1Days ?? 4}d) and Follow-Up 2 (
              {settings.followup2Days ?? 9}d) — stops automatically on reply, bounce, or unsubscribe
            </label>
            <div className="flex items-center justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setConfirmQueueOpen(false)}
                className="px-3.5 py-1.5 text-xs font-medium border border-neutral-300 rounded-md text-neutral-700 hover:bg-neutral-50"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={busyAction !== null}
                onClick={() => void handleConfirmQueueEmail()}
                className="px-4 py-1.5 text-xs font-medium bg-neutral-900 text-white rounded-md hover:bg-neutral-800 disabled:opacity-50"
              >
                {busyAction === 'queue' ? 'Scheduling...' : 'Confirm & Queue Email'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
