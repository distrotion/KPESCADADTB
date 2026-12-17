// POST /api/devices/:id/serial-write — send raw bytes out of one side of a serial_bridge
// (TPK 2026-12-14: Q121 instrument tickets → the ticket printer on Q120's USB_BRIDGE side B).
//
// Off unless the device opts in (fail-closed): device.remoteWrite = { enabled: true, sides: ['B'] }
//   body.side must be one of remoteWrite.sides ('A' | 'B')
// body: { side?, base64?, text? } — base64 = exact bytes · text = one byte per char (latin1;
//   chars above 0xFF, e.g. U+FFFD from an undecodable byte, become '?'). Nothing is reformatted.
const MAX_BYTES = 8192;

function bytesOf(body) {
  if (typeof body.base64 === 'string' && body.base64.length) {
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(body.base64)) throw new Error('base64 ไม่ถูกต้อง');
    return Buffer.from(body.base64, 'base64');
  }
  if (typeof body.text === 'string' && body.text.length) {
    const out = Buffer.alloc(body.text.length);
    for (let i = 0; i < body.text.length; i++) {
      const c = body.text.charCodeAt(i);
      out[i] = c <= 0xff ? c : 0x3f;
    }
    return out;
  }
  throw new Error('ต้องมี base64 หรือ text');
}

// → { status, body } · never throws
function serialWrite(device, driver, reqBody) {
  const body = reqBody && typeof reqBody === 'object' ? reqBody : {};
  if (!device) return { status: 404, body: { ok: false, error: 'ไม่พบ device' } };
  if (device.type !== 'serial_bridge') {
    return { status: 400, body: { ok: false, error: `device type ${device.type} ส่ง serial ไม่ได้` } };
  }
  const rw = device.remoteWrite || {};
  if (rw.enabled !== true) {
    return { status: 403, body: { ok: false, error: 'device นี้ยังไม่เปิด remoteWrite' } };
  }
  const side = `${body.side ?? ''}`.toUpperCase();
  const allowed = Array.isArray(rw.sides) ? rw.sides.map((s) => `${s}`.toUpperCase()) : [];
  if (!['A', 'B'].includes(side) || !allowed.includes(side)) {
    return { status: 403, body: { ok: false, error: `ฝั่ง ${side || '-'} ไม่ได้อนุญาต (remoteWrite.sides)` } };
  }
  let bytes;
  try {
    bytes = bytesOf(body);
  } catch (e) {
    return { status: 400, body: { ok: false, error: e.message } };
  }
  if (bytes.length > MAX_BYTES) return { status: 413, body: { ok: false, error: `ยาวเกิน ${MAX_BYTES} byte` } };
  if (!driver || typeof driver.write !== 'function') {
    return { status: 503, body: { ok: false, error: 'driver ยังไม่พร้อม' } };
  }
  let written;
  try {
    written = driver.write(side, bytes);
  } catch (e) {
    return { status: 503, body: { ok: false, error: e.message } };
  }
  if (written === false) return { status: 503, body: { ok: false, error: 'พอร์ตไม่ได้เปิดอยู่' } };
  return { status: 200, body: { ok: true, bytes: bytes.length, side } };
}

module.exports = { serialWrite, bytesOf, MAX_BYTES };
