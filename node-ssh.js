// 파일명: node_sshd.js
// 설치: npm i ssh2 node-pty
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { Server } = require('ssh2');
const pty = require('node-pty');
const { spawnSync } = require('child_process');

const PORT = Number(process.env.PORT || process.argv[2] || 22022);
const HOST_KEY_PATH = process.env.HOST_KEY || './host_rsa.key';
const AUTHORIZED_KEYS_ROOT = process.env.AUTH_KEYS_ROOT || '/home'; // 기본 위치 (/home/username/.ssh/authorized_keys)

if (!fs.existsSync(HOST_KEY_PATH)) {
  console.error('Host key not found at', HOST_KEY_PATH);
  console.error('Generate one with: ssh-keygen -t rsa -f host_rsa.key -N ""');
  process.exit(1);
}

function parseAuthorizedKeys(fileContent) {
  const lines = fileContent.split(/\r?\n/).map(l => l.trim()).filter(Boolean).filter(l => !l.startsWith('#'));
  // return array of { type, keyBase64 }
  return lines.map(line => {
    const parts = line.split(/\s+/);
    return { type: parts[0], key: parts[1] };
  });
}

function keyBufferFromBase64(b64) {
  return Buffer.from(b64, 'base64');
}

// find user's authorized_keys from username
function getAuthorizedKeysForUser(username) {
  const akPath1 = path.join('/home', username, '.ssh', 'authorized_keys');
  const akPath2 = path.join('/root', '.ssh', 'authorized_keys');
  const candidates = [akPath1, akPath2];
  for (const p of candidates) {
    if (fs.existsSync(p)) {
      try {
        const content = fs.readFileSync(p, 'utf8');
        return parseAuthorizedKeys(content);
      } catch (e) {
        return [];
      }
    }
  }
  return [];
}

// optional: resolve uid/gid for username (only if running as root)
function uidGidOf(username) {
  try {
    const out = spawnSync('id', ['-u', username], { encoding: 'utf8' });
    if (out.status !== 0) return null;
    const uid = Number(out.stdout.trim());
    const out2 = spawnSync('id', ['-g', username], { encoding: 'utf8' });
    const gid = out2.status === 0 ? Number(out2.stdout.trim()) : 0;
    return { uid, gid };
  } catch (e) {
    return null;
  }
}

const hostKey = fs.readFileSync(HOST_KEY_PATH);

const server = new Server({
  hostKeys: [ hostKey ]
}, (client) => {
  console.log('Client connected');

  let authedUser = null;
  client.on('authentication', (ctx) => {
    // publickey authentication
    if (ctx.method === 'publickey') {
      const username = ctx.username;
      // load authorized_keys for that username
      const ak = getAuthorizedKeysForUser(username);
      const incomingKeyBuf = ctx.key && ctx.key.data ? ctx.key.data : null;
      if (!incomingKeyBuf) {
        ctx.reject();
        return;
      }
      let ok = false;
      for (const line of ak) {
        try {
          const buf = keyBufferFromBase64(line.key);
          if (Buffer.compare(buf, incomingKeyBuf) === 0) {
            // if client provided a signature, verify it; otherwise allow (as per ssh2 examples)
            if (ctx.signature) {
              const verifier = ctx.verifySignature(buf, ctx.signature);
              // ctx.verifySignature available only in some ssh2 versions; fallback allow
              if (verifier === true || verifier === undefined) {
                ok = true;
                break;
              }
            } else {
              ok = true;
              break;
            }
          }
        } catch (e) {
          // ignore parse errors
        }
      }
      if (ok) {
        authedUser = username;
        ctx.accept();
      } else {
        ctx.reject();
      }
      return;
    }

    // optional: allow 'none' to probe
    if (ctx.method === 'none') {
      return ctx.accept && ctx.accept();
    }

    // password auth NOT supported in this example
    if (ctx.method === 'password') {
      return ctx.reject();
    }

    ctx.reject();
  });

  client.on('ready', () => {
    console.log('Client authenticated');

    client.on('session', (accept, reject) => {
      const session = accept();

      let termCols = 80, termRows = 24, term = 'xterm';
      let uidgid = null;
      if (authedUser) uidgid = uidGidOf(authedUser); // may return null if cannot resolve

      session.on('pty', (acceptPty, rejectPty, info) => {
        term = info.term || term;
        termCols = info.cols || termCols;
        termRows = info.rows || termRows;
        acceptPty && acceptPty();
      });

      session.on('shell', (acceptShell) => {
        const stream = acceptShell();
        // Spawn a real shell using node-pty
        // If we have uid/gid and node runs as root, attempt to set uid/gid
        const shell = process.env.SHELL || '/bin/bash';
        const cwd = authedUser ? (path.join('/home', authedUser)) : process.env.HOME || process.cwd();
        const env = Object.assign({}, process.env);
        env.USER = authedUser || env.USER;
        env.LOGNAME = authedUser || env.LOGNAME;
        env.HOME = cwd;

        const spawnOptions = {
          name: term,
          cols: termCols,
          rows: termRows,
          cwd,
          env
        };

        // if running as root and uid/gid available, set them
        if (process.getuid && process.getuid() === 0 && uidgid) {
          spawnOptions.uid = uidgid.uid;
          spawnOptions.gid = uidgid.gid;
        }

        let ptyProcess;
        try {
          ptyProcess = pty.spawn(shell, [], spawnOptions);
        } catch (err) {
          stream.stderr.write('Failed to spawn pty shell: ' + err.message + '\n');
          stream.exit(1);
          stream.end();
          return;
        }

        // pipe data both ways
        ptyProcess.onData((data) => stream.write(data));
        stream.on('data', (d) => ptyProcess.write(d.toString()));

        stream.on('close', () => {
          try { ptyProcess.kill(); } catch(e){}
        });

        ptyProcess.onExit(() => {
          try { stream.exit(0); } catch(e){}
          stream.end();
        });
      });
    });
  });

  client.on('error', (err) => {
    console.error('Client error', err);
  });

  client.on('end', () => {
    console.log('Client disconnected');
  });
});

server.listen(PORT, '0.0.0.0', function() {
  console.log('SSH2 server listening on port', PORT);
});

