import type { EmailSourceType } from '../../shared/types.ts';

export interface ExtractedEmailHit {
  email: string;
  email_normalized: string;
  source_url: string;
  source_type: EmailSourceType;
  context_snippet: string;
  is_mailto: boolean;
  discovery_timestamp: string;
}

const EMAIL_REGEX = /\b([a-zA-Z0-9._%+-]{1,64}@[a-zA-Z0-9.-]{1,253}\.[a-zA-Z]{2,24})\b/g;
// Explicit, unambiguous human-written obfuscation such as "business [at] studio [dot] com"
const OBFUSCATED_EMAIL_REGEX =
  /\b([a-zA-Z0-9._%+-]{1,64})\s*(?:\[at\]|\(at\)|\bat\b)\s*([a-zA-Z0-9-]{1,63}(?:\s*(?:\[dot\]|\(dot\)|\.)\s*[a-zA-Z0-9-]{1,63})*\s*(?:\[dot\]|\(dot\)|\.)\s*[a-zA-Z]{2,12})\b/gi;
const MAILTO_REGEX = /href\s*=\s*["']mailto:([^"'?#\s]+)(?:[?#][^"']*)?["']/gi;
const URL_REGEX = /https?:\/\/[^\s"'<>()]+/gi;

const BLOCKED_ASSET_EXTENSIONS = new Set([
  'png',
  'jpg',
  'jpeg',
  'gif',
  'svg',
  'webp',
  'ico',
  'bmp',
  'css',
  'js',
  'mjs',
  'json',
  'map',
  'woff',
  'woff2',
  'ttf',
  'eot',
  'mp4',
  'mp3',
  'mov',
  'avi',
  'pdf',
  'zip',
]);

const PLACEHOLDER_DOMAINS = new Set([
  'example.com',
  'example.org',
  'example.net',
  'yourdomain.com',
  'domain.com',
  'email.com',
  'test.com',
  'sample.com',
  'sentry.io',
  'sentry-next.wixpress.com',
  'wixpress.com',
  'w3.org',
  'schema.org',
]);

const IGNORED_LOCAL_PREFIXES = [
  'noreply',
  'no-reply',
  'donotreply',
  'do-not-reply',
  'mailer-daemon',
  'postmaster',
];

const SOCIAL_HOST_BLOCKLIST = new Set([
  'youtube.com',
  'youtu.be',
  'instagram.com',
  'twitter.com',
  'x.com',
  'facebook.com',
  'fb.com',
  'tiktok.com',
  'linkedin.com',
  'twitch.tv',
  'discord.gg',
  'discord.com',
  'reddit.com',
  'pinterest.com',
  'snapchat.com',
  'threads.net',
  'patreon.com',
  'ko-fi.com',
  'buymeacoffee.com',
  'spotify.com',
  'open.spotify.com',
  'podcasts.apple.com',
  'music.apple.com',
  'amzn.to',
  'amazon.com',
  'bit.ly',
  'tinyurl.com',
  'goo.gl',
  't.co',
  'linktr.ee',
  'beacons.ai',
  'bio.site',
  'stan.store',
]);

const CONTACT_PAGE_KEYWORDS = [
  'contact',
  'about',
  'business',
  'work-with',
  'workwith',
  'collaborat',
  'partner',
  'sponsor',
  'inquir',
  'media',
  'mediakit',
  'media-kit',
  'press',
  'booking',
  'agency',
  'management',
  'mgmt',
  'talent',
  'represent',
  'team',
  'connect',
  'reach',
];

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&nbsp;/gi, ' ')
    .replace(/&#64;/g, '@')
    .replace(/&#46;/g, '.');
}

export function stripHtmlToText(html: string): string {
  const withoutScripts = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<svg[\s\S]*?<\/svg>/gi, ' ');
  const stripped = withoutScripts.replace(/<[^>]+>/g, ' ');
  return decodeHtmlEntities(stripped).replace(/\s+/g, ' ').trim();
}

export function isLikelyPlaceholderOrAssetEmail(rawEmail: string): boolean {
  const normalized = rawEmail.trim().toLowerCase();
  const atIndex = normalized.lastIndexOf('@');
  if (atIndex <= 0) return true;
  const local = normalized.slice(0, atIndex);
  const domain = normalized.slice(atIndex + 1);
  if (!domain || !domain.includes('.')) return true;

  const tld = domain.split('.').pop() ?? '';
  if (BLOCKED_ASSET_EXTENSIONS.has(tld)) return true;
  if (PLACEHOLDER_DOMAINS.has(domain)) return true;
  if (IGNORED_LOCAL_PREFIXES.some((prefix) => local === prefix || local.startsWith(`${prefix}+`))) {
    return true;
  }
  if (normalized === 'user@domain.com' || normalized === 'name@email.com') {
    return true;
  }
  return false;
}

/**
 * Extracts ONLY explicitly published email addresses from plain text or HTML.
 * Never guesses or synthesizes email addresses.
 */
export function extractPublicEmailsFromContent(params: {
  content: string;
  sourceUrl: string;
  sourceType: EmailSourceType;
  isHtml?: boolean;
}): ExtractedEmailHit[] {
  const { content, sourceUrl, sourceType, isHtml = false } = params;
  if (!content || content.trim().length === 0) return [];

  const nowIso = new Date().toISOString();
  const seen = new Map<string, ExtractedEmailHit>();

  // 1. Explicit mailto: links in HTML
  if (isHtml) {
    let mailtoMatch: RegExpExecArray | null;
    MAILTO_REGEX.lastIndex = 0;
    while ((mailtoMatch = MAILTO_REGEX.exec(content)) !== null) {
      let candidate = mailtoMatch[1] ?? '';
      try {
        candidate = decodeURIComponent(candidate);
      } catch {
        // keep raw if malformed percent-encoding
      }
      candidate = decodeHtmlEntities(candidate).trim().replace(/[.,;:]+$/, '');
      if (!candidate.includes('@')) continue;
      if (isLikelyPlaceholderOrAssetEmail(candidate)) continue;
      const normalized = candidate.toLowerCase();
      if (!seen.has(normalized)) {
        seen.set(normalized, {
          email: candidate,
          email_normalized: normalized,
          source_url: sourceUrl,
          source_type: sourceType,
          context_snippet: 'Explicit mailto: business link',
          is_mailto: true,
          discovery_timestamp: nowIso,
        });
      }
    }
  }

  // 2. Visible text emails
  const plainText = isHtml ? stripHtmlToText(content) : decodeHtmlEntities(content);
  let match: RegExpExecArray | null;
  EMAIL_REGEX.lastIndex = 0;
  while ((match = EMAIL_REGEX.exec(plainText)) !== null) {
    const raw = (match[1] ?? '').trim().replace(/[.,;:]+$/, '');
    if (!raw || isLikelyPlaceholderOrAssetEmail(raw)) continue;
    const normalized = raw.toLowerCase();
    if (seen.has(normalized)) continue;

    const start = Math.max(0, match.index - 45);
    const end = Math.min(plainText.length, match.index + raw.length + 45);
    const snippet = plainText.slice(start, end).replace(/\s+/g, ' ').trim();

    seen.set(normalized, {
      email: raw,
      email_normalized: normalized,
      source_url: sourceUrl,
      source_type: sourceType,
      context_snippet: snippet.slice(0, 140),
      is_mailto: false,
      discovery_timestamp: nowIso,
    });
  }

  // 3. Explicit unambiguous bracket/paren obfuscated emails (e.g. "business [at] studio [dot] com")
  let obfMatch: RegExpExecArray | null;
  OBFUSCATED_EMAIL_REGEX.lastIndex = 0;
  while ((obfMatch = OBFUSCATED_EMAIL_REGEX.exec(plainText)) !== null) {
    const fullMatch = obfMatch[0] ?? '';
    // Require explicit bracket or parenthesized marker so ordinary English phrases ("look at website.com") are never mistaken for emails
    if (!/(\[at\]|\(at\)|\[dot\]|\(dot\))/i.test(fullMatch)) continue;

    const local = (obfMatch[1] ?? '').trim();
    const rawDomain = (obfMatch[2] ?? '')
      .replace(/\s*(?:\[dot\]|\(dot\))\s*/gi, '.')
      .replace(/\s*\.\s*/g, '.')
      .trim()
      .replace(/[.,;:]+$/, '');
    const reconstructed = `${local}@${rawDomain}`;
    if (!/^[a-zA-Z0-9._%+-]{1,64}@[a-zA-Z0-9.-]{1,253}\.[a-zA-Z]{2,12}$/.test(reconstructed)) {
      continue;
    }
    if (isLikelyPlaceholderOrAssetEmail(reconstructed)) continue;

    const normalized = reconstructed.toLowerCase();
    if (seen.has(normalized)) continue;

    const start = Math.max(0, obfMatch.index - 35);
    const end = Math.min(plainText.length, obfMatch.index + fullMatch.length + 35);
    const snippet = plainText.slice(start, end).replace(/\s+/g, ' ').trim();

    seen.set(normalized, {
      email: reconstructed,
      email_normalized: normalized,
      source_url: sourceUrl,
      source_type: sourceType,
      context_snippet: `De-obfuscated public contact: ${snippet}`.slice(0, 140),
      is_mailto: false,
      discovery_timestamp: nowIso,
    });
  }

  return Array.from(seen.values());
}

function getNormalizedRootHost(hostname: string): string {
  return hostname.toLowerCase().replace(/^www\./, '');
}

/**
 * Extracts official non-social website URLs from channel descriptions or public bios.
 */
export function extractCandidateWebsiteUrls(text: string): string[] {
  if (!text) return [];
  const matches = text.match(URL_REGEX) ?? [];
  const results: string[] = [];
  const seenHosts = new Set<string>();

  for (const raw of matches) {
    const cleaned = raw.replace(/[),.;!?]+$/, '');
    try {
      const parsed = new URL(cleaned);
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') continue;
      const host = getNormalizedRootHost(parsed.hostname);
      if (!host || !host.includes('.')) continue;
      if (SOCIAL_HOST_BLOCKLIST.has(host)) continue;
      // Skip obvious social subdomains
      if (
        host.endsWith('.youtube.com') ||
        host.endsWith('.instagram.com') ||
        host.endsWith('.facebook.com') ||
        host.endsWith('.twitter.com') ||
        host.endsWith('.tiktok.com') ||
        host.endsWith('.amazon.com') ||
        host.endsWith('.google.com')
      ) {
        continue;
      }
      if (seenHosts.has(host)) continue;
      seenHosts.add(host);
      results.push(`${parsed.protocol}//${parsed.host}${parsed.pathname === '/' ? '' : parsed.pathname}`);
    } catch {
      continue;
    }
  }

  return results.slice(0, 5);
}

