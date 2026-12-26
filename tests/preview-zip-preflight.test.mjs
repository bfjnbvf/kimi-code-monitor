import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { crc32, deflateRawSync } from 'node:zlib';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';

function buildZipFixture(entries, { corruptMagic = false, cdOffsetOverride, entryCountOverride, zip64Central = false } = {}) {
  const localParts = [];
  const centralParts = [];
  let localOffset = 0;
  let totalUncompressed = 0;

  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const compressedSize = entry.compressedSize ?? entry.uncompressedSize;
    const uncompressedSize = entry.uncompressedSize;
    totalUncompressed += uncompressedSize;

    const flags = entry.flags ?? 0;
    const local = Buffer.alloc(30 + name.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(flags, 6);
    local.writeUInt32LE((flags & 8) ? 0 : (compressedSize >>> 0), 18);
    local.writeUInt32LE((flags & 8) ? 0 : (uncompressedSize >>> 0), 22);
    local.writeUInt16LE(name.length, 26);
    name.copy(local, 30);
    localParts.push(local);

    const central = Buffer.alloc(46 + name.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(flags, 8);
    central.writeUInt32LE(compressedSize >>> 0, 20);
    central.writeUInt32LE(uncompressedSize >>> 0, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(localOffset, 42);
    name.copy(central, 46);
    centralParts.push(central);

    const data = Buffer.alloc(Math.min(compressedSize, 4096));
    localParts.push(data);
    localOffset += local.length + data.length;
  }

  const centralDir = Buffer.concat(centralParts);
  if (corruptMagic && centralDir.length >= 4) centralDir.writeUInt32LE(0x12345678, 0);
  const cdOffset = cdOffsetOverride ?? localOffset;

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entryCountOverride ?? entries.length, 8);
  eocd.writeUInt16LE(entryCountOverride ?? entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(cdOffset, 16);

  if (zip64Central) {
    const fixed = Buffer.concat([Buffer.concat(localParts), centralDir]);
    const view = new DataView(fixed.buffer, fixed.byteOffset, fixed.byteLength);
    view.setUint32(localOffset + 24, 0xffffffff, true);
    return Buffer.concat([fixed, eocd]);
  }
  return Buffer.concat([...localParts, centralDir, eocd]);
}

async function loadModule(entryPoint) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kcm-zip-preflight-'));
  const outfile = path.join(directory, 'module.mjs');
  await build({
    entryPoints: [entryPoint],
    outfile,
    bundle: true,
    format: 'esm',
    platform: 'node',
    external: ['docxodus/core'],
    logLevel: 'silent',
  });
  const module = await import(pathToFileURL(outfile).href);
  return { module, cleanup: () => fs.rmSync(directory, { recursive: true, force: true }) };
}

test('ZIP 中央目录预检：正常包通过并返回累计解压大小', async () => {
  const { module, cleanup } = await loadModule('components/preview/src/zip-preflight.ts');
  try {
    const zip = buildZipFixture([
      { name: 'word/document.xml', uncompressedSize: 1024 * 1024, compressedSize: 4096 },
      { name: 'word/media/image1.png', uncompressedSize: 2 * 1024 * 1024, compressedSize: 2 * 1024 * 1024 },
    ]);
    const result = module.checkZipArchiveLimits(zip);
    assert.equal(result.ok, true);
    assert.equal(result.totalUncompressedBytes, 3 * 1024 * 1024);
    assert.equal(module.checkZipArchiveLimits(new Uint8Array([0x50, 0x4b, 0x03, 0x04])).ok, false);
  } finally {
    cleanup();
  }
});

test('ZIP 中央目录预检：拦截条目数、累计体积、XML 上限、压缩比与 ZIP64', async () => {
  const { module, cleanup } = await loadModule('components/preview/src/zip-preflight.ts');
  try {
    const many = buildZipFixture([
      { name: 'a.bin', uncompressedSize: 10 },
      { name: 'b.bin', uncompressedSize: 10 },
    ]);
    assert.equal(module.checkZipArchiveLimits(many, { maxEntries: 1 }).ok, false);

    const total = buildZipFixture([
      { name: 'a.bin', uncompressedSize: 40 * 1024 * 1024, compressedSize: 1024 * 1024 },
      { name: 'b.bin', uncompressedSize: 40 * 1024 * 1024, compressedSize: 1024 * 1024 },
    ]);
    const totalResult = module.checkZipArchiveLimits(total, { maxTotalBytes: 50 * 1024 * 1024 });
    assert.equal(totalResult.ok, false);
    assert.ok(totalResult.totalUncompressedBytes > 50 * 1024 * 1024);

    const xmlBomb = buildZipFixture([{ name: 'xl/worksheets/SHEET1.XML', uncompressedSize: 40 * 1024 * 1024, compressedSize: 8 * 1024 * 1024 }]);
    assert.equal(module.checkZipArchiveLimits(xmlBomb, { maxXmlBytes: 32 * 1024 * 1024 }).ok, false);
    const relsBomb = buildZipFixture([{ name: '_rels/.rels', uncompressedSize: 33 * 1024 * 1024, compressedSize: 20 * 1024 * 1024 }]);
    assert.equal(module.checkZipArchiveLimits(relsBomb).ok, false);

    const ratioBomb = buildZipFixture([{ name: 'word/document.xml', uncompressedSize: 9 * 1024 * 1024, compressedSize: 1024 }]);
    assert.equal(module.checkZipArchiveLimits(ratioBomb).ok, false);
    const smallHighRatio = buildZipFixture([{ name: 'word/document.xml', uncompressedSize: 2 * 1024 * 1024, compressedSize: 1024 }]);
    assert.equal(module.checkZipArchiveLimits(smallHighRatio).ok, true);

    assert.equal(module.checkZipArchiveLimits(buildZipFixture([{ name: 'big.bin', uncompressedSize: 16 * 1024 * 1024 }], { zip64Central: true })).ok, false);
    assert.equal(module.checkZipArchiveLimits(buildZipFixture([], { cdOffsetOverride: 0xffffffff })).ok, false);
    assert.equal(module.checkZipArchiveLimits(buildZipFixture([{ name: 'a.xml', uncompressedSize: 100 }], { corruptMagic: true })).ok, false);
    assert.equal(module.checkZipArchiveLimits(buildZipFixture([{ name: 'a.xml', uncompressedSize: 100 }], { entryCountOverride: 5 })).ok, false);
  } finally {
    cleanup();
  }
});

test('Excel 渲染接入：PK 头 zip 超限在 XLSX.read 前抛 DocumentSizeError', async () => {
  const dom = new JSDOM('<!DOCTYPE html><html><body><div id="host"></div></body></html>');
  const previousWindow = globalThis.window;
  const previousDocument = globalThis.document;
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  const { module, cleanup } = await loadModule('components/preview/src/renderers/excel.ts');
  try {
    const bombZip = buildZipFixture([{ name: 'xl/worksheets/sheet1.xml', uncompressedSize: 80 * 1024 * 1024, compressedSize: 1024 }]);
    await assert.rejects(
      module.renderExcel({ bytes: bombZip, host: dom.window.document.getElementById('host'), filePath: '/tmp/bomb.xlsx' }),
      (error) => error.name === 'DocumentSizeError' && !error.requiresConfirmation && error.archiveLimit === true,
    );
  } finally {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
    dom.window.close();
    cleanup();
  }
});


test('ZIP 预检加固：本地头文件名伪造、伪报 usz、数字签名记录与损坏分类', async () => {
  const { module, cleanup } = await loadModule('components/preview/src/zip-preflight.ts');
  try {
    const spoofed = Buffer.from(buildZipFixture([
      { name: 'b.png', uncompressedSize: 60 * 1024 * 1024, compressedSize: 8 * 1024 * 1024 },
    ]));
    const localHeaderPos = spoofed.indexOf(Buffer.from('b.png'));
    spoofed.write('a.xml', localHeaderPos, 'ascii');
    const spoofResult = module.checkZipArchiveLimits(spoofed, { maxXmlBytes: 32 * 1024 * 1024 });
    assert.equal(spoofResult.ok, false);
    assert.equal(spoofResult.code, 'invalid');

    const fakeUsize = buildZipFixture([
      { name: 'xl/media/fake.bin', uncompressedSize: 100, compressedSize: 4096, flags: 8 },
    ]);
    const fakeUsizeResult = module.checkZipArchiveLimits(fakeUsize);
    assert.equal(fakeUsizeResult.ok, false);
    assert.equal(fakeUsizeResult.code, 'limit');

    const broken = buildZipFixture([{ name: 'a.xml', uncompressedSize: 100 }], { corruptMagic: true });
    const brokenResult = module.checkZipArchiveLimits(broken);
    assert.equal(brokenResult.ok, false);
    assert.equal(brokenResult.code, 'invalid');

    const withSig = Buffer.from(buildZipFixture([{ name: 'word/document.xml', uncompressedSize: 1024, compressedSize: 128 }]));
    const sigData = Buffer.from('abcd');
    const sigRecord = Buffer.alloc(6 + sigData.length);
    sigRecord.writeUInt32LE(0x05054b50, 0);
    sigRecord.writeUInt16LE(sigData.length, 4);
    sigData.copy(sigRecord, 6);
    const eocdStart = withSig.length - 22;
    const cdSizeBefore = withSig.readUInt32LE(eocdStart + 12);
    withSig.writeUInt32LE(cdSizeBefore + sigRecord.length, eocdStart + 12);
    const sigZip = Buffer.concat([withSig.subarray(0, eocdStart), sigRecord, withSig.subarray(eocdStart)]);
    assert.equal(module.checkZipArchiveLimits(sigZip).ok, true, '中央目录末尾带 PK\\x05\\x05 数字签名记录应合法通过');
  } finally {
    cleanup();
  }
});

test('Excel 预检对齐 SheetJS 的 PK 头分派，损坏包抛普通错误保留重试路径', async () => {
  const dom = new JSDOM('<!DOCTYPE html><html><body><div id="host"></div></body></html>');
  const previousWindow = globalThis.window;
  const previousDocument = globalThis.document;
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  const { module, cleanup } = await loadModule('components/preview/src/renderers/excel.ts');
  try {
    const host = dom.window.document.getElementById('host');
    const prefixedZip = (() => {
      const entryName = 'xl/worksheets/sheet1.xml';
      const raw = buildZipFixture([{ name: entryName, uncompressedSize: 80 * 1024 * 1024, compressedSize: 4096 }]);
      const cdStart = raw.readUInt32LE(raw.length - 22 + 16);
      const prefix = Buffer.from([0x50, 0x4b, 0x07, 0x08, ...new Array(12).fill(0)]);
      const eocd = Buffer.from(raw.subarray(raw.length - 22));
      eocd.writeUInt32LE(cdStart + prefix.length, 16);
      const local = raw.subarray(0, cdStart);
      const central = Buffer.from(raw.subarray(cdStart, raw.length - 22));
      const centralView = new DataView(central.buffer, central.byteOffset, central.byteLength);
      centralView.setUint32(42, centralView.getUint32(42, true) + prefix.length, true);
      return Buffer.concat([prefix, local, central, eocd]);
    })();
    await assert.rejects(
      module.renderExcel({ bytes: prefixedZip, host, filePath: '/tmp/prefixed.xlsx' }),
      (error) => error.name === 'DocumentSizeError' && error.archiveLimit === true,
    );

    const corrupt = buildZipFixture([{ name: 'xl/worksheets/sheet1.xml', uncompressedSize: 100 }], { corruptMagic: true });
    await assert.rejects(
      module.renderExcel({ bytes: corrupt, host, filePath: '/tmp/corrupt.xlsx' }),
      (error) => error.name !== 'DocumentSizeError' && /结构损坏|corrupted or invalid/.test(error.message),
    );

    const { module: docxModule, cleanup: docxCleanup } = await loadModule('components/preview/src/renderers/docx.ts');
    try {
      await assert.rejects(
        docxModule.renderDocx({ bytes: new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3]), host, filePath: '/tmp/bad.docx' }),
        (error) => error.name !== 'DocumentSizeError' && /结构损坏|corrupted or invalid/.test(error.message),
      );
    } finally {
      docxCleanup();
    }
  } finally {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
    dom.window.close();
    cleanup();
  }
});


