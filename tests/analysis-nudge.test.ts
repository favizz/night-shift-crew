import { describe, it, expect, vi, beforeEach } from 'vitest';
import { SonarQubeClient } from '../src/sonarqube.js';
import { Config } from '../src/config.js';
import { Logger } from '../src/logger.js';

describe('pollQualityGate analysis nudge', () => {
  let client: SonarQubeClient;
  let logger: any;

  beforeEach(() => {
    logger = { infoLegacy: vi.fn(), warnLegacy: vi.fn(), errorLegacy: vi.fn() };
    client = new SonarQubeClient({ sonarHostUrl: 'http://test.sonar' } as Config, logger as Logger);
  });

  it('nudges exactly once when the sha never shows up', async () => {
    vi.spyOn(client, 'listPullRequests').mockResolvedValue([{ key: 'pr1', branch: 'b', commit: { sha: 'old' } }]);
    const nudge = vi.fn().mockResolvedValue(undefined);
    const result = await client.pollQualityGate('pr1', 200, 10, 'new', nudge, 30);
    expect(result).toBe('TIMEOUT');
    expect(nudge).toHaveBeenCalledTimes(1);
  });

  it('does not nudge when the sha appears before nudgeAfterMs', async () => {
    vi.spyOn(client, 'listPullRequests')
      .mockResolvedValueOnce([{ key: 'pr1', branch: 'b', commit: { sha: 'old' } }])
      .mockResolvedValue([{ key: 'pr1', branch: 'b', commit: { sha: 'new' } }]);
    vi.spyOn(client, 'getQualityGateStatus').mockResolvedValue({ status: 'OK' });
    const nudge = vi.fn().mockResolvedValue(undefined);
    const result = await client.pollQualityGate('pr1', 1000, 10, 'new', nudge, 500);
    expect(result).toBe('OK');
    expect(nudge).not.toHaveBeenCalled();
  });

  it('keeps polling and does not throw when the nudge fails', async () => {
    const list = vi.spyOn(client, 'listPullRequests').mockResolvedValue([{ key: 'pr1', branch: 'b', commit: { sha: 'old' } }]);
    const nudge = vi.fn().mockRejectedValue(new Error('boom'));
    const result = await client.pollQualityGate('pr1', 200, 10, 'new', nudge, 30);
    expect(result).toBe('TIMEOUT');
    expect(nudge).toHaveBeenCalledTimes(1);
    expect(logger.errorLegacy).toHaveBeenCalled();
    expect(list.mock.calls.length).toBeGreaterThan(5);
  });
});
