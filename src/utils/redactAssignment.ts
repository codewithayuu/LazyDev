const ASSIGNMENT_KEYWORD = /token|key|secret|password|authorization/gi;

function isPrefixChar(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95 ||
    code === 46 ||
    code === 45
  );
}

function isWhitespace(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f' || ch === '\v';
}

function skipWhitespace(input: string, start: number): number {
  let idx = start;
  while (idx < input.length && isWhitespace(input[idx]!)) {
    idx += 1;
  }
  return idx;
}

function scanQuotedValue(input: string, start: number, quote: string): number {
  let idx = start + 1;
  while (idx < input.length) {
    const ch = input[idx]!;
    if (ch === '\\') {
      if (idx + 1 >= input.length) return -1;
      idx += 2;
      continue;
    }
    if (ch === quote) {
      return idx + 1;
    }
    idx += 1;
  }
  return -1;
}

function scanUnquotedValue(input: string, start: number): number {
  let idx = start;
  while (idx < input.length) {
    const ch = input[idx]!;
    if (isWhitespace(ch) || ch === ',' || ch === ';' || ch === '&' || ch === '}') {
      break;
    }
    idx += 1;
  }
  return idx > start ? idx : -1;
}

function matchAuthSchemePrefix(input: string, start: number): number {
  const rest = input.slice(start, start + 7).toLowerCase();
  for (const scheme of ['bearer', 'basic'] as const) {
    if (rest.startsWith(scheme) && start + scheme.length < input.length && isWhitespace(input[start + scheme.length]!)) {
      return skipWhitespace(input, start + scheme.length);
    }
  }
  return start;
}

export function redactSensitiveAssignments(input: string, requireExplicitDelimiter: boolean): string {
  ASSIGNMENT_KEYWORD.lastIndex = 0;
  let result = '';
  let cursor = 0;
  let match: RegExpExecArray | null;

  while ((match = ASSIGNMENT_KEYWORD.exec(input)) !== null) {
    const kwStart = match.index;
    const kwEnd = kwStart + match[0].length;
    if (kwStart < cursor) {
      continue;
    }

    let prefixStart = kwStart;
    while (prefixStart > cursor && isPrefixChar(input[prefixStart - 1]!)) {
      prefixStart -= 1;
    }
    const isCliFlag = input.slice(prefixStart, prefixStart + 2) === '--';

    let pos = kwEnd;
    if (pos < input.length && (input[pos] === '"' || input[pos] === '\'')) {
      pos += 1;
    }

    const afterQuote = pos;
    pos = skipWhitespace(input, pos);
    const wsBeforeSep = pos - afterQuote;

    let hasColonOrEq = false;
    if (pos < input.length && (input[pos] === ':' || input[pos] === '=')) {
      hasColonOrEq = true;
      pos = skipWhitespace(input, pos + 1);
    }

    const validDelimiter = requireExplicitDelimiter
      ? (isCliFlag ? (hasColonOrEq || wsBeforeSep > 0) : hasColonOrEq)
      : (hasColonOrEq || wsBeforeSep > 0);
    if (!validDelimiter || pos >= input.length) {
      continue;
    }

    const assignEnd = pos;
    const valueStart = matchAuthSchemePrefix(input, assignEnd);
    if (valueStart >= input.length) {
      continue;
    }

    const firstChar = input[valueStart]!;
    const valueEnd = (firstChar === '"' || firstChar === '\'')
      ? scanQuotedValue(input, valueStart, firstChar)
      : scanUnquotedValue(input, valueStart);
    if (valueEnd < 0) {
      continue;
    }

    result += input.slice(cursor, assignEnd) + '[REDACTED]';
    cursor = valueEnd;
    ASSIGNMENT_KEYWORD.lastIndex = valueEnd;
  }

  return cursor === 0 ? input : result + input.slice(cursor);
}
