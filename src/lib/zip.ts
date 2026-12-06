/** A plain, uncompressed zip (videos do not get smaller), written one file at a time so only one is in memory. */
const TABLE = Uint32Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc32 = (data: Uint8Array): number => { let c = 0xffffffff; for (let i = 0; i < data.length; i++) c = TABLE[(c ^ data[i]) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };

export async function* zip(files: Array<{ name: string; read: () => Promise<Uint8Array> }>, date = new Date()): AsyncGenerator<Uint8Array> {
  const time = (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1);
  const day = ((date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  const index: Buffer[] = [];
  let at = 0;
  for (const f of files) {
    const data = await f.read();
    const name = Buffer.from(f.name, 'utf8');
    // Shared by the file's own header and its line in the index: version, UTF-8 names, stored, date, checksum, sizes, name length.
    const info = Buffer.alloc(26);
    info.writeUInt16LE(20, 0); info.writeUInt16LE(0x0800, 2); info.writeUInt16LE(time, 6); info.writeUInt16LE(day, 8);
    info.writeUInt32LE(crc32(data), 10); info.writeUInt32LE(data.length, 14); info.writeUInt32LE(data.length, 18); info.writeUInt16LE(name.length, 22);
    const rest = Buffer.alloc(14);
    rest.writeUInt32LE(at, 10);
    index.push(Buffer.from([0x50, 0x4b, 1, 2, 20, 0]), info, rest, name);
    const head = Buffer.concat([Buffer.from([0x50, 0x4b, 3, 4]), info, name]);
    yield head;
    yield data;
    at += head.length + data.length;
  }
  const list = Buffer.concat(index);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10); end.writeUInt32LE(list.length, 12); end.writeUInt32LE(at, 16);
  yield list;
  yield end;
}
