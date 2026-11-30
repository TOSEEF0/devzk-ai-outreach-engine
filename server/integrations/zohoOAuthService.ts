import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { logger } from '../config/logger.ts';
import type { ZohoDataCenter, ZohoOAuthStatusResponse } from '../../shared/types.ts';

export interface ZohoDataCenterConfig {
  dc: ZohoDataCenter;
  label: string;
  accountsBase: string;
  mailApiBase: string;
  accountsHost: string;
  locationAliases: string[];
}

export const ZOHO_DATA_CENTERS: Record<ZohoDataCenter, ZohoDataCenterConfig> = {
  us: {
    dc: 'us',
    label: 'United States (.com)',
    accountsBase: 'https://accounts.zoho.com',
    mailApiBase: 'https://mail.zoho.com',
    accountsHost: 'accounts.zoho.com',
    locationAliases: ['us', 'com', 'zoho.com'],
  },
  eu: {
    dc: 'eu',
    label: 'Europe (.eu)',
    accountsBase: 'https://accounts.zoho.eu',
    mailApiBase: 'https://mail.zoho.eu',
    accountsHost: 'accounts.zoho.eu',
    locationAliases: ['eu', 'zoho.eu'],
  },
  in: {
    dc: 'in',
    label: 'India (.in)',
    accountsBase: 'https://accounts.zoho.in',
    mailApiBase: 'https://mail.zoho.in',
    accountsHost: 'accounts.zoho.in',
    locationAliases: ['in', 'zoho.in'],
  },
  au: {
    dc: 'au',
    label: 'Australia (.com.au)',
    accountsBase: 'https://accounts.zoho.com.au',
    mailApiBase: 'https://mail.zoho.com.au',
    accountsHost: 'accounts.zoho.com.au',
    locationAliases: ['au', 'com.au', 'zoho.com.au'],
  },
  jp: {
    dc: 'jp',
    label: 'Japan (.jp)',
    accountsBase: 'https://accounts.zoho.jp',
    mailApiBase: 'https://mail.zoho.jp',
    accountsHost: 'accounts.zoho.jp',
    locationAliases: ['jp', 'zoho.jp'],
  },
  ca: {
    dc: 'ca',
    label: 'Canada (.zohocloud.ca)',
    accountsBase: 'https://accounts.zohocloud.ca',
    mailApiBase: 'https://mail.zohocloud.ca',
    accountsHost: 'accounts.zohocloud.ca',
    locationAliases: ['ca', 'zohocloud.ca'],
  },
  sa: {
    dc: 'sa',
    label: 'Saudi Arabia (.sa)',
    accountsBase: 'https://accounts.zoho.sa',
    mailApiBase: 'https://mail.zoho.sa',
    accountsHost: 'accounts.zoho.sa',
    locationAliases: ['sa', 'zoho.sa'],
  },
  uk: {
    dc: 'uk',
    label: 'United Kingdom (.uk)',
    accountsBase: 'https://accounts.zoho.uk',
    mailApiBase: 'https://mail.zoho.uk',
    accountsHost: 'accounts.zoho.uk',
    locationAliases: ['uk', 'zoho.uk'],
  },
};

export const ZOHO_REQUIRED_SCOPES = [
  'ZohoMail.accounts.READ',
  'ZohoMail.messages.CREATE',
  'ZohoMail.messages.READ',
];

export const MIN_ZOHO_ENCRYPTION_KEY_LENGTH = 16;

interface StoredZohoTokenBundle {
  version: 1;
  ownerId?: string | null;
  dc: ZohoDataCenter;
  accessToken: string;
  refreshToken: string | null;
  tokenType: string;
  expiresAt: string;
  scopes: string[];
  accountId: string | null;
  accountEmail: string | null;
  accountDisplayName: string | null;
  connectedAt: string;
  lastVerifiedAt: string | null;
  lastError: string | null;
}

interface EncryptedDiskEnvelope {
  v: 1;
  alg: 'aes-256-gcm';
  iv: string;
  tag: string;
  ciphertext: string;
  updatedAt: string;
}

interface PendingOAuthState {
  ownerId?: string | null;
  dc: ZohoDataCenter;
  redirectUri: string;
  createdAtMs: number;
}

