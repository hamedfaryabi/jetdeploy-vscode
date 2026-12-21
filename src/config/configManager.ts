import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type * as vscode from 'vscode';
import { minimatch } from 'minimatch';
import {
  ALWAYS_EXCLUDED,
  DEFAULT_EXCLUDES,
  type AuthType,
  type DeployConfig,
  type MappedPath,
  type PathMapping,
  type Protocol,
  type ServerProfile,
} from '../types';
import type { ILogger } from '../services/logger';

export const DEPLOY_CONFIG_RELATIVE_PATH = '.vscode/deploy.json';

const ACTIVE_SERVER_STATE_KEY = 'jetdeploy.activeServer';
const UPLOAD_ON_SAVE_OVERRIDES_KEY = 'jetdeploy.uploadOnSaveOverrides';

const VALID_PROTOCOLS: ReadonlySet<Protocol> = new Set(['sftp', 'ftp', 'ftps']);
const VALID_AUTH_TYPES: ReadonlySet<AuthType> = new Set(['agent', 'privateKey', 'password']);

export interface ConfigValidationResult {
  config: DeployConfig;
  warnings: string[];
  errors: string[];
  plaintextSecretServers: string[];
}

let vscodeModule: typeof vscode | undefined;
function getVscode(): typeof vscode {
  if (!vscodeModule) {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    vscodeModule = require('vscode') as typeof vscode;
  }
  return vscodeModule;
}

/**
 * Expands a leading `~` or `~/` (or `~\` on Windows) to the user's home directory.
 */
export function expandHomePath(inputPath: string, homeDir: string = os.homedir()): string {
  if (inputPath === '~') {
    return homeDir;
  }
  if (inputPath.startsWith('~/') || inputPath.startsWith('~\\')) {
    return path.join(homeDir, inputPath.slice(2));
  }
  return inputPath;
}

/**
 * Normalizes a POSIX remote path so it starts with `/`, uses `/` separators,
 * and omits any trailing slash (except for `/`).
 */
export function normalizeRemotePath(remotePath: string): string {
  const replaced = remotePath.replace(/\\/g, '/').trim();
  const prefixed = replaced.startsWith('/') ? replaced : `/${replaced}`;
  const normalized = path.posix.normalize(prefixed);
  if (normalized.length > 1 && normalized.endsWith('/')) {
    return normalized.slice(0, -1);
  }
  return normalized;
}

function normalizeRelativePosix(inputPath: string): string {
  let normalized = inputPath.replace(/\\/g, '/').trim();
  while (normalized.startsWith('./')) {
    normalized = normalized.slice(2);
  }
  while (normalized.startsWith('/')) {
    normalized = normalized.slice(1);
  }
  if (normalized === '.' || normalized === '') {
    return '';
  }
  normalized = path.posix.normalize(normalized);
  if (normalized.endsWith('/')) {
    normalized = normalized.slice(0, -1);
  }
  return normalized === '.' ? '' : normalized;
}

/**
 * Checks whether a workspace-relative path matches any exclusion glob pattern.
 * Always excludes `.vscode/deploy.json` regardless of user-supplied patterns.
 */
export function isExcluded(
  localRelativePath: string,
  excludePatterns: readonly string[] = [],
): boolean {
  const normalized = normalizeRelativePosix(localRelativePath);
  if (!normalized) {
    return false;
  }

  const alwaysExcludedNorm = normalizeRelativePosix(ALWAYS_EXCLUDED);
  if (
    normalized === alwaysExcludedNorm ||
    normalized.endsWith(`/${alwaysExcludedNorm}`)
  ) {
    return true;
  }

  const combinedPatterns = new Set<string>([alwaysExcludedNorm]);
  for (const rawPattern of excludePatterns) {
    if (typeof rawPattern !== 'string' || rawPattern.trim().length === 0) {
      continue;
    }
    const cleanPattern = normalizeRelativePosix(rawPattern);
    if (cleanPattern) {
      combinedPatterns.add(cleanPattern);
    }
  }

  for (const pattern of combinedPatterns) {
    if (minimatch(normalized, pattern, { dot: true })) {
      return true;
    }
    if (pattern.endsWith('/**')) {
      const dirPattern = pattern.slice(0, -3);
      if (dirPattern && minimatch(normalized, dirPattern, { dot: true })) {
        return true;
      }
    }
  }

  return false;
}

