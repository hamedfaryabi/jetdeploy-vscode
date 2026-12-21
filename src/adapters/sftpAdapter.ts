import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import SftpClient from 'ssh2-sftp-client';
import type { Protocol, ServerProfile } from '../types';
import type {
  CredentialsProvider,
  DeployAdapter,
  PutOptions,
  RemoteFileEntry,
  RemoteFileType,
} from './types';
import type { AdapterLogger } from './adapterFactory';

export type { AdapterLogger };

const CONNECT_READY_TIMEOUT_MS = 20_000;
const KEEPALIVE_INTERVAL_MS = 15_000;
const KEEPALIVE_COUNT_MAX = 3;

/**
 * Expands a leading `~` in a filesystem path using `os.homedir()`.
 */
export function expandHomePath(filePath: string): string {
  if (filePath === '~') {
    return os.homedir();
  }
  if (filePath.startsWith('~/') || filePath.startsWith('~\\')) {
    return path.join(os.homedir(), filePath.slice(2));
  }
  return filePath;
}

/**
 * Normalizes a remote path to POSIX format, eliminating backslashes and
 * redundant trailing slashes (while preserving root `/`).
 */
export function normalizeRemotePath(remotePath: string): string {
  const replaced = remotePath.replace(/\\/g, '/').trim();
  if (!replaced) {
    return '/';
  }
  let normalized = path.posix.normalize(replaced);
  if (normalized.length > 1 && normalized.endsWith('/')) {
    normalized = normalized.slice(0, -1);
  }
  return normalized;
}

/**
 * Detects whether a PEM or OpenSSH private key buffer is encrypted and
 * requires a passphrase.
 */
export function isPrivateKeyEncrypted(keyBuffer: Buffer): boolean {
  const text = keyBuffer.toString('utf8');

  // Legacy PEM (Proc-Type: 4,ENCRYPTED) or PKCS#8 (BEGIN ENCRYPTED PRIVATE KEY)
  if (text.includes('ENCRYPTED')) {
    return true;
  }

  // OpenSSH format: -----BEGIN OPENSSH PRIVATE KEY-----
  const openSshMatch = text.match(
    /-----BEGIN OPENSSH PRIVATE KEY-----([\s\S]+?)-----END OPENSSH PRIVATE KEY-----/
  );
  if (openSshMatch) {
    try {
      const b64 = openSshMatch[1].replace(/\s+/g, '');
      const raw = Buffer.from(b64, 'base64');
      const magic = 'openssh-key-v1\0';
      if (raw.length > magic.length + 4 && raw.subarray(0, magic.length).toString('ascii') === magic) {
        const cipherLen = raw.readUInt32BE(magic.length);
        const cipherStart = magic.length + 4;
        if (cipherStart + cipherLen <= raw.length) {
          const cipherName = raw.subarray(cipherStart, cipherStart + cipherLen).toString('ascii');
          return cipherName !== 'none';
        }
      }
    } catch {
      // Fall through to runtime detection if key parsing fails
    }
  }

  return false;
}

function getErrorCode(err: unknown): string | number | undefined {
  if (typeof err === 'object' && err !== null && 'code' in err) {
    return (err as { code?: string | number }).code;
  }
  return undefined;
}

function getErrorMessage(err: unknown): string {
  if (err instanceof Error) {
    return err.message;
  }
  return String(err);
}

function isNotFoundError(err: unknown): boolean {
  const code = getErrorCode(err);
  if (code === 'ENOENT' || code === 2 || code === '2') {
    return true;
  }
  const msg = getErrorMessage(err).toLowerCase();
  return msg.includes('no such file') || msg.includes('enoent');
}

function isPassphraseError(err: unknown): boolean {
  const msg = getErrorMessage(err).toLowerCase();
  return (
    msg.includes('passphrase') ||
    msg.includes('encrypted private key') ||
    msg.includes('cannot parse privatekey') ||
    msg.includes('bad decrypt') ||
    msg.includes('malformed private key')
  );
}

function isAuthError(err: unknown): boolean {
  const msg = getErrorMessage(err).toLowerCase();
  return (
    msg.includes('all configured authentication methods failed') ||
    msg.includes('authentication') ||
    msg.includes('permission denied') ||
    msg.includes('passphrase') ||
    msg.includes('prompt cancelled')
  );
}

