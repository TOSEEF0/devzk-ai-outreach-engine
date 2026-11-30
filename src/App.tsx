import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, type NavSection, type SchedulerStateResponse } from './api/client.ts';
import { AuthGate } from './components/AuthGate.tsx';
import { ErrorBoundary } from './components/ErrorBoundary.tsx';
import {
  LeadDiscoveryHubPage,
  type LeadDiscoverySubTab,
} from './components/LeadDiscoveryHubPage.tsx';
import { ProspectDetailDrawer } from './components/ProspectDetailDrawer.tsx';
import { Sidebar } from './components/Sidebar.tsx';
import { TopBar } from './components/TopBar.tsx';
import { FirebaseProvider, useFirebase } from './firebase/FirebaseContext.tsx';
import {
  hasAnyActiveBackendDiscoveryJob,
  reconcileBackendDiscoveryState,
} from './firebase/firestoreDiscoveryEngine.ts';
import {
  reconcileBackendSchedulerState,
  subscribeCrmActivities,
  subscribeFollowupSchedules,
  subscribeReplies,
  subscribeSendingQueue,
  subscribeSuppressionList,
} from './firebase/firestoreOutreachService.ts';
import {
  subscribeDiscoveredEmails,
  subscribeEmailResearch,
  subscribeEmailValidations,
  subscribePersonalizedDrafts,
  subscribeResearchJobs,
} from './firebase/firestoreResearchService.ts';
import {
  DEFAULT_USER_SETTINGS,
  subscribeCampaigns,
  subscribeChannels,
  subscribeJobs,
  subscribeUserSettings,
  todayUtcDate,
} from './firebase/firestoreService.ts';
import { AnalyticsPage } from './pages/AnalyticsPage.tsx';
import { CampaignsPage } from './pages/CampaignsPage.tsx';
import { CrmPipelinePage } from './pages/CrmPipelinePage.tsx';
import { DashboardPage } from './pages/DashboardPage.tsx';
import { EmailDraftsPage } from './pages/EmailDraftsPage.tsx';
import { EmailResearchPage } from './pages/EmailResearchPage.tsx';
import { InboxRepliesPage } from './pages/InboxRepliesPage.tsx';
import { QualifiedLeadsPage } from './pages/QualifiedLeadsPage.tsx';
import { SendingQueuePage } from './pages/SendingQueuePage.tsx';
import { SettingsPage } from './pages/SettingsPage.tsx';
import { SuppressionListPage } from './pages/SuppressionListPage.tsx';
import type {
  BackendDiscoveryWorkerJob,
  ChannelRecord,
  CrmActivityRecord,
  DiscoveredEmailRecord,
  DiscoveryCampaignRecord,
  DiscoveryJobRecord,
  EmailProvidersSummaryResponse,
  EmailResearchRecord,
  EmailValidationDetail,
  FollowupScheduleRecord,
  PersonalizedDraftRecord,
  ReplyRecord,
  ResearchJobRecord,
  SendingQueueItemRecord,
  SuppressionRecord,
  UserSettingsRecord,
} from '../shared/types.ts';

