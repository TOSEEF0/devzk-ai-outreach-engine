import { useState, type FormEvent } from 'react';
import { Plus, X } from 'lucide-react';
import { api, type NavSection, type PreviewResponse } from '../api/client.ts';
import { useFirebase } from '../firebase/FirebaseContext.tsx';
import { startOrResumeDiscoveryJob } from '../firebase/firestoreDiscoveryEngine.ts';
import { createCampaignAndJob } from '../firebase/firestoreService.ts';
import type { UploadActivityPreference, UserSettingsRecord } from '../../shared/types.ts';

interface FindLeadsPageProps {
  onNavigate: (section: NavSection | 'find-leads' | 'discovery-jobs' | 'all-leads') => void;
  settings: UserSettingsRecord;
}

const NICHE_PRESETS: Record<
  string,
  { defaultCampaignName: string; hashtags: string[]; keywords: string[] }
> = {
  Podcast: {
    defaultCampaignName: 'YouTube Podcast Creators',
    hashtags: ['#podcast', '#videopodcast', '#podcastclips'],
    keywords: ['podcast interview', 'full episode podcast'],
  },
  'Business Podcast': {
    defaultCampaignName: 'US Business Podcast Creators',
    hashtags: ['#podcast', '#businesspodcast', '#entrepreneurship'],
    keywords: ['founder interviews', 'weekly business show'],
  },
  Fitness: {
    defaultCampaignName: 'Fitness & Workout Creators',
    hashtags: ['#fitness', '#workout', '#gym'],
    keywords: ['workout routine', 'fitness coach'],
  },
  Finance: {
    defaultCampaignName: 'Personal Finance & Investing Creators',
    hashtags: ['#personalfinance', '#investing', '#money'],
    keywords: ['investing strategy', 'financial freedom'],
  },
  'Real Estate': {
    defaultCampaignName: 'Real Estate & Property Creators',
    hashtags: ['#realestate', '#realestateinvesting', '#housingmarket'],
    keywords: ['real estate agent', 'property walkthrough'],
  },
  Gaming: {
    defaultCampaignName: 'Gaming & Esports Creators',
    hashtags: ['#gaming', '#gameplay', '#gamer'],
    keywords: ['gaming commentary', 'game review'],
  },
  Education: {
    defaultCampaignName: 'Education & Tutorial Creators',
    hashtags: ['#education', '#learning', '#study'],
    keywords: ['explained simply', 'online tutorial'],
  },
  Technology: {
    defaultCampaignName: 'Tech & Software Creators',
    hashtags: ['#tech', '#technology', '#software'],
    keywords: ['tech review', 'developer workflow'],
  },
};

const PRESET_NICHES = Object.keys(NICHE_PRESETS);

const COUNTRY_CITY_PLACEHOLDERS: Record<string, string> = {
  US: 'e.g., Austin, New York, Seattle',
  GB: 'e.g., London, Manchester, Bristol',
  CA: 'e.g., Toronto, Vancouver, Montreal',
  AU: 'e.g., Sydney, Melbourne, Brisbane',
  DE: 'e.g., Berlin, Munich, Hamburg',
  FR: 'e.g., Paris, Lyon, Marseille',
  IN: 'e.g., Bengaluru, Mumbai, Delhi',
  PK: 'e.g., Lahore, Karachi, Islamabad',
};

const COUNTRIES: Array<{ code: string; name: string }> = [
  { code: 'US', name: 'United States (US)' },
  { code: 'GB', name: 'United Kingdom (GB)' },
  { code: 'CA', name: 'Canada (CA)' },
  { code: 'AU', name: 'Australia (AU)' },
  { code: 'DE', name: 'Germany (DE)' },
  { code: 'FR', name: 'France (FR)' },
  { code: 'NL', name: 'Netherlands (NL)' },
  { code: 'AE', name: 'United Arab Emirates (AE)' },
  { code: 'SG', name: 'Singapore (SG)' },
  { code: 'IN', name: 'India (IN)' },
  { code: 'PK', name: 'Pakistan (PK)' },
  { code: 'BR', name: 'Brazil (BR)' },
  { code: 'MX', name: 'Mexico (MX)' },
  { code: 'ES', name: 'Spain (ES)' },
  { code: 'IE', name: 'Ireland (IE)' },
  { code: 'NZ', name: 'New Zealand (NZ)' },
];

const LEAD_TARGETS = [50, 100, 200, 500];

const DEFAULT_PRESET_NAME = 'Business Podcast';

