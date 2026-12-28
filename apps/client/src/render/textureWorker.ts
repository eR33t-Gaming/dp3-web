/// <reference lib="webworker" />

import { decodeWal } from './walDecoder.js';

export type TextureDecodeKind = 'tga' | 'tga-height' | 'wal';

interface WorkerReq {
  id: number;
  url: string;
  splitRoughness: boolean;
  kind?: TextureDecodeKind;
}

interface WorkerRes {
  id: number;
  ok: boolean;
  width?: number;
  height?: number;
  rgba?: ArrayBuffer;
  roughness?: ArrayBuffer;
  isGrayscale?: boolean;
  error?: string;
}

/**
 * Full-spec off-main-thread TGA decoder supporting:
 * - Type 2  (uncompressed true-color: 24/32 bpp)
 * - Type 3  (uncompressed grayscale: 8/16 bpp — used by all DP3-RTX `*_h.tga` height maps!)
 * - Type 10 (RLE true-color: 24/32 bpp)
 * - Type 11 (RLE grayscale: 8/16 bpp)
 * - Type 1 & 9 (uncompressed & RLE 8-bit color-mapped)
 */
function decodeTgaRaw(
  bytes: Uint8Array,
  checkAlphaVariation: boolean,
): {
  width: number;
  height: number;
  data: Uint8Array;
  hasAlphaVariation: boolean;
  isGrayscale: boolean;
} {
  if (bytes.byteLength < 18) {
    throw new Error(`Truncated TGA header (${bytes.byteLength} bytes)`);
  }

  const idLen = bytes[0];
  const colorMapType = bytes[1];
  const imageType = bytes[2];
  const colorMapLen = bytes[5] | (bytes[6] << 8);
  const colorMapDepth = bytes[7];
  const width = bytes[12] | (bytes[13] << 8);
  const height = bytes[14] | (bytes[15] << 8);
  const bpp = bytes[16];
  const descriptor = bytes[17];
  const topOrigin = (descriptor & 0x20) !== 0;
  const rightOrigin = (descriptor & 0x10) !== 0;

  if (width === 0 || height === 0) {
    throw new Error(`Invalid TGA dimensions: ${width}x${height}`);
  }

  const isColorMap = imageType === 1 || imageType === 9;
  const isTrueColor = imageType === 2 || imageType === 10;
  const isGray = imageType === 3 || imageType === 11;
  const isRle = imageType === 9 || imageType === 10 || imageType === 11;

  if (!isColorMap && !isTrueColor && !isGray) {
    throw new Error(`Unsupported TGA type=${imageType} bpp=${bpp}`);
  }
  if (isTrueColor && bpp !== 24 && bpp !== 32 && bpp !== 8) {
    throw new Error(`Unsupported TGA truecolor bpp=${bpp}`);
  }
  if (isGray && bpp !== 8 && bpp !== 16) {
    throw new Error(`Unsupported TGA grayscale bpp=${bpp}`);
  }
  if (isColorMap && (bpp !== 8 || colorMapType !== 1 || (colorMapDepth !== 24 && colorMapDepth !== 32))) {
    throw new Error(`Unsupported TGA colormap bpp=${bpp} depth=${colorMapDepth}`);
  }

  const cmapEntryBytes = colorMapType === 1 ? (colorMapDepth + 7) >> 3 : 0;
  const cmapOffset = 18 + idLen;
  let src = cmapOffset + colorMapLen * cmapEntryBytes;

  const pixelBytes = bpp >> 3;
  const totalPixels = width * height;
  const raw = new Uint8Array(totalPixels * 4);

  const readPixelInto = (dstOff: number): void => {
    if (isColorMap) {
      const idx = bytes[src++];
      const co = cmapOffset + idx * cmapEntryBytes;
      raw[dstOff + 2] = bytes[co];
      raw[dstOff + 1] = bytes[co + 1];
      raw[dstOff] = bytes[co + 2];
      raw[dstOff + 3] = cmapEntryBytes === 4 ? bytes[co + 3] : 255;
    } else if (isGray || pixelBytes === 1) {
      const g = bytes[src++];
      const a = pixelBytes === 2 ? bytes[src++] : 255;
      raw[dstOff] = g;
      raw[dstOff + 1] = g;
      raw[dstOff + 2] = g;
      raw[dstOff + 3] = a;
    } else {
      raw[dstOff + 2] = bytes[src++];
      raw[dstOff + 1] = bytes[src++];
      raw[dstOff] = bytes[src++];
      raw[dstOff + 3] = pixelBytes === 4 ? bytes[src++] : 255;
    }
  };

  if (!isRle) {
    if (isGray && pixelBytes === 1) {
      // Fast tight loop for 8-bit `*_h.tga` height maps (type=3, bpp=8)
      for (let i = 0; i < totalPixels; i++) {
        const g = bytes[src++];
        const o = i << 2;
        raw[o] = g;
        raw[o + 1] = g;
        raw[o + 2] = g;
        raw[o + 3] = 255;
      }
    } else if (isTrueColor && pixelBytes === 4) {
      for (let i = 0; i < totalPixels; i++) {
        const o = i << 2;
        raw[o + 2] = bytes[src++];
        raw[o + 1] = bytes[src++];
        raw[o] = bytes[src++];
        raw[o + 3] = bytes[src++];
      }
    } else if (isTrueColor && pixelBytes === 3) {
      for (let i = 0; i < totalPixels; i++) {
        const o = i << 2;
        raw[o + 2] = bytes[src++];
        raw[o + 1] = bytes[src++];
        raw[o] = bytes[src++];
        raw[o + 3] = 255;
      }
    } else {
      for (let i = 0; i < totalPixels; i++) {
        readPixelInto(i << 2);
      }
    }
  } else {
    let dstPixel = 0;
    while (dstPixel < totalPixels && src < bytes.length) {
      const header = bytes[src++];
      const count = (header & 0x7f) + 1;
      if ((header & 0x80) !== 0) {
        let r = 0;
        let g = 0;
        let b = 0;
        let a = 255;
        if (isColorMap) {
          const idx = bytes[src++];
          const co = cmapOffset + idx * cmapEntryBytes;
          b = bytes[co];
          g = bytes[co + 1];
          r = bytes[co + 2];
          a = cmapEntryBytes === 4 ? bytes[co + 3] : 255;
        } else if (isGray || pixelBytes === 1) {
          r = g = b = bytes[src++];
          a = pixelBytes === 2 ? bytes[src++] : 255;
        } else {
          b = bytes[src++];
          g = bytes[src++];
          r = bytes[src++];
          a = pixelBytes === 4 ? bytes[src++] : 255;
        }
        for (let k = 0; k < count && dstPixel < totalPixels; k++) {
          const o = dstPixel++ << 2;
          raw[o] = r;
          raw[o + 1] = g;
          raw[o + 2] = b;
          raw[o + 3] = a;
        }
      } else {
        for (let k = 0; k < count && dstPixel < totalPixels; k++) {
          readPixelInto(dstPixel++ << 2);
        }
      }
    }
  }

  let out = raw;
  if (!topOrigin || rightOrigin) {
    out = new Uint8Array(raw.length);
    const rowBytes = width << 2;
    if (!rightOrigin) {
      for (let y = 0; y < height; y++) {
        const srcRow = (height - 1 - y) * rowBytes;
        out.set(raw.subarray(srcRow, srcRow + rowBytes), y * rowBytes);
      }
    } else {
      for (let y = 0; y < height; y++) {
        const sy = topOrigin ? y : height - 1 - y;
        for (let x = 0; x < width; x++) {
          const sx = width - 1 - x;
          const sOff = (sy * width + sx) << 2;
          const dOff = (y * width + x) << 2;
          out[dOff] = raw[sOff];
          out[dOff + 1] = raw[sOff + 1];
          out[dOff + 2] = raw[sOff + 2];
          out[dOff + 3] = raw[sOff + 3];
        }
      }
    }
  }

  let hasAlphaVariation = false;
  if (checkAlphaVariation && !isGray) {
    let minA = 255;
    let maxA = 0;
    for (let i = 3; i < out.length; i += 4) {
      const a = out[i];
      if (a < minA) minA = a;
      if (a > maxA) maxA = a;
    }
    hasAlphaVariation = maxA - minA > 6;
  }

  return { width, height, data: out, hasAlphaVariation, isGrayscale: isGray };
}

