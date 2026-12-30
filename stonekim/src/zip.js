'use strict';

/**
 * 외부 라이브러리 없이 ZIP 파일을 만들어 응답으로 흘려보낸다.
 * 사진(JPG/PNG/HEIC)은 이미 압축된 파일이라 다시 압축하지 않고 그대로 담는다(store 방식).
 * 파일을 하나씩 읽어 보내므로 사진이 많아도 메모리를 크게 쓰지 않는다.
 */

const fs = require('node:fs');
const zlib = require('node:zlib');

const MAX_TOTAL_BYTES = 3.5 * 1024 * 1024 * 1024; // ZIP64 없이 담을 수 있는 한도보다 넉넉히 작게

function dosDateTime(date) {
  const d = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date();
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2);
  const day = ((Math.max(d.getFullYear(), 1980) - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  return { time, day };
}

/** 파일 이름에 쓸 수 없는 글자를 지우고 너무 긴 이름을 자른다. */
function safeName(text, fallback = '사진') {
  const cleaned = String(text || '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
  return cleaned || fallback;
}

/**
 * entries: [{ name: 'a/b.jpg', path: '/data/uploads/x.jpg', date?: Date }]
 * 없는 파일은 건너뛰고, 건너뛴 이름은 '읽지못한사진.txt' 로 함께 담는다.
 */
async function streamZip(res, entries, zipName) {
  const present = [];
  const missing = [];
  let total = 0;
  for (const e of entries) {
    try {
      const st = fs.statSync(e.path);
      if (!st.isFile()) throw new Error('not file');
      total += st.size;
      present.push(e);
    } catch {
      missing.push(e.name);
    }
  }
  if (total > MAX_TOTAL_BYTES || present.length > 60000) {
    res.writeHead(413, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('사진이 너무 많습니다. 기간을 나눠서 받아 주세요.');
    return;
  }

  res.writeHead(200, {
    'Content-Type': 'application/zip',
    'Content-Disposition': `attachment; filename="photos.zip"; filename*=UTF-8''${encodeURIComponent(zipName)}`,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });

  const write = (buf) =>
    new Promise((resolve) => {
      if (res.write(buf)) resolve();
      else res.once('drain', resolve);
    });

  const central = [];
  let offset = 0;

  const addFile = async (name, data, date) => {
    const nameBuf = Buffer.from(name, 'utf8');
    const crc = zlib.crc32(data) >>> 0;
    const { time, day } = dosDateTime(date);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // 필요한 버전
    local.writeUInt16LE(0x0800, 6); // 이름이 UTF-8 (한글 파일명)
    local.writeUInt16LE(0, 8); // store
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(day, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    await write(local);
    await write(nameBuf);
    await write(data);

    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0);
    cen.writeUInt16LE(20, 4);
    cen.writeUInt16LE(20, 6);
    cen.writeUInt16LE(0x0800, 8);
    cen.writeUInt16LE(0, 10);
    cen.writeUInt16LE(time, 12);
    cen.writeUInt16LE(day, 14);
    cen.writeUInt32LE(crc, 16);
    cen.writeUInt32LE(data.length, 20);
    cen.writeUInt32LE(data.length, 24);
    cen.writeUInt16LE(nameBuf.length, 28);
    cen.writeUInt16LE(0, 30);
    cen.writeUInt16LE(0, 32);
    cen.writeUInt16LE(0, 34);
    cen.writeUInt16LE(0, 36);
    cen.writeUInt32LE(0, 38);
    cen.writeUInt32LE(offset, 42);
    central.push(Buffer.concat([cen, nameBuf]));
    offset += local.length + nameBuf.length + data.length;
  };

  const used = new Set();
  const unique = (name) => {
    let n = name;
    let i = 2;
    while (used.has(n)) {
      const dot = name.lastIndexOf('.');
      n = dot > 0 ? `${name.slice(0, dot)} (${i})${name.slice(dot)}` : `${name} (${i})`;
      i++;
    }
    used.add(n);
    return n;
  };

  for (const e of present) {
    let data;
    try {
      data = await fs.promises.readFile(e.path);
    } catch {
      missing.push(e.name);
      continue;
    }
    await addFile(unique(e.name), data, e.date);
  }
  if (missing.length) {
    await addFile(unique('읽지못한사진.txt'), Buffer.from(`서버에서 찾지 못한 사진입니다.\r\n${missing.join('\r\n')}\r\n`, 'utf8'), new Date());
  }

  const cenBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(central.length, 8);
  end.writeUInt16LE(central.length, 10);
  end.writeUInt32LE(cenBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);
  await write(cenBuf);
  res.end(end);
}

module.exports = { streamZip, safeName };
