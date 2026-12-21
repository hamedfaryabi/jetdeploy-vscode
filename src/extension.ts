import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { AdapterPool } from './adapters/adapterFactory';
import { DeployAdapter } from './adapters/types';
import { ConfigManager, isExcluded as isExcludedPath } from './config/configManager';
import { SecretsManager } from './config/secretsManager';
import { buildRemoteUri, RemoteContentProvider } from './providers/remoteContentProvider';
import { RemoteTreeItem, RemoteTreeProvider } from './providers/remoteTreeProvider';
import { DeploymentLogger } from './services/logger';
import { SyncService } from './services/syncService';
import { TransferCancelledError, TransferQueue } from './services/transferQueue';
import {
  MappedPath,
  PathMapping,
  REMOTE_URI_SCHEME,
  ServerProfile,
  SyncDiffEntry,
} from './types';
import { DeployStatusBar } from './ui/statusBar';

interface ActiveServices {
  logger: DeploymentLogger;
  configManager: ConfigManager;
  secretsManager: SecretsManager;
  adapterPool: AdapterPool;
  transferQueue: TransferQueue;
  syncService: SyncService;
  remoteContentProvider: RemoteContentProvider;
  remoteTreeProvider: RemoteTreeProvider;
  statusBar: DeployStatusBar;
}

let activeServices: ActiveServices | undefined;

interface SyncQuickPickItem extends vscode.QuickPickItem {
  entry: SyncDiffEntry;
}

function getErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function resolveTargetUris(uri?: vscode.Uri, uris?: vscode.Uri[]): vscode.Uri[] {
  const candidates: vscode.Uri[] = [];
  if (Array.isArray(uris) && uris.length > 0) {
    candidates.push(...uris);
  } else if (uri) {
    candidates.push(uri);
  } else if (vscode.window.activeTextEditor?.document.uri) {
    candidates.push(vscode.window.activeTextEditor.document.uri);
  }

  const seen = new Set<string>();
  const fileUris: vscode.Uri[] = [];
  for (const candidate of candidates) {
    if (candidate.scheme !== 'file') {
      continue;
    }
    const key = candidate.fsPath;
    if (!seen.has(key)) {
      seen.add(key);
      fileUris.push(candidate);
    }
  }
  return fileUris;
}

async function requireActiveProfile(
  configManager: ConfigManager
): Promise<ServerProfile | undefined> {
  const active = configManager.getActiveServer();
  if (active) {
    return active;
  }

  const action = await vscode.window.showWarningMessage(
    'JetDeploy: No active deployment server configured. Create or update .vscode/deploy.json first.',
    'Open .vscode/deploy.json'
  );
  if (action === 'Open .vscode/deploy.json') {
    await configManager.openOrCreateConfig();
  }
  return undefined;
}

async function confirmProductionAction(
  configManager: ConfigManager,
  profile: ServerProfile,
  actionDescription: string
): Promise<boolean> {
  if (!configManager.isProductionProfile(profile)) {
    return true;
  }

  const confirmLabel = 'Confirm Production Action';
  const choice = await vscode.window.showWarningMessage(
    `PRODUCTION SERVER WARNING (${profile.name} @ ${profile.host}): ${actionDescription}`,
    { modal: true },
    confirmLabel
  );
  return choice === confirmLabel;
}

async function collectLocalFilesToUpload(
  targetPath: string,
  configManager: ConfigManager,
  profile: ServerProfile,
  logger: DeploymentLogger,
  token?: vscode.CancellationToken
): Promise<MappedPath[]> {
  const results: MappedPath[] = [];

  async function walk(currentPath: string): Promise<void> {
    if (token?.isCancellationRequested) {
      return;
    }

    let stats: fs.Stats;
    try {
      stats = await fs.promises.lstat(currentPath);
    } catch (err) {
      logger.warn(`Skipping unreadable local path "${currentPath}": ${getErrorMessage(err)}`);
      return;
    }

    if (stats.isSymbolicLink()) {
      logger.logTransfer('SKIP', `Symlink skipped: ${currentPath}`);
      return;
    }

    const mapped = configManager.resolveLocalToRemote(currentPath, profile);
    if (!mapped) {
      logger.logTransfer('SKIP', `Outside configured mappings: ${currentPath}`);
      return;
    }

    if (mapped.localRelativePath && configManager.isExcluded(mapped.localRelativePath, profile)) {
      logger.logTransfer('SKIP', `Excluded by pattern: ${mapped.localRelativePath}`);
      return;
    }

    if (stats.isFile()) {
      results.push(mapped);
      return;
    }

    if (stats.isDirectory()) {
      const entries = await fs.promises.readdir(currentPath, { withFileTypes: true });
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (token?.isCancellationRequested) {
          return;
        }
        await walk(path.join(currentPath, entry.name));
      }
    }
  }

  await walk(targetPath);
  return results;
}

