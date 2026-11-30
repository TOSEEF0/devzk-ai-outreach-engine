import dns from 'node:dns/promises';
import type {
  EmailConfidenceLevel,
  EmailSourceType,
  EmailValidationStatus,
  ValidatedEmailCandidate,
} from '../../shared/types.ts';
import type { ExtractedEmailHit } from './emailExtractionService.ts';

export interface MxRecordLike {
  exchange: string;
  priority: number;
}

export type MxResolverFn = (domain: string) => Promise<MxRecordLike[]>;

const EMAIL_SYNTAX_REGEX =
  /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)+$/;

const DISPOSABLE_DOMAINS = new Set([
  'mailinator.com',
  'guerrillamail.com',
  'guerrillamail.org',
  'guerrillamail.net',
  'sharklasers.com',
  '10minutemail.com',
  '10minutemail.net',
  'tempmail.com',
  'temp-mail.org',
  'temp-mail.io',
  'yopmail.com',
  'yopmail.fr',
  'trashmail.com',
  'throwawaymail.com',
  'dispostable.com',
  'getnada.com',
  'maildrop.cc',
  'fakeinbox.com',
  'mintemail.com',
  'mohmal.com',
  'mailnesia.com',
  'getairmail.com',
  'mytemp.email',
  'emailondeck.com',
]);

const RESERVED_OR_INVALID_DOMAINS = new Set([
  'localhost',
  'example.com',
  'example.org',
  'example.net',
  'test.com',
  'invalid',
]);

const NON_BUSINESS_ROLE_PREFIXES = [
  'privacy',
  'legal',
  'abuse',
  'dmca',
  'copyright',
  'security',
  'billing',
  'accounts',
  'compliance',
];

const PREFERRED_BUSINESS_PREFIXES = [
  'business',
  'collab',
  'collaborations',
  'partnerships',
  'partner',
  'sponsors',
  'sponsorship',
  'sponsorships',
  'inquiries',
  'inquiry',
  'booking',
  'bookings',
  'brand',
  'brands',
  'media',
  'press',
  'pr',
  'contact',
  'hello',
  'hi',
  'info',
  'team',
  'mgmt',
  'management',
];

export function isValidEmailSyntax(email: string): boolean {
  const trimmed = email.trim();
  if (trimmed.length < 5 || trimmed.length > 254) return false;
  if (!EMAIL_SYNTAX_REGEX.test(trimmed)) return false;
  const [local, domain] = trimmed.split('@');
  if (!local || !domain) return false;
  if (local.startsWith('.') || local.endsWith('.') || local.includes('..')) return false;
  if (domain.includes('..')) return false;
  const tld = domain.split('.').pop() ?? '';
  if (!/^[a-zA-Z]{2,24}$/.test(tld)) return false;
  return true;
}

export function isValidEmailDomain(domain: string): boolean {
  const lower = domain.trim().toLowerCase();
  if (!lower || lower.length > 253) return false;
  if (RESERVED_OR_INVALID_DOMAINS.has(lower)) return false;
  const labels = lower.split('.');
  if (labels.length < 2) return false;
  for (const label of labels) {
    if (!label || label.length > 63) return false;
    if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label)) return false;
  }
  const tld = labels[labels.length - 1];
  return /^[a-z]{2,24}$/.test(tld);
}

export function isDisposableEmailDomain(domain: string): boolean {
  const lower = domain.trim().toLowerCase();
  if (DISPOSABLE_DOMAINS.has(lower)) return true;
  for (const d of DISPOSABLE_DOMAINS) {
    if (lower.endsWith(`.${d}`)) return true;
  }
  return false;
}

