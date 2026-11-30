import nodemailer from 'nodemailer';
import { logger } from '../config/logger.ts';
import { ZohoOAuthService } from './zohoOAuthService.ts';
import type {
  EmailProviderId,
  EmailProviderPolicyStatus,
} from '../../shared/types.ts';

export interface SendEmailPayload {
  to: string;
  subject: string;
  textBody: string;
  fromAddress?: string;
  fromName?: string;
  replyTo?: string;
  inReplyToMessageId?: string | null;
  unsubscribeUrl?: string | null;
  idempotencyKey: string;
}

export interface SendEmailResult {
  ok: boolean;
  provider_id: EmailProviderId;
  provider_message_id: string | null;
  thread_id: string | null;
  sent_at: string;
  error_message?: string;
  is_bounce?: boolean;
  is_auth_error?: boolean;
}

export interface InboundReplyMessage {
  message_id: string;
  thread_id: string | null;
  from_email: string;
  to_email: string;
  subject: string;
  body_text: string;
  received_at: string;
}

export interface EmailProviderAdapter {
  readonly id: EmailProviderId;
  readonly name: string;
  getPolicyAndStatus(): EmailProviderPolicyStatus;
  verifyConnection(): Promise<{ ok: boolean; message: string }>;
  sendEmail(payload: SendEmailPayload): Promise<SendEmailResult>;
  syncReplies?(sinceIso?: string): Promise<{ ok: boolean; replies: InboundReplyMessage[]; message: string }>;
}

const PROHIBITED_COLD_SMTP_HOSTS = ['smtp.zoho.', 'smtppro.zoho.', 'zoho.com', 'zoho.eu', 'zoho.in'];

export function isZohoSmtpHost(host: string): boolean {
  const lower = host.trim().toLowerCase();
  return PROHIBITED_COLD_SMTP_HOSTS.some((p) => lower.includes(p));
}

