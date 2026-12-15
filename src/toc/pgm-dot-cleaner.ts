/**
 * Khử dãy chấm dẫn (dot leaders: "...........") trên ảnh xám PGM (P5) trước khi đưa vào Tesseract.
 * Giúp Tesseract đọc sạch tiêu đề bên trái và số trang mép phải thay vì ảo giác thành chuỗi rác.
 */

export interface ParsedPgmImage {
  width: number;
  height: number;
  maxVal: number;
  pixels: Uint8Array;
}

export interface DotCleanStats {
  erasedBlobs: number;
  erasedChains: number;
}

function isPgmWhitespace(byte: number): boolean {
  return byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d;
}

/**
 * Đọc ảnh PGM binary (magic P5, maxVal = 255). Trả `null` nếu buffer không đúng chuẩn P5.
 */
export function parsePgmP5(buf: Buffer): ParsedPgmImage | null {
  if (!buf || buf.length < 9) return null;
  let pos = 0;

  const readToken = (): string | null => {
    while (pos < buf.length) {
      const b = buf[pos];
      if (isPgmWhitespace(b)) {
        pos++;
        continue;
      }
      if (b === 0x23) {
        // Bỏ qua dòng comment #...
        while (pos < buf.length && buf[pos] !== 0x0a && buf[pos] !== 0x0d) {
          pos++;
        }
        continue;
      }
      break;
    }
    if (pos >= buf.length) return null;
    const start = pos;
    while (pos < buf.length && !isPgmWhitespace(buf[pos]) && buf[pos] !== 0x23) {
      pos++;
    }
    return buf.subarray(start, pos).toString('ascii');
  };

  const magic = readToken();
  if (magic !== 'P5') return null;

  const wTok = readToken();
  const hTok = readToken();
  const maxTok = readToken();
  if (!wTok || !hTok || !maxTok) return null;

  const width = Number.parseInt(wTok, 10);
  const height = Number.parseInt(hTok, 10);
  const maxVal = Number.parseInt(maxTok, 10);
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    !Number.isInteger(maxVal) ||
    width <= 0 ||
    height <= 0 ||
    maxVal !== 255
  ) {
    return null;
  }

  // Đúng 1 byte trắng ngăn cách maxVal với dữ liệu pixel thô
  if (pos >= buf.length || !isPgmWhitespace(buf[pos])) {
    return null;
  }
  pos++;

  const pixelCount = width * height;
  if (pos + pixelCount > buf.length) return null;

  const pixels = new Uint8Array(buf.subarray(pos, pos + pixelCount));
  return { width, height, maxVal, pixels };
}

/**
 * Đóng gói lại buffer ảnh PGM binary `P5`.
 */
export function encodePgmP5(width: number, height: number, pixels: Uint8Array): Buffer {
  const header = Buffer.from(`P5\n${width} ${height}\n255\n`, 'ascii');
  return Buffer.concat([
    header,
    Buffer.from(pixels.buffer, pixels.byteOffset, pixels.byteLength),
  ]);
}

interface DotCandidate {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  cy: number;
}

/**
 * Tìm các chuỗi chấm dẫn nằm ngang có khoảng trống sạch phía trên/dưới (không chạm dấu tiếng Việt
 * hay dấu câu) và tô trắng (`255`) cả quầng nén JPEG quanh từng chấm.
 */
