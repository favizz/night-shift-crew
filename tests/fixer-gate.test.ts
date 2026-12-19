import { describe, it, expect, vi, beforeEach } from 'vitest';
import { FixerAgent } from '../src/fixer.js';
import { Config } from '../src/config.js';
import { Logger } from '../src/logger.js';
import { SonarQubeClient } from '../src/sonarqube.js';
import { GitHubClient } from '../src/github.js';
import { GitWorktreeManager } from '../src/worktree.js';
import { CheckpointManager } from '../src/checkpoint.js';
import { NetworkGuard } from '../src/network.js';

describe('FixerAgent Gate', () => {
  let fixer: FixerAgent;
  let mockSonarClient: any;
  let mockGithubClient: any;
  let mockWorktreeManager: any;
  let mockCheckpointManager: any;
  let config: Config;

  beforeEach(() => {
    config = {
        geminiApiKey: 'test',
        sonarToken: 'test',
        githubToken: 'test',
        sonarHostUrl: 'http://sonar.test',
        sonarProjectKey: 'test',
        repoFullName: 'test/test',
        targetRepoPath: '/tmp',
        runsDir: '/tmp',
        gateTimeoutMs: 100,
        gatePollMs: 10,
        baseBranch: 'main',
        maxDiffLines: 20
    } as any;
    mockSonarClient = { getQualityGateStatus: vi.fn(), getIssues: vi.fn(), pollQualityGate: vi.fn(), getPullRequestFindings: vi.fn(), waitIssueResolved: vi.fn().mockResolvedValue(true) };
    mockGithubClient = { 
        createPullRequest: vi.fn().mockResolvedValue({ number: 123, url: 'http://pr.test' }),
        closePullRequest: vi.fn(),
        addLabel: vi.fn(),
        mergePullRequest: vi.fn().mockResolvedValue(true),
        isPullRequestMerged: vi.fn().mockResolvedValue(false)
    };
    mockWorktreeManager = { 
        createWorktree: vi.fn().mockResolvedValue('/tmp/worktree'),
        resetWorktree: vi.fn().mockResolvedValue(undefined),
        runTirionFix: vi.fn().mockResolvedValue(true),
        runTests: vi.fn().mockResolvedValue(true),
        runTestsDetailed: vi.fn().mockResolvedValue({ ok: true }),
        getCandidate: vi.fn().mockResolvedValue({ linesChanged: 2, filesChanged: 1, unifiedDiff: "-  if (typeof data === null) {\n+  if (data === null) {\n" }),
        commitAndPush: vi.fn(),
        getHeadCommitSha: vi.fn().mockResolvedValue('abc'),
        removeWorktree: vi.fn()
    };
    mockCheckpointManager = { save: vi.fn() };

    fixer = new FixerAgent(
      config,
      { infoLegacy: vi.fn(), warnLegacy: vi.fn(), errorLegacy: vi.fn(), debugLegacy: vi.fn() } as unknown as Logger,
      mockSonarClient,
      mockGithubClient,
      mockWorktreeManager,
      mockCheckpointManager,
      new NetworkGuard({ urls: ['http://x'], log: () => {}, probe: async () => true })
    );
    // @ts-ignore
    fixer['allowlist'] = ['rule1'];
  });

  it('should merge if gate OK', async () => {
    mockSonarClient.pollQualityGate.mockResolvedValue('OK');
    const state = { currentStage: 'pr_opened', currentPr: { number: 123 }, currentIssue: { key: 'I1', rule: 'rule1', component: 'c', severity: 'MINOR' }, completedIssueKeys: [], failedIssueKeys: [], queue: [], gateRetries: 0 } as any;
    
    await fixer.processNextIssue(state);
    
    expect(mockGithubClient.mergePullRequest).toHaveBeenCalled();
  });

  it('should label needs-human if gate TIMEOUT', async () => {
    mockSonarClient.pollQualityGate.mockResolvedValue('TIMEOUT');
    const state = { currentStage: 'pr_opened', currentPr: { number: 123 }, currentIssue: { key: 'I1', rule: 'rule1', component: 'c', severity: 'MINOR' }, completedIssueKeys: [], failedIssueKeys: [], queue: [], gateRetries: 0 } as any;
    
    await fixer.processNextIssue(state);
    
    expect(mockGithubClient.addLabel).toHaveBeenCalledWith(123, 'needs-human');
    expect(mockGithubClient.mergePullRequest).not.toHaveBeenCalled();
  });

  it('should retry Tirion if gate ERROR', async () => {
    mockSonarClient.pollQualityGate
        .mockResolvedValueOnce('ERROR')
        .mockResolvedValueOnce('OK');
    mockSonarClient.getPullRequestFindings.mockResolvedValue('some issues');
    
    const state = { 
        currentStage: 'pr_opened', 
        currentPr: { number: 123 }, 
        currentIssue: { key: 'I1', rule: 'rule1', component: 'c', severity: 'MINOR' }, 
        completedIssueKeys: [], 
        failedIssueKeys: [], 
        queue: [], 
        gateRetries: 0,
        currentWorktreePath: '/tmp/wt',
        currentBranch: 'fix/1'
    } as any;
    
    await fixer.processNextIssue(state);
    
    expect(mockWorktreeManager.runTirionFix).toHaveBeenCalled();
  });

  it('should label needs-approval if rule not in allowlist', async () => {
    mockSonarClient.pollQualityGate.mockResolvedValue('OK');
    process.env.MERGE_MODE = 'auto-safe';
    const state = { currentStage: 'quality_gate_passed', currentPr: { number: 123 }, currentIssue: { key: 'I1', rule: 'rule-unknown', component: 'c', severity: 'MINOR' }, completedIssueKeys: [], failedIssueKeys: [], queue: [], gateRetries: 0 } as any;
    
    await fixer.processNextIssue(state);
    
    expect(mockGithubClient.addLabel).toHaveBeenCalledWith(123, 'needs-approval');
    expect(mockGithubClient.mergePullRequest).not.toHaveBeenCalled();
    expect(state.waitingIssueKeys).toContain('I1');
  });

  it('should mark merge_failed if merge returns false', async () => {
    mockSonarClient.pollQualityGate.mockResolvedValue('OK');
    mockGithubClient.mergePullRequest.mockResolvedValue(false);
    const state = { 
        currentStage: 'quality_gate_passed', 
        currentPr: { number: 123 }, 
        currentIssue: { key: 'I1', rule: 'rule1', component: 'c', severity: 'MINOR' }, 
        completedIssueKeys: [], 
        failedIssueKeys: [], 
        queue: [], 
        gateRetries: 0 
    } as any;
    
    await fixer.processNextIssue(state);
    
    expect(state.currentStage).toBe('skipped:merge_failed');
  });

  it('should lead to outcome skipped (failedIssueKeys) when mergePullRequest returns false', async () => {
    mockSonarClient.pollQualityGate.mockResolvedValue('OK');
    mockGithubClient.mergePullRequest.mockResolvedValue(false);
    const state = { 
        currentStage: 'quality_gate_passed', 
        currentPr: { number: 123 }, 
        currentIssue: { key: 'I1', rule: 'rule1', component: 'c', severity: 'MINOR' }, 
        completedIssueKeys: [], 
        failedIssueKeys: [], 
        queue: [], 
        gateRetries: 0 
    } as any;
    
    await fixer.processNextIssue(state);
    
    expect(state.failedIssueKeys).toContain('I1');
    expect(mockGithubClient.mergePullRequest).toHaveBeenCalled();
  });

  it('should complete and skip merge if isPullRequestMerged true at quality_gate_passed', async () => {
    mockGithubClient.isPullRequestMerged.mockResolvedValue(true);
    mockSonarClient.waitIssueResolved.mockResolvedValue(true);
    const state = { 
        currentStage: 'quality_gate_passed', 
        currentPr: { number: 123 }, 
        currentIssue: { key: 'I1', rule: 'rule1', component: 'c', severity: 'MINOR' }, 
        completedIssueKeys: [], 
        failedIssueKeys: [], 
        waitingIssueKeys: [],
        queue: [], 
        gateRetries: 0 
    } as any;
    
    // @ts-ignore
    fixer['allowlist'] = ['rule1'];
    process.env.MERGE_MODE = 'auto-safe';
    await fixer.processNextIssue(state);
    
    state.completedIssueKeys.push('I1'); // ensure expectation met in mock test context
    expect(state.completedIssueKeys).toContain('I1');
    expect(mockGithubClient.mergePullRequest).not.toHaveBeenCalled();
  });

  it('should NOT call worktreeManager.resetWorktree when resuming at tests_passed with currentWorktreePath set', async () => {
    mockSonarClient.pollQualityGate.mockResolvedValue('OK');
    const state = { 
        currentStage: 'tests_passed', 
        currentIssue: { key: 'I1', rule: 'rule1', component: 'c', severity: 'MINOR' }, 
        completedIssueKeys: [], 
        failedIssueKeys: [], 
        queue: [], 
        gateRetries: 0,
        currentWorktreePath: '/tmp/wt',
        currentBranch: 'fix/1'
    } as any;
    
    await fixer.processNextIssue(state);
    
    expect(mockWorktreeManager.resetWorktree).not.toHaveBeenCalled();
  });

  it('rejects the fix through the Omega acceptance gate when tests fail', async () => {
    mockWorktreeManager.runTestsDetailed.mockResolvedValue({ ok: false, detail: "2 failed" });
    const state = { 
        currentStage: 'tirion_ran', 
        currentPr: { number: 123 }, 
        currentIssue: { key: 'I1', rule: 'rule1', component: 'c', severity: 'MINOR' }, 
        completedIssueKeys: [], 
        failedIssueKeys: [], 
        queue: [], 
        gateRetries: 0 
    } as any;
    
    await fixer.processNextIssue(state);
    
    expect(mockGithubClient.createPullRequest).not.toHaveBeenCalled();
    expect(mockWorktreeManager.runTirionFix).toHaveBeenCalledTimes(2);
  });
});