function isPathOutside(relPath: string): boolean {
  return (
    relPath === '..' ||
    relPath.startsWith(`..${path.sep}`) ||
    relPath.startsWith('../') ||
    path.isAbsolute(relPath)
  );
}

function isPosixPathOutside(relPath: string): boolean {
  return relPath === '..' || relPath.startsWith('../') || path.posix.isAbsolute(relPath);
}

/**
 * Resolves a local absolute path to its mapped POSIX remote path using longest-prefix
 * matching on `profile.mappings`. Rejects path traversal escaping the workspace or mapping root.
 */
export function resolveLocalToRemote(
  workspaceRoot: string,
  localAbsolutePath: string,
  profile: ServerProfile,
): MappedPath | null {
  if (!workspaceRoot || !localAbsolutePath || localAbsolutePath.includes('\0')) {
    return null;
  }

  const resolvedWorkspace = path.resolve(workspaceRoot);
  const resolvedLocal = path.resolve(localAbsolutePath);

  // Reject any path outside the workspace root.
  const relFromWorkspace = path.relative(resolvedWorkspace, resolvedLocal);
  if (isPathOutside(relFromWorkspace)) {
    return null;
  }

  let bestMatch: {
    mapping: PathMapping;
    mappingRootLength: number;
    relFromMapping: string;
  } | null = null;

  for (const mapping of profile.mappings) {
    const rawLocalMapping = mapping.localPath.trim() || '.';
    if (rawLocalMapping.includes('\0')) {
      continue;
    }

    const mappingLocalRoot = path.resolve(resolvedWorkspace, rawLocalMapping);

    // Reject mappings that escape the workspace root.
    const mappingRelWorkspace = path.relative(resolvedWorkspace, mappingLocalRoot);
    if (isPathOutside(mappingRelWorkspace)) {
      continue;
    }

    const relFromMapping = path.relative(mappingLocalRoot, resolvedLocal);
    if (isPathOutside(relFromMapping)) {
      continue;
    }

    const candidateLength = mappingLocalRoot.length;
    if (!bestMatch || candidateLength > bestMatch.mappingRootLength) {
      bestMatch = {
        mapping,
        mappingRootLength: candidateLength,
        relFromMapping,
      };
    }
  }

  if (!bestMatch) {
    return null;
  }

  const relPosix =
    bestMatch.relFromMapping === '' || bestMatch.relFromMapping === '.'
      ? ''
      : bestMatch.relFromMapping.split(path.sep).join('/');

  const normalizedRemoteRoot = normalizeRemotePath(bestMatch.mapping.remotePath);
  const remotePath = relPosix
    ? path.posix.join(normalizedRemoteRoot, relPosix)
    : normalizedRemoteRoot;

  // Defense-in-depth: ensure resulting remote path stays inside the mapped remote root.
  const remoteRel = path.posix.relative(normalizedRemoteRoot, remotePath);
  if (isPosixPathOutside(remoteRel)) {
    return null;
  }

  const localRelativePath =
    relFromWorkspace === '' || relFromWorkspace === '.'
      ? ''
      : relFromWorkspace.split(path.sep).join('/');

  return {
    mapping: bestMatch.mapping,
    localAbsolutePath: resolvedLocal,
    localRelativePath,
    remotePath,
  };
}

/**
 * Resolves a remote POSIX path to its mapped local absolute path using longest-prefix
 * matching on `profile.mappings`. Rejects path traversal attempts (e.g. `..` segments
 * or paths escaping the mapping's local root).
 */
