import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  ChannelRecord,
  CrmActivityRecord,
  EmailResearchRecord,
  PersonalizedDraftRecord,
  ReplyRecord,
  ResearchExportRow,
  SendingQueueItemRecord,
  SuppressionRecord,
} from '../shared/types.ts';
import {
  ControlledTestEmailProviderAdapter,
  EmailProviderRegistry,
  GmailDisabledAdapter,
  isZohoSmtpHost,
  MicrosoftGraphEmailProviderAdapter,
  SmtpEmailProviderAdapter,
} from '../server/integrations/emailProviders.ts';
import { createApiRouter } from '../server/routes/api.ts';
import { computeOutreachAnalytics } from '../server/services/analyticsService.ts';
import {
  clearResearchCache,
  executeLeadEmailResearch,
} from '../server/services/emailDiscoveryService.ts';
import {
  extractCandidateWebsiteUrls,
  extractContactCandidateLinks,
  extractPublicBusinessSummary,
  extractPublicEmailsFromContent,
} from '../server/services/emailExtractionService.ts';
import {
  isDisposableEmailDomain,
  isValidEmailSyntax,
  rankValidatedEmails,
  validateEmailCandidate,
} from '../server/services/emailValidationService.ts';
import {
  generateResearchLeadsCsv,
  generateResearchLeadsExcelBuffer,
} from '../server/services/exportService.ts';
import {
  assessLeadPersonalizationRichness,
  classifyAndSuggestReply,
  generatePersonalizedDraft,
  getAutomationRulesForReply,
} from '../server/services/geminiPersonalizationService.ts';
import { evaluateProspectQualification } from '../server/services/prospectQualificationService.ts';
import {
  DurableSendingScheduler,
  isWithinSendingWindow,
} from '../server/services/sendingSchedulerService.ts';
import {
  appendCompliantOptOutFooter,
  createSignedUnsubscribeToken,
  hashEmailForDocId,
  normalizeEmail,
  verifySignedUnsubscribeToken,
} from '../server/services/suppressionService.ts';
import {
  assertSafePublicDestination,
  isPathAllowedByRobots,
  parseRobotsTxt,
  WebsiteResearchService,
} from '../server/services/websiteResearchService.ts';

function makeTempStatePath(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `devzk-${prefix}-`));
  return path.join(dir, 'scheduler-state.json');
}

function makeSampleChannel(overrides: Partial<ChannelRecord> = {}): ChannelRecord {
  const nowIso = new Date().toISOString();
  return {
    id: 'uid_test_UC_DEMO_001',
    ownerId: 'uid_test',
    youtube_channel_id: 'UC_DEMO_001',
    channel_name: 'Atlas Tech Breakdown',
    channel_url: 'https://www.youtube.com/channel/UC_DEMO_001',
    custom_url: '@atlastech',
    description:
      'Weekly deep dives into SaaS architecture, coding workflows, and sponsorships. Business inquiries & official site: https://atlastech.example.com',
    subscriber_count: 85_000,
    hidden_subscriber_count: false,
    video_count: 142,
    view_count: 6_200_000,
    reported_country: 'US',
    location_evidence_type: 'channel_reported_country',
    location_evidence: {
      type: 'channel_reported_country',
      reported_country: 'US',
      stated_business_location: 'Austin, TX',
      search_context_country: 'US',
      search_context_cities: ['Austin'],
      summary: 'Channel reports US and lists Austin, TX in description.',
    },
    channel_created_at: '2021-03-10T00:00:00.000Z',
    last_upload_date: new Date(Date.now() - 4 * 24 * 60 * 60 * 1000).toISOString(),
    recent_long_form_videos: 8,
    avg_recent_video_duration_sec: 980,
    niche: 'Tech & SaaS',
    relevance_score: 78,
    score_explanation: {
      total: 78,
      max_score: 100,
      niche_relevance: { points: 25, max: 30, reason: 'Matches tech niche.' },
      keyword_hashtag_relevance: {
        points: 16,
        max: 20,
        reason: 'Matches keywords.',
        matched_terms: ['saas', 'coding'],
      },
      subscriber_match: { points: 13, max: 15, reason: 'Within target subscriber range.' },
      activity: { points: 12, max: 15, reason: 'Active weekly uploads.' },
      long_form_opportunity: { points: 12, max: 20, reason: 'Strong long-form format.' },
    },
    discovery_source: 'youtube_api_v3',
    research_status: 'discovered',
    public_website_url: 'https://atlastech.example.com',
    previously_contacted: false,
    do_not_contact: false,
    crm_stage: 'New Lead',
    qualification_score: 78,
    lead_category: 'Good Potential',
    qualification_breakdown: null,
    crm_notes: '',
    matched_subscriber_filter: true,
    campaign_ids: ['camp_tech_01'],
    discovered_at: nowIso,
    last_updated_at: nowIso,
    ...overrides,
  };
}

function makeSampleResearch(channel: ChannelRecord, overrides: Partial<EmailResearchRecord> = {}): EmailResearchRecord {
  const nowIso = new Date().toISOString();
  return {
    id: channel.id,
    ownerId: channel.ownerId ?? 'uid_test',
    channelDocId: channel.id,
    youtube_channel_id: channel.youtube_channel_id,
    channel_name: channel.channel_name,
    official_website_url: 'https://atlastech.example.com',
    contact_page_urls: ['https://atlastech.example.com/contact'],
    public_business_summary: 'Independent software engineering YouTube media studio.',
    recent_video_titles: [
      'Why Monorepos Fail at 50 Engineers',
      'Postgres Indexing Explained in 14 Minutes',
    ],
    recent_video_descriptions: [
      'Deep dive into monorepo build tooling and team boundaries.',
    ],
    primary_email: 'partners@atlastech.example.com',
    primary_email_source_url: 'https://atlastech.example.com/contact',
    primary_email_source_type: 'official_website',
    primary_validation_status: 'MX Available',
    emails_found_count: 1,
    sources_checked: ['youtube_description', 'official_website', 'contact_page'],
    research_progress: 'completed',
    retry_count: 0,
    error_message: null,
    research_notes: 'Public business email found on contact page.',
    last_researched_at: nowIso,
    created_at: nowIso,
    updated_at: nowIso,
    ...overrides,
  };
}

function makeDraftLeadPayload(overrides: Partial<Parameters<typeof generatePersonalizedDraft>[0]['lead']> = {}) {
  return {
    channel_name: 'Atlas Tech Breakdown',
    channel_url: 'https://www.youtube.com/channel/UC_DEMO_001',
    niche: 'Tech & SaaS',
    subscriber_count: 85_000,
    hidden_subscriber_count: false,
    video_count: 142,
    recent_long_form_videos: 8,
    avg_recent_video_duration_sec: 980,
    description: 'Weekly SaaS architecture breakdowns and founder interviews.',
    official_website_url: 'https://atlastech.example.com',
    public_business_summary: 'Independent software media studio.',
    recent_video_titles: ['Why Monorepos Fail at 50 Engineers'],
    recent_video_descriptions: ['Deep dive into monorepo architecture.'],
    primary_email: 'partners@atlastech.example.com',
    ...overrides,
  };
}

