export type Protocol = 'sftp' | 'ftp' | 'ftps';
export type AuthType = 'agent' | 'privateKey' | 'password';
export type EnvironmentType = 'development' | 'staging' | 'production' | string;

export interface PathMapping {
  localPath: string;
  remotePath: string;
}

export interface ServerProfile {
  name: string;
  protocol: Protocol;
  host: string;
  port: number;
  username: string;
  authType: AuthType;
  privateKeyPath?: string;
  environment?: EnvironmentType;
  mappings: PathMapping[];
  exclude: string[];
  uploadOnSave: boolean;
  confirmOnProduction: boolean;
  atomicUpload: boolean;
}

export interface DeployConfig {
  defaultServer?: string;
  servers: ServerProfile[];
}

export interface MappedPath {
  mapping: PathMapping;
  localAbsolutePath: string;
  localRelativePath: string;
  remotePath: string;
}

export type SyncActionType = 'upload' | 'delete' | 'unchanged';

export interface SyncDiffEntry {
  type: SyncActionType;
  relativePath: string;
  localPath?: string;
  remotePath: string;
  localSize?: number;
  remoteSize?: number;
  localMtime?: number;
  remoteMtime?: number;
  reason: string;
  isDirectory: boolean;
}

export interface SyncPlan {
  serverName: string;
  mapping: PathMapping;
  entries: SyncDiffEntry[];
  toUpload: SyncDiffEntry[];
  toDelete: SyncDiffEntry[];
  unchangedCount: number;
}

export const REMOTE_URI_SCHEME = 'jetdeploy-remote';

export const DEFAULT_EXCLUDES: readonly string[] = [
  '.git/**',
  'node_modules/**',
  '.vscode/deploy.json',
  '**/.env*',
];

export const ALWAYS_EXCLUDED = '.vscode/deploy.json';
