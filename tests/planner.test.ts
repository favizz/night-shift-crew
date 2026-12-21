import { describe, it, expect, vi } from 'vitest';
import { PlannerAgent } from '../src/planner.js';
import { Config } from '../src/config.js';
import { Logger } from '../src/logger.js';
import fs from 'fs';

describe('PlannerAgent', () => {
  it('should skip issues listed in config/skip-issues.json', async () => {
    // Setup mock environment
    const skipPath = './config/skip-issues.json';
    const originalExists = fs.existsSync;
    const originalRead = fs.readFileSync;
    
    vi.spyOn(fs, 'existsSync').mockImplementation((path) => {
        if (path === skipPath) return true;
        return originalExists(path);
    });
    vi.spyOn(fs, 'readFileSync').mockImplementation((path, encoding) => {
        if (path === skipPath) return JSON.stringify({skip: [{key: 'ISSUE-1', reason: 'test skip'}]});
        return originalRead(path, encoding);
    });

    const mockLogger = { infoLegacy: vi.fn(), log: vi.fn() } as unknown as Logger;
    const planner = new PlannerAgent(
        {} as Config,
        mockLogger,
        { fetchOpenCodeSmells: vi.fn().mockResolvedValue([{ key: 'ISSUE-1' }, { key: 'ISSUE-2' }]) } as any,
        { save: vi.fn() } as any
    );

    const state = { completedIssueKeys: [], failedIssueKeys: [] } as any;
    await planner.plan(state);

    expect(state.queue.map((i: any) => i.key)).not.toContain('ISSUE-1');
    expect(state.queue.map((i: any) => i.key)).toContain('ISSUE-2');
    expect(mockLogger.infoLegacy).toHaveBeenCalledWith(expect.stringContaining('skipped_issue: ISSUE-1'));
  });

  it('should queue product code first by severity, then everything else by severity', async () => {
    const issue = (key: string, file: string, severity: string) => ({ key, component: `p:${file}`, severity });
    const issues = [
        issue('test-blocker', 'src/a.test.ts', 'BLOCKER'),
        issue('src-minor', 'src/a.ts', 'MINOR'),
        issue('bench-minor', 'benchmarks/b.ts', 'MINOR'),
        issue('src-major', 'src/b.ts', 'MAJOR'),
    ];
    const planner = new PlannerAgent(
        {} as Config,
        { infoLegacy: vi.fn(), log: vi.fn() } as unknown as Logger,
        { fetchOpenCodeSmells: vi.fn().mockResolvedValue(issues) } as any,
        { save: vi.fn() } as any
    );

    const state = { completedIssueKeys: [], failedIssueKeys: [] } as any;
    await planner.plan(state);

    expect(state.queue.map((i: any) => i.key)).toEqual(['src-major', 'src-minor', 'test-blocker', 'bench-minor']);
  });

  it('should not queue an issue whose key is in waitingIssueKeys', async () => {
    const mockLogger = { infoLegacy: vi.fn(), log: vi.fn() } as unknown as Logger;
    const planner = new PlannerAgent(
        {} as Config,
        mockLogger,
        { fetchOpenCodeSmells: vi.fn().mockResolvedValue([{ key: 'ISSUE-WAIT' }, { key: 'ISSUE-OTHER' }]) } as any,
        { save: vi.fn() } as any
    );

    const state = { completedIssueKeys: [], failedIssueKeys: [], waitingIssueKeys: ['ISSUE-WAIT'] } as any;
    await planner.plan(state);

    expect(state.queue.map((i: any) => i.key)).not.toContain('ISSUE-WAIT');
    expect(state.queue.map((i: any) => i.key)).toContain('ISSUE-OTHER');
  });
});
