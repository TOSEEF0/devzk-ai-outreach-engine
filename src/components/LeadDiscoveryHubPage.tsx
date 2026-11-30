import type { NavSection } from '../api/client.ts';
import { AllLeadsPage } from '../pages/AllLeadsPage.tsx';
import { DiscoveryJobsPage } from '../pages/DiscoveryJobsPage.tsx';
import { FindLeadsPage } from '../pages/FindLeadsPage.tsx';
import type {
  BackendDiscoveryWorkerJob,
  ChannelRecord,
  DiscoveryCampaignRecord,
  DiscoveryJobRecord,
  UserSettingsRecord,
} from '../../shared/types.ts';

export type LeadDiscoverySubTab = 'find-leads' | 'discovery-jobs' | 'all-leads';

interface LeadDiscoveryHubPageProps {
  activeSubTab: LeadDiscoverySubTab;
  onChangeSubTab: (tab: LeadDiscoverySubTab) => void;
  onNavigate: (section: NavSection, subTab?: LeadDiscoverySubTab) => void;
  settings: UserSettingsRecord;
  campaigns: DiscoveryCampaignRecord[];
  jobs: DiscoveryJobRecord[];
  workerJobsById?: Record<string, BackendDiscoveryWorkerJob>;
  channels: ChannelRecord[];
  jobsLoaded: boolean;
  channelsLoaded: boolean;
  campaignLeadFilter?: string;
}

export function LeadDiscoveryHubPage({
  activeSubTab,
  onChangeSubTab,
  onNavigate,
  settings,
  campaigns,
  jobs,
  workerJobsById,
  channels,
  jobsLoaded,
  channelsLoaded,
  campaignLeadFilter,
}: LeadDiscoveryHubPageProps) {
  // Bridge Phase 1 internal navigation calls cleanly
  const handlePhase1Navigate = (target: NavSection | LeadDiscoverySubTab) => {
    if (target === 'find-leads' || target === 'discovery-jobs' || target === 'all-leads') {
      onChangeSubTab(target);
      return;
    }
    onNavigate(target);
  };

  const activeJobs = jobs.filter((j) => j.status === 'running' || j.status === 'pending').length;

  return (
    <div className="space-y-6">
      <div className="border-b border-neutral-200 flex items-center gap-6 overflow-x-auto">
        <button
          type="button"
          onClick={() => onChangeSubTab('find-leads')}
          className={`pb-3 text-xs font-medium border-b-2 transition-colors whitespace-nowrap ${
            activeSubTab === 'find-leads'
              ? 'border-neutral-900 text-neutral-900'
              : 'border-transparent text-neutral-500 hover:text-neutral-900'
          }`}
        >
          New Discovery Campaign
        </button>
        <button
          type="button"
          onClick={() => onChangeSubTab('discovery-jobs')}
          className={`pb-3 text-xs font-medium border-b-2 transition-colors whitespace-nowrap flex items-center gap-1.5 ${
            activeSubTab === 'discovery-jobs'
              ? 'border-neutral-900 text-neutral-900'
              : 'border-transparent text-neutral-500 hover:text-neutral-900'
          }`}
        >
          Discovery Jobs
          <span className="font-mono text-[11px] text-neutral-500">
            ({jobs.length}
            {activeJobs > 0 ? ` · ${activeJobs} active` : ''})
          </span>
        </button>
        <button
          type="button"
          onClick={() => onChangeSubTab('all-leads')}
          className={`pb-3 text-xs font-medium border-b-2 transition-colors whitespace-nowrap flex items-center gap-1.5 ${
            activeSubTab === 'all-leads'
              ? 'border-neutral-900 text-neutral-900'
              : 'border-transparent text-neutral-500 hover:text-neutral-900'
          }`}
        >
          All Discovered Leads
          <span className="font-mono text-[11px] text-neutral-500">({channels.length})</span>
        </button>
      </div>

      {activeSubTab === 'find-leads' && (
        <FindLeadsPage onNavigate={handlePhase1Navigate} settings={settings} />
      )}
      {activeSubTab === 'discovery-jobs' && (
        <DiscoveryJobsPage
          onNavigate={handlePhase1Navigate}
          jobs={jobs}
          workerJobsById={workerJobsById}
          loading={!jobsLoaded}
        />
      )}
      {activeSubTab === 'all-leads' && (
        <AllLeadsPage
          onNavigate={handlePhase1Navigate}
          channels={channels}
          campaigns={campaigns}
          loading={!channelsLoaded}
          initialCampaignId={campaignLeadFilter}
        />
      )}
    </div>
  );
}
