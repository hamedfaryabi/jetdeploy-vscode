import * as fs from 'fs';
import * as path from 'path';
import { DeployAdapter, RemoteFileEntry } from '../adapters/types';
import { PathMapping, ServerProfile, SyncDiffEntry, SyncPlan } from '../types';
import { TransferCancelledError, TransferQueue } from './transferQueue';

export interface SyncCancellationToken {
  readonly isCancellationRequested: boolean;
}

export type SyncProgressPhase = 'scan-local' | 'scan-remote' | 'compare' | 'upload' | 'delete';

export interface SyncProgressUpdate {
  phase: SyncProgressPhase;
  message: string;
  completed?: number;
  total?: number;
}

export type SyncProgressCallback = (progress: SyncProgressUpdate) => void;

export interface SyncLogger {
  info(msg: string): void;
  warn(msg: string): void;
  error(msg: string, err?: unknown): void;
  logTransfer?(
    action: 'UPLOAD' | 'DOWNLOAD' | 'DELETE' | 'SKIP' | 'DIFF' | 'SYNC' | 'CONNECT',
    msg: string
  ): void;
}

export type ExcludePredicate = (relativePath: string, excludePatterns: string[]) => boolean;

export interface CalculateSyncPlanOptions {
  workspaceRoot: string;
  profile: ServerProfile;
  adapter: DeployAdapter;
  isExcluded: ExcludePredicate;
  mappingFilter?: PathMapping;
  /** Tolerance in ms when comparing local vs remote mtimes. Default: 2000. */
  mtimeToleranceMs?: number;
  token?: SyncCancellationToken;
  onProgress?: SyncProgressCallback;
}

export interface ExecuteSyncPlanOptions {
  profile: ServerProfile;
  adapter: DeployAdapter;
  entriesToUpload: SyncDiffEntry[];
  entriesToDelete: SyncDiffEntry[];
  transferQueue?: TransferQueue;
  token?: SyncCancellationToken;
  onProgress?: SyncProgressCallback;
}

export interface SyncExecutionResult {
  uploaded: number;
  deleted: number;
  failed: Array<{ entry: SyncDiffEntry; error: string }>;
  cancelled: boolean;
}

interface LocalFileInfo {
  relativePath: string;
  absolutePath: string;
  size: number;
  mtimeMs: number;
}

interface RemoteScannedFile {
  relativePath: string;
  remotePath: string;
  size: number;
  modifyTime: number;
}

const DEFAULT_MTIME_TOLERANCE_MS = 2000;

function toPosixPath(filePath: string): string {
  return filePath.replace(/\\/g, '/');
}

function normalizeRemoteRoot(remotePath: string): string {
  const posix = toPosixPath(remotePath.trim() || '/');
  const withLeadingSlash = posix.startsWith('/') ? posix : `/${posix}`;
  const normalized = path.posix.normalize(withLeadingSlash);
  if (normalized.length > 1 && normalized.endsWith('/')) {
    return normalized.slice(0, -1);
  }
  return normalized;
}

function normalizeMtimeMs(timestamp: number): number {
  if (!Number.isFinite(timestamp) || timestamp <= 0) {
    return 0;
  }
  // Convert Unix seconds to milliseconds if an adapter provides second-resolution mtime
  return timestamp < 1e12 ? timestamp * 1000 : timestamp;
}

function compareLex(a: string, b: string): number {
  if (a < b) {
    return -1;
  }
  if (a > b) {
    return 1;
  }
  return 0;
}

function isNotFoundError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) {
    return false;
  }
  const err = error as { code?: unknown; message?: unknown };
  if (err.code === 'ENOENT' || err.code === 2 || err.code === 'ERR_NOT_FOUND') {
    return true;
  }
  if (typeof err.message === 'string' && /no such file|not exist|enoent/i.test(err.message)) {
    return true;
  }
  return false;
}