async function uploadTargetsToProfile(
  services: ActiveServices,
  profile: ServerProfile,
  targetUris: vscode.Uri[]
): Promise<void> {
  const { configManager, adapterPool, transferQueue, logger, remoteTreeProvider } = services;

  if (targetUris.length === 0) {
    void vscode.window.showWarningMessage('JetDeploy: No local file or folder selected to upload.');
    return;
  }

  const label =
    targetUris.length === 1
      ? path.basename(targetUris[0].fsPath)
      : `${targetUris.length} items`;

  const confirmed = await confirmProductionAction(
    configManager,
    profile,
    `Upload "${label}" to "${profile.name}"?`
  );
  if (!confirmed) {
    logger.logTransfer('SKIP', `Upload to production "${profile.name}" cancelled by user.`);
    return;
  }

  let uploadedCount = 0;
  let failedCount = 0;
  let cancelled = false;

  await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: `JetDeploy: Uploading to ${profile.name}`,
      cancellable: true,
    },
    async (progress, token) => {
      progress.report({ message: 'Scanning local files...' });

      const filesToUpload: MappedPath[] = [];
      const seenRemote = new Set<string>();

      for (const uri of targetUris) {
        if (token.isCancellationRequested) {
          cancelled = true;
          return;
        }
        const collected = await collectLocalFilesToUpload(
          uri.fsPath,
          configManager,
          profile,
          logger,
          token
        );
        for (const item of collected) {
          if (!seenRemote.has(item.remotePath)) {
            seenRemote.add(item.remotePath);
            filesToUpload.push(item);
          }
        }
      }

      if (token.isCancellationRequested) {
        cancelled = true;
        return;
      }

      if (filesToUpload.length === 0) {
        void vscode.window.showInformationMessage(
          `JetDeploy: No uploadable files found (excluded or outside mappings for "${profile.name}").`
        );
        return;
      }

      let adapter: DeployAdapter;
      try {
        progress.report({ message: `Connecting to ${profile.host}:${profile.port}...` });
        adapter = await adapterPool.getAdapter(profile);
      } catch (err) {
        logger.error(`Failed to connect to "${profile.name}"`, err);
        void vscode.window.showErrorMessage(
          `JetDeploy: Failed to connect to "${profile.name}" — ${getErrorMessage(err)}`
        );
        return;
      }

      const total = filesToUpload.length;
      const increment = total > 0 ? 100 / total : 100;

      for (let i = 0; i < total; i += 1) {
        if (token.isCancellationRequested) {
          cancelled = true;
          break;
        }

        const mapped = filesToUpload[i];
        const displayRel = mapped.localRelativePath || path.basename(mapped.localAbsolutePath);
        progress.report({
          message: `(${i + 1}/${total}) ${displayRel}`,
          increment,
        });

        const queueKey = `${profile.name}:${mapped.remotePath}`;
        try {
          await transferQueue.enqueue(
            queueKey,
            async () => {
              await adapter.put(mapped.localAbsolutePath, mapped.remotePath, {
                atomic: profile.atomicUpload,
                ensureDir: true,
              });
              logger.logTransfer(
                'UPLOAD',
                `${displayRel} -> ${profile.name}:${mapped.remotePath}${
                  profile.atomicUpload ? ' (atomic)' : ''
                }`
              );
            },
            { token }
          );
          uploadedCount += 1;
        } catch (err) {
          if (err instanceof TransferCancelledError || token.isCancellationRequested) {
            cancelled = true;
            break;
          }
          failedCount += 1;
          logger.error(
            `Upload failed for "${displayRel}" -> ${profile.name}:${mapped.remotePath}`,
            err
          );
        }
      }
    }
  );

  if (uploadedCount > 0) {
    remoteTreeProvider.refresh();
  }

  if (cancelled) {
    void vscode.window.showWarningMessage(
      `JetDeploy: Upload cancelled (${uploadedCount} uploaded before cancellation).`
    );
  } else if (failedCount > 0) {
    void vscode.window.showErrorMessage(
      `JetDeploy: Uploaded ${uploadedCount} file(s) to "${profile.name}" with ${failedCount} failure(s). See "Deployment" output for details.`
    );
  } else if (uploadedCount > 0) {
    void vscode.window.showInformationMessage(
      `JetDeploy: Uploaded ${uploadedCount} file(s) to "${profile.name}".`
    );
  }
}

