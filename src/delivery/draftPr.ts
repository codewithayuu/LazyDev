import { Octokit } from '@octokit/rest';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { INTEGRATION_BRANCH } from '../git/worktree.js';
import { escapeMarkdownText } from '../report/sanitize.js';
import type { DiskArtifactRef } from '../state/checkpoint.js';
import { writeAtomicJson } from '../utils/atomicJson.js';
import { safeCall } from '../utils/safeCall.js';
import { redactSecrets } from '../workers/tirionWorker.js';
import { sanitizeSafeUrl, type AutopsySummary } from './autopsy.js';

const execFileAsync = promisify(execFile);

export const DRAFT_PR_FILENAME = 'draft-pr.json';
const FORBIDDEN_HEAD_BRANCHES = new Set(['main', 'master']);
const DEFAULT_API_TIMEOUT_MS = 30_000;
const GIT_SHA_RE = /^[0-9a-f]{40}$/i;

export interface OctokitPullRepoOwner {
  login?: string;
}

export interface OctokitPullSummary {
  number: number;
  html_url: string;
  state: string;
  draft?: boolean;
  head?: {
    ref?: string;
    sha?: string;
    repo?: { owner?: OctokitPullRepoOwner | null } | null;
    user?: OctokitPullRepoOwner | null;
  };
  base?: {
    ref?: string;
    sha?: string;
    repo?: { owner?: OctokitPullRepoOwner | null } | null;
  };
}

export interface OctokitPullsApi {
  list(params: {
    owner: string;
    repo: string;
    head?: string;
    base?: string;
    state?: 'open' | 'closed' | 'all';
    per_page?: number;
  }): Promise<{ data: OctokitPullSummary[] }>;
  create(params: {
    owner: string;
    repo: string;
    title: string;
    head: string;
    base: string;
    body: string;
    draft: boolean;
  }): Promise<{ data: OctokitPullSummary }>;
  update(params: {
    owner: string;
    repo: string;
    pull_number: number;
    title?: string;
    body?: string;
    state?: 'open' | 'closed';
  }): Promise<{ data: OctokitPullSummary }>;
}

export interface OctokitClient {
  pulls?: OctokitPullsApi;
  rest?: { pulls: OctokitPullsApi };
}

export interface PersistedDraftPrReceipt {
  version: 1;
  runId: string;
  owner: string;
  repo: string;
  headBranch: string;
  baseBranch: string;
  headSha?: string;
  prNumber: number;
  htmlUrl: string;
  draft: true;
  action: 'created' | 'updated';
  bodySha256: string;
  deliveredAt: string;
}

export interface DeliverDraftPrOptions {
  runId: string;
  runsRoot?: string;
  repoPath?: string;
  owner: string;
  repo: string;
  headBranch: string;
  baseBranch?: string;
  expectedIntegrationBranch?: string;
  expectedHeadSha?: string;
  remoteName?: string;
  publishFeatureBranch?: boolean;
  evidenceBaseUrl?: string;
  summary: AutopsySummary;
  octokit?: OctokitClient;
  githubToken?: string;
  apiBaseUrl?: string;
  fetchFn?: typeof fetch;
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
  timeoutMs?: number;
  existingDraftPrRef?: DiskArtifactRef;
}

export type DeliverDraftPrResult =
  | {
      ok: true;
      action: 'created' | 'updated' | 'skipped_idempotent';
      prNumber: number;
      htmlUrl: string;
      headSha?: string;
      ref: DiskArtifactRef;
    }
  | {
      ok: false;
      error: string;
    };

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function normalizeApiBaseUrl(raw?: string): string | undefined {
  if (!raw) return undefined;
  let base = raw.trim();
  while (base.endsWith('/')) {
    base = base.slice(0, -1);
  }
  return base.length > 0 ? base : undefined;
}

function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === '/') {
    end -= 1;
  }
  return value.slice(0, end);
}

function normalizeEvidenceBaseUrl(raw?: string): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) {
    const safe = sanitizeSafeUrl(trimmed);
    return safe ? trimTrailingSlashes(safe) : undefined;
  }
  return trimTrailingSlashes(trimmed);
}

