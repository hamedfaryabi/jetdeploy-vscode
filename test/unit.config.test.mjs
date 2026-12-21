import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { createRequire } from 'node:module';
import { createMockVscode, installMockVscode } from './helpers/mockVscode.mjs';

const require = createRequire(import.meta.url);
const configManagerMod = require('../out/config/configManager.js');
const secretsManagerMod = require('../out/config/secretsManager.js');
const loggerMod = require('../out/services/logger.js');
const schemaJson = require('../src/config/deploy.schema.json');

const {
  expandHomePath,
  normalizeRemotePath,
  isExcluded,
  resolveLocalToRemote,
  resolveRemoteToLocal,
  isProductionProfile,
  parseAndValidateConfig,
  createStarterConfigJson,
  ConfigManager,
} = configManagerMod;

const { buildSecretKey, SecretsManager } = secretsManagerMod;
const { formatTimestamp, sanitizeLogMessage, DeploymentLogger } = loggerMod;

function makeProfile(overrides = {}) {
  return {
    name: 'staging',
    protocol: 'sftp',
    host: 'staging.example.com',
    port: 22,
    username: 'deploy',
    authType: 'agent',
    mappings: [{ localPath: '.', remotePath: '/var/www/app' }],
    exclude: ['.git/**', 'node_modules/**', '.vscode/deploy.json', '**/.env*'],
    uploadOnSave: false,
    confirmOnProduction: true,
    atomicUpload: true,
    ...overrides,
  };
}