export function resolveRemoteToLocal(
  workspaceRoot: string,
  remotePath: string,
  profile: ServerProfile,
): MappedPath | null {
  if (!workspaceRoot || !remotePath || remotePath.includes('\0')) {
    return null;
  }

  const rawPosix = remotePath.replace(/\\/g, '/').trim();
  if (!rawPosix) {
    return null;
  }

  // Strictly reject any explicit parent-directory traversal segment in remote paths.
  if (rawPosix.split('/').includes('..')) {
    return null;
  }

  const normalizedTargetRemote = normalizeRemotePath(rawPosix);
  const resolvedWorkspace = path.resolve(workspaceRoot);

  let bestMatch: {
    mapping: PathMapping;
    mappingRemoteLength: number;
    mappingLocalRoot: string;
    relFromRemoteRoot: string;
  } | null = null;

  for (const mapping of profile.mappings) {
    const rawLocalMapping = mapping.localPath.trim() || '.';
    if (rawLocalMapping.includes('\0')) {
      continue;
    }

    const mappingLocalRoot = path.resolve(resolvedWorkspace, rawLocalMapping);
    const mappingRelWorkspace = path.relative(resolvedWorkspace, mappingLocalRoot);
    if (isPathOutside(mappingRelWorkspace)) {
      continue;
    }

    const normalizedMappingRemote = normalizeRemotePath(mapping.remotePath);
    const relFromRemoteRoot = path.posix.relative(normalizedMappingRemote, normalizedTargetRemote);

    if (isPosixPathOutside(relFromRemoteRoot)) {
      continue;
    }

    const candidateLength = normalizedMappingRemote.length;
    if (!bestMatch || candidateLength > bestMatch.mappingRemoteLength) {
      bestMatch = {
        mapping,
        mappingRemoteLength: candidateLength,
        mappingLocalRoot,
        relFromRemoteRoot,
      };
    }
  }

  if (!bestMatch) {
    return null;
  }

  const relSegments =
    bestMatch.relFromRemoteRoot === '' || bestMatch.relFromRemoteRoot === '.'
      ? []
      : bestMatch.relFromRemoteRoot.split('/').filter((seg) => seg.length > 0);

  if (relSegments.some((seg) => seg === '..' || seg === '.')) {
    return null;
  }

  const localAbsolutePath =
    relSegments.length > 0
      ? path.resolve(bestMatch.mappingLocalRoot, ...relSegments)
      : bestMatch.mappingLocalRoot;

  // Defense-in-depth: verify resulting local path stays within both mapping root and workspace root.
  const relFromMappingLocal = path.relative(bestMatch.mappingLocalRoot, localAbsolutePath);
  if (isPathOutside(relFromMappingLocal)) {
    return null;
  }

  const relFromWorkspace = path.relative(resolvedWorkspace, localAbsolutePath);
  if (isPathOutside(relFromWorkspace)) {
    return null;
  }

  const localRelativePath =
    relFromWorkspace === '' || relFromWorkspace === '.'
      ? ''
      : relFromWorkspace.split(path.sep).join('/');

  return {
    mapping: bestMatch.mapping,
    localAbsolutePath,
    localRelativePath,
    remotePath: normalizedTargetRemote,
  };
}

/**
 * Returns true when the server profile targets production AND requires confirmation.
 */