const tempFilesToClean: string[] = [];

afterEach(() => {
  clearResearchCache();
  while (tempFilesToClean.length > 0) {
    const f = tempFilesToClean.pop();
    if (f) {
      try {
        fs.rmSync(path.dirname(f), { recursive: true, force: true });
      } catch {
        // ignore cleanup error
      }
    }
  }
});

// ============================================================================
// A. UNIT TESTS
// ============================================================================

describe('Phase 2 & 3 — A. Unit Tests', () => {
  it('normalizes emails, extracts explicit public emails, ignores placeholder/asset strings, and never guesses addresses', () => {
    expect(normalizeEmail('  Partnerships@AtlasTech.COM ')).toBe('partnerships@atlastech.com');
    expect(hashEmailForDocId('Partnerships@AtlasTech.COM')).toBe(
      hashEmailForDocId('partnerships@atlastech.com')
    );

    const html = `
      <html>
        <head><title>Atlas Tech Studio</title></head>
        <body>
          <img src="banner@2x.png" />
          <p>Placeholder: test@example.com or noreply@youtube.com</p>
          <a href="mailto:sponsorships@atlastech.io?subject=Collab">Business Inquiries</a>
          <p>Also reach our producer at hello@atlastech.io</p>
        </body>
      </html>
    `;

    const hits = extractPublicEmailsFromContent({
      content: html,
      sourceType: 'official_website',
      sourceUrl: 'https://atlastech.io/contact',
      isHtml: true,
    });

    const found = hits.map((h) => h.email.toLowerCase());
    expect(found).toContain('sponsorships@atlastech.io');
    expect(found).toContain('hello@atlastech.io');
    expect(found).not.toContain('banner@2x.png');
    expect(found).not.toContain('test@example.com');
    expect(found).not.toContain('noreply@youtube.com');

    // No email on page => empty array (never fabricated/guessed)
    const noEmailHits = extractPublicEmailsFromContent({
      content: '<p>Follow us on YouTube for weekly founder breakdowns!</p>',
      sourceType: 'official_website',
      sourceUrl: 'https://noemailcreator.io',
      isHtml: true,
    });
    expect(noEmailHits).toEqual([]);
  });

  it('extracts official website URLs, contact candidate links, and public business summaries', () => {
    const urls = extractCandidateWebsiteUrls(
      'Check out https://twitter.com/creator and our studio at https://atlastech.io/work and https://instagram.com/creator'
    );
    expect(urls).toEqual(['https://atlastech.io/work']);

    const contactLinks = extractContactCandidateLinks(
      `<html><body>
        <a href="/about">About Us</a>
        <a href="/contact">Contact</a>
        <a href="/privacy-policy">Privacy</a>
        <a href="https://external-sponsor.com/contact">External</a>
      </body></html>`,
      'https://atlastech.io'
    );
    expect(contactLinks).toContain('https://atlastech.io/contact');
    expect(contactLinks).toContain('https://atlastech.io/about');
    expect(contactLinks.some((u) => u.includes('external-sponsor.com'))).toBe(false);

    const summary = extractPublicBusinessSummary(
      '<html><head><title>Atlas Tech</title><meta name="description" content="Independent engineering media studio producing weekly software deep dives." /></head><body></body></html>'
    );
    expect(summary).toContain('Atlas Tech');
    expect(summary).toContain('engineering media studio');
  });

  it('runs 6-stage email validation (valid/MX, invalid syntax, disposable, duplicate) and ranks official-domain emails above free webmail', async () => {
    expect(isValidEmailSyntax('valid.person@studio.io')).toBe(true);
    expect(isValidEmailSyntax('bad@@studio')).toBe(false);
    expect(isDisposableEmailDomain('mailinator.com')).toBe(true);

    const mockMx = async (domain: string) => {
      if (domain === 'atlastech.io' || domain === 'gmail.com') {
        return [{ exchange: `mx.${domain}`, priority: 10 }];
      }
      if (domain === 'nomx-invalid-domain.invalid') {
        throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' });
      }
      return [];
    };

    const validBusiness = await validateEmailCandidate(
      {
        email: 'alex@atlastech.io',
        email_normalized: 'alex@atlastech.io',
        source_type: 'official_website',
        source_url: 'https://atlastech.io/contact',
        context_snippet: 'Found via mailto on contact page.',
        is_mailto: true,
        discovery_timestamp: '2026-11-01T00:00:00.000Z',
      },
      { officialWebsiteHost: 'atlastech.io', mxResolver: mockMx }
    );
    expect(validBusiness.validation_status).toBe('MX Available');
    expect(validBusiness.mx_available).toBe(true);

    const freeGmail = await validateEmailCandidate(
      {
        email: 'atlastechcreator@gmail.com',
        email_normalized: 'atlastechcreator@gmail.com',
        source_type: 'youtube',
        source_url: 'https://www.youtube.com/channel/UC_DEMO_001',
        context_snippet: 'Found in YouTube description.',
        is_mailto: false,
        discovery_timestamp: '2026-11-01T00:00:00.000Z',
      },
      { officialWebsiteHost: 'atlastech.io', mxResolver: mockMx }
    );
    expect(freeGmail.validation_status).toBe('MX Available');

    const disposable = await validateEmailCandidate(
      {
        email: 'temp@mailinator.com',
        email_normalized: 'temp@mailinator.com',
        source_type: 'youtube',
        source_url: 'https://www.youtube.com/channel/UC_DEMO_001',
        context_snippet: 'Disposable test.',
        is_mailto: false,
        discovery_timestamp: '2026-11-01T00:00:00.000Z',
      },
      { mxResolver: mockMx }
    );
    expect(disposable.validation_status).toBe('Invalid');
    expect(disposable.is_disposable).toBe(true);

    const noMx = await validateEmailCandidate(
      {
        email: 'ghost@nomx-invalid-domain.invalid',
        email_normalized: 'ghost@nomx-invalid-domain.invalid',
        source_type: 'official_website',
        source_url: 'https://nomx-invalid-domain.invalid',
        context_snippet: 'No MX test.',
        is_mailto: false,
        discovery_timestamp: '2026-11-01T00:00:00.000Z',
      },
      { mxResolver: mockMx }
    );
    expect(['Invalid', 'Needs Review']).toContain(noMx.validation_status);
    expect(noMx.mx_available).toBe(false);

    const badSyntax = await validateEmailCandidate(
      {
        email: 'bad@@studio',
        email_normalized: 'bad@@studio',
        source_type: 'official_website',
        source_url: 'https://atlastech.io',
        context_snippet: 'Bad syntax test.',
        is_mailto: false,
        discovery_timestamp: '2026-11-01T00:00:00.000Z',
      },
      { mxResolver: mockMx }
    );
    expect(badSyntax.validation_status).toBe('Invalid');

    const duplicate = await validateEmailCandidate(
      {
        email: 'alex@atlastech.io',
        email_normalized: 'alex@atlastech.io',
        source_type: 'official_website',
        source_url: 'https://atlastech.io/contact',
        context_snippet: 'Duplicate test.',
        is_mailto: true,
        discovery_timestamp: '2026-11-01T00:00:00.000Z',
      },
      { existingWorkspaceEmails: new Set(['alex@atlastech.io']), mxResolver: mockMx }
    );
    expect(duplicate.is_duplicate).toBe(true);

    const ranked = rankValidatedEmails([freeGmail, validBusiness, disposable]);
    expect(ranked[0].email_normalized).toBe('alex@atlastech.io');
    expect(ranked[ranked.length - 1].email_normalized).toBe('temp@mailinator.com');
  });

  it('computes explainable 0-100 prospect qualification scores, respects custom weights, and enforces Do Not Contact override', () => {
    const channel = makeSampleChannel();
    const research = makeSampleResearch(channel);

    const result = evaluateProspectQualification({ channel, research });
    expect(result.overall_score).toBeGreaterThanOrEqual(75);
    expect(result.overall_score).toBeLessThanOrEqual(100);
    expect(result.category).toBe('High Priority');
    expect(result.factors).toHaveLength(8);
    expect(result.supporting_evidence.length).toBeGreaterThan(0);

    // Custom weights emphasizing contact availability when no email exists lowers the score
    const noEmailResult = evaluateProspectQualification({
      channel: makeSampleChannel({ subscriber_count: 1_500, public_website_url: null }),
      research: null,
      weights: { contact_availability: 45, research_evidence: 30 },
    });
    expect(noEmailResult.overall_score).toBeLessThan(result.overall_score);
    expect(noEmailResult.missing_information.length).toBeGreaterThan(0);

    // Suppressed lead => immediate Do Not Contact category
    const suppressedResult = evaluateProspectQualification({
      channel,
      research,
      isSuppressed: true,
    });
    expect(suppressedResult.category).toBe('Do Not Contact');
    expect(suppressedResult.recommended_next_action.toLowerCase()).toContain('do not contact');
  });

  it('validates Gemini draft personalization grounding, sparse-data flag, and 10-category reply automation rules', async () => {
    const sparseCheck = assessLeadPersonalizationRichness(
      makeDraftLeadPayload({
        description: '',
        recent_video_titles: [],
        recent_video_descriptions: [],
        public_business_summary: '',
        official_website_url: null,
      })
    );
    expect(sparseCheck.isSparse).toBe(true);

    const draft = await generatePersonalizedDraft(
      {
        model: 'gemini-4-hydrogen',
        tone: 'direct',
        business_website: 'https://devzk.com',
        lead: makeDraftLeadPayload(),
      },
      {
        generateContentFn: async () => ({
          text: JSON.stringify({
            subject: 'Editing idea for your monorepo breakdowns',
            greeting: 'Hi Atlas Tech Breakdown team,',
            opening: 'I watched "Why Monorepos Fail at 50 Engineers" earlier today.',
            observation:
              'Your architecture diagrams pack a ton of value into long-form breakdowns.',
            editing_opportunity:
              'Tighter visual pacing and short-form vertical clips from each technical walkthrough.',
            service_intro:
              'At Devzk, we help software and tech YouTube creators edit long-form videos and repurpose them into Shorts.',
            cta: 'Open to seeing a quick 60-second sample edit idea?',
            closing: 'Best,\nDevzk',
            followup_subject: 'Quick follow-up on Atlas Tech Breakdown editing',
            followup_body:
              'Hi Atlas Tech Breakdown team,\n\nFloating this back up in case you want help editing your weekly architecture deep dives.\n\nBest,\nDevzk',
            personalization_notes:
              'Referenced real video "Why Monorepos Fail at 50 Engineers" and SaaS niche.',
            fact_basis: ['Recent video: Why Monorepos Fail at 50 Engineers', 'Niche: Tech & SaaS'],
          }),
        }),
      }
    );

    expect(draft.subject).toContain('monorepo');
    expect(draft.body).toContain('Why Monorepos Fail at 50 Engineers');
    expect(draft.followup_subject).toBeTruthy();
    expect(draft.followup_body).toBeTruthy();
    expect(draft.needs_manual_personalization).toBe(false);

    // Reply classification automation rules
    expect(getAutomationRulesForReply('Interested')).toMatchObject({
      should_stop_followups: true,
      should_suppress: false,
      suggested_crm_stage: 'Interested',
    });
    expect(getAutomationRulesForReply('Unsubscribe')).toMatchObject({
      should_stop_followups: true,
      should_suppress: true,
      suggested_crm_stage: 'Do Not Contact',
    });
    expect(getAutomationRulesForReply('Meeting Request')).toMatchObject({
      should_stop_followups: true,
      should_suppress: false,
      suggested_crm_stage: 'Meeting Scheduled',
    });
  });

  it('creates and verifies HMAC-SHA256 signed unsubscribe tokens, rejects tampered tokens, and enforces sending windows', () => {
    const prevSecret = process.env.UNSUBSCRIBE_SIGNING_SECRET;
    process.env.UNSUBSCRIBE_SIGNING_SECRET = 'test-unsubscribe-hmac-secret-32-chars-ok';
    try {
      const token = createSignedUnsubscribeToken({
        email: 'Creator@AtlasTech.IO',
        campaignId: 'camp_01',
        channelDocId: 'uid_test_UC_DEMO_001',
      });
      const verified = verifySignedUnsubscribeToken(token);
      expect(verified.valid).toBe(true);
      expect(verified.email).toBe('creator@atlastech.io');
      expect(verified.campaignId).toBe('camp_01');

      // Tampered token must fail verification
      const tampered = `${token.slice(0, -4)}XXXX`;
      expect(verifySignedUnsubscribeToken(tampered).valid).toBe(false);

      // Compliant opt-out footer
      const withFooter = appendCompliantOptOutFooter(
        'Hello creator,\n\nQuick note from Devzk.',
        'https://app.devzk.test/api/unsubscribe/abc'
      );
      expect(withFooter.toLowerCase()).toContain('unsubscribe');
      expect(withFooter).toContain('https://app.devzk.test/api/unsubscribe/abc');

      // Sending window checks
      const noonUtc = new Date('2026-06-15T12:00:00.000Z');
      const lateUtc = new Date('2026-06-15T22:00:00.000Z');
      expect(isWithinSendingWindow(noonUtc, 9, 17, 'UTC')).toBe(true);
      expect(isWithinSendingWindow(lateUtc, 9, 17, 'UTC')).toBe(false);
    } finally {
      if (prevSecret === undefined) delete process.env.UNSUBSCRIBE_SIGNING_SECRET;
      else process.env.UNSUBSCRIBE_SIGNING_SECRET = prevSecret;
    }
  });
});

