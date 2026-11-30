import { isSafePublicUrl } from '../integrations/publicPageResearch.ts';

/**
 * Normalizes a YouTube channel URL to canonical format:
 * https://www.youtube.com/channel/<channelId>
 */
export function normalizeChannelUrl(youtubeChannelId: string): string {
  const cleaned = youtubeChannelId.trim();
  return `https://www.youtube.com/channel/${encodeURIComponent(cleaned)}`;
}

/**
 * Extracts a canonical UC... channel ID from raw IDs or full YouTube channel URLs.
 */
export function extractYoutubeChannelId(input: string): string | null {
  const trimmed = input.trim();
  if (/^UC[0-9A-Za-z_-]{20,}$/.test(trimmed)) {
    return trimmed;
  }
  const match = trimmed.match(/youtube\.com\/channel\/(UC[0-9A-Za-z_-]{20,})/i);
  return match ? match[1] : null;
}

/**
 * Parses ISO-8601 YouTube video durations (e.g., PT1H12M30S, PT18M4S, PT45S) into seconds.
 */
export function parseIso8601DurationToSeconds(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const match = iso.match(/^P(?:(\d+)D)?T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/i);
  if (!match) return null;
  const days = Number.parseInt(match[1] ?? '0', 10);
  const hours = Number.parseInt(match[2] ?? '0', 10);
  const minutes = Number.parseInt(match[3] ?? '0', 10);
  const seconds = Number.parseInt(match[4] ?? '0', 10);
  return days * 86400 + hours * 3600 + minutes * 60 + seconds;
}

/**
 * Extracts the first non-social public website URL from a YouTube channel description.
 */
export function extractPublicWebsiteFromDescription(description: string): string | null {
  if (!description) return null;
  const matches = description.match(/https?:\/\/[^\s)<>"]+/gi) ?? [];
  const excludedDomains = [
    'youtube.com',
    'youtu.be',
    'instagram.com',
    'twitter.com',
    'x.com',
    'tiktok.com',
    'facebook.com',
    'linkedin.com',
    'discord.gg',
    'discord.com',
    'patreon.com',
    'spotify.com',
    'podcasts.apple.com',
  ];

  for (const raw of matches) {
    const cleaned = raw.replace(/[.,;!?]+$/, '');
    if (!isSafePublicUrl(cleaned)) continue;
    try {
      const host = new URL(cleaned).hostname.toLowerCase();
      if (excludedDomains.some((d) => host === d || host.endsWith(`.${d}`))) {
        continue;
      }
      return cleaned;
    } catch {
      continue;
    }
  }
  return null;
}

/**
 * Evaluates whether a channel passes campaign subscriber filters.
 */
export function matchesSubscriberFilter(params: {
  subscriberCount: number | null;
  hiddenSubscriberCount: boolean;
  minimumSubscribers: number;
  maximumSubscribers: number | null;
  includeHiddenSubscribers: boolean;
}): { matches: boolean; reason: string } {
  const {
    subscriberCount,
    hiddenSubscriberCount,
    minimumSubscribers,
    maximumSubscribers,
    includeHiddenSubscribers,
  } = params;

  if (hiddenSubscriberCount || subscriberCount === null) {
    return includeHiddenSubscribers
      ? { matches: true, reason: 'Hidden subscriber count explicitly included by campaign filter.' }
      : { matches: false, reason: 'Excluded because channel hides public subscriber count.' };
  }

  if (subscriberCount < minimumSubscribers) {
    return {
      matches: false,
      reason: `Subscriber count (${subscriberCount.toLocaleString()}) is below minimum (${minimumSubscribers.toLocaleString()}).`,
    };
  }

  if (maximumSubscribers !== null && subscriberCount > maximumSubscribers) {
    return {
      matches: false,
      reason: `Subscriber count (${subscriberCount.toLocaleString()}) exceeds maximum (${maximumSubscribers.toLocaleString()}).`,
    };
  }

  return {
    matches: true,
    reason: `Subscriber count (${subscriberCount.toLocaleString()}) is within target range.`,
  };
}
