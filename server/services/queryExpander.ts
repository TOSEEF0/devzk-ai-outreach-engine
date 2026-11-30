import type { PlannedQueryItem } from '../../shared/types.ts';

export interface QueryExpansionInput {
  niche: string;
  hashtags: string[];
  keywords: string[];
  cities: string[];
  noGeoRestriction: boolean;
  maxQueries?: number;
}

interface NicheQueryTemplate {
  query: string;
  searchType: 'video' | 'channel';
  order?: 'relevance' | 'date' | 'viewCount';
  videoDuration?: 'any' | 'medium' | 'long';
}

const LONG_FORM_NICHES = new Set([
  'podcast',
  'business podcast',
  'finance',
  'education',
  'technology',
  'real estate',
  'gaming',
]);

/**
 * Curated, niche-authentic YouTube discovery query templates.
 * Combines channel search, relevance video search, long-form creator sweeps,
 * and recent-date video sweeps so deeper original creators surface faster without clip-spam saturation.
 */
const NICHE_VARIATIONS: Record<string, NicheQueryTemplate[]> = {
  podcast: [
    { query: 'podcast channel', searchType: 'channel' },
    { query: 'podcast full episode', searchType: 'video', videoDuration: 'long' },
    { query: 'podcast interviews', searchType: 'video', videoDuration: 'long' },
    { query: 'weekly podcast show', searchType: 'video', order: 'date' },
    { query: 'podcast creators', searchType: 'channel' },
    { query: 'podcast youtube show', searchType: 'channel' },
    { query: 'founder podcast interview', searchType: 'video' },
  ],
  'business podcast': [
    { query: 'business podcast channel', searchType: 'channel' },
    { query: 'business podcast full episode', searchType: 'video', videoDuration: 'long' },
    { query: 'entrepreneur podcast interviews', searchType: 'video', videoDuration: 'long' },
    { query: 'startup founder interviews', searchType: 'video' },
    { query: 'weekly business podcast', searchType: 'video', order: 'date' },
    { query: 'business podcast creators', searchType: 'channel' },
    { query: 'entrepreneur interview show', searchType: 'channel' },
  ],
  fitness: [
    { query: 'fitness coaching channel', searchType: 'channel' },
    { query: 'workout science explained', searchType: 'video', videoDuration: 'medium' },
    { query: 'strength training guide', searchType: 'video', videoDuration: 'medium' },
    { query: 'personal trainer youtube', searchType: 'channel' },
    { query: 'fitness trainer creator', searchType: 'channel' },
    { query: 'hypertrophy nutrition breakdown', searchType: 'video', order: 'date' },
    { query: 'fitness vlog training', searchType: 'video' },
  ],
  finance: [
    { query: 'personal finance channel', searchType: 'channel' },
    { query: 'investing strategy breakdown', searchType: 'video', videoDuration: 'medium' },
    { query: 'stock market analysis weekly', searchType: 'video', order: 'date' },
    { query: 'financial advisor youtube', searchType: 'channel' },
    { query: 'investing educator youtube', searchType: 'channel' },
    { query: 'wealth building finance explained', searchType: 'video', videoDuration: 'long' },
    { query: 'retirement investing guide', searchType: 'video' },
  ],
  'real estate': [
    { query: 'real estate investing channel', searchType: 'channel' },
    { query: 'real estate market analysis', searchType: 'video', order: 'date' },
    { query: 'real estate agent training', searchType: 'video', videoDuration: 'medium' },
    { query: 'commercial real estate investing', searchType: 'video', videoDuration: 'long' },
    { query: 'rental property strategy', searchType: 'video' },
    { query: 'real estate investor youtube', searchType: 'channel' },
    { query: 'real estate broker youtube', searchType: 'channel' },
  ],
  gaming: [
    { query: 'gaming channel', searchType: 'channel' },
    { query: 'gaming commentary', searchType: 'video', videoDuration: 'long' },
    { query: 'pc gaming review', searchType: 'video', videoDuration: 'medium' },
    { query: 'indie game playthrough', searchType: 'video', order: 'date' },
    { query: 'game analysis deep dive', searchType: 'video', videoDuration: 'long' },
    { query: 'esports gaming news', searchType: 'video' },
    { query: 'gaming creator', searchType: 'channel' },
    { query: 'gaming review youtube', searchType: 'channel' },
    { query: 'gameplay walkthrough commentary', searchType: 'video' },
  ],
  education: [
    { query: 'educational explainer channel', searchType: 'channel' },
    { query: 'deep dive documentary explained', searchType: 'video', videoDuration: 'long' },
    { query: 'science history explainer', searchType: 'video', videoDuration: 'medium' },
    { query: 'online course creator youtube', searchType: 'channel' },
    { query: 'educational creator youtube', searchType: 'channel' },
    { query: 'study productivity tutorial', searchType: 'video', order: 'date' },
  ],
  technology: [
    { query: 'tech review channel', searchType: 'channel' },
    { query: 'software engineering tutorial', searchType: 'video', videoDuration: 'medium' },
    { query: 'ai tech deep dive', searchType: 'video', videoDuration: 'long' },
    { query: 'developer youtube channel', searchType: 'channel' },
    { query: 'tech creator youtube', searchType: 'channel' },
    { query: 'tech hardware review long form', searchType: 'video', videoDuration: 'long' },
    { query: 'tech news weekly breakdown', searchType: 'video', order: 'date' },
  ],
};

