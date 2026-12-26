export interface ZipPreflightOptions {
  maxEntries?: number;
  maxTotalBytes?: number;
  maxXmlBytes?: number;
  maxEntryBytes?: number;
  maxRatio?: number;
  ratioMinBytes?: number;
}

export interface ZipPreflightResult {
  ok: boolean;
  code?: "limit" | "invalid";
  reason?: string;
  totalUncompressedBytes?: number;
}

interface EocdMetadata {
  entryCount: number;
  cdSize: number;
  cdOffset: number;
}

interface Zip64SizesRequest {
  uncompressed: boolean;
  compressed: boolean;
  diskStart: boolean;
  localOffset: boolean;
}

interface Zip64SizesResult {
  uncompressedSize?: number;
  compressedSize?: number;
  diskStart?: number;
  localOffset?: number;
}

const EOCD_MAGIC = 0x06054b50;
const CENTRAL_MAGIC = 0x02014b50;
const LOCAL_MAGIC = 0x04034b50;
const CD_SIGNATURE_MAGIC = 0x05054b50;
const ZIP64_EOCD_MAGIC = 0x06064b50;
const ZIP64_LOCATOR_MAGIC = 0x07064b50;
const ZIP64_EXTRA_ID = 0x0001;
const ZIP64_SENTINEL = 0xffffffff;
const ZIP64_COUNT_SENTINEL = 0xffff;
const MAX_EOCD_COMMENT = 65535;
const EOCD_SEARCH_WINDOW = MAX_EOCD_COMMENT + 22;
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

function invalid(reason: string, totalUncompressedBytes = 0): ZipPreflightResult {
  return { ok: false, code: "invalid", reason, totalUncompressedBytes };
}

function limit(reason: string, totalUncompressedBytes = 0): ZipPreflightResult {
  return { ok: false, code: "limit", reason, totalUncompressedBytes };
}

function toSafeNumber(value: bigint): number {
  return value > MAX_SAFE_BIGINT ? Number.MAX_SAFE_INTEGER : Number(value);
}

function isXmlOrRelsName(bytes: Uint8Array, start: number, length: number): boolean {
  if (length >= 4 && bytes[start + length - 4] === 0x2e) {
    const x = bytes[start + length - 3] | 0x20;
    const m = bytes[start + length - 2] | 0x20;
    const l = bytes[start + length - 1] | 0x20;
    if (x === 0x78 && m === 0x6d && l === 0x6c) return true;
  }
  if (length >= 5 && bytes[start + length - 5] === 0x2e) {
    const r = bytes[start + length - 4] | 0x20;
    const e = bytes[start + length - 3] | 0x20;
    const l = bytes[start + length - 2] | 0x20;
    const s = bytes[start + length - 1] | 0x20;
    return r === 0x72 && e === 0x65 && l === 0x6c && s === 0x73;
  }
  return false;
}

function readZip64Sizes(
  view: DataView,
  extraStart: number,
  extraLength: number,
  request: Zip64SizesRequest,
): Zip64SizesResult | null {
  const extraEnd = extraStart + extraLength;
  let offset = extraStart;
  while (offset + 4 <= extraEnd) {
    const headerId = view.getUint16(offset, true);
    const dataSize = view.getUint16(offset + 2, true);
    offset += 4;
    if (offset + dataSize > extraEnd) return null;
    if (headerId === ZIP64_EXTRA_ID) {
      const dataEnd = offset + dataSize;
      const result: Zip64SizesResult = {};
      let cursor = offset;
      const readNext = (): number | null => {
        if (cursor + 8 > dataEnd) return null;
        const value = toSafeNumber(view.getBigUint64(cursor, true));
        cursor += 8;
        return value;
      };
      if (request.uncompressed) {
        const value = readNext();
        if (value === null) return null;
        result.uncompressedSize = value;
      }
      if (request.compressed) {
        const value = readNext();
        if (value === null) return null;
        result.compressedSize = value;
      }
      if (request.diskStart) {
        if (cursor + 4 > dataEnd) return null;
        result.diskStart = view.getUint32(cursor, true);
        cursor += 4;
      }
      if (request.localOffset) {
        const value = readNext();
        if (value === null) return null;
        result.localOffset = value;
      }
      return result;
    }
    offset += dataSize;
  }
  return null;
}

