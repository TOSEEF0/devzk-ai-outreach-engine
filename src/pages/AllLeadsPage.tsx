import { useEffect, useMemo, useState } from 'react';
import { ArrowDown, ArrowUp, Download, ExternalLink, Search } from 'lucide-react';
import { api, type NavSection } from '../api/client.ts';
import { ChannelDetailDrawer } from '../components/ChannelDetailDrawer.tsx';
import { EmptyState } from '../components/EmptyState.tsx';
import { updateChannelResearchStatus } from '../firebase/firestoreService.ts';
import type {
  ChannelRecord,
  DiscoveryCampaignRecord,
  ResearchStatus,
} from '../../shared/types.ts';

interface AllLeadsPageProps {
  onNavigate: (section: NavSection | 'find-leads' | 'discovery-jobs' | 'all-leads') => void;
  channels: ChannelRecord[];
  campaigns: DiscoveryCampaignRecord[];
  loading: boolean;
  initialCampaignId?: string;
}

type SortKey =
  | 'channel_name'
  | 'subscriber_count'
  | 'video_count'
  | 'reported_country'
  | 'niche'
  | 'relevance_score'
  | 'discovered_at'
  | 'research_status';

function isSafeExternalHref(url: string | null | undefined): boolean {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

function formatStatusLabel(status: ResearchStatus): string {
  return status.replace(/_/g, ' ').replace(/\b\w/g, (m) => m.toUpperCase());
}

export function AllLeadsPage({
  onNavigate,
  channels,
  campaigns,
  loading,
  initialCampaignId,
}: AllLeadsPageProps) {
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);

  const [search, setSearch] = useState('');
  const [nicheFilter, setNicheFilter] = useState('all');
  const [countryFilter, setCountryFilter] = useState('all');
  const [statusFilter, setStatusFilter] = useState('all');
  const [minScore, setMinScore] = useState('');
  const [minSubs, setMinSubs] = useState('');
  const [maxSubs, setMaxSubs] = useState('');
  const [campaignId, setCampaignId] = useState<string | undefined>(initialCampaignId);

  const [sortBy, setSortBy] = useState<SortKey>('relevance_score');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc');

  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [inspectedChannelId, setInspectedChannelId] = useState<string | null>(null);

  const [exporting, setExporting] = useState<'csv' | 'excel' | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setCampaignId(initialCampaignId);
    setPage(1);
  }, [initialCampaignId]);

  useEffect(() => {
    if (campaignId && campaigns.length > 0 && !campaigns.some((c) => c.id === campaignId)) {
      setCampaignId(undefined);
      setPage(1);
    }
  }, [campaignId, campaigns]);

  const hasActiveFilters =
    Boolean(campaignId) ||
    search.trim() !== '' ||
    nicheFilter !== 'all' ||
    countryFilter !== 'all' ||
    statusFilter !== 'all' ||
    minScore.trim() !== '' ||
    minSubs.trim() !== '' ||
    maxSubs.trim() !== '';

  const resetAllFilters = () => {
    setCampaignId(undefined);
    setSearch('');
    setNicheFilter('all');
    setCountryFilter('all');
    setStatusFilter('all');
    setMinScore('');
    setMinSubs('');
    setMaxSubs('');
    setPage(1);
  };

  const filterOptions = useMemo(() => {
    const niches = Array.from(
      new Set(channels.map((c) => c.niche.trim()).filter((n) => n.length > 0))
    ).sort((a, b) => a.localeCompare(b));
    const countries = Array.from(
      new Set(
        channels
          .map((c) => c.reported_country?.trim() || '')
          .filter((country) => country.length > 0)
      )
    ).sort((a, b) => a.localeCompare(b));
    return { niches, countries };
  }, [channels]);

  const filteredChannels = useMemo(() => {
    const q = search.trim().toLowerCase();
    const parsedMinScore = minScore.trim() !== '' ? Number.parseInt(minScore, 10) : null;
    const parsedMinSubs = minSubs.trim() !== '' ? Number.parseInt(minSubs, 10) : null;
    const parsedMaxSubs = maxSubs.trim() !== '' ? Number.parseInt(maxSubs, 10) : null;

    const list = channels.filter((c) => {
      if (campaignId && !c.campaign_ids.includes(campaignId)) {
        return false;
      }
      if (nicheFilter !== 'all' && c.niche !== nicheFilter) {
        return false;
      }
      if (countryFilter === 'UNKNOWN') {
        if (c.reported_country) return false;
      } else if (countryFilter !== 'all') {
        if (c.reported_country !== countryFilter) return false;
      }
      if (statusFilter !== 'all' && c.research_status !== statusFilter) {
        return false;
      }
      if (parsedMinScore !== null && !Number.isNaN(parsedMinScore)) {
        if (c.relevance_score < parsedMinScore) return false;
      }
      if (parsedMinSubs !== null && !Number.isNaN(parsedMinSubs)) {
        if (c.subscriber_count === null || c.subscriber_count < parsedMinSubs) return false;
      }
      if (parsedMaxSubs !== null && !Number.isNaN(parsedMaxSubs)) {
        if (c.subscriber_count === null || c.subscriber_count > parsedMaxSubs) return false;
      }
      if (q) {
        const hay = `${c.channel_name} ${c.description} ${c.youtube_channel_id} ${c.custom_url ?? ''} ${c.niche}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    const dir = sortDir === 'asc' ? 1 : -1;
    list.sort((a, b) => {
      switch (sortBy) {
        case 'channel_name':
          return a.channel_name.localeCompare(b.channel_name) * dir;
        case 'subscriber_count': {
          const av = a.subscriber_count ?? -1;
          const bv = b.subscriber_count ?? -1;
          return (av - bv) * dir;
        }
        case 'video_count':
          return (a.video_count - b.video_count) * dir;
        case 'reported_country':
          return (a.reported_country ?? '').localeCompare(b.reported_country ?? '') * dir;
        case 'niche':
          return a.niche.localeCompare(b.niche) * dir;
        case 'discovered_at':
          return a.discovered_at.localeCompare(b.discovered_at) * dir;
        case 'research_status':
          return a.research_status.localeCompare(b.research_status) * dir;
        case 'relevance_score':
        default:
          return (a.relevance_score - b.relevance_score) * dir;
      }
    });

    return list;
  }, [
    channels,
    campaignId,
    search,
    nicheFilter,
    countryFilter,
    statusFilter,
    minScore,
    minSubs,
    maxSubs,
    sortBy,
    sortDir,
  ]);

  const total = filteredChannels.length;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const safePage = Math.min(page, totalPages);

  const pageLeads = useMemo(() => {
    const start = (safePage - 1) * pageSize;
    return filteredChannels.slice(start, start + pageSize);
  }, [filteredChannels, safePage, pageSize]);

  const inspectedChannel = useMemo(
    () => (inspectedChannelId ? channels.find((c) => c.id === inspectedChannelId) ?? null : null),
    [channels, inspectedChannelId]
  );

  const activeCampaignName = useMemo(() => {
    if (!campaignId) return null;
    return campaigns.find((c) => c.id === campaignId)?.campaign_name ?? campaignId;
  }, [campaigns, campaignId]);

  const toggleSort = (col: SortKey) => {
    if (sortBy === col) {
      setSortDir((prev) => (prev === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortBy(col);
      setSortDir('desc');
    }
    setPage(1);
  };

  const toggleSelectAllOnPage = () => {
    const allSelected = pageLeads.length > 0 && pageLeads.every((l) => selectedIds.has(l.id));
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (allSelected) {
        pageLeads.forEach((l) => next.delete(l.id));
      } else {
        pageLeads.forEach((l) => next.add(l.id));
      }
      return next;
    });
  };

  const toggleSelectRow = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleExport = async (format: 'csv' | 'excel') => {
    setExporting(format);
    setError(null);
    try {
      const rows =
        selectedIds.size > 0
          ? channels.filter((c) => selectedIds.has(c.id))
          : filteredChannels;
      if (rows.length === 0) {
        setError('No leads available to export.');
        return;
      }
      await api.exportLeads(format, rows);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Export failed.');
    } finally {
      setExporting(null);
    }
  };

  const handleStatusChange = async (channel: ChannelRecord, status: ResearchStatus) => {
    setError(null);
    try {
      await updateChannelResearchStatus(channel.id, status, channel.previously_contacted);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update lead status in Firestore.');
    }
  };

  const renderSortIcon = (col: SortKey) => {
    if (sortBy !== col) return null;
    return sortDir === 'asc' ? (
      <ArrowUp className="w-3 h-3 inline ml-1" />
    ) : (
      <ArrowDown className="w-3 h-3 inline ml-1" />
    );
  };

  const allOnPageSelected = pageLeads.length > 0 && pageLeads.every((l) => selectedIds.has(l.id));

  return (
    <div className="space-y-5">
      {/* Header & Exports */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h2 className="text-lg font-semibold text-neutral-900">All Leads</h2>
          <p className="mt-0.5 text-sm text-neutral-600">
            {total !== channels.length ? (
              <>
                Showing{' '}
                <span className="font-mono tabular-nums text-neutral-900">
                  {total.toLocaleString()}
                </span>{' '}
                of{' '}
                <span className="font-mono tabular-nums text-neutral-900">
                  {channels.length.toLocaleString()}
                </span>{' '}
                discovered YouTube channels stored in Cloud Firestore.
              </>
            ) : (
              <>
                <span className="font-mono tabular-nums text-neutral-900">
                  {total.toLocaleString()}
                </span>{' '}
                deduplicated YouTube channels stored in Cloud Firestore.
              </>
            )}
            {activeCampaignName ? ` Filtered to campaign "${activeCampaignName}".` : ''}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {hasActiveFilters && (
            <button
              type="button"
              onClick={resetAllFilters}
              className="px-3 py-2 text-xs font-medium border border-neutral-300 bg-white text-neutral-800 rounded-md hover:bg-neutral-50"
            >
              Reset All Filters
            </button>
          )}
          <button
            type="button"
            disabled={total === 0 || exporting !== null}
            onClick={() => void handleExport('csv')}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium border border-neutral-300 bg-white text-neutral-900 rounded-md hover:bg-neutral-50 disabled:opacity-50 whitespace-nowrap"
          >
            <Download className="w-3.5 h-3.5" />
            {exporting === 'csv'
              ? 'Exporting...'
              : selectedIds.size > 0
                ? `Export CSV (${selectedIds.size})`
                : 'Export CSV'}
          </button>
          <button
            type="button"
            disabled={total === 0 || exporting !== null}
            onClick={() => void handleExport('excel')}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium bg-neutral-900 text-white rounded-md hover:bg-neutral-800 disabled:opacity-50 whitespace-nowrap"
          >
            <Download className="w-3.5 h-3.5" />
            {exporting === 'excel'
              ? 'Exporting...'
              : selectedIds.size > 0
                ? `Export Excel (${selectedIds.size})`
                : 'Export Excel'}
          </button>
        </div>
      </div>

      {/* Filter Bar */}
      <div className="border border-neutral-200 rounded-md bg-white p-4 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-3">
        <div className="lg:col-span-2 relative">
          <Search className="w-3.5 h-3.5 text-neutral-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="text"
            value={search}
            onChange={(e) => {
              setSearch(e.target.value);
              setPage(1);
            }}
            placeholder="Search channel name, description, ID..."
            className="w-full border border-neutral-300 rounded-md pl-8 pr-3 py-1.5 text-xs text-neutral-900 focus:outline-none focus:border-neutral-900"
          />
        </div>

        <select
          aria-label="Filter by niche"
          value={nicheFilter}
          onChange={(e) => {
            setNicheFilter(e.target.value);
            setPage(1);
          }}
          className="border border-neutral-300 rounded-md px-2.5 py-1.5 text-xs bg-white text-neutral-900 focus:outline-none focus:border-neutral-900"
        >
          <option value="all">All niches</option>
          {filterOptions.niches.map((n) => (
            <option key={n} value={n}>
              {n}
            </option>
          ))}
        </select>

        <select
          aria-label="Filter by reported country"
          value={countryFilter}
          onChange={(e) => {
            setCountryFilter(e.target.value);
            setPage(1);
          }}
          className="border border-neutral-300 rounded-md px-2.5 py-1.5 text-xs bg-white text-neutral-900 focus:outline-none focus:border-neutral-900"
        >
          <option value="all">All countries</option>
          <option value="UNKNOWN">Unknown country</option>
          {filterOptions.countries.map((c) => (
            <option key={c} value={c}>
              {c}
            </option>
          ))}
        </select>

        <select
          aria-label="Filter by research status"
          value={statusFilter}
          onChange={(e) => {
            setStatusFilter(e.target.value);
            setPage(1);
          }}
          className="border border-neutral-300 rounded-md px-2.5 py-1.5 text-xs bg-white text-neutral-900 focus:outline-none focus:border-neutral-900"
        >
          <option value="all">All statuses</option>
          <option value="discovered">Discovered</option>
          <option value="enriched">Enriched</option>
          <option value="qualified">Qualified</option>
          <option value="below_threshold">Below Threshold</option>
          <option value="contacted">Contacted</option>
        </select>

        <div className="flex items-center gap-2">
          <input
            type="number"
            min={0}
            max={100}
            value={minScore}
            onChange={(e) => {
              setMinScore(e.target.value);
              setPage(1);
            }}
            placeholder="Min score"
            aria-label="Minimum relevance score"
            className="w-full border border-neutral-300 rounded-md px-2.5 py-1.5 text-xs font-mono tabular-nums text-neutral-900 focus:outline-none focus:border-neutral-900"
          />
        </div>

        <div className="lg:col-span-2 flex items-center gap-2">
          <input
            type="number"
            min={0}
            value={minSubs}
            onChange={(e) => {
              setMinSubs(e.target.value);
              setPage(1);
            }}
            placeholder="Min subscribers"
            aria-label="Minimum subscribers"
            className="w-1/2 border border-neutral-300 rounded-md px-2.5 py-1.5 text-xs font-mono tabular-nums text-neutral-900 focus:outline-none focus:border-neutral-900"
          />
          <input
            type="number"
            min={0}
            value={maxSubs}
            onChange={(e) => {
              setMaxSubs(e.target.value);
              setPage(1);
            }}
            placeholder="Max subscribers"
            aria-label="Maximum subscribers"
            className="w-1/2 border border-neutral-300 rounded-md px-2.5 py-1.5 text-xs font-mono tabular-nums text-neutral-900 focus:outline-none focus:border-neutral-900"
          />
        </div>
      </div>

      {error && (
        <div className="border border-red-300 bg-white rounded-md p-4 text-sm text-red-700">
          {error}
        </div>
      )}

      {/* Leads Table */}
      {loading ? (
        <div className="border border-neutral-200 rounded-md bg-white p-8 text-sm text-neutral-500">
          Loading YouTube leads from Cloud Firestore...
        </div>
      ) : pageLeads.length === 0 ? (
        <EmptyState
          title={
            channels.length > 0
              ? 'Active filters are hiding discovered leads'
              : 'No discovered YouTube leads yet'
          }
          description={
            channels.length > 0
              ? `${channels.length.toLocaleString()} channel(s) exist in Cloud Firestore, but none match your active filters.`
              : 'Run a YouTube discovery campaign to discover and save deduplicated YouTube channels.'
          }
          actionLabel={channels.length > 0 ? 'Reset All Filters' : 'Find YouTube Leads'}
          onAction={channels.length > 0 ? resetAllFilters : () => onNavigate('find-leads')}
        />
      ) : (
        <div className="border border-neutral-200 rounded-md bg-white overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-neutral-200 text-neutral-500 bg-white">
                <th className="py-2.5 px-3 w-8">
                  <input
                    type="checkbox"
                    checked={allOnPageSelected}
                    onChange={toggleSelectAllOnPage}
                    aria-label="Select all channels on this page"
                  />
                </th>
                <th className="py-2.5 px-3 font-medium">
                  <button
                    type="button"
                    onClick={() => toggleSort('channel_name')}
                    className="hover:text-neutral-900 whitespace-nowrap"
                  >
                    Channel Name{renderSortIcon('channel_name')}
                  </button>
                </th>
                <th className="py-2.5 px-3 font-medium whitespace-nowrap">Channel URL</th>
                <th className="py-2.5 px-3 font-medium text-right">
                  <button
                    type="button"
                    onClick={() => toggleSort('subscriber_count')}
                    className="hover:text-neutral-900 whitespace-nowrap"
                  >
                    Subscribers{renderSortIcon('subscriber_count')}
                  </button>
                </th>
                <th className="py-2.5 px-3 font-medium text-right">
                  <button
                    type="button"
                    onClick={() => toggleSort('video_count')}
                    className="hover:text-neutral-900 whitespace-nowrap"
                  >
                    Videos{renderSortIcon('video_count')}
                  </button>
                </th>
                <th className="py-2.5 px-3 font-medium">
                  <button
                    type="button"
                    onClick={() => toggleSort('reported_country')}
                    className="hover:text-neutral-900 whitespace-nowrap"
                  >
                    Country{renderSortIcon('reported_country')}
                  </button>
                </th>
                <th className="py-2.5 px-3 font-medium">
                  <button
                    type="button"
                    onClick={() => toggleSort('niche')}
                    className="hover:text-neutral-900 whitespace-nowrap"
                  >
                    Niche{renderSortIcon('niche')}
                  </button>
                </th>
                <th className="py-2.5 px-3 font-medium text-right">
                  <button
                    type="button"
                    onClick={() => toggleSort('relevance_score')}
                    className="hover:text-neutral-900 whitespace-nowrap"
                  >
                    Score{renderSortIcon('relevance_score')}
                  </button>
                </th>
                <th className="py-2.5 px-3 font-medium text-right">
                  <button
                    type="button"
                    onClick={() => toggleSort('discovered_at')}
                    className="hover:text-neutral-900 whitespace-nowrap"
                  >
                    Discovered{renderSortIcon('discovered_at')}
                  </button>
                </th>
                <th className="py-2.5 px-3 font-medium">
                  <button
                    type="button"
                    onClick={() => toggleSort('research_status')}
                    className="hover:text-neutral-900 whitespace-nowrap"
                  >
                    Research Status{renderSortIcon('research_status')}
                  </button>
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-neutral-200">
              {pageLeads.map((lead) => (
                <tr key={lead.id} className="hover:bg-neutral-50">
                  <td className="py-2.5 px-3">
                    <input
                      type="checkbox"
                      checked={selectedIds.has(lead.id)}
                      onChange={() => toggleSelectRow(lead.id)}
                      aria-label={`Select ${lead.channel_name}`}
                    />
                  </td>
                  <td className="py-2.5 px-3">
                    <button
                      type="button"
                      onClick={() => setInspectedChannelId(lead.id)}
                      className="text-left font-medium text-neutral-900 hover:underline underline-offset-2 max-w-[220px] truncate block"
                    >
                      {lead.channel_name}
                    </button>
                  </td>
                  <td className="py-2.5 px-3 whitespace-nowrap">
                    {isSafeExternalHref(lead.channel_url) ? (
                      <a
                        href={lead.channel_url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 text-neutral-600 hover:text-neutral-900 font-mono"
                      >
                        {lead.custom_url || lead.youtube_channel_id.slice(0, 14) + '…'}
                        <ExternalLink className="w-3 h-3 shrink-0" />
                      </a>
                    ) : (
                      <span className="text-neutral-400">Unavailable</span>
                    )}
                  </td>
                  <td className="py-2.5 px-3 text-right font-mono tabular-nums text-neutral-900 whitespace-nowrap">
                    {lead.hidden_subscriber_count || lead.subscriber_count === null
                      ? 'Hidden'
                      : lead.subscriber_count.toLocaleString()}
                  </td>
                  <td className="py-2.5 px-3 text-right font-mono tabular-nums text-neutral-700 whitespace-nowrap">
                    {lead.video_count.toLocaleString()}
                  </td>
                  <td className="py-2.5 px-3 text-neutral-700 whitespace-nowrap">
                    {lead.reported_country ? (
                      <span className="font-mono">{lead.reported_country}</span>
                    ) : lead.location_evidence_type === 'public_business_location' ? (
                      <span className="text-neutral-600">Stated</span>
                    ) : lead.location_evidence_type === 'search_location_context' ? (
                      <span className="text-neutral-500">Context only</span>
                    ) : (
                      <span className="text-neutral-400">Unknown</span>
                    )}
                  </td>
                  <td className="py-2.5 px-3 text-neutral-700 whitespace-nowrap">{lead.niche}</td>
                  <td className="py-2.5 px-3 text-right font-mono tabular-nums whitespace-nowrap">
                    <button
                      type="button"
                      onClick={() => setInspectedChannelId(lead.id)}
                      className="font-semibold text-neutral-900 hover:underline underline-offset-2"
                      title="View score breakdown"
                    >
                      {lead.relevance_score} / 100
                    </button>
                  </td>
                  <td className="py-2.5 px-3 text-right font-mono tabular-nums text-neutral-500 whitespace-nowrap">
                    {new Date(lead.discovered_at).toLocaleDateString()}
                  </td>
                  <td className="py-2.5 px-3 whitespace-nowrap">
                    <select
                      aria-label={`Research status for ${lead.channel_name}`}
                      value={lead.research_status}
                      onChange={(e) =>
                        void handleStatusChange(lead, e.target.value as ResearchStatus)
                      }
                      className="border border-neutral-200 rounded px-2 py-1 text-xs bg-white text-neutral-800 focus:outline-none focus:border-neutral-900"
                    >
                      <option value="discovered">{formatStatusLabel('discovered')}</option>
                      <option value="enriched">{formatStatusLabel('enriched')}</option>
                      <option value="qualified">{formatStatusLabel('qualified')}</option>
                      <option value="below_threshold">{formatStatusLabel('below_threshold')}</option>
                      <option value="contacted">{formatStatusLabel('contacted')}</option>
                    </select>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>

          {/* Pagination Footer */}
          <div className="px-4 py-3 border-t border-neutral-200 flex flex-wrap items-center justify-between gap-3 text-xs text-neutral-600">
            <div className="flex items-center gap-3">
              <span className="font-mono tabular-nums">
                Page {safePage} of {totalPages} ({total.toLocaleString()} leads)
              </span>
              <select
                aria-label="Rows per page"
                value={pageSize}
                onChange={(e) => {
                  setPageSize(Number.parseInt(e.target.value, 10));
                  setPage(1);
                }}
                className="border border-neutral-200 rounded px-2 py-1 bg-white text-neutral-800"
              >
                <option value={25}>25 / page</option>
                <option value={50}>50 / page</option>
                <option value={100}>100 / page</option>
              </select>
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={safePage <= 1}
                onClick={() => setPage((p) => Math.max(1, p - 1))}
                className="px-3 py-1.5 border border-neutral-300 rounded-md bg-white text-neutral-800 hover:bg-neutral-50 disabled:opacity-40"
              >
                Previous
              </button>
              <button
                type="button"
                disabled={safePage >= totalPages}
                onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                className="px-3 py-1.5 border border-neutral-300 rounded-md bg-white text-neutral-800 hover:bg-neutral-50 disabled:opacity-40"
              >
                Next
              </button>
            </div>
          </div>
        </div>
      )}

      <ChannelDetailDrawer
        channel={inspectedChannel}
        onClose={() => setInspectedChannelId(null)}
        onStatusChange={handleStatusChange}
      />
    </div>
  );
}
