import { checkOrchestratorSonarReadiness, runOrchestratorSonarAnalysis } from '../src/sonar/orchestratorSonar.js';

function parseScriptFlags(argv: readonly string[]): { mode: 'check' | 'analyze' } {
  let sawCheck = false;
  let sawAnalyze = false;
  for (const arg of argv) {
    if (arg === '--check') {
      sawCheck = true;
    } else if (arg === '--analyze') {
      sawAnalyze = true;
    } else {
      throw new Error(`Unknown flag: ${arg}. Supported flags: --check, --analyze`);
    }
  }
  if (sawCheck && sawAnalyze) {
    throw new Error('--check and --analyze cannot be combined');
  }
  return { mode: sawAnalyze ? 'analyze' : 'check' };
}

async function main(): Promise<void> {
  let parsed: { mode: 'check' | 'analyze' };
  try {
    parsed = parseScriptFlags(process.argv.slice(2));
  } catch (error) {
    console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 2;
    return;
  }

  if (parsed.mode === 'check') {
    const readiness = await checkOrchestratorSonarReadiness();
    for (const check of readiness.checks) {
      console.log(`[${check.status}] ${check.name}: ${check.detail}`);
    }
    if (!readiness.ok) {
      for (const err of readiness.errors) {
        console.error(`Readiness blocker: ${err}`);
      }
      process.exitCode = 1;
      return;
    }
    console.log('Orchestrator SonarQube Cloud EU readiness check passed (read-only; no upload performed).');
    return;
  }

  const result = await runOrchestratorSonarAnalysis({
    allowUpload: process.env.NIGHTSHIFT_ALLOW_SONAR_UPLOAD === '1',
  });
  for (const check of result.readiness.checks) {
    console.log(`[${check.status}] ${check.name}: ${check.detail}`);
  }
  if (result.stdout) console.log(result.stdout);
  if (result.stderr) console.error(result.stderr);
  process.exitCode = result.ok ? 0 : 1;
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
