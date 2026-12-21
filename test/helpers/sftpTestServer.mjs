import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const ssh2 = require('ssh2');
const { Server, utils: sshUtils } = ssh2;
const { OPEN_MODE, STATUS_CODE } = ssh2.utils.sftp;

function toLongname(name, stat) {
  const isDir = stat.isDirectory();
  const isLink = stat.isSymbolicLink();
  const typeChar = isDir ? 'd' : isLink ? 'l' : '-';
  const mode = stat.mode & 0o777;
  const fmt = (bits) =>
    (bits & 4 ? 'r' : '-') + (bits & 2 ? 'w' : '-') + (bits & 1 ? 'x' : '-');
  const perms =
    typeChar + fmt((mode >> 6) & 7) + fmt((mode >> 3) & 7) + fmt(mode & 7);
  const dateStr = 'Jan 01 00:00';
  return `${perms} 1 test test ${stat.size} ${dateStr} ${name}`;
}

function statsToAttrs(stat) {
  return {
    mode: stat.mode,
    uid: stat.uid ?? 1000,
    gid: stat.gid ?? 1000,
    size: stat.size,
    atime: Math.floor(stat.atimeMs / 1000),
    mtime: Math.floor(stat.mtimeMs / 1000),
  };
}

function mapFsErrorToStatus(err) {
  switch (err?.code) {
    case 'ENOENT':
      return STATUS_CODE.NO_SUCH_FILE;
    case 'EACCES':
    case 'EPERM':
      return STATUS_CODE.PERMISSION_DENIED;
    default:
      return STATUS_CODE.FAILURE;
  }
}

/**
 * Generates ephemeral SSH host and client keys (unencrypted + passphrase-encrypted)
 * in a temporary directory for zero-dependency local SFTP testing.
 */
export async function generateTestKeys(tempDir) {
  const hostKeyPair = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });

  const plainClientPair = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });

  const passphrase = 'test-key-passphrase-!@#42';
  const encryptedClientPair = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: {
      type: 'pkcs1',
      format: 'pem',
      cipher: 'aes-256-cbc',
      passphrase,
    },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });

  const plainKeyPath = path.join(tempDir, 'id_test_plain');
  const encryptedKeyPath = path.join(tempDir, 'id_test_encrypted');
  await fs.promises.writeFile(plainKeyPath, plainClientPair.privateKey, { mode: 0o600 });
  await fs.promises.writeFile(encryptedKeyPath, encryptedClientPair.privateKey, { mode: 0o600 });

  const parsedPlainKey = sshUtils.parseKey(plainClientPair.privateKey);
  if (parsedPlainKey instanceof Error) {
    throw parsedPlainKey;
  }
  const parsedEncKey = sshUtils.parseKey(encryptedClientPair.privateKey, passphrase);
  if (parsedEncKey instanceof Error) {
    throw parsedEncKey;
  }

  return {
    hostPrivateKey: hostKeyPair.privateKey,
    plainKeyPath,
    encryptedKeyPath,
    passphrase,
    allowedPublicKeys: [parsedPlainKey.getPublicSSH(), parsedEncKey.getPublicSSH()],
  };
}

/**
 * Starts a real in-process SSH/SFTP server on 127.0.0.1:<ephemeralPort> backed by
 * an isolated temp root directory.
 */