function isTransientConnectionError(err: unknown): boolean {
  if (isAuthError(err) || isNotFoundError(err)) {
    return false;
  }
  const code = getErrorCode(err);
  if (
    code === 'ECONNRESET' ||
    code === 'EPIPE' ||
    code === 'ETIMEDOUT' ||
    code === 'ECONNABORTED' ||
    code === 'ERR_NOT_CONNECTED'
  ) {
    return true;
  }
  const msg = getErrorMessage(err).toLowerCase();
  return (
    msg.includes('no sftp connection') ||
    msg.includes('not connected') ||
    msg.includes('connection closed') ||
    msg.includes('connection lost') ||
    msg.includes('client closed') ||
    msg.includes('socket hang up') ||
    msg.includes('keepalive timeout') ||
    msg.includes('econnreset') ||
    msg.includes('epipe')
  );
}

function mapFileType(rawType: string): RemoteFileType {
  switch (rawType) {
    case 'd':
      return 'directory';
    case '-':
      return 'file';
    case 'l':
      return 'symlink';
    default:
      return 'other';
  }
}

function modeToRights(
  mode: number | undefined
): { user: string; group: string; other: string } | undefined {
  if (typeof mode !== 'number') {
    return undefined;
  }
  const fmt = (bits: number): string =>
    (bits & 4 ? 'r' : '-') + (bits & 2 ? 'w' : '-') + (bits & 1 ? 'x' : '-');
  return {
    user: fmt((mode >> 6) & 7),
    group: fmt((mode >> 3) & 7),
    other: fmt(mode & 7),
  };
}

/**
 * SFTP transport adapter backed by `ssh2-sftp-client`.
 *
 * Features:
 * - Supports `agent`, `privateKey` (with `~` expansion and encrypted-key passphrase prompts),
 *   and `password` authentication without ever logging secret values.
 * - Deduplicates concurrent `connect()` calls and transparently reconnects once on
 *   transient dropped-connection errors.
 * - Atomic uploads using same-directory temporary files with `posixRename` and safe
 *   fallback + orphan temp file cleanup.
 */
export class SftpAdapter implements DeployAdapter {
  public readonly protocol: Protocol = 'sftp';

  private client: SftpClient | null = null;
  private connected = false;
  private connectPromise: Promise<void> | null = null;

  constructor(
    private readonly profile: ServerProfile,
    private readonly credentialsProvider: CredentialsProvider,
    private readonly logger?: AdapterLogger
  ) {}

  public isConnected(): boolean {
    return this.connected && this.client !== null;
  }

  public async connect(): Promise<void> {
    if (this.connected && this.client) {
      return;
    }
    if (this.connectPromise) {
      return this.connectPromise;
    }

    this.connectPromise = this.doConnect().finally(() => {
      this.connectPromise = null;
    });
    return this.connectPromise;
  }

