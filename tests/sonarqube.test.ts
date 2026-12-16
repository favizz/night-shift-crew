import { describe, it, expect, vi, beforeEach } from 'vitest';
import { SonarQubeClient } from '../src/sonarqube';
import { Config } from '../src/config';
import { Logger } from '../src/logger';

describe('SonarQubeClient', () => {
  let client: SonarQubeClient;
  let mockFetch: any;

  beforeEach(() => {
    mockFetch = vi.fn();
    global.fetch = mockFetch;
    const config = { sonarHostUrl: 'http://test.sonar' } as Config;
    const logger = { infoLegacy: vi.fn(), warnLegacy: vi.fn(), errorLegacy: vi.fn() } as unknown as Logger;
    client = new SonarQubeClient(config, logger);
  });

  it('should return UNKNOWN on 500 status', async () => {
    mockFetch.mockResolvedValue({ ok: false, status: 500 });
    const result = await client.getQualityGateStatus('p', 'pr1');
    expect(result.status).toBe('UNKNOWN');
  });

  it('should transition from NONE to OK', async () => {
    mockFetch
      .mockResolvedValueOnce({ ok: true, json: async () => ({ projectStatus: { status: 'NONE' } }) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ projectStatus: { status: 'OK' } }) });
      
    // Test the polling logic indirectly by manually calling it
    const status1 = await client.getQualityGateStatus('p', 'pr1');
    expect(status1.status).toBe('NONE');
    const status2 = await client.getQualityGateStatus('p', 'pr1');
    expect(status2.status).toBe('OK');
  });

  it('should timeout after limit', async () => {
    mockFetch.mockResolvedValue({ ok: true, json: async () => ({ projectStatus: { status: 'NONE' } }) });
    const result = await client.pollQualityGate('pr1', 50, 10);
    expect(result).toBe('TIMEOUT');
    expect(mockFetch).toHaveBeenCalled();
  });

  it('should wait for correct SHA and then return status', async () => {
    const oldSha = 'old-sha';
    const newSha = 'new-sha';
    mockFetch
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ pullRequests: [{ key: 'pr1', commit: { sha: oldSha } }] }),
      }) // listPRs
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ pullRequests: [{ key: 'pr1', commit: { sha: newSha } }] }),
      }) // listPRs
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ projectStatus: { status: 'OK' } }),
      }); // getQG

    const result = await client.pollQualityGate('pr1', 200, 10, newSha);
    expect(result).toBe('OK');
    expect(mockFetch).toHaveBeenCalledTimes(3);
  });
});