describe('Config parsing, schema, defaults, and security', () => {
  it('applies protocol port defaults, authType default, ~ expansion, and boolean defaults', () => {
    const raw = JSON.stringify({
      defaultServer: 'sftp-srv',
      servers: [
        {
          name: 'sftp-srv',
          protocol: 'sftp',
          host: '10.0.0.1',
          username: 'ubuntu',
          privateKeyPath: '~/.ssh/id_ed25519',
          mappings: [{ localPath: '.', remotePath: '/srv/app/' }],
        },
        {
          name: 'ftp-srv',
          protocol: 'ftp',
          host: '10.0.0.2',
          username: 'ftpuser',
          mappings: [{ localPath: 'dist', remotePath: 'public_html/' }],
        },
        {
          name: 'ftps-srv',
          protocol: 'ftps',
          host: '10.0.0.3',
          username: 'ftpsuser',
          authType: 'password',
          mappings: [{ localPath: '.', remotePath: '/' }],
          exclude: [],
        },
      ],
    });

    const result = parseAndValidateConfig(raw, '/home/tester');
    assert.equal(result.errors.length, 0);
    assert.equal(result.warnings.length, 0);
    assert.equal(result.plaintextSecretServers.length, 0);
    assert.equal(result.config.defaultServer, 'sftp-srv');
    assert.equal(result.config.servers.length, 3);

    const [sftpSrv, ftpSrv, ftpsSrv] = result.config.servers;
    assert.equal(sftpSrv.port, 22);
    assert.equal(sftpSrv.authType, 'agent');
    assert.equal(sftpSrv.privateKeyPath, path.join('/home/tester', '.ssh/id_ed25519'));
    assert.equal(sftpSrv.uploadOnSave, false);
    assert.equal(sftpSrv.confirmOnProduction, true);
    assert.equal(sftpSrv.atomicUpload, true);
    assert.equal(sftpSrv.mappings[0].remotePath, '/srv/app');
    assert.ok(sftpSrv.exclude.includes('.vscode/deploy.json'));

    assert.equal(ftpSrv.port, 21);
    assert.equal(ftpSrv.mappings[0].remotePath, '/public_html');

    assert.equal(ftpsSrv.port, 21);
    assert.equal(ftpsSrv.authType, 'password');
    // Even when exclude: [] is explicitly configured, .vscode/deploy.json is forced in
    assert.ok(ftpsSrv.exclude.includes('.vscode/deploy.json'));
  });

  it('expands leading ~ and ~/ and ~\\ properly', () => {
    assert.equal(expandHomePath('~', '/home/alice'), '/home/alice');
    assert.equal(expandHomePath('~/.ssh/id_rsa', '/home/alice'), path.join('/home/alice', '.ssh/id_rsa'));
    assert.equal(expandHomePath('~\\.ssh\\id_rsa', '/home/alice'), path.join('/home/alice', '.ssh\\id_rsa'));
    assert.equal(expandHomePath('/etc/ssh/key', '/home/alice'), '/etc/ssh/key');
  });

  it('rejects and warns on plaintext password/passphrase in deploy.json and never retains them', () => {
    const raw = JSON.stringify({
      password: 'root-leak-password',
      servers: [
        {
          name: 'leaky',
          protocol: 'sftp',
          host: 'example.com',
          username: 'deploy',
          authType: 'password',
          password: 'super-secret-password',
          passphrase: 'super-secret-passphrase',
          mappings: [{ localPath: '.', remotePath: '/var/www' }],
        },
      ],
    });

    const result = parseAndValidateConfig(raw);
    assert.equal(result.errors.length, 0);
    assert.deepEqual(result.plaintextSecretServers, ['<root>', 'leaky']);
    assert.ok(result.warnings.some((w) => w.includes('Security warning') && w.includes('leaky')));
    assert.ok(result.warnings.some((w) => w.includes('Set/Clear Credentials')));

    const profile = result.config.servers[0];
    assert.equal('password' in profile, false);
    assert.equal('passphrase' in profile, false);
    assert.equal(JSON.stringify(profile).includes('super-secret'), false);
  });

  it('rejects duplicate server names, invalid ports/protocols/authTypes, and empty mappings', () => {
    const raw = JSON.stringify({
      defaultServer: 'missing',
      servers: [
        { name: 'dup', protocol: 'sftp', host: 'a', username: 'u', mappings: [{ localPath: '.', remotePath: '/a' }] },
        { name: 'dup', protocol: 'sftp', host: 'b', username: 'u', mappings: [{ localPath: '.', remotePath: '/b' }] },
        { name: 'bad-proto', protocol: 'scp', host: 'a', username: 'u', mappings: [{ localPath: '.', remotePath: '/a' }] },
        { name: 'bad-port', protocol: 'sftp', host: 'a', port: 99999, username: 'u', mappings: [{ localPath: '.', remotePath: '/a' }] },
        { name: 'bad-auth', protocol: 'sftp', host: 'a', username: 'u', authType: 'magic', mappings: [{ localPath: '.', remotePath: '/a' }] },
        { name: 'no-map', protocol: 'sftp', host: 'a', username: 'u', mappings: [] },
      ],
    });

    const result = parseAndValidateConfig(raw);
    assert.equal(result.config.servers.length, 1);
    assert.equal(result.config.servers[0].name, 'dup');
    assert.equal(result.errors.length, 5);
    assert.ok(result.warnings.some((w) => w.includes('defaultServer')));
  });

  it('starter config JSON parses cleanly with zero errors, warnings, or secrets', () => {
    const starterText = createStarterConfigJson();
    assert.equal(starterText.includes('"password"'), false);
    assert.equal(starterText.includes('"passphrase"'), false);
    const result = parseAndValidateConfig(starterText, '/home/dev');
    assert.equal(result.errors.length, 0);
    assert.equal(result.warnings.length, 0);
    assert.equal(result.plaintextSecretServers.length, 0);
    assert.ok(result.config.servers.length >= 2);
  });

  it('deploy.schema.json is strict (additionalProperties: false) and forbids plaintext secrets', () => {
    assert.equal(schemaJson.additionalProperties, false);
    assert.equal(schemaJson.properties.servers.items.additionalProperties, false);
    assert.equal(schemaJson.properties.servers.items.properties.mappings.items.additionalProperties, false);
    const serverProps = Object.keys(schemaJson.properties.servers.items.properties);
    assert.equal(serverProps.includes('password'), false);
    assert.equal(serverProps.includes('passphrase'), false);
    for (const requiredField of [
      'name',
      'protocol',
      'host',
      'port',
      'username',
      'authType',
      'privateKeyPath',
      'environment',
      'mappings',
      'exclude',
      'uploadOnSave',
      'confirmOnProduction',
      'atomicUpload',
    ]) {
      assert.ok(serverProps.includes(requiredField), `Schema missing property: ${requiredField}`);
    }
  });
});

