import * as path from 'path';
import type * as vscode from 'vscode';
import { DeployAdapter } from '../adapters/types';
import { REMOTE_URI_SCHEME, ServerProfile } from '../types';

function loadVscode(): typeof vscode {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require('vscode') as typeof vscode;
}

export interface RemoteContentLogger {
  info(msg: string): void;
  warn(msg: string): void;
  error(msg: string, err?: unknown): void;
  logTransfer?(
    action: 'UPLOAD' | 'DOWNLOAD' | 'DELETE' | 'SKIP' | 'DIFF' | 'SYNC' | 'CONNECT',
    msg: string
  ): void;
}

export interface RemoteContentProviderDeps {
  getProfile: (serverName: string) => ServerProfile | undefined;
  getAdapter: (profile: ServerProfile) => Promise<DeployAdapter>;
  logger: RemoteContentLogger;
}

export interface ParsedRemoteUri {
  serverName: string;
  remotePath: string;
}

/**
 * Normalizes a remote POSIX path, guaranteeing a leading `/` and no backslashes.
 */
export function normalizeRemotePath(remotePath: string): string {
  const posix = remotePath.replace(/\\/g, '/').trim();
  if (!posix || posix === '/') {
    return '/';
  }
  const withLeadingSlash = posix.startsWith('/') ? posix : `/${posix}`;
  const normalized = path.posix.normalize(withLeadingSlash);
  if (normalized.length > 1 && normalized.endsWith('/')) {
    return normalized.slice(0, -1);
  }
  return normalized;
}

/**
 * Pure string encoder for `jetdeploy-remote://<encodedServerName>/<encodedRemotePath>`.
 * Encodes each path segment individually so leading `/` and path separators are preserved
 * without double-encoding.
 */
export function buildRemoteUriString(serverName: string, remotePath: string): string {
  if (!serverName || serverName.trim().length === 0) {
    throw new Error('Server name must not be empty when building remote URI.');
  }
  const normalized = normalizeRemotePath(remotePath);
  const encodedServer = encodeURIComponent(serverName);
  const encodedPath =
    normalized === '/'
      ? '/'
      : '/' +
        normalized
          .slice(1)
          .split('/')
          .map((segment) => encodeURIComponent(segment))
          .join('/');
  return `${REMOTE_URI_SCHEME}://${encodedServer}${encodedPath}`;
}

/**
 * Pure string decoder that reverses `buildRemoteUriString`.
 */
export function parseRemoteUriString(uriString: string): ParsedRemoteUri {
  const prefix = `${REMOTE_URI_SCHEME}://`;
  if (!uriString.startsWith(prefix)) {
    throw new Error(`Invalid remote URI scheme in "${uriString}". Expected "${REMOTE_URI_SCHEME}://".`);
  }

  const remainder = uriString.slice(prefix.length);
  const slashIndex = remainder.indexOf('/');
  const rawServer = slashIndex === -1 ? remainder : remainder.slice(0, slashIndex);
  const rawPath = slashIndex === -1 ? '/' : remainder.slice(slashIndex);

  if (!rawServer) {
    throw new Error(`Missing server name in remote URI "${uriString}".`);
  }

  const serverName = decodeURIComponent(rawServer);
  const decodedPath =
    rawPath === '/'
      ? '/'
      : '/' +
        rawPath
          .slice(1)
          .split('/')
          .map((segment) => decodeURIComponent(segment))
          .join('/');

  return {
    serverName,
    remotePath: normalizeRemotePath(decodedPath),
  };
}

/**
 * Creates a VS Code URI for a remote file using the `jetdeploy-remote` scheme.
 * Uses `vscode.Uri.from` with decoded authority and normalized POSIX path so VS Code
 * handles percent-encoding once cleanly without double-encoding.
 */
export function buildRemoteUri(serverName: string, remotePath: string): vscode.Uri {
  if (!serverName || serverName.trim().length === 0) {
    throw new Error('Server name must not be empty when building remote URI.');
  }
  const normalized = normalizeRemotePath(remotePath);
  return loadVscode().Uri.from({
    scheme: REMOTE_URI_SCHEME,
    authority: serverName,
    path: normalized,
  });
}

/**
 * Parses a `jetdeploy-remote://` VS Code URI back into `{ serverName, remotePath }`.
 */
