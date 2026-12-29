/**
 * SeparationEngine.js
 *
 * ARCHITECTURE: Pure Lab Stream (Phase 4)
 * - Operates entirely in CIELAB space to avoid sRGB gamut clipping.
 * - Uses Squared Euclidean Distance for high-performance pixel mapping.
 * - Eliminates RGB as a middleman for feature discovery.
 *
 * MODULAR ARCHITECTURE (v2.0):
 * - Dithering algorithms extracted to DitheringStrategies.js
 * - Distance calculations centralized in LabDistance.js
 * - SeparationEngine handles routing and core separation logic
 *
 * CONFIGURABLE DISTANCE (v2.2):
 * - Supports CIE76, CIE94, and CIE2000 distance metrics
 * - CIE76: Fast, good for posters/graphics
 * - CIE94: Perceptual, good for photographs
 * - CIE2000: Museum grade, best for 16-bit files and blue/violet tones
 */

const logger = require("../utils/logger");
const DitheringStrategies = require("./DitheringStrategies");
const { minDotPx } = require("../utils/MeshPhysics");
const {
    DistanceMetric,
    // Perceptual space functions (deprecated for 16-bit pipelines)
    cie76WeightedSquaredInline,
    cie94SquaredInline,
    cie2000SquaredInline,
    preparePaletteChroma,
    normalizeDistanceConfig,
    // Native 16-bit integer functions
    cie76WeightedSquaredInline16,
    cie94SquaredInline16,
    preparePaletteChroma16,
    SNAP_THRESHOLD_SQ_16,
    LAB16_AB_NEUTRAL,
    DEFAULT_CIE94_PARAMS_16
} = require("../color/LabDistance");
const {
    LAB16_L_MAX,
    AB_SCALE,
    perceptualToEngine16,
    engine16ToPerceptual
} = require("../color/LabEncoding");

/**
 * @typedef {Object} SeparateOptions
 * @property {string} [ditherType='none'] - 'none'|'floyd-steinberg'|'bayer'|'atkinson'|'stucki'
 * @property {string} [distanceMetric='cie76'] - 'cie76'|'cie94'|'cie2000'
 * @property {number} [meshCount] - Screen mesh TPI (e.g., 230, 305) for LPI-aware Macro-Cell dithering
 * @property {number} [dpi=300] - Image DPI for dither scale calculation
 * @property {Object} [cie94Params] - CIE94 custom parameters {kL, k1, k2}
 */

class SeparationEngine {
    /**
     * REFACTORED: mapPixelsToPaletteAsync
     * Optimized for Adobe UXP single-threaded performance.
     *
     * ARCHITECT'S OPTIMIZATIONS:
     * - Float32Array for palette (better math performance)
     * - Perceptual Lab space calculations (correct distance metric)
     * - Spatial locality first (check last winner before full search)
     * - 64K chunk size (fewer yields, better throughput)
     *
     * DITHERING SUPPORT:
     * - Supports Floyd-Steinberg error diffusion (requires width/height)
     * - Supports Bayer ordered dithering (requires width/height)
     * - Defaults to nearest-neighbor (fast, posterized look)
     *
     * LPI-AWARE DITHERING (Rule of 7):
     * - When meshCount is provided, dithering patterns are scaled to form "Macro-Cells"
     * - Prevents "Sieve Effect" where dots fall through mesh openings
     * - scale = MeshPhysics.minDotPx(meshCount, dpi) — same rounding as the
     *   despeckle floor (MechanicalKnobs.enforceMeshRuleOfSeven), so Macro-Cells
     *   are never built smaller than what the despeckle pass requires
     *
     * CONFIGURABLE DISTANCE METRIC (v2.1):
     * - distanceMetric: 'cie76' (default) or 'cie94'
     * - CIE94 provides better perceptual accuracy for saturated colors (~2x slower)
     *
     * @param {Uint16Array} rawBytes - Raw Lab bytes (16-bit encoding: L 0-32768, a/b 0-32768 neutral=16384)
     * @param {Array} labPalette - Array of {L, a, b} objects (perceptual ranges)
     * @param {Function} onProgress - Progress callback (0-100)
     * @param {number} width - Image width (required for dithering)
     * @param {number} height - Image height (required for dithering)
     * @param {Object} options - Options object:
     *   - ditherType: 'none'|'floyd-steinberg'|'bayer'|'atkinson'|'stucki'
     *   - meshCount: Screen mesh TPI (e.g., 230, 305) - enables LPI-aware Macro-Cell clustering
     *   - dpi: Image DPI (default: 300) - used with meshCount for scale calculation
     *   - distanceMetric: 'cie76' (default) or 'cie94'
     *   - cie94Params: { kL, k1, k2 } - CIE94 parameters (optional)
     * @returns {Promise<Uint8Array>} - Array of palette indices per pixel
     */
    static async mapPixelsToPaletteAsync(rawBytes, labPalette, onProgress, width = null, height = null, options = {}) {
        // --- Input validation ---
        if (!rawBytes || !(rawBytes instanceof Uint16Array || rawBytes instanceof Uint8Array || rawBytes instanceof Uint8ClampedArray)) {
            throw new Error('mapPixelsToPaletteAsync: rawBytes must be a typed array (Uint8Array, Uint8ClampedArray, or Uint16Array)');
        }
        if (rawBytes.length < 3) {
            throw new Error('mapPixelsToPaletteAsync: rawBytes must contain at least one pixel (3 values)');
        }
        if (!labPalette || !Array.isArray(labPalette) || labPalette.length === 0) {
            throw new Error('mapPixelsToPaletteAsync: labPalette must be a non-empty array of {L, a, b} objects');
        }

        const ditherType = options.ditherType || 'none';
        const meshCount = options.meshCount || options.mesh || null;  // Accept both names
        const dpi = options.dpi || 300;
        const ruleOfN = options.ruleOfN || options.printFactor || null;
        const threadDiaUm = options.threadDiaUm || 0;
        const distanceConfig = normalizeDistanceConfig(options);

        // Calculate LPI-aware Macro-Cell scale matching the 2x isolated-dot floor
        // in MechanicalKnobs.enforceMeshRuleOfSeven so every dither dot is built
        // big enough to survive Rule-of-N enforcement and stay open across 20-30 pulls.
        // If no meshCount provided, scale = 1 (no clustering).
        let scale = 1;
        if (meshCount) {
            const floorPx = minDotPx(meshCount, dpi, ruleOfN, threadDiaUm);
            scale = floorPx > 1 ? floorPx * 2 : floorPx;
        }

        // If no width/height or ditherType is 'none', use fast nearest-neighbor
        if (!width || !height || ditherType === 'none') {
            return this._mapPixelsNearestNeighbor(rawBytes, labPalette, onProgress, distanceConfig);
        }

        // Route to appropriate dithering strategy
        const strategy = DitheringStrategies.DitheringStrategies[ditherType];
        if (strategy) {
            // Ordered dithering (bayer) threshold-samples at Macro-Cell granularity
            if (ditherType === 'bayer') {
                return strategy(rawBytes, labPalette, width, height, onProgress, scale, distanceConfig);
            }
            // Error diffusion (floyd-steinberg, atkinson, stucki): at scale > 1, run the
            // diffusion at reduced (Macro-Cell) resolution so every dot it produces is
            // guaranteed >= scale px wide, then replicate back to full resolution. Without
            // this, error diffusion decides per-PIXEL and routinely emits 1px dots —
            // nowhere near the mesh-opening minimum regardless of meshCount.
            if (scale > 1) {
                return this._mapPixelsBlockDithered(rawBytes, labPalette, width, height, onProgress, strategy, scale, distanceConfig);
            }
            return strategy(rawBytes, labPalette, width, height, onProgress, null, distanceConfig);
        }

        // Fallback to nearest-neighbor for unknown types
        return this._mapPixelsNearestNeighbor(rawBytes, labPalette, onProgress, distanceConfig);
    }

