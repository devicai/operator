import { dockerStdout } from './docker-stdout';
import { Readable } from 'node:stream';

function frame(channel: number, data: Buffer) {
  const header = Buffer.alloc(8);
  header[0] = channel;
  header.writeUInt32BE(data.length, 4);
  return Buffer.concat([header, data]);
}

it('preserves binary tar payloads with split Docker headers and interleaved diagnostics', async () => {
  const payload = Buffer.from([255, 0, 3, 7, 128]);
  const wire = Buffer.concat([
    frame(2, Buffer.alloc(5000)),
    frame(1, payload),
    frame(1, payload),
  ]);
  const diagnostics: Buffer[] = [];
  const chunks = await Readable.from(
    dockerStdout(
      Readable.from([
        wire.subarray(0, 3),
        wire.subarray(3, 5018),
        wire.subarray(5018),
      ]),
      diagnostics,
    ),
  ).toArray();
  expect(Buffer.concat(chunks)).toEqual(Buffer.concat([payload, payload]));
  expect(Buffer.concat(diagnostics).length).toBe(4096);
});

it('rejects an interrupted frame', async () => {
  const partial = frame(1, Buffer.from('abc')).subarray(0, 9);
  await expect(
    Readable.from(dockerStdout(Readable.from([partial]), [])).toArray(),
  ).rejects.toThrow('Incomplete');
});
