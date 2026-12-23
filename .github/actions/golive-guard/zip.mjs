// zip.mjs — read one named file from a ZIP archive (an Actions artifact download), no dependencies.
// Supports the stored (0) and deflate (8) methods and the central directory as written by
// actions/upload-artifact v4. ZIP64, encryption and multi-disk archives are refused (fail closed).
import { inflateRawSync } from 'node:zlib';

export const MAX_ENTRY_BYTES = 1024 * 1024;

const EOCD = 0x06054b50;
const CEN = 0x02014b50;
const LOC = 0x04034b50;

function fail(msg) {
  throw new Error(`zip: ${msg}`);
}

function findEocd(buf) {
  // the end record is 22 bytes plus a comment of at most 65535 bytes
  const stop = Math.max(0, buf.length - 22 - 0xffff);
  for (let i = buf.length - 22; i >= stop; i--) {
    if (buf.readUInt32LE(i) === EOCD) return i;
  }
  return fail('no end of central directory');
}

/** The bytes of the entry `name`, or throws. `buf` is a Buffer. */
export function readEntry(buf, name, maxBytes = MAX_ENTRY_BYTES) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) fail('not a zip archive');
  const e = findEocd(buf);
  if (buf.readUInt16LE(e + 4) !== 0 || buf.readUInt16LE(e + 6) !== 0) fail('multi-disk archive');
  const count = buf.readUInt16LE(e + 10);
  const cdSize = buf.readUInt32LE(e + 12);
  const cdOffset = buf.readUInt32LE(e + 16);
  if (count === 0xffff || cdOffset === 0xffffffff) fail('zip64 is not supported');
  if (cdOffset + cdSize > e) fail('central directory out of range');
  let p = cdOffset;
  let found = null;
  for (let n = 0; n < count; n++) {
    if (p + 46 > e || buf.readUInt32LE(p) !== CEN) fail('bad central directory entry');
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const size = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const entryName = buf.toString('utf8', p + 46, p + 46 + nameLen);
    if (entryName === name) {
      if (found) fail(`entry ${name} appears twice`);
      found = { flags, method, compSize, size, local };
    }
    p += 46 + nameLen + extraLen + commentLen;
  }
  if (!found) fail(`no entry ${name}`);
  if (found.flags & 1) fail('encrypted entry');
  if (found.size > maxBytes || found.compSize > maxBytes) fail(`entry ${name} larger than ${maxBytes} bytes`);
  const l = found.local;
  if (l + 30 > buf.length || buf.readUInt32LE(l) !== LOC) fail('bad local header');
  const start = l + 30 + buf.readUInt16LE(l + 26) + buf.readUInt16LE(l + 28);
  const data = buf.subarray(start, start + found.compSize);
  if (data.length !== found.compSize) fail('truncated entry');
  let out;
  if (found.method === 0) out = Buffer.from(data);
  else if (found.method === 8) out = inflateRawSync(data, { maxOutputLength: maxBytes });
  else fail(`compression method ${found.method} is not supported`);
  if (out.length !== found.size) fail('entry size mismatch');
  return out;
}
