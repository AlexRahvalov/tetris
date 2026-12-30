import test from 'node:test';
import assert from 'node:assert/strict';
import { computeFormatBits, encodeQrMatrix, renderQrSvg } from './qr-svg.js';

test('QR encoder matches ISO/IEC 18004 BCH format vectors and generates valid crisp SVG for Telegram auth links', () => {
  // Known ISO/IEC 18004 Annex C test vectors for ECC Level L (01):
  // Mask 0 (data 01000) -> 111011111000100 (0x77c4)
  // Mask 1 (data 01001) -> 111001011110011 (0x72f3)
  assert.equal(computeFormatBits(0b01, 0), 0b111011111000100);
  assert.equal(computeFormatBits(0b01, 1), 0b111001011110011);

  const deepLink = 'https://t.me/my_supper_tetriss_bot?start=auth_a1b2c3d4e5f60718293a';
  const matrix = encodeQrMatrix(deepLink);
  // 66-byte link fits in Version 4 (33x33)
  assert.equal(matrix.length, 33);
  assert.equal(matrix[0].length, 33);

  // Verify 7x7 finder corners and dark module at (size - 8, 8)
  assert.equal(matrix[0][0], 1);
  assert.equal(matrix[0][6], 1);
  assert.equal(matrix[3][3], 1);
  assert.equal(matrix[1][1], 0);
  assert.equal(matrix[33 - 8][8], 1);

  const svg = renderQrSvg(deepLink);
  assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="0 0 37 37"/);
  assert.match(svg, /<path d="M/);

  // Full roundtrip QR bit extraction & payload decode check (Version 4, 33x33)
  const n = matrix.length;
  // Extract 15-bit format word from top-left horizontal/vertical slots
  const tlCols = [0, 1, 2, 3, 4, 5, 7, 8];
  const tlRows = [7, 5, 4, 3, 2, 1, 0];
  let fmt = 0;
  for (const c of tlCols) fmt = (fmt << 1) | matrix[8][c];
  for (const r of tlRows) fmt = (fmt << 1) | matrix[r][8];
  const unmaskedFmt = fmt ^ 0x5412;
  const maskIdx = (unmaskedFmt >> 10) & 0x07;
  const eccBits = (unmaskedFmt >> 13) & 0x03;
  assert.equal(eccBits, 0b01);

  // Build reserved map for V4 (size 33, align [6, 26])
  const reserved = Array.from({ length: n }, () => Array(n).fill(false));
  const markBox = (r0, c0, r1, c1) => {
    for (let r = Math.max(0, r0); r <= Math.min(n - 1, r1); r++) {
      for (let c = Math.max(0, c0); c <= Math.min(n - 1, c1); c++) reserved[r][c] = true;
    }
  };
  markBox(-1, -1, 7, 7);
  markBox(-1, n - 8, 7, n);
  markBox(n - 8, -1, n, 7);
  markBox(24, 24, 28, 28); // alignment at (26, 26)
  for (let i = 8; i < n - 8; i++) {
    reserved[6][i] = true;
    reserved[i][6] = true;
  }
  reserved[n - 8][8] = true;
  for (const c of tlCols) reserved[8][c] = true;
  for (const r of tlRows) reserved[r][8] = true;
  for (let i = 0; i < 7; i++) reserved[n - 1 - i][8] = true;
  for (let i = 0; i < 8; i++) reserved[8][n - 8 + i] = true;

  const maskFn = [
    (r, c) => (r + c) % 2 === 0,
    (r) => r % 2 === 0,
    (_r, c) => c % 3 === 0,
    (r, c) => (r + c) % 3 === 0,
    (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
    (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
    (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
    (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0
  ][maskIdx];

  const readBits = [];
  let upward = true;
  for (let rightCol = n - 1; rightCol >= 1; rightCol -= 2) {
    if (rightCol === 6) rightCol = 5;
    for (let step = 0; step < n; step++) {
      const r = upward ? n - 1 - step : step;
      for (let dc = 0; dc < 2; dc++) {
        const c = rightCol - dc;
        if (!reserved[r][c]) {
          readBits.push(matrix[r][c] ^ (maskFn(r, c) ? 1 : 0));
        }
      }
    }
    upward = !upward;
  }

  // First 4 bits = 0100 (Byte mode), next 8 bits = byte length, next 8*len bits = exact URL!
  const mode = (readBits[0] << 3) | (readBits[1] << 2) | (readBits[2] << 1) | readBits[3];
  assert.equal(mode, 0b0100);
  let len = 0;
  for (let i = 0; i < 8; i++) len = (len << 1) | readBits[4 + i];
  assert.equal(len, deepLink.length);

  const outBytes = new Uint8Array(len);
  for (let b = 0; b < len; b++) {
    let val = 0;
    for (let k = 0; k < 8; k++) val = (val << 1) | readBits[12 + b * 8 + k];
    outBytes[b] = val;
  }
  assert.equal(new TextDecoder().decode(outBytes), deepLink);
});
