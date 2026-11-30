import { GoogleGenAI, Type } from '@google/genai';
import { logger } from '../config/logger.ts';
import type {
  GeminiBackendStatus,
  GeminiDiagnosticCode,
  GeminiKeyDiagnostics,
  GenerateDraftRequest,
  GenerateDraftResponse,
  SupportedGeminiModel,
} from '../../shared/types.ts';

export const DEFAULT_GEMINI_MODEL: SupportedGeminiModel = 'gemini-4-hydrogen';

export const SUPPORTED_GEMINI_MODELS: GeminiBackendStatus['supported_models'] = [
  {
    id: 'gemini-4-hydrogen',
    label: 'Gemini 4 Hydrogen (Default)',
    tier: 'free_tier_supported',
    description: 'Recommended general-purpose Gemini model for accurate, grounded personalized outreach drafting.',
  },
  {
    id: 'gemini-3.1-flash-lite',
    label: 'Gemini 3.1 Flash-Lite',
    tier: 'free_tier_supported',
    description: 'Fast, lightweight Gemini model optimized for high-volume batch draft generation.',
  },
];

export class GeminiPersonalizationError extends Error {
  public readonly status: number;
  public readonly diagnosticCode: GeminiDiagnosticCode;
  public readonly correctiveAction: string;
  public readonly isRetryable: boolean;

  constructor(
    message: string,
    opts: {
      status: number;
      diagnosticCode?: GeminiDiagnosticCode;
      correctiveAction?: string;
      isRetryable?: boolean;
    }
  ) {
    super(message);
    this.name = 'GeminiPersonalizationError';
    this.status = opts.status;
    this.diagnosticCode = opts.diagnosticCode ?? 'upstream_error';
    this.correctiveAction =
      opts.correctiveAction ??
      'Check GEMINI_API_KEY in Settings > Secrets and retry Test Gemini Connection.';
    this.isRetryable = Boolean(opts.isRetryable);
  }
}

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

export function getGeminiApiKey(): string | null {
  const raw = process.env.GEMINI_API_KEY;
  if (!raw || raw.trim().length === 0) return null;
  const cleaned = stripWrappingQuotes(raw);
  if (!cleaned || cleaned === 'MY_GEMINI_API_KEY') return null;
  return cleaned;
}

export function getGeminiKeyDiagnostics(): GeminiKeyDiagnostics {
  const key = getGeminiApiKey();
  if (!key) {
    return { configured: false, key_format: 'missing', has_internal_whitespace: false };
  }
  let keyFormat: GeminiKeyDiagnostics['key_format'] = 'unknown';
  if (/^AIza[0-9A-Za-z_-]{20,}$/.test(key)) {
    keyFormat = 'standard_google_api_key';
  } else if (key.startsWith('AQ.')) {
    keyFormat = 'aq_express_or_vertex_token';
  } else if (key.startsWith('ya29.')) {
    keyFormat = 'oauth_access_token';
  }
  return {
    configured: true,
    key_format: keyFormat,
    has_internal_whitespace: /\s/.test(key),
  };
}

export function getGeminiBackendStatus(): GeminiBackendStatus {
  const diagnostics = getGeminiKeyDiagnostics();
  const configured = diagnostics.configured;
  let notice =
    'GEMINI_API_KEY is not configured in server environment secrets. Select a Gemini Developer API key in Settings > Secrets to enable live draft generation.';

  if (configured) {
    if (diagnostics.key_format === 'oauth_access_token') {
      notice =
        'GEMINI_API_KEY appears to be a Google OAuth access token rather than a Gemini Developer API key. Select a valid Gemini API key in Settings > Secrets.';
    } else if (diagnostics.key_format === 'aq_express_or_vertex_token') {
      notice =
        'GEMINI_API_KEY is configured (AQ. key detected). Click "Test Gemini Connection" to verify live model access.';
    } else {
      notice =
        'GEMINI_API_KEY is configured on the backend server. Click "Test Gemini Connection" to verify live model access.';
    }
  }

  return {
    gemini_api_configured: configured,
    key_diagnostics: diagnostics,
    supported_models: SUPPORTED_GEMINI_MODELS,
    default_model: DEFAULT_GEMINI_MODEL,
    notice,
  };
}

