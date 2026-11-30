import dns from 'node:dns/promises';
import net from 'node:net';
import { logger } from '../config/logger.ts';
import { isSafePublicUrl } from '../integrations/publicPageResearch.ts';
import {
  extractContactCandidateLinks,
  extractPublicBusinessSummary,
  extractPublicEmailsFromContent,
  type ExtractedEmailHit,
} from './emailExtractionService.ts';

export interface WebsiteResearchResult {
  website_url: string;
  contact_page_urls: string[];
  visited_urls: string[];
  public_business_summary: string;
  email_hits: ExtractedEmailHit[];
  notes: string[];
}

export type DnsLookupFn = (hostname: string) => Promise<Array<{ address: string; family: number }>>;

export interface WebsiteResearchOptions {
  fetchFn?: typeof fetch;
  dnsLookupFn?: DnsLookupFn;
  sleepFn?: (ms: number) => Promise<void>;
  timeoutMs?: number;
  politeDelayMs?: number;
  maxSubpages?: number;
  skipDnsIpCheck?: boolean;
}

const USER_AGENT = 'DEVZK-Outreach-PublicResearch/2.0 (+public-business-contact-research)';

interface RobotsRules {
  disallow: string[];
  allow: string[];
  fetchedAt: number;
}

const robotsCache = new Map<string, RobotsRules>();
const ROBOTS_CACHE_TTL_MS = 10 * 60 * 1000;

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function isPrivateOrReservedIp(ip: string): boolean {
  const clean = ip.trim().toLowerCase();
  if (clean.startsWith('::ffff:')) {
    return isPrivateOrReservedIp(clean.slice(7));
  }
  const version = net.isIP(clean);
  if (version === 4) {
    const parts = clean.split('.').map((n) => Number.parseInt(n, 10));
    if (parts.length !== 4 || parts.some((n) => Number.isNaN(n))) return true;
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a >= 224) return true; // Multicast / reserved
    return false;
  }
  if (version === 6) {
    if (clean === '::1' || clean === '::') return true;
    if (clean.startsWith('fc') || clean.startsWith('fd')) return true;
    if (clean.startsWith('fe8') || clean.startsWith('fe9') || clean.startsWith('fea') || clean.startsWith('feb')) {
      return true;
    }
    return false;
  }
  return true;
}

export async function assertSafePublicDestination(
  rawUrl: string,
  options: { dnsLookupFn?: DnsLookupFn; skipDnsIpCheck?: boolean } = {}
): Promise<{ safe: boolean; reason?: string; parsed?: URL }> {
  if (!isSafePublicUrl(rawUrl)) {
    return { safe: false, reason: 'Blocked non-public, local, or invalid URL.' };
  }
  const parsed = new URL(rawUrl);
  if (options.skipDnsIpCheck) {
    return { safe: true, parsed };
  }

  const lookup =
    options.dnsLookupFn ??
    ((hostname: string) => dns.lookup(hostname, { all: true }));

  try {
    const records = await lookup(parsed.hostname);
    if (!records || records.length === 0) {
      return { safe: false, reason: 'Domain did not resolve to any public IP address.' };
    }
    for (const rec of records) {
      if (isPrivateOrReservedIp(rec.address)) {
        return { safe: false, reason: `Blocked private or loopback destination IP (${rec.address}).` };
      }
    }
    return { safe: true, parsed };
  } catch {
    return { safe: false, reason: 'DNS resolution failed for target website.' };
  }
}

export function parseRobotsTxt(content: string): RobotsRules {
  const lines = content.split(/\r?\n/);
  let currentGroupApplies = false;
  const disallow: string[] = [];
  const allow: string[] = [];

  for (const rawLine of lines) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;
    const colonIdx = line.indexOf(':');
    if (colonIdx <= 0) continue;
    const field = line.slice(0, colonIdx).trim().toLowerCase();
    const value = line.slice(colonIdx + 1).trim();

    if (field === 'user-agent') {
      const ua = value.toLowerCase();
      currentGroupApplies = ua === '*' || ua.includes('devzk');
    } else if (currentGroupApplies && field === 'disallow' && value) {
      disallow.push(value);
    } else if (currentGroupApplies && field === 'allow' && value) {
      allow.push(value);
    }
  }

  return { disallow, allow, fetchedAt: Date.now() };
}

