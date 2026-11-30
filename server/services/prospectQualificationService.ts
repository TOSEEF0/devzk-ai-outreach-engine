import type {
  ChannelRecord,
  EmailResearchRecord,
  LeadCategory,
  ProspectQualificationResult,
  QualificationFactorScore,
  ScoringWeights,
} from '../../shared/types.ts';

export const DEFAULT_SCORING_WEIGHTS: ScoringWeights = {
  niche_relevance: 20,
  editing_fit: 20,
  contact_availability: 15,
  recent_activity: 12,
  publishing_frequency: 8,
  commercial_activity: 10,
  research_evidence: 8,
  devzk_service_fit: 7,
};

const COMMERCIAL_SIGNALS = [
  'business inquiries',
  'sponsorship',
  'sponsor',
  'brand deal',
  'partnerships',
  'media kit',
  'course',
  'coaching',
  'consulting',
  'agency',
  'newsletter',
  'merch',
  'shop',
  'store',
  'podcast',
  'book a call',
  'work with',
  'management',
];

function normalizeWeights(custom?: Partial<ScoringWeights>): ScoringWeights {
  const merged: ScoringWeights = {
    ...DEFAULT_SCORING_WEIGHTS,
    ...(custom ?? {}),
  };
  const sum = Object.values(merged).reduce((acc, v) => acc + Math.max(0, Number(v) || 0), 0);
  if (sum <= 0) return { ...DEFAULT_SCORING_WEIGHTS };
  // Scale proportionally to 100 while keeping integer rounding clean
  const keys = Object.keys(merged) as Array<keyof ScoringWeights>;
  const scaled: Partial<ScoringWeights> = {};
  let running = 0;
  keys.forEach((key, idx) => {
    if (idx === keys.length - 1) {
      scaled[key] = Math.max(0, 100 - running);
    } else {
      const val = Math.round((Math.max(0, merged[key]) / sum) * 100);
      scaled[key] = val;
      running += val;
    }
  });
  return scaled as ScoringWeights;
}

/**
 * Explainable 0–100 prospect qualification scoring engine for Devzk video-editing services.
 * Strictly grounded in observed public data; never fabricates budgets, revenue, or private metrics.
 */