    /**
     * Run a per-pixel dithering strategy at reduced (Macro-Cell) resolution,
     * then replicate each decision back to a full-resolution block.
     *
     * Each full-res pixel in a `scale`×`scale` block is collapsed to one
     * block-average Lab sample (16-bit channel averaging is exact here —
     * the perceptual<->16-bit mapping is affine, so averaging commutes),
     * the dithering strategy runs once per block, and the resulting index
     * is replicated to every pixel in that block. This guarantees every
     * isolated dot the strategy can produce is exactly `scale` px wide in
     * both dimensions — a hard structural guarantee, not a statistical one.
     *
     * @param {Uint16Array} rawBytes
     * @param {Array<{L,a,b}>} labPalette
     * @param {number} width
     * @param {number} height
     * @param {Function} onProgress
     * @param {Function} strategy - One of DitheringStrategies' per-pixel functions
     * @param {number} scale - Macro-Cell size in pixels (> 1)
     * @returns {Promise<Uint8Array>}
     */
    static async _mapPixelsBlockDithered(rawBytes, labPalette, width, height, onProgress, strategy, scale, distanceConfig = null) {
        const blockW = Math.ceil(width / scale);
        const blockH = Math.ceil(height / scale);
        const paletteChroma = (distanceConfig && distanceConfig.metric === DistanceMetric.CIE94)
            ? preparePaletteChroma(labPalette)
            : null;

        const blockSums = new Float64Array(blockW * blockH * 3);
        const blockCounts = new Uint32Array(blockW * blockH);
        // Bimodal Variance Gating (BVG): perceptual sum-of-squares per
        // block, accumulated for free in this same pass, to detect blocks
        // straddling a hard edge (bimodal L/a/b distribution) vs. a smooth
        // tonal gradient (unimodal, tightly clustered). Averaging a
        // bimodal block's raw pixels produces a "phantom centroid" that
        // can sit closer in Lab space to a color present NOWHERE near
        // either side of the edge than to either real neighbor (e.g. the
        // midpoint of a light/dark boundary matching an unrelated hue at
        // the same lightness) -- see collab/debate.md 2026-11-12 for the
        // worked example and derivation. Flagging and correcting only
        // these blocks leaves the other ~95% (gradients) untouched.
        const blockSqSums = new Float64Array(blockW * blockH);

        for (let y = 0; y < height; y++) {
            const by = Math.floor(y / scale);
            for (let x = 0; x < width; x++) {
                const bx = Math.floor(x / scale);
                const bi = by * blockW + bx;
                const pi = (y * width + x) * 3;
                blockSums[bi * 3] += rawBytes[pi];
                blockSums[bi * 3 + 1] += rawBytes[pi + 1];
                blockSums[bi * 3 + 2] += rawBytes[pi + 2];
                blockCounts[bi]++;

                // Accumulate in PERCEPTUAL units (not raw 16-bit) so the
                // variance threshold below is directly comparable to a
                // ΔE figure -- raw L (0-32768) and a/b (0-32768, different
                // scale factor) would otherwise mix units and make L
                // dominate the variance disproportionately.
                const p = engine16ToPerceptual(rawBytes[pi], rawBytes[pi + 1], rawBytes[pi + 2]);
                blockSqSums[bi] += p.L * p.L + p.a * p.a + p.b * p.b;
            }
        }

        // ΔE standard deviation above which a block is treated as a hard
        // edge rather than a gradient. Per the collab derivation: a steep
        // continuous gradient spans ~1.7 ΔE std-dev across a 6px cell;
        // even a 90/10-split hard edge is ~21 ΔE. Wide margin either side
        // of 10.0 -- not a knife-edge threshold.
        const BVG_SIGMA_THRESHOLD = 10.0;

        const blockBytes = new Uint16Array(blockW * blockH * 3);
        const bimodalCandidates = new Map(); // blockIndex -> palette index array

        for (let bi = 0; bi < blockW * blockH; bi++) {
            const n = blockCounts[bi];
            if (n === 0) continue;

            const sumL = blockSums[bi * 3], sumA = blockSums[bi * 3 + 1], sumB = blockSums[bi * 3 + 2];
            blockBytes[bi * 3] = Math.round(sumL / n);
            blockBytes[bi * 3 + 1] = Math.round(sumA / n);
            blockBytes[bi * 3 + 2] = Math.round(sumB / n);

            const meanP = engine16ToPerceptual(sumL / n, sumA / n, sumB / n);
            const meanSq = meanP.L * meanP.L + meanP.a * meanP.a + meanP.b * meanP.b;
            // Population variance: E[X^2] - E[X]^2. Clamp at 0 -- floating
            // point can push this fractionally negative for a near-zero-
            // variance (perfectly flat) block.
            const sigma = Math.sqrt(Math.max(0, blockSqSums[bi] / n - meanSq));

            if (sigma < BVG_SIGMA_THRESHOLD) continue; // gradient/flat block: untouched

            // Targeted re-read: ONLY for blocks just flagged bimodal (a
            // small minority concentrated at edges). The block mean (the
            // very "phantom centroid" this mechanism exists to correct)
            // cannot be used as a proxy for which colors are actually
            // present -- it's already proven to be a bad proxy by the
            // bimodal split itself. Classify each of this block's own raw
            // pixels individually instead.
            const by = Math.floor(bi / blockW);
            const bx = bi % blockW;
            const x0 = bx * scale, x1 = Math.min(width, x0 + scale);
            const y0 = by * scale, y1 = Math.min(height, y0 + scale);

            const counts = new Map(); // paletteIndex -> pixel count
            let samples = 0;
            for (let yy = y0; yy < y1; yy++) {
                for (let xx = x0; xx < x1; xx++) {
                    const pi = (yy * width + xx) * 3;
                    const pp = engine16ToPerceptual(rawBytes[pi], rawBytes[pi + 1], rawBytes[pi + 2]);
                    const bestIdx = DitheringStrategies.getNearest(pp.L, pp.a, pp.b, labPalette, null, distanceConfig, paletteChroma);
                    counts.set(bestIdx, (counts.get(bestIdx) || 0) + 1);
                    samples++;
                }
            }

            // Population floor (not a fixed top-2): any palette color
            // representing >=15% of the block's own pixels is a
            // legitimate local candidate. On a 6x6 block (36 samples),
            // floor is 6 (at least 1 full row/col). This prevents thin
            // sub-pixel anti-aliasing edge blur (which spans 1-4px and
            // can numerically match an unrelated midpoint color like green)
            // from qualifying as a local color, while preserving true
            // 2-way and 3-way T-junctions (where 3 regions meet at ~33%
            // representation each).
            const floor = Math.max(2, Math.ceil(0.15 * samples));
            const candidates = [];
            for (const [idx, count] of counts) if (count >= floor) candidates.push(idx);

            if (candidates.length === 0) {
                // Degenerate safety net -- shouldn't trigger given the
                // floor math above (at least the single most-represented
                // color always clears a >=2px floor on a bimodal block),
                // but a block must never end up with zero candidates.
                let bestIdx = 0, bestCount = -1;
                for (const [idx, count] of counts) if (count > bestCount) { bestCount = count; bestIdx = idx; }
                candidates.push(bestIdx);
            }

            bimodalCandidates.set(bi, candidates);
        }

        // Error is NOT suppressed for gated blocks (see collab/debate.md
        // 2026-11-12, "Error Zeroing as Integrator Reset"): zeroing it was
        // an earlier iteration of this fix, and it corrupted Atkinson's
        // raster-order error-diffusion chain for every block downstream
        // of a flagged one, not just the flagged block itself -- a text
        // line's recurring edge blocks repeatedly reset that chain,
        // producing dense speckle across the WHOLE row, not just near
        // glyphs. Candidate gating alone already prevents a foreign-hue
        // error (e.g. green) from ever being generated in the first
        // place: once a block is constrained to its own real local
        // colors, its quantization error is collinear with those colors'
        // own axis, and Atkinson's partial (75%) propagation decays it to
        // nothing within 2-3 cells -- too small to push a neighbor into
        // an unrelated hue. Letting it diffuse normally is what keeps the
        // integrator's continuous phase intact.
        const blockGating = bimodalCandidates.size > 0
            ? { candidates: bimodalCandidates }
            : null;

        const blockIndices = await strategy(blockBytes, labPalette, blockW, blockH, null, blockGating, distanceConfig);

        const colorIndices = new Uint8Array(width * height);
        for (let by = 0; by < blockH; by++) {
            const y0 = by * scale;
            const y1 = Math.min(height, y0 + scale);
            for (let bx = 0; bx < blockW; bx++) {
                const bi = by * blockW + bx;
                const x0 = bx * scale;
                const x1 = Math.min(width, x0 + scale);
                const candidates = bimodalCandidates.get(bi);

                if (!candidates) {
                    // Continuous gradient or flat field: preserve Macro-Cell Rule-of-7 print physics.
                    // Every pixel in this block takes the uniform macro-cell dither decision.
                    const blockIdx = blockIndices[bi];
                    for (let y = y0; y < y1; y++) {
                        const rowOff = y * width;
                        for (let x = x0; x < x1; x++) {
                            colorIndices[rowOff + x] = blockIdx;
                        }
                    }
                } else {
                    // Hard structural edge (text glyphs, fine line art): evaluate at native 1-pixel
                    // resolution snapped strictly to the block's local candidate set.
                    // This eliminates 6px block stair-stepping on solid ink boundaries, producing
                    // smooth vector contours while strictly barring foreign ink.
                    for (let y = y0; y < y1; y++) {
                        const rowOff = y * width;
                        for (let x = x0; x < x1; x++) {
                            const pi = (rowOff + x) * 3;
                            const p = engine16ToPerceptual(rawBytes[pi], rawBytes[pi + 1], rawBytes[pi + 2]);
                            colorIndices[rowOff + x] = DitheringStrategies.getNearest(p.L, p.a, p.b, labPalette, candidates, distanceConfig, paletteChroma);
                        }
                    }
                }
            }
        }

        if (onProgress) onProgress(100);
        return colorIndices;
    }

