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
    } as any;
    mockSonarClient = { getQualityGateStatus: vi.fn(), getIssues: vi.fn(), pollQualityGate: vi.fn() };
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
    mockSonarClient.getQualityGateStatus.mockResolvedValue({ status: 'OK' });
    const state = { currentStage: 'pr_opened', currentPr: { number: 123 }, currentIssue: { key: 'I1', rule: 'rule1', component: 'c', severity: 'MINOR' }, completedIssueKeys: [], failedIssueKeys: [], queue: [], gateRetries: 0 } as any;
    
    await fixer.processNextIssue(state);
    
    expect(mockGithubClient.mergePullRequest).toHaveBeenCalled();
  });

  it('should label needs-human if gate TIMEOUT', async () => {
    mockSonarClient.getQualityGateStatus.mockResolvedValue({ status: 'TIMEOUT' });
    const state = { currentStage: 'pr_opened', currentPr: { number: 123 }, currentIssue: { key: 'I1', rule: 'rule1', component: 'c', severity: 'MINOR' }, completedIssueKeys: [], failedIssueKeys: [], queue: [], gateRetries: 0 } as any;
    
    await fixer.processNextIssue(state);
    
    expect(mockGithubClient.addLabel).toHaveBeenCalledWith(123, 'needs-human');
    expect(mockGithubClient.mergePullRequest).not.toHaveBeenCalled();
  });

  it('should retry Tirion if gate ERROR', async () => {
    // Stage 1: Initial call, returns ERROR
    // Stage 2: Second call (on retry), returns OK
    mockSonarClient.getQualityGateStatus
        .mockResolvedValueOnce({ status: 'ERROR' })
        .mockResolvedValueOnce({ status: 'OK' });
    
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
    
    // Process first time
    await fixer.processNextIssue(state);
    
    // Now state should be "quality_gate_passed" or similar if retry was successful.
    // If processNextIssue calls itself recursively, we expect the spy to have been called.
    expect(mockWorktreeManager.runTirionFix).toHaveBeenCalledTimes(1);
    expect(mockWorktreeManager.runTests).toHaveBeenCalledTimes(1);
    expect(mockWorktreeManager.commitAndPush).toHaveBeenCalledTimes(1);
    
    // If we call it again, it should move to merge logic.
    await fixer.processNextIssue(state);
    expect(mockGithubClient.mergePullRequest).toHaveBeenCalled();
  });

  it('should label needs-approval if rule not in allowlist', async () => {
    mockSonarClient.getQualityGateStatus.mockResolvedValue({ status: 'OK' });
    process.env.MERGE_MODE = 'auto-safe';
    const state = { currentStage: 'pr_opened', currentPr: { number: 123 }, currentIssue: { key: 'I1', rule: 'rule-unknown', component: 'c', severity: 'MINOR' }, completedIssueKeys: [], failedIssueKeys: [], queue: [], gateRetries: 0 } as any;
    
    await fixer.processNextIssue(state);
    
    expect(mockGithubClient.addLabel).toHaveBeenCalledWith(123, 'needs-approval');
    expect(mockGithubClient.mergePullRequest).not.toHaveBeenCalled();
  });

  it('should mark merge_failed if merge returns false', async () => {
    mockSonarClient.getQualityGateStatus.mockResolvedValue({ status: 'OK' });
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
});