  private async doConnect(): Promise<void> {
    await this.cleanupClient();

    const baseConfig: SftpClient.ConnectOptions = {
      host: this.profile.host,
      port: this.profile.port || 22,
      username: this.profile.username,
      readyTimeout: CONNECT_READY_TIMEOUT_MS,
      retries: 0,
      keepaliveInterval: KEEPALIVE_INTERVAL_MS,
      keepaliveCountMax: KEEPALIVE_COUNT_MAX,
    };

    const authType = this.profile.authType || 'agent';

    if (authType === 'agent') {
      const agentSock = process.env.SSH_AUTH_SOCK;
      if (!agentSock) {
        throw new Error(
          `SSH agent authentication for "${this.profile.name}" requires the SSH_AUTH_SOCK environment variable to be set. ` +
            `Start ssh-agent (e.g., "eval $(ssh-agent) && ssh-add") or configure authType as "privateKey" or "password".`
        );
      }
      await this.connectWithConfig({ ...baseConfig, agent: agentSock });
      return;
    }

    if (authType === 'password') {
      const password = await this.credentialsProvider(this.profile, 'password');
      if (password === undefined) {
        throw new Error(`Password prompt cancelled for server "${this.profile.name}".`);
      }
      await this.connectWithConfig({ ...baseConfig, password });
      return;
    }

    if (authType === 'privateKey') {
      const rawKeyPath = this.profile.privateKeyPath?.trim();
      if (!rawKeyPath) {
        throw new Error(
          `Server "${this.profile.name}" uses authType "privateKey" but "privateKeyPath" is not configured.`
        );
      }

      const resolvedKeyPath = expandHomePath(rawKeyPath);
      let privateKey: Buffer;
      try {
        privateKey = await fs.promises.readFile(resolvedKeyPath);
      } catch (err) {
        const code = getErrorCode(err);
        if (code === 'ENOENT') {
          throw new Error(
            `Private key file not found at "${resolvedKeyPath}" (configured as "${rawKeyPath}") for server "${this.profile.name}".`
          );
        }
        throw new Error(
          `Unable to read private key file "${resolvedKeyPath}" for server "${this.profile.name}": ${getErrorMessage(err)}`
        );
      }

      if (isPrivateKeyEncrypted(privateKey)) {
        const passphrase = await this.credentialsProvider(this.profile, 'passphrase');
        if (passphrase === undefined) {
          throw new Error(
            `Passphrase prompt cancelled for encrypted private key "${resolvedKeyPath}" on server "${this.profile.name}".`
          );
        }
        await this.connectWithConfig({ ...baseConfig, privateKey, passphrase });
        return;
      }

      try {
        await this.connectWithConfig({ ...baseConfig, privateKey });
      } catch (err) {
        if (!isPassphraseError(err)) {
          throw err;
        }
        // Fallback: key turned out to require a passphrase despite header inspection
        const passphrase = await this.credentialsProvider(this.profile, 'passphrase');
        if (passphrase === undefined) {
          throw new Error(
            `Passphrase prompt cancelled for private key "${resolvedKeyPath}" on server "${this.profile.name}".`
          );
        }
        await this.connectWithConfig({ ...baseConfig, privateKey, passphrase });
      }
      return;
    }

    throw new Error(
      `Unsupported authType "${String(authType)}" configured for server "${this.profile.name}".`
    );
  }

  private async connectWithConfig(config: SftpClient.ConnectOptions): Promise<void> {
    let client: SftpClient;

    const markDisconnected = (reason: string, err?: unknown) => {
      if (this.client === client && this.connected) {
        this.connected = false;
        if (err) {
          this.logger?.warn(
            `SFTP connection to "${this.profile.name}" (${reason}): ${getErrorMessage(err)}`
          );
        } else {
          this.logger?.info(`SFTP connection to "${this.profile.name}" closed (${reason}).`);
        }
      }
    };

    // Pass explicit callbacks to suppress ssh2-sftp-client's default console.log/console.error
    // global listeners while still tracking unexpected idle disconnects cleanly.
    client = new SftpClient(`jetdeploy-${this.profile.name}`, {
      end: () => markDisconnected('end'),
      close: () => markDisconnected('close'),
      error: (err: unknown) => markDisconnected('error', err),
    });

    client.on('end', () => markDisconnected('end'));
    client.on('close', () => markDisconnected('close'));
    client.on('error', (err: unknown) => markDisconnected('error', err));

    try {
      await client.connect(config);
      this.client = client;
      this.connected = true;
      const msg = `Connected to ${this.profile.name} (${this.profile.username}@${this.profile.host}:${this.profile.port || 22} via SFTP/${this.profile.authType})`;
      if (this.logger?.logTransfer) {
        this.logger.logTransfer('CONNECT', msg);
      } else {
        this.logger?.info(msg);
      }
    } catch (err) {
      this.connected = false;
      if (this.client === client) {
        this.client = null;
      }
      try {
        await client.end();
      } catch {
        // Ignore cleanup errors on failed connect
      }
      throw err;
    }
  }

  private async cleanupClient(): Promise<void> {
    const existing = this.client;
    this.client = null;
    this.connected = false;
    if (existing) {
      try {
        await existing.end();
      } catch {
        // Ignore errors when closing a stale client
      }
    }
  }

  private async ensureConnected(): Promise<SftpClient> {
    if (!this.connected || !this.client) {
      await this.connect();
    }
    if (!this.client) {
      throw new Error(`Failed to establish SFTP connection to "${this.profile.name}".`);
    }
    return this.client;
  }

