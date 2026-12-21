import * as vscode from 'vscode';
import { DeployAdapter, RemoteFileEntry } from '../adapters/types';
import { PathMapping, ServerProfile } from '../types';
import { formatByteSize, normalizeRemotePath } from './remoteContentProvider';

export type RemoteTreeEntryType = 'mappingRoot' | 'directory' | 'file' | 'symlink' | 'other';

export interface RemoteTreeLogger {
  info(msg: string): void;
  warn(msg: string): void;
  error(msg: string, err?: unknown): void;
}

export interface RemoteTreeProviderDeps {
  getActiveProfile: () => ServerProfile | undefined;
  getProfile: (serverName: string) => ServerProfile | undefined;
  getAdapter: (profile: ServerProfile) => Promise<DeployAdapter>;
  logger: RemoteTreeLogger;
}

function formatModifiedTime(modifyTime: number): string {
  if (!Number.isFinite(modifyTime) || modifyTime <= 0) {
    return 'Unknown';
  }
  const ms = modifyTime < 1e12 ? modifyTime * 1000 : modifyTime;
  return new Date(ms).toLocaleString();
}

function getContextValue(entryType: RemoteTreeEntryType): string {
  switch (entryType) {
    case 'mappingRoot':
      return 'mappingRoot';
    case 'directory':
      return 'remoteFolder';
    case 'file':
    case 'symlink':
    case 'other':
      return 'remoteFile';
  }
}

function getThemeIcon(entryType: RemoteTreeEntryType): vscode.ThemeIcon {
  switch (entryType) {
    case 'mappingRoot':
      return new vscode.ThemeIcon('cloud');
    case 'directory':
      return new vscode.ThemeIcon('folder');
    case 'symlink':
      return new vscode.ThemeIcon('file-symlink-file');
    case 'file':
    case 'other':
      return new vscode.ThemeIcon('file');
  }
}

function buildTooltip(
  serverName: string,
  remotePath: string,
  localBasePath: string,
  entryType: RemoteTreeEntryType,
  entry?: RemoteFileEntry
): vscode.MarkdownString {
  const lines: string[] = [
    `**${remotePath}**`,
    `Server: \`${serverName}\``,
  ];

  if (entryType === 'mappingRoot') {
    lines.push(`Local Path: \`${localBasePath}\``);
  } else {
    lines.push(`Type: ${entryType}`);
    if (entry) {
      if (entryType === 'file') {
        lines.push(`Size: ${formatByteSize(entry.size)} (${entry.size} bytes)`);
      }
      if (entry.modifyTime > 0) {
        lines.push(`Modified: ${formatModifiedTime(entry.modifyTime)}`);
      }
    }
  }

  return new vscode.MarkdownString(lines.join('  \n'));
}

export class RemoteTreeItem extends vscode.TreeItem {
  readonly serverName: string;
  readonly remotePath: string;
  readonly localBasePath: string;
  readonly mapping: PathMapping;
  readonly entryType: RemoteTreeEntryType;
  readonly entry?: RemoteFileEntry;

  constructor(params: {
    label: string;
    serverName: string;
    remotePath: string;
    mapping: PathMapping;
    entryType: RemoteTreeEntryType;
    entry?: RemoteFileEntry;
  }) {
    const collapsibleState =
      params.entryType === 'mappingRoot' || params.entryType === 'directory'
        ? vscode.TreeItemCollapsibleState.Collapsed
        : vscode.TreeItemCollapsibleState.None;

    super(params.label, collapsibleState);

    this.serverName = params.serverName;
    this.remotePath = normalizeRemotePath(params.remotePath);
    this.localBasePath = params.mapping.localPath;
    this.mapping = params.mapping;
    this.entryType = params.entryType;
    this.entry = params.entry;

    this.contextValue = getContextValue(params.entryType);
    this.iconPath = getThemeIcon(params.entryType);
    this.tooltip = buildTooltip(
      this.serverName,
      this.remotePath,
      this.localBasePath,
      this.entryType,
      this.entry
    );

    if (params.entryType === 'mappingRoot') {
      this.description = this.remotePath;
    } else if (params.entryType === 'file' && params.entry) {
      this.description = formatByteSize(params.entry.size);
      this.command = {
        command: 'deploy.remote.open',
        title: 'Open Remote File (Read-Only)',
        arguments: [this],
      };
    } else if (params.entryType === 'symlink') {
      this.description = 'symlink';
    }
  }
}

function sortRemoteEntries(entries: RemoteFileEntry[]): RemoteFileEntry[] {
  return [...entries].sort((a, b) => {
    const aIsDir = a.type === 'directory' ? 0 : 1;
    const bIsDir = b.type === 'directory' ? 0 : 1;
    if (aIsDir !== bIsDir) {
      return aIsDir - bIsDir;
    }
    return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
  });
}

/**
 * TreeDataProvider for the "Remote Deployment" Activity Bar view (`jetdeploy.remoteExplorer`).
 * Supports lazy directory expansion from the active server profile's path mappings.
 */
export class RemoteTreeProvider
  implements vscode.TreeDataProvider<RemoteTreeItem>, vscode.Disposable
{
  private readonly _onDidChangeTreeData = new vscode.EventEmitter<
    RemoteTreeItem | undefined | null | void
  >();
  readonly onDidChangeTreeData: vscode.Event<RemoteTreeItem | undefined | null | void> =
    this._onDidChangeTreeData.event;

  constructor(private readonly deps: RemoteTreeProviderDeps) {}

  refresh(item?: RemoteTreeItem): void {
    this._onDidChangeTreeData.fire(item);
  }

  getTreeItem(element: RemoteTreeItem): vscode.TreeItem {
    return element;
  }

  async getChildren(element?: RemoteTreeItem): Promise<RemoteTreeItem[]> {
    if (!element) {
      const activeProfile = this.deps.getActiveProfile();
      if (!activeProfile || activeProfile.mappings.length === 0) {
        // Return empty array so package.json viewsWelcome displays the setup prompt
        return [];
      }

      const hasMultipleMappings = activeProfile.mappings.length > 1;
      return activeProfile.mappings.map((mapping) => {
        const label =
          hasMultipleMappings || (mapping.localPath !== '.' && mapping.localPath !== './')
            ? `${activeProfile.name} (${mapping.localPath})`
            : activeProfile.name;

        return new RemoteTreeItem({
          label,
          serverName: activeProfile.name,
          remotePath: mapping.remotePath,
          mapping,
          entryType: 'mappingRoot',
        });
      });
    }

    if (element.entryType !== 'mappingRoot' && element.entryType !== 'directory') {
      return [];
    }

    const profile =
      this.deps.getProfile(element.serverName) ?? this.deps.getActiveProfile();
    if (!profile) {
      return [];
    }

    try {
      const adapter = await this.deps.getAdapter(profile);
      const entries = await adapter.list(element.remotePath);
      const sorted = sortRemoteEntries(
        entries.filter((entry) => entry.name !== '.' && entry.name !== '..')
      );

      return sorted.map(
        (entry) =>
          new RemoteTreeItem({
            label: entry.name,
            serverName: element.serverName,
            remotePath: entry.path,
            mapping: element.mapping,
            entryType: entry.type,
            entry,
          })
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.deps.logger.error(
        `Remote Explorer failed to list ${element.serverName}:${element.remotePath}`,
        error
      );
      void vscode.window.showErrorMessage(
        `Remote Deployment (${element.serverName}): Unable to list "${element.remotePath}" — ${message}`
      );
      return [];
    }
  }

  dispose(): void {
    this._onDidChangeTreeData.dispose();
  }
}
