import { logger } from '../config/logger.ts';
import type { ProviderIntegrationStatus } from '../../shared/types.ts';

export interface PublicPageResearchResult {
  url: string;
  fetched: boolean;
  title: string | null;
  metaDescription: string | null;
  statedLocationSnippet: string | null;
  error?: string;
}

const PRIVATE_HOST_PATTERNS = [
  /^localhost$/i,
  /\.local$/i,
  /\.internal$/i,
  /^127\./,
  /^10\./,
  /^192\.168\./,
  /^169\.254\./,
  /^0\./,
  /^172\.(1[6-9]|2[0-9]|3[0-1])\./,
  /^\[?::1\]?$/,
  /^\[?fe80:/i,
  /^\[?fc00:/i,
  /^\[?fd00:/i,
];

/**
 * Validates that a URL is a public HTTP/HTTPS address and not loopback, private, or link-local.
 */
export function isSafePublicUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return false;
    }
    const hostname = parsed.hostname.toLowerCase();
    if (!hostname || !hostname.includes('.')) {
      return false;
    }
    for (const pattern of PRIVATE_HOST_PATTERNS) {
      if (pattern.test(hostname)) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Method B — Compliant Public Page Research.
 * Fetches publicly accessible creator website pages with strict SSRF protection,
 * honest user-agent, no login/CAPTCHA bypass, and no stealth mechanisms.
 * Playwright Chromium is reported honestly as unavailable in this Node-only runtime.
 */
export class PublicPageResearchService {
  private readonly fetchFn: typeof fetch;
  private readonly timeoutMs: number;
  public readonly playwrightAvailable = false;

  constructor(fetchFn: typeof fetch = fetch, timeoutMs = 8000) {
    this.fetchFn = fetchFn;
    this.timeoutMs = timeoutMs;
  }

  public getStatus(enabled: boolean): ProviderIntegrationStatus {
    return {
      id: 'public_page_research',
      name: 'Method B — Public Page Research',
      status: enabled ? 'available' : 'disabled',
      summary: enabled
        ? 'Enabled via compliant public HTTP metadata reader (Playwright Chromium binary is not installed in this container; no auth/CAPTCHA bypass).'
        : 'Disabled in Settings. Enable to read public metadata from creator websites listed in channel descriptions.',
      setup_instructions:
        'Toggle "Public page research" in Settings. For full headless Chromium rendering in self-hosted environments, install Playwright Chromium alongside the Node/Python worker.',
    };
  }

  public async inspectPublicWebsite(rawUrl: string): Promise<PublicPageResearchResult> {
    if (!isSafePublicUrl(rawUrl)) {
      return {
        url: rawUrl,
        fetched: false,
        title: null,
        metaDescription: null,
        statedLocationSnippet: null,
        error: 'Blocked non-public or unsupported URL.',
      };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const response = await this.fetchFn(rawUrl, {
        method: 'GET',
        redirect: 'follow',
        headers: {
          'User-Agent': 'DEVZK-Outreach-PublicResearch/1.0 (+public-metadata-only)',
          Accept: 'text/html,application/xhtml+xml',
        },
        signal: controller.signal,
      });
      clearTimeout(timer);

      if (!response.ok) {
        return {
          url: rawUrl,
          fetched: false,
          title: null,
          metaDescription: null,
          statedLocationSnippet: null,
          error: `Public page returned HTTP ${response.status}`,
        };
      }

      const contentType = response.headers.get('content-type') ?? '';
      if (!contentType.includes('text/html')) {
        return {
          url: rawUrl,
          fetched: false,
          title: null,
          metaDescription: null,
          statedLocationSnippet: null,
          error: 'URL did not return HTML content.',
        };
      }

      const html = (await response.text()).slice(0, 512 * 1024);
      const titleMatch = html.match(/<title[^>]*>([^<]{1,200})<\/title>/i);
      const descMatch = html.match(
        /<meta[^>]+name=["']description["'][^>]+content=["']([^"']{1,400})["']/i
      );
      const locMatch = html.match(
        /\b(?:based in|located in|headquartered in)\s+([A-Z][A-Za-z\s.-]{2,40}(?:,\s*[A-Z][A-Za-z\s.-]{2,30})?)/i
      );

      return {
        url: rawUrl,
        fetched: true,
        title: titleMatch ? titleMatch[1].trim() : null,
        metaDescription: descMatch ? descMatch[1].trim() : null,
        statedLocationSnippet: locMatch ? locMatch[1].trim() : null,
      };
    } catch (err) {
      clearTimeout(timer);
      const msg = err instanceof Error ? err.message : 'Failed to fetch public page';
      logger.debug('Public page research skipped due to fetch error', { url: rawUrl, error: msg });
      return {
        url: rawUrl,
        fetched: false,
        title: null,
        metaDescription: null,
        statedLocationSnippet: null,
        error: msg,
      };
    }
  }
}
