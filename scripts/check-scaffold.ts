import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const defaultRootDir = resolve(__dirname, '..');

export const REQUIRED_PRODUCTION_ENTRIES = [
  'package.json',
  'src/cli.ts',
  'src/crew/nightshiftCrew.ts',
  'src/crew/scout.ts',
  'src/crew/triage.ts',
  'src/crew/surgeon.ts',
  'src/crew/gatekeeper.ts',
  'src/crew/preflight.ts',
  'src/state/checkpoint.ts',
  'src/state/lock.ts',
  'src/report/morningReport.ts',
  'scripts/nightshift.ts',
  'scripts/test-pull-the-plug.mjs',
] as const;

export const DISALLOWED_SCAFFOLD_FILES = [
  'tools.ts',
  'skills.ts',
  'omega.capabilities.json',
  'quickstart.ts',
  'omega.agent.json',
  'omega.workflow.json',
  'omega.blueprint.json',
  'omega.eval.json',
  'omega.simulation.json',
  '.omega/first-run.json',
  '.omega/first-run-evidence.json',
  '.omega/framework/stryker-nightshift/omega.framework.json',
] as const;

const SCAFFOLD_MARKERS = [
  'replaceBeforeProduction: true',
  'omega-init-scaffold',
  'scaffoldStatus',
  'EchoModelProvider',
] as const;

export interface ScaffoldCheckResult {
  ok: boolean;
  errors: string[];
}

export function checkScaffold(rootDir: string = defaultRootDir): ScaffoldCheckResult {
  const root = resolve(rootDir);
  const errors: string[] = [];

  for (const relPath of REQUIRED_PRODUCTION_ENTRIES) {
    if (!existsSync(join(root, relPath))) {
      errors.push(`Missing required production entry: ${relPath}`);
    }
  }

  for (const relPath of DISALLOWED_SCAFFOLD_FILES) {
    const abs = join(root, relPath);
    if (!existsSync(abs)) continue;
    let content = '';
    try {
      content = readFileSync(abs, 'utf8');
    } catch {
      content = '';
    }
    const foundMarkers = SCAFFOLD_MARKERS.filter((m) => content.includes(m));
    if (foundMarkers.length > 0) {
      errors.push(`Scaffold regression in ${relPath}: found markers [${foundMarkers.join(', ')}]`);
    } else {
      errors.push(`Disallowed generated scaffold/demo artifact present: ${relPath}`);
    }
  }

  const crewPath = join(root, 'src/crew/nightshiftCrew.ts');
  if (existsSync(crewPath)) {
    const crewSource = readFileSync(crewPath, 'utf8');
    for (const token of ['@future-agi/omega-core', 'AgentWorkflowRunner', 'defineWorkflow', 'OmegaRuntime']) {
      if (!crewSource.includes(token)) {
        errors.push(`src/crew/nightshiftCrew.ts is missing required Omega integration symbol: ${token}`);
      }
    }
    if (crewSource.includes('EchoModelProvider')) {
      errors.push('src/crew/nightshiftCrew.ts must not use EchoModelProvider');
    }
  }

  const pkgPath = join(root, 'package.json');
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
        private?: unknown;
        scripts?: Record<string, string>;
      };
      if (pkg.private !== true) {
        errors.push('package.json must keep "private": true');
      }
      for (const [name, cmd] of Object.entries(pkg.scripts ?? {})) {
        if (
          cmd.includes('quickstart.ts') ||
          cmd.includes('omega.agent.json') ||
          cmd.includes('omega.workflow.json') ||
          cmd.includes('tools.ts')
        ) {
          errors.push(`package.json script "${name}" references retired scaffold artifact: ${cmd}`);
        }
      }
    } catch (error) {
      errors.push(`Unable to parse package.json: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  return { ok: errors.length === 0, errors };
}

function isDirectExecution(): boolean {
  const scriptPath = process.argv[1];
  return scriptPath !== undefined && import.meta.url === pathToFileURL(resolve(scriptPath)).href;
}

if (isDirectExecution()) {
  const result = checkScaffold();
  if (!result.ok) {
    console.error('Release scaffold check failed:');
    for (const err of result.errors) {
      console.error(`- ${err}`);
    }
    process.exitCode = 1;
  } else {
    console.log('Release scaffold check passed: production Omega entries verified and no scaffold stubs remain.');
  }
}
