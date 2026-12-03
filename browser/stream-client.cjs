const http = require('node:http');
const { createInterface } = require('node:readline');
const root = '/run/devic-browser';
const stat = require('node:fs').lstatSync(root);
if (
  process.getuid() !== 18081 ||
  !stat.isDirectory() ||
  stat.uid !== 18081 ||
  stat.mode & 0o077
)
  process.exit(1);
// Keep stdin open as the lifetime signal from Docker.
const lines = createInterface({
  input: process.stdin,
});
lines.once('line', (line) => {
  const msg = JSON.parse(line);
  if (!/^[a-f0-9]{24}$/.test(msg.session)) return process.exit(1);
  const req = http.request(
    {
      socketPath: root + '/' + msg.session + '/control.sock',
      method: 'POST',
    },
    (res) => {
      res.pipe(process.stdout);
      res.once('close', () => process.stdin.destroy());
    },
  );
  lines.once('close', () => req.destroy());
  req.once('error', () => {
    if (!process.stdin.destroyed)
      process.stdout.write('{"error":"BROWSER_NOT_ACTIVE"}\n');
    process.stdin.destroy();
  });
  req.end(line);
});