async function downloadRemotePath(
  services: ActiveServices,
  profile: ServerProfile,
  remotePaths: string[]
): Promise<void> {
  const { configManager, adapterPool, transferQueue, logger } = services;

  let downloadedCount = 0;
  let failedCount = 0;
  let cancelled = false;

  await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: `JetDeploy: Downloading from ${profile.name}`,
      cancellable: true,
    },
    async (progress, token) => {
      let adapter: DeployAdapter;
      try {
        progress.report({ message: `Connecting to ${profile.host}:${profile.port}...` });
        adapter = await adapterPool.getAdapter(profile);
      } catch (err) {
        logger.error(`Failed to connect to "${profile.name}"`, err);
        void vscode.window.showErrorMessage(
          `JetDeploy: Failed to connect to "${profile.name}" — ${getErrorMessage(err)}`
        );
        return;
      }

      const filesToDownload: MappedPath[] = [];
      const seenLocal = new Set<string>();

      const collectRemote = async (remotePath: string): Promise<void> => {
        if (token.isCancellationRequested) {
          cancelled = true;
          return;
        }

        const stat = await adapter.stat(remotePath);
        if (!stat) {
          failedCount += 1;
          logger.warn(`Remote path does not exist: ${profile.name}:${remotePath}`);
          return;
        }

        if (stat.type === 'directory') {
          const entries = await adapter.list(stat.path);
          for (const entry of entries) {
            if (token.isCancellationRequested) {
              cancelled = true;
              return;
            }
            if (entry.name === '.' || entry.name === '..') {
              continue;
            }
            if (entry.type === 'directory') {
              await collectRemote(entry.path);
            } else if (entry.type === 'file') {
              const mapped = configManager.resolveRemoteToLocal(entry.path, profile);
              if (!mapped) {
                logger.logTransfer('SKIP', `Remote path outside mappings: ${entry.path}`);
                continue;
              }
              if (!seenLocal.has(mapped.localAbsolutePath)) {
                seenLocal.add(mapped.localAbsolutePath);
                filesToDownload.push(mapped);
              }
            }
          }
          return;
        }

        if (stat.type === 'file') {
          const mapped = configManager.resolveRemoteToLocal(stat.path, profile);
          if (!mapped) {
            logger.logTransfer('SKIP', `Remote path outside mappings: ${stat.path}`);
            return;
          }
          if (!seenLocal.has(mapped.localAbsolutePath)) {
            seenLocal.add(mapped.localAbsolutePath);
            filesToDownload.push(mapped);
          }
        }
      };

      progress.report({ message: 'Inspecting remote path(s)...' });
      for (const remotePath of remotePaths) {
        if (token.isCancellationRequested) {
          cancelled = true;
          return;
        }
        try {
          await collectRemote(remotePath);
        } catch (err) {
          failedCount += 1;
          logger.error(`Failed to inspect remote path ${profile.name}:${remotePath}`, err);
        }
      }

      if (cancelled || token.isCancellationRequested) {
        cancelled = true;
        return;
      }

      const total = filesToDownload.length;
      if (total === 0) {
        if (failedCount === 0) {
          void vscode.window.showInformationMessage(
            `JetDeploy: No remote files found to download from "${profile.name}".`
          );
        }
        return;
      }

      const increment = 100 / total;
      for (let i = 0; i < total; i += 1) {
        if (token.isCancellationRequested) {
          cancelled = true;
          break;
        }

        const mapped = filesToDownload[i];
        const displayRel = mapped.localRelativePath || path.basename(mapped.localAbsolutePath);
        progress.report({
          message: `(${i + 1}/${total}) ${displayRel}`,
          increment,
        });

        const queueKey = `download:${profile.name}:${mapped.remotePath}`;
        try {
          await transferQueue.enqueue(
            queueKey,
            async () => {
              await adapter.get(mapped.remotePath, mapped.localAbsolutePath);
              logger.logTransfer(
                'DOWNLOAD',
                `${profile.name}:${mapped.remotePath} -> ${displayRel}`
              );
            },
            { token }
          );
          downloadedCount += 1;
        } catch (err) {
          if (err instanceof TransferCancelledError || token.isCancellationRequested) {
            cancelled = true;
            break;
          }
          failedCount += 1;
          logger.error(
            `Download failed for ${profile.name}:${mapped.remotePath} -> ${displayRel}`,
            err
          );
        }
      }
    }
  );

  if (cancelled) {
    void vscode.window.showWarningMessage(
      `JetDeploy: Download cancelled (${downloadedCount} downloaded before cancellation).`
    );
  } else if (failedCount > 0) {
    void vscode.window.showErrorMessage(
      `JetDeploy: Downloaded ${downloadedCount} file(s) from "${profile.name}" with ${failedCount} failure(s). See "Deployment" output.`
    );
  } else if (downloadedCount > 0) {
    void vscode.window.showInformationMessage(
      `JetDeploy: Downloaded ${downloadedCount} file(s) from "${profile.name}".`
    );
  }
}

