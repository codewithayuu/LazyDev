import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as fc from 'fast-check';
import ts from 'typescript';
import { readJsonIfExists, writeAtomicJson } from '../utils/atomicJson.js';
import { execResolvedFile } from '../utils/executable.js';
import { safeCall } from '../utils/safeCall.js';

export const DEFAULT_CONTRACT_SEED = 42;
export const DEFAULT_CONTRACT_NUM_RUNS = 100;
export const DEFAULT_CONTRACT_TIMEOUT_MS = 5_000;
const MAX_TYPE_DEPTH = 3;

export type SkipReasonCode =
  | 'UNSAFE_MODULE'
  | 'IMPURE_MODULE'
  | 'IMPURE_FUNCTION'
  | 'UNSUPPORTED_GENERIC'
  | 'UNSUPPORTED_CALLBACK'
  | 'UNSUPPORTED_ASYNC'
  | 'UNSUPPORTED_TYPE'
  | 'MISSING_TYPE_ANNOTATION'
  | 'EXECUTION_TIMEOUT'
  | 'EXECUTION_ERROR';

export type ContractType =
  | { kind: 'number' }
  | { kind: 'string' }
  | { kind: 'boolean' }
  | { kind: 'array'; element: ContractType }
  | { kind: 'record'; value: ContractType }
  | { kind: 'object'; properties: Array<{ name: string; optional: boolean; type: ContractType }> }
  | { kind: 'optional'; inner: ContractType };

export interface InspectedParam {
  name: string;
  optional: boolean;
  type: ContractType;
}

export interface InspectedFunction {
  name: string;
  isDefault: boolean;
  line: number;
  endLine: number;
  params: InspectedParam[];
}

export interface SkippedItem {
  file: string;
  exportName?: string;
  reasonCode: SkipReasonCode;
  reason: string;
}

export interface SpecQuestion {
  id: string;
  file: string;
  exportName: string;
  line: number;
  endLine: number;
  question: string;
  seed: number;
  replayPath: string;
  counterexample: unknown[];
  error: string;
  numRuns: number;
  numShrinks: number;
}

export interface ModuleInspectionResult {
  file: string;
  functions: InspectedFunction[];
  skipped: SkippedItem[];
  moduleSkip?: SkippedItem;
}

export interface IsolatedModuleCheckResult {
  specQuestions: SpecQuestion[];
  skipped: SkippedItem[];
  checkedFunctions: number;
}

export interface ContractGuardOptions {
  repoPath: string;
  targets: readonly string[];
  seed?: number;
  numRuns?: number;
  timeoutMs?: number;
  specQuestionsPath?: string;
  skippedPath?: string;
  runIsolatedFn?: (input: {
    repoPath: string;
    file: string;
    seed: number;
    numRuns: number;
    timeoutMs: number;
  }) => Promise<IsolatedModuleCheckResult>;
}

export interface ContractGuardResult {
  specQuestions: SpecQuestion[];
  skipped: SkippedItem[];
  checkedFunctions: number;
  specQuestionsPath?: string;
  skippedPath?: string;
}

const UNSAFE_IMPORTS = new Set([
  'fs', 'node:fs', 'fs/promises', 'node:fs/promises',
  'child_process', 'node:child_process', 'net', 'node:net',
  'http', 'node:http', 'https', 'node:https', 'vm', 'node:vm',
  'worker_threads', 'node:worker_threads', 'cluster', 'node:cluster',
  'dgram', 'node:dgram', 'tls', 'node:tls', 'dns', 'node:dns', 'os', 'node:os',
]);

const IMPURE_IDENTIFIERS = new Set([
  'fetch', 'XMLHttpRequest', 'WebSocket', 'eval', 'Function',
  'process', 'globalThis', 'window', 'document',
  'localStorage', 'sessionStorage', 'setTimeout', 'setInterval',
  'setImmediate', 'require',
]);

