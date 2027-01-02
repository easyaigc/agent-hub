import { deflateSync } from 'node:zlib';

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function encodeRgbaPng(width: number, height: number, rgba: Uint8Array): Buffer {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // Filter type 0 (None)
    raw.set(rgba.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', deflateSync(raw, { level: 9 })),
    makePngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/** Signed distance to an axis-aligned rounded rectangle centered at (cx, cy). */
function sdRoundedBox(
  px: number,
  py: number,
  cx: number,
  cy: number,
  hx: number,
  hy: number,
  r: number,
): number {
  const qx = Math.abs(px - cx) - (hx - r);
  const qy = Math.abs(py - cy) - (hy - r);
  const outDist = Math.hypot(Math.max(qx, 0), Math.max(qy, 0));
  const inDist = Math.min(Math.max(qx, qy), 0);
  return outDist + inDist - r;
}

/** Signed distance to a capsule (line segment with round caps). */
function sdSegment(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
  radius: number,
): number {
  const pax = px - ax;
  const pay = py - ay;
  const bax = bx - ax;
  const bay = by - ay;
  const denom = bax * bax + bay * bay;
  const h = denom > 0 ? Math.max(0, Math.min(1, (pax * bax + pay * bay) / denom)) : 0;
  return Math.hypot(pax - bax * h, pay - bay * h) - radius;
}

/** Signed distance to our 18×18 Agent Hub menu bar emblem (monitor frame + hub dot + status lines). */
function evalTrayGlyphSdf(x: number, y: number): number {
  // Outer monitor bezel: rect(2, 2.5, 14, 10, rx=2.2) stroked at width 1.65
  const frameEdge = Math.abs(sdRoundedBox(x, y, 9, 7.5, 7, 5, 2.2)) - 0.825;
  // Hub node dot: circle(6.2, 7.5, r=1.45)
  const dot = Math.hypot(x - 6.2, y - 7.5) - 1.45;
  // Inner status bar: segment(9.6, 7.5) -> (13.1, 7.5), stroke 1.6
  const innerLine = sdSegment(x, y, 9.6, 7.5, 13.1, 7.5, 0.8);
  // Stand base: segment(5.8, 15.1) -> (12.2, 15.1), stroke 1.65
  const standLine = sdSegment(x, y, 5.8, 15.1, 12.2, 15.1, 0.825);
  return Math.min(frameEdge, dot, innerLine, standLine);
}

/**
 * Generates a crisp anti-aliased RGBA PNG buffer for the Electron Tray icon.
 * Electron's `nativeImage.createFromDataURL` only decodes PNG/JPEG (never SVG),
 * so generating real PNG buffers guarantees a visible Retina template icon on macOS
 * in both dev and packaged `.app` builds without external asset failures.
 */
export function buildTrayIconPngBuffer(
  sizePx: number,
  color: readonly [number, number, number] = [0, 0, 0],
): Buffer {
  const rgba = new Uint8Array(sizePx * sizePx * 4);
  const scale = 18 / sizePx;
  const samples = 4;
  const invSamples = 1 / samples;
  const invCount = 1 / (samples * samples);

  for (let py = 0; py < sizePx; py++) {
    for (let px = 0; px < sizePx; px++) {
      let covered = 0;
      for (let sy = 0; sy < samples; sy++) {
        const y = (py + (sy + 0.5) * invSamples) * scale;
        for (let sx = 0; sx < samples; sx++) {
          const x = (px + (sx + 0.5) * invSamples) * scale;
          if (evalTrayGlyphSdf(x, y) <= 0) {
            covered += 1;
          }
        }
      }
      const alpha = Math.round(covered * invCount * 255);
      if (alpha > 0) {
        const offset = (py * sizePx + px) * 4;
        rgba[offset] = color[0];
        rgba[offset + 1] = color[1];
        rgba[offset + 2] = color[2];
        rgba[offset + 3] = alpha;
      }
    }
  }

  return encodeRgbaPng(sizePx, sizePx, rgba);
}
