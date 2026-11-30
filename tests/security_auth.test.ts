import express from 'express';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ControlledTestEmailProviderAdapter,
  EmailProviderRegistry,
  ZohoMailOAuthProviderAdapter,
} from '../server/integrations/emailProviders.ts';
import { YouTubeDataApiClient, YouTubeApiError } from '../server/integrations/youtubeApi.ts';
import { ZohoOAuthService, type ZohoOAuthEnv } from '../server/integrations/zohoOAuthService.ts';
import type { IdTokenVerifier } from '../server/middleware/firebaseAuth.ts';
import { createApiRouter } from '../server/routes/api.ts';
import {
  classifyGeminiError,
  getGeminiKeyDiagnostics,
} from '../server/services/geminiPersonalizationService.ts';
import { DurableSendingScheduler } from '../server/services/sendingSchedulerService.ts';
import {
  buildUnsubscribeUrl,
  createSignedUnsubscribeToken,
  isUnsubscribeSecretConfigured,
  MissingSecuritySecretError,
  verifySignedUnsubscribeToken,
} from '../server/services/suppressionService.ts';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `devzk-sec-${prefix}-`));
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // ignore cleanup error
      }
    }
  }
});

// ============================================================================
// PRIORITY 1: FIREBASE ID TOKEN AUTH & CROSS-USER ISOLATION
// ============================================================================