export interface ZohoOAuthEnv {
  ZOHO_CLIENT_ID?: string;
  ZOHO_CLIENT_SECRET?: string;
  ZOHO_DC?: string;
  ZOHO_TOKEN_ENCRYPTION_KEY?: string;
  APP_URL?: string;
  PORT?: string;
}

export interface ZohoOAuthServiceOptions {
  tokenFilePath?: string;
  fetchFn?: typeof fetch;
  envProvider?: () => ZohoOAuthEnv;
  nowMs?: () => number;
  stateTtlMs?: number;
}

export function isValidZohoDataCenter(value: string | undefined | null): value is ZohoDataCenter {
  if (!value) return false;
  return Object.prototype.hasOwnProperty.call(ZOHO_DATA_CENTERS, value.trim().toLowerCase());
}

/**
 * Safely resolves a Zoho data center from a Zoho callback's `location` parameter
 * or `accounts-server` URL strictly against our hardcoded Zoho Accounts allowlist.
 * Returns null if `accountsServer` is provided but does not match an official Zoho host (prevents SSRF).
 */
export function detectZohoDataCenter(params: {
  location?: string | null;
  accountsServer?: string | null;
  fallbackDc?: ZohoDataCenter;
}): { ok: true; dc: ZohoDataCenter; config: ZohoDataCenterConfig } | { ok: false; error: string } {
  const { location, accountsServer, fallbackDc = 'us' } = params;

  if (accountsServer && accountsServer.trim()) {
    let parsed: URL;
    try {
      parsed = new URL(accountsServer.trim());
    } catch {
      return {
        ok: false,
        error: 'Invalid Zoho accounts-server URL received in OAuth callback.',
      };
    }

    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port) {
      return {
        ok: false,
        error: 'Rejected non-HTTPS or malformed Zoho accounts-server URL.',
      };
    }

    const host = parsed.hostname.toLowerCase();
    const matched = Object.values(ZOHO_DATA_CENTERS).find((cfg) => cfg.accountsHost === host);
    if (!matched) {
      return {
        ok: false,
        error: `Rejected unrecognized Zoho accounts-server host: ${host}`,
      };
    }
    return { ok: true, dc: matched.dc, config: matched };
  }

  if (location && location.trim()) {
    const normalized = location.trim().toLowerCase();
    const matched = Object.values(ZOHO_DATA_CENTERS).find(
      (cfg) => cfg.dc === normalized || cfg.locationAliases.includes(normalized)
    );
    if (matched) {
      return { ok: true, dc: matched.dc, config: matched };
    }
  }

  const fallback = ZOHO_DATA_CENTERS[fallbackDc] ?? ZOHO_DATA_CENTERS.us;
  return { ok: true, dc: fallback.dc, config: fallback };
}

export class ZohoOAuthService {
  public readonly tokenFilePath: string;
  private readonly fetchFn: typeof fetch;
  private readonly envProvider: () => ZohoOAuthEnv;
  private readonly nowMs: () => number;
  private readonly stateTtlMs: number;
  private readonly pendingStates = new Map<string, PendingOAuthState>();
  private cachedBundle: StoredZohoTokenBundle | null = null;
  private bundleLoadedFromDisk = false;
  private inFlightRefresh: Promise<string> | null = null;

  constructor(options: ZohoOAuthServiceOptions = {}) {
    this.tokenFilePath =
      options.tokenFilePath ?? path.resolve(process.cwd(), 'data', 'zoho-oauth-tokens.json');
    this.fetchFn = options.fetchFn ?? fetch;
    this.envProvider = options.envProvider ?? (() => process.env as ZohoOAuthEnv);
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.stateTtlMs = options.stateTtlMs ?? 10 * 60 * 1000; // 10 minutes
  }