function cleanTerm(raw: string): string {
  return raw.replace(/^#+/, '').replace(/\s+/g, ' ').trim();
}

function normalizeQueryString(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim();
}

/**
 * Generates a deduplicated, niche-faithful queue of YouTube search queries
 * (both video and channel searches).
 *
 * Guarantees:
 * - Respects the selected niche without injecting unrelated podcast/city terms.
 * - Only appends city search context when the user explicitly supplied cities and geo restriction is active.
 * - Never emits duplicate (searchType, normalizedQuery) pairs.
 */
export function buildExpandedQueryQueue(input: QueryExpansionInput): PlannedQueryItem[] {
  const maxQueries = Math.max(2, Math.min(40, input.maxQueries ?? 18));
  const niche = normalizeQueryString(input.niche);
  const nicheLower = niche.toLowerCase();
  const cleanTags = Array.from(new Set(input.hashtags.map(cleanTerm).filter(Boolean)));
  const cleanKeywords = Array.from(new Set(input.keywords.map(cleanTerm).filter(Boolean)));
  const cleanCities = input.noGeoRestriction
    ? []
    : Array.from(new Set(input.cities.map((c) => normalizeQueryString(c)).filter(Boolean)));

  const rawPlan: NicheQueryTemplate[] = [];

  // 1. Curated niche-specific queries (exact match first, then substring match)
  const exactKey = Object.keys(NICHE_VARIATIONS).find((k) => nicheLower === k);
  const matchedKey =
    exactKey ?? Object.keys(NICHE_VARIATIONS).find((k) => nicheLower.includes(k));

  if (matchedKey) {
    for (const template of NICHE_VARIATIONS[matchedKey]) {
      rawPlan.push(template);
    }
  } else if (niche) {
    rawPlan.push({ query: `${niche} channel`, searchType: 'channel' });
    rawPlan.push({ query: `${niche} creators`, searchType: 'channel' });
    rawPlan.push({ query: `${niche} guide`, searchType: 'video', videoDuration: 'medium' });
    rawPlan.push({ query: `${niche} deep dive`, searchType: 'video', videoDuration: 'long' });
    rawPlan.push({ query: `${niche} commentary`, searchType: 'video', order: 'date' });
    rawPlan.push({ query: `${niche} tips`, searchType: 'video' });
  }

  // Ensure the raw niche itself runs both relevance and recent-activity sweeps
  if (niche) {
    rawPlan.push({
      query: niche,
      searchType: 'video',
      ...(LONG_FORM_NICHES.has(matchedKey ?? '') ? { videoDuration: 'medium' } : {}),
    });
    rawPlan.push({ query: niche, searchType: 'video', order: 'date' });
  }

  // 2. Explicit user-supplied hashtags
  for (const tag of cleanTags) {
    const compactTag = tag.replace(/\s+/g, '');
    if (compactTag) {
      rawPlan.push({ query: `#${compactTag}`, searchType: 'video' });
    }
    if (niche && !tag.toLowerCase().includes(nicheLower)) {
      rawPlan.push({ query: `${niche} ${tag}`, searchType: 'channel' });
    }
  }

  // 3. Explicit user-supplied keywords
  for (const kw of cleanKeywords) {
    rawPlan.push({ query: kw, searchType: 'video' });
    rawPlan.push({ query: kw, searchType: 'video', order: 'date' });
    if (niche && !kw.toLowerCase().includes(nicheLower)) {
      rawPlan.push({ query: `${niche} ${kw}`, searchType: 'channel' });
    }
  }

  // 4. Optional user-supplied target cities (NEVER injected unless explicitly supplied)
  for (const city of cleanCities.slice(0, 3)) {
    if (niche) {
      rawPlan.push({ query: `${niche} ${city}`, searchType: 'video' });
      rawPlan.push({ query: `${niche} ${city}`, searchType: 'channel' });
    }
  }

  // Deduplicate by normalized (searchType + order + videoDuration + lowercase query) preserving priority order
  const seen = new Set<string>();
  const deduped: PlannedQueryItem[] = [];

  for (const item of rawPlan) {
    const normalizedQuery = normalizeQueryString(item.query);
    if (!normalizedQuery) continue;
    const orderKey = item.order ?? 'relevance';
    const durKey = item.videoDuration ?? 'any';
    const key = `${item.searchType}:${orderKey}:${durKey}:${normalizedQuery.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const planned: PlannedQueryItem = {
      query: normalizedQuery,
      searchType: item.searchType,
      source: 'youtube_api_v3',
    };
    if (item.order) {
      planned.order = item.order;
    }
    if (item.videoDuration && item.searchType === 'video') {
      planned.videoDuration = item.videoDuration;
    }
    deduped.push(planned);
    if (deduped.length >= maxQueries) break;
  }

  return deduped;
}