type TypeParseResult =
  | { ok: true; type: ContractType }
  | { ok: false; reasonCode: SkipReasonCode; reason: string };

function isNonValueIdent(node: ts.Identifier): boolean {
  const parent = node.parent;
  if (!parent) return false;
  if (ts.isPropertyAccessExpression(parent) && parent.name === node) return true;
  if (ts.isPropertyAssignment(parent) && parent.name === node) return true;
  if (ts.isPropertySignature(parent) && parent.name === node) return true;
  if (ts.isTypeNode(parent)) return true;
  return false;
}

function failType(reasonCode: SkipReasonCode, reason: string): TypeParseResult {
  return { ok: false, reasonCode, reason };
}

function parseTypeReference(node: ts.TypeReferenceNode, depth: number): TypeParseResult {
  if (!ts.isIdentifier(node.typeName)) {
    return failType('UNSUPPORTED_TYPE', `Unsupported qualified type reference: ${node.getText()}`);
  }
  const name = node.typeName.text;
  const args = node.typeArguments ?? [];
  if ((name === 'Array' || name === 'ReadonlyArray') && args.length === 1) {
    const inner = parseTsTypeNode(args[0]!, depth + 1);
    return inner.ok ? { ok: true, type: { kind: 'array', element: inner.type } } : inner;
  }
  if (name === 'Record' && args.length === 2 && args[0]!.kind === ts.SyntaxKind.StringKeyword) {
    const val = parseTsTypeNode(args[1]!, depth + 1);
    return val.ok ? { ok: true, type: { kind: 'record', value: val.type } } : val;
  }
  if (args.length > 0) {
    return failType('UNSUPPORTED_GENERIC', `Unsupported generic type ${name}<...>`);
  }
  return failType('UNSUPPORTED_TYPE', `Unsupported type reference: ${name}`);
}

function parseTypeLiteral(node: ts.TypeLiteralNode, depth: number): TypeParseResult {
  const properties: Array<{ name: string; optional: boolean; type: ContractType }> = [];
  for (const member of node.members) {
    if (!ts.isPropertySignature(member) || !member.type) {
      return failType('UNSUPPORTED_TYPE', 'Unsupported member inside plain object type');
    }
    const propName = ts.isIdentifier(member.name) || ts.isStringLiteral(member.name)
      ? member.name.text
      : undefined;
    if (!propName) {
      return failType('UNSUPPORTED_TYPE', 'Computed property name in object type is unsupported');
    }
    const parsed = parseTsTypeNode(member.type, depth + 1);
    if (!parsed.ok) return parsed;
    properties.push({ name: propName, optional: Boolean(member.questionToken), type: parsed.type });
  }
  return { ok: true, type: { kind: 'object', properties } };
}

function parseUnionType(node: ts.UnionTypeNode, depth: number): TypeParseResult {
  const nonUndefined = node.types.filter(t => t.kind !== ts.SyntaxKind.UndefinedKeyword);
  if (nonUndefined.length === 1 && node.types.length === 2) {
    const inner = parseTsTypeNode(nonUndefined[0]!, depth + 1);
    return inner.ok ? { ok: true, type: { kind: 'optional', inner: inner.type } } : inner;
  }
  return failType('UNSUPPORTED_TYPE', `Unsupported union type: ${node.getText()}`);
}