describe('Priority 1 — Backend Firebase Auth & Cross-User Access Control', () => {
  async function startTestServer() {
    const dir = makeTempDir('auth-http');
    tempDirs.push(dir);
    const tokenFile = path.join(dir, 'zoho-tokens.json');
    const schedulerFile = path.join(dir, 'scheduler.json');

    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/oauth/v2/token')) {
        return jsonResponse({
          access_token: 'zoho_acc_user_a',
          refresh_token: 'zoho_ref_user_a',
          expires_in: 3600,
        });
      }
      if (url.endsWith('/api/accounts')) {
        return jsonResponse({
          status: { code: 200 },
          data: [{ accountId: 'acc_a', primaryEmailAddress: 'usera@devzk.dev' }],
        });
      }
      if (url.endsWith('/oauth/v2/token/revoke')) {
        return jsonResponse({ status: 'success' });
      }
      return jsonResponse({}, 404);
    };

    const zohoOAuthService = new ZohoOAuthService({
      tokenFilePath: tokenFile,
      fetchFn: mockFetch,
      envProvider: () => ({
        APP_URL: 'https://devzk.test.run.app',
        ZOHO_CLIENT_ID: '1000.TEST_CLIENT',
        ZOHO_CLIENT_SECRET: 'test-zoho-client-secret',
        ZOHO_TOKEN_ENCRYPTION_KEY: 'test-zoho-encryption-key-strict-32ch',
      }),
    });

    const testAdapter = new ControlledTestEmailProviderAdapter('outreach@devzk.test');
    const zohoAdapter = new ZohoMailOAuthProviderAdapter(zohoOAuthService, mockFetch);
    const registry = new EmailProviderRegistry([zohoAdapter, testAdapter], zohoOAuthService);
    const scheduler = new DurableSendingScheduler({
      providerRegistry: registry,
      stateFilePath: schedulerFile,
    });

    const verifyIdToken: IdTokenVerifier = async (token: string) => {
      if (token === 'token-user-a') {
        return { uid: 'uid_user_a', email: 'usera@devzk.dev', emailVerified: true };
      }
      if (token === 'token-user-b') {
        return { uid: 'uid_user_b', email: 'userb@devzk.dev', emailVerified: true };
      }
      if (token === 'token-unverified') {
        return { uid: 'uid_unverified', email: 'new@devzk.dev', emailVerified: false };
      }
      throw new Error('Firebase ID token has expired or is invalid.');
    };

    const app = express();
    app.use(express.json());
    app.use(
      '/api',
      createApiRouter({
        providerRegistry: registry,
        scheduler,
        zohoOAuthService,
        verifyIdToken,
      })
    );

    const server = await new Promise<http.Server>((resolve) => {
      const srv = app.listen(0, '127.0.0.1', () => resolve(srv));
    });
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Failed to bind server');
    return {
      base: `http://127.0.0.1:${addr.port}`,
      scheduler,
      zohoOAuthService,
      close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    };
  }

  it('rejects unauthenticated requests to every private /api/* route with 401 and keeps public routes accessible', async () => {
    const ctx = await startTestServer();
    try {
      // Public route 1: /api/health returns 200 without auth
      const healthRes = await fetch(`${ctx.base}/api/health`);
      expect(healthRes.status).toBe(200);

      // Public route 2: /api/auth/callback does NOT return 401 (enforces OAuth CSRF state -> 400)
      const cbRes = await fetch(`${ctx.base}/api/auth/callback?code=abc&state=bad_state`);
      expect(cbRes.status).toBe(400);

      // Public route 3: /api/unsubscribe/:token does NOT return 401 (400 or 503 depending on secret)
      const unsubRes = await fetch(`${ctx.base}/api/unsubscribe/bad-token`);
      expect([400, 503]).toContain(unsubRes.status);

      // Private endpoints MUST return 401 when Authorization header is missing
      const privateEndpoints: Array<{ method: string; path: string; body?: unknown }> = [
        { method: 'GET', path: '/api/youtube/status' },
        { method: 'GET', path: '/api/youtube/diagnose' },
        { method: 'POST', path: '/api/youtube/test' },
        { method: 'GET', path: '/api/gemini/status' },
        { method: 'POST', path: '/api/gemini/test' },
        { method: 'GET', path: '/api/providers/status' },
        { method: 'GET', path: '/api/auth/zoho/status' },
        { method: 'GET', path: '/api/auth/zoho/url?dc=us' },
        { method: 'POST', path: '/api/auth/zoho/test' },
        { method: 'POST', path: '/api/auth/zoho/disconnect' },
        { method: 'GET', path: '/api/outreach/scheduler/state' },
        { method: 'POST', path: '/api/outreach/queue/enqueue', body: {} },
        { method: 'POST', path: '/api/outreach/queue/tick' },
        { method: 'GET', path: '/api/outreach/suppressions' },
        { method: 'POST', path: '/api/outreach/suppressions/add', body: { email: 'a@b.com' } },
        { method: 'POST', path: '/api/exports/csv', body: { channels: [] } },
      ];

      for (const ep of privateEndpoints) {
        const res = await fetch(`${ctx.base}${ep.path}`, {
          method: ep.method,
          headers: ep.body ? { 'Content-Type': 'application/json' } : undefined,
          body: ep.body ? JSON.stringify(ep.body) : undefined,
        });
        expect(res.status, `Expected 401 on ${ep.method} ${ep.path}`).toBe(401);
      }

      // Invalid/expired token returns 401
      const badTokenRes = await fetch(`${ctx.base}/api/outreach/scheduler/state`, {
        headers: { Authorization: 'Bearer expired-garbage-token' },
      });
      expect(badTokenRes.status).toBe(401);

      // Unverified email returns 403
      const unverifiedRes = await fetch(`${ctx.base}/api/outreach/scheduler/state`, {
        headers: { Authorization: 'Bearer token-unverified' },
      });
      expect(unverifiedRes.status).toBe(403);
    } finally {
      await ctx.close();
    }
  });

  it('prevents cross-user access with 403 and never trusts browser-supplied ownerId', async () => {
    const ctx = await startTestServer();
    const headersA = {
      Authorization: 'Bearer token-user-a',
      'Content-Type': 'application/json',
    };
    const headersB = {
      Authorization: 'Bearer token-user-b',
      'Content-Type': 'application/json',
    };

    try {
      // User A enqueues an email without passing ownerId -> backend binds it to verified uid_user_a
      const enqA = await fetch(`${ctx.base}/api/outreach/queue/enqueue`, {
        method: 'POST',
        headers: headersA,
        body: JSON.stringify({
          id: 'job_user_a_1',
          channelDocId: 'ch_a_1',
          youtube_channel_id: 'UC_A1',
          channel_name: 'User A Lead',
          campaign_id: 'camp_a',
          recipient_email: 'lead-a@studio.io',
          sender_account: 'outreach@devzk.test',
          provider_id: 'sandbox',
          subject: 'Hi A',
          body: 'Body A',
          idempotency_key: 'idem_a_1',
          approval_status: 'approved',
        }),
      });
      expect(enqA.status).toBe(200);
      expect(ctx.scheduler.getJob('job_user_a_1')?.ownerId).toBe('uid_user_a');

      // User B tries to read User A's scheduler state via query param ownerId=uid_user_a -> 403!
      const crossState = await fetch(
        `${ctx.base}/api/outreach/scheduler/state?ownerId=uid_user_a`,
        { headers: headersB }
      );
      expect(crossState.status).toBe(403);

      // User B reading own scheduler state sees 0 of User A's jobs
      const ownStateB = await fetch(`${ctx.base}/api/outreach/scheduler/state`, {
        headers: headersB,
      });
      expect(ownStateB.status).toBe(200);
      const stateBJson = (await ownStateB.json()) as { jobs: unknown[] };
      expect(stateBJson.jobs).toHaveLength(0);

      // User B tries to enqueue spoofing ownerId: uid_user_a -> 403!
      const spoofEnqueue = await fetch(`${ctx.base}/api/outreach/queue/enqueue`, {
        method: 'POST',
        headers: headersB,
        body: JSON.stringify({
          id: 'job_spoof_1',
          ownerId: 'uid_user_a',
          channelDocId: 'ch_a_1',
          youtube_channel_id: 'UC_A1',
          channel_name: 'Spoofed',
          campaign_id: null,
          recipient_email: 'spoof@studio.io',
          sender_account: 'outreach@devzk.test',
          provider_id: 'sandbox',
          subject: 'Spoof',
          body: 'Spoof',
          idempotency_key: 'idem_spoof_1',
          approval_status: 'approved',
        }),
      });
      expect(spoofEnqueue.status).toBe(403);

      // User B tries to cancel User A's queued job -> 403!
      const crossCancel = await fetch(`${ctx.base}/api/outreach/queue/cancel`, {
        method: 'POST',
        headers: headersB,
        body: JSON.stringify({ job_id: 'job_user_a_1', reason: 'malicious' }),
      });
      expect(crossCancel.status).toBe(403);

      // User B tries to retry User A's job -> 403!
      const crossRetry = await fetch(`${ctx.base}/api/outreach/queue/retry`, {
        method: 'POST',
        headers: headersB,
        body: JSON.stringify({ job_id: 'job_user_a_1' }),
      });
      expect(crossRetry.status).toBe(403);

      // User B tries to add suppression spoofing ownerId: uid_user_a -> 403!
      const crossSupp = await fetch(`${ctx.base}/api/outreach/suppressions/add`, {
        method: 'POST',
        headers: headersB,
        body: JSON.stringify({
          ownerId: 'uid_user_a',
          email: 'victim@studio.io',
          reason: 'do_not_contact',
        }),
      });
      expect(crossSupp.status).toBe(403);

      // User B tries to export channels tagged with User A's ownerId -> 403!
      const crossExport = await fetch(`${ctx.base}/api/exports/csv`, {
        method: 'POST',
        headers: headersB,
        body: JSON.stringify({
          channels: [{ ownerId: 'uid_user_a', channel_name: 'Private Lead' }],
        }),
      });
      expect(crossExport.status).toBe(403);

      // User A connects Zoho OAuth -> owned by uid_user_a
      const urlResA = await fetch(`${ctx.base}/api/auth/zoho/url?dc=us`, { headers: headersA });
      const urlDataA = (await urlResA.json()) as { url: string };
      const stateA = new URL(urlDataA.url).searchParams.get('state')!;
      const cbResA = await fetch(
        `${ctx.base}/api/auth/callback?code=code_a&state=${encodeURIComponent(stateA)}&location=us`
      );
      expect(cbResA.status).toBe(200);

      // User B CANNOT test or disconnect User A's Zoho OAuth -> 403!
      const crossZohoTest = await fetch(`${ctx.base}/api/auth/zoho/test`, {
        method: 'POST',
        headers: headersB,
      });
      expect(crossZohoTest.status).toBe(403);

      const crossZohoDisconnect = await fetch(`${ctx.base}/api/auth/zoho/disconnect`, {
        method: 'POST',
        headers: headersB,
      });
      expect(crossZohoDisconnect.status).toBe(403);

      // User B checking Zoho status does NOT see User A's connected mailbox email
      const statusB = await fetch(`${ctx.base}/api/auth/zoho/status`, { headers: headersB });
      const statusBData = (await statusB.json()) as {
        connected: boolean;
        account_email: string | null;
      };
      expect(statusB.status).toBe(200);
      expect(statusBData.connected).toBe(false);
      expect(statusBData.account_email).toBeNull();
    } finally {
      await ctx.close();
    }
  });
});

