import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { createRequire } from 'node:module';
import { createMockVscode, installMockVscode } from './helpers/mockVscode.mjs';
import { startSftpTestServer } from './helpers/sftpTestServer.mjs';

const require = createRequire(import.meta.url);
const projectRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const distExtensionPath = path.join(projectRoot, 'dist', 'extension.js');
const packageJson = require('../package.json');

const REQUIRED_CORE_COMMANDS = [
  'deploy.upload',
  'deploy.uploadTo',
  'deploy.download',
  'deploy.compareWithRemote',
  'deploy.syncToRemote',
  'deploy.deleteRemote',
  'deploy.browseRemote',
  'deploy.selectServer',
  'deploy.toggleUploadOnSave',
  'deploy.setCredentials',
  'deploy.openConfig',
];

const REQUIRED_REMOTE_COMMANDS = [
  'deploy.remote.refresh',
  'deploy.remote.open',
  'deploy.remote.download',
  'deploy.remote.compare',
  'deploy.remote.delete',
];

describe('Bundled dist/extension.js & .vsix verification', () => {
  let server;
  let tempWs;

  before(async () => {
    server = await startSftpTestServer();
    tempWs = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'jetdeploy-bundle-ws-'));
    await fs.promises.mkdir(path.join(tempWs, '.vscode'), { recursive: true });
    await fs.promises.mkdir(path.join(tempWs, 'src'), { recursive: true });
    await fs.promises.writeFile(path.join(tempWs, 'src', 'app.ts'), 'export const x = 1;\n', 'utf8');
    await fs.promises.writeFile(
      path.join(tempWs, '.vscode', 'deploy.json'),
      JSON.stringify(
        {
          defaultServer: 'staging',
          servers: [
            {
              name: 'staging',
              protocol: 'sftp',
              host: server.host,
              port: server.port,
              username: server.username,
              authType: 'password',
              environment: 'staging',
              mappings: [{ localPath: '.', remotePath: '/remote-app' }],
              exclude: ['.git/**', 'node_modules/**', '**/.env*'],
              uploadOnSave: true,
              confirmOnProduction: false,
              atomicUpload: true,
            },
            {
              name: 'production',
              protocol: 'sftp',
              host: server.host,
              port: server.port,
              username: server.username,
              authType: 'password',
              environment: 'production',
              mappings: [{ localPath: '.', remotePath: '/remote-prod' }],
              exclude: ['.git/**', 'node_modules/**'],
              uploadOnSave: true,
              confirmOnProduction: true,
              atomicUpload: true,
            },
          ],
        },
        null,
        2
      ),
      'utf8'
    );
  });

  after(async () => {
    await server?.close();
    if (tempWs) {
      await fs.promises.rm(tempWs, { recursive: true, force: true });
    }
  });

  it('activates bundled dist/extension.js cleanly, registers all providers/commands, and executes real SFTP flows', async () => {
    assert.ok(fs.existsSync(distExtensionPath), 'dist/extension.js must exist');

    const mock = createMockVscode({ workspaceRoot: tempWs });
    const restore = installMockVscode(mock.vscode);

    // Ensure fresh load of dist/extension.js
    delete require.cache[require.resolve(distExtensionPath)];

    try {
      const ext = require(distExtensionPath);
      assert.equal(typeof ext.activate, 'function');
      assert.equal(typeof ext.deactivate, 'function');

      const ctx = mock.createMockContext();
      // Pre-store passwords in SecretStorage (as setCredentials would)
      const wsScope = encodeURIComponent(mock.vscode.workspace.workspaceFolders[0].uri.toString());
      await ctx.secrets.store(`jetdeploy:${wsScope}:staging:password`, server.password);
      await ctx.secrets.store(`jetdeploy:${wsScope}:production:password`, server.password);

      await ext.activate(ctx);

      // 1. All 11 core commands + 5 remote commands registered
      for (const cmd of [...REQUIRED_CORE_COMMANDS, ...REQUIRED_REMOTE_COMMANDS]) {
        assert.ok(mock.commands.has(cmd), `Bundled extension did not register command: ${cmd}`);
      }

      // 2. OutputChannel named "Deployment"
      assert.ok(
        mock.outputChannels.some((ch) => ch.name === 'Deployment'),
        'OutputChannel named "Deployment" must be created'
      );

      // 3. TreeDataProvider & TextDocumentContentProvider registered
      assert.ok(mock.treeProviders.has('jetdeploy.remoteExplorer'));
      assert.ok(mock.contentProviders.has('jetdeploy-remote'));

      // 4. Status bar exact format
      assert.equal(mock.statusBarItems.length, 1);
      assert.equal(
        mock.statusBarItems[0].text,
        '$(cloud-upload) Deploy: staging [Auto: ON]'
      );
      assert.equal(mock.statusBarItems[0].visible, true);

      // 5. Toggle upload on save updates status bar to OFF, then back to ON
      await mock.commands.get('deploy.toggleUploadOnSave')();
      assert.equal(
        mock.statusBarItems[0].text,
        '$(cloud-upload) Deploy: staging [Auto: OFF]'
      );
      await mock.commands.get('deploy.toggleUploadOnSave')();
      assert.equal(
        mock.statusBarItems[0].text,
        '$(cloud-upload) Deploy: staging [Auto: ON]'
      );

      // 6. Upload on save via real bundled SFTP adapter!
      const appUri = mock.vscode.Uri.file(path.join(tempWs, 'src', 'app.ts'));
      mock.fireDidSave({ uri: appUri });
      // Wait for async save handler + SFTP upload
      const expectedRemoteFile = path.join(server.rootDir, 'remote-app', 'src', 'app.ts');
      for (let i = 0; i < 60 && !fs.existsSync(expectedRemoteFile); i += 1) {
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.equal(fs.existsSync(expectedRemoteFile), true, 'Upload on Save must upload file via bundled SFTP');
      assert.equal(await fs.promises.readFile(expectedRemoteFile, 'utf8'), 'export const x = 1;\n');

      // 7. Upload on save ignores non-file:// URIs and ALWAYS excludes .vscode/deploy.json
      const nonFileUri = mock.vscode.Uri.from({ scheme: 'untitled', path: '/Untitled-1' });
      mock.fireDidSave({ uri: nonFileUri });

      const deployJsonUri = mock.vscode.Uri.file(path.join(tempWs, '.vscode', 'deploy.json'));
      mock.fireDidSave({ uri: deployJsonUri });
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(
        fs.existsSync(path.join(server.rootDir, 'remote-app', '.vscode', 'deploy.json')),
        false,
        '.vscode/deploy.json must NEVER be uploaded'
      );

      // 8. Compare with Remote invokes vscode.diff with exact scheme and title
      mock.executedCommands.length = 0;
      await mock.commands.get('deploy.compareWithRemote')(appUri);
      const diffCall = mock.executedCommands.find((c) => c.id === 'vscode.diff');
      assert.ok(diffCall, 'deploy.compareWithRemote must call vscode.diff');
      const [localDiffUri, remoteDiffUri, diffTitle] = diffCall.args;
      assert.equal(localDiffUri.fsPath, appUri.fsPath);
      assert.equal(remoteDiffUri.scheme, 'jetdeploy-remote');
      assert.equal(remoteDiffUri.authority, 'staging');
      assert.equal(remoteDiffUri.path, '/remote-app/src/app.ts');
      assert.equal(diffTitle, 'app.ts (Local ↔ staging)');

      // Verify content provider actually fetches the remote file in-memory
      const contentProvider = mock.contentProviders.get('jetdeploy-remote');
      const remoteText = await contentProvider.provideTextDocumentContent(remoteDiffUri, {
        isCancellationRequested: false,
      });
      assert.equal(remoteText, 'export const x = 1;\n');

      // 9. Remote Explorer TreeDataProvider lazy expansion
      const treeProvider = mock.treeProviders.get('jetdeploy.remoteExplorer');
      const roots = await treeProvider.getChildren(undefined);
      assert.equal(roots.length, 1);
      assert.equal(roots[0].contextValue, 'mappingRoot');
      const level1 = await treeProvider.getChildren(roots[0]);
      assert.equal(level1.length, 1);
      assert.equal(level1[0].label, 'src');
      assert.equal(level1[0].contextValue, 'remoteFolder');
      const level2 = await treeProvider.getChildren(level1[0]);
      assert.equal(level2.length, 1);
      assert.equal(level2[0].label, 'app.ts');
      assert.equal(level2[0].contextValue, 'remoteFile');

      // 10. Delete ALWAYS requires modal confirmation (cancel must NOT delete)
      mock.warnings.length = 0;
      mock.handlers.showWarningMessage = async () => undefined; // user cancels
      await mock.commands.get('deploy.deleteRemote')(appUri);
      assert.ok(mock.warnings.length > 0, 'Delete must show warning confirmation');
      assert.equal(mock.warnings[0].rest[0]?.modal, true, 'Delete confirmation must be modal');
      assert.equal(fs.existsSync(expectedRemoteFile), true, 'Cancelled delete must NOT delete file');

      // Confirm delete -> file removed
      mock.handlers.showWarningMessage = async (_msg, _opts, confirmBtn) => confirmBtn;
      await mock.commands.get('deploy.deleteRemote')(appUri);
      assert.equal(fs.existsSync(expectedRemoteFile), false, 'Confirmed delete must delete remote file');

      // 11. Production safety on Upload on Save (must prompt & skip when not confirmed)
      mock.handlers.showQuickPick = async (items) => items.find((i) => i.server?.name === 'production');
      await mock.commands.get('deploy.selectServer')();
      assert.equal(
        mock.statusBarItems[0].text,
        '$(cloud-upload) Deploy: production [Auto: ON]'
      );

      mock.warnings.length = 0;
      mock.handlers.showWarningMessage = async () => 'Skip';
      mock.fireDidSave({ uri: appUri });
      await new Promise((r) => setTimeout(r, 150));
      assert.ok(
        mock.warnings.some((w) => w.message.includes('production')),
        'Production save must prompt warning'
      );
      assert.equal(
        fs.existsSync(path.join(server.rootDir, 'remote-prod', 'src', 'app.ts')),
        false,
        'Skipped production auto-upload must NOT upload'
      );

      // 12. Clean deactivate + subscriptions disposal
      await ext.deactivate();
      for (const sub of ctx.subscriptions) {
        sub.dispose();
      }
      assert.equal(mock.statusBarItems[0].disposed, true);
      assert.equal(mock.outputChannels[0].disposed, true);
    } finally {
      restore();
    }
  });

  it('verifies packaged .vsix contents and package.json manifest compliance', () => {
    const vsixPath = path.join(projectRoot, `${packageJson.name}-${packageJson.version}.vsix`);
    assert.ok(fs.existsSync(vsixPath), `Expected VSIX at ${vsixPath}`);

    const listing = execFileSync('unzip', ['-Z1', vsixPath], { encoding: 'utf8' })
      .trim()
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean);

    assert.ok(listing.includes('extension/dist/extension.js'), 'VSIX missing dist/extension.js');
    assert.ok(listing.includes('extension/package.json'), 'VSIX missing package.json');
    assert.ok(
      listing.includes('extension/src/config/deploy.schema.json'),
      'VSIX missing src/config/deploy.schema.json'
    );
    assert.ok(
      listing.includes('extension/resources/deploy-icon.svg'),
      'VSIX missing resources/deploy-icon.svg'
    );

    // Ensure zero node_modules, test files, or .ts source bloat inside VSIX
    const forbidden = listing.filter(
      (f) =>
        f.startsWith('extension/node_modules/') ||
        f.startsWith('extension/test/') ||
        f.endsWith('.ts') ||
        f.endsWith('.map')
    );
    assert.deepEqual(forbidden, [], `Unexpected bloat inside VSIX: ${forbidden.join(', ')}`);

    // Check package.json contributions
    const declaredCmds = new Set(packageJson.contributes.commands.map((c) => c.command));
    for (const cmd of [...REQUIRED_CORE_COMMANDS, ...REQUIRED_REMOTE_COMMANDS]) {
      assert.ok(declaredCmds.has(cmd), `package.json missing command: ${cmd}`);
    }
    assert.equal(packageJson.contributes.jsonValidation[0].fileMatch, '.vscode/deploy.json');
    assert.equal(packageJson.contributes.jsonValidation[0].url, './src/config/deploy.schema.json');
    assert.ok(packageJson.contributes.menus['explorer/context'].some((m) => m.submenu === 'jetdeploy.submenu'));
    assert.ok(packageJson.contributes.menus['editor/context'].some((m) => m.submenu === 'jetdeploy.submenu'));
    assert.ok(packageJson.contributes.menus['editor/title'].some((m) => m.submenu === 'jetdeploy.submenu'));
  });
});
