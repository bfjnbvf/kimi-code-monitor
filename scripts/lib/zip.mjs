// 跨平台零依赖 ZIP 读写与校验：替代系统 zip / unzip，统一 macOS / Linux / Windows 打包行为。
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const LOCAL_SIGNATURE = 0x04034b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const EOCD_SIGNATURE = 0x06054b50;
const UTF8_FLAG = 0x0800;
const DEFAULT_DOS_DATE = 0x0021;
const DEFAULT_DOS_TIME = 0x0000;
const IGNORED_NAMES = new Set(['.DS_Store', '__MACOSX', '.git']);

const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i += 1) {
  let value = i;
  for (let bit = 0; bit < 8; bit += 1) value = (value & 1) ? (0xedb88320 ^ (value >>> 1)) : (value >>> 1);
  CRC_TABLE[i] = value >>> 0;
}

export function crc32(buffer) {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) crc = CRC_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

export function normalizeZipEntryName(name) {
  if (typeof name !== 'string' || !name || name.includes('\0') || name.includes('\\')) {
    throw new Error(`非法 ZIP 条目路径：${name}`);
  }
  if (name.startsWith('/') || /^[A-Za-z]:/.test(name)) throw new Error(`非法 ZIP 条目路径：${name}`);
  const isDirectory = name.endsWith('/');
  const body = isDirectory ? name.slice(0, -1) : name;
  const parts = body.split('/');
  if (!body || parts.some((part) => !part || part === '.' || part === '..')) {
    throw new Error(`非法 ZIP 条目路径：${name}`);
  }
  return name;
}

const UNIX_TYPE_MASK = 0o170000;
const UNIX_FILE_TYPE = 0o100000;
const UNIX_DIR_TYPE = 0o040000;
const UNIX_SYMLINK_TYPE = 0o120000;

function assertSupportedMode(mode, name, isDirectory) {
  if (!Number.isInteger(mode) || mode < 0 || mode > 0o177777) {
    throw new Error(`ZIP 条目权限无效：${name}`);
  }
  const type = mode & UNIX_TYPE_MASK;
  if (!type) return;
  const expected = isDirectory ? UNIX_DIR_TYPE : UNIX_FILE_TYPE;
  if (type === expected) return;
  if (type === UNIX_SYMLINK_TYPE) throw new Error(`ZIP 不接受符号链接：${name}`);
  throw new Error(`ZIP 不接受特殊文件：${name}`);
}

export function toDosDateTime(date = new Date(0)) {
  if (!(date instanceof Date) || Number.isNaN(date.getTime()) || date.getUTCFullYear() < 1980) {
    return { dosDate: DEFAULT_DOS_DATE, dosTime: DEFAULT_DOS_TIME };
  }
  const year = Math.min(date.getUTCFullYear(), 2107);
  const dosDate = ((year - 1980) << 9) | ((date.getUTCMonth() + 1) << 5) | date.getUTCDate();
  const dosTime = (date.getUTCHours() << 11) | (date.getUTCMinutes() << 5) | Math.floor(date.getUTCSeconds() / 2);
  return { dosDate, dosTime };
}

function compareNames(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function collectZipEntries(sourceDir, {
  prefix = '',
  filter,
  exclude = [],
} = {}) {
  const root = path.resolve(sourceDir);
  if (!fs.statSync(root).isDirectory()) throw new Error(`ZIP 源目录不存在：${sourceDir}`);
  const entries = [];
  const normalizedPrefix = prefix ? `${normalizeZipEntryName(prefix.replace(/\/+$/, ''))}/` : '';
  const excluded = new Set(exclude.map((item) => item.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '')));

  const walk = (absoluteDir, relativeDir) => {
    const children = fs.readdirSync(absoluteDir, { withFileTypes: true })
      .sort((a, b) => compareNames(a.name, b.name));
    for (const child of children) {
      if (IGNORED_NAMES.has(child.name) || child.name.endsWith('~')) continue;
      const relative = relativeDir ? `${relativeDir}/${child.name}` : child.name;
      if (excluded.has(relative) || filter?.(relative, child) === false) continue;
      const absolute = path.join(absoluteDir, child.name);
      const stat = fs.lstatSync(absolute);
      if (stat.isSymbolicLink()) throw new Error(`ZIP 不接受符号链接：${absolute}`);
      const zipName = `${normalizedPrefix}${relative}`;
      if (stat.isDirectory()) {
        entries.push({
          name: `${zipName}/`,
          data: Buffer.alloc(0),
          mode: 0o40755,
          isDirectory: true,
        });
        walk(absolute, relative);
      } else if (stat.isFile()) {
        const executable = Boolean(stat.mode & 0o111) || child.name.endsWith('.sh');
        entries.push({
          name: zipName,
          data: fs.readFileSync(absolute),
          mode: executable ? 0o100755 : 0o100644,
          isDirectory: false,
        });
      } else {
        throw new Error(`ZIP 不支持的文件类型：${absolute}`);
      }
    }
  };

  walk(root, '');
  entries.sort((a, b) => compareNames(a.name, b.name));
  return entries;
}

