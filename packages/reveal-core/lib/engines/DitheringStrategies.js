/**
 * DitheringStrategies - Dithering Algorithms for Color Separation
 *
 * STRATEGY PATTERN: Implements various dithering algorithms for posterized images.
 * All algorithms operate in CIELAB space for perceptual accuracy.
 *
 * Algorithms:
 * - Error Diffusion: Floyd-Steinberg, Atkinson, Stucki
 * - Ordered Dithering: Bayer 8x8 (LPI-aware)
 *
 * Extracted from SeparationEngine for modularity.
 * Distance calculations use centralized LabDistance module.
 */

const logger = require("../utils/logger");
const {
    DistanceMetric,
    cie76SquaredInline,
    cie94SquaredInline,
    cie2000SquaredInline,
    DEFAULT_CIE94_PARAMS,
    preparePaletteChroma
} = require("../color/LabDistance");

/**
 * Compute squared Lab distance between a pixel and palette entry `j`
 * using the active distanceConfig (defaults to fast CIE76).
 * @private
 */
function _distSqForConfig(L, a, b, p, paletteIdx, distanceConfig, paletteChroma) {
    if (!distanceConfig || !distanceConfig.metric || distanceConfig.metric === DistanceMetric.CIE76) {
        return cie76SquaredInline(L, a, b, p.L, p.a, p.b);
    }
    if (distanceConfig.metric === DistanceMetric.CIE94) {
        const params = distanceConfig.cie94Params || DEFAULT_CIE94_PARAMS;
        const pChroma = paletteChroma ? paletteChroma[paletteIdx] : Math.sqrt(p.a * p.a + p.b * p.b);
        return cie94SquaredInline(p.L, p.a, p.b, L, a, b, pChroma, params.k1, params.k2);
    }
    if (distanceConfig.metric === DistanceMetric.CIE2000) {
        return cie2000SquaredInline(L, a, b, p.L, p.a, p.b);
    }
    return cie76SquaredInline(L, a, b, p.L, p.a, p.b);
}

/**
 * Standard 8x8 Bayer Matrix (values 0-63)
 * @constant
 */
const BAYER_MATRIX = [
    [ 0, 32,  8, 40,  2, 34, 10, 42],
    [48, 16, 56, 24, 50, 18, 58, 26],
    [12, 44,  4, 36, 14, 46,  6, 38],
    [60, 28, 52, 20, 62, 30, 54, 22],
    [ 3, 35, 11, 43,  1, 33,  9, 41],
    [51, 19, 59, 27, 49, 17, 57, 25],
    [15, 47,  7, 39, 13, 45,  5, 37],
    [63, 31, 55, 23, 61, 29, 53, 21]
];

/**
 * Finds the nearest palette color to a given Lab pixel
 * Uses squared CIE76 distances for performance (avoids sqrt)
 * Delegates to centralized LabDistance module.
 *
 * @param {number} L - Lightness (0-100)
 * @param {number} a - Green-red axis (-128 to 127)
 * @param {number} b - Blue-yellow axis (-128 to 127)
 * @param {Array<{L,a,b}>} labPalette - Palette colors
 * @param {number[]} [candidateIndices] - If given, restrict the search to
 *   these palette indices only (Bimodal Variance Gating: a macro-cell
 *   block straddling a hard edge is barred from matching a color that
 *   isn't actually present near either side of that edge -- see
 *   SeparationEngine._mapPixelsBlockDithered).
 * @returns {number} - Index of nearest color
 */
function getNearest(L, a, b, labPalette, candidateIndices = null, distanceConfig = null, paletteChroma = null) {
    let minDistSq = Infinity;
    let bestIdx = 0;

    if (candidateIndices) {
        for (const j of candidateIndices) {
            const p = labPalette[j];
            const distSq = _distSqForConfig(L, a, b, p, j, distanceConfig, paletteChroma);
            if (distSq < minDistSq) {
                minDistSq = distSq;
                bestIdx = j;
            }
        }
        return bestIdx;
    }

    for (let j = 0; j < labPalette.length; j++) {
        const p = labPalette[j];
        const distSq = _distSqForConfig(L, a, b, p, j, distanceConfig, paletteChroma);

        if (distSq < minDistSq) {
            minDistSq = distSq;
            bestIdx = j;
        }
    }

    return bestIdx;
}