export function isProductionProfile(profile: ServerProfile): boolean {
  return profile.environment?.toLowerCase() === 'production' && profile.confirmOnProduction === true;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Parses and validates raw `.vscode/deploy.json` text into a sanitized `DeployConfig`.
 * Pure function suitable for direct unit testing without a VS Code host.
 */
export function parseAndValidateConfig(
  rawText: string,
  homeDir: string = os.homedir(),
): ConfigValidationResult {
  const warnings: string[] = [];
  const errors: string[] = [];
  const plaintextSecretServers: string[] = [];

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    errors.push(`Invalid JSON in ${DEPLOY_CONFIG_RELATIVE_PATH}: ${message}`);
    return { config: { servers: [] }, warnings, errors, plaintextSecretServers };
  }

  if (!isRecord(parsed)) {
    errors.push(`${DEPLOY_CONFIG_RELATIVE_PATH} root must be a JSON object.`);
    return { config: { servers: [] }, warnings, errors, plaintextSecretServers };
  }

  if (
    Object.prototype.hasOwnProperty.call(parsed, 'password') ||
    Object.prototype.hasOwnProperty.call(parsed, 'passphrase')
  ) {
    plaintextSecretServers.push('<root>');
    warnings.push(
      `Security warning: ${DEPLOY_CONFIG_RELATIVE_PATH} contains plaintext "password"/"passphrase" at the root level. Remove plaintext secrets and use "Deploy: Set/Clear Credentials" instead.`,
    );
  }

  if (!Array.isArray(parsed.servers)) {
    errors.push(`${DEPLOY_CONFIG_RELATIVE_PATH} must contain a "servers" array.`);
    return { config: { servers: [] }, warnings, errors, plaintextSecretServers };
  }

  const servers: ServerProfile[] = [];
  const seenNames = new Set<string>();

  for (let i = 0; i < parsed.servers.length; i += 1) {
    const entry = parsed.servers[i];
    const fallbackLabel = `servers[${i}]`;

    if (!isRecord(entry)) {
      errors.push(`${fallbackLabel} must be an object.`);
      continue;
    }

    const rawName = typeof entry.name === 'string' ? entry.name.trim() : '';
    const label = rawName || fallbackLabel;

    // STRICT SECURITY CHECK: Detect and strictly ignore plaintext secrets in deploy.json.
    const hasPlaintextPassword = Object.prototype.hasOwnProperty.call(entry, 'password');
    const hasPlaintextPassphrase = Object.prototype.hasOwnProperty.call(entry, 'passphrase');
    if (hasPlaintextPassword || hasPlaintextPassphrase) {
      const secretKeys = [
        hasPlaintextPassword ? '"password"' : '',
        hasPlaintextPassphrase ? '"passphrase"' : '',
      ]
        .filter(Boolean)
        .join(' and ');
      plaintextSecretServers.push(label);
      warnings.push(
        `Security warning: Server "${label}" contains plaintext ${secretKeys} in ${DEPLOY_CONFIG_RELATIVE_PATH}. Plaintext secrets are NEVER used — remove them immediately and use "Deploy: Set/Clear Credentials" (VS Code SecretStorage) instead.`,
      );
    }

    if (!rawName) {
      errors.push(`${fallbackLabel} is missing a non-empty "name".`);
      continue;
    }
    if (seenNames.has(rawName)) {
      errors.push(`Duplicate server name "${rawName}" in ${DEPLOY_CONFIG_RELATIVE_PATH}.`);
      continue;
    }

    const rawProtocol = entry.protocol === undefined ? 'sftp' : entry.protocol;
    if (typeof rawProtocol !== 'string' || !VALID_PROTOCOLS.has(rawProtocol as Protocol)) {
      errors.push(
        `Server "${rawName}" has invalid protocol "${String(rawProtocol)}". Expected "sftp", "ftp", or "ftps".`,
      );
      continue;
    }
    const protocol = rawProtocol as Protocol;

    const host = typeof entry.host === 'string' ? entry.host.trim() : '';
    if (!host) {
      errors.push(`Server "${rawName}" is missing a non-empty "host".`);
      continue;
    }

    const defaultPort = protocol === 'sftp' ? 22 : 21;
    let port = defaultPort;
    if (entry.port !== undefined) {
      if (
        typeof entry.port !== 'number' ||
        !Number.isInteger(entry.port) ||
        entry.port < 1 ||
        entry.port > 65535
      ) {
        errors.push(`Server "${rawName}" has invalid port "${String(entry.port)}". Expected 1–65535.`);
        continue;
      }
      port = entry.port;
    }

    const username = typeof entry.username === 'string' ? entry.username.trim() : '';
    if (!username) {
      errors.push(`Server "${rawName}" is missing a non-empty "username".`);
      continue;
    }

    const rawAuthType = entry.authType === undefined ? 'agent' : entry.authType;
    if (typeof rawAuthType !== 'string' || !VALID_AUTH_TYPES.has(rawAuthType as AuthType)) {
      errors.push(
        `Server "${rawName}" has invalid authType "${String(rawAuthType)}". Expected "agent", "privateKey", or "password".`,
      );
      continue;
    }
    const authType = rawAuthType as AuthType;

    let privateKeyPath: string | undefined;
    if (entry.privateKeyPath !== undefined) {
      if (typeof entry.privateKeyPath !== 'string' || entry.privateKeyPath.trim().length === 0) {
        errors.push(`Server "${rawName}" has an invalid "privateKeyPath".`);
        continue;
      }
      privateKeyPath = expandHomePath(entry.privateKeyPath.trim(), homeDir);
    }

    let environment: string | undefined;
    if (entry.environment !== undefined) {
      if (typeof entry.environment !== 'string') {
        warnings.push(`Server "${rawName}" has a non-string "environment"; ignoring.`);
      } else if (entry.environment.trim().length > 0) {
        environment = entry.environment.trim();
      }
    }

    if (!Array.isArray(entry.mappings) || entry.mappings.length === 0) {
      errors.push(`Server "${rawName}" must define at least one entry in "mappings".`);
      continue;
    }

    const mappings: PathMapping[] = [];
    let mappingError = false;
    for (let m = 0; m < entry.mappings.length; m += 1) {
      const rawMap = entry.mappings[m];
      if (!isRecord(rawMap)) {
        errors.push(`Server "${rawName}" mappings[${m}] must be an object.`);
        mappingError = true;
        break;
      }
      const localPath = typeof rawMap.localPath === 'string' ? rawMap.localPath.trim() : '';
      const remotePath = typeof rawMap.remotePath === 'string' ? rawMap.remotePath.trim() : '';
      if (!localPath || !remotePath) {
        errors.push(
          `Server "${rawName}" mappings[${m}] must specify non-empty "localPath" and "remotePath".`,
        );
        mappingError = true;
        break;
      }
      mappings.push({
        localPath,
        remotePath: normalizeRemotePath(remotePath),
      });
    }
    if (mappingError) {
      continue;
    }

    // Build exclusion list, ALWAYS enforcing `.vscode/deploy.json`.
    let excludeList: string[];
    if (entry.exclude === undefined) {
      excludeList = [...DEFAULT_EXCLUDES];
    } else if (Array.isArray(entry.exclude)) {
      excludeList = entry.exclude
        .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
        .map((item) => item.trim());
    } else {
      warnings.push(`Server "${rawName}" has non-array "exclude"; using default excludes.`);
      excludeList = [...DEFAULT_EXCLUDES];
    }

    const hasAlwaysExcluded = excludeList.some(
      (pattern) => normalizeRelativePosix(pattern) === normalizeRelativePosix(ALWAYS_EXCLUDED),
    );
    if (!hasAlwaysExcluded) {
      excludeList.push(ALWAYS_EXCLUDED);
    }

    const uploadOnSave = typeof entry.uploadOnSave === 'boolean' ? entry.uploadOnSave : false;
    const confirmOnProduction =
      typeof entry.confirmOnProduction === 'boolean' ? entry.confirmOnProduction : true;
    const atomicUpload = typeof entry.atomicUpload === 'boolean' ? entry.atomicUpload : true;

    seenNames.add(rawName);
    servers.push({
      name: rawName,
      protocol,
      host,
      port,
      username,
      authType,
      privateKeyPath,
      environment,
      mappings,
      exclude: excludeList,
      uploadOnSave,
      confirmOnProduction,
      atomicUpload,
    });
  }

  let defaultServer: string | undefined;
  if (typeof parsed.defaultServer === 'string' && parsed.defaultServer.trim().length > 0) {
    defaultServer = parsed.defaultServer.trim();
    if (servers.length > 0 && !seenNames.has(defaultServer)) {
      warnings.push(
        `Configured defaultServer "${defaultServer}" does not match any valid server in ${DEPLOY_CONFIG_RELATIVE_PATH}.`,
      );
    }
  }

  return {
    config: {
      defaultServer,
      servers,
    },
    warnings,
    errors,
    plaintextSecretServers,
  };
}