export function parseTsTypeNode(node: ts.TypeNode, depth = 0): TypeParseResult {
  if (depth > MAX_TYPE_DEPTH) {
    return failType('UNSUPPORTED_TYPE', `Type nesting exceeds max depth (${MAX_TYPE_DEPTH})`);
  }
  if (node.kind === ts.SyntaxKind.NumberKeyword) return { ok: true, type: { kind: 'number' } };
  if (node.kind === ts.SyntaxKind.StringKeyword) return { ok: true, type: { kind: 'string' } };
  if (node.kind === ts.SyntaxKind.BooleanKeyword) return { ok: true, type: { kind: 'boolean' } };
  if (ts.isParenthesizedTypeNode(node)) return parseTsTypeNode(node.type, depth);
  if (ts.isFunctionTypeNode(node) || ts.isConstructorTypeNode(node)) {
    return failType('UNSUPPORTED_CALLBACK', 'Callback/function parameter types are unsupported');
  }
  if (ts.isArrayTypeNode(node)) {
    const elem = parseTsTypeNode(node.elementType, depth + 1);
    return elem.ok ? { ok: true, type: { kind: 'array', element: elem.type } } : elem;
  }
  if (ts.isTypeOperatorNode(node) && node.operator === ts.SyntaxKind.ReadonlyKeyword) {
    return parseTsTypeNode(node.type, depth);
  }
  if (ts.isTypeReferenceNode(node)) return parseTypeReference(node, depth);
  if (ts.isTypeLiteralNode(node)) return parseTypeLiteral(node, depth);
  if (ts.isUnionTypeNode(node)) return parseUnionType(node, depth);
  return failType('UNSUPPORTED_TYPE', `Unsupported type kind: ${ts.SyntaxKind[node.kind]}`);
}

function resolveParamType(param: ts.ParameterDeclaration): TypeParseResult {
  if (param.dotDotDotToken) {
    return failType('UNSUPPORTED_TYPE', 'Rest parameters are unsupported');
  }
  if (param.type) {
    return parseTsTypeNode(param.type, 0);
  }
  const jsdocTags = ts.getJSDocParameterTags(param);
  for (const tag of jsdocTags) {
    if (tag.typeExpression?.type) {
      return parseTsTypeNode(tag.typeExpression.type, 0);
    }
  }
  return failType('MISSING_TYPE_ANNOTATION', `Parameter '${param.name.getText()}' lacks TS or JSDoc type`);
}

function checkModuleSafety(file: string, sf: ts.SourceFile): SkippedItem | undefined {
  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
      const mod = stmt.moduleSpecifier.text;
      if (UNSAFE_IMPORTS.has(mod)) {
        return { file, reasonCode: 'UNSAFE_MODULE', reason: `Imports unsafe/impure module '${mod}'` };
      }
    }
    if (ts.isExpressionStatement(stmt) && ts.isCallExpression(stmt.expression)) {
      return { file, reasonCode: 'IMPURE_MODULE', reason: 'Module has top-level call side effects' };
    }
  }
  return undefined;
}

function isImpureCallNode(node: ts.Node): string | undefined {
  if (ts.isIdentifier(node) && !isNonValueIdent(node) && IMPURE_IDENTIFIERS.has(node.text)) {
    return `References impure global '${node.text}'`;
  }
  if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression)) {
    const pair = `${node.expression.text}.${node.name.text}`;
    if (pair === 'Math.random' || pair === 'Date.now' || pair === 'crypto.randomUUID') {
      return `Calls nondeterministic API '${pair}'`;
    }
  }
  if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'Date') {
    if (!node.arguments || node.arguments.length === 0) {
      return 'Calls nondeterministic new Date()';
    }
  }
  return undefined;
}

