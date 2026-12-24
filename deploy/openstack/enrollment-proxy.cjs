// Optional private listener for the SSH topology. Run in the control plane's
// network namespace, without publishing any ports. Only enrollment is proxied.
const { readFileSync } = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const route = '/api/v1/cluster/openstack/enroll';

function listen(host, cert, key) {
  const server = https.createServer(
    {
      cert: readFileSync(cert),
      key: readFileSync(key),
      minVersion: 'TLSv1.3',
      requestTimeout: 10000,
      headersTimeout: 5000,
      maxHeaderSize: 4096,
    },
    (req, res) => {
      const reject = (code) => {
        res.writeHead(code, { Connection: 'close' });
        res.end();
      };
      if (req.method !== 'POST' || req.url !== route) return reject(404);
      const ticket = req.headers['x-operator-bootstrap'];
      const size = Number(req.headers['content-length']);
      if (
        !Number.isInteger(size) ||
        size <= 0 ||
        size > 4096 ||
        req.headers['content-type'] !== 'application/json' ||
        typeof ticket !== 'string' ||
        !/^[a-f0-9]{64}$/.test(ticket)
      )
        return reject(400);
      const upstream = http.request(
        {
          hostname: '127.0.0.1',
          port: 3200,
          path: route,
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'content-length': size,
            'x-operator-bootstrap': ticket,
          },
          signal: AbortSignal.timeout(14000),
        },
        (response) => {
          res.writeHead(response.statusCode, {
            'Content-Type': 'application/json',
            'Cache-Control': 'no-store',
          });
          response.on('error', () => res.destroy());
          response.pipe(res);
        },
      );
      upstream.on('error', () =>
        res.headersSent ? res.destroy() : reject(502),
      );
      req.on('error', () => upstream.destroy());
      req.pipe(upstream);
    },
  );
  server.maxConnections = 32;
  return server.listen(9444, host);
}

module.exports = listen;
if (require.main === module) {
  const [host, cert, key] = process.argv.slice(2);
  if (!host || !cert || !key)
    throw Error('Expected private bind address, certificate and key');
  listen(host, cert, key);
}
