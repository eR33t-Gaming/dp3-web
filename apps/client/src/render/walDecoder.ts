/**
 * Pure TypeScript Quake 2 / Digital Paint: Paintball 2 `.wal` texture decoder.
 *
 * Parses the 100-byte Quake 2 `miptex_t` header and decodes palettized mip levels
 * into top-down RGBA8888 buffers using the embedded authentic 256-color Q2/DP2
 * palette (`colormap.pcx`) so 100% of un-remastered retail `.wal` textures decode
 * cleanly with zero missing-texture fallbacks and zero runtime asset dependencies.
 */

export const WAL_HEADER_SIZE = 100;

/**
 * Embedded 256-color Quake 2 / Digital Paintball 2 palette (768 bytes, RGB triplets).
 * Matches `pball/pics/colormap.pcx` (grays 0..15, tans 16..31, steel blues 32..47,
 * olives 48..63, reds 64..79, browns 80..95, embers 96..111, sands 112..127,
 * ice blues 128..143, purples 144..159, warm stones 160..175, greens 176..191,
 * yellows 192..207, sky blues 208..223, bright lights 224..239, golds/earth 240..254,
 * cyan transparent key 255).
 */
const Q2_PALETTE_HEX =
  '0000001717173030304949496060607272728888889c9c9cb0b0b0c2c2c2d2d2d2dfdfdfebebebf4f4f4fafafafdfdfd' +
  '17110b2417113024113c2a1749361e55432460492472552a7d5a2a8866309272309c7d30a68230b08d36b99736c6a136' +
  '1111171e1e2a2a2a3c3c3c4f4949605555726060826c6c976c6c725d5d634d4d533e3e412f2f321f1f1f111111080809' +
  '0303000b0b001111001e1e002a2a0036360043430b49490b55550b60600b6c6c0b7272117d7d118888119292119c9c17' +
  '020000050202100303250606440909520b0b6c0e0e8511119c1414c51c1cd61f1fe52222f65c5cfe9292fec5c5ffebeb' +
  '1f16002c1f003827004a3500563e00684a0070550c81600c8d690b9c7211ab7d17b9821ec2881ece8d2ad99230e29736' +
  '361e0b4924115a301772361e824324924930a65536b45a43c6664fd5774fe29249edab49f6c643fbdf3cfef430fff92a' +
  '110b002a1e0043361755431e6c4f2a7d5536926043a16c4fb47d60c28d6cd29c7ddcb08de8bd9cf0cab0f7d9c2fce5ce' +
  '5774925d7b975f7e9a6a84a07488a48591a995a1b29fabbca9b6c3b4bcc6bcc4ccc7ccd2d2d3d6d7dadedfe2e5e5e5e5' +
  'fed2f9f8a0e9e170c9c34fa6ac43929a3b81862f706c22574a143e320e2d25061919061919000c0c00190c000c030003' +
  'faf0ebf4e5dcedd9d2e2cec2d9bdb0ceb0a1bda18db0927d9c826c8d725a7d604f664f3c5543303c30242a1e1717110b' +
  '2a2a213b3b3352524365655272725f84846c949477a3a384006600005a00004f00004300003600002a00001e00001100' +
  'fffe9afefb24faf41ef4e817ebdc17dfce11d2b90bc2a60bb0920b9c7d00886c007255005a43004330002a1700110b00' +
  'ebf7fec5e5fe97ccfd69aefc4391fa2473f92562ee2152df193eb6132d8c0c1e5f091644060c25030610000205000002' +
  'fffffffffff7ffffdcffffb4ffff7dffff3cfffd30fff924ffed17ffdf0bffca00feb400fc9c00f78200f26c00e85a00' +
  'd5ae3cdbb33ee5bd44eecc52f7db69997e658e725f846c577e655272574365523b5743334a3b2a3b2a212a211700ffff';