function checkFunctionPurity(body: ts.Node): { pure: true } | { pure: false; reasonCode: SkipReasonCode; reason: string } {
  let violation: { reasonCode: SkipReasonCode; reason: string } | undefined;
  const visit = (node: ts.Node): void => {
    if (violation) return;
    if (ts.isAwaitExpression(node)) {
      violation = { reasonCode: 'UNSUPPORTED_ASYNC', reason: 'Contains await expression' };
      return;
    }
    const impure = isImpureCallNode(node);
    if (impure) {
      violation = { reasonCode: 'IMPURE_FUNCTION', reason: impure };
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(body);
  return violation ? { pure: false, ...violation } : { pure: true };
}

type FunctionLikeDecl = ts.FunctionDeclaration | ts.FunctionExpression | ts.ArrowFunction;

function inspectFunctionNode(
  file: string,
  name: string,
  isDefault: boolean,
  fn: FunctionLikeDecl,
  sf: ts.SourceFile,
): { fn?: InspectedFunction; skip?: SkippedItem } {
  const hasAsync = Boolean(fn.modifiers?.some(m => m.kind === ts.SyntaxKind.AsyncKeyword));
  if (hasAsync) {
    return { skip: { file, exportName: name, reasonCode: 'UNSUPPORTED_ASYNC', reason: 'Async functions are unsupported' } };
  }
  if ('asteriskToken' in fn && fn.asteriskToken) {
    return { skip: { file, exportName: name, reasonCode: 'UNSUPPORTED_TYPE', reason: 'Generator functions are unsupported' } };
  }
  if (fn.typeParameters && fn.typeParameters.length > 0) {
    return { skip: { file, exportName: name, reasonCode: 'UNSUPPORTED_GENERIC', reason: 'Generic functions are unsupported' } };
  }
  if (!fn.body) {
    return { skip: { file, exportName: name, reasonCode: 'UNSUPPORTED_TYPE', reason: 'Function has no body' } };
  }

  const purity = checkFunctionPurity(fn.body);
  if (!purity.pure) {
    return { skip: { file, exportName: name, reasonCode: purity.reasonCode, reason: purity.reason } };
  }

  const params: InspectedParam[] = [];
  for (const param of fn.parameters) {
    if (!ts.isIdentifier(param.name)) {
      return { skip: { file, exportName: name, reasonCode: 'UNSUPPORTED_TYPE', reason: 'Destructured parameters are unsupported' } };
    }
    const parsed = resolveParamType(param);
    if (!parsed.ok) {
      return { skip: { file, exportName: name, reasonCode: parsed.reasonCode, reason: parsed.reason } };
    }
    params.push({
      name: param.name.text,
      optional: Boolean(param.questionToken || param.initializer),
      type: parsed.type,
    });
  }

  const start = sf.getLineAndCharacterOfPosition(fn.getStart(sf)).line + 1;
  const end = sf.getLineAndCharacterOfPosition(fn.getEnd()).line + 1;
  return { fn: { name, isDefault, line: start, endLine: end, params } };
}

function collectLocalFunctions(sf: ts.SourceFile): Map<string, FunctionLikeDecl> {
  const locals = new Map<string, FunctionLikeDecl>();
  for (const stmt of sf.statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name) {
      locals.set(stmt.name.text, stmt);
    } else if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.initializer &&
            (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer))) {
          locals.set(decl.name.text, decl.initializer);
        }
      }
    }
  }
  return locals;
}

function collectExportedCandidates(
  sf: ts.SourceFile,
): Array<{ name: string; isDefault: boolean; node: FunctionLikeDecl }> {
  const candidates: Array<{ name: string; isDefault: boolean; node: FunctionLikeDecl }> = [];
  const locals = collectLocalFunctions(sf);

  for (const stmt of sf.statements) {
    const mods = ts.canHaveModifiers(stmt) ? ts.getModifiers(stmt) : undefined;
    const isExported = Boolean(mods?.some(m => m.kind === ts.SyntaxKind.ExportKeyword));
    const isDefault = Boolean(mods?.some(m => m.kind === ts.SyntaxKind.DefaultKeyword));

    if (isExported && ts.isFunctionDeclaration(stmt)) {
      candidates.push({ name: stmt.name?.text ?? 'default', isDefault, node: stmt });
    } else if (isExported && ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.initializer &&
            (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer))) {
          candidates.push({ name: decl.name.text, isDefault: false, node: decl.initializer });
        }
      }
    } else if (ts.isExportDeclaration(stmt) && !stmt.moduleSpecifier && stmt.exportClause &&
               ts.isNamedExports(stmt.exportClause)) {
      for (const spec of stmt.exportClause.elements) {
        const localName = (spec.propertyName ?? spec.name).text;
        const fn = locals.get(localName);
        if (fn) {
          candidates.push({ name: spec.name.text, isDefault: false, node: fn });
        }
      }
    }
  }
  return candidates;
}