function resolveEocdMetadata(view: DataView, bytes: Uint8Array, eocdOffset: number): EocdMetadata | null {
  const diskNumber = view.getUint16(eocdOffset + 4, true);
  const cdDisk = view.getUint16(eocdOffset + 6, true);
  if (diskNumber !== 0 || cdDisk !== 0) return null;

  const entryCountOnDisk16 = view.getUint16(eocdOffset + 8, true);
  const entryCount16 = view.getUint16(eocdOffset + 10, true);
  const cdSize32 = view.getUint32(eocdOffset + 12, true);
  const cdOffset32 = view.getUint32(eocdOffset + 16, true);

  if (
    entryCountOnDisk16 !== ZIP64_COUNT_SENTINEL
    && entryCount16 !== ZIP64_COUNT_SENTINEL
    && cdSize32 !== ZIP64_SENTINEL
    && cdOffset32 !== ZIP64_SENTINEL
  ) {
    return { entryCount: entryCount16, cdSize: cdSize32, cdOffset: cdOffset32 };
  }

  // SheetJS and other non-ZIP64 readers use the 16-bit count and 32-bit CD offset verbatim.
  if (entryCount16 === ZIP64_COUNT_SENTINEL || cdOffset32 === ZIP64_SENTINEL) return null;

  const locatorOffset = eocdOffset - 20;
  if (locatorOffset < 0 || view.getUint32(locatorOffset, true) !== ZIP64_LOCATOR_MAGIC) return null;
  if (view.getUint32(locatorOffset + 4, true) !== 0 || view.getUint32(locatorOffset + 16, true) !== 1) return null;
  const zip64EocdOffset = toSafeNumber(view.getBigUint64(locatorOffset + 8, true));
  if (
    zip64EocdOffset > locatorOffset
    || zip64EocdOffset > bytes.byteLength - 56
    || view.getUint32(zip64EocdOffset, true) !== ZIP64_EOCD_MAGIC
  ) {
    return null;
  }
  const recordSize = toSafeNumber(view.getBigUint64(zip64EocdOffset + 4, true));
  if (recordSize < 44 || zip64EocdOffset + 12 + recordSize > locatorOffset) return null;
  if (view.getUint32(zip64EocdOffset + 16, true) !== 0 || view.getUint32(zip64EocdOffset + 20, true) !== 0) return null;

  const entryCountOnDisk = toSafeNumber(view.getBigUint64(zip64EocdOffset + 24, true));
  const entryCount = toSafeNumber(view.getBigUint64(zip64EocdOffset + 32, true));
  const cdSize = toSafeNumber(view.getBigUint64(zip64EocdOffset + 40, true));
  const cdOffset = toSafeNumber(view.getBigUint64(zip64EocdOffset + 48, true));

  if (entryCountOnDisk !== entryCount) return null;
  if (entryCount16 !== ZIP64_COUNT_SENTINEL && entryCount16 !== entryCount) return null;
  if (cdSize32 !== ZIP64_SENTINEL && cdSize32 !== cdSize) return null;
  if (cdOffset32 !== ZIP64_SENTINEL && cdOffset32 !== cdOffset) return null;

  return { entryCount, cdSize, cdOffset };
}

