import type { ProviderIntegrationStatus } from '../../shared/types.ts';
import { logger } from '../config/logger.ts';

export interface WebSearchResult {
  title: string;
  url: string;
  snippet: string;
}

export interface WebSearchProvider {
  readonly id: 'web_search_provider';
  readonly providerName: string;
  isConfigured(): boolean;
  getStatus(): ProviderIntegrationStatus;
  searchPublicPages(query: string, limit?: number): Promise<WebSearchResult[]>;
}

interface SearchProviderHttpOptions {
  fetchFn?: typeof fetch;
  sleepFn?: (ms: number) => Promise<void>;
  timeoutMs?: number;
  maxRetries?: number;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function computeBackoffMs(attempt: number, retryAfterHeader: string | null): number {
  let retryAfterMs = 0;
  if (retryAfterHeader) {
    const secs = Number(retryAfterHeader.trim());
    if (Number.isFinite(secs) && secs >= 0) {
      retryAfterMs = Math.min(30_000, Math.round(secs * 1000));
    }
  }
  const base = Math.min(10_000, 600 * Math.pow(2, attempt - 1));
  const jitter = Math.round(base * (0.75 + Math.random() * 0.5));
  return Math.max(jitter, retryAfterMs);
}

/**
 * Method C — Google Programmable Search Engine (Custom Search JSON API) adapter.
 * Activated only when GOOGLE_CSE_API_KEY and GOOGLE_CSE_CX are set in server env.
 */
export class GoogleCseWebSearchProvider implements WebSearchProvider {
  public readonly id = 'web_search_provider' as const;
  public readonly providerName = 'Google Programmable Search Engine';
  private readonly apiKey: string;
  private readonly cx: string;
  private readonly fetchFn: typeof fetch;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;

  constructor(
    config: { apiKey: string; cx: string } & SearchProviderHttpOptions
  ) {
    this.apiKey = config.apiKey.trim();
    this.cx = config.cx.trim();
    this.fetchFn = config.fetchFn ?? fetch;
    this.sleepFn = config.sleepFn ?? defaultSleep;
    this.timeoutMs = config.timeoutMs ?? 8000;
    this.maxRetries = config.maxRetries ?? 2;
  }

  public isConfigured(): boolean {
    return Boolean(this.apiKey && this.cx);
  }

  public getStatus(): ProviderIntegrationStatus {
    return {
      id: 'web_search_provider',
      name: 'Method C — Google Programmable Search Engine',
      status: this.isConfigured() ? 'configured' : 'not_configured',
      summary: this.isConfigured()
        ? 'Google Programmable Search Engine (CSE) is configured on the backend server for compliant public business contact page discovery.'
        : 'Google CSE credentials are incomplete.',
      setup_instructions:
        'Configured via server-side GOOGLE_CSE_API_KEY and GOOGLE_CSE_CX environment secrets.',
    };
  }

  public async searchPublicPages(query: string, limit = 6): Promise<WebSearchResult[]> {
    if (!this.isConfigured()) {
      throw new Error('Google Programmable Search Engine is not configured.');
    }
    const num = Math.max(1, Math.min(10, limit));
    const url = new URL('https://www.googleapis.com/customsearch/v1');
    url.searchParams.set('key', this.apiKey);
    url.searchParams.set('cx', this.cx);
    url.searchParams.set('q', query);
    url.searchParams.set('num', String(num));

    let attempt = 0;
    while (true) {
      attempt += 1;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      try {
        const res = await this.fetchFn(url.toString(), {
          method: 'GET',
          headers: { Accept: 'application/json' },
          signal: controller.signal,
        });
        clearTimeout(timer);

        if ((res.status === 429 || res.status >= 500) && attempt <= this.maxRetries) {
          const delayMs = computeBackoffMs(attempt, res.headers.get('retry-after'));
          await this.sleepFn(delayMs);
          continue;
        }

        if (!res.ok) {
          throw new Error(`Google CSE returned HTTP ${res.status}`);
        }

        const data = (await res.json()) as {
          items?: Array<{ title?: string; link?: string; snippet?: string }>;
        };
        return (data.items ?? [])
          .filter((item): item is { title?: string; link: string; snippet?: string } => Boolean(item.link))
          .slice(0, num)
          .map((item) => ({
            title: String(item.title ?? '').slice(0, 180),
            url: item.link,
            snippet: String(item.snippet ?? '').slice(0, 360),
          }));
      } catch (err) {
        clearTimeout(timer);
        if (attempt <= this.maxRetries) {
          await this.sleepFn(computeBackoffMs(attempt, null));
          continue;
        }
        logger.debug('Google CSE public search failed', {
          error: err instanceof Error ? err.message : String(err),
        });
        throw err;
      }
    }
  }
}

/**
 * Method C — Brave Search API adapter.
 * Activated only when BRAVE_SEARCH_API_KEY is set in server env.
 */
export class BraveWebSearchProvider implements WebSearchProvider {
  public readonly id = 'web_search_provider' as const;
  public readonly providerName = 'Brave Search API';
  private readonly apiKey: string;
  private readonly fetchFn: typeof fetch;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;

