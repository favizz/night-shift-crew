import { describe, it, expect, vi, afterEach } from 'vitest';
import { SonarQubeClient } from '../src/sonarqube.js';
import { Config } from '../src/config.js';
import { Logger } from '../src/logger.js';

const issue = (key: string) => ({
  key,
  rule: 'test:paging-rule',
  severity: 'MAJOR',
  component: 'test:file.ts',
  message: 'msg',
  type: 'CODE_SMELL',
});

describe('SonarQubeClient paging', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('reads every page of issues', async () => {
    const config = {
      sonarToken: 'test',
      sonarHostUrl: 'http://sonar.test',
      sonarProjectKey: 'test',
    } as unknown as Config;
    const logger = {
      infoLegacy: vi.fn(),
      warnLegacy: vi.fn(),
      errorLegacy: vi.fn(),
      debugLegacy: vi.fn(),
    } as unknown as Logger;

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          issues: [issue('a'), issue('b')],
          paging: { pageIndex: 1, pageSize: 2, total: 3 },
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          issues: [issue('c')],
          paging: { pageIndex: 2, pageSize: 2, total: 3 },
        }),
      });
    vi.stubGlobal('fetch', fetchMock);

    const client = new SonarQubeClient(config, logger);
    const issues = await client.fetchOpenCodeSmells();

    expect(issues).toHaveLength(3);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0][0]).toContain('ps=500');
    expect(fetchMock.mock.calls[1][0]).toContain('p=2');
    expect(logger.infoLegacy).toHaveBeenCalledWith('Fetched 3 of 3 open issues');
  });
});