function u64le(value) {
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64LE(BigInt(value), 0);
  return buf;
}

function u32le(value) {
  const buf = Buffer.alloc(4);
  buf.writeUInt32LE(value, 0);
  return buf;
}

function extraField(id, data) {
  const buf = Buffer.alloc(4 + data.length);
  buf.writeUInt16LE(id, 0);
  buf.writeUInt16LE(data.length, 2);
  data.copy(buf, 4);
  return buf;
}

function buildCustomZip(entries, opts = {}) {
  let localOffset = 0;
  const localParts = [];
  const centralParts = [];
  for (const entry of entries) {
    const name = Buffer.from(entry.name ?? 'a.bin');
    const flags = entry.flags ?? 0;
    const compressedSize = entry.compressedSize ?? entry.uncompressedSize ?? 16;
    const uncompressedSize = entry.uncompressedSize ?? 16;
    const localExtra = entry.localExtra ?? Buffer.alloc(0);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(flags, 6);
    local.writeUInt32LE(entry.localCompressed32 ?? ((flags & 8) ? 0 : compressedSize), 18);
    local.writeUInt32LE(entry.localUncompressed32 ?? ((flags & 8) ? 0 : uncompressedSize), 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(localExtra.length, 28);
    const data = Buffer.alloc(entry.dataSize ?? 16);
    localParts.push(local, name, localExtra, data);

    const centralExtra = entry.centralExtra ?? Buffer.alloc(0);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(flags, 8);
    central.writeUInt32LE(entry.centralCompressed32 ?? compressedSize, 20);
    central.writeUInt32LE(entry.centralUncompressed32 ?? uncompressedSize, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(centralExtra.length, 30);
    central.writeUInt16LE(entry.diskStart32 ?? 0, 34);
    central.writeUInt32LE(entry.centralLocalOffset32 ?? localOffset, 42);
    centralParts.push(central, name, centralExtra);
    localOffset += local.length + name.length + localExtra.length + data.length;
  }

  const cdOffset = localOffset;
  const cd = Buffer.concat(centralParts);
  const cdSize = cd.length;
  const count = entries.length;
  const parts = [...localParts, cd];
  if (opts.zip64Eocd) {
    const z64Offset = cdOffset + cdSize;
    const z64 = Buffer.alloc(56);
    z64.writeUInt32LE(0x06064b50, 0);
    z64.writeBigUInt64LE(44n, 4);
    z64.writeBigUInt64LE(BigInt(count), 24);
    z64.writeBigUInt64LE(BigInt(count), 32);
    z64.writeBigUInt64LE(BigInt(cdSize), 40);
    z64.writeBigUInt64LE(BigInt(cdOffset), 48);
    const locator = Buffer.alloc(20);
    locator.writeUInt32LE(0x07064b50, 0);
    locator.writeBigUInt64LE(BigInt(z64Offset), 8);
    locator.writeUInt32LE(1, 16);
    parts.push(z64, locator);
  }

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(opts.entryCount16 ?? count, 8);
  eocd.writeUInt16LE(opts.entryCount16 ?? count, 10);
  eocd.writeUInt32LE(opts.cdSize32 ?? (opts.zip64Eocd ? 0xffffffff : cdSize), 12);
  eocd.writeUInt32LE(opts.cdOffset32 ?? cdOffset, 16);
  const comment = opts.comment ?? Buffer.alloc(0);
  eocd.writeUInt16LE(comment.length, 20);
  parts.push(eocd, comment);
  if (opts.trailing) parts.push(opts.trailing);
  return Buffer.concat(parts);
}

test('EOCD 尾部允许普通字节填充，最靠后伪 EOCD 签名拒绝且不回退（对齐解压器）', async () => {
  const { module, cleanup } = await loadModule('components/preview/src/zip-preflight.ts');
  try {
    const baseEntry = { name: 'word/document.xml', uncompressedSize: 1024, compressedSize: 128 };
    assert.equal(module.checkZipArchiveLimits(buildCustomZip([baseEntry], { trailing: Buffer.from('\n') })).ok, true);
    assert.equal(
      module.checkZipArchiveLimits(buildCustomZip([baseEntry], {
        comment: Buffer.from('hello comment'),
        trailing: Buffer.alloc(4096, 0x20),
      })).ok,
      true,
    );

    const fakeEocd = Buffer.alloc(22);
    fakeEocd.writeUInt32LE(0x06054b50, 0);
    fakeEocd.writeUInt32LE(0x7fffffff, 16);
    const withFake = buildCustomZip([baseEntry], { trailing: Buffer.concat([fakeEocd]) });
    const fakeResult = module.checkZipArchiveLimits(withFake);
    assert.equal(fakeResult.ok, false, '最靠后的伪 EOCD 签名被 SheetJS 采用，预检不得回退到较早真 EOCD');
    assert.equal(fakeResult.code, 'invalid');

    const cdMismatchFake = Buffer.from(fakeEocd);
    cdMismatchFake.writeUInt32LE(0, 16);
    cdMismatchFake.writeUInt32LE(10, 12);
    const withFakeInPadding = buildCustomZip([baseEntry], {
      trailing: Buffer.concat([Buffer.from('pad'), cdMismatchFake, Buffer.from('trailing')]),
    });
    assert.equal(module.checkZipArchiveLimits(withFakeInPadding).ok, false, '尾部填充内出现 PK\\x05\\x06 也不得回退真 EOCD');

    const badTrailer = module.checkZipArchiveLimits(buildCustomZip([baseEntry], { trailing: Buffer.alloc(65537, 0) }));
    assert.equal(badTrailer.ok, false);
    assert.equal(badTrailer.code, 'invalid');

    const bomb = buildCustomZip([{ name: 'bomb.xml', uncompressedSize: 40 * 1024 * 1024, compressedSize: 4096 }], {
      trailing: Buffer.from('\n'),
    });
    const bombResult = module.checkZipArchiveLimits(bomb);
    assert.equal(bombResult.ok, false);
    assert.equal(bombResult.code, 'limit');
  } finally {
    cleanup();
  }
});

function buildXlsxWithHiddenBombSheet() {
  const makeStoredOrDeflated = (name, content) => {
    const nameBuf = Buffer.from(name);
    const data = Buffer.isBuffer(content) ? content : Buffer.from(content);
    const comp = deflateRawSync(data);
    const crc = crc32(data);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(8, 8);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(comp.length, 18);
    lh.writeUInt32LE(data.length, 22);
    lh.writeUInt16LE(name.length, 26);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(8, 10);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(comp.length, 20);
    ch.writeUInt32LE(data.length, 24);
    ch.writeUInt16LE(name.length, 28);
    return { nameBuf, local: Buffer.concat([lh, nameBuf, comp]), centralHead: ch };
  };

  const ct = makeStoredOrDeflated('[Content_Types].xml', '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>');
  const rels = makeStoredOrDeflated('_rels/.rels', '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>');
  const wb = makeStoredOrDeflated('xl/workbook.xml', '<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>');
  const wbRels = makeStoredOrDeflated('xl/_rels/workbook.xml.rels', '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>');
  const cleanSheet = makeStoredOrDeflated('xl/worksheets/sheet1.xml', '<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>safe</t></is></c></row></sheetData></worksheet>');
  const realEntries = [ct, rels, wb, wbRels, cleanSheet];
  let offset = 0;
  for (const e of realEntries) {
    e.localOffset = offset;
    offset += e.local.length;
  }
  const realCd = Buffer.concat(realEntries.map((e) => {
    const head = Buffer.from(e.centralHead);
    head.writeUInt32LE(e.localOffset, 42);
    return Buffer.concat([head, e.nameBuf]);
  }));
  const realEocd = Buffer.alloc(22);
  realEocd.writeUInt32LE(0x06054b50, 0);
  realEocd.writeUInt16LE(realEntries.length, 8);
  realEocd.writeUInt16LE(realEntries.length, 10);
  realEocd.writeUInt32LE(realCd.length, 12);
  realEocd.writeUInt32LE(offset, 16);
  const baseZip = Buffer.concat([...realEntries.map((e) => e.local), realCd, realEocd]);

  const bigXml = Buffer.concat([
    Buffer.from('<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>'),
    Buffer.alloc(40 * 1024 * 1024, 0x61),
    Buffer.from('</t></is></c></row></sheetData></worksheet>'),
  ]);
  const bomb = makeStoredOrDeflated('xl/worksheets/sheet1.xml', bigXml);
  const bombLocalOffset = baseZip.length;
  const fakeCd = Buffer.concat(realEntries.map((e) => {
    const head = Buffer.from(e === cleanSheet ? bomb.centralHead : e.centralHead);
    head.writeUInt32LE(e === cleanSheet ? bombLocalOffset : e.localOffset, 42);
    return Buffer.concat([head, e.nameBuf]);
  }));
  const fakeCdStart = bombLocalOffset + bomb.local.length;
  return { fakeCd, fakeCdStart, prefix: Buffer.concat([baseZip, bomb.local]), count: realEntries.length };
}

test('P1 回归：末尾伪 EOCD（错误 cdSize 或正确 cdSize）不得绕过隐藏 XML 炸弹拦截', async () => {
  const { module, cleanup } = await loadModule('components/preview/src/zip-preflight.ts');
  const { module: excelModule, cleanup: excelCleanup } = await loadModule('components/preview/src/renderers/excel.ts');
  const dom = new JSDOM('<!DOCTYPE html><html><body><div id="host"></div></body></html>');
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  try {
    const fixture = buildXlsxWithHiddenBombSheet();
    assert.ok(fixture.prefix.length < 64 * 1024, '隐藏炸弹压缩后足够小，确保旧逻辑尾部窗口能看到真 EOCD');

    const makeAttack = (cdSizeDelta) => {
      const fakeEocd = Buffer.alloc(22);
      fakeEocd.writeUInt32LE(0x06054b50, 0);
      fakeEocd.writeUInt16LE(fixture.count, 8);
      fakeEocd.writeUInt16LE(fixture.count, 10);
      fakeEocd.writeUInt32LE(fixture.fakeCd.length + cdSizeDelta, 12);
      fakeEocd.writeUInt32LE(fixture.fakeCdStart, 16);
      return new Uint8Array(Buffer.concat([fixture.prefix, fixture.fakeCd, fakeEocd]));
    };

    const host = dom.window.document.getElementById('host');
    const wrongCdSize = makeAttack(-4);
    const checkWrong = module.checkZipArchiveLimits(wrongCdSize, { maxXmlBytes: 32 * 1024 * 1024, maxTotalBytes: 128 * 1024 * 1024 });
    assert.equal(checkWrong.ok, false);
    assert.equal(checkWrong.code, 'invalid');
    await assert.rejects(
      excelModule.renderExcel({ bytes: wrongCdSize, host, filePath: '/tmp/fake-eocd-wrong-cdsize.xlsx' }),
      (error) => error.name !== 'DocumentSizeError' && /结构损坏|corrupted or invalid/.test(error.message),
    );
    assert.equal(host.children.length, 0, '预检拒绝后 renderExcel 不应渲染任何内容');

    const exactCdSize = makeAttack(0);
    const checkExact = module.checkZipArchiveLimits(exactCdSize, { maxXmlBytes: 32 * 1024 * 1024, maxTotalBytes: 128 * 1024 * 1024 });
    assert.equal(checkExact.ok, false);
    assert.equal(checkExact.code, 'limit');
    assert.ok(checkExact.totalUncompressedBytes > 40 * 1024 * 1024);
    await assert.rejects(
      excelModule.renderExcel({ bytes: exactCdSize, host, filePath: '/tmp/fake-eocd-exact-cdsize.xlsx' }),
      (error) => error.name === 'DocumentSizeError' && error.archiveLimit === true,
    );
    assert.equal(host.children.length, 0);
  } finally {
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
    if (prevDocument === undefined) delete globalThis.document;
    else globalThis.document = prevDocument;
    dom.window.close();
    cleanup();
    excelCleanup();
  }
});

test('中央目录 ZIP64 extra 按序解析真实小尺寸并继续执行常规限制', async () => {
  const { module, cleanup } = await loadModule('components/preview/src/zip-preflight.ts');
  try {
    const bothSentinel = buildCustomZip([{
      name: 'tiny.bin',
      compressedSize: 5,
      uncompressedSize: 5,
      centralCompressed32: 0xffffffff,
      centralUncompressed32: 0xffffffff,
      centralExtra: extraField(0x0001, Buffer.concat([u64le(5), u64le(5)])),
    }]);
    const smallResult = module.checkZipArchiveLimits(bothSentinel);
    assert.deepEqual({ ok: smallResult.ok, total: smallResult.totalUncompressedBytes }, { ok: true, total: 5 });

    const compressedOnly = buildCustomZip([{
      name: 'only-c.bin',
      compressedSize: 5,
      uncompressedSize: 5,
      centralCompressed32: 0xffffffff,
      centralExtra: extraField(0x0001, u64le(5)),
    }]);
    assert.equal(module.checkZipArchiveLimits(compressedOnly).ok, true);

    const withOffset = buildCustomZip([{
      name: 'with-offset.bin',
      compressedSize: 5,
      uncompressedSize: 5,
      centralCompressed32: 0xffffffff,
      centralUncompressed32: 0xffffffff,
      centralLocalOffset32: 0xffffffff,
      centralExtra: extraField(0x0001, Buffer.concat([u64le(5), u64le(5), u64le(0)])),
    }]);
    assert.equal(module.checkZipArchiveLimits(withOffset).ok, true);

    const zip64EocdSmall = buildCustomZip([{ name: 'eocd64.bin', compressedSize: 5, uncompressedSize: 5 }], { zip64Eocd: true });
    const eocd64Result = module.checkZipArchiveLimits(zip64EocdSmall);
    assert.equal(eocd64Result.ok, true);
    assert.equal(eocd64Result.totalUncompressedBytes, 5);

    const bigReal = buildCustomZip([{
      name: 'real-big.xml',
      compressedSize: 4096,
      uncompressedSize: 80 * 1024 * 1024,
      centralCompressed32: 0xffffffff,
      centralUncompressed32: 0xffffffff,
      centralExtra: extraField(0x0001, Buffer.concat([u64le(80 * 1024 * 1024), u64le(4096)])),
    }]);
    const bigResult = module.checkZipArchiveLimits(bigReal);
    assert.equal(bigResult.ok, false);
    assert.equal(bigResult.code, 'limit');
    assert.equal(bigResult.totalUncompressedBytes, 80 * 1024 * 1024);

    const truncated = buildCustomZip([{
      name: 'bad64.bin',
      centralCompressed32: 0xffffffff,
      centralUncompressed32: 0xffffffff,
      centralExtra: extraField(0x0001, u64le(5)),
    }]);
    const truncatedResult = module.checkZipArchiveLimits(truncated);
    assert.equal(truncatedResult.ok, false);
    assert.equal(truncatedResult.code, 'invalid');
  } finally {
    cleanup();
  }
});

test('EOCD 与 ZIP64 EOCD 的 32 位字段和 SheetJS 读取口径一致', async () => {
  const { module, cleanup } = await loadModule('components/preview/src/zip-preflight.ts');
  try {
    const entry = { name: 'a.bin', compressedSize: 5, uncompressedSize: 5 };
    assert.equal(module.checkZipArchiveLimits(buildCustomZip([entry], { zip64Eocd: true, entryCount16: 0xffff })).ok, false);
    assert.equal(module.checkZipArchiveLimits(buildCustomZip([entry], { zip64Eocd: true, cdOffset32: 0xffffffff })).ok, false);
    assert.equal(module.checkZipArchiveLimits(buildCustomZip([entry], { entryCount16: 0xffff })).ok, false);
  } finally {
    cleanup();
  }
});

test('中央目录 ZIP64 extra 按序解析 diskStartNumber 并拒绝多磁盘与非零盘号', async () => {
  const { module, cleanup } = await loadModule('components/preview/src/zip-preflight.ts');
  try {
    const allFour = buildCustomZip([{
      name: 'four.bin',
      compressedSize: 5,
      uncompressedSize: 5,
      centralCompressed32: 0xffffffff,
      centralUncompressed32: 0xffffffff,
      centralLocalOffset32: 0xffffffff,
      diskStart32: 0xffff,
      centralExtra: extraField(0x0001, Buffer.concat([u64le(5), u64le(5), u32le(0), u64le(0)])),
    }]);
    const fourResult = module.checkZipArchiveLimits(allFour);
    assert.deepEqual({ ok: fourResult.ok, total: fourResult.totalUncompressedBytes }, { ok: true, total: 5 });

    const uncompressedAndDisk = buildCustomZip([{
      name: 'u-disk.bin',
      compressedSize: 5,
      uncompressedSize: 5,
      centralUncompressed32: 0xffffffff,
      diskStart32: 0xffff,
      centralExtra: extraField(0x0001, Buffer.concat([u64le(5), u32le(0)])),
    }]);
    assert.equal(module.checkZipArchiveLimits(uncompressedAndDisk).ok, true);

    const diskOnly = buildCustomZip([{
      name: 'disk-only.bin',
      compressedSize: 5,
      uncompressedSize: 5,
      diskStart32: 0xffff,
      centralExtra: extraField(0x0001, u32le(0)),
    }]);
    assert.equal(module.checkZipArchiveLimits(diskOnly).ok, true);

    const nonzeroZip64Disk = buildCustomZip([{
      name: 'disk2.bin',
      compressedSize: 5,
      uncompressedSize: 5,
      diskStart32: 0xffff,
      centralExtra: extraField(0x0001, u32le(2)),
    }]);
    assert.equal(module.checkZipArchiveLimits(nonzeroZip64Disk).code, 'invalid');

    const plainNonzeroDisk = buildCustomZip([{
      name: 'plain-disk.bin',
      compressedSize: 5,
      uncompressedSize: 5,
      diskStart32: 3,
    }]);
    assert.equal(module.checkZipArchiveLimits(plainNonzeroDisk).code, 'invalid');

    const missingDiskInExtra = buildCustomZip([{
      name: 'missing-disk.bin',
      compressedSize: 5,
      uncompressedSize: 5,
      diskStart32: 0xffff,
      centralExtra: extraField(0x0001, Buffer.alloc(0)),
    }]);
    assert.equal(module.checkZipArchiveLimits(missingDiskInExtra).code, 'invalid');
  } finally {
    cleanup();
  }
});

test('本地头 ZIP64 extra 尺寸与中央目录真实尺寸比对，兼容 data descriptor', async () => {
  const { module, cleanup } = await loadModule('components/preview/src/zip-preflight.ts');
  try {
    const localZip64 = buildCustomZip([{
      name: 'local64.bin',
      compressedSize: 5,
      uncompressedSize: 5,
      localCompressed32: 0xffffffff,
      localUncompressed32: 0xffffffff,
      localExtra: extraField(0x0001, Buffer.concat([u64le(5), u64le(5)])),
    }]);
    assert.equal(module.checkZipArchiveLimits(localZip64).ok, true);

    const localPartial = buildCustomZip([{
      name: 'partial64.bin',
      compressedSize: 5,
      uncompressedSize: 5,
      localUncompressed32: 0xffffffff,
      localExtra: extraField(0x0001, u64le(5)),
    }]);
    assert.equal(module.checkZipArchiveLimits(localPartial).ok, true);

    const mismatch = buildCustomZip([{
      name: 'mismatch64.bin',
      compressedSize: 5,
      uncompressedSize: 5,
      localCompressed32: 0xffffffff,
      localUncompressed32: 0xffffffff,
      localExtra: extraField(0x0001, Buffer.concat([u64le(6), u64le(5)])),
    }]);
    const mismatchResult = module.checkZipArchiveLimits(mismatch);
    assert.equal(mismatchResult.ok, false);
    assert.equal(mismatchResult.code, 'invalid');

    const missingLocalExtra = buildCustomZip([{
      name: 'missing64.bin',
      compressedSize: 5,
      uncompressedSize: 5,
      localUncompressed32: 0xffffffff,
    }]);
    assert.equal(module.checkZipArchiveLimits(missingLocalExtra).code, 'invalid');

    const descriptor = buildCustomZip([{
      name: 'dd.bin',
      flags: 8,
      compressedSize: 5,
      uncompressedSize: 5,
      localCompressed32: 0xffffffff,
      localUncompressed32: 0xffffffff,
    }]);
    assert.equal(module.checkZipArchiveLimits(descriptor).ok, true);
  } finally {
    cleanup();
  }
});

async function loadIndexModule(testState) {
  const srcDir = path.resolve('components/preview/src');
  const stubs = {
    './file-loader': `
      import { DocumentSizeError } from ${JSON.stringify(path.join(srcDir, 'document-size-error.ts'))};
      globalThis.__previewTest.DocumentSizeError = DocumentSizeError;
      export { DocumentSizeError };
      export function assertDocumentPreviewAllowed() {}
      export function confirmLargeFile(p) { globalThis.__previewTest.confirmed.push(p); }
      export function getCachedBytes() { return undefined; }
      export function installFetchInterceptor() {}
      export async function loadBytes() { return new Uint8Array([1, 2, 3]); }
      export function normalizePath(p) { return p; }
      export async function refreshBytes(p) { return globalThis.__previewTest.refreshBytes(p); }
      export function releaseMediaUrl() {}
    `,
    './history': `
      export async function digestHex() { return "hash"; }
      export async function listSnapshots() { return []; }
      export async function loadSnapshotBytes() { return null; }
      export async function saveSnapshot() {}
    `,
    './open-in-app': `
      export async function openWithApp(app, p) { globalThis.__previewTest.opened.push([app, p]); return { ok: true }; }
    `,
    './renderers/docx': `
      export async function renderDocx({ host }) { host.textContent = 'initial-render'; }
      export function disposePaginatedHtml() {}
      export function getDocxZoomMode() { return "fit-width"; }
      export function repaginateDocx() {}
      export function setDocxZoom() {}
    `,
    './renderers/diff': `
      export async function renderDocxDiff(options) { return globalThis.__previewTest.renderDocxDiff(options); }
    `,
    './renderers/doc': 'export async function renderDoc() {}',
    './renderers/excel': 'export async function renderExcel() {}',
    './renderers/media': 'export async function renderMedia() {}',
    './ui/dock': `
      export class PreviewDock {
        constructor(panel, state, handlers) {
          this.element = document.createElement("div");
          this.element.className = "kfp-dock-stub";
          panel.appendChild(this.element);
          this.state = state;
          this.handlers = handlers;
          globalThis.__previewTest.docks.push(this);
        }
        update(state, handlers) { this.state = state; this.handlers = handlers; }
        setState(patch) { Object.assign(this.state, patch); }
        setZoom() {}
        fit() {}
        refreshLabels() {}
        destroy() { this.element.remove(); }
        showHistoryPopover() { return Promise.resolve(); }
      }
    `,
    './styles.css': 'export default "";',
  };

  globalThis.__previewTest = testState;
  const plugin = {
    name: 'preview-index-test-stubs',
    setup(buildApi) {
      buildApi.onResolve({ filter: /^\.\// }, (args) => {
        if (args.importer.endsWith(`${path.sep}preview${path.sep}src${path.sep}index.ts`) && args.path in stubs) {
          return { path: args.path, namespace: 'preview-index-test' };
        }
        return undefined;
      });
      buildApi.onLoad({ filter: /.*/, namespace: 'preview-index-test' }, (args) => ({
        contents: stubs[args.path],
        loader: 'ts',
        resolveDir: srcDir,
      }));
    },
  };

  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kcm-preview-index-'));
  const outfile = path.join(directory, 'index.mjs');
  await build({
    entryPoints: [path.join(srcDir, 'index.ts')],
    outfile,
    bundle: true,
    format: 'esm',
    platform: 'browser',
    plugins: [plugin],
    logLevel: 'silent',
  });
  return { module: await import(pathToFileURL(outfile).href), cleanup: () => fs.rmSync(directory, { recursive: true, force: true }) };
}

async function waitFor(check, label, timeoutMs = 2000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

test('runDiff 对 DocumentSizeError 展示本地化提示与对应操作，不显示内部英文 message 或无效重试', async () => {
  const dom = new JSDOM('<!doctype html><html lang="zh-CN"><body><div class="file-preview"><div class="panel-file-head"><span title="/workspace/sample.docx">sample.docx</span></div><div class="fp-body">native</div></div></body></html>', {
    url: 'https://example.test/',
    pretendToBeVisual: true,
  });
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    Element: globalThis.Element,
    Node: globalThis.Node,
    MutationObserver: globalThis.MutationObserver,
    ResizeObserver: globalThis.ResizeObserver,
    requestAnimationFrame: globalThis.requestAnimationFrame,
  };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.HTMLElement = dom.window.HTMLElement;
  globalThis.Element = dom.window.Element;
  globalThis.Node = dom.window.Node;
  globalThis.MutationObserver = class { observe() {} disconnect() {} takeRecords() { return []; } };
  globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  globalThis.requestAnimationFrame = (cb) => setTimeout(() => cb(Date.now()), 0);
  dom.window.MutationObserver = globalThis.MutationObserver;
  dom.window.ResizeObserver = globalThis.ResizeObserver;
  dom.window.requestAnimationFrame = globalThis.requestAnimationFrame;

  let refreshCalls = 0;
  let refreshImpl = async () => new Uint8Array([1, 2, 3]);
  const testState = {
    docks: [],
    confirmed: [],
    opened: [],
    refreshBytes: async (p) => {
      refreshCalls += 1;
      return refreshImpl(p);
    },
    renderDocxDiff: async (options) => {
      options.host.textContent = 'diff-rendered';
      return { insCount: 1, delCount: 0, exportDocx() {} };
    },
  };

  let cleanupModule = () => {};
  try {
    const loaded = await loadIndexModule(testState);
    cleanupModule = loaded.cleanup;
    const { DocumentSizeError } = testState;

    await waitFor(() => testState.docks.length > 0 && document.querySelector('.kfp-content'), 'preview mount');
    const dock = testState.docks[0];
    const host = document.querySelector('.kfp-docx-body');
    const runCompare = () => dock.handlers.onCompareWith(new Uint8Array([7]), 1, 'base');
    const statusText = () => host.querySelector('.kfp-content .kfp-status')?.textContent ?? '';
    const buttons = () => Array.from(host.querySelectorAll('.kfp-content button')).map((b) => b.textContent);

    testState.renderDocxDiff = async () => {
      throw new DocumentSizeError(64 * 1024 * 1024, false, true);
    };
    await runCompare();
    assert.match(statusText(), /解压后的体积或条目超出安全预览限制/);
    assert.doesNotMatch(statusText(), /archive exceeds preview limits|diffFailed/);
    assert.deepEqual(buttons(), ['用默认应用打开']);
    assert.ok(host.querySelector('.kfp-content .kfp-status'), '提示应展示在 .kfp-content 容器内');

    refreshImpl = async () => { throw new DocumentSizeError(50 * 1024 * 1024 + 1, false, false); };
    await runCompare();
    assert.match(statusText(), /50\.0 MB/);
    assert.match(statusText(), /超过 50 MB 预览上限/);
    assert.doesNotMatch(statusText(), /document exceeds preview limit/);
    assert.deepEqual(buttons(), ['用默认应用打开']);

    const refreshBeforeConfirm = refreshCalls;
    let rejectForConfirmOnce = true;
    refreshImpl = async () => {
      if (rejectForConfirmOnce) {
        rejectForConfirmOnce = false;
        throw new DocumentSizeError(12 * 1024 * 1024, true, false);
      }
      return new Uint8Array([4, 5, 6]);
    };
    testState.renderDocxDiff = async (options) => {
      options.host.textContent = 'diff-rendered';
      return { insCount: 2, delCount: 1, exportDocx() {} };
    };
    await runCompare();
    assert.match(statusText(), /12\.0 MB/);
    assert.match(statusText(), /自动预览阈值/);
    assert.deepEqual(buttons(), ['仍要预览', '用默认应用打开']);

    const confirmButton = Array.from(host.querySelectorAll('.kfp-content button')).find((b) => b.textContent === '仍要预览');
    confirmButton.click();
    await waitFor(() => host.querySelector('.kfp-content')?.textContent === 'diff-rendered', 'confirmed diff retry');
    assert.deepEqual(testState.confirmed, ['/workspace/sample.docx']);
    assert.equal(refreshCalls, refreshBeforeConfirm + 2);

    testState.renderDocxDiff = async () => { throw new Error('engine exploded'); };
    await runCompare();
    assert.match(statusText(), /engine exploded/);
    assert.ok(buttons().includes('重试'), '普通引擎错误仍保留重试按钮');

    const openButton = Array.from(host.querySelectorAll('.kfp-content button')).find((b) => b.textContent === '用默认应用打开');
    assert.equal(openButton, undefined);
  } finally {
    cleanupModule();
    for (const [key, value] of Object.entries(prev)) {
      if (value === undefined) delete globalThis[key];
      else globalThis[key] = value;
    }
    delete globalThis.__previewTest;
    dom.window.close();
  }
});
