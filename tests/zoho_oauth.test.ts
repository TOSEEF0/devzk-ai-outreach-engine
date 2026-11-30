import express from 'express';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  EmailProviderRegistry,
  isZohoSmtpHost,
  SmtpEmailProviderAdapter,
  ZohoMailOAuthProviderAdapter,
} from '../server/integrations/emailProviders.ts';
import {
  detectZohoDataCenter,
  ZohoOAuthService,
  type ZohoOAuthEnv,
} from '../server/integrations/zohoOAuthService.ts';
import { createApiRouter } from '../server/routes/api.ts';
import { DurableSendingScheduler } from '../server/services/sendingSchedulerService.ts';

function makeTempFile(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-`));
  return path.join(dir, 'zoho-tokens.json');
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('Zoho Mail OAuth 2.0 Integration', () => {
  const tempFiles: string[] = [];

  afterEach(() => {
    for (const filePath of tempFiles.splice(0)) {
      try {
        fs.rmSync(path.dirname(filePath), { recursive: true, force: true });
      } catch {
        // Ignore cleanup errors
      }
    }
  });

  it('computes exact redirect URI from APP_URL and falls back to localhost:3000 locally', () => {
    const tokenFile = makeTempFile('zoho-redirect');
    tempFiles.push(tokenFile);

    const hostedService = new ZohoOAuthService({
      tokenFilePath: tokenFile,
      envProvider: () => ({
        APP_URL: 'https://ais-dev-example.asia-east1.run.app///',
        ZOHO_CLIENT_ID: '1000.TESTID',
        ZOHO_CLIENT_SECRET: 'secret-value',
      }),
    });
    expect(hostedService.getRedirectUri()).toBe(
      'https://ais-dev-example.asia-east1.run.app/api/auth/callback'
    );

    const localService = new ZohoOAuthService({
      tokenFilePath: tokenFile,
      envProvider: () => ({
        ZOHO_CLIENT_ID: '1000.TESTID',
        ZOHO_CLIENT_SECRET: 'secret-value',
      }),
    });
    expect(localService.getRedirectUri()).toBe('http://localhost:3000/api/auth/callback');
  });

  it('detects Zoho data centers safely and blocks SSRF via spoofed accounts-server URLs', () => {
    const euRes = detectZohoDataCenter({
      location: 'eu',
      accountsServer: 'https://accounts.zoho.eu',
    });
    expect(euRes.ok).toBe(true);
    if (euRes.ok) {
      expect(euRes.dc).toBe('eu');
      expect(euRes.config.mailApiBase).toBe('https://mail.zoho.eu');
    }

    const inRes = detectZohoDataCenter({ location: 'in' });
    expect(inRes.ok).toBe(true);
    if (inRes.ok) {
      expect(inRes.dc).toBe('in');
      expect(inRes.config.accountsBase).toBe('https://accounts.zoho.in');
    }

    // Anti-SSRF rejections
    expect(
      detectZohoDataCenter({ accountsServer: 'https://evil.example.com' }).ok
    ).toBe(false);
    expect(
      detectZohoDataCenter({ accountsServer: 'https://accounts.zoho.com.evil.com' }).ok
    ).toBe(false);
    expect(
      detectZohoDataCenter({ accountsServer: 'http://accounts.zoho.com' }).ok
    ).toBe(false);
    expect(
      detectZohoDataCenter({ accountsServer: 'https://user:pass@accounts.zoho.com' }).ok
    ).toBe(false);
  });

  it('exchanges authorization code, persists AES-256-GCM encrypted tokens, rejects CSRF replay, and reloads across restarts', async () => {
    const tokenFile = makeTempFile('zoho-exchange');
    tempFiles.push(tokenFile);

    const env: ZohoOAuthEnv = {
      APP_URL: 'https://devzk.example.run.app',
      ZOHO_CLIENT_ID: '1000.CLIENT_ID_TEST',
      ZOHO_CLIENT_SECRET: 'super-secret-zoho-client-secret',
      ZOHO_TOKEN_ENCRYPTION_KEY: 'test-zoho-encryption-key-32-chars-ok',
    };

    const recordedCalls: Array<{ url: string; method: string; auth?: string; body?: string }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const headers = new Headers(init?.headers);
      recordedCalls.push({
        url,
        method: init?.method ?? 'GET',
        auth: headers.get('Authorization') ?? undefined,
        body: typeof init?.body === 'string' ? init.body : undefined,
      });

      if (url === 'https://accounts.zoho.in/oauth/v2/token') {
        return jsonResponse({
          access_token: 'zoho_access_token_secret_123',
          refresh_token: 'zoho_refresh_token_secret_456',
          expires_in: 3600,
          token_type: 'Bearer',
          scope: 'ZohoMail.accounts.READ ZohoMail.messages.CREATE ZohoMail.messages.READ',
        });
      }
      if (url === 'https://mail.zoho.in/api/accounts') {
        return jsonResponse({
          status: { code: 200, description: 'success' },
          data: [
            {
              accountId: '9876543210',
              primaryEmailAddress: 'team@devzk.dev',
              accountDisplayName: 'Devzk Studio',
            },
          ],
        });
      }
      return jsonResponse({ error: 'unexpected_url' }, 404);
    };

    const service = new ZohoOAuthService({
      tokenFilePath: tokenFile,
      fetchFn: mockFetch,
      envProvider: () => env,
    });

    const auth = service.buildAuthorizationUrl('us');
    expect(auth.url).toContain('https://accounts.zoho.com/oauth/v2/auth?');
    expect(auth.url).toContain('access_type=offline');
    expect(auth.url).toContain('prompt=consent');
    expect(auth.url).toContain(
      `redirect_uri=${encodeURIComponent('https://devzk.example.run.app/api/auth/callback')}`
    );

    // Invalid state is rejected
    const badState = await service.handleCallbackExchange({
      code: 'auth_code_1',
      state: 'wrong_state',
      location: 'in',
    });
    expect(badState.ok).toBe(false);

    // Valid callback with India data center detection from accounts-server
    const okExchange = await service.handleCallbackExchange({
      code: 'auth_code_1',
      state: auth.state,
      location: 'in',
      accountsServer: 'https://accounts.zoho.in',
    });
    expect(okExchange.ok).toBe(true);
    expect(okExchange.dc).toBe('in');
    expect(okExchange.accountEmail).toBe('team@devzk.dev');

    // Replay of the same state must fail
    const replay = await service.handleCallbackExchange({
      code: 'auth_code_1',
      state: auth.state,
      location: 'in',
    });
    expect(replay.ok).toBe(false);

    // Token request used the exact redirect_uri
    const tokenCall = recordedCalls.find((c) => c.url.endsWith('/oauth/v2/token'));
    expect(tokenCall?.body).toContain(
      `redirect_uri=${encodeURIComponent('https://devzk.example.run.app/api/auth/callback')}`
    );

    // Accounts lookup used Zoho-oauthtoken header
    const accountCall = recordedCalls.find((c) => c.url.endsWith('/api/accounts'));
    expect(accountCall?.auth).toBe('Zoho-oauthtoken zoho_access_token_secret_123');

    // Disk file is encrypted (NO plaintext tokens!)
    const rawDisk = fs.readFileSync(tokenFile, 'utf8');
    expect(rawDisk).toContain('"alg": "aes-256-gcm"');
    expect(rawDisk).not.toContain('zoho_access_token_secret_123');
    expect(rawDisk).not.toContain('zoho_refresh_token_secret_456');

    // Sanitized status never leaks secrets or tokens
    const statusJson = JSON.stringify(service.getStatus());
    expect(statusJson).not.toContain('zoho_access_token_secret_123');
    expect(statusJson).not.toContain('zoho_refresh_token_secret_456');
    expect(statusJson).not.toContain('super-secret-zoho-client-secret');

    // Fresh service instance decrypts tokens from disk cleanly
    const reloaded = new ZohoOAuthService({
      tokenFilePath: tokenFile,
      fetchFn: mockFetch,
      envProvider: () => env,
    });
    const reloadedStatus = reloaded.getStatus();
    expect(reloadedStatus.connected).toBe(true);
    expect(reloadedStatus.dc).toBe('in');
    expect(reloadedStatus.account_email).toBe('team@devzk.dev');
    expect(reloadedStatus.has_refresh_token).toBe(true);
  });

  it('auto-refreshes expired tokens with single-flight locking, sends email, syncs replies, and disconnects cleanly', async () => {
    const tokenFile = makeTempFile('zoho-provider');
    tempFiles.push(tokenFile);

    let currentNow = Date.parse('2026-11-27T12:00:00.000Z');
    let refreshCallCount = 0;
    let sendAttemptCount = 0;

    const env: ZohoOAuthEnv = {
      APP_URL: 'https://devzk.example.run.app',
      ZOHO_CLIENT_ID: '1000.CLIENT_ID_2',
      ZOHO_CLIENT_SECRET: 'client-secret-2',
      ZOHO_TOKEN_ENCRYPTION_KEY: 'test-zoho-encryption-key-provider-ok',
    };

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const bodyStr = typeof init?.body === 'string' ? init.body : '';
      const headers = new Headers(init?.headers);

      if (url === 'https://accounts.zoho.com/oauth/v2/token' && bodyStr.includes('authorization_code')) {
        return jsonResponse({
          access_token: 'initial_token_abc',
          refresh_token: 'refresh_token_xyz',
          expires_in: 300, // 5 minutes
        });
      }

      if (url === 'https://accounts.zoho.com/oauth/v2/token' && bodyStr.includes('refresh_token')) {
        refreshCallCount += 1;
        return jsonResponse({
          access_token: `refreshed_token_${refreshCallCount}`,
          expires_in: 3600,
        });
      }

      if (url === 'https://mail.zoho.com/api/accounts') {
        return jsonResponse({
          status: { code: 200 },
          data: [{ accountId: 'acc_42', primaryEmailAddress: 'outreach@devzk.dev' }],
        });
      }

      if (url === 'https://mail.zoho.com/api/accounts/acc_42/messages') {
        sendAttemptCount += 1;
        expect(headers.get('Authorization')).toMatch(/^Zoho-oauthtoken refreshed_token_/);
        const sentPayload = JSON.parse(bodyStr) as {
          fromAddress: string;
          toAddress: string;
          subject: string;
        };
        expect(sentPayload.fromAddress).toBe('outreach@devzk.dev');
        expect(sentPayload.toAddress).toBe('creator@channel.io');
        return jsonResponse({
          status: { code: 200, description: 'success' },
          data: { messageId: 'zoho_msg_9001', threadId: 'zoho_thread_77' },
        });
      }

      if (url.startsWith('https://mail.zoho.com/api/accounts/acc_42/messages/view')) {
        return jsonResponse({
          status: { code: 200 },
          data: [
            {
              messageId: 'outbound_self',
              fromAddress: 'outreach@devzk.dev',
              toAddress: 'creator@channel.io',
              subject: 'Sent by us',
              summary: 'Our own email',
              receivedTime: String(currentNow - 1000),
            },
            {
              messageId: 'inbound_old',
              fromAddress: 'old@creator.io',
              toAddress: 'outreach@devzk.dev',
              subject: 'Old reply',
              summary: 'Before filter',
              receivedTime: String(currentNow - 86_400_000),
            },
            {
              messageId: 'inbound_new_1',
              threadId: 'zoho_thread_77',
              fromAddress: 'Creator Team <creator@channel.io>',
              toAddress: 'outreach@devzk.dev',
              subject: 'Re: Video editing for your channel',
              summary: 'Interested! Please send your pricing and portfolio.',
              receivedTime: String(currentNow - 5000),
            },
          ],
        });
      }

      if (url === 'https://accounts.zoho.com/oauth/v2/token/revoke') {
        return jsonResponse({ status: 'success' });
      }

      return jsonResponse({ error: 'unexpected' }, 404);
    };

    const oauthService = new ZohoOAuthService({
      tokenFilePath: tokenFile,
      fetchFn: mockFetch,
      envProvider: () => env,
      nowMs: () => currentNow,
    });
    const adapter = new ZohoMailOAuthProviderAdapter(oauthService, mockFetch);

    // Connect
    const { state } = oauthService.buildAuthorizationUrl('us');
    const exchange = await oauthService.handleCallbackExchange({
      code: 'code_ok',
      state,
      location: 'us',
    });
    expect(exchange.ok).toBe(true);

    // Advance time past expiry (6 minutes) and call getValidAccessToken concurrently
    currentNow += 6 * 60 * 1000;
    const [tok1, tok2] = await Promise.all([
      oauthService.getValidAccessToken(),
      oauthService.getValidAccessToken(),
    ]);
    expect(tok1).toBe('refreshed_token_1');
    expect(tok2).toBe('refreshed_token_1');
    expect(refreshCallCount).toBe(1); // Single-flight refresh lock worked!

    // Send email via Zoho Mail REST API
    const sendRes = await adapter.sendEmail({
      to: 'creator@channel.io',
      subject: 'Quick editing idea',
      textBody: 'Hi! Loved your recent upload.',
      idempotencyKey: 'idem_zoho_001',
    });
    expect(sendRes.ok).toBe(true);
    expect(sendRes.provider_id).toBe('zoho_mail');
    expect(sendRes.provider_message_id).toBe('zoho_msg_9001');
    expect(sendRes.thread_id).toBe('zoho_thread_77');
    expect(sendAttemptCount).toBe(1);

    // Sync inbound replies (filters out own outbound and older than sinceIso)
    const sinceIso = new Date(currentNow - 60_000).toISOString();
    const replyRes = await adapter.syncReplies(sinceIso);
    expect(replyRes.ok).toBe(true);
    expect(replyRes.replies).toHaveLength(1);
    expect(replyRes.replies[0].from_email).toBe('creator@channel.io');
    expect(replyRes.replies[0].message_id).toBe('inbound_new_1');

    // Disconnect deletes encrypted token store
    const disc = await oauthService.disconnect();
    expect(disc.ok).toBe(true);
    expect(fs.existsSync(tokenFile)).toBe(false);
    expect(oauthService.getStatus().connected).toBe(false);
  });

  it('serves /api/auth/zoho/* and /api/auth/callback routes safely over HTTP and keeps Zoho SMTP blocked', async () => {
    // Verify Zoho SMTP remains strictly blocked (never use OAuth client ID/secret as SMTP creds)
    expect(isZohoSmtpHost('smtp.zoho.com')).toBe(true);
    expect(isZohoSmtpHost('smtppro.zoho.in')).toBe(true);
    const smtpAdapter = new SmtpEmailProviderAdapter();
    expect(smtpAdapter.id).toBe('smtp');

    const tokenFile = makeTempFile('zoho-http');
    const schedulerFile = path.join(path.dirname(tokenFile), 'scheduler.json');
    tempFiles.push(tokenFile);

    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/oauth/v2/token')) {
        return jsonResponse({
          access_token: 'http_tok_1',
          refresh_token: 'http_ref_1',
          expires_in: 3600,
        });
      }
      if (url.endsWith('/api/accounts')) {
        return jsonResponse({
          status: { code: 200 },
          data: [{ accountId: 'acc_99', primaryEmailAddress: 'hello@devzk.dev' }],
        });
      }
      if (url.endsWith('/oauth/v2/token/revoke')) {
        return jsonResponse({ status: 'success' });
      }
      return jsonResponse({}, 404);
    };

    const oauthService = new ZohoOAuthService({
      tokenFilePath: tokenFile,
      fetchFn: mockFetch,
      envProvider: () => ({
        APP_URL: 'https://ais-dev-test.asia-east1.run.app',
        ZOHO_CLIENT_ID: '1000.HTTP_CLIENT',
        ZOHO_CLIENT_SECRET: 'http-client-secret',
        ZOHO_TOKEN_ENCRYPTION_KEY: 'test-zoho-http-encryption-key-32chars',
      }),
    });

    const zohoAdapter = new ZohoMailOAuthProviderAdapter(oauthService, mockFetch);
    const registry = new EmailProviderRegistry([zohoAdapter], oauthService);
    const scheduler = new DurableSendingScheduler({
      providerRegistry: registry,
      stateFilePath: schedulerFile,
    });

    const authHeaders = { Authorization: 'Bearer valid-zoho-test-token' };
    const app = express();
    app.use(express.json());
    app.use(
      '/api',
      createApiRouter({
        providerRegistry: registry,
        scheduler,
        zohoOAuthService: oauthService,
        verifyIdToken: async (token) => {
          if (token !== 'valid-zoho-test-token') throw new Error('Invalid token');
          return { uid: 'uid_zoho_owner', email: 'owner@devzk.dev', emailVerified: true };
        },
      })
    );

    const server = await new Promise<http.Server>((resolve) => {
      const srv = app.listen(0, '127.0.0.1', () => resolve(srv));
    });

    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Failed to bind test server');
      const base = `http://127.0.0.1:${address.port}`;

      // 1. Initial status (authenticated)
      const statusRes = await fetch(`${base}/api/auth/zoho/status`, { headers: authHeaders });
      const statusData = (await statusRes.json()) as {
        credentials_configured: boolean;
        encryption_key_configured: boolean;
        connected: boolean;
        redirect_uri: string;
      };
      expect(statusRes.status).toBe(200);
      expect(statusData.credentials_configured).toBe(true);
      expect(statusData.encryption_key_configured).toBe(true);
      expect(statusData.connected).toBe(false);
      expect(statusData.redirect_uri).toBe('https://ais-dev-test.asia-east1.run.app/api/auth/callback');

      // 2. Get authorization URL (authenticated)
      const urlRes = await fetch(`${base}/api/auth/zoho/url?dc=eu`, { headers: authHeaders });
      const urlData = (await urlRes.json()) as { url: string; dc: string };
      expect(urlRes.status).toBe(200);
      expect(urlData.dc).toBe('eu');
      const state = new URL(urlData.url).searchParams.get('state') ?? '';
      expect(state.length).toBeGreaterThan(20);

      // 3. Callback with XSS error string must be HTML-escaped (public callback route)
      const xssRes = await fetch(
        `${base}/api/auth/callback?error=access_denied&error_description=${encodeURIComponent('<script>alert(1)</script>')}`
      );
      const xssHtml = await xssRes.text();
      expect(xssRes.status).toBe(400);
      expect(xssHtml).not.toContain('<script>alert(1)</script>');
      expect(xssHtml).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');

      // 4. Valid callback (including trailing slash route — public callback validated by CSRF state)
      const cbRes = await fetch(
        `${base}/api/auth/callback/?code=good_code&state=${encodeURIComponent(state)}&location=eu&accounts-server=${encodeURIComponent('https://accounts.zoho.eu')}`
      );
      const cbHtml = await cbRes.text();
      expect(cbRes.status).toBe(200);
      expect(cbHtml).toContain('ZOHO_OAUTH_RESULT');
      expect(cbHtml).toContain('hello@devzk.dev');
      expect(cbHtml).toContain('/?section=settings&amp;zoho_oauth=success');

      // 5. Live test endpoint (authenticated as owner)
      const testRes = await fetch(`${base}/api/auth/zoho/test`, {
        method: 'POST',
        headers: authHeaders,
      });
      const testData = (await testRes.json()) as { ok: boolean; message: string };
      expect(testRes.status).toBe(200);
      expect(testData.ok).toBe(true);
      expect(testData.message).toContain('hello@devzk.dev');

      // 6. Providers summary now lists zoho_mail as active
      const provRes = await fetch(`${base}/api/providers/status`, { headers: authHeaders });
      const provData = (await provRes.json()) as { active_provider_id: string | null };
      expect(provData.active_provider_id).toBe('zoho_mail');

      // 7. Disconnect endpoint (authenticated as owner)
      const discRes = await fetch(`${base}/api/auth/zoho/disconnect`, {
        method: 'POST',
        headers: authHeaders,
      });
      const discData = (await discRes.json()) as { ok: boolean; status: { connected: boolean } };
      expect(discRes.status).toBe(200);
      expect(discData.ok).toBe(true);
      expect(discData.status.connected).toBe(false);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