export function eraseDotLeadersInGrayscale(
  pixels: Uint8Array,
  width: number,
  height: number,
  dpi = 250
): DotCleanStats {
  const total = width * height;
  if (width <= 0 || height <= 0 || pixels.length < total) {
    return { erasedBlobs: 0, erasedChains: 0 };
  }

  const effectiveDpi = Number.isFinite(dpi) ? Math.max(150, Math.min(300, dpi)) : 250;
  const s = effectiveDpi / 250;
  const darkThreshold = 195;
  const maxDotH = Math.max(4, Math.round(9 * s));
  const maxMergedH = Math.max(4, Math.round(7 * s));
  const maxSingleDotW = Math.max(4, Math.round(10 * s));
  const maxMergedDotsW = Math.max(12, Math.round(55 * s));
  const clearAbove = Math.max(6, Math.round(10 * s));
  const clearBelow = Math.max(5, Math.round(8 * s));

  const visited = new Uint8Array(total);
  let queue = new Int32Array(Math.min(total, 65_536));
  const candidates: DotCandidate[] = [];

  for (let startIdx = 0; startIdx < total; startIdx++) {
    if (visited[startIdx] || pixels[startIdx] >= darkThreshold) continue;

    visited[startIdx] = 1;
    let head = 0;
    let tail = 0;
    queue[tail++] = startIdx;

    const sy = Math.floor(startIdx / width);
    const sx = startIdx - sy * width;
    let minX = sx;
    let maxX = sx;
    let minY = sy;
    let maxY = sy;
    let count = 0;

    while (head < tail) {
      const idx = queue[head++];
      count++;
      const y = Math.floor(idx / width);
      const x = idx - y * width;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;

      const pushNeighbor = (nIdx: number) => {
        if (visited[nIdx] || pixels[nIdx] >= darkThreshold) return;
        visited[nIdx] = 1;
        if (tail >= queue.length) {
          const grown = new Int32Array(Math.min(total, queue.length * 2));
          grown.set(queue);
          queue = grown;
        }
        queue[tail++] = nIdx;
      };

      if (x > 0) pushNeighbor(idx - 1);
      if (x + 1 < width) pushNeighbor(idx + 1);
      if (y > 0) pushNeighbor(idx - width);
      if (y + 1 < height) pushNeighbor(idx + width);
    }

    if (count < 2) continue;
    const bw = maxX - minX + 1;
    const bh = maxY - minY + 1;
    const fitsDotSize =
      (bh <= maxDotH && bw <= maxSingleDotW) || (bh <= maxMergedH && bw <= maxMergedDotsW);
    if (!fitsDotSize) continue;

    // Kiểm tra dải trắng phía trên & dưới để không bao giờ xóa nhầm dấu nặng/sắc/mũ hay nét chữ
    const bx0 = Math.max(0, minX - 1);
    const bx1 = Math.min(width - 1, maxX + 1);

    const topY0 = Math.max(0, minY - clearAbove);
    const topY1 = minY - 1;
    let topDark = 0;
    let topArea = 0;
    if (topY1 >= topY0) {
      topArea = (topY1 - topY0 + 1) * (bx1 - bx0 + 1);
      for (let yy = topY0; yy <= topY1; yy++) {
        const rowOff = yy * width;
        for (let xx = bx0; xx <= bx1; xx++) {
          if (pixels[rowOff + xx] < darkThreshold) topDark++;
        }
      }
    }
    if (topArea > 0 && topDark > 1 && topDark / topArea > 0.04) continue;

    const botY0 = maxY + 1;
    const botY1 = Math.min(height - 1, maxY + clearBelow);
    let botDark = 0;
    let botArea = 0;
    if (botY1 >= botY0) {
      botArea = (botY1 - botY0 + 1) * (bx1 - bx0 + 1);
      for (let yy = botY0; yy <= botY1; yy++) {
        const rowOff = yy * width;
        for (let xx = bx0; xx <= bx1; xx++) {
          if (pixels[rowOff + xx] < darkThreshold) botDark++;
        }
      }
    }
    if (botArea > 0 && botDark > 1 && botDark / botArea > 0.04) continue;

    candidates.push({
      minX,
      minY,
      maxX,
      maxY,
      cy: (minY + maxY) / 2,
    });
  }

  if (candidates.length < 3) {
    return { erasedBlobs: 0, erasedChains: 0 };
  }

  candidates.sort((a, b) => (a.minX !== b.minX ? a.minX - b.minX : a.cy - b.cy));

  const minGapX = Math.max(1, Math.round(1 * s));
  const maxGapX = Math.round(36 * s);
  const maxStepDy = Math.max(4, Math.round(5 * s));
  const minSpanX = Math.round(45 * s);
  const minMergedSpanX = Math.round(60 * s);

  const erased = new Uint8Array(candidates.length);
  let erasedBlobs = 0;
  let erasedChains = 0;

  for (let i = 0; i < candidates.length; i++) {
    if (erased[i]) continue;

    const chainIndices: number[] = [i];
    const inChain = new Set<number>([i]);
    let curIdx = i;

    while (true) {
      const cur = candidates[curIdx];
      let bestNext = -1;
      let bestGap = Number.POSITIVE_INFINITY;
      let bestDy = Number.POSITIVE_INFINITY;

      for (let j = curIdx + 1; j < candidates.length; j++) {
        if (erased[j] || inChain.has(j)) continue;
        const cand = candidates[j];
        const gapX = cand.minX - cur.maxX;
        if (cand.minX - cur.maxX > maxGapX) break;
        if (gapX < minGapX) continue;
        const dy = Math.abs(cand.cy - cur.cy);
        if (dy > maxStepDy) continue;
        if (gapX < bestGap || (gapX === bestGap && dy < bestDy)) {
          bestGap = gapX;
          bestDy = dy;
          bestNext = j;
        }
      }

      if (bestNext < 0) break;
      chainIndices.push(bestNext);
      inChain.add(bestNext);
      curIdx = bestNext;
    }

    const first = candidates[chainIndices[0]];
    const last = candidates[chainIndices[chainIndices.length - 1]];
    const spanX = last.maxX - first.minX + 1;
    const isNearlyHorizontal = Math.abs(last.cy - first.cy) / Math.max(1, spanX) <= 0.08;
    const isValidChain =
      spanX >= minSpanX &&
      isNearlyHorizontal &&
      (chainIndices.length >= 5 || (chainIndices.length >= 3 && spanX >= minMergedSpanX));

    if (!isValidChain) continue;

    erasedChains++;
    for (const idx of chainIndices) {
      erased[idx] = 1;
      erasedBlobs++;
      const c = candidates[idx];
      const x0 = Math.max(0, c.minX - 1);
      const x1 = Math.min(width - 1, c.maxX + 1);
      const y0 = Math.max(0, c.minY - 1);
      const y1 = Math.min(height - 1, c.maxY + 1);
      for (let yy = y0; yy <= y1; yy++) {
        const rowOff = yy * width;
        for (let xx = x0; xx <= x1; xx++) {
          pixels[rowOff + xx] = 255;
        }
      }
    }
  }

  return { erasedBlobs, erasedChains };
}

/**
 * Khử dãy chấm dẫn trên buffer ảnh PGM (P5); trả buffer gốc nếu không có chuỗi chấm nào được xóa.
 */
export function cleanPgmDotLeadersBuffer(
  pgmBuffer: Buffer,
  dpi = 250
): { buffer: Buffer; erasedBlobs: number; erasedChains: number } {
  const parsed = parsePgmP5(pgmBuffer);
  if (!parsed) {
    return { buffer: pgmBuffer, erasedBlobs: 0, erasedChains: 0 };
  }
  const stats = eraseDotLeadersInGrayscale(parsed.pixels, parsed.width, parsed.height, dpi);
  if (stats.erasedChains === 0) {
    return { buffer: pgmBuffer, erasedBlobs: 0, erasedChains: 0 };
  }
  return {
    buffer: encodePgmP5(parsed.width, parsed.height, parsed.pixels),
    erasedBlobs: stats.erasedBlobs,
    erasedChains: stats.erasedChains,
  };
}
