import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { redactSensitiveAssignments } from '../utils/redactAssignment.js';

export type LogLevel = 'INFO' | 'WARN' | 'ERROR' | 'DEBUG';
export interface LogContext {
  shard?: string;
  component?: string;
  event?: string;
}

export interface LoggerOptions {
  path?: string;
  now?: () => Date;
}

const sensitiveName = /(?:token|key|secret|password|authorization)$/i;
const credential = /\b(?:Bearer\s+|Basic\s+|sk-|gh[pousr]_|github_pat_|sq[apu]_)[\w.+/=-]+/gi;

function redact(value: string): string {
  let safe = value;
  for (const [name, secret] of Object.entries(process.env)) {
    if (secret && secret.length >= 4 && sensitiveName.test(name)) safe = safe.replaceAll(secret, '[REDACTED]');
  }
  return redactSensitiveAssignments(safe, false).replace(credential, '[REDACTED]');
}

export class Logger {
  readonly path: string;
  private readonly now: () => Date;

  constructor(options: LoggerOptions = {}) {
    this.path = resolve(options.path ?? 'runs/night-shift.log');
    this.now = options.now ?? (() => new Date());
  }

  log(level: LogLevel, message: string, context: LogContext = {}): void {
    const date = this.now();
    const local = [date.getHours(), date.getMinutes(), date.getSeconds()]
      .map(n => String(n).padStart(2, '0')).join(':');
    const line = JSON.stringify({
      timestamp: date.toISOString(), local, level,
      shard: context.shard, component: context.component, event: context.event, message,
    }, (key, value) => typeof value === 'string' && !['timestamp', 'local', 'level'].includes(key)
      ? redact(value) : value);
    mkdirSync(dirname(this.path), { recursive: true });
    appendFileSync(this.path, line + '\n', { mode: 0o600 });
  }

  info(message: string, context?: LogContext): void { this.log('INFO', message, context); }
  warn(message: string, context?: LogContext): void { this.log('WARN', message, context); }
  error(message: string, context?: LogContext): void { this.log('ERROR', message, context); }
  debug(message: string, context?: LogContext): void { this.log('DEBUG', message, context); }
}