/**
 * Finds the two nearest palette colors to a given Lab pixel
 * Uses squared distances for performance (avoids sqrt during comparison)
 * Delegates to centralized LabDistance module.
 *
 * @param {number} L - Lightness (0-100)
 * @param {number} a - Green-red axis (-128 to 127)
 * @param {number} b - Blue-yellow axis (-128 to 127)
 * @param {Array<{L,a,b}>} labPalette - Palette colors
 * @param {Object|null} [distanceConfig] - Distance metric config
 * @param {Float32Array|null} [paletteChroma] - Precomputed palette chromas for CIE94
 * @returns {{i1: number, i2: number, d1: number, d2: number}} - Indices and squared distances
 */
function getTwoNearest(L, a, b, labPalette, distanceConfig = null, paletteChroma = null) {
    let d1 = Infinity, d2 = Infinity;
    let i1 = 0, i2 = 0;

    for (let j = 0; j < labPalette.length; j++) {
        const p = labPalette[j];
        const distSq = _distSqForConfig(L, a, b, p, j, distanceConfig, paletteChroma);

        if (distSq < d1) {
            // New closest color
            d2 = d1; i2 = i1;
            d1 = distSq; i1 = j;
        } else if (distSq < d2) {
            // New second-closest color
            d2 = distSq; i2 = j;
        }
    }

    return { i1, i2, d1, d2 };
}

/**
 * Distributes Floyd-Steinberg error to 4 neighboring pixels
 * Pattern:       X   7/16
 *         3/16  5/16  1/16
 *
 * @param {Float32Array} buf - Error buffer (3 floats per pixel: L, a, b)
 * @param {number} x - Current pixel X coordinate
 * @param {number} y - Current pixel Y coordinate
 * @param {number} w - Image width
 * @param {number} h - Image height
 * @param {number} eL - L channel error
 * @param {number} eA - a channel error
 * @param {number} eB - b channel error
 */
function distributeFloydSteinbergError(buf, x, y, w, h, eL, eA, eB) {
    const add = (nx, ny, weight) => {
        if (nx >= 0 && nx < w && ny >= 0 && ny < h) {
            const idx = (ny * w + nx) * 3;
            buf[idx]     += eL * weight;
            buf[idx + 1] += eA * weight;
            buf[idx + 2] += eB * weight;
        }
    };

    add(x + 1, y,     7/16); // Right
    add(x - 1, y + 1, 3/16); // Bottom-Left
    add(x,     y + 1, 5/16); // Bottom
    add(x + 1, y + 1, 1/16); // Bottom-Right
}

/**
 * Distributes Atkinson error to 6 neighboring pixels
 * Pattern:       X   1/8  1/8
 *         1/8   1/8  1/8
 *               1/8
 * Total distributed: 6/8 = 75% (25% intentionally discarded)
 *
 * @param {Float32Array} buf - Error buffer (3 floats per pixel: L, a, b)
 * @param {number} x - Current pixel X coordinate
 * @param {number} y - Current pixel Y coordinate
 * @param {number} w - Image width
 * @param {number} h - Image height
 * @param {number} eL - L channel error
 * @param {number} eA - a channel error
 * @param {number} eB - b channel error
 * @param {number} weight - Weight per neighbor (1/8)
 */
function distributeAtkinsonError(buf, x, y, w, h, eL, eA, eB, weight) {
    const add = (nx, ny) => {
        if (nx >= 0 && nx < w && ny >= 0 && ny < h) {
            const idx = (ny * w + nx) * 3;
            buf[idx]     += eL * weight;
            buf[idx + 1] += eA * weight;
            buf[idx + 2] += eB * weight;
        }
    };

    // Row 0 (current row, right side)
    add(x + 1, y);     // Right
    add(x + 2, y);     // Right+2

    // Row 1 (next row)
    add(x - 1, y + 1); // Bottom-Left
    add(x,     y + 1); // Bottom
    add(x + 1, y + 1); // Bottom-Right

    // Row 2 (two rows down)
    add(x,     y + 2); // Bottom+2
}