function createServerGeminiClient(): GoogleGenAI {
  const apiKey = getGeminiApiKey();
  if (!apiKey) {
    throw new GeminiPersonalizationError(
      'GEMINI_API_KEY is not configured on the backend server. Configure GEMINI_API_KEY in server environment secrets before generating personalized drafts.',
      {
        status: 400,
        diagnosticCode: 'missing_key',
        correctiveAction:
          'Open Settings > Secrets and attach a standard Gemini Developer API key to GEMINI_API_KEY, then apply changes.',
        isRetryable: false,
      }
    );
  }

  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function assessLeadPersonalizationRichness(lead: GenerateDraftRequest['lead']): {
  isSparse: boolean;
  missingSignals: string[];
  availableFacts: string[];
} {
  const missingSignals: string[] = [];
  const availableFacts: string[] = [];

  if (lead.channel_name) availableFacts.push(`Channel name: ${lead.channel_name}`);
  if (lead.niche) availableFacts.push(`Target niche: ${lead.niche}`);
  if (!lead.hidden_subscriber_count && lead.subscriber_count !== null) {
    availableFacts.push(`Public subscriber count: ${lead.subscriber_count.toLocaleString()}`);
  }
  if (lead.video_count > 0) {
    availableFacts.push(`Public video count: ${lead.video_count.toLocaleString()}`);
  }
  if (lead.recent_long_form_videos > 0) {
    availableFacts.push(`Recent long-form videos detected: ${lead.recent_long_form_videos}`);
  }

  const hasSubstantiveDescription = lead.description.trim().length >= 50;
  if (hasSubstantiveDescription) {
    availableFacts.push('Public channel description available');
  } else {
    missingSignals.push('channel description is empty or very short');
  }

  const hasRecentVideos = lead.recent_video_titles.length > 0;
  if (hasRecentVideos) {
    availableFacts.push(`${lead.recent_video_titles.length} recent video title(s) analyzed`);
  } else {
    missingSignals.push('no recent video titles were fetched');
  }

  const hasWebsiteSummary = lead.public_business_summary.trim().length >= 30;
  if (hasWebsiteSummary) {
    availableFacts.push('Official website public summary available');
  } else if (lead.official_website_url) {
    availableFacts.push(`Official website listed: ${lead.official_website_url}`);
  } else {
    missingSignals.push('no official website summary available');
  }

  // Lead is sparse if it lacks all three qualitative context sources
  const isSparse = !hasSubstantiveDescription && !hasRecentVideos && !hasWebsiteSummary;
  return { isSparse, missingSignals, availableFacts };
}

function buildPersonalizationPrompt(request: GenerateDraftRequest): string {
  const { lead, business_website } = request;
  const tone = request.tone ?? 'professional';
  const subInfo =
    lead.hidden_subscriber_count || lead.subscriber_count === null
      ? 'Hidden / unavailable'
      : `${lead.subscriber_count.toLocaleString()} subscribers`;

  const websiteInstruction =
    business_website && business_website.trim().length > 0
      ? `You may optionally mention Devzk's configured business website (${business_website.trim()}) in the closing or signature.`
      : `Do NOT mention, guess, or invent any website URL for Devzk (none is configured).`;

  const videoSection =
    lead.recent_video_titles.length > 0
      ? lead.recent_video_titles
          .map((title, idx) => {
            const desc = lead.recent_video_descriptions[idx]
              ? ` — Snippet: ${lead.recent_video_descriptions[idx].slice(0, 180)}`
              : '';
            return `  ${idx + 1}. "${title}"${desc}`;
          })
          .join('\n')
      : '  None provided (do NOT claim you watched a specific video).';

  return `You are writing a concise, respectful, genuinely personalized B2B outreach email draft and a polite short follow-up draft for **Devzk**, a professional video editing and content repurposing business for YouTube creators.

REQUESTED TONE: ${tone.toUpperCase()} (options: professional, friendly, direct, premium, concise).

STRICT HONESTY & QUALITY RULES:
1. Base EVERY claim strictly on the verified public lead data below. Never invent facts, metrics, revenue, budgets, or channel details.
2. NEVER claim to have watched a specific video unless its title/description is explicitly provided below — and even then, only reference the topic factually without fabricating scene details.
3. ${websiteInstruction}
4. Sound human, specific, and respectful. Avoid generic AI filler, excessive flattery, fake compliments, hype ("guaranteed viral", "10x overnight", "hope this finds you well"), or pushy sales pitches.
5. Keep the initial email concise (110–170 words) with clear paragraphs.
6. Also generate a short, polite follow-up email (50–85 words) that references the original note without repeating it verbatim, adds a fresh angle, and includes a respectful opt-out line.
7. If the provided public data is sparse (e.g., short/empty description, no recent video titles, no website summary), set needs_manual_personalization to true, keep the draft honest and non-fabricated, and explain clearly in personalization_notes what the sender should verify before sending.

VERIFIED PUBLIC LEAD DATA:
- Channel Name: ${lead.channel_name}
- Channel URL: ${lead.channel_url}
- Niche: ${lead.niche}
- Audience Size: ${subInfo}
- Total Public Videos: ${lead.video_count}
- Recent Long-Form Videos Detected: ${lead.recent_long_form_videos}
- Official Website: ${lead.official_website_url ?? 'Not found'}
- Public Website / Business Summary: ${lead.public_business_summary || 'None available'}
- Channel Description: ${lead.description.slice(0, 1200) || 'None available'}
- Recent Public Video Titles & Snippets:
${videoSection}

Return a valid JSON object matching the schema exactly.`;
}

const DRAFT_RESPONSE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    subject: { type: Type.STRING, description: 'Clear, non-spammy email subject line (under 90 chars).' },
    greeting: { type: Type.STRING, description: 'Short natural greeting.' },
    opening: { type: Type.STRING, description: '1-2 sentence personalized opening grounded in verified public lead info.' },
    observation: { type: Type.STRING, description: '1-2 sentence specific, factual observation about their content focus or business offering.' },
    editing_opportunity: { type: Type.STRING, description: '1-2 sentence concrete, non-fabricated video editing or short-form repurposing opportunity.' },
    service_intro: { type: Type.STRING, description: '1-2 sentence concise introduction to Devzk video editing & content repurposing.' },
    cta: { type: Type.STRING, description: '1 sentence low-pressure call to action.' },
    closing: { type: Type.STRING, description: 'Brief professional sign-off from Devzk.' },
    followup_subject: { type: Type.STRING, description: 'Short Re: subject line referencing the original email.' },
    followup_body: { type: Type.STRING, description: 'Concise 50-85 word polite follow-up with a clear opt-out option.' },
    needs_manual_personalization: {
      type: Type.BOOLEAN,
      description: 'True if public lead info is sparse and human review/personalization is recommended before sending.',
    },
    personalization_notes: {
      type: Type.STRING,
      description: 'Brief note explaining what verified facts were used or what should be manually reviewed.',
    },
    fact_basis: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description: 'Short list of exact public facts from the input that grounded this email.',
    },
  },
  required: [
    'subject',
    'greeting',
    'opening',
    'observation',
    'editing_opportunity',
    'service_intro',
    'cta',
    'closing',
    'followup_subject',
    'followup_body',
    'needs_manual_personalization',
    'personalization_notes',
    'fact_basis',
  ],
};