async function openDiffWithRemote(
  services: ActiveServices,
  profile: ServerProfile,
  localAbsolutePath: string,
  remotePath: string
): Promise<void> {
  const { remoteContentProvider, logger } = services;
  const localUri = vscode.Uri.file(localAbsolutePath);
  const remoteUri = buildRemoteUri(profile.name, remotePath);

  // Invalidate cached remote content so vscode.diff always fetches the latest remote version
  remoteContentProvider.refresh(remoteUri);

  const fileName = path.basename(localAbsolutePath);
  const title = `${fileName} (Local ↔ ${profile.name})`;

  logger.logTransfer('DIFF', `Comparing "${localAbsolutePath}" <-> ${profile.name}:${remotePath}`);
  await vscode.commands.executeCommand('vscode.diff', localUri, remoteUri, title);
}

async function deleteRemoteTargets(
  services: ActiveServices,
  profile: ServerProfile,
  remotePaths: string[]
): Promise<void> {
  const { configManager, adapterPool, logger, remoteTreeProvider } = services;

  if (remotePaths.length === 0) {
    return;
  }

  const isProd = configManager.isProductionProfile(profile);
  const preview =
    remotePaths.length === 1
      ? remotePaths[0]
      : `${remotePaths.length} remote path(s):\n${remotePaths.slice(0, 5).join('\n')}${
          remotePaths.length > 5 ? `\n...and ${remotePaths.length - 5} more` : ''
        }`;

  const warningPrefix = isProd
    ? `PRODUCTION SERVER WARNING (${profile.name} @ ${profile.host})\n\n`
    : '';

  const deleteLabel = isProd ? 'Delete from Production' : 'Delete Remote';
  const confirmed = await vscode.window.showWarningMessage(
    `${warningPrefix}Permanently delete ${preview} on server "${profile.name}"? This action cannot be undone.`,
    { modal: true },
    deleteLabel
  );

  if (confirmed !== deleteLabel) {
    logger.logTransfer('SKIP', `Remote delete cancelled by user for ${profile.name}.`);
    return;
  }

  let deletedCount = 0;
  let failedCount = 0;

  await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: `JetDeploy: Deleting from ${profile.name}`,
      cancellable: true,
    },
    async (progress, token) => {
      let adapter: DeployAdapter;
      try {
        adapter = await adapterPool.getAdapter(profile);
      } catch (err) {
        logger.error(`Failed to connect to "${profile.name}" for delete`, err);
        void vscode.window.showErrorMessage(
          `JetDeploy: Failed to connect to "${profile.name}" — ${getErrorMessage(err)}`
        );
        return;
      }

      for (const remotePath of remotePaths) {
        if (token.isCancellationRequested) {
          break;
        }
        progress.report({ message: remotePath });
        try {
          const stat = await adapter.stat(remotePath);
          if (!stat) {
            logger.warn(`Remote path already absent: ${profile.name}:${remotePath}`);
            continue;
          }
          if (stat.type === 'directory') {
            await adapter.rmdir(remotePath, true);
          } else {
            await adapter.delete(remotePath);
          }
          deletedCount += 1;
          logger.logTransfer('DELETE', `${profile.name}:${remotePath}`);
        } catch (err) {
          failedCount += 1;
          logger.error(`Failed to delete ${profile.name}:${remotePath}`, err);
        }
      }
    }
  );

  if (deletedCount > 0) {
    remoteTreeProvider.refresh();
  }

  if (failedCount > 0) {
    void vscode.window.showErrorMessage(
      `JetDeploy: Deleted ${deletedCount} remote item(s) with ${failedCount} failure(s). See "Deployment" output.`
    );
  } else if (deletedCount > 0) {
    void vscode.window.showInformationMessage(
      `JetDeploy: Deleted ${deletedCount} item(s) from "${profile.name}".`
    );
  }
}