function evaluateEocdCandidate(
  view: DataView,
  bytes: Uint8Array,
  eocdOffset: number,
  limits: Required<ZipPreflightOptions>,
): ZipPreflightResult {
  const metadata = resolveEocdMetadata(view, bytes, eocdOffset);
  if (!metadata) return invalid("ZIP multi-disk or ZIP64 end record is unsupported or invalid");
  const { entryCount, cdSize, cdOffset } = metadata;

  if (cdOffset > eocdOffset || cdSize > eocdOffset - cdOffset || cdOffset > bytes.byteLength || cdSize > bytes.byteLength - cdOffset) {
    return invalid("ZIP central directory is out of bounds");
  }
  if (entryCount > Math.floor(cdSize / 46)) {
    return invalid("ZIP entry count exceeds central directory capacity", 0);
  }

  const cdEnd = cdOffset + cdSize;
  const maxEntries = limits.maxEntries;
  const maxTotalBytes = limits.maxTotalBytes;
  const maxXmlBytes = limits.maxXmlBytes;
  const maxEntryBytes = limits.maxEntryBytes;
  const maxRatio = limits.maxRatio;
  const ratioMinBytes = limits.ratioMinBytes;

  let offset = cdOffset;
  let totalUncompressedBytes = 0;
  let firstLimit: ZipPreflightResult | undefined;

  if (entryCount > maxEntries) {
    firstLimit = limit(`ZIP entry count ${entryCount} exceeds limit ${maxEntries}`);
  }

  for (let index = 0; index < entryCount; index += 1) {
    if (offset + 46 > cdEnd || view.getUint32(offset, true) !== CENTRAL_MAGIC) {
      return invalid("Invalid ZIP central directory entry", totalUncompressedBytes);
    }

    const flags = view.getUint16(offset + 8, true);
    const compressedSize32 = view.getUint32(offset + 20, true);
    const uncompressedSize32 = view.getUint32(offset + 24, true);
    const diskStart16 = view.getUint16(offset + 34, true);
    const localOffset32 = view.getUint32(offset + 42, true);
    const nameLength = view.getUint16(offset + 28, true);
    const extraLength = view.getUint16(offset + 30, true);
    const commentLength = view.getUint16(offset + 32, true);
    const nameStart = offset + 46;
    const extraStart = nameStart + nameLength;
    const nextOffset = extraStart + extraLength + commentLength;
    if (nextOffset > cdEnd) {
      return invalid("ZIP central directory entry exceeds bounds", totalUncompressedBytes);
    }

    let compressedSize = compressedSize32;
    let uncompressedSize = uncompressedSize32;
    let diskStart = diskStart16;
    let localOffset = localOffset32;
    if (
      compressedSize32 === ZIP64_SENTINEL
      || uncompressedSize32 === ZIP64_SENTINEL
      || diskStart16 === ZIP64_COUNT_SENTINEL
      || localOffset32 === ZIP64_SENTINEL
    ) {
      const zip64 = readZip64Sizes(view, extraStart, extraLength, {
        uncompressed: uncompressedSize32 === ZIP64_SENTINEL,
        compressed: compressedSize32 === ZIP64_SENTINEL,
        diskStart: diskStart16 === ZIP64_COUNT_SENTINEL,
        localOffset: localOffset32 === ZIP64_SENTINEL,
      });
      if (!zip64) return invalid("ZIP entry ZIP64 extra field is missing or incomplete", totalUncompressedBytes);
      if (uncompressedSize32 === ZIP64_SENTINEL) uncompressedSize = zip64.uncompressedSize ?? uncompressedSize;
      if (compressedSize32 === ZIP64_SENTINEL) compressedSize = zip64.compressedSize ?? compressedSize;
      if (diskStart16 === ZIP64_COUNT_SENTINEL) diskStart = zip64.diskStart ?? diskStart;
      if (localOffset32 === ZIP64_SENTINEL) localOffset = zip64.localOffset ?? localOffset;
    }
    if (diskStart !== 0) return invalid("ZIP multi-disk entries are unsupported", totalUncompressedBytes);

    if (localOffset > bytes.byteLength - 30 || view.getUint32(localOffset, true) !== LOCAL_MAGIC) {
      return invalid("Invalid ZIP local file header", totalUncompressedBytes);
    }
    const localFlags = view.getUint16(localOffset + 6, true);
    const localNameLength = view.getUint16(localOffset + 26, true);
    const localExtraLength = view.getUint16(localOffset + 28, true);
    const localExtraStart = localOffset + 30 + localNameLength;
    const localDataStart = localExtraStart + localExtraLength;
    if (
      (localFlags & 8) !== (flags & 8)
      || localNameLength !== nameLength
      || localDataStart > bytes.byteLength
    ) {
      return invalid("ZIP local header mismatch", totalUncompressedBytes);
    }
    for (let b = 0; b < nameLength; b += 1) {
      if (bytes[localOffset + 30 + b] !== bytes[nameStart + b]) {
        return invalid("ZIP local header filename mismatch", totalUncompressedBytes);
      }
    }
    if (!(flags & 8)) {
      const localCompressed32 = view.getUint32(localOffset + 18, true);
      const localUncompressed32 = view.getUint32(localOffset + 22, true);
      let localCompressed = localCompressed32;
      let localUncompressed = localUncompressed32;
      if (localCompressed32 === ZIP64_SENTINEL || localUncompressed32 === ZIP64_SENTINEL) {
        const localZip64 = readZip64Sizes(view, localExtraStart, localExtraLength, {
          uncompressed: localUncompressed32 === ZIP64_SENTINEL,
          compressed: localCompressed32 === ZIP64_SENTINEL,
          diskStart: false,
          localOffset: false,
        });
        if (!localZip64) return invalid("ZIP local header ZIP64 extra field is missing or incomplete", totalUncompressedBytes);
        if (localUncompressed32 === ZIP64_SENTINEL) localUncompressed = localZip64.uncompressedSize ?? localUncompressed;
        if (localCompressed32 === ZIP64_SENTINEL) localCompressed = localZip64.compressedSize ?? localCompressed;
      }
      if (localCompressed !== compressedSize || localUncompressed !== uncompressedSize) {
        return invalid("ZIP local header size mismatch", totalUncompressedBytes);
      }
    }

    totalUncompressedBytes += uncompressedSize;
    if (!firstLimit) {
      if (totalUncompressedBytes > maxTotalBytes) {
        firstLimit = limit(`ZIP total uncompressed size exceeds ${maxTotalBytes} bytes`, totalUncompressedBytes);
      } else if (uncompressedSize > maxEntryBytes) {
        firstLimit = limit(`ZIP entry exceeds ${maxEntryBytes} bytes`, totalUncompressedBytes);
      } else if (isXmlOrRelsName(bytes, nameStart, nameLength) && uncompressedSize > maxXmlBytes) {
        firstLimit = limit(`ZIP XML entry exceeds ${maxXmlBytes} bytes`, totalUncompressedBytes);
      } else if (uncompressedSize + 1024 < compressedSize) {
        firstLimit = limit("ZIP declared uncompressed size is far smaller than compressed size", totalUncompressedBytes);
      } else if (maxRatio > 0 && uncompressedSize > ratioMinBytes) {
        const ratio = compressedSize === 0 ? Number.POSITIVE_INFINITY : uncompressedSize / compressedSize;
        if (ratio > maxRatio) firstLimit = limit(`ZIP entry compression ratio exceeds ${maxRatio}`, totalUncompressedBytes);
      }
    }

    offset = nextOffset;
  }

  if (offset < cdEnd && cdEnd - offset >= 6 && view.getUint32(offset, true) === CD_SIGNATURE_MAGIC) {
    const signatureLength = view.getUint16(offset + 4, true);
    if (offset + 6 + signatureLength === cdEnd) offset = cdEnd;
  }
  if (offset !== cdEnd) return invalid("ZIP central directory size mismatch", totalUncompressedBytes);
  if (firstLimit) return firstLimit;
  return { ok: true, totalUncompressedBytes };
}

