import type * as vscode from 'vscode';
import type { ServerProfile } from '../types';
import type { ILogger } from '../services/logger';

export type CredentialKind = 'password' | 'passphrase';

export interface PromptCredentialOptions {
  /**
   * When true, asks the user whether to persist the entered credential in
   * VS Code SecretStorage or use it for the current session only.
   * When false (default), stores the entered credential directly in SecretStorage.
   */
  promptToSave?: boolean;
}

const SECRET_KEY_PREFIX = 'jetdeploy';

let vscodeModule: typeof vscode | undefined;
function getVscode(): typeof vscode {
  if (!vscodeModule) {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    vscodeModule = require('vscode') as typeof vscode;
  }
  return vscodeModule;
}

/**
 * Builds a collision-free SecretStorage key scoped to workspace URI, server name,
 * and credential kind.
 */
export function buildSecretKey(
  workspaceScope: string,
  serverName: string,
  kind: CredentialKind,
): string {
  const safeScope = encodeURIComponent(workspaceScope || 'global');
  const safeServer = encodeURIComponent(serverName);
  return `${SECRET_KEY_PREFIX}:${safeScope}:${safeServer}:${kind}`;
}

export class SecretsManager {
  private readonly secrets: vscode.SecretStorage;
  private readonly logger?: Pick<ILogger, 'info' | 'warn' | 'error'>;
  private readonly workspaceScopeProvider: () => string;

  constructor(
    secrets: vscode.SecretStorage,
    logger?: Pick<ILogger, 'info' | 'warn' | 'error'>,
    workspaceScopeProvider?: () => string,
  ) {
    this.secrets = secrets;
    this.logger = logger;
    this.workspaceScopeProvider =
      workspaceScopeProvider ??
      (() => getVscode().workspace.workspaceFolders?.[0]?.uri.toString() ?? 'global');
  }

  public async getSecret(serverName: string, kind: CredentialKind): Promise<string | undefined> {
    const key = this.keyFor(serverName, kind);
    return this.secrets.get(key);
  }

  public async setSecret(serverName: string, kind: CredentialKind, value: string): Promise<void> {
    const key = this.keyFor(serverName, kind);
    await this.secrets.store(key, value);
    this.logger?.info(`Stored ${kind} in VS Code SecretStorage for server "${serverName}".`);
  }

  public async deleteSecret(serverName: string, kind: CredentialKind): Promise<void> {
    const key = this.keyFor(serverName, kind);
    await this.secrets.delete(key);
    this.logger?.info(`Cleared ${kind} from VS Code SecretStorage for server "${serverName}".`);
  }

  public async clearAllForServer(serverName: string): Promise<void> {
    await Promise.all([
      this.secrets.delete(this.keyFor(serverName, 'password')),
      this.secrets.delete(this.keyFor(serverName, 'passphrase')),
    ]);
    this.logger?.info(
      `Cleared all stored credentials from VS Code SecretStorage for server "${serverName}".`,
    );
  }

  public async hasSecret(serverName: string, kind: CredentialKind): Promise<boolean> {
    const value = await this.getSecret(serverName, kind);
    return value !== undefined && value.length > 0;
  }

  /**
   * Prompts the user with a masked InputBox for a server credential.
   * Never writes secrets to disk or deploy.json — stores exclusively in VS Code SecretStorage.
   */
  public async promptAndStore(
    profile: ServerProfile,
    kind: CredentialKind,
    options?: PromptCredentialOptions,
  ): Promise<string | undefined> {
    const vs = getVscode();
    const label = kind === 'password' ? 'password' : 'SSH private key passphrase';

    const value = await vs.window.showInputBox({
      title: `JetDeploy Credentials — ${profile.name}`,
      prompt: `Enter ${label} for ${profile.username}@${profile.host}:${profile.port}`,
      placeHolder: kind === 'password' ? 'Server password' : 'Private key passphrase',
      password: true,
      ignoreFocusOut: true,
      validateInput: (input) => {
        if (input.length === 0) {
          return `${kind === 'password' ? 'Password' : 'Passphrase'} cannot be empty.`;
        }
        return undefined;
      },
    });

    if (value === undefined) {
      return undefined;
    }

    let shouldStore = true;
    if (options?.promptToSave) {
      const choice = await vs.window.showQuickPick(
        [
          {
            label: '$(lock) Save in VS Code SecretStorage (Recommended)',
            description: 'Stored securely in your OS keychain via VS Code SecretStorage',
            save: true,
          },
          {
            label: '$(clock) Use once (do not save)',
            description: 'Keep only for this connection',
            save: false,
          },
        ],
        {
          title: `Save ${label} for "${profile.name}"?`,
          placeHolder: 'Choose whether to save this credential in VS Code SecretStorage',
          ignoreFocusOut: true,
        },
      );
      shouldStore = choice?.save === true;
    }

    if (shouldStore) {
      await this.setSecret(profile.name, kind, value);
    }

    return value;
  }

  /**
   * Retrieves a stored secret from SecretStorage, or prompts the user if absent.
   * Compatible with `CredentialsProvider` from `src/adapters/types.ts`.
   */
  public async getOrPrompt(
    profile: ServerProfile,
    kind: CredentialKind,
  ): Promise<string | undefined> {
    const existing = await this.getSecret(profile.name, kind);
    if (existing !== undefined && existing.length > 0) {
      return existing;
    }
    return this.promptAndStore(profile, kind, { promptToSave: true });
  }