// ============================================================================
// B. INTEGRATION TESTS
// ============================================================================

describe('Phase 2 & 3 — B. Integration Tests', () => {
  it('blocks SSRF private/loopback targets and enforces robots.txt during website & deep public email research', async () => {
    const loopbackCheck = await assertSafePublicDestination('http://127.0.0.1/admin', {
      dnsLookupFn: async () => [{ address: '127.0.0.1', family: 4 }],
    });
    expect(loopbackCheck.safe).toBe(false);

    const metadataCheck = await assertSafePublicDestination(
      'http://169.254.169.254/latest/meta-data',
      {
        dnsLookupFn: async () => [{ address: '169.254.169.254', family: 4 }],
      }
    );
    expect(metadataCheck.safe).toBe(false);

    const rules = parseRobotsTxt('User-agent: *\nDisallow: /private\nAllow: /contact');
    expect(isPathAllowedByRobots('/contact', rules)).toBe(true);
    expect(isPathAllowedByRobots('/private/secret', rules)).toBe(false);

    const fixturePages: Record<string, { status: number; body: string; contentType: string }> = {
      'https://atlastech.io/robots.txt': {
        status: 200,
        body: 'User-agent: *\nAllow: /',
        contentType: 'text/plain',
      },
      'https://atlastech.io': {
        status: 200,
        body: '<html><head><title>Atlas Tech Studio</title><meta name="description" content="Software engineering video studio." /></head><body><a href="/contact">Contact Us</a></body></html>',
        contentType: 'text/html',
      },
      'https://atlastech.io/': {
        status: 200,
        body: '<html><head><title>Atlas Tech Studio</title><meta name="description" content="Software engineering video studio." /></head><body><a href="/contact">Contact Us</a></body></html>',
        contentType: 'text/html',
      },
      'https://atlastech.io/contact': {
        status: 200,
        body: '<html><body><h1>Work With Atlas Tech</h1><a href="mailto:business@atlastech.io">Email Business Team</a></body></html>',
        contentType: 'text/html',
      },
    };

    const mockFetch: typeof fetch = (async (input: string | URL | Request) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const page = fixturePages[url];
      if (!page) {
        return new Response('Not Found', { status: 404 });
      }
      return new Response(page.body, {
        status: page.status,
        headers: { 'content-type': page.contentType },
      });
    }) as typeof fetch;

    const websiteService = new WebsiteResearchService({
      fetchFn: mockFetch,
      dnsLookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
    });

    const result = await executeLeadEmailResearch(
      {
        channel: {
          id: 'uid_test_UC_DEMO_001',
          youtube_channel_id: 'UC_DEMO_001',
          channel_name: 'Atlas Tech Breakdown',
          channel_url: 'https://www.youtube.com/channel/UC_DEMO_001',
          custom_url: '@atlastech',
          description: 'Official site: https://atlastech.io',
          niche: 'Tech & SaaS',
          subscriber_count: 85_000,
          public_website_url: 'https://atlastech.io',
        },
        existing_emails_in_workspace: [],
        enable_public_web_research: false,
        enable_youtube_video_context: false,
        research_depth: 'standard',
      },
      {
        websiteResearchService: websiteService,
        mxResolver: async () => [{ exchange: 'mx.atlastech.io', priority: 10 }],
      }
    );

    expect(result.primary_email).toBe('business@atlastech.io');
    expect(result.primary_validation_status).toBe('MX Available');
    expect(result.contact_page_urls).toContain('https://atlastech.io/contact');
    expect(result.sources_checked.some((s) => s.toLowerCase().includes('atlastech.io') || s.toLowerCase().includes('website'))).toBe(true);
  });

  it('enforces email provider policy: blocks Zoho Mail SMTP, disables Gmail per user preference, and allows ControlledTestEmailProviderAdapter in tests', async () => {
    expect(isZohoSmtpHost('smtp.zoho.com')).toBe(true);
    expect(isZohoSmtpHost('smtppro.zoho.eu')).toBe(true);
    expect(isZohoSmtpHost('mail.devzk.com')).toBe(false);

    // Zoho Mail SMTP blocked via server environment check
    const prevHost = process.env.SMTP_HOST;
    const prevUser = process.env.SMTP_USER;
    const prevPass = process.env.SMTP_PASS;
    const prevFrom = process.env.SMTP_FROM_EMAIL;
    process.env.SMTP_HOST = 'smtp.zoho.com';
    process.env.SMTP_USER = 'ops@devzk.com';
    process.env.SMTP_PASS = 'secret';
    process.env.SMTP_FROM_EMAIL = 'ops@devzk.com';
    try {
      const zohoSmtp = new SmtpEmailProviderAdapter();
      expect(zohoSmtp.getPolicyAndStatus().policy_status).toBe('blocked_by_policy');
      const zohoTest = await zohoSmtp.verifyConnection();
      expect(zohoTest.ok).toBe(false);
      expect(zohoTest.message.toLowerCase()).toContain('zoho');
    } finally {
      if (prevHost === undefined) delete process.env.SMTP_HOST;
      else process.env.SMTP_HOST = prevHost;
      if (prevUser === undefined) delete process.env.SMTP_USER;
      else process.env.SMTP_USER = prevUser;
      if (prevPass === undefined) delete process.env.SMTP_PASS;
      else process.env.SMTP_PASS = prevPass;
      if (prevFrom === undefined) delete process.env.SMTP_FROM_EMAIL;
      else process.env.SMTP_FROM_EMAIL = prevFrom;
    }

    // Gmail explicitly disabled by user
    const gmail = new GmailDisabledAdapter();
    expect(gmail.getPolicyAndStatus().policy_status).toBe('disabled_by_user');
    expect((await gmail.verifyConnection()).ok).toBe(false);

    // MS Graph unconfigured when env absent
    const prevMsToken = process.env.MS_GRAPH_ACCESS_TOKEN;
    const prevMsSender = process.env.MS_GRAPH_SENDER_EMAIL;
    delete process.env.MS_GRAPH_ACCESS_TOKEN;
    delete process.env.MS_GRAPH_SENDER_EMAIL;
    try {
      const msGraph = new MicrosoftGraphEmailProviderAdapter();
      expect(msGraph.getPolicyAndStatus().policy_status).toBe('not_configured');
    } finally {
      if (prevMsToken !== undefined) process.env.MS_GRAPH_ACCESS_TOKEN = prevMsToken;
      if (prevMsSender !== undefined) process.env.MS_GRAPH_SENDER_EMAIL = prevMsSender;
    }

    // Controlled test adapter sends & records deterministically in memory
    const testAdapter = new ControlledTestEmailProviderAdapter('outreach@devzk.test');
    const sendRes = await testAdapter.sendEmail({
      fromAddress: 'outreach@devzk.test',
      to: 'creator@atlastech.io',
      subject: 'Test Subject',
      textBody: 'Hello creator',
      idempotencyKey: 'unit-test-send-1',
    });
    expect(sendRes.ok).toBe(true);
    expect(sendRes.provider_message_id).toBeTruthy();
    expect(testAdapter.sentEnvelopes).toHaveLength(1);
  });

  it('sanitizes formula injection in CSV and generates valid non-empty XLSX export buffers', async () => {
    const rows: ResearchExportRow[] = [
      {
        channel_name: '=CMD() Atlas Tech',
        channel_url: 'https://www.youtube.com/channel/UC_DEMO_001',
        subscriber_count: 85_000,
        hidden_subscriber_count: false,
        niche: 'Tech & SaaS',
        reported_country: 'US',
        location_evidence_summary: 'US',
        official_website_url: 'https://atlastech.io',
        public_business_email: 'partnerships@atlastech.io',
        email_source_url: 'https://atlastech.io/contact',
        validation_status: 'MX Available',
        research_status: 'completed',
        draft_subject: '+HYPERLINK("http://evil")',
        draft_body: 'Hi Atlas Tech team',
        qualification_score: 88,
        lead_category: 'High Priority',
        crm_stage: 'Interested',
        outreach_status: 'replied',
        reply_classification: 'Interested',
      },
    ];

    const csv = generateResearchLeadsCsv(rows);
    expect(csv).toContain("'=CMD() Atlas Tech");
    expect(csv).toContain("'+HYPERLINK");
    expect(csv).toContain('Qualification Score');
    expect(csv).toContain('High Priority');

    const xlsx = await generateResearchLeadsExcelBuffer(rows);
    expect(Buffer.isBuffer(xlsx)).toBe(true);
    expect(xlsx.length).toBeGreaterThan(2000);
    // ZIP/XLSX magic bytes PK\x03\x04
    expect(xlsx[0]).toBe(0x50);
    expect(xlsx[1]).toBe(0x4b);
  });
});

