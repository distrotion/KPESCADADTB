// Block-read poll helper — groups contiguous tags into a single read request per area/FC
// MC 3E: up to 960 word/request  ·  FINS: up to 998 word/request  ·  Modbus FC3/FC4: up to 125 register/request
// Returns { blocks, solo } where solo goes through per-tag reads (INDEX, MULTI_BIT MC bit-area, etc.)

const modbusCodec = require('./modbusCodec');

const MC_MAX_WORDS    = 960;
const FINS_MAX_WORDS  = 998;
const MODBUS_MAX_REGS = 125;
const DEFAULT_GAP     = 8; // max "dead" words between adjacent tags before starting a new block

// Number of words a tag occupies (word-level protocols)
function tagMcWordCount(tag) {
  const dt = (tag.dataType || 'INT16').toUpperCase();
  if (dt === 'STRING' || dt === 'ASCII') return Math.max(1, Math.min(parseInt(tag.words) || 4, 120));
  if (['INT32','UINT32','FLOAT32','REAL'].includes(dt)) return 2;
  if (['INT64','UINT64','FLOAT64','DOUBLE','LREAL'].includes(dt)) return 4;
  return 1;
}
function tagFinsWordCount(tag) {
  const dt = (tag.dataType || 'INT16').toUpperCase();
  if (dt === 'BOOL' || dt === 'BIT') return 1;
  if (dt === 'STRING' || dt === 'ASCII') return Math.max(1, Math.min(parseInt(tag.words) || 4, 120));
  if (['INT32','UINT32','FLOAT32','REAL'].includes(dt)) return 2;
  if (['INT64','UINT64','FLOAT64','DOUBLE','LREAL'].includes(dt)) return 4;
  return 1;
}
function tagModbusWordCount(tag) {
  const dt = (tag.dataType || 'INT16').toUpperCase();
  if (['INT32','UINT32','FLOAT32','REAL'].includes(dt)) return 2;
  if (['INT64','UINT64','FLOAT64','DOUBLE','LREAL'].includes(dt)) return 4;
  return 1;
}

// ─── MC ──────────────────────────────────────────────────────────────────────

// Bit-area device codes: a tag there is one bit (the driver's readTag always does a single-bit read)
const MC_BIT_AREAS = new Set(['M','X','Y','B','F','L','S','V']);
// X/Y and B are hex on Mitsubishi and the driver parses decimal (hub #388, still open). A block sends the
//   very same device numbers as the single-bit read, 16 at a time, so grouping keeps whatever a tag reads today.
const MC_BIT_SOLO_AREAS = new Set();

// Bit tags read in word units: one word = 16 bits, the request starts on a multiple of 16 and the bit is
//   picked locally. Same device numbers as the single-bit read, so a tag reads the same bit either way.
function groupMcBitBlocks(bitItems, gap) {
  bitItems.sort((a, b) => a.dc < b.dc ? -1 : a.dc > b.dc ? 1 : a.n - b.n);
  const blocks = [];
  let cur = null;
  for (const it of bitItems) {
    const w = Math.floor(it.n / 16);
    const curEndWord = cur ? cur.wStart + cur.total : -Infinity;
    if (!cur || cur.dc !== it.dc || w - curEndWord > gap || w + 1 - cur.wStart > MC_MAX_WORDS) {
      cur = { dc: it.dc, wStart: w, start: w * 16, total: 1, bitArea: true, items: [] };
      blocks.push(cur);
    }
    cur.total = Math.max(cur.total, w - cur.wStart + 1);
    cur.items.push({ tag: it.tag, offset: w - cur.wStart, wc: 1, bit: it.n % 16 });
  }
  for (const b of blocks) delete b.wStart;
  return blocks;
}

function groupMcBlocks(tags, gap = DEFAULT_GAP) {
  const solo = [];
  const blockable = [];
  const bitItems = [];

  for (const tag of tags) {
    const dt = (tag.dataType || 'INT16').toUpperCase();
    // INDEX and MULTI_BIT need per-tag reads (runtime address / different sub-command)
    if (dt === 'INDEX' || dt === 'MULTI_BIT') { solo.push(tag); continue; }
    const m = String(tag.address || '').match(/^([A-Za-z]+)(\d+)$/);
    if (!m) { solo.push(tag); continue; }
    const dc = m[1].toUpperCase();
    if (MC_BIT_AREAS.has(dc)) {
      if (MC_BIT_SOLO_AREAS.has(dc)) solo.push(tag);
      else bitItems.push({ tag, dc, n: parseInt(m[2], 10) });
      continue;
    }
    const addr = parseInt(m[2], 10);
    const wc = tagMcWordCount(tag);
    blockable.push({ tag, dc, addr, wc });
  }

  // Sort by device-code area, then address
  blockable.sort((a, b) => a.dc < b.dc ? -1 : a.dc > b.dc ? 1 : a.addr - b.addr);

  const blocks = [];
  let cur = null;
  for (const item of blockable) {
    const curEnd = cur ? cur.start + cur.total : -Infinity;
    if (!cur || cur.dc !== item.dc || item.addr - curEnd > gap || item.addr + item.wc - cur.start > MC_MAX_WORDS) {
      cur = { dc: item.dc, start: item.addr, total: item.wc, items: [{ tag: item.tag, offset: 0, wc: item.wc }] };
      blocks.push(cur);
    } else {
      const offset = item.addr - cur.start;
      cur.total = Math.max(cur.total, offset + item.wc);
      cur.items.push({ tag: item.tag, offset, wc: item.wc });
    }
  }
  return { blocks: blocks.concat(groupMcBitBlocks(bitItems, gap)), solo };
}

