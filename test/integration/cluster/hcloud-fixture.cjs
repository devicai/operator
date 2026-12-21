'use strict';
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { once } = require('node:events');
const { writeFileSync } = require('node:fs');
const { createServer } = require('node:http');
const { join } = require('node:path');

function build(binary) {
  execFileSync(
    'go',
    ['test', '-c', '-tags', 'operator_fixture', '-o', binary, '.'],
    { cwd: join(__dirname, '../../../providers/hetzner') },
  );
}

async function listen(binary, token, handler) {
  const server = createServer(async (req, res) => {
    assert.ok(req.headers.authorization === 'Bearer ' + token);
    res.setHeader('content-type', 'application/json');
    let body = '';
    for await (const chunk of req) body += chunk;
    const reply = handler(req, body ? JSON.parse(body) : undefined);
    if (!reply) return res.destroy(); // accepted POST, connection lost
    res.writeHead(reply[0]);
    res.end(JSON.stringify(reply[1]));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  writeFileSync(binary + '.port', String(server.address().port));
  return server;
}

const cloud = {
  name: 'reserve',
  projectId: 'qa-hcloud',
  provider: 'hcloud',
};
function offer(capacity, hourlyEur) {
  return {
    cloud: 'reserve',
    region: 'fsn1',
    flavorId: 'cx33',
    imageId: '4567',
    networkId: '101',
    firewallId: '99',
    capacity,
    hourlyEur,
  };
}

function server(id, body) {
  return {
    id: JSON.rawJSON(id),
    name: body.name,
    labels: body.labels,
    location: { name: 'fsn1' },
    server_type: { name: 'cx33' },
    status: 'running',
    image: { id: 4567 },
    private_net: [{ network: 101 }],
    public_net: { firewalls: [{ id: 99, status: 'applied' }] },
  };
}
module.exports = { build, listen, cloud, offer, server };