function extractEmailAddressFromHeader(raw: string | undefined | null): string {
  if (!raw) return '';
  const trimmed = raw.trim();
  const angleMatch = trimmed.match(/<([^<>\s]+@[^<>\s]+)>/);
  if (angleMatch?.[1]) return angleMatch[1].trim();
  const directMatch = trimmed.match(/([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/);
  return directMatch?.[1]?.trim() ?? trimmed;
}

/**
 * Provider 0: Zoho Mail REST API via OAuth 2.0 (Server-based App).
 * Uses OAuth 2.0 Bearer/Zoho-oauthtoken ONLY — never uses ZOHO_CLIENT_ID / ZOHO_CLIENT_SECRET as SMTP credentials.
 * Respects Zoho Mail sending policies: human-approved 1-to-1 personalized outreach only, conservative caps, clear opt-out.
 */
export class ZohoMailOAuthProviderAdapter implements EmailProviderAdapter {
  public readonly id: EmailProviderId = 'zoho_mail';
  public readonly name = 'Zoho Mail API (OAuth 2.0)';
  public readonly oauthService: ZohoOAuthService;
  private readonly fetchFn: typeof fetch;

  constructor(oauthService: ZohoOAuthService, fetchFn: typeof fetch = fetch) {
    this.oauthService = oauthService;
    this.fetchFn = fetchFn;
  }

  public getPolicyAndStatus(): EmailProviderPolicyStatus {
    const status = this.oauthService.getStatus();
    const configured = status.connected;

    return {
      id: this.id,
      name: this.name,
      configured,
      enabled: configured,
      sender_address: status.account_email,
      supports_reply_sync: true,
      daily_limit_recommended: 30,
      min_delay_sec_recommended: 180,
      policy_status: configured ? 'permitted_with_compliance' : 'not_configured',
      policy_summary: configured
        ? `Authorized via Zoho Mail OAuth 2.0 (${status.dc.toUpperCase()} data center) for ${status.account_email}. Supports authorized sending and inbox reply reading.`
        : status.credentials_configured && !status.encryption_key_configured
          ? 'ZOHO_CLIENT_ID and ZOHO_CLIENT_SECRET are detected, but ZOHO_TOKEN_ENCRYPTION_KEY (minimum 16 random characters) must be configured in server Secrets before authorizing Zoho Mail.'
          : status.credentials_configured
            ? 'ZOHO_CLIENT_ID, ZOHO_CLIENT_SECRET, and ZOHO_TOKEN_ENCRYPTION_KEY are detected on the server. Click "Connect Zoho Mail" below to complete OAuth 2.0 authorization.'
            : 'Not configured. Add ZOHO_CLIENT_ID, ZOHO_CLIENT_SECRET, and ZOHO_TOKEN_ENCRYPTION_KEY in server Secrets, register the callback URL in Zoho API Console, then connect via OAuth 2.0.',
      restrictions: [
        'Uses Zoho Mail OAuth 2.0 REST API only (ZOHO_CLIENT_ID and ZOHO_CLIENT_SECRET are never used as SMTP credentials).',
        'Respect Zoho Mail Acceptable Use Policy: human-approved, 1-to-1 personalized business outreach only — no unsolicited bulk or mass blasting.',
        'Keep daily send volume conservative (recommended 20–30 emails/day, 3+ minute spacing) and honor every unsubscribe immediately.',
      ],
      auth_requirements: [
        'Server-side ZOHO_CLIENT_ID, ZOHO_CLIENT_SECRET, and ZOHO_TOKEN_ENCRYPTION_KEY environment secrets.',
        `Exact Redirect URI registered in Zoho API Console: ${status.redirect_uri}`,
        'OAuth 2.0 scopes: ZohoMail.accounts.READ, ZohoMail.messages.CREATE, ZohoMail.messages.READ.',
      ],
      setup_instructions:
        'Add ZOHO_CLIENT_ID, ZOHO_CLIENT_SECRET, and ZOHO_TOKEN_ENCRYPTION_KEY (min 16 random chars) to your server Secrets panel, register the exact Redirect URI shown in the Zoho Mail OAuth 2.0 card below, then click Connect Zoho Mail and Test Connection.',
    };
  }

  public async verifyConnection(): Promise<{ ok: boolean; message: string }> {
    return this.oauthService.verifyLiveConnection();
  }

  private async authorizedZohoFetch(
    url: string,
    init: RequestInit
  ): Promise<{ response: Response; refreshed: boolean }> {
    let token = await this.oauthService.getValidAccessToken(false);
    let response = await this.fetchFn(url, {
      ...init,
      headers: {
        ...(init.headers ?? {}),
        Authorization: `Zoho-oauthtoken ${token}`,
        Accept: 'application/json',
      },
    });

    if (response.status === 401) {
      const status = this.oauthService.getStatus();
      if (status.has_refresh_token) {
        token = await this.oauthService.getValidAccessToken(true);
        response = await this.fetchFn(url, {
          ...init,
          headers: {
            ...(init.headers ?? {}),
            Authorization: `Zoho-oauthtoken ${token}`,
            Accept: 'application/json',
          },
        });
        return { response, refreshed: true };
      }
    }

    return { response, refreshed: false };
  }

  public async sendEmail(payload: SendEmailPayload): Promise<SendEmailResult> {
    const now = new Date().toISOString();
    const account = this.oauthService.getConnectedAccount();

    if (!account) {
      return {
        ok: false,
        provider_id: this.id,
        provider_message_id: null,
        thread_id: null,
        sent_at: now,
        error_message:
          'Zoho Mail OAuth is not connected on the backend server. Connect Zoho Mail in Settings first.',
        is_auth_error: true,
      };
    }

    const endpoint = `${account.mailApiBase}/api/accounts/${encodeURIComponent(account.accountId)}/messages`;
    const bodyPayload: Record<string, unknown> = {
      fromAddress: account.accountEmail,
      toAddress: payload.to,
      subject: payload.subject,
      content: payload.textBody,
      mailFormat: 'plaintext',
      askReceipt: 'no',
    };
    if (payload.inReplyToMessageId) {
      bodyPayload.inReplyTo = payload.inReplyToMessageId;
    }

    try {
      const { response } = await this.authorizedZohoFetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(bodyPayload),
      });

      const json = (await response.json().catch(() => ({}))) as {
        status?: { code?: number; description?: string };
        data?: {
          messageId?: string;
          mailId?: string;
          threadId?: string;
          errorCode?: string;
          moreInfo?: string;
        };
      };

      if (!response.ok || (json.status?.code && json.status.code >= 400)) {
        const errDetail =
          json.data?.moreInfo ||
          json.status?.description ||
          json.data?.errorCode ||
          `Zoho Mail API send failed (HTTP ${response.status}).`;
        const isBounce = /\b(550|551|552|553|554|invalid recipient|mailbox unavailable|user unknown|recipient rejected)\b/i.test(
          errDetail
        );
        const isAuth =
          response.status === 401 ||
          response.status === 403 ||
          /\b(invalid_oauth|unauthorized|invalid token|scope|permission)\b/i.test(errDetail);

        logger.error('Zoho Mail API send failed', {
          to: payload.to,
          status: response.status,
          error: errDetail,
          isBounce,
          isAuth,
        });

        return {
          ok: false,
          provider_id: this.id,
          provider_message_id: null,
          thread_id: null,
          sent_at: new Date().toISOString(),
          error_message: errDetail,
          is_bounce: isBounce,
          is_auth_error: isAuth,
        };
      }

      const messageId =
        json.data?.messageId ||
        json.data?.mailId ||
        `zoho_${Date.now()}_${payload.idempotencyKey.slice(0, 12)}`;
      const threadId = json.data?.threadId || payload.inReplyToMessageId || messageId;

      return {
        ok: true,
        provider_id: this.id,
        provider_message_id: String(messageId),
        thread_id: String(threadId),
        sent_at: new Date().toISOString(),
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Zoho Mail API network error.';
      const isAuth = /\b(not connected|refresh failed|unauthorized|expired)\b/i.test(msg);
      return {
        ok: false,
        provider_id: this.id,
        provider_message_id: null,
        thread_id: null,
        sent_at: new Date().toISOString(),
        error_message: msg,
        is_auth_error: isAuth,
      };
    }
  }

  public async syncReplies(sinceIso?: string): Promise<{
    ok: boolean;
    replies: InboundReplyMessage[];
    message: string;
  }> {
    const account = this.oauthService.getConnectedAccount();
    if (!account) {
      return {
        ok: false,
        replies: [],
        message: 'Zoho Mail OAuth is not connected. Authorize Zoho Mail in Settings first.',
      };
    }

    const sinceMs = sinceIso ? Date.parse(sinceIso) : Number.NaN;
    const endpoint = `${account.mailApiBase}/api/accounts/${encodeURIComponent(
      account.accountId
    )}/messages/view?limit=25&sortorder=false&status=all`;

    try {
      const { response } = await this.authorizedZohoFetch(endpoint, { method: 'GET' });
      const json = (await response.json().catch(() => ({}))) as {
        status?: { code?: number; description?: string };
        data?: Array<{
          messageId?: string;
          threadId?: string;
          fromAddress?: string;
          sender?: string;
          toAddress?: string;
          subject?: string;
          summary?: string;
          receivedTime?: string | number;
          sentDateInGMT?: string | number;
          folderId?: string;
        }>;
      };

      if (!response.ok || (json.status?.code && json.status.code >= 400)) {
        const detail =
          json.status?.description ||
          `Zoho Mail API inbox sync returned HTTP ${response.status}.`;
        return { ok: false, replies: [], message: detail };
      }

      const ownEmailLower = account.accountEmail.toLowerCase();
      const rawMessages = Array.isArray(json.data) ? json.data : [];

      const replies: InboundReplyMessage[] = [];
      for (const msg of rawMessages) {
        if (!msg.messageId) continue;
        const fromEmail = extractEmailAddressFromHeader(msg.fromAddress || msg.sender);
        if (!fromEmail || fromEmail.toLowerCase() === ownEmailLower) {
          continue; // Skip our own outbound messages
        }

        const rawTime = msg.receivedTime ?? msg.sentDateInGMT;
        let receivedMs = Number.NaN;
        if (typeof rawTime === 'number') {
          receivedMs = rawTime;
        } else if (typeof rawTime === 'string' && /^\d+$/.test(rawTime.trim())) {
          receivedMs = Number.parseInt(rawTime.trim(), 10);
        } else if (typeof rawTime === 'string') {
          receivedMs = Date.parse(rawTime);
        }

        if (Number.isFinite(sinceMs) && Number.isFinite(receivedMs) && receivedMs < sinceMs) {
          continue;
        }

        replies.push({
          message_id: String(msg.messageId),
          thread_id: msg.threadId ? String(msg.threadId) : null,
          from_email: fromEmail,
          to_email: extractEmailAddressFromHeader(msg.toAddress) || account.accountEmail,
          subject: msg.subject ?? '',
          body_text: msg.summary ?? '',
          received_at: Number.isFinite(receivedMs)
            ? new Date(receivedMs).toISOString()
            : new Date().toISOString(),
        });
      }

      return {
        ok: true,
        replies,
        message: `Fetched ${replies.length} inbound message(s) from Zoho Mail (${account.accountEmail}).`,
      };
    } catch (err) {
      return {
        ok: false,
        replies: [],
        message: err instanceof Error ? err.message : 'Failed to sync Zoho Mail replies.',
      };
    }
  }
}

/**
 * Provider 1: Compliant Custom-Domain SMTP Adapter (e.g., team@devzk.dev via authorized transactional/business relay).
 * Strictly server-side via environment variables; enforces policy checks (including blocking Zoho Mail for automated cold outreach).
 */
export class SmtpEmailProviderAdapter implements EmailProviderAdapter {
  public readonly id: EmailProviderId = 'smtp';
  public readonly name = 'Custom Business Domain SMTP';

  private getConfig() {
    const host = (process.env.SMTP_HOST ?? '').trim();
    const port = Number.parseInt(process.env.SMTP_PORT ?? '587', 10) || 587;
    const secure = process.env.SMTP_SECURE === 'true' || port === 465;
    const user = (process.env.SMTP_USER ?? '').trim();
    const pass = (process.env.SMTP_PASS ?? '').trim();
    const from = (process.env.SMTP_FROM ?? user).trim();
    const fromName = (process.env.SMTP_FROM_NAME ?? 'Devzk').trim();
    return { host, port, secure, user, pass, from, fromName };
  }

  public getPolicyAndStatus(): EmailProviderPolicyStatus {
    const cfg = this.getConfig();
    const configured = Boolean(cfg.host && cfg.user && cfg.pass && cfg.from);
    const zohoBlocked = Boolean(cfg.host && isZohoSmtpHost(cfg.host));

    return {
      id: this.id,
      name: this.name,
      configured,
      enabled: configured && !zohoBlocked,
      sender_address: cfg.from || null,
      supports_reply_sync: false,
      daily_limit_recommended: 40,
      min_delay_sec_recommended: 150,
      policy_status: zohoBlocked
        ? 'blocked_by_policy'
        : configured
          ? 'permitted_with_compliance'
          : 'not_configured',
      policy_summary: zohoBlocked
        ? 'Blocked: Zoho Mail SMTP detected. Zoho Mail prohibits automated cold/bulk outreach under its Acceptable Use Policy.'
        : configured
          ? `Configured for authorized sender ${cfg.from} via ${cfg.host}:${cfg.port}. Ensure SPF, DKIM, and DMARC records are published and provider terms permit 1-to-1 B2B outreach.`
          : 'Not configured. Set SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS, and SMTP_FROM (e.g., team@devzk.dev) in server environment secrets.',
      restrictions: [
        'Zoho Mail SMTP hosts are automatically blocked for automated outreach to respect Zoho Acceptable Use Policy.',
        'Do not rotate accounts or spoof domains; use one authenticated business domain (e.g., team@devzk.dev).',
        'Respect daily sending caps (recommended 25–40 personalized emails/day) and 2–3 minute spacing between approved sends.',
        'SMTP does not provide inbound reply sync directly; use the Inbox & Replies intake form or configure Microsoft Graph for mailbox reply sync.',
      ],
      auth_requirements: [
        'Valid SPF, DKIM, and DMARC DNS records for your sending domain.',
        'Server-side SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS, SMTP_FROM environment variables (never stored in browser).',
      ],
      setup_instructions:
        'Configure SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS, SMTP_SECURE, SMTP_FROM (e.g., team@devzk.dev), and SMTP_FROM_NAME in your runtime Secrets panel, then click "Test Provider Connection".',
    };
  }

  public async verifyConnection(): Promise<{ ok: boolean; message: string }> {
    const status = this.getPolicyAndStatus();
    if (status.policy_status === 'blocked_by_policy') {
      return { ok: false, message: status.policy_summary };
    }
    if (!status.configured) {
      return { ok: false, message: status.policy_summary };
    }

    const cfg = this.getConfig();
    const transporter = nodemailer.createTransport({
      host: cfg.host,
      port: cfg.port,
      secure: cfg.secure,
      auth: { user: cfg.user, pass: cfg.pass },
      connectionTimeout: 8000,
      greetingTimeout: 8000,
    });

    try {
      await transporter.verify();
      return {
        ok: true,
        message: `SMTP connection verified for ${cfg.from} via ${cfg.host}:${cfg.port}.`,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'SMTP verification failed.';
      return { ok: false, message: `SMTP verification failed: ${msg}` };
    }
  }

  public async sendEmail(payload: SendEmailPayload): Promise<SendEmailResult> {
    const status = this.getPolicyAndStatus();
    const now = new Date().toISOString();

    if (status.policy_status === 'blocked_by_policy' || !status.configured) {
      return {
        ok: false,
        provider_id: this.id,
        provider_message_id: null,
        thread_id: null,
        sent_at: now,
        error_message: status.policy_summary,
        is_auth_error: true,
      };
    }

    const cfg = this.getConfig();
    const transporter = nodemailer.createTransport({
      host: cfg.host,
      port: cfg.port,
      secure: cfg.secure,
      auth: { user: cfg.user, pass: cfg.pass },
      connectionTimeout: 10000,
      greetingTimeout: 10000,
    });

    const headers: Record<string, string> = {
      'X-Devzk-Idempotency-Key': payload.idempotencyKey,
    };
    if (payload.unsubscribeUrl) {
      headers['List-Unsubscribe'] = `<${payload.unsubscribeUrl}>`;
      headers['List-Unsubscribe-Post'] = 'List-Unsubscribe=One-Click';
    }

    try {
      const info = await transporter.sendMail({
        from: `"${payload.fromName || cfg.fromName}" <${payload.fromAddress || cfg.from}>`,
        to: payload.to,
        replyTo: payload.replyTo || cfg.from,
        subject: payload.subject,
        text: payload.textBody,
        inReplyTo: payload.inReplyToMessageId || undefined,
        references: payload.inReplyToMessageId || undefined,
        headers,
      });

      const messageId = info.messageId || `smtp_${Date.now()}`;
      return {
        ok: true,
        provider_id: this.id,
        provider_message_id: messageId,
        thread_id: payload.inReplyToMessageId || messageId,
        sent_at: new Date().toISOString(),
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'SMTP send failed.';
      const isBounce = /\b(550|551|552|553|554|mailbox unavailable|user unknown|recipient rejected)\b/i.test(msg);
      const isAuth = /\b(535|auth|authentication|credentials|login)\b/i.test(msg);
      logger.error('SMTP send failed', { to: payload.to, error: msg, isBounce, isAuth });
      return {
        ok: false,
        provider_id: this.id,
        provider_message_id: null,
        thread_id: null,
        sent_at: new Date().toISOString(),
        error_message: msg,
        is_bounce: isBounce,
        is_auth_error: isAuth,
      };
    }
  }
}

/**
 * Provider 2: Microsoft Graph Mail API Adapter (authorized via server-side MS_GRAPH_ACCESS_TOKEN & MS_GRAPH_SENDER_EMAIL).
 */
export class MicrosoftGraphEmailProviderAdapter implements EmailProviderAdapter {
  public readonly id: EmailProviderId = 'microsoft_graph';
  public readonly name = 'Microsoft 365 / Graph API';
  private readonly fetchFn: typeof fetch;

  constructor(fetchFn: typeof fetch = fetch) {
    this.fetchFn = fetchFn;
  }

  private getConfig() {
    const token = (process.env.MS_GRAPH_ACCESS_TOKEN ?? '').trim();
    const sender = (process.env.MS_GRAPH_SENDER_EMAIL ?? '').trim();
    return { token, sender };
  }

  public getPolicyAndStatus(): EmailProviderPolicyStatus {
    const cfg = this.getConfig();
    const configured = Boolean(cfg.token && cfg.sender);
    return {
      id: this.id,
      name: this.name,
      configured,
      enabled: configured,
      sender_address: cfg.sender || null,
      supports_reply_sync: true,
      daily_limit_recommended: 50,
      min_delay_sec_recommended: 150,
      policy_status: configured ? 'permitted_with_compliance' : 'not_configured',
      policy_summary: configured
        ? `Microsoft Graph configured for ${cfg.sender}. Supports authorized sending and inbox reply sync.`
        : 'Not configured. Requires an authorized Microsoft Entra ID app with Mail.Send and Mail.Read permissions.',
      restrictions: [
        'Microsoft 365 Exchange Online enforces tenant recipient rate limits and anti-spam compliance.',
        'Use only for 1-to-1 personalized B2B outreach with clear opt-out instructions.',
      ],
      auth_requirements: [
        'Microsoft Entra ID OAuth access token with Mail.Send and Mail.Read permissions.',
        'Set MS_GRAPH_ACCESS_TOKEN and MS_GRAPH_SENDER_EMAIL in backend Secrets.',
      ],
      setup_instructions:
        'Register an app in Microsoft Entra ID, grant Mail.Send and Mail.Read permissions, and set MS_GRAPH_ACCESS_TOKEN and MS_GRAPH_SENDER_EMAIL in server Secrets.',
    };
  }

  public async verifyConnection(): Promise<{ ok: boolean; message: string }> {
    const cfg = this.getConfig();
    if (!cfg.token || !cfg.sender) {
      return { ok: false, message: 'Microsoft Graph credentials are not configured on the server.' };
    }
    try {
      const res = await this.fetchFn('https://graph.microsoft.com/v1.0/me', {
        headers: { Authorization: `Bearer ${cfg.token}` },
      });
      if (!res.ok) {
        return { ok: false, message: `Microsoft Graph returned HTTP ${res.status}.` };
      }
      return { ok: true, message: `Microsoft Graph connection verified for ${cfg.sender}.` };
    } catch (err) {
      return {
        ok: false,
        message: err instanceof Error ? err.message : 'Microsoft Graph verification failed.',
      };
    }
  }

  public async sendEmail(payload: SendEmailPayload): Promise<SendEmailResult> {
    const cfg = this.getConfig();
    const now = new Date().toISOString();
    if (!cfg.token || !cfg.sender) {
      return {
        ok: false,
        provider_id: this.id,
        provider_message_id: null,
        thread_id: null,
        sent_at: now,
        error_message: 'Microsoft Graph is not configured on the backend server.',
        is_auth_error: true,
      };
    }

    try {
      const res = await this.fetchFn('https://graph.microsoft.com/v1.0/me/sendMail', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${cfg.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          message: {
            subject: payload.subject,
            body: { contentType: 'Text', content: payload.textBody },
            toRecipients: [{ emailAddress: { address: payload.to } }],
          },
          saveToSentItems: true,
        }),
      });

      if (!res.ok) {
        const text = await res.text().catch(() => '');
        return {
          ok: false,
          provider_id: this.id,
          provider_message_id: null,
          thread_id: null,
          sent_at: new Date().toISOString(),
          error_message: `Microsoft Graph sendMail failed (HTTP ${res.status}): ${text.slice(0, 300)}`,
          is_auth_error: res.status === 401 || res.status === 403,
        };
      }

      const messageId = `msgraph_${Date.now()}_${payload.idempotencyKey.slice(0, 12)}`;
      return {
        ok: true,
        provider_id: this.id,
        provider_message_id: messageId,
        thread_id: messageId,
        sent_at: new Date().toISOString(),
      };
    } catch (err) {
      return {
        ok: false,
        provider_id: this.id,
        provider_message_id: null,
        thread_id: null,
        sent_at: new Date().toISOString(),
        error_message: err instanceof Error ? err.message : 'Microsoft Graph network error.',
      };
    }
  }

  public async syncReplies(sinceIso?: string): Promise<{
    ok: boolean;
    replies: InboundReplyMessage[];
    message: string;
  }> {
    const cfg = this.getConfig();
    if (!cfg.token || !cfg.sender) {
      return { ok: false, replies: [], message: 'Microsoft Graph is not configured.' };
    }
    try {
      const filter = sinceIso ? `&$filter=receivedDateTime ge ${sinceIso}` : '';
      const url = `https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages?$top=25&$select=id,conversationId,subject,from,receivedDateTime,bodyPreview${filter}`;
      const res = await this.fetchFn(url, {
        headers: { Authorization: `Bearer ${cfg.token}` },
      });
      if (!res.ok) {
        return { ok: false, replies: [], message: `Microsoft Graph inbox sync returned HTTP ${res.status}.` };
      }
      const data = (await res.json()) as {
        value?: Array<{
          id?: string;
          conversationId?: string;
          subject?: string;
          receivedDateTime?: string;
          bodyPreview?: string;
          from?: { emailAddress?: { address?: string } };
        }>;
      };
      const replies: InboundReplyMessage[] = (data.value ?? [])
        .filter((m) => Boolean(m.id && m.from?.emailAddress?.address))
        .map((m) => ({
          message_id: String(m.id),
          thread_id: m.conversationId ?? null,
          from_email: String(m.from?.emailAddress?.address ?? ''),
          to_email: cfg.sender,
          subject: m.subject ?? '',
          body_text: m.bodyPreview ?? '',
          received_at: m.receivedDateTime ?? new Date().toISOString(),
        }));
      return { ok: true, replies, message: `Fetched ${replies.length} inbox message(s) from Microsoft Graph.` };
    } catch (err) {
      return {
        ok: false,
        replies: [],
        message: err instanceof Error ? err.message : 'Failed to sync Microsoft Graph replies.',
      };
    }
  }
}

/**
 * Provider 3: Gmail API — explicitly disabled per user instruction not to authorize Gmail OAuth.
 */
export class GmailDisabledAdapter implements EmailProviderAdapter {
  public readonly id: EmailProviderId = 'gmail';
  public readonly name = 'Gmail API (Google Workspace)';

  public getPolicyAndStatus(): EmailProviderPolicyStatus {
    return {
      id: this.id,
      name: this.name,
      configured: false,
      enabled: false,
      sender_address: null,
      supports_reply_sync: false,
      daily_limit_recommended: 50,
      min_delay_sec_recommended: 150,
      policy_status: 'disabled_by_user',
      policy_summary:
        'Disabled per your explicit choice not to authorize Gmail. Use an authorized custom business domain SMTP server (e.g., team@devzk.dev) or Microsoft Graph instead.',
      restrictions: [
        'Gmail API OAuth is disabled and will not request Google mailbox permissions.',
      ],
      auth_requirements: ['Not enabled (user declined Gmail OAuth).'],
      setup_instructions: 'Gmail integration is intentionally disabled.',
    };
  }

  public async verifyConnection(): Promise<{ ok: boolean; message: string }> {
    return {
      ok: false,
      message: 'Gmail integration is disabled per user preference.',
    };
  }

  public async sendEmail(): Promise<SendEmailResult> {
    return {
      ok: false,
      provider_id: this.id,
      provider_message_id: null,
      thread_id: null,
      sent_at: new Date().toISOString(),
      error_message: 'Gmail provider is disabled per user preference.',
      is_auth_error: true,
    };
  }
}

/**
 * Controlled Test Adapter — strictly for automated Vitest suites & controlled test verification.
 * NEVER sends emails over the network and NEVER ships as a default production sender.
 */
export class ControlledTestEmailProviderAdapter implements EmailProviderAdapter {
  public readonly id: EmailProviderId = 'sandbox';
  public readonly name = 'Controlled Test Adapter (Tests Only)';
  public readonly sentEnvelopes: Array<SendEmailPayload & { messageId: string; sentAt: string }> = [];
  public failNextWith: { message: string; isBounce?: boolean; isAuthError?: boolean } | null = null;
  public mockReplies: InboundReplyMessage[] = [];
  public readonly senderAddress: string;

  constructor(senderAddress = 'team@devzk.dev') {
    this.senderAddress = senderAddress;
  }

  public getPolicyAndStatus(): EmailProviderPolicyStatus {
    return {
      id: this.id,
      name: this.name,
      configured: true,
      enabled: true,
      sender_address: this.senderAddress,
      supports_reply_sync: true,
      daily_limit_recommended: 50,
      min_delay_sec_recommended: 150,
      policy_status: 'test_only',
      policy_summary: 'Controlled test-only adapter (records envelopes in memory without sending real emails).',
      restrictions: ['Never sends real emails to external recipients.'],
      auth_requirements: ['Test suite only.'],
      setup_instructions: 'Used automatically in Vitest unit, integration, and end-to-end tests.',
    };
  }

  public async verifyConnection(): Promise<{ ok: boolean; message: string }> {
    if (this.failNextWith?.isAuthError) {
      return { ok: false, message: this.failNextWith.message };
    }
    return { ok: true, message: `Controlled test adapter ready (${this.senderAddress}).` };
  }

  public async sendEmail(payload: SendEmailPayload): Promise<SendEmailResult> {
    const now = new Date().toISOString();
    if (this.failNextWith) {
      const failure = this.failNextWith;
      this.failNextWith = null;
      return {
        ok: false,
        provider_id: this.id,
        provider_message_id: null,
        thread_id: null,
        sent_at: now,
        error_message: failure.message,
        is_bounce: failure.isBounce,
        is_auth_error: failure.isAuthError,
      };
    }

    const messageId = `<test-msg-${this.sentEnvelopes.length + 1}@devzk.dev>`;
    this.sentEnvelopes.push({ ...payload, messageId, sentAt: now });
    return {
      ok: true,
      provider_id: this.id,
      provider_message_id: messageId,
      thread_id: payload.inReplyToMessageId || messageId,
      sent_at: now,
    };
  }

  public async syncReplies(): Promise<{ ok: boolean; replies: InboundReplyMessage[]; message: string }> {
    return {
      ok: true,
      replies: [...this.mockReplies],
      message: `Returned ${this.mockReplies.length} simulated test reply(ies).`,
    };
  }
}

export class EmailProviderRegistry {
  private readonly adapters = new Map<EmailProviderId, EmailProviderAdapter>();
  public readonly zohoOAuthService: ZohoOAuthService;

  constructor(customAdapters?: EmailProviderAdapter[], zohoOAuthService?: ZohoOAuthService) {
    this.zohoOAuthService = zohoOAuthService ?? new ZohoOAuthService();
    const list = customAdapters ?? [
      new ZohoMailOAuthProviderAdapter(this.zohoOAuthService),
      new SmtpEmailProviderAdapter(),
      new MicrosoftGraphEmailProviderAdapter(),
      new GmailDisabledAdapter(),
    ];
    for (const adapter of list) {
      this.adapters.set(adapter.id, adapter);
    }
  }

  public getAdapter(id: EmailProviderId): EmailProviderAdapter | null {
    return this.adapters.get(id) ?? null;
  }

  public listStatuses(): EmailProviderPolicyStatus[] {
    return Array.from(this.adapters.values()).map((a) => a.getPolicyAndStatus());
  }

  public getActiveAdapter(): EmailProviderAdapter | null {
    for (const adapter of this.adapters.values()) {
      const status = adapter.getPolicyAndStatus();
      if (status.enabled && status.configured) {
        return adapter;
      }
    }
    return null;
  }
}