export function inspectModuleExports(file: string, sourceText: string): ModuleInspectionResult {
  const sf = ts.createSourceFile(file, sourceText, ts.ScriptTarget.Latest, true);
  const moduleSkip = checkModuleSafety(file, sf);
  if (moduleSkip) {
    return { file, functions: [], skipped: [moduleSkip], moduleSkip };
  }

  const functions: InspectedFunction[] = [];
  const skipped: SkippedItem[] = [];
  for (const candidate of collectExportedCandidates(sf)) {
    const res = inspectFunctionNode(file, candidate.name, candidate.isDefault, candidate.node, sf);
    if (res.fn) functions.push(res.fn);
    if (res.skip) skipped.push(res.skip);
  }
  return { file, functions, skipped };
}

export function buildArbitraryForType(type: ContractType): fc.Arbitrary<unknown> {
  switch (type.kind) {
    case 'number':
      return fc.double({ noNaN: true, noDefaultInfinity: true });
    case 'string':
      return fc.string({ maxLength: 24 });
    case 'boolean':
      return fc.boolean();
    case 'array':
      return fc.array(buildArbitraryForType(type.element), { maxLength: 10 });
    case 'record':
      return fc.dictionary(fc.string({ maxLength: 8 }), buildArbitraryForType(type.value), { maxKeys: 5 });
    case 'optional':
      return fc.option(buildArbitraryForType(type.inner), { nil: undefined });
    case 'object': {
      const shape: Record<string, fc.Arbitrary<unknown>> = {};
      const requiredKeys: string[] = [];
      for (const prop of type.properties) {
        shape[prop.name] = buildArbitraryForType(prop.type);
        if (!prop.optional) requiredKeys.push(prop.name);
      }
      return fc.record(shape, { requiredKeys });
    }
  }
}

function sanitizeJsonValue(value: unknown): unknown {
  if (value === undefined) return null;
  if (typeof value === 'number') {
    if (Number.isNaN(value)) return 'NaN';
    if (!Number.isFinite(value)) return value > 0 ? 'Infinity' : '-Infinity';
    if (Object.is(value, -0)) return 0;
    return value;
  }
  if (Array.isArray(value)) return value.map(sanitizeJsonValue);
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (v !== undefined) out[k] = sanitizeJsonValue(v);
    }
    return out;
  }
  return value;
}

export function computeSpecQuestionId(file: string, exportName: string, counterexample: unknown[]): string {
  const digest = createHash('sha256')
    .update(`${file}:${exportName}:${JSON.stringify(counterexample)}`, 'utf8')
    .digest('hex');
  return `sq_${digest.slice(0, 12)}`;
}