self.onmessage = async (ev: MessageEvent<WorkerReq>) => {
  const { id, url, splitRoughness, kind } = ev.data;
  try {
    const resp = await fetch(url);
    if (!resp.ok) {
      const res: WorkerRes = { id, ok: false, error: `HTTP ${resp.status}` };
      self.postMessage(res);
      return;
    }
    const bytes = new Uint8Array(await resp.arrayBuffer());
    const effectiveKind: TextureDecodeKind =
      kind ?? (url.toLowerCase().endsWith('.wal') ? 'wal' : 'tga');

    if (effectiveKind === 'wal') {
      const wal = decodeWal(bytes);
      const dataBuf = wal.data.buffer as ArrayBuffer;
      const res: WorkerRes = {
        id,
        ok: true,
        width: wal.width,
        height: wal.height,
        rgba: dataBuf,
      };
      self.postMessage(res, [dataBuf]);
      return;
    }

    const isHeight = effectiveKind === 'tga-height';
    const dec = decodeTgaRaw(bytes, splitRoughness && !isHeight);

    if (splitRoughness && !isHeight && dec.hasAlphaVariation) {
      const rough = new Uint8Array(dec.data.length);
      const rgb = dec.data;
      for (let i = 0; i < rgb.length; i += 4) {
        const a = rgb[i + 3];
        rgb[i + 3] = 255;
        rough[i] = a;
        rough[i + 1] = a;
        rough[i + 2] = a;
        rough[i + 3] = 255;
      }
      const rgbBuf = rgb.buffer as ArrayBuffer;
      const roughBuf = rough.buffer as ArrayBuffer;
      const res: WorkerRes = {
        id,
        ok: true,
        width: dec.width,
        height: dec.height,
        rgba: rgbBuf,
        roughness: roughBuf,
      };
      self.postMessage(res, [rgbBuf, roughBuf]);
      return;
    }

    const dataBuf = dec.data.buffer as ArrayBuffer;
    const res: WorkerRes = {
      id,
      ok: true,
      width: dec.width,
      height: dec.height,
      rgba: dataBuf,
      isGrayscale: dec.isGrayscale || isHeight,
    };
    self.postMessage(res, [dataBuf]);
  } catch (err) {
    const res: WorkerRes = { id, ok: false, error: String(err) };
    self.postMessage(res);
  }
};