export interface GeminiGeneratorDeps {
  generateContentFn?: (params: {
    model: string;
    contents: string;
    config?: Record<string, unknown>;
  }) => Promise<{ text?: string }>;
  sleepFn?: (ms: number) => Promise<void>;
  maxRetries?: number;
}

function extractReadableGeminiMessage(safeMessage: string): string {
  const jsonStart = safeMessage.indexOf('{');
  if (jsonStart !== -1) {
    try {
      const parsed = JSON.parse(safeMessage.slice(jsonStart)) as {
        error?: { code?: number; message?: string; status?: string };
      };
      if (parsed?.error?.message) {
        const prefix = [parsed.error.code, parsed.error.status].filter(Boolean).join(' ');
        return prefix ? `${prefix}: ${parsed.error.message}` : parsed.error.message;
      }
    } catch {
      // Fall back to safeMessage below
    }
  }
  return safeMessage;
}

export function classifyGeminiError(err: unknown): GeminiPersonalizationError {
  if (err instanceof GeminiPersonalizationError) return err;
  const rawMessage = err instanceof Error ? err.message : String(err);
  const key = getGeminiApiKey();
  const safeMessage = key ? rawMessage.split(key).join('[REDACTED]') : rawMessage;

  const statusMatch = safeMessage.match(/\b(400|401|403|404|429|500|502|503|504)\b/);
  const status = statusMatch ? Number.parseInt(statusMatch[1], 10) : 502;
  const isRetryable = status === 429 || status === 500 || status === 502 || status === 503 || status === 504;

  if (safeMessage.includes('ACCESS_TOKEN_TYPE_UNSUPPORTED')) {
    return new GeminiPersonalizationError(
      'Gemini API authentication failed (401 ACCESS_TOKEN_TYPE_UNSUPPORTED): the configured GEMINI_API_KEY is not accepted by the Gemini Developer API (generativelanguage.googleapis.com). This occurs when a Vertex Express/AQ token or unsupported credential type is used instead of a standard Gemini Developer API key (note: a Google AI Pro consumer subscription does not include Gemini API credentials). Check or select a valid Gemini API key in Settings > Secrets.',
      {
        status: 401,
        diagnosticCode: 'unsupported_credential_type',
        correctiveAction:
          'Open Settings > Secrets and select a standard Gemini Developer API key (from Google AI Studio / Google Cloud Generative Language API, starting with AIza...) instead of an AQ. token or consumer account credential.',
        isRetryable: false,
      }
    );
  }
  if (safeMessage.includes('API_KEY_INVALID') || (status === 400 && /api key not valid/i.test(safeMessage))) {
    return new GeminiPersonalizationError(
      'Gemini API key was rejected as invalid (400 API_KEY_INVALID). Check or select a valid Gemini API key in Settings > Secrets.',
      {
        status: 400,
        diagnosticCode: 'invalid_key',
        correctiveAction:
          'Verify or replace GEMINI_API_KEY in Settings > Secrets with a valid Gemini Developer API key and apply changes.',
        isRetryable: false,
      }
    );
  }
  if (status === 429 || safeMessage.includes('RESOURCE_EXHAUSTED')) {
    return new GeminiPersonalizationError(
      'Gemini API quota or rate limit exceeded (429 RESOURCE_EXHAUSTED). Wait briefly and retry, or select a billing-enabled Gemini API key in Settings > Secrets.',
      {
        status: 429,
        diagnosticCode: 'quota_exceeded',
        correctiveAction:
          'Wait for the rate-limit window to reset, switch to gemini-3.1-flash-lite, or select a billing-enabled Gemini API key in Settings > Secrets.',
        isRetryable: true,
      }
    );
  }
  if (status === 403 || safeMessage.includes('PERMISSION_DENIED')) {
    return new GeminiPersonalizationError(
      'Gemini API permission denied (403 PERMISSION_DENIED). Confirm the Generative Language API is enabled for this key in Settings > Secrets.',
      {
        status: 403,
        diagnosticCode: 'permission_denied',
        correctiveAction:
          'Enable the Generative Language API on the Google Cloud project owning GEMINI_API_KEY or select another key in Settings > Secrets.',
        isRetryable: false,
      }
    );
  }
  if (status === 404 || safeMessage.includes('NOT_FOUND')) {
    return new GeminiPersonalizationError(
      'Requested Gemini model was not found or is unavailable for this API key (404 NOT_FOUND).',
      {
        status: 404,
        diagnosticCode: 'model_unavailable',
        correctiveAction:
          'Select an active supported model (gemini-4-hydrogen or gemini-3.1-flash-lite) and verify model access on your API key.',
        isRetryable: false,
      }
    );
  }

  const readable = extractReadableGeminiMessage(safeMessage);
  return new GeminiPersonalizationError(readable, {
    status,
    diagnosticCode: 'upstream_error',
    correctiveAction:
      status === 503
        ? 'Gemini model is experiencing temporary high demand (503). Retry shortly or switch temporarily to gemini-3.1-flash-lite.'
        : 'Review the error detail above, confirm GEMINI_API_KEY in Settings > Secrets, and retry Test Gemini Connection.',
    isRetryable,
  });
}

async function callGeminiWithRetry<T>(params: {
  operation: string;
  model: SupportedGeminiModel;
  deps: GeminiGeneratorDeps;
  defaultMaxRetries: number;
  fn: (callGenerate: NonNullable<GeminiGeneratorDeps['generateContentFn']>) => Promise<T>;
}): Promise<T> {
  const sleepFn = params.deps.sleepFn ?? defaultSleep;
  const maxRetries = params.deps.maxRetries ?? params.defaultMaxRetries;
  const callGenerate: NonNullable<GeminiGeneratorDeps['generateContentFn']> =
    params.deps.generateContentFn ??
    (async (genParams) => {
      const ai = createServerGeminiClient();
      return ai.models.generateContent(genParams);
    });

  let attempt = 0;
  while (true) {
    attempt += 1;
    try {
      return await params.fn(callGenerate);
    } catch (err) {
      const classified = classifyGeminiError(err);
      if (classified.isRetryable && attempt <= maxRetries) {
        const baseDelayMs = 500 * Math.pow(2, attempt - 1);
        const delayMs = Math.round(baseDelayMs * (0.75 + Math.random() * 0.5));
        logger.warn(`Transient Gemini API error during ${params.operation}; retrying`, {
          model: params.model,
          attempt,
          delayMs,
          error: classified.message,
        });
        await sleepFn(delayMs);
        continue;
      }
      throw classified;
    }
  }
}