/**
 * Distributes Stucki error to 12 neighboring pixels
 * Pattern (weights out of 42):
 *              X   8   4
 *        2  4  8  4  2
 *        1  2  4  2  1
 * Total distributed: 42/42 = 100% (all error distributed)
 *
 * @param {Float32Array} buf - Error buffer (3 floats per pixel: L, a, b)
 * @param {number} x - Current pixel X coordinate
 * @param {number} y - Current pixel Y coordinate
 * @param {number} w - Image width
 * @param {number} h - Image height
 * @param {number} eL - L channel error
 * @param {number} eA - a channel error
 * @param {number} eB - b channel error
 */
function distributeStuckiError(buf, x, y, w, h, eL, eA, eB) {
    const add = (nx, ny, weight) => {
        if (nx >= 0 && nx < w && ny >= 0 && ny < h) {
            const idx = (ny * w + nx) * 3;
            const factor = weight / 42;
            buf[idx]     += eL * factor;
            buf[idx + 1] += eA * factor;
            buf[idx + 2] += eB * factor;
        }
    };

    // Row 0 (current row, right side)
    add(x + 1, y, 8);      // Right
    add(x + 2, y, 4);      // Right+2

    // Row 1 (next row, wider distribution)
    add(x - 2, y + 1, 2);  // Bottom-Left-2
    add(x - 1, y + 1, 4);  // Bottom-Left
    add(x,     y + 1, 8);  // Bottom
    add(x + 1, y + 1, 4);  // Bottom-Right
    add(x + 2, y + 1, 2);  // Bottom-Right+2

    // Row 2 (two rows down)
    add(x - 2, y + 2, 1);  // Bottom+2-Left-2
    add(x - 1, y + 2, 2);  // Bottom+2-Left
    add(x,     y + 2, 4);  // Bottom+2
    add(x + 1, y + 2, 2);  // Bottom+2-Right
    add(x + 2, y + 2, 1);  // Bottom+2-Right+2
}

/**
 * Floyd-Steinberg Error Diffusion in CIELAB space
 * Propagates quantization error to neighboring pixels for smooth gradients
 *
 * @param {Uint16Array} rawBytes - 16-bit Lab data (L: 0-32768, a/b: 0-32768 neutral=16384)
 * @param {Array<{L,a,b}>} labPalette - Palette in perceptual Lab ranges
 * @param {number} width - Image width (required for error diffusion)
 * @param {number} height - Image height (required for error diffusion)
 * @param {Function} onProgress - Progress callback
 * @returns {Promise<Uint8Array>} - Palette indices
 */