function buildQ2PaletteRgb(): Uint8Array {
  const out = new Uint8Array(768);
  for (let i = 0; i < 768; i++) {
    out[i] = parseInt(Q2_PALETTE_HEX.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export const Q2_PALETTE_RGB: Uint8Array = buildQ2PaletteRgb();

export interface WalDecodeOptions {
  /** Requested mip level (0 = full resolution, 1..3 = downsampled mips). Default: 0. */
  mipLevel?: number;
  /** Optional custom 768-byte RGB palette (defaults to embedded Q2/DP2 palette). */
  palette?: Uint8Array;
  /** Flip rows vertically (false = standard top-down rows matching `decodeTga`). Default: false. */
  flipY?: boolean;
  /** Treat palette index 255 as alpha=0 (for transparent sprites/overlays). Default: false. */
  transparentIndex255?: boolean;
}

export interface DecodedWal {
  name: string;
  animName: string;
  width: number;
  height: number;
  flags: number;
  contents: number;
  value: number;
  mipLevel: number;
  /** Top-down RGBA8888 pixel buffer (`width * height * 4` bytes). */
  data: Uint8Array;
}

function readCString(bytes: Uint8Array, offset: number, maxLen: number): string {
  let end = offset;
  const limit = Math.min(bytes.byteLength, offset + maxLen);
  while (end < limit && bytes[end] !== 0) end++;
  let out = '';
  for (let i = offset; i < end; i++) {
    out += String.fromCharCode(bytes[i]);
  }
  return out;
}

/**
 * Extracts a 768-byte 256-color RGB palette from a Quake 2 `colormap.pcx` buffer, if valid.
 */
export function extractPcxPalette(pcxBytes: Uint8Array): Uint8Array | null {
  if (pcxBytes.byteLength < 769) return null;
  if (pcxBytes[pcxBytes.byteLength - 769] !== 0x0c) return null;
  return pcxBytes.slice(pcxBytes.byteLength - 768);
}

/**
 * Decodes a Quake 2 / DP2 `.wal` binary texture into a top-down RGBA8888 buffer.
 */
export function decodeWal(bytes: Uint8Array, options?: WalDecodeOptions): DecodedWal {
  if (bytes.byteLength < WAL_HEADER_SIZE) {
    throw new Error(`Invalid WAL: expected at least ${WAL_HEADER_SIZE} bytes, got ${bytes.byteLength}`);
  }

  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const name = readCString(bytes, 0, 32);
  const baseWidth = dv.getUint32(32, true);
  const baseHeight = dv.getUint32(36, true);
  const offsets = [
    dv.getUint32(40, true),
    dv.getUint32(44, true),
    dv.getUint32(48, true),
    dv.getUint32(52, true),
  ];
  const animName = readCString(bytes, 56, 32);
  const flags = dv.getUint32(88, true);
  const contents = dv.getUint32(92, true);
  const value = dv.getUint32(96, true);

  if (baseWidth === 0 || baseHeight === 0 || baseWidth > 4096 || baseHeight > 4096) {
    throw new Error(`Invalid WAL dimensions: ${baseWidth}x${baseHeight}`);
  }

  const reqMip = options?.mipLevel ?? 0;
  const mipLevel = reqMip < 0 ? 0 : reqMip > 3 ? 3 : reqMip | 0;
  const width = Math.max(1, baseWidth >> mipLevel);
  const height = Math.max(1, baseHeight >> mipLevel);
  const mipOffset = offsets[mipLevel];
  const pixelCount = width * height;

  if (mipOffset < WAL_HEADER_SIZE || mipOffset + pixelCount > bytes.byteLength) {
    throw new Error(
      `Truncated WAL mip ${mipLevel} (${width}x${height}): offset=${mipOffset}, need=${pixelCount}, len=${bytes.byteLength}`,
    );
  }

  const palette = options?.palette && options.palette.byteLength >= 768 ? options.palette : Q2_PALETTE_RGB;
  const transparent255 = Boolean(options?.transparentIndex255);
  const flipY = Boolean(options?.flipY);

  const rgba = new Uint8Array(pixelCount * 4);
  if (!flipY) {
    for (let i = 0; i < pixelCount; i++) {
      const idx = bytes[mipOffset + i];
      const p3 = idx * 3;
      const o = i << 2;
      rgba[o] = palette[p3];
      rgba[o + 1] = palette[p3 + 1];
      rgba[o + 2] = palette[p3 + 2];
      rgba[o + 3] = transparent255 && idx === 255 ? 0 : 255;
    }
  } else {
    for (let y = 0; y < height; y++) {
      const srcRow = mipOffset + (height - 1 - y) * width;
      const dstRow = y * width;
      for (let x = 0; x < width; x++) {
        const idx = bytes[srcRow + x];
        const p3 = idx * 3;
        const o = (dstRow + x) << 2;
        rgba[o] = palette[p3];
        rgba[o + 1] = palette[p3 + 1];
        rgba[o + 2] = palette[p3 + 2];
        rgba[o + 3] = transparent255 && idx === 255 ? 0 : 255;
      }
    }
  }

  return {
    name,
    animName,
    width,
    height,
    flags,
    contents,
    value,
    mipLevel,
    data: rgba,
  };
}
