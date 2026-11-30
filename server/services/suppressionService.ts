import crypto from 'node:crypto';
import type { SuppressionReason } from '../../shared/types.ts';

import { logger } from '../config/logger.ts';

export const MIN_UNSUBSCRIBE_SECRET_LENGTH = 16;

export class MissingSecuritySecretError extends Error {
  public readonly secretName: string;

  constructor(secretName: string, message: string) {
    super(message);
    this.name = 'MissingSecuritySecretError';
    this.secretName = secretName;
  }
}

export interface ServerSuppressionRecord {
  ownerId?: string | null;
  email: string;
  email_normalized: string;
  reason: SuppressionReason;
  source: string;
  notes: string;
  campaign_id: string | null;
  channelDocId: string | null;
  created_at: string;
}

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export function hashEmailForDocId(email: string): string {
  return crypto
    .createHash('sha256')
    .update(normalizeEmail(email))
    .digest('hex')
    .slice(0, 24);
}

function cleanSecretValue(raw: string | undefined): string {
  const trimmed = (raw ?? '').trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

export function isUnsubscribeSecretConfigured(): boolean {
  const secret = cleanSecretValue(process.env.UNSUBSCRIBE_SIGNING_SECRET);
  if (!secret || secret.length < MIN_UNSUBSCRIBE_SECRET_LENGTH) return false;
  if (/^(change_me|your_|my_|placeholder|devzk-local)/i.test(secret)) return false;
  return true;
}

function requireUnsubscribeSecret(): string {
  const secret = cleanSecretValue(process.env.UNSUBSCRIBE_SIGNING_SECRET);
  if (!secret || secret.length < MIN_UNSUBSCRIBE_SECRET_LENGTH) {
    throw new MissingSecuritySecretError(
      'UNSUBSCRIBE_SIGNING_SECRET',
      `UNSUBSCRIBE_SIGNING_SECRET must be configured in server environment secrets (minimum ${MIN_UNSUBSCRIBE_SECRET_LENGTH} random characters) to sign or verify unsubscribe links.`
    );
  }
  if (/^(change_me|your_|my_|placeholder|devzk-local)/i.test(secret)) {
    throw new MissingSecuritySecretError(
      'UNSUBSCRIBE_SIGNING_SECRET',
      'UNSUBSCRIBE_SIGNING_SECRET appears to be a placeholder value. Configure a strong random secret in server environment secrets.'
    );
  }
  return secret;
}

export function createSignedUnsubscribeToken(params: {
  email: string;
  campaignId?: string | null;
  channelDocId?: string | null;
}): string {
  const secret = requireUnsubscribeSecret();
  const payload = JSON.stringify({
    e: normalizeEmail(params.email),
    c: params.campaignId ?? null,
    l: params.channelDocId ?? null,
  });
  const encoded = Buffer.from(payload, 'utf8').toString('base64url');
  const sig = crypto
    .createHmac('sha256', secret)
    .update(encoded)
    .digest('base64url')
    .slice(0, 32);
  return `${encoded}.${sig}`;
}

export function verifySignedUnsubscribeToken(token: string): {
  valid: boolean;
  reason?: 'missing_secret' | 'invalid_token';
  email?: string;
  campaignId?: string | null;
  channelDocId?: string | null;
} {
  let secret: string;
  try {
    secret = requireUnsubscribeSecret();
  } catch {
    logger.error('Cannot verify unsubscribe token because UNSUBSCRIBE_SIGNING_SECRET is missing or weak');
    return { valid: false, reason: 'missing_secret' };
  }

  const parts = token.split('.');
  if (parts.length !== 2) return { valid: false, reason: 'invalid_token' };
  const [encoded, sig] = parts;
  const expected = crypto
    .createHmac('sha256', secret)
    .update(encoded)
    .digest('base64url')
    .slice(0, 32);

  if (sig.length !== expected.length) return { valid: false, reason: 'invalid_token' };
  const match = crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected));
  if (!match) return { valid: false, reason: 'invalid_token' };

  try {
    const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as {
      e?: string;
      c?: string | null;
      l?: string | null;
    };
    if (!parsed.e || !parsed.e.includes('@')) return { valid: false, reason: 'invalid_token' };
    return {
      valid: true,
      email: normalizeEmail(parsed.e),
      campaignId: parsed.c ?? null,
      channelDocId: parsed.l ?? null,
    };
  } catch {
    return { valid: false, reason: 'invalid_token' };
  }
}

export function buildUnsubscribeUrl(params: {
  email: string;
  campaignId?: string | null;
  channelDocId?: string | null;
}): string | null {
  const appUrl = (process.env.APP_URL ?? '').trim().replace(/\/+$/, '');
  if (!appUrl || appUrl === 'MY_APP_URL') return null;
  if (!isUnsubscribeSecretConfigured()) {
    logger.warn(
      'Skipping signed unsubscribe URL generation because UNSUBSCRIBE_SIGNING_SECRET is not configured; falling back to reply-based opt-out footer.'
    );
    return null;
  }
  const token = createSignedUnsubscribeToken(params);
  return `${appUrl}/api/unsubscribe/${token}`;
}

export function appendCompliantOptOutFooter(body: string, unsubscribeUrl: string | null): string {
  const trimmed = body.trim();
  if (/unsubscribe|opt out|not interested|stop contacting/i.test(trimmed)) {
    return trimmed;
  }
  if (unsubscribeUrl) {
    return `${trimmed}\n\n---\nIf you prefer not to hear from Devzk again, reply "unsubscribe" or use this link: ${unsubscribeUrl}`;
  }
  return `${trimmed}\n\n---\nIf you prefer not to hear from Devzk again, simply reply "unsubscribe" and I will immediately remove you from future outreach.`;
}

export function checkSuppressionMatch(
  email: string,
  suppressedSet: Set<string>
): { suppressed: boolean; normalized: string } {
  const normalized = normalizeEmail(email);
  return {
    suppressed: suppressedSet.has(normalized),
    normalized,
  };
}