/**
 * Generates a clean starter `.vscode/deploy.json` template (zero plaintext credentials).
 */
export function createStarterConfigJson(): string {
  const starter = {
    defaultServer: 'staging',
    servers: [
      {
        name: 'staging',
        protocol: 'sftp',
        host: 'staging.example.com',
        port: 22,
        username: 'deploy',
        authType: 'agent',
        environment: 'staging',
        mappings: [
          {
            localPath: '.',
            remotePath: '/var/www/staging',
          },
        ],
        exclude: [...DEFAULT_EXCLUDES],
        uploadOnSave: true,
        confirmOnProduction: false,
        atomicUpload: true,
      },
      {
        name: 'production',
        protocol: 'sftp',
        host: 'prod.example.com',
        port: 22,
        username: 'deploy',
        authType: 'privateKey',
        privateKeyPath: '~/.ssh/id_ed25519',
        environment: 'production',
        mappings: [
          {
            localPath: '.',
            remotePath: '/var/www/production',
          },
        ],
        exclude: [...DEFAULT_EXCLUDES],
        uploadOnSave: false,
        confirmOnProduction: true,
        atomicUpload: true,
      },
    ],
  };

  return `${JSON.stringify(starter, null, 2)}\n`;
}

export class ConfigManager implements vscode.Disposable {
  private readonly context: vscode.ExtensionContext;
  private readonly logger: ILogger;
  private readonly _onDidChangeConfig: vscode.EventEmitter<void>;
  private readonly disposables: vscode.Disposable[] = [];
  private watcher: vscode.FileSystemWatcher | undefined;
  private config: DeployConfig = { servers: [] };

