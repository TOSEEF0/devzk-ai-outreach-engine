import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const rulesPath = path.resolve(process.cwd(), 'firestore.rules');
const blueprintPath = path.resolve(process.cwd(), 'firebase-blueprint.json');
const configPath = path.resolve(process.cwd(), 'firebase-applet-config.json');

const rules = fs.readFileSync(rulesPath, 'utf8');
const blueprint = JSON.parse(fs.readFileSync(blueprintPath, 'utf8')) as {
  entities: Record<string, unknown>;
  firestore: Record<string, { schema: string; description: string }>;
};

describe('Firestore Security Rules & Blueprint Invariants (Phase 0 TDD)', () => {
  it('enforces a global default-deny safety net with zero blanket allow true rules', () => {
    expect(rules).toMatch(/match \/\{document=\*\*\}\s*\{\s*allow read, write: if false;/);
    expect(rules).not.toMatch(/allow\s+(read|write|get|list|create|update|delete)\s*:\s*if\s+true\s*;/);
  });

  it('requires authenticated email-verified ownership and denies PII listing on /users and /user_settings', () => {
    expect(rules).toContain('request.auth != null');
    expect(rules).toContain('request.auth.token.email_verified == true');
    expect(rules).toMatch(/match \/users\/\{userId\}[\s\S]*?allow list:\s*if false;/);
    expect(rules).toMatch(/match \/user_settings\/\{userId\}[\s\S]*?allow list:\s*if false;/);
  });

  it('enforces ownerId isolation on every collection list and get rule', () => {
    const ownerCollections = ['campaigns', 'discovery_jobs', 'channels', 'search_history'];
    for (const col of ownerCollections) {
      const pattern = new RegExp(
        `match \\/${col}\\/\\{[^}]+\\}[\\s\\S]*?allow get:[^;]*existing\\(\\)\\.ownerId == request\\.auth\\.uid;[\\s\\S]*?allow list:[^;]*existing\\(\\)\\.ownerId == request\\.auth\\.uid;`
      );
      expect(rules).toMatch(pattern);
    }
  });

  it('enforces strict schema keys (hasAll + hasOnly), server timestamps, and bounded strings/lists', () => {
    const validators = [
      'isValidUserProfile',
      'isValidUserSettings',
      'isValidCampaign',
      'isValidDiscoveryJob',
      'isValidChannelLead',
      'isValidSearchHistory',
    ];
    for (const fn of validators) {
      expect(rules).toContain(`function ${fn}(data)`);
    }
    expect(rules).toContain('incoming().createdAt == request.time');
    expect(rules).toContain('incoming().updatedAt == request.time');
    expect(rules).toContain("id.matches('^[a-zA-Z0-9_\\\\-]+$')");
    expect(rules).toContain('isBoundedStringList(data.hashtags, 30)');
  });

  it('enforces Master Source of Truth relational gates, terminal job lock, canonical channel ID, and append-only audit log', () => {
    // Master gate for discovery_jobs -> parent campaign
    expect(rules).toContain(
      'get(/databases/$(database)/documents/campaigns/$(incoming().campaignId)).data.ownerId == request.auth.uid'
    );
    // Terminal state lock on completed discovery jobs
    expect(rules).toContain("existing().status != 'completed'");
    // Canonical channel doc ID duplicate protection
    expect(rules).toContain("channelDocId == request.auth.uid + '_' + incoming().youtube_channel_id");
    // Immutable discovered_at and youtube_channel_id on channel updates
    expect(rules).toContain('incoming().youtube_channel_id == existing().youtube_channel_id');
    expect(rules).toContain('incoming().discovered_at == existing().discovered_at');
    // Append-only search_history
    expect(rules).toMatch(
      /match \/search_history\/\{historyId\}[\s\S]*?allow update:\s*if false;\s*allow delete:\s*if false;/
    );
  });

  it('keeps firebase-blueprint.json and firebase-applet-config.json aligned with all 6 collections', () => {
    expect(fs.existsSync(configPath)).toBe(true);
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8')) as {
      projectId?: string;
      firestoreDatabaseId?: string;
      apiKey?: string;
    };
    expect(config.projectId).toBeTruthy();
    expect(config.firestoreDatabaseId).toBeTruthy();
    expect(config.apiKey).toBeTruthy();

    const paths = Object.keys(blueprint.firestore);
    expect(paths).toContain('/users/{userId}');
    expect(paths).toContain('/user_settings/{userId}');
    expect(paths).toContain('/campaigns/{campaignId}');
    expect(paths).toContain('/discovery_jobs/{jobId}');
    expect(paths).toContain('/channels/{channelDocId}');
    expect(paths).toContain('/search_history/{historyId}');
    // Phase 2 & Phase 3 collections
    expect(paths).toContain('/email_research/{researchId}');
    expect(paths).toContain('/discovered_emails/{emailDocId}');
    expect(paths).toContain('/email_validation/{validationId}');
    expect(paths).toContain('/personalized_drafts/{draftId}');
    expect(paths).toContain('/research_jobs/{jobId}');
    expect(paths).toContain('/sending_queue/{queueId}');
    expect(paths).toContain('/followup_schedules/{followupId}');
    expect(paths).toContain('/replies/{replyId}');
    expect(paths).toContain('/suppression_list/{suppressionId}');
    expect(paths).toContain('/crm_activities/{activityId}');
    expect(paths).toHaveLength(16);
  });

  it('enforces Phase 2 & 3 ownerId isolation, permanent non-deletable suppression_list, append-only crm_activities, and sent-item immutability', () => {
    const phase23Collections = [
      'email_research',
      'discovered_emails',
      'email_validation',
      'personalized_drafts',
      'research_jobs',
      'sending_queue',
      'followup_schedules',
      'replies',
      'suppression_list',
      'crm_activities',
    ];
    for (const col of phase23Collections) {
      const pattern = new RegExp(
        `match \\/${col}\\/\\{[^}]+\\}[\\s\\S]*?allow get:[^;]*existing\\(\\)\\.ownerId == request\\.auth\\.uid;[\\s\\S]*?allow list:[^;]*existing\\(\\)\\.ownerId == request\\.auth\\.uid;`
      );
      expect(rules).toMatch(pattern);
    }

    // Permanent non-deletable global suppression ledger
    expect(rules).toMatch(
      /match \/suppression_list\/\{suppressionId\}[\s\S]*?allow update:\s*if false;\s*allow delete:\s*if false;/
    );
    // Append-only CRM activity audit log
    expect(rules).toMatch(
      /match \/crm_activities\/\{activityId\}[\s\S]*?allow update:\s*if false;\s*allow delete:\s*if false;/
    );
    // Sending queue sent-item immutability lock (only status transition to replied/bounced/unsubscribed allowed)
    expect(rules).toMatch(
      /match \/sending_queue\/\{queueId\}[\s\S]*?existing\(\)\.status == 'sent'/
    );
    // Email validation requires existing parent discovered_emails document owned by user
    expect(rules).toContain(
      'get(/databases/$(database)/documents/discovered_emails/$(incoming().emailDocId)).data.ownerId == request.auth.uid'
    );
  });

  it('supports pipelineCounters, rejectionReasons, and immutable campaignConfig on discovery_jobs', () => {
    expect(rules).toMatch(
      /function isOptionalMap\(data,\s*key\)\s*\{\s*return\s*!\(key in data\)\s*\|\|\s*data\[key\]\s*==\s*null\s*\|\|\s*data\[key\]\s*is\s*map;\s*\}/
    );

    const validatorMatch = rules.match(/function isValidDiscoveryJob\(data\)[\s\S]*?\n    \}/);
    expect(validatorMatch).toBeTruthy();
    const validatorBody = validatorMatch![0];

    const hasAllMatch = validatorBody.match(/data\.keys\(\)\.hasAll\(\[([\s\S]*?)\]\)/);
    const hasOnlyMatch = validatorBody.match(/data\.keys\(\)\.hasOnly\(\[([\s\S]*?)\]\)/);
    expect(hasAllMatch).toBeTruthy();
    expect(hasOnlyMatch).toBeTruthy();

    const extractQuotedKeys = (raw: string) =>
      Array.from(raw.matchAll(/'([a-zA-Z0-9_]+)'/g), (m) => m[1]);

    const requiredKeys = extractQuotedKeys(hasAllMatch![1]);
    const allowedKeys = extractQuotedKeys(hasOnlyMatch![1]);

    // Exact 24 keys produced by createCampaignAndJob() for discovery_jobs/{jobId}
    const createJobPayloadKeys = [
      'ownerId',
      'campaignId',
      'campaignName',
      'currentQuery',
      'queryQueue',
      'totalPlannedQueries',
      'currentQueryIndex',
      'nextPageToken',
      'currentPageNumber',
      'completedQueries',
      'pagesProcessed',
      'channelsDiscovered',
      'duplicatesSkipped',
      'filteredOutCount',
      'quotaUsed',
      'status',
      'errorMessage',
      'pipelineCounters',
      'rejectionReasons',
      'campaignConfig',
      'startedAt',
      'completedAt',
      'createdAt',
      'updatedAt',
    ];
    for (const k of requiredKeys) {
      expect(createJobPayloadKeys).toContain(k);
    }
    expect(new Set(createJobPayloadKeys)).toEqual(new Set(allowedKeys));
    expect(validatorBody).toContain("isOptionalMap(data, 'pipelineCounters')");
    expect(validatorBody).toContain("isOptionalMap(data, 'rejectionReasons')");
    expect(validatorBody).toContain("isOptionalMap(data, 'campaignConfig')");

    const jobMatch = rules.match(/match \/discovery_jobs\/\{jobId\}[\s\S]*?\n    \}/);
    expect(jobMatch).toBeTruthy();
    const jobBody = jobMatch![0];

    expect(jobBody).toMatch(/allow get:\s*if isVerifiedUser\(\)[\s\S]*?existing\(\)\.ownerId == request\.auth\.uid;/);
    expect(jobBody).toMatch(/allow list:\s*if isVerifiedUser\(\)[\s\S]*?existing\(\)\.ownerId == request\.auth\.uid;/);
    expect(jobBody).toMatch(/allow create:\s*if isVerifiedUser\(\)[\s\S]*?isValidDiscoveryJob\(incoming\(\)\)[\s\S]*?get\(\/databases\/\$\(database\)\/documents\/campaigns\/\$\(incoming\(\)\.campaignId\)\)\.data\.ownerId == request\.auth\.uid;/);
    expect(jobBody).toContain('allow delete: if false;');

    const updateSection = jobBody.split('allow update:')[1] ?? '';
    expect(updateSection).toContain('isVerifiedUser()');
    expect(updateSection).toContain("existing().status != 'completed'");
    expect(updateSection).toContain('existing().ownerId == request.auth.uid');
    expect(updateSection).toContain('incoming().ownerId == existing().ownerId');
    expect(updateSection).toContain('incoming().campaignId == existing().campaignId');
    expect(updateSection).toContain('incoming().createdAt == existing().createdAt');
    expect(updateSection).toContain('incoming().updatedAt == request.time');
    expect(updateSection).not.toContain("'campaignConfig'");

    const progressUpdateKeys = [
      'currentQuery',
      'currentQueryIndex',
      'nextPageToken',
      'currentPageNumber',
      'completedQueries',
      'pagesProcessed',
      'channelsDiscovered',
      'duplicatesSkipped',
      'filteredOutCount',
      'quotaUsed',
      'pipelineCounters',
      'rejectionReasons',
      'status',
      'errorMessage',
      'startedAt',
      'completedAt',
      'updatedAt',
    ];
    const affectedMatches = Array.from(
      updateSection.matchAll(/affectedKeys\(\)\.hasOnly\(\[([\s\S]*?)\]\)/g),
      (m) => extractQuotedKeys(m[1])
    );
    expect(affectedMatches).toHaveLength(2);
    expect(new Set(affectedMatches[0])).toEqual(new Set(progressUpdateKeys));
    expect(new Set(affectedMatches[1])).toEqual(
      new Set(['status', 'errorMessage', 'startedAt', 'completedAt', 'updatedAt'])
    );
  });

  it('allows uncreated canonical get only for verified owner UID prefix across the 6 canonical collections and blocks cross-user UIDs', () => {
    expect(rules).toMatch(
      /function isUncreatedCanonicalDoc\(docId,\s*suffixPattern\)\s*\{[\s\S]*?isVerifiedUser\(\)[\s\S]*?isValidId\(docId\)[\s\S]*?isValidId\(request\.auth\.uid\)[\s\S]*?resource == null[\s\S]*?docId\.matches\('\^' \+ request\.auth\.uid \+ '_' \+ suffixPattern \+ '\$'\)/
    );

    const canonicalSpecs: Array<{ col: string; suffix: string; sampleValid: string }> = [
      { col: 'channels', suffix: '[a-zA-Z0-9_\\\\-]{5,64}', sampleValid: 'UCOOJjezhA6fI-3RhohZ6w9A' },
      { col: 'email_research', suffix: '[a-zA-Z0-9_\\\\-]{5,64}', sampleValid: 'UCOOJjezhA6fI-3RhohZ6w9A' },
      {
        col: 'discovered_emails',
        suffix: '[a-zA-Z0-9_\\\\-]{5,64}_[a-z0-9_]{1,60}',
        sampleValid: 'UCOOJjezhA6fI-3RhohZ6w9A_hello_example_com',
      },
      {
        col: 'email_validation',
        suffix: '[a-zA-Z0-9_\\\\-]{5,64}_[a-z0-9_]{1,60}',
        sampleValid: 'UCOOJjezhA6fI-3RhohZ6w9A_hello_example_com',
      },
      { col: 'personalized_drafts', suffix: '[a-zA-Z0-9_\\\\-]{5,64}', sampleValid: 'UCOOJjezhA6fI-3RhohZ6w9A' },
      { col: 'suppression_list', suffix: '[a-zA-Z0-9_\\\\-]{4,64}', sampleValid: '9f86d081884c7d659a2feaa0' },
    ];

    for (const spec of canonicalSpecs) {
      const matchBlock = rules.match(new RegExp(`match \\/${spec.col}\\/\\{[^}]+\\}[\\s\\S]*?\n    \\}`));
      expect(matchBlock).toBeTruthy();
      const body = matchBlock![0];
      expect(body).toContain(`isUncreatedCanonicalDoc(`);
      expect(body).toContain(spec.suffix);
      expect(body).toContain('resource != null');
      expect(body).toContain('existing().ownerId == request.auth.uid');
      // List stays strictly restricted to existing().ownerId == request.auth.uid
      expect(body).toMatch(/allow list:\s*if isVerifiedUser\(\)\s*&& existing\(\)\.ownerId == request\.auth\.uid;/);

      // Simulate cross-user & prefix regex enforcement
      const jsPattern = new RegExp(`^userA_${spec.suffix.replace('\\\\-', '\\-')}$`);
      expect(jsPattern.test(`userA_${spec.sampleValid}`)).toBe(true);
      expect(jsPattern.test(`userB_${spec.sampleValid}`)).toBe(false);
      expect(jsPattern.test('userA_bad')).toBe(false);
      expect(jsPattern.test('arbitrary_id')).toBe(false);
    }

    // Create rules still block cross-user canonical IDs / ownerId spoofing
    expect(rules).toContain("channelDocId == request.auth.uid + '_' + incoming().youtube_channel_id");
    expect(rules).toContain("suppressionId == request.auth.uid + '_' + incoming().email_hash");
  });
});

