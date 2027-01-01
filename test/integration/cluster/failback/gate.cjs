// Private HTTP-only fixture. The control socket is local to this container.
const http = require('node:http');
const { P } = process.env;
let start, downtimeMs;
let upstream = P + '-cp',
  frozen = false,
  inFlight = 0;
http
  .createServer((req, res) => {
    if (frozen) return res.writeHead(503).end();
    inFlight++;
    const target = http.request(
      {
        host: upstream,
        port: 3200,
        method: req.method,
        path: req.url,
        headers: req.headers,
      },
      (response) => {
        res.writeHead(response.statusCode, response.headers);
        response.pipe(res);
      },
    );
    target.on('error', () => res.writeHead(502).end());
    target.once('close', () => inFlight--);
    req.pipe(target);
  })
  .listen(8080);
http
  .createServer((req, res) => {
    if (req.url === '/freeze' && !frozen && upstream === P + '-cp') {
      start = performance.now();
      frozen = true;
    } else if (req.url === '/commit' && frozen && !inFlight) {
      upstream = P + '-old';
      frozen = false;
      downtimeMs = Math.round(performance.now() - start);
    } else if (req.url !== '/state') return res.writeHead(409).end();
    res.end(JSON.stringify({ upstream, frozen, inFlight, downtimeMs }));
  })
  .listen(8081, '127.0.0.1');
