import { expect, test } from 'vitest';
import { parseNightLog } from '../src/report/parse.js';
import fs from 'fs';
import path from 'path';

test('parseNightLog', () => {
  const logPath = path.join(__dirname, 'fixtures/night-sample.log');
  const logContent = fs.readFileSync(logPath, 'utf-8');
  const summary = parseNightLog(logContent);

  expect(summary.sweeps.length).toBe(4);
  expect(summary.sweeps.map((s: any) => s.target)).toEqual(['js-sdk', 'hono', 'js-sdk', 'hono']);
  expect(summary.idleLines).toBeGreaterThanOrEqual(2);
  
  const targetIssue = summary.issues.find((i: any) => i.pr?.number === 7);
  expect(targetIssue).toBeDefined();
  expect(targetIssue?.outcome).toBe('needs_approval');
  expect(targetIssue?.gate).toBe('OK');
  expect(targetIssue?.target).toBe('js-sdk');
  expect(targetIssue?.model).toBe('gemini-3.1-flash-lite');

  expect(summary.skippedRules.find(r => r.rule === 'typescript:S2699' && r.target === 'js-sdk')).toBeDefined();
  expect(summary.skippedRules.find(r => r.rule === 'typescript:S2699' && r.target === 'hono')).toBeDefined();

  expect(summary.rejections.some((r: any) => r.text.startsWith('Fix too large'))).toBe(true);
  expect(summary.skippedIssues.find((i: any) => i.key === 'AaKATnj-rckYdSZ63R4t')).toBeDefined();
  expect(summary.startedAt).toBeDefined();
  expect(summary.endedAt).toBeDefined();
});

test('verified resolved status', () => {
    const log = 
`{"ts":"100","result":"issue_done: key1 outcome=merged reason=done"}
{"ts":"101","result":"verified_resolved"}`;
    const summary = parseNightLog(log);
    expect(summary.issues[0].verified).toBe(true);
});
