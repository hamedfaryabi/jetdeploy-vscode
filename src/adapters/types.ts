import { Protocol, ServerProfile } from '../types';

export type RemoteFileType = 'file' | 'directory' | 'symlink' | 'other';

export interface RemoteFileEntry {
  name: string;
  path: string;
  type: RemoteFileType;
  size: number;
  modifyTime: number;
  rights?: {
    user: string;
    group: string;
    other: string;
  };
}

export interface AdapterCredentials {
  password?: string;
  passphrase?: string;
}

export type CredentialsProvider = (
  profile: ServerProfile,
  kind: 'password' | 'passphrase'
) => Promise<string | undefined>;

export interface PutOptions {
  atomic?: boolean;
  ensureDir?: boolean;
}

export interface DeployAdapter {
  readonly protocol: Protocol;
  connect(): Promise<void>;
  isConnected(): boolean;
  stat(remotePath: string): Promise<RemoteFileEntry | null>;
  exists(remotePath: string): Promise<RemoteFileType | false>;
  list(remoteDir: string): Promise<RemoteFileEntry[]>;
  get(remotePath: string, localPath: string): Promise<void>;
  getBuffer(remotePath: string): Promise<Buffer>;
  put(localPath: string, remotePath: string, options?: PutOptions): Promise<void>;
  putBuffer(content: Buffer, remotePath: string, options?: PutOptions): Promise<void>;
  mkdir(remoteDir: string, recursive?: boolean): Promise<void>;
  delete(remotePath: string): Promise<void>;
  rmdir(remoteDir: string, recursive?: boolean): Promise<void>;
  rename(oldRemotePath: string, newRemotePath: string): Promise<void>;
  close(): Promise<void>;
}
