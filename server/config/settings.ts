/**
 * Server-side YouTube API credential helper.
 * Primary source is process.env.YOUTUBE_API_KEY; optional session-memory override
 * allows configuring/testing a key from the Settings wizard without writing plaintext
 * secrets to local files or exposing keys to the browser.
 */

let sessionYoutubeApiKey: string | null = null;

function stripWrappingQuotes(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

export function getEnvYoutubeApiKey(): string | null {
  const envKey = process.env.YOUTUBE_API_KEY;
  if (envKey && envKey.trim().length > 0) {
    const cleaned = stripWrappingQuotes(envKey);
    if (cleaned.length > 0 && cleaned !== 'MY_YOUTUBE_API_KEY') {
      return cleaned;
    }
  }
  return null;
}

export function getYoutubeApiKey(): string | null {
  if (sessionYoutubeApiKey && sessionYoutubeApiKey.trim().length > 0) {
    return stripWrappingQuotes(sessionYoutubeApiKey);
  }
  return getEnvYoutubeApiKey();
}

export function getYoutubeApiKeySource(): 'environment' | 'session_memory' | 'none' {
  if (sessionYoutubeApiKey && sessionYoutubeApiKey.trim().length > 0) {
    return 'session_memory';
  }
  if (getEnvYoutubeApiKey()) {
    return 'environment';
  }
  return 'none';
}

export function getMaskedYoutubeApiKey(): string | null {
  const key = getYoutubeApiKey();
  if (!key) return null;
  if (key.length <= 6) return '••••••';
  return `••••••••••••${key.slice(-4)}`;
}

export function getYoutubeKeyDiagnostics(keyOverride?: string | null, sourceOverride?: 'environment' | 'session_memory' | 'none'): {
  configured: boolean;
  source: 'environment' | 'session_memory' | 'none';
  env_configured: boolean;
  session_override_active: boolean;
  looks_like_google_api_key: boolean;
  has_internal_whitespace: boolean;
} {
  const envKey = getEnvYoutubeApiKey();
  const sessionOverrideActive = Boolean(sessionYoutubeApiKey && sessionYoutubeApiKey.trim().length > 0);
  const key = keyOverride !== undefined ? keyOverride : getYoutubeApiKey();
  const source = sourceOverride ?? getYoutubeApiKeySource();
  return {
    configured: Boolean(key),
    source,
    env_configured: Boolean(envKey),
    session_override_active: sessionOverrideActive,
    looks_like_google_api_key: Boolean(key && /^AIza[0-9A-Za-z_-]{20,}$/.test(key)),
    has_internal_whitespace: Boolean(key && /\s/.test(key)),
  };
}

export function setSessionYoutubeApiKey(key: string | null): void {
  const cleaned = key ? stripWrappingQuotes(key) : '';
  sessionYoutubeApiKey = cleaned.length > 0 ? cleaned : null;
}