  private async withReconnect<T>(
    operation: string,
    fn: (client: SftpClient) => Promise<T>
  ): Promise<T> {
    const client = await this.ensureConnected();
    try {
      return await fn(client);
    } catch (err) {
      if (!isTransientConnectionError(err)) {
        throw err;
      }
      this.logger?.warn(
        `Transient SFTP error during ${operation} on "${this.profile.name}" (${getErrorMessage(err)}); reconnecting once...`
      );
      await this.cleanupClient();
      const retryClient = await this.ensureConnected();
      return await fn(retryClient);
    }
  }

  public async stat(remotePath: string): Promise<RemoteFileEntry | null> {
    const normPath = normalizeRemotePath(remotePath);
    return this.withReconnect(`stat(${normPath})`, async (client) => {
      try {
        const stats = await client.stat(normPath);
        let type: RemoteFileType = 'other';
        if (stats.isDirectory) {
          type = 'directory';
        } else if (stats.isFile) {
          type = 'file';
        } else if (stats.isSymbolicLink) {
          type = 'symlink';
        }
        return {
          name: normPath === '/' ? '/' : path.posix.basename(normPath),
          path: normPath,
          type,
          size: stats.size ?? 0,
          modifyTime: stats.modifyTime ?? 0,
          rights: modeToRights(stats.mode),
        };
      } catch (err) {
        if (isNotFoundError(err)) {
          return null;
        }
        throw err;
      }
    });
  }

  public async exists(remotePath: string): Promise<RemoteFileType | false> {
    const normPath = normalizeRemotePath(remotePath);
    return this.withReconnect(`exists(${normPath})`, async (client) => {
      const result = await client.exists(normPath);
      if (!result) {
        return false;
      }
      if (typeof result === 'string') {
        return mapFileType(result);
      }
      return 'other';
    });
  }

  public async list(remoteDir: string): Promise<RemoteFileEntry[]> {
    const normDir = normalizeRemotePath(remoteDir);
    return this.withReconnect(`list(${normDir})`, async (client) => {
      const items = await client.list(normDir);
      const entries: RemoteFileEntry[] = [];

      for (const item of items) {
        if (item.name === '.' || item.name === '..') {
          continue;
        }
        const entryPath = path.posix.join(normDir, item.name);
        entries.push({
          name: item.name,
          path: entryPath,
          type: mapFileType(item.type),
          size: item.size ?? 0,
          modifyTime: item.modifyTime ?? 0,
          rights: item.rights
            ? {
                user: item.rights.user,
                group: item.rights.group,
                other: item.rights.other,
              }
            : undefined,
        });
      }

      entries.sort((a, b) => {
        const aIsDir = a.type === 'directory' ? 0 : 1;
        const bIsDir = b.type === 'directory' ? 0 : 1;
        if (aIsDir !== bIsDir) {
          return aIsDir - bIsDir;
        }
        const cmp = a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
        return cmp !== 0 ? cmp : a.name.localeCompare(b.name);
      });

      return entries;
    });
  }

  public async get(remotePath: string, localPath: string): Promise<void> {
    const normPath = normalizeRemotePath(remotePath);
    await fs.promises.mkdir(path.dirname(localPath), { recursive: true });
    await this.withReconnect(`get(${normPath})`, async (client) => {
      await client.get(normPath, localPath);
    });
  }

  public async getBuffer(remotePath: string): Promise<Buffer> {
    const normPath = normalizeRemotePath(remotePath);
    return this.withReconnect(`getBuffer(${normPath})`, async (client) => {
      const result = await client.get(normPath);
      if (Buffer.isBuffer(result)) {
        return result;
      }
      if (typeof result === 'string') {
        return Buffer.from(result, 'utf8');
      }
      throw new Error(`Unexpected non-buffer response when reading remote file "${normPath}".`);
    });
  }

  public async put(
    localPath: string,
    remotePath: string,
    options?: PutOptions
  ): Promise<void> {
    // Fail fast if local source cannot be read before touching remote filesystem
    await fs.promises.access(localPath, fs.constants.R_OK);
    await this.putSource(localPath, remotePath, options);
  }