async function floydSteinberg(rawBytes, labPalette, width, height, onProgress, blockGating = null, distanceConfig = null) {
    const pixelCount = rawBytes.length / 3;
    const colorIndices = new Uint8Array(pixelCount);

    // Handle empty palette gracefully
    if (!labPalette || labPalette.length === 0) {
        return colorIndices;
    }

    const paletteChroma = (distanceConfig && distanceConfig.metric === DistanceMetric.CIE94)
        ? preparePaletteChroma(labPalette)
        : null;

    // Error buffer: L, a, b errors for each pixel (Float32 for fractional accuracy)
    const errorBuf = new Float32Array(rawBytes.length);

    const CHUNK_SIZE = 32768; // Smaller chunk for dithering overhead (181 rows of 1024px)


    // CRITICAL: Process row-by-row, left-to-right for error propagation
    // Cannot use random-access chunking like nearest-neighbor
    for (let i = 0; i < pixelCount; i++) {
        const pxIdx = i * 3;
        const y = Math.floor(i / width);
        const x = i % width;

        // 1. Get original 16-bit Lab + accumulated error from neighbors
        let L = (rawBytes[pxIdx] / 32768) * 100 + errorBuf[pxIdx];
        let a = (rawBytes[pxIdx + 1] - 16384) * (128 / 16384) + errorBuf[pxIdx + 1];
        let b = (rawBytes[pxIdx + 2] - 16384) * (128 / 16384) + errorBuf[pxIdx + 2];

        // Clamp to valid Lab ranges
        L = Math.max(0, Math.min(100, L));
        a = Math.max(-128, Math.min(127, a));
        b = Math.max(-128, Math.min(127, b));

        // 2. Find nearest palette color (restricted to this block's local
        // candidates if BVG flagged it as a hard edge -- see blockGating doc
        // on the function signature)
        const candidateIndices = blockGating?.candidates?.get(i);
        const bestIdx = getNearest(L, a, b, labPalette, candidateIndices, distanceConfig, paletteChroma);
        colorIndices[i] = bestIdx;

        // 3. Calculate quantization error
        const chosen = labPalette[bestIdx];
        const errL = L - chosen.L;
        const errA = a - chosen.a;
        const errB = b - chosen.b;

        // 4. Distribute error to neighbors (Floyd-Steinberg pattern).
        // Always -- BVG-flagged blocks are NOT exempted from this (see
        // collab/debate.md 2026-11-12, "Error Zeroing as Integrator
        // Reset"): zeroing it here used to reset the error-diffusion
        // chain's continuous phase at every flagged block, which in a
        // text-dense row happens constantly and corrupted everything
        // downstream, not just the flagged block. Candidate gating
        // already keeps the error small and collinear with the block's
        // real local colors, so it decays naturally within a few cells
        // instead of needing to be suppressed.
        distributeFloydSteinbergError(errorBuf, x, y, width, height, errL, errA, errB);

        // UI Yielding (every CHUNK_SIZE pixels)
        if (i % CHUNK_SIZE === 0 && onProgress) {
            onProgress(Math.round((i / pixelCount) * 100));
            await new Promise(resolve => setTimeout(resolve, 0));
        }
    }

    if (onProgress) onProgress(100);
    return colorIndices;
}

/**
 * Atkinson Error Diffusion in CIELAB space
 * Classic algorithm from Bill Atkinson (original Macintosh)
 * Distributes only 75% of error for high-contrast, crisp output
 *
 * @param {Uint16Array} rawBytes - 16-bit Lab data (L: 0-32768, a/b: 0-32768 neutral=16384)
 * @param {Array<{L,a,b}>} labPalette - Palette in perceptual Lab ranges
 * @param {number} width - Image width
 * @param {number} height - Image height
 * @param {Function} onProgress - Progress callback
 * @returns {Promise<Uint8Array>} - Palette indices
 */
async function atkinson(rawBytes, labPalette, width, height, onProgress, blockGating = null, distanceConfig = null) {
    const pixelCount = rawBytes.length / 3;
    const colorIndices = new Uint8Array(pixelCount);

    // Handle empty palette gracefully
    if (!labPalette || labPalette.length === 0) {
        return colorIndices;
    }

    const paletteChroma = (distanceConfig && distanceConfig.metric === DistanceMetric.CIE94)
        ? preparePaletteChroma(labPalette)
        : null;

    // Error buffer: L, a, b errors for each pixel (Float32 for fractional accuracy)
    const errorBuf = new Float32Array(rawBytes.length);

    const CHUNK_SIZE = 32768; // Smaller chunk for dithering overhead


    // CRITICAL: Process row-by-row, left-to-right for error propagation
    for (let i = 0; i < pixelCount; i++) {
        const pxIdx = i * 3;
        const y = Math.floor(i / width);
        const x = i % width;

        // 1. Get original 16-bit Lab + accumulated error from neighbors
        let L = (rawBytes[pxIdx] / 32768) * 100 + errorBuf[pxIdx];
        let a = (rawBytes[pxIdx + 1] - 16384) * (128 / 16384) + errorBuf[pxIdx + 1];
        let b = (rawBytes[pxIdx + 2] - 16384) * (128 / 16384) + errorBuf[pxIdx + 2];

        // Clamp to valid Lab ranges
        L = Math.max(0, Math.min(100, L));
        a = Math.max(-128, Math.min(127, a));
        b = Math.max(-128, Math.min(127, b));

        // 2. Find nearest palette color (restricted to this block's local
        // candidates if BVG flagged it as a hard edge)
        const candidateIndices = blockGating?.candidates?.get(i);
        const bestIdx = getNearest(L, a, b, labPalette, candidateIndices, distanceConfig, paletteChroma);
        colorIndices[i] = bestIdx;

        // 3. Calculate quantization error
        const chosen = labPalette[bestIdx];
        const errL = L - chosen.L;
        const errA = a - chosen.a;
        const errB = b - chosen.b;

        // 4. Distribute error to 6 neighbors (Atkinson pattern). Always
        // -- see floydSteinberg's identical comment above for why BVG-
        // flagged blocks are no longer exempted from this.
        const weight = 1 / 8;
        distributeAtkinsonError(errorBuf, x, y, width, height, errL, errA, errB, weight);

        // UI Yielding (every CHUNK_SIZE pixels)
        if (i % CHUNK_SIZE === 0 && onProgress) {
            onProgress(Math.round((i / pixelCount) * 100));
            await new Promise(resolve => setTimeout(resolve, 0));
        }
    }

    if (onProgress) onProgress(100);
    return colorIndices;
}

