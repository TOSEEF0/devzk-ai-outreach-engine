import { logger } from '../config/logger.ts';
import { getYoutubeApiKey } from '../config/settings.ts';
import { YouTubeDataApiClient } from '../integrations/youtubeApi.ts';
import type {
  LeadResearchRequest,
  LeadResearchResponse,
  ValidatedEmailCandidate,
} from '../../shared/types.ts';
import {
  extractCandidateWebsiteUrls,
  extractPublicEmailsFromContent,
  type ExtractedEmailHit,
} from './emailExtractionService.ts';
import {
  rankValidatedEmails,
  validateEmailCandidate,
  type MxResolverFn,
} from './emailValidationService.ts';
import { createConfiguredWebSearchProvider, type WebSearchProvider } from '../integrations/webSearchProvider.ts';
import { PublicWebResearchService } from './publicWebResearchService.ts';
import { WebsiteResearchService } from './websiteResearchService.ts';

export interface EmailDiscoveryDependencies {
  websiteResearchService?: WebsiteResearchService;
  publicWebResearchService?: PublicWebResearchService;
  webSearchProvider?: WebSearchProvider;
  youtubeClient?: YouTubeDataApiClient | null;
  mxResolver?: MxResolverFn;
  playwrightAvailable?: boolean;
  bypassCache?: boolean;
}

interface ResearchCacheEntry {
  expiresAt: number;
  response: LeadResearchResponse;
}

const researchCache = new Map<string, ResearchCacheEntry>();
const RESEARCH_CACHE_TTL_MS = 15 * 60 * 1000;

export function clearResearchCache(): void {
  researchCache.clear();
}