export function evaluateProspectQualification(params: {
  channel: ChannelRecord;
  research?: EmailResearchRecord | null;
  isSuppressed?: boolean;
  weights?: Partial<ScoringWeights>;
  now?: Date;
}): ProspectQualificationResult {
  const { channel, research = null, isSuppressed = false, now = new Date() } = params;
  const w = normalizeWeights(params.weights);

  const supportingEvidence: string[] = [];
  const missingInformation: string[] = [];
  const factors: QualificationFactorScore[] = [];

  // 1. Niche relevance (derived from Phase 1 relevance_score)
  const nicheRatio = Math.max(0, Math.min(1, (channel.relevance_score ?? 0) / 100));
  const nichePoints = Math.round(nicheRatio * w.niche_relevance);
  factors.push({
    id: 'niche_relevance',
    label: 'Niche Relevance',
    points: nichePoints,
    max_points: w.niche_relevance,
    evidence: `Phase 1 channel relevance score: ${channel.relevance_score}/100 for niche "${channel.niche}".`,
  });
  if (channel.relevance_score >= 65) {
    supportingEvidence.push(`Strong niche alignment (${channel.relevance_score}/100 in ${channel.niche}).`);
  } else {
    missingInformation.push('Moderate or low niche keyword alignment; review channel focus before outreach.');
  }

  // 2. Video-editing service fit (long-form uploads & average duration)
  let editRatio = 0.25;
  let editEvidence = 'Limited recent video duration evidence available.';
  if (channel.recent_long_form_videos >= 3) {
    editRatio = 1.0;
    editEvidence = `${channel.recent_long_form_videos} recent long-form videos detected (high repurposing & editing opportunity).`;
    supportingEvidence.push(editEvidence);
  } else if (channel.recent_long_form_videos >= 1) {
    editRatio = 0.7;
    editEvidence = `${channel.recent_long_form_videos} recent long-form video(s) detected.`;
    supportingEvidence.push(editEvidence);
  } else if (channel.video_count >= 25) {
    editRatio = 0.55;
    editEvidence = `${channel.video_count.toLocaleString()} total public videos published (duration telemetry not yet sampled).`;
  } else {
    missingInformation.push('Few or no recent long-form videos confirmed.');
  }
  factors.push({
    id: 'editing_fit',
    label: 'Video-Editing Service Fit',
    points: Math.round(editRatio * w.editing_fit),
    max_points: w.editing_fit,
    evidence: editEvidence,
  });

  // 3. Public business contact availability
  let contactRatio = 0;
  let contactEvidence = 'No publicly published business email discovered yet.';
  const status = research?.primary_validation_status ?? 'Not Found';
  if (research?.primary_email && status === 'MX Available') {
    contactRatio = 1.0;
    contactEvidence = `Public business email found (${research.primary_email}) with DNS MX records available.`;
    supportingEvidence.push(contactEvidence);
  } else if (research?.primary_email && (status === 'Domain Valid' || status === 'Syntax Valid' || status === 'Publicly Found')) {
    contactRatio = 0.7;
    contactEvidence = `Public email found (${research.primary_email}; status: ${status}).`;
    supportingEvidence.push(contactEvidence);
  } else if (research?.primary_email && status === 'Needs Review') {
    contactRatio = 0.4;
    contactEvidence = `Public email found (${research.primary_email}), flagged Needs Review.`;
    missingInformation.push('Discovered email requires manual review before sending.');
  } else if (research?.official_website_url || channel.public_website_url) {
    contactRatio = 0.25;
    contactEvidence = 'Official website found, but no explicit business email extracted yet.';
    missingInformation.push('No public business email extracted yet.');
  } else {
    missingInformation.push('No public business email or official website found.');
  }
  factors.push({
    id: 'contact_availability',
    label: 'Public Business Contact',
    points: Math.round(contactRatio * w.contact_availability),
    max_points: w.contact_availability,
    evidence: contactEvidence,
  });

  // 4. Recent channel activity
  let activityRatio = 0.2;
  let activityEvidence = 'Last upload date not yet confirmed.';
  if (channel.last_upload_date) {
    const daysSince = Math.max(
      0,
      Math.floor((now.getTime() - new Date(channel.last_upload_date).getTime()) / (1000 * 60 * 60 * 24))
    );
    if (daysSince <= 30) {
      activityRatio = 1.0;
      activityEvidence = `Active uploader — last public upload ${daysSince} day(s) ago.`;
      supportingEvidence.push(activityEvidence);
    } else if (daysSince <= 90) {
      activityRatio = 0.75;
      activityEvidence = `Moderately active — last public upload ${daysSince} day(s) ago.`;
    } else if (daysSince <= 180) {
      activityRatio = 0.4;
      activityEvidence = `Slower upload cadence — last upload ${daysSince} day(s) ago.`;
    } else {
      activityRatio = 0.1;
      activityEvidence = `Stale channel — last upload ${daysSince} day(s) ago.`;
      missingInformation.push('Channel has not uploaded recently (>180 days).');
    }
  } else {
    missingInformation.push('Recent upload timestamp unavailable.');
  }
  factors.push({
    id: 'recent_activity',
    label: 'Recent Channel Activity',
    points: Math.round(activityRatio * w.recent_activity),
    max_points: w.recent_activity,
    evidence: activityEvidence,
  });

  // 5. Content publishing frequency / library depth
  let freqRatio = 0.2;
  let freqEvidence = `${channel.video_count.toLocaleString()} public videos on channel.`;
  if (channel.video_count >= 100) {
    freqRatio = 1.0;
    freqEvidence = `Consistent catalog (${channel.video_count.toLocaleString()} public videos).`;
  } else if (channel.video_count >= 40) {
    freqRatio = 0.75;
    freqEvidence = `Growing catalog (${channel.video_count.toLocaleString()} public videos).`;
  } else if (channel.video_count >= 15) {
    freqRatio = 0.5;
  } else {
    freqRatio = 0.2;
    missingInformation.push('Small video library (<15 public videos).');
  }
  factors.push({
    id: 'publishing_frequency',
    label: 'Publishing Consistency',
    points: Math.round(freqRatio * w.publishing_frequency),
    max_points: w.publishing_frequency,
    evidence: freqEvidence,
  });

  // 6. Public evidence of commercial activity (no invented revenue/budget claims)
  const combinedPublicText = [
    channel.description,
    research?.public_business_summary ?? '',
    ...(research?.recent_video_descriptions ?? []),
  ]
    .join(' ')
    .toLowerCase();
  const matchedCommercial = COMMERCIAL_SIGNALS.filter((sig) => combinedPublicText.includes(sig));
  const hasWebsite = Boolean(research?.official_website_url || channel.public_website_url);
  let commRatio = 0.1;
  let commEvidence = 'No explicit commercial or business-inquiry signals found in public text.';
  if (matchedCommercial.length >= 2 || (hasWebsite && matchedCommercial.length >= 1)) {
    commRatio = 1.0;
    commEvidence = `Public commercial indicators observed (${matchedCommercial.slice(0, 3).join(', ')}${hasWebsite ? ', official website' : ''}).`;
    supportingEvidence.push(commEvidence);
  } else if (hasWebsite || matchedCommercial.length === 1) {
    commRatio = 0.6;
    commEvidence = hasWebsite
      ? 'Official public website listed.'
      : `Public commercial mention observed (${matchedCommercial[0]}).`;
  } else {
    missingInformation.push('No public commercial signals or official website detected.');
  }
  factors.push({
    id: 'commercial_activity',
    label: 'Commercial Activity Signals',
    points: Math.round(commRatio * w.commercial_activity),
    max_points: w.commercial_activity,
    evidence: commEvidence,
  });

  // 7. Quality of research evidence
  let evidenceSignals = 0;
  if (channel.description.trim().length >= 50) evidenceSignals += 1;
  if (hasWebsite) evidenceSignals += 1;
  if ((research?.recent_video_titles.length ?? 0) > 0) evidenceSignals += 1;
  if ((research?.public_business_summary.trim().length ?? 0) >= 30) evidenceSignals += 1;
  if (research?.primary_email_source_url) evidenceSignals += 1;
  const evidenceRatio = Math.min(1, evidenceSignals / 4);
  factors.push({
    id: 'research_evidence',
    label: 'Research Evidence Quality',
    points: Math.round(evidenceRatio * w.research_evidence),
    max_points: w.research_evidence,
    evidence: `${evidenceSignals}/5 public evidence signals collected for grounded personalization.`,
  });
  if (evidenceSignals < 2) {
    missingInformation.push('Sparse public research evidence; run Deep or Maximum Research for richer personalization.');
  }

  // 8. Devzk service fit (sweet-spot audience band where creator benefits from outsourcing editing/repurposing)
  let devzkRatio = 0.5;
  let devzkEvidence = 'Subscriber count hidden; evaluate editing need manually.';
  if (!channel.hidden_subscriber_count && channel.subscriber_count !== null) {
    const subs = channel.subscriber_count;
    if (subs >= 10_000 && subs <= 500_000) {
      devzkRatio = 1.0;
      devzkEvidence = `Creator audience (${subs.toLocaleString()} subs) is in a strong scaling range for outsourced editing & short-form repurposing.`;
      supportingEvidence.push(devzkEvidence);
    } else if (subs >= 3_000 && subs < 10_000) {
      devzkRatio = 0.7;
      devzkEvidence = `Emerging creator (${subs.toLocaleString()} subs) building regular publishing cadence.`;
    } else if (subs > 500_000) {
      devzkRatio = 0.75;
      devzkEvidence = `Large creator (${subs.toLocaleString()} subs) — may already have an editor, but strong repurposing/short-form potential.`;
    } else {
      devzkRatio = 0.35;
      devzkEvidence = `Early-stage channel (${subs.toLocaleString()} subs).`;
    }
  }
  factors.push({
    id: 'devzk_service_fit',
    label: 'Devzk Service Fit',
    points: Math.round(devzkRatio * w.devzk_service_fit),
    max_points: w.devzk_service_fit,
    evidence: devzkEvidence,
  });

  const overallScore = Math.max(
    0,
    Math.min(
      100,
      factors.reduce((sum, f) => sum + f.points, 0)
    )
  );

  let category: LeadCategory;
  let recommendedNextAction: string;

  if (channel.do_not_contact || isSuppressed) {
    category = 'Do Not Contact';
    recommendedNextAction = 'Blocked from outreach (Do Not Contact or global suppression list).';
  } else if (status === 'Needs Review' || status === 'Invalid' || status === 'Duplicate') {
    category = 'Needs Review';
    recommendedNextAction = `Verify business email status (${status}) manually before drafting or queuing outreach.`;
  } else if (overallScore >= 75 && research?.primary_email) {
    category = 'High Priority';
    recommendedNextAction = 'Generate personalized Gemini draft, review evidence, and approve for sending.';
  } else if (overallScore >= 55) {
    category = 'Good Potential';
    recommendedNextAction = research?.primary_email
      ? 'Generate personalized draft and review carefully before approval.'
      : 'Run Deep or Maximum Email Research to locate a public business contact email.';
  } else {
    category = 'Low Priority';
    recommendedNextAction = 'Hold for manual review or prioritize higher-fit channels first.';
  }

  return {
    overall_score: overallScore,
    category,
    factors,
    supporting_evidence: supportingEvidence,
    missing_information: missingInformation,
    recommended_next_action: recommendedNextAction,
    evaluated_at: now.toISOString(),
  };
}
