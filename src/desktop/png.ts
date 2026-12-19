/**
 * 极简 PNG 解码 / 编码 / 裁剪 / 差异比较（只用 node:zlib，无第三方依赖）。
 *
 * 用途：
 *  - copy_region：把截图按 0–1000 归一化区域裁出 PNG；
 *  - 动作验证：动作前后两张截图是否真的变了（OpenSky 的 "No visible change" 语义）；
 *  - 不依赖 ffmpeg / ImageMagick，单文件 exe 里也能用。
 */
import { deflateSync, inflateSync } from 'node:zlib';

export interface RgbaImage {
  width: number;
  height: number;
  /** RGBA，每像素 4 字节 */
  data: Buffer;
}

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Buffer): Buffer {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'ascii');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

/** 解码 8-bit、非隔行的 PNG（灰度 / RGB / RGBA / 调色板 / 灰度+α）；不支持的格式返回 null */
export function decodePng(buf: Buffer): RgbaImage | null {
  if (!Buffer.isBuffer(buf) || buf.length < 33 || !buf.subarray(0, 8).equals(SIGNATURE)) return null;
  let pos = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  let palette: Buffer | null = null;
  let trns: Buffer | null = null;
  const idat: Buffer[] = [];
  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    const body = buf.subarray(pos + 8, pos + 8 + len);
    pos += 12 + len;
    if (type === 'IHDR') {
      width = body.readUInt32BE(0);
      height = body.readUInt32BE(4);
      bitDepth = body[8]!;
      colorType = body[9]!;
      interlace = body[12]!;
    } else if (type === 'PLTE') palette = body;
    else if (type === 'tRNS') trns = body;
    else if (type === 'IDAT') idat.push(body);
    else if (type === 'IEND') break;
  }
  if (!width || !height || bitDepth !== 8 || interlace !== 0) return null;
  const channels = ({ 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 } as Record<number, number>)[colorType];
  if (!channels) return null;
  if (colorType === 3 && !palette) return null;
  const stride = width * channels;
  let raw: Buffer;
  try {
    raw = inflateSync(Buffer.concat(idat));
  } catch {
    return null;
  }
  if (raw.length < (stride + 1) * height) return null;

  const pixels = Buffer.alloc(stride * height);
  const paeth = (a: number, b: number, c: number) => {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  };
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]!;
    const rowIn = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const rowOut = pixels.subarray(y * stride, (y + 1) * stride);
    const prev = y > 0 ? pixels.subarray((y - 1) * stride, y * stride) : null;
    for (let i = 0; i < stride; i++) {
      const x = rowIn[i]!;
      const a = i >= channels ? rowOut[i - channels]! : 0;
      const b = prev ? prev[i]! : 0;
      const c = prev && i >= channels ? prev[i - channels]! : 0;
      let v: number;
      switch (filter) {
        case 0:
          v = x;
          break;
        case 1:
          v = x + a;
          break;
        case 2:
          v = x + b;
          break;
        case 3:
          v = x + ((a + b) >> 1);
          break;
        case 4:
          v = x + paeth(a, b, c);
          break;
        default:
          return null;
      }
      rowOut[i] = v & 0xff;
    }
  }

  const data = Buffer.alloc(width * height * 4);
  for (let i = 0, n = width * height; i < n; i++) {
    const o = i * 4;
    if (colorType === 6) {
      pixels.copy(data, o, i * 4, i * 4 + 4);
    } else if (colorType === 2) {
      data[o] = pixels[i * 3]!;
      data[o + 1] = pixels[i * 3 + 1]!;
      data[o + 2] = pixels[i * 3 + 2]!;
      data[o + 3] = 255;
    } else if (colorType === 0) {
      data[o] = data[o + 1] = data[o + 2] = pixels[i]!;
      data[o + 3] = 255;
    } else if (colorType === 4) {
      data[o] = data[o + 1] = data[o + 2] = pixels[i * 2]!;
      data[o + 3] = pixels[i * 2 + 1]!;
    } else {
      const idx = pixels[i]!;
      data[o] = palette![idx * 3] ?? 0;
      data[o + 1] = palette![idx * 3 + 1] ?? 0;
      data[o + 2] = palette![idx * 3 + 2] ?? 0;
      data[o + 3] = trns && idx < trns.length ? trns[idx]! : 255;
    }
  }
  return { width, height, data };
}

/** 编码 RGBA 为 PNG（filter 0 + zlib） */
export function encodePng(img: RgbaImage): Buffer {
  const { width, height, data } = img;
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    data.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    SIGNATURE,
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 6 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

export function cropImage(img: RgbaImage, x: number, y: number, w: number, h: number): RgbaImage {
  const left = Math.max(0, Math.min(img.width, Math.round(x)));
  const top = Math.max(0, Math.min(img.height, Math.round(y)));
  const width = Math.max(1, Math.min(img.width - left, Math.round(w)));
  const height = Math.max(1, Math.min(img.height - top, Math.round(h)));
  const out = Buffer.alloc(width * height * 4);
  for (let row = 0; row < height; row++) {
    img.data.copy(out, row * width * 4, ((top + row) * img.width + left) * 4, ((top + row) * img.width + left + width) * 4);
  }
  return { width, height, data: out };
}

export interface DiffOptions {
  /** 单通道差值超过它才算「变了」 */
  threshold?: number;
  /** 采样步长（每隔几个像素看一个） */
  step?: number;
}

/** 比较两张同尺寸图片在 maxDiffRatio 内变化像素占比；尺寸不同直接算变了 */
export function diffImages(
  a: RgbaImage,
  b: RgbaImage,
  rect?: { x: number; y: number; w: number; h: number },
  opts: DiffOptions = {},
): { changed: boolean; ratio: number; sampled: number } {
  if (a.width !== b.width || a.height !== b.height) return { changed: true, ratio: 1, sampled: 0 };
  const threshold = opts.threshold ?? 24;
  const step = Math.max(1, opts.step ?? 3);
  const x0 = rect ? Math.max(0, Math.floor(rect.x)) : 0;
  const y0 = rect ? Math.max(0, Math.floor(rect.y)) : 0;
  const x1 = rect ? Math.min(a.width, Math.ceil(rect.x + rect.w)) : a.width;
  const y1 = rect ? Math.min(a.height, Math.ceil(rect.y + rect.h)) : a.height;
  let sampled = 0;
  let different = 0;
  for (let y = y0; y < y1; y += step) {
    for (let x = x0; x < x1; x += step) {
      const o = (y * a.width + x) * 4;
      sampled++;
      if (
        Math.abs(a.data[o]! - b.data[o]!) > threshold ||
        Math.abs(a.data[o + 1]! - b.data[o + 1]!) > threshold ||
        Math.abs(a.data[o + 2]! - b.data[o + 2]!) > threshold
      ) {
        different++;
      }
    }
  }
  if (sampled === 0) return { changed: false, ratio: 0, sampled: 0 };
  const ratio = different / sampled;
  return { changed: ratio > 0.0006, ratio, sampled };
}