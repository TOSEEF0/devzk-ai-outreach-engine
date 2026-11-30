import type {
  ChannelRecord,
  CrmActivityRecord,
  EmailResearchRecord,
  OutreachAnalyticsSummary,
  PersonalizedDraftRecord,
  ReplyRecord,
  SendingQueueItemRecord,
  SuppressionRecord,
} from '../../shared/types.ts';

function isWithinDateRange(iso: string | null | undefined, from: string | null, to: string | null): boolean {
  if (!from && !to) return true;
  if (!iso) return false;
  const datePart = iso.slice(0, 10);
  if (from && datePart < from) return false;
  if (to && datePart > to) return false;
  return true;
}

function pct(numerator: number, denominator: number): number {
  if (denominator <= 0) return 0;
  return Math.round((numerator / denominator) * 1000) / 10;
}

/**
 * Computes real, non-fabricated Discovery, Outreach, and Business metrics directly from persisted records.
 */
export function computeOutreachAnalytics(params: {
  channels: ChannelRecord[];
  researchRecords: EmailResearchRecord[];
  drafts: PersonalizedDraftRecord[];
  queueItems: SendingQueueItemRecord[];
  replies: ReplyRecord[];
  suppressions: SuppressionRecord[];
  activities: CrmActivityRecord[];
  dateFrom?: string | null;
  dateTo?: string | null;
  campaignId?: string | null;
}): OutreachAnalyticsSummary {
  const dateFrom = params.dateFrom ?? null;
  const dateTo = params.dateTo ?? null;
  const campaignId = params.campaignId ?? null;

  const filteredChannels = params.channels.filter((c) => {
    if (campaignId && !c.campaign_ids.includes(campaignId)) return false;
    return isWithinDateRange(c.discovered_at, dateFrom, dateTo);
  });
  const allowedChannelIds = new Set(filteredChannels.map((c) => c.id));

  const filteredResearch = params.researchRecords.filter((r) => {
    if (campaignId && !allowedChannelIds.has(r.channelDocId)) return false;
    return isWithinDateRange(r.last_researched_at || r.updated_at, dateFrom, dateTo);
  });

  const filteredDrafts = params.drafts.filter((d) => {
    if (campaignId && !allowedChannelIds.has(d.channelDocId)) return false;
    return isWithinDateRange(d.updated_at, dateFrom, dateTo);
  });

  const filteredQueue = params.queueItems.filter((q) => {
    if (campaignId && q.campaign_id !== campaignId && !allowedChannelIds.has(q.channelDocId)) {
      return false;
    }
    return isWithinDateRange(q.sent_at || q.created_at, dateFrom, dateTo);
  });

  const filteredReplies = params.replies.filter((r) => {
    if (campaignId && r.campaign_id !== campaignId && !allowedChannelIds.has(r.channelDocId)) {
      return false;
    }
    return isWithinDateRange(r.received_at, dateFrom, dateTo);
  });

  const filteredSuppressions = params.suppressions.filter((s) => {
    if (campaignId && s.campaign_id !== campaignId && !(s.channelDocId && allowedChannelIds.has(s.channelDocId))) {
      return false;
    }
    return isWithinDateRange(s.created_at, dateFrom, dateTo);
  });

  const filteredActivities = params.activities.filter((a) => {
    if (campaignId && a.campaign_id !== campaignId && !allowedChannelIds.has(a.channelDocId)) {
      return false;
    }
    return isWithinDateRange(a.created_at, dateFrom, dateTo);
  });

  // Discovery Metrics
  const totalChannelsDiscovered = filteredChannels.length;
  const totalLeadsResearched = filteredResearch.filter((r) => r.research_progress === 'completed').length;
  const publicBusinessEmailsFound = filteredResearch.filter(
    (r) =>
      Boolean(r.primary_email) &&
      r.primary_validation_status !== 'Invalid' &&
      r.primary_validation_status !== 'Not Found'
  ).length;
  const emailDiscoveryRatePct = pct(publicBusinessEmailsFound, totalLeadsResearched);
  const qualifiedProspects = filteredChannels.filter(
    (c) =>
      c.lead_category === 'High Priority' ||
      c.lead_category === 'Good Potential' ||
      c.research_status === 'qualified' ||
      c.relevance_score >= 60
  ).length;

  // Outreach Metrics
  const draftsGenerated = filteredDrafts.filter(
    (d) => d.draft_status !== 'not_generated' && d.draft_status !== 'failed'
  ).length;
  const draftsApproved =
    filteredDrafts.filter((d) => d.approval_status === 'approved').length ||
    filteredQueue.filter((q) => q.approval_status === 'approved').length;

  const sentStatuses = new Set(['sent', 'replied', 'bounced', 'unsubscribed']);
  const emailsSent = filteredQueue.filter((q) => sentStatuses.has(q.status)).length;
  const deliveryFailures = filteredQueue.filter((q) => q.status === 'failed').length;
  const bounces = filteredQueue.filter((q) => q.status === 'bounced').length;
  const repliesCount = filteredReplies.length;
  const positiveClasses = new Set(['Interested', 'Wants Pricing', 'Wants Portfolio', 'Meeting Request']);
  const interestedProspects = new Set([
    ...filteredReplies.filter((r) => positiveClasses.has(r.classification)).map((r) => r.channelDocId),
    ...filteredChannels
      .filter((c) => c.crm_stage === 'Interested' || c.crm_stage === 'Negotiation' || c.crm_stage === 'Meeting Scheduled' || c.crm_stage === 'Won')
      .map((c) => c.id),
  ]).size;
  const unsubscribes = filteredSuppressions.filter(
    (s) => s.reason === 'unsubscribe' || s.reason === 'reply_opt_out'
  ).length;
  const replyRatePct = pct(repliesCount, emailsSent);

  // Business Metrics
  const meetingsScheduled = new Set([
    ...filteredChannels.filter((c) => c.crm_stage === 'Meeting Scheduled').map((c) => c.id),
    ...filteredActivities.filter((a) => a.activity_type === 'meeting_scheduled').map((a) => a.channelDocId),
  ]).size;

  const proposalsSent = filteredActivities.filter((a) => a.activity_type === 'proposal_sent').length;
  const clientsWon = filteredChannels.filter((c) => c.crm_stage === 'Won').length;
  const lostOpportunities = filteredChannels.filter((c) => c.crm_stage === 'Lost').length;
  const contactedLeads = new Set(
    filteredQueue.filter((q) => sentStatuses.has(q.status)).map((q) => q.channelDocId)
  ).size;
  const conversionRatePct = pct(clientsWon, Math.max(contactedLeads, clientsWon + lostOpportunities));

  return {
    date_from: dateFrom,
    date_to: dateTo,
    campaign_id: campaignId,
    discovery: {
      total_channels_discovered: totalChannelsDiscovered,
      total_leads_researched: totalLeadsResearched,
      public_business_emails_found: publicBusinessEmailsFound,
      email_discovery_rate_pct: emailDiscoveryRatePct,
      qualified_prospects: qualifiedProspects,
    },
    outreach: {
      drafts_generated: draftsGenerated,
      drafts_approved: draftsApproved,
      emails_sent: emailsSent,
      delivery_failures: deliveryFailures,
      bounces,
      replies: repliesCount,
      interested_prospects: interestedProspects,
      unsubscribes,
      reply_rate_pct: replyRatePct,
    },
    business: {
      meetings_scheduled: meetingsScheduled,
      proposals_sent: proposalsSent,
      clients_won: clientsWon,
      lost_opportunities: lostOpportunities,
      conversion_rate_pct: conversionRatePct,
    },
    formulas: {
      email_discovery_rate_pct: '(Public Business Emails Found ÷ Total Leads Researched) × 100',
      reply_rate_pct: '(Total Replies Recorded ÷ Emails Sent) × 100',
      conversion_rate_pct: '(Clients Won ÷ Unique Contacted Prospects) × 100',
    },
    open_tracking_notice:
      'Open rates are intentionally not calculated. Tracking pixels are unreliable due to Apple Mail Privacy Protection and image proxies, and no pixel-tracking server is enabled.',
  };
}
