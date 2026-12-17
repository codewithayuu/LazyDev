import ts from 'typescript';
import type { ParsedMutant, StrykerLocation } from '../stryker/types.js';

export type EquivalentPrefilterResult =
  | { equivalent: true; reason: string }
  | { equivalent: false };

function isStaticStringLiteral(
  node: ts.Node,
): node is ts.StringLiteral | ts.NoSubstitutionTemplateLiteral {
  return ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node);
}

function parseStringLiteralValue(code: string): string | undefined {
  const sf = ts.createSourceFile('mutant-replacement.ts', code.trim(), ts.ScriptTarget.Latest, false, ts.ScriptKind.TS);
  if (sf.statements.length !== 1) return undefined;
  const stmt = sf.statements[0];
  if (!stmt || !ts.isExpressionStatement(stmt)) return undefined;
  return isStaticStringLiteral(stmt.expression) ? stmt.expression.text : undefined;
}

function findExactLiteralNode(
  sf: ts.SourceFile,
  location: StrykerLocation,
): ts.StringLiteral | ts.NoSubstitutionTemplateLiteral | undefined {
  let startPos: number;
  let endPos: number;
  try {
    startPos = sf.getPositionOfLineAndCharacter(location.start.line - 1, location.start.column - 1);
    endPos = sf.getPositionOfLineAndCharacter(location.end.line - 1, location.end.column - 1);
  } catch {
    return undefined;
  }

  let found: ts.StringLiteral | ts.NoSubstitutionTemplateLiteral | undefined;
  const visit = (node: ts.Node): void => {
    if (found) return;
    if (isStaticStringLiteral(node) && node.getStart(sf) === startPos && node.getEnd() === endPos) {
      found = node;
      return;
    }
    if (node.getFullStart() <= startPos && node.getEnd() >= endPos) {
      ts.forEachChild(node, visit);
    }
  };
  visit(sf);
  return found;
}

function isNonValueIdentifier(node: ts.Identifier): boolean {
  const parent = node.parent;
  if (!parent) return false;
  if (ts.isPropertyAccessExpression(parent) && parent.name === node) return true;
  if (ts.isPropertyAssignment(parent) && parent.name === node) return true;
  if (ts.isMethodDeclaration(parent) && parent.name === node) return true;
  if (ts.isGetAccessorDeclaration(parent) && parent.name === node) return true;
  if (ts.isSetAccessorDeclaration(parent) && parent.name === node) return true;
  if (ts.isPropertySignature(parent) && parent.name === node) return true;
  if (ts.isLabeledStatement(parent) && parent.label === node) return true;
  if (ts.isTypeNode(parent)) return true;
  return false;
}

function containsIdentifierOrEval(root: ts.Node, targetName: string): boolean {
  let hit = false;
  const walk = (node: ts.Node): void => {
    if (hit) return;
    if (ts.isIdentifier(node) && !isNonValueIdentifier(node)) {
      if (node.text === targetName || node.text === 'eval' || node.text === 'arguments') {
        hit = true;
        return;
      }
    }
    if (
      (ts.isVariableDeclaration(node) || ts.isBindingElement(node) || ts.isParameter(node)) &&
      ts.isIdentifier(node.name) &&
      node.name.text === targetName
    ) {
      hit = true;
      return;
    }
    ts.forEachChild(node, walk);
  };
  walk(root);
  return hit;
}

function isStrictEqualityOp(kind: ts.SyntaxKind): boolean {
  return (
    kind === ts.SyntaxKind.EqualsEqualsEqualsToken ||
    kind === ts.SyntaxKind.ExclamationEqualsEqualsToken
  );
}

export function evaluateStringDefaultParamEquivalence(
  sourceText: string,
  filePath: string,
  mutant: ParsedMutant,
): EquivalentPrefilterResult {
  if (mutant.mutatorName !== 'StringLiteral') {
    return { equivalent: false };
  }

  const newValue = parseStringLiteralValue(mutant.replacement);
  if (newValue === undefined) {
    return { equivalent: false };
  }

  const sf = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true);
  const literalNode = findExactLiteralNode(sf, mutant.location);
  if (!literalNode) {
    return { equivalent: false };
  }

  const oldValue = literalNode.text;
  const param = literalNode.parent;
  if (!param || !ts.isParameter(param) || param.initializer !== literalNode) {
    return { equivalent: false };
  }
  if (param.dotDotDotToken || !ts.isIdentifier(param.name)) {
    return { equivalent: false };
  }

  const paramName = param.name.text;
  const func = param.parent;
  if (
    !func ||
    (!ts.isFunctionDeclaration(func) &&
      !ts.isFunctionExpression(func) &&
      !ts.isArrowFunction(func) &&
      !ts.isMethodDeclaration(func))
  ) {
    return { equivalent: false };
  }
  if (func.asteriskToken || !func.body) {
    return { equivalent: false };
  }

  // Reject duplicate parameter names or later parameter initializers reading paramName.
  let seenParam = false;
  for (const p of func.parameters) {
    if (p === param) {
      seenParam = true;
      continue;
    }
    if (ts.isIdentifier(p.name) && p.name.text === paramName) {
      return { equivalent: false };
    }
    if (seenParam && p.initializer && containsIdentifierOrEval(p.initializer, paramName)) {
      return { equivalent: false };
    }
  }

  const comparedLiterals: string[] = [];
  let unsafe = false;

  const visitBody = (node: ts.Node): void => {
    if (unsafe) return;

    if (ts.isWithStatement(node)) {
      unsafe = true;
      return;
    }

    if (node !== func && (ts.isFunctionLike(node) || ts.isClassLike(node))) {
      if (containsIdentifierOrEval(node, paramName)) {
        unsafe = true;
      }
      return;
    }

    if (
      (ts.isVariableDeclaration(node) ||
        ts.isBindingElement(node) ||
        ts.isParameter(node) ||
        ts.isFunctionDeclaration(node) ||
        ts.isClassDeclaration(node)) &&
      node.name &&
      ts.isIdentifier(node.name) &&
      node.name.text === paramName
    ) {
      unsafe = true;
      return;
    }

    if (ts.isIdentifier(node) && !isNonValueIdentifier(node)) {
      if (node.text === 'eval' || node.text === 'arguments') {
        unsafe = true;
        return;
      }
      if (node.text === paramName) {
        const parent = node.parent;
        if (!parent || !ts.isBinaryExpression(parent) || !isStrictEqualityOp(parent.operatorToken.kind)) {
          unsafe = true;
          return;
        }
        const other = parent.left === node ? parent.right : parent.left;
        if (!isStaticStringLiteral(other)) {
          unsafe = true;
          return;
        }
        comparedLiterals.push(other.text);
        return;
      }
    }

    ts.forEachChild(node, visitBody);
  };

  visitBody(func.body);

  if (unsafe || comparedLiterals.length === 0) {
    return { equivalent: false };
  }

  for (const lit of comparedLiterals) {
    if ((oldValue === lit) !== (newValue === lit)) {
      return { equivalent: false };
    }
  }

  const uniqueLiterals = [...new Set(comparedLiterals)].map(l => JSON.stringify(l)).join(', ');
  return {
    equivalent: true,
    reason:
      `Conservative AST prefilter: string default parameter '${paramName}' ` +
      `(${JSON.stringify(oldValue)} -> ${JSON.stringify(newValue)}) is used exclusively in ===/!== ` +
      `comparisons against fixed literal(s) [${uniqueLiterals}] where both yield identical booleans.`,
  };
}
