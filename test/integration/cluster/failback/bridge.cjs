// Both revisions require loopback or TLS for S3.
const net = require('node:net');
net
  .createServer((socket) => {
    const remote = net.connect(9000, process.argv[2]);
    for (const s of [socket, remote])
      s.on('error', () => {
        socket.destroy();
        remote.destroy();
      });
    socket.pipe(remote).pipe(socket);
  })
  .listen(9000, '127.0.0.1');