  private cleanEnvValue(raw: string | undefined): string {
    const trimmed = (raw ?? '').trim();
    if (
      (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'"))
    ) {
      return trimmed.slice(1, -1).trim();
    }
    return trimmed;
  }

  private getCredentials(): { clientId: string; clientSecret: string; configured: boolean } {
    const env = this.envProvider();
    const clientId = this.cleanEnvValue(env.ZOHO_CLIENT_ID);
    const clientSecret = this.cleanEnvValue(env.ZOHO_CLIENT_SECRET);
    return {
      clientId,
      clientSecret,
      configured: Boolean(clientId && clientSecret),
    };
  }

  public isEncryptionKeyConfigured(): boolean {
    const keyMaterial = this.cleanEnvValue(this.envProvider().ZOHO_TOKEN_ENCRYPTION_KEY);
    if (!keyMaterial || keyMaterial.length < MIN_ZOHO_ENCRYPTION_KEY_LENGTH) return false;
    if (/^(change_me|your_|my_|placeholder)/i.test(keyMaterial)) return false;
    return true;
  }

  public getDefaultDataCenter(): ZohoDataCenter {
    const envDc = this.cleanEnvValue(this.envProvider().ZOHO_DC).toLowerCase();
    if (isValidZohoDataCenter(envDc)) {
      return envDc;
    }
    return 'us';
  }

  /**
   * Computes the exact callback Redirect URI used by the backend.
   * Uses APP_URL when hosted, falling back to http://localhost:3000 for local laptop execution.
   */
  public getRedirectUri(): string {
    const env = this.envProvider();
    const rawAppUrl = this.cleanEnvValue(env.APP_URL);
    if (rawAppUrl && /^https?:\/\//i.test(rawAppUrl)) {
      const normalized = rawAppUrl.replace(/\/+$/, '');
      return `${normalized}/api/auth/callback`;
    }
    const localPort = Number.parseInt(env.PORT ?? '3000', 10) || 3000;
    return `http://localhost:${localPort}/api/auth/callback`;
  }

  private deriveEncryptionKey(): Buffer {
    const keyMaterial = this.cleanEnvValue(this.envProvider().ZOHO_TOKEN_ENCRYPTION_KEY);
    if (!keyMaterial || keyMaterial.length < MIN_ZOHO_ENCRYPTION_KEY_LENGTH) {
      throw new Error(
        `ZOHO_TOKEN_ENCRYPTION_KEY must be configured in server environment secrets (minimum ${MIN_ZOHO_ENCRYPTION_KEY_LENGTH} random characters) to encrypt and decrypt Zoho OAuth tokens safely.`
      );
    }
    if (/^(change_me|your_|my_|placeholder)/i.test(keyMaterial)) {
      throw new Error(
        'ZOHO_TOKEN_ENCRYPTION_KEY appears to be a placeholder value. Configure a strong random secret in server environment secrets.'
      );
    }
    return crypto
      .createHash('sha256')
      .update(`devzk-zoho-oauth-token-store-v1:${keyMaterial}`, 'utf8')
      .digest();
  }

  private ensureBundleLoaded(): StoredZohoTokenBundle | null {
    if (this.bundleLoadedFromDisk) {
      return this.cachedBundle;
    }
    this.bundleLoadedFromDisk = true;

    try {
      if (!fs.existsSync(this.tokenFilePath)) {
        this.cachedBundle = null;
        return null;
      }
      const raw = fs.readFileSync(this.tokenFilePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<EncryptedDiskEnvelope>;
      if (
        parsed.v !== 1 ||
        parsed.alg !== 'aes-256-gcm' ||
        typeof parsed.iv !== 'string' ||
        typeof parsed.tag !== 'string' ||
        typeof parsed.ciphertext !== 'string'
      ) {
        logger.warn('Ignoring malformed Zoho OAuth token file');
        this.cachedBundle = null;
        return null;
      }

      const key = this.deriveEncryptionKey();
      const decipher = crypto.createDecipheriv(
        'aes-256-gcm',
        key,
        Buffer.from(parsed.iv, 'base64')
      );
      decipher.setAuthTag(Buffer.from(parsed.tag, 'base64'));
      const decrypted = Buffer.concat([
        decipher.update(Buffer.from(parsed.ciphertext, 'base64')),
        decipher.final(),
      ]).toString('utf8');

      const bundle = JSON.parse(decrypted) as StoredZohoTokenBundle;
      if (bundle && bundle.version === 1 && typeof bundle.accessToken === 'string') {
        this.cachedBundle = bundle;
        return this.cachedBundle;
      }
      this.cachedBundle = null;
      return null;
    } catch (err) {
      logger.warn('Unable to decrypt Zoho OAuth token store (secret may have changed)', {
        error: err instanceof Error ? err.message : String(err),
      });
      this.cachedBundle = null;
      return null;
    }
  }

  private persistBundle(bundle: StoredZohoTokenBundle): void {
    this.cachedBundle = bundle;
    this.bundleLoadedFromDisk = true;

    const dir = path.dirname(this.tokenFilePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }

    const key = this.deriveEncryptionKey();
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const plaintext = Buffer.from(JSON.stringify(bundle), 'utf8');
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();

    const envelope: EncryptedDiskEnvelope = {
      v: 1,
      alg: 'aes-256-gcm',
      iv: iv.toString('base64'),
      tag: tag.toString('base64'),
      ciphertext: ciphertext.toString('base64'),
      updatedAt: new Date(this.nowMs()).toISOString(),
    };

    const tempPath = `${this.tokenFilePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tempPath, JSON.stringify(envelope, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tempPath, this.tokenFilePath);
    try {
      fs.chmodSync(this.tokenFilePath, 0o600);
    } catch {
      // Ignore chmod errors on filesystems that do not support POSIX permissions
    }
  }

  private pruneExpiredStates(): void {
    const now = this.nowMs();
    for (const [key, entry] of this.pendingStates.entries()) {
      if (now - entry.createdAtMs > this.stateTtlMs) {
        this.pendingStates.delete(key);
      }
    }
  }

  public getBundleOwnerId(): string | null {
    const bundle = this.ensureBundleLoaded();
    return bundle?.ownerId ?? null;
  }

  public getStatus(requestingOwnerId?: string): ZohoOAuthStatusResponse {
    const env = this.envProvider();
    const creds = this.getCredentials();
    const hasClientId = Boolean(creds.clientId);
    const hasClientSecret = Boolean(creds.clientSecret);
    const encryptionKeyConfigured = this.isEncryptionKeyConfigured();
    const envDc = this.cleanEnvValue(env.ZOHO_DC).toLowerCase();
    const hasExplicitDc = isValidZohoDataCenter(envDc);

    const missingRequiredSecrets: string[] = [];
    if (!hasClientId) missingRequiredSecrets.push('ZOHO_CLIENT_ID');
    if (!hasClientSecret) missingRequiredSecrets.push('ZOHO_CLIENT_SECRET');
    if (!encryptionKeyConfigured) missingRequiredSecrets.push('ZOHO_TOKEN_ENCRYPTION_KEY');

    const rawBundle = this.ensureBundleLoaded();
    // Prevent leaking another user's connected Zoho mailbox metadata
    const bundle =
      rawBundle && requestingOwnerId && rawBundle.ownerId && rawBundle.ownerId !== requestingOwnerId
        ? null
        : rawBundle;
    const dc: ZohoDataCenter = bundle?.dc ?? this.getDefaultDataCenter();
    const dcConfig = ZOHO_DATA_CENTERS[dc] ?? ZOHO_DATA_CENTERS.us;

    const connected = Boolean(
      creds.configured &&
        encryptionKeyConfigured &&
        bundle &&
        bundle.accessToken &&
        bundle.accountId &&
        bundle.accountEmail
    );

    return {
      credentials_configured: creds.configured,
      encryption_key_configured: encryptionKeyConfigured,
      secret_checks: {
        ZOHO_CLIENT_ID: hasClientId,
        ZOHO_CLIENT_SECRET: hasClientSecret,
        ZOHO_TOKEN_ENCRYPTION_KEY: encryptionKeyConfigured,
        ZOHO_DC_EXPLICIT: hasExplicitDc,
      },
      missing_required_secrets: missingRequiredSecrets,
      connected,
      dc,
      accounts_base: dcConfig.accountsBase,
      mail_api_base: dcConfig.mailApiBase,
      redirect_uri: this.getRedirectUri(),
      account_email: bundle?.accountEmail ?? null,
      account_id: bundle?.accountId ?? null,
      account_display_name: bundle?.accountDisplayName ?? null,
      has_refresh_token: Boolean(bundle?.refreshToken),
      token_expires_at: bundle?.expiresAt ?? null,
      connected_at: bundle?.connectedAt ?? null,
      last_verified_at: bundle?.lastVerifiedAt ?? null,
      last_error: bundle?.lastError ?? null,
      scopes: bundle?.scopes ?? [...ZOHO_REQUIRED_SCOPES],
    };
  }

  public getConnectedAccount(): {
    dc: ZohoDataCenter;
    mailApiBase: string;
    accountId: string;
    accountEmail: string;
    accountDisplayName: string | null;
  } | null {
    const creds = this.getCredentials();
    if (!creds.configured || !this.isEncryptionKeyConfigured()) {
      return null;
    }
    const bundle = this.ensureBundleLoaded();
    if (!bundle || !bundle.accountId || !bundle.accountEmail) {
      return null;
    }
    const dcConfig = ZOHO_DATA_CENTERS[bundle.dc] ?? ZOHO_DATA_CENTERS.us;
    return {
      dc: bundle.dc,
      mailApiBase: dcConfig.mailApiBase,
      accountId: bundle.accountId,
      accountEmail: bundle.accountEmail,
      accountDisplayName: bundle.accountDisplayName,
    };
  }

  /**
   * Builds the Zoho Accounts OAuth 2.0 authorization URL with a one-time CSRF state token.
   */
  public buildAuthorizationUrl(
    requestedDc?: string | null,
    ownerId?: string | null
  ): {
    url: string;
    redirect_uri: string;
    dc: ZohoDataCenter;
    state: string;
  } {
    const creds = this.getCredentials();
    if (!creds.configured) {
      throw new Error(
        'ZOHO_CLIENT_ID and ZOHO_CLIENT_SECRET must be configured in server environment secrets before connecting Zoho Mail.'
      );
    }
    if (!this.isEncryptionKeyConfigured()) {
      throw new Error(
        `ZOHO_TOKEN_ENCRYPTION_KEY must be configured in server environment secrets (minimum ${MIN_ZOHO_ENCRYPTION_KEY_LENGTH} random characters) before authorizing Zoho Mail.`
      );
    }

    this.pruneExpiredStates();

    const dc: ZohoDataCenter = isValidZohoDataCenter(requestedDc)
      ? requestedDc
      : this.getDefaultDataCenter();
    const dcConfig = ZOHO_DATA_CENTERS[dc];
    const redirectUri = this.getRedirectUri();
    const state = crypto.randomBytes(24).toString('hex');

    this.pendingStates.set(state, {
      ownerId: ownerId ?? null,
      dc,
      redirectUri,
      createdAtMs: this.nowMs(),
    });

    const params = new URLSearchParams({
      scope: ZOHO_REQUIRED_SCOPES.join(','),
      client_id: creds.clientId,
      response_type: 'code',
      access_type: 'offline',
      prompt: 'consent',
      redirect_uri: redirectUri,
      state,
    });

    const url = `${dcConfig.accountsBase}/oauth/v2/auth?${params.toString()}`;
    return { url, redirect_uri: redirectUri, dc, state };
  }

  /**
   * Handles the /api/auth/callback code exchange:
   * 1. Validates and consumes CSRF state (one-time use, TTL enforced).
   * 2. Detects and allowlist-verifies the Zoho data center from `location` / `accounts-server`.
   * 3. Exchanges the authorization code for access + refresh tokens using the exact redirect URI.
   * 4. Calls Zoho Mail GET /api/accounts to confirm authorized mailbox identity.
   * 5. Encrypts and persists tokens atomically on disk.
   */
  public async handleCallbackExchange(params: {
    code: string;
    state: string;
    location?: string | null;
    accountsServer?: string | null;
  }): Promise<{
    ok: boolean;
    message: string;
    accountEmail?: string;
    dc?: ZohoDataCenter;
  }> {
    this.pruneExpiredStates();

    const code = (params.code ?? '').trim();
    const state = (params.state ?? '').trim();

    if (!code) {
      return { ok: false, message: 'Missing authorization code from Zoho OAuth callback.' };
    }
    if (!state) {
      return { ok: false, message: 'Missing OAuth state parameter.' };
    }

    const pending = this.pendingStates.get(state);
    if (!pending) {
      return {
        ok: false,
        message: 'Invalid or expired OAuth state token. Please click Connect Zoho Mail again.',
      };
    }
    // Single-use CSRF state consumption
    this.pendingStates.delete(state);

    const creds = this.getCredentials();
    if (!creds.configured) {
      return {
        ok: false,
        message: 'ZOHO_CLIENT_ID and ZOHO_CLIENT_SECRET are not configured on the backend server.',
      };
    }
    if (!this.isEncryptionKeyConfigured()) {
      return {
        ok: false,
        message: `ZOHO_TOKEN_ENCRYPTION_KEY is not configured on the backend server (minimum ${MIN_ZOHO_ENCRYPTION_KEY_LENGTH} random characters).`,
      };
    }

    const dcResolution = detectZohoDataCenter({
      location: params.location,
      accountsServer: params.accountsServer,
      fallbackDc: pending.dc,
    });
    if (!dcResolution.ok) {
      logger.warn('Rejected Zoho OAuth callback with invalid accounts-server', {
        error: dcResolution.error,
      });
      return { ok: false, message: dcResolution.error };
    }

    const dcConfig = dcResolution.config;
    const tokenEndpoint = `${dcConfig.accountsBase}/oauth/v2/token`;

    const formBody = new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: creds.clientId,
      client_secret: creds.clientSecret,
      redirect_uri: pending.redirectUri,
      code,
    });

    let tokenJson: {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
      token_type?: string;
      scope?: string;
      error?: string;
      error_description?: string;
    };

    try {
      const tokenRes = await this.fetchFn(tokenEndpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body: formBody.toString(),
      });

      tokenJson = (await tokenRes.json().catch(() => ({}))) as typeof tokenJson;
      if (!tokenRes.ok || tokenJson.error || !tokenJson.access_token) {
        const errDetail =
          tokenJson.error_description ||
          tokenJson.error ||
          `Zoho token exchange failed with HTTP ${tokenRes.status}.`;
        logger.error('Zoho OAuth code exchange failed', {
          dc: dcConfig.dc,
          status: tokenRes.status,
          error: tokenJson.error ?? 'token_exchange_error',
        });
        return {
          ok: false,
          message: `Zoho authorization code exchange failed: ${errDetail}`,
        };
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Network error during Zoho token exchange.';
      return { ok: false, message: `Zoho token exchange failed: ${msg}` };
    }

    // Verify mailbox account via Zoho Mail API immediately so we have accountId + sender email
    const accountCheck = await this.fetchPrimaryMailAccount(
      dcConfig.mailApiBase,
      tokenJson.access_token
    );
    if (!accountCheck.ok) {
      return {
        ok: false,
        message: `Zoho tokens were issued, but reading your Zoho Mail account failed: ${accountCheck.message}`,
      };
    }

    const previous = this.ensureBundleLoaded();
    const expiresInSec = Number(tokenJson.expires_in) > 0 ? Number(tokenJson.expires_in) : 3600;
    const nowIso = new Date(this.nowMs()).toISOString();
    const expiresAt = new Date(this.nowMs() + expiresInSec * 1000).toISOString();
    const parsedScopes = tokenJson.scope
      ? tokenJson.scope
          .split(/[\s,]+/)
          .map((s) => s.trim())
          .filter(Boolean)
      : [...ZOHO_REQUIRED_SCOPES];

    const bundle: StoredZohoTokenBundle = {
      version: 1,
      ownerId: pending.ownerId ?? previous?.ownerId ?? null,
      dc: dcConfig.dc,
      accessToken: tokenJson.access_token,
      refreshToken: tokenJson.refresh_token ?? previous?.refreshToken ?? null,
      tokenType: tokenJson.token_type ?? 'Zoho-oauthtoken',
      expiresAt,
      scopes: parsedScopes,
      accountId: accountCheck.accountId,
      accountEmail: accountCheck.accountEmail,
      accountDisplayName: accountCheck.displayName,
      connectedAt: nowIso,
      lastVerifiedAt: nowIso,
      lastError: null,
    };

    try {
      this.persistBundle(bundle);
    } catch (err) {
      return {
        ok: false,
        message:
          err instanceof Error
            ? err.message
            : 'Unable to encrypt and persist Zoho OAuth tokens safely.',
      };
    }
    logger.info('Zoho Mail OAuth connected and verified', {
      dc: dcConfig.dc,
      accountEmail: bundle.accountEmail,
      hasRefreshToken: Boolean(bundle.refreshToken),
    });

    return {
      ok: true,
      message: `Connected Zoho Mail account ${bundle.accountEmail} (${dcConfig.label}).`,
      accountEmail: bundle.accountEmail ?? undefined,
      dc: dcConfig.dc,
    };
  }

  private async fetchPrimaryMailAccount(
    mailApiBase: string,
    accessToken: string
  ): Promise<
    | { ok: true; accountId: string; accountEmail: string; displayName: string | null }
    | { ok: false; message: string; isAuthError?: boolean }
  > {
    try {
      const res = await this.fetchFn(`${mailApiBase}/api/accounts`, {
        method: 'GET',
        headers: {
          Authorization: `Zoho-oauthtoken ${accessToken}`,
          Accept: 'application/json',
        },
      });

      const body = (await res.json().catch(() => ({}))) as {
        status?: { code?: number; description?: string };
        data?: Array<{
          accountId?: string;
          primaryEmailAddress?: string;
          mailboxAddress?: string;
          displayName?: string;
          accountDisplayName?: string;
          incomingUserName?: string;
        }>;
      };

      if (!res.ok) {
        return {
          ok: false,
          message:
            body.status?.description ||
            `Zoho Mail API /api/accounts returned HTTP ${res.status}.`,
          isAuthError: res.status === 401 || res.status === 403,
        };
      }

      const accounts = Array.isArray(body.data) ? body.data : [];
      const first = accounts.find((a) => a.accountId && (a.primaryEmailAddress || a.mailboxAddress));
      if (!first || !first.accountId) {
        return {
          ok: false,
          message:
            'Zoho Mail API returned no accessible mailbox accounts for this token. Confirm ZohoMail.accounts.READ scope and that Zoho Mail is enabled on this account.',
        };
      }

      const accountEmail = (
        first.primaryEmailAddress ||
        first.mailboxAddress ||
        first.incomingUserName ||
        ''
      ).trim();

      if (!accountEmail) {
        return {
          ok: false,
          message: 'Zoho Mail account is missing a primary email address.',
        };
      }

      return {
        ok: true,
        accountId: String(first.accountId),
        accountEmail,
        displayName: first.accountDisplayName || first.displayName || null,
      };
    } catch (err) {
      return {
        ok: false,
        message: err instanceof Error ? err.message : 'Network error calling Zoho Mail API.',
      };
    }
  }

  /**
   * Returns a valid access token, automatically refreshing via refresh_token when expired
   * or within 2 minutes of expiry. Uses single-flight locking to prevent concurrent refresh races.
   */
  public async getValidAccessToken(forceRefresh = false): Promise<string> {
    const creds = this.getCredentials();
    if (!creds.configured) {
      throw new Error('ZOHO_CLIENT_ID and ZOHO_CLIENT_SECRET are not configured on the server.');
    }

    const bundle = this.ensureBundleLoaded();
    if (!bundle || !bundle.accessToken) {
      throw new Error('Zoho Mail is not connected. Authorize your account in Settings first.');
    }

    const expiresAtMs = Date.parse(bundle.expiresAt);
    const needsRefresh =
      forceRefresh || !Number.isFinite(expiresAtMs) || expiresAtMs - this.nowMs() <= 120_000;

    if (!needsRefresh) {
      return bundle.accessToken;
    }

    if (!bundle.refreshToken) {
      if (!forceRefresh && Number.isFinite(expiresAtMs) && expiresAtMs > this.nowMs()) {
        return bundle.accessToken;
      }
      throw new Error(
        'Zoho access token expired and no refresh token is stored. Please disconnect and reconnect Zoho Mail with consent.'
      );
    }

    if (this.inFlightRefresh) {
      return this.inFlightRefresh;
    }

    this.inFlightRefresh = this.performTokenRefresh(bundle, creds).finally(() => {
      this.inFlightRefresh = null;
    });

    return this.inFlightRefresh;
  }

  private async performTokenRefresh(
    bundle: StoredZohoTokenBundle,
    creds: { clientId: string; clientSecret: string }
  ): Promise<string> {
    const dcConfig = ZOHO_DATA_CENTERS[bundle.dc] ?? ZOHO_DATA_CENTERS.us;
    const tokenEndpoint = `${dcConfig.accountsBase}/oauth/v2/token`;

    const formBody = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: bundle.refreshToken ?? '',
      client_id: creds.clientId,
      client_secret: creds.clientSecret,
    });

    const res = await this.fetchFn(tokenEndpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: formBody.toString(),
    });

    const json = (await res.json().catch(() => ({}))) as {
      access_token?: string;
      expires_in?: number;
      token_type?: string;
      error?: string;
      error_description?: string;
    };

    if (!res.ok || json.error || !json.access_token) {
      const errMessage =
        json.error_description ||
        json.error ||
        `Zoho token refresh failed with HTTP ${res.status}.`;
      this.persistBundle({
        ...bundle,
        lastError: errMessage,
      });
      throw new Error(`Zoho token refresh failed: ${errMessage}`);
    }

    const expiresInSec = Number(json.expires_in) > 0 ? Number(json.expires_in) : 3600;
    const updated: StoredZohoTokenBundle = {
      ...bundle,
      accessToken: json.access_token,
      tokenType: json.token_type ?? bundle.tokenType,
      expiresAt: new Date(this.nowMs() + expiresInSec * 1000).toISOString(),
      lastError: null,
    };

    this.persistBundle(updated);
    logger.info('Refreshed Zoho Mail OAuth access token', {
      dc: updated.dc,
      accountEmail: updated.accountEmail,
    });
    return updated.accessToken;
  }

  /**
   * Executes a real authorized call to Zoho Mail GET /api/accounts to verify live connectivity.
   */
  public async verifyLiveConnection(): Promise<{ ok: boolean; message: string }> {
    const creds = this.getCredentials();
    if (!creds.configured) {
      return {
        ok: false,
        message:
          'ZOHO_CLIENT_ID and ZOHO_CLIENT_SECRET are not configured in server environment secrets.',
      };
    }

    const bundle = this.ensureBundleLoaded();
    if (!bundle) {
      return {
        ok: false,
        message: 'Zoho Mail is not connected yet. Click "Connect Zoho Mail" to authorize OAuth 2.0.',
      };
    }

    const dcConfig = ZOHO_DATA_CENTERS[bundle.dc] ?? ZOHO_DATA_CENTERS.us;

    try {
      let accessToken = await this.getValidAccessToken(false);
      let accountCheck = await this.fetchPrimaryMailAccount(dcConfig.mailApiBase, accessToken);

      // If Zoho rejected the cached token as unauthorized and we have a refresh token, retry once after refresh
      if (!accountCheck.ok && accountCheck.isAuthError && bundle.refreshToken) {
        accessToken = await this.getValidAccessToken(true);
        accountCheck = await this.fetchPrimaryMailAccount(dcConfig.mailApiBase, accessToken);
      }

      if (!accountCheck.ok) {
        this.persistBundle({
          ...bundle,
          lastError: accountCheck.message,
        });
        return { ok: false, message: accountCheck.message };
      }

      const nowIso = new Date(this.nowMs()).toISOString();
      const refreshedBundle = this.ensureBundleLoaded() ?? bundle;
      this.persistBundle({
        ...refreshedBundle,
        accountId: accountCheck.accountId,
        accountEmail: accountCheck.accountEmail,
        accountDisplayName: accountCheck.displayName,
        lastVerifiedAt: nowIso,
        lastError: null,
      });

      return {
        ok: true,
        message: `Zoho Mail OAuth verified for ${accountCheck.accountEmail} (${dcConfig.label}, Account ID ${accountCheck.accountId}).`,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Zoho Mail connection verification failed.';
      this.persistBundle({
        ...bundle,
        lastError: msg,
      });
      return { ok: false, message: msg };
    }
  }

  /**
   * Best-effort revokes the Zoho refresh token and permanently removes stored encrypted tokens.
   */
  public async disconnect(): Promise<{ ok: boolean; message: string }> {
    const bundle = this.ensureBundleLoaded();

    if (bundle?.refreshToken) {
      const dcConfig = ZOHO_DATA_CENTERS[bundle.dc] ?? ZOHO_DATA_CENTERS.us;
      try {
        const revokeBody = new URLSearchParams({ token: bundle.refreshToken });
        await this.fetchFn(`${dcConfig.accountsBase}/oauth/v2/token/revoke`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: revokeBody.toString(),
        });
      } catch (err) {
        logger.warn('Best-effort Zoho token revoke request failed during disconnect', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    this.cachedBundle = null;
    this.bundleLoadedFromDisk = true;
    this.pendingStates.clear();

    try {
      if (fs.existsSync(this.tokenFilePath)) {
        fs.unlinkSync(this.tokenFilePath);
      }
    } catch (err) {
      logger.warn('Failed to delete Zoho OAuth token file on disconnect', {
        error: err instanceof Error ? err.message : String(err),
      });
    }

    return { ok: true, message: 'Disconnected Zoho Mail and cleared stored OAuth tokens.' };
  }
}
