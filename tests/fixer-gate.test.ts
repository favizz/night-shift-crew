import { describe, it, expect, vi, beforeEach } from 'vitest';
import { FixerAgent } from '../src/fixer';
import { Config } from '../src/config';
import { Logger } from '../src/logger';
import { SonarQubeClient } from '../src/sonarqube';
import { GitHubClient } from '../src/github';
import { GitWorktreeManager } from '../src/worktree';
import { CheckpointManager } from '../src/checkpoint';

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
        baseBranch: 'main'
    };
    mockSonarClient = { pollQualityGate: vi.fn() };
    mockGithubClient = { 
        createPullRequest: vi.fn().mockResolvedValue({ number: 123, url: 'http://pr.test' }),
        closePullRequest: vi.fn(),
        addLabel: vi.fn(),
        mergePullRequest: vi.fn().mockResolvedValue(true)
    };
    mockWorktreeManager = { 
        createWorktree: vi.fn().mockResolvedValue('/tmp/worktree'),
        runTirionFix: vi.fn().mockResolvedValue(true),
        runTests: vi.fn().mockResolvedValue(true),
        commitAndPush: vi.fn(),
        removeWorktree: vi.fn()
    };
    mockCheckpointManager = { save: vi.fn() };

    fixer = new FixerAgent(
      config,
      { infoLegacy: vi.fn(), warnLegacy: vi.fn(), errorLegacy: vi.fn(), debugLegacy: vi.fn() } as unknown as Logger,
      mockSonarClient,
      mockGithubClient,
      mockWorktreeManager,
      mockCheckpointManager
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

  it('should close PR and label needs-human if gate ERROR twice', async () => {
    mockSonarClient.pollQualityGate.mockResolvedValue('ERROR');
    const state = { currentStage: 'pr_opened', currentPr: { number: 123 }, currentIssue: { key: 'I1', rule: 'rule1', component: 'c', severity: 'MINOR' }, completedIssueKeys: [], failedIssueKeys: [], queue: [], gateRetries: 0 } as any;
    
    // First call (retry)
    await fixer.processNextIssue(state);
    expect(state.gateRetries).toBe(1);
    
    // Second call (fail)
    await fixer.processNextIssue(state);
    
    expect(mockGithubClient.closePullRequest).toHaveBeenCalledWith(123);
    expect(mockGithubClient.addLabel).toHaveBeenCalledWith(123, 'needs-human');
  });

  it('should label needs-approval if rule not in allowlist', async () => {
    mockSonarClient.pollQualityGate.mockResolvedValue('OK');
    process.env.MERGE_MODE = 'auto-safe';
    const state = { currentStage: 'pr_opened', currentPr: { number: 123 }, currentIssue: { key: 'I1', rule: 'rule-unknown', component: 'c', severity: 'MINOR' }, completedIssueKeys: [], failedIssueKeys: [], queue: [], gateRetries: 0 } as any;
    
    await fixer.processNextIssue(state);
    
    expect(mockGithubClient.addLabel).toHaveBeenCalledWith(123, 'needs-approval');
    expect(mockGithubClient.mergePullRequest).not.toHaveBeenCalled();
  });

  it('should mark merge_failed if merge returns false', async () => {
    mockSonarClient.pollQualityGate.mockResolvedValue('OK');
    mockGithubClient.mergePullRequest.mockResolvedValue(false);
    // Setting up state to simulate reaching the merge stage
    const state = { 
        currentStage: 'quality_gate_passed', 
        currentPr: { number: 123 }, 
        currentIssue: { key: 'I1', rule: 'rule1', component: 'c', severity: 'MINOR' }, 
        completedIssueKeys: [], 
        failedIssueKeys: [], 
        queue: [], 
        gateRetries: 0 
    } as any;
    
    // The current logic in processNextIssue handles the merge if stage is 'quality_gate_passed'
    await fixer.processNextIssue(state);
    
    expect(state.currentStage).toBe('skipped:merge_failed');
  });
});
