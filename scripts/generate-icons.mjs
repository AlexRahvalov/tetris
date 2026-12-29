import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const BG = [0xf2, 0xee, 0xe4, 0xff]; // #f2eee4
const TRANSPARENT = [0x00, 0x00, 0x00, 0x00];
const SQUARES = [
  [0x0a, 0x9f, 0xc4, 0xff], // #0a9fc4
  [0xf5, 0xb8, 0x00, 0xff], // #f5b800
  [0xd9, 0x29, 0x1c, 0xff], // #d9291c
  [0x1d, 0x3f, 0xd6, 0xff]  // #1d3fd6
];

// Precompute CRC32 table for PNG chunks
const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC_TABLE[n] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

/**
 * Renders a crisp RGBA PNG of size×size with 4 colored squares centered horizontally & vertically.
 * @param {number} size
 * @param {{ transparentBg?: boolean, roundMask?: boolean, spanRatio?: number }} opts
 */
function renderFourSquaresPng(size, opts = {}) {
  const { transparentBg = false, roundMask = false, spanRatio = 0.62 } = opts;
  const stride = size * 4 + 1;
  const raw = Buffer.alloc(stride * size);

  // Total row span = 4 * sq + 3 * gap, where gap = sq / 3 => totalSpan = 5 * sq
  const totalSpan = size * spanRatio;
  const sq = totalSpan / 5;
  const gap = sq / 3;
  const startX = (size - (4 * sq + 3 * gap)) / 2;
  const startY = (size - sq) / 2;
  const endY = startY + sq;

  const boxes = SQUARES.map((color, i) => {
    const x0 = startX + i * (sq + gap);
    return { x0, x1: x0 + sq, color };
  });

  const cx = size / 2;
  const cy = size / 2;
  const radiusSq = (size / 2) * (size / 2);

  for (let y = 0; y < size; y++) {
    const rowOffset = y * stride;
    raw[rowOffset] = 0; // PNG filter type 0 (None)
    const py = y + 0.5;
    const inY = py >= startY && py <= endY;

    for (let x = 0; x < size; x++) {
      const px = x + 0.5;
      const off = rowOffset + 1 + x * 4;

      if (roundMask) {
        const dx = px - cx;
        const dy = py - cy;
        if (dx * dx + dy * dy > radiusSq) {
          raw[off] = 0;
          raw[off + 1] = 0;
          raw[off + 2] = 0;
          raw[off + 3] = 0;
          continue;
        }
      }

      let pixel = transparentBg ? TRANSPARENT : BG;
      if (inY) {
        for (let b = 0; b < 4; b++) {
          if (px >= boxes[b].x0 && px <= boxes[b].x1) {
            pixel = boxes[b].color;
            break;
          }
        }
      }

      raw[off] = pixel[0];
      raw[off + 1] = pixel[1];
      raw[off + 2] = pixel[2];
      raw[off + 3] = pixel[3];
    }
  }

  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const compressed = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', compressed),
    pngChunk('IEND', Buffer.alloc(0))
  ]);
}

export function generatePwaIcons(publicDir) {
  fs.mkdirSync(publicDir, { recursive: true });
  fs.writeFileSync(path.join(publicDir, 'icon-192.png'), renderFourSquaresPng(192));
  fs.writeFileSync(path.join(publicDir, 'icon-512.png'), renderFourSquaresPng(512));
}

export function generateAndroidResIcons(resDir) {
  const densities = [
    { dir: 'mipmap-mdpi', launcher: 48, fg: 108 },
    { dir: 'mipmap-hdpi', launcher: 72, fg: 162 },
    { dir: 'mipmap-xhdpi', launcher: 96, fg: 216 },
    { dir: 'mipmap-xxhdpi', launcher: 144, fg: 324 },
    { dir: 'mipmap-xxxhdpi', launcher: 192, fg: 432 }
  ];

  for (const { dir, launcher, fg } of densities) {
    const target = path.join(resDir, dir);
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(
      path.join(target, 'ic_launcher.png'),
      renderFourSquaresPng(launcher, { spanRatio: 0.68 })
    );
    fs.writeFileSync(
      path.join(target, 'ic_launcher_round.png'),
      renderFourSquaresPng(launcher, { roundMask: true, spanRatio: 0.64 })
    );
    // Adaptive foreground uses 108dp canvas where center 66dp (0.61) is safe zone -> 0.50 fits cleanly
    fs.writeFileSync(
      path.join(target, 'ic_launcher_foreground.png'),
      renderFourSquaresPng(fg, { transparentBg: true, spanRatio: 0.5 })
    );
  }

  // Vector adaptive icon foreground & solid #F2EEE4 background for razor-sharp rendering on Android 8+
  const valuesDir = path.join(resDir, 'values');
  fs.mkdirSync(valuesDir, { recursive: true });
  fs.writeFileSync(
    path.join(valuesDir, 'ic_launcher_background.xml'),
    `<?xml version="1.0" encoding="utf-8"?>
<resources>
    <color name="ic_launcher_background">#F2EEE4</color>
</resources>
`
  );

  const drawableDir = path.join(resDir, 'drawable');
  fs.mkdirSync(drawableDir, { recursive: true });
  fs.writeFileSync(
    path.join(drawableDir, 'ic_launcher_foreground.xml'),
    `<?xml version="1.0" encoding="utf-8"?>
<vector xmlns:android="http://schemas.android.com/apk/res/android"
    android:width="108dp"
    android:height="108dp"
    android:viewportWidth="108"
    android:viewportHeight="108">
    <!-- 4 centered squares (11x11 each, 3.333 gap, total width 54, centered at 54,54) -->
    <path android:fillColor="#0A9FC4" android:pathData="M27,48.5h11v11h-11z" />
    <path android:fillColor="#F5B800" android:pathData="M41.33,48.5h11v11h-11z" />
    <path android:fillColor="#D9291C" android:pathData="M55.67,48.5h11v11h-11z" />
    <path android:fillColor="#1D3FD6" android:pathData="M70,48.5h11v11h-11z" />
</vector>
`
  );

  // Remove any conflicting drawable-v24 foreground template if Capacitor created one
  const drawableV24Fg = path.join(resDir, 'drawable-v24', 'ic_launcher_foreground.xml');
  if (fs.existsSync(drawableV24Fg)) {
    fs.unlinkSync(drawableV24Fg);
  }

  const anydpiDir = path.join(resDir, 'mipmap-anydpi-v26');
  fs.mkdirSync(anydpiDir, { recursive: true });
  const adaptiveXml = `<?xml version="1.0" encoding="utf-8"?>
<adaptive-icon xmlns:android="http://schemas.android.com/apk/res/android">
    <background android:drawable="@color/ic_launcher_background" />
    <foreground android:drawable="@drawable/ic_launcher_foreground" />
</adaptive-icon>
`;
  fs.writeFileSync(path.join(anydpiDir, 'ic_launcher.xml'), adaptiveXml);
  fs.writeFileSync(path.join(anydpiDir, 'ic_launcher_round.xml'), adaptiveXml);
}

// CLI entrypoint
const argTarget = process.argv[2];
if (argTarget === '--pwa') {
  generatePwaIcons(path.resolve('client/public'));
  console.log('Generated PWA icons in client/public');
} else if (argTarget) {
  generateAndroidResIcons(path.resolve(argTarget));
  console.log(`Generated Android launcher icons in ${argTarget}`);
}
