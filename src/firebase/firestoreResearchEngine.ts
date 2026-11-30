import type {
  ChannelRecord,
  EmailResearchRecord,
  EmailTone,
  ResearchDepth,
  ResearchJobMode,
  ScoringWeights,
  SupportedGeminiModel,
} from '../../shared/types.ts';
import { api } from '../api/client.ts';
import {
  createResearchJobDoc,
  markLeadResearchFailed,
  markLeadResearchInProgress,
  saveGeneratedDraft,
  saveLeadResearchResult,
  updateResearchJobProgress,
} from './firestoreResearchService.ts';
import {
  incrementGeminiCallsUsed,
  updateChannelCrmAndQualification,
  updateChannelWebsiteFromResearch,
} from './firestoreService.ts';
import { logCrmActivity } from './firestoreOutreachService.ts';

export type ResearchEngineSignal = 'run' | 'pause' | 'cancel';

export interface RunBulkResearchOptions {
  uid: string;
  mode: ResearchJobMode;
  leads: ChannelRecord[];
  existingResearchByChannelId: Record<string, EmailResearchRecord>;
  existingWorkspaceEmails: string[];
  suppressedEmailSet: Set<string>;
  batchSize: number;
  delayMs: number;
  researchDepth: ResearchDepth;
  generateDrafts: boolean;
  geminiModel: SupportedGeminiModel;
  emailTone: EmailTone;
  businessWebsite: string | null;
  scoringWeights?: ScoringWeights;
  getSignal: () => ResearchEngineSignal;
  onLeadProcessed?: (channelName: string, index: number, total: number) => void;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function researchAndScoreSingleLead(params: {
  uid: string;
  channel: ChannelRecord;
  existingResearch?: EmailResearchRecord | null;
  existingWorkspaceEmails: string[];
  suppressedEmailSet: Set<string>;
  researchDepth: ResearchDepth;
  generateDraft: boolean;
  geminiModel: SupportedGeminiModel;
  emailTone: EmailTone;
  businessWebsite: string | null;
  scoringWeights?: ScoringWeights;
}): Promise<{
  emailFound: boolean;
  draftGenerated: boolean;
  research: EmailResearchRecord | null;
}> {
  const { uid, channel } = params;
  if (channel.do_not_contact) {
    return { emailFound: false, draftGenerated: false, research: params.existingResearch ?? null };
  }

  const prevRetry = params.existingResearch?.retry_count ?? 0;
  await markLeadResearchInProgress(uid, channel, prevRetry);

  let savedResearch: EmailResearchRecord | null = null;
  try {
    const res = await api.researchLead({
      channel: {
        id: channel.id,
        youtube_channel_id: channel.youtube_channel_id,
        channel_name: channel.channel_name,
        channel_url: channel.channel_url,
        custom_url: channel.custom_url,
        description: channel.description,
        niche: channel.niche,
        subscriber_count: channel.subscriber_count,
        public_website_url: channel.public_website_url,
      },
      existing_emails_in_workspace: params.existingWorkspaceEmails,
      enable_public_web_research: true,
      enable_youtube_video_context: true,
      research_depth: params.researchDepth,
    });

    savedResearch = await saveLeadResearchResult(uid, channel, res, prevRetry);

    const isSuppressed = Boolean(
      savedResearch.primary_email &&
        params.suppressedEmailSet.has(savedResearch.primary_email.trim().toLowerCase())
    );

    // Update channel website & stage
    const nextStage = isSuppressed
      ? 'Do Not Contact'
      : savedResearch.primary_email
        ? 'Contact Found'
        : 'Researched';
    await updateChannelWebsiteFromResearch(
      channel.id,
      savedResearch.official_website_url || channel.public_website_url,
      channel.research_status === 'discovered' ? 'enriched' : channel.research_status,
      channel.crm_stage && !['New Lead', 'Researched'].includes(channel.crm_stage)
        ? channel.crm_stage
        : nextStage
    );

    // Evaluate explainable 0–100 qualification score
    const qualification = await api.evaluateQualification({
      channel,
      research: savedResearch,
      isSuppressed,
      weights: params.scoringWeights,
    });

    const qualifiedStage =
      qualification.category === 'High Priority' &&
      (!channel.crm_stage || ['New Lead', 'Researched', 'Contact Found'].includes(channel.crm_stage))
        ? 'Qualified'
        : channel.crm_stage || nextStage;

    await updateChannelCrmAndQualification(channel.id, {
      crm_stage: isSuppressed ? 'Do Not Contact' : qualifiedStage,
      qualification_score: qualification.overall_score,
      lead_category: qualification.category,
      qualification_breakdown: qualification,
    });

    await logCrmActivity(uid, {
      channelDocId: channel.id,
      youtube_channel_id: channel.youtube_channel_id,
      channel_name: channel.channel_name,
      campaign_id: channel.campaign_ids[0] ?? null,
      activity_type: 'email_researched',
      title: savedResearch.primary_email
        ? `Public email found: ${savedResearch.primary_email}`
        : 'Public email research completed (none found)',
      details: `Depth: ${params.researchDepth} | Validation: ${savedResearch.primary_validation_status} | Qualification Score: ${qualification.overall_score}/100 (${qualification.category})`,
      previous_stage: channel.crm_stage ?? 'New Lead',
      new_stage: isSuppressed ? 'Do Not Contact' : qualifiedStage,
    });

    let draftGenerated = false;
    if (params.generateDraft && !isSuppressed) {
      const draftRes = await api.generatePersonalizedDraft({
        model: params.geminiModel,
        tone: params.emailTone,
        business_website: params.businessWebsite,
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
          official_website_url: savedResearch.official_website_url,
          public_business_summary: savedResearch.public_business_summary,
          recent_video_titles: savedResearch.recent_video_titles,
          recent_video_descriptions: savedResearch.recent_video_descriptions,
          primary_email: savedResearch.primary_email,
        },
      });
      await saveGeneratedDraft(uid, channel, draftRes);
      await incrementGeminiCallsUsed(uid, 1);
      if (
        !channel.crm_stage ||
        ['New Lead', 'Researched', 'Contact Found', 'Qualified'].includes(channel.crm_stage)
      ) {
        await updateChannelCrmAndQualification(channel.id, { crm_stage: 'Draft Ready' });
      }
      await logCrmActivity(uid, {
        channelDocId: channel.id,
        youtube_channel_id: channel.youtube_channel_id,
        channel_name: channel.channel_name,
        campaign_id: channel.campaign_ids[0] ?? null,
        activity_type: 'draft_generated',
        title: `Personalized draft generated (${draftRes.tone})`,
        details: `Subject: "${draftRes.subject}" using ${draftRes.model_used}`,
        previous_stage: qualifiedStage,
        new_stage: 'Draft Ready',
      });
      draftGenerated = true;
    }

    return {
      emailFound: Boolean(savedResearch.primary_email),
      draftGenerated,
      research: savedResearch,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Research failed';
    await markLeadResearchFailed(uid, channel, msg, prevRetry + 1);
    throw err;
  }
}

export async function runBulkResearchJob(opts: RunBulkResearchOptions): Promise<{
  jobId: string;
  processed: number;
  emailsFound: number;
  draftsGenerated: number;
  failed: number;
  finalStatus: 'completed' | 'paused' | 'cancelled';
}> {
  const targetLeads = opts.leads.filter((c) => !c.do_not_contact).slice(0, 500);
  const jobId = await createResearchJobDoc(opts.uid, {
    mode: opts.mode,
    leadIds: targetLeads.map((l) => l.id),
    batchSize: opts.batchSize,
    delayMs: opts.delayMs,
    generateDrafts: opts.generateDrafts,
    geminiModel: opts.geminiModel,
  });

  let processed = 0;
  let emailsFound = 0;
  let draftsGenerated = 0;
  let failed = 0;
  const knownEmails = [...opts.existingWorkspaceEmails];

  const concurrency = Math.max(1, Math.min(5, opts.batchSize || 3));

  for (let i = 0; i < targetLeads.length; i += concurrency) {
    const signal = opts.getSignal();
    if (signal === 'cancel') {
      await updateResearchJobProgress(jobId, {
        current_index: i,
        processed_count: processed,
        emails_found_count: emailsFound,
        drafts_generated_count: draftsGenerated,
        failed_count: failed,
        status: 'cancelled',
        current_channel_name: null,
        error_message: 'Cancelled by user.',
        completedAt: new Date().toISOString(),
      });
      return { jobId, processed, emailsFound, draftsGenerated, failed, finalStatus: 'cancelled' };
    }
    if (signal === 'pause') {
      await updateResearchJobProgress(jobId, {
        current_index: i,
        processed_count: processed,
        emails_found_count: emailsFound,
        drafts_generated_count: draftsGenerated,
        failed_count: failed,
        status: 'paused',
        current_channel_name: targetLeads[i]?.channel_name ?? null,
        error_message: null,
      });
      return { jobId, processed, emailsFound, draftsGenerated, failed, finalStatus: 'paused' };
    }

    const batch = targetLeads.slice(i, i + concurrency);
    const batchLabel =
      batch.length === 1
        ? batch[0].channel_name
        : `${batch[0].channel_name} (+${batch.length - 1} in parallel)`;

    await updateResearchJobProgress(jobId, {
      current_index: i,
      processed_count: processed,
      emails_found_count: emailsFound,
      drafts_generated_count: draftsGenerated,
      failed_count: failed,
      status: 'running',
      current_channel_name: batchLabel,
      error_message: null,
    });

    const batchResults = await Promise.all(
      batch.map(async (lead) => {
        try {
          if (opts.mode === 'drafts_only') {
            const existing = opts.existingResearchByChannelId[lead.id];
            const draftRes = await api.generatePersonalizedDraft({
              model: opts.geminiModel,
              tone: opts.emailTone,
              business_website: opts.businessWebsite,
              lead: {
                channel_name: lead.channel_name,
                channel_url: lead.channel_url,
                niche: lead.niche,
                subscriber_count: lead.subscriber_count,
                hidden_subscriber_count: lead.hidden_subscriber_count,
                video_count: lead.video_count,
                recent_long_form_videos: lead.recent_long_form_videos,
                avg_recent_video_duration_sec: lead.avg_recent_video_duration_sec,
                description: lead.description,
                official_website_url: existing?.official_website_url ?? lead.public_website_url,
                public_business_summary: existing?.public_business_summary ?? '',
                recent_video_titles: existing?.recent_video_titles ?? [],
                recent_video_descriptions: existing?.recent_video_descriptions ?? [],
                primary_email: existing?.primary_email ?? null,
              },
            });
            await saveGeneratedDraft(opts.uid, lead, draftRes);
            await incrementGeminiCallsUsed(opts.uid, 1);
            return { lead, ok: true, emailFound: null as string | null, draftGenerated: true };
          }

          const res = await researchAndScoreSingleLead({
            uid: opts.uid,
            channel: lead,
            existingResearch: opts.existingResearchByChannelId[lead.id],
            existingWorkspaceEmails: [...knownEmails],
            suppressedEmailSet: opts.suppressedEmailSet,
            researchDepth: opts.researchDepth,
            generateDraft: opts.generateDrafts,
            geminiModel: opts.geminiModel,
            emailTone: opts.emailTone,
            businessWebsite: opts.businessWebsite,
            scoringWeights: opts.scoringWeights,
          });
          return {
            lead,
            ok: true,
            emailFound: res.emailFound && res.research?.primary_email ? res.research.primary_email : null,
            draftGenerated: res.draftGenerated,
          };
        } catch {
          return { lead, ok: false, emailFound: null as string | null, draftGenerated: false };
        }
      })
    );

    for (const outcome of batchResults) {
      if (!outcome.ok) {
        failed += 1;
      } else {
        if (outcome.emailFound) {
          emailsFound += 1;
          knownEmails.push(outcome.emailFound);
        }
        if (outcome.draftGenerated) {
          draftsGenerated += 1;
        }
      }
      processed += 1;
      opts.onLeadProcessed?.(outcome.lead.channel_name, processed, targetLeads.length);
    }

    if (i + concurrency < targetLeads.length && opts.delayMs > 0) {
      await sleep(opts.delayMs);
    }
  }

  await updateResearchJobProgress(jobId, {
    current_index: targetLeads.length,
    processed_count: processed,
    emails_found_count: emailsFound,
    drafts_generated_count: draftsGenerated,
    failed_count: failed,
    status: 'completed',
    current_channel_name: null,
    error_message: null,
    completedAt: new Date().toISOString(),
  });

  return { jobId, processed, emailsFound, draftsGenerated, failed, finalStatus: 'completed' };
}