  public async putBuffer(
    content: Buffer,
    remotePath: string,
    options?: PutOptions
  ): Promise<void> {
    await this.putSource(content, remotePath, options);
  }

  private async putSource(
    source: string | Buffer,
    remotePath: string,
    options?: PutOptions
  ): Promise<void> {
    const normPath = normalizeRemotePath(remotePath);
    const ensureDir = options?.ensureDir !== false;
    const useAtomic = options?.atomic ?? this.profile.atomicUpload;

    await this.withReconnect(`put(${normPath})`, async (client) => {
      if (ensureDir) {
        const parentDir = path.posix.dirname(normPath);
        if (parentDir && parentDir !== '/' && parentDir !== '.') {
          await this.mkdirWithClient(client, parentDir, true);
        }
      }

      if (!useAtomic) {
        await client.put(source, normPath);
        return;
      }

      const dir = path.posix.dirname(normPath);
      const base = path.posix.basename(normPath);
      const uniqueSuffix = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
      const tempPath = path.posix.join(dir, `.${base}.tmp-${uniqueSuffix}`);

      try {
        await client.put(source, tempPath);
        await this.atomicRename(client, tempPath, normPath);
      } catch (err) {
        // Best-effort cleanup so no orphan .tmp-* file remains on the server
        try {
          await client.delete(tempPath, true);
        } catch {
          // Ignore cleanup errors (e.g., if temp file was never created or connection dropped)
        }
        throw err;
      }
    });
  }

  private async atomicRename(
    client: SftpClient,
    tempPath: string,
    targetPath: string
  ): Promise<void> {
    // Prefer OpenSSH posix-rename@openssh.com for true atomic overwrite
    try {
      await client.posixRename(tempPath, targetPath);
      return;
    } catch (posixErr) {
      if (isTransientConnectionError(posixErr)) {
        throw posixErr;
      }
      // Fall back to standard SFTP rename when posix-rename@openssh.com is unsupported
    }

    try {
      await client.rename(tempPath, targetPath);
      return;
    } catch (renameErr) {
      if (isTransientConnectionError(renameErr)) {
        throw renameErr;
      }
      // Standard SFTP v3 RENAME fails on some servers when targetPath already exists.
      // Delete target and retry rename once if target currently exists.
      const existingTarget = await client.exists(targetPath);
      if (!existingTarget) {
        throw renameErr;
      }
      await client.delete(targetPath, true);
      await client.rename(tempPath, targetPath);
    }
  }

  public async mkdir(remoteDir: string, recursive = true): Promise<void> {
    const normDir = normalizeRemotePath(remoteDir);
    if (normDir === '/' || normDir === '.') {
      return;
    }
    await this.withReconnect(`mkdir(${normDir})`, async (client) => {
      await this.mkdirWithClient(client, normDir, recursive);
    });
  }

  private async mkdirWithClient(
    client: SftpClient,
    normDir: string,
    recursive: boolean
  ): Promise<void> {
    try {
      await client.mkdir(normDir, recursive);
    } catch (err) {
      if (recursive && !isTransientConnectionError(err)) {
        // Some SFTP servers return a generic failure if the directory already exists
        const existing = await client.exists(normDir);
        if (existing === 'd') {
          return;
        }
      }
      throw err;
    }
  }

  public async delete(remotePath: string): Promise<void> {
    const normPath = normalizeRemotePath(remotePath);
    await this.withReconnect(`delete(${normPath})`, async (client) => {
      await client.delete(normPath);
    });
  }

  public async rmdir(remoteDir: string, recursive = true): Promise<void> {
    const normDir = normalizeRemotePath(remoteDir);
    await this.withReconnect(`rmdir(${normDir})`, async (client) => {
      await client.rmdir(normDir, recursive);
    });
  }

  public async rename(oldRemotePath: string, newRemotePath: string): Promise<void> {
    const normOld = normalizeRemotePath(oldRemotePath);
    const normNew = normalizeRemotePath(newRemotePath);
    await this.withReconnect(`rename(${normOld} -> ${normNew})`, async (client) => {
      await client.rename(normOld, normNew);
    });
  }

  public async close(): Promise<void> {
    this.connectPromise = null;
    await this.cleanupClient();
  }
}