function resolvePullsApi(options: DeliverDraftPrOptions): OctokitPullsApi {
  const injected = options.octokit?.rest?.pulls ?? options.octokit?.pulls;
  if (injected) return injected;

  const token = options.githubToken ?? options.env?.GITHUB_TOKEN ?? options.env?.GH_TOKEN;
  if (!token) {
    throw new Error('Missing GitHub token or injected Octokit client for Draft PR delivery');
  }
  const baseUrl = normalizeApiBaseUrl(options.apiBaseUrl);
  const client = new Octokit({
    auth: token,
    ...(baseUrl ? { baseUrl } : {}),
    ...(options.fetchFn ? { request: { fetch: options.fetchFn } } : {}),
  });
  return client.rest.pulls;
}

async function runGit(repoPath: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd: repoPath, encoding: 'utf8' });
  return stdout.trim();
}

export function remoteMatchesOwnerRepo(remoteUrl: string, owner: string, repo: string): boolean {
  const slashed = trimTrailingSlashes(remoteUrl.trim().replaceAll('\\', '/'));
  const normalized = slashed.toLowerCase().endsWith('.git') ? slashed.slice(0, -4) : slashed;
  const expectedSlug = `${owner}/${repo}`;
  if (normalized.endsWith(`/${expectedSlug}`)) return true;
  if (normalized.endsWith(`:${expectedSlug}`)) return true;
  return false;
}

function sanitizeRemoteUrlForLog(rawUrl: string, env?: NodeJS.ProcessEnv): string {
  const trimmed = rawUrl.trim();
  try {
    const parsed = new URL(trimmed);
    if (parsed.username || parsed.password) {
      parsed.username = '';
      parsed.password = '';
    }
    return redactSecrets(parsed.toString(), env);
  } catch {
    return redactSecrets(trimmed.replace(/\/\/[^/@]+@/g, '//***@'), env);
  }
}

