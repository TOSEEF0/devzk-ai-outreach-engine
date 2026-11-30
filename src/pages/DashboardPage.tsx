import { useEffect, useState } from 'react';
import { api, type NavSection } from '../api/client.ts';
import { EmptyState } from '../components/EmptyState.tsx';
import type {
  ChannelRecord,
  DiscoveryCampaignRecord,
  DiscoveryJobRecord,
  EmailProvidersSummaryResponse,
  EmailResearchRecord,
  GeminiBackendStatus,
  PersonalizedDraftRecord,
  ReplyRecord,
  SendingQueueItemRecord,
  UserSettingsRecord,
} from '../../shared/types.ts';

interface DashboardPageProps {
  onNavigate: (section: NavSection, subTab?: 'find-leads' | 'discovery-jobs' | 'all-leads') => void;
  channels: ChannelRecord[];
  campaigns: DiscoveryCampaignRecord[];
  jobs: DiscoveryJobRecord[];
  researchRecords: EmailResearchRecord[];
  drafts: PersonalizedDraftRecord[];
  queueItems: SendingQueueItemRecord[];
  replies: ReplyRecord[];
  providersSummary: EmailProvidersSummaryResponse | null;
  settings: UserSettingsRecord;
  loading: boolean;
}

function formatStatusLabel(status: string): string {
  return status.replace(/_/g, ' ').replace(/\b\w/g, (m) => m.toUpperCase());
}

function statusTextClass(status: string): string {
  switch (status) {
    case 'running':
    case 'completed':
      return 'text-green-700';
    case 'paused':
    case 'quota_exhausted':
      return 'text-amber-700';
    case 'failed':
      return 'text-red-700';
    default:
      return 'text-neutral-600';
  }
}