describe('Exclusion matching (minimatch) and forced .vscode/deploy.json exclusion', () => {
  it('always excludes .vscode/deploy.json even when exclude list is empty', () => {
    assert.equal(isExcluded('.vscode/deploy.json', []), true);
    assert.equal(isExcluded('./.vscode/deploy.json', []), true);
    assert.equal(isExcluded('.vscode\\deploy.json', []), true);
    assert.equal(isExcluded('sub/.vscode/deploy.json', []), true);
  });

  it('matches default globs including dotfiles, .env*, .git/**, and node_modules/**', () => {
    const patterns = ['.git/**', 'node_modules/**', '.vscode/deploy.json', '**/.env*', '*.log'];
    assert.equal(isExcluded('.git/config', patterns), true);
    assert.equal(isExcluded('.git', patterns), true);
    assert.equal(isExcluded('node_modules/pkg/index.js', patterns), true);
    assert.equal(isExcluded('node_modules', patterns), true);
    assert.equal(isExcluded('.env', patterns), true);
    assert.equal(isExcluded('.env.production', patterns), true);
    assert.equal(isExcluded('apps/api/.env.local', patterns), true);
    assert.equal(isExcluded('debug.log', patterns), true);

    assert.equal(isExcluded('src/index.ts', patterns), false);
    assert.equal(isExcluded('.vscode/settings.json', patterns), false);
    assert.equal(isExcluded('env-config.ts', patterns), false);
  });
});