async function runSyncToRemote(services: ActiveServices, uri?: vscode.Uri): Promise<void> {
  const { configManager, adapterPool, transferQueue, syncService, logger, remoteTreeProvider } =
    services;

  const profile = await requireActiveProfile(configManager);
  if (!profile) {
    return;
  }

  const workspaceRoot = configManager.getWorkspaceRoot();
  if (!workspaceRoot) {
    void vscode.window.showWarningMessage('JetDeploy: Open a workspace folder to sync files.');
    return;
  }

  let mappingFilter: PathMapping | undefined;
  if (uri && uri.scheme === 'file') {
    const mapped = configManager.resolveLocalToRemote(uri.fsPath, profile);
    if (mapped) {
      mappingFilter = mapped.mapping;
    }
  }

  let adapter: DeployAdapter | undefined;
  let plans = [] as Awaited<ReturnType<SyncService['calculateSyncPlan']>>;
  let dryRunCancelled = false;

  await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: `JetDeploy: Calculating sync plan for ${profile.name}`,
      cancellable: true,
    },
    async (progress, token) => {
      try {
        progress.report({ message: `Connecting to ${profile.host}:${profile.port}...` });
        adapter = await adapterPool.getAdapter(profile);
        plans = await syncService.calculateSyncPlan({
          workspaceRoot,
          profile,
          adapter,
          isExcluded: (relPath, patterns) => isExcludedPath(relPath, patterns),
          mappingFilter,
          token,
          onProgress: (update) => {
            progress.report({ message: update.message });
          },
        });
        if (token.isCancellationRequested) {
          dryRunCancelled = true;
        }
      } catch (err) {
        if (err instanceof TransferCancelledError || token.isCancellationRequested) {
          dryRunCancelled = true;
          return;
        }
        logger.error(`Sync dry-run failed for "${profile.name}"`, err);
        void vscode.window.showErrorMessage(
          `JetDeploy: Failed to compute sync plan for "${profile.name}" — ${getErrorMessage(err)}`
        );
      }
    }
  );

  if (dryRunCancelled || !adapter) {
    return;
  }

  const allUploads: SyncDiffEntry[] = [];
  const allDeletes: SyncDiffEntry[] = [];
  let unchangedCount = 0;

  for (const plan of plans) {
    allUploads.push(...plan.toUpload);
    allDeletes.push(...plan.toDelete);
    unchangedCount += plan.unchangedCount;
  }

  if (allUploads.length === 0 && allDeletes.length === 0) {
    void vscode.window.showInformationMessage(
      `JetDeploy: "${profile.name}" is already in sync (${unchangedCount} file(s) unchanged).`
    );
    return;
  }

  const pickItems: SyncQuickPickItem[] = [
    ...allUploads.map((entry) => ({
      label: `$(cloud-upload) [UPLOAD] ${entry.relativePath}`,
      description: entry.reason,
      detail: `-> ${entry.remotePath}`,
      picked: true,
      entry,
    })),
    ...allDeletes.map((entry) => ({
      label: `$(trash) [DELETE] ${entry.relativePath}${entry.isDirectory ? '/' : ''}`,
      description: entry.reason,
      detail: `rm ${entry.remotePath}`,
      picked: true,
      entry,
    })),
  ];

  const selectedItems = await vscode.window.showQuickPick(pickItems, {
    title: `Sync Dry Run → ${profile.name} (${allUploads.length} upload, ${allDeletes.length} delete, ${unchangedCount} unchanged)`,
    placeHolder: 'Review proposed changes. Uncheck items to skip, then press Enter to execute.',
    canPickMany: true,
    ignoreFocusOut: true,
  });

  if (!selectedItems || selectedItems.length === 0) {
    logger.logTransfer('SKIP', `Sync to "${profile.name}" cancelled at dry-run preview.`);
    return;
  }

  const chosenUploads = selectedItems
    .map((item) => item.entry)
    .filter((entry) => entry.type === 'upload');
  const chosenDeletes = selectedItems
    .map((item) => item.entry)
    .filter((entry) => entry.type === 'delete');

  if (chosenDeletes.length > 0 || configManager.isProductionProfile(profile)) {
    const isProd = configManager.isProductionProfile(profile);
    const confirmButton = isProd ? 'Execute Production Sync' : 'Execute Sync';
    const message = `${
      isProd ? `PRODUCTION SERVER WARNING (${profile.name} @ ${profile.host}): ` : ''
    }Proceed with syncing to "${profile.name}"? (${chosenUploads.length} upload(s), ${chosenDeletes.length} remote delete(s))`;

    const choice = await vscode.window.showWarningMessage(
      message,
      { modal: true },
      confirmButton
    );
    if (choice !== confirmButton) {
      logger.logTransfer('SKIP', `Sync execution cancelled by user for "${profile.name}".`);
      return;
    }
  }

  const connectedAdapter = adapter;
  let result: Awaited<ReturnType<SyncService['executeSyncPlan']>> | undefined;

  await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: `JetDeploy: Syncing to ${profile.name}`,
      cancellable: true,
    },
    async (progress, token) => {
      let lastPct = 0;
      result = await syncService.executeSyncPlan({
        profile,
        adapter: connectedAdapter,
        entriesToUpload: chosenUploads,
        entriesToDelete: chosenDeletes,
        transferQueue,
        token,
        onProgress: (update) => {
          let increment: number | undefined;
          if (update.total && update.total > 0 && update.completed !== undefined) {
            const pct = Math.min(100, (update.completed / update.total) * 100);
            increment = Math.max(0, pct - lastPct);
            lastPct = pct;
          }
          progress.report({ message: update.message, increment });
        },
      });
    }
  );

  remoteTreeProvider.refresh();

  if (!result) {
    return;
  }

  if (result.cancelled) {
    void vscode.window.showWarningMessage(
      `JetDeploy: Sync cancelled (${result.uploaded} uploaded, ${result.deleted} deleted).`
    );
  } else if (result.failed.length > 0) {
    void vscode.window.showErrorMessage(
      `JetDeploy: Sync to "${profile.name}" completed with ${result.failed.length} error(s) (${result.uploaded} uploaded, ${result.deleted} deleted). See "Deployment" output.`
    );
  } else {
    void vscode.window.showInformationMessage(
      `JetDeploy: Synced "${profile.name}" (${result.uploaded} uploaded, ${result.deleted} deleted).`
    );
  }
}