  /**
   * Returns a bound callback matching the adapter `CredentialsProvider` signature.
   */
  public asCredentialsProvider(): (
    profile: ServerProfile,
    kind: CredentialKind,
  ) => Promise<string | undefined> {
    return (profile, kind) => this.getOrPrompt(profile, kind);
  }

  /**
   * Interactive flow for the `deploy.setCredentials` command.
   */
  public async interactiveManageCredentials(
    profiles: ServerProfile[],
    activeServerName?: string,
  ): Promise<void> {
    const vs = getVscode();

    if (profiles.length === 0) {
      const action = await vs.window.showWarningMessage(
        'No deployment servers configured. Open .vscode/deploy.json to add a server profile first.',
        'Open .vscode/deploy.json',
      );
      if (action === 'Open .vscode/deploy.json') {
        await vs.commands.executeCommand('deploy.openConfig');
      }
      return;
    }

    const sortedProfiles = [...profiles].sort((a, b) => {
      if (a.name === activeServerName) {
        return -1;
      }
      if (b.name === activeServerName) {
        return 1;
      }
      return a.name.localeCompare(b.name);
    });

    const serverChoice = await vs.window.showQuickPick(
      sortedProfiles.map((profile) => ({
        label: `$(server) ${profile.name}`,
        description:
          profile.name === activeServerName
            ? `(Active) ${profile.protocol}://${profile.username}@${profile.host}:${profile.port}`
            : `${profile.protocol}://${profile.username}@${profile.host}:${profile.port}`,
        detail: `Auth: ${profile.authType}${profile.environment ? ` • Environment: ${profile.environment}` : ''}`,
        profile,
      })),
      {
        title: 'JetDeploy: Set/Clear Credentials',
        placeHolder: 'Select a server profile to manage credentials in VS Code SecretStorage',
        ignoreFocusOut: true,
      },
    );

    if (!serverChoice) {
      return;
    }

    const profile = serverChoice.profile;
    const [hasPassword, hasPassphrase] = await Promise.all([
      this.hasSecret(profile.name, 'password'),
      this.hasSecret(profile.name, 'passphrase'),
    ]);

    type CredentialAction =
      | 'setPassword'
      | 'setPassphrase'
      | 'clearPassword'
      | 'clearPassphrase'
      | 'clearAll';

    const actionItems: Array<vscode.QuickPickItem & { action: CredentialAction }> = [
      {
        label: '$(key) Set Password',
        description: hasPassword ? 'Currently stored in SecretStorage' : 'Not set',
        action: 'setPassword',
      },
      {
        label: '$(lock) Set Key Passphrase',
        description: hasPassphrase ? 'Currently stored in SecretStorage' : 'Not set',
        action: 'setPassphrase',
      },
    ];

    if (hasPassword) {
      actionItems.push({
        label: '$(trash) Clear Stored Password',
        description: `Remove password for "${profile.name}"`,
        action: 'clearPassword',
      });
    }

    if (hasPassphrase) {
      actionItems.push({
        label: '$(trash) Clear Stored Key Passphrase',
        description: `Remove key passphrase for "${profile.name}"`,
        action: 'clearPassphrase',
      });
    }

    actionItems.push({
      label: '$(clear-all) Clear All Credentials',
      description: `Remove password and key passphrase for "${profile.name}"`,
      action: 'clearAll',
    });

    const chosenAction = await vs.window.showQuickPick(actionItems, {
      title: `Manage Credentials — ${profile.name}`,
      placeHolder: 'Select a credential action (stored exclusively in VS Code SecretStorage)',
      ignoreFocusOut: true,
    });

    if (!chosenAction) {
      return;
    }

    switch (chosenAction.action) {
      case 'setPassword': {
        const value = await this.promptAndStore(profile, 'password', { promptToSave: false });
        if (value !== undefined) {
          void vs.window.showInformationMessage(
            `JetDeploy: Password saved securely in VS Code SecretStorage for "${profile.name}".`,
          );
        }
        break;
      }
      case 'setPassphrase': {
        const value = await this.promptAndStore(profile, 'passphrase', { promptToSave: false });
        if (value !== undefined) {
          void vs.window.showInformationMessage(
            `JetDeploy: Key passphrase saved securely in VS Code SecretStorage for "${profile.name}".`,
          );
        }
        break;
      }
      case 'clearPassword': {
        await this.deleteSecret(profile.name, 'password');
        void vs.window.showInformationMessage(
          `JetDeploy: Cleared stored password for "${profile.name}".`,
        );
        break;
      }
      case 'clearPassphrase': {
        await this.deleteSecret(profile.name, 'passphrase');
        void vs.window.showInformationMessage(
          `JetDeploy: Cleared stored key passphrase for "${profile.name}".`,
        );
        break;
      }
      case 'clearAll': {
        await this.clearAllForServer(profile.name);
        void vs.window.showInformationMessage(
          `JetDeploy: Cleared all stored credentials for "${profile.name}".`,
        );
        break;
      }
    }
  }

  private keyFor(serverName: string, kind: CredentialKind): string {
    return buildSecretKey(this.workspaceScopeProvider(), serverName, kind);
  }
}
