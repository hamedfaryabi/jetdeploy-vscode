import type { ServerProfile } from '../types';
import type { CredentialsProvider, DeployAdapter } from './types';
import { FtpAdapter } from './ftpAdapter';
import { SftpAdapter } from './sftpAdapter';

/**
 * Minimal structural logger interface accepted by transport adapters and the
 * connection pool so adapters have zero dependency on VS Code or ConfigManager.
 */
export interface AdapterLogger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string, err?: unknown): void;
  logTransfer?(
    action: 'UPLOAD' | 'DOWNLOAD' | 'DELETE' | 'SKIP' | 'DIFF' | 'SYNC' | 'CONNECT',
    message: string
  ): void;
}

interface PooledEntry {
  fingerprint: string;
  adapter: DeployAdapter;
}

/**
 * Computes a structural fingerprint of a server profile's connection-affecting
 * fields so config edits automatically evict stale connections.
 */
export function computeProfileFingerprint(profile: ServerProfile): string {
  return JSON.stringify({
    name: profile.name,
    protocol: profile.protocol,
    host: profile.host,
    port: profile.port,
    username: profile.username,
    authType: profile.authType,
    privateKeyPath: profile.privateKeyPath ?? '',
    atomicUpload: profile.atomicUpload,
  });
}

/**
 * Instantiates a fresh, unconnected `DeployAdapter` matching `profile.protocol`.
 */
export function createAdapter(
  profile: ServerProfile,
  credentialsProvider: CredentialsProvider,
  logger?: AdapterLogger
): DeployAdapter {
  switch (profile.protocol) {
    case 'sftp':
      return new SftpAdapter(profile, credentialsProvider, logger);
    case 'ftp':
    case 'ftps':
      return new FtpAdapter(profile, credentialsProvider, logger);
    default:
      throw new Error(
        `Unsupported deployment protocol "${String(profile.protocol)}" on server "${profile.name}".`
      );
  }
}

/**
 * Manages pooled `DeployAdapter` instances keyed by server profile name and
 * connection fingerprint. Changing host/port/username/protocol/auth/key
 * automatically closes the stale adapter and creates a fresh one.
 */
export class AdapterPool {
  private readonly pool = new Map<string, PooledEntry>();

  constructor(
    private readonly credentialsProvider: CredentialsProvider,
    private readonly logger?: AdapterLogger
  ) {}

  /**
   * Returns a pooled adapter for `profile` without initiating a connection.
   * If the profile's connection fingerprint changed, the stale adapter is
   * evicted and closed asynchronously while a fresh adapter is returned.
   */
  public getAdapterUnconnected(profile: ServerProfile): DeployAdapter {
    const fingerprint = computeProfileFingerprint(profile);
    const existing = this.pool.get(profile.name);

    if (existing && existing.fingerprint === fingerprint) {
      return existing.adapter;
    }

    if (existing) {
      this.pool.delete(profile.name);
      void existing.adapter.close().catch((err) => {
        this.logger?.warn(
          `Failed to close stale adapter for "${profile.name}": ${err instanceof Error ? err.message : String(err)}`
        );
      });
    }

    const adapter = createAdapter(profile, this.credentialsProvider, this.logger);
    this.pool.set(profile.name, { fingerprint, adapter });
    return adapter;
  }

  /**
   * Returns a connected pooled adapter for `profile`.
   * If the profile's connection fingerprint changed, the stale adapter is
   * awaited and closed cleanly before opening the new connection.
   */
  public async getAdapter(profile: ServerProfile): Promise<DeployAdapter> {
    const fingerprint = computeProfileFingerprint(profile);
    const existing = this.pool.get(profile.name);

    if (existing && existing.fingerprint !== fingerprint) {
      await this.invalidate(profile.name);
    }

    const adapter = this.getAdapterUnconnected(profile);
    await adapter.connect();
    return adapter;
  }

  /**
   * Closes and evicts one pooled adapter (when `serverName` is provided)
   * or all pooled adapters (when omitted).
   */
  public async invalidate(serverName?: string): Promise<void> {
    if (serverName !== undefined) {
      const entry = this.pool.get(serverName);
      if (!entry) {
        return;
      }
      this.pool.delete(serverName);
      try {
        await entry.adapter.close();
      } catch (err) {
        this.logger?.warn(
          `Error closing adapter for "${serverName}": ${err instanceof Error ? err.message : String(err)}`
        );
      }
      return;
    }

    const entries = Array.from(this.pool.entries());
    this.pool.clear();
    await Promise.allSettled(
      entries.map(async ([name, entry]) => {
        try {
          await entry.adapter.close();
        } catch (err) {
          this.logger?.warn(
            `Error closing adapter for "${name}": ${err instanceof Error ? err.message : String(err)}`
          );
        }
      })
    );
  }

  /**
   * Closes all pooled connections and releases resources.
   */
  public async dispose(): Promise<void> {
    await this.invalidate();
  }
}
