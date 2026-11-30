import { useMemo, useState } from 'react';
import { Pause, Play, SlidersHorizontal } from 'lucide-react';
import type { NavSection } from '../api/client.ts';
import { api } from '../api/client.ts';
import { EmptyState } from '../components/EmptyState.tsx';
import { updateCampaignOutreachConfig } from '../firebase/firestoreService.ts';
import type {
  ChannelRecord,
  DiscoveryCampaignRecord,
  EmailResearchRecord,
  EmailTone,
  ReplyRecord,
  SendingQueueItemRecord,
} from '../../shared/types.ts';

const EMAIL_TONES: EmailTone[] = ['professional', 'friendly', 'direct', 'premium', 'concise'];

interface CampaignsPageProps {
  onNavigate: (section: NavSection, subTab?: 'find-leads' | 'discovery-jobs' | 'all-leads') => void;
  campaigns: DiscoveryCampaignRecord[];
  channels: ChannelRecord[];
  researchByChannelId: Record<string, EmailResearchRecord>;
  queueItems: SendingQueueItemRecord[];
  replies: ReplyRecord[];
  loading: boolean;
  onViewCampaignLeads: (campaignId: string) => void;
  onSyncScheduler: () => Promise<void>;
}

export function CampaignsPage({
  onNavigate,
  campaigns,
  channels,
  researchByChannelId,
  queueItems,
  replies,
  loading,
  onViewCampaignLeads,
  onSyncScheduler,
}: CampaignsPageProps) {
  const [editingId, setEditingId] = useState<string | null>(null);
  const [dailyLimit, setDailyLimit] = useState('40');
  const [followupEnabled, setFollowupEnabled] = useState(true);
  const [followup1Days, setFollowup1Days] = useState('4');
  const [followup2Days, setFollowup2Days] = useState('9');
  const [tone, setTone] = useState<EmailTone>('professional');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const statsByCampaign = useMemo(() => {
    const map = new Map<
      string,
      {
        channelsCount: number;
        emailsFound: number;
        qualified: number;
        sent: number;
        repliesCount: number;
      }
    >();

    for (const c of campaigns) {
      const campChannels = channels.filter((ch) => ch.campaign_ids.includes(c.id));
      const chIds = new Set(campChannels.map((ch) => ch.id));
      const emailsFound = campChannels.filter((ch) => {
        const r = researchByChannelId[ch.id];
        return Boolean(r?.primary_email && r.primary_validation_status !== 'Invalid');
      }).length;
      const qualified = campChannels.filter(
        (ch) =>
          ch.lead_category === 'High Priority' ||
          ch.lead_category === 'Good Potential' ||
          ch.research_status === 'qualified'
      ).length;
      const sentStatuses = new Set(['sent', 'replied', 'bounced', 'unsubscribed']);
      const sent = queueItems.filter(
        (q) =>
          sentStatuses.has(q.status) &&
          (q.campaign_id === c.id || chIds.has(q.channelDocId))
      ).length;
      const repliesCount = replies.filter(
        (r) => r.campaign_id === c.id || chIds.has(r.channelDocId)
      ).length;

      map.set(c.id, {
        channelsCount: campChannels.length,
        emailsFound,
        qualified,
        sent,
        repliesCount,
      });
    }
    return map;
  }, [campaigns, channels, researchByChannelId, queueItems, replies]);

  const handleTogglePause = async (campaign: DiscoveryCampaignRecord) => {
    setBusyId(campaign.id);
    setMessage(null);
    const nextPaused = !campaign.outreach_paused;
    try {
      await updateCampaignOutreachConfig(campaign.id, { outreach_paused: nextPaused });
      if (nextPaused) {
        await api.pauseCampaignOutreach(campaign.id);
      } else {
        await api.resumeCampaignOutreach(campaign.id);
      }
      await onSyncScheduler();
      setMessage(
        nextPaused
          ? `Paused outreach dispatching for "${campaign.campaign_name}".`
          : `Resumed outreach dispatching for "${campaign.campaign_name}".`
      );
    } catch (err) {
      setMessage(err instanceof Error ? err.message : 'Failed to update campaign outreach state.');
    } finally {
      setBusyId(null);
    }
  };

  const openEditor = (c: DiscoveryCampaignRecord) => {
    setEditingId(c.id);
    setDailyLimit(String(c.daily_send_limit ?? 40));
    setFollowupEnabled(c.followup_enabled ?? true);
    setFollowup1Days(String(c.followup_1_days ?? 4));
    setFollowup2Days(String(c.followup_2_days ?? 9));
    setTone(c.email_tone ?? 'professional');
  };

  const handleSaveConfig = async (campaignId: string) => {
    setBusyId(campaignId);
    setMessage(null);
    try {
      await updateCampaignOutreachConfig(campaignId, {
        daily_send_limit: Number.parseInt(dailyLimit, 10) || 40,
        followup_enabled: followupEnabled,
        followup_1_days: Number.parseInt(followup1Days, 10) || 4,
        followup_2_days: Number.parseInt(followup2Days, 10) || 9,
        email_tone: tone,
      });
      setEditingId(null);
      setMessage('Campaign outreach settings saved to Cloud Firestore.');
    } catch (err) {
      setMessage(err instanceof Error ? err.message : 'Failed to save campaign outreach settings.');
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h2 className="text-lg font-semibold text-neutral-900">Campaigns</h2>
          <p className="mt-0.5 text-sm text-neutral-600">
            Unified YouTube discovery and email outreach campaigns synced with Cloud Firestore and
            the durable sending scheduler.
          </p>
        </div>
        <button
          type="button"
          onClick={() => onNavigate('lead-discovery', 'find-leads')}
          className="px-4 py-2 text-xs font-medium bg-neutral-900 text-white rounded-md hover:bg-neutral-800"
        >
          New Discovery Campaign
        </button>
      </div>

      {message && (
        <div className="border border-neutral-300 rounded-md bg-white p-3.5 text-xs text-neutral-800">
          {message}
        </div>
      )}

      {loading ? (
        <div className="border border-neutral-200 rounded-md p-6 text-sm text-neutral-500 bg-white">
          Loading campaigns from Cloud Firestore...
        </div>
      ) : campaigns.length === 0 ? (
        <EmptyState
          title="No campaigns yet"
          description="Create a YouTube lead discovery campaign to collect creator channels, research public emails, and run personalized outreach."
          actionLabel="New Discovery Campaign"
          onAction={() => onNavigate('lead-discovery', 'find-leads')}
        />
      ) : (
        <div className="border border-neutral-200 rounded-md overflow-x-auto bg-white">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-neutral-200 text-neutral-500">
                <th className="py-2.5 px-4 font-medium">Campaign</th>
                <th className="py-2.5 px-4 font-medium">Niche</th>
                <th className="py-2.5 px-4 font-medium text-right">Discovered</th>
                <th className="py-2.5 px-4 font-medium text-right">Emails</th>
                <th className="py-2.5 px-4 font-medium text-right">Qualified</th>
                <th className="py-2.5 px-4 font-medium text-right">Sent</th>
                <th className="py-2.5 px-4 font-medium text-right">Replies</th>
                <th className="py-2.5 px-4 font-medium">Outreach State</th>
                <th className="py-2.5 px-4 font-medium text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-neutral-200">
              {campaigns.map((c) => {
                const st = statsByCampaign.get(c.id) ?? {
                  channelsCount: c.discovered_count,
                  emailsFound: 0,
                  qualified: 0,
                  sent: 0,
                  repliesCount: 0,
                };
                const isEditing = editingId === c.id;
                return (
                  <tr key={c.id} className="hover:bg-neutral-50 align-top">
                    <td className="py-3 px-4">
                      <div className="font-medium text-neutral-900">{c.campaign_name}</div>
                      <div className="text-[11px] text-neutral-500 truncate max-w-[220px]">
                        {[...c.hashtags, ...c.keywords].slice(0, 4).join(' · ') || '—'}
                      </div>
                      {isEditing && (
                        <div className="mt-3 p-3 border border-neutral-200 rounded-md bg-white space-y-3 min-w-[280px]">
                          <div className="text-[11px] font-semibold text-neutral-900">
                            Outreach Configuration
                          </div>
                          <div className="grid grid-cols-2 gap-2.5">
                            <label className="text-[11px] text-neutral-700">
                              Daily Cap
                              <input
                                type="number"
                                min={1}
                                max={500}
                                value={dailyLimit}
                                onChange={(e) => setDailyLimit(e.target.value)}
                                className="mt-1 w-full border border-neutral-300 rounded px-2 py-1 text-xs font-mono"
                              />
                            </label>
                            <label className="text-[11px] text-neutral-700">
                              Tone
                              <select
                                value={tone}
                                onChange={(e) => setTone(e.target.value as EmailTone)}
                                className="mt-1 w-full border border-neutral-300 rounded px-2 py-1 text-xs bg-white"
                              >
                                {EMAIL_TONES.map((t) => (
                                  <option key={t} value={t}>
                                    {t}
                                  </option>
                                ))}
                              </select>
                            </label>
                            <label className="text-[11px] text-neutral-700">
                              Follow-up 1 (days)
                              <input
                                type="number"
                                min={1}
                                max={30}
                                value={followup1Days}
                                onChange={(e) => setFollowup1Days(e.target.value)}
                                className="mt-1 w-full border border-neutral-300 rounded px-2 py-1 text-xs font-mono"
                              />
                            </label>
                            <label className="text-[11px] text-neutral-700">
                              Follow-up 2 (days)
                              <input
                                type="number"
                                min={2}
                                max={60}
                                value={followup2Days}
                                onChange={(e) => setFollowup2Days(e.target.value)}
                                className="mt-1 w-full border border-neutral-300 rounded px-2 py-1 text-xs font-mono"
                              />
                            </label>
                          </div>
                          <label className="inline-flex items-center gap-2 text-[11px] text-neutral-800">
                            <input
                              type="checkbox"
                              checked={followupEnabled}
                              onChange={(e) => setFollowupEnabled(e.target.checked)}
                            />
                            Enable automated follow-up sequence (stops immediately on reply/opt-out)
                          </label>
                          <div className="flex items-center gap-2">
                            <button
                              type="button"
                              disabled={busyId === c.id}
                              onClick={() => void handleSaveConfig(c.id)}
                              className="px-3 py-1 text-xs font-medium bg-neutral-900 text-white rounded hover:bg-neutral-800"
                            >
                              Save
                            </button>
                            <button
                              type="button"
                              onClick={() => setEditingId(null)}
                              className="px-3 py-1 text-xs border border-neutral-300 text-neutral-700 rounded hover:bg-neutral-50"
                            >
                              Cancel
                            </button>
                          </div>
                        </div>
                      )}
                    </td>
                    <td className="py-3 px-4 text-neutral-700">{c.niche}</td>
                    <td className="py-3 px-4 text-right font-mono tabular-nums text-neutral-900">
                      {Math.max(c.discovered_count, st.channelsCount).toLocaleString()} /{' '}
                      {c.requested_lead_count.toLocaleString()}
                    </td>
                    <td className="py-3 px-4 text-right font-mono tabular-nums text-neutral-900">
                      {st.emailsFound.toLocaleString()}
                    </td>
                    <td className="py-3 px-4 text-right font-mono tabular-nums text-neutral-900">
                      {st.qualified.toLocaleString()}
                    </td>
                    <td className="py-3 px-4 text-right font-mono tabular-nums text-neutral-900">
                      {st.sent.toLocaleString()}
                    </td>
                    <td className="py-3 px-4 text-right font-mono tabular-nums text-neutral-900">
                      {st.repliesCount.toLocaleString()}
                    </td>
                    <td className="py-3 px-4 whitespace-nowrap">
                      <div className="font-medium text-neutral-800 capitalize">
                        {c.outreach_paused ? (
                          <span className="text-amber-700">Outreach Paused</span>
                        ) : (
                          <span className="text-green-700">Outreach Active</span>
                        )}
                      </div>
                      <div className="text-[11px] text-neutral-500 font-mono">
                        Cap {c.daily_send_limit ?? 40}/day · {c.email_tone ?? 'professional'}
                      </div>
                    </td>
                    <td className="py-3 px-4 text-right whitespace-nowrap">
                      <div className="inline-flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => onViewCampaignLeads(c.id)}
                          className="text-neutral-900 font-medium underline underline-offset-2 hover:text-neutral-700"
                        >
                          Leads
                        </button>
                        <button
                          type="button"
                          onClick={() => onNavigate('lead-discovery', 'discovery-jobs')}
                          className="text-neutral-600 underline underline-offset-2 hover:text-neutral-900"
                        >
                          Jobs
                        </button>
                        <button
                          type="button"
                          disabled={busyId === c.id}
                          onClick={() => void handleTogglePause(c)}
                          className="inline-flex items-center gap-1 px-2 py-1 border border-neutral-300 rounded text-[11px] text-neutral-800 hover:bg-neutral-50 disabled:opacity-50"
                        >
                          {c.outreach_paused ? (
                            <>
                              <Play className="w-3 h-3" /> Resume
                            </>
                          ) : (
                            <>
                              <Pause className="w-3 h-3" /> Pause
                            </>
                          )}
                        </button>
                        <button
                          type="button"
                          onClick={() => (isEditing ? setEditingId(null) : openEditor(c))}
                          title="Edit campaign outreach config"
                          className="p-1 border border-neutral-300 rounded text-neutral-700 hover:bg-neutral-50"
                        >
                          <SlidersHorizontal className="w-3.5 h-3.5" />
                        </button>
                      </div>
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