  constructor(config: { apiKey: string } & SearchProviderHttpOptions) {
    this.apiKey = config.apiKey.trim();
    this.fetchFn = config.fetchFn ?? fetch;
    this.sleepFn = config.sleepFn ?? defaultSleep;
    this.timeoutMs = config.timeoutMs ?? 8000;
    this.maxRetries = config.maxRetries ?? 2;
  }

  public isConfigured(): boolean {
    return Boolean(this.apiKey);
  }

  public getStatus(): ProviderIntegrationStatus {
    return {
      id: 'web_search_provider',
      name: 'Method C — Brave Search API',
      status: this.isConfigured() ? 'configured' : 'not_configured',
      summary: this.isConfigured()
        ? 'Brave Search API is configured on the backend server for compliant public business contact page discovery.'
        : 'BRAVE_SEARCH_API_KEY is not configured.',
      setup_instructions:
        'Configured via server-side BRAVE_SEARCH_API_KEY environment secret.',
    };
  }

  public async searchPublicPages(query: string, limit = 6): Promise<WebSearchResult[]> {
    if (!this.isConfigured()) {
      throw new Error('Brave Search API is not configured.');
    }
    const count = Math.max(1, Math.min(10, limit));
    const url = new URL('https://api.search.brave.com/res/v1/web/search');
    url.searchParams.set('q', query);
    url.searchParams.set('count', String(count));

    let attempt = 0;
    while (true) {
      attempt += 1;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      try {
        const res = await this.fetchFn(url.toString(), {
          method: 'GET',
          headers: {
            Accept: 'application/json',
            'X-Subscription-Token': this.apiKey,
          },
          signal: controller.signal,
        });
        clearTimeout(timer);

        if ((res.status === 429 || res.status >= 500) && attempt <= this.maxRetries) {
          const delayMs = computeBackoffMs(attempt, res.headers.get('retry-after'));
          await this.sleepFn(delayMs);
          continue;
        }

        if (!res.ok) {
          throw new Error(`Brave Search API returned HTTP ${res.status}`);
        }

        const data = (await res.json()) as {
          web?: { results?: Array<{ title?: string; url?: string; description?: string }> };
        };
        return (data.web?.results ?? [])
          .filter((item): item is { title?: string; url: string; description?: string } => Boolean(item.url))
          .slice(0, count)
          .map((item) => ({
            title: String(item.title ?? '').slice(0, 180),
            url: item.url,
            snippet: String(item.description ?? '').slice(0, 360),
          }));
      } catch (err) {
        clearTimeout(timer);
        if (attempt <= this.maxRetries) {
          await this.sleepFn(computeBackoffMs(attempt, null));
          continue;
        }
        logger.debug('Brave Search API query failed', {
          error: err instanceof Error ? err.message : String(err),
        });
        throw err;
      }
    }
  }
}

/**
 * Method C — Public Web Search Provider Fallback.
 * Does not pretend a third-party search API is configured when no search API credentials exist.
 */
export class UnconfiguredWebSearchProvider implements WebSearchProvider {
  public readonly id = 'web_search_provider' as const;
  public readonly providerName = 'Not Configured';

  public isConfigured(): boolean {
    return false;
  }

  public getStatus(): ProviderIntegrationStatus {
    return {
      id: 'web_search_provider',
      name: 'Method C — Public Web Search Provider',
      status: 'not_configured',
      summary:
        'No third-party web search API key (Google Programmable Search Engine or Brave Search API) is configured. Public email research still runs using YouTube descriptions, official websites, and the free public web reader.',
      setup_instructions:
        'Optionally add GOOGLE_CSE_API_KEY + GOOGLE_CSE_CX (Google Programmable Search Engine) or BRAVE_SEARCH_API_KEY (Brave Search API) in server environment secrets to upgrade Method C public web discovery.',
    };
  }

  public async searchPublicPages(): Promise<WebSearchResult[]> {
    throw new Error(
      'Public web search provider is not configured. Configure GOOGLE_CSE_API_KEY + GOOGLE_CSE_CX or BRAVE_SEARCH_API_KEY.'
    );
  }
}

export function createConfiguredWebSearchProvider(
  options: SearchProviderHttpOptions = {}
): WebSearchProvider {
  const googleKey = process.env.GOOGLE_CSE_API_KEY?.trim();
  const googleCx = process.env.GOOGLE_CSE_CX?.trim();
  if (googleKey && googleCx) {
    return new GoogleCseWebSearchProvider({ apiKey: googleKey, cx: googleCx, ...options });
  }

  const braveKey = process.env.BRAVE_SEARCH_API_KEY?.trim();
  if (braveKey) {
    return new BraveWebSearchProvider({ apiKey: braveKey, ...options });
  }

  return new UnconfiguredWebSearchProvider();
}