async function handleDocumentSave(
  services: ActiveServices,
  document: vscode.TextDocument
): Promise<void> {
  const { configManager, adapterPool, transferQueue, logger, remoteTreeProvider } = services;

  if (document.uri.scheme !== 'file') {
    return;
  }

  const profile = configManager.getActiveServer();
  if (!profile || !configManager.isUploadOnSaveEnabled(profile)) {
    return;
  }

  const mapped = configManager.resolveLocalToRemote(document.uri.fsPath, profile);
  if (!mapped) {
    return;
  }

  if (configManager.isExcluded(mapped.localRelativePath, profile)) {
    logger.logTransfer(
      'SKIP',
      `Upload on Save skipped (excluded): ${mapped.localRelativePath}`
    );
    return;
  }

  if (configManager.isProductionProfile(profile)) {
    const uploadNow = 'Upload to Production';
    const choice = await vscode.window.showWarningMessage(
      `JetDeploy: Auto-upload paused for production server "${profile.name}" (${mapped.localRelativePath}).`,
      uploadNow,
      'Skip'
    );
    if (choice !== uploadNow) {
      logger.logTransfer(
        'SKIP',
        `Upload on Save skipped for production server "${profile.name}": ${mapped.localRelativePath}`
      );
      return;
    }
  }

  const queueKey = `${profile.name}:${mapped.remotePath}`;
  try {
    await transferQueue.enqueue(
      queueKey,
      async () => {
        const adapter = await adapterPool.getAdapter(profile);
        await adapter.put(mapped.localAbsolutePath, mapped.remotePath, {
          atomic: profile.atomicUpload,
          ensureDir: true,
        });
        logger.logTransfer(
          'UPLOAD',
          `[Auto] ${mapped.localRelativePath} -> ${profile.name}:${mapped.remotePath}${
            profile.atomicUpload ? ' (atomic)' : ''
          }`
        );
      },
      { coalesce: true }
    );
    remoteTreeProvider.refresh();
  } catch (err) {
    if (err instanceof TransferCancelledError) {
      return;
    }
    logger.error(
      `Upload on Save failed for "${mapped.localRelativePath}" -> ${profile.name}:${mapped.remotePath}`,
      err
    );
    void vscode.window.showErrorMessage(
      `JetDeploy: Auto-upload failed for ${path.basename(mapped.localAbsolutePath)} — ${getErrorMessage(err)}`
    );
  }
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const logger = new DeploymentLogger('Deployment');
  const configManager = new ConfigManager(context, logger);
  await configManager.initialize();

  const secretsManager = new SecretsManager(context.secrets, logger);
  const adapterPool = new AdapterPool(secretsManager.asCredentialsProvider(), logger);
  const transferQueue = new TransferQueue();
  const syncService = new SyncService(logger);

  const remoteContentProvider = new RemoteContentProvider({
    getProfile: (serverName) => configManager.getServerByName(serverName),
    getAdapter: (profile) => adapterPool.getAdapter(profile),
    logger,
  });

  const remoteTreeProvider = new RemoteTreeProvider({
    getActiveProfile: () => configManager.getActiveServer(),
    getProfile: (serverName) => configManager.getServerByName(serverName),
    getAdapter: (profile) => adapterPool.getAdapter(profile),
    logger,
  });

  const statusBar = new DeployStatusBar(configManager);

  const services: ActiveServices = {
    logger,
    configManager,
    secretsManager,
    adapterPool,
    transferQueue,
    syncService,
    remoteContentProvider,
    remoteTreeProvider,
    statusBar,
  };
  activeServices = services;

  let knownServerNames = new Set(configManager.getServers().map((s) => s.name));

  context.subscriptions.push(
    logger,
    configManager,
    remoteContentProvider,
    remoteTreeProvider,
    statusBar,
    {
      dispose: () => {
        transferQueue.clearPending();
        void adapterPool.dispose();
      },
    },
    vscode.workspace.registerTextDocumentContentProvider(
      REMOTE_URI_SCHEME,
      remoteContentProvider
    ),
    vscode.window.registerTreeDataProvider('jetdeploy.remoteExplorer', remoteTreeProvider),
    configManager.onDidChangeConfig(() => {
      const currentNames = new Set(configManager.getServers().map((s) => s.name));
      for (const prevName of knownServerNames) {
        if (!currentNames.has(prevName)) {
          void adapterPool.invalidate(prevName);
        }
      }
      knownServerNames = currentNames;
      remoteTreeProvider.refresh();
    }),
    vscode.workspace.onDidSaveTextDocument((document) => {
      void handleDocumentSave(services, document);
    })
  );

  // Core Commands (11)
  context.subscriptions.push(
    vscode.commands.registerCommand(
      'deploy.upload',
      async (uri?: vscode.Uri, uris?: vscode.Uri[]) => {
        const profile = await requireActiveProfile(configManager);
        if (!profile) {
          return;
        }
        const targets = resolveTargetUris(uri, uris);
        await uploadTargetsToProfile(services, profile, targets);
      }
    ),

    vscode.commands.registerCommand(
      'deploy.uploadTo',
      async (uri?: vscode.Uri, uris?: vscode.Uri[]) => {
        const servers = configManager.getServers();
        if (servers.length === 0) {
          await requireActiveProfile(configManager);
          return;
        }

        const activeName = configManager.getActiveServer()?.name;
        const picked = await vscode.window.showQuickPick(
          servers.map((s) => ({
            label: s.name,
            description: `${s.protocol.toUpperCase()} ${s.username}@${s.host}:${s.port}${
              s.name === activeName ? ' (active)' : ''
            }`,
            detail: s.environment ? `Environment: ${s.environment}` : undefined,
            profile: s,
          })),
          {
            title: 'JetDeploy: Upload To...',
            placeHolder: 'Select destination server profile',
          }
        );

        if (!picked) {
          return;
        }

        const targets = resolveTargetUris(uri, uris);
        await uploadTargetsToProfile(services, picked.profile, targets);
      }
    ),

    vscode.commands.registerCommand(
      'deploy.download',
      async (uri?: vscode.Uri, uris?: vscode.Uri[]) => {
        const profile = await requireActiveProfile(configManager);
        if (!profile) {
          return;
        }
        const targets = resolveTargetUris(uri, uris);
        if (targets.length === 0) {
          void vscode.window.showWarningMessage(
            'JetDeploy: No local file or folder selected to download.'
          );
          return;
        }

        const remotePaths: string[] = [];
        for (const target of targets) {
          const mapped = configManager.resolveLocalToRemote(target.fsPath, profile);
          if (!mapped) {
            logger.logTransfer('SKIP', `Outside mappings for download: ${target.fsPath}`);
            continue;
          }
          remotePaths.push(mapped.remotePath);
        }

        if (remotePaths.length === 0) {
          void vscode.window.showWarningMessage(
            `JetDeploy: Selected path(s) are not mapped for server "${profile.name}".`
          );
          return;
        }

        await downloadRemotePath(services, profile, remotePaths);
      }
    ),

    vscode.commands.registerCommand('deploy.compareWithRemote', async (uri?: vscode.Uri) => {
      const profile = await requireActiveProfile(configManager);
      if (!profile) {
        return;
      }

      const targets = resolveTargetUris(uri);
      if (targets.length === 0) {
        void vscode.window.showWarningMessage(
          'JetDeploy: Open or select a local file to compare with the remote server.'
        );
        return;
      }

      const targetPath = targets[0].fsPath;
      try {
        const stats = await fs.promises.stat(targetPath);
        if (!stats.isFile()) {
          void vscode.window.showWarningMessage(
            'JetDeploy: Compare with Deployed Version supports files only.'
          );
          return;
        }
      } catch (err) {
        void vscode.window.showErrorMessage(
          `JetDeploy: Unable to read local file "${targetPath}" — ${getErrorMessage(err)}`
        );
        return;
      }

      const mapped = configManager.resolveLocalToRemote(targetPath, profile);
      if (!mapped) {
        void vscode.window.showWarningMessage(
          `JetDeploy: "${path.basename(targetPath)}" is outside configured mappings for "${profile.name}".`
        );
        return;
      }

      await openDiffWithRemote(services, profile, mapped.localAbsolutePath, mapped.remotePath);
    }),

    vscode.commands.registerCommand('deploy.syncToRemote', async (uri?: vscode.Uri) => {
      await runSyncToRemote(services, uri);
    }),

    vscode.commands.registerCommand(
      'deploy.deleteRemote',
      async (uri?: vscode.Uri, uris?: vscode.Uri[]) => {
        const profile = await requireActiveProfile(configManager);
        if (!profile) {
          return;
        }

        const targets = resolveTargetUris(uri, uris);
        if (targets.length === 0) {
          void vscode.window.showWarningMessage(
            'JetDeploy: Select a local file or folder to delete its remote counterpart.'
          );
          return;
        }

        const remotePaths: string[] = [];
        for (const target of targets) {
          const mapped = configManager.resolveLocalToRemote(target.fsPath, profile);
          if (mapped) {
            remotePaths.push(mapped.remotePath);
          }
        }

        if (remotePaths.length === 0) {
          void vscode.window.showWarningMessage(
            `JetDeploy: Selected path(s) are outside configured mappings for "${profile.name}".`
          );
          return;
        }

        await deleteRemoteTargets(services, profile, remotePaths);
      }
    ),

    vscode.commands.registerCommand('deploy.browseRemote', async () => {
      remoteTreeProvider.refresh();
      await vscode.commands.executeCommand('jetdeploy.remoteExplorer.focus');
    }),

    vscode.commands.registerCommand('deploy.selectServer', async () => {
      await configManager.selectServerInteractive();
    }),

    vscode.commands.registerCommand('deploy.toggleUploadOnSave', async () => {
      const profile = await requireActiveProfile(configManager);
      if (!profile) {
        return;
      }
      const nextState = await configManager.toggleUploadOnSave(profile.name);
      if (nextState !== undefined) {
        void vscode.window.showInformationMessage(
          `JetDeploy: Upload on Save is now ${nextState ? 'ON' : 'OFF'} for "${profile.name}".`
        );
      }
    }),

    vscode.commands.registerCommand('deploy.setCredentials', async () => {
      const servers = configManager.getServers();
      if (servers.length === 0) {
        await requireActiveProfile(configManager);
        return;
      }
      await secretsManager.interactiveManageCredentials(
        servers,
        configManager.getActiveServer()?.name
      );
      await adapterPool.invalidate();
    }),

    vscode.commands.registerCommand('deploy.openConfig', async () => {
      await configManager.openOrCreateConfig();
    })
  );

  // Remote Explorer Commands (5)
  context.subscriptions.push(
    vscode.commands.registerCommand('deploy.remote.refresh', (item?: RemoteTreeItem) => {
      remoteTreeProvider.refresh(item);
    }),

    vscode.commands.registerCommand('deploy.remote.open', async (item?: RemoteTreeItem) => {
      if (!item || item.entryType === 'directory' || item.entryType === 'mappingRoot') {
        return;
      }
      const remoteUri = buildRemoteUri(item.serverName, item.remotePath);
      remoteContentProvider.refresh(remoteUri);
      try {
        const doc = await vscode.workspace.openTextDocument(remoteUri);
        await vscode.window.showTextDocument(doc, { preview: true });
      } catch (err) {
        logger.error(
          `Failed to open remote preview for ${item.serverName}:${item.remotePath}`,
          err
        );
        void vscode.window.showErrorMessage(
          `JetDeploy: Failed to open "${item.remotePath}" — ${getErrorMessage(err)}`
        );
      }
    }),

    vscode.commands.registerCommand('deploy.remote.download', async (item?: RemoteTreeItem) => {
      if (!item) {
        return;
      }
      const profile =
        configManager.getServerByName(item.serverName) ?? configManager.getActiveServer();
      if (!profile) {
        return;
      }
      await downloadRemotePath(services, profile, [item.remotePath]);
    }),

    vscode.commands.registerCommand('deploy.remote.compare', async (item?: RemoteTreeItem) => {
      if (!item || item.entryType === 'directory' || item.entryType === 'mappingRoot') {
        return;
      }
      const profile =
        configManager.getServerByName(item.serverName) ?? configManager.getActiveServer();
      if (!profile) {
        return;
      }

      const mapped = configManager.resolveRemoteToLocal(item.remotePath, profile);
      if (!mapped) {
        void vscode.window.showWarningMessage(
          `JetDeploy: Cannot map remote path "${item.remotePath}" to a local workspace file.`
        );
        return;
      }

      if (!fs.existsSync(mapped.localAbsolutePath)) {
        const downloadOption = 'Download First';
        const choice = await vscode.window.showWarningMessage(
          `JetDeploy: Local file "${mapped.localRelativePath}" does not exist yet.`,
          downloadOption
        );
        if (choice === downloadOption) {
          await downloadRemotePath(services, profile, [item.remotePath]);
        }
        return;
      }

      await openDiffWithRemote(services, profile, mapped.localAbsolutePath, item.remotePath);
    }),

    vscode.commands.registerCommand('deploy.remote.delete', async (item?: RemoteTreeItem) => {
      if (!item || item.entryType === 'mappingRoot') {
        return;
      }
      const profile =
        configManager.getServerByName(item.serverName) ?? configManager.getActiveServer();
      if (!profile) {
        return;
      }
      await deleteRemoteTargets(services, profile, [item.remotePath]);
    })
  );

  logger.info('JetDeploy extension activated.');
}

export async function deactivate(): Promise<void> {
  if (!activeServices) {
    return;
  }
  const services = activeServices;
  activeServices = undefined;

  services.transferQueue.clearPending();
  await services.adapterPool.dispose();
  services.logger.info('JetDeploy extension deactivated.');
}