    /**
     * Nearest-neighbor mapping (no dithering)
     * Fast hard-snap to closest palette color in Lab space
     *
     * NATIVE 16-BIT PROCESSING: Distance calculations happen in integer space (0-32768)
     * to preserve sub-bit-depth precision. No floating-point normalization leak.
     *
     * @param {Uint16Array} rawBytes - 16-bit Lab data (L: 0-32768, a/b: 0-32768 neutral=16384)
     * @param {Array} labPalette - Array of {L, a, b} objects (perceptual ranges)
     * @param {Function} onProgress - Progress callback (0-100)
     * @param {Object} distanceConfig - Distance metric configuration from normalizeDistanceConfig()
     * @returns {Promise<Uint8Array>} - Array of palette indices per pixel
     */
    static async _mapPixelsNearestNeighbor(rawBytes, labPalette, onProgress, distanceConfig = { metric: DistanceMetric.CIE76, isCIE94: false, isCIE2000: false }) {
        const pixelCount = rawBytes.length / 3;
        const colorIndices = new Uint8Array(pixelCount);
        const CHUNK_SIZE = 65536; // 64k pixels per UI yield (optimized for throughput)

        const metricLabel = distanceConfig.isCIE2000 ? 'CIE2000' : (distanceConfig.isCIE94 ? 'CIE94' : 'CIE76 (L-weighted)');

        // NATIVE 16-BIT: Convert palette to 16-bit integer space ONCE
        // This eliminates per-pixel floating-point conversion (the "Normalization Leak")
        const paletteSize = labPalette.length;
        const palL16 = new Int32Array(paletteSize);
        const palA16 = new Int32Array(paletteSize);
        const palB16 = new Int32Array(paletteSize);

        // Also keep perceptual values for CIE2000 (which requires perceptual space)
        const palL = new Float32Array(paletteSize);
        const palA = new Float32Array(paletteSize);
        const palB = new Float32Array(paletteSize);

        for (let j = 0; j < paletteSize; j++) {
            // Perceptual → 16-bit integer conversion (via centralized LabEncoding)
            const e16 = perceptualToEngine16(labPalette[j].L, labPalette[j].a, labPalette[j].b);
            palL16[j] = e16.L16;
            palA16[j] = e16.a16;
            palB16[j] = e16.b16;
            // Keep perceptual for CIE2000
            palL[j] = labPalette[j].L;
            palA[j] = labPalette[j].a;
            palB[j] = labPalette[j].b;
        }

        // Pre-compute chroma for CIE94 in 16-bit space
        let palChroma16 = null;
        let k1_16 = DEFAULT_CIE94_PARAMS_16.k1;
        let k2_16 = DEFAULT_CIE94_PARAMS_16.k2;
        if (distanceConfig.isCIE94) {
            palChroma16 = preparePaletteChroma16(labPalette.map((p, i) => ({
                L: palL16[i], a: palA16[i], b: palB16[i]
            })));
        }

        // Shadow threshold in 16-bit units: 40% L = 13107
        const SHADOW_THRESHOLD_16 = 13107;

        // Snap threshold must match the distance metric's scale:
        // - CIE76 16-bit: squared distances in 16-bit space (0 to ~3.2 billion). 180000 ≈ ΔE ~1.3 perceptual
        // - CIE2000: squared distances in perceptual ΔE² (0 to ~10000). 1.0 ≈ ΔE 1.0 (barely perceptible)
        // - CIE94 16-bit: squared distances in 16-bit-weighted space. Same scale as CIE76.
        const snapThreshold = distanceConfig.isCIE2000 ? 1.0 : SNAP_THRESHOLD_SQ_16;

        let lastBestIndex = 0;

        // Process in chunks with event loop yielding
        for (let i = 0; i < pixelCount; i += CHUNK_SIZE) {
            const chunkEnd = Math.min(i + CHUNK_SIZE, pixelCount);

            // --- INNER HOT LOOP (Synchronous for performance) ---
            for (let p = i; p < chunkEnd; p++) {
                const pIdx = p * 3;

                // NATIVE 16-BIT: Read raw pixel values directly (no conversion!)
                const pL = rawBytes[pIdx];      // Raw 16-bit L (0-32768)
                const pA = rawBytes[pIdx + 1];  // Raw 16-bit a (0-32768, 16384=neutral)
                const pB = rawBytes[pIdx + 2];  // Raw 16-bit b (0-32768, 16384=neutral)

                // Spatial Locality: Check last winner first
                let minDistanceSq;
                if (distanceConfig.isCIE2000) {
                    // CIE2000 requires perceptual space — inline conversion using named constants
                    const L = (pL / LAB16_L_MAX) * 100;
                    const a = (pA - LAB16_AB_NEUTRAL) / AB_SCALE;
                    const b = (pB - LAB16_AB_NEUTRAL) / AB_SCALE;
                    minDistanceSq = cie2000SquaredInline(
                        L, a, b,
                        palL[lastBestIndex], palA[lastBestIndex], palB[lastBestIndex]
                    );
                } else if (distanceConfig.isCIE94) {
                    // CIE94 in native 16-bit space
                    minDistanceSq = cie94SquaredInline16(
                        pL, pA, pB,
                        palL16[lastBestIndex], palA16[lastBestIndex], palB16[lastBestIndex],
                        palChroma16[lastBestIndex], k1_16, k2_16
                    );
                } else {
                    // CIE76 with L-weighting in native 16-bit space
                    minDistanceSq = cie76WeightedSquaredInline16(
                        pL, pA, pB,
                        palL16[lastBestIndex], palA16[lastBestIndex], palB16[lastBestIndex],
                        SHADOW_THRESHOLD_16, 2.0
                    );
                }

                if (minDistanceSq > snapThreshold) {
                    let nearestIndex = lastBestIndex;

                    // Search all palette colors
                    for (let c = 0; c < paletteSize; c++) {
                        let distSq;
                        if (distanceConfig.isCIE2000) {
                            const L = (pL / LAB16_L_MAX) * 100;
                            const a = (pA - LAB16_AB_NEUTRAL) / AB_SCALE;
                            const b = (pB - LAB16_AB_NEUTRAL) / AB_SCALE;
                            distSq = cie2000SquaredInline(
                                L, a, b,
                                palL[c], palA[c], palB[c]
                            );
                        } else if (distanceConfig.isCIE94) {
                            distSq = cie94SquaredInline16(
                                pL, pA, pB,
                                palL16[c], palA16[c], palB16[c],
                                palChroma16[c], k1_16, k2_16
                            );
                        } else {
                            // CIE76 with L-weighting in native 16-bit
                            distSq = cie76WeightedSquaredInline16(
                                pL, pA, pB,
                                palL16[c], palA16[c], palB16[c],
                                SHADOW_THRESHOLD_16, 2.0
                            );
                        }

                        if (distSq < minDistanceSq) {
                            minDistanceSq = distSq;
                            nearestIndex = c;
                            if (distSq < snapThreshold) break; // Early exit
                        }
                    }
                    lastBestIndex = nearestIndex;
                }
                colorIndices[p] = lastBestIndex;
            }

            // --- YIELD TO UI (Asynchronous) ---
            if (onProgress) {
                onProgress(Math.round((chunkEnd / pixelCount) * 100));
            }

            // This promise allows Photoshop to update its progress bar and remain responsive
            await new Promise(resolve => setTimeout(resolve, 0));
        }

        return colorIndices;
    }