function extractPublicSocialProfiles(text: string): string[] {
  const matches = text.match(/https?:\/\/[^\s<>"')]+/gi) ?? [];
  const profileHosts = [
    'linkedin.com',
    'instagram.com',
    'facebook.com',
    'x.com',
    'twitter.com',
    'tiktok.com',
    'linktr.ee',
    'beacons.ai',
    'bento.me',
    'stan.store',
  ];
  const results: string[] = [];
  for (const raw of matches) {
    const cleaned = raw.replace(/[.,;:!?)]+$/, '');
    try {
      const host = new URL(cleaned).hostname.toLowerCase();
      if (profileHosts.some((p) => host === p || host.endsWith(`.${p}`))) {
        if (!results.includes(cleaned)) results.push(cleaned);
      }
    } catch {
      // ignore invalid url
    }
  }
  return results.slice(0, 10);
}

function computeNumericConfidenceScore(candidate: ValidatedEmailCandidate): number {
  let score = 20;
  if (candidate.confidence_level === 'high') score = 85;
  else if (candidate.confidence_level === 'medium') score = 65;
  else if (candidate.confidence_level === 'low') score = 40;

  if (candidate.mx_available) score += 10;
  if (candidate.source_type === 'official_website') score += 5;
  if (candidate.is_disposable || candidate.validation_status === 'Invalid') score = Math.min(score, 15);
  if (candidate.validation_status === 'Needs Review') score = Math.min(score, 50);
  return Math.max(0, Math.min(100, score));
}

/**
 * Orchestrates Phase 2 & Phase 3 Deep Public Business Email Research across:
 * - Source A: YouTube channel description, public links, and recent video titles/descriptions
 *   (Note: YouTube Data API v3 does NOT expose private channel-owner emails.)
 * - Source B: Official website research (homepage + Contact/About/Business/Work With Us/Media Kit pages)
 * - Source C: Free public web research (Standard / Deep / Maximum query strategies)
 * - Source D: Transparent browser research status (Playwright Chromium availability)
 */
export async function executeLeadEmailResearch(
  request: LeadResearchRequest,
  deps: EmailDiscoveryDependencies = {}
): Promise<LeadResearchResponse> {
  const researchDepth = request.research_depth ?? 'standard';
  const cacheKey = `${request.channel.youtube_channel_id}:${researchDepth}:${request.enable_public_web_research ? 1 : 0}:${request.enable_youtube_video_context ? 1 : 0}`;

  if (!deps.bypassCache && !deps.websiteResearchService && !deps.publicWebResearchService && !deps.mxResolver) {
    const cached = researchCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.response;
    }
  }

  const websiteService = deps.websiteResearchService ?? new WebsiteResearchService();
  const webSearchProvider = deps.webSearchProvider ?? createConfiguredWebSearchProvider();
  const webResearchService =
    deps.publicWebResearchService ??
    new PublicWebResearchService({
      websiteResearchService: websiteService,
      webSearchProvider,
    });

  const sourcesChecked: string[] = [];
  const notes: string[] = [];
  const allHits: ExtractedEmailHit[] = [];
  const contactPageUrls = new Set<string>();
  const publicProfiles = new Set<string>(extractPublicSocialProfiles(request.channel.description));
  const summaryParts: string[] = [];
  let recentVideoTitles: string[] = [];
  let recentVideoDescriptions: string[] = [];

  // ---- SOURCE A: YouTube Channel Public Description & Links ----
  sourcesChecked.push('YouTube channel description & public links');
  const ytDescriptionHits = extractPublicEmailsFromContent({
    content: request.channel.description,
    sourceUrl: request.channel.channel_url,
    sourceType: 'youtube',
    isHtml: false,
  });
  allHits.push(...ytDescriptionHits);

  // Extract official website candidates from channel metadata & description
  const candidateWebsites: string[] = [];
  if (request.channel.public_website_url) {
    candidateWebsites.push(request.channel.public_website_url);
  }
  for (const url of extractCandidateWebsiteUrls(request.channel.description)) {
    if (!candidateWebsites.includes(url)) {
      candidateWebsites.push(url);
    }
  }

  // Optional Source A extension: Fetch up to 3 (standard) or 5 (deep/maximum) recent public video titles & descriptions
  if (request.enable_youtube_video_context) {
    const ytClient =
      deps.youtubeClient !== undefined
        ? deps.youtubeClient
        : (() => {
            const key = getYoutubeApiKey();
            return key ? new YouTubeDataApiClient({ apiKey: key, maxRetries: 1, timeoutMs: 8000 }) : null;
          })();

    if (ytClient) {
      try {
        const chRes = await ytClient.getChannelsByIds([request.channel.youtube_channel_id]);
        const detail = chRes.channels[0];
        if (detail?.description && detail.description !== request.channel.description) {
          const freshDescHits = extractPublicEmailsFromContent({
            content: detail.description,
            sourceUrl: request.channel.channel_url,
            sourceType: 'youtube',
            isHtml: false,
          });
          allHits.push(...freshDescHits);
          for (const p of extractPublicSocialProfiles(detail.description)) publicProfiles.add(p);
          for (const url of extractCandidateWebsiteUrls(detail.description)) {
            if (!candidateWebsites.includes(url)) {
              candidateWebsites.push(url);
            }
          }
        }
        if (detail?.uploadsPlaylistId) {
          sourcesChecked.push('YouTube recent public video descriptions');
          const videoSampleCount = researchDepth === 'standard' ? 3 : 5;
          const uploadsRes = await ytClient.getRecentUploads(detail.uploadsPlaylistId, videoSampleCount);
          recentVideoTitles = uploadsRes.videos
            .map((v) => v.title.trim())
            .filter(Boolean)
            .slice(0, 5)
            .map((t) => t.slice(0, 200));
          recentVideoDescriptions = uploadsRes.videos
            .map((v) => (v.description ?? '').replace(/\s+/g, ' ').trim())
            .filter(Boolean)
            .slice(0, 5)
            .map((d) => d.slice(0, 360));

          for (const v of uploadsRes.videos) {
            if (!v.description) continue;
            const videoUrl = `https://www.youtube.com/watch?v=${v.id}`;
            const videoHits = extractPublicEmailsFromContent({
              content: v.description,
              sourceUrl: videoUrl,
              sourceType: 'youtube',
              isHtml: false,
            });
            allHits.push(...videoHits);
            for (const p of extractPublicSocialProfiles(v.description)) publicProfiles.add(p);
            for (const url of extractCandidateWebsiteUrls(v.description)) {
              if (!candidateWebsites.includes(url)) {
                candidateWebsites.push(url);
              }
            }
          }
        }
      } catch (err) {
        logger.debug('Skipped YouTube recent video context fetch', {
          channelId: request.channel.youtube_channel_id,
          error: err instanceof Error ? err.message : String(err),
        });
        notes.push(
          'Recent YouTube video context could not be fetched (API unavailable or quota limit); continued with stored channel metadata.'
        );
      }
    }
  }

  // ---- SOURCE B: Official Website Research ----
  let officialWebsiteUrl: string | null = candidateWebsites[0] ?? null;
  const maxCandidateSites = researchDepth === 'maximum' ? 2 : 1;
  if (candidateWebsites.length > 0) {
    for (const siteUrl of candidateWebsites.slice(0, maxCandidateSites)) {
      sourcesChecked.push(`Official website (${siteUrl})`);
      const siteRes = await websiteService.researchOfficialWebsite(siteUrl, 'official_website');
      if (siteRes.visited_urls.length > 0 && siteUrl === officialWebsiteUrl) {
        officialWebsiteUrl = siteRes.website_url;
      }
      for (const cp of siteRes.contact_page_urls) {
        contactPageUrls.add(cp);
      }
      if (siteRes.public_business_summary) {
        summaryParts.push(siteRes.public_business_summary);
      }
      allHits.push(...siteRes.email_hits);
      notes.push(...siteRes.notes);
      if (allHits.length > 0 && researchDepth === 'standard') break;
    }
  } else {
    notes.push('No official creator website was listed in the channel description.');
  }

  // ---- SOURCE C: Free Public Web Research ----
  // In standard mode, run if missing email or website; in deep/maximum mode, also run if fewer than 1 official email found.
  const shouldRunPublicWeb =
    request.enable_public_web_research &&
    (allHits.length === 0 || !officialWebsiteUrl || researchDepth === 'maximum');

  if (shouldRunPublicWeb) {
    sourcesChecked.push(`Public web search (${researchDepth} depth)`);
    const webRes = await webResearchService.researchCreatorPublicWeb({
      channelName: request.channel.channel_name,
      knownWebsiteUrl: officialWebsiteUrl,
      depth: researchDepth,
      niche: request.channel.niche,
    });
    for (const profile of webRes.public_profiles_found) {
      publicProfiles.add(profile);
    }
    if (!officialWebsiteUrl && webRes.discovered_website_url) {
      officialWebsiteUrl = webRes.discovered_website_url;
      sourcesChecked.push(`Discovered website (${officialWebsiteUrl})`);
      const siteRes = await websiteService.researchOfficialWebsite(
        officialWebsiteUrl,
        'official_website'
      );
      for (const cp of siteRes.contact_page_urls) {
        contactPageUrls.add(cp);
      }
      if (siteRes.public_business_summary) {
        summaryParts.push(siteRes.public_business_summary);
      }
      allHits.push(...siteRes.email_hits);
      notes.push(...siteRes.notes);
    }
    allHits.push(...webRes.email_hits);
    for (const snip of webRes.public_summary_snippets) {
      summaryParts.push(snip);
    }
    notes.push(...webRes.notes);
  }

  // ---- SOURCE D: Browser Research Honesty ----
  const playwrightUsed = Boolean(deps.playwrightAvailable);
  if (!playwrightUsed) {
    notes.push(
      'Public HTTP reader used (Playwright headless Chromium is not installed in this container; YouTube Data API v3 does not expose private channel emails).'
    );
  }

  // Deduplicate extracted hits by normalized email (keeping highest-trust source first)
  const sourceOrder: Record<ExtractedEmailHit['source_type'], number> = {
    official_website: 3,
    youtube: 2,
    public_web_page: 1,
  };
  const uniqueHitsMap = new Map<string, ExtractedEmailHit>();
  for (const hit of allHits) {
    const existing = uniqueHitsMap.get(hit.email_normalized);
    if (!existing || sourceOrder[hit.source_type] > sourceOrder[existing.source_type]) {
      uniqueHitsMap.set(hit.email_normalized, hit);
    }
  }

  let officialWebsiteHost: string | null = null;
  if (officialWebsiteUrl) {
    try {
      officialWebsiteHost = new URL(officialWebsiteUrl).hostname;
    } catch {
      officialWebsiteHost = null;
    }
  }

  const existingWorkspaceSet = new Set(
    request.existing_emails_in_workspace.map((e) => e.trim().toLowerCase()).filter(Boolean)
  );

  const uniqueHits = Array.from(uniqueHitsMap.values());
  const validatedCandidates: ValidatedEmailCandidate[] = [];
  const validationConcurrency = 4;
  for (let i = 0; i < uniqueHits.length; i += validationConcurrency) {
    const batch = uniqueHits.slice(i, i + validationConcurrency);
    const batchValidated = await Promise.all(
      batch.map(async (hit) => {
        const validated = await validateEmailCandidate(hit, {
          existingWorkspaceEmails: existingWorkspaceSet,
          mxResolver: deps.mxResolver,
          officialWebsiteHost,
        });
        validated.confidence_score = computeNumericConfidenceScore(validated);
        return validated;
      })
    );
    validatedCandidates.push(...batchValidated);
  }

  const ranked = rankValidatedEmails(validatedCandidates);
  const primary = ranked[0] ?? null;

  if (!primary) {
    notes.push('No publicly published business email was found across inspected public sources.');
  }

  const publicBusinessSummary = summaryParts
    .filter(Boolean)
    .join(' | ')
    .slice(0, 1800);

  const response: LeadResearchResponse = {
    official_website_url: officialWebsiteUrl,
    contact_page_urls: Array.from(contactPageUrls).slice(0, 10),
    public_business_summary: publicBusinessSummary,
    recent_video_titles: recentVideoTitles,
    recent_video_descriptions: recentVideoDescriptions,
    discovered_emails: ranked,
    primary_email: primary ? primary.email : null,
    primary_email_source_url: primary ? primary.source_url : null,
    primary_email_source_type: primary ? primary.source_type : null,
    primary_validation_status: primary ? primary.validation_status : 'Not Found',
    sources_checked: Array.from(new Set(sourcesChecked)).slice(0, 15),
    research_notes: Array.from(new Set(notes)).join(' ').slice(0, 1500),
    playwright_used: playwrightUsed,
    research_depth: researchDepth,
    public_profiles_found: Array.from(publicProfiles).slice(0, 10),
  };

  if (!deps.bypassCache && !deps.websiteResearchService && !deps.publicWebResearchService && !deps.mxResolver) {
    researchCache.set(cacheKey, {
      expiresAt: Date.now() + RESEARCH_CACHE_TTL_MS,
      response,
    });
  }

  return response;
}