/**
 * Stucki Error Diffusion in CIELAB space
 * Enhanced error diffusion algorithm with wider neighborhood
 * Distributes to 12 neighbors for high-fidelity photographic transitions
 *
 * @param {Uint16Array} rawBytes - 16-bit Lab data (L: 0-32768, a/b: 0-32768 neutral=16384)
 * @param {Array<{L,a,b}>} labPalette - Palette in perceptual Lab ranges
 * @param {number} width - Image width
 * @param {number} height - Image height
 * @param {Function} onProgress - Progress callback
 * @returns {Promise<Uint8Array>} - Palette indices
 */
async function stucki(rawBytes, labPalette, width, height, onProgress, blockGating = null, distanceConfig = null) {
    const pixelCount = rawBytes.length / 3;
    const colorIndices = new Uint8Array(pixelCount);

    // Handle empty palette gracefully
    if (!labPalette || labPalette.length === 0) {
        return colorIndices;
    }

    const paletteChroma = (distanceConfig && distanceConfig.metric === DistanceMetric.CIE94)
        ? preparePaletteChroma(labPalette)
        : null;

    // Error buffer: L, a, b errors for each pixel (Float32 for fractional accuracy)
    const errorBuf = new Float32Array(rawBytes.length);

    const CHUNK_SIZE = 32768; // Smaller chunk for dithering overhead


    // CRITICAL: Process row-by-row, left-to-right for error propagation
    for (let i = 0; i < pixelCount; i++) {
        const pxIdx = i * 3;
        const y = Math.floor(i / width);
        const x = i % width;

        // 1. Get original 16-bit Lab + accumulated error from neighbors
        let L = (rawBytes[pxIdx] / 32768) * 100 + errorBuf[pxIdx];
        let a = (rawBytes[pxIdx + 1] - 16384) * (128 / 16384) + errorBuf[pxIdx + 1];
        let b = (rawBytes[pxIdx + 2] - 16384) * (128 / 16384) + errorBuf[pxIdx + 2];

        // Clamp to valid Lab ranges
        L = Math.max(0, Math.min(100, L));
        a = Math.max(-128, Math.min(127, a));
        b = Math.max(-128, Math.min(127, b));

        // 2. Find nearest palette color (restricted to this block's local
        // candidates if BVG flagged it as a hard edge)
        const candidateIndices = blockGating?.candidates?.get(i);
        const bestIdx = getNearest(L, a, b, labPalette, candidateIndices, distanceConfig, paletteChroma);
        colorIndices[i] = bestIdx;

        // 3. Calculate quantization error
        const chosen = labPalette[bestIdx];
        const errL = L - chosen.L;
        const errA = a - chosen.a;
        const errB = b - chosen.b;

        // 4. Distribute error to 12 neighbors (Stucki pattern). Always --
        // see floydSteinberg's identical comment above for why BVG-
        // flagged blocks are no longer exempted from this.
        // Stucki uses 42 as denominator (all error distributed)
        distributeStuckiError(errorBuf, x, y, width, height, errL, errA, errB);

        // UI Yielding (every CHUNK_SIZE pixels)
        if (i % CHUNK_SIZE === 0 && onProgress) {
            onProgress(Math.round((i / pixelCount) * 100));
            await new Promise(resolve => setTimeout(resolve, 0));
        }
    }

    if (onProgress) onProgress(100);
    return colorIndices;
}