/**
 * Finds same-origin Contact, About, Business, Work With Us, Inquiries, and Media links in HTML.
 */
export function extractContactCandidateLinks(html: string, baseUrl: string, maxLinks = 4): string[] {
  if (!html || !baseUrl) return [];
  let base: URL;
  try {
    base = new URL(baseUrl);
  } catch {
    return [];
  }

  const baseRootHost = getNormalizedRootHost(base.hostname);
  const anchorRegex = /<a\b[^>]*href\s*=\s*["']([^"'#]+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  const scored: Array<{ url: string; score: number }> = [];
  const seen = new Set<string>([base.origin + base.pathname.replace(/\/+$/, '')]);

  let match: RegExpExecArray | null;
  while ((match = anchorRegex.exec(html)) !== null) {
    const href = (match[1] ?? '').trim();
    const anchorText = stripHtmlToText(match[2] ?? '').toLowerCase();
    if (!href || href.startsWith('mailto:') || href.startsWith('tel:') || href.startsWith('javascript:')) {
      continue;
    }

    let resolved: URL;
    try {
      resolved = new URL(href, base);
    } catch {
      continue;
    }

    if (resolved.protocol !== 'https:' && resolved.protocol !== 'http:') continue;
    if (getNormalizedRootHost(resolved.hostname) !== baseRootHost) continue;

    const normalizedKey = resolved.origin + resolved.pathname.replace(/\/+$/, '');
    if (seen.has(normalizedKey)) continue;

    const lowerPath = resolved.pathname.toLowerCase();
    if (/\.(png|jpg|jpeg|gif|svg|webp|pdf|zip|mp4|css|js)$/i.test(lowerPath)) continue;

    let score = 0;
    for (const kw of CONTACT_PAGE_KEYWORDS) {
      if (lowerPath.includes(kw)) score += 3;
      if (anchorText.includes(kw)) score += 2;
    }
    if (lowerPath.includes('contact') || lowerPath.includes('business') || lowerPath.includes('work-with')) {
      score += 3;
    }

    if (score > 0) {
      seen.add(normalizedKey);
      scored.push({ url: `${resolved.origin}${resolved.pathname}`, score });
    }
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, maxLinks).map((item) => item.url);
}

/**
 * Extracts a concise, factual public business summary from an official creator website HTML document.
 */
export function extractPublicBusinessSummary(html: string): string {
  if (!html) return '';
  const titleMatch = html.match(/<title[^>]*>([\s\S]{1,200}?)<\/title>/i);
  const title = titleMatch ? decodeHtmlEntities(titleMatch[1]).replace(/\s+/g, ' ').trim() : '';

  const metaDescMatch =
    html.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']{1,400})["']/i) ??
    html.match(/<meta[^>]+content=["']([^"']{1,400})["'][^>]+name=["']description["']/i) ??
    html.match(/<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']{1,400})["']/i);
  const metaDesc = metaDescMatch
    ? decodeHtmlEntities(metaDescMatch[1]).replace(/\s+/g, ' ').trim()
    : '';

  const headings: string[] = [];
  const headingRegex = /<h[12][^>]*>([\s\S]{3,160}?)<\/h[12]>/gi;
  let hMatch: RegExpExecArray | null;
  while ((hMatch = headingRegex.exec(html)) !== null && headings.length < 3) {
    const cleaned = stripHtmlToText(hMatch[1]);
    if (cleaned.length >= 4 && cleaned.length <= 120 && !headings.includes(cleaned)) {
      headings.push(cleaned);
    }
  }

  const parts: string[] = [];
  if (title) parts.push(`Title: ${title}`);
  if (metaDesc) parts.push(`Description: ${metaDesc}`);
  if (headings.length > 0) parts.push(`Key sections: ${headings.join(' | ')}`);

  if (parts.length === 0) {
    const fallbackText = stripHtmlToText(html).slice(0, 320);
    if (fallbackText) parts.push(fallbackText);
  }

  return parts.join(' — ').slice(0, 900);
}
