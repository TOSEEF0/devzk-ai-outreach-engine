import { useMemo, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import type {
  ChannelRecord,
  EmailResearchRecord,
  LeadCategory,
  UserSettingsRecord,
} from '../../shared/types.ts';
import { api } from '../api/client.ts';
import { EmptyState } from '../components/EmptyState.tsx';
import { updateChannelCrmAndQualification } from '../firebase/firestoreService.ts';

interface QualifiedLeadsPageProps {
  channels: ChannelRecord[];
  researchByChannelId: Record<string, EmailResearchRecord>;
  suppressedEmailSet: Set<string>;
  settings: UserSettingsRecord;
  onSelectProspect: (channelId: string) => void;
  onNavigateDiscovery: () => void;
}

const CATEGORIES: Array<'All' | LeadCategory> = [
  'All',
  'High Priority',
  'Good Potential',
  'Low Priority',
  'Needs Review',
  'Do Not Contact',
];

export function QualifiedLeadsPage({
  channels,
  researchByChannelId,
  suppressedEmailSet,
  settings,
  onSelectProspect,
  onNavigateDiscovery,
}: QualifiedLeadsPageProps) {
  const [categoryFilter, setCategoryFilter] = useState<'All' | LeadCategory>('All');
  const [minScore, setMinScore] = useState(0);
  const [rescoring, setRescoring] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [expandedId, setExpandedId] = useState<string | null>(null);

  const rankedChannels = useMemo(() => {
    return [...channels]
      .filter((c) => {
        const score = c.qualification_score ?? c.relevance_score;
        const cat = c.lead_category ?? (c.do_not_contact ? 'Do Not Contact' : 'Needs Review');
        if (categoryFilter !== 'All' && cat !== categoryFilter) return false;
        if (score < minScore) return false;
        return true;
      })
      .sort((a, b) => (b.qualification_score ?? b.relevance_score) - (a.qualification_score ?? a.relevance_score));
  }, [channels, categoryFilter, minScore]);

  const unscoredCount = useMemo(
    () => channels.filter((c) => c.qualification_score == null).length,
    [channels]
  );

  const hasActiveFilters = categoryFilter !== 'All' || minScore > 0;
  const resetFilters = () => {
    setCategoryFilter('All');
    setMinScore(0);
  };

  const countsByCategory = useMemo(() => {
    const counts: Record<string, number> = {
      'High Priority': 0,
      'Good Potential': 0,
      'Low Priority': 0,
      'Needs Review': 0,
      'Do Not Contact': 0,
    };
    for (const c of channels) {
      const cat = c.lead_category ?? (c.do_not_contact ? 'Do Not Contact' : 'Needs Review');
      counts[cat] = (counts[cat] ?? 0) + 1;
    }
    return counts;
  }, [channels]);

  const handleRescoreAll = async () => {
    if (channels.length === 0) return;
    setRescoring(true);
    setStatusMessage(`Scoring ${channels.length} prospect(s) with configured qualification weights...`);
    let updated = 0;
    try {
      for (const c of channels) {
        const r = researchByChannelId[c.id] ?? null;
        const isSup = Boolean(
          r?.primary_email && suppressedEmailSet.has(r.primary_email.trim().toLowerCase())
        );
        const result = await api.evaluateQualification({
          channel: c,
          research: r,
          isSuppressed: isSup,
          weights: settings.scoringWeights,
        });
        await updateChannelCrmAndQualification(c.id, {
          qualification_score: result.overall_score,
          lead_category: result.category,
          qualification_breakdown: result,
        });
        updated += 1;
      }
      setStatusMessage(`Updated explainable 0–100 qualification scores for ${updated} prospect(s).`);
    } catch (err) {
      setStatusMessage(err instanceof Error ? err.message : 'Failed to re-score leads.');
    } finally {
      setRescoring(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h2 className="text-lg font-semibold text-neutral-900">Qualified Leads</h2>
          <p className="mt-0.5 text-sm text-neutral-600">
            Explainable 0–100 scoring across niche alignment, video-editing fit, public business
            contact, upload activity, commercial signals, and research quality.
          </p>
        </div>
        <button
          type="button"
          disabled={rescoring || channels.length === 0}
          onClick={() => void handleRescoreAll()}
          className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium bg-neutral-900 text-white rounded-md hover:bg-neutral-800 disabled:opacity-50"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${rescoring ? 'animate-spin' : ''}`} />
          {rescoring ? 'Re-scoring...' : 'Re-score All Prospects'}
        </button>
      </div>

      {statusMessage && (
        <div className="border border-neutral-200 rounded-md bg-white px-4 py-3 text-xs text-neutral-700">
          {statusMessage}
        </div>
      )}

      {channels.length > 0 && unscoredCount > 0 && (
        <div className="border border-amber-300 rounded-md bg-white px-4 py-3 text-xs text-amber-900 flex flex-wrap items-center justify-between gap-3">
          <span>
            {unscoredCount.toLocaleString()} discovered prospect(s) have not been scored with the
            8-factor qualification engine yet (currently ranked by discovery relevance score).
          </span>
          <button
            type="button"
            disabled={rescoring}
            onClick={() => void handleRescoreAll()}
            className="px-3 py-1.5 text-xs font-medium bg-neutral-900 text-white rounded-md hover:bg-neutral-800 disabled:opacity-50"
          >
            {rescoring ? 'Scoring...' : 'Score Prospects Now'}
          </button>
        </div>
      )}

      {/* Category Summary Row */}
      <div className="grid grid-cols-2 sm:grid-cols-5 border border-neutral-200 rounded-md divide-y sm:divide-y-0 sm:divide-x divide-neutral-200 bg-white">
        {(['High Priority', 'Good Potential', 'Low Priority', 'Needs Review', 'Do Not Contact'] as LeadCategory[]).map(
          (cat) => (
            <button
              key={cat}
              type="button"
              onClick={() => setCategoryFilter(categoryFilter === cat ? 'All' : cat)}
              className={`p-4 text-left hover:bg-neutral-50 transition-colors ${
                categoryFilter === cat ? 'bg-neutral-50' : ''
              }`}
            >
              <div className="text-xs text-neutral-500">{cat}</div>
              <div className="mt-1 text-xl font-semibold font-mono tabular-nums text-neutral-900">
                {countsByCategory[cat] ?? 0}
              </div>
            </button>
          )
        )}
      </div>

      {/* Filters */}
      <div className="flex flex-wrap items-center gap-3 text-xs">
        <select
          value={categoryFilter}
          onChange={(e) => setCategoryFilter(e.target.value as 'All' | LeadCategory)}
          className="border border-neutral-300 rounded-md px-3 py-1.5 bg-white text-neutral-900"
        >
          {CATEGORIES.map((cat) => (
            <option key={cat} value={cat}>
              Category: {cat}
            </option>
          ))}
        </select>
        <label className="flex items-center gap-2 text-neutral-700">
          Min Score:
          <input
            type="number"
            min={0}
            max={100}
            value={minScore}
            onChange={(e) => setMinScore(Math.max(0, Math.min(100, Number(e.target.value) || 0)))}
            className="w-20 border border-neutral-300 rounded-md px-2 py-1.5 font-mono text-neutral-900"
          />
        </label>
        {hasActiveFilters && (
          <button
            type="button"
            onClick={resetFilters}
            className="px-2.5 py-1.5 border border-neutral-300 rounded-md bg-white text-neutral-800 hover:bg-neutral-50"
          >
            Reset Filters
          </button>
        )}
        <span className="text-neutral-500">
          Showing {rankedChannels.length} of {channels.length} prospects
        </span>
      </div>

      {channels.length === 0 ? (
        <EmptyState
          title="No prospects to qualify yet"
          description="Discover YouTube leads and run email research to populate explainable 0–100 qualification scores."
          actionLabel="Open Lead Discovery"
          onAction={onNavigateDiscovery}
        />
      ) : rankedChannels.length === 0 ? (
        <EmptyState
          title="No prospects match your active filters"
          description={`${channels.length.toLocaleString()} prospect(s) exist, but none match the selected category and minimum score.`}
          actionLabel="Reset Filters"
          onAction={resetFilters}
        />
      ) : (
        <div className="border border-neutral-200 rounded-md overflow-x-auto bg-white">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-neutral-200 text-neutral-500">
                <th className="py-2.5 px-4 font-medium">Channel</th>
                <th className="py-2.5 px-4 font-medium text-right">Score</th>
                <th className="py-2.5 px-4 font-medium">Category</th>
                <th className="py-2.5 px-4 font-medium">Public Email</th>
                <th className="py-2.5 px-4 font-medium">Recommended Next Action</th>
                <th className="py-2.5 px-4 font-medium text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-neutral-200">
              {rankedChannels.map((c) => {
                const r = researchByChannelId[c.id];
                const breakdown = c.qualification_breakdown;
                const score = c.qualification_score ?? c.relevance_score;
                const expanded = expandedId === c.id;
                return (
                  <tr key={c.id} className="align-top hover:bg-neutral-50">
                    <td className="py-3 px-4">
                      <div className="font-medium text-neutral-900">{c.channel_name}</div>
                      <div className="text-[11px] text-neutral-500">
                        {c.niche} ·{' '}
                        {c.subscriber_count !== null
                          ? `${c.subscriber_count.toLocaleString()} subs`
                          : 'Hidden subs'}
                      </div>
                      {expanded && breakdown && (
                        <div className="mt-3 pt-2 border-t border-neutral-200 space-y-2">
                          <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                            {breakdown.factors.map((f) => (
                              <div key={f.id} className="text-[11px] text-neutral-700">
                                <span className="font-medium text-neutral-900">{f.label}:</span>{' '}
                                <span className="font-mono">
                                  {f.points}/{f.max_points}
                                </span>{' '}
                                — {f.evidence}
                              </div>
                            ))}
                          </div>
                          {breakdown.missing_information.length > 0 && (
                            <div className="text-[11px] text-neutral-500">
                              <strong>Missing info:</strong>{' '}
                              {breakdown.missing_information.join(' · ')}
                            </div>
                          )}
                        </div>
                      )}
                    </td>
                    <td className="py-3 px-4 text-right font-mono tabular-nums font-semibold text-neutral-900">
                      {score}/100
                    </td>
                    <td className="py-3 px-4 text-neutral-800 font-medium">
                      {c.lead_category ?? (c.do_not_contact ? 'Do Not Contact' : 'Unscored')}
                    </td>
                    <td className="py-3 px-4 font-mono text-neutral-700">
                      {r?.primary_email ?? <span className="text-neutral-400">None</span>}
                    </td>
                    <td className="py-3 px-4 text-neutral-600 max-w-sm">
                      {breakdown?.recommended_next_action ??
                        'Click "Re-score All Prospects" to generate an explainable action plan.'}
                    </td>
                    <td className="py-3 px-4 text-right whitespace-nowrap space-x-3">
                      {breakdown && (
                        <button
                          type="button"
                          onClick={() => setExpandedId(expanded ? null : c.id)}
                          className="text-neutral-600 underline underline-offset-2 hover:text-neutral-900"
                        >
                          {expanded ? 'Hide Factors' : 'Breakdown'}
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => onSelectProspect(c.id)}
                        className="font-medium text-neutral-900 underline underline-offset-2 hover:text-neutral-600"
                      >
                        Inspect
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