export function isPathAllowedByRobots(pathname: string, rules: RobotsRules | null): boolean {
  if (!rules) return true;
  let longestDisallow = -1;
  let longestAllow = -1;

  for (const rule of rules.disallow) {
    if (pathname.startsWith(rule) && rule.length > longestDisallow) {
      longestDisallow = rule.length;
    }
  }
  for (const rule of rules.allow) {
    if (pathname.startsWith(rule) && rule.length > longestAllow) {
      longestAllow = rule.length;
    }
  }

  if (longestDisallow === -1) return true;
  return longestAllow >= longestDisallow;
}

export class WebsiteResearchService {
  private readonly fetchFn: typeof fetch;
  private readonly dnsLookupFn?: DnsLookupFn;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly timeoutMs: number;
  private readonly politeDelayMs: number;
  private readonly maxSubpages: number;
  private readonly skipDnsIpCheck: boolean;

  constructor(options: WebsiteResearchOptions = {}) {
    this.fetchFn = options.fetchFn ?? fetch;
    this.dnsLookupFn = options.dnsLookupFn;
    this.sleepFn = options.sleepFn ?? defaultSleep;
    this.timeoutMs = options.timeoutMs ?? 8000;
    this.politeDelayMs = options.politeDelayMs ?? 350;
    this.maxSubpages = options.maxSubpages ?? 4;
    this.skipDnsIpCheck = Boolean(options.skipDnsIpCheck);
  }

  private async safeFetchText(
    rawUrl: string,
    acceptHeader: string
  ): Promise<{ ok: boolean; status: number; finalUrl: string; text: string; contentType: string; error?: string }> {
    let currentUrl = rawUrl;
    const maxRedirects = 3;

    for (let redirectCount = 0; redirectCount <= maxRedirects; redirectCount += 1) {
      const check = await assertSafePublicDestination(currentUrl, {
        dnsLookupFn: this.dnsLookupFn,
        skipDnsIpCheck: this.skipDnsIpCheck,
      });
      if (!check.safe) {
        return {
          ok: false,
          status: 0,
          finalUrl: currentUrl,
          text: '',
          contentType: '',
          error: check.reason,
        };
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);

      try {
        const res = await this.fetchFn(currentUrl, {
          method: 'GET',
          redirect: 'manual',
          headers: {
            'User-Agent': USER_AGENT,
            Accept: acceptHeader,
          },
          signal: controller.signal,
        });
        clearTimeout(timer);

        if (res.status >= 300 && res.status < 400) {
          const location = res.headers.get('location');
          if (!location) {
            return {
              ok: false,
              status: res.status,
              finalUrl: currentUrl,
              text: '',
              contentType: '',
              error: 'Redirect response missing Location header.',
            };
          }
          currentUrl = new URL(location, currentUrl).toString();
          continue;
        }

        const contentType = res.headers.get('content-type') ?? '';
        const text = (await res.text()).slice(0, 512 * 1024);
        return {
          ok: res.ok,
          status: res.status,
          finalUrl: currentUrl,
          text,
          contentType,
          error: res.ok ? undefined : `HTTP ${res.status}`,
        };
      } catch (err) {
        clearTimeout(timer);
        const msg = err instanceof Error ? err.message : 'Network error';
        return {
          ok: false,
          status: 0,
          finalUrl: currentUrl,
          text: '',
          contentType: '',
          error: msg,
        };
      }
    }

    return {
      ok: false,
      status: 0,
      finalUrl: currentUrl,
      text: '',
      contentType: '',
      error: 'Too many redirects.',
    };
  }

  private async getRobotsRules(origin: string): Promise<RobotsRules | null> {
    const cached = robotsCache.get(origin);
    if (cached && Date.now() - cached.fetchedAt < ROBOTS_CACHE_TTL_MS) {
      return cached;
    }

    const res = await this.safeFetchText(`${origin}/robots.txt`, 'text/plain,*/*');
    if (!res.ok || !res.text) {
      const empty: RobotsRules = { disallow: [], allow: [], fetchedAt: Date.now() };
      robotsCache.set(origin, empty);
      return empty;
    }
    const parsed = parseRobotsTxt(res.text);
    robotsCache.set(origin, parsed);
    return parsed;
  }