describe('Local <-> Remote mapping and path traversal protection', () => {
  const ws = '/workspace/project';

  it('uses longest-prefix matching for both localToRemote and remoteToLocal', () => {
    const profile = makeProfile({
      mappings: [
        { localPath: '.', remotePath: '/var/www' },
        { localPath: 'src', remotePath: '/var/www/app-src' },
        { localPath: 'src/public', remotePath: '/cdn/assets' },
        { localPath: 'src-extra', remotePath: '/var/www/extra' },
      ],
    });

    const r1 = resolveLocalToRemote(ws, path.join(ws, 'README.md'), profile);
    assert.equal(r1?.remotePath, '/var/www/README.md');
    assert.equal(r1?.localRelativePath, 'README.md');

    const r2 = resolveLocalToRemote(ws, path.join(ws, 'src/index.ts'), profile);
    assert.equal(r2?.remotePath, '/var/www/app-src/index.ts');

    const r3 = resolveLocalToRemote(ws, path.join(ws, 'src/public/logo.png'), profile);
    assert.equal(r3?.remotePath, '/cdn/assets/logo.png');

    // Boundary check: src-extra must NOT match 'src'
    const r4 = resolveLocalToRemote(ws, path.join(ws, 'src-extra/file.ts'), profile);
    assert.equal(r4?.remotePath, '/var/www/extra/file.ts');

    // Reverse longest-prefix
    const l1 = resolveRemoteToLocal(ws, '/cdn/assets/logo.png', profile);
    assert.equal(l1?.localAbsolutePath, path.resolve(ws, 'src/public/logo.png'));
    assert.equal(l1?.localRelativePath, 'src/public/logo.png');

    const l2 = resolveRemoteToLocal(ws, '/var/www/app-src/index.ts', profile);
    assert.equal(l2?.localAbsolutePath, path.resolve(ws, 'src/index.ts'));

    // Boundary check on remote root: /var/www2 must NOT match /var/www
    assert.equal(resolveRemoteToLocal(ws, '/var/www2/hack.js', profile), null);
  });

  it('blocks path traversal attempts in localToRemote, remoteToLocal, and malicious mappings', () => {
    const profile = makeProfile({
      mappings: [
        { localPath: '../escape', remotePath: '/evil' },
        { localPath: 'src', remotePath: '/var/www/src' },
      ],
    });

    // Local path escaping workspace
    assert.equal(resolveLocalToRemote(ws, '/etc/passwd', profile), null);
    assert.equal(resolveLocalToRemote(ws, path.join(ws, '../other/file.txt'), profile), null);
    assert.equal(resolveLocalToRemote(ws, '/workspace/project-evil/src/a.ts', profile), null);
    assert.equal(resolveLocalToRemote(ws, path.join(ws, 'src/a.ts\0.png'), profile), null);

    // Remote path traversal segments
    assert.equal(resolveRemoteToLocal(ws, '/var/www/src/../../etc/passwd', profile), null);
    assert.equal(resolveRemoteToLocal(ws, '/var/www/src/..\\..\\etc\\passwd', profile), null);
    assert.equal(resolveRemoteToLocal(ws, '/var/www/src/sub/..', profile), null);
    assert.equal(resolveRemoteToLocal(ws, '/var/www/src/a\0b', profile), null);

    // Malicious mapping escaping workspace must be ignored
    assert.equal(resolveRemoteToLocal(ws, '/evil/pwned.txt', profile), null);
  });

  it('handles legitimate filenames starting with double dots (e.g. ..foo.txt) inside workspace', () => {
    const profile = makeProfile({
      mappings: [{ localPath: '.', remotePath: '/var/www/app' }],
    });
    const mapped = resolveLocalToRemote(ws, path.join(ws, '..foo.txt'), profile);
    assert.ok(mapped, 'Legitimate file "..foo.txt" inside workspace should not be falsely rejected');
    assert.equal(mapped.remotePath, '/var/www/app/..foo.txt');

    const reverse = resolveRemoteToLocal(ws, '/var/www/app/..foo.txt', profile);
    assert.ok(reverse, 'Legitimate remote file "..foo.txt" should map back locally');
    assert.equal(reverse.localAbsolutePath, path.resolve(ws, '..foo.txt'));
  });

  it('identifies production profiles accurately', () => {
    assert.equal(isProductionProfile(makeProfile({ environment: 'production', confirmOnProduction: true })), true);
    assert.equal(isProductionProfile(makeProfile({ environment: 'PRODUCTION', confirmOnProduction: true })), true);
    assert.equal(isProductionProfile(makeProfile({ environment: 'production', confirmOnProduction: false })), false);
    assert.equal(isProductionProfile(makeProfile({ environment: 'staging', confirmOnProduction: true })), false);
    assert.equal(isProductionProfile(makeProfile({ environment: undefined, confirmOnProduction: true })), false);
  });

  it('normalizes remote POSIX paths cleanly', () => {
    assert.equal(normalizeRemotePath('/var/www/app/'), '/var/www/app');
    assert.equal(normalizeRemotePath('var\\www\\app\\'), '/var/www/app');
    assert.equal(normalizeRemotePath('/'), '/');
  });
});

