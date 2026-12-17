import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildMorningReportData, type NightshiftCheckpoint } from '../src/report/evidence.js';
import {
  DEFAULT_MORNING_REPORT_HTML_PATH,
  DEFAULT_MORNING_REPORT_MD_PATH,
  generateMorningReport,
  renderMorningReportHtml,
  renderMorningReportMarkdown,
  writeMorningReportFiles,
} from '../src/report/morningReport.js';
import { redactSecrets } from '../src/workers/tirionWorker.js';

const FIXED_NOW = () => new Date('2026-12-17T06:30:00.000Z');

describe('morningReport renderers & atomic writer', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'nightshift-m4b-'));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('does not falsely redact natural prose like "No baseline token comparison recorded" while still redacting real credentials', () => {
    const prose = 'No baseline token comparison recorded; key differences noted';
    expect(redactSecrets(prose)).toBe(prose);

    const creds = 'token=abc123 api_key: "sec-val" --token cli-secret Bearer jwt.tok ghp_fake123';
    const redacted = redactSecrets(creds);
    expect(redacted).not.toContain('abc123');
    expect(redacted).not.toContain('sec-val');
    expect(redacted).not.toContain('cli-secret');
    expect(redacted).not.toContain('jwt.tok');
    expect(redacted).not.toContain('ghp_fake123');
    expect(redacted).toContain('[REDACTED]');
  });

  it('renders a complete shift deterministically with headline, reconciled projection, readable dates, and no redundant labels', () => {
    const checkpoint: NightshiftCheckpoint = {
      version: 1,
      repoPath: '/tmp/radashi-copy',
      createdAt: '2026-12-17T00:00:00.000Z',
      updatedAt: '2026-12-17T02:00:00.000Z',
      shards: {
        'src/array/alphabetical.ts': {
          id: 'src/array/alphabetical.ts',
          state: 'VERIFIED',
          clusters: [
            {
              filePath: 'src/array/alphabetical.ts',
              startLine: 12,
              endLine: 18,
              mutants: [
                {
                  id: 'm1',
                  filePath: 'src/array/alphabetical.ts',
                  mutatorName: 'EqualityOperator',
                  original: 'a < b',
                  replacement: 'a <= b',
                  status: 'Survived',
                  location: { start: { line: 14, column: 1 }, end: { line: 14, column: 6 } },
                },
                {
                  id: 'm2',
                  filePath: 'src/array/alphabetical.ts',
                  mutatorName: 'ConditionalExpression',
                  original: 'a > b',
                  replacement: 'false',
                  status: 'Survived',
                  location: { start: { line: 16, column: 1 }, end: { line: 16, column: 6 } },
                },
              ],
            },
          ],
          attempts: 1,
          revision: 3,
          commitSha: 'abc1234',
          statusCounts: { total: 12, killed: 10, survived: 2, noCoverage: 0, timeout: 0, compileError: 0, ignored: 0 },
          createdAt: '2026-12-17T00:00:00.000Z',
          updatedAt: '2026-12-17T00:45:00.000Z',
          surgeonState: {
            clusters: {
              'cluster-1': {
                clusterKey: 'cluster-1',
                testPath: 'src/tests/array/alphabetical.test.ts',
                attempts: 1,
                verified: true,
                commitSha: 'abc1234',
                verifiedEvidence: {
                  killedMutants: [
                    { id: 'm1', mutatorName: 'EqualityOperator', line: 14, replacement: 'a <= b' },
                    { id: 'm2', mutatorName: 'ConditionalExpression', line: 16, replacement: 'false' },
                  ],
                  vitestSummary: '14 passed (14)',
                  qualityGatePassed: true,
                  qualityGateSummary: 'Sonar way: PASSED (0 new issues)',
                  diffHash: 'sha256:deadbeef',
                },
                attemptRecords: [
                  {
                    attempt: 1,
                    sessionId: 'sess_live_001',
                    usage: {
                      status: 'measured',
                      inputTokens: 1200,
                      outputTokens: 320,
                      reasoningOutputTokens: 80,
                      estimatedUsdMicros: 4200,
                    },
                    outcomeStatus: 'completed',
                  },
                ],
              },
            },
          },
        },
        'src/number/clamp.ts': {
          id: 'src/number/clamp.ts',
          state: 'NO_ACTIONABLE',
          clusters: [],
          attempts: 0,
          revision: 2,
          statusCounts: { total: 8, killed: 8, survived: 0, noCoverage: 0, timeout: 0, compileError: 0, ignored: 0 },
          triageHandoff: { reason: '0 survived mutants' },
          createdAt: '2026-12-17T00:00:00.000Z',
          updatedAt: '2026-12-17T01:00:00.000Z',
        },
      },
    };

    const data = buildMorningReportData({
      checkpoint,
      liveProvenance: true,
      now: FIXED_NOW,
    });

    const md1 = renderMorningReportMarkdown(data);
    const md2 = renderMorningReportMarkdown(data);
    const html1 = renderMorningReportHtml(data);
    const html2 = renderMorningReportHtml(data);

    expect(md1).toBe(md2);
    expect(html1).toBe(html2);

    // Headline and readable labels
    expect(md1).toContain('# Stryker Nightshift — Morning Report');
    expect(md1).toContain('No shards require human attention; 1 verified \\(2 mutants killed across 1 commit\\), and 1 already covered.');
    expect(md1).toContain('Execution Boundary (Live Run)');
    expect(md1).toContain('Quality Gate | Passed');
    expect(md1).toContain('No baseline token comparison recorded');
    expect(md1).not.toContain('unknown (unknown)');
    expect(md1).not.toContain('90.00% (measured)');
    expect(md1).toContain('Measured Score (Before) | 90.00%');
    expect(md1).toContain('Measured Score (After) | Not measured');
    expect(md1).toContain('Projected Score (After) | 100.00%');
    expect(md1).toContain('Total Cost (USD) | $0.0042');
    expect(md1).toContain('<code>abc1234</code>');
    expect(md1).toContain('Dec 17, 2026');
    expect(md1).toContain('## Already Covered (No Actionable Mutants)');

    expect(html1).toContain('<!DOCTYPE html>');
    expect(html1).toContain('Content-Security-Policy');
    expect(html1).toContain('prefers-color-scheme: light');
    expect(html1).toContain('id="theme-toggle"');
    expect(html1).toContain('Live Run');
    expect(html1).toContain('Quality Gate: Passed');
    expect(html1).toContain('No baseline token comparison recorded');
    expect(html1).not.toContain('unknown (unknown)');
    expect(html1).toContain('90.00%');
    expect(html1).toContain('100.00%');
    expect(html1).toContain('$0.0042');
    expect(html1).toContain('ts-nowrap');
    expect(html1).toContain('<details>');
    expect(html1).toContain('#0b0f17');
    expect(html1).toContain('#111827');
    expect(html1).toContain('Module Mutation Scores');
    expect(html1).toContain('role="progressbar"');
    expect(html1).toContain('src/array');
    expect(html1).toContain('Mutant Diff');
    expect(html1).toContain('New Test Diff');
    expect(html1).toContain('id="play-briefing"');
    expect(html1).toContain('speechSynthesis');
    expect(html1).toContain('data-filter="verified"');
    expect(html1).toContain('data-filter="deferred"');
    expect(html1).toContain('data-filter="equivalent"');
    expect(html1).toContain('data-filter="recovery"');
  });

  it('omits unsupported projection when verified kills lack baseline identity matches', () => {
    const checkpoint: NightshiftCheckpoint = {
      version: 1,
      repoPath: '/tmp/repo',
      createdAt: '2026-12-17T00:00:00.000Z',
      updatedAt: '2026-12-17T01:00:00.000Z',
      shards: {
        'src/a.ts': {
          id: 'src/a.ts',
          state: 'VERIFIED',
          clusters: [], // No baseline mutant identities
          attempts: 1,
          commitSha: 'sha_a',
          statusCounts: { total: 10, killed: 8, survived: 2, noCoverage: 0, timeout: 0, compileError: 0, ignored: 0 },
          createdAt: '2026-12-17T00:00:00.000Z',
          updatedAt: '2026-12-17T01:00:00.000Z',
          surgeonState: {
            clusters: {
              k1: {
                clusterKey: 'k1',
                testPath: 'tests/a.test.ts',
                attempts: 1,
                verified: true,
                commitSha: 'sha_a',
                verifiedEvidence: {
                  killedMutants: [{ id: 'm1', mutatorName: 'BooleanLiteral', line: 5, replacement: 'false' }],
                  vitestSummary: 'passed',
                  qualityGatePassed: true,
                  qualityGateSummary: 'PASSED',
                  diffHash: 'h1',
                },
              },
            },
          },
        },
      },
    };

    const data = buildMorningReportData({ checkpoint, now: FIXED_NOW });
    const md = renderMorningReportMarkdown(data);
    const html = renderMorningReportHtml(data);

    expect(md).toContain('Not projected — Verified kills could not be matched to baseline mutant identities; unsupported projection omitted.');
    expect(html).toContain('Not projected');
    expect(html).toContain('Verified kills could not be matched to baseline mutant identities; unsupported projection omitted.');
  });

  it('places human attention first, separates no-actionable, and avoids duplicated state/category', () => {
    const checkpoint: NightshiftCheckpoint = {
      version: 1,
      repoPath: '/tmp/repo',
      createdAt: '2026-12-17T01:00:00.000Z',
      updatedAt: '2026-12-17T01:20:00.000Z',
      shards: {
        'src/z_noop.ts': {
          id: 'src/z_noop.ts',
          state: 'NO_ACTIONABLE',
          clusters: [],
          attempts: 0,
          createdAt: '2026-12-17T01:00:00.000Z',
          updatedAt: '2026-12-17T01:05:00.000Z',
        },
        'src/b_equiv.ts': {
          id: 'src/b_equiv.ts',
          state: 'EQUIVALENT_SKIP',
          clusters: [],
          attempts: 0,
          triageHandoff: { reason: 'Equivalent branch' },
          createdAt: '2026-12-17T01:00:00.000Z',
          updatedAt: '2026-12-17T01:06:00.000Z',
        },
        'src/c_incomplete.ts': {
          id: 'src/c_incomplete.ts',
          state: 'PATCHING',
          clusters: [],
          attempts: 1,
          createdAt: '2026-12-17T01:00:00.000Z',
          updatedAt: '2026-12-17T01:10:00.000Z',
          surgeonState: {
            attempt: 1,
            usage: { status: 'unknown', reason: 'interrupted' },
          },
        },
        'src/a_deferred.ts': {
          id: 'src/a_deferred.ts',
          state: 'DEFERRED_TO_HUMAN',
          clusters: [],
          attempts: 2,
          statusCounts: { total: 10, killed: 5, survived: 5, noCoverage: 0, timeout: 0, compileError: 0, ignored: 0 },
          lastError: 'MAX_RETRIES_EXCEEDED',
          createdAt: '2026-12-17T01:00:00.000Z',
          updatedAt: '2026-12-17T01:20:00.000Z',
          surgeonState: {
            attempt: 2,
            usage: {
              status: 'measured',
              inputTokens: 500,
              outputTokens: 100,
              reasoningOutputTokens: 0,
              estimatedUsdMicros: 1500,
            },
          },
        },
      },
    };

    const data = buildMorningReportData({ checkpoint, now: FIXED_NOW });
    const md = renderMorningReportMarkdown(data);
    const html = renderMorningReportHtml(data);

    expect(md).toContain('Shift incomplete: 3 shards need attention');
    expect(md).toContain('50.00% (partial)');
    expect(md).toContain('partial (1 measured, 2 unknown attempts)');

    // Human attention section appears before Verified Commits and Already Covered
    const idxHumanSection = md.indexOf('## Needs Human Attention');
    const idxCommitsSection = md.indexOf('## Verified Commits & Mutant Evidence');
    const idxCoveredSection = md.indexOf('## Already Covered (No Actionable Mutants)');
    expect(idxHumanSection).toBeLessThan(idxCommitsSection);
    expect(idxCommitsSection).toBeLessThan(idxCoveredSection);

    // Order within Needs Human Attention: DEFERRED -> INCOMPLETE -> EQUIVALENT
    const idxDeferred = md.indexOf('src/a_deferred.ts');
    const idxIncomplete = md.indexOf('src/c_incomplete.ts');
    const idxEquiv = md.indexOf('src/b_equiv.ts');
    expect(idxDeferred).toBeLessThan(idxIncomplete);
    expect(idxIncomplete).toBeLessThan(idxEquiv);

    // No duplicated state/category columns
    expect(md).not.toContain('DEFERRED_TO_HUMAN` | `DEFERRED_TO_HUMAN');
    expect(html).toContain('Needs Review');
    expect(html).toContain('Incomplete (patching)');
    expect(html).toContain('Equivalent Mutant');
    expect(html).toContain('Copy Tirion Resume Command');
    expect(html).toContain('data-copy-cmd=');
  });

  it('handles empty and legacy inputs without inventing scores or costs', () => {
    const emptyData = buildMorningReportData({ checkpoint: null, now: FIXED_NOW });
    const emptyMd = renderMorningReportMarkdown(emptyData);
    const emptyHtml = renderMorningReportHtml(emptyData);

    expect(emptyMd).toContain('No shards were processed in this shift.');
    expect(emptyMd).toContain('_No shards recorded in this shift._');
    expect(emptyMd).toContain('_No verified commits recorded._');
    expect(emptyMd).toContain('_No crash-recovery events recorded._');
    expect(emptyMd).not.toContain('unknown (unknown)');
    expect(emptyHtml).toContain('No shards recorded in this shift.');
    expect(emptyHtml).toContain('No verified commits recorded.');
    expect(emptyHtml).not.toContain('unknown (unknown)');

    const legacyCheckpoint: NightshiftCheckpoint = {
      version: 1,
      repoPath: '/tmp/legacy',
      createdAt: '2026-12-17T02:00:00.000Z',
      updatedAt: '2026-12-17T02:05:00.000Z',
      shards: {
        'src/legacy.ts': {
          id: 'src/legacy.ts',
          state: 'TRIAGED',
          clusters: [],
          attempts: 0,
          createdAt: '2026-12-17T02:00:00.000Z',
          updatedAt: '2026-12-17T02:05:00.000Z',
        },
      },
    };
    const legacyData = buildMorningReportData({ checkpoint: legacyCheckpoint, now: FIXED_NOW });
    const legacyMd = renderMorningReportMarkdown(legacyData);
    const legacyHtml = renderMorningReportHtml(legacyData);

    expect(legacyMd).toContain('Not measured');
    expect(legacyHtml).toContain('Not measured');
    expect(legacyMd).toContain('Incomplete \\(triaged\\)');
  });

  it('preserves explicit simulated boundary labels and recovery timeline', () => {
    const rawLog = [
      JSON.stringify({
        timestamp: '2026-12-17T03:01:00.000Z',
        level: 'warn',
        event: 'shard-left-for-recovery',
        shard: 'src/sim.ts',
        message: 'SIGKILL simulated interruption',
      }),
      JSON.stringify({
        timestamp: '2026-12-17T03:02:00.000Z',
        level: 'info',
        event: 'recovery-inventory',
        message: 'Resumed in simulated harness',
      }),
      JSON.stringify({
        timestamp: '2026-12-17T03:02:05.000Z',
        level: 'info',
        event: 'shard-skip-terminal',
        shard: 'src/done.ts',
        message: 'Skipped terminal shard',
      }),
    ].join('\n');

    const data = buildMorningReportData({
      checkpoint: null,
      rawLogText: rawLog,
      simulationMode: true,
      now: FIXED_NOW,
    });

    const md = renderMorningReportMarkdown(data);
    const html = renderMorningReportHtml(data);

    expect(md).toContain('Execution Boundary (Simulated Run)');
    expect(md).toContain('Dec 17, 2026');
    expect(md).toContain('shard-skip-terminal');
    expect(html).toContain('Simulated Run');
    expect(html).toContain('SIGKILL simulated interruption');
  });

  it('escapes dynamic content, neutralizes active markup/links, and redacts secrets', () => {
    const env = {
      SONAR_TOKEN: 'secret-sonar-token-999',
      TIRION_API_KEY: 'secret-tirion-key-888',
    };
    const maliciousCheckpoint: NightshiftCheckpoint = {
      version: 1,
      repoPath: '/tmp/<script>alert(1)</script>',
      createdAt: '2026-12-17T04:00:00.000Z',
      updatedAt: '2026-12-17T04:10:00.000Z',
      shards: {
        'src/evil|pipe`.ts': {
          id: 'src/evil|pipe`.ts',
          state: 'DEFERRED_TO_HUMAN',
          clusters: [],
          attempts: 1,
          lastError:
            'Failed with [phish](https://evil.example/steal) and <img src=x onerror=alert(1)> token=secret-sonar-token-999 and javascript:alert(2)',
          createdAt: '2026-12-17T04:00:00.000Z',
          updatedAt: '2026-12-17T04:10:00.000Z',
          surgeonState: {
            attempt: 1,
            sessionId: 'sess_secret-tirion-key-888',
            usage: { status: 'unknown', reason: 'leak secret-tirion-key-888' },
          },
        },
      },
    };

    const data = buildMorningReportData({
      checkpoint: maliciousCheckpoint,
      env,
      now: FIXED_NOW,
    });

    const md = renderMorningReportMarkdown(data, { env });
    const html = renderMorningReportHtml(data, { env });

    expect(md).not.toContain('secret-sonar-token-999');
    expect(md).not.toContain('secret-tirion-key-888');
    expect(html).not.toContain('secret-sonar-token-999');
    expect(html).not.toContain('secret-tirion-key-888');
    expect(md).toContain('[REDACTED]');
    expect(html).toContain('[REDACTED]');

    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).not.toContain('<img src=x');
    expect(html).not.toContain('<a ');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');

    expect(md).not.toContain('<script>alert(1)</script>');
    expect(md).not.toContain('<img src=x');
    expect(md).not.toContain('[phish](https://evil.example/steal)');
    expect(md).not.toContain('https://evil.example');
    expect(md).not.toContain('javascript:alert(2)');
    expect(md).toContain('https&#58;//evil.example/steal');
    expect(md).toContain('javascript&#58;alert\\(2\\)');
    expect(md).toContain('src/evil&#124;pipe`.ts');
  });

  it('writes reports atomically to temp paths, replaces existing outputs cleanly, and exposes default paths', async () => {
    expect(DEFAULT_MORNING_REPORT_MD_PATH).toBe('runs/morning-report.md');
    expect(DEFAULT_MORNING_REPORT_HTML_PATH).toBe('runs/morning-report.html');

    const mdPath = join(tempDir, 'nested', 'morning-report.md');
    const htmlPath = join(tempDir, 'nested', 'morning-report.html');
    const statePath = join(tempDir, 'state.json');
    const logPath = join(tempDir, 'night-shift.log');

    await writeFile(
      statePath,
      JSON.stringify({
        version: 1,
        repoPath: '/tmp/sample',
        createdAt: '2026-12-17T05:00:00.000Z',
        updatedAt: '2026-12-17T05:05:00.000Z',
        shards: {},
      }),
      'utf8',
    );
    await writeFile(logPath, '', 'utf8');

    const first = await generateMorningReport({
      statePath,
      logPath,
      markdownPath: mdPath,
      htmlPath,
      simulationMode: true,
      now: FIXED_NOW,
    });
    expect(await readFile(mdPath, 'utf8')).toBe(first.markdown);
    expect(await readFile(htmlPath, 'utf8')).toBe(first.html);

    const second = await writeMorningReportFiles(
      buildMorningReportData({ checkpoint: null, liveProvenance: false, now: FIXED_NOW }),
      { markdownPath: mdPath, htmlPath },
    );

    expect(await readFile(mdPath, 'utf8')).toBe(second.markdown);
    expect(await readFile(htmlPath, 'utf8')).toBe(second.html);
    expect(second.markdown).not.toContain('Execution Boundary (Simulated Run)');

    const entries = await readdir(join(tempDir, 'nested'));
    expect(entries.sort()).toEqual(['morning-report.html', 'morning-report.md']);
  });
});
