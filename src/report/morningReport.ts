import { randomUUID } from 'node:crypto';
import { mkdir, open, rename, unlink } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { loadMorningReportData, type MorningReportData } from './evidence.js';
import { renderMorningReportHtml } from './htmlRenderer.js';
import { renderMorningReportMarkdown } from './markdownRenderer.js';
import { DEFAULT_PR_SUMMARY_PATH, renderPrSummaryMarkdown } from './prSummary.js';

export const DEFAULT_MORNING_REPORT_MD_PATH = 'runs/morning-report.md';
export const DEFAULT_MORNING_REPORT_HTML_PATH = 'runs/morning-report.html';
export { DEFAULT_PR_SUMMARY_PATH, renderPrSummaryMarkdown };

export interface RenderMorningReportOptions {
  env?: NodeJS.ProcessEnv;
}

export interface WriteMorningReportOptions extends RenderMorningReportOptions {
  markdownPath?: string;
  htmlPath?: string;
  prSummaryPath?: string;
}

export interface WriteMorningReportResult {
  markdownPath: string;
  htmlPath: string;
  markdown: string;
  html: string;
  prSummaryPath?: string;
  prSummary?: string;
}

export type GenerateMorningReportOptions = Parameters<typeof loadMorningReportData>[0] & WriteMorningReportOptions;

export { renderMorningReportHtml, renderMorningReportMarkdown };

async function writeFileAtomic(targetPath: string, content: string): Promise<string> {
  const resolved = resolve(targetPath);
  await mkdir(dirname(resolved), { recursive: true });
  const tmpPath = `${resolved}.${randomUUID()}.tmp`;
  const handle = await open(tmpPath, 'wx', 0o644);
  try {
    try {
      await handle.writeFile(content, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(tmpPath, resolved);
  } catch (error) {
    await unlink(tmpPath).catch(() => undefined);
    throw error;
  }
  return resolved;
}

export async function writeMorningReportFiles(
  data: MorningReportData,
  options: WriteMorningReportOptions = {},
): Promise<WriteMorningReportResult> {
  const markdown = renderMorningReportMarkdown(data, { env: options.env });
  const html = renderMorningReportHtml(data, { env: options.env });
  const writes: Array<Promise<string>> = [
    writeFileAtomic(options.markdownPath ?? DEFAULT_MORNING_REPORT_MD_PATH, markdown),
    writeFileAtomic(options.htmlPath ?? DEFAULT_MORNING_REPORT_HTML_PATH, html),
  ];
  let prSummary: string | undefined;
  if (options.prSummaryPath !== undefined) {
    prSummary = renderPrSummaryMarkdown(data, { env: options.env });
    writes.push(writeFileAtomic(options.prSummaryPath, prSummary));
  }
  const [markdownPath, htmlPath, prSummaryPath] = await Promise.all(writes);
  return {
    markdownPath: markdownPath!,
    htmlPath: htmlPath!,
    markdown,
    html,
    ...(prSummaryPath !== undefined ? { prSummaryPath, prSummary } : {}),
  };
}

export async function generateMorningReport(
  options: GenerateMorningReportOptions = {},
): Promise<WriteMorningReportResult & { data: MorningReportData }> {
  const data = await loadMorningReportData(options);
  const written = await writeMorningReportFiles(data, {
    markdownPath: options.markdownPath,
    htmlPath: options.htmlPath,
    ...(options.prSummaryPath !== undefined ? { prSummaryPath: options.prSummaryPath } : {}),
    env: options.env,
  });
  return { ...written, data };
}
