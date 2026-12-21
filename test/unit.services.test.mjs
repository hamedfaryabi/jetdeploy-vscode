import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { createRequire } from 'node:module';
import { createMockVscode, installMockVscode } from './helpers/mockVscode.mjs';

const require = createRequire(import.meta.url);
const { TransferQueue, TransferCancelledError, isNonRetryableError } = require('../out/services/transferQueue.js');
const { SyncService } = require('../out/services/syncService.js');
const {
  buildRemoteUriString,
  parseRemoteUriString,
  buildRemoteUri,
  parseRemoteUri,
  isBinaryBuffer,
  RemoteContentProvider,
} = require('../out/providers/remoteContentProvider.js');
const { isExcluded } = require('../out/config/configManager.js');
const { FtpAdapter } = require('../out/adapters/ftpAdapter.js');
const { AdapterPool, computeProfileFingerprint } = require('../out/adapters/adapterFactory.js');

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function makeProfile(overrides = {}) {
  return {
    name: 'staging',
    protocol: 'sftp',
    host: '127.0.0.1',
    port: 22,
    username: 'deploy',
    authType: 'password',
    mappings: [{ localPath: '.', remotePath: '/var/www/app' }],
    exclude: ['.git/**', 'node_modules/**', '.vscode/deploy.json', '**/.env*'],
    uploadOnSave: true,
    confirmOnProduction: false,
    atomicUpload: true,
    ...overrides,
  };
}

describe('TransferQueue', () => {
  it('strictly serializes tasks for the same key (zero overlapping writes)', async () => {
    const queue = new TransferQueue({ maxConcurrency: 4, defaultRetries: 0 });
    let activeForKey = 0;
    let maxOverlap = 0;
    const order = [];

    const tasks = [1, 2, 3, 4].map((n) =>
      queue.enqueue('srv:/app/index.ts', async () => {
        activeForKey += 1;
        maxOverlap = Math.max(maxOverlap, activeForKey);
        order.push(`start-${n}`);
        await delay(25);
        order.push(`end-${n}`);
        activeForKey -= 1;
        return n;
      })
    );

    const results = await Promise.all(tasks);
    assert.deepEqual(results, [1, 2, 3, 4]);
    assert.equal(maxOverlap, 1);
    assert.deepEqual(order, [
      'start-1',
      'end-1',
      'start-2',
      'end-2',
      'start-3',
      'end-3',
      'start-4',
      'end-4',
    ]);
  });

  it('coalesces rapid duplicate saves while an upload is in-flight', async () => {
    const queue = new TransferQueue({ maxConcurrency: 4, defaultRetries: 0 });
    const executedVersions = [];

    let releaseFirst;
    const firstGate = new Promise((resolve) => {
      releaseFirst = resolve;
    });

    const p1 = queue.enqueue(
      'srv:/app/file.ts',
      async () => {
        executedVersions.push(1);
        await firstGate;
        return 'v1';
      },
      { coalesce: true }
    );

    // Fire 8 rapid saves while v1 is running
    const rapidPromises = [];
    for (let v = 2; v <= 9; v += 1) {
      rapidPromises.push(
        queue.enqueue(
          'srv:/app/file.ts',
          async () => {
            executedVersions.push(v);
            return `v${v}`;
          },
          { coalesce: true }
        )
      );
    }

    assert.equal(queue.getPendingCount(), 1, 'Pending duplicate saves must coalesce to 1 slot');
    releaseFirst();

    const firstRes = await p1;
    const rapidResults = await Promise.all(rapidPromises);
    assert.equal(firstRes, 'v1');
    assert.deepEqual(executedVersions, [1, 9], 'Only in-flight v1 and latest v9 should execute');
    assert.ok(rapidResults.every((r) => r === 'v9'), 'All coalesced promises resolve with latest result');
    await queue.onIdle();
  });

  it('enforces bounded concurrency across distinct keys', async () => {
    const queue = new TransferQueue({ maxConcurrency: 3, defaultRetries: 0 });
    let active = 0;
    let peak = 0;

    await Promise.all(
      Array.from({ length: 9 }, (_, i) =>
        queue.enqueue(`srv:/file-${i}.txt`, async () => {
          active += 1;
          peak = Math.max(peak, active);
          await delay(30);
          active -= 1;
        })
      )
    );

    assert.equal(peak, 3);
  });

  it('retries transient errors with backoff and never retries auth/cancel/ENOENT errors', async () => {
    const queue = new TransferQueue({
      maxConcurrency: 2,
      defaultRetries: 2,
      baseRetryDelayMs: 10,
      maxRetryDelayMs: 40,
    });

    let attempts = 0;
    const ok = await queue.enqueue('srv:/transient', async () => {
      attempts += 1;
      if (attempts < 3) {
        const err = new Error('Socket reset');
        err.code = 'ECONNRESET';
        throw err;
      }
      return 'recovered';
    });
    assert.equal(ok, 'recovered');
    assert.equal(attempts, 3);

    // Auth failure must NOT retry
    let authAttempts = 0;
    await assert.rejects(
      () =>
        queue.enqueue('srv:/auth-fail', async () => {
          authAttempts += 1;
          throw new Error('All configured authentication methods failed');
        }),
      /authentication methods failed/i
    );
    assert.equal(authAttempts, 1);
    assert.equal(isNonRetryableError(new TransferCancelledError()), true);
    assert.equal(isNonRetryableError(Object.assign(new Error('nope'), { code: 'ENOENT' })), true);
    assert.equal(isNonRetryableError(Object.assign(new Error('denied'), { code: 3 })), true);
  });

  it('supports pre-cancellation, mid-retry AbortSignal cancellation, and clearPending()', async () => {
    const queue = new TransferQueue({
      maxConcurrency: 1,
      defaultRetries: 3,
      baseRetryDelayMs: 500,
    });

    // Pre-cancelled token
    await assert.rejects(
      () => queue.enqueue('k1', async () => 'x', { token: { isCancellationRequested: true } }),
      TransferCancelledError
    );

    // Abort during retry backoff
    const ac = new AbortController();
    let retryTries = 0;
    const retryPromise = queue.enqueue(
      'k2',
      async () => {
        retryTries += 1;
        setTimeout(() => ac.abort(), 20);
        throw Object.assign(new Error('transient'), { code: 'ECONNRESET' });
      },
      { signal: ac.signal }
    );
    await assert.rejects(() => retryPromise, TransferCancelledError);
    assert.equal(retryTries, 1);

    // clearPending rejects queued items
    let releaseBlocker;
    const blocker = queue.enqueue(
      'k3',
      () => new Promise((r) => {
        releaseBlocker = r;
      })
    );
    const pending = queue.enqueue('k4', async () => 'never');
    assert.equal(queue.getPendingCount(), 1);
    queue.clearPending();
    await assert.rejects(() => pending, TransferCancelledError);
    releaseBlocker('done');
    assert.equal(await blocker, 'done');
  });
});

