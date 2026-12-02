// Fixed executable started only by Operator with the browser UID. All request data
// travels on stdin. The terminal user cannot open the private control socket.
const { spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const http = require('node:http');
const { setTimeout: delay } = require('node:timers/promises');
const root = '/run/devic-browser';
async function send(socketPath, input) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { socketPath, method: 'POST', path: '/', timeout: 50000 },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => resolve(Buffer.concat(chunks)));
        res.on('error', reject);
      },
    );
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end(input);
  });
}
async function main() {
  const stat = await fs.lstat(root);
  if (
    process.getuid() !== 18081 ||
    !stat.isDirectory() ||
    stat.uid !== 18081 ||
    stat.mode & 0o077
  )
    throw Error('private mount required');
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  const input = Buffer.concat(chunks),
    msg = JSON.parse(input);
  if (!/^[a-f0-9]{24}$/.test(msg.session)) throw Error('invalid session');
  const dir = root + '/' + msg.session,
    socket = dir + '/control.sock';
  if (msg.op === 'open') {
    // mkdir is the creation claim; never start two controllers for one session.
    let created = false;
    try {
      await fs.mkdir(dir, { mode: 0o700 });
      created = true;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
    if (created) {
      const proc = spawn(process.execPath, [__dirname + '/server.cjs', dir], {
        cwd: __dirname,
        env: { HOME: dir, TMPDIR: dir, PATH: '/usr/local/bin:/usr/bin:/bin' },
        detached: true,
        stdio: 'ignore',
      });
      proc.unref();
    }
    for (let i = 0; i < 120; i++) {
      try {
        await fs.access(socket);
        break;
      } catch {
        await delay(100);
      }
    }
  }
  try {
    process.stdout.write(await send(socket, input));
  } catch (error) {
    if (!['ENOENT', 'ECONNREFUSED'].includes(error.code)) throw error;
    const closed = msg.op === 'close' || msg.op === 'terminate';
    process.stdout.write(
      JSON.stringify(
        closed ? { closed: true } : { error: 'BROWSER_NOT_ACTIVE' },
      ),
    );
  }
}
main().catch(() => {
  process.stderr.write('Browser session unavailable\n');
  process.exitCode = 1;
});