export function createZip(entries, { date, level = 6 } = {}) {
  if (!Array.isArray(entries) || entries.length === 0) throw new Error('ZIP 至少需要一个条目');
  if (entries.length > 0xffff) throw new Error('ZIP 条目数超出非 ZIP64 上限');
  const { dosDate, dosTime } = toDosDateTime(date);
  const seen = new Set();
  const normalized = entries.map((entry) => {
    const name = normalizeZipEntryName(entry.name);
    if (seen.has(name)) throw new Error(`ZIP 条目重复：${name}`);
    seen.add(name);
    const isDirectory = Boolean(entry.isDirectory ?? name.endsWith('/'));
    const data = isDirectory ? Buffer.alloc(0) : Buffer.from(entry.data ?? Buffer.alloc(0));
    if (data.length > 0xffffffff) throw new Error(`ZIP 单文件超出非 ZIP64 上限：${name}`);
    const mode = entry.mode ?? (isDirectory ? 0o40755 : 0o100644);
    assertSupportedMode(mode, name, isDirectory);
    return { name, nameBuffer: Buffer.from(name, 'utf8'), data, mode, isDirectory };
  }).sort((a, b) => compareNames(a.name, b.name));

  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of normalized) {
    const crc = crc32(entry.data);
    const useDeflate = !entry.isDirectory && entry.data.length > 0;
    const compressed = useDeflate ? zlib.deflateRawSync(entry.data, { level }) : entry.data;
    const method = useDeflate ? 8 : 0;
    const payload = useDeflate && compressed.length < entry.data.length ? compressed : entry.data;
    const actualMethod = payload === entry.data ? 0 : method;
    const externalAttrs = (((entry.mode & 0xffff) << 16) >>> 0) | (entry.isDirectory ? 0x10 : 0);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(LOCAL_SIGNATURE, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(UTF8_FLAG, 6);
    local.writeUInt16LE(actualMethod, 8);
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(entry.nameBuffer.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, entry.nameBuffer, payload);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(CENTRAL_SIGNATURE, 0);
    central.writeUInt16LE((3 << 8) | 20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(UTF8_FLAG, 8);
    central.writeUInt16LE(actualMethod, 10);
    central.writeUInt16LE(dosTime, 12);
    central.writeUInt16LE(dosDate, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(entry.nameBuffer.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(externalAttrs >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, entry.nameBuffer);

    offset += local.length + entry.nameBuffer.length + payload.length;
    if (offset > 0xffffffff) throw new Error('ZIP 总大小超出非 ZIP64 上限');
  }

  const centralDirectory = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(EOCD_SIGNATURE, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(normalized.length, 8);
  eocd.writeUInt16LE(normalized.length, 10);
  eocd.writeUInt32LE(centralDirectory.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...localParts, centralDirectory, eocd]);
}

function findEndOfCentralDirectory(bytes, view) {
  const minOffset = Math.max(0, bytes.length - 22 - 0xffff);
  for (let pos = bytes.length - 22; pos >= minOffset; pos -= 1) {
    if (view.getUint32(pos, true) !== EOCD_SIGNATURE) continue;
    const commentLength = view.getUint16(pos + 20, true);
    if (pos + 22 + commentLength !== bytes.length) continue;
    return {
      offset: pos,
      totalRecords: view.getUint16(pos + 10, true),
      cdSize: view.getUint32(pos + 12, true),
      cdOffset: view.getUint32(pos + 16, true),
    };
  }
  throw new Error('不是有效的 ZIP：缺少 EOCD 或尾部存在多余数据');
}

export function readZip(input, {
  maxTotalBytes = 1024 * 1024 * 1024,
  maxEntryBytes = 512 * 1024 * 1024,
} = {}) {
  const buffer = Buffer.isBuffer(input) ? input : Buffer.from(input);
  const bytes = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  if (bytes.length < 22) throw new Error('不是有效的 ZIP：文件过短');
  const eocd = findEndOfCentralDirectory(bytes, view);
  if (eocd.cdOffset + eocd.cdSize !== eocd.offset) throw new Error('ZIP central directory 尺寸或偏移不一致');

  const entries = new Map();
  const utf8 = new TextDecoder('utf-8', { fatal: true });
  const latin1 = new TextDecoder('latin1');
  let pos = eocd.cdOffset;
  let totalUncompressed = 0;

  for (let index = 0; index < eocd.totalRecords; index += 1) {
    if (pos + 46 > eocd.offset || view.getUint32(pos, true) !== CENTRAL_SIGNATURE) {
      throw new Error('ZIP central directory 记录损坏');
    }
    const versionMadeBy = view.getUint16(pos + 4, true);
    const flags = view.getUint16(pos + 8, true);
    const method = view.getUint16(pos + 10, true);
    const crc = view.getUint32(pos + 16, true);
    const compressedSize = view.getUint32(pos + 20, true);
    const uncompressedSize = view.getUint32(pos + 24, true);
    const nameLength = view.getUint16(pos + 28, true);
    const extraLength = view.getUint16(pos + 30, true);
    const commentLength = view.getUint16(pos + 32, true);
    const externalAttrs = view.getUint32(pos + 38, true);
    const localOffset = view.getUint32(pos + 42, true);
    const recordEnd = pos + 46 + nameLength + extraLength + commentLength;
    if (recordEnd > eocd.offset) throw new Error('ZIP central directory 记录越界');
    if (flags & 0x1) throw new Error('不支持加密的 ZIP 条目');
    if (method !== 0 && method !== 8) throw new Error(`不支持的 ZIP 压缩方式（method ${method}）`);
    if (method === 0 && compressedSize !== uncompressedSize) throw new Error('ZIP store 条目压缩前后尺寸不一致');

    const nameBytes = bytes.subarray(pos + 46, pos + 46 + nameLength);
    const name = normalizeZipEntryName((flags & UTF8_FLAG ? utf8 : latin1).decode(nameBytes));
    if (entries.has(name)) throw new Error(`ZIP 条目重复：${name}`);
    const isDirectory = name.endsWith('/');
    const rawUnixMode = (externalAttrs >>> 16) & 0xffff;
    const unixMode = ((versionMadeBy >> 8) === 3 || rawUnixMode) ? rawUnixMode : 0;
    if (unixMode) assertSupportedMode(unixMode, name, isDirectory);

    if (localOffset + 30 > eocd.cdOffset || view.getUint32(localOffset, true) !== LOCAL_SIGNATURE) {
      throw new Error(`ZIP local header 损坏：${name}`);
    }
    const localFlags = view.getUint16(localOffset + 6, true);
    const localMethod = view.getUint16(localOffset + 8, true);
    const localNameLength = view.getUint16(localOffset + 26, true);
    const localExtraLength = view.getUint16(localOffset + 28, true);
    if ((localFlags & 0x1) || localMethod !== method || localNameLength !== nameLength) {
      throw new Error(`ZIP local header 与 central directory 不一致：${name}`);
    }
    const localName = bytes.subarray(localOffset + 30, localOffset + 30 + localNameLength);
    if (localName.length !== nameBytes.length || !localName.every((byte, i) => byte === nameBytes[i])) {
      throw new Error(`ZIP 条目名不一致：${name}`);
    }
    if (!(flags & 0x8)) {
      const localCrc = view.getUint32(localOffset + 14, true);
      const localCompressed = view.getUint32(localOffset + 18, true);
      const localUncompressed = view.getUint32(localOffset + 22, true);
      if (localCrc !== crc || localCompressed !== compressedSize || localUncompressed !== uncompressedSize) {
        throw new Error(`ZIP local header 尺寸或 CRC 不一致：${name}`);
      }
    }

    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > eocd.cdOffset) throw new Error(`ZIP 条目数据越界：${name}`);
    if (uncompressedSize > maxEntryBytes) throw new Error(`ZIP 单文件解压超出限制：${name}`);
    totalUncompressed += uncompressedSize;
    if (totalUncompressed > maxTotalBytes) throw new Error('ZIP 总解压大小超出限制');

    const compressed = buffer.subarray(dataStart, dataEnd);
    const data = method === 8 ? zlib.inflateRawSync(compressed) : Buffer.from(compressed);
    if (data.length !== uncompressedSize) throw new Error(`ZIP 解压尺寸不一致：${name}`);
    if (crc32(data) !== crc) throw new Error(`ZIP CRC32 校验失败：${name}`);

    const mode = unixMode || (isDirectory ? 0o40755 : 0o100644);
    entries.set(name, { name, data, mode, isDirectory, method, crc });
    pos = recordEnd;
  }

  if (pos !== eocd.offset) throw new Error('ZIP central directory 末尾与 EOCD 不一致');
  if (entries.size === 0) throw new Error('ZIP 里没有条目');
  return entries;
}

export function writeZip(outputPath, entries, options) {
  const buffer = createZip(entries, options);
  readZip(buffer);
  const absolute = path.resolve(outputPath);
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  const temporary = `${absolute}.tmp-${process.pid}`;
  try {
    fs.writeFileSync(temporary, buffer);
    fs.rmSync(absolute, { force: true });
    fs.renameSync(temporary, absolute);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
  return absolute;
}

export function zipDirectory(sourceDir, outputPath, options = {}) {
  const entries = collectZipEntries(sourceDir, options);
  return writeZip(outputPath, entries, options);
}

export function formatZipListing(entries) {
  const rows = [...entries.values()]
    .filter((entry) => !entry.isDirectory)
    .map((entry) => `${String(entry.data.length).padStart(10)}  ${entry.name}`);
  const total = [...entries.values()].reduce((sum, entry) => sum + (entry.isDirectory ? 0 : entry.data.length), 0);
  rows.push(`${String(total).padStart(10)}  ${entries.size} entries`);
  return rows.join('\n');
}