async function resolveMxWithTimeout(
  domain: string,
  mxResolver: MxResolverFn,
  timeoutMs: number
): Promise<{ records: string[]; lookupFailedReason: 'none' | 'not_found' | 'transient' }> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    const records = await Promise.race([
      mxResolver(domain),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('DNS_TIMEOUT')), timeoutMs);
      }),
    ]);
    if (timer) clearTimeout(timer);
    const sorted = [...records]
      .filter((r) => Boolean(r.exchange))
      .sort((a, b) => a.priority - b.priority)
      .map((r) => r.exchange.toLowerCase())
      .slice(0, 8);
    return {
      records: sorted,
      lookupFailedReason: sorted.length > 0 ? 'none' : 'not_found',
    };
  } catch (err) {
    if (timer) clearTimeout(timer);
    const code = (err as NodeJS.ErrnoException)?.code ?? '';
    if (code === 'ENOTFOUND' || code === 'ENODATA' || code === 'NXDOMAIN') {
      return { records: [], lookupFailedReason: 'not_found' };
    }
    return { records: [], lookupFailedReason: 'transient' };
  }
}

export interface ValidateEmailOptions {
  existingWorkspaceEmails?: Set<string>;
  mxResolver?: MxResolverFn;
  mxTimeoutMs?: number;
  officialWebsiteHost?: string | null;
}

/**
 * 6-Stage Email Validation Pipeline:
 * 1. Syntax validation
 * 2. Domain validation
 * 3. DNS MX record check
 * 4. Disposable-email detection
 * 5. Duplicate detection
 * 6. Safe SMTP policy (disabled by default; never claims guaranteed deliverability)
 */
export async function validateEmailCandidate(
  hit: ExtractedEmailHit,
  options: ValidateEmailOptions = {}
): Promise<ValidatedEmailCandidate> {
  const mxResolver = options.mxResolver ?? ((domain: string) => dns.resolveMx(domain));
  const mxTimeoutMs = options.mxTimeoutMs ?? 3500;
  const normalized = hit.email.trim().toLowerCase();

  const syntaxValid = isValidEmailSyntax(normalized);
  const domain = normalized.includes('@') ? normalized.split('@')[1] ?? '' : '';
  const local = normalized.includes('@') ? normalized.split('@')[0] ?? '' : '';
  const domainValid = syntaxValid && isValidEmailDomain(domain);
  const disposable = domainValid ? isDisposableEmailDomain(domain) : false;
  const isDuplicate = Boolean(options.existingWorkspaceEmails?.has(normalized));

  let mxRecords: string[] = [];
  let mxAvailable = false;
  let mxReason: 'none' | 'not_found' | 'transient' = 'not_found';

  if (syntaxValid && domainValid && !disposable) {
    const mxResult = await resolveMxWithTimeout(domain, mxResolver, mxTimeoutMs);
    mxRecords = mxResult.records;
    mxAvailable = mxRecords.length > 0;
    mxReason = mxResult.lookupFailedReason;
  }

  let validationStatus: EmailValidationStatus;
  const noteParts: string[] = [];

  if (!syntaxValid) {
    validationStatus = 'Invalid';
    noteParts.push('Email address failed syntax validation.');
  } else if (!domainValid) {
    validationStatus = 'Invalid';
    noteParts.push('Email domain format is invalid or reserved.');
  } else if (disposable) {
    validationStatus = 'Invalid';
    noteParts.push('Disposable / temporary email domain detected.');
  } else if (isDuplicate) {
    validationStatus = 'Duplicate';
    noteParts.push('Duplicate: this email address is already stored on another lead in your workspace.');
  } else if (mxAvailable) {
    const isNonBusinessRole = NON_BUSINESS_ROLE_PREFIXES.some(
      (prefix) => local === prefix || local.startsWith(`${prefix}.`)
    );
    if (isNonBusinessRole) {
      validationStatus = 'Needs Review';
      noteParts.push(
        `MX records available (${mxRecords[0]}), but address appears to be a non-business role inbox (${local}@). Review before outreach.`
      );
    } else {
      validationStatus = 'MX Available';
      noteParts.push(
        `Syntax valid, domain valid, and DNS MX records detected (${mxRecords.slice(0, 2).join(', ')}). SMTP probing is disabled by policy; deliverability is not guaranteed.`
      );
    }
  } else if (mxReason === 'transient') {
    validationStatus = 'Domain Valid';
    noteParts.push(
      'Syntax and domain format are valid, but DNS MX lookup timed out or was temporarily unavailable.'
    );
  } else {
    validationStatus = 'Needs Review';
    noteParts.push(
      'Syntax and domain format are valid, but no DNS MX mail-exchange records were found. Manual review recommended.'
    );
  }

  const confidence = computeEmailConfidence({
    validationStatus,
    sourceType: hit.source_type,
    localPart: local,
    domain,
    officialWebsiteHost: options.officialWebsiteHost ?? null,
    isMailto: hit.is_mailto,
  });

  const researchNotes = [
    hit.context_snippet ? `Evidence: ${hit.context_snippet}` : null,
    `Source: ${hit.source_type.replace(/_/g, ' ')}`,
  ]
    .filter(Boolean)
    .join(' · ')
    .slice(0, 400);

  return {
    email: hit.email.trim(),
    email_normalized: normalized,
    source_url: hit.source_url,
    exact_page_url: hit.source_url,
    evidence_snippet: hit.context_snippet || undefined,
    discovery_timestamp: hit.discovery_timestamp || new Date().toISOString(),
    source_type: hit.source_type,
    confidence_level: confidence,
    research_notes: researchNotes,
    syntax_valid: syntaxValid,
    domain_valid: domainValid,
    mx_available: mxAvailable,
    mx_records: mxRecords,
    is_disposable: disposable,
    is_duplicate: isDuplicate,
    smtp_checked: false,
    validation_status: validationStatus,
    validation_notes: noteParts.join(' ').slice(0, 800),
  };
}