    /**
     * Map Lab pixels to nearest colors in the custom Lab palette (synchronous version).
     *
     * CRITICAL FIX: This uses normalized perceptual ranges (L:0-100, a/b:-128 to 127)
     * and performs distance checks without converting to RGB.
     *
     * CONFIGURABLE DISTANCE METRIC (v2.1):
     * - distanceMetric: 'cie76' (default) or 'cie94'
     * - CIE94 provides better perceptual accuracy for saturated colors
     *
     * @param {Uint16Array} rawBytes - 16-bit Lab data from imaging.getPixels() (3 channels)
     * @param {Array} labPalette - Array of {L, a, b} objects from PosterizationEngine
     * @param {number} width - Image width (optional, for future dithering support)
     * @param {number} height - Image height (optional, for future dithering support)
     * @param {Object} options - Options object:
     *   - distanceMetric: 'cie76' (default) or 'cie94'
     *   - cie94Params: { kL, k1, k2 } - CIE94 parameters (optional)
     * @returns {Uint8Array} - Array of palette indices per pixel
     */
    static mapPixelsToPalette(pixels, labPalette, width = null, height = null, options = {}) {
        const pixelCount = pixels.length / 3;
        const colorIndices = new Uint8Array(pixelCount);
        const distanceConfig = normalizeDistanceConfig(options);

        // Input type detection: are we receiving raw 16-bit or already-converted perceptual?
        const isPerceptual = pixels instanceof Float32Array;

        // --- NATIVE 16-BIT PRE-CONVERSION (eliminates "Normalization Leak") ---
        const paletteSize = labPalette.length;
        const palL16 = new Int32Array(paletteSize);
        const palA16 = new Int32Array(paletteSize);
        const palB16 = new Int32Array(paletteSize);

        // Also keep perceptual values for CIE2000
        const palL = new Float32Array(paletteSize);
        const palA = new Float32Array(paletteSize);
        const palB = new Float32Array(paletteSize);

        for (let j = 0; j < paletteSize; j++) {
            const e16 = perceptualToEngine16(labPalette[j].L, labPalette[j].a, labPalette[j].b);
            palL16[j] = e16.L16;
            palA16[j] = e16.a16;
            palB16[j] = e16.b16;
            palL[j] = labPalette[j].L;
            palA[j] = labPalette[j].a;
            palB[j] = labPalette[j].b;
        }

        // SNAP_THRESHOLD: If distance is below this, we stop searching.
        // Float32 (perceptual) uses ΔE²≈16 (ΔE≈4, just-noticeable-difference);
        // 16-bit integer path uses the integer-space constant.
        const snapThreshold = distanceConfig.isCIE2000 ? 1.0
            : isPerceptual ? 16.0
            : SNAP_THRESHOLD_SQ_16;

        // Pre-compute chroma for CIE94 in appropriate space
        let palChroma16 = null;
        let palChromaPerceptual = null;
        const k1_16 = DEFAULT_CIE94_PARAMS_16.k1;
        const k2_16 = DEFAULT_CIE94_PARAMS_16.k2;
        const k1_p = distanceConfig.cie94Params?.k1 || 0.045;
        const k2_p = distanceConfig.cie94Params?.k2 || 0.015;

        if (distanceConfig.isCIE94) {
            if (isPerceptual) {
                palChromaPerceptual = preparePaletteChroma(labPalette);
            } else {
                palChroma16 = preparePaletteChroma16(labPalette.map((p, i) => ({
                    L: palL16[i], a: palA16[i], b: palB16[i]
                })));
            }
        }

        const SHADOW_THRESHOLD_16 = 13107; // 40% L
        let lastBestIndex = 0;

        for (let i = 0; i < pixelCount; i++) {
            const i3 = i * 3;

            // 1. Check last best (Spatial Locality)
            let minDistanceSq;
            if (isPerceptual) {
                const L = pixels[i3];
                const a = pixels[i3 + 1];
                const b = pixels[i3 + 2];
                if (distanceConfig.isCIE2000) {
                    minDistanceSq = cie2000SquaredInline(L, a, b, palL[lastBestIndex], palA[lastBestIndex], palB[lastBestIndex]);
                } else if (distanceConfig.isCIE94) {
                    minDistanceSq = cie94SquaredInline(L, a, b, palL[lastBestIndex], palA[lastBestIndex], palB[lastBestIndex], palChromaPerceptual[lastBestIndex], k1_p, k2_p);
                } else {
                    const dL = L - palL[lastBestIndex];
                    const da = a - palA[lastBestIndex];
                    const db = b - palB[lastBestIndex];
                    const avgL = (L + palL[lastBestIndex]) / 2;
                    const lWeight = avgL < 40 ? 2.0 : 1.0;
                    minDistanceSq = (dL * lWeight) ** 2 + (da * da) + (db * db);
                }
            } else {
                const pL = pixels[i3];
                const pA = pixels[i3 + 1];
                const pB = pixels[i3 + 2];
                if (distanceConfig.isCIE2000) {
                    const L = (pL / LAB16_L_MAX) * 100;
                    const a = (pA - LAB16_AB_NEUTRAL) / AB_SCALE;
                    const b = (pB - LAB16_AB_NEUTRAL) / AB_SCALE;
                    minDistanceSq = cie2000SquaredInline(L, a, b, palL[lastBestIndex], palA[lastBestIndex], palB[lastBestIndex]);
                } else if (distanceConfig.isCIE94) {
                    minDistanceSq = cie94SquaredInline16(pL, pA, pB, palL16[lastBestIndex], palA16[lastBestIndex], palB16[lastBestIndex], palChroma16[lastBestIndex], k1_16, k2_16);
                } else {
                    minDistanceSq = cie76WeightedSquaredInline16(pL, pA, pB, palL16[lastBestIndex], palA16[lastBestIndex], palB16[lastBestIndex], SHADOW_THRESHOLD_16, 2.0);
                }
            }

            // 2. Full search (only if not "snapped" to last best)
            if (minDistanceSq > snapThreshold) {
                let nearestIndex = lastBestIndex;
                for (let j = 0; j < paletteSize; j++) {
                    if (j === lastBestIndex) continue;
                    let distSq;
                    if (isPerceptual) {
                        const L = pixels[i3], a = pixels[i3+1], b = pixels[i3+2];
                        if (distanceConfig.isCIE2000) {
                            distSq = cie2000SquaredInline(L, a, b, palL[j], palA[j], palB[j]);
                        } else if (distanceConfig.isCIE94) {
                            distSq = cie94SquaredInline(L, a, b, palL[j], palA[j], palB[j], palChromaPerceptual[j], k1_p, k2_p);
                        } else {
                            const dL = L - palL[j];
                            const dLsq = dL * dL;
                            if (dLsq >= minDistanceSq) continue;
                            const da = a - palA[j], db = b - palB[j];
                            const avgL = (L + palL[j]) / 2;
                            const lWeight = avgL < 40 ? 2.0 : 1.0;
                            distSq = (dL * lWeight) ** 2 + (da * da) + (db * db);
                        }
                    } else {
                        const pL = pixels[i3], pA = pixels[i3+1], pB = pixels[i3+2];
                        if (distanceConfig.isCIE2000) {
                            const L = (pL / LAB16_L_MAX) * 100, a = (pA - LAB16_AB_NEUTRAL) / AB_SCALE, b = (pB - LAB16_AB_NEUTRAL) / AB_SCALE;
                            distSq = cie2000SquaredInline(L, a, b, palL[j], palA[j], palB[j]);
                        } else if (distanceConfig.isCIE94) {
                            distSq = cie94SquaredInline16(pL, pA, pB, palL16[j], palA16[j], palB16[j], palChroma16[j], k1_16, k2_16);
                        } else {
                            distSq = cie76WeightedSquaredInline16(pL, pA, pB, palL16[j], palA16[j], palB16[j], SHADOW_THRESHOLD_16, 2.0);
                        }
                    }

                    if (distSq < minDistanceSq) {
                        minDistanceSq = distSq;
                        nearestIndex = j;
                        if (distSq < snapThreshold) break;
                    }
                }
                lastBestIndex = nearestIndex;
            }
            colorIndices[i] = lastBestIndex;
        }

        return colorIndices;
    }

