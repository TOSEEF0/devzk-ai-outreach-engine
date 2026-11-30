import { useMemo, useState } from 'react';
import { Search } from 'lucide-react';
import type {
  ChannelRecord,
  CrmActivityRecord,
  CrmStage,
  DiscoveryCampaignRecord,
  EmailResearchRecord,
  ReplyRecord,
} from '../../shared/types.ts';
import { EmptyState } from '../components/EmptyState.tsx';
import { logCrmActivity } from '../firebase/firestoreOutreachService.ts';
import { updateChannelCrmAndQualification } from '../firebase/firestoreService.ts';

const ALL_14_STAGES: CrmStage[] = [
  'New Lead',
  'Researched',
  'Contact Found',
  'Qualified',
  'Draft Ready',
  'Approved',
  'Contacted',
  'Replied',
  'Interested',
  'Negotiation',
  'Meeting Scheduled',
  'Won',
  'Lost',
  'Do Not Contact',
];

interface CrmPipelinePageProps {
  uid: string;
  channels: ChannelRecord[];
  campaigns: DiscoveryCampaignRecord[];
  researchByChannelId: Record<string, EmailResearchRecord>;
  replies: ReplyRecord[];
  activities: CrmActivityRecord[];
  onSelectProspect: (channelId: string) => void;
  onNavigateDiscovery: () => void;
}