  public readonly onDidChangeConfig: vscode.Event<void>;

  constructor(context: vscode.ExtensionContext, logger: ILogger) {
    const vs = getVscode();
    this.context = context;
    this.logger = logger;
    this._onDidChangeConfig = new vs.EventEmitter<void>();
    this.onDidChangeConfig = this._onDidChangeConfig.event;

    this.disposables.push(
      vs.workspace.onDidChangeWorkspaceFolders(() => {
        this.setupWatcher();
        void this.reload();
      }),
    );
  }

  public async initialize(): Promise<void> {
    this.setupWatcher();
    await this.reload();
  }

  public getWorkspaceRoot(): string | undefined {
    return getVscode().workspace.workspaceFolders?.[0]?.uri.fsPath;
  }

  public getConfigPath(): string | undefined {
    const root = this.getWorkspaceRoot();
    if (!root) {
      return undefined;
    }
    return path.join(root, '.vscode', 'deploy.json');
  }

  public async reload(): Promise<DeployConfig> {
    const vs = getVscode();
    const configPath = this.getConfigPath();

    if (!configPath) {
      this.config = { servers: [] };
      this._onDidChangeConfig.fire();
      return this.config;
    }

    let rawText: string;
    try {
      rawText = await fs.promises.readFile(configPath, 'utf8');
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        this.config = { servers: [] };
        this.logger.info(`No ${DEPLOY_CONFIG_RELATIVE_PATH} found in workspace.`);
        this._onDidChangeConfig.fire();
        return this.config;
      }
      this.logger.error(`Failed to read ${DEPLOY_CONFIG_RELATIVE_PATH}`, err);
      this.config = { servers: [] };
      this._onDidChangeConfig.fire();
      return this.config;
    }

    const result = parseAndValidateConfig(rawText);
    this.config = result.config;

    for (const warning of result.warnings) {
      this.logger.warn(warning);
    }
    for (const error of result.errors) {
      this.logger.error(error);
    }

