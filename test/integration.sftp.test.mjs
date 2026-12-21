import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { createRequire } from 'node:module';
import { startSftpTestServer } from './helpers/sftpTestServer.mjs';

const require = createRequire(import.meta.url);
const { SftpAdapter, isPrivateKeyEncrypted } = require('../out/adapters/sftpAdapter.js');
const { SyncService } = require('../out/services/syncService.js');
const { TransferQueue } = require('../out/services/transferQueue.js');
const { isExcluded } = require('../out/config/configManager.js');

async function findTmpFiles(dir) {
  const found = [];
  const entries = await fs.promises.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      found.push(...(await findTmpFiles(full)));
    } else if (entry.name.includes('.tmp-')) {
      found.push(full);
    }
  }
  return found;
}

describe('Real End-to-End SFTP Integration (ssh2.Server)', () => {
  let server;
  let localTempDir;

  before(async () => {
    server = await startSftpTestServer();
    localTempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'jetdeploy-sftp-client-'));
  });

  after(async () => {
    await server?.close();
    if (localTempDir) {
      await fs.promises.rm(localTempDir, { recursive: true, force: true });
    }
  });

  function makeSftpProfile(overrides = {}) {
    return {
      name: 'e2e-sftp',
      protocol: 'sftp',
      host: server.host,
      port: server.port,
      username: server.username,
      authType: 'password',
      mappings: [{ localPath: '.', remotePath: '/app' }],
      exclude: ['.git/**', 'node_modules/**', '.vscode/deploy.json', '**/.env*'],
      uploadOnSave: false,
      confirmOnProduction: false,
      atomicUpload: true,
      ...overrides,
    };
  }

  it('authenticates with password, rejects wrong password, and deduplicates concurrent connect()', async () => {
    const adapter = new SftpAdapter(
      makeSftpProfile({ authType: 'password' }),
      async (_profile, kind) => {
        assert.equal(kind, 'password');
        return server.password;
      }
    );

    // Concurrent connect calls should deduplicate cleanly
    await Promise.all([adapter.connect(), adapter.connect(), adapter.connect()]);
    assert.equal(adapter.isConnected(), true);
    assert.equal(await adapter.exists('/'), 'directory');
    await adapter.close();
    assert.equal(adapter.isConnected(), false);

    // Wrong password fails
    const badAdapter = new SftpAdapter(
      makeSftpProfile({ authType: 'password' }),
      async () => 'wrong-password'
    );
    await assert.rejects(() => badAdapter.connect(), /authentication/i);
    await badAdapter.close();

    // Cancelled credential prompt fails cleanly
    const cancelAdapter = new SftpAdapter(
      makeSftpProfile({ authType: 'password' }),
      async () => undefined
    );
    await assert.rejects(() => cancelAdapter.connect(), /cancelled/i);
  });

  it('authenticates with unencrypted AND passphrase-encrypted privateKey', async () => {
    const plainBuf = await fs.promises.readFile(server.keys.plainKeyPath);
    const encBuf = await fs.promises.readFile(server.keys.encryptedKeyPath);
    assert.equal(isPrivateKeyEncrypted(plainBuf), false);
    assert.equal(isPrivateKeyEncrypted(encBuf), true);

    // Unencrypted key (should NOT call credentialsProvider)
    let promptCount = 0;
    const plainAdapter = new SftpAdapter(
      makeSftpProfile({
        authType: 'privateKey',
        privateKeyPath: server.keys.plainKeyPath,
      }),
      async () => {
        promptCount += 1;
        return undefined;
      }
    );
    await plainAdapter.connect();
    assert.equal(plainAdapter.isConnected(), true);
    assert.equal(promptCount, 0);
    await plainAdapter.close();

    // Encrypted key (MUST request passphrase via credentialsProvider)
    let passphraseRequested = false;
    const encAdapter = new SftpAdapter(
      makeSftpProfile({
        authType: 'privateKey',
        privateKeyPath: server.keys.encryptedKeyPath,
      }),
      async (_profile, kind) => {
        assert.equal(kind, 'passphrase');
        passphraseRequested = true;
        return server.keys.passphrase;
      }
    );
    await encAdapter.connect();
    assert.equal(passphraseRequested, true);
    assert.equal(encAdapter.isConnected(), true);
    await encAdapter.close();
  });

  it('performs full CRUD + atomicUpload (posixRename, fallback rename, non-atomic, orphan cleanup)', async () => {
    const adapter = new SftpAdapter(
      makeSftpProfile({ authType: 'password', atomicUpload: true }),
      async () => server.password
    );
    await adapter.connect();

    try {
      // 1. mkdir + idempotent recursive mkdir + stat + exists
      await adapter.mkdir('/deploy/nested/dir', true);
      await adapter.mkdir('/deploy/nested/dir', true); // idempotent
      assert.equal(await adapter.exists('/deploy/nested/dir'), 'directory');
      assert.equal(await adapter.exists('/deploy/does-not-exist'), false);
      assert.equal(await adapter.stat('/deploy/does-not-exist'), null);

      const dirStat = await adapter.stat('/deploy/nested/dir');
      assert.equal(dirStat?.type, 'directory');
      assert.equal(dirStat?.name, 'dir');

      // 2. put with atomicUpload=true (posixRename path)
      const localFile = path.join(localTempDir, 'hello.txt');
      await fs.promises.writeFile(localFile, 'Version 1 content', 'utf8');
      server.events.length = 0;

      await adapter.put(localFile, '/deploy/nested/dir/hello.txt', { atomic: true, ensureDir: true });

      const renames = server.events.filter((e) => e.op === 'POSIX_RENAME' || e.op === 'RENAME');
      assert.equal(renames.length, 1, 'atomicUpload must upload to temp file and rename to target');
      assert.ok(renames[0].from.includes('.hello.txt.tmp-'));
      assert.equal(renames[0].to, '/deploy/nested/dir/hello.txt');
      assert.deepEqual(await findTmpFiles(server.rootDir), [], 'Zero orphan .tmp- files allowed');

      // Verify getBuffer & get (auto-creating missing local parent dir)
      const buf = await adapter.getBuffer('/deploy/nested/dir/hello.txt');
      assert.equal(buf.toString('utf8'), 'Version 1 content');

      const downloadedPath = path.join(localTempDir, 'dl/sub/hello.txt');
      await adapter.get('/deploy/nested/dir/hello.txt', downloadedPath);
      assert.equal(await fs.promises.readFile(downloadedPath, 'utf8'), 'Version 1 content');

      // 3. Atomic overwrite when posix-rename is unsupported AND standard RENAME rejects overwrite
      server.config.supportPosixRename = false;
      server.config.rejectOverwriteOnRename = true;
      await fs.promises.writeFile(localFile, 'Version 2 overwritten atomically!', 'utf8');
      server.events.length = 0;

      await adapter.put(localFile, '/deploy/nested/dir/hello.txt', { atomic: true });
      const bufV2 = await adapter.getBuffer('/deploy/nested/dir/hello.txt');
      assert.equal(bufV2.toString('utf8'), 'Version 2 overwritten atomically!');
      assert.deepEqual(await findTmpFiles(server.rootDir), [], 'Zero orphan .tmp- files after fallback overwrite');

      // 4. Orphan .tmp- cleanup when rename fails
      server.config.supportPosixRename = false;
      server.config.rejectOverwriteOnRename = false;
      server.config.failNextRename = true;
      await assert.rejects(
        () => adapter.putBuffer(Buffer.from('should-cleanup'), '/deploy/nested/dir/brand-new.txt', { atomic: true }),
        /rename/i
      );
      assert.deepEqual(await findTmpFiles(server.rootDir), [], 'Failed atomic upload MUST clean up temp file');
      assert.equal(await adapter.exists('/deploy/nested/dir/brand-new.txt'), false);

      // Restore posixRename
      server.config.supportPosixRename = true;

      // 5. put with atomicUpload=false (direct write, no .tmp- file)
      server.events.length = 0;
      const binData = Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe, 0x42]);
      await adapter.putBuffer(binData, '/deploy/nested/dir/data.bin', { atomic: false });
      assert.equal(
        server.events.some((e) => e.op === 'POSIX_RENAME' || e.op === 'RENAME'),
        false,
        'atomic=false must write directly without temp rename'
      );
      const binBack = await adapter.getBuffer('/deploy/nested/dir/data.bin');
      assert.deepEqual(binBack, binData);

      // 6. list (dirs-first then alphabetical) + stat on file
      await adapter.mkdir('/deploy/nested/dir/z-folder', true);
      await adapter.mkdir('/deploy/nested/dir/a-folder', true);
      const entries = await adapter.list('/deploy/nested/dir');
      assert.deepEqual(
        entries.map((e) => [e.name, e.type]),
        [
          ['a-folder', 'directory'],
          ['z-folder', 'directory'],
          ['data.bin', 'file'],
          ['hello.txt', 'file'],
        ]
      );
      const fileStat = await adapter.stat('/deploy/nested/dir/data.bin');
      assert.equal(fileStat?.type, 'file');
      assert.equal(fileStat?.size, binData.length);

      // 7. rename, delete, rmdir (recursive)
      await adapter.rename('/deploy/nested/dir/hello.txt', '/deploy/nested/dir/renamed.txt');
      assert.equal(await adapter.exists('/deploy/nested/dir/hello.txt'), false);
      assert.equal(await adapter.exists('/deploy/nested/dir/renamed.txt'), 'file');

      await adapter.delete('/deploy/nested/dir/renamed.txt');
      assert.equal(await adapter.exists('/deploy/nested/dir/renamed.txt'), false);

      await adapter.rmdir('/deploy', true);
      assert.equal(await adapter.exists('/deploy'), false);
    } finally {
      server.config.supportPosixRename = true;
      server.config.rejectOverwriteOnRename = false;
      server.config.failNextRename = false;
      await adapter.close();
    }
  });

  it('executes full SyncService dry-run + sync end-to-end against real SFTP server', async () => {
    const syncWs = path.join(localTempDir, 'sync-ws');
    await fs.promises.mkdir(path.join(syncWs, 'src'), { recursive: true });
    await fs.promises.mkdir(path.join(syncWs, '.vscode'), { recursive: true });
    await fs.promises.writeFile(path.join(syncWs, 'index.html'), '<h1>Hello</h1>', 'utf8');
    await fs.promises.writeFile(path.join(syncWs, 'src/app.js'), 'console.log("v1");', 'utf8');
    await fs.promises.writeFile(path.join(syncWs, '.vscode/deploy.json'), '{"servers":[]}', 'utf8');
    await fs.promises.writeFile(path.join(syncWs, '.env'), 'SECRET=nope', 'utf8');

    const profile = makeSftpProfile({
      mappings: [{ localPath: '.', remotePath: '/sync-target' }],
      atomicUpload: true,
    });

    const adapter = new SftpAdapter(profile, async () => server.password);
    await adapter.connect();

    try {
      // Seed remote with one stale file and one remote .env that must NOT be deleted
      await adapter.putBuffer(Buffer.from('stale remote file'), '/sync-target/obsolete.txt', {
        atomic: false,
        ensureDir: true,
      });
      await adapter.putBuffer(Buffer.from('REMOTE_SECRET=keep'), '/sync-target/.env', {
        atomic: false,
        ensureDir: true,
      });

      const syncService = new SyncService();
      const queue = new TransferQueue({ maxConcurrency: 2, defaultRetries: 1 });

      // Dry run #1
      const plans1 = await syncService.calculateSyncPlan({
        workspaceRoot: syncWs,
        profile,
        adapter,
        isExcluded: (rel, patterns) => isExcluded(rel, patterns),
      });

      assert.equal(plans1.length, 1);
      assert.deepEqual(
        plans1[0].toUpload.map((e) => e.relativePath),
        ['index.html', 'src/app.js']
      );
      assert.deepEqual(
        plans1[0].toDelete.map((e) => e.relativePath),
        ['obsolete.txt']
      );

      // Execute sync #1
      const res1 = await syncService.executeSyncPlan({
        profile,
        adapter,
        entriesToUpload: plans1[0].toUpload,
        entriesToDelete: plans1[0].toDelete,
        transferQueue: queue,
      });

      assert.equal(res1.uploaded, 2);
      assert.equal(res1.deleted, 1);
      assert.equal(res1.failed.length, 0);
      assert.equal(res1.cancelled, false);

      // Verify remote filesystem state
      assert.equal((await adapter.getBuffer('/sync-target/index.html')).toString('utf8'), '<h1>Hello</h1>');
      assert.equal((await adapter.getBuffer('/sync-target/src/app.js')).toString('utf8'), 'console.log("v1");');
      assert.equal(await adapter.exists('/sync-target/obsolete.txt'), false);
      assert.equal(await adapter.exists('/sync-target/.vscode/deploy.json'), false);
      // Remote .env must remain untouched!
      assert.equal((await adapter.getBuffer('/sync-target/.env')).toString('utf8'), 'REMOTE_SECRET=keep');
      assert.deepEqual(await findTmpFiles(server.rootDir), [], 'Zero orphan .tmp- files after full sync');

      // Dry run #2 should show 0 uploads, 0 deletes, 2 unchanged
      const plans2 = await syncService.calculateSyncPlan({
        workspaceRoot: syncWs,
        profile,
        adapter,
        isExcluded: (rel, patterns) => isExcluded(rel, patterns),
      });
      assert.equal(plans2[0].toUpload.length, 0);
      assert.equal(plans2[0].toDelete.length, 0);
      assert.equal(plans2[0].unchangedCount, 2);
    } finally {
      await adapter.close();
    }
  });
});