/**
 * Bayer 8x8 Ordered Dithering (LPI-Aware)
 * Uses classic Bayer matrix for retro crosshatch pattern
 *
 * LPI-AWARE MODE (Rule of 7):
 * When scale > 1, the Bayer matrix is sampled at Macro-Cell coordinates
 * instead of per-pixel. This clusters dots into groups that won't fall
 * through screen mesh openings (prevents "Sieve Effect").
 *
 * @param {Uint16Array} rawBytes - 16-bit Lab data (L: 0-32768, a/b: 0-32768 neutral=16384)
 * @param {Array<{L,a,b}>} labPalette - Palette in perceptual Lab ranges
 * @param {number} width - Image width
 * @param {number} height - Image height
 * @param {Function} onProgress - Progress callback
 * @param {number} scale - Macro-Cell size in pixels (1 = no clustering, >1 = LPI-aware)
 * @returns {Promise<Uint8Array>} - Palette indices
 */
async function bayer(rawBytes, labPalette, width, height, onProgress, scale = 1, distanceConfig = null) {
    const pixelCount = rawBytes.length / 3;
    const colorIndices = new Uint8Array(pixelCount);

    // Handle empty palette gracefully
    if (!labPalette || labPalette.length === 0) {
        return colorIndices;
    }

    // Handle single-color palette (no dithering needed)
    if (labPalette.length === 1) {
        return colorIndices;
    }

    const paletteChroma = (distanceConfig && distanceConfig.metric === DistanceMetric.CIE94)
        ? preparePaletteChroma(labPalette)
        : null;

    const CHUNK_SIZE = 65536; // 64k pixels per UI yield


    for (let i = 0; i < pixelCount; i++) {
        const pxIdx = i * 3;
        const x = i % width;
        const y = Math.floor(i / width);

        // Unpack 16-bit Lab to perceptual ranges
        const L = (rawBytes[pxIdx] / 32768) * 100;
        const a = (rawBytes[pxIdx + 1] - 16384) * (128 / 16384);
        const b = (rawBytes[pxIdx + 2] - 16384) * (128 / 16384);

        // Find the TWO closest palette colors using squared distances (faster),
        // then take sqrt for linear perceptual mixing ratio so midtones are not
        // quadratically crushed toward the nearer color.
        const { i1, i2, d1, d2 } = getTwoNearest(L, a, b, labPalette, distanceConfig, paletteChroma);

        // Bayer Decision Logic
        // Calculate linear relative closeness ratio (0.0 to 1.0)
        const s1 = Math.sqrt(d1);
        const s2 = Math.sqrt(d2);
        const totalDist = s1 + s2;
        const ratio = totalDist === 0 ? 0 : s1 / totalDist;

        // LPI-AWARE: Sample Bayer matrix at Macro-Cell coordinates
        // When scale > 1, multiple pixels share the same threshold value
        // This creates "Macro-Cells" that form stable dot clusters on screen mesh
        const cellX = Math.floor(x / scale);
        const cellY = Math.floor(y / scale);

        // Lookup threshold from Bayer matrix (tiled across Macro-Cells)
        // Normalize from 0-63 to 0-1 range
        const threshold = (BAYER_MATRIX[cellY % 8][cellX % 8] + 0.5) / 64;

        // Decide which palette index to assign
        colorIndices[i] = (ratio > threshold) ? i2 : i1;

        // UI Yielding (every CHUNK_SIZE pixels)
        if (i % CHUNK_SIZE === 0 && onProgress) {
            onProgress(Math.round((i / pixelCount) * 100));
            await new Promise(resolve => setTimeout(resolve, 0));
        }
    }

    if (onProgress) onProgress(100);
    return colorIndices;
}

/**
 * All available dithering strategies
 */
const DitheringStrategies = {
    'floyd-steinberg': floydSteinberg,
    'atkinson': atkinson,
    'stucki': stucki,
    'bayer': bayer
};

module.exports = {
    DitheringStrategies,
    floydSteinberg,
    atkinson,
    stucki,
    bayer,
    // Helpers (exposed for testing)
    getNearest,
    getTwoNearest,
    BAYER_MATRIX
};