// ============================================================================
// PRIORITY 2: UNSUBSCRIBE SIGNING & ZOHO TOKEN ENCRYPTION SECRETS
// ============================================================================

describe('Priority 2 — Unsubscribe & Token Encryption Security', () => {
  it('requires UNSUBSCRIBE_SIGNING_SECRET with no fallback to APP_URL or hardcoded strings and fails safely', async () => {
    const prevSecret = process.env.UNSUBSCRIBE_SIGNING_SECRET;
    const prevAppUrl = process.env.APP_URL;
    delete process.env.UNSUBSCRIBE_SIGNING_SECRET;
    process.env.APP_URL = 'https://public-predictable-app-url.example.com';

    const dir = makeTempDir('unsub-missing');
    tempDirs.push(dir);
    const registry = new EmailProviderRegistry([
      new ControlledTestEmailProviderAdapter('outreach@devzk.test'),
    ]);
    const scheduler = new DurableSendingScheduler({
      providerRegistry: registry,
      stateFilePath: path.join(dir, 'scheduler.json'),
    });

    const app = express();
    app.use('/api', createApiRouter({ providerRegistry: registry, scheduler }));
    const server = await new Promise<http.Server>((resolve) => {
      const srv = app.listen(0, '127.0.0.1', () => resolve(srv));
    });

    try {
      expect(isUnsubscribeSecretConfigured()).toBe(false);

      // Must throw MissingSecuritySecretError instead of falling back to APP_URL
      expect(() =>
        createSignedUnsubscribeToken({ email: 'creator@studio.io' })
      ).toThrow(MissingSecuritySecretError);

      // Short / weak secret must also be rejected
      process.env.UNSUBSCRIBE_SIGNING_SECRET = 'too-short';
      expect(isUnsubscribeSecretConfigured()).toBe(false);
      expect(() =>
        createSignedUnsubscribeToken({ email: 'creator@studio.io' })
      ).toThrow(MissingSecuritySecretError);
      delete process.env.UNSUBSCRIBE_SIGNING_SECRET;

      // Verification fails safely with reason: 'missing_secret'
      const verified = verifySignedUnsubscribeToken('some.fake.token');
      expect(verified.valid).toBe(false);
      expect(verified.reason).toBe('missing_secret');

      // buildUnsubscribeUrl returns null safely rather than crashing sending
      expect(buildUnsubscribeUrl({ email: 'creator@studio.io' })).toBeNull();

      // HTTP endpoint returns 503 safely when secret is missing
      const addr = server.address();
      if (!addr || typeof addr === 'string') throw new Error('bind failed');
      const res = await fetch(`http://127.0.0.1:${addr.port}/api/unsubscribe/some-token`);
      expect(res.status).toBe(503);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (prevSecret === undefined) delete process.env.UNSUBSCRIBE_SIGNING_SECRET;
      else process.env.UNSUBSCRIBE_SIGNING_SECRET = prevSecret;
      if (prevAppUrl === undefined) delete process.env.APP_URL;
      else process.env.APP_URL = prevAppUrl;
    }
  });

  it('requires ZOHO_TOKEN_ENCRYPTION_KEY (no fallback to ZOHO_CLIENT_SECRET) and verifies AES-256-GCM encryption/decryption', async () => {
    const dir = makeTempDir('zoho-crypto');
    tempDirs.push(dir);
    const tokenFile = path.join(dir, 'zoho-tokens.json');

    // Missing ZOHO_TOKEN_ENCRYPTION_KEY even when ZOHO_CLIENT_SECRET is present
    const serviceNoKey = new ZohoOAuthService({
      tokenFilePath: tokenFile,
      envProvider: () => ({
        APP_URL: 'https://devzk.test.run.app',
        ZOHO_CLIENT_ID: '1000.CLIENT',
        ZOHO_CLIENT_SECRET: 'very-long-client-secret-must-not-be-used-for-encryption',
      }),
    });

    expect(serviceNoKey.isEncryptionKeyConfigured()).toBe(false);
    expect(serviceNoKey.getStatus().encryption_key_configured).toBe(false);
    expect(() => serviceNoKey.buildAuthorizationUrl('us', 'uid_a')).toThrow(
      /ZOHO_TOKEN_ENCRYPTION_KEY/i
    );

    // Weak (<16 char) key is rejected
    const serviceWeakKey = new ZohoOAuthService({
      tokenFilePath: tokenFile,
      envProvider: () => ({
        APP_URL: 'https://devzk.test.run.app',
        ZOHO_CLIENT_ID: '1000.CLIENT',
        ZOHO_CLIENT_SECRET: 'client-secret',
        ZOHO_TOKEN_ENCRYPTION_KEY: 'short-key',
      }),
    });
    expect(serviceWeakKey.isEncryptionKeyConfigured()).toBe(false);

    // Valid strong key encrypts and decrypts tokens reliably, and wrong key / tampered ciphertext fails safely
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/oauth/v2/token')) {
        return jsonResponse({
          access_token: 'secret_access_999',
          refresh_token: 'secret_refresh_888',
          expires_in: 3600,
        });
      }
      if (url.endsWith('/api/accounts')) {
        return jsonResponse({
          status: { code: 200 },
          data: [{ accountId: 'acc_crypto', primaryEmailAddress: 'crypto@devzk.dev' }],
        });
      }
      return jsonResponse({}, 404);
    };

    const strongEnv: ZohoOAuthEnv = {
      APP_URL: 'https://devzk.test.run.app',
      ZOHO_CLIENT_ID: '1000.CLIENT',
      ZOHO_CLIENT_SECRET: 'client-secret-xyz',
      ZOHO_TOKEN_ENCRYPTION_KEY: 'correct-strong-encryption-key-32-bytes',
    };

    const serviceA = new ZohoOAuthService({
      tokenFilePath: tokenFile,
      fetchFn: mockFetch,
      envProvider: () => strongEnv,
    });

    const { state } = serviceA.buildAuthorizationUrl('us', 'uid_owner_1');
    const exchange = await serviceA.handleCallbackExchange({
      code: 'valid_code',
      state,
      location: 'us',
    });
    expect(exchange.ok).toBe(true);

    // File on disk must be AES-256-GCM encrypted and contain zero plaintext tokens or keys
    const rawDisk = fs.readFileSync(tokenFile, 'utf8');
    expect(rawDisk).toContain('"alg": "aes-256-gcm"');
    expect(rawDisk).not.toContain('secret_access_999');
    expect(rawDisk).not.toContain('secret_refresh_888');
    expect(rawDisk).not.toContain('correct-strong-encryption-key-32-bytes');

    // Reloading with the CORRECT key decrypts cleanly
    const serviceGoodReload = new ZohoOAuthService({
      tokenFilePath: tokenFile,
      fetchFn: mockFetch,
      envProvider: () => strongEnv,
    });
    expect(serviceGoodReload.getStatus('uid_owner_1').connected).toBe(true);
    expect(serviceGoodReload.getStatus('uid_owner_1').account_email).toBe('crypto@devzk.dev');

    // Reloading with a WRONG key fails safely (does not decrypt)
    const serviceWrongKey = new ZohoOAuthService({
      tokenFilePath: tokenFile,
      fetchFn: mockFetch,
      envProvider: () => ({
        ...strongEnv,
        ZOHO_TOKEN_ENCRYPTION_KEY: 'completely-different-wrong-key-32-bytes',
      }),
    });
    expect(serviceWrongKey.getStatus('uid_owner_1').connected).toBe(false);

    // Tampering with ciphertext auth tag fails GCM verification safely
    const parsedEnvelope = JSON.parse(rawDisk) as { ciphertext: string };
    parsedEnvelope.ciphertext = `${parsedEnvelope.ciphertext.slice(0, -4)}AAAA`;
    fs.writeFileSync(tokenFile, JSON.stringify(parsedEnvelope), 'utf8');
    const serviceTampered = new ZohoOAuthService({
      tokenFilePath: tokenFile,
      fetchFn: mockFetch,
      envProvider: () => strongEnv,
    });
    expect(serviceTampered.getStatus('uid_owner_1').connected).toBe(false);
  });
});

