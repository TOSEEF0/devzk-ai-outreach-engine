import { ExternalLink, X } from 'lucide-react';
import type { ChannelRecord, ResearchStatus } from '../../shared/types.ts';

interface ChannelDetailDrawerProps {
  channel: ChannelRecord | null;
  onClose: () => void;
  onStatusChange: (channel: ChannelRecord, status: ResearchStatus) => Promise<void>;
}

const LOCATION_TYPE_LABELS: Record<ChannelRecord['location_evidence_type'], string> = {
  channel_reported_country: 'Channel-reported country',
  public_business_location: 'Publicly stated business location',
  search_location_context: 'Search-location context (unverified)',
  unknown: 'Unknown location',
};

function isSafeExternalHref(url: string | null | undefined): boolean {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

export function ChannelDetailDrawer({
  channel,
  onClose,
  onStatusChange,
}: ChannelDetailDrawerProps) {
  if (!channel) return null;

  const score = channel.score_explanation;

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-neutral-950/20">
      <div
        className="w-full max-w-xl bg-white border-l border-neutral-200 h-full overflow-y-auto shadow-lg flex flex-col"
        role="dialog"
        aria-modal="true"
        aria-label={`Channel details for ${channel.channel_name}`}
      >
        <div className="px-6 py-4 border-b border-neutral-200 flex items-start justify-between gap-4">
          <div className="min-w-0">
            <h2 className="text-base font-semibold text-neutral-900 truncate">
              {channel.channel_name}
            </h2>
            <div className="mt-1 flex items-center gap-2 text-xs text-neutral-500 font-mono">
              <span>{channel.youtube_channel_id}</span>
              <span aria-hidden="true">·</span>
              <span>{channel.niche}</span>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close channel details"
            className="p-1.5 text-neutral-500 hover:text-neutral-900 border border-neutral-200 rounded-md"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-6 space-y-6 flex-1">
          {/* Primary actions & links */}
          <div className="flex flex-wrap items-center justify-between gap-3 pb-4 border-b border-neutral-200">
            <div className="flex items-center gap-4 text-xs">
              {isSafeExternalHref(channel.channel_url) && (
                <a
                  href={channel.channel_url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1.5 font-medium text-neutral-900 underline underline-offset-2 hover:text-neutral-700"
                >
                  Open YouTube Channel
                  <ExternalLink className="w-3.5 h-3.5" />
                </a>
              )}
              {isSafeExternalHref(channel.public_website_url) && (
                <a
                  href={channel.public_website_url!}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1.5 text-neutral-700 underline underline-offset-2 hover:text-neutral-900"
                >
                  Public Website
                  <ExternalLink className="w-3.5 h-3.5" />
                </a>
              )}
            </div>

            <div className="flex items-center gap-2">
              <label htmlFor="drawer-status" className="text-xs text-neutral-600">
                Status
              </label>
              <select
                id="drawer-status"
                value={channel.research_status}
                onChange={(e) => onStatusChange(channel, e.target.value as ResearchStatus)}
                className="text-xs border border-neutral-300 rounded-md px-2.5 py-1.5 bg-white text-neutral-900 focus:outline-none focus:border-neutral-900"
              >
                <option value="discovered">Discovered</option>
                <option value="enriched">Enriched</option>
                <option value="qualified">Qualified</option>
                <option value="below_threshold">Below Threshold</option>
                <option value="contacted">Contacted</option>
              </select>
            </div>
          </div>

          {/* Key public statistics */}
          <section>
            <h3 className="text-xs font-semibold text-neutral-900 mb-3">Public Channel Metrics</h3>
            <dl className="grid grid-cols-2 sm:grid-cols-3 gap-4 border border-neutral-200 rounded-md p-4">
              <div>
                <dt className="text-xs text-neutral-500">Subscribers</dt>
                <dd className="mt-1 text-sm font-semibold font-mono tabular-nums text-neutral-900">
                  {channel.hidden_subscriber_count || channel.subscriber_count === null
                    ? 'Hidden'
                    : channel.subscriber_count.toLocaleString()}
                </dd>
              </div>
              <div>
                <dt className="text-xs text-neutral-500">Public Videos</dt>
                <dd className="mt-1 text-sm font-semibold font-mono tabular-nums text-neutral-900">
                  {channel.video_count.toLocaleString()}
                </dd>
              </div>
              <div>
                <dt className="text-xs text-neutral-500">Total Views</dt>
                <dd className="mt-1 text-sm font-semibold font-mono tabular-nums text-neutral-900">
                  {channel.view_count.toLocaleString()}
                </dd>
              </div>
              <div>
                <dt className="text-xs text-neutral-500">Last Upload</dt>
                <dd className="mt-1 text-xs font-mono tabular-nums text-neutral-900">
                  {channel.last_upload_date
                    ? new Date(channel.last_upload_date).toLocaleDateString()
                    : 'Not retrieved'}
                </dd>
              </div>
              <div>
                <dt className="text-xs text-neutral-500">Recent Long-Form</dt>
                <dd className="mt-1 text-xs font-mono tabular-nums text-neutral-900">
                  {channel.recent_long_form_videos} video(s) &ge;10m
                </dd>
              </div>
              <div>
                <dt className="text-xs text-neutral-500">Avg Recent Duration</dt>
                <dd className="mt-1 text-xs font-mono tabular-nums text-neutral-900">
                  {channel.avg_recent_video_duration_sec !== null
                    ? `${Math.round(channel.avg_recent_video_duration_sec / 60)} min`
                    : 'Unavailable'}
                </dd>
              </div>
            </dl>
          </section>

          {/* Honest Geographical Evidence */}
          <section>
            <h3 className="text-xs font-semibold text-neutral-900 mb-2">Geographical Evidence</h3>
            <div className="border border-neutral-200 rounded-md p-4 space-y-2 text-xs">
              <div className="flex items-center justify-between">
                <span className="text-neutral-500">Evidence classification</span>
                <span className="font-medium text-neutral-900">
                  {LOCATION_TYPE_LABELS[channel.location_evidence_type]}
                </span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-neutral-500">Channel-reported country</span>
                <span className="font-mono text-neutral-900">
                  {channel.reported_country ?? 'Not reported'}
                </span>
              </div>
              {channel.location_evidence?.stated_business_location && (
                <div className="flex items-center justify-between">
                  <span className="text-neutral-500">Stated business location</span>
                  <span className="text-neutral-900">
                    {channel.location_evidence.stated_business_location}
                  </span>
                </div>
              )}
              <p className="pt-2 border-t border-neutral-100 text-neutral-600 leading-relaxed">
                {channel.location_evidence?.summary}
              </p>
            </div>
          </section>

          {/* 100-Point Relevance Score Explanation */}
          <section>
            <div className="flex items-center justify-between mb-2">
              <h3 className="text-xs font-semibold text-neutral-900">Relevance Score Breakdown</h3>
              <span className="text-sm font-semibold font-mono tabular-nums text-neutral-900">
                {channel.relevance_score} / 100
              </span>
            </div>
            {score ? (
              <div className="border border-neutral-200 rounded-md divide-y divide-neutral-200 text-xs">
                {[
                  { label: 'Niche Relevance', data: score.niche_relevance },
                  { label: 'Keyword & Hashtag Relevance', data: score.keyword_hashtag_relevance },
                  { label: 'Subscriber Range Match', data: score.subscriber_match },
                  { label: 'Recent Upload Activity', data: score.activity },
                  { label: 'Long-Form & Repurposing Fit', data: score.long_form_opportunity },
                ].map((row) => (
                  <div key={row.label} className="p-3">
                    <div className="flex items-center justify-between">
                      <span className="font-medium text-neutral-900">{row.label}</span>
                      <span className="font-mono tabular-nums text-neutral-900">
                        {row.data.points} / {row.data.max}
                      </span>
                    </div>
                    <p className="mt-1 text-neutral-600">{row.data.reason}</p>
                  </div>
                ))}
              </div>
            ) : (
              <p className="text-xs text-neutral-500 border border-neutral-200 rounded-md p-4">
                No score breakdown recorded for this channel.
              </p>
            )}
          </section>

          {/* Channel Description */}
          <section>
            <h3 className="text-xs font-semibold text-neutral-900 mb-2">Channel Description</h3>
            <div className="border border-neutral-200 rounded-md p-4 text-xs text-neutral-700 whitespace-pre-wrap leading-relaxed max-h-56 overflow-y-auto">
              {channel.description.trim() || 'No public description listed on YouTube.'}
            </div>
          </section>

          <section className="text-xs text-neutral-500 border-t border-neutral-200 pt-4">
            Contact email discovery and AI outreach drafting are scheduled for Phase 2. Phase 1
            stores verified public channel discovery metadata only.
          </section>
        </div>
      </div>
    </div>
  );
}