// ============================================================================
// C. FULL 18-STEP END-TO-END ACQUISITION TEST
// ============================================================================

describe('Phase 2 & 3 — C. Full 18-Step End-to-End Acquisition Pipeline', () => {
  it('executes all 18 steps from discovery through research, validation, qualification, Gemini draft, approval, durable send, reply classification, follow-up stop, CRM update, real analytics, and CSV/Excel export', async () => {
    const stateFile = makeTempStatePath('e2e-18step');
    tempFilesToClean.push(stateFile);

    // Step 1 & 2: Discover & save channel lead
    const channel = makeSampleChannel();
    expect(channel.youtube_channel_id).toBe('UC_DEMO_001');

    // Step 3, 4 & 5: Deep public email research + extract from controlled fixture + validate
    const mockFetch: typeof fetch = (async (input: string | URL | Request) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/robots.txt')) {
        return new Response('User-agent: *\nAllow: /', { status: 200 });
      }
      if (url === 'https://atlastech.example.com/' || url === 'https://atlastech.example.com') {
        return new Response(
          '<html><head><title>Atlas Tech Studio</title><meta name="description" content="Weekly software engineering YouTube channel." /></head><body><a href="/contact">Contact</a></body></html>',
          { status: 200, headers: { 'content-type': 'text/html' } }
        );
      }
      if (url === 'https://atlastech.example.com/contact') {
        return new Response(
          '<html><body><p>For partnerships email <a href="mailto:partners@atlastech.example.com">partners@atlastech.example.com</a></p></body></html>',
          { status: 200, headers: { 'content-type': 'text/html' } }
        );
      }
      return new Response('Not Found', { status: 404 });
    }) as typeof fetch;

    const websiteService = new WebsiteResearchService({
      fetchFn: mockFetch,
      dnsLookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
    });

    const researchRes = await executeLeadEmailResearch(
      {
        channel: {
          id: channel.id,
          youtube_channel_id: channel.youtube_channel_id,
          channel_name: channel.channel_name,
          channel_url: channel.channel_url,
          custom_url: channel.custom_url,
          description: channel.description,
          niche: channel.niche,
          subscriber_count: channel.subscriber_count,
          public_website_url: channel.public_website_url,
        },
        existing_emails_in_workspace: [],
        enable_public_web_research: false,
        enable_youtube_video_context: false,
        research_depth: 'standard',
      },
      {
        websiteResearchService: websiteService,
        mxResolver: async () => [{ exchange: 'mx.atlastech.example.com', priority: 10 }],
      }
    );

    expect(researchRes.primary_email).toBe('partners@atlastech.example.com');
    expect(researchRes.primary_validation_status).toBe('MX Available');

    const researchRecord = makeSampleResearch(channel, {
      official_website_url: researchRes.official_website_url,
      contact_page_urls: researchRes.contact_page_urls,
      primary_email: researchRes.primary_email,
      primary_email_source_type: researchRes.primary_email_source_type,
      primary_email_source_url: researchRes.primary_email_source_url,
      primary_validation_status: researchRes.primary_validation_status,
      public_business_summary: researchRes.public_business_summary,
      sources_checked: researchRes.sources_checked,
      emails_found_count: researchRes.discovered_emails.length,
    });

    // Qualify prospect (0–100 explainable scoring)
    const qualification = evaluateProspectQualification({ channel, research: researchRecord });
    expect(qualification.overall_score).toBeGreaterThanOrEqual(70);
    channel.qualification_score = qualification.overall_score;
    channel.lead_category = qualification.category;
    channel.research_status = 'qualified';

    // Step 6 & 7: Generate personalized draft with Gemini (controlled mock SDK) & save
    const generatedDraft = await generatePersonalizedDraft(
      {
        model: 'gemini-4-hydrogen',
        tone: 'professional',
        business_website: 'https://devzk.com',
        lead: makeDraftLeadPayload({
          public_business_summary: researchRecord.public_business_summary,
          official_website_url: researchRecord.official_website_url,
          primary_email: researchRecord.primary_email,
        }),
      },
      {
        generateContentFn: async () => ({
          text: JSON.stringify({
            subject: 'Video editing idea for Atlas Tech Breakdown',
            greeting: 'Hi Atlas Tech Breakdown team,',
            opening: 'I watched "Why Monorepos Fail at 50 Engineers" on your channel.',
            observation: 'Your long-form architecture walkthroughs have great technical depth.',
            editing_opportunity: 'Repurpose long architecture deep dives into crisp vertical Shorts.',
            service_intro:
              'At Devzk we help engineering YouTube creators streamline video editing and repurposing.',
            cta: 'Would you be open to seeing a 60-second edit sample?',
            closing: 'Best,\nDevzk',
            followup_subject: 'Re: Video editing idea for Atlas Tech Breakdown',
            followup_body: 'Hi team, following up on my note about Devzk editing support.',
            personalization_notes: 'Referenced real video "Why Monorepos Fail at 50 Engineers".',
            fact_basis: ['Recent video: Why Monorepos Fail at 50 Engineers'],
          }),
        }),
      }
    );

    const nowIso = new Date().toISOString();
    const savedDraft: PersonalizedDraftRecord = {
      id: channel.id,
      ownerId: channel.ownerId!,
      channelDocId: channel.id,
      youtube_channel_id: channel.youtube_channel_id,
      channel_name: channel.channel_name,
      model_used: generatedDraft.model_used,
      tone: generatedDraft.tone,
      subject: generatedDraft.subject,
      greeting: generatedDraft.greeting,
      opening: generatedDraft.opening,
      observation: generatedDraft.observation,
      editing_opportunity: generatedDraft.editing_opportunity,
      service_intro: generatedDraft.service_intro,
      cta: generatedDraft.cta,
      closing: generatedDraft.closing,
      body: generatedDraft.body,
      followup_subject: generatedDraft.followup_subject,
      followup_body: generatedDraft.followup_body,
      draft_status: 'generated',
      approval_status: 'approved', // Step 8: Human explicitly approves
      needs_manual_personalization: generatedDraft.needs_manual_personalization,
      personalization_notes: generatedDraft.personalization_notes,
      fact_basis: generatedDraft.fact_basis,
      version: 1,
      error_message: null,
      created_at: nowIso,
      updated_at: nowIso,
    };

    // Step 9 & 10: Schedule approved email + follow-up in DurableSendingScheduler & verify queue
    const testAdapter = new ControlledTestEmailProviderAdapter('outreach@devzk.test');
    const registry = new EmailProviderRegistry([testAdapter]);
    const scheduler = new DurableSendingScheduler({
      stateFilePath: stateFile,
      providerRegistry: registry,
    });
    scheduler.updateConfig({
      sending_window_start_hour: 0,
      sending_window_end_hour: 24,
      min_delay_between_sends_sec: 0,
    });

    const enqueueRes = scheduler.enqueueApprovedEmail({
      id: 'q_e2e_001',
      ownerId: channel.ownerId!,
      channelDocId: channel.id,
      youtube_channel_id: channel.youtube_channel_id,
      channel_name: channel.channel_name,
      campaign_id: 'camp_tech_01',
      recipient_email: researchRecord.primary_email!,
      sender_account: 'outreach@devzk.test',
      provider_id: 'sandbox',
      subject: savedDraft.subject,
      body: savedDraft.body,
      idempotency_key: `${channel.ownerId}:${channel.id}:step0:camp_tech_01`,
      approval_status: 'approved',
      scheduled_at: '2026-06-15T12:00:00.000Z',
      followups: [
        {
          id: 'fu_e2e_001',
          step_number: 1,
          delay_days: 4,
          subject: savedDraft.followup_subject!,
          body: savedDraft.followup_body!,
        },
      ],
    });
    expect(enqueueRes.accepted).toBe(true);
    expect(scheduler.listJobs(channel.ownerId)).toHaveLength(1);
    expect(scheduler.listFollowups(channel.ownerId)).toHaveLength(1);

    // Step 11 & 12: Send via ControlledTestEmailProviderAdapter & record message ID
    const tickRes = await scheduler.tick(new Date('2026-06-15T12:05:00.000Z'));
    expect(tickRes.status).toBe('sent');
    expect(tickRes.dispatchedJobId).toBe('q_e2e_001');
    const sentJob = scheduler.listJobs(channel.ownerId)[0];
    expect(sentJob.status).toBe('sent');
    expect(sentJob.provider_message_id).toBeTruthy();
    expect(testAdapter.sentEnvelopes[0].textBody.toLowerCase()).toContain('unsubscribe');

    // Step 13 & 14: Simulate reply & classify via Gemini reply classifier
    testAdapter.mockReplies.push({
      message_id: 'reply_msg_001',
      thread_id: sentJob.thread_id,
      from_email: 'partners@atlastech.example.com',
      to_email: 'outreach@devzk.test',
      subject: `Re: ${savedDraft.subject}`,
      body_text:
        'Hey Devzk! Yes we are interested — can you send your monthly editing rates and portfolio?',
      received_at: '2026-06-15T14:00:00.000Z',
    });

    const synced = await testAdapter.syncReplies();
    expect(synced.ok).toBe(true);
    expect(synced.replies).toHaveLength(1);

    const classified = await classifyAndSuggestReply(
      {
        model: 'gemini-4-hydrogen',
        channel_name: channel.channel_name,
        original_subject: savedDraft.subject,
        original_body: savedDraft.body,
        reply_subject: synced.replies[0].subject,
        reply_content: synced.replies[0].body_text,
        business_website: 'https://devzk.com',
      },
      {
        generateContentFn: async () => ({
          text: JSON.stringify({
            classification: 'Wants Pricing',
            confidence: 96,
            summary: 'Creator explicitly asks for monthly editing rates and portfolio.',
            suggested_reply_subject: `Re: ${savedDraft.subject}`,
            suggested_reply_body:
              'Thanks for getting back to us! Here is our Devzk editing portfolio and monthly package breakdown.',
          }),
        }),
      }
    );

    expect(classified.classification).toBe('Wants Pricing');
    expect(classified.should_stop_followups).toBe(true);
    expect(classified.should_suppress).toBe(false);

    // Step 15: Stop pending follow-ups immediately
    const stopRes = scheduler.recordReplyReceived({
      recipientEmail: 'partners@atlastech.example.com',
      suppressRecipient: classified.should_suppress,
      reason: `Reply classified as ${classified.classification}`,
    });
    expect(stopRes.stoppedFollowups).toBe(1);
    expect(scheduler.listFollowups(channel.ownerId)[0].status).toBe('stopped');

    // Step 16: Update CRM pipeline stage
    channel.crm_stage = classified.suggested_crm_stage;
    expect(channel.crm_stage).toBe('Interested');

    // Step 17: Compute real analytics from persisted records
    const queueRecords: SendingQueueItemRecord[] = scheduler.listJobs(channel.ownerId).map((j) => ({
      ...j,
      status: j.status as SendingQueueItemRecord['status'],
    }));
    const replyRecords: ReplyRecord[] = [
      {
        id: 'rep_001',
        ownerId: channel.ownerId!,
        channelDocId: channel.id,
        youtube_channel_id: channel.youtube_channel_id,
        channel_name: channel.channel_name,
        campaign_id: 'camp_tech_01',
        queue_item_id: sentJob.id,
        sender_email: synced.replies[0].from_email,
        recipient_email: synced.replies[0].to_email,
        subject: synced.replies[0].subject,
        message_id: synced.replies[0].message_id,
        thread_id: synced.replies[0].thread_id,
        received_at: synced.replies[0].received_at,
        reply_content: synced.replies[0].body_text,
        classification: classified.classification,
        classification_confidence: classified.confidence,
        classification_summary: classified.summary,
        suggested_reply_subject: classified.suggested_reply_subject,
        suggested_reply_body: classified.suggested_reply_body,
        conversation_status: 'unread',
        followups_stopped: true,
        created_at: synced.replies[0].received_at,
        updated_at: synced.replies[0].received_at,
      },
    ];
    const suppressions: SuppressionRecord[] = [];
    const activities: CrmActivityRecord[] = [
      {
        id: 'act_001',
        ownerId: channel.ownerId!,
        channelDocId: channel.id,
        youtube_channel_id: channel.youtube_channel_id,
        channel_name: channel.channel_name,
        campaign_id: 'camp_tech_01',
        activity_type: 'reply_received',
        title: 'Reply received (Wants Pricing)',
        details: 'Follow-ups stopped automatically.',
        previous_stage: 'Contacted',
        new_stage: 'Interested',
        created_at: synced.replies[0].received_at,
      },
    ];

    const analytics = computeOutreachAnalytics({
      channels: [channel],
      researchRecords: [researchRecord],
      drafts: [savedDraft],
      queueItems: queueRecords,
      replies: replyRecords,
      suppressions,
      activities,
      campaignId: 'camp_tech_01',
    });

    expect(analytics.discovery.total_channels_discovered).toBe(1);
    expect(analytics.discovery.public_business_emails_found).toBe(1);
    expect(analytics.discovery.email_discovery_rate_pct).toBe(100);
    expect(analytics.outreach.emails_sent).toBe(1);
    expect(analytics.outreach.replies).toBe(1);
    expect(analytics.outreach.reply_rate_pct).toBe(100);
    expect(analytics.outreach.interested_prospects).toBe(1);

    // Step 18: Export CSV and Excel
    const exportRows: ResearchExportRow[] = [
      {
        channel_name: channel.channel_name,
        channel_url: channel.channel_url,
        subscriber_count: channel.subscriber_count,
        hidden_subscriber_count: channel.hidden_subscriber_count,
        niche: channel.niche,
        reported_country: channel.reported_country,
        location_evidence_summary: channel.location_evidence.summary,
        official_website_url: researchRecord.official_website_url,
        public_business_email: researchRecord.primary_email,
        email_source_url: researchRecord.primary_email_source_url,
        validation_status: researchRecord.primary_validation_status,
        research_status: researchRecord.research_progress,
        draft_subject: savedDraft.subject,
        draft_body: savedDraft.body,
        qualification_score: channel.qualification_score,
        lead_category: channel.lead_category,
        crm_stage: channel.crm_stage,
        outreach_status: queueRecords[0].status,
        reply_classification: replyRecords[0].classification,
      },
    ];

    const csvOut = generateResearchLeadsCsv(exportRows);
    expect(csvOut).toContain('Atlas Tech Breakdown');
    expect(csvOut).toContain('partners@atlastech.example.com');
    expect(csvOut).toContain('Wants Pricing');
    const xlsxOut = await generateResearchLeadsExcelBuffer(exportRows);
    expect(xlsxOut.length).toBeGreaterThan(2000);
  });
});

