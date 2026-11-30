import { useMemo, useRef, useState } from 'react';
import { Download, Pause, Play, RefreshCw, Search, Square } from 'lucide-react';
import type {
  ChannelRecord,
  DiscoveredEmailRecord,
  DiscoveryCampaignRecord,
  EmailResearchRecord,
  EmailValidationStatus,
  LeadResearchProgressStatus,
  PersonalizedDraftRecord,
  ReplyRecord,
  ResearchDepth,
  ResearchExportRow,
  ResearchJobMode,
  ResearchJobRecord,
  SendingQueueItemRecord,
  UserSettingsRecord,
} from '../../shared/types.ts';
import { api } from '../api/client.ts';
import { EmptyState } from '../components/EmptyState.tsx';
import {
  type ResearchEngineSignal,
  runBulkResearchJob,
} from '../firebase/firestoreResearchEngine.ts';

interface EmailResearchPageProps {
  uid: string;
  channels: ChannelRecord[];
  campaigns: DiscoveryCampaignRecord[];
  researchByChannelId: Record<string, EmailResearchRecord>;
  discoveredEmails: DiscoveredEmailRecord[];
  draftsByChannelId: Record<string, PersonalizedDraftRecord>;
  queueItems: SendingQueueItemRecord[];
  replies: ReplyRecord[];
  researchJobs: ResearchJobRecord[];
  settings: UserSettingsRecord;
  suppressedEmailSet: Set<string>;
  onSelectProspect: (channelId: string) => void;
  onNavigateDiscovery: () => void;
}

