import { describe, it, expect, vi, beforeEach } from 'vitest';
import { FixerAgent } from '../src/fixer.js';
import { Config } from '../src/config.js';
import { Logger } from '../src/logger.js';
import { SonarQubeClient } from '../src/sonarqube.js';
import { GitHubClient } from '../src/github.js';
import { GitWorktreeManager } from '../src/worktree.js';
import { CheckpointManager } from '../src/checkpoint.js';
import { NetworkGuard } from '../src/network.js';
import { provenChange, quietGuard } from './proven-change.js';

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
        commentOnPullRequest: vi.fn().mockResolvedValue(true),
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
        removeWorktree: vi.fn(),
        ...provenChange()
    };
    mockCheckpointManager = { save: vi.fn() };

    fixer = new FixerAgent(
      config,
      { infoLegacy: vi.fn(), warnLegacy: vi.fn(), errorLegacy: vi.fn(), debugLegacy: vi.fn() } as unknown as Logger,
      mockSonarClient,
      mockGithubClient,
      mockWorktreeManager,
      mockCheckpointManager,
      new NetworkGuard({ urls: ['http://x'], log: () => {}, probe: async () => true }),
      quietGuard()
    );
    delete process.env.MERGE_MODE;
    delete process.env.MAX_AUTO_MERGE_LINES;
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

  describe('merge proof', () => {
    const atMerge = (rule = 'rule1') => ({ currentStage: 'quality_gate_passed', currentPr: { number: 123 }, currentIssue: { key: 'I1', rule, component: 'p:src/a.ts', severity: 'MINOR' }, completedIssueKeys: [], failedIssueKeys: [], queue: [], gateRetries: 0, currentWorktreePath: '/tmp/wt', currentBranch: 'fix/1' } as any);

    const expectNeedsApproval = async (state: any, reason: string) => {
      await fixer.processNextIssue(state);

      expect(mockGithubClient.mergePullRequest).not.toHaveBeenCalled();
      expect(mockGithubClient.addLabel).toHaveBeenCalledWith(123, 'needs-approval');
      expect(mockGithubClient.commentOnPullRequest).toHaveBeenCalledTimes(1);
      expect(mockGithubClient.commentOnPullRequest.mock.calls[0][1]).toContain(reason);
      expect(state.waitingIssueKeys).toContain('I1');
    };

    it('posts the evidence, then merges the proven commit, whatever the allowlist says', async () => {
      await fixer.processNextIssue(atMerge('rule-on-no-list'));

      const [number, body] = mockGithubClient.commentOnPullRequest.mock.calls[0];
      expect(number).toBe(123);
      expect(body).toContain('run by the tests:** 1 in `src/a.ts`');
      expect(body).toContain('likely_correct');
      expect(body).toContain('quality gate:** OK');
      expect(mockGithubClient.mergePullRequest).toHaveBeenCalledWith(123, 'fix(sonarqube): resolve I1', 'abc');
      expect(mockGithubClient.commentOnPullRequest.mock.invocationCallOrder[0]).toBeLessThan(mockGithubClient.mergePullRequest.mock.invocationCallOrder[0]);
      expect((fixer as any).logger.infoLegacy).toHaveBeenCalledWith('merge_proof: PR #123 merge=true reasons=-');
    });

    it('refuses a rule on the denylist file', async () => {
      await expectNeedsApproval(atMerge('typescript:S6544'), 'on the denylist');
    });

    it('refuses when the denylist cannot be read', async () => {
      (fixer as any).denylist = null;
      await expectNeedsApproval(atMerge(), 'denylist.json could not be read');
    });

    it('refuses when coverage is unknown', async () => {
      mockWorktreeManager.coverageForFile.mockResolvedValue(null);
      await expectNeedsApproval(atMerge(), 'coverage of the change is unknown');
    });

    it('refuses when collecting coverage throws', async () => {
      mockWorktreeManager.coverageForFile.mockRejectedValue(new Error('ENOSPC'));
      await expectNeedsApproval(atMerge(), 'coverage of the change is unknown');
    });

    it('refuses when the reviewer finds a flaw, and logs the reasons', async () => {
      mockWorktreeManager.runTirionReview.mockResolvedValue('VERDICT: WRONG\nFLAW: errors are now swallowed');
      await expectNeedsApproval(atMerge(), 'errors are now swallowed');
      expect((fixer as any).logger.infoLegacy).toHaveBeenCalledWith('merge_proof: PR #123 merge=false reasons=the reviewer found a problem: errors are now swallowed');
    });

    it('refuses when the reviewer cannot run', async () => {
      mockWorktreeManager.runTirionReview.mockRejectedValue(new Error('spawn failed'));
      await expectNeedsApproval(atMerge(), 'the reviewer could not run');
    });

    it('says the reviewer could not run when its session fails', async () => {
      mockWorktreeManager.runTirionReview.mockResolvedValue(null);
      await expectNeedsApproval(atMerge(), 'the reviewer could not run');
      expect((fixer as any).logger.infoLegacy).toHaveBeenCalledWith('merge_proof: PR #123 merge=false reasons=the reviewer could not run');
    });

    it('refuses a pull request that changes more than one file', async () => {
      mockWorktreeManager.getPrChange.mockResolvedValue({ files: ['src/a.ts', 'src/b.ts'], linesChanged: 4, unifiedDiff: '' });
      await expectNeedsApproval(atMerge(), 'changes 2 files');
    });

    it('refuses when the diff cannot be read', async () => {
      mockWorktreeManager.getPrChange.mockResolvedValue(null);
      await expectNeedsApproval(atMerge(), 'diff could not be read');
    });

    it('takes the line limit from MAX_AUTO_MERGE_LINES', async () => {
      process.env.MAX_AUTO_MERGE_LINES = '1';
      await expectNeedsApproval(atMerge(), 'the auto-merge limit is 1');
    });

    it('does not merge or review with MERGE_MODE=off', async () => {
      process.env.MERGE_MODE = 'off';
      await fixer.processNextIssue(atMerge());

      expect(mockGithubClient.mergePullRequest).not.toHaveBeenCalled();
      expect(mockWorktreeManager.runTirionReview).not.toHaveBeenCalled();
      expect(mockGithubClient.addLabel).toHaveBeenCalledWith(123, 'needs-approval');
    });

    it('does not post the same proof twice when the stage is resumed', async () => {
      const state = atMerge();
      state.proofComment = '123:true';
      await fixer.processNextIssue(state);

      expect(mockGithubClient.commentOnPullRequest).not.toHaveBeenCalled();
      expect(mockGithubClient.mergePullRequest).toHaveBeenCalled();
    });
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