async function getRemoteUrls(repoPath: string, remoteName: string, push: boolean): Promise<string[]> {
  const args = push
    ? ['remote', 'get-url', '--push', '--all', remoteName]
    : ['remote', 'get-url', '--all', remoteName];
  const out = await runGit(repoPath, args);
  return out
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

async function assertRemoteMatchesOwnerRepo(
  repoPath: string,
  remoteName: string,
  owner: string,
  repo: string,
  env?: NodeJS.ProcessEnv,
): Promise<void> {
  const [fetchUrls, pushUrls] = await Promise.all([
    getRemoteUrls(repoPath, remoteName, false),
    getRemoteUrls(repoPath, remoteName, true),
  ]);
  if (fetchUrls.length === 0 || pushUrls.length === 0) {
    throw new Error(`Configured remote "${remoteName}" is missing fetch or push URL`);
  }
  for (const url of [...fetchUrls, ...pushUrls]) {
    if (!remoteMatchesOwnerRepo(url, owner, repo)) {
      throw new Error(
        `Configured remote "${remoteName}" (${sanitizeRemoteUrlForLog(url, env)}) does not match ${owner}/${repo}`,
      );
    }
  }
}

async function resolveLocalFeatureHeadSha(repoPath: string, headBranch: string): Promise<string> {
  const sha = await runGit(repoPath, ['rev-parse', '--verify', `refs/heads/${headBranch}`]);
  if (!GIT_SHA_RE.test(sha)) {
    throw new Error(`Invalid local head SHA for branch "${headBranch}": "${sha}"`);
  }
  return sha;
}

async function fetchRemoteBranchSha(
  repoPath: string,
  remoteName: string,
  headBranch: string,
): Promise<string | undefined> {
  const out = await runGit(repoPath, ['ls-remote', '--heads', remoteName, `refs/heads/${headBranch}`]);
  if (!out) return undefined;
  const firstToken = out.split(/\s+/)[0]?.trim();
  if (!firstToken || !GIT_SHA_RE.test(firstToken)) {
    throw new Error(`Invalid remote SHA returned for "${headBranch}": "${out}"`);
  }
  return firstToken;
}

async function ensureRemoteFastForwardPublish(input: {
  repoPath: string;
  remoteName: string;
  headBranch: string;
  localHeadSha: string;
  remoteHeadSha?: string;
}): Promise<void> {
  if (FORBIDDEN_HEAD_BRANCHES.has(input.headBranch)) {
    throw new Error(`Refusing push to forbidden branch "${input.headBranch}"`);
  }
  if (!GIT_SHA_RE.test(input.localHeadSha)) {
    throw new Error(`Refusing push with non-SHA refspec "${input.localHeadSha}"`);
  }
  if (input.remoteHeadSha) {
    try {
      await runGit(input.repoPath, ['merge-base', '--is-ancestor', input.remoteHeadSha, input.localHeadSha]);
    } catch {
      throw new Error(
        `Refusing non-fast-forward push: remote "${input.headBranch}" (${input.remoteHeadSha}) is not an ancestor of ${input.localHeadSha}`,
      );
    }
  }
  await runGit(input.repoPath, [
    'push',
    input.remoteName,
    `${input.localHeadSha}:refs/heads/${input.headBranch}`,
  ]);
  const updatedSha = await fetchRemoteBranchSha(input.repoPath, input.remoteName, input.headBranch);
  if (updatedSha !== input.localHeadSha) {
    throw new Error(
      `Remote SHA verification failed after push: expected ${input.localHeadSha}, got ${updatedSha ?? 'missing'}`,
    );
  }
}

async function verifyAndPublishFeatureBranch(
  options: DeliverDraftPrOptions,
  headBranch: string,
  expectedHeadSha: string,
): Promise<string> {
  if (!options.repoPath) {
    return expectedHeadSha;
  }
  const remoteName = options.remoteName ?? 'origin';
  await assertRemoteMatchesOwnerRepo(options.repoPath, remoteName, options.owner, options.repo, options.env);
  const remoteHeadSha = await fetchRemoteBranchSha(options.repoPath, remoteName, headBranch);
  if (remoteHeadSha === expectedHeadSha) {
    return expectedHeadSha;
  }
  if (!options.publishFeatureBranch) {
    throw new Error(
      `Remote branch "${headBranch}" SHA (${remoteHeadSha ?? 'missing'}) does not match verified local SHA ${expectedHeadSha}; opt in with publishFeatureBranch to fast-forward`,
    );
  }
  await ensureRemoteFastForwardPublish({
    repoPath: options.repoPath,
    remoteName,
    headBranch,
    localHeadSha: expectedHeadSha,
    remoteHeadSha,
  });
  return expectedHeadSha;
}

function resolveResponseOwner(pr: OctokitPullSummary): string | undefined {
  return pr.base?.repo?.owner?.login ?? pr.head?.repo?.owner?.login ?? pr.head?.user?.login;
}

function validatePullResponse(
  pr: OctokitPullSummary,
  expected: { owner: string; headBranch: string; baseBranch: string; verifiedHeadSha?: string },
): void {
  if (pr.state !== 'open') {
    throw new Error(`Refusing Draft PR: PR #${pr.number} state is "${pr.state}", expected "open"`);
  }
  if (pr.draft !== true) {
    throw new Error(`Refusing Draft PR: PR #${pr.number} is not a draft`);
  }
  if (pr.head?.ref !== expected.headBranch) {
    throw new Error(`Refusing Draft PR: PR #${pr.number} head "${pr.head?.ref ?? 'unknown'}" !== "${expected.headBranch}"`);
  }
  if (pr.base?.ref !== expected.baseBranch) {
    throw new Error(`Refusing Draft PR: PR #${pr.number} base "${pr.base?.ref ?? 'unknown'}" !== "${expected.baseBranch}"`);
  }
  const responseOwner = resolveResponseOwner(pr);
  if (responseOwner !== expected.owner) {
    throw new Error(
      `Refusing Draft PR: PR #${pr.number} owner "${responseOwner ?? 'unknown'}" !== "${expected.owner}"`,
    );
  }
  if (!pr.head?.sha) {
    throw new Error(`Refusing Draft PR: PR #${pr.number} missing head SHA`);
  }
  if (expected.verifiedHeadSha && pr.head.sha !== expected.verifiedHeadSha) {
    throw new Error(
      `Refusing Draft PR: PR #${pr.number} head SHA "${pr.head.sha}" !== verified SHA "${expected.verifiedHeadSha}"`,
    );
  }
}

export function buildDraftPrTitle(summary: AutopsySummary, env?: NodeJS.ProcessEnv): string {
  const kills = summary.receipt.devKills;
  const tests = summary.evidence.acceptedTests.length;
  const raw = kills > 0
    ? `chore(tests): Nightshift kills ${kills} mutants across ${tests} verified shards`
    : `chore(tests): Nightshift shift report (${summary.runId})`;
  return redactSecrets(raw, env);
}

function buildEvidenceLinks(
  summary: AutopsySummary,
  evidenceBaseUrl?: string,
): string[] {
  const base = normalizeEvidenceBaseUrl(evidenceBaseUrl);
  const runSegment = `runs/${encodeURIComponent(summary.runId)}`;
  const prefix = base ? `${base}/${runSegment}` : runSegment;
  const links = [
    `- [Autopsy HTML](${prefix}/night-shift-autopsy.html)`,
    `- [Verification Evidence](${prefix}/verification-evidence.json)`,
    `- [Morning Report (Markdown)](${prefix}/morning-report.md)`,
    `- [Nightshift Log](${prefix}/night-shift.log)`,
  ];
  const sonarUrl = sanitizeSafeUrl(summary.links.sonarUrl);
  if (sonarUrl) {
    links.push(`- [SonarQube Overview](${sonarUrl})`);
  }
  return links;
}

export function buildDraftPrMarkdown(
  summary: AutopsySummary,
  options: {
    headBranch: string;
    baseBranch: string;
    evidenceBaseUrl?: string;
    env?: NodeJS.ProcessEnv;
  },
): string {
  const env = options.env;
  const r = summary.receipt;
  const holdout = r.blindHoldoutPercent === null ? 'N/A' : `${r.blindHoldoutPercent.toFixed(1)}%`;
  const lines: string[] = [
    `# Stryker Nightshift Draft PR (\`${escapeMarkdownText(summary.runId, env)}\`)`,
    '',
    `- **Branch:** \`${escapeMarkdownText(options.headBranch, env)}\` -> \`${escapeMarkdownText(options.baseBranch, env)}\``,
    `- **Duration:** ${escapeMarkdownText(r.durationLabel, env)}`,
    `- **Dev Kills:** ${r.devKills}`,
    `- **Blind Holdout:** ${holdout}`,
    `- **Historical Bugs Caught:** ${r.historicalBugsCaught}`,
    `- **Cheats Blocked:** ${r.cheatsBlocked}`,
    `- **Cost:** ${r.costUsd === null ? 'N/A' : `$${r.costUsd.toFixed(4)}`}`,
    `- **Sonar QG:** ${r.sonarQualityGate}${r.sonarAnalysisId ? ` (\`${escapeMarkdownText(r.sonarAnalysisId, env)}\`)` : ''}`,
    '',
    '## Verified Evidence',
  ];

  if (summary.evidence.acceptedTests.length === 0) {
    lines.push('- No accepted tests recorded.');
  } else {
    for (const item of summary.evidence.acceptedTests) {
      lines.push(
        `- \`${escapeMarkdownText(item.shardId, env)}\` -> \`${escapeMarkdownText(item.testPath, env)}\` (\`${escapeMarkdownText(item.commitSha.slice(0, 8), env)}\`, ${item.devMutantsKilled.length} dev kills, holdout ${item.holdoutKilled}/${item.holdoutTotal})`,
      );
    }
  }

  lines.push('', '## Evidence Links', ...buildEvidenceLinks(summary, options.evidenceBaseUrl));
  lines.push('', '_Auto-merge is disabled by policy; human review required._', '');
  return redactSecrets(lines.join('\n'), env);
}