// One bit out of a word-unit read of a bit area (bit 0 = the lowest device number of that word)
function decodeMcBit(words, offset, bit) {
  if (offset >= words.length) return null;
  return (words[offset] >> bit) & 1;
}

// Decode a tag's value from a flat UINT16[] word array returned by MC readBlock
// words[] is LE (Mitsubishi raw); offset = tag.address - block.start
function decodeMcWords(tag, words, offset) {
  const dt = (tag.dataType || 'INT16').toUpperCase();
  const wc = tagMcWordCount(tag);
  if (offset + wc > words.length) return null;

  if (dt === 'STRING' || dt === 'ASCII') {
    const buf = Buffer.alloc(wc * 2);
    for (let i = 0; i < wc; i++) buf.writeUInt16LE(words[offset + i] & 0xFFFF, i * 2);
    return buf.toString('latin1').replace(/\0+$/, '').replace(/\s+$/, '');
  }

  let buf = Buffer.alloc(wc * 2);
  for (let i = 0; i < wc; i++) buf.writeUInt16LE(words[offset + i] & 0xFFFF, i * 2);
  if (tag.wordSwap && wc > 1) {
    const sw = Buffer.alloc(wc * 2);
    for (let i = 0; i < wc; i++) buf.copy(sw, (wc - 1 - i) * 2, i * 2, i * 2 + 2);
    buf = sw;
  }

  let val;
  switch (dt) {
    case 'INT16':              val = buf.readInt16LE(0); break;
    case 'UINT16':             val = buf.readUInt16LE(0); break;
    case 'INT32':              val = buf.readInt32LE(0); break;
    case 'UINT32':             val = buf.readUInt32LE(0); break;
    case 'FLOAT32': case 'REAL': val = buf.readFloatLE(0); break;
    case 'INT64':              val = Number(buf.readBigInt64LE(0)); break;
    case 'UINT64':             val = Number(buf.readBigUInt64LE(0)); break;
    case 'FLOAT64': case 'DOUBLE': case 'LREAL': val = buf.readDoubleLE(0); break;
    default:                   val = buf.readUInt16LE(0);
  }
  if (tag.scale) val = val * tag.scale;
  if (typeof val === 'number' && !Number.isInteger(val)) val = Math.round(val * 1e6) / 1e6;
  return val;
}

// ─── FINS ─────────────────────────────────────────────────────────────────────

function parseFinsWord(tag) {
  const s = String(tag.address || '').replace(/[A-Za-z]/g, '');
  if (s.includes('.')) {
    const [w, b] = s.split('.');
    return { word: parseInt(w, 10) || 0, bit: parseInt(b, 10) };
  }
  return { word: parseInt(s, 10) || 0, bit: null };
}

function groupFinsBlocks(tags, gap = DEFAULT_GAP) {
  const solo = [];
  const blockable = [];

  for (const tag of tags) {
    const dt = (tag.dataType || 'INT16').toUpperCase();
    if (dt === 'INDEX' || dt === 'MULTI_BIT') { solo.push(tag); continue; }
    const { word } = parseFinsWord(tag);
    if (!Number.isFinite(word)) { solo.push(tag); continue; }
    const area = (tag.area || 'DM').toUpperCase();
    const wc = tagFinsWordCount(tag);
    blockable.push({ tag, area, word, wc });
  }

  blockable.sort((a, b) => a.area < b.area ? -1 : a.area > b.area ? 1 : a.word - b.word);

  const blocks = [];
  let cur = null;
  for (const item of blockable) {
    const curEnd = cur ? cur.start + cur.total : -Infinity;
    if (!cur || cur.area !== item.area || item.word - curEnd > gap || item.word + item.wc - cur.start > FINS_MAX_WORDS) {
      cur = { area: item.area, start: item.word, total: item.wc, items: [{ tag: item.tag, offset: 0, wc: item.wc }] };
      blocks.push(cur);
    } else {
      const offset = item.word - cur.start;
      cur.total = Math.max(cur.total, offset + item.wc);
      cur.items.push({ tag: item.tag, offset, wc: item.wc });
    }
  }
  return { blocks, solo };
}