function WorkspaceShell() {
  const { user, authReady, signOutUser } = useFirebase();

  const [activeSection, setActiveSection] = useState<NavSection>(() => {
    if (typeof window !== 'undefined') {
      const sec = new URLSearchParams(window.location.search).get('section');
      if (sec === 'settings') return 'settings';
    }
    return 'dashboard';
  });
  const [discoverySubTab, setDiscoverySubTab] = useState<LeadDiscoverySubTab>('find-leads');
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [campaignLeadFilter, setCampaignLeadFilter] = useState<string | undefined>(undefined);
  const [selectedProspectChannelId, setSelectedProspectChannelId] = useState<string | null>(null);

  // Phase 1 collections
  const [settings, setSettings] = useState<UserSettingsRecord>({
    ownerId: '',
    ...DEFAULT_USER_SETTINGS,
    quotaUsageDate: todayUtcDate(),
  });
  const [campaigns, setCampaigns] = useState<DiscoveryCampaignRecord[]>([]);
  const [jobs, setJobs] = useState<DiscoveryJobRecord[]>([]);
  const [channels, setChannels] = useState<ChannelRecord[]>([]);

  // Phase 2 collections
  const [researchRecords, setResearchRecords] = useState<EmailResearchRecord[]>([]);
  const [discoveredEmails, setDiscoveredEmails] = useState<DiscoveredEmailRecord[]>([]);
  const [emailValidations, setEmailValidations] = useState<EmailValidationDetail[]>([]);
  const [drafts, setDrafts] = useState<PersonalizedDraftRecord[]>([]);
  const [researchJobs, setResearchJobs] = useState<ResearchJobRecord[]>([]);

  // Phase 3 collections
  const [queueItems, setQueueItems] = useState<SendingQueueItemRecord[]>([]);
  const [followups, setFollowups] = useState<FollowupScheduleRecord[]>([]);
  const [replies, setReplies] = useState<ReplyRecord[]>([]);
  const [suppressions, setSuppressions] = useState<SuppressionRecord[]>([]);
  const [activities, setActivities] = useState<CrmActivityRecord[]>([]);

  // Backend provider & durable scheduler state
  const [providersSummary, setProvidersSummary] = useState<EmailProvidersSummaryResponse | null>(
    null
  );
  const [schedulerState, setSchedulerState] = useState<SchedulerStateResponse | null>(null);
  const [workerJobsById, setWorkerJobsById] = useState<Record<string, BackendDiscoveryWorkerJob>>(
    {}
  );

  const [campaignsLoaded, setCampaignsLoaded] = useState(false);
  const [jobsLoaded, setJobsLoaded] = useState(false);
  const [channelsLoaded, setChannelsLoaded] = useState(false);

  // Refs for latest Firestore arrays during periodic scheduler reconciliation
  const queueRef = useRef<SendingQueueItemRecord[]>([]);
  const followupsRef = useRef<FollowupScheduleRecord[]>([]);
  const suppressionsRef = useRef<SuppressionRecord[]>([]);
  queueRef.current = queueItems;
  followupsRef.current = followups;
  suppressionsRef.current = suppressions;

  useEffect(() => {
    if (!user) {
      setCampaigns([]);
      setJobs([]);
      setChannels([]);
      setResearchRecords([]);
      setDiscoveredEmails([]);
      setEmailValidations([]);
      setDrafts([]);
      setResearchJobs([]);
      setQueueItems([]);
      setFollowups([]);
      setReplies([]);
      setSuppressions([]);
      setActivities([]);
      setCampaignsLoaded(false);
      setJobsLoaded(false);
      setChannelsLoaded(false);
      setWorkerJobsById({});
      setSelectedProspectChannelId(null);
      return;
    }

    const uid = user.uid;
    const unsubs = [
      subscribeUserSettings(uid, (next) => setSettings(next)),
      subscribeCampaigns(uid, (items) => {
        setCampaigns(items);
        setCampaignsLoaded(true);
      }),
      subscribeJobs(uid, (items) => {
        setJobs(items);
        setJobsLoaded(true);
      }),
      subscribeChannels(uid, (items) => {
        setChannels(items);
        setChannelsLoaded(true);
      }),
      subscribeEmailResearch(uid, (items) => setResearchRecords(items)),
      subscribeDiscoveredEmails(uid, (items) => setDiscoveredEmails(items)),
      subscribeEmailValidations(uid, (items) => setEmailValidations(items)),
      subscribePersonalizedDrafts(uid, (items) => setDrafts(items)),
      subscribeResearchJobs(uid, (items) => setResearchJobs(items)),
      subscribeSendingQueue(uid, (items) => setQueueItems(items)),
      subscribeFollowupSchedules(uid, (items) => setFollowups(items)),
      subscribeReplies(uid, (items) => setReplies(items)),
      subscribeSuppressionList(uid, (items) => setSuppressions(items)),
      subscribeCrmActivities(uid, (items) => setActivities(items)),
    ];

    return () => {
      for (const unsub of unsubs) {
        unsub();
      }
    };
  }, [user]);

  const refreshProviders = useCallback(async () => {
    try {
      const summary = await api.getProvidersStatus();
      setProvidersSummary(summary);
    } catch {
      // Non-fatal UI fallback
    }
  }, []);

  const syncSchedulerAndReconcile = useCallback(async () => {
    if (!user) return;
    try {
      const state = await api.getSchedulerState(user.uid);
      setSchedulerState(state);
      await reconcileBackendSchedulerState({
        uid: user.uid,
        schedulerState: state,
        firestoreQueue: queueRef.current,
        firestoreFollowups: followupsRef.current,
        firestoreSuppressions: suppressionsRef.current,
      });
    } catch {
      // Keep UI responsive if server is restarting
    }
  }, [user]);

  const syncDiscoveryWorkerAndReconcile = useCallback(async () => {
    if (!user) return;
    try {
      const workerJobs = await reconcileBackendDiscoveryState(user.uid);
      const map: Record<string, BackendDiscoveryWorkerJob> = {};
      for (const wj of workerJobs) {
        map[wj.jobId] = wj;
      }
      setWorkerJobsById(map);
    } catch {
      // Keep UI responsive if server is restarting
    }
  }, [user]);

  useEffect(() => {
    if (!user) return;
    void refreshProviders();
    void syncSchedulerAndReconcile();
    void syncDiscoveryWorkerAndReconcile();
    const timer = window.setInterval(() => {
      void syncSchedulerAndReconcile();
    }, 20_000);
    return () => window.clearInterval(timer);
  }, [user, refreshProviders, syncSchedulerAndReconcile, syncDiscoveryWorkerAndReconcile]);

  const hasRunningDiscovery = useMemo(
    () =>
      jobs.some((j) => j.status === 'running') ||
      Object.values(workerJobsById).some(
        (wj) =>
          wj.activelyRunning ||
          wj.status === 'running' ||
          wj.pendingChannels.length > 0 ||
          wj.pendingHistory.length > 0 ||
          wj.pendingQuotaDelta > 0
      ),
    [jobs, workerJobsById]
  );

  useEffect(() => {
    if (!user) return;
    const intervalMs =
      hasRunningDiscovery || hasAnyActiveBackendDiscoveryJob() ? 1_500 : 15_000;
    const timer = window.setInterval(() => {
      void syncDiscoveryWorkerAndReconcile();
    }, intervalMs);
    return () => window.clearInterval(timer);
  }, [user, hasRunningDiscovery, syncDiscoveryWorkerAndReconcile]);

  // Derived lookup maps
  const researchByChannelId = useMemo(() => {
    const map: Record<string, EmailResearchRecord> = {};
    for (const r of researchRecords) {
      map[r.channelDocId] = r;
    }
    return map;
  }, [researchRecords]);

  const draftsByChannelId = useMemo(() => {
    const map: Record<string, PersonalizedDraftRecord> = {};
    for (const d of drafts) {
      map[d.channelDocId] = d;
    }
    return map;
  }, [drafts]);

  const validationsByEmailId = useMemo(() => {
    const map: Record<string, EmailValidationDetail> = {};
    for (const v of emailValidations) {
      map[v.emailDocId] = v;
    }
    return map;
  }, [emailValidations]);

  const suppressedEmailSet = useMemo(
    () => new Set(suppressions.map((s) => s.email_normalized)),
    [suppressions]
  );

  const existingWorkspaceEmails = useMemo(
    () => discoveredEmails.map((e) => e.email_normalized),
    [discoveredEmails]
  );

  const activeProvider = useMemo(() => {
    if (!providersSummary) return null;
    return providersSummary.providers.find((p) => p.configured && p.enabled) ?? null;
  }, [providersSummary]);

  const selectedChannel = useMemo(
    () =>
      selectedProspectChannelId
        ? channels.find((c) => c.id === selectedProspectChannelId) ?? null
        : null,
    [channels, selectedProspectChannelId]
  );

  const selectedChannelEmails = useMemo(
    () =>
      selectedChannel
        ? discoveredEmails.filter((e) => e.channelDocId === selectedChannel.id)
        : [],
    [discoveredEmails, selectedChannel]
  );

  const selectedChannelActivities = useMemo(
    () =>
      selectedChannel
        ? activities.filter((a) => a.channelDocId === selectedChannel.id)
        : [],
    [activities, selectedChannel]
  );

  if (!authReady) {
    return (
      <div className="min-h-screen bg-white text-neutral-900 flex items-center justify-center px-6">
        <div className="border border-neutral-200 rounded-md px-6 py-4 text-sm text-neutral-600">
          Initializing Firebase workspace...
        </div>
      </div>
    );
  }

  if (!user) {
    return <AuthGate />;
  }

  const activeDiscoveryJobCount = jobs.filter(
    (j) => j.status === 'running' || j.status === 'pending'
  ).length;
  const pendingQueueCount = queueItems.filter(
    (q) => q.status === 'scheduled' || q.status === 'approved' || q.status === 'sending'
  ).length;
  const unreadRepliesCount = replies.filter(
    (r) => r.conversation_status === 'unread'
  ).length;
  const dashboardLoading = !(campaignsLoaded && jobsLoaded && channelsLoaded);

  const handleNavigate = (section: NavSection, subTab?: LeadDiscoverySubTab) => {
    if (section !== 'lead-discovery') {
      setCampaignLeadFilter(undefined);
    }
    if (subTab) {
      setDiscoverySubTab(subTab);
    }
    setActiveSection(section);
    setMobileMenuOpen(false);
  };

  const handleViewCampaignLeads = (campaignId: string) => {
    setCampaignLeadFilter(campaignId);
    setDiscoverySubTab('all-leads');
    setActiveSection('lead-discovery');
    setMobileMenuOpen(false);
  };

  return (
    <div className="min-h-screen bg-white text-neutral-900 flex">
      {/* Desktop Sidebar */}
      <div className="hidden lg:block shrink-0">
        <Sidebar
          activeSection={activeSection}
          onSelect={(sec) => handleNavigate(sec)}
          activeDiscoveryJobCount={activeDiscoveryJobCount}
          pendingQueueCount={pendingQueueCount}
          unreadRepliesCount={unreadRepliesCount}
          userEmail={user.email}
          userName={user.displayName}
          onSignOut={() => void signOutUser()}
        />
      </div>

      {/* Mobile Drawer Sidebar */}
      {mobileMenuOpen && (
        <div className="fixed inset-0 z-40 lg:hidden flex">
          <div className="relative z-10">
            <Sidebar
              activeSection={activeSection}
              onSelect={(sec) => handleNavigate(sec)}
              activeDiscoveryJobCount={activeDiscoveryJobCount}
              pendingQueueCount={pendingQueueCount}
              unreadRepliesCount={unreadRepliesCount}
              userEmail={user.email}
              userName={user.displayName}
              onSignOut={() => void signOutUser()}
            />
          </div>
          <button
            type="button"
            aria-label="Close navigation menu"
            className="flex-1 bg-neutral-950/20"
            onClick={() => setMobileMenuOpen(false)}
          />
        </div>
      )}

      {/* Main Content Viewport */}
      <div className="flex-1 flex flex-col min-w-0 bg-white">
        <TopBar
          activeSection={activeSection}
          onNavigate={handleNavigate}
          onToggleMobileMenu={() => setMobileMenuOpen((v) => !v)}
        />

        <main className="flex-1 px-6 py-8 max-w-[1440px] w-full mx-auto">
          {activeSection === 'dashboard' && (
            <DashboardPage
              onNavigate={handleNavigate}
              channels={channels}
              campaigns={campaigns}
              jobs={jobs}
              researchRecords={researchRecords}
              drafts={drafts}
              queueItems={queueItems}
              replies={replies}
              providersSummary={providersSummary}
              settings={settings}
              loading={dashboardLoading}
            />
          )}

          {activeSection === 'lead-discovery' && (
            <LeadDiscoveryHubPage
              activeSubTab={discoverySubTab}
              onChangeSubTab={setDiscoverySubTab}
              onNavigate={handleNavigate}
              settings={settings}
              campaigns={campaigns}
              jobs={jobs}
              workerJobsById={workerJobsById}
              channels={channels}
              jobsLoaded={jobsLoaded}
              channelsLoaded={channelsLoaded}
              campaignLeadFilter={campaignLeadFilter}
            />
          )}

          {activeSection === 'email-research' && (
            <EmailResearchPage
              uid={user.uid}
              channels={channels}
              campaigns={campaigns}
              researchByChannelId={researchByChannelId}
              discoveredEmails={discoveredEmails}
              draftsByChannelId={draftsByChannelId}
              queueItems={queueItems}
              replies={replies}
              researchJobs={researchJobs}
              settings={settings}
              suppressedEmailSet={suppressedEmailSet}
              onSelectProspect={(channelId) => setSelectedProspectChannelId(channelId)}
              onNavigateDiscovery={() => handleNavigate('lead-discovery', 'find-leads')}
            />
          )}

          {activeSection === 'qualified-leads' && (
            <QualifiedLeadsPage
              channels={channels}
              researchByChannelId={researchByChannelId}
              suppressedEmailSet={suppressedEmailSet}
              settings={settings}
              onSelectProspect={(channelId) => setSelectedProspectChannelId(channelId)}
              onNavigateDiscovery={() => handleNavigate('lead-discovery', 'find-leads')}
            />
          )}

          {activeSection === 'email-drafts' && (
            <EmailDraftsPage
              uid={user.uid}
              channels={channels}
              researchByChannelId={researchByChannelId}
              drafts={drafts}
              settings={settings}
              suppressedEmailSet={suppressedEmailSet}
              activeProvider={activeProvider}
              onSelectProspect={(channelId) => setSelectedProspectChannelId(channelId)}
              onNavigateResearch={() => handleNavigate('email-research')}
            />
          )}

          {activeSection === 'campaigns' && (
            <CampaignsPage
              onNavigate={handleNavigate}
              campaigns={campaigns}
              channels={channels}
              researchByChannelId={researchByChannelId}
              queueItems={queueItems}
              replies={replies}
              loading={!campaignsLoaded}
              onViewCampaignLeads={handleViewCampaignLeads}
              onSyncScheduler={syncSchedulerAndReconcile}
            />
          )}

          {activeSection === 'sending-queue' && (
            <SendingQueuePage
              queueItems={queueItems}
              followups={followups}
              schedulerState={schedulerState}
              providersSummary={providersSummary}
              onSyncScheduler={syncSchedulerAndReconcile}
              onNavigateDrafts={() => handleNavigate('email-drafts')}
            />
          )}

          {activeSection === 'inbox-replies' && (
            <InboxRepliesPage
              uid={user.uid}
              channels={channels}
              researchByChannelId={researchByChannelId}
              queueItems={queueItems}
              followups={followups}
              replies={replies}
              settings={settings}
              activeProvider={activeProvider}
              onSyncScheduler={syncSchedulerAndReconcile}
            />
          )}

          {activeSection === 'crm-pipeline' && (
            <CrmPipelinePage
              uid={user.uid}
              channels={channels}
              campaigns={campaigns}
              researchByChannelId={researchByChannelId}
              replies={replies}
              activities={activities}
              onSelectProspect={(channelId) => setSelectedProspectChannelId(channelId)}
              onNavigateDiscovery={() => handleNavigate('lead-discovery', 'find-leads')}
            />
          )}

          {activeSection === 'analytics' && (
            <AnalyticsPage
              campaigns={campaigns}
              channels={channels}
              researchRecords={researchRecords}
              drafts={drafts}
              queueItems={queueItems}
              replies={replies}
              suppressions={suppressions}
              activities={activities}
            />
          )}

          {activeSection === 'suppression-list' && (
            <SuppressionListPage
              uid={user.uid}
              suppressions={suppressions}
              onSyncScheduler={syncSchedulerAndReconcile}
            />
          )}

          {activeSection === 'settings' && (
            <SettingsPage
              settings={settings}
              providersSummary={providersSummary}
              onRefreshProviders={refreshProviders}
              onSyncScheduler={syncSchedulerAndReconcile}
            />
          )}
        </main>
      </div>

      {/* Prospect Detail Drawer */}
      {selectedChannel && (
        <ProspectDetailDrawer
          uid={user.uid}
          channel={selectedChannel}
          research={researchByChannelId[selectedChannel.id] ?? null}
          emails={selectedChannelEmails}
          validationsByEmailId={validationsByEmailId}
          draft={draftsByChannelId[selectedChannel.id] ?? null}
          activities={selectedChannelActivities}
          settings={settings}
          existingWorkspaceEmails={existingWorkspaceEmails}
          suppressedEmailSet={suppressedEmailSet}
          activeProvider={activeProvider}
          onClose={() => setSelectedProspectChannelId(null)}
        />
      )}
    </div>
  );
}

export default function App() {
  return (
    <ErrorBoundary>
      <FirebaseProvider>
        <WorkspaceShell />
      </FirebaseProvider>
    </ErrorBoundary>
  );
}
