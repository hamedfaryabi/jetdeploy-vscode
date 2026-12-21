import type { Protocol, ServerProfile } from '../types';
import type {
  CredentialsProvider,
  DeployAdapter,
  PutOptions,
  RemoteFileEntry,
  RemoteFileType,
} from './types';
import type { AdapterLogger } from './adapterFactory';

/**
 * Phase 2 placeholder adapter for FTP / FTPS protocols.
 *
 * Implements the full `DeployAdapter` contract so `AdapterPool` and all
 * services can route `'ftp'` and `'ftps'` profiles cleanly. To enable FTP/FTPS
 * in Phase 2, add `basic-ftp` to package.json and implement the client lifecycle
 * methods below.
 */
export class FtpAdapter implements DeployAdapter {
  public readonly protocol: Protocol;

  constructor(
    private readonly profile: ServerProfile,
    // Reserved for Phase 2 (`basic-ftp` authentication & logging)
    _credentialsProvider?: CredentialsProvider,
    _logger?: AdapterLogger
  ) {
    this.protocol = profile.protocol === 'ftps' ? 'ftps' : 'ftp';
  }

  private unsupportedError(operation: string): Error {
    return new Error(
      `FTP/FTPS support is planned for Phase 2 (plug in "basic-ftp" in FtpAdapter). ` +
        `Cannot execute "${operation}" on server "${this.profile.name}" using protocol "${this.protocol}"; ` +
        `only "sftp" is active in Phase 1.`
    );
  }

  public isConnected(): boolean {
    return false;
  }

  public async connect(): Promise<void> {
    throw this.unsupportedError('connect');
  }

  public async stat(_remotePath: string): Promise<RemoteFileEntry | null> {
    throw this.unsupportedError('stat');
  }

  public async exists(_remotePath: string): Promise<RemoteFileType | false> {
    throw this.unsupportedError('exists');
  }

  public async list(_remoteDir: string): Promise<RemoteFileEntry[]> {
    throw this.unsupportedError('list');
  }

  public async get(_remotePath: string, _localPath: string): Promise<void> {
    throw this.unsupportedError('get');
  }

  public async getBuffer(_remotePath: string): Promise<Buffer> {
    throw this.unsupportedError('getBuffer');
  }

  public async put(
    _localPath: string,
    _remotePath: string,
    _options?: PutOptions
  ): Promise<void> {
    throw this.unsupportedError('put');
  }

  public async putBuffer(
    _content: Buffer,
    _remotePath: string,
    _options?: PutOptions
  ): Promise<void> {
    throw this.unsupportedError('putBuffer');
  }

  public async mkdir(_remoteDir: string, _recursive?: boolean): Promise<void> {
    throw this.unsupportedError('mkdir');
  }

  public async delete(_remotePath: string): Promise<void> {
    throw this.unsupportedError('delete');
  }

  public async rmdir(_remoteDir: string, _recursive?: boolean): Promise<void> {
    throw this.unsupportedError('rmdir');
  }

  public async rename(_oldRemotePath: string, _newRemotePath: string): Promise<void> {
    throw this.unsupportedError('rename');
  }

  public async close(): Promise<void> {
    // Safe no-op so AdapterPool.invalidate() and extension deactivation never fail.
  }
}