    /**
     * Convert hex color to {r, g, b} object (for UI display only)
     *
     * @param {string} hex - Hex color like "#5E4A25"
     * @returns {{r: number, g: number, b: number}}
     */
    static hexToRgb(hex) {
        const result = /^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(hex);
        return result ? {
            r: parseInt(result[1], 16),
            g: parseInt(result[2], 16),
            b: parseInt(result[3], 16)
        } : null;
    }

    /**
     * Generates a grayscale alpha mask for a specific color layer.
     * White (255) indicates the presence of the feature.
     *
     * @param {Uint8Array} colorIndices - Palette index for each pixel
     * @param {number} targetIndex - Which color to extract
     * @param {number} width - Image width
     * @param {number} height - Image height
     * @returns {Uint8Array} - Grayscale mask (white = color present, black = absent)
     */
    static generateLayerMask(colorIndices, targetIndex, width, height) {
        const mask = new Uint8Array(width * height);
        for (let i = 0; i < colorIndices.length; i++) {
            mask[i] = (colorIndices[i] === targetIndex) ? 255 : 0;
        }
        return mask;
    }

    /**
     * Morphological despeckle: Remove isolated pixel clusters below threshold
     * Uses iterative flood-fill (8-way connectivity) to identify connected components
     *
     * @param {Uint8Array} mask - Layer mask to despeckle (modified in-place)
     * @param {number} width - Image width
     * @param {number} height - Image height
     * @param {number} threshold - Minimum cluster size (clusters < threshold are removed)
     * @returns {Object} { clustersRemoved, pixelsRemoved }
     * @private
     */
    static _despeckleMask(mask, width, height, threshold) {
        const pixelCount = width * height;
        const visited = new Uint8Array(pixelCount);
        const stack = new Uint32Array(pixelCount);

        let clustersRemoved = 0;
        let pixelsRemoved = 0;
        const clustersToRemove = []; // Store small clusters for removal

        // Find all connected components using flood-fill
        for (let i = 0; i < pixelCount; i++) {
            // Skip empty pixels or already visited
            if (mask[i] === 0 || visited[i] === 1) continue;

            // Start new connected component with iterative flood fill
            const clusterPixels = [];
            let stackPtr = 0;

            stack[stackPtr++] = i;
            visited[i] = 1;

            // Iterative flood fill using explicit stack
            while (stackPtr > 0) {
                const idx = stack[--stackPtr];
                clusterPixels.push(idx);

                const x = idx % width;
                const y = Math.floor(idx / width);

                // Check 8 neighbors (diagonal connectivity counts)
                for (let dy = -1; dy <= 1; dy++) {
                    for (let dx = -1; dx <= 1; dx++) {
                        if (dx === 0 && dy === 0) continue; // Skip center pixel

                        const nx = x + dx;
                        const ny = y + dy;

                        // Bounds check
                        if (nx < 0 || nx >= width || ny < 0 || ny >= height) continue;

                        const nIdx = ny * width + nx;

                        // Add unvisited non-zero neighbors to stack
                        if (mask[nIdx] > 0 && visited[nIdx] === 0) {
                            stack[stackPtr++] = nIdx;
                            visited[nIdx] = 1;
                        }
                    }
                }
            }

            // If cluster is below threshold, mark for removal
            if (clusterPixels.length < threshold) {
                clustersToRemove.push(clusterPixels);
                clustersRemoved++;
                pixelsRemoved += clusterPixels.length;
            }
        }

        // Remove small clusters (set pixels to 0)
        for (const cluster of clustersToRemove) {
            for (const pixelIdx of cluster) {
                mask[pixelIdx] = 0;
            }
        }

        return { clustersRemoved, pixelsRemoved };
    }

