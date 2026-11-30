import { useCallback, useEffect, useState, type FormEvent } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ClipboardCheck,
  Cloud,
  Copy,
  ExternalLink,
  Link2,
  Mail,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Unlink,
  XCircle,
} from 'lucide-react';
import { api } from '../api/client.ts';
import { useFirebase } from '../firebase/FirebaseContext.tsx';
import {
  recordQuotaUsage,
  updatePhase2SettingsPreferences,
  updatePhase3OutreachSettings,
  updateUserSettingsPreferences,
  verifyFirebaseReadWrite,
} from '../firebase/firestoreService.ts';
import type {
  EmailProviderId,
  EmailProvidersSummaryResponse,
  EmailTone,
  GeminiBackendStatus,
  GeminiDiagnosticCode,
  ResearchDepth,
  ScoringWeights,
  SupportedGeminiModel,
  UserSettingsRecord,
  YoutubeBackendStatus,
  YoutubeDiagnosticCategory,
  YoutubeGoogleErrorDetail,
  ZohoDataCenter,
  ZohoOAuthStatusResponse,
} from '../../shared/types.ts';

type SetupCheckStatus = 'Not configured' | 'Action required' | 'Connected and tested' | 'Test failed';

const YOUTUBE_DIAGNOSTIC_LABELS: Record<YoutubeDiagnosticCategory, string> = {
  api_disabled: 'YouTube Data API v3 Disabled',
  api_restriction: 'API Key Service Restriction',
  referrer_restriction: 'HTTP Referrer Restriction Blocks Server',
  ip_restriction: 'IP Address Restriction Blocks Server',
  invalid_key: 'Invalid API Key',
  quota_exceeded: 'Daily Quota Exhausted',
  project_permission: 'Project Permission / 403 Forbidden',
  network_error: 'Network / Timeout Error',
};

const GEMINI_DIAGNOSTIC_LABELS: Record<GeminiDiagnosticCode, string> = {
  missing_key: 'Missing GEMINI_API_KEY',
  unsupported_credential_type: 'Unsupported Credential Type (401)',
  invalid_key: 'Invalid Gemini API Key (400)',
  quota_exceeded: 'Quota / Rate Limit Exceeded (429)',
  model_unavailable: 'Model Unavailable (404)',
  permission_denied: 'Permission Denied (403)',
  upstream_error: 'Gemini Upstream Error',
};

interface SettingsPageProps {
  settings: UserSettingsRecord;
  providersSummary: EmailProvidersSummaryResponse | null;
  onRefreshProviders: () => Promise<void>;
  onSyncScheduler: () => Promise<void>;
}

const DEFAULT_WEIGHTS: ScoringWeights = {
  niche_relevance: 20,
  editing_fit: 20,
  contact_availability: 15,
  recent_activity: 12,
  publishing_frequency: 8,
  commercial_activity: 10,
  research_evidence: 8,
  devzk_service_fit: 7,
};

const WEIGHT_LABELS: Array<{ key: keyof ScoringWeights; label: string }> = [
  { key: 'niche_relevance', label: 'Niche Relevance' },
  { key: 'editing_fit', label: 'Editing Fit & Opportunity' },
  { key: 'contact_availability', label: 'Business Contact Availability' },
  { key: 'recent_activity', label: 'Recent Upload Activity' },
  { key: 'publishing_frequency', label: 'Publishing Frequency' },
  { key: 'commercial_activity', label: 'Commercial & Sponsorship Signals' },
  { key: 'research_evidence', label: 'Public Research Evidence' },
  { key: 'devzk_service_fit', label: 'Devzk Service Fit' },
];

const EMAIL_TONES: EmailTone[] = ['professional', 'friendly', 'direct', 'premium', 'concise'];
const RESEARCH_DEPTHS: ResearchDepth[] = ['standard', 'deep', 'maximum'];

const ZOHO_DC_OPTIONS: Array<{ value: ZohoDataCenter; label: string }> = [
  { value: 'us', label: 'United States (accounts.zoho.com)' },
  { value: 'eu', label: 'Europe (accounts.zoho.eu)' },
  { value: 'in', label: 'India (accounts.zoho.in)' },
  { value: 'au', label: 'Australia (accounts.zoho.com.au)' },
  { value: 'jp', label: 'Japan (accounts.zoho.jp)' },
  { value: 'ca', label: 'Canada (accounts.zohocloud.ca)' },
  { value: 'sa', label: 'Saudi Arabia (accounts.zoho.sa)' },
  { value: 'uk', label: 'United Kingdom (accounts.zoho.uk)' },
];