// ============================================================================
// D. FAILURE & EDGE-CASE TESTS
// ============================================================================

describe('Phase 2 & 3 — D. Failure & Edge-Case Tests', () => {
  it('blocks unapproved drafts, invalid recipients, and duplicate idempotency keys', () => {
    const stateFile = makeTempStatePath('fail-gates');
    tempFilesToClean.push(stateFile);
    const testAdapter = new ControlledTestEmailProviderAdapter('outreach@devzk.test');
    const scheduler = new DurableSendingScheduler({
      stateFilePath: stateFile,
      providerRegistry: new EmailProviderRegistry([testAdapter]),
    });

    // Unapproved draft blocked
    const unapproved = scheduler.enqueueApprovedEmail({
      id: 'q_unapproved',
      ownerId: 'uid_test',
      channelDocId: 'ch_1',
      youtube_channel_id: 'UC1',
      channel_name: 'Ch 1',
      campaign_id: null,
      recipient_email: 'ok@studio.io',
      sender_account: 'outreach@devzk.test',
      provider_id: 'sandbox',
      subject: 'Hello',
      body: 'Body',
      idempotency_key: 'idemp_1',
      approval_status: 'pending_approval',
    });
    expect(unapproved.accepted).toBe(false);
    expect(unapproved.reason?.toLowerCase()).toContain('approved');

    // Invalid email blocked
    const badEmail = scheduler.enqueueApprovedEmail({
      id: 'q_bad',
      ownerId: 'uid_test',
      channelDocId: 'ch_2',
      youtube_channel_id: 'UC2',
      channel_name: 'Ch 2',
      campaign_id: null,
      recipient_email: 'not-an-email',
      sender_account: 'outreach@devzk.test',
      provider_id: 'sandbox',
      subject: 'Hello',
      body: 'Body',
      idempotency_key: 'idemp_2',
      approval_status: 'approved',
    });
    expect(badEmail.accepted).toBe(false);

    // Duplicate idempotency key blocked
    const first = scheduler.enqueueApprovedEmail({
      id: 'q_dup_1',
      ownerId: 'uid_test',
      channelDocId: 'ch_3',
      youtube_channel_id: 'UC3',
      channel_name: 'Ch 3',
      campaign_id: null,
      recipient_email: 'creator@studio.io',
      sender_account: 'outreach@devzk.test',
      provider_id: 'sandbox',
      subject: 'Hello',
      body: 'Body',
      idempotency_key: 'idemp_same',
      approval_status: 'approved',
    });
    expect(first.accepted).toBe(true);

    const dup = scheduler.enqueueApprovedEmail({
      id: 'q_dup_2',
      ownerId: 'uid_test',
      channelDocId: 'ch_3',
      youtube_channel_id: 'UC3',
      channel_name: 'Ch 3',
      campaign_id: null,
      recipient_email: 'creator@studio.io',
      sender_account: 'outreach@devzk.test',
      provider_id: 'sandbox',
      subject: 'Hello',
      body: 'Body',
      idempotency_key: 'idemp_same',
      approval_status: 'approved',
    });
    expect(dup.accepted).toBe(false);
    expect(dup.reason?.toLowerCase()).toContain('duplicate');
  });

  it('recovers durable queue state across backend restarts without ever sending a duplicate email', async () => {
    const stateFile = makeTempStatePath('restart-recovery');
    tempFilesToClean.push(stateFile);

    const adapter1 = new ControlledTestEmailProviderAdapter('outreach@devzk.test');
    const scheduler1 = new DurableSendingScheduler({
      stateFilePath: stateFile,
      providerRegistry: new EmailProviderRegistry([adapter1]),
    });
    scheduler1.updateConfig({
      sending_window_start_hour: 0,
      sending_window_end_hour: 24,
      min_delay_between_sends_sec: 0,
    });
    scheduler1.enqueueApprovedEmail({
      id: 'q_persist_1',
      ownerId: 'uid_test',
      channelDocId: 'ch_p1',
      youtube_channel_id: 'UCP1',
      channel_name: 'Persist Channel',
      campaign_id: null,
      recipient_email: 'persist@studio.io',
      sender_account: 'outreach@devzk.test',
      provider_id: 'sandbox',
      subject: 'Persist Subject',
      body: 'Persist Body',
      idempotency_key: 'idemp_persist_1',
      approval_status: 'approved',
      scheduled_at: '2026-06-15T10:00:00.000Z',
    });
    const res1 = await scheduler1.tick(new Date('2026-06-15T10:01:00.000Z'));
    expect(res1.status).toBe('sent');
    expect(adapter1.sentEnvelopes).toHaveLength(1);

    // Simulate full backend restart loading from the same state file
    const adapter2 = new ControlledTestEmailProviderAdapter('outreach@devzk.test');
    const scheduler2 = new DurableSendingScheduler({
      stateFilePath: stateFile,
      providerRegistry: new EmailProviderRegistry([adapter2]),
    });
    const res2 = await scheduler2.tick(new Date('2026-06-15T10:05:00.000Z'));
    expect(res2.dispatchedJobId).toBeNull();
    expect(adapter2.sentEnvelopes).toHaveLength(0);

    // Attempting to re-enqueue with the same idempotency key after restart must be blocked
    const reEnqueue = scheduler2.enqueueApprovedEmail({
      id: 'q_persist_retry',
      ownerId: 'uid_test',
      channelDocId: 'ch_p1',
      youtube_channel_id: 'UCP1',
      channel_name: 'Persist Channel',
      campaign_id: null,
      recipient_email: 'persist@studio.io',
      sender_account: 'outreach@devzk.test',
      provider_id: 'sandbox',
      subject: 'Persist Subject',
      body: 'Persist Body',
      idempotency_key: 'idemp_persist_1',
      approval_status: 'approved',
    });
    expect(reEnqueue.accepted).toBe(false);
  });

  it('auto-suppresses recipient and stops all pending follow-ups on provider bounce, while marking auth failure as failed without suppressing', async () => {
    const stateFile = makeTempStatePath('bounce-auth');
    tempFilesToClean.push(stateFile);

    const adapter = new ControlledTestEmailProviderAdapter('outreach@devzk.test');
    adapter.failNextWith = { message: '550 5.1.1 User unknown (hard bounce)', isBounce: true };
    const scheduler = new DurableSendingScheduler({
      stateFilePath: stateFile,
      providerRegistry: new EmailProviderRegistry([adapter]),
    });
    scheduler.updateConfig({
      sending_window_start_hour: 0,
      sending_window_end_hour: 24,
      min_delay_between_sends_sec: 0,
    });

    scheduler.enqueueApprovedEmail({
      id: 'q_bounce_1',
      ownerId: 'uid_test',
      channelDocId: 'ch_b1',
      youtube_channel_id: 'UCB1',
      channel_name: 'Bounce Channel',
      campaign_id: null,
      recipient_email: 'bounce@studio.io',
      sender_account: 'outreach@devzk.test',
      provider_id: 'sandbox',
      subject: 'Hello',
      body: 'Body',
      idempotency_key: 'idemp_bounce_1',
      approval_status: 'approved',
      scheduled_at: '2026-06-15T10:00:00.000Z',
      followups: [
        {
          id: 'fu_bounce_1',
          step_number: 1,
          delay_days: 3,
          subject: 'FU1',
          body: 'Follow up',
        },
      ],
    });

    const tickRes = await scheduler.tick(new Date('2026-06-15T10:01:00.000Z'));
    expect(tickRes.status).toBe('bounced');
    expect(scheduler.isSuppressed('bounce@studio.io')).toBe(true);
    expect(scheduler.listFollowups('uid_test')[0].status).toBe('stopped');

    // Auth failure (non-bounce) marks failed without permanently suppressing
    adapter.failNextWith = {
      message: '535 Authentication credentials invalid',
      isBounce: false,
      isAuthError: true,
    };
    scheduler.enqueueApprovedEmail({
      id: 'q_auth_1',
      ownerId: 'uid_test',
      channelDocId: 'ch_a1',
      youtube_channel_id: 'UCA1',
      channel_name: 'Auth Fail Channel',
      campaign_id: null,
      recipient_email: 'valid@studio.io',
      sender_account: 'outreach@devzk.test',
      provider_id: 'sandbox',
      subject: 'Hello',
      body: 'Body',
      idempotency_key: 'idemp_auth_1',
      approval_status: 'approved',
      scheduled_at: '2026-06-15T10:00:00.000Z',
    });
    const authTick = await scheduler.tick(new Date('2026-06-15T10:02:00.000Z'));
    expect(authTick.status).toBe('failed');
    expect(scheduler.isSuppressed('valid@studio.io')).toBe(false);
  });

  it('handles signed one-click /api/unsubscribe/:token endpoint: permanently suppresses and stops scheduled follow-ups', async () => {
    const stateFile = makeTempStatePath('unsub-route');
    tempFilesToClean.push(stateFile);

    const testAdapter = new ControlledTestEmailProviderAdapter('outreach@devzk.test');
    const registry = new EmailProviderRegistry([testAdapter]);
    const scheduler = new DurableSendingScheduler({
      stateFilePath: stateFile,
      providerRegistry: registry,
    });

    scheduler.enqueueApprovedEmail({
      id: 'q_unsub_1',
      ownerId: 'uid_test',
      channelDocId: 'ch_u1',
      youtube_channel_id: 'UCU1',
      channel_name: 'Unsub Channel',
      campaign_id: 'camp_u1',
      recipient_email: 'optout@studio.io',
      sender_account: 'outreach@devzk.test',
      provider_id: 'sandbox',
      subject: 'Hello',
      body: 'Body',
      idempotency_key: 'idemp_unsub_1',
      approval_status: 'approved',
      scheduled_at: '2026-06-20T10:00:00.000Z',
      followups: [
        {
          id: 'fu_unsub_1',
          step_number: 1,
          delay_days: 4,
          subject: 'FU',
          body: 'FU body',
        },
      ],
    });

    const prevSecret = process.env.UNSUBSCRIBE_SIGNING_SECRET;
    process.env.UNSUBSCRIBE_SIGNING_SECRET = 'test-unsubscribe-route-secret-32-chars';

    const app = express();
    app.use(express.json());
    app.use('/api', createApiRouter({ providerRegistry: registry, scheduler }));

    const server = app.listen(0);
    try {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;

      const token = createSignedUnsubscribeToken({
        email: 'optout@studio.io',
        campaignId: 'camp_u1',
        channelDocId: 'ch_u1',
      });

      const res = await fetch(
        `http://127.0.0.1:${port}/api/unsubscribe/${encodeURIComponent(token)}`
      );
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html.toLowerCase()).toContain('unsubscribed');
      expect(scheduler.isSuppressed('optout@studio.io')).toBe(true);
      expect(scheduler.listFollowups('uid_test')[0].status).toBe('stopped');

      // Invalid token returns 400
      const badRes = await fetch(`http://127.0.0.1:${port}/api/unsubscribe/invalid-token`);
      expect(badRes.status).toBe(400);
    } finally {
      server.close();
      if (prevSecret === undefined) delete process.env.UNSUBSCRIBE_SIGNING_SECRET;
      else process.env.UNSUBSCRIBE_SIGNING_SECRET = prevSecret;
    }
  });

  it('surfaces clear errors for Gemini 429 rate limits and missing API key', async () => {
    const prevKey = process.env.GEMINI_API_KEY;
    delete process.env.GEMINI_API_KEY;
    try {
      await expect(
        generatePersonalizedDraft({
          model: 'gemini-4-hydrogen',
          tone: 'concise',
          business_website: null,
          lead: makeDraftLeadPayload(),
        })
      ).rejects.toThrow(/GEMINI_API_KEY/i);
    } finally {
      if (prevKey !== undefined) {
        process.env.GEMINI_API_KEY = prevKey;
      }
    }

    await expect(
      generatePersonalizedDraft(
        {
          model: 'gemini-4-hydrogen',
          tone: 'concise',
          business_website: null,
          lead: makeDraftLeadPayload(),
        },
        {
          maxRetries: 0,
          sleepFn: async () => {},
          generateContentFn: async () => {
            throw new Error('429 RESOURCE_EXHAUSTED: Rate limit exceeded');
          },
        }
      )
    ).rejects.toThrow(/429|rate limit|quota/i);
  });
});
