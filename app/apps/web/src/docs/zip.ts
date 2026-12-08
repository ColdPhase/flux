// A ZIP archive written in the browser (a Wiki page and its files, C-85): no library, stored entries, UTF-8 names. Pure, so it is tested
// without a browser (wiki-files.test.ts).

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();
export function crc32(bytes: Uint8Array) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) crc = CRC_TABLE[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/** A ZIP archive of stored (uncompressed) entries with UTF-8 names: every system opens it, and pictures and PDFs do not shrink anyway. */
export function zip(entries: readonly { name: string; bytes: Uint8Array }[], at = new Date()): Blob {
  const time = (at.getHours() << 11) | (at.getMinutes() << 5) | Math.floor(at.getSeconds() / 2);
  const date = ((Math.max(1980, at.getFullYear()) - 1980) << 9) | ((at.getMonth() + 1) << 5) | at.getDate();
  const parts: BlobPart[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = new TextEncoder().encode(entry.name);
    const crc = crc32(entry.bytes);
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true); local.setUint16(4, 20, true); local.setUint16(6, 0x0800, true); local.setUint16(8, 0, true);
    local.setUint16(10, time, true); local.setUint16(12, date, true); local.setUint32(14, crc, true);
    local.setUint32(18, entry.bytes.length, true); local.setUint32(22, entry.bytes.length, true); local.setUint16(26, name.length, true); local.setUint16(28, 0, true);
    parts.push(local.buffer, name as BlobPart, entry.bytes as BlobPart);
    const record = new DataView(new ArrayBuffer(46));
    record.setUint32(0, 0x02014b50, true); record.setUint16(4, 20, true); record.setUint16(6, 20, true); record.setUint16(8, 0x0800, true); record.setUint16(10, 0, true);
    record.setUint16(12, time, true); record.setUint16(14, date, true); record.setUint32(16, crc, true);
    record.setUint32(20, entry.bytes.length, true); record.setUint32(24, entry.bytes.length, true); record.setUint16(28, name.length, true);
    record.setUint32(42, offset, true);
    const head = new Uint8Array(46 + name.length);
    head.set(new Uint8Array(record.buffer), 0); head.set(name, 46);
    central.push(head);
    offset += 30 + name.length + entry.bytes.length;
  }
  const size = central.reduce((total, item) => total + item.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true); end.setUint16(8, entries.length, true); end.setUint16(10, entries.length, true);
  end.setUint32(12, size, true); end.setUint32(16, offset, true);
  return new Blob([...parts, ...(central as BlobPart[]), end.buffer], { type: 'application/zip' });
}
