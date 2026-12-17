import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { Logger } from '../src/logger.js';
import { Config } from '../src/config.js';

describe('Logger append', () => {
  let tempDir: string;
  let logFile: string;
  const originalEnv = process.env.RUN_LOG_FILE;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'logger-test-'));
    logFile = path.join(tempDir, 'test.log');
  });

  afterEach(() => {
    process.env.RUN_LOG_FILE = originalEnv;
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('should append to one hash chain across processes', () => {
    const config = { runsDir: tempDir } as Config;

    // Process A
    process.env.RUN_LOG_FILE = logFile;
    const loggerA = new Logger(config);
    loggerA.info('task1', 'step1', 'res1');
    loggerA.info('task1', 'step2', 'res2');

    // Process B
    const loggerB = new Logger(config);
    loggerB.info('task2', 'step3', 'res3');

    const lines = fs.readFileSync(logFile, 'utf8').trim().split('\n');
    expect(lines.length).toBe(3);

    const parsedLines = lines.map(line => JSON.parse(line));

    // First line prevHash is 64 zeros
    expect(parsedLines[0].prevHash).toBe('0'.repeat(64));

    // Second line prevHash equals first line hash
    expect(parsedLines[1].prevHash).toBe(parsedLines[0].hash);

    // Third line prevHash equals second line hash
    expect(parsedLines[2].prevHash).toBe(parsedLines[1].hash);
  });

  it('should maintain chain when interleaved processes write', () => {
    const config = { runsDir: tempDir } as Config;
    process.env.RUN_LOG_FILE = logFile;

    const loggerA = new Logger(config);
    loggerA.info('task1', 'step1', 'res1');

    const loggerB = new Logger(config);
    loggerB.info('task2', 'step2', 'res2');
    loggerB.info('task2', 'step3', 'res3');

    const loggerA2 = new Logger(config);
    loggerA2.info('task1', 'step4', 'res4');

    const lines = fs.readFileSync(logFile, 'utf8').trim().split('\n');
    expect(lines.length).toBe(4);

    const parsedLines = lines.map(line => JSON.parse(line));
    expect(parsedLines[1].prevHash).toBe(parsedLines[0].hash);
    expect(parsedLines[2].prevHash).toBe(parsedLines[1].hash);
    expect(parsedLines[3].prevHash).toBe(parsedLines[2].hash);
  });
});