export async function startSftpTestServer(options = {}) {
  const baseTempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'jetdeploy-sftp-srv-'));
  const rootDir = path.join(baseTempDir, 'sftp-root');
  await fs.promises.mkdir(rootDir, { recursive: true });

  const keys = await generateTestKeys(baseTempDir);
  const username = options.username ?? 'deploy';
  const password = options.password ?? 's3cr3t-pass!';

  const config = {
    supportPosixRename: options.supportPosixRename ?? true,
    rejectOverwriteOnRename: options.rejectOverwriteOnRename ?? false,
    failNextRename: false,
  };

  const events = [];

  function resolveChrootPath(remotePath) {
    const raw = (remotePath || '/').replace(/\\/g, '/');
    const normalized = path.posix.normalize(raw.startsWith('/') ? raw : `/${raw}`);
    const rel = normalized.replace(/^\/+/, '');
    const resolved = path.resolve(rootDir, rel);
    const check = path.relative(rootDir, resolved);
    if (check === '..' || check.startsWith(`..${path.sep}`) || path.isAbsolute(check)) {
      throw Object.assign(new Error('Path escapes chroot'), { code: 'EACCES' });
    }
    return { normalized, localPath: resolved };
  }

  const activeClients = new Set();

  const server = new Server({ hostKeys: [keys.hostPrivateKey] }, (client) => {
    activeClients.add(client);
    client.on('close', () => activeClients.delete(client));

    client.on('authentication', (ctx) => {
      if (ctx.username !== username) {
        return ctx.reject();
      }
      if (ctx.method === 'password') {
        if (ctx.password === password) {
          return ctx.accept();
        }
        return ctx.reject();
      }
      if (ctx.method === 'publickey') {
        const matched = keys.allowedPublicKeys.find((allowedBuf) => {
          return (
            allowedBuf.length === ctx.key.data.length &&
            crypto.timingSafeEqual(allowedBuf, ctx.key.data)
          );
        });
        if (!matched) {
          return ctx.reject();
        }
        if (ctx.signature) {
          const pubKey = sshUtils.parseKey(ctx.key.data);
          if (pubKey && !(pubKey instanceof Error) && pubKey.verify(ctx.blob, ctx.signature, ctx.hashAlgo)) {
            return ctx.accept();
          }
          return ctx.reject();
        }
        return ctx.accept();
      }
      return ctx.reject(['password', 'publickey']);
    });

    client.on('ready', () => {
      client.on('session', (accept) => {
        const session = accept();
        session.on('sftp', (acceptSftp) => {
          const sftp = acceptSftp();
          let handleSeq = 1;
          const fileHandles = new Map();
          const dirHandles = new Map();

          function nextHandle() {
            const buf = Buffer.alloc(4);
            buf.writeUInt32BE(handleSeq++, 0);
            return buf;
          }

          sftp.on('REALPATH', (reqid, reqPath) => {
            try {
              const target = !reqPath || reqPath === '.' ? '/' : reqPath;
              const { normalized, localPath } = resolveChrootPath(target);
              let attrs;
              try {
                attrs = statsToAttrs(fs.statSync(localPath));
              } catch {
                attrs = { mode: 0o40755, uid: 1000, gid: 1000, size: 0, atime: 0, mtime: 0 };
              }
              sftp.name(reqid, [{ filename: normalized, longname: normalized, attrs }]);
            } catch (err) {
              sftp.status(reqid, mapFsErrorToStatus(err));
            }
          });

          const handleStat = (reqid, reqPath, useLstat) => {
            try {
              const { localPath } = resolveChrootPath(reqPath);
              const stat = useLstat ? fs.lstatSync(localPath) : fs.statSync(localPath);
              sftp.attrs(reqid, statsToAttrs(stat));
            } catch (err) {
              sftp.status(reqid, mapFsErrorToStatus(err));
            }
          };

          sftp.on('STAT', (reqid, reqPath) => handleStat(reqid, reqPath, false));
          sftp.on('LSTAT', (reqid, reqPath) => handleStat(reqid, reqPath, true));

          sftp.on('FSTAT', (reqid, handle) => {
            const entry = fileHandles.get(handle.toString('hex'));
            if (!entry) {
              return sftp.status(reqid, STATUS_CODE.FAILURE);
            }
            try {
              const stat = fs.fstatSync(entry.fd);
              sftp.attrs(reqid, statsToAttrs(stat));
            } catch (err) {
              sftp.status(reqid, mapFsErrorToStatus(err));
            }
          });

          sftp.on('SETSTAT', (reqid, reqPath, attrs) => {
            try {
              const { localPath } = resolveChrootPath(reqPath);
              if (attrs.mode !== undefined) {
                fs.chmodSync(localPath, attrs.mode & 0o777);
              }
              if (attrs.atime !== undefined && attrs.mtime !== undefined) {
                fs.utimesSync(localPath, attrs.atime, attrs.mtime);
              }
              sftp.status(reqid, STATUS_CODE.OK);
            } catch (err) {
              sftp.status(reqid, mapFsErrorToStatus(err));
            }
          });

          sftp.on('FSETSTAT', (reqid, handle, attrs) => {
            const entry = fileHandles.get(handle.toString('hex'));
            if (!entry) {
              return sftp.status(reqid, STATUS_CODE.FAILURE);
            }
            try {
              if (attrs.mode !== undefined) {
                fs.fchmodSync(entry.fd, attrs.mode & 0o777);
              }
              sftp.status(reqid, STATUS_CODE.OK);
            } catch (err) {
              sftp.status(reqid, mapFsErrorToStatus(err));
            }
          });

          sftp.on('OPEN', (reqid, filename, flags) => {
            try {
              const { normalized, localPath } = resolveChrootPath(filename);
              events.push({ op: 'OPEN', path: normalized, flags });

              const read = Boolean(flags & OPEN_MODE.READ);
              const write = Boolean(flags & OPEN_MODE.WRITE);
              const creat = Boolean(flags & OPEN_MODE.CREAT);
              const trunc = Boolean(flags & OPEN_MODE.TRUNC);
              const append = Boolean(flags & OPEN_MODE.APPEND);
              const excl = Boolean(flags & OPEN_MODE.EXCL);

              let fsFlags = 0;
              if (read && write) fsFlags |= fs.constants.O_RDWR;
              else if (write) fsFlags |= fs.constants.O_WRONLY;
              else fsFlags |= fs.constants.O_RDONLY;

              if (creat) fsFlags |= fs.constants.O_CREAT;
              if (trunc) fsFlags |= fs.constants.O_TRUNC;
              if (append) fsFlags |= fs.constants.O_APPEND;
              if (excl) fsFlags |= fs.constants.O_EXCL;

              const fd = fs.openSync(localPath, fsFlags, 0o644);
              const handle = nextHandle();
              fileHandles.set(handle.toString('hex'), { fd, localPath, normalized });
              sftp.handle(reqid, handle);
            } catch (err) {
              sftp.status(reqid, mapFsErrorToStatus(err));
            }
          });

          sftp.on('READ', (reqid, handle, offset, length) => {
            const entry = fileHandles.get(handle.toString('hex'));
            if (!entry) {
              return sftp.status(reqid, STATUS_CODE.FAILURE);
            }
            try {
              const buf = Buffer.alloc(length);
              const bytesRead = fs.readSync(entry.fd, buf, 0, length, offset);
              if (bytesRead === 0) {
                sftp.status(reqid, STATUS_CODE.EOF);
              } else {
                sftp.data(reqid, buf.subarray(0, bytesRead));
              }
            } catch (err) {
              sftp.status(reqid, mapFsErrorToStatus(err));
            }
          });

          sftp.on('WRITE', (reqid, handle, offset, data) => {
            const entry = fileHandles.get(handle.toString('hex'));
            if (!entry) {
              return sftp.status(reqid, STATUS_CODE.FAILURE);
            }
            try {
              fs.writeSync(entry.fd, data, 0, data.length, offset);
              sftp.status(reqid, STATUS_CODE.OK);
            } catch (err) {
              sftp.status(reqid, mapFsErrorToStatus(err));
            }
          });

          sftp.on('OPENDIR', (reqid, reqPath) => {
            try {
              const { normalized, localPath } = resolveChrootPath(reqPath);
              const names = fs.readdirSync(localPath);
              const entries = names.map((name) => {
                const stat = fs.lstatSync(path.join(localPath, name));
                return {
                  filename: name,
                  longname: toLongname(name, stat),
                  attrs: statsToAttrs(stat),
                };
              });
              const handle = nextHandle();
              dirHandles.set(handle.toString('hex'), { entries, read: false, normalized });
              sftp.handle(reqid, handle);
            } catch (err) {
              sftp.status(reqid, mapFsErrorToStatus(err));
            }
          });

          sftp.on('READDIR', (reqid, handle) => {
            const entry = dirHandles.get(handle.toString('hex'));
            if (!entry) {
              return sftp.status(reqid, STATUS_CODE.FAILURE);
            }
            if (entry.read) {
              return sftp.status(reqid, STATUS_CODE.EOF);
            }
            entry.read = true;
            if (entry.entries.length === 0) {
              return sftp.status(reqid, STATUS_CODE.EOF);
            }
            sftp.name(reqid, entry.entries);
          });

          sftp.on('CLOSE', (reqid, handle) => {
            const key = handle.toString('hex');
            if (fileHandles.has(key)) {
              const entry = fileHandles.get(key);
              fileHandles.delete(key);
              try {
                fs.closeSync(entry.fd);
              } catch {
                // ignore
              }
              return sftp.status(reqid, STATUS_CODE.OK);
            }
            if (dirHandles.has(key)) {
              dirHandles.delete(key);
              return sftp.status(reqid, STATUS_CODE.OK);
            }
            sftp.status(reqid, STATUS_CODE.OK);
          });

          sftp.on('MKDIR', (reqid, reqPath) => {
            try {
              const { normalized, localPath } = resolveChrootPath(reqPath);
              events.push({ op: 'MKDIR', path: normalized });
              fs.mkdirSync(localPath);
              sftp.status(reqid, STATUS_CODE.OK);
            } catch (err) {
              sftp.status(reqid, mapFsErrorToStatus(err));
            }
          });

          sftp.on('RMDIR', (reqid, reqPath) => {
            try {
              const { normalized, localPath } = resolveChrootPath(reqPath);
              events.push({ op: 'RMDIR', path: normalized });
              fs.rmdirSync(localPath);
              sftp.status(reqid, STATUS_CODE.OK);
            } catch (err) {
              sftp.status(reqid, mapFsErrorToStatus(err));
            }
          });

          sftp.on('REMOVE', (reqid, reqPath) => {
            try {
              const { normalized, localPath } = resolveChrootPath(reqPath);
              events.push({ op: 'REMOVE', path: normalized });
              fs.unlinkSync(localPath);
              sftp.status(reqid, STATUS_CODE.OK);
            } catch (err) {
              sftp.status(reqid, mapFsErrorToStatus(err));
            }
          });

          sftp.on('RENAME', (reqid, oldPath, newPath) => {
            try {
              const from = resolveChrootPath(oldPath);
              const to = resolveChrootPath(newPath);
              events.push({ op: 'RENAME', from: from.normalized, to: to.normalized });
              if (config.failNextRename) {
                config.failNextRename = false;
                return sftp.status(reqid, STATUS_CODE.FAILURE, 'Simulated rename failure');
              }
              if (config.rejectOverwriteOnRename && fs.existsSync(to.localPath)) {
                return sftp.status(reqid, STATUS_CODE.FAILURE, 'Target already exists');
              }
              fs.renameSync(from.localPath, to.localPath);
              sftp.status(reqid, STATUS_CODE.OK);
            } catch (err) {
              sftp.status(reqid, mapFsErrorToStatus(err));
            }
          });

          sftp.on('EXTENDED', (reqid, extName, extData) => {
            if (extName === 'posix-rename@openssh.com') {
              if (!config.supportPosixRename) {
                return sftp.status(reqid, STATUS_CODE.OP_UNSUPPORTED, 'posix-rename unsupported');
              }
              try {
                const oldLen = extData.readUInt32BE(0);
                const oldPath = extData.subarray(4, 4 + oldLen).toString('utf8');
                const newLenOffset = 4 + oldLen;
                const newLen = extData.readUInt32BE(newLenOffset);
                const newPath = extData
                  .subarray(newLenOffset + 4, newLenOffset + 4 + newLen)
                  .toString('utf8');
                const from = resolveChrootPath(oldPath);
                const to = resolveChrootPath(newPath);
                events.push({ op: 'POSIX_RENAME', from: from.normalized, to: to.normalized });
                if (config.failNextRename) {
                  config.failNextRename = false;
                  return sftp.status(reqid, STATUS_CODE.FAILURE, 'Simulated posixRename failure');
                }
                fs.renameSync(from.localPath, to.localPath);
                return sftp.status(reqid, STATUS_CODE.OK);
              } catch (err) {
                return sftp.status(reqid, mapFsErrorToStatus(err));
              }
            }
            return sftp.status(reqid, STATUS_CODE.OP_UNSUPPORTED);
          });
        });
      });
    });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;

  return {
    host: '127.0.0.1',
    port,
    username,
    password,
    rootDir,
    baseTempDir,
    keys,
    config,
    events,
    async close() {
      for (const client of activeClients) {
        try {
          client.end();
        } catch {
          // ignore
        }
      }
      await new Promise((resolve) => server.close(() => resolve()));
      await fs.promises.rm(baseTempDir, { recursive: true, force: true });
    },
  };
}