function computeEmailConfidence(params: {
  validationStatus: EmailValidationStatus;
  sourceType: EmailSourceType;
  localPart: string;
  domain: string;
  officialWebsiteHost: string | null;
  isMailto: boolean;
}): EmailConfidenceLevel {
  if (params.validationStatus === 'Invalid') return 'none';
  if (params.validationStatus === 'Duplicate' || params.validationStatus === 'Needs Review') {
    return 'low';
  }

  let score = 0;
  if (params.validationStatus === 'MX Available') score += 3;
  else if (params.validationStatus === 'Domain Valid') score += 2;
  else if (params.validationStatus === 'Syntax Valid' || params.validationStatus === 'Publicly Found') score += 1;

  if (params.sourceType === 'official_website' || params.sourceType === 'youtube') score += 2;
  else score += 1;

  if (params.isMailto) score += 1;
  if (
    PREFERRED_BUSINESS_PREFIXES.some(
      (prefix) => params.localPart === prefix || params.localPart.includes(prefix)
    )
  ) {
    score += 2;
  }

  if (params.officialWebsiteHost) {
    const cleanHost = params.officialWebsiteHost.toLowerCase().replace(/^www\./, '');
    if (params.domain === cleanHost || params.domain.endsWith(`.${cleanHost}`)) {
      score += 2;
    }
  }

  if (score >= 7) return 'high';
  if (score >= 4) return 'medium';
  return 'low';
}

const STATUS_PRIORITY: Record<EmailValidationStatus, number> = {
  'MX Available': 6,
  'Domain Valid': 5,
  'Syntax Valid': 4,
  'Publicly Found': 3,
  'Needs Review': 2,
  Duplicate: 1,
  Invalid: 0,
  'Not Found': 0,
};

const SOURCE_PRIORITY: Record<EmailSourceType, number> = {
  youtube: 3,
  official_website: 3,
  public_web_page: 1,
};

const CONFIDENCE_PRIORITY: Record<EmailConfidenceLevel, number> = {
  high: 3,
  medium: 2,
  low: 1,
  none: 0,
};

export function rankValidatedEmails(
  candidates: ValidatedEmailCandidate[]
): ValidatedEmailCandidate[] {
  return [...candidates].sort((a, b) => {
    const statusDiff = STATUS_PRIORITY[b.validation_status] - STATUS_PRIORITY[a.validation_status];
    if (statusDiff !== 0) return statusDiff;
    const confDiff = CONFIDENCE_PRIORITY[b.confidence_level] - CONFIDENCE_PRIORITY[a.confidence_level];
    if (confDiff !== 0) return confDiff;
    return SOURCE_PRIORITY[b.source_type] - SOURCE_PRIORITY[a.source_type];
  });
}