// Decode a tag's value from a flat UINT16[] word array returned by FINS readBlock
// words[] values are raw 16-bit (each = one FINS word, already big-endian decoded by _readWords)
function decodeFinsWords(tag, words, offset) {
  const dt = (tag.dataType || 'INT16').toUpperCase();
  const wc = tagFinsWordCount(tag);
  if (offset + wc > words.length) return null;

  const sliced = words.slice(offset, offset + wc);

  if (dt === 'BOOL' || dt === 'BIT') {
    const { bit } = parseFinsWord(tag);
    const b = bit !== null ? bit : (parseInt(tag.bit) || 0);
    return (sliced[0] >> b) & 1;
  }

  if (dt === 'STRING' || dt === 'ASCII') {
    const buf = Buffer.alloc(wc * 2);
    for (let i = 0; i < wc; i++) buf.writeUInt16BE(sliced[i] & 0xFFFF, i * 2);
    return buf.toString('latin1').replace(/\0+$/, '').replace(/\s+$/, '');
  }

  // Apply wordOrder (mirrors OmronFinsDriver._wordsToBuffer)
  const order = (tag.wordOrder || (sliced.length > 1 ? 'CDAB' : 'ABCD')).toUpperCase();
  let arr = sliced.slice();
  if (order === 'CDAB' || order === 'DCBA') arr = arr.reverse();
  const buf = Buffer.alloc(arr.length * 2);
  for (let i = 0; i < arr.length; i++) {
    let w = arr[i] & 0xFFFF;
    if (order === 'BADC' || order === 'DCBA') w = ((w & 0xFF) << 8) | (w >> 8);
    buf.writeUInt16BE(w, i * 2);
  }

  let val;
  switch (dt) {
    case 'INT16':              val = buf.readInt16BE(0); break;
    case 'UINT16':             val = buf.readUInt16BE(0); break;
    case 'INT32':              val = buf.readInt32BE(0); break;
    case 'UINT32':             val = buf.readUInt32BE(0); break;
    case 'FLOAT32': case 'REAL': val = buf.readFloatBE(0); break;
    case 'INT64':              val = Number(buf.readBigInt64BE(0)); break;
    case 'UINT64':             val = Number(buf.readBigUInt64BE(0)); break;
    case 'FLOAT64': case 'DOUBLE': case 'LREAL': val = buf.readDoubleBE(0); break;
    default:                   val = buf.readUInt16BE(0);
  }
  if (tag.scale) val = val * tag.scale;
  if (typeof val === 'number' && !Number.isInteger(val)) val = Math.round(val * 1e6) / 1e6;
  return val;
}

// ─── Modbus ──────────────────────────────────────────────────────────────────

function groupModbusBlocks(tags, gap = DEFAULT_GAP) {
  const solo = [];
  const blockable = [];

  for (const tag of tags) {
    const dt = (tag.dataType || 'INT16').toUpperCase();
    if (dt === 'INDEX') { solo.push(tag); continue; }
    const fc = tag.fc;
    // FC1/FC2 (coil/discrete) and MULTI_BIT: keep solo
    if (fc !== 3 && fc !== 4) { solo.push(tag); continue; }
    const addr = parseInt(tag.address, 10);
    if (!Number.isFinite(addr)) { solo.push(tag); continue; }
    const wc = tagModbusWordCount(tag);
    blockable.push({ tag, fc, addr, wc });
  }

  // Sort by FC then address
  blockable.sort((a, b) => a.fc !== b.fc ? a.fc - b.fc : a.addr - b.addr);

  const blocks = [];
  let cur = null;
  for (const item of blockable) {
    const curEnd = cur ? cur.start + cur.total : -Infinity;
    if (!cur || cur.fc !== item.fc || item.addr - curEnd > gap || item.addr + item.wc - cur.start > MODBUS_MAX_REGS) {
      cur = { fc: item.fc, start: item.addr, total: item.wc, items: [{ tag: item.tag, offset: 0, wc: item.wc }] };
      blocks.push(cur);
    } else {
      const offset = item.addr - cur.start;
      cur.total = Math.max(cur.total, offset + item.wc);
      cur.items.push({ tag: item.tag, offset, wc: item.wc });
    }
  }
  return { blocks, solo };
}

// Decode a tag's value from a Modbus readBlock word array (UINT16[])
function decodeModbusWords(tag, words, offset) {
  const dt = (tag.dataType || 'INT16').toUpperCase();
  const wc = tagModbusWordCount(tag);
  if (offset + wc > words.length) return null;

  const sliced = words.slice(offset, offset + wc);
  if (dt === 'BIT') return (sliced[0] >> (tag.bit || 0)) & 1;

  let val = modbusCodec.decodeWords(sliced, dt, tag.wordOrder || 'ABCD');
  if (typeof val === 'number') {
    if (tag.scale) val = val * tag.scale;
    if (!Number.isInteger(val)) val = Math.round(val * 1e6) / 1e6;
  }
  return val;
}

module.exports = { groupMcBlocks, decodeMcWords, decodeMcBit, groupFinsBlocks, decodeFinsWords, groupModbusBlocks, decodeModbusWords };