function hasNegationPattern(patterns: string[]): boolean {
  return patterns.some((p) => p.trim().startsWith('!'));
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Computes dry-run Local -> Remote diff plans and executes selected upload/delete
 * entries with progress reporting, cancellation, and TransferQueue integration.
 */
export class SyncService {
  constructor(private readonly logger?: SyncLogger) {}

  async calculateSyncPlan(options: CalculateSyncPlanOptions): Promise<SyncPlan[]> {
    const {
      workspaceRoot,
      profile,
      adapter,
      isExcluded,
      mappingFilter,
      mtimeToleranceMs = DEFAULT_MTIME_TOLERANCE_MS,
      token,
      onProgress,
    } = options;

    const mappings = mappingFilter ? [mappingFilter] : profile.mappings;
    const plans: SyncPlan[] = [];
    const canPruneExcludedDirs = !hasNegationPattern(profile.exclude);

    const resolvedWorkspace = path.resolve(workspaceRoot);

    for (const mapping of mappings) {
      if (token?.isCancellationRequested) {
        break;
      }

      const localRoot = path.resolve(resolvedWorkspace, mapping.localPath);
      const rawRel = path.relative(resolvedWorkspace, localRoot);
      if (
        rawRel === '..' ||
        rawRel.startsWith(`..${path.sep}`) ||
        rawRel.startsWith('../') ||
        rawRel.startsWith('..\\') ||
        path.isAbsolute(rawRel)
      ) {
        this.logger?.warn(
          `Skipping mapping "${mapping.localPath}" -> "${mapping.remotePath}": localPath resolves outside workspace root.`
        );
        continue;
      }

      const remoteRoot = normalizeRemoteRoot(mapping.remotePath);
      const rawRelPrefix = toPosixPath(rawRel);
      const workspacePrefix =
        rawRelPrefix === '' || rawRelPrefix === '.'
          ? ''
          : rawRelPrefix.replace(/^\/+|\/+$/g, '');

      const toWorkspaceRelative = (relWithinMapping: string): string => {
        const clean = toPosixPath(relWithinMapping).replace(/^\/+/, '');
        return workspacePrefix ? `${workspacePrefix}/${clean}` : clean;
      };

      const isPathExcluded = (relWithinMapping: string): boolean => {
        const wsRel = toWorkspaceRelative(relWithinMapping);
        return isExcluded(wsRel, profile.exclude);
      };

      const isDirExcluded = (relDirWithinMapping: string): boolean => {
        if (!canPruneExcludedDirs) {
          return false;
        }
        const wsDir = toWorkspaceRelative(relDirWithinMapping);
        return (
          isExcluded(wsDir, profile.exclude) ||
          (isExcluded(`${wsDir}/__jetdeploy_probe__`, profile.exclude) &&
            isExcluded(`${wsDir}/__jetdeploy_probe_a__/__jetdeploy_probe_b__`, profile.exclude))
        );
      };

      onProgress?.({
        phase: 'scan-local',
        message: `Scanning local files in ${mapping.localPath}...`,
      });

      const localFiles = await this.scanLocalFiles(
        localRoot,
        isPathExcluded,
        isDirExcluded,
        token
      );

      if (token?.isCancellationRequested) {
        break;
      }

      onProgress?.({
        phase: 'scan-remote',
        message: `Scanning remote files in ${remoteRoot}...`,
      });

      const remoteFiles = await this.scanRemoteFiles(
        adapter,
        remoteRoot,
        isPathExcluded,
        isDirExcluded,
        token
      );

      if (token?.isCancellationRequested) {
        break;
      }

      onProgress?.({
        phase: 'compare',
        message: `Comparing ${localFiles.size} local and ${remoteFiles.size} remote files...`,
      });

      const allRelPaths = Array.from(
        new Set<string>([...localFiles.keys(), ...remoteFiles.keys()])
      ).sort(compareLex);

      const entries: SyncDiffEntry[] = [];
      const toUpload: SyncDiffEntry[] = [];
      const toDelete: SyncDiffEntry[] = [];
      let unchangedCount = 0;

      for (const relPath of allRelPaths) {
        const local = localFiles.get(relPath);
        const remote = remoteFiles.get(relPath);
        const remotePath = remote?.remotePath ?? path.posix.join(remoteRoot, relPath);

        if (local && !remote) {
          const entry: SyncDiffEntry = {
            type: 'upload',
            relativePath: relPath,
            localPath: local.absolutePath,
            remotePath,
            localSize: local.size,
            localMtime: local.mtimeMs,
            reason: 'New local file',
            isDirectory: false,
          };
          entries.push(entry);
          toUpload.push(entry);
        } else if (local && remote) {
          const remoteMtime = normalizeMtimeMs(remote.modifyTime);
          if (local.size !== remote.size) {
            const entry: SyncDiffEntry = {
              type: 'upload',
              relativePath: relPath,
              localPath: local.absolutePath,
              remotePath,
              localSize: local.size,
              remoteSize: remote.size,
              localMtime: local.mtimeMs,
              remoteMtime,
              reason: 'Size differs',
              isDirectory: false,
            };
            entries.push(entry);
            toUpload.push(entry);
          } else if (local.mtimeMs > remoteMtime + mtimeToleranceMs) {
            const entry: SyncDiffEntry = {
              type: 'upload',
              relativePath: relPath,
              localPath: local.absolutePath,
              remotePath,
              localSize: local.size,
              remoteSize: remote.size,
              localMtime: local.mtimeMs,
              remoteMtime,
              reason: 'Modified locally',
              isDirectory: false,
            };
            entries.push(entry);
            toUpload.push(entry);
          } else {
            const entry: SyncDiffEntry = {
              type: 'unchanged',
              relativePath: relPath,
              localPath: local.absolutePath,
              remotePath,
              localSize: local.size,
              remoteSize: remote.size,
              localMtime: local.mtimeMs,
              remoteMtime,
              reason: 'Up to date',
              isDirectory: false,
            };
            entries.push(entry);
            unchangedCount += 1;
          }
        } else if (!local && remote) {
          // Excluded remote paths were already skipped during scan, double-check defensively
          if (isPathExcluded(relPath)) {
            continue;
          }
          const entry: SyncDiffEntry = {
            type: 'delete',
            relativePath: relPath,
            remotePath: remote.remotePath,
            remoteSize: remote.size,
            remoteMtime: normalizeMtimeMs(remote.modifyTime),
            reason: 'Removed locally',
            isDirectory: false,
          };
          entries.push(entry);
          toDelete.push(entry);
        }
      }

      this.logger?.logTransfer?.(
        'SYNC',
        `Dry-run plan for ${profile.name} (${mapping.localPath} -> ${remoteRoot}): ${toUpload.length} upload(s), ${toDelete.length} delete(s), ${unchangedCount} unchanged`
      );

      plans.push({
        serverName: profile.name,
        mapping,
        entries,
        toUpload,
        toDelete,
        unchangedCount,
      });
    }

    return plans;
  }

  async executeSyncPlan(options: ExecuteSyncPlanOptions): Promise<SyncExecutionResult> {
    const {
      profile,
      adapter,
      entriesToUpload,
      entriesToDelete,
      transferQueue,
      token,
      onProgress,
    } = options;

    let uploaded = 0;
    let deleted = 0;
    let cancelled = false;
    const failed: Array<{ entry: SyncDiffEntry; error: string }> = [];

    const totalOps = entriesToUpload.length + entriesToDelete.length;
    let completedOps = 0;

    const runOperation = async (key: string, fn: () => Promise<void>): Promise<void> => {
      if (transferQueue) {
        await transferQueue.enqueue(key, fn, { coalesce: false, token });
      } else {
        await fn();
      }
    };

    // 1. Uploads: create explicit directory entries shallowest-first, then upload files
    const uploadDirs = entriesToUpload
      .filter((e) => e.isDirectory)
      .sort((a, b) => this.pathDepth(a.remotePath) - this.pathDepth(b.remotePath) || compareLex(a.remotePath, b.remotePath));
    const uploadFiles = entriesToUpload
      .filter((e) => !e.isDirectory)
      .sort((a, b) => compareLex(a.remotePath, b.remotePath));

    for (const entry of uploadDirs) {
      if (token?.isCancellationRequested) {
        cancelled = true;
        break;
      }

      onProgress?.({
        phase: 'upload',
        message: `Creating directory ${entry.relativePath}`,
        completed: completedOps,
        total: totalOps,
      });

      try {
        await runOperation(`${profile.name}:${entry.remotePath}`, () =>
          adapter.mkdir(entry.remotePath, true)
        );
        uploaded += 1;
        this.logger?.logTransfer?.('UPLOAD', `Created remote dir ${profile.name}:${entry.remotePath}`);
      } catch (error) {
        if (error instanceof TransferCancelledError || token?.isCancellationRequested) {
          cancelled = true;
          break;
        }
        const message = formatError(error);
        failed.push({ entry, error: message });
        this.logger?.error(`Sync mkdir failed for ${entry.remotePath}`, error);
      } finally {
        completedOps += 1;
      }
    }

    if (!cancelled && uploadFiles.length > 0) {
      const uploadOneFile = async (entry: SyncDiffEntry): Promise<void> => {
        if (cancelled || token?.isCancellationRequested) {
          cancelled = true;
          return;
        }

        if (!entry.localPath) {
          failed.push({ entry, error: 'Missing localPath for upload entry' });
          completedOps += 1;
          return;
        }

        const localPath = entry.localPath;
        onProgress?.({
          phase: 'upload',
          message: `Uploading ${entry.relativePath}`,
          completed: completedOps,
          total: totalOps,
        });

        try {
          await runOperation(`${profile.name}:${entry.remotePath}`, () =>
            adapter.put(localPath, entry.remotePath, {
              atomic: profile.atomicUpload,
              ensureDir: true,
            })
          );
          uploaded += 1;
          this.logger?.logTransfer?.(
            'UPLOAD',
            `${entry.relativePath} -> ${profile.name}:${entry.remotePath}`
          );
        } catch (error) {
          if (error instanceof TransferCancelledError || token?.isCancellationRequested) {
            cancelled = true;
            return;
          }
          const message = formatError(error);
          failed.push({ entry, error: message });
          this.logger?.error(`Sync upload failed for ${entry.relativePath}`, error);
        } finally {
          completedOps += 1;
        }
      };

      if (transferQueue) {
        await Promise.all(uploadFiles.map((entry) => uploadOneFile(entry)));
      } else {
        for (const entry of uploadFiles) {
          if (cancelled || token?.isCancellationRequested) {
            cancelled = true;
            break;
          }
          await uploadOneFile(entry);
        }
      }
    }

    // 2. Deletes: always delete files BEFORE removing empty directories (deepest-first)
    if (!cancelled && entriesToDelete.length > 0) {
      const fileDeletes = entriesToDelete
        .filter((e) => !e.isDirectory)
        .sort((a, b) => compareLex(a.remotePath, b.remotePath));
      const dirDeletes = entriesToDelete
        .filter((e) => e.isDirectory)
        .sort(
          (a, b) =>
            this.pathDepth(b.remotePath) - this.pathDepth(a.remotePath) ||
            b.remotePath.length - a.remotePath.length ||
            compareLex(a.remotePath, b.remotePath)
        );

      const deleteOneFile = async (entry: SyncDiffEntry): Promise<void> => {
        if (cancelled || token?.isCancellationRequested) {
          cancelled = true;
          return;
        }

        onProgress?.({
          phase: 'delete',
          message: `Deleting ${entry.relativePath}`,
          completed: completedOps,
          total: totalOps,
        });

        try {
          await runOperation(`${profile.name}:${entry.remotePath}`, () =>
            adapter.delete(entry.remotePath)
          );
          deleted += 1;
          this.logger?.logTransfer?.('DELETE', `${profile.name}:${entry.remotePath}`);
        } catch (error) {
          if (error instanceof TransferCancelledError || token?.isCancellationRequested) {
            cancelled = true;
            return;
          }
          const message = formatError(error);
          failed.push({ entry, error: message });
          this.logger?.error(`Sync delete failed for ${entry.remotePath}`, error);
        } finally {
          completedOps += 1;
        }
      };

      if (transferQueue) {
        await Promise.all(fileDeletes.map((entry) => deleteOneFile(entry)));
      } else {
        for (const entry of fileDeletes) {
          if (cancelled || token?.isCancellationRequested) {
            cancelled = true;
            break;
          }
          await deleteOneFile(entry);
        }
      }

      if (!cancelled) {
        for (const entry of dirDeletes) {
          if (cancelled || token?.isCancellationRequested) {
            cancelled = true;
            break;
          }

          onProgress?.({
            phase: 'delete',
            message: `Removing directory ${entry.relativePath}`,
            completed: completedOps,
            total: totalOps,
          });

          try {
            await runOperation(`${profile.name}:${entry.remotePath}`, () =>
              adapter.rmdir(entry.remotePath, false)
            );
            deleted += 1;
            this.logger?.logTransfer?.('DELETE', `Removed remote dir ${profile.name}:${entry.remotePath}`);
          } catch (error) {
            if (error instanceof TransferCancelledError || token?.isCancellationRequested) {
              cancelled = true;
              break;
            }
            const message = formatError(error);
            failed.push({ entry, error: message });
            this.logger?.error(`Sync rmdir failed for ${entry.remotePath}`, error);
          } finally {
            completedOps += 1;
          }
        }
      }
    }

    this.logger?.logTransfer?.(
      'SYNC',
      `Sync completed for ${profile.name}: ${uploaded} uploaded, ${deleted} deleted, ${failed.length} failed${cancelled ? ' (cancelled)' : ''}`
    );

    return { uploaded, deleted, failed, cancelled };
  }

  private async scanLocalFiles(
    localRoot: string,
    isPathExcluded: (relPath: string) => boolean,
    isDirExcluded: (relDir: string) => boolean,
    token?: SyncCancellationToken
  ): Promise<Map<string, LocalFileInfo>> {
    const result = new Map<string, LocalFileInfo>();

    let rootStat: fs.Stats;
    try {
      rootStat = await fs.promises.lstat(localRoot);
    } catch (error) {
      if (isNotFoundError(error)) {
        return result;
      }
      throw error;
    }

    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      return result;
    }

    const walk = async (currentDir: string, relDir: string): Promise<void> => {
      if (token?.isCancellationRequested) {
        return;
      }

      const dirents = await fs.promises.readdir(currentDir, { withFileTypes: true });
      dirents.sort((a, b) => compareLex(a.name, b.name));

      for (const dirent of dirents) {
        if (token?.isCancellationRequested) {
          return;
        }

        // Safely skip symlinks to avoid cycles or escaping the workspace
        if (dirent.isSymbolicLink()) {
          continue;
        }

        const relPath = relDir ? `${relDir}/${dirent.name}` : dirent.name;
        const absPath = path.join(currentDir, dirent.name);

        if (dirent.isDirectory()) {
          if (isDirExcluded(relPath)) {
            continue;
          }
          await walk(absPath, relPath);
        } else if (dirent.isFile()) {
          if (isPathExcluded(relPath)) {
            continue;
          }
          const stat = await fs.promises.lstat(absPath);
          if (stat.isSymbolicLink() || !stat.isFile()) {
            continue;
          }
          result.set(relPath, {
            relativePath: relPath,
            absolutePath: absPath,
            size: stat.size,
            mtimeMs: stat.mtimeMs,
          });
        }
      }
    };

    await walk(localRoot, '');
    return result;
  }

  private async scanRemoteFiles(
    adapter: DeployAdapter,
    remoteRoot: string,
    isPathExcluded: (relPath: string) => boolean,
    isDirExcluded: (relDir: string) => boolean,
    token?: SyncCancellationToken
  ): Promise<Map<string, RemoteScannedFile>> {
    const result = new Map<string, RemoteScannedFile>();

    let rootType: false | string;
    try {
      rootType = await adapter.exists(remoteRoot);
    } catch (error) {
      if (isNotFoundError(error)) {
        return result;
      }
      throw error;
    }

    if (!rootType || rootType !== 'directory') {
      return result;
    }

    const walk = async (currentRemoteDir: string, relDir: string): Promise<void> => {
      if (token?.isCancellationRequested) {
        return;
      }

      let entries: RemoteFileEntry[];
      try {
        entries = await adapter.list(currentRemoteDir);
      } catch (error) {
        if (isNotFoundError(error)) {
          return;
        }
        throw error;
      }

      entries.sort((a, b) => compareLex(a.name, b.name));

      for (const entry of entries) {
        if (token?.isCancellationRequested) {
          return;
        }

        if (entry.name === '.' || entry.name === '..' || entry.type === 'symlink' || entry.type === 'other') {
          continue;
        }

        const relPath = relDir ? `${relDir}/${entry.name}` : entry.name;
        const entryRemotePath = entry.path
          ? normalizeRemoteRoot(entry.path)
          : path.posix.join(currentRemoteDir, entry.name);

        if (entry.type === 'directory') {
          if (isDirExcluded(relPath)) {
            continue;
          }
          await walk(entryRemotePath, relPath);
        } else if (entry.type === 'file') {
          if (isPathExcluded(relPath)) {
            continue;
          }
          result.set(relPath, {
            relativePath: relPath,
            remotePath: entryRemotePath,
            size: entry.size,
            modifyTime: entry.modifyTime,
          });
        }
      }
    };

    await walk(remoteRoot, '');
    return result;
  }

  private pathDepth(remotePath: string): number {
    return normalizeRemoteRoot(remotePath).split('/').filter(Boolean).length;
  }
}
