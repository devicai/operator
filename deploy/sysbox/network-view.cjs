'use strict';

// Run inside a container. Do not include host interface names or addresses in errors.
function verifyNetworkView(offline) {
  const fs = require('node:fs');
  const os = require('node:os');
  const read = path => fs.readFileSync(path, 'utf8').trim();
  const links = read('/proc/net/dev').split('\n').slice(2)
    .map(line => line.split(':')[0].trim()).sort();
  if (!links.includes('lo') || (offline ? links.length !== 1 : links.length < 2)) {
    throw new Error('Unexpected namespace network device count');
  }
  for (const dir of ['/sys/class/net', '/sys/devices/virtual/net']) {
    const devices = fs.readdirSync(dir).sort();
    if (devices.length !== links.length || devices.some((name, i) => name !== links[i])) {
      throw new Error('Network namespace and sysfs device lists differ');
    }
  }
  // An unrelated interface could have the same name on both sides.
  const addresses = os.networkInterfaces();
  for (const name of links) {
    const mac = read('/sys/class/net/' + name + '/address');
    if (!addresses[name]?.some(entry => entry.mac === mac)) {
      throw new Error('Network namespace and sysfs device addresses differ');
    }
  }
  console.log('Verified network namespace and sysfs (' + links.length + ' devices)');
}

verifyNetworkView(process.argv[2] === 'none');