    if (result.plaintextSecretServers.length > 0) {
      const affected = result.plaintextSecretServers.join(', ');
      void vs.window
        .showWarningMessage(
          `JetDeploy Security Warning: Plaintext password/passphrase detected in .vscode/deploy.json (${affected}). Plaintext secrets are ignored. Remove them and use "Deploy: Set/Clear Credentials" instead.`,
          'Open .vscode/deploy.json',
          'Set Credentials',
        )
        .then((choice) => {
          if (choice === 'Open .vscode/deploy.json') {
            void this.openOrCreateConfig();
          } else if (choice === 'Set Credentials') {
            void vs.commands.executeCommand('deploy.setCredentials');
          }
        });
    }

    if (result.errors.length > 0) {
      void vs.window
        .showErrorMessage(
          `JetDeploy: Errors in .vscode/deploy.json (${result.errors[0]}). See the "Deployment" output channel for details.`,
          'Open .vscode/deploy.json',
          'Show Output',
        )
        .then((choice) => {
          if (choice === 'Open .vscode/deploy.json') {
            void this.openOrCreateConfig();
          } else if (choice === 'Show Output' && 'show' in this.logger) {
            (this.logger as { show(preserveFocus?: boolean): void }).show(false);
          }
        });
    }

    this.logger.info(
      `Loaded ${this.config.servers.length} server profile(s) from ${DEPLOY_CONFIG_RELATIVE_PATH}.`,
    );
    this._onDidChangeConfig.fire();
    return this.config;
  }

  public getConfig(): DeployConfig {
    return this.config;
  }

  public getServers(): ServerProfile[] {
    return this.config.servers;
  }

  public getServerByName(name: string): ServerProfile | undefined {
    return this.config.servers.find((server) => server.name === name);
  }

  public getActiveServer(): ServerProfile | undefined {
    if (this.config.servers.length === 0) {
      return undefined;
    }

    const savedName = this.context.workspaceState.get<string>(ACTIVE_SERVER_STATE_KEY);
    if (savedName) {
      const savedProfile = this.getServerByName(savedName);
      if (savedProfile) {
        return savedProfile;
      }
    }

    if (this.config.defaultServer) {
      const defaultProfile = this.getServerByName(this.config.defaultServer);
      if (defaultProfile) {
        return defaultProfile;
      }
    }

    return this.config.servers[0];
  }

  public async setActiveServer(serverName: string): Promise<ServerProfile | undefined> {
    const profile = this.getServerByName(serverName);
    if (!profile) {
      this.logger.warn(`Cannot activate unknown server "${serverName}".`);
      return undefined;
    }

    await this.context.workspaceState.update(ACTIVE_SERVER_STATE_KEY, profile.name);
    this.logger.info(`Active deployment server switched to "${profile.name}".`);
    this._onDidChangeConfig.fire();
    return profile;
  }

  public async selectServerInteractive(): Promise<ServerProfile | undefined> {
    const vs = getVscode();
    const servers = this.getServers();

    if (servers.length === 0) {
      const choice = await vs.window.showWarningMessage(
        'No deployment servers configured in .vscode/deploy.json.',
        'Create .vscode/deploy.json',
      );
      if (choice === 'Create .vscode/deploy.json') {
        await this.openOrCreateConfig();
      }
      return undefined;
    }

    const active = this.getActiveServer();
    const picked = await vs.window.showQuickPick(
      servers.map((server) => {
        const isActive = active?.name === server.name;
        const autoState = this.isUploadOnSaveEnabled(server) ? 'ON' : 'OFF';
        return {
          label: `${isActive ? '$(check) ' : '$(server) '}${server.name}`,
          description: `${server.protocol}://${server.username}@${server.host}:${server.port}`,
          detail: `Environment: ${server.environment ?? 'unspecified'} • Auto-upload: ${autoState}${
            isProductionProfile(server) ? ' • Production confirmation required' : ''
          }`,
          server,
        };
      }),
      {
        title: 'Switch Active Deployment Server',
        placeHolder: 'Select the active deployment server profile',
      },
    );

    if (!picked) {
      return undefined;
    }

    return this.setActiveServer(picked.server.name);
  }

  public isUploadOnSaveEnabled(profile: ServerProfile): boolean {
    const overrides =
      this.context.workspaceState.get<Record<string, boolean>>(UPLOAD_ON_SAVE_OVERRIDES_KEY) ?? {};
    if (Object.prototype.hasOwnProperty.call(overrides, profile.name)) {
      return overrides[profile.name];
    }
    return profile.uploadOnSave;
  }

  public async toggleUploadOnSave(serverName?: string): Promise<boolean | undefined> {
    const profile = serverName ? this.getServerByName(serverName) : this.getActiveServer();
    if (!profile) {
      void getVscode().window.showWarningMessage(
        'No active deployment server configured. Open .vscode/deploy.json to add a server.',
      );
      return undefined;
    }

    const nextValue = !this.isUploadOnSaveEnabled(profile);
    const overrides = {
      ...(this.context.workspaceState.get<Record<string, boolean>>(UPLOAD_ON_SAVE_OVERRIDES_KEY) ??
        {}),
      [profile.name]: nextValue,
    };

    await this.context.workspaceState.update(UPLOAD_ON_SAVE_OVERRIDES_KEY, overrides);
    this.logger.info(
      `Upload on Save for "${profile.name}" set to ${nextValue ? 'ON' : 'OFF'}.`,
    );
    this._onDidChangeConfig.fire();
    return nextValue;
  }

  public isExcluded(localRelativePath: string, profile: ServerProfile): boolean {
    return isExcluded(localRelativePath, profile.exclude);
  }

  public resolveLocalToRemote(
    localAbsolutePath: string,
    profile?: ServerProfile,
  ): MappedPath | null {
    const workspaceRoot = this.getWorkspaceRoot();
    const targetProfile = profile ?? this.getActiveServer();
    if (!workspaceRoot || !targetProfile) {
      return null;
    }
    return resolveLocalToRemote(workspaceRoot, localAbsolutePath, targetProfile);
  }

  public resolveRemoteToLocal(remotePath: string, profile?: ServerProfile): MappedPath | null {
    const workspaceRoot = this.getWorkspaceRoot();
    const targetProfile = profile ?? this.getActiveServer();
    if (!workspaceRoot || !targetProfile) {
      return null;
    }
    return resolveRemoteToLocal(workspaceRoot, remotePath, targetProfile);
  }

  public isProductionProfile(profile: ServerProfile): boolean {
    return isProductionProfile(profile);
  }

  public async openOrCreateConfig(): Promise<void> {
    const vs = getVscode();
    const configPath = this.getConfigPath();

    if (!configPath) {
      void vs.window.showErrorMessage(
        'Open a workspace folder before creating .vscode/deploy.json.',
      );
      return;
    }

    let created = false;
    try {
      await fs.promises.access(configPath, fs.constants.F_OK);
    } catch {
      await fs.promises.mkdir(path.dirname(configPath), { recursive: true });
      await fs.promises.writeFile(configPath, createStarterConfigJson(), 'utf8');
      created = true;
      this.logger.info(`Created starter configuration at ${DEPLOY_CONFIG_RELATIVE_PATH}.`);
    }

    const doc = await vs.workspace.openTextDocument(vs.Uri.file(configPath));
    await vs.window.showTextDocument(doc);

    if (created) {
      await this.reload();
    }
  }

  public dispose(): void {
    this.watcher?.dispose();
    this.watcher = undefined;
    for (const disposable of this.disposables) {
      disposable.dispose();
    }
    this.disposables.length = 0;
    this._onDidChangeConfig.dispose();
  }

  private setupWatcher(): void {
    this.watcher?.dispose();
    this.watcher = undefined;

    const vs = getVscode();
    const folder = vs.workspace.workspaceFolders?.[0];
    if (!folder) {
      return;
    }

    const pattern = new vs.RelativePattern(folder, DEPLOY_CONFIG_RELATIVE_PATH);
    this.watcher = vs.workspace.createFileSystemWatcher(pattern);
    this.watcher.onDidChange(() => void this.reload());
    this.watcher.onDidCreate(() => void this.reload());
    this.watcher.onDidDelete(() => void this.reload());
  }
}