describe('RemoteContentProvider and jetdeploy-remote:// URI round-trip', () => {
  it('round-trips spaces, unicode, special characters, nested paths, and root cleanly', () => {
    const cases = [
      { serverName: 'staging', remotePath: '/var/www/app/index.ts' },
      { serverName: 'prod-eu', remotePath: '/var/www/my folder/hello world (1).txt' },
      { serverName: 'tokyo-01', remotePath: '/srv/日本語/café résumé/file#1?v=2%20.js' },
      { serverName: 'my server', remotePath: '/' },
    ];

    for (const tc of cases) {
      const uriStr = buildRemoteUriString(tc.serverName, tc.remotePath);
      assert.ok(uriStr.startsWith('jetdeploy-remote://'), `Unexpected URI: ${uriStr}`);
      const parsedStr = parseRemoteUriString(uriStr);
      assert.deepEqual(parsedStr, tc);
    }

    // Also test vscode.Uri round-trip via mockVscode
    const mock = createMockVscode();
    const restore = installMockVscode(mock.vscode);
    try {
      for (const tc of cases) {
        const uri = buildRemoteUri(tc.serverName, tc.remotePath);
        assert.equal(uri.scheme, 'jetdeploy-remote');
        const parsed = parseRemoteUri(uri);
        assert.deepEqual(parsed, tc);
      }
    } finally {
      restore();
    }
  });

  it('fetches UTF-8 text in-memory, detects binary buffers, and fires refresh onDidChange', async () => {
    const mock = createMockVscode();
    const restore = installMockVscode(mock.vscode);
    try {
      const files = new Map([
        ['/var/www/hello.txt', Buffer.from('Hello remote world! 🌍', 'utf8')],
        ['/var/www/image.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x00, 0x01, 0x02])],
      ]);
      const logs = [];
      const profile = makeProfile({ name: 'staging' });
      const provider = new RemoteContentProvider({
        getProfile: (name) => (name === 'staging' ? profile : undefined),
        getAdapter: async () => ({
          getBuffer: async (p) => {
            const buf = files.get(p);
            if (!buf) throw new Error('ENOENT');
            return buf;
          },
        }),
        logger: {
          info: (m) => logs.push(m),
          warn: (m) => logs.push(m),
          error: (m) => logs.push(m),
          logTransfer: (a, m) => logs.push(`[${a}] ${m}`),
        },
      });

      const textUri = buildRemoteUri('staging', '/var/www/hello.txt');
      const text = await provider.provideTextDocumentContent(textUri, {
        isCancellationRequested: false,
      });
      assert.equal(text, 'Hello remote world! 🌍');
      assert.ok(logs.some((l) => l.includes('[DIFF]') && l.includes('/var/www/hello.txt')));

      const binUri = buildRemoteUri('staging', '/var/www/image.png');
      const binPlaceholder = await provider.provideTextDocumentContent(binUri, {
        isCancellationRequested: false,
      });
      assert.ok(binPlaceholder.includes('Binary file preview is not supported'));
      assert.equal(isBinaryBuffer(Buffer.from('plain text\n\t')), false);
      assert.equal(isBinaryBuffer(Buffer.from([0x00, 0x01, 0x02])), true);

      let refreshedUri;
      provider.onDidChange((u) => {
        refreshedUri = u;
      });
      provider.refresh(textUri);
      assert.equal(refreshedUri, textUri);

      provider.dispose();
    } finally {
      restore();
    }
  });
});

describe('SyncService dry-run diff calculation', () => {
  it('classifies new, size-modified, mtime-modified, unchanged, remote-only delete, and protects excluded files', async () => {
    const tempWs = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'jetdeploy-sync-unit-'));
    try {
      const now = Date.now();
      const writeLocal = async (rel, content, mtimeMs = now) => {
        const full = path.join(tempWs, rel);
        await fs.promises.mkdir(path.dirname(full), { recursive: true });
        await fs.promises.writeFile(full, content, 'utf8');
        const t = new Date(mtimeMs);
        await fs.promises.utimes(full, t, t);
      };

      await writeLocal('new-file.txt', 'brand new', now);
      await writeLocal('size-changed.txt', 'longer content now', now - 10_000);
      await writeLocal('mtime-changed.txt', '12345', now);
      await writeLocal('same.txt', 'exact', now);
      await writeLocal('.env', 'SECRET=1', now);
      await writeLocal('.vscode/deploy.json', '{"servers":[]}', now);
      await writeLocal('node_modules/pkg/a.js', 'module.exports = 1;', now);

      // Symlink must be skipped safely
      await fs.promises.symlink(path.join(tempWs, 'same.txt'), path.join(tempWs, 'link.txt'));

      const remoteTree = new Map([
        [
          '/var/www',
          [
            { name: 'size-changed.txt', path: '/var/www/size-changed.txt', type: 'file', size: 3, modifyTime: now },
            { name: 'mtime-changed.txt', path: '/var/www/mtime-changed.txt', type: 'file', size: 5, modifyTime: now - 10_000 },
            { name: 'same.txt', path: '/var/www/same.txt', type: 'file', size: 5, modifyTime: now - 500 },
            { name: 'stale-remote.txt', path: '/var/www/stale-remote.txt', type: 'file', size: 9, modifyTime: now - 5_000 },
            // Excluded files present on remote MUST NEVER be scheduled for delete!
            { name: '.env', path: '/var/www/.env', type: 'file', size: 12, modifyTime: now - 5_000 },
            { name: '.vscode', path: '/var/www/.vscode', type: 'directory', size: 0, modifyTime: now },
            { name: 'node_modules', path: '/var/www/node_modules', type: 'directory', size: 0, modifyTime: now },
          ],
        ],
        [
          '/var/www/.vscode',
          [
            { name: 'deploy.json', path: '/var/www/.vscode/deploy.json', type: 'file', size: 10, modifyTime: now },
          ],
        ],
        [
          '/var/www/node_modules',
          [
            { name: 'keep-me.js', path: '/var/www/node_modules/keep-me.js', type: 'file', size: 10, modifyTime: now },
          ],
        ],
      ]);

      const mockAdapter = {
        exists: async (p) => (remoteTree.has(p) ? 'directory' : false),
        list: async (p) => remoteTree.get(p) ?? [],
      };

      const profile = makeProfile({
        mappings: [{ localPath: '.', remotePath: '/var/www' }],
        exclude: ['.git/**', 'node_modules/**', '**/.env*'], // Intentionally omitting .vscode/deploy.json
      });

      const syncService = new SyncService();
      const plans = await syncService.calculateSyncPlan({
        workspaceRoot: tempWs,
        profile,
        adapter: mockAdapter,
        isExcluded: (rel, patterns) => isExcluded(rel, patterns),
      });

      assert.equal(plans.length, 1);
      const plan = plans[0];

      assert.deepEqual(
        plan.toUpload.map((e) => [e.relativePath, e.reason]),
        [
          ['mtime-changed.txt', 'Modified locally'],
          ['new-file.txt', 'New local file'],
          ['size-changed.txt', 'Size differs'],
        ]
      );
      assert.deepEqual(
        plan.toDelete.map((e) => [e.relativePath, e.reason]),
        [['stale-remote.txt', 'Removed locally']]
      );
      assert.equal(plan.unchangedCount, 1);

      // Verify excluded files & symlinks are completely absent from uploads AND deletes
      const allRel = plan.entries.map((e) => e.relativePath);
      assert.equal(allRel.includes('.env'), false);
      assert.equal(allRel.includes('.vscode/deploy.json'), false);
      assert.equal(allRel.includes('node_modules/pkg/a.js'), false);
      assert.equal(allRel.includes('node_modules/keep-me.js'), false);
      assert.equal(allRel.includes('link.txt'), false);
    } finally {
      await fs.promises.rm(tempWs, { recursive: true, force: true });
    }
  });

  it('refuses mappings whose localPath escapes workspaceRoot', async () => {
    const parentDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'jetdeploy-sync-escape-'));
    const tempWs = path.join(parentDir, 'workspace');
    const outsideDir = path.join(parentDir, 'outside');
    try {
      await fs.promises.mkdir(tempWs, { recursive: true });
      await fs.promises.mkdir(outsideDir, { recursive: true });
      await fs.promises.writeFile(path.join(outsideDir, 'secret.txt'), 'TOP SECRET', 'utf8');

      const mockAdapter = {
        exists: async () => false,
        list: async () => [],
      };
      const profile = makeProfile({
        mappings: [{ localPath: '../outside', remotePath: '/var/www/leak' }],
      });
      const syncService = new SyncService();
      const plans = await syncService.calculateSyncPlan({
        workspaceRoot: tempWs,
        profile,
        adapter: mockAdapter,
        isExcluded: (rel, patterns) => isExcluded(rel, patterns),
      });

      const leaked = plans.flatMap((p) => p.toUpload).some((e) => e.relativePath.includes('secret.txt'));
      assert.equal(leaked, false, 'SyncService must NEVER scan or upload files outside workspaceRoot');
    } finally {
      await fs.promises.rm(parentDir, { recursive: true, force: true });
    }
  });
});

describe('FtpAdapter placeholder and AdapterPool', () => {
  it('FtpAdapter implements DeployAdapter cleanly and throws clear Phase-2 error', async () => {
    const ftp = new FtpAdapter(makeProfile({ protocol: 'ftps' }));
    assert.equal(ftp.protocol, 'ftps');
    assert.equal(ftp.isConnected(), false);
    await assert.rejects(() => ftp.connect(), /Phase 2.*basic-ftp/i);
    await assert.rejects(() => ftp.list('/'), /Phase 2.*basic-ftp/i);
    await ftp.close(); // must not throw
  });

  it('AdapterPool caches by fingerprint and evicts on profile change', async () => {
    const pool = new AdapterPool(async () => undefined);
    const p1 = makeProfile({ name: 'srv', host: 'a.local' });
    const p2 = makeProfile({ name: 'srv', host: 'b.local' });

    assert.notEqual(computeProfileFingerprint(p1), computeProfileFingerprint(p2));
    const a1 = pool.getAdapterUnconnected(p1);
    const a1Again = pool.getAdapterUnconnected(p1);
    assert.equal(a1, a1Again);

    const a2 = pool.getAdapterUnconnected(p2);
    assert.notEqual(a1, a2);
    await pool.dispose();
  });
});