export async function testGeminiConnection(
  model: SupportedGeminiModel = DEFAULT_GEMINI_MODEL,
  deps: GeminiGeneratorDeps = {}
): Promise<{ ok: boolean; model: string; message: string; key_diagnostics?: ReturnType<typeof getGeminiKeyDiagnostics> }> {
  return callGeminiWithRetry({
    operation: 'connection check',
    model,
    deps,
    defaultMaxRetries: 1,
    fn: async (callGenerate) => {
      const response = await callGenerate({
        model,
        contents: 'Reply with exactly the word OK.',
      });
      const text = (response.text ?? '').trim();
      if (!text) {
        throw new GeminiPersonalizationError('Gemini API returned an empty response.', {
          status: 502,
          isRetryable: true,
        });
      }
      return {
        ok: true,
        model,
        message: `Connected to Gemini API (${model}). Response verified.`,
        key_diagnostics: getGeminiKeyDiagnostics(),
      };
    },
  });
}

export async function generatePersonalizedDraft(
  request: GenerateDraftRequest,
  deps: GeminiGeneratorDeps = {}
): Promise<GenerateDraftResponse> {
  const model: SupportedGeminiModel =
    request.model === 'gemini-3.1-flash-lite' ? 'gemini-3.1-flash-lite' : 'gemini-4-hydrogen';
  const tone = request.tone ?? 'professional';

  const richness = assessLeadPersonalizationRichness(request.lead);
  const prompt = buildPersonalizationPrompt(request);

  // Per Gemini SDK rules: do NOT pass temperature/topP/topK/thinkingBudget to gemini-4-hydrogen
  const config: Record<string, unknown> = {
    responseMimeType: 'application/json',
    responseSchema: DRAFT_RESPONSE_SCHEMA,
  };

  try {
    return await callGeminiWithRetry({
      operation: 'draft generation',
      model,
      deps,
      defaultMaxRetries: 2,
      fn: async (callGenerate) => {
        const response = await callGenerate({
          model,
          contents: prompt,
          config,
        });

        const rawText = (response.text ?? '').trim();
        if (!rawText) {
          throw new GeminiPersonalizationError(
            'Gemini API returned an empty draft response.',
            { status: 502, isRetryable: true }
          );
        }

        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(rawText) as Record<string, unknown>;
        } catch {
          throw new GeminiPersonalizationError(
            'Gemini API returned malformed JSON for the personalized draft.',
            { status: 502, isRetryable: true }
          );
        }

        const subject = String(parsed.subject ?? '').trim().slice(0, 220);
        const greeting = String(parsed.greeting ?? '').trim().slice(0, 180);
        const opening = String(parsed.opening ?? '').trim().slice(0, 900);
        const observation = String(parsed.observation ?? '').trim().slice(0, 1200);
        const editingOpportunity = String(parsed.editing_opportunity ?? '').trim().slice(0, 1200);
        const serviceIntro = String(parsed.service_intro ?? '').trim().slice(0, 900);
        const cta = String(parsed.cta ?? '').trim().slice(0, 500);
        const closing = String(parsed.closing ?? '').trim().slice(0, 350);
        const followupSubject =
          String(parsed.followup_subject ?? '').trim().slice(0, 220) || `Re: ${subject}`.slice(0, 220);
        const followupBody =
          String(parsed.followup_body ?? '').trim().slice(0, 3800) ||
          `Hi ${request.lead.channel_name} team,\n\nWanted to briefly follow up on my note above in case it got buried. Happy to share a short editing/repurposing example tailored to your channel if helpful.\n\nIf you prefer not to hear from me again, just reply "unsubscribe" and I will remove you immediately.\n\nBest,\nDevzk`;

        if (!subject || !opening || !serviceIntro) {
          throw new GeminiPersonalizationError(
            'Gemini API returned an incomplete outreach draft (missing required sections).',
            { status: 502, isRetryable: true }
          );
        }

        const body = [greeting, opening, observation, editingOpportunity, serviceIntro, cta, closing]
          .filter((part) => part.length > 0)
          .join('\n\n')
          .slice(0, 5800);

        const modelFlaggedManual = Boolean(parsed.needs_manual_personalization);
        const needsManual = modelFlaggedManual || richness.isSparse;

        const modelNotes = String(parsed.personalization_notes ?? '').trim();
        const sparseNotice = richness.isSparse
          ? `Sparse public data detected (${richness.missingSignals.join('; ')}); review and personalize manually before outreach.`
          : '';
        const personalizationNotes = [modelNotes, sparseNotice]
          .filter(Boolean)
          .join(' ')
          .slice(0, 950);

        const factBasisRaw = Array.isArray(parsed.fact_basis)
          ? parsed.fact_basis.map((item) => String(item).trim().slice(0, 320)).filter(Boolean)
          : [];
        const factBasis = (factBasisRaw.length > 0 ? factBasisRaw : richness.availableFacts).slice(0, 12);

        return {
          model_used: model,
          tone,
          subject,
          greeting,
          opening,
          observation,
          editing_opportunity: editingOpportunity,
          service_intro: serviceIntro,
          cta,
          closing,
          body,
          followup_subject: followupSubject,
          followup_body: followupBody,
          needs_manual_personalization: needsManual,
          personalization_notes: personalizationNotes || 'Grounded in verified public channel metadata.',
          fact_basis: factBasis,
        };
      },
    });
  } catch (err) {
    const classified = classifyGeminiError(err);
    logger.error('Gemini personalized draft generation failed', {
      model,
      status: classified.status,
      error: classified.message,
    });
    throw classified;
  }
}

