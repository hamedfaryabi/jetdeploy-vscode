import * as vscode from 'vscode';
import { isProductionProfile, type ConfigManager } from '../config/configManager';

export const STATUS_BAR_MENU_COMMAND = 'jetdeploy._statusBarMenu';

interface StatusBarMenuItem extends vscode.QuickPickItem {
  commandId: string;
}

export class DeployStatusBar implements vscode.Disposable {
  private readonly configManager: ConfigManager;
  private readonly item: vscode.StatusBarItem;
  private readonly disposables: vscode.Disposable[] = [];

  constructor(configManager: ConfigManager) {
    this.configManager = configManager;

    this.item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
    this.item.name = 'JetDeploy Active Server';
    this.item.command = STATUS_BAR_MENU_COMMAND;

    this.disposables.push(
      this.item,
      vscode.commands.registerCommand(STATUS_BAR_MENU_COMMAND, () => this.showQuickMenu()),
      this.configManager.onDidChangeConfig(() => this.update()),
    );

    this.update();
    this.item.show();
  }

  public update(): void {
    const active = this.configManager.getActiveServer();

    if (!active) {
      this.item.text = '$(cloud-upload) Deploy: No Server';
      this.item.backgroundColor = undefined;

      const tooltip = new vscode.MarkdownString();
      tooltip.appendMarkdown('**JetDeploy — No Server Configured**\n\n');
      tooltip.appendMarkdown('Click to open or create `.vscode/deploy.json`.');
      this.item.tooltip = tooltip;
      return;
    }

    const autoEnabled = this.configManager.isUploadOnSaveEnabled(active);
    const autoLabel = autoEnabled ? 'ON' : 'OFF';
    this.item.text = `$(cloud-upload) Deploy: ${active.name} [Auto: ${autoLabel}]`;

    this.item.backgroundColor = isProductionProfile(active)
      ? new vscode.ThemeColor('statusBarItem.warningBackground')
      : undefined;

    const tooltip = new vscode.MarkdownString();
    tooltip.appendMarkdown(`**JetDeploy: ${active.name}**\n\n`);
    tooltip.appendMarkdown(`- **Protocol:** \`${active.protocol}\`\n`);
    tooltip.appendMarkdown(`- **Endpoint:** \`${active.host}:${active.port}\`\n`);
    tooltip.appendMarkdown(`- **Username:** \`${active.username}\`\n`);
    tooltip.appendMarkdown(`- **Auth:** \`${active.authType}\`\n`);
    tooltip.appendMarkdown(`- **Environment:** \`${active.environment ?? 'unspecified'}\`\n`);
    tooltip.appendMarkdown(`- **Upload on Save:** **${autoLabel}**\n`);
    if (isProductionProfile(active)) {
      tooltip.appendMarkdown('- **Safety:** Production confirmation enabled\n');
    }
    tooltip.appendMarkdown('\n*Click to open Deployment quick menu*');
    this.item.tooltip = tooltip;
  }

  public async showQuickMenu(): Promise<void> {
    const active = this.configManager.getActiveServer();
    const autoLabel = active
      ? this.configManager.isUploadOnSaveEnabled(active)
        ? 'ON'
        : 'OFF'
      : 'OFF';

    const items: StatusBarMenuItem[] = [
      {
        label: '$(server) Switch Active Server',
        description: active ? `Current: ${active.name}` : 'None selected',
        commandId: 'deploy.selectServer',
      },
      {
        label: '$(sync) Toggle Upload on Save',
        description: active ? `Currently ${autoLabel} for ${active.name}` : 'No active server',
        commandId: 'deploy.toggleUploadOnSave',
      },
      {
        label: '$(remote-explorer) Browse Remote Host',
        description: 'Open the Remote Deployment explorer view',
        commandId: 'deploy.browseRemote',
      },
      {
        label: '$(key) Set/Clear Credentials',
        description: 'Manage passwords and key passphrases in VS Code SecretStorage',
        commandId: 'deploy.setCredentials',
      },
      {
        label: '$(gear) Open .vscode/deploy.json',
        description: 'Edit or create workspace deployment configuration',
        commandId: 'deploy.openConfig',
      },
    ];

    const picked = await vscode.window.showQuickPick(items, {
      title: active ? `JetDeploy — ${active.name}` : 'JetDeploy',
      placeHolder: 'Choose a deployment action',
    });

    if (picked) {
      await vscode.commands.executeCommand(picked.commandId);
    }
  }

  public dispose(): void {
    for (const disposable of this.disposables) {
      disposable.dispose();
    }
    this.disposables.length = 0;
  }
}