export function SettingsPage({
  settings,
  providersSummary,
  onRefreshProviders,
  onSyncScheduler,
}: SettingsPageProps) {
  const { user, connection, projectId, firestoreDatabaseId } = useFirebase();

  const [ytStatus, setYtStatus] = useState<YoutubeBackendStatus | null>(null);
  const [geminiStatus, setGeminiStatus] = useState<GeminiBackendStatus | null>(null);
  const [loadingYt, setLoadingYt] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [saveMessage, setSaveMessage] = useState<string | null>(null);

  // Backend Firebase auth check state (tracks whether authenticated /api/* status load passed)
  const [backendAuthStatus, setBackendAuthStatus] = useState<'pending' | 'verified' | 'failed'>(
    'pending'
  );
  const [backendAuthError, setBackendAuthError] = useState<string | null>(null);
  const [runningAllChecks, setRunningAllChecks] = useState(false);

  // Firebase connectivity verification state
  const [verifyingFirebase, setVerifyingFirebase] = useState(false);
  const [firebaseTestResult, setFirebaseTestResult] = useState<{
    ok: boolean;
    message: string;
  } | null>(null);

  // YouTube API Setup Wizard state
  const [apiKeyInput, setApiKeyInput] = useState('');
  const [savingKey, setSavingKey] = useState(false);
  const [testingApi, setTestingApi] = useState(false);
  const [apiTestResult, setApiTestResult] = useState<{
    ok: boolean;
    message: string;
    diagnostic_category?: YoutubeDiagnosticCategory;
    diagnostic_code?: string;
    corrective_action?: string;
    google_error?: YoutubeGoogleErrorDetail;
  } | null>(null);

  // Gemini test state (NO API key input field — strictly server-side GEMINI_API_KEY)
  const [testingGemini, setTestingGemini] = useState(false);
  const [geminiTestResult, setGeminiTestResult] = useState<{
    ok: boolean;
    message: string;
    diagnostic_code?: GeminiDiagnosticCode;
    corrective_action?: string;
  } | null>(null);

  // Email provider test state
  const [testingProviderId, setTestingProviderId] = useState<EmailProviderId | null>(null);
  const [providerTestResults, setProviderTestResults] = useState<
    Record<string, { ok: boolean; message: string }>
  >({});

  // Zoho Mail OAuth 2.0 state (NO secret input fields — strictly server-side ZOHO_CLIENT_ID / ZOHO_CLIENT_SECRET)
  const [zohoStatus, setZohoStatus] = useState<ZohoOAuthStatusResponse | null>(null);
  const [selectedZohoDc, setSelectedZohoDc] = useState<ZohoDataCenter>('us');
  const [connectingZoho, setConnectingZoho] = useState(false);
  const [pendingZohoAuthUrl, setPendingZohoAuthUrl] = useState<string | null>(null);
  const [testingZoho, setTestingZoho] = useState(false);
  const [disconnectingZoho, setDisconnectingZoho] = useState(false);
  const [copiedRedirectUri, setCopiedRedirectUri] = useState(false);
  const [zohoActionResult, setZohoActionResult] = useState<{
    ok: boolean;
    message: string;
  } | null>(null);

  // Phase 1 editable discovery preferences
  const [dailyQuotaLimit, setDailyQuotaLimit] = useState(String(settings.dailyQuotaLimit));
  const [browserResearchEnabled, setBrowserResearchEnabled] = useState(
    settings.browserResearchEnabled
  );
  const [maxPagesPerQuery, setMaxPagesPerQuery] = useState(String(settings.maxPagesPerQuery));
  const [maxQueriesPerCampaign, setMaxQueriesPerCampaign] = useState(
    String(settings.maxQueriesPerCampaign)
  );
  const [qualifiedThreshold, setQualifiedThreshold] = useState(
    String(settings.qualifiedScoreThreshold)
  );
  const [savingPrefs, setSavingPrefs] = useState(false);

  // Phase 2 editable Gemini & Research preferences
  const [geminiModel, setGeminiModel] = useState<SupportedGeminiModel>(
    settings.geminiModel ?? 'gemini-4-hydrogen'
  );
  const [businessWebsite, setBusinessWebsite] = useState(settings.businessWebsite ?? '');
  const [defaultResearchDepth, setDefaultResearchDepth] = useState<ResearchDepth>(
    settings.defaultResearchDepth ?? 'deep'
  );
  const [defaultEmailTone, setDefaultEmailTone] = useState<EmailTone>(
    settings.defaultEmailTone ?? 'professional'
  );
  const [researchBatchSize, setResearchBatchSize] = useState(
    String(settings.researchBatchSize ?? 10)
  );
  const [researchDelayMs, setResearchDelayMs] = useState(String(settings.researchDelayMs ?? 1200));
  const [savingPhase2, setSavingPhase2] = useState(false);

  // Phase 3 editable Outreach Sending Window, Follow-Ups & Scoring Weights
  const [dailySendLimit, setDailySendLimit] = useState(String(settings.dailySendLimit ?? 40));
  const [minDelayBetweenSendsSec, setMinDelayBetweenSendsSec] = useState(
    String(settings.minDelayBetweenSendsSec ?? 150)
  );
  const [sendingWindowStartHour, setSendingWindowStartHour] = useState(
    String(settings.sendingWindowStartHour ?? 9)
  );
  const [sendingWindowEndHour, setSendingWindowEndHour] = useState(
    String(settings.sendingWindowEndHour ?? 17)
  );
  const [sendingTimezone, setSendingTimezone] = useState(settings.sendingTimezone ?? 'UTC');
  const [followup1Days, setFollowup1Days] = useState(String(settings.followup1Days ?? 4));
  const [followup2Days, setFollowup2Days] = useState(String(settings.followup2Days ?? 9));
  const [weights, setWeights] = useState<ScoringWeights>({
    ...DEFAULT_WEIGHTS,
    ...(settings.scoringWeights ?? {}),
  });
  const [savingPhase3, setSavingPhase3] = useState(false);

  useEffect(() => {
    setDailyQuotaLimit(String(settings.dailyQuotaLimit));
    setBrowserResearchEnabled(settings.browserResearchEnabled);
    setMaxPagesPerQuery(String(settings.maxPagesPerQuery));
    setMaxQueriesPerCampaign(String(settings.maxQueriesPerCampaign));
    setQualifiedThreshold(String(settings.qualifiedScoreThreshold));
    setGeminiModel(settings.geminiModel ?? 'gemini-4-hydrogen');
    setBusinessWebsite(settings.businessWebsite ?? '');
    setDefaultResearchDepth(settings.defaultResearchDepth ?? 'deep');
    setDefaultEmailTone(settings.defaultEmailTone ?? 'professional');
    setResearchBatchSize(String(settings.researchBatchSize ?? 10));
    setResearchDelayMs(String(settings.researchDelayMs ?? 1200));
    setDailySendLimit(String(settings.dailySendLimit ?? 40));
    setMinDelayBetweenSendsSec(String(settings.minDelayBetweenSendsSec ?? 150));
    setSendingWindowStartHour(String(settings.sendingWindowStartHour ?? 9));
    setSendingWindowEndHour(String(settings.sendingWindowEndHour ?? 17));
    setSendingTimezone(settings.sendingTimezone ?? 'UTC');
    setFollowup1Days(String(settings.followup1Days ?? 4));
    setFollowup2Days(String(settings.followup2Days ?? 9));
    setWeights({ ...DEFAULT_WEIGHTS, ...(settings.scoringWeights ?? {}) });
  }, [settings]);

  const loadStatuses = useCallback(async () => {
    setLoadingYt(true);
    setBackendAuthError(null);
    try {
      const [yt, gem, zoho] = await Promise.all([
        api.getYoutubeStatus(settings.browserResearchEnabled),
        api.getGeminiStatus(),
        api.getZohoAuthStatus(),
      ]);
      setYtStatus(yt);
      setGeminiStatus(gem);
      setZohoStatus(zoho);
      setSelectedZohoDc(zoho.dc);
      setBackendAuthStatus('verified');
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : 'Failed to load backend integration statuses.';
      setError(msg);
      setBackendAuthStatus('failed');
      setBackendAuthError(msg);
    } finally {
      setLoadingYt(false);
    }
  }, [settings.browserResearchEnabled]);

  useEffect(() => {
    void loadStatuses();
  }, [loadStatuses]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const params = new URLSearchParams(window.location.search);
    const oauthOutcome = params.get('zoho_oauth');
    if (!oauthOutcome) return;

    params.delete('zoho_oauth');
    params.delete('section');
    const cleanSearch = params.toString();
    const cleanUrl = `${window.location.pathname}${cleanSearch ? `?${cleanSearch}` : ''}${window.location.hash}`;
    window.history.replaceState({}, '', cleanUrl);

    void api
      .getZohoAuthStatus()
      .then((fresh) => {
        setZohoStatus(fresh);
        setSelectedZohoDc(fresh.dc);
        setZohoActionResult({
          ok: oauthOutcome === 'success' && fresh.connected,
          message:
            oauthOutcome === 'success' && fresh.connected
              ? `Connected Zoho Mail account ${fresh.account_email ?? ''} cleanly.`
              : fresh.last_error ||
                'Returned from Zoho authorization, but connection did not complete. Please retry.',
        });
        return onRefreshProviders();
      })
      .catch(() => undefined);
  }, [onRefreshProviders]);

  // Listen for Zoho OAuth popup callback postMessage from our backend origin (.run.app or localhost)
  useEffect(() => {
    const handleMessage = (event: MessageEvent) => {
      const origin = event.origin || '';
      const isTrustedOrigin =
        origin === window.location.origin ||
        origin.endsWith('.run.app') ||
        /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin);
      if (!isTrustedOrigin) return;

      const data = event.data as
        | { type?: string; ok?: boolean; message?: string; dc?: ZohoDataCenter | null }
        | null
        | undefined;
      if (!data || data.type !== 'ZOHO_OAUTH_RESULT') return;

      setConnectingZoho(false);
      setPendingZohoAuthUrl(null);
      setZohoActionResult({
        ok: Boolean(data.ok),
        message:
          data.message ||
          (data.ok ? 'Zoho Mail OAuth authorization completed.' : 'Zoho Mail authorization failed.'),
      });
      if (data.dc) {
        setSelectedZohoDc(data.dc);
      }
      void (async () => {
        try {
          const fresh = await api.getZohoAuthStatus();
          setZohoStatus(fresh);
          await onRefreshProviders();
        } catch {
          // Ignore refresh error
        }
      })();
    };

    window.addEventListener('message', handleMessage);
    return () => window.removeEventListener('message', handleMessage);
  }, [onRefreshProviders]);

  const handleVerifyFirebase = async () => {
    if (!user) return;
    setVerifyingFirebase(true);
    setFirebaseTestResult(null);
    setError(null);
    try {
      const res = await verifyFirebaseReadWrite(user.uid);
      setFirebaseTestResult({
        ok: res.ok,
        message: res.ok
          ? `Verified live Cloud Firestore write and server read-back in ${res.latencyMs} ms (${new Date(res.verifiedAt).toLocaleTimeString()}).`
          : 'Cloud Firestore read-back did not match the written timestamp.',
      });
    } catch (err) {
      setFirebaseTestResult({
        ok: false,
        message: err instanceof Error ? err.message : 'Cloud Firestore verification failed.',
      });
    } finally {
      setVerifyingFirebase(false);
    }
  };

  const handleSaveApiKey = async (e: FormEvent) => {
    e.preventDefault();
    if (!apiKeyInput.trim()) return;
    setSavingKey(true);
    setError(null);
    setSaveMessage(null);
    setApiTestResult(null);
    try {
      const updated = await api.setYoutubeKey(apiKeyInput.trim());
      setYtStatus(updated);
      setApiKeyInput('');
      setSaveMessage(
        'YouTube API key applied on the backend server. Click "Test YouTube Connection" in Step 3 to verify it against YouTube Data API v3.'
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to apply YouTube API key.');
    } finally {
      setSavingKey(false);
    }
  };

  const handleClearSessionKey = async () => {
    setSavingKey(true);
    setError(null);
    setApiTestResult(null);
    try {
      const updated = await api.setYoutubeKey(null);
      setYtStatus(updated);
      setSaveMessage('Cleared session-memory YouTube API key.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to clear YouTube API key.');
    } finally {
      setSavingKey(false);
    }
  };

  const handleTestYoutubeConnection = async () => {
    setTestingApi(true);
    setApiTestResult(null);
    setError(null);
    try {
      const res = await api.diagnoseYoutubeConnection();
      setApiTestResult({
        ok: res.ok,
        message: res.message,
        diagnostic_category: res.diagnostic_category,
        diagnostic_code: res.diagnostic_code,
        corrective_action: res.corrective_action,
        google_error: res.google_error,
      });
      if (res.ok && user && (res.quota_cost ?? 0) > 0) {
        await recordQuotaUsage(user.uid, res.quota_cost ?? 1);
      }
      await loadStatuses();
    } catch (err) {
      setApiTestResult({
        ok: false,
        message: err instanceof Error ? err.message : 'YouTube API connection test failed.',
        corrective_action:
          'Verify your sign-in session and YOUTUBE_API_KEY configuration in Google Cloud Console, then retry.',
      });
    } finally {
      setTestingApi(false);
    }
  };

  const handleTestGeminiConnection = async () => {
    setTestingGemini(true);
    setGeminiTestResult(null);
    setError(null);
    try {
      const res = await api.testGeminiConnection(geminiModel);
      setGeminiTestResult({
        ok: res.ok,
        message: res.message,
        diagnostic_code: res.diagnostic_code,
        corrective_action: res.corrective_action,
      });
      await loadStatuses();
    } catch (err) {
      setGeminiTestResult({
        ok: false,
        message: err instanceof Error ? err.message : 'Gemini API connection test failed.',
        corrective_action:
          'Verify GEMINI_API_KEY in Settings > Secrets uses a standard Gemini Developer API key (AIza...) and retry.',
      });
    } finally {
      setTestingGemini(false);
    }
  };

  const handleRunAllLiveChecks = async () => {
    setRunningAllChecks(true);
    setError(null);
    try {
      await loadStatuses();
      await onRefreshProviders();
      if (user) {
        await handleVerifyFirebase();
      }
      if (ytStatus?.youtube_api_configured) {
        await handleTestYoutubeConnection();
      }
      if (geminiStatus?.gemini_api_configured) {
        await handleTestGeminiConnection();
      }
      if (zohoStatus?.connected) {
        await handleTestZohoConnection();
      }
    } finally {
      setRunningAllChecks(false);
    }
  };

  const handleTestProvider = async (providerId: EmailProviderId) => {
    setTestingProviderId(providerId);
    setError(null);
    try {
      const res = await api.testEmailProvider(providerId);
      setProviderTestResults((prev) => ({
        ...prev,
        [providerId]: { ok: res.ok, message: res.message },
      }));
      await onRefreshProviders();
    } catch (err) {
      setProviderTestResults((prev) => ({
        ...prev,
        [providerId]: {
          ok: false,
          message: err instanceof Error ? err.message : 'Provider connection test failed.',
        },
      }));
    } finally {
      setTestingProviderId(null);
    }
  };

  const handleConnectZoho = async (mode: 'popup' | 'same_tab' = 'popup') => {
    setConnectingZoho(true);
    setZohoActionResult(null);
    setPendingZohoAuthUrl(null);
    setError(null);

    // Open blank popup synchronously during user click gesture before async URL fetch so popup blockers don't block it
    let popup: Window | null = null;
    if (mode === 'popup') {
      popup = window.open(
        'about:blank',
        'zoho_oauth_popup',
        'width=620,height=740,scrollbars=yes,resizable=yes'
      );
    }

    try {
      const { url } = await api.getZohoAuthUrl(selectedZohoDc);
      setPendingZohoAuthUrl(url);

      if (mode === 'same_tab') {
        window.location.assign(url);
        return;
      }

      if (!popup || popup.closed) {
        setConnectingZoho(false);
        setZohoActionResult({
          ok: false,
          message:
            'Popup window was blocked or closed by this browser. Click "Continue in Current Tab" below to authorize Zoho directly without popups.',
        });
        return;
      }

      popup.location.href = url;

      let elapsedMs = 0;
      const pollTimer = window.setInterval(() => {
        elapsedMs += 700;
        let closed = false;
        try {
          closed = popup.closed;
        } catch {
          closed = true;
        }
        // Recover cleanly if a webview suppresses window.open without marking closed promptly
        if (closed || elapsedMs >= 180_000) {
          window.clearInterval(pollTimer);
          setConnectingZoho(false);
          void api
            .getZohoAuthStatus()
            .then((fresh) => {
              setZohoStatus(fresh);
              if (fresh.connected) {
                setPendingZohoAuthUrl(null);
              }
              return onRefreshProviders();
            })
            .catch(() => undefined);
        }
      }, 700);
    } catch (err) {
      if (popup && !popup.closed) {
        try {
          popup.close();
        } catch {
          // ignore
        }
      }
      setConnectingZoho(false);
      setZohoActionResult({
        ok: false,
        message: err instanceof Error ? err.message : 'Failed to start Zoho OAuth 2.0 flow.',
      });
    }
  };

  const handleTestZohoConnection = async () => {
    setTestingZoho(true);
    setZohoActionResult(null);
    setError(null);
    try {
      const res = await api.testZohoConnection();
      setZohoStatus(res.status);
      setZohoActionResult({ ok: res.ok, message: res.message });
      await onRefreshProviders();
    } catch (err) {
      setZohoActionResult({
        ok: false,
        message: err instanceof Error ? err.message : 'Zoho Mail connection test failed.',
      });
      await api
        .getZohoAuthStatus()
        .then(setZohoStatus)
        .catch(() => undefined);
    } finally {
      setTestingZoho(false);
    }
  };

  const handleDisconnectZoho = async () => {
    setDisconnectingZoho(true);
    setZohoActionResult(null);
    setError(null);
    try {
      const res = await api.disconnectZoho();
      setZohoStatus(res.status);
      setZohoActionResult({ ok: true, message: res.message });
      await onRefreshProviders();
    } catch (err) {
      setZohoActionResult({
        ok: false,
        message: err instanceof Error ? err.message : 'Failed to disconnect Zoho Mail.',
      });
    } finally {
      setDisconnectingZoho(false);
    }
  };

  const handleCopyRedirectUri = async () => {
    if (!zohoStatus?.redirect_uri) return;
    try {
      await navigator.clipboard.writeText(zohoStatus.redirect_uri);
      setCopiedRedirectUri(true);
      window.setTimeout(() => setCopiedRedirectUri(false), 2000);
    } catch {
      // Ignore clipboard failure
    }
  };

  const handleSavePreferences = async (e: FormEvent) => {
    e.preventDefault();
    if (!user) return;
    setSavingPrefs(true);
    setError(null);
    setSaveMessage(null);
    try {
      await updateUserSettingsPreferences(user.uid, {
        dailyQuotaLimit: Number.parseInt(dailyQuotaLimit, 10) || 10000,
        browserResearchEnabled,
        maxPagesPerQuery: Number.parseInt(maxPagesPerQuery, 10) || 3,
        maxQueriesPerCampaign: Number.parseInt(maxQueriesPerCampaign, 10) || 18,
        qualifiedScoreThreshold: Number.parseInt(qualifiedThreshold, 10) || 60,
      });
      setSaveMessage('Discovery preferences saved to Cloud Firestore.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save preferences to Firestore.');
    } finally {
      setSavingPrefs(false);
    }
  };

  const handleSavePhase2Settings = async (e: FormEvent) => {
    e.preventDefault();
    if (!user) return;
    setSavingPhase2(true);
    setError(null);
    setSaveMessage(null);
    try {
      await updatePhase2SettingsPreferences(user.uid, {
        geminiModel,
        businessWebsite: businessWebsite.trim() || null,
        researchBatchSize: Number.parseInt(researchBatchSize, 10) || 10,
        researchDelayMs: Number.parseInt(researchDelayMs, 10) || 1200,
        defaultResearchDepth,
        defaultEmailTone,
      });
      setSaveMessage('Gemini & Email Research settings saved to Cloud Firestore.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save Gemini & Research settings.');
    } finally {
      setSavingPhase2(false);
    }
  };

  const handleSavePhase3Settings = async (e: FormEvent) => {
    e.preventDefault();
    if (!user) return;
    setSavingPhase3(true);
    setError(null);
    setSaveMessage(null);
    const parsedDailyLimit = Math.max(1, Math.min(500, Number.parseInt(dailySendLimit, 10) || 40));
    const parsedDelaySec = Math.max(
      30,
      Math.min(3600, Number.parseInt(minDelayBetweenSendsSec, 10) || 150)
    );
    const parsedStartHour = Math.max(
      0,
      Math.min(23, Number.parseInt(sendingWindowStartHour, 10) || 9)
    );
    const parsedEndHour = Math.max(
      1,
      Math.min(24, Number.parseInt(sendingWindowEndHour, 10) || 17)
    );
    const parsedF1 = Math.max(1, Math.min(30, Number.parseInt(followup1Days, 10) || 4));
    const parsedF2 = Math.max(2, Math.min(60, Number.parseInt(followup2Days, 10) || 9));
    try {
      await updatePhase3OutreachSettings(user.uid, {
        dailySendLimit: parsedDailyLimit,
        minDelayBetweenSendsSec: parsedDelaySec,
        sendingWindowStartHour: parsedStartHour,
        sendingWindowEndHour: parsedEndHour,
        sendingTimezone: sendingTimezone.trim() || 'UTC',
        followup1Days: parsedF1,
        followup2Days: parsedF2,
        scoringWeights: weights,
      });

      await api.updateSchedulerConfig({
        daily_send_limit: parsedDailyLimit,
        min_delay_between_sends_sec: parsedDelaySec,
        sending_window_start_hour: parsedStartHour,
        sending_window_end_hour: parsedEndHour,
        sending_timezone: sendingTimezone.trim() || 'UTC',
      });
      await onSyncScheduler();

      setSaveMessage(
        'Outreach sending window, follow-up schedule, and qualification scoring weights saved and synced to the backend scheduler.'
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save outreach & scoring settings.');
    } finally {
      setSavingPhase3(false);
    }
  };

  const quotaPct =
    settings.dailyQuotaLimit > 0
      ? Math.min(100, Math.round((settings.quotaUsedToday / settings.dailyQuotaLimit) * 100))
      : 0;

  const weightsTotal = Object.values(weights).reduce((sum, v) => sum + Number(v || 0), 0);

  // ---- Setup Readiness Checklist (6 required checks with strict honest statuses) ----
  const firebaseAuthCheck: {
    status: SetupCheckStatus;
    detail: string;
    action: string | null;
  } = !user
    ? {
        status: 'Not configured',
        detail: 'Not signed in.',
        action: 'Sign in with your Google account to authenticate with Firebase and the backend API.',
      }
    : backendAuthStatus === 'failed'
      ? {
          status: 'Test failed',
          detail: backendAuthError ?? 'Backend Firebase ID token verification failed.',
          action:
            'Sign out and sign back in with a verified Google account so the backend Firebase Admin SDK can verify your ID token.',
        }
      : backendAuthStatus === 'verified' && user.emailVerified !== false
        ? {
            status: 'Connected and tested',
            detail: `Signed in as ${user.email} · Backend Firebase ID token verified.`,
            action: null,
          }
        : {
            status: 'Action required',
            detail: `Signed in as ${user.email ?? 'account'} · Verifying backend auth...`,
            action: 'Verify your Google email address and click Refresh Checks.',
          };

  const youtubeCheck: {
    status: SetupCheckStatus;
    detail: string;
    action: string | null;
  } = !ytStatus?.youtube_api_configured
    ? {
        status: 'Not configured',
        detail: 'YOUTUBE_API_KEY is not configured on the backend server.',
        action:
          'Enable YouTube Data API v3 in Google Cloud Console, create an API key, and set YOUTUBE_API_KEY in Secrets (or Step 2 below).',
      }
    : apiTestResult?.ok === true
      ? {
          status: 'Connected and tested',
          detail: apiTestResult.message,
          action: null,
        }
      : apiTestResult?.ok === false
        ? {
            status: 'Test failed',
            detail: apiTestResult.diagnostic_category
              ? `${YOUTUBE_DIAGNOSTIC_LABELS[apiTestResult.diagnostic_category]}: ${apiTestResult.message}`
              : apiTestResult.message,
            action:
              apiTestResult.corrective_action ??
              'Enable YouTube Data API v3 on the Google Cloud project owning YOUTUBE_API_KEY and remove HTTP Referrer restrictions.',
          }
        : {
            status: 'Action required',
            detail: `Key loaded from ${ytStatus.youtube_api_source.replace('_', ' ')} (${ytStatus.youtube_api_masked}) — live test not run yet.`,
            action: 'Click "Test YouTube" to run a 1-unit read-only verification request.',
          };

  const geminiKeyFormat = geminiStatus?.key_diagnostics?.key_format;
  const geminiCheck: {
    status: SetupCheckStatus;
    detail: string;
    action: string | null;
  } = !geminiStatus?.gemini_api_configured
    ? {
        status: 'Not configured',
        detail: 'GEMINI_API_KEY is not set in server runtime secrets.',
        action: 'Open Settings > Secrets and select a standard Gemini Developer API key (AIza...).',
      }
    : geminiTestResult?.ok === true
      ? {
          status: 'Connected and tested',
          detail: geminiTestResult.message,
          action: null,
        }
      : geminiTestResult?.ok === false
        ? {
            status: 'Test failed',
            detail: geminiTestResult.diagnostic_code
              ? `${GEMINI_DIAGNOSTIC_LABELS[geminiTestResult.diagnostic_code]}: ${geminiTestResult.message}`
              : geminiTestResult.message,
            action:
              geminiTestResult.corrective_action ??
              'Open Settings > Secrets and select a valid standard Gemini Developer API key (AIza...).',
          }
        : geminiKeyFormat === 'oauth_access_token'
          ? {
              status: 'Action required',
              detail:
                'Configured secret appears to be an OAuth access token instead of a Gemini Developer API key.',
              action:
                'Open Settings > Secrets and replace GEMINI_API_KEY with a valid Gemini API key, then click "Test Gemini".',
            }
          : {
              status: 'Action required',
              detail: `GEMINI_API_KEY configured on backend (model: ${geminiModel}) — live test not run yet.`,
              action: 'Click "Test Gemini" to run a minimal generation check.',
            };

  const zohoMissingSecrets = zohoStatus?.missing_required_secrets ?? [];
  const zohoCheck: {
    status: SetupCheckStatus;
    detail: string;
    action: string | null;
  } = !zohoStatus
    ? {
        status: 'Action required',
        detail: 'Loading Zoho OAuth configuration...',
        action: 'Click Refresh Checks to verify Zoho OAuth status.',
      }
    : !zohoStatus.credentials_configured
      ? {
          status: 'Not configured',
          detail:
            zohoMissingSecrets.length > 0
              ? `Missing required server secrets: ${zohoMissingSecrets.join(', ')}.`
              : 'ZOHO_CLIENT_ID and ZOHO_CLIENT_SECRET are not set.',
          action: `Add ${zohoMissingSecrets.join(', ') || 'ZOHO_CLIENT_ID, ZOHO_CLIENT_SECRET, ZOHO_TOKEN_ENCRYPTION_KEY'} in Settings > Secrets, apply changes, then click "Connect Zoho Mail".`,
        }
      : zohoStatus.encryption_key_configured === false
        ? {
            status: 'Action required',
            detail: 'OAuth client credentials found, but ZOHO_TOKEN_ENCRYPTION_KEY is missing or shorter than 16 characters.',
            action:
              'Add ZOHO_TOKEN_ENCRYPTION_KEY (at least 16 random characters) in Settings > Secrets, apply changes, then click "Connect Zoho Mail".',
          }
        : zohoActionResult?.ok === false || Boolean(zohoStatus.last_error)
          ? {
              status: 'Test failed',
              detail: zohoActionResult?.message || zohoStatus.last_error || 'Zoho Mail verification failed.',
              action:
                'Verify your registered Redirect URI matches the backend URI below, re-authorize via "Connect Zoho Mail", and run "Test Connection".',
            }
          : zohoStatus.connected && Boolean(zohoStatus.last_verified_at)
            ? {
                status: 'Connected and tested',
                detail: `Authorized mailbox: ${zohoStatus.account_email} (${zohoStatus.dc.toUpperCase()}) · Verified ${new Date(zohoStatus.last_verified_at!).toLocaleString()}.`,
                action: null,
              }
            : {
                status: 'Action required',
                detail: zohoStatus.connected
                  ? `Connected to ${zohoStatus.account_email}, awaiting live mailbox API verification.`
                  : 'Required Zoho secrets are ready, but interactive browser OAuth authorization has not been completed yet.',
                action: zohoStatus.connected
                  ? 'Click "Test Zoho" to verify live mailbox API access.'
                  : `Register ${zohoStatus.redirect_uri} in Zoho API Console and click "Connect Zoho Mail".`,
              };

  const firestoreCheck: {
    status: SetupCheckStatus;
    detail: string;
    action: string | null;
  } = !user || !firestoreDatabaseId
    ? {
        status: 'Not configured',
        detail: 'Sign in required to access your Cloud Firestore database.',
        action: 'Sign in with Google to connect to Cloud Firestore.',
      }
    : firebaseTestResult?.ok === false || connection?.online === false
      ? {
          status: 'Test failed',
          detail:
            firebaseTestResult?.message ??
            connection?.message ??
            'Cloud Firestore connectivity check failed.',
          action: 'Check your network connection and Firebase rules, then click "Verify Firestore".',
        }
      : firebaseTestResult?.ok === true || Boolean(settings.lastConnectivityCheckAt)
        ? {
            status: 'Connected and tested',
            detail:
              firebaseTestResult?.message ??
              `Cloud Firestore (${firestoreDatabaseId}) read/write verified ${new Date(settings.lastConnectivityCheckAt!).toLocaleString()}.`,
            action: null,
          }
        : {
            status: 'Action required',
            detail: `Cloud Firestore (${firestoreDatabaseId}) is online, awaiting explicit read/write verification.`,
            action: 'Click "Verify Firestore" to run a real server write and read-back test.',
          };

  const activeProviderId = providersSummary?.active_provider_id ?? null;
  const activeProviderTest = activeProviderId ? providerTestResults[activeProviderId] : undefined;
  const sendingReadinessCheck: {
    status: SetupCheckStatus;
    detail: string;
    action: string | null;
  } = !activeProviderId
    ? {
        status: 'Not configured',
        detail: 'No authorized email sending provider is connected. Emails remain strictly in draft/approval mode.',
        action:
          'Complete Zoho Mail OAuth 2.0 authorization (above) and run "Test Connection". Emails will never send without explicit human approval.',
      }
    : activeProviderTest?.ok === false || (activeProviderId === 'zoho_mail' && zohoCheck.status === 'Test failed')
      ? {
          status: 'Test failed',
          detail: activeProviderTest?.message ?? zohoCheck.detail,
          action: 'Fix the active provider connection error and re-run "Test Connection" before queueing emails.',
        }
      : providersSummary?.unsubscribe_secret_configured === false
        ? {
            status: 'Action required',
            detail: `Active provider: ${activeProviderId}, but UNSUBSCRIBE_SIGNING_SECRET is missing (falling back to reply-based opt-out text).`,
            action:
              'Add UNSUBSCRIBE_SIGNING_SECRET (at least 16 random characters) in Settings > Secrets for signed one-click unsubscribe links.',
          }
        : (activeProviderId === 'zoho_mail' && zohoCheck.status === 'Connected and tested') ||
            activeProviderTest?.ok === true
          ? {
              status: 'Connected and tested',
              detail: `Active provider "${activeProviderId}" verified · Human-approval gate & signed unsubscribe links active.`,
              action: null,
            }
          : {
              status: 'Action required',
              detail: `Active provider "${activeProviderId}" configured — live connection test required.`,
              action: 'Click "Test Connection" on the active email provider below before controlled testing.',
            };

  const setupChecklistItems: Array<{
    id: string;
    number: number;
    label: string;
    status: SetupCheckStatus;
    detail: string;
    action: string | null;
    buttonLabel?: string;
    buttonDisabled?: boolean;
    onButtonClick?: () => void;
  }> = [
    {
      id: 'firebase-auth',
      number: 1,
      label: 'Firebase authentication',
      ...firebaseAuthCheck,
      buttonLabel: 'Refresh',
      buttonDisabled: loadingYt,
      onButtonClick: () => void loadStatuses(),
    },
    {
      id: 'youtube-api',
      number: 2,
      label: 'YouTube API connection',
      ...youtubeCheck,
      buttonLabel: testingApi ? 'Testing...' : 'Test YouTube',
      buttonDisabled: testingApi || !ytStatus?.youtube_api_configured,
      onButtonClick: () => void handleTestYoutubeConnection(),
    },
    {
      id: 'gemini-api',
      number: 3,
      label: 'Gemini API connection',
      ...geminiCheck,
      buttonLabel: testingGemini ? 'Testing...' : 'Test Gemini',
      buttonDisabled: testingGemini || !geminiStatus?.gemini_api_configured,
      onButtonClick: () => void handleTestGeminiConnection(),
    },
    {
      id: 'zoho-oauth',
      number: 4,
      label: 'Zoho OAuth connection',
      ...zohoCheck,
      buttonLabel: zohoStatus?.connected
        ? testingZoho
          ? 'Testing...'
          : 'Test Zoho'
        : connectingZoho
          ? 'Waiting...'
          : 'Connect Zoho',
      buttonDisabled: zohoStatus?.connected
        ? testingZoho
        : connectingZoho ||
          !zohoStatus?.credentials_configured ||
          zohoStatus?.encryption_key_configured === false,
      onButtonClick: () =>
        zohoStatus?.connected ? void handleTestZohoConnection() : void handleConnectZoho(),
    },
    {
      id: 'firestore-persistence',
      number: 5,
      label: 'Firestore persistence',
      ...firestoreCheck,
      buttonLabel: verifyingFirebase ? 'Verifying...' : 'Verify Firestore',
      buttonDisabled: verifyingFirebase || !user,
      onButtonClick: () => void handleVerifyFirebase(),
    },
    {
      id: 'email-sending',
      number: 6,
      label: 'Email sending readiness',
      ...sendingReadinessCheck,
      buttonLabel: 'Refresh',
      buttonDisabled: false,
      onButtonClick: () => {
        void onRefreshProviders();
        void loadStatuses();
      },
    },
  ];

  const readyCount = setupChecklistItems.filter((i) => i.status === 'Connected and tested').length;

  const statusTextClass = (status: SetupCheckStatus): string => {
    switch (status) {
      case 'Connected and tested':
        return 'text-green-700';
      case 'Test failed':
        return 'text-red-700';
      case 'Action required':
        return 'text-amber-700';
      case 'Not configured':
      default:
        return 'text-neutral-600';
    }
  };

  return (
    <div className="max-w-4xl space-y-6">
      <div>
        <h2 className="text-lg font-semibold text-neutral-900">Settings</h2>
        <p className="mt-0.5 text-sm text-neutral-600">
          Setup readiness checklist, Firebase cloud backend, YouTube Data API v3, Gemini AI
          personalization, compliant email sending providers, sending windows, and qualification
          weights.
        </p>
      </div>

      {error && (
        <div className="border border-red-300 bg-white rounded-md p-4 text-sm text-red-700">
          {error}
        </div>
      )}

      {saveMessage && (
        <div className="border border-neutral-300 bg-white rounded-md p-4 text-sm text-neutral-800">
          {saveMessage}
        </div>
      )}

      {/* 0. Setup Readiness Checklist */}
      <section className="border border-neutral-200 rounded-md bg-white p-6 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="flex items-start gap-2.5">
            <ClipboardCheck className="w-4 h-4 text-neutral-800 mt-0.5 shrink-0" />
            <div>
              <h3 className="text-sm font-semibold text-neutral-900">
                Setup Readiness Checklist ({readyCount} / {setupChecklistItems.length} Connected and
                tested)
              </h3>
              <p className="mt-1 text-xs text-neutral-600">
                Each integration only shows <span className="font-mono">Connected and tested</span>{' '}
                after a real live verification succeeds. Live checks are strictly read-only and
                never send emails.
              </p>
            </div>
          </div>
          <button
            type="button"
            disabled={runningAllChecks || !user}
            onClick={() => void handleRunAllLiveChecks()}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium bg-neutral-900 text-white rounded-md hover:bg-neutral-800 disabled:opacity-50 whitespace-nowrap"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${runningAllChecks ? 'animate-spin' : ''}`} />
            {runningAllChecks ? 'Running Live Checks...' : 'Run All Live Checks'}
          </button>
        </div>

        <div className="divide-y divide-neutral-200 border border-neutral-200 rounded-md">
          {setupChecklistItems.map((item) => (
            <div key={item.id} className="p-4 text-xs space-y-1.5 bg-white">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-2">
                  {item.status === 'Connected and tested' ? (
                    <CheckCircle2 className="w-4 h-4 text-green-700 shrink-0" />
                  ) : item.status === 'Test failed' ? (
                    <XCircle className="w-4 h-4 text-red-700 shrink-0" />
                  ) : (
                    <AlertTriangle className="w-4 h-4 text-amber-700 shrink-0" />
                  )}
                  <span className="font-semibold text-neutral-900">
                    {item.number}. {item.label}
                  </span>
                </div>
                <div className="flex items-center gap-3">
                  <span className={`font-mono font-medium ${statusTextClass(item.status)}`}>
                    {item.status}
                  </span>
                  {item.buttonLabel && item.onButtonClick && (
                    <button
                      type="button"
                      disabled={item.buttonDisabled}
                      onClick={item.onButtonClick}
                      className="px-2.5 py-1 border border-neutral-300 bg-white text-neutral-900 rounded text-[11px] font-medium hover:bg-neutral-50 disabled:opacity-40 whitespace-nowrap"
                    >
                      {item.buttonLabel}
                    </button>
                  )}
                </div>
              </div>
              <p className="text-neutral-700 pl-6">{item.detail}</p>
              {item.action && (
                <p className="text-neutral-600 pl-6">
                  <span className="font-semibold text-neutral-900">Corrective action:</span>{' '}
                  {item.action}
                </p>
              )}
            </div>
          ))}
        </div>
      </section>

      {/* 1. Firebase Cloud Backend & Connectivity Test */}
      <section className="border border-neutral-200 rounded-md bg-white p-6 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="flex items-start gap-2.5">
            <Cloud className="w-4 h-4 text-neutral-800 mt-0.5 shrink-0" />
            <div>
              <h3 className="text-sm font-semibold text-neutral-900">
                Firebase Cloud Backend (Authentication &amp; Firestore)
              </h3>
              <p className="mt-1 text-xs text-neutral-600">
                Campaigns, discovery jobs, leads, email research, drafts, sending queues, replies,
                CRM activities, and permanent suppressions are persisted in Google Cloud Firestore.
              </p>
            </div>
          </div>
          <button
            type="button"
            disabled={verifyingFirebase || !user}
            onClick={() => void handleVerifyFirebase()}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium border border-neutral-300 bg-white text-neutral-900 rounded-md hover:bg-neutral-50 disabled:opacity-50 whitespace-nowrap"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${verifyingFirebase ? 'animate-spin' : ''}`} />
            {verifyingFirebase ? 'Testing Cloud R/W...' : 'Verify Cloud Read & Write'}
          </button>
        </div>

        <dl className="grid grid-cols-1 sm:grid-cols-2 gap-3 border-t border-neutral-100 pt-4 text-xs">
          <div>
            <dt className="text-neutral-500">Firebase Project ID</dt>
            <dd className="mt-0.5 font-mono text-neutral-900 break-all">{projectId}</dd>
          </div>
          <div>
            <dt className="text-neutral-500">Cloud Firestore Database</dt>
            <dd className="mt-0.5 font-mono text-neutral-900 break-all">{firestoreDatabaseId}</dd>
          </div>
          <div>
            <dt className="text-neutral-500">Authenticated Google Account</dt>
            <dd className="mt-0.5 font-mono text-neutral-900">{user?.email ?? 'Signed out'}</dd>
          </div>
          <div>
            <dt className="text-neutral-500">Startup Connectivity &amp; Last Verification</dt>
            <dd className="mt-0.5 font-mono text-neutral-900">
              {connection === null
                ? 'Checking...'
                : connection.online
                  ? 'Connected'
                  : 'Connection error'}
              {settings.lastConnectivityCheckAt
                ? ` · Last R/W ${new Date(settings.lastConnectivityCheckAt).toLocaleString()}`
                : ''}
            </dd>
          </div>
        </dl>

        {firebaseTestResult && (
          <div
            className={`border rounded-md p-3 text-xs flex items-start gap-2 ${
              firebaseTestResult.ok
                ? 'border-green-300 text-green-800 bg-white'
                : 'border-red-300 text-red-700 bg-white'
            }`}
          >
            {firebaseTestResult.ok ? (
              <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
            ) : (
              <XCircle className="w-4 h-4 shrink-0 mt-0.5" />
            )}
            <span>{firebaseTestResult.message}</span>
          </div>
        )}
      </section>

      {/* 2. Email Sending Providers & Policy Compliance */}
      <section className="border border-neutral-200 rounded-md bg-white p-6 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="flex items-start gap-2.5">
            <Mail className="w-4 h-4 text-neutral-800 mt-0.5 shrink-0" />
            <div>
              <h3 className="text-sm font-semibold text-neutral-900">
                Email Sending Providers &amp; Policy Compliance
              </h3>
              <p className="mt-1 text-xs text-neutral-600">
                Credentials stay strictly in server environment variables and are never exposed to
                the browser. Unapproved or restricted providers are blocked by policy.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => {
              void onRefreshProviders();
              void api
                .getZohoAuthStatus()
                .then(setZohoStatus)
                .catch(() => undefined);
            }}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium border border-neutral-300 bg-white text-neutral-900 rounded-md hover:bg-neutral-50"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            Refresh Status
          </button>
        </div>

        {/* Zoho Mail OAuth 2.0 Connection Panel */}
        <div className="border border-neutral-200 rounded-md p-4 bg-white space-y-3 text-xs">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <div className="font-semibold text-neutral-900">
                Zoho Mail OAuth 2.0 (Server-based App)
              </div>
              <p className="mt-0.5 text-neutral-600">
                Uses <span className="font-mono">ZOHO_CLIENT_ID</span> and{' '}
                <span className="font-mono">ZOHO_CLIENT_SECRET</span> from server Secrets via Zoho
                Mail REST API (never used as SMTP credentials).
              </p>
            </div>
            <span className="font-mono font-medium">
              {zohoStatus === null ? (
                <span className="text-neutral-500">Checking...</span>
              ) : zohoStatus.connected ? (
                <span className="text-green-700">
                  Connected ({zohoStatus.dc.toUpperCase()})
                </span>
              ) : zohoStatus.credentials_configured ? (
                <span className="text-neutral-800">Secrets configured · Not connected</span>
              ) : (
                <span className="text-red-700">Server secrets not set</span>
              )}
            </span>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 border-t border-neutral-100 pt-3">
            <div>
              <label htmlFor="zoho-dc-select" className="block text-[11px] font-medium text-neutral-600">
                Zoho Data Center (auto-detected on callback)
              </label>
              <select
                id="zoho-dc-select"
                value={selectedZohoDc}
                onChange={(e) => setSelectedZohoDc(e.target.value as ZohoDataCenter)}
                className="mt-1 w-full border border-neutral-300 rounded-md px-2.5 py-1.5 text-xs font-mono text-neutral-900 bg-white focus:outline-none focus:border-neutral-900"
              >
                {ZOHO_DC_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <div className="text-[11px] font-medium text-neutral-600">
                Exact Backend Redirect URI (register in Zoho API Console)
              </div>
              <div className="mt-1 flex items-center gap-1.5">
                <code className="flex-1 truncate border border-neutral-200 rounded px-2 py-1.5 font-mono text-[11px] text-neutral-800 bg-neutral-50">
                  {zohoStatus?.redirect_uri ?? 'Loading...'}
                </code>
                <button
                  type="button"
                  disabled={!zohoStatus?.redirect_uri}
                  onClick={() => void handleCopyRedirectUri()}
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 border border-neutral-300 rounded text-[11px] font-medium text-neutral-800 hover:bg-neutral-50 disabled:opacity-50 shrink-0"
                >
                  <Copy className="w-3 h-3" />
                  {copiedRedirectUri ? 'Copied' : 'Copy'}
                </button>
              </div>
            </div>
          </div>

          {zohoStatus?.connected && (
            <dl className="grid grid-cols-1 sm:grid-cols-3 gap-3 border-t border-neutral-100 pt-3">
              <div>
                <dt className="text-[11px] text-neutral-500">Authorized Mailbox</dt>
                <dd className="mt-0.5 font-mono text-neutral-900 break-all">
                  {zohoStatus.account_email}
                </dd>
              </div>
              <div>
                <dt className="text-[11px] text-neutral-500">Refresh Token &amp; Expiry</dt>
                <dd className="mt-0.5 font-mono text-neutral-900">
                  {zohoStatus.has_refresh_token ? 'Auto-refresh ready' : 'No refresh token'}
                  {zohoStatus.token_expires_at
                    ? ` · Exp ${new Date(zohoStatus.token_expires_at).toLocaleTimeString()}`
                    : ''}
                </dd>
              </div>
              <div>
                <dt className="text-[11px] text-neutral-500">Last Live Verification</dt>
                <dd className="mt-0.5 font-mono text-neutral-900">
                  {zohoStatus.last_verified_at
                    ? new Date(zohoStatus.last_verified_at).toLocaleString()
                    : 'Not verified yet'}
                </dd>
              </div>
            </dl>
          )}

          {zohoStatus?.last_error && !zohoActionResult && (
            <div className="border border-red-200 rounded p-2.5 text-red-700 bg-white">
              Last Zoho API error: {zohoStatus.last_error}
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2 pt-1">
            <button
              type="button"
              disabled={
                connectingZoho ||
                !zohoStatus?.credentials_configured ||
                zohoStatus?.encryption_key_configured === false
              }
              onClick={() => void handleConnectZoho('popup')}
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium bg-neutral-900 text-white rounded-md hover:bg-neutral-800 disabled:opacity-50"
            >
              <Link2 className="w-3.5 h-3.5" />
              {connectingZoho
                ? 'Waiting for Zoho...'
                : zohoStatus?.connected
                  ? 'Reconnect Zoho Mail'
                  : 'Connect Zoho Mail'}
            </button>

            <button
              type="button"
              disabled={
                connectingZoho ||
                !zohoStatus?.credentials_configured ||
                zohoStatus?.encryption_key_configured === false
              }
              onClick={() => void handleConnectZoho('same_tab')}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium border border-neutral-300 bg-white text-neutral-900 rounded-md hover:bg-neutral-50 disabled:opacity-50"
            >
              Same-Tab Connect (No Popup)
            </button>

            <button
              type="button"
              disabled={testingZoho || !zohoStatus?.connected}
              onClick={() => void handleTestZohoConnection()}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium border border-neutral-300 bg-white text-neutral-900 rounded-md hover:bg-neutral-50 disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${testingZoho ? 'animate-spin' : ''}`} />
              {testingZoho ? 'Testing...' : 'Test Connection'}
            </button>

            <button
              type="button"
              disabled={disconnectingZoho || !zohoStatus?.connected}
              onClick={() => void handleDisconnectZoho()}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium border border-neutral-300 bg-white text-neutral-700 rounded-md hover:bg-neutral-50 disabled:opacity-50"
            >
              <Unlink className="w-3.5 h-3.5" />
              {disconnectingZoho ? 'Disconnecting...' : 'Disconnect'}
            </button>
          </div>

          {/* Individual server secret verification (presence only — never exposes values) */}
          {zohoStatus?.secret_checks && (
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 border-t border-neutral-100 pt-3">
              {[
                { name: 'ZOHO_CLIENT_ID', ok: zohoStatus.secret_checks.ZOHO_CLIENT_ID, required: true },
                { name: 'ZOHO_CLIENT_SECRET', ok: zohoStatus.secret_checks.ZOHO_CLIENT_SECRET, required: true },
                {
                  name: 'ZOHO_TOKEN_ENCRYPTION_KEY',
                  ok: zohoStatus.secret_checks.ZOHO_TOKEN_ENCRYPTION_KEY,
                  required: true,
                },
                {
                  name: 'ZOHO_DC',
                  ok: zohoStatus.secret_checks.ZOHO_DC_EXPLICIT,
                  required: false,
                },
              ].map((item) => (
                <div
                  key={item.name}
                  className="border border-neutral-200 rounded px-2.5 py-2 bg-white space-y-0.5"
                >
                  <div className="font-mono text-[10px] text-neutral-700 truncate">{item.name}</div>
                  <div
                    className={`font-mono text-[11px] font-medium ${
                      item.ok
                        ? 'text-green-700'
                        : item.required
                          ? 'text-red-700'
                          : 'text-neutral-600'
                    }`}
                  >
                    {item.ok
                      ? 'Configured'
                      : item.required
                        ? 'Missing (required)'
                        : `Default (${zohoStatus.dc})`}
                  </div>
                </div>
              ))}
            </div>
          )}

          {zohoStatus?.missing_required_secrets && zohoStatus.missing_required_secrets.length > 0 && (
            <div className="border border-amber-300 rounded p-2.5 text-amber-900 bg-white text-[11px]">
              <span className="font-semibold">Missing Required Zoho Secrets:</span>{' '}
              <span className="font-mono">{zohoStatus.missing_required_secrets.join(', ')}</span>.
              Add these in your server Secrets panel (and apply changes) before clicking Connect
              Zoho Mail.
              {zohoStatus.missing_required_secrets.includes('ZOHO_TOKEN_ENCRYPTION_KEY')
                ? ' ZOHO_TOKEN_ENCRYPTION_KEY must be at least 16 random characters.'
                : ''}
            </div>
          )}

          {providersSummary && providersSummary.unsubscribe_secret_configured === false && (
            <div className="border border-amber-200 rounded p-2.5 text-amber-900 bg-white text-[11px]">
              <span className="font-semibold">Signed Unsubscribe Links:</span> Add{' '}
              <span className="font-mono">UNSUBSCRIBE_SIGNING_SECRET</span> (at least 16 random
              characters) in Secrets to enable one-click signed opt-out links in outreach emails
              (otherwise emails use reply-based opt-out text).
            </div>
          )}

          {pendingZohoAuthUrl && (
            <div className="border border-neutral-200 rounded p-2.5 bg-neutral-50 flex flex-wrap items-center justify-between gap-2 text-[11px]">
              <span className="text-neutral-700">
                If Zoho did not open in a popup or Accept failed inside a popup window:
              </span>
              <div className="flex items-center gap-2">
                <a
                  href={pendingZohoAuthUrl}
                  className="px-2.5 py-1 rounded bg-neutral-900 text-white font-medium hover:bg-neutral-800"
                >
                  Continue in Current Tab
                </a>
                <button
                  type="button"
                  onClick={() => {
                    setConnectingZoho(false);
                    setPendingZohoAuthUrl(null);
                  }}
                  className="px-2 py-1 rounded border border-neutral-300 bg-white text-neutral-700 hover:bg-neutral-100"
                >
                  Cancel
                </button>
              </div>
            </div>
          )}

          {zohoActionResult && (
            <div
              className={`border rounded p-2.5 flex items-start gap-2 ${
                zohoActionResult.ok
                  ? 'border-green-300 text-green-800 bg-white'
                  : 'border-red-300 text-red-700 bg-white'
              }`}
            >
              {zohoActionResult.ok ? (
                <CheckCircle2 className="w-3.5 h-3.5 shrink-0 mt-0.5" />
              ) : (
                <XCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
              )}
              <span>{zohoActionResult.message}</span>
            </div>
          )}
        </div>

        {providersSummary && (
          <div className="divide-y divide-neutral-200 border border-neutral-200 rounded-md">
            {providersSummary.providers.map((p) => {
              const testRes = providerTestResults[p.id];
              return (
                <div key={p.id} className="p-4 space-y-2 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <span className="font-semibold text-neutral-900">{p.name}</span>
                      {p.sender_address && (
                        <span className="ml-2 font-mono text-neutral-600">({p.sender_address})</span>
                      )}
                    </div>
                    <div className="flex items-center gap-3">
                      <span
                        className={`font-mono font-medium ${
                          p.configured && p.enabled
                            ? 'text-green-700'
                            : p.policy_status === 'blocked_by_policy'
                              ? 'text-red-700'
                              : 'text-neutral-600'
                        }`}
                      >
                        {p.policy_status.replace(/_/g, ' ')}
                      </span>
                      {p.configured && p.enabled && (
                        <button
                          type="button"
                          disabled={testingProviderId === p.id}
                          onClick={() => void handleTestProvider(p.id)}
                          className="px-2.5 py-1 border border-neutral-300 rounded text-[11px] font-medium text-neutral-900 hover:bg-neutral-50 disabled:opacity-50"
                        >
                          {testingProviderId === p.id ? 'Testing...' : 'Test Connection'}
                        </button>
                      )}
                    </div>
                  </div>
                  <p className="text-neutral-700">{p.policy_summary}</p>
                  <p className="text-neutral-500">
                    <span className="font-medium text-neutral-700">Policy / Limits:</span>{' '}
                    {p.restrictions.join(' · ')}
                  </p>
                  <p className="text-neutral-500">
                    <span className="font-medium text-neutral-700">Setup:</span>{' '}
                    {p.setup_instructions}
                  </p>
                  {testRes && (
                    <div
                      className={`border rounded p-2.5 flex items-start gap-2 ${
                        testRes.ok
                          ? 'border-green-300 text-green-800 bg-white'
                          : 'border-red-300 text-red-700 bg-white'
                      }`}
                    >
                      {testRes.ok ? (
                        <CheckCircle2 className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                      ) : (
                        <XCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                      )}
                      <span>{testRes.message}</span>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* 3. Gemini AI Personalization & Research Settings (Server-Side Key Only) */}
      <form
        onSubmit={(e) => void handleSavePhase2Settings(e)}
        className="border border-neutral-200 rounded-md bg-white p-6 space-y-5"
      >
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="flex items-start gap-2.5">
            <Sparkles className="w-4 h-4 text-neutral-800 mt-0.5 shrink-0" />
            <div>
              <h3 className="text-sm font-semibold text-neutral-900">
                Gemini AI Personalization &amp; Research Engine
              </h3>
              <p className="mt-1 text-xs text-neutral-600">
                Uses <span className="font-mono">GEMINI_API_KEY</span> from server runtime secrets
                only (never stored or entered in the browser). Calls logged:{' '}
                <span className="font-mono font-semibold text-neutral-900">
                  {(settings.geminiCallsUsed ?? 0).toLocaleString()}
                </span>
                .
              </p>
            </div>
          </div>
          <div className="flex items-center gap-3 text-xs">
            <span className="font-mono">
              {geminiStatus === null ? (
                <span className="text-neutral-500">Checking...</span>
              ) : geminiStatus.gemini_api_configured ? (
                <span className="text-green-700 font-medium">
                  Configured (server-side env)
                </span>
              ) : (
                <span className="text-red-700 font-medium">Server secret not set</span>
              )}
            </span>
            <button
              type="button"
              disabled={testingGemini}
              onClick={() => void handleTestGeminiConnection()}
              className="px-3 py-1.5 border border-neutral-300 bg-white text-neutral-900 rounded-md hover:bg-neutral-50 disabled:opacity-50"
            >
              {testingGemini ? 'Testing...' : 'Test Gemini Connection'}
            </button>
          </div>
        </div>

        {geminiStatus?.key_diagnostics &&
          geminiStatus.key_diagnostics.key_format === 'oauth_access_token' &&
          !geminiTestResult && (
            <div className="border border-amber-300 rounded-md p-3 text-xs text-amber-900 bg-white space-y-1">
              <div className="font-semibold">
                Diagnostic: Unsupported Gemini Credential Format Detected
              </div>
              <p>{geminiStatus.notice}</p>
            </div>
          )}

        {geminiTestResult && (
          <div
            className={`border rounded-md p-3 text-xs flex items-start gap-2 ${
              geminiTestResult.ok
                ? 'border-green-300 text-green-800 bg-white'
                : 'border-red-300 text-red-700 bg-white'
            }`}
          >
            {geminiTestResult.ok ? (
              <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
            ) : (
              <XCircle className="w-4 h-4 shrink-0 mt-0.5" />
            )}
            <div className="space-y-1">
              {!geminiTestResult.ok && geminiTestResult.diagnostic_code && (
                <div className="font-semibold">
                  Diagnostic: {GEMINI_DIAGNOSTIC_LABELS[geminiTestResult.diagnostic_code]}
                </div>
              )}
              <div>{geminiTestResult.message}</div>
              {!geminiTestResult.ok && geminiTestResult.corrective_action && (
                <div className="text-neutral-800">
                  <span className="font-semibold">Corrective action:</span>{' '}
                  {geminiTestResult.corrective_action}
                </div>
              )}
            </div>
          </div>
        )}

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div>
            <label htmlFor="gemini-model" className="block text-xs font-medium text-neutral-700">
              Gemini Model
            </label>
            <select
              id="gemini-model"
              value={geminiModel}
              onChange={(e) => setGeminiModel(e.target.value as SupportedGeminiModel)}
              className="mt-1 w-full border border-neutral-300 rounded-md px-3 py-2 text-xs font-mono text-neutral-900 bg-white focus:outline-none focus:border-neutral-900"
            >
              <option value="gemini-4-hydrogen">gemini-4-hydrogen (Highest Quality)</option>
              <option value="gemini-3.1-flash-lite">gemini-3.1-flash-lite (Fast &amp; Efficient)</option>
            </select>
          </div>

          <div>
            <label htmlFor="devzk-site" className="block text-xs font-medium text-neutral-700">
              Devzk Portfolio / Website URL (optional)
            </label>
            <input
              id="devzk-site"
              type="url"
              value={businessWebsite}
              onChange={(e) => setBusinessWebsite(e.target.value)}
              placeholder="https://devzk.com"
              className="mt-1 w-full border border-neutral-300 rounded-md px-3 py-2 text-xs text-neutral-900 focus:outline-none focus:border-neutral-900"
            />
          </div>

          <div>
            <label htmlFor="research-depth" className="block text-xs font-medium text-neutral-700">
              Default Public Email Research Depth
            </label>
            <select
              id="research-depth"
              value={defaultResearchDepth}
              onChange={(e) => setDefaultResearchDepth(e.target.value as ResearchDepth)}
              className="mt-1 w-full border border-neutral-300 rounded-md px-3 py-2 text-xs text-neutral-900 bg-white focus:outline-none focus:border-neutral-900"
            >
              {RESEARCH_DEPTHS.map((d) => (
                <option key={d} value={d}>
                  {d.charAt(0).toUpperCase() + d.slice(1)}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label htmlFor="default-tone" className="block text-xs font-medium text-neutral-700">
              Default Outreach Email Tone
            </label>
            <select
              id="default-tone"
              value={defaultEmailTone}
              onChange={(e) => setDefaultEmailTone(e.target.value as EmailTone)}
              className="mt-1 w-full border border-neutral-300 rounded-md px-3 py-2 text-xs text-neutral-900 bg-white focus:outline-none focus:border-neutral-900"
            >
              {EMAIL_TONES.map((t) => (
                <option key={t} value={t}>
                  {t.charAt(0).toUpperCase() + t.slice(1)}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label htmlFor="research-batch" className="block text-xs font-medium text-neutral-700">
              Bulk Research Batch Size (1–50)
            </label>
            <input
              id="research-batch"
              type="number"
              min={1}
              max={50}
              value={researchBatchSize}
              onChange={(e) => setResearchBatchSize(e.target.value)}
              className="mt-1 w-full border border-neutral-300 rounded-md px-3 py-2 text-xs font-mono text-neutral-900 focus:outline-none focus:border-neutral-900"
            />
          </div>

          <div>
            <label htmlFor="research-delay" className="block text-xs font-medium text-neutral-700">
              Delay Between Researched Leads (ms)
            </label>
            <input
              id="research-delay"
              type="number"
              min={0}
              max={30000}
              value={researchDelayMs}
              onChange={(e) => setResearchDelayMs(e.target.value)}
              className="mt-1 w-full border border-neutral-300 rounded-md px-3 py-2 text-xs font-mono text-neutral-900 focus:outline-none focus:border-neutral-900"
            />
          </div>
        </div>

        <div className="flex justify-end">
          <button
            type="submit"
            disabled={savingPhase2}
            className="px-4 py-2 text-xs font-medium bg-neutral-900 text-white rounded-md hover:bg-neutral-800 disabled:opacity-50"
          >
            {savingPhase2 ? 'Saving...' : 'Save Gemini & Research Settings'}
          </button>
        </div>
      </form>

      {/* 4. Outreach Sending Window, Follow-Ups & Qualification Weights */}
      <form
        onSubmit={(e) => void handleSavePhase3Settings(e)}
        className="border border-neutral-200 rounded-md bg-white p-6 space-y-5"
      >
        <div>
          <h3 className="text-sm font-semibold text-neutral-900">
            Outreach Sending Window, Follow-Ups &amp; Qualification Scoring Weights
          </h3>
          <p className="mt-0.5 text-xs text-neutral-600">
            Enforced by the durable backend sending scheduler and explainable 0–100 prospect scorer.
          </p>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
          <div>
            <label htmlFor="daily-send-limit" className="block text-xs font-medium text-neutral-700">
              Daily Send Limit (emails/day)
            </label>
            <input
              id="daily-send-limit"
              type="number"
              min={1}
              max={500}
              value={dailySendLimit}
              onChange={(e) => setDailySendLimit(e.target.value)}
              className="mt-1 w-full border border-neutral-300 rounded-md px-3 py-2 text-xs font-mono text-neutral-900 focus:outline-none focus:border-neutral-900"
            />
          </div>

          <div>
            <label htmlFor="min-send-delay" className="block text-xs font-medium text-neutral-700">
              Spacing Between Sends (sec)
            </label>
            <input
              id="min-send-delay"
              type="number"
              min={30}
              max={3600}
              value={minDelayBetweenSendsSec}
              onChange={(e) => setMinDelayBetweenSendsSec(e.target.value)}
              className="mt-1 w-full border border-neutral-300 rounded-md px-3 py-2 text-xs font-mono text-neutral-900 focus:outline-none focus:border-neutral-900"
            />
          </div>

          <div>
            <label htmlFor="send-tz" className="block text-xs font-medium text-neutral-700">
              Sending Timezone (IANA)
            </label>
            <input
              id="send-tz"
              type="text"
              value={sendingTimezone}
              onChange={(e) => setSendingTimezone(e.target.value)}
              placeholder="UTC or America/New_York"
              className="mt-1 w-full border border-neutral-300 rounded-md px-3 py-2 text-xs font-mono text-neutral-900 focus:outline-none focus:border-neutral-900"
            />
          </div>

          <div>
            <label htmlFor="win-start" className="block text-xs font-medium text-neutral-700">
              Window Start Hour (0–23)
            </label>
            <input
              id="win-start"
              type="number"
              min={0}
              max={23}
              value={sendingWindowStartHour}
              onChange={(e) => setSendingWindowStartHour(e.target.value)}
              className="mt-1 w-full border border-neutral-300 rounded-md px-3 py-2 text-xs font-mono text-neutral-900 focus:outline-none focus:border-neutral-900"
            />
          </div>

          <div>
            <label htmlFor="win-end" className="block text-xs font-medium text-neutral-700">
              Window End Hour (1–24)
            </label>
            <input
              id="win-end"
              type="number"
              min={1}
              max={24}
              value={sendingWindowEndHour}
              onChange={(e) => setSendingWindowEndHour(e.target.value)}
              className="mt-1 w-full border border-neutral-300 rounded-md px-3 py-2 text-xs font-mono text-neutral-900 focus:outline-none focus:border-neutral-900"
            />
          </div>

          <div className="grid grid-cols-2 gap-2">
            <div>
              <label htmlFor="f1-days" className="block text-xs font-medium text-neutral-700">
                FU 1 (days)
              </label>
              <input
                id="f1-days"
                type="number"
                min={1}
                max={30}
                value={followup1Days}
                onChange={(e) => setFollowup1Days(e.target.value)}
                className="mt-1 w-full border border-neutral-300 rounded-md px-2.5 py-2 text-xs font-mono text-neutral-900"
              />
            </div>
            <div>
              <label htmlFor="f2-days" className="block text-xs font-medium text-neutral-700">
                FU 2 (days)
              </label>
              <input
                id="f2-days"
                type="number"
                min={2}
                max={60}
                value={followup2Days}
                onChange={(e) => setFollowup2Days(e.target.value)}
                className="mt-1 w-full border border-neutral-300 rounded-md px-2.5 py-2 text-xs font-mono text-neutral-900"
              />
            </div>
          </div>
        </div>

        {/* 8 Configurable Qualification Scoring Weights */}
        <div className="border-t border-neutral-200 pt-4 space-y-3">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-neutral-900">
              Explainable Qualification Scoring Weights (Normalized to 100)
            </span>
            <span className="text-xs font-mono text-neutral-600">Sum: {weightsTotal} pts</span>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            {WEIGHT_LABELS.map(({ key, label }) => (
              <div key={key} className="flex items-center justify-between gap-3 text-xs">
                <label htmlFor={`w-${key}`} className="text-neutral-700">
                  {label}
                </label>
                <input
                  id={`w-${key}`}
                  type="number"
                  min={0}
                  max={100}
                  value={weights[key]}
                  onChange={(e) =>
                    setWeights((prev) => ({
                      ...prev,
                      [key]: Math.max(0, Math.min(100, Number.parseInt(e.target.value, 10) || 0)),
                    }))
                  }
                  className="w-20 border border-neutral-300 rounded px-2 py-1 text-right font-mono text-neutral-900"
                />
              </div>
            ))}
          </div>
        </div>

        <div className="flex justify-end">
          <button
            type="submit"
            disabled={savingPhase3}
            className="px-4 py-2 text-xs font-medium bg-neutral-900 text-white rounded-md hover:bg-neutral-800 disabled:opacity-50"
          >
            {savingPhase3 ? 'Saving & Syncing...' : 'Save Outreach & Scoring Settings'}
          </button>
        </div>
      </form>

      {/* 5. YouTube Data API v3 Setup Wizard (100% Preserved from Phase 1) */}
      <section className="border border-neutral-200 rounded-md bg-white p-6 space-y-5">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <h3 className="text-sm font-semibold text-neutral-900">
              YouTube Data API v3 Setup Wizard
            </h3>
            <p className="mt-1 text-xs text-neutral-600">
              YouTube Data API v3 is required to discover real creators and fetch subscriber counts.
              Your API key stays strictly on the backend server and is never stored in frontend code
              or browser storage.
            </p>
          </div>
          <div className="text-xs font-mono text-neutral-700">
            Status:{' '}
            {loadingYt || !ytStatus ? (
              <span className="text-neutral-500">Checking...</span>
            ) : ytStatus.youtube_api_configured ? (
              <span className="text-green-700 font-medium">
                Configured ({ytStatus.youtube_api_source.replace('_', ' ')} ·{' '}
                {ytStatus.youtube_api_masked})
              </span>
            ) : (
              <span className="text-red-700 font-medium">Not configured</span>
            )}
          </div>
        </div>

        <div className="border border-neutral-200 rounded-md p-4 space-y-2 text-xs">
          <div className="font-semibold text-neutral-900">
            Step 1. Enable YouTube Data API v3 &amp; Create an API Key
          </div>
          <p className="text-neutral-600 leading-relaxed">
            In Google Cloud Console for project{' '}
            <span className="font-mono text-neutral-900">{projectId}</span>, enable YouTube Data API
            v3 (free default quota: 10,000 units/day), create an API key with{' '}
            <span className="font-medium text-neutral-900">Application restrictions: None</span> (no
            IP or HTTP Referrer restriction), and restrict APIs to{' '}
            <span className="font-medium text-neutral-900">YouTube Data API v3</span>.
          </p>
          <div className="flex flex-wrap gap-3 pt-1">
            <a
              href={`https://console.cloud.google.com/apis/library/youtube.googleapis.com?project=${encodeURIComponent(projectId)}`}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 font-medium text-neutral-900 underline underline-offset-2 hover:text-neutral-700"
            >
              Enable YouTube Data API v3
              <ExternalLink className="w-3 h-3" />
            </a>
            <a
              href={`https://console.cloud.google.com/apis/credentials?project=${encodeURIComponent(projectId)}`}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 font-medium text-neutral-900 underline underline-offset-2 hover:text-neutral-700"
            >
              Open Google Cloud Credentials
              <ExternalLink className="w-3 h-3" />
            </a>
          </div>
        </div>

        <div className="border border-neutral-200 rounded-md p-4 space-y-3 text-xs">
          <div className="font-semibold text-neutral-900">
            Step 2. Apply API Key to the Backend Server
          </div>
          <form onSubmit={(e) => void handleSaveApiKey(e)} className="flex flex-wrap gap-2">
            <input
              type="password"
              autoComplete="off"
              value={apiKeyInput}
              onChange={(e) => setApiKeyInput(e.target.value)}
              placeholder="Paste YouTube Data API v3 key (held in server memory)"
              className="flex-1 min-w-[260px] border border-neutral-300 rounded-md px-3 py-2 text-xs font-mono text-neutral-900 focus:outline-none focus:border-neutral-900"
            />
            <button
              type="submit"
              disabled={savingKey || !apiKeyInput.trim()}
              className="px-4 py-2 text-xs font-medium bg-neutral-900 text-white rounded-md hover:bg-neutral-800 disabled:opacity-50 whitespace-nowrap"
            >
              {savingKey ? 'Applying...' : 'Apply Key'}
            </button>
            {ytStatus?.youtube_api_source === 'session_memory' && (
              <button
                type="button"
                disabled={savingKey}
                onClick={() => void handleClearSessionKey()}
                className="px-3 py-2 text-xs font-medium border border-neutral-300 bg-white text-neutral-700 rounded-md hover:bg-neutral-50 whitespace-nowrap"
              >
                Clear Session Key
              </button>
            )}
          </form>
          <p className="text-neutral-500">
            To keep your key configured automatically across server restarts, add{' '}
            <span className="font-mono text-neutral-800">YOUTUBE_API_KEY</span> in your runtime
            Secrets panel.
          </p>
        </div>

        <div className="border border-neutral-200 rounded-md p-4 space-y-3 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <div className="font-semibold text-neutral-900">
                Step 3. Test Live YouTube API Connection
              </div>
              <p className="mt-0.5 text-neutral-600">
                Sends a lightweight 1-unit verification request to confirm your key and quota are
                active.
              </p>
            </div>
            <button
              type="button"
              disabled={testingApi}
              onClick={() => void handleTestYoutubeConnection()}
              className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium border border-neutral-300 bg-white text-neutral-900 rounded-md hover:bg-neutral-50 disabled:opacity-50 whitespace-nowrap"
            >
              <ShieldCheck className="w-3.5 h-3.5" />
              {testingApi ? 'Testing Connection...' : 'Test YouTube Connection'}
            </button>
          </div>

          {apiTestResult && (
            <div
              className={`border rounded-md p-3 text-xs flex items-start gap-2 ${
                apiTestResult.ok
                  ? 'border-green-300 text-green-800 bg-white'
                  : 'border-red-300 text-red-700 bg-white'
              }`}
            >
              {apiTestResult.ok ? (
                <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
              ) : (
                <XCircle className="w-4 h-4 shrink-0 mt-0.5" />
              )}
              <div className="space-y-1">
                {!apiTestResult.ok && apiTestResult.diagnostic_category && (
                  <div className="font-semibold">
                    Diagnostic: {YOUTUBE_DIAGNOSTIC_LABELS[apiTestResult.diagnostic_category]}
                    {apiTestResult.diagnostic_code ? ` (${apiTestResult.diagnostic_code})` : ''}
                  </div>
                )}
                <div>{apiTestResult.message}</div>
                {!apiTestResult.ok && apiTestResult.google_error && (
                  <div className="font-mono text-[11px] text-neutral-700 bg-neutral-50 border border-neutral-200 rounded px-2.5 py-1.5 space-y-0.5">
                    <div>
                      Google Error: HTTP {apiTestResult.google_error.http_status}
                      {apiTestResult.google_error.google_status
                        ? ` · ${apiTestResult.google_error.google_status}`
                        : ''}{' '}
                      · reason={apiTestResult.google_error.reason}
                      {apiTestResult.google_error.error_info_reason
                        ? ` · ErrorInfo=${apiTestResult.google_error.error_info_reason}`
                        : ''}
                    </div>
                    {(apiTestResult.google_error.service ||
                      apiTestResult.google_error.consumer_project) && (
                      <div>
                        {apiTestResult.google_error.service
                          ? `service=${apiTestResult.google_error.service}`
                          : ''}
                        {apiTestResult.google_error.service &&
                        apiTestResult.google_error.consumer_project
                          ? ' · '
                          : ''}
                        {apiTestResult.google_error.consumer_project
                          ? `consumer=${apiTestResult.google_error.consumer_project}`
                          : ''}
                      </div>
                    )}
                  </div>
                )}
                {!apiTestResult.ok && apiTestResult.corrective_action && (
                  <div className="text-neutral-800">
                    <span className="font-semibold">Corrective action:</span>{' '}
                    {apiTestResult.corrective_action}
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      </section>

      {/* 6. Daily YouTube API Quota Monitor */}
      <section className="border border-neutral-200 rounded-md bg-white p-6 space-y-3">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h3 className="text-sm font-semibold text-neutral-900">Daily YouTube API Quota</h3>
          <span className="text-xs font-mono tabular-nums text-neutral-900">
            {settings.quotaUsedToday.toLocaleString()} /{' '}
            {settings.dailyQuotaLimit.toLocaleString()} units ({quotaPct}%)
          </span>
        </div>
        <div className="h-2 w-full bg-neutral-100 rounded-sm overflow-hidden">
          <div
            className={`h-full ${
              quotaPct >= 90 ? 'bg-red-600' : quotaPct >= 70 ? 'bg-amber-600' : 'bg-neutral-900'
            }`}
            style={{ width: `${quotaPct}%` }}
          />
        </div>
        <p className="text-xs text-neutral-500">
          Official YouTube Data API v3 costs: <span className="font-mono">search.list</span> = 100
          units · <span className="font-mono">channels.list</span> = 1 unit (up to 50 channels) ·{' '}
          <span className="font-mono">playlistItems.list</span> = 1 unit ·{' '}
          <span className="font-mono">videos.list</span> = 1 unit. Quota resets daily (UTC).
        </p>
      </section>

      {/* 7. Discovery Engine Preferences (100% Preserved from Phase 1) */}
      <form
        onSubmit={(e) => void handleSavePreferences(e)}
        className="border border-neutral-200 rounded-md bg-white p-6 space-y-5"
      >
        <div>
          <h3 className="text-sm font-semibold text-neutral-900">Discovery Engine Preferences</h3>
          <p className="mt-0.5 text-xs text-neutral-600">
            Synced to your Cloud Firestore account.
          </p>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-5">
          <div>
            <label htmlFor="quota-limit" className="block text-xs font-medium text-neutral-700">
              Daily Quota Guard Limit (units)
            </label>
            <input
              id="quota-limit"
              type="number"
              min={100}
              max={1000000}
              value={dailyQuotaLimit}
              onChange={(e) => setDailyQuotaLimit(e.target.value)}
              className="mt-1.5 w-full border border-neutral-300 rounded-md px-3 py-2 text-sm font-mono tabular-nums text-neutral-900 focus:outline-none focus:border-neutral-900"
            />
          </div>

          <div>
            <label htmlFor="qual-threshold" className="block text-xs font-medium text-neutral-700">
              Qualified Lead Score Threshold (0–100)
            </label>
            <input
              id="qual-threshold"
              type="number"
              min={0}
              max={100}
              value={qualifiedThreshold}
              onChange={(e) => setQualifiedThreshold(e.target.value)}
              className="mt-1.5 w-full border border-neutral-300 rounded-md px-3 py-2 text-sm font-mono tabular-nums text-neutral-900 focus:outline-none focus:border-neutral-900"
            />
          </div>

          <div>
            <label htmlFor="max-pages" className="block text-xs font-medium text-neutral-700">
              Max Search Pages per Query (50 results/page)
            </label>
            <input
              id="max-pages"
              type="number"
              min={1}
              max={10}
              value={maxPagesPerQuery}
              onChange={(e) => setMaxPagesPerQuery(e.target.value)}
              className="mt-1.5 w-full border border-neutral-300 rounded-md px-3 py-2 text-sm font-mono tabular-nums text-neutral-900 focus:outline-none focus:border-neutral-900"
            />
          </div>

          <div>
            <label htmlFor="max-queries" className="block text-xs font-medium text-neutral-700">
              Max Expanded Queries per Campaign
            </label>
            <input
              id="max-queries"
              type="number"
              min={1}
              max={40}
              value={maxQueriesPerCampaign}
              onChange={(e) => setMaxQueriesPerCampaign(e.target.value)}
              className="mt-1.5 w-full border border-neutral-300 rounded-md px-3 py-2 text-sm font-mono tabular-nums text-neutral-900 focus:outline-none focus:border-neutral-900"
            />
          </div>

          <div className="sm:col-span-2 pt-1">
            <label className="inline-flex items-center gap-2 text-xs text-neutral-800 cursor-pointer">
              <input
                type="checkbox"
                checked={browserResearchEnabled}
                onChange={(e) => setBrowserResearchEnabled(e.target.checked)}
                className="rounded border-neutral-300"
              />
              Enable Method B compliant public-page research (extracts public website links when
              permitted)
            </label>
          </div>
        </div>

        <div className="pt-2 flex justify-end">
          <button
            type="submit"
            disabled={savingPrefs}
            className="px-4 py-2 text-xs font-medium bg-neutral-900 text-white rounded-md hover:bg-neutral-800 disabled:opacity-50"
          >
            {savingPrefs ? 'Saving...' : 'Save Discovery Preferences'}
          </button>
        </div>
      </form>

      {/* 8. Multi-Method Discovery Providers */}
      {ytStatus && (
        <section className="border border-neutral-200 rounded-md bg-white p-6 space-y-4">
          <h3 className="text-sm font-semibold text-neutral-900">
            Multi-Method Discovery Providers
          </h3>
          <div className="divide-y divide-neutral-200 border border-neutral-200 rounded-md">
            {ytStatus.providers.map((p) => (
              <div key={p.id} className="p-4 space-y-1.5 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-semibold text-neutral-900">{p.name}</span>
                  <span
                    className={`font-mono ${
                      p.status === 'configured' || p.status === 'available'
                        ? 'text-green-700'
                        : 'text-neutral-500'
                    }`}
                  >
                    {p.status.replace(/_/g, ' ')}
                  </span>
                </div>
                <p className="text-neutral-700">{p.summary}</p>
                <p className="text-neutral-500">{p.setup_instructions}</p>
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
