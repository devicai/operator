/** Decode Docker's non-TTY eight-byte frames without buffering the archive.
 * Yielding slices lets the destination (disk or compressor) pace the socket. */
export async function* dockerStdout(
  source: AsyncIterable<Buffer>,
  errors: Buffer[],
) {
  const header = Buffer.alloc(8);
  let offset = 0;
  let left = 0;
  let diagnostics = 4096;
  for await (let chunk of source) {
    while (chunk.length) {
      if (!left) {
        const n = chunk.copy(header, offset, 0, 8 - offset);
        offset += n;
        chunk = chunk.subarray(n);
        if (offset < 8) continue;
        offset = 0;
        if (header[0] !== 1 && header[0] !== 2)
          throw new Error('Invalid Docker frame');
        left = header.readUInt32BE(4);
      }
      const payload = chunk.subarray(0, left);
      chunk = chunk.subarray(payload.length);
      left -= payload.length;
      if (header[0] === 1) yield payload;
      else if (diagnostics > 0) {
        errors.push(payload.subarray(0, diagnostics));
        diagnostics -= payload.length;
      }
    }
  }
  if (left || offset) throw new Error('Incomplete Docker stream');
}