describe('SecretsManager, DeploymentLogger, and ConfigManager runtime behavior', () => {
  it('SecretsManager stores and clears secrets exclusively via SecretStorage', async () => {
    const mock = createMockVscode({ workspaceRoot: '/ws/demo' });
    const restore = installMockVscode(mock.vscode);
    try {
      const ctx = mock.createMockContext();
      const logger = new DeploymentLogger('Deployment');
      const sm = new SecretsManager(ctx.secrets, logger, () => 'file:///ws/demo');

      const key = buildSecretKey('file:///ws/demo', 'prod', 'password');
      assert.ok(key.startsWith('jetdeploy:'));

      assert.equal(await sm.getSecret('prod', 'password'), undefined);
      await sm.setSecret('prod', 'password', 'my-secret-pw');
      assert.equal(await sm.getSecret('prod', 'password'), 'my-secret-pw');
      assert.equal(await sm.hasSecret('prod', 'password'), true);

      // Ensure raw password was never logged
      const channel = mock.outputChannels[0];
      assert.equal(channel.name, 'Deployment');
      assert.equal(channel.lines.some((l) => l.includes('my-secret-pw')), false);

      // getOrPrompt uses stored value without prompting
      const prodProfile = makeProfile({ name: 'prod', authType: 'password' });
      const retrieved = await sm.getOrPrompt(prodProfile, 'password');
      assert.equal(retrieved, 'my-secret-pw');
      assert.equal(mock.inputBoxCalls.length, 0);

      // Clear and verify prompt is masked (password: true)
      await sm.clearAllForServer('prod');
      assert.equal(await sm.getSecret('prod', 'password'), undefined);

      mock.handlers.showInputBox = async () => 'typed-pass';
      mock.handlers.showQuickPick = async (items) => items[0]; // Save in SecretStorage
      const prompted = await sm.getOrPrompt(prodProfile, 'password');
      assert.equal(prompted, 'typed-pass');
      assert.equal(mock.inputBoxCalls[0].password, true);
      assert.equal(await sm.getSecret('prod', 'password'), 'typed-pass');
      logger.dispose();
    } finally {
      restore();
    }
  });

  it('DeploymentLogger formats timestamps and redacts secret patterns defensively', () => {
    const ts = formatTimestamp(new Date(2026, 0, 2, 3, 4, 5, 67));
    assert.equal(ts, '2026-01-02 03:04:05.067');
    assert.equal(
      sanitizeLogMessage('auth failed password=topsecret passphrase="my phrase"'),
      'auth failed password=[REDACTED] passphrase="[REDACTED]"'
    );
  });

  it('ConfigManager loads deploy.json, alerts on plaintext secrets, and toggles uploadOnSave', async () => {
    const tempWs = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'jetdeploy-cfg-test-'));
    const mock = createMockVscode({ workspaceRoot: tempWs });
    const restore = installMockVscode(mock.vscode);
    try {
      await fs.promises.mkdir(path.join(tempWs, '.vscode'), { recursive: true });
      await fs.promises.writeFile(
        path.join(tempWs, '.vscode', 'deploy.json'),
        JSON.stringify({
          defaultServer: 'staging',
          servers: [
            {
              name: 'staging',
              protocol: 'sftp',
              host: 'staging.local',
              username: 'deploy',
              password: 'bad-plaintext-password',
              mappings: [{ localPath: '.', remotePath: '/srv/staging' }],
              uploadOnSave: false,
            },
          ],
        }),
        'utf8'
      );

      const ctx = mock.createMockContext();
      const logger = new DeploymentLogger('Deployment');
      const cm = new ConfigManager(ctx, logger);
      await cm.initialize();

      // Should have triggered security warning toast
      assert.ok(mock.warnings.some((w) => w.message.includes('Plaintext password/passphrase')));

      const active = cm.getActiveServer();
      assert.equal(active?.name, 'staging');
      assert.equal('password' in active, false);
      assert.equal(cm.isUploadOnSaveEnabled(active), false);

      const toggled = await cm.toggleUploadOnSave('staging');
      assert.equal(toggled, true);
      assert.equal(cm.isUploadOnSaveEnabled(active), true);

      cm.dispose();
      logger.dispose();
    } finally {
      restore();
      await fs.promises.rm(tempWs, { recursive: true, force: true });
    }
  });
});
