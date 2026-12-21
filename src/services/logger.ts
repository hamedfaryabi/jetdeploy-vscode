import type * as vscode from 'vscode';

export type TransferLogAction =
  | 'UPLOAD'
  | 'DOWNLOAD'
  | 'DELETE'
  | 'SKIP'
  | 'DIFF'
  | 'SYNC'
  | 'CONNECT';

export type LogLevel = 'INFO' | 'WARN' | 'ERROR';

export interface ILogger {
  info(msg: string): void;
  warn(msg: string): void;
  error(msg: string, err?: unknown): void;
  logTransfer(action: TransferLogAction, msg: string): void;
}

const SECRET_REDACTION_PATTERNS: ReadonlyArray<{ pattern: RegExp; replacement: string }> = [
  {
    pattern: /(["']?(?:password|passphrase)["']?\s*[:=]\s*)(["'])(?:\\.|(?!\2).)*\2/gi,
    replacement: '$1"[REDACTED]"',
  },
  {
    pattern: /\b(password|passphrase)\s*[:=]\s*[^\s,;}"']+/gi,
    replacement: '$1=[REDACTED]',
  },
];

let vscodeModule: typeof vscode | undefined;
function getVscode(): typeof vscode {
  if (!vscodeModule) {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    vscodeModule = require('vscode') as typeof vscode;
  }
  return vscodeModule;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function pad3(n: number): string {
  return String(n).padStart(3, '0');
}

/**
 * Formats a timestamp as `YYYY-MM-DD HH:mm:ss.SSS` in local time.
 */
export function formatTimestamp(date: Date = new Date()): string {
  const year = date.getFullYear();
  const month = pad2(date.getMonth() + 1);
  const day = pad2(date.getDate());
  const hours = pad2(date.getHours());
  const minutes = pad2(date.getMinutes());
  const seconds = pad2(date.getSeconds());
  const millis = pad3(date.getMilliseconds());
  return `${year}-${month}-${day} ${hours}:${minutes}:${seconds}.${millis}`;
}

/**
 * Defensively redacts common password/passphrase key-value patterns from log lines.
 */
export function sanitizeLogMessage(message: string): string {
  let sanitized = message;
  for (const { pattern, replacement } of SECRET_REDACTION_PATTERNS) {
    sanitized = sanitized.replace(pattern, replacement);
  }
  return sanitized;
}

function formatError(err: unknown): string {
  if (err instanceof Error) {
    const code = (err as NodeJS.ErrnoException).code;
    const codeSuffix = code ? ` (code: ${String(code)})` : '';
    return sanitizeLogMessage(`${err.name}: ${err.message}${codeSuffix}`);
  }
  if (typeof err === 'string') {
    return sanitizeLogMessage(err);
  }
  try {
    return sanitizeLogMessage(JSON.stringify(err));
  } catch {
    return sanitizeLogMessage(String(err));
  }
}

export class DeploymentLogger implements vscode.Disposable, ILogger {
  private readonly channel: vscode.OutputChannel;

  constructor(channelName = 'Deployment') {
    this.channel = getVscode().window.createOutputChannel(channelName);
  }

  public info(msg: string): void {
    this.writeLine('INFO', msg);
  }

  public warn(msg: string): void {
    this.writeLine('WARN', msg);
  }

  public error(msg: string, err?: unknown): void {
    const suffix = err !== undefined ? ` — ${formatError(err)}` : '';
    this.writeLine('ERROR', `${msg}${suffix}`);
  }

  public logTransfer(action: TransferLogAction, msg: string): void {
    this.writeLine(action, msg);
  }

  public show(preserveFocus = true): void {
    this.channel.show(preserveFocus);
  }

  public dispose(): void {
    this.channel.dispose();
  }

  private writeLine(tag: LogLevel | TransferLogAction, msg: string): void {
    const timestamp = formatTimestamp();
    const safeMsg = sanitizeLogMessage(msg);
    this.channel.appendLine(`[${timestamp}] [${tag}] ${safeMsg}`);
  }
}