    /**
     * Exact squared Euclidean distance transform: for every pixel, the
     * squared distance to the nearest BACKGROUND (mask value 0) pixel.
     *
     * This is the basis for an erosion test: a foreground pixel whose
     * distance to the nearest background pixel is >= r means a disk of
     * radius r centered there fits entirely inside the mask.
     *
     * Felzenszwalb & Huttenlocher two-pass algorithm (lower envelope of
     * parabolas) — O(width * height), exact (not an approximation).
     *
     * @param {Uint8Array} mask - Binary mask (0 = background, >0 = foreground)
     * @param {number} width
     * @param {number} height
     * @returns {Float64Array} Squared distance to nearest background pixel
     */
    static _squaredDistanceToBackground(mask, width, height) {
        const INF = width * width + height * height + 1;
        const g = new Float64Array(width * height);
        for (let i = 0; i < g.length; i++) g[i] = mask[i] === 0 ? 0 : INF;

        // Scratch buffers sized once and reused across every row/column call
        // below (width + height calls total) — dt1d used to allocate these
        // fresh on every call, which at production scale (thousands of rows
        // and columns) was a measurable share of this function's cost.
        const maxDim = Math.max(width, height);
        const v = new Int32Array(maxDim);
        const z = new Float64Array(maxDim + 1);

        // 1D lower-envelope distance transform: d[q] = min_p (q-p)^2 + f[p]
        const dt1d = (f, n, out) => {
            let k = 0;
            v[0] = 0;
            z[0] = -Infinity;
            z[1] = Infinity;
            for (let q = 1; q < n; q++) {
                let s = ((f[q] + q * q) - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
                while (s <= z[k]) {
                    k--;
                    s = ((f[q] + q * q) - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
                }
                k++;
                v[k] = q;
                z[k] = s;
                z[k + 1] = Infinity;
            }
            k = 0;
            for (let q = 0; q < n; q++) {
                while (z[k + 1] < q) k++;
                out[q] = (q - v[k]) * (q - v[k]) + f[v[k]];
            }
        };

        // Pass 1: transform along columns (y)
        const colIn = new Float64Array(height);
        const colOut = new Float64Array(height);
        for (let x = 0; x < width; x++) {
            for (let y = 0; y < height; y++) colIn[y] = g[y * width + x];
            dt1d(colIn, height, colOut);
            for (let y = 0; y < height; y++) g[y * width + x] = colOut[y];
        }

        // Pass 2: transform along rows (x)
        const rowIn = new Float64Array(width);
        const rowOut = new Float64Array(width);
        for (let y = 0; y < height; y++) {
            const base = y * width;
            for (let x = 0; x < width; x++) rowIn[x] = g[base + x];
            dt1d(rowIn, width, rowOut);
            for (let x = 0; x < width; x++) g[base + x] = rowOut[x];
        }

        return g;
    }

    /**
     * Span-aware despeckle: removes connected components that are neither
     * a big-enough DOT nor a thin-but-genuinely-elongated LINE.
     *
     * This differs from `_despeckleMask`, which only compares total pixel
     * AREA to a threshold. Area is not a valid proxy for "span" — a thin,
     * elongated cluster (a hairline, an antialiasing sliver) can have
     * enough total area to clear an area threshold while being far narrower
     * than `minSpanPx` in its thin dimension.
     *
     * Two acceptance rules, either is sufficient:
     *   - DOT: an inscribed disk of diameter `minSpanPx` fits somewhere in
     *     the component (the erosion test — physically correct for "does
     *     this isolated blob fit through/past a mesh opening").
     *   - LINE: a continuous stroke can print reliably narrower than an
     *     isolated dot, because it has continuous ink support along its
     *     length rather than needing to land on open mesh in isolation.
     *     A component that's thin (down to half the dot diameter) but
     *     clearly elongated (bounding-box diagonal at least 2x the dot
     *     diameter) survives as a line even though it fails the DOT rule.
     *
     * @param {Uint8Array} mask - Binary mask (mutated in place)
     * @param {number} width
     * @param {number} height
     * @param {number} minSpanPx - Required minimum dot diameter, in pixels
     * @param {Float64Array} [precomputedSqDist] - Reuse an already-computed
     *   distance-to-background field instead of recomputing it (perf — the
     *   full-canvas distance transform is the dominant cost at production
     *   scale). Caller's responsibility to ensure it's still valid for this
     *   mask's current state.
     * @returns {{clustersRemoved: number, pixelsRemoved: number}}
     */
    /**
     * Discrete-grid span test at pixel (x, y) given the squared Euclidean
     * distance-to-background field `sqDist`.
     *
     * On an integer pixel grid, a 1x1 dot has sqDist = 1 (distance 1 to its
     * cardinal background neighbors), and in general a (2k-1)x(2k-1) block and
     * a (2k)x(2k) block share the same max pixel-center sqDist = k^2 because an
     * even block's true center sits at a half-integer (x+0.5, y+0.5).
     *
     * - For spanPx <= 1: any foreground pixel (sqDist >= 1) qualifies.
     * - For even integer spanPx = 2k: qualifies iff sqDist > k^2 OR (x, y)
     *   belongs to a 2x2 quad whose 4 pixels all have sqDist >= k^2. This
     *   rejects (2k-1)x(2k-1) blocks (including 1x1 specks at spanPx=2 and
     *   1px hairlines at lineSpan=2) while passing true (2k)x(2k) features.
     * - For odd or non-integer spanPx: sqDist >= (spanPx / 2)^2 is exact.
     */
    static _meetsSpanAtPixel(sqDist, width, height, x, y, spanPx) {
        const d2 = sqDist[y * width + x];
        if (spanPx <= 1) return d2 >= 1;
        const r = spanPx / 2;
        const r2 = r * r;
        if (d2 < r2) return false;
        // Exact integer radius (even integer spanPx = 2k): distinguish (2k)x(2k)
        // from (2k-1)x(2k-1) via 2x2 quad support when d2 === r2.
        if (Number.isInteger(r) && d2 === r2) {
            const hasRight = x + 1 < width;
            const hasLeft = x > 0;
            const hasDown = y + 1 < height;
            const hasUp = y > 0;
            const row = y * width;
            if (hasRight && hasDown &&
                sqDist[row + x + 1] >= r2 &&
                sqDist[row + width + x] >= r2 &&
                sqDist[row + width + x + 1] >= r2) return true;
            if (hasLeft && hasDown &&
                sqDist[row + x - 1] >= r2 &&
                sqDist[row + width + x] >= r2 &&
                sqDist[row + width + x - 1] >= r2) return true;
            if (hasRight && hasUp &&
                sqDist[row + x + 1] >= r2 &&
                sqDist[row - width + x] >= r2 &&
                sqDist[row - width + x + 1] >= r2) return true;
            if (hasLeft && hasUp &&
                sqDist[row + x - 1] >= r2 &&
                sqDist[row - width + x] >= r2 &&
                sqDist[row - width + x - 1] >= r2) return true;
            return false;
        }
        return true;
    }

    static _despeckleMaskBySpan(mask, width, height, minSpanPx, precomputedSqDist) {
        if (!(minSpanPx > 1)) return { clustersRemoved: 0, pixelsRemoved: 0 };

        const pixelCount = width * height;
        const sqDist = precomputedSqDist || SeparationEngine._squaredDistanceToBackground(mask, width, height);

        // Half the dot diameter is the standard rule of thumb for minimum
        // printable line width vs. minimum printable isolated dot diameter.
        const lineSpanPx = Math.max(1, minSpanPx / 2);
        const minLineLength = minSpanPx * 2;

        const visited = new Uint8Array(pixelCount);
        const stack = new Uint32Array(pixelCount);
        let clustersRemoved = 0;
        let pixelsRemoved = 0;

        for (let i = 0; i < pixelCount; i++) {
            if (mask[i] === 0 || visited[i] === 1) continue;

            const clusterPixels = [];
            let stackPtr = 0;
            let hasDotSpan = false;
            let hasLineWidth = false;
            let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;

            stack[stackPtr++] = i;
            visited[i] = 1;

            while (stackPtr > 0) {
                const idx = stack[--stackPtr];
                clusterPixels.push(idx);
                const x = idx % width;
                const y = (idx - x) / width;
                if (!hasDotSpan && SeparationEngine._meetsSpanAtPixel(sqDist, width, height, x, y, minSpanPx)) {
                    hasDotSpan = true;
                }
                if (!hasLineWidth && SeparationEngine._meetsSpanAtPixel(sqDist, width, height, x, y, lineSpanPx)) {
                    hasLineWidth = true;
                }

                if (x < minX) minX = x;
                if (x > maxX) maxX = x;
                if (y < minY) minY = y;
                if (y > maxY) maxY = y;

                // 4-connectivity (edge-sharing only): two openings kissing only at a
                // diagonal corner share zero ink bridge on a physical stencil and must
                // not fuse into a single component.
                if (x > 0) {
                    const nIdx = idx - 1;
                    if (mask[nIdx] > 0 && visited[nIdx] === 0) { stack[stackPtr++] = nIdx; visited[nIdx] = 1; }
                }
                if (x < width - 1) {
                    const nIdx = idx + 1;
                    if (mask[nIdx] > 0 && visited[nIdx] === 0) { stack[stackPtr++] = nIdx; visited[nIdx] = 1; }
                }
                if (y > 0) {
                    const nIdx = idx - width;
                    if (mask[nIdx] > 0 && visited[nIdx] === 0) { stack[stackPtr++] = nIdx; visited[nIdx] = 1; }
                }
                if (y < height - 1) {
                    const nIdx = idx + width;
                    if (mask[nIdx] > 0 && visited[nIdx] === 0) { stack[stackPtr++] = nIdx; visited[nIdx] = 1; }
                }
            }

            let survives = hasDotSpan;
            if (!survives && hasLineWidth) {
                const bboxW = maxX - minX;
                const bboxH = maxY - minY;
                const diagonal = Math.sqrt(bboxW * bboxW + bboxH * bboxH);
                survives = diagonal >= minLineLength;
            }

            if (!survives) {
                clustersRemoved++;
                pixelsRemoved += clusterPixels.length;
                for (const idx of clusterPixels) mask[idx] = 0;
            }
        }

        return { clustersRemoved, pixelsRemoved };
    }

    /**
     * Filament Pruning Pass (Architect-approved, 2026-11-10 — see collab
     * debate.md, "Rule-of-7 gap: whole-component DOT-or-LINE test passes
     * thin interior stretches of interconnected hatching networks").
     *
     * `_despeckleMaskBySpan` decides survival per whole connected component.
     * That's correct for macro-scale speck rejection, but dense cross-
     * hatching merges many strokes into one giant component (hatch lines
     * touch/cross each other) — that component trivially survives as a
     * unit (it's huge, with wide intersections providing dot-span), which
     * means its many genuinely 1px-wide interior stretches, FAR from any
     * intersection, survive for free even though no single point out there
     * is physically supported.
     *
     * Physical model: a thin stretch of ink is a bridge. It holds only
     * within reach of a supported point ("Anchor" — any point wide enough
     * to satisfy the DOT rule on its own) on either side; past some
     * unsupported span, the bridge collapses.
     *
     * This is an ADDITIVE pass, not a replacement for `_despeckleMaskBySpan`
     * — it only prunes WITHIN components that already survived that check,
     * and never widens what that check already removes. Components with NO
     * anchor anywhere (e.g. a uniform hairline that never reaches full dot
     * width but survived via the LINE rule's length test) are left
     * untouched — there's no local anchor to measure span against, and the
     * original LINE-rule verdict for "thick/short enough to hold ink"
     * already covers them correctly.
     *
     * O(width*height): multi-source BFS from anchor pixels gives exact
     * geodesic (through-the-shape, not through background) hop-distance to
     * the nearest anchor in one linear pass — no skeleton/medial-axis
     * transform needed.
     *
     * @param {Uint8Array} mask - Binary mask (mutated in place)
     * @param {number} width
     * @param {number} height
     * @param {number} minSpanPx - Same Rule-of-7 floor passed to `_despeckleMaskBySpan`
     * @param {Float64Array} [precomputedSqDist] - Reuse an already-computed
     *   distance-to-background field (perf — see `_despeckleMaskBySpan`).
     * @returns {{pixelsPruned: number}}
     */
    static _pruneUnsupportedFilaments(mask, width, height, minSpanPx, precomputedSqDist) {
        if (!(minSpanPx > 1)) return { pixelsPruned: 0 };

        const pixelCount = width * height;
        const sqDist = precomputedSqDist || SeparationEngine._squaredDistanceToBackground(mask, width, height);

        const lineSpanPx = Math.max(1, minSpanPx / 2);
        const minLineLength = minSpanPx * 2;

        // Max unsupported span: half of minLineLength (2x minSpanPx), i.e.
        // the same reach a line's own length test already implies — a point
        // at most minSpanPx away (geodesically) from a supported anchor or
        // self-supporting line-spine holds; beyond that it's pruned.
        const maxSpanPx = minSpanPx;

        // Multi-source BFS seeded from every pixel belonging to a valid
        // self-supporting spine component meeting lineSpanPx, where a spine
        // component is self-supporting iff it contains a dot-span pixel
        // (meets minSpanPx) OR its bounding-box diagonal >= minLineLength.
        // This preserves continuous line-width contours/outlines even when
        // they attach to a dot-width corner/serif/blob, while pruning 1px
        // filaments (and tiny disconnected pimples at filament tips) beyond maxSpanPx.
        // A pixel never reached (geoDist stays -1) belongs to an anchor-less hairline
        // component — left untouched per the standalone contract.
        const geoDist = new Int32Array(pixelCount).fill(-1);
        const queue = new Uint32Array(pixelCount);
        let qHead = 0, qTail = 0;

        const spineVisited = new Uint8Array(pixelCount);
        const compStack = new Uint32Array(pixelCount);
        const compMembers = new Uint32Array(pixelCount);

        for (let i = 0; i < pixelCount; i++) {
            if (mask[i] === 0 || spineVisited[i] === 1) continue;
            const ix = i % width;
            const iy = (i - ix) / width;
            if (!SeparationEngine._meetsSpanAtPixel(sqDist, width, height, ix, iy, lineSpanPx)) continue;

            let stackPtr = 0;
            let memberCount = 0;
            let hasDot = false;
            let minX = width, maxX = -1, minY = height, maxY = -1;

            spineVisited[i] = 1;
            compStack[stackPtr++] = i;

            while (stackPtr > 0) {
                const p = compStack[--stackPtr];
                compMembers[memberCount++] = p;

                const x = p % width;
                const y = (p - x) / width;
                if (!hasDot && SeparationEngine._meetsSpanAtPixel(sqDist, width, height, x, y, minSpanPx)) {
                    hasDot = true;
                }
                if (x < minX) minX = x;
                if (x > maxX) maxX = x;
                if (y < minY) minY = y;
                if (y > maxY) maxY = y;

                // 4-connected spine traversal (consistent with _despeckleMaskBySpan & healOrphanedPixels)
                if (x > 0) {
                    const np = p - 1;
                    if (mask[np] > 0 && spineVisited[np] === 0 &&
                        SeparationEngine._meetsSpanAtPixel(sqDist, width, height, x - 1, y, lineSpanPx)) {
                        spineVisited[np] = 1;
                        compStack[stackPtr++] = np;
                    }
                }
                if (x + 1 < width) {
                    const np = p + 1;
                    if (mask[np] > 0 && spineVisited[np] === 0 &&
                        SeparationEngine._meetsSpanAtPixel(sqDist, width, height, x + 1, y, lineSpanPx)) {
                        spineVisited[np] = 1;
                        compStack[stackPtr++] = np;
                    }
                }
                if (y > 0) {
                    const np = p - width;
                    if (mask[np] > 0 && spineVisited[np] === 0 &&
                        SeparationEngine._meetsSpanAtPixel(sqDist, width, height, x, y - 1, lineSpanPx)) {
                        spineVisited[np] = 1;
                        compStack[stackPtr++] = np;
                    }
                }
                if (y + 1 < height) {
                    const np = p + width;
                    if (mask[np] > 0 && spineVisited[np] === 0 &&
                        SeparationEngine._meetsSpanAtPixel(sqDist, width, height, x, y + 1, lineSpanPx)) {
                        spineVisited[np] = 1;
                        compStack[stackPtr++] = np;
                    }
                }
            }

            if (hasDot || Math.hypot(maxX - minX, maxY - minY) >= minLineLength) {
                for (let m = 0; m < memberCount; m++) {
                    const p = compMembers[m];
                    geoDist[p] = 0;
                    queue[qTail++] = p;
                }
            }
        }

        while (qHead < qTail) {
            const idx = queue[qHead++];
            const d = geoDist[idx];
            const x = idx % width;
            const y = (idx - x) / width;

            // 4-connected geodesic BFS so diagonal-only corner touches cannot anchor thin filaments
            if (x > 0) {
                const nIdx = idx - 1;
                if (mask[nIdx] > 0 && geoDist[nIdx] === -1) {
                    geoDist[nIdx] = d + 1;
                    queue[qTail++] = nIdx;
                }
            }
            if (x + 1 < width) {
                const nIdx = idx + 1;
                if (mask[nIdx] > 0 && geoDist[nIdx] === -1) {
                    geoDist[nIdx] = d + 1;
                    queue[qTail++] = nIdx;
                }
            }
            if (y > 0) {
                const nIdx = idx - width;
                if (mask[nIdx] > 0 && geoDist[nIdx] === -1) {
                    geoDist[nIdx] = d + 1;
                    queue[qTail++] = nIdx;
                }
            }
            if (y + 1 < height) {
                const nIdx = idx + width;
                if (mask[nIdx] > 0 && geoDist[nIdx] === -1) {
                    geoDist[nIdx] = d + 1;
                    queue[qTail++] = nIdx;
                }
            }
        }

        let pixelsPruned = 0;
        for (let i = 0; i < pixelCount; i++) {
            if (mask[i] === 0) continue;
            if (geoDist[i] >= 0 && geoDist[i] > maxSpanPx) {
                mask[i] = 0;
                pixelsPruned++;
            }
        }

        return { pixelsPruned };
    }

    /**
     * Palette Post-Pruning: Merge colors below minVolume threshold
     *
     * SOVEREIGN SOLUTION: Treats color selection as resource allocation.
     * If a color doesn't have the "Volume" to justify a screen, it must be evicted.
     *
     * ALGORITHM:
     * 1. Count pixels per color (volume = pixelCount / totalPixels)
     * 2. Identify "weak" colors (volume < minVolume)
     * 3. Find nearest "strong" neighbor using Lab distance
     * 4. Reassign all weak pixels to strong neighbor
     * 5. Remove weak colors from palette
     *
     * @param {Array<Object>} labPalette - Original Lab palette [{L, a, b}, ...]
     * @param {Uint8ClampedArray} colorIndices - Pixel-to-color mapping
     * @param {number} width - Image width
     * @param {number} height - Image height
     * @param {number} minVolume - Minimum coverage percentage (e.g., 1.5 = 1.5%)
     * @param {Object} options - {distanceMetric: 'cie76'|'cie94'|'cie2000'}
     * @returns {Object} {prunedPalette, remappedIndices, mergedCount, details}
     */
    static pruneWeakColors(labPalette, colorIndices, width, height, minVolume, options = {}) {
        const pixelCount = width * height;
        const minPixels = Math.ceil((minVolume / 100) * pixelCount);
        const maxColors = options.maxColors || 0; // 0 = no cap

        // 1. Count pixels per color
        const colorCounts = new Array(labPalette.length).fill(0);
        for (let i = 0; i < colorIndices.length; i++) {
            colorCounts[colorIndices[i]]++;
        }

        // Calculate volumes (percentages)
        const volumes = colorCounts.map(count => (count / pixelCount) * 100);

        // 2. Identify weak and strong colors
        const weakIndices = [];
        const strongIndices = [];
        for (let i = 0; i < labPalette.length; i++) {
            if (colorCounts[i] < minPixels) {
                weakIndices.push(i);
            } else {
                strongIndices.push(i);
            }
        }

        // 2.5. Screen cap — if strong colors exceed maxColors, demote the
        //      lowest-coverage strong colors to weak so they get merged
        if (maxColors > 0 && strongIndices.length > maxColors) {
            // Sort strong by coverage ascending
            const ranked = strongIndices
                .map(idx => ({ idx, count: colorCounts[idx] }))
                .sort((a, b) => a.count - b.count);

            const demoteCount = strongIndices.length - maxColors;
            for (let i = 0; i < demoteCount; i++) {
                const demotedIdx = ranked[i].idx;
                weakIndices.push(demotedIdx);
                const strongPos = strongIndices.indexOf(demotedIdx);
                strongIndices.splice(strongPos, 1);
            }
        }

        // No weak colors to prune
        if (weakIndices.length === 0) {
            return {
                prunedPalette: labPalette,
                remappedIndices: colorIndices,
                mergedCount: 0,
                details: []
            };
        }

        // No strong colors to merge into (shouldn't happen, but safety check)
        if (strongIndices.length === 0) {
            return {
                prunedPalette: labPalette,
                remappedIndices: colorIndices,
                mergedCount: 0,
                details: []
            };
        }

        // SAFETY CHECK: Prevent over-pruning below minimum viable palette
        const MIN_COLORS = 4; // Never prune below 4 colors (printmaker minimum)
        const finalColorCount = strongIndices.length;

        if (finalColorCount < MIN_COLORS) {
            const needed = MIN_COLORS - finalColorCount;

            // Sort weak colors by volume (descending) and promote the largest ones
            const sortedWeak = weakIndices
                .map(idx => ({ idx, volume: volumes[idx], count: colorCounts[idx] }))
                .sort((a, b) => b.count - a.count);

            // Move the largest N weak colors to strong list
            for (let i = 0; i < needed && i < sortedWeak.length; i++) {
                const promotedIdx = sortedWeak[i].idx;
                strongIndices.push(promotedIdx);
                const weakPos = weakIndices.indexOf(promotedIdx);
                weakIndices.splice(weakPos, 1);
            }
        }


        // 3. Create remapping table: weakIndex → strongIndex
        const remapTable = new Array(labPalette.length);
        const mergeDetails = [];

        for (const weakIdx of weakIndices) {
            const weakColor = labPalette[weakIdx];
            let bestStrongIdx = strongIndices[0];
            let bestDistSq = Infinity;

            // Find nearest strong neighbor using Lab distance
            for (const strongIdx of strongIndices) {
                const strongColor = labPalette[strongIdx];
                const dL = weakColor.L - strongColor.L;
                const da = weakColor.a - strongColor.a;
                const db = weakColor.b - strongColor.b;

                // Use CIE76 (Euclidean) for speed and simplicity
                const distSq = dL * dL + da * da + db * db;

                if (distSq < bestDistSq) {
                    bestDistSq = distSq;
                    bestStrongIdx = strongIdx;
                }
            }

            remapTable[weakIdx] = bestStrongIdx;

            mergeDetails.push({
                weakIndex: weakIdx,
                strongIndex: bestStrongIdx,
                weakColor: weakColor,
                strongColor: labPalette[bestStrongIdx],
                volume: volumes[weakIdx],
                pixelCount: colorCounts[weakIdx],
                deltaE: Math.sqrt(bestDistSq)
            });

        }

        // Keep strong colors unchanged
        for (const strongIdx of strongIndices) {
            remapTable[strongIdx] = strongIdx;
        }

        // 4. Reassign all pixels using remapTable
        const remappedIndices = new Uint8ClampedArray(colorIndices.length);
        for (let i = 0; i < colorIndices.length; i++) {
            const oldIdx = colorIndices[i];
            remappedIndices[i] = remapTable[oldIdx];
        }

        // 5. Build pruned palette (strong colors only) and create compact index mapping
        const prunedPalette = [];
        const compactMapping = new Array(labPalette.length); // oldIndex → newIndex

        for (let i = 0; i < strongIndices.length; i++) {
            const strongIdx = strongIndices[i];
            prunedPalette.push(labPalette[strongIdx]);
            compactMapping[strongIdx] = i;
        }

        // 6. Compact remapped indices to use new palette indices
        for (let i = 0; i < remappedIndices.length; i++) {
            remappedIndices[i] = compactMapping[remappedIndices[i]];
        }


        return {
            prunedPalette,
            remappedIndices,
            mergedCount: weakIndices.length,
            details: mergeDetails
        };
    }

    /**
     * Main separation workflow (ASYNC with progress reporting).
     *
     * REWRITE NOTE: Removed generateLayerPixels (RGBA) to prevent RGB Ghosting.
     * Final output now prioritizes labColor objects for Photoshop's BatchPlay fill.
     *
     * ASYNC OPTIMIZATION: Uses batched processing to keep UI responsive.
     *
     * @param {Uint16Array} rawBytes - 16-bit Lab pixel data (3 values/pixel: L, a, b)
     * @param {number} width - Image width
     * @param {number} height - Image height
     * @param {Array<string>} hexColors - Custom palette as hex strings (for UI display)
     * @param {null} _unused - Deprecated parameter (kept for compatibility)
     * @param {Array<Object>} labPalette - REQUIRED: Lab palette [{L, a, b}, ...] from posterization
     * @param {Object} options - Optional settings {onProgress: Function}
     * @returns {Promise<Array>} - Separated layer data [{name, labColor, hex, mask}, ...]
     */
    static async separateImage(rawBytes, width, height, hexColors, _unused = null, labPalette = null, options = {}) {

        if (!labPalette || labPalette.length === 0) {
            throw new Error("Separation requires a valid Lab Palette for perceptual accuracy.");
        }


        // Extract options (pass full options object to preserve all parameters)
        const onProgress = options.onProgress || null;
        const ditherType = options.ditherType || 'none';
        const distanceMetric = options.distanceMetric || 'cie76';

        const colorIndices = await this.mapPixelsToPaletteAsync(
            rawBytes,
            labPalette,
            onProgress,
            width,
            height,
            options  // Pass full options object to preserve all parameters
        );

        const layers = [];

        labPalette.forEach((labColor, index) => {
            const hex = hexColors[index];

            const mask = this.generateLayerMask(colorIndices, index, width, height);

            // Apply shadowClamp: Clamp barely-visible pixels to printable minimum
            if (options.shadowClamp !== undefined && options.shadowClamp > 0) {
                const clampThreshold = Math.round(options.shadowClamp * 255 / 100); // Convert % to 0-255
                let clampedCount = 0;

                for (let i = 0; i < mask.length; i++) {
                    const density = mask[i];

                    // If barely visible (0 < density < threshold), clamp to threshold
                    if (density > 0 && density < clampThreshold) {
                        mask[i] = clampThreshold;
                        clampedCount++;
                    }
                }

                if (clampedCount > 0) {
                }
            }

            // Apply speckleRescue: Remove isolated clusters below threshold (morphological despeckle)
            if (options.speckleRescue !== undefined && options.speckleRescue > 0) {
                const threshold = Math.round(options.speckleRescue); // Minimum cluster size (default: 4 pixels)
                const pruned = this._despeckleMask(mask, width, height, threshold);

                if (pruned.clustersRemoved > 0) {
                }
            }

            // Count opaque pixels in this layer
            let opaquePixelCount = 0;
            for (let i = 0; i < mask.length; i++) {
                if (mask[i] === 255) opaquePixelCount++;
            }

            const coveragePercent = (opaquePixelCount / (width * height) * 100);

            // Skip empty or near-empty layers
            // Minimum threshold: 0.1% coverage (prevents artifacts from palette reduction, substrate detection, etc.)
            const MIN_COVERAGE_PERCENT = 0.1;
            if (opaquePixelCount === 0 || coveragePercent < MIN_COVERAGE_PERCENT) {
                return; // Skip this layer
            }

            // Pure Lab Stream Architecture:
            // - labColor: Native Lab values for Photoshop BatchPlay fill
            // - hex: For UI display only
            // - mask: Grayscale mask (255=opaque, 0=transparent)
            // NO RGB/RGBA - prevents gamut clipping and RGB Ghosting

            layers.push({
                name: `Feature ${index + 1} (${hex})`,
                labColor: labColor,  // Native Lab for Photoshop Fill
                hex: hex,            // For UI Preview only
                mask: mask,          // Grayscale mask for the layer
                width: width,
                height: height
            });
        });

        return layers;
    }
}

module.exports = SeparationEngine;