export function DashboardPage({
  onNavigate,
  channels,
  campaigns,
  jobs,
  researchRecords,
  drafts,
  queueItems,
  replies,
  providersSummary,
  settings,
  loading,
}: DashboardPageProps) {
  const [youtubeConfigured, setYoutubeConfigured] = useState<boolean | null>(null);
  const [geminiStatus, setGeminiStatus] = useState<GeminiBackendStatus | null>(null);

  useEffect(() => {
    void api
      .getYoutubeStatus(settings.browserResearchEnabled)
      .then((s) => setYoutubeConfigured(s.youtube_api_configured))
      .catch(() => setYoutubeConfigured(false));
    void api
      .getGeminiStatus()
      .then((s) => setGeminiStatus(s))
      .catch(() => setGeminiStatus(null));
  }, [settings.browserResearchEnabled]);

  if (loading) {
    return (
      <div className="space-y-6">
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
          {Array.from({ length: 6 }).map((_, idx) => (
            <div key={idx} className="h-24 border border-neutral-200 rounded-md bg-white p-4" />
          ))}
        </div>
      </div>
    );
  }

  // Phase 1 metrics
  const totalCampaignLinks = channels.reduce(
    (sum, c) => sum + Math.max(1, c.campaign_ids.length),
    0
  );
  const uniqueChannels = channels.length;
  const qualifiedChannels = channels.filter(
    (c) =>
      c.lead_category === 'High Priority' ||
      c.lead_category === 'Good Potential' ||
      c.relevance_score >= settings.qualifiedScoreThreshold ||
      c.research_status === 'qualified'
  ).length;
  const activeJobs = jobs.filter((j) => j.status === 'running' || j.status === 'pending').length;

  // Phase 2 & 3 funnel metrics
  const emailsFound = researchRecords.filter(
    (r) =>
      Boolean(r.primary_email) &&
      r.primary_validation_status !== 'Invalid' &&
      r.primary_validation_status !== 'Not Found'
  ).length;
  const approvedDrafts = drafts.filter((d) => d.approval_status === 'approved').length;
  const sentStatuses = new Set(['sent', 'replied', 'bounced', 'unsubscribed']);
  const emailsSent = queueItems.filter((q) => sentStatuses.has(q.status)).length;
  const pendingQueue = queueItems.filter(
    (q) => q.status === 'scheduled' || q.status === 'approved' || q.status === 'sending'
  ).length;
  const clientsWon = channels.filter((c) => c.crm_stage === 'Won').length;

  const quotaPct =
    settings.dailyQuotaLimit > 0
      ? Math.min(100, Math.round((settings.quotaUsedToday / settings.dailyQuotaLimit) * 100))
      : 0;

  const hasActiveEmailProvider = Boolean(
    providersSummary?.providers.some((p) => p.configured && p.enabled)
  );

  const funnelStats = [
    { label: 'Unique Channels', value: uniqueChannels, section: 'lead-discovery' as NavSection },
    { label: 'Public Emails Found', value: emailsFound, section: 'email-research' as NavSection },
    { label: 'Qualified Leads', value: qualifiedChannels, section: 'qualified-leads' as NavSection },
    { label: 'Approved Drafts', value: approvedDrafts, section: 'email-drafts' as NavSection },
    { label: 'Emails Sent', value: emailsSent, section: 'sending-queue' as NavSection },
    { label: 'Replies Recorded', value: replies.length, section: 'inbox-replies' as NavSection },
    { label: 'Queued / Active', value: pendingQueue, section: 'sending-queue' as NavSection },
    { label: 'Clients Won', value: clientsWon, section: 'crm-pipeline' as NavSection },
  ];

  const latestCampaigns = campaigns.slice(0, 6);

  return (
    <div className="space-y-8">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h2 className="text-lg font-semibold text-neutral-900">Client Acquisition Overview</h2>
          <p className="mt-0.5 text-sm text-neutral-600">
            End-to-end YouTube discovery, public email research, Gemini personalization, and
            outreach metrics synced live from Cloud Firestore.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => onNavigate('lead-discovery', 'find-leads')}
            className="px-3.5 py-2 text-xs font-medium bg-neutral-900 text-white rounded-md hover:bg-neutral-800"
          >
            Find YouTube Leads
          </button>
          <button
            type="button"
            onClick={() => onNavigate('email-research')}
            className="px-3.5 py-2 text-xs font-medium border border-neutral-300 bg-white text-neutral-900 rounded-md hover:bg-neutral-50"
          >
            Run Email Research
          </button>
          <button
            type="button"
            onClick={() => onNavigate('email-drafts')}
            className="px-3.5 py-2 text-xs font-medium border border-neutral-300 bg-white text-neutral-900 rounded-md hover:bg-neutral-50"
          >
            Review Drafts
          </button>
        </div>
      </div>

      {/* Honest Setup Notices (only when integrations require user configuration) */}
      {(youtubeConfigured === false ||
        (geminiStatus && !geminiStatus.gemini_api_configured) ||
        (providersSummary && !hasActiveEmailProvider)) && (
        <section className="border border-neutral-300 rounded-md bg-white divide-y divide-neutral-200">
          {youtubeConfigured === false && (
            <div className="p-4 flex flex-wrap items-center justify-between gap-4 text-xs">
              <div className="text-neutral-800">
                <span className="font-semibold text-neutral-900">
                  YouTube Data API v3 setup required.
                </span>{' '}
                Add your YouTube API key in Settings to run live creator discovery campaigns.
              </div>
              <button
                type="button"
                onClick={() => onNavigate('settings')}
                className="px-3 py-1.5 font-medium border border-neutral-300 bg-white text-neutral-900 rounded hover:bg-neutral-50 whitespace-nowrap"
              >
                Configure YouTube API
              </button>
            </div>
          )}
          {geminiStatus && !geminiStatus.gemini_api_configured && (
            <div className="p-4 flex flex-wrap items-center justify-between gap-4 text-xs">
              <div className="text-neutral-800">
                <span className="font-semibold text-neutral-900">
                  Gemini API key not detected on server.
                </span>{' '}
                Configure <span className="font-mono">GEMINI_API_KEY</span> in your runtime Secrets
                panel to generate personalized email drafts and classify replies.
              </div>
              <button
                type="button"
                onClick={() => onNavigate('settings')}
                className="px-3 py-1.5 font-medium border border-neutral-300 bg-white text-neutral-900 rounded hover:bg-neutral-50 whitespace-nowrap"
              >
                Check Gemini Status
              </button>
            </div>
          )}
          {providersSummary && !hasActiveEmailProvider && (
            <div className="p-4 flex flex-wrap items-center justify-between gap-4 text-xs">
              <div className="text-neutral-800">
                <span className="font-semibold text-neutral-900">
                  No live email sending provider authorized yet.
                </span>{' '}
                Connect Zoho Mail OAuth 2.0 in Settings (or configure Custom Business Domain SMTP /
                Microsoft Graph on the server; Gmail OAuth is disabled per your preference).
                Discovery, research, qualification, and drafting work independently.
              </div>
              <button
                type="button"
                onClick={() => onNavigate('settings')}
                className="px-3 py-1.5 font-medium border border-neutral-300 bg-white text-neutral-900 rounded hover:bg-neutral-50 whitespace-nowrap"
              >
                Open Provider Setup
              </button>
            </div>
          )}
        </section>
      )}

      {/* Primary Acquisition Funnel KPI Grid */}
      <section aria-label="Acquisition funnel metrics">
        <div className="grid grid-cols-2 sm:grid-cols-4 border border-neutral-200 rounded-md bg-white overflow-hidden">
          {funnelStats.map((item, idx) => (
            <button
              key={item.label}
              type="button"
              onClick={() => onNavigate(item.section)}
              className={`p-5 text-left hover:bg-neutral-50 transition-colors border-neutral-200 ${
                idx >= 4 ? 'border-t' : ''
              } ${idx % 4 !== 3 ? 'sm:border-r' : ''} ${idx % 2 === 0 ? 'border-r sm:border-r' : ''}`}
            >
              <div className="text-xs text-neutral-500">{item.label}</div>
              <div className="mt-2 text-2xl font-semibold font-mono tabular-nums text-neutral-900">
                {item.value.toLocaleString()}
              </div>
            </button>
          ))}
        </div>
      </section>

      {/* Daily YouTube API Quota & Operations Strip */}
      <section className="grid grid-cols-1 lg:grid-cols-3 gap-4">
        <div className="lg:col-span-2 border border-neutral-200 rounded-md p-5 bg-white">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <div>
              <h3 className="text-sm font-semibold text-neutral-900">
                YouTube Data API v3 Daily Quota Usage
              </h3>
              <p className="mt-0.5 text-xs text-neutral-500">
                Search = 100 units · Channel batch = 1 unit per 50 channels · Total links:{' '}
                {totalCampaignLinks.toLocaleString()}
              </p>
            </div>
            <div className="text-sm font-mono tabular-nums text-neutral-900">
              {settings.quotaUsedToday.toLocaleString()} /{' '}
              {settings.dailyQuotaLimit.toLocaleString()} units ({quotaPct}%)
            </div>
          </div>
          <div className="mt-3 h-2 w-full bg-neutral-100 rounded-sm overflow-hidden">
            <div
              className={`h-full transition-all ${
                quotaPct >= 90 ? 'bg-red-600' : quotaPct >= 70 ? 'bg-amber-600' : 'bg-neutral-900'
              }`}
              style={{ width: `${quotaPct}%` }}
            />
          </div>
        </div>

        <div className="border border-neutral-200 rounded-md p-5 bg-white flex flex-col justify-between text-xs">
          <div className="flex items-center justify-between">
            <span className="text-neutral-500">Active Discovery Jobs</span>
            <span className="font-mono font-semibold text-neutral-900">{activeJobs}</span>
          </div>
          <div className="flex items-center justify-between">
            <span className="text-neutral-500">Gemini API Calls Logged</span>
            <span className="font-mono font-semibold text-neutral-900">
              {(settings.geminiCallsUsed ?? 0).toLocaleString()}
            </span>
          </div>
          <div className="flex items-center justify-between">
            <span className="text-neutral-500">Daily Outreach Limit</span>
            <span className="font-mono font-semibold text-neutral-900">
              {settings.dailySendLimit ?? 40} emails/day
            </span>
          </div>
        </div>
      </section>

      {/* Latest Discovery Campaigns */}
      <section className="space-y-3">
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-semibold text-neutral-900">Latest Campaigns</h3>
          <button
            type="button"
            onClick={() => onNavigate('campaigns')}
            className="text-xs font-medium text-neutral-700 underline underline-offset-2 hover:text-neutral-900"
          >
            Manage All Campaigns
          </button>
        </div>

        {latestCampaigns.length === 0 ? (
          <EmptyState
            title="No discovery campaigns yet"
            description="Create your first YouTube lead discovery campaign to search channels by niche, hashtags, subscriber range, and upload activity."
            actionLabel="Find YouTube Leads"
            onAction={() => onNavigate('lead-discovery', 'find-leads')}
          />
        ) : (
          <div className="border border-neutral-200 rounded-md overflow-x-auto bg-white">
            <table className="w-full text-left border-collapse text-sm">
              <thead>
                <tr className="border-b border-neutral-200 text-xs text-neutral-500">
                  <th className="py-2.5 px-4 font-medium">Campaign</th>
                  <th className="py-2.5 px-4 font-medium">Niche</th>
                  <th className="py-2.5 px-4 font-medium">Target Region</th>
                  <th className="py-2.5 px-4 font-medium text-right">Subscriber Range</th>
                  <th className="py-2.5 px-4 font-medium text-right">Discovered / Target</th>
                  <th className="py-2.5 px-4 font-medium">Status</th>
                  <th className="py-2.5 px-4 font-medium text-right">Created</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-neutral-200">
                {latestCampaigns.map((c) => (
                  <tr key={c.id} className="hover:bg-neutral-50">
                    <td className="py-3 px-4 font-medium text-neutral-900">{c.campaign_name}</td>
                    <td className="py-3 px-4 text-neutral-700">{c.niche}</td>
                    <td className="py-3 px-4 text-neutral-600 text-xs">
                      {c.no_geo_restriction
                        ? 'Global (unrestricted)'
                        : [c.country, ...c.cities].filter(Boolean).join(', ') || 'Unrestricted'}
                    </td>
                    <td className="py-3 px-4 text-right font-mono tabular-nums text-xs text-neutral-700">
                      {c.minimum_subscribers.toLocaleString()} –{' '}
                      {c.maximum_subscribers !== null
                        ? c.maximum_subscribers.toLocaleString()
                        : 'Any'}
                    </td>
                    <td className="py-3 px-4 text-right font-mono tabular-nums text-xs text-neutral-900">
                      {c.discovered_count.toLocaleString()} /{' '}
                      {c.requested_lead_count.toLocaleString()}
                    </td>
                    <td className={`py-3 px-4 text-xs font-medium ${statusTextClass(c.status)}`}>
                      {formatStatusLabel(c.status)}
                    </td>
                    <td className="py-3 px-4 text-right font-mono tabular-nums text-xs text-neutral-500">
                      {new Date(c.created_at).toLocaleDateString()}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