export function parseRemoteUri(
  uri: Pick<vscode.Uri, 'scheme' | 'authority' | 'path'>
): ParsedRemoteUri {
  if (uri.scheme !== REMOTE_URI_SCHEME) {
    throw new Error(
      `Unsupported URI scheme "${uri.scheme}". Expected "${REMOTE_URI_SCHEME}".`
    );
  }
  if (!uri.authority) {
    throw new Error('Remote URI is missing server name (authority).');
  }

  return {
    serverName: uri.authority,
    remotePath: normalizeRemotePath(uri.path || '/'),
  };
}

/**
 * Heuristic check for binary file content (NUL bytes or high ratio of control bytes).
 */
export function isBinaryBuffer(buffer: Buffer): boolean {
  const sampleLength = Math.min(buffer.length, 8192);
  if (sampleLength === 0) {
    return false;
  }

  let suspiciousControlBytes = 0;
  for (let i = 0; i < sampleLength; i += 1) {
    const byte = buffer[i];
    if (byte === 0x00) {
      return true;
    }
    // Non-whitespace ASCII control bytes (excluding \t=0x09, \n=0x0A, \f=0x0C, \r=0x0D)
    if (byte < 0x09 || (byte > 0x0d && byte < 0x20 && byte !== 0x1b)) {
      suspiciousControlBytes += 1;
    }
  }

  return suspiciousControlBytes / sampleLength > 0.3;
}

export function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) {
    return '0 B';
  }
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  return `${value.toFixed(value >= 100 ? 0 : 1)} ${units[unitIndex]}`;
}

/**
 * Read-only TextDocumentContentProvider backing `jetdeploy-remote://` URIs for
 * `vscode.diff` and Remote Explorer read-only previews. Never writes to local workspace.
 */
export class RemoteContentProvider implements vscode.TextDocumentContentProvider, vscode.Disposable {
  private readonly _onDidChange: vscode.EventEmitter<vscode.Uri>;
  readonly onDidChange: vscode.Event<vscode.Uri>;

  constructor(private readonly deps: RemoteContentProviderDeps) {
    const vscodeApi = loadVscode();
    this._onDidChange = new vscodeApi.EventEmitter<vscode.Uri>();
    this.onDidChange = this._onDidChange.event;
  }

  async provideTextDocumentContent(
    uri: vscode.Uri,
    token: vscode.CancellationToken
  ): Promise<string> {
    const { serverName, remotePath } = parseRemoteUri(uri);

    if (token.isCancellationRequested) {
      throw new Error('Remote content fetch cancelled.');
    }

    const profile = this.deps.getProfile(serverName);
    if (!profile) {
      const msg = `Deployment server profile "${serverName}" not found.`;
      this.deps.logger.error(msg);
      throw new Error(msg);
    }

    try {
      const adapter = await this.deps.getAdapter(profile);
      if (token.isCancellationRequested) {
        throw new Error('Remote content fetch cancelled.');
      }

      const buffer = await adapter.getBuffer(remotePath);
      if (token.isCancellationRequested) {
        throw new Error('Remote content fetch cancelled.');
      }

      const logMsg = `Fetched remote content ${serverName}:${remotePath} (${formatByteSize(buffer.length)})`;
      if (this.deps.logger.logTransfer) {
        this.deps.logger.logTransfer('DIFF', logMsg);
      } else {
        this.deps.logger.info(logMsg);
      }

      if (isBinaryBuffer(buffer)) {
        return [
          '[JetDeploy] Binary file preview is not supported.',
          '',
          `Server: ${serverName}`,
          `Remote Path: ${remotePath}`,
          `Size: ${formatByteSize(buffer.length)} (${buffer.length} bytes)`,
          '',
          'Download this file locally to inspect it with a binary viewer.',
        ].join('\n');
      }

      return buffer.toString('utf8');
    } catch (error) {
      this.deps.logger.error(
        `Failed to fetch remote content for ${serverName}:${remotePath}`,
        error
      );
      throw error;
    }
  }

  /**
   * Notifies VS Code to re-fetch remote content for the given virtual URI so repeated
   * Compare or Open calls never display stale cached content.
   */
  refresh(uri: vscode.Uri): void {
    this._onDidChange.fire(uri);
  }

  dispose(): void {
    this._onDidChange.dispose();
  }
}