const VALID_REPLY_CLASSIFICATIONS = new Set([
  'Interested',
  'Wants Pricing',
  'Wants Portfolio',
  'Wants More Information',
  'Not Interested',
  'Not Now',
  'Meeting Request',
  'Unsubscribe',
  'Out of Office',
  'Unclear',
]);

export function getAutomationRulesForReply(classification: string): {
  should_stop_followups: boolean;
  should_suppress: boolean;
  suggested_crm_stage: import('../../shared/types.ts').CrmStage;
} {
  switch (classification) {
    case 'Unsubscribe':
      return { should_stop_followups: true, should_suppress: true, suggested_crm_stage: 'Do Not Contact' };
    case 'Not Interested':
      return { should_stop_followups: true, should_suppress: false, suggested_crm_stage: 'Lost' };
    case 'Meeting Request':
      return { should_stop_followups: true, should_suppress: false, suggested_crm_stage: 'Meeting Scheduled' };
    case 'Interested':
    case 'Wants Pricing':
    case 'Wants Portfolio':
    case 'Wants More Information':
      return { should_stop_followups: true, should_suppress: false, suggested_crm_stage: 'Interested' };
    case 'Not Now':
    case 'Out of Office':
    case 'Unclear':
    default:
      return { should_stop_followups: true, should_suppress: false, suggested_crm_stage: 'Replied' };
  }
}