async function loadMatchingReceipt(input: {
  receiptPath: string;
  expectedRef: DiskArtifactRef | undefined;
  owner: string;
  repo: string;
  headBranch: string;
  baseBranch: string;
  headSha: string;
  bodySha256: string;
}): Promise<PersistedDraftPrReceipt | undefined> {
  if (!input.expectedRef) return undefined;
  try {
    const raw = await readFile(input.receiptPath, 'utf8');
    const bytes = Buffer.byteLength(raw, 'utf8');
    if (input.expectedRef.bytes !== undefined && bytes !== input.expectedRef.bytes) return undefined;
    if (sha256Hex(raw) !== input.expectedRef.sha256) return undefined;
    const parsed = JSON.parse(raw) as PersistedDraftPrReceipt;
    if (
      parsed.owner === input.owner &&
      parsed.repo === input.repo &&
      parsed.headBranch === input.headBranch &&
      parsed.baseBranch === input.baseBranch &&
      parsed.draft === true &&
      parsed.bodySha256 === input.bodySha256 &&
      parsed.headSha === input.headSha &&
      typeof parsed.prNumber === 'number' &&
      typeof parsed.htmlUrl === 'string'
    ) {
      return parsed;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

async function upsertDraftPrViaOctokit(
  options: DeliverDraftPrOptions,
  params: {
    headBranch: string;
    baseBranch: string;
    title: string;
    body: string;
    verifiedHeadSha?: string;
  },
): Promise<{ action: 'created' | 'updated'; pr: OctokitPullSummary }> {
  const pulls = resolvePullsApi(options);
  const listRes = await pulls.list({
    owner: options.owner,
    repo: options.repo,
    head: `${options.owner}:${params.headBranch}`,
    state: 'open',
    per_page: 20,
  });

  const matchingBase = listRes.data.find(
    (pr) =>
      pr.state === 'open' &&
      pr.head?.ref === params.headBranch &&
      pr.base?.ref === params.baseBranch,
  );
  if (matchingBase) {
    if (matchingBase.draft !== true) {
      throw new Error(`Refusing Draft PR: existing open PR #${matchingBase.number} is not a draft`);
    }
    if (!matchingBase.head?.sha || matchingBase.head.sha !== params.verifiedHeadSha) {
      throw new Error(
        `Refusing Draft PR: existing PR #${matchingBase.number} head SHA "${matchingBase.head?.sha ?? 'missing'}" !== verified SHA "${params.verifiedHeadSha ?? 'missing'}"`,
      );
    }
    const existingOwner = resolveResponseOwner(matchingBase);
    if (existingOwner && existingOwner !== options.owner) {
      throw new Error(
        `Refusing Draft PR: existing PR #${matchingBase.number} owner "${existingOwner}" !== "${options.owner}"`,
      );
    }
    const updated = await pulls.update({
      owner: options.owner,
      repo: options.repo,
      pull_number: matchingBase.number,
      title: params.title,
      body: params.body,
    });
    validatePullResponse(updated.data, {
      owner: options.owner,
      headBranch: params.headBranch,
      baseBranch: params.baseBranch,
      verifiedHeadSha: params.verifiedHeadSha,
    });
    return { action: 'updated', pr: updated.data };
  }

  const created = await pulls.create({
    owner: options.owner,
    repo: options.repo,
    title: params.title,
    head: params.headBranch,
    base: params.baseBranch,
    body: params.body,
    draft: true,
  });
  validatePullResponse(created.data, {
    owner: options.owner,
    headBranch: params.headBranch,
    baseBranch: params.baseBranch,
    verifiedHeadSha: params.verifiedHeadSha,
  });
  return { action: 'created', pr: created.data };
}

export async function deliverDraftPr(options: DeliverDraftPrOptions): Promise<DeliverDraftPrResult> {
  const env = options.env;
  const headBranch = options.headBranch.trim();
  const baseBranch = (options.baseBranch ?? 'main').trim();
  const expectedIntegrationBranch = (options.expectedIntegrationBranch ?? INTEGRATION_BRANCH).trim();
  if (
    !headBranch ||
    FORBIDDEN_HEAD_BRANCHES.has(headBranch) ||
    FORBIDDEN_HEAD_BRANCHES.has(expectedIntegrationBranch) ||
    headBranch === baseBranch ||
    headBranch !== expectedIntegrationBranch
  ) {
    return {
      ok: false,
      error: `Refusing Draft PR: invalid feature branch "${headBranch}" (expected "${expectedIntegrationBranch}", base "${baseBranch}")`,
    };
  }
  const expectedHeadSha = options.expectedHeadSha?.trim();
  if (!expectedHeadSha || !GIT_SHA_RE.test(expectedHeadSha)) {
    return {
      ok: false,
      error: 'Refusing Draft PR: missing or invalid expectedHeadSha',
    };
  }
  if (options.summary.evidence.acceptedTests.length === 0 && options.summary.receipt.devKills === 0) {
    return {
      ok: false,
      error: 'Refusing Draft PR: no verified feature-branch work recorded',
    };
  }

  if (options.repoPath) {
    const localHeadRes = await safeCall(() => resolveLocalFeatureHeadSha(options.repoPath!, headBranch), {
      label: `draft-pr-local-sha:${headBranch}`,
    });
    if (!localHeadRes.ok) {
      return { ok: false, error: redactSecrets(localHeadRes.error, env) };
    }
    if (localHeadRes.value !== expectedHeadSha) {
      return {
        ok: false,
        error: `Refusing Draft PR: local branch "${headBranch}" SHA ${localHeadRes.value} does not match expected verified SHA ${expectedHeadSha}`,
      };
    }
  }

  const runsRoot = resolve(options.runsRoot ?? 'runs');
  const receiptPath = join(runsRoot, options.runId, DRAFT_PR_FILENAME);
  const title = buildDraftPrTitle(options.summary, env);
  const body = buildDraftPrMarkdown(options.summary, {
    headBranch,
    baseBranch,
    evidenceBaseUrl: options.evidenceBaseUrl ?? env?.NIGHTSHIFT_EVIDENCE_BASE_URL,
    env,
  });
  const bodySha256 = sha256Hex(body);

  const cached = await loadMatchingReceipt({
    receiptPath,
    expectedRef: options.existingDraftPrRef,
    owner: options.owner,
    repo: options.repo,
    headBranch,
    baseBranch,
    headSha: expectedHeadSha,
    bodySha256,
  });
  if (cached && options.existingDraftPrRef) {
    return {
      ok: true,
      action: 'skipped_idempotent',
      prNumber: cached.prNumber,
      htmlUrl: cached.htmlUrl,
      ...(cached.headSha ? { headSha: cached.headSha } : {}),
      ref: options.existingDraftPrRef,
    };
  }

  const timeoutMs = options.timeoutMs ?? DEFAULT_API_TIMEOUT_MS;
  const apiRes = await safeCall(
    async () => {
      const verifiedHeadSha = await verifyAndPublishFeatureBranch(
        options,
        headBranch,
        expectedHeadSha,
      );
      return upsertDraftPrViaOctokit(options, {
        headBranch,
        baseBranch,
        title,
        body,
        verifiedHeadSha,
      });
    },
    { timeoutMs, label: `draft-pr:${options.owner}/${options.repo}:${headBranch}` },
  );

  if (!apiRes.ok) {
    return { ok: false, error: redactSecrets(apiRes.error, env) };
  }

  const safeUrl = sanitizeSafeUrl(apiRes.value.pr.html_url) ?? '';
  const resolvedHeadSha = apiRes.value.pr.head?.sha ?? expectedHeadSha;
  const receipt: PersistedDraftPrReceipt = {
    version: 1,
    runId: options.runId,
    owner: options.owner,
    repo: options.repo,
    headBranch,
    baseBranch,
    ...(resolvedHeadSha ? { headSha: resolvedHeadSha } : {}),
    prNumber: apiRes.value.pr.number,
    htmlUrl: safeUrl,
    draft: true,
    action: apiRes.value.action,
    bodySha256,
    deliveredAt: (options.now ?? (() => new Date()))().toISOString(),
  };

  await writeAtomicJson(receiptPath, receipt);
  const serialized = `${JSON.stringify(receipt, null, 2)}\n`;
  const ref: DiskArtifactRef = {
    path: resolve(receiptPath),
    sha256: sha256Hex(serialized),
    bytes: Buffer.byteLength(serialized, 'utf8'),
  };

  return {
    ok: true,
    action: receipt.action,
    prNumber: receipt.prNumber,
    htmlUrl: receipt.htmlUrl,
    ...(receipt.headSha ? { headSha: receipt.headSha } : {}),
    ref,
  };
}