// ============================================================================
// PRIORITY 3 & 4: SAFE YOUTUBE & GEMINI DIAGNOSTIC CLASSIFICATION
// ============================================================================

describe('Priority 3 & 4 — Actionable YouTube & Gemini Diagnostics (Zero Secret Exposure)', () => {
  it('diagnoses YouTube 403 ErrorInfo reasons (SERVICE_DISABLED, API_KEY_SERVICE_BLOCKED, API_KEY_HTTP_REFERRER_BLOCKED) without leaking the API key', async () => {
    const fakeKey = 'AIzaSyFAKE_SUPER_SECRET_YOUTUBE_KEY_12345';

    const makeMockClient = (errorBody: unknown, status = 403) =>
      new YouTubeDataApiClient({
        apiKey: fakeKey,
        maxRetries: 0,
        fetchFn: async () => jsonResponse(errorBody, status),
      });

    // 1. SERVICE_DISABLED
    const disabledClient = makeMockClient({
      error: {
        code: 403,
        message: `YouTube Data API v3 has not been used in project 12345 before or it is disabled (key ${fakeKey}).`,
        errors: [{ reason: 'accessNotConfigured', message: 'API disabled' }],
        details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'SERVICE_DISABLED' }],
      },
    });
    await expect(disabledClient.testConnection()).rejects.toThrow(YouTubeApiError);
    try {
      await disabledClient.testConnection();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      expect(msg).toContain('not enabled');
      expect(msg).not.toContain(fakeKey);
    }

    // 2. API_KEY_SERVICE_BLOCKED
    const blockedServiceClient = makeMockClient({
      error: {
        code: 403,
        message: 'Requests to this API youtube method are blocked.',
        errors: [{ reason: 'forbidden', message: 'Permission denied on the service' }],
        details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'API_KEY_SERVICE_BLOCKED' }],
      },
    });
    try {
      await blockedServiceClient.testConnection();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      expect(msg).toContain('API restrictions');
      expect(msg).not.toContain(fakeKey);
    }

    // 3. API_KEY_HTTP_REFERRER_BLOCKED
    const referrerClient = makeMockClient({
      error: {
        code: 403,
        message: 'Requests from referer <empty> are blocked.',
        errors: [{ reason: 'forbidden', message: 'blocked' }],
        details: [
          { '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'API_KEY_HTTP_REFERRER_BLOCKED' },
        ],
      },
    });
    try {
      await referrerClient.testConnection();
    } catch (err) {
      expect(err).toBeInstanceOf(YouTubeApiError);
      const ytErr = err as YouTubeApiError;
      expect(ytErr.diagnosticCategory).toBe('referrer_restriction');
      expect(ytErr.correctiveAction).toContain('HTTP Referrer');
      expect(ytErr.message).toContain('HTTP Referrer');
      expect(ytErr.message).not.toContain(fakeKey);
    }
  });

  it('serves authenticated GET /api/youtube/diagnose with exact Google API error reason, IP restriction category, and project mismatch detection without leaking YOUTUBE_API_KEY', async () => {
    const prevEnvKey = process.env.YOUTUBE_API_KEY;
    const fakeKey = 'AIzaSyFAKE_ENV_DIAGNOSE_SECRET_KEY_98765';
    process.env.YOUTUBE_API_KEY = fakeKey;

    const dir = makeTempDir('yt-diagnose');
    tempDirs.push(dir);
    const registry = new EmailProviderRegistry([
      new ControlledTestEmailProviderAdapter('outreach@devzk.test'),
    ]);
    const scheduler = new DurableSendingScheduler({
      providerRegistry: registry,
      stateFilePath: path.join(dir, 'scheduler.json'),
    });

    const capturedUrls: string[] = [];
    const mockYoutubeFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      capturedUrls.push(url);
      return jsonResponse(
        {
          error: {
            code: 403,
            status: 'PERMISSION_DENIED',
            message: `Requests from this IP address 203.0.113.10 are blocked for key ${fakeKey}.`,
            errors: [{ domain: 'usageLimits', reason: 'ipRefererBlocked', message: 'IP blocked' }],
            details: [
              {
                '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
                reason: 'API_KEY_IP_ADDRESS_BLOCKED',
                domain: 'googleapis.com',
                metadata: {
                  service: 'youtube.googleapis.com',
                  consumer: 'projects/567431811884',
                },
              },
            ],
          },
        },
        403
      );
    };

    const verifyIdToken: IdTokenVerifier = async (token) => {
      if (token === 'valid-diag-token') {
        return { uid: 'uid_diag', email: 'diag@devzk.dev', emailVerified: true };
      }
      throw new Error('Invalid token');
    };

    const app = express();
    app.use(express.json());
    app.use(
      '/api',
      createApiRouter({
        providerRegistry: registry,
        scheduler,
        verifyIdToken,
        youtubeFetchFn: mockYoutubeFetch,
      })
    );

    const server = await new Promise<http.Server>((resolve) => {
      const srv = app.listen(0, '127.0.0.1', () => resolve(srv));
    });

    try {
      const addr = server.address();
      if (!addr || typeof addr === 'string') throw new Error('bind failed');
      const res = await fetch(`http://127.0.0.1:${addr.port}/api/youtube/diagnose?source=env`, {
        headers: { Authorization: 'Bearer valid-diag-token' },
      });
      expect(res.status).toBe(400);
      const text = await res.text();
      expect(text).not.toContain(fakeKey);

      const data = JSON.parse(text) as {
        ok: boolean;
        endpoint: string;
        http_status: number;
        diagnostic_code: string;
        diagnostic_category: string;
        corrective_action: string;
        expected_gcp_project: { project_id: string; project_number: string };
        key_diagnostics: { configured: boolean; source: string; env_configured: boolean; looks_like_google_api_key: boolean };
        google_error: {
          http_status: number;
          google_status: string;
          reason: string;
          error_info_reason: string;
          domain: string;
          service: string;
          consumer_project: string;
          raw_message: string;
        };
      };

      expect(data.ok).toBe(false);
      expect(data.endpoint).toBe('youtube/v3/i18nRegions.list');
      expect(data.http_status).toBe(403);
      expect(data.diagnostic_code).toBe('API_KEY_IP_ADDRESS_BLOCKED');
      expect(data.diagnostic_category).toBe('ip_restriction');
      expect(data.expected_gcp_project.project_id).toBe('devzk-outreach-engine');
      expect(data.expected_gcp_project.project_number).toBe('958999821395');
      expect(data.key_diagnostics.env_configured).toBe(true);
      expect(data.key_diagnostics.source).toBe('environment');
      expect(data.key_diagnostics.looks_like_google_api_key).toBe(true);
      expect(data.google_error.google_status).toBe('PERMISSION_DENIED');
      expect(data.google_error.reason).toBe('ipRefererBlocked');
      expect(data.google_error.error_info_reason).toBe('API_KEY_IP_ADDRESS_BLOCKED');
      expect(data.google_error.service).toBe('youtube.googleapis.com');
      expect(data.google_error.consumer_project).toBe('projects/567431811884');
      expect(data.corrective_action).toContain('projects/567431811884');
      expect(data.corrective_action).toContain('devzk-outreach-engine');
      expect(capturedUrls[0]).toContain('/youtube/v3/i18nRegions?');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (prevEnvKey === undefined) delete process.env.YOUTUBE_API_KEY;
      else process.env.YOUTUBE_API_KEY = prevEnvKey;
    }
  });

  it('classifies Gemini key formats safely and diagnoses 401/400/429/404 errors without leaking the key', () => {
    const prevKey = process.env.GEMINI_API_KEY;
    try {
      process.env.GEMINI_API_KEY = 'AQ.Ab8RN6FakeExpressTokenSecret999';
      const aqDiag = getGeminiKeyDiagnostics();
      expect(aqDiag.configured).toBe(true);
      expect(aqDiag.key_format).toBe('aq_express_or_vertex_token');
      expect(JSON.stringify(aqDiag)).not.toContain('Ab8RN6FakeExpressTokenSecret999');

      const classified401 = classifyGeminiError(
        new Error(
          'ApiError: {"error":{"code":401,"message":"API keys are not supported by this API. Expected OAuth2 access token...","status":"UNAUTHENTICATED","details":[{"reason":"ACCESS_TOKEN_TYPE_UNSUPPORTED"}]}}'
        )
      );
      expect(classified401.status).toBe(401);
      expect(classified401.diagnosticCode).toBe('unsupported_credential_type');
      expect(classified401.correctiveAction).toContain('AIza');
      expect(classified401.message).toContain('ACCESS_TOKEN_TYPE_UNSUPPORTED');
      expect(classified401.message).toContain('Gemini Developer API key');
      expect(classified401.message).toContain('Google AI Pro');
      expect(classified401.message).not.toContain('Ab8RN6FakeExpressTokenSecret999');

      const classified429 = classifyGeminiError(new Error('429 RESOURCE_EXHAUSTED: Quota exceeded'));
      expect(classified429.status).toBe(429);
      expect(classified429.diagnosticCode).toBe('quota_exceeded');
      expect(classified429.correctiveAction).toContain('Settings > Secrets');

      const classified404 = classifyGeminiError(new Error('404 NOT_FOUND: Model not found'));
      expect(classified404.status).toBe(404);
      expect(classified404.diagnosticCode).toBe('model_unavailable');

      process.env.GEMINI_API_KEY = 'AIzaSyFakeStandardDeveloperApiKey000';
      expect(getGeminiKeyDiagnostics().key_format).toBe('standard_google_api_key');
    } finally {
      if (prevKey === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = prevKey;
    }
  });

  it('reports exact missing Zoho secrets individually without ever exposing configured secret values', () => {
    const dir = makeTempDir('zoho-secret-checks');
    tempDirs.push(dir);
    const service = new ZohoOAuthService({
      tokenFilePath: path.join(dir, 'zoho-tokens.json'),
      envProvider: () => ({
        APP_URL: 'https://devzk.test.run.app',
        ZOHO_CLIENT_ID: '1000.PRESENT_ONLY_ID',
        // ZOHO_CLIENT_SECRET missing
        // ZOHO_TOKEN_ENCRYPTION_KEY missing
        ZOHO_DC: 'eu',
      }),
    });

    const status = service.getStatus();
    expect(status.secret_checks).toEqual({
      ZOHO_CLIENT_ID: true,
      ZOHO_CLIENT_SECRET: false,
      ZOHO_TOKEN_ENCRYPTION_KEY: false,
      ZOHO_DC_EXPLICIT: true,
    });
    expect(status.missing_required_secrets).toEqual([
      'ZOHO_CLIENT_SECRET',
      'ZOHO_TOKEN_ENCRYPTION_KEY',
    ]);
    expect(status.dc).toBe('eu');
    expect(status.connected).toBe(false);
    expect(JSON.stringify(status)).not.toContain('1000.PRESENT_ONLY_ID');
  });
});