const REPLY_CLASSIFICATION_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    classification: {
      type: Type.STRING,
      description:
        'Exactly one of: Interested, Wants Pricing, Wants Portfolio, Wants More Information, Not Interested, Not Now, Meeting Request, Unsubscribe, Out of Office, Unclear.',
    },
    confidence: {
      type: Type.NUMBER,
      description: 'Confidence score from 0 to 100.',
    },
    summary: {
      type: Type.STRING,
      description: '1-2 sentence factual summary of the prospect reply.',
    },
    suggested_reply_subject: {
      type: Type.STRING,
      description: 'Suggested reply subject line for human review.',
    },
    suggested_reply_body: {
      type: Type.STRING,
      description: 'Polite, helpful suggested response draft for human approval (never sent automatically). If Unsubscribe or Not Interested, draft a brief respectful acknowledgement only.',
    },
  },
  required: [
    'classification',
    'confidence',
    'summary',
    'suggested_reply_subject',
    'suggested_reply_body',
  ],
};

export async function classifyAndSuggestReply(
  request: import('../../shared/types.ts').ClassifyReplyRequest,
  deps: GeminiGeneratorDeps = {}
): Promise<import('../../shared/types.ts').ClassifyReplyResponse> {
  const model: SupportedGeminiModel =
    request.model === 'gemini-3.1-flash-lite' ? 'gemini-3.1-flash-lite' : 'gemini-4-hydrogen';

  const websiteNote = request.business_website
    ? `Devzk configured business website: ${request.business_website}.`
    : 'Do NOT invent any website URL or pricing numbers for Devzk.';

  const prompt = `Classify this incoming email reply from YouTube creator "${request.channel_name}" and draft a polite suggested response for human approval (the response will NEVER be auto-sent).

ALLOWED CLASSIFICATIONS (pick exactly one):
Interested | Wants Pricing | Wants Portfolio | Wants More Information | Not Interested | Not Now | Meeting Request | Unsubscribe | Out of Office | Unclear

RULES:
- ${websiteNote}
- Never fabricate pricing, portfolio links, or meeting times that are not provided.
- If the reply asks to stop emailing or unsubscribe, classify as "Unsubscribe".

ORIGINAL OUTREACH SUBJECT: ${request.original_subject}
ORIGINAL OUTREACH BODY:
${request.original_body.slice(0, 1200)}

INCOMING REPLY SUBJECT: ${request.reply_subject}
INCOMING REPLY CONTENT:
${request.reply_content.slice(0, 2500)}

Return JSON matching the schema exactly.`;

  return callGeminiWithRetry({
    operation: 'reply classification',
    model,
    deps,
    defaultMaxRetries: 2,
    fn: async (callGenerate) => {
      const response = await callGenerate({
        model,
        contents: prompt,
        config: {
          responseMimeType: 'application/json',
          responseSchema: REPLY_CLASSIFICATION_SCHEMA,
        },
      });

      const rawText = (response.text ?? '').trim();
      if (!rawText) {
        throw new GeminiPersonalizationError('Gemini API returned an empty reply classification.', {
          status: 502,
          isRetryable: true,
        });
      }

      const parsed = JSON.parse(rawText) as Record<string, unknown>;
      const rawClass = String(parsed.classification ?? 'Unclear').trim();
      const classification = (
        VALID_REPLY_CLASSIFICATIONS.has(rawClass) ? rawClass : 'Unclear'
      ) as import('../../shared/types.ts').ReplyClassification;
      const confidence = Math.max(0, Math.min(100, Math.round(Number(parsed.confidence ?? 75))));
      const rules = getAutomationRulesForReply(classification);

      return {
        model_used: model,
        classification,
        confidence,
        summary: String(parsed.summary ?? 'Reply classified by Gemini.').trim().slice(0, 950),
        should_stop_followups: rules.should_stop_followups,
        should_suppress: rules.should_suppress,
        suggested_crm_stage: rules.suggested_crm_stage,
        suggested_reply_subject:
          String(parsed.suggested_reply_subject ?? `Re: ${request.reply_subject}`).trim().slice(0, 220),
        suggested_reply_body: String(parsed.suggested_reply_body ?? '').trim().slice(0, 5800),
      };
    },
  });
}