export function CrmPipelinePage({
  uid,
  channels,
  campaigns,
  researchByChannelId,
  replies,
  activities,
  onSelectProspect,
  onNavigateDiscovery,
}: CrmPipelinePageProps) {
  const [search, setSearch] = useState('');
  const [stageFilter, setStageFilter] = useState<'All' | CrmStage>('All');
  const [campaignFilter, setCampaignFilter] = useState('all');
  const [countryFilter, setCountryFilter] = useState('all');
  const [emailFilter, setEmailFilter] = useState<'all' | 'has_email' | 'no_email'>('all');
  const [minScore, setMinScore] = useState(0);
  const [updatingId, setUpdatingId] = useState<string | null>(null);

  const replyByChannel = useMemo(() => new Map(replies.map((r) => [r.channelDocId, r])), [replies]);

  const uniqueCountries = useMemo(() => {
    return Array.from(
      new Set(channels.map((c) => c.reported_country).filter((x): x is string => Boolean(x)))
    ).sort();
  }, [channels]);

  const stageCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const s of ALL_14_STAGES) counts[s] = 0;
    for (const c of channels) {
      const st = c.crm_stage ?? 'New Lead';
      counts[st] = (counts[st] ?? 0) + 1;
    }
    return counts;
  }, [channels]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return channels.filter((c) => {
      const st = c.crm_stage ?? 'New Lead';
      const r = researchByChannelId[c.id];
      const score = c.qualification_score ?? c.relevance_score;
      if (stageFilter !== 'All' && st !== stageFilter) return false;
      if (campaignFilter !== 'all' && !c.campaign_ids.includes(campaignFilter)) return false;
      if (countryFilter !== 'all' && c.reported_country !== countryFilter) return false;
      if (emailFilter === 'has_email' && !r?.primary_email) return false;
      if (emailFilter === 'no_email' && r?.primary_email) return false;
      if (score < minScore) return false;
      if (q) {
        const hay = `${c.channel_name} ${c.niche} ${r?.primary_email ?? ''} ${c.crm_notes ?? ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [
    channels,
    researchByChannelId,
    search,
    stageFilter,
    campaignFilter,
    countryFilter,
    emailFilter,
    minScore,
  ]);

  const handleStageChange = async (channel: ChannelRecord, nextStage: CrmStage) => {
    setUpdatingId(channel.id);
    try {
      const prev = channel.crm_stage ?? 'New Lead';
      await updateChannelCrmAndQualification(channel.id, { crm_stage: nextStage });
      await logCrmActivity(uid, {
        channelDocId: channel.id,
        youtube_channel_id: channel.youtube_channel_id,
        channel_name: channel.channel_name,
        campaign_id: channel.campaign_ids[0] ?? null,
        activity_type:
          nextStage === 'Meeting Scheduled'
            ? 'meeting_scheduled'
            : nextStage === 'Negotiation'
              ? 'proposal_sent'
              : 'stage_change',
        title: `Moved stage: ${prev} → ${nextStage}`,
        details: `Manual CRM pipeline stage update.`,
        previous_stage: prev,
        new_stage: nextStage,
      });
    } finally {
      setUpdatingId(null);
    }
  };

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-lg font-semibold text-neutral-900">Client Acquisition CRM Pipeline</h2>
        <p className="mt-0.5 text-sm text-neutral-600">
          Track every creator prospect across all 14 acquisition stages from discovery to won client.
        </p>
      </div>

      {/* 14-Stage Horizontal Summary Strip */}
      <div className="flex gap-2 overflow-x-auto pb-1">
        <button
          type="button"
          onClick={() => setStageFilter('All')}
          className={`shrink-0 border rounded-md px-3 py-2 text-left text-xs transition-colors ${
            stageFilter === 'All'
              ? 'border-neutral-900 bg-neutral-100 text-neutral-900 font-semibold'
              : 'border-neutral-200 bg-white text-neutral-600 hover:bg-neutral-50'
          }`}
        >
          <div>All Stages</div>
          <div className="font-mono text-sm text-neutral-900 mt-0.5">{channels.length}</div>
        </button>
        {ALL_14_STAGES.map((stage) => (
          <button
            key={stage}
            type="button"
            onClick={() => setStageFilter(stageFilter === stage ? 'All' : stage)}
            className={`shrink-0 border rounded-md px-3 py-2 text-left text-xs transition-colors ${
              stageFilter === stage
                ? 'border-neutral-900 bg-neutral-100 text-neutral-900 font-semibold'
                : 'border-neutral-200 bg-white text-neutral-600 hover:bg-neutral-50'
            }`}
          >
            <div className="whitespace-nowrap">{stage}</div>
            <div className="font-mono text-sm text-neutral-900 mt-0.5">
              {stageCounts[stage] ?? 0}
            </div>
          </button>
        ))}
      </div>

      {/* Multi-Filter Bar */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-2.5 text-xs">
        <div className="lg:col-span-2 relative">
          <Search className="w-3.5 h-3.5 text-neutral-400 absolute left-3 top-2.5" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search channel, niche, email, notes..."
            className="w-full border border-neutral-300 rounded-md pl-8 pr-3 py-1.5 bg-white text-neutral-900"
          />
        </div>
        <select
          value={campaignFilter}
          onChange={(e) => setCampaignFilter(e.target.value)}
          className="border border-neutral-300 rounded-md px-2.5 py-1.5 bg-white text-neutral-900"
        >
          <option value="all">All Campaigns</option>
          {campaigns.map((c) => (
            <option key={c.id} value={c.id}>
              {c.campaign_name}
            </option>
          ))}
        </select>
        <select
          value={countryFilter}
          onChange={(e) => setCountryFilter(e.target.value)}
          className="border border-neutral-300 rounded-md px-2.5 py-1.5 bg-white text-neutral-900"
        >
          <option value="all">All Countries</option>
          {uniqueCountries.map((co) => (
            <option key={co} value={co}>
              {co}
            </option>
          ))}
        </select>
        <select
          value={emailFilter}
          onChange={(e) => setEmailFilter(e.target.value as 'all' | 'has_email' | 'no_email')}
          className="border border-neutral-300 rounded-md px-2.5 py-1.5 bg-white text-neutral-900"
        >
          <option value="all">Email: Any</option>
          <option value="has_email">Has Email</option>
          <option value="no_email">No Email</option>
        </select>
        <input
          type="number"
          min={0}
          max={100}
          value={minScore}
          onChange={(e) => setMinScore(Math.max(0, Math.min(100, Number(e.target.value) || 0)))}
          placeholder="Min score"
          className="border border-neutral-300 rounded-md px-2.5 py-1.5 font-mono text-neutral-900"
        />
      </div>

      {channels.length === 0 ? (
        <EmptyState
          title="CRM Pipeline is empty"
          description="Discover YouTube channels to start building your Devzk video-editing client pipeline."
          actionLabel="Open Lead Discovery"
          onAction={onNavigateDiscovery}
        />
      ) : (
        <div className="border border-neutral-200 rounded-md overflow-x-auto bg-white">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-neutral-200 text-neutral-500">
                <th className="py-2.5 px-4 font-medium">Channel</th>
                <th className="py-2.5 px-4 font-medium">Public Email</th>
                <th className="py-2.5 px-4 font-medium text-right">Score</th>
                <th className="py-2.5 px-4 font-medium">Reply Status</th>
                <th className="py-2.5 px-4 font-medium">CRM Stage</th>
                <th className="py-2.5 px-4 font-medium text-right">Prospect</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-neutral-200">
              {filtered.map((c) => {
                const r = researchByChannelId[c.id];
                const rep = replyByChannel.get(c.id);
                const score = c.qualification_score ?? c.relevance_score;
                return (
                  <tr key={c.id} className="hover:bg-neutral-50">
                    <td className="py-2.5 px-4">
                      <div className="font-medium text-neutral-900">{c.channel_name}</div>
                      <div className="text-[11px] text-neutral-500">
                        {c.niche} · {c.reported_country ?? 'Unknown'}
                      </div>
                    </td>
                    <td className="py-2.5 px-4 font-mono text-neutral-700">
                      {r?.primary_email ?? <span className="text-neutral-400">—</span>}
                    </td>
                    <td className="py-2.5 px-4 text-right font-mono tabular-nums text-neutral-900">
                      {score}/100
                    </td>
                    <td className="py-2.5 px-4 text-neutral-700">
                      {rep ? rep.classification : '—'}
                    </td>
                    <td className="py-2.5 px-4">
                      <select
                        value={c.crm_stage ?? 'New Lead'}
                        disabled={updatingId === c.id}
                        onChange={(e) => void handleStageChange(c, e.target.value as CrmStage)}
                        className="border border-neutral-300 rounded px-2 py-1 text-xs bg-white text-neutral-900"
                      >
                        {ALL_14_STAGES.map((st) => (
                          <option key={st} value={st}>
                            {st}
                          </option>
                        ))}
                      </select>
                    </td>
                    <td className="py-2.5 px-4 text-right">
                      <button
                        type="button"
                        onClick={() => onSelectProspect(c.id)}
                        className="font-medium text-neutral-900 underline underline-offset-2"
                      >
                        Notes &amp; History
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {/* Recent Global CRM Activity Audit Log */}
      {activities.length > 0 && (
        <section className="border border-neutral-200 rounded-md bg-white p-5 space-y-3">
          <h3 className="text-sm font-semibold text-neutral-900">
            Recent Prospect Activity History
          </h3>
          <div className="divide-y divide-neutral-100 text-xs">
            {activities.slice(0, 12).map((act) => (
              <div key={act.id} className="py-2 flex items-start justify-between gap-4">
                <div>
                  <span className="font-semibold text-neutral-900">{act.channel_name}</span> —{' '}
                  <span className="text-neutral-800">{act.title}</span>
                  <div className="text-[11px] text-neutral-500">{act.details}</div>
                </div>
                <div className="text-[11px] font-mono text-neutral-400 whitespace-nowrap">
                  {new Date(act.created_at).toLocaleString()}
                </div>
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
