import { useMemo, useState } from 'react';
import { computeOutreachAnalytics } from '../../server/services/analyticsService.ts';
import type {
  ChannelRecord,
  CrmActivityRecord,
  DiscoveryCampaignRecord,
  EmailResearchRecord,
  PersonalizedDraftRecord,
  ReplyRecord,
  SendingQueueItemRecord,
  SuppressionRecord,
} from '../../shared/types.ts';

interface AnalyticsPageProps {
  campaigns: DiscoveryCampaignRecord[];
  channels: ChannelRecord[];
  researchRecords: EmailResearchRecord[];
  drafts: PersonalizedDraftRecord[];
  queueItems: SendingQueueItemRecord[];
  replies: ReplyRecord[];
  suppressions: SuppressionRecord[];
  activities: CrmActivityRecord[];
}

export function AnalyticsPage({
  campaigns,
  channels,
  researchRecords,
  drafts,
  queueItems,
  replies,
  suppressions,
  activities,
}: AnalyticsPageProps) {
  const [campaignId, setCampaignId] = useState<string>('all');
  const [dateFrom, setDateFrom] = useState<string>('');
  const [dateTo, setDateTo] = useState<string>('');
  const [showFormulas, setShowFormulas] = useState(false);

  const summary = useMemo(
    () =>
      computeOutreachAnalytics({
        channels,
        researchRecords,
        drafts,
        queueItems,
        replies,
        suppressions,
        activities,
        dateFrom: dateFrom || null,
        dateTo: dateTo || null,
        campaignId: campaignId === 'all' ? null : campaignId,
      }),
    [channels, researchRecords, drafts, queueItems, replies, suppressions, activities, dateFrom, dateTo, campaignId]
  );

  const replyBreakdown = useMemo(() => {
    const counts = new Map<string, number>();
    const filteredReplies = replies.filter((r) => {
      if (campaignId !== 'all' && r.campaign_id !== campaignId) return false;
      const d = r.received_at?.slice(0, 10) ?? '';
      if (dateFrom && d < dateFrom) return false;
      if (dateTo && d > dateTo) return false;
      return true;
    });
    for (const r of filteredReplies) {
      counts.set(r.classification, (counts.get(r.classification) ?? 0) + 1);
    }
    return Array.from(counts.entries()).sort((a, b) => b[1] - a[1]);
  }, [replies, campaignId, dateFrom, dateTo]);

  const discoveryCards = [
    { label: 'Channels Discovered', value: summary.discovery.total_channels_discovered.toLocaleString() },
    { label: 'Leads Researched', value: summary.discovery.total_leads_researched.toLocaleString() },
    { label: 'Public Business Emails Found', value: summary.discovery.public_business_emails_found.toLocaleString() },
    { label: 'Email Discovery Rate', value: `${summary.discovery.email_discovery_rate_pct}%` },
    { label: 'Qualified Prospects', value: summary.discovery.qualified_prospects.toLocaleString() },
  ];

  const outreachCards = [
    { label: 'Drafts Generated', value: summary.outreach.drafts_generated.toLocaleString() },
    { label: 'Drafts Approved', value: summary.outreach.drafts_approved.toLocaleString() },
    { label: 'Emails Sent', value: summary.outreach.emails_sent.toLocaleString() },
    { label: 'Delivery Failures', value: summary.outreach.delivery_failures.toLocaleString() },
    { label: 'Bounces', value: summary.outreach.bounces.toLocaleString() },
    { label: 'Replies Recorded', value: summary.outreach.replies.toLocaleString() },
    { label: 'Interested Prospects', value: summary.outreach.interested_prospects.toLocaleString() },
    { label: 'Unsubscribes / Opt-Outs', value: summary.outreach.unsubscribes.toLocaleString() },
    { label: 'Reply Rate', value: `${summary.outreach.reply_rate_pct}%` },
  ];

  const businessCards = [
    { label: 'Meetings Scheduled', value: summary.business.meetings_scheduled.toLocaleString() },
    { label: 'Proposals Sent', value: summary.business.proposals_sent.toLocaleString() },
    { label: 'Clients Won', value: summary.business.clients_won.toLocaleString() },
    { label: 'Lost Opportunities', value: summary.business.lost_opportunities.toLocaleString() },
    { label: 'Conversion Rate', value: `${summary.business.conversion_rate_pct}%` },
  ];

  return (
    <div className="space-y-8">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h2 className="text-lg font-semibold text-neutral-900">Analytics</h2>
          <p className="mt-0.5 text-sm text-neutral-600">
            Real Discovery, Outreach, and Business KPIs computed directly from persisted Firestore records.
          </p>
        </div>
        <button
          type="button"
          onClick={() => setShowFormulas((v) => !v)}
          className="px-3.5 py-2 text-xs font-medium border border-neutral-300 bg-white text-neutral-900 rounded-md hover:bg-neutral-50"
        >
          {showFormulas ? 'Hide Metric Formulas' : 'Show Metric Formulas'}
        </button>
      </div>

      {/* Filters */}
      <section className="border border-neutral-200 rounded-md bg-white p-4 flex flex-wrap items-end gap-4">
        <div className="min-w-[220px] flex-1">
          <label htmlFor="analytics-campaign" className="block text-xs font-medium text-neutral-700">
            Campaign Filter
          </label>
          <select
            id="analytics-campaign"
            value={campaignId}
            onChange={(e) => setCampaignId(e.target.value)}
            className="mt-1 w-full border border-neutral-300 rounded-md px-3 py-2 text-xs text-neutral-900 bg-white focus:outline-none focus:border-neutral-900"
          >
            <option value="all">All Campaigns ({campaigns.length})</option>
            {campaigns.map((c) => (
              <option key={c.id} value={c.id}>
                {c.campaign_name} ({c.niche})
              </option>
            ))}
          </select>
        </div>

        <div>
          <label htmlFor="analytics-from" className="block text-xs font-medium text-neutral-700">
            From Date
          </label>
          <input
            id="analytics-from"
            type="date"
            value={dateFrom}
            onChange={(e) => setDateFrom(e.target.value)}
            className="mt-1 border border-neutral-300 rounded-md px-3 py-2 text-xs font-mono text-neutral-900 bg-white focus:outline-none focus:border-neutral-900"
          />
        </div>

        <div>
          <label htmlFor="analytics-to" className="block text-xs font-medium text-neutral-700">
            To Date
          </label>
          <input
            id="analytics-to"
            type="date"
            value={dateTo}
            onChange={(e) => setDateTo(e.target.value)}
            className="mt-1 border border-neutral-300 rounded-md px-3 py-2 text-xs font-mono text-neutral-900 bg-white focus:outline-none focus:border-neutral-900"
          />
        </div>

        {(campaignId !== 'all' || dateFrom || dateTo) && (
          <button
            type="button"
            onClick={() => {
              setCampaignId('all');
              setDateFrom('');
              setDateTo('');
            }}
            className="px-3 py-2 text-xs font-medium border border-neutral-300 bg-white text-neutral-700 rounded-md hover:bg-neutral-50"
          >
            Reset Filters
          </button>
        )}
      </section>

      {showFormulas && (
        <section className="border border-neutral-200 rounded-md bg-white p-5 space-y-2 text-xs">
          <h3 className="font-semibold text-neutral-900">Documented Metric Formulas</h3>
          <dl className="space-y-1.5 text-neutral-700">
            <div className="flex flex-wrap gap-2">
              <dt className="font-medium text-neutral-900">Email Discovery Rate:</dt>
              <dd className="font-mono">{summary.formulas.email_discovery_rate_pct}</dd>
            </div>
            <div className="flex flex-wrap gap-2">
              <dt className="font-medium text-neutral-900">Reply Rate:</dt>
              <dd className="font-mono">{summary.formulas.reply_rate_pct}</dd>
            </div>
            <div className="flex flex-wrap gap-2">
              <dt className="font-medium text-neutral-900">Conversion Rate:</dt>
              <dd className="font-mono">{summary.formulas.conversion_rate_pct}</dd>
            </div>
          </dl>
        </section>
      )}

      {/* Honest Open-Tracking Notice */}
      <div className="border border-neutral-200 rounded-md bg-white p-4 text-xs text-neutral-600">
        <span className="font-semibold text-neutral-900">Measurement Integrity Notice:</span>{' '}
        {summary.open_tracking_notice} No revenue, open-rate, or pipeline projections are fabricated.
      </div>

      {/* 1. Discovery Metrics */}
      <section className="space-y-3">
        <h3 className="text-sm font-semibold text-neutral-900">Discovery Metrics</h3>
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 border border-neutral-200 rounded-md bg-white divide-y sm:divide-y-0 sm:divide-x divide-neutral-200 overflow-hidden">
          {discoveryCards.map((c) => (
            <div key={c.label} className="p-4">
              <div className="text-xs text-neutral-500">{c.label}</div>
              <div className="mt-1.5 text-xl font-semibold font-mono tabular-nums text-neutral-900">
                {c.value}
              </div>
            </div>
          ))}
        </div>
      </section>

      {/* 2. Outreach Metrics */}
      <section className="space-y-3">
        <h3 className="text-sm font-semibold text-neutral-900">Outreach Metrics</h3>
        <div className="grid grid-cols-2 sm:grid-cols-3 border border-neutral-200 rounded-md bg-white overflow-hidden">
          {outreachCards.map((c, idx) => (
            <div
              key={c.label}
              className={`p-4 border-neutral-200 ${idx >= 3 ? 'border-t' : ''} ${
                idx % 3 !== 2 ? 'sm:border-r' : ''
              } ${idx % 2 === 0 ? 'border-r sm:border-r' : ''}`}
            >
              <div className="text-xs text-neutral-500">{c.label}</div>
              <div className="mt-1.5 text-xl font-semibold font-mono tabular-nums text-neutral-900">
                {c.value}
              </div>
            </div>
          ))}
        </div>
      </section>

      {/* 3. Business Outcomes */}
      <section className="space-y-3">
        <h3 className="text-sm font-semibold text-neutral-900">Business Outcomes</h3>
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 border border-neutral-200 rounded-md bg-white divide-y sm:divide-y-0 sm:divide-x divide-neutral-200 overflow-hidden">
          {businessCards.map((c) => (
            <div key={c.label} className="p-4">
              <div className="text-xs text-neutral-500">{c.label}</div>
              <div className="mt-1.5 text-xl font-semibold font-mono tabular-nums text-neutral-900">
                {c.value}
              </div>
            </div>
          ))}
        </div>
      </section>

      {/* 4. Reply Classification Breakdown */}
      <section className="space-y-3">
        <h3 className="text-sm font-semibold text-neutral-900">Reply Classification Breakdown</h3>
        {replyBreakdown.length === 0 ? (
          <div className="border border-neutral-200 rounded-md bg-white p-6 text-xs text-neutral-500">
            No replies recorded for the selected filters yet.
          </div>
        ) : (
          <div className="border border-neutral-200 rounded-md bg-white overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-neutral-200 text-neutral-500">
                  <th className="py-2.5 px-4 font-medium">Classification</th>
                  <th className="py-2.5 px-4 font-medium text-right">Count</th>
                  <th className="py-2.5 px-4 font-medium text-right">Share of Replies</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-neutral-200">
                {replyBreakdown.map(([cls, count]) => (
                  <tr key={cls} className="hover:bg-neutral-50">
                    <td className="py-2.5 px-4 font-medium text-neutral-900">{cls}</td>
                    <td className="py-2.5 px-4 text-right font-mono tabular-nums text-neutral-900">
                      {count}
                    </td>
                    <td className="py-2.5 px-4 text-right font-mono tabular-nums text-neutral-600">
                      {summary.outreach.replies > 0
                        ? `${Math.round((count / summary.outreach.replies) * 1000) / 10}%`
                        : '0%'}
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
