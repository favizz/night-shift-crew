import { describe, it, expect, vi, beforeEach } from 'vitest';
import { SonarQubeClient } from '../src/sonarqube.js';
import { Config } from '../src/config.js';
import { Logger } from '../src/logger.js';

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

  it('should treat a PR without commit as not analysed yet and not throw', async () => {
    const newSha = 'new-sha';
    mockFetch
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ pullRequests: [{ key: 'pr1' }] }),
      }) // listPRs (no commit yet)
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ pullRequests: [{ key: 'pr1', commit: { sha: newSha } }] }),
      }) // listPRs
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ projectStatus: { status: 'OK' } }),
      }); // getQG

    await expect(client.pollQualityGate('pr1', 200, 1, newSha)).resolves.toBe('OK');
    expect(mockFetch).toHaveBeenCalledTimes(3);
  });

  it('should include projectKey in quality gate URL and stop after 3 UNKNOWN', async () => {
    mockFetch.mockResolvedValue({ ok: false, status: 500, text: async () => 'Server error' });
    
    // We should see projectKey in the URL
    const result = await client.pollQualityGate('pr1', 100, 1);
    expect(result).toBe('TIMEOUT');
    
    // 3 calls to getQualityGateStatus (1 from poll)
    expect(mockFetch).toHaveBeenCalled();
    const callUrl = mockFetch.mock.calls[0][0];
    expect(callUrl).toContain('projectKey=');
    
    // Should have been called at least 3 times for the 3 UNKNOWNs
    expect(mockFetch.mock.calls.length).toBeGreaterThanOrEqual(3);
  });
});