export function FindLeadsPage({ onNavigate, settings }: FindLeadsPageProps) {
  const { user } = useFirebase();

  const [campaignName, setCampaignName] = useState(
    NICHE_PRESETS[DEFAULT_PRESET_NAME].defaultCampaignName
  );
  const [niche, setNiche] = useState(DEFAULT_PRESET_NAME);
  const [hashtagInput, setHashtagInput] = useState('');
  const [hashtags, setHashtags] = useState<string[]>([
    ...NICHE_PRESETS[DEFAULT_PRESET_NAME].hashtags,
  ]);
  const [keywordInput, setKeywordInput] = useState('');
  const [keywords, setKeywords] = useState<string[]>([
    ...NICHE_PRESETS[DEFAULT_PRESET_NAME].keywords,
  ]);

  const [noGeoRestriction, setNoGeoRestriction] = useState(false);
  const [country, setCountry] = useState<string>('US');
  const [strictCountryMatch, setStrictCountryMatch] = useState(false);
  const [cityInput, setCityInput] = useState('');
  const [cities, setCities] = useState<string[]>([]);

  const [minSubscribers, setMinSubscribers] = useState('1000');
  const [maxSubscribers, setMaxSubscribers] = useState('100000');
  const [includeHiddenSubscribers, setIncludeHiddenSubscribers] = useState(false);

  const [leadTargetMode, setLeadTargetMode] = useState<'preset' | 'custom'>('preset');
  const [requestedLeadCount, setRequestedLeadCount] = useState(150);
  const [customLeadCount, setCustomLeadCount] = useState('150');

  const [uploadActivity, setUploadActivity] = useState<UploadActivityPreference>('last_90_days');
  const [minPublicVideos, setMinPublicVideos] = useState('10');
  const [requireNicheMatch, setRequireNicheMatch] = useState(true);
  const [excludePreviouslyDiscovered, setExcludePreviouslyDiscovered] = useState(true);
  const [excludePreviouslyContacted, setExcludePreviouslyContacted] = useState(true);

  const [preview, setPreview] = useState<PreviewResponse | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const parseCommaList = (rawText: string) =>
    rawText
      .split(/[,\n]/)
      .map((t) => t.trim())
      .filter(Boolean);

  const handleSelectPresetNiche = (preset: string) => {
    const config = NICHE_PRESETS[preset];
    setNiche(preset);
    setPreview(null);
    if (config) {
      setHashtags([...config.hashtags]);
      setKeywords([...config.keywords]);
      setHashtagInput('');
      setKeywordInput('');
      const isDefaultName =
        campaignName.trim() === '' ||
        Object.values(NICHE_PRESETS).some((p) => p.defaultCampaignName === campaignName.trim());
      if (isDefaultName) {
        setCampaignName(config.defaultCampaignName);
      }
    }
  };

  const handleCountryChange = (nextCountry: string) => {
    setCountry(nextCountry);
    setCities([]);
    setCityInput('');
    setPreview(null);
  };

  const handleResetForm = () => {
    const base = NICHE_PRESETS[DEFAULT_PRESET_NAME];
    setCampaignName(base.defaultCampaignName);
    setNiche(DEFAULT_PRESET_NAME);
    setHashtags([...base.hashtags]);
    setKeywords([...base.keywords]);
    setHashtagInput('');
    setKeywordInput('');
    setNoGeoRestriction(false);
    setCountry('US');
    setStrictCountryMatch(false);
    setCities([]);
    setCityInput('');
    setMinSubscribers('1000');
    setMaxSubscribers('100000');
    setIncludeHiddenSubscribers(false);
    setLeadTargetMode('preset');
    setRequestedLeadCount(150);
    setCustomLeadCount('150');
    setUploadActivity('last_90_days');
    setMinPublicVideos('10');
    setRequireNicheMatch(true);
    setExcludePreviouslyDiscovered(true);
    setExcludePreviouslyContacted(true);
    setPreview(null);
    setError(null);
    setNotice(null);
  };

  const addHashtag = () => {
    const raw = parseCommaList(hashtagInput);
    if (raw.length === 0) return;
    const normalized = raw.map((t) => (t.startsWith('#') ? t : `#${t}`));
    setHashtags((prev) => Array.from(new Set([...prev, ...normalized])).slice(0, 30));
    setHashtagInput('');
    setPreview(null);
  };

  const addKeyword = () => {
    const raw = parseCommaList(keywordInput);
    if (raw.length === 0) return;
    setKeywords((prev) => Array.from(new Set([...prev, ...raw])).slice(0, 30));
    setKeywordInput('');
    setPreview(null);
  };

  const addCity = () => {
    const raw = parseCommaList(cityInput);
    if (raw.length === 0) return;
    setCities((prev) => Array.from(new Set([...prev, ...raw])).slice(0, 15));
    setCityInput('');
    setPreview(null);
  };

  const buildInput = () => {
    const pendingTags = parseCommaList(hashtagInput).map((t) => (t.startsWith('#') ? t : `#${t}`));
    const mergedHashtags = Array.from(new Set([...hashtags, ...pendingTags])).slice(0, 30);

    const pendingKeywords = parseCommaList(keywordInput);
    const mergedKeywords = Array.from(new Set([...keywords, ...pendingKeywords])).slice(0, 30);

    const pendingCities = parseCommaList(cityInput);
    const mergedCities = noGeoRestriction
      ? []
      : Array.from(new Set([...cities, ...pendingCities])).slice(0, 15);

    const parsedMin = Number.parseInt(minSubscribers, 10);
    const parsedMax = maxSubscribers.trim() === '' ? null : Number.parseInt(maxSubscribers, 10);
    const parsedLeadCount =
      leadTargetMode === 'custom'
        ? Number.parseInt(customLeadCount, 10) || 100
        : requestedLeadCount;
    const parsedMinVideos = Number.parseInt(minPublicVideos, 10);

    return {
      campaign_name: campaignName.trim(),
      niche: niche.trim(),
      hashtags: mergedHashtags,
      keywords: mergedKeywords,
      country: noGeoRestriction ? null : country || null,
      cities: mergedCities,
      no_geo_restriction: noGeoRestriction,
      strict_country_match: noGeoRestriction ? false : strictCountryMatch,
      minimum_subscribers: Number.isNaN(parsedMin) ? 0 : Math.max(0, parsedMin),
      maximum_subscribers:
        parsedMax !== null && !Number.isNaN(parsedMax) ? Math.max(0, parsedMax) : null,
      include_hidden_subscribers: includeHiddenSubscribers,
      requested_lead_count: Math.max(1, Math.min(2000, parsedLeadCount)),
      upload_activity_preference: uploadActivity,
      min_public_videos: Number.isNaN(parsedMinVideos) ? 0 : Math.max(0, parsedMinVideos),
      require_niche_match: requireNicheMatch,
      exclude_previously_discovered: excludePreviouslyDiscovered,
      exclude_previously_contacted: excludePreviouslyContacted,
    };
  };

  const fetchPreview = async () => {
    const input = buildInput();
    return api.previewCampaign({
      niche: input.niche,
      hashtags: input.hashtags,
      keywords: input.keywords,
      cities: input.cities,
      no_geo_restriction: input.no_geo_restriction,
      requested_lead_count: input.requested_lead_count,
      max_pages_per_query: settings.maxPagesPerQuery,
      max_queries_per_campaign: settings.maxQueriesPerCampaign,
      daily_quota_limit: settings.dailyQuotaLimit,
      quota_used_today: settings.quotaUsedToday,
    });
  };

  const handlePreviewQuota = async () => {
    setError(null);
    setPreviewLoading(true);
    try {
      const res = await fetchPreview();
      setPreview(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to preview query plan.');
    } finally {
      setPreviewLoading(false);
    }
  };

  const handleSubmit = async (e: FormEvent, autoStart: boolean) => {
    e.preventDefault();
    if (!user) return;
    setError(null);
    setNotice(null);

    const input = buildInput();
    if (input.campaign_name.length < 2) {
      setError('Campaign name must be at least 2 characters.');
      return;
    }
    if (input.niche.length < 2) {
      setError('Search niche must be at least 2 characters.');
      return;
    }
    if (
      input.maximum_subscribers !== null &&
      input.maximum_subscribers < input.minimum_subscribers
    ) {
      setError('Maximum subscribers must be greater than or equal to minimum subscribers.');
      return;
    }

    setSubmitting(true);
    try {
      const plan = await fetchPreview();
      const { campaign, job } = await createCampaignAndJob(user.uid, input, plan.planned_queries);

      if (autoStart) {
        const ytStatus = await api.getYoutubeStatus(settings.browserResearchEnabled);
        if (!ytStatus.youtube_api_configured) {
          setNotice(
            `Campaign "${campaign.campaign_name}" was saved to Cloud Firestore, but YouTube Data API v3 is not configured yet. Complete the Setup Wizard in Settings, then start Job #${job.id.slice(0, 10)}.`
          );
          return;
        }
        await startOrResumeDiscoveryJob(user.uid, job.id);
      }

      onNavigate('discovery-jobs');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create campaign.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="max-w-5xl space-y-6">
      <div>
        <h2 className="text-lg font-semibold text-neutral-900">Find YouTube Leads</h2>
        <p className="mt-0.5 text-sm text-neutral-600">
          Configure niche, multi-query hashtags and keywords, subscriber criteria, and target lead
          volume. Campaigns and deduplicated results persist automatically to Cloud Firestore.
        </p>
      </div>

      {error && (
        <div className="border border-red-300 bg-white rounded-md p-4 text-sm text-red-700 break-words overflow-x-auto">
          {error}
        </div>
      )}

      {notice && (
        <div className="border border-amber-300 bg-white rounded-md p-4 text-sm text-amber-800 flex flex-wrap items-center justify-between gap-3">
          <span>{notice}</span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => onNavigate('settings')}
              className="px-3 py-1.5 text-xs font-medium bg-neutral-900 text-white rounded-md hover:bg-neutral-800"
            >
              Open Setup Wizard
            </button>
            <button
              type="button"
              onClick={() => onNavigate('discovery-jobs')}
              className="px-3 py-1.5 text-xs font-medium border border-neutral-300 text-neutral-900 rounded-md hover:bg-neutral-50"
            >
              View Saved Job
            </button>
          </div>
        </div>
      )}

      <form onSubmit={(e) => void handleSubmit(e, true)} className="space-y-6">
        {/* Section 1: Campaign & Niche */}
        <section className="border border-neutral-200 rounded-md bg-white p-6 space-y-5">
          <h3 className="text-sm font-semibold text-neutral-900">1. Campaign &amp; Target Niche</h3>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
            <div>
              <label htmlFor="campaign-name" className="block text-xs font-medium text-neutral-700">
                Campaign Name
              </label>
              <input
                id="campaign-name"
                type="text"
                required
                maxLength={120}
                value={campaignName}
                onChange={(e) => setCampaignName(e.target.value)}
                placeholder="e.g., Q4 Business Podcast Creators"
                className="mt-1.5 w-full border border-neutral-300 rounded-md px-3 py-2 text-sm text-neutral-900 focus:outline-none focus:border-neutral-900"
              />
            </div>

            <div>
              <label htmlFor="niche-input" className="block text-xs font-medium text-neutral-700">
                Search Niche
              </label>
              <input
                id="niche-input"
                type="text"
                required
                maxLength={80}
                value={niche}
                onChange={(e) => {
                  setNiche(e.target.value);
                  setPreview(null);
                }}
                placeholder="Enter or select a niche"
                className="mt-1.5 w-full border border-neutral-300 rounded-md px-3 py-2 text-sm text-neutral-900 focus:outline-none focus:border-neutral-900"
              />
              <div className="mt-2 flex flex-wrap gap-1.5">
                {PRESET_NICHES.map((preset) => (
                  <button
                    key={preset}
                    type="button"
                    onClick={() => handleSelectPresetNiche(preset)}
                    className={`px-2.5 py-1 text-xs rounded-md border transition-colors whitespace-nowrap ${
                      niche.toLowerCase() === preset.toLowerCase()
                        ? 'bg-neutral-900 text-white border-neutral-900'
                        : 'bg-white text-neutral-700 border-neutral-200 hover:border-neutral-400'
                    }`}
                  >
                    {preset}
                  </button>
                ))}
              </div>
              <p className="mt-1.5 text-[11px] text-neutral-500">
                Selecting a preset automatically loads niche-specific hashtags and keywords so
                unrelated terms never leak into your campaign queries.
              </p>
            </div>
          </div>
        </section>

        {/* Section 2: Hashtags & Keywords */}
        <section className="border border-neutral-200 rounded-md bg-white p-6 space-y-5">
          <h3 className="text-sm font-semibold text-neutral-900">
            2. Hashtags &amp; Additional Search Keywords
          </h3>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
            <div>
              <label htmlFor="hashtag-input" className="block text-xs font-medium text-neutral-700">
                Hashtags (multiple supported)
              </label>
              <div className="mt-1.5 flex gap-2">
                <input
                  id="hashtag-input"
                  type="text"
                  value={hashtagInput}
                  onChange={(e) => setHashtagInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      addHashtag();
                    }
                  }}
                  placeholder="#podcast, #marketing"
                  className="flex-1 border border-neutral-300 rounded-md px-3 py-2 text-sm text-neutral-900 focus:outline-none focus:border-neutral-900"
                />
                <button
                  type="button"
                  onClick={addHashtag}
                  className="inline-flex items-center gap-1 px-3 py-2 text-xs font-medium border border-neutral-300 text-neutral-900 rounded-md hover:bg-neutral-50 whitespace-nowrap"
                >
                  <Plus className="w-3.5 h-3.5" />
                  Add
                </button>
              </div>
              {hashtags.length > 0 && (
                <div className="mt-2.5 flex flex-wrap gap-2">
                  {hashtags.map((tag) => (
                    <span
                      key={tag}
                      className="inline-flex items-center gap-1.5 text-xs font-mono text-neutral-800 border border-neutral-200 rounded-md px-2 py-1"
                    >
                      {tag}
                      <button
                        type="button"
                        onClick={() => {
                          setHashtags((prev) => prev.filter((t) => t !== tag));
                          setPreview(null);
                        }}
                        aria-label={`Remove ${tag}`}
                        className="text-neutral-400 hover:text-neutral-900"
                      >
                        <X className="w-3 h-3" />
                      </button>
                    </span>
                  ))}
                </div>
              )}
            </div>

            <div>
              <label htmlFor="keyword-input" className="block text-xs font-medium text-neutral-700">
                Additional Keywords &amp; Search Phrases
              </label>
              <div className="mt-1.5 flex gap-2">
                <input
                  id="keyword-input"
                  type="text"
                  value={keywordInput}
                  onChange={(e) => setKeywordInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      addKeyword();
                    }
                  }}
                  placeholder="e.g., gameplay commentary, creator review"
                  className="flex-1 border border-neutral-300 rounded-md px-3 py-2 text-sm text-neutral-900 focus:outline-none focus:border-neutral-900"
                />
                <button
                  type="button"
                  onClick={addKeyword}
                  className="inline-flex items-center gap-1 px-3 py-2 text-xs font-medium border border-neutral-300 text-neutral-900 rounded-md hover:bg-neutral-50 whitespace-nowrap"
                >
                  <Plus className="w-3.5 h-3.5" />
                  Add
                </button>
              </div>
              {keywords.length > 0 && (
                <div className="mt-2.5 flex flex-wrap gap-2">
                  {keywords.map((kw) => (
                    <span
                      key={kw}
                      className="inline-flex items-center gap-1.5 text-xs text-neutral-800 border border-neutral-200 rounded-md px-2 py-1"
                    >
                      {kw}
                      <button
                        type="button"
                        onClick={() => {
                          setKeywords((prev) => prev.filter((k) => k !== kw));
                          setPreview(null);
                        }}
                        aria-label={`Remove ${kw}`}
                        className="text-neutral-400 hover:text-neutral-900"
                      >
                        <X className="w-3 h-3" />
                      </button>
                    </span>
                  ))}
                </div>
              )}
            </div>
          </div>
        </section>

        {/* Section 3: Location */}
        <section className="border border-neutral-200 rounded-md bg-white p-6 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-sm font-semibold text-neutral-900">3. Geographical Targeting</h3>
            <label className="inline-flex items-center gap-2 text-xs text-neutral-700 cursor-pointer">
              <input
                type="checkbox"
                checked={noGeoRestriction}
                onChange={(e) => {
                  const checked = e.target.checked;
                  setNoGeoRestriction(checked);
                  if (checked) {
                    setCities([]);
                    setCityInput('');
                  }
                  setPreview(null);
                }}
                className="rounded border-neutral-300"
              />
              Search without geographical restriction
            </label>
          </div>

          <p className="text-xs text-neutral-600 leading-relaxed">
            YouTube <span className="font-mono">regionCode</span> is a search relevance hint, while{' '}
            <span className="font-mono">channel.country</span> is self-reported and often blank.
            By default, channels explicitly reporting a different country are excluded while channels
            with unreported country are kept and tagged as unknown/context-only.
          </p>

          {!noGeoRestriction && (
            <div className="space-y-4 pt-1">
              <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
                <div>
                  <label
                    htmlFor="country-select"
                    className="block text-xs font-medium text-neutral-700"
                  >
                    Target Country (YouTube Region Code)
                  </label>
                  <select
                    id="country-select"
                    value={country}
                    onChange={(e) => handleCountryChange(e.target.value)}
                    className="mt-1.5 w-full border border-neutral-300 rounded-md px-3 py-2 text-sm bg-white text-neutral-900 focus:outline-none focus:border-neutral-900"
                  >
                    <option value="">Any country</option>
                    {COUNTRIES.map((c) => (
                      <option key={c.code} value={c.code}>
                        {c.name}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label htmlFor="city-input" className="block text-xs font-medium text-neutral-700">
                    Optional Target Cities (multiple allowed)
                  </label>
                  <div className="mt-1.5 flex gap-2">
                    <input
                      id="city-input"
                      type="text"
                      value={cityInput}
                      onChange={(e) => setCityInput(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          addCity();
                        }
                      }}
                      placeholder={
                        COUNTRY_CITY_PLACEHOLDERS[country] ?? 'Optional target city'
                      }
                      className="flex-1 border border-neutral-300 rounded-md px-3 py-2 text-sm text-neutral-900 focus:outline-none focus:border-neutral-900"
                    />
                    <button
                      type="button"
                      onClick={addCity}
                      className="inline-flex items-center gap-1 px-3 py-2 text-xs font-medium border border-neutral-300 text-neutral-900 rounded-md hover:bg-neutral-50 whitespace-nowrap"
                    >
                      <Plus className="w-3.5 h-3.5" />
                      Add
                    </button>
                  </div>
                  {cities.length > 0 && (
                    <div className="mt-2 flex flex-wrap gap-2">
                      {cities.map((city) => (
                        <span
                          key={city}
                          className="inline-flex items-center gap-1.5 text-xs text-neutral-800 border border-neutral-200 rounded-md px-2 py-1"
                        >
                          {city}
                          <button
                            type="button"
                            onClick={() => {
                              setCities((prev) => prev.filter((c) => c !== city));
                              setPreview(null);
                            }}
                            aria-label={`Remove ${city}`}
                            className="text-neutral-400 hover:text-neutral-900"
                          >
                            <X className="w-3 h-3" />
                          </button>
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              </div>

              {country && (
                <label className="inline-flex items-center gap-2 text-xs text-neutral-700 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={strictCountryMatch}
                    onChange={(e) => setStrictCountryMatch(e.target.checked)}
                    className="rounded border-neutral-300"
                  />
                  Strict country filter: exclude channels that do not publicly report{' '}
                  <span className="font-mono font-medium">{country}</span> on YouTube
                </label>
              )}
            </div>
          )}
        </section>

        {/* Section 4: Subscribers & Lead Quantity */}
        <section className="border border-neutral-200 rounded-md bg-white p-6 space-y-5">
          <h3 className="text-sm font-semibold text-neutral-900">
            4. Subscriber Range &amp; Target Lead Volume
          </h3>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
            <div className="space-y-3">
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label htmlFor="min-subs" className="block text-xs font-medium text-neutral-700">
                    Minimum Subscribers
                  </label>
                  <input
                    id="min-subs"
                    type="number"
                    min={0}
                    value={minSubscribers}
                    onChange={(e) => setMinSubscribers(e.target.value)}
                    className="mt-1.5 w-full border border-neutral-300 rounded-md px-3 py-2 text-sm font-mono tabular-nums text-neutral-900 focus:outline-none focus:border-neutral-900"
                  />
                </div>
                <div>
                  <label htmlFor="max-subs" className="block text-xs font-medium text-neutral-700">
                    Maximum Subscribers
                  </label>
                  <input
                    id="max-subs"
                    type="number"
                    min={0}
                    value={maxSubscribers}
                    onChange={(e) => setMaxSubscribers(e.target.value)}
                    placeholder="No limit"
                    className="mt-1.5 w-full border border-neutral-300 rounded-md px-3 py-2 text-sm font-mono tabular-nums text-neutral-900 focus:outline-none focus:border-neutral-900"
                  />
                </div>
              </div>

              <div className="flex flex-wrap gap-1.5 pt-0.5">
                {[
                  { label: '1K – 100K', min: '1000', max: '100000' },
                  { label: '1K – 500K (High Yield)', min: '1000', max: '500000' },
                  { label: '5K – 1M', min: '5000', max: '1000000' },
                  { label: '1K+ (No Cap)', min: '1000', max: '' },
                ].map((preset) => (
                  <button
                    key={preset.label}
                    type="button"
                    onClick={() => {
                      setMinSubscribers(preset.min);
                      setMaxSubscribers(preset.max);
                      setPreview(null);
                    }}
                    className={`px-2 py-0.5 text-[11px] rounded border transition-colors ${
                      minSubscribers === preset.min && maxSubscribers === preset.max
                        ? 'bg-neutral-900 text-white border-neutral-900'
                        : 'bg-white text-neutral-600 border-neutral-200 hover:border-neutral-400'
                    }`}
                  >
                    {preset.label}
                  </button>
                ))}
              </div>

              <label className="inline-flex items-center gap-2 text-xs text-neutral-700 cursor-pointer">
                <input
                  type="checkbox"
                  checked={includeHiddenSubscribers}
                  onChange={(e) => setIncludeHiddenSubscribers(e.target.checked)}
                  className="rounded border-neutral-300"
                />
                Include channels with hidden subscriber counts
              </label>
            </div>

            <div className="space-y-3">
              <div className="text-xs font-medium text-neutral-700">Target Lead Quantity</div>
              <div className="flex flex-wrap gap-2">
                {LEAD_TARGETS.map((qty) => (
                  <button
                    key={qty}
                    type="button"
                    onClick={() => {
                      setLeadTargetMode('preset');
                      setRequestedLeadCount(qty);
                    }}
                    className={`px-3 py-1.5 text-xs font-mono tabular-nums rounded-md border transition-colors ${
                      leadTargetMode === 'preset' && requestedLeadCount === qty
                        ? 'bg-neutral-900 text-white border-neutral-900'
                        : 'bg-white text-neutral-700 border-neutral-300 hover:bg-neutral-50'
                    }`}
                  >
                    {qty}
                  </button>
                ))}
                <button
                  type="button"
                  onClick={() => setLeadTargetMode('custom')}
                  className={`px-3 py-1.5 text-xs rounded-md border transition-colors ${
                    leadTargetMode === 'custom'
                      ? 'bg-neutral-900 text-white border-neutral-900'
                      : 'bg-white text-neutral-700 border-neutral-300 hover:bg-neutral-50'
                  }`}
                >
                  Custom
                </button>
              </div>
              {leadTargetMode === 'custom' && (
                <input
                  type="number"
                  min={1}
                  max={2000}
                  value={customLeadCount}
                  onChange={(e) => setCustomLeadCount(e.target.value)}
                  className="w-40 border border-neutral-300 rounded-md px-3 py-1.5 text-sm font-mono tabular-nums text-neutral-900 focus:outline-none focus:border-neutral-900"
                />
              )}
              <p className="text-xs text-neutral-500">
                Discovery stops early only if matching public channels or daily YouTube API quota
                are exhausted.
              </p>
            </div>
          </div>
        </section>

        {/* Section 5: Additional Quality Filters */}
        <section className="border border-neutral-200 rounded-md bg-white p-6 space-y-4">
          <h3 className="text-sm font-semibold text-neutral-900">
            5. Activity &amp; Deduplication Filters
          </h3>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
            <div>
              <label htmlFor="upload-pref" className="block text-xs font-medium text-neutral-700">
                Recent Upload Activity Preference
              </label>
              <select
                id="upload-pref"
                value={uploadActivity}
                onChange={(e) => setUploadActivity(e.target.value as UploadActivityPreference)}
                className="mt-1.5 w-full border border-neutral-300 rounded-md px-3 py-2 text-sm bg-white text-neutral-900 focus:outline-none focus:border-neutral-900"
              >
                <option value="any">Any upload history</option>
                <option value="last_30_days">Active in last 30 days</option>
                <option value="last_90_days">Active in last 90 days</option>
                <option value="last_180_days">Active in last 6 months</option>
                <option value="last_365_days">Active in last 12 months</option>
              </select>
            </div>

            <div>
              <label htmlFor="min-videos" className="block text-xs font-medium text-neutral-700">
                Minimum Public Videos
              </label>
              <input
                id="min-videos"
                type="number"
                min={0}
                value={minPublicVideos}
                onChange={(e) => setMinPublicVideos(e.target.value)}
                className="mt-1.5 w-full border border-neutral-300 rounded-md px-3 py-2 text-sm font-mono tabular-nums text-neutral-900 focus:outline-none focus:border-neutral-900"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 pt-2">
            <label className="inline-flex items-center gap-2 text-xs text-neutral-700 cursor-pointer">
              <input
                type="checkbox"
                checked={requireNicheMatch}
                onChange={(e) => setRequireNicheMatch(e.target.checked)}
                className="rounded border-neutral-300"
              />
              Require relevant niche/keyword match
            </label>
            <label className="inline-flex items-center gap-2 text-xs text-neutral-700 cursor-pointer">
              <input
                type="checkbox"
                checked={excludePreviouslyDiscovered}
                onChange={(e) => setExcludePreviouslyDiscovered(e.target.checked)}
                className="rounded border-neutral-300"
              />
              Exclude previously discovered channels
            </label>
            <label className="inline-flex items-center gap-2 text-xs text-neutral-700 cursor-pointer">
              <input
                type="checkbox"
                checked={excludePreviouslyContacted}
                onChange={(e) => setExcludePreviouslyContacted(e.target.checked)}
                className="rounded border-neutral-300"
              />
              Exclude previously contacted channels
            </label>
          </div>
        </section>

        {/* Quota & Query Expansion Preview */}
        {preview && (
          <section className="border border-neutral-200 rounded-md bg-white p-6 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-semibold text-neutral-900">
                Pre-Execution Query Plan &amp; Quota Estimate
              </h3>
              <span className="text-xs font-mono tabular-nums text-neutral-700">
                Est. {preview.quota_estimate.estimated_total_units.toLocaleString()} units ·{' '}
                {preview.quota_estimate.quota_remaining_today.toLocaleString()} remaining today
              </span>
            </div>

            {preview.quota_estimate.warning && (
              <div className="border border-amber-300 rounded-md p-3 text-xs text-amber-800 bg-white">
                {preview.quota_estimate.warning}
              </div>
            )}

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-4 text-xs border-y border-neutral-200 py-3">
              <div>
                <div className="text-neutral-500">Planned Queries</div>
                <div className="mt-1 font-mono tabular-nums font-semibold text-neutral-900">
                  {preview.quota_estimate.planned_queries}
                </div>
              </div>
              <div>
                <div className="text-neutral-500">Max Pages / Query</div>
                <div className="mt-1 font-mono tabular-nums font-semibold text-neutral-900">
                  {preview.quota_estimate.max_pages_per_query}
                </div>
              </div>
              <div>
                <div className="text-neutral-500">Est. Search Calls (100u)</div>
                <div className="mt-1 font-mono tabular-nums font-semibold text-neutral-900">
                  {preview.quota_estimate.estimated_search_calls}
                </div>
              </div>
              <div>
                <div className="text-neutral-500">Est. Channel/Video Calls (1u)</div>
                <div className="mt-1 font-mono tabular-nums font-semibold text-neutral-900">
                  {preview.quota_estimate.estimated_channel_batch_calls +
                    preview.quota_estimate.estimated_video_check_calls}
                </div>
              </div>
            </div>

            <div>
              <div className="text-xs font-medium text-neutral-700 mb-2">
                Generated Search Variations ({preview.planned_queries.length})
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 text-xs text-neutral-700 max-h-44 overflow-y-auto">
                {preview.planned_queries.map((q, idx) => (
                  <div
                    key={`${q.searchType}-${q.order ?? 'rel'}-${q.videoDuration ?? 'any'}-${q.query}-${idx}`}
                    className="flex items-center justify-between border border-neutral-100 px-2.5 py-1.5 rounded"
                  >
                    <span className="truncate">
                      {idx + 1}. {q.query}
                    </span>
                    <span className="font-mono text-neutral-400 ml-2 shrink-0">
                      {[q.searchType, q.videoDuration, q.order].filter(Boolean).join(' · ')}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          </section>
        )}

        {/* Submit Actions */}
        <div className="flex flex-wrap items-center justify-between gap-3 pt-2">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={previewLoading}
              onClick={() => void handlePreviewQuota()}
              className="px-4 py-2 text-xs font-medium border border-neutral-300 bg-white text-neutral-900 rounded-md hover:bg-neutral-50 disabled:opacity-50 whitespace-nowrap"
            >
              {previewLoading ? 'Calculating Quota...' : 'Estimate Quota & Preview Queries'}
            </button>
            <button
              type="button"
              disabled={submitting || previewLoading}
              onClick={handleResetForm}
              className="px-3 py-2 text-xs font-medium text-neutral-600 hover:text-neutral-900 whitespace-nowrap"
            >
              Reset Form
            </button>
          </div>

          <div className="flex items-center gap-3">
            <button
              type="button"
              disabled={submitting}
              onClick={(e) => void handleSubmit(e, false)}
              className="px-4 py-2 text-xs font-medium border border-neutral-300 bg-white text-neutral-900 rounded-md hover:bg-neutral-50 disabled:opacity-50 whitespace-nowrap"
            >
              Save Draft Job
            </button>
            <button
              type="submit"
              disabled={submitting}
              className="px-5 py-2 text-xs font-medium bg-neutral-900 text-white rounded-md hover:bg-neutral-800 disabled:opacity-50 whitespace-nowrap"
            >
              {submitting ? 'Creating Campaign...' : 'Create & Start Discovery'}
            </button>
          </div>
        </div>
      </form>
    </div>
  );
}
