import type { ScoreBreakdown } from '../../shared/types.ts';

export interface ScoringInput {
  channelName: string;
  description: string;
  topicCategories: string[];
  recentVideoTitles: string[];
  niche: string;
  hashtags: string[];
  keywords: string[];
  subscriberCount: number | null;
  hiddenSubscriberCount: boolean;
  minimumSubscribers: number;
  maximumSubscribers: number | null;
  lastUploadDate: string | null;
  videoCount: number;
  recentLongFormVideos: number;
  avgRecentVideoDurationSec: number | null;
  now?: Date;
}

/**
 * Semantic stem/synonym and YouTube Wikipedia topic-category signals for common niches.
 * Prevents real creators (e.g., a Gaming channel using "game", "playthrough", "esports",
 * "Minecraft", "Twitch", or YouTube topic "Video_game_culture") from being wrongly dropped
 * just because the literal substring "gaming" was absent.
 */
const NICHE_SYNONYMS: Record<string, string[]> = {
  gaming: [
    'gaming',
    'gamer',
    'gamers',
    'game',
    'games',
    'gameplay',
    'playthrough',
    'walkthrough',
    'let s play',
    'lets play',
    'esports',
    'twitch',
    'steam',
    'playstation',
    'xbox',
    'nintendo',
    'pc gaming',
    'fps',
    'rpg',
    'mmorpg',
    'indie game',
    'speedrun',
    'minecraft',
    'valorant',
    'fortnite',
    'call of duty',
    'elden ring',
    'video game',
    'video_game',
    'action_game',
    'role-playing_video_game',
    'strategy_video_game',
    'action-adventure_game',
    'simulation_video_game',
    'sports_game',
  ],
  podcast: [
    'podcast',
    'podcasts',
    'podcaster',
    'episode',
    'episodes',
    'interview',
    'interviews',
    'conversations',
    'spotify',
    'apple podcasts',
    'clips',
    'host',
  ],
  'business podcast': [
    'business',
    'podcast',
    'entrepreneur',
    'entrepreneurship',
    'founder',
    'founders',
    'startup',
    'startups',
    'ceo',
    'marketing',
    'ecommerce',
    'saas',
    'interview',
    'episode',
  ],
  fitness: [
    'fitness',
    'workout',
    'workouts',
    'gym',
    'training',
    'strength',
    'hypertrophy',
    'bodybuilding',
    'calisthenics',
    'nutrition',
    'muscle',
    'coach',
    'trainer',
    'physical_fitness',
    'health',
  ],
  finance: [
    'finance',
    'financial',
    'investing',
    'invest',
    'investor',
    'stocks',
    'stock market',
    'wealth',
    'money',
    'budget',
    'retirement',
    'dividend',
    'crypto',
    'economy',
    'business',
  ],
  'real estate': [
    'real estate',
    'realtor',
    'property',
    'properties',
    'housing',
    'mortgage',
    'investing',
    'rental',
    'landlord',
    'broker',
    'commercial real estate',
    'wholesaling',
  ],
  education: [
    'education',
    'educational',
    'learn',
    'learning',
    'course',
    'tutorial',
    'explained',
    'explainer',
    'documentary',
    'science',
    'history',
    'lecture',
    'study',
    'knowledge',
  ],
  technology: [
    'technology',
    'tech',
    'software',
    'coding',
    'programming',
    'developer',
    'engineering',
    'hardware',
    'gadgets',
    'smartphone',
    'laptop',
    'ai',
    'artificial intelligence',
    'startup',
    'review',
  ],
};

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 3);
}

/**
 * Simple morphological stem variants so e.g. "gaming" also matches "game"/"games"/"gamer",
 * "investing" matches "invest"/"investor", "coaching" matches "coach", etc.
 */
function buildTokenStems(token: string): string[] {
  const stems = new Set<string>([token]);
  if (token.endsWith('ing') && token.length >= 6) {
    const base = token.slice(0, -3);
    stems.add(base);
    stems.add(`${base}e`);
    stems.add(`${base}er`);
    stems.add(`${base}es`);
  } else if (token.endsWith('ies') && token.length >= 5) {
    stems.add(`${token.slice(0, -3)}y`);
  } else if (token.endsWith('s') && token.length >= 5) {
    stems.add(token.slice(0, -1));
  }
  return Array.from(stems).filter((s) => s.length >= 3);
}

function getSemanticTermsForNiche(nicheLower: string): string[] {
  const terms = new Set<string>();
  const exact = NICHE_SYNONYMS[nicheLower];
  if (exact) {
    for (const t of exact) terms.add(t);
  } else {
    for (const [key, list] of Object.entries(NICHE_SYNONYMS)) {
      if (nicheLower.includes(key) || key.includes(nicheLower)) {
        for (const t of list) terms.add(t);
      }
    }
  }
  for (const tok of tokenize(nicheLower)) {
    for (const stem of buildTokenStems(tok)) {
      terms.add(stem);
    }
  }
  return Array.from(terms);
}