  /**
   * Inspects an official creator website homepage and up to `maxSubpages` public Contact/About/Business pages.
   * Respects robots.txt, SSRF rules, timeouts, and polite delays.
   */
  public async researchOfficialWebsite(
    rawWebsiteUrl: string,
    sourceType: 'official_website' | 'public_web_page' = 'official_website'
  ): Promise<WebsiteResearchResult> {
    const notes: string[] = [];
    const visitedUrls: string[] = [];
    const contactPageUrls: string[] = [];
    const emailHits: ExtractedEmailHit[] = [];

    const check = await assertSafePublicDestination(rawWebsiteUrl, {
      dnsLookupFn: this.dnsLookupFn,
      skipDnsIpCheck: this.skipDnsIpCheck,
    });
    if (!check.safe || !check.parsed) {
      return {
        website_url: rawWebsiteUrl,
        contact_page_urls: [],
        visited_urls: [],
        public_business_summary: '',
        email_hits: [],
        notes: [check.reason ?? 'Blocked unsafe website URL.'],
      };
    }

    const origin = check.parsed.origin;
    const robots = await this.getRobotsRules(origin);

    if (!isPathAllowedByRobots(check.parsed.pathname || '/', robots)) {
      notes.push(`Skipped ${rawWebsiteUrl} because robots.txt disallows automated access.`);
      return {
        website_url: rawWebsiteUrl,
        contact_page_urls: [],
        visited_urls: [],
        public_business_summary: '',
        email_hits: [],
        notes,
      };
    }

    const homeRes = await this.safeFetchText(
      rawWebsiteUrl,
      'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5'
    );
    if (!homeRes.ok) {
      notes.push(`Website homepage could not be fetched (${homeRes.error ?? 'error'}).`);
      return {
        website_url: rawWebsiteUrl,
        contact_page_urls: [],
        visited_urls: [],
        public_business_summary: '',
        email_hits: [],
        notes,
      };
    }

    visitedUrls.push(homeRes.finalUrl);
    const isHomeHtml = homeRes.contentType.includes('text/html') || homeRes.text.includes('<html');
    const summary = isHomeHtml ? extractPublicBusinessSummary(homeRes.text) : '';

    const homeEmails = extractPublicEmailsFromContent({
      content: homeRes.text,
      sourceUrl: homeRes.finalUrl,
      sourceType,
      isHtml: isHomeHtml,
    });
    emailHits.push(...homeEmails);

    // Discover Contact / About / Business / Work With Us pages on the same origin
    const discoveredLinks = isHomeHtml
      ? extractContactCandidateLinks(homeRes.text, homeRes.finalUrl, this.maxSubpages)
      : [];

    const candidateSubpages = [...discoveredLinks];
    // If no contact/about links were found in HTML navigation, politely try conservative public paths if permitted
    if (candidateSubpages.length === 0 && sourceType === 'official_website') {
      candidateSubpages.push(`${origin}/contact`, `${origin}/about`, `${origin}/business`);
    }

    const allowedSubpages: string[] = [];
    for (const subUrl of candidateSubpages.slice(0, this.maxSubpages)) {
      let subParsed: URL;
      try {
        subParsed = new URL(subUrl);
      } catch {
        continue;
      }

      if (!isPathAllowedByRobots(subParsed.pathname, robots)) {
        notes.push(`Skipped ${subUrl} per robots.txt.`);
        continue;
      }
      allowedSubpages.push(subUrl);
    }

    // Bounded concurrency (max 2 subpages per batch) with polite pacing between batches
    const subpageConcurrency = 2;
    for (let i = 0; i < allowedSubpages.length; i += subpageConcurrency) {
      if (this.politeDelayMs > 0) {
        await this.sleepFn(this.politeDelayMs);
      }
      const batch = allowedSubpages.slice(i, i + subpageConcurrency);
      const batchResults = await Promise.all(
        batch.map(async (subUrl) => {
          const subRes = await this.safeFetchText(
            subUrl,
            'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5'
          );
          return subRes;
        })
      );

      for (const subRes of batchResults) {
        if (!subRes.ok) continue;
        visitedUrls.push(subRes.finalUrl);
        contactPageUrls.push(subRes.finalUrl);
        const isSubHtml = subRes.contentType.includes('text/html') || subRes.text.includes('<html');
        const subEmails = extractPublicEmailsFromContent({
          content: subRes.text,
          sourceUrl: subRes.finalUrl,
          sourceType,
          isHtml: isSubHtml,
        });
        emailHits.push(...subEmails);
      }
    }

    // Deduplicate hits by normalized email while preserving first exact source URL
    const deduped = new Map<string, ExtractedEmailHit>();
    for (const hit of emailHits) {
      if (!deduped.has(hit.email_normalized)) {
        deduped.set(hit.email_normalized, hit);
      }
    }

    logger.debug('Official website research complete', {
      website: rawWebsiteUrl,
      visited: visitedUrls.length,
      emailsFound: deduped.size,
    });

    return {
      website_url: homeRes.finalUrl,
      contact_page_urls: Array.from(new Set(contactPageUrls)),
      visited_urls: visitedUrls,
      public_business_summary: summary,
      email_hits: Array.from(deduped.values()),
      notes,
    };
  }
}
