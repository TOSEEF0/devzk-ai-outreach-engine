import { logger } from '../config/logger.ts';
import type { WebSearchProvider } from '../integrations/webSearchProvider.ts';
import {
  extractCandidateWebsiteUrls,
  extractPublicEmailsFromContent,
  stripHtmlToText,
  type ExtractedEmailHit,
} from './emailExtractionService.ts';
import { WebsiteResearchService } from './websiteResearchService.ts';

export interface PublicWebSearchResult {
  queries_executed: string[];
  discovered_website_url: string | null;
  public_profiles_found: string[];
  email_hits: ExtractedEmailHit[];
  public_summary_snippets: string[];
  notes: string[];
}

export interface PublicWebResearchOptions {
  fetchFn?: typeof fetch;
  sleepFn?: (ms: number) => Promise<void>;
  websiteResearchService?: WebsiteResearchService;
  webSearchProvider?: WebSearchProvider;
  timeoutMs?: number;
  politeDelayMs?: number;
  maxQueries?: number;
}

const SEARCH_USER_AGENT =
  'Mozilla/5.0 (compatible; DEVZK-Outreach-PublicResearch/2.0; +public-web-research)';

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function buildPublicWebResearchQueries(
  channelName: string,
  depth: 'standard' | 'deep' | 'maximum' = 'standard',
  niche?: string
): string[] {
  const clean = channelName.replace(/["']/g, '').trim();
  if (!clean) return [];
  const cleanNiche = (niche ?? '').replace(/["']/g, '').trim();

  const standard = [
    `"${clean}" "business email" OR "business inquiries"`,
    `"${clean}" contact official website`,
  ];

  const deep = [
    ...standard,
    `"${clean}" collaboration OR sponsorships contact`,
    `"${clean}" "work with us" OR "media kit"`,
    cleanNiche ? `"${clean}" "${cleanNiche}" contact OR website` : `"${clean}" management OR agency contact`,
  ];

  const maximum = [
    ...deep,
    `"${clean}" site:linkedin.com OR site:instagram.com OR site:facebook.com business`,
    `"${clean}" portfolio OR partnerships email`,
    `"${clean}" creator directory OR press contact`,
  ];

  if (depth === 'maximum') return maximum;
  if (depth === 'deep') return deep;
  return standard;
}

function decodeDdgRedirectUrl(rawHref: string): string | null {
  try {
    const cleaned = rawHref.replace(/&amp;/g, '&').trim();
    if (cleaned.startsWith('//')) {
      return decodeDdgRedirectUrl(`https:${cleaned}`);
    }
    const parsed = new URL(cleaned, 'https://html.duckduckgo.com');
    const uddg = parsed.searchParams.get('uddg');
    if (uddg) {
      return decodeURIComponent(uddg);
    }
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      if (!parsed.hostname.includes('duckduckgo.com')) {
        return parsed.toString();
      }
    }
    return null;
  } catch {
    return null;
  }
}

interface ParsedSearchEntry {
  url: string;
  title: string;
  snippet: string;
}

export function parseDuckDuckGoHtmlResults(html: string): ParsedSearchEntry[] {
  const entries: ParsedSearchEntry[] = [];
  const blockRegex = /<div[^>]+class="[^"]*result__body[^"]*"[^>]*>([\s\S]*?)<\/div>\s*<\/div>/gi;
  let blockMatch: RegExpExecArray | null;

  while ((blockMatch = blockRegex.exec(html)) !== null && entries.length < 8) {
    const block = blockMatch[1] ?? '';
    const linkMatch = block.match(/<a[^>]+class="[^"]*result__a[^"]*"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i);
    if (!linkMatch) continue;
    const resolvedUrl = decodeDdgRedirectUrl(linkMatch[1]);
    if (!resolvedUrl) continue;

    const title = stripHtmlToText(linkMatch[2] ?? '').slice(0, 160);
    const snippetMatch = block.match(/<a[^>]+class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/a>/i)
      ?? block.match(/<div[^>]+class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/div>/i);
    const snippet = snippetMatch ? stripHtmlToText(snippetMatch[1]).slice(0, 320) : '';

    entries.push({ url: resolvedUrl, title, snippet });
  }

  // Fallback simple anchor extraction if DDG markup differs slightly
  if (entries.length === 0) {
    const simpleLinkRegex = /<a[^>]+class="[^"]*result__a[^"]*"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
    let m: RegExpExecArray | null;
    while ((m = simpleLinkRegex.exec(html)) !== null && entries.length < 6) {
      const resolvedUrl = decodeDdgRedirectUrl(m[1]);
      if (!resolvedUrl) continue;
      entries.push({
        url: resolvedUrl,
        title: stripHtmlToText(m[2] ?? '').slice(0, 160),
        snippet: '',
      });
    }
  }

  return entries;
}

/**
 * Source C — Public Web Research Service.
 * Uses a configured third-party search API (Google CSE or Brave Search API) when available;
 * otherwise falls back honestly to the free public web reader with strict timeouts and polite delays.
 */
export class PublicWebResearchService {
  private readonly fetchFn: typeof fetch;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly websiteResearchService: WebsiteResearchService;
  private readonly webSearchProvider?: WebSearchProvider;
  private readonly timeoutMs: number;
  private readonly politeDelayMs: number;
  private readonly maxQueries: number;

  constructor(options: PublicWebResearchOptions = {}) {
    this.fetchFn = options.fetchFn ?? fetch;
    this.sleepFn = options.sleepFn ?? defaultSleep;
    this.websiteResearchService =
      options.websiteResearchService ??
      new WebsiteResearchService({ fetchFn: this.fetchFn, sleepFn: this.sleepFn });
    this.webSearchProvider = options.webSearchProvider;
    this.timeoutMs = options.timeoutMs ?? 8000;
    this.politeDelayMs = options.politeDelayMs ?? 500;
    this.maxQueries = options.maxQueries ?? 2;
  }

  public async researchCreatorPublicWeb(params: {
    channelName: string;
    knownWebsiteUrl: string | null;
    depth?: 'standard' | 'deep' | 'maximum';
    niche?: string;
  }): Promise<PublicWebSearchResult> {
    const depth = params.depth ?? 'standard';
    const depthLimit = depth === 'maximum' ? 8 : depth === 'deep' ? 5 : this.maxQueries;
    const queries = buildPublicWebResearchQueries(params.channelName, depth, params.niche).slice(
      0,
      depthLimit
    );
    const queriesExecuted: string[] = [];
    const emailHits: ExtractedEmailHit[] = [];
    const publicSummarySnippets: string[] = [];
    const publicProfilesFound: string[] = [];
    const notes: string[] = [];
    const candidateWebsites: string[] = [];

    const PUBLIC_PROFILE_HOSTS = [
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

    const useConfiguredApi = Boolean(this.webSearchProvider?.isConfigured());
    if (useConfiguredApi && this.webSearchProvider) {
      notes.push(`Used configured Method C provider (${this.webSearchProvider.providerName}).`);
    }

    const ingestEntries = (entries: ParsedSearchEntry[]) => {
      for (const entry of entries) {
        const combinedText = `${entry.title} ${entry.snippet}`;
        if (entry.snippet && publicSummarySnippets.length < 4) {
          publicSummarySnippets.push(`${entry.title}: ${entry.snippet}`.slice(0, 260));
        }

        const snippetHits = extractPublicEmailsFromContent({
          content: combinedText,
          sourceUrl: entry.url,
          sourceType: 'public_web_page',
          isHtml: false,
        });
        emailHits.push(...snippetHits);

        try {
          const parsedUrl = new URL(entry.url);
          const host = parsedUrl.hostname.toLowerCase();
          if (
            PUBLIC_PROFILE_HOSTS.some((p) => host === p || host.endsWith(`.${p}`)) &&
            !publicProfilesFound.includes(entry.url) &&
            publicProfilesFound.length < 8
          ) {
            publicProfilesFound.push(entry.url);
          }
        } catch {
          // ignore malformed url
        }

        const nonSocialUrls = extractCandidateWebsiteUrls(entry.url);
        for (const candidateUrl of nonSocialUrls) {
          if (!candidateWebsites.includes(candidateUrl)) {
            candidateWebsites.push(candidateUrl);
          }
        }
      }
    };

    for (let i = 0; i < queries.length; i += 1) {
      const query = queries[i];
      if (i > 0 && this.politeDelayMs > 0) {
        await this.sleepFn(this.politeDelayMs);
      }

      if (useConfiguredApi && this.webSearchProvider) {
        try {
          const apiEntries = await this.webSearchProvider.searchPublicPages(query, 6);
          queriesExecuted.push(query);
          ingestEntries(apiEntries);
          if (emailHits.length > 0 && depth === 'standard') break;
          continue;
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'Configured search API error';
          notes.push(`Method C search API (${this.webSearchProvider.providerName}) failed (${msg}).`);
          break;
        }
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);

      try {
        const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
        const response = await this.fetchFn(url, {
          method: 'GET',
          headers: {
            'User-Agent': SEARCH_USER_AGENT,
            Accept: 'text/html,application/xhtml+xml',
          },
          signal: controller.signal,
        });
        clearTimeout(timer);
        queriesExecuted.push(query);

        if (response.status === 202 || response.status === 429 || response.status === 403) {
          notes.push(
            `Public web search returned HTTP ${response.status} (rate-limited or bot-check). Stopped without bypassing checks.`
          );
          break;
        }
        if (!response.ok) {
          notes.push(`Public web search query failed with HTTP ${response.status}.`);
          continue;
        }

        const html = (await response.text()).slice(0, 400 * 1024);
        if (/anomaly|captcha|bot detection/i.test(html) && !html.includes('result__a')) {
          notes.push('Public web search requested CAPTCHA verification; stopped respectfully.');
          break;
        }

        const entries = parseDuckDuckGoHtmlResults(html);
        ingestEntries(entries);
      } catch (err) {
        clearTimeout(timer);
        const msg = err instanceof Error ? err.message : 'Public web search error';
        logger.debug('Public web search query failed', { query, error: msg });
        notes.push(`Public web search unavailable (${msg}).`);
        break;
      }
    }

    // If no emails found in snippets and we found candidate public non-social web pages, politely inspect up to 1 (standard) or 2 (deep/maximum)
    let discoveredWebsiteUrl = params.knownWebsiteUrl ?? candidateWebsites[0] ?? null;
    const maxPagesToInspect = depth === 'standard' ? 1 : 2;
    if (emailHits.length === 0 && candidateWebsites.length > 0) {
      let inspected = 0;
      for (const targetPage of candidateWebsites) {
        if (inspected >= maxPagesToInspect) break;
        if (params.knownWebsiteUrl && targetPage.startsWith(params.knownWebsiteUrl)) continue;
        inspected += 1;
        const pageRes = await this.websiteResearchService.researchOfficialWebsite(
          targetPage,
          'public_web_page'
        );
        emailHits.push(...pageRes.email_hits);
        if (!discoveredWebsiteUrl && pageRes.visited_urls.length > 0) {
          discoveredWebsiteUrl = pageRes.website_url;
        }
        if (pageRes.public_business_summary && publicSummarySnippets.length < 4) {
          publicSummarySnippets.push(pageRes.public_business_summary.slice(0, 300));
        }
        if (emailHits.length > 0) break;
      }
    }

    const deduped = new Map<string, ExtractedEmailHit>();
    for (const hit of emailHits) {
      if (!deduped.has(hit.email_normalized)) {
        deduped.set(hit.email_normalized, hit);
      }
    }

    return {
      queries_executed: queriesExecuted,
      discovered_website_url: discoveredWebsiteUrl,
      public_profiles_found: publicProfilesFound,
      email_hits: Array.from(deduped.values()),
      public_summary_snippets: publicSummarySnippets,
      notes,
    };
  }
}