function normalizeTopicCategories(topicCategories: string[]): string {
  return topicCategories
    .map((url) => {
      const slug = url.split('/').pop() ?? url;
      return `${slug} ${slug.replace(/[_-]+/g, ' ')}`;
    })
    .join(' ')
    .toLowerCase();
}

function containsWholeOrPrefixTerm(haystack: string, term: string): boolean {
  if (!term) return false;
  if (term.includes(' ') || term.includes('_') || term.includes('-')) {
    return haystack.includes(term);
  }
  // Word-boundary start check prevents short terms like "ai" or "fps" from matching inside unrelated words
  const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|[^a-z0-9])${escaped}`, 'i').test(haystack);
}

/**
 * Computes an explainable 0–100 lead relevance score strictly from observed public signals.
 * Never invents channel attributes:
 * - Niche relevance: 0–30 pts
 * - Keyword & hashtag relevance: 0–20 pts
 * - Subscriber match: 0–15 pts
 * - Upload activity: 0–15 pts
 * - Long-form content & repurposing opportunity: 0–20 pts
 */
export function scoreChannelLead(input: ScoringInput): ScoreBreakdown {
  const now = input.now ?? new Date();
  const titleLower = input.channelName.toLowerCase();
  const descLower = input.description.toLowerCase();
  const topicsLower = normalizeTopicCategories(input.topicCategories);
  const recentTitlesLower = input.recentVideoTitles.join(' ').toLowerCase();
  const combinedText = `${titleLower} ${descLower} ${topicsLower} ${recentTitlesLower}`;

  // 1. Niche relevance (max 30) — checks exact phrase, token stems, YouTube topicCategories, and niche synonyms
  const nicheLower = input.niche.trim().toLowerCase();
  const nicheTokens = tokenize(nicheLower);
  const semanticTerms = getSemanticTermsForNiche(nicheLower);

  let nichePoints = 0;
  const nicheNotes: string[] = [];

  if (nicheLower && titleLower.includes(nicheLower)) {
    nichePoints += 18;
    nicheNotes.push(`channel title directly matches "${input.niche}"`);
  } else if (nicheLower && descLower.includes(nicheLower)) {
    nichePoints += 14;
    nicheNotes.push(`channel description contains "${input.niche}"`);
  } else if (nicheLower && recentTitlesLower.includes(nicheLower)) {
    nichePoints += 10;
    nicheNotes.push(`recent uploads reference "${input.niche}"`);
  }

  // Check YouTube official topicCategories against semantic niche terms
  const matchedTopicTerms = semanticTerms.filter(
    (term) => topicsLower.length > 0 && containsWholeOrPrefixTerm(topicsLower, term)
  );
  if (matchedTopicTerms.length > 0) {
    nichePoints = Math.min(30, nichePoints + (nichePoints === 0 ? 16 : 8));
    nicheNotes.push(`YouTube topic category matches (${matchedTopicTerms.slice(0, 3).join(', ')})`);
  }

  // Check stems/synonyms across title, description, and recent uploads
  const matchedSemanticTerms = semanticTerms.filter((term) =>
    containsWholeOrPrefixTerm(combinedText, term)
  );
  if (matchedSemanticTerms.length > 0 && nichePoints < 30) {
    const semanticBonus = Math.min(18, 8 + Math.min(10, (matchedSemanticTerms.length - 1) * 3));
    if (nichePoints === 0) {
      nichePoints = semanticBonus;
    } else {
      nichePoints = Math.min(30, nichePoints + Math.min(10, matchedSemanticTerms.length * 3));
    }
    nicheNotes.push(
      `matched related niche signal(s): ${matchedSemanticTerms.slice(0, 5).join(', ')}`
    );
  }

  if (nicheTokens.length > 0) {
    const matchedTokens = nicheTokens.filter((t) =>
      buildTokenStems(t).some((stem) => containsWholeOrPrefixTerm(combinedText, stem))
    );
    if (matchedTokens.length > 0 && nichePoints < 30) {
      const ratio = matchedTokens.length / nicheTokens.length;
      nichePoints = Math.min(30, nichePoints + Math.round(ratio * 8));
    }
  }

  const nicheReason =
    nicheNotes.length > 0
      ? nicheNotes.join('; ')
      : `No "${input.niche}" terms, related keywords, or matching YouTube topic categories found in channel metadata.`;

  // 2. Keyword & hashtag relevance (max 20)
  const targetTerms = Array.from(
    new Set(
      [...input.keywords, ...input.hashtags.map((h) => h.replace(/^#+/, ''))]
        .map((t) => t.trim().toLowerCase())
        .filter((t) => t.length >= 2)
    )
  );
  const matchedTerms: string[] = [];
  for (const term of targetTerms) {
    if (containsWholeOrPrefixTerm(combinedText, term)) {
      matchedTerms.push(term);
    }
  }

  let keywordPoints = 0;
  let keywordReason = '';
  if (targetTerms.length === 0) {
    keywordPoints = nichePoints >= 18 ? 14 : nichePoints >= 10 ? 8 : 0;
    keywordReason =
      'No additional keywords/hashtags specified; score derived conservatively from niche alignment.';
  } else {
    const ratio = Math.min(1, matchedTerms.length / Math.min(targetTerms.length, 4));
    keywordPoints = Math.round(ratio * 20);
    keywordReason =
      matchedTerms.length > 0
        ? `Matched ${matchedTerms.length} target keyword/hashtag term(s): ${matchedTerms.slice(0, 6).join(', ')}.`
        : 'None of the specified keywords or hashtags appeared in public metadata.';
  }

  // 3. Subscriber match (max 15)
  let subscriberPoints = 0;
  let subscriberReason = '';
  if (input.hiddenSubscriberCount || input.subscriberCount === null) {
    subscriberPoints = 5;
    subscriberReason = 'Subscriber count is hidden on YouTube; assigned conservative partial score.';
  } else {
    const meetsMin = input.subscriberCount >= input.minimumSubscribers;
    const meetsMax =
      input.maximumSubscribers === null || input.subscriberCount <= input.maximumSubscribers;
    if (meetsMin && meetsMax) {
      subscriberPoints = 15;
      subscriberReason = `${input.subscriberCount.toLocaleString()} subscribers falls inside target range.`;
    } else {
      subscriberPoints = 0;
      subscriberReason = `${input.subscriberCount.toLocaleString()} subscribers is outside configured target range.`;
    }
  }

  // 4. Upload activity (max 15)
  let activityPoints = 0;
  let activityReason = '';
  if (input.lastUploadDate) {
    const uploadedMs = Date.parse(input.lastUploadDate);
    if (!Number.isNaN(uploadedMs)) {
      const daysAgo = Math.max(0, Math.floor((now.getTime() - uploadedMs) / 86400000));
      if (daysAgo <= 14) {
        activityPoints = 15;
        activityReason = `Very active: last public upload was ${daysAgo} day(s) ago.`;
      } else if (daysAgo <= 30) {
        activityPoints = 12;
        activityReason = `Active: last public upload was ${daysAgo} days ago.`;
      } else if (daysAgo <= 90) {
        activityPoints = 9;
        activityReason = `Moderately active: last public upload was ${daysAgo} days ago.`;
      } else if (daysAgo <= 180) {
        activityPoints = 5;
        activityReason = `Low recent activity: last public upload was ${daysAgo} days ago.`;
      } else {
        activityPoints = 1;
        activityReason = `Inactive recently: last public upload was ${daysAgo} days ago.`;
      }
    } else {
      activityReason = 'Upload date unavailable.';
    }
  } else {
    activityPoints = 0;
    activityReason = 'No recent public upload timestamp retrieved.';
  }

  // 5. Long-form content & short-form repurposing opportunity (max 20)
  let longFormPoints = 0;
  const longFormNotes: string[] = [];

  if (input.recentLongFormVideos >= 3) {
    longFormPoints += 12;
    longFormNotes.push(`${input.recentLongFormVideos} recent long-form videos (>=10 min)`);
  } else if (input.recentLongFormVideos >= 1) {
    longFormPoints += 7;
    longFormNotes.push(`${input.recentLongFormVideos} recent long-form video(s) (>=10 min)`);
  }

  if (input.avgRecentVideoDurationSec !== null) {
    const mins = Math.round(input.avgRecentVideoDurationSec / 60);
    if (input.avgRecentVideoDurationSec >= 1800) {
      longFormPoints += 5;
      longFormNotes.push(`avg recent video duration ${mins} min (high clip repurposing potential)`);
    } else if (input.avgRecentVideoDurationSec >= 600) {
      longFormPoints += 3;
      longFormNotes.push(`avg recent video duration ${mins} min`);
    }
  }

  if (input.videoCount >= 50) {
    longFormPoints += 3;
    longFormNotes.push(`${input.videoCount.toLocaleString()} total public videos`);
  } else if (input.videoCount >= 15) {
    longFormPoints += 2;
    longFormNotes.push(`${input.videoCount.toLocaleString()} total public videos`);
  }

  longFormPoints = Math.min(20, longFormPoints);
  const longFormReason =
    longFormNotes.length > 0
      ? longFormNotes.join('; ')
      : 'Insufficient measured long-form video evidence in sampled recent uploads.';

  const total = Math.min(
    100,
    nichePoints + keywordPoints + subscriberPoints + activityPoints + longFormPoints
  );

  return {
    total,
    max_score: 100,
    niche_relevance: { points: nichePoints, max: 30, reason: nicheReason },
    keyword_hashtag_relevance: {
      points: keywordPoints,
      max: 20,
      reason: keywordReason,
      matched_terms: matchedTerms,
    },
    subscriber_match: { points: subscriberPoints, max: 15, reason: subscriberReason },
    activity: { points: activityPoints, max: 15, reason: activityReason },
    long_form_opportunity: { points: longFormPoints, max: 20, reason: longFormReason },
  };
}
