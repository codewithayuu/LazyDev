import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runModuleContractsInProcess } from './contractGuard.js';

export async function runContractGuardWorkerCli(
  argv: readonly string[],
  writeStdout: (text: string) => void = (t) => process.stdout.write(t),
): Promise<void> {
  const [repoPath, file, seedRaw, numRunsRaw] = argv;
  if (!repoPath || !file) {
    throw new Error('Usage: contractGuardWorker <repoPath> <file> [seed] [numRuns]');
  }
  const seed = seedRaw ? Number(seedRaw) : undefined;
  const numRuns = numRunsRaw ? Number(numRunsRaw) : undefined;
  const result = await runModuleContractsInProcess({ repoPath, file, seed, numRuns });
  writeStdout(`${JSON.stringify(result)}\n`);
}

function isDirectExecution(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(resolve(entry)) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return import.meta.url === pathToFileURL(resolve(entry)).href;
  }
}

if (isDirectExecution()) {
  runContractGuardWorkerCli(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
