/**
 * Clean service interfaces reserved for Phase 2 and Phase 3.
 * Phase 1 intentionally provides interfaces only — no fake implementations or invented data.
 */

import type { ChannelRecord } from '../../shared/types.ts';

// ============================================================================
// PHASE 2 INTERFACES: Contact Enrichment & AI Personalization
// ============================================================================

export interface DiscoveredContact {
  email: string;
  sourceUrl: string;
  discoveryMethod: 'channel_description' | 'public_contact_page' | 'business_website';
  verifiedSyntax: boolean;
  mxChecked: boolean;
  discoveredAt: string;
}

export interface PublicEmailDiscoveryService {
  discoverPublicBusinessEmails(channel: ChannelRecord): Promise<DiscoveredContact[]>;
}

export interface ContactPageResearchService {
  findPublicContactPages(websiteUrl: string): Promise<string[]>;
}

export interface EmailValidationService {
  validateBusinessEmail(email: string): Promise<{
    valid: boolean;
    reason: string;
    isRoleBased: boolean;
    hasMxRecords: boolean | null;
  }>;
}

export interface PersonalizedDraft {
  channelId: number;
  subject: string;
  body: string;
  referencedChannelSignals: string[];
  generatedAt: string;
}

export interface GeminiPersonalizationService {
  generateOutreachDraft(
    channel: ChannelRecord,
    offerContext: string
  ): Promise<PersonalizedDraft>;
}

export interface ContactQualificationService {
  evaluateContactReadiness(
    channel: ChannelRecord,
    contacts: DiscoveredContact[]
  ): Promise<{ qualifiedForOutreach: boolean; reason: string }>;
}

// ============================================================================
// PHASE 3 INTERFACES: Compliant Sending, Scheduling & Tracking
// ============================================================================

export type ApprovalState = 'pending_review' | 'approved' | 'rejected';

export interface EmailApprovalService {
  setApprovalState(draftId: number, state: ApprovalState, reviewerNote?: string): Promise<void>;
}

export interface OutreachQueueItem {
  id: number;
  channelId: number;
  recipientEmail: string;
  scheduledFor: string;
  status: 'queued' | 'sending' | 'sent' | 'bounced' | 'replied' | 'suppressed';
}

export interface OutreachQueueService {
  enqueueApprovedDraft(draftId: number, scheduledFor: string): Promise<OutreachQueueItem>;
  processDueQueueItems(limit: number): Promise<number>;
}

export interface DeliveryTrackingService {
  recordDeliveryEvent(
    queueItemId: number,
    event: 'delivered' | 'bounced' | 'replied' | 'unsubscribed',
    occurredAt: string
  ): Promise<void>;
}

export interface SuppressionService {
  isSuppressed(email: string): Promise<boolean>;
  addSuppression(email: string, reason: 'unsubscribe' | 'bounce' | 'manual'): Promise<void>;
}