export function checkZipArchiveLimits(bytes: Uint8Array, options: ZipPreflightOptions = {}): ZipPreflightResult {
  const maxTotalBytes = options.maxTotalBytes ?? 256 * 1024 * 1024;
  const limits: Required<ZipPreflightOptions> = {
    maxEntries: options.maxEntries ?? 10_000,
    maxTotalBytes,
    maxXmlBytes: options.maxXmlBytes ?? 32 * 1024 * 1024,
    maxEntryBytes: options.maxEntryBytes ?? maxTotalBytes,
    maxRatio: options.maxRatio ?? 200,
    ratioMinBytes: options.ratioMinBytes ?? 8 * 1024 * 1024,
  };

  if (bytes.byteLength < 22) return invalid("ZIP archive too small");

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // Match SheetJS parse_zip: it scans from byteLength - 4 down to 0 and uses the last signature only.
  let eocdOffset = -1;
  for (let i = bytes.byteLength - 4; i >= 0; i -= 1) {
    if (view.getUint32(i, true) === EOCD_MAGIC) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) return invalid("ZIP end of central directory not found");
  if (eocdOffset < bytes.byteLength - EOCD_SEARCH_WINDOW || eocdOffset + 22 > bytes.byteLength) {
    return invalid("ZIP end of central directory is out of range");
  }
  const commentLength = view.getUint16(eocdOffset + 20, true);
  if (eocdOffset + 22 + commentLength > bytes.byteLength) {
    return invalid("ZIP end of central directory comment exceeds archive bounds");
  }

  return evaluateEocdCandidate(view, bytes, eocdOffset, limits);
}
