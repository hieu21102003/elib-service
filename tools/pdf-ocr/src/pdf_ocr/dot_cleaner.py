"""Remove horizontal dot leaders ('........') from scanned TOC images before OCR.

Ported from elib-service's src/toc/pgm-dot-cleaner.ts so RapidOCR PP-OCRv5 detection
and VietOCR recognition see clean [left title] and [right page number] regions without
hallucinating words on long dotted lines.
"""

from __future__ import annotations

import cv2
import numpy as np


def erase_dot_leaders(image_rgb: np.ndarray, dpi: int = 220) -> tuple[np.ndarray, int]:
    """Erase horizontal dot-leader chains on a copy of an RGB image.

    Returns (cleaned_rgb, erased_chains_count). Never mutates the input array.
    """
    if image_rgb.ndim != 3 or image_rgb.shape[2] < 3:
        return image_rgb.copy(), 0

    height, width = image_rgb.shape[:2]
    if width <= 0 or height <= 0:
        return image_rgb.copy(), 0

    gray = cv2.cvtColor(image_rgb[:, :, :3], cv2.COLOR_RGB2GRAY)

    effective_dpi = max(150.0, min(300.0, float(dpi)))
    s = effective_dpi / 250.0
    dark_threshold = 205
    max_dot_h = max(4, round(9 * s))
    max_merged_h = max(4, round(7 * s))
    max_single_dot_w = max(4, round(10 * s))
    max_merged_dots_w = max(12, round(55 * s))
    clear_above = max(5, round(9 * s))
    clear_below = max(4, round(7 * s))

    dark_mask = (gray < dark_threshold).astype(np.uint8)
    num_labels, _labels, stats, _centroids = cv2.connectedComponentsWithStats(
        dark_mask, connectivity=4
    )

    # Each candidate: (min_x, min_y, max_x, max_y, cy)
    candidates: list[tuple[int, int, int, int, float]] = []

    for label in range(1, num_labels):
        area = int(stats[label, cv2.CC_STAT_AREA])
        if area < 2:
            continue
        x = int(stats[label, cv2.CC_STAT_LEFT])
        y = int(stats[label, cv2.CC_STAT_TOP])
        bw = int(stats[label, cv2.CC_STAT_WIDTH])
        bh = int(stats[label, cv2.CC_STAT_HEIGHT])

        fits_dot = (bh <= max_dot_h and bw <= max_single_dot_w) or (
            bh <= max_merged_h and bw <= max_merged_dots_w
        )
        if not fits_dot:
            continue

        min_x = x
        min_y = y
        max_x = x + bw - 1
        max_y = y + bh - 1

        # Guard bands above and below so Vietnamese diacritics or letter bodies are never erased.
        bx0 = max(0, min_x - 1)
        bx1 = min(width - 1, max_x + 1)

        top_y0 = max(0, min_y - clear_above)
        top_y1 = min_y - 1
        if top_y1 >= top_y0:
            patch = dark_mask[top_y0 : top_y1 + 1, bx0 : bx1 + 1]
            top_dark = int(patch.sum())
            if patch.size > 0 and top_dark > 1 and (top_dark / patch.size) > 0.04:
                continue

        bot_y0 = max_y + 1
        bot_y1 = min(height - 1, max_y + clear_below)
        if bot_y1 >= bot_y0:
            patch = dark_mask[bot_y0 : bot_y1 + 1, bx0 : bx1 + 1]
            bot_dark = int(patch.sum())
            if patch.size > 0 and bot_dark > 1 and (bot_dark / patch.size) > 0.04:
                continue

        candidates.append((min_x, min_y, max_x, max_y, (min_y + max_y) / 2.0))

    if len(candidates) < 3:
        return image_rgb.copy(), 0

    candidates.sort(key=lambda c: (c[0], c[4]))

    min_gap_x = max(1, round(1 * s))
    max_gap_x = max(18, round(36 * s))
    max_step_dy = max(3, round(5 * s))
    min_span_x = max(35, round(62.5 * s))
    min_merged_span_x = max(45, round(70 * s))

    erased = [False] * len(candidates)
    erased_chains = 0
    out = image_rgb.copy()

    for i in range(len(candidates)):
        if erased[i]:
            continue

        chain = [i]
        in_chain = {i}
        cur_idx = i

        while True:
            cur = candidates[cur_idx]
            best_next = -1
            best_gap = 10**9
            best_dy = 1e9

            for j in range(cur_idx + 1, len(candidates)):
                if erased[j] or j in in_chain:
                    continue
                cand = candidates[j]
                gap_x = cand[0] - cur[2]
                if gap_x > max_gap_x:
                    break
                if gap_x < min_gap_x:
                    continue
                dy = abs(cand[4] - cur[4])
                if dy > max_step_dy:
                    continue
                if gap_x < best_gap or (gap_x == best_gap and dy < best_dy):
                    best_gap = gap_x
                    best_dy = dy
                    best_next = j

            if best_next < 0:
                break
            chain.append(best_next)
            in_chain.add(best_next)
            cur_idx = best_next

        first = candidates[chain[0]]
        last = candidates[chain[-1]]
        span_x = last[2] - first[0] + 1
        nearly_horizontal = abs(last[4] - first[4]) / max(1, span_x) <= 0.08
        valid_chain = (
            span_x >= min_span_x
            and nearly_horizontal
            and (len(chain) >= 5 or (len(chain) >= 3 and span_x >= min_merged_span_x))
        )
        if not valid_chain:
            continue

        erased_chains += 1
        for idx in chain:
            erased[idx] = True
            c_min_x, c_min_y, c_max_x, c_max_y, _cy = candidates[idx]
            x0 = max(0, c_min_x - 2)
            x1 = min(width, c_max_x + 3)
            y0 = max(0, c_min_y - 2)
            y1 = min(height, c_max_y + 3)
            out[y0:y1, x0:x1] = 255

    return out, erased_chains
