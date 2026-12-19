import { describe, it, expect, vi, beforeEach } from 'vitest';
import { FixerAgent } from '../src/fixer.js';
import { Config } from '../src/config.js';
import { Logger } from '../src/logger.js';
import { NetworkGuard } from '../src/network.js';

describe('FixerAgent Bug Fixes', () => {
  let fixer: FixerAgent;
  let mockSonarClient: any;
  let mockGithubClient: any;
  let mockWorktreeManager: any;
  let mockCheckpointManager: any;

  beforeEach(() => {
    mockSonarClient = { pollQualityGate: vi.fn() };
    mockGithubClient = { addLabel: vi.fn(), closePullRequest: vi.fn() };
    mockWorktreeManager = { removeWorktree: vi.fn() };
    mockCheckpointManager = { save: vi.fn() };
    
    fixer = new FixerAgent(
      {} as Config,
      { infoLegacy: vi.fn(), warnLegacy: vi.fn(), errorLegacy: vi.fn() } as unknown as Logger,
      mockSonarClient,
      mockGithubClient,
      mockWorktreeManager,
      mockCheckpointManager,
      new NetworkGuard({ urls: ['http://x'], log: () => {}, probe: async () => true })
    );
  });

  it('resuming "skipped:gate_timeout" should result in failed issue, not completed', async () => {
    const state = {
      currentIssue: { key: 'I1', rule: 'rule1', component: 'c' },
      currentStage: 'skipped:gate_timeout',
      completedIssueKeys: [],
      failedIssueKeys: [],
      waitingIssueKeys: []
    } as any;

    await fixer.processNextIssue(state);

    expect(state.failedIssueKeys).toContain('I1');
    expect(state.completedIssueKeys).not.toContain('I1');
    expect(state.currentIssue).toBe(null);
  });

  it('resuming "needs_approval" should result in waiting issue', async () => {
    const state = {
      currentIssue: { key: 'I1', rule: 'rule1', component: 'c' },
      currentStage: 'needs_approval',
      completedIssueKeys: [],
      failedIssueKeys: [],
      waitingIssueKeys: []
    } as any;

    await fixer.processNextIssue(state);

    expect(state.waitingIssueKeys).toContain('I1');
    expect(state.completedIssueKeys).not.toContain('I1');
    expect(state.currentIssue).toBe(null);
  });
});