export async function runFunctionContractCheck(
  fn: (...args: unknown[]) => unknown,
  spec: InspectedFunction,
  file: string,
  options: { seed?: number; numRuns?: number } = {},
): Promise<{ passed: boolean; specQuestion?: SpecQuestion }> {
  const seed = options.seed ?? DEFAULT_CONTRACT_SEED;
  const numRuns = options.numRuns ?? DEFAULT_CONTRACT_NUM_RUNS;
  const isZeroArg = spec.params.length === 0;
  const arbitraries = isZeroArg
    ? [fc.constant(undefined)]
    : spec.params.map((p) => {
        const arb = buildArbitraryForType(p.type);
        return p.optional ? fc.option(arb, { nil: undefined }) : arb;
      });

  const prop = fc.property(
    ...(arbitraries as [fc.Arbitrary<unknown>, ...fc.Arbitrary<unknown>[]]),
    (...args: unknown[]) => {
      if (isZeroArg) fn();
      else fn(...args);
    },
  );

  let details: fc.RunDetails<[unknown, ...unknown[]]> | undefined;
  let caughtError: unknown;
  try {
    await fc.assert(prop, {
      seed,
      numRuns: isZeroArg ? 1 : numRuns,
      plugins: [
        () => ({
          onAllRunsComplete: (runDetails) => {
            details = runDetails;
          },
        }),
      ],
    });
  } catch (error) {
    caughtError = error;
  }

  if (!details?.failed && !caughtError) {
    return { passed: true };
  }

  const counterexample = isZeroArg
    ? []
    : (details?.counterexample ?? []).map(sanitizeJsonValue);
  const rawErr = details?.errorInstance ?? caughtError;
  const errorText = rawErr instanceof Error
    ? rawErr.message || rawErr.name
    : String(rawErr ?? 'Contract violation');

  return {
    passed: false,
    specQuestion: {
      id: computeSpecQuestionId(file, spec.name, counterexample),
      file,
      exportName: spec.name,
      line: spec.line,
      endLine: spec.endLine,
      question: isZeroArg
        ? `How should ${spec.name}() behave? Currently throws: ${errorText}`
        : `How should ${spec.name}(${spec.params.map(p => p.name).join(', ')}) handle input ${JSON.stringify(counterexample)}? Currently throws: ${errorText}`,
      seed: details?.seed ?? seed,
      replayPath: details?.counterexamplePath ?? '',
      counterexample,
      error: errorText,
      numRuns: details?.numRuns ?? (isZeroArg ? 1 : numRuns),
      numShrinks: details?.numShrinks ?? 0,
    },
  };
}

export async function runModuleContractsInProcess(input: {
  repoPath: string;
  file: string;
  seed?: number;
  numRuns?: number;
}): Promise<IsolatedModuleCheckResult> {
  const absFile = resolve(input.repoPath, input.file);
  const sourceText = await readFile(absFile, 'utf8');
  const inspection = inspectModuleExports(input.file, sourceText);
  if (inspection.moduleSkip || inspection.functions.length === 0) {
    return { specQuestions: [], skipped: inspection.skipped, checkedFunctions: 0 };
  }

  const mod = (await import(pathToFileURL(absFile).href)) as Record<string, unknown>;
  const specQuestions: SpecQuestion[] = [];
  const skipped: SkippedItem[] = [...inspection.skipped];
  let checkedFunctions = 0;

  for (const fnSpec of inspection.functions) {
    const candidate = fnSpec.isDefault ? mod.default : mod[fnSpec.name];
    if (typeof candidate !== 'function') {
      skipped.push({
        file: input.file,
        exportName: fnSpec.name,
        reasonCode: 'EXECUTION_ERROR',
        reason: `Export '${fnSpec.name}' is not a runtime function`,
      });
      continue;
    }
    checkedFunctions += 1;
    const res = await runFunctionContractCheck(
      candidate as (...args: unknown[]) => unknown,
      fnSpec,
      input.file,
      { seed: input.seed, numRuns: input.numRuns },
    );
    if (res.specQuestion) specQuestions.push(res.specQuestion);
  }

  return { specQuestions, skipped, checkedFunctions };
}

async function runIsolatedModuleSubprocess(input: {
  repoPath: string;
  file: string;
  seed: number;
  numRuns: number;
  timeoutMs: number;
}): Promise<IsolatedModuleCheckResult> {
  const thisDir = dirname(fileURLToPath(import.meta.url));
  const pkgRoot = resolve(thisDir, '..', '..');
  const tsxBin = join(pkgRoot, 'node_modules', '.bin', 'tsx');
  const workerPath = join(thisDir, 'contractGuardWorker.ts');
  const { stdout } = await execResolvedFile(
    tsxBin,
    [workerPath, input.repoPath, input.file, String(input.seed), String(input.numRuns)],
    {
      cwd: input.repoPath,
      timeout: input.timeoutMs,
      env: {
        PATH: process.env.PATH ?? '',
        NODE_ENV: 'test',
      },
    },
  );
  return JSON.parse(stdout) as IsolatedModuleCheckResult;
}