export function EmailResearchPage({
  uid,
  channels,
  campaigns,
  researchByChannelId,
  discoveredEmails,
  draftsByChannelId,
  queueItems,
  replies,
  researchJobs,
  settings,
  suppressedEmailSet,
  onSelectProspect,
  onNavigateDiscovery,
}: EmailResearchPageProps) {
  const [searchText, setSearchText] = useState('');
  const [campaignFilter, setCampaignFilter] = useState('all');
  const [emailPresenceFilter, setEmailPresenceFilter] = useState<'all' | 'has_email' | 'no_email'>('all');
  const [validationFilter, setValidationFilter] = useState<string>('all');
  const [progressFilter, setProgressFilter] = useState<string>('all');
  const [draftFilter, setDraftFilter] = useState<string>('all');
  const [dncFilter, setDncFilter] = useState<'hide_dnc' | 'all' | 'only_dnc'>('hide_dnc');

  const [researchDepth, setResearchDepth] = useState<ResearchDepth>(
    settings.defaultResearchDepth ?? 'standard'
  );
  const [generateDraftsWithResearch, setGenerateDraftsWithResearch] = useState(false);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);

  const signalRef = useRef<ResearchEngineSignal>('run');
  const [runningBulk, setRunningBulk] = useState(false);
  const [bulkStatusText, setBulkStatusText] = useState<string | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [exporting, setExporting] = useState<'csv' | 'excel' | null>(null);

  const filteredChannels = useMemo(() => {
    const q = searchText.trim().toLowerCase();
    return channels.filter((c) => {
      const r = researchByChannelId[c.id];
      const d = draftsByChannelId[c.id];
      const hasEmail = Boolean(r?.primary_email);
      const valStatus: EmailValidationStatus = r?.primary_validation_status ?? 'Not Found';
      const progress: LeadResearchProgressStatus = c.do_not_contact
        ? 'skipped_dnc'
        : r?.research_progress ?? 'pending';

      if (dncFilter === 'hide_dnc' && c.do_not_contact) return false;
      if (dncFilter === 'only_dnc' && !c.do_not_contact) return false;
      if (campaignFilter !== 'all' && !c.campaign_ids.includes(campaignFilter)) return false;
      if (emailPresenceFilter === 'has_email' && !hasEmail) return false;
      if (emailPresenceFilter === 'no_email' && hasEmail) return false;
      if (validationFilter !== 'all' && valStatus !== validationFilter) return false;
      if (progressFilter !== 'all' && progress !== progressFilter) return false;
      if (draftFilter === 'has_draft' && !d) return false;
      if (draftFilter === 'no_draft' && d) return false;
      if (draftFilter === 'needs_review' && !d?.needs_manual_personalization) return false;

      if (q) {
        const hay = `${c.channel_name} ${c.niche} ${r?.primary_email ?? ''} ${r?.official_website_url ?? ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [
    channels,
    researchByChannelId,
    draftsByChannelId,
    searchText,
    campaignFilter,
    emailPresenceFilter,
    validationFilter,
    progressFilter,
    draftFilter,
    dncFilter,
  ]);

  const hasActiveFilters =
    searchText.trim() !== '' ||
    campaignFilter !== 'all' ||
    emailPresenceFilter !== 'all' ||
    validationFilter !== 'all' ||
    progressFilter !== 'all' ||
    draftFilter !== 'all' ||
    dncFilter !== 'hide_dnc';

  const resetFilters = () => {
    setSearchText('');
    setCampaignFilter('all');
    setEmailPresenceFilter('all');
    setValidationFilter('all');
    setProgressFilter('all');
    setDraftFilter('all');
    setDncFilter('hide_dnc');
  };

  const toggleSelect = (id: string) => {
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  const toggleSelectAllVisible = () => {
    const visibleIds = filteredChannels.map((c) => c.id);
    if (visibleIds.every((id) => selectedIds.includes(id))) {
      setSelectedIds([]);
    } else {
      setSelectedIds(visibleIds);
    }
  };

  const startBulkMode = async (mode: ResearchJobMode) => {
    setErrorText(null);
    let targetLeads: ChannelRecord[] = [];
    if (mode === 'all') {
      targetLeads = filteredChannels.filter((c) => !c.do_not_contact);
    } else if (mode === 'selected') {
      targetLeads = channels.filter((c) => selectedIds.includes(c.id) && !c.do_not_contact);
    } else if (mode === 'without_email') {
      targetLeads = filteredChannels.filter(
        (c) => !c.do_not_contact && !researchByChannelId[c.id]?.primary_email
      );
    } else if (mode === 'retry_failed') {
      targetLeads = filteredChannels.filter(
        (c) => !c.do_not_contact && researchByChannelId[c.id]?.research_progress === 'failed'
      );
    } else if (mode === 'drafts_only') {
      targetLeads = filteredChannels.filter(
        (c) => !c.do_not_contact && Boolean(researchByChannelId[c.id]?.primary_email) && !draftsByChannelId[c.id]
      );
    }

    if (targetLeads.length === 0) {
      setErrorText('No eligible leads match that bulk action.');
      return;
    }

    signalRef.current = 'run';
    setRunningBulk(true);
    setBulkStatusText(`Starting ${mode.replace(/_/g, ' ')} for ${targetLeads.length} lead(s)...`);

    try {
      const existingWorkspaceEmails = discoveredEmails.map((e) => e.email_normalized);
      const result = await runBulkResearchJob({
        uid,
        mode,
        leads: targetLeads,
        existingResearchByChannelId: researchByChannelId,
        existingWorkspaceEmails,
        suppressedEmailSet,
        batchSize: settings.researchBatchSize ?? 3,
        delayMs: settings.researchDelayMs ?? 1200,
        researchDepth,
        generateDrafts: mode === 'drafts_only' ? true : generateDraftsWithResearch,
        geminiModel: settings.geminiModel ?? 'gemini-4-hydrogen',
        emailTone: settings.defaultEmailTone ?? 'professional',
        businessWebsite: settings.businessWebsite ?? null,
        scoringWeights: settings.scoringWeights,
        getSignal: () => signalRef.current,
        onLeadProcessed: (name, idx, total) => {
          setBulkStatusText(`Processed ${idx}/${total}: ${name}`);
        },
      });
      setBulkStatusText(
        `Finished (${result.finalStatus}): ${result.processed} processed · ${result.emailsFound} public emails found · ${result.draftsGenerated} drafts generated · ${result.failed} failed.`
      );
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : 'Bulk research job failed.');
    } finally {
      setRunningBulk(false);
    }
  };

  const handleExport = async (format: 'csv' | 'excel') => {
    setExporting(format);
    setErrorText(null);
    try {
      const queueByChannel = new Map(queueItems.map((q) => [q.channelDocId, q]));
      const replyByChannel = new Map(replies.map((r) => [r.channelDocId, r]));
      const rows: ResearchExportRow[] = filteredChannels.map((c) => {
        const r = researchByChannelId[c.id];
        const d = draftsByChannelId[c.id];
        const q = queueByChannel.get(c.id);
        const rep = replyByChannel.get(c.id);
        return {
          channel_name: c.channel_name,
          channel_url: c.channel_url,
          subscriber_count: c.subscriber_count,
          hidden_subscriber_count: c.hidden_subscriber_count,
          niche: c.niche,
          reported_country: c.reported_country,
          location_evidence_summary: c.location_evidence?.summary ?? '',
          official_website_url: r?.official_website_url ?? c.public_website_url,
          public_business_email: r?.primary_email ?? null,
          email_source_url: r?.primary_email_source_url ?? null,
          validation_status: r?.primary_validation_status ?? 'Not Found',
          research_status: c.do_not_contact ? 'skipped_dnc' : r?.research_progress ?? 'pending',
          draft_subject: d?.subject ?? null,
          draft_body: d?.body ?? null,
          crm_stage: c.crm_stage ?? 'New Lead',
          qualification_score: c.qualification_score ?? null,
          lead_category: c.lead_category ?? null,
          outreach_status: q?.status ?? 'not_queued',
          reply_classification: rep?.classification ?? null,
        };
      });
      await api.exportResearchLeads(format, rows);
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : 'Export failed.');
    } finally {
      setExporting(null);
    }
  };

  const latestJob = researchJobs[0] ?? null;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h2 className="text-lg font-semibold text-neutral-900">Public Business Email Research</h2>
          <p className="mt-0.5 text-sm text-neutral-600">
            Deep multi-source extraction across YouTube public descriptions, official creator
            websites, contact/media-kit pages, and free public web search. Never guesses or fabricates emails.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={exporting !== null || filteredChannels.length === 0}
            onClick={() => void handleExport('csv')}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium border border-neutral-300 rounded-md bg-white text-neutral-800 hover:bg-neutral-50 disabled:opacity-50"
          >
            <Download className="w-3.5 h-3.5" />
            {exporting === 'csv' ? 'Exporting...' : 'Export CSV'}
          </button>
          <button
            type="button"
            disabled={exporting !== null || filteredChannels.length === 0}
            onClick={() => void handleExport('excel')}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium border border-neutral-300 rounded-md bg-white text-neutral-800 hover:bg-neutral-50 disabled:opacity-50"
          >
            <Download className="w-3.5 h-3.5" />
            {exporting === 'excel' ? 'Exporting...' : 'Export Excel'}
          </button>
        </div>
      </div>

      {/* Bulk Research Controls */}
      <section className="border border-neutral-200 rounded-md bg-white p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-3">
            <label className="text-xs font-medium text-neutral-700 flex items-center gap-1.5">
              Depth:
              <select
                value={researchDepth}
                onChange={(e) => setResearchDepth(e.target.value as ResearchDepth)}
                disabled={runningBulk}
                className="border border-neutral-300 rounded-md px-2.5 py-1 text-xs bg-white text-neutral-900"
              >
                <option value="standard">Standard (Fast)</option>
                <option value="deep">Deep (Expanded Web + 5 Videos)</option>
                <option value="maximum">Maximum (Multi-Site + Social Profiles)</option>
              </select>
            </label>
            <label className="inline-flex items-center gap-1.5 text-xs text-neutral-700 cursor-pointer">
              <input
                type="checkbox"
                checked={generateDraftsWithResearch}
                onChange={(e) => setGenerateDraftsWithResearch(e.target.checked)}
                disabled={runningBulk}
                className="rounded border-neutral-300"
              />
              Also generate Gemini drafts automatically
            </label>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {!runningBulk ? (
              <>
                <button
                  type="button"
                  onClick={() => void startBulkMode('without_email')}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-neutral-900 text-white rounded-md hover:bg-neutral-800"
                >
                  <Play className="w-3 h-3" />
                  Research Missing Emails
                </button>
                <button
                  type="button"
                  disabled={selectedIds.length === 0}
                  onClick={() => void startBulkMode('selected')}
                  className="px-3 py-1.5 text-xs font-medium border border-neutral-300 rounded-md text-neutral-900 hover:bg-neutral-50 disabled:opacity-50"
                >
                  Research Selected ({selectedIds.length})
                </button>
                <button
                  type="button"
                  onClick={() => void startBulkMode('all')}
                  className="px-3 py-1.5 text-xs font-medium border border-neutral-300 rounded-md text-neutral-700 hover:bg-neutral-50"
                >
                  Research All Visible
                </button>
                <button
                  type="button"
                  onClick={() => void startBulkMode('retry_failed')}
                  className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium border border-neutral-300 rounded-md text-neutral-700 hover:bg-neutral-50"
                >
                  <RefreshCw className="w-3 h-3" />
                  Retry Failed
                </button>
                <button
                  type="button"
                  onClick={() => void startBulkMode('drafts_only')}
                  className="px-3 py-1.5 text-xs font-medium border border-neutral-300 rounded-md text-neutral-700 hover:bg-neutral-50"
                >
                  Generate Missing Drafts
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  onClick={() => {
                    signalRef.current = 'pause';
                    setBulkStatusText('Pausing after current batch finishes...');
                  }}
                  className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium border border-neutral-300 rounded-md text-neutral-900 hover:bg-neutral-50"
                >
                  <Pause className="w-3 h-3" />
                  Pause
                </button>
                <button
                  type="button"
                  onClick={() => {
                    signalRef.current = 'cancel';
                    setBulkStatusText('Cancelling after current batch finishes...');
                  }}
                  className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium border border-red-300 rounded-md text-red-700 hover:bg-red-50"
                >
                  <Square className="w-3 h-3" />
                  Cancel
                </button>
              </>
            )}
          </div>
        </div>

        <div className="text-[11px] text-neutral-500">
          Runs bounded-concurrency batches across YouTube metadata, official creator/agency websites
          (robots.txt &amp; SSRF-checked), and public web search (Google CSE / Brave Search when
          configured, otherwise free DuckDuckGo public HTML reader).
        </div>

        {(bulkStatusText || latestJob) && (
          <div className="border-t border-neutral-100 pt-2.5 flex flex-wrap items-center justify-between gap-2 text-xs text-neutral-600">
            <span>{bulkStatusText ?? `Last job (${latestJob?.mode}): ${latestJob?.status}`}</span>
            {latestJob && (
              <span className="font-mono text-[11px] text-neutral-500">
                Processed {latestJob.processed_count}/{latestJob.total_leads} · Emails{' '}
                {latestJob.emails_found_count} · Drafts {latestJob.drafts_generated_count} · Failed{' '}
                {latestJob.failed_count}
              </span>
            )}
          </div>
        )}

        {errorText && <div className="text-xs text-red-700">{errorText}</div>}
      </section>

      {/* Filter Bar */}
      <section className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-7 gap-2.5">
        <div className="lg:col-span-2 relative">
          <Search className="w-3.5 h-3.5 text-neutral-400 absolute left-3 top-2.5" />
          <input
            type="text"
            value={searchText}
            onChange={(e) => setSearchText(e.target.value)}
            placeholder="Search channel, email, website..."
            className="w-full border border-neutral-300 rounded-md pl-8 pr-3 py-1.5 text-xs text-neutral-900 bg-white"
          />
        </div>
        <select
          value={campaignFilter}
          onChange={(e) => setCampaignFilter(e.target.value)}
          className="border border-neutral-300 rounded-md px-2.5 py-1.5 text-xs bg-white text-neutral-900"
        >
          <option value="all">All Campaigns</option>
          {campaigns.map((c) => (
            <option key={c.id} value={c.id}>
              {c.campaign_name}
            </option>
          ))}
        </select>
        <select
          value={emailPresenceFilter}
          onChange={(e) => setEmailPresenceFilter(e.target.value as 'all' | 'has_email' | 'no_email')}
          className="border border-neutral-300 rounded-md px-2.5 py-1.5 text-xs bg-white text-neutral-900"
        >
          <option value="all">Email: All</option>
          <option value="has_email">Has Public Email</option>
          <option value="no_email">No Email Found</option>
        </select>
        <select
          value={validationFilter}
          onChange={(e) => setValidationFilter(e.target.value)}
          className="border border-neutral-300 rounded-md px-2.5 py-1.5 text-xs bg-white text-neutral-900"
        >
          <option value="all">Validation: All</option>
          <option value="MX Available">MX Available</option>
          <option value="Domain Valid">Domain Valid</option>
          <option value="Syntax Valid">Syntax Valid</option>
          <option value="Needs Review">Needs Review</option>
          <option value="Duplicate">Duplicate</option>
          <option value="Invalid">Invalid</option>
          <option value="Not Found">Not Found</option>
        </select>
        <select
          value={progressFilter}
          onChange={(e) => setProgressFilter(e.target.value)}
          className="border border-neutral-300 rounded-md px-2.5 py-1.5 text-xs bg-white text-neutral-900"
        >
          <option value="all">Research: All</option>
          <option value="pending">Pending</option>
          <option value="completed">Completed</option>
          <option value="failed">Failed</option>
        </select>
        <select
          value={dncFilter}
          onChange={(e) => setDncFilter(e.target.value as 'hide_dnc' | 'all' | 'only_dnc')}
          className="border border-neutral-300 rounded-md px-2.5 py-1.5 text-xs bg-white text-neutral-900"
        >
          <option value="hide_dnc">Hide Do Not Contact</option>
          <option value="all">Include DNC</option>
          <option value="only_dnc">Only DNC</option>
        </select>
      </section>

      {/* 9-Column Table */}
      {channels.length === 0 ? (
        <EmptyState
          title="No discovered YouTube channels yet"
          description="Discover YouTube channels in Lead Discovery first, then return here to run public business email research."
          actionLabel="Open Lead Discovery"
          onAction={onNavigateDiscovery}
        />
      ) : filteredChannels.length === 0 ? (
        <EmptyState
          title="No channels match your research filters"
          description={`${channels.length.toLocaleString()} channel(s) are available, but none match your active filters.`}
          actionLabel={hasActiveFilters ? 'Reset Filters' : 'Open Lead Discovery'}
          onAction={hasActiveFilters ? resetFilters : onNavigateDiscovery}
        />
      ) : (
        <div className="border border-neutral-200 rounded-md overflow-x-auto bg-white">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-neutral-200 text-neutral-500">
                <th className="py-2.5 px-3 w-8">
                  <input
                    type="checkbox"
                    checked={
                      filteredChannels.length > 0 &&
                      filteredChannels.every((c) => selectedIds.includes(c.id))
                    }
                    onChange={toggleSelectAllVisible}
                  />
                </th>
                <th className="py-2.5 px-3 font-medium">Channel</th>
                <th className="py-2.5 px-3 font-medium text-right">Subscribers</th>
                <th className="py-2.5 px-3 font-medium">Official Website</th>
                <th className="py-2.5 px-3 font-medium">Public Business Email</th>
                <th className="py-2.5 px-3 font-medium">Source</th>
                <th className="py-2.5 px-3 font-medium">Validation</th>
                <th className="py-2.5 px-3 font-medium">Research</th>
                <th className="py-2.5 px-3 font-medium">Draft</th>
                <th className="py-2.5 px-3 font-medium text-right">Inspect</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-neutral-200">
              {filteredChannels.map((c) => {
                const r = researchByChannelId[c.id];
                const d = draftsByChannelId[c.id];
                const isSup = Boolean(
                  r?.primary_email && suppressedEmailSet.has(r.primary_email.toLowerCase())
                );
                return (
                  <tr key={c.id} className="hover:bg-neutral-50">
                    <td className="py-2.5 px-3">
                      <input
                        type="checkbox"
                        checked={selectedIds.includes(c.id)}
                        onChange={() => toggleSelect(c.id)}
                      />
                    </td>
                    <td className="py-2.5 px-3">
                      <div className="font-medium text-neutral-900">{c.channel_name}</div>
                      <div className="text-[11px] text-neutral-500">{c.niche}</div>
                    </td>
                    <td className="py-2.5 px-3 text-right font-mono tabular-nums text-neutral-700">
                      {c.hidden_subscriber_count || c.subscriber_count === null
                        ? 'Hidden'
                        : c.subscriber_count.toLocaleString()}
                    </td>
                    <td className="py-2.5 px-3 max-w-[180px] truncate text-neutral-600">
                      {r?.official_website_url || c.public_website_url ? (
                        <a
                          href={r?.official_website_url || c.public_website_url || '#'}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="underline hover:text-neutral-900"
                        >
                          {(r?.official_website_url || c.public_website_url || '').replace(
                            /^https?:\/\//,
                            ''
                          )}
                        </a>
                      ) : (
                        '—'
                      )}
                    </td>
                    <td className="py-2.5 px-3 font-mono text-neutral-900">
                      {r?.primary_email ? (
                        <span>
                          {r.primary_email}
                          {isSup && <span className="ml-1.5 text-red-700">(Suppressed)</span>}
                        </span>
                      ) : (
                        <span className="text-neutral-400">Not found</span>
                      )}
                    </td>
                    <td className="py-2.5 px-3 text-neutral-600 capitalize">
                      {r?.primary_email_source_type?.replace(/_/g, ' ') ?? '—'}
                    </td>
                    <td className="py-2.5 px-3 font-mono text-neutral-800">
                      {r?.primary_validation_status ?? 'Not Found'}
                    </td>
                    <td className="py-2.5 px-3 capitalize text-neutral-700">
                      {c.do_not_contact
                        ? 'Do Not Contact'
                        : (r?.research_progress ?? 'pending').replace(/_/g, ' ')}
                    </td>
                    <td className="py-2.5 px-3 text-neutral-700">
                      {d ? (
                        <span className="font-mono">
                          {d.approval_status === 'approved'
                            ? 'Approved'
                            : d.needs_manual_personalization
                              ? 'Needs Review'
                              : 'Ready'}
                        </span>
                      ) : (
                        <span className="text-neutral-400">—</span>
                      )}
                    </td>
                    <td className="py-2.5 px-3 text-right">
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