function mergeSpecQuestions(existing: readonly SpecQuestion[], incoming: readonly SpecQuestion[]): SpecQuestion[] {
  const byId = new Map<string, SpecQuestion>();
  for (const q of existing) byId.set(q.id, q);
  for (const q of incoming) byId.set(q.id, q);
  return [...byId.values()];
}

function mergeSkippedItems(existing: readonly SkippedItem[], incoming: readonly SkippedItem[]): SkippedItem[] {
  const byKey = new Map<string, SkippedItem>();
  for (const item of existing) byKey.set(`${item.file}:${item.exportName ?? ''}:${item.reasonCode}`, item);
  for (const item of incoming) byKey.set(`${item.file}:${item.exportName ?? ''}:${item.reasonCode}`, item);
  return [...byKey.values()];
}

export async function loadPersistedSpecQuestions(filePath: string): Promise<SpecQuestion[]> {
  const data = await readJsonIfExists<{ specQuestions?: SpecQuestion[] }>(filePath);
  return Array.isArray(data?.specQuestions) ? data.specQuestions : [];
}

export async function loadPersistedSkipped(filePath: string): Promise<SkippedItem[]> {
  const data = await readJsonIfExists<{ skipped?: SkippedItem[] }>(filePath);
  return Array.isArray(data?.skipped) ? data.skipped : [];
}

export async function runContractGuard(options: ContractGuardOptions): Promise<ContractGuardResult> {
  const seed = options.seed ?? DEFAULT_CONTRACT_SEED;
  const numRuns = options.numRuns ?? DEFAULT_CONTRACT_NUM_RUNS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_CONTRACT_TIMEOUT_MS;
  const runner = options.runIsolatedFn ?? runIsolatedModuleSubprocess;

  const existingQuestions = options.specQuestionsPath
    ? await loadPersistedSpecQuestions(options.specQuestionsPath)
    : [];
  const existingSkipped = options.skippedPath
    ? await loadPersistedSkipped(options.skippedPath)
    : [];

  const allQuestions: SpecQuestion[] = [];
  const allSkipped: SkippedItem[] = [];
  let checkedFunctions = 0;

  for (const file of options.targets) {
    const res = await safeCall(
      () => runner({ repoPath: options.repoPath, file, seed, numRuns, timeoutMs }),
      { timeoutMs: timeoutMs + 1_000, label: `contract-guard:${file}` },
    );
    if (!res.ok) {
      const cause = res.cause as { killed?: boolean; signal?: string } | undefined;
      const isTimeout = res.timedOut || cause?.killed === true;
      allSkipped.push({
        file,
        reasonCode: isTimeout ? 'EXECUTION_TIMEOUT' : 'EXECUTION_ERROR',
        reason: res.error,
      });
      continue;
    }
    allQuestions.push(...res.value.specQuestions);
    allSkipped.push(...res.value.skipped);
    checkedFunctions += res.value.checkedFunctions;
  }

  const mergedQuestions = mergeSpecQuestions(existingQuestions, allQuestions);
  const mergedSkipped = mergeSkippedItems(existingSkipped, allSkipped);

  if (options.specQuestionsPath) {
    await writeAtomicJson(options.specQuestionsPath, {
      version: 1,
      seed,
      numRuns,
      specQuestions: mergedQuestions,
    });
  }
  if (options.skippedPath) {
    await writeAtomicJson(options.skippedPath, {
      version: 1,
      skipped: mergedSkipped,
    });
  }

  return {
    specQuestions: mergedQuestions,
    skipped: mergedSkipped,
    checkedFunctions,
    ...(options.specQuestionsPath ? { specQuestionsPath: options.specQuestionsPath } : {}),
    ...(options.skippedPath ? { skippedPath: options.skippedPath } : {}),
  };
}
