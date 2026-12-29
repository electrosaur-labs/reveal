/**
 * RevelationError - Chroma-weighted CIE76 fidelity metric (E_rev)
 *
 * Measures color accuracy between original and posterized images,
 * weighting chromatic regions 11× more than achromatic (printing
 * economics: ink color errors are far more visible than gray errors).
 *
 * Two calling conventions:
 *   - fromBuffers()  — 8-bit Lab buffers (batch + adobe backward compat)
 *   - fromIndices()  — 16-bit Lab + palette indices (Navigator native path)
 *
 * Algorithm (two-pass):
 *   Pass 1: Find cMax (peak chroma across sampled original pixels)
 *   Pass 2: Weighted mean ΔE where w = 1 + 10 * (C_i / cMax)
 *
 * @module RevelationError
 */

const RevelationError = {

    /**
     * Compute E_rev from 8-bit Lab buffers.
     *
     * @param {Uint8Array|Uint8ClampedArray} originalLab  - 8-bit Lab (3 bytes/pixel, L:0-255, a/b:0-255 center=128)
     * @param {Uint8Array|Uint8ClampedArray} posterizedLab - 8-bit Lab (same encoding)
     * @param {number} width
     * @param {number} height
     * @param {Object} [options]
     * @param {number} [options.stride=1] - Sample every Nth pixel in each dimension
     * @returns {{ eRev: number, chromaStats: { cMax: number, avgChroma: number, chromaPixelRatio: number } }}
     */
    fromBuffers(originalLab, posterizedLab, width, height, options) {
        const stride = (options && options.stride) || 1;

        // Pass 1: find cMax
        let cMax = 0;
        for (let y = 0; y < height; y += stride) {
            for (let x = 0; x < width; x += stride) {
                const idx = (y * width + x) * 3;
                const a = originalLab[idx + 1] - 128;
                const b = originalLab[idx + 2] - 128;
                const c = Math.sqrt(a * a + b * b);
                if (c > cMax) cMax = c;
            }
        }
        if (cMax < 1) cMax = 1;

        // Pass 2: weighted error
        let sumWE = 0, sumW = 0, sumChroma = 0, chromaCount = 0, sampleCount = 0;
        for (let y = 0; y < height; y += stride) {
            for (let x = 0; x < width; x += stride) {
                const idx = (y * width + x) * 3;

                const L1 = (originalLab[idx] / 255) * 100;
                const a1 = originalLab[idx + 1] - 128;
                const b1 = originalLab[idx + 2] - 128;

                const L2 = (posterizedLab[idx] / 255) * 100;
                const a2 = posterizedLab[idx + 1] - 128;
                const b2 = posterizedLab[idx + 2] - 128;

                const C_i = Math.sqrt(a1 * a1 + b1 * b1);
                const dL = L1 - L2, da = a1 - a2, db = b1 - b2;
                const dE = Math.sqrt(dL * dL + da * da + db * db);
                const w = 1 + 10 * (C_i / cMax);

                sumWE += w * dE;
                sumW += w;
                sumChroma += C_i;
                sampleCount++;
                if (C_i > 5) chromaCount++;
            }
        }

        const eRev = sumW > 0 ? sumWE / sumW : 0;

        return {
            eRev: parseFloat(eRev.toFixed(3)),
            chromaStats: {
                cMax: parseFloat(cMax.toFixed(1)),
                avgChroma: parseFloat((sumChroma / Math.max(sampleCount, 1)).toFixed(1)),
                chromaPixelRatio: parseFloat((chromaCount / Math.max(sampleCount, 1)).toFixed(3))
            }
        };
    },

    /**
     * Compute E_rev from 16-bit Lab pixels + palette indices.
     * Native Navigator path — no 8-bit conversion overhead.
     *
     * @param {Uint16Array} labPixels   - 16-bit Lab interleaved (L,a,b per pixel, PS encoding 0-32768)
     * @param {Uint8Array}  colorIndices - Palette index per pixel
     * @param {Array<{L:number, a:number, b:number}>} labPalette - Palette in perceptual Lab (L:0-100, a/b:-128..+127)
     * @param {number} pixelCount
     * @param {Object} [options]
     * @param {number} [options.stride=1] - Sample every Nth pixel (linear, not 2D)
     * @returns {{ eRev: number, chromaStats: { cMax: number, avgChroma: number, chromaPixelRatio: number } }}
     */
    fromIndices(labPixels, colorIndices, labPalette, pixelCount, options) {
        const stride = (options && options.stride) || 1;
        const paletteSize = labPalette.length;

        // Scale factors: PS 16-bit → perceptual units
        // L: 0-32768 → 0-100    => * (100/32768)
        // a/b: 0-32768, center=16384 → -128..+127  => (v - 16384) * (128/16384)
        const L_SCALE = 100 / 32768;
        const AB_SCALE = 128 / 16384;

        // Pass 1: find cMax (in perceptual a/b units)
        let cMax = 0;
        for (let p = 0; p < pixelCount; p += stride) {
            const off = p * 3;
            const a = (labPixels[off + 1] - 16384) * AB_SCALE;
            const b = (labPixels[off + 2] - 16384) * AB_SCALE;
            const c = Math.sqrt(a * a + b * b);
            if (c > cMax) cMax = c;
        }
        if (cMax < 1) cMax = 1;

        // Pass 2: weighted error
        // Palette is already in perceptual Lab — use directly (no roundtrip)
        let sumWE = 0, sumW = 0, sumChroma = 0, chromaCount = 0, sampleCount = 0;
        for (let p = 0; p < pixelCount; p += stride) {
            const off = p * 3;
            const ci = colorIndices[p];
            if (ci >= paletteSize) continue;

            // Original pixel: 16-bit PS encoding → perceptual
            const L1 = labPixels[off] * L_SCALE;
            const a1 = (labPixels[off + 1] - 16384) * AB_SCALE;
            const b1 = (labPixels[off + 2] - 16384) * AB_SCALE;

            // Posterized pixel: palette is already perceptual {L, a, b}
            const pal = labPalette[ci];
            const L2 = pal.L;
            const a2 = pal.a;
            const b2 = pal.b;

            const C_i = Math.sqrt(a1 * a1 + b1 * b1);
            const dL = L1 - L2, da = a1 - a2, db = b1 - b2;
            const dE = Math.sqrt(dL * dL + da * da + db * db);
            const w = 1 + 10 * (C_i / cMax);

            sumWE += w * dE;
            sumW += w;
            sumChroma += C_i;
            sampleCount++;
            if (C_i > 5) chromaCount++;
        }

        const eRev = sumW > 0 ? sumWE / sumW : 0;

        return {
            eRev: parseFloat(eRev.toFixed(3)),
            chromaStats: {
                cMax: parseFloat(cMax.toFixed(1)),
                avgChroma: parseFloat((sumChroma / Math.max(sampleCount, 1)).toFixed(1)),
                chromaPixelRatio: parseFloat((chromaCount / Math.max(sampleCount, 1)).toFixed(3))
            }
        };
    },
    /**
     * Compute unweighted mean CIE76 ΔE from 16-bit Lab pixels + palette indices.
     * Simple arithmetic mean — no chroma weighting.
     *
     * Used by ProxyEngine (archetype quality ranking) and SessionState (accuracy monitor).
     *
     * @param {Uint16Array} labPixels   - 16-bit Lab interleaved (L,a,b per pixel, PS encoding 0-32768)
     * @param {Uint8Array}  colorIndices - Palette index per pixel
     * @param {Array<{L:number, a:number, b:number}>} labPalette - Palette in perceptual Lab
     * @param {number} pixelCount
     * @returns {number} Mean ΔE (0 = perfect, higher = more deviation)
     */
    meanDeltaE16(labPixels, colorIndices, labPalette, pixelCount) {
        const paletteSize = labPalette.length;

        // Pre-extract palette into flat arrays for hot loop
        const palL = new Float64Array(paletteSize);
        const palA = new Float64Array(paletteSize);
        const palB = new Float64Array(paletteSize);
        for (let i = 0; i < paletteSize; i++) {
            palL[i] = labPalette[i].L;
            palA[i] = labPalette[i].a;
            palB[i] = labPalette[i].b;
        }

        // 16-bit PS encoding → perceptual units
        const L_SCALE = 100 / 32768;
        const AB_SCALE = 128 / 16384;

        let sumDE = 0;
        for (let i = 0; i < pixelCount; i++) {
            const off = i * 3;
            const L = labPixels[off] * L_SCALE;
            const a = (labPixels[off + 1] - 16384) * AB_SCALE;
            const b = (labPixels[off + 2] - 16384) * AB_SCALE;

            const ci = colorIndices[i];
            if (ci >= paletteSize) continue;

            const dL = L - palL[ci];
            const da = a - palA[ci];
            const db = b - palB[ci];
            sumDE += Math.sqrt(dL * dL + da * da + db * db);
        }

        return sumDE / pixelCount;
    },

    /**
     * Compute edge survival ratio from 16-bit Lab pixels + palette indices.
     *
     * Measures structural fidelity: what fraction of significant color boundaries
     * in the original image are preserved in the posterized version.
     *
     * Algorithm:
     *   1. Scan all horizontal + vertical adjacent pixel pairs
     *   2. A pair is a "significant edge" if the original Lab ΔE exceeds threshold
     *   3. An edge "survives" if the two pixels have different palette assignments
     *   4. Edge survival = survived / significant (0→1, higher = better structure)
     *
     * High threshold focuses on major region boundaries (sky/ground, subject/background),
     * not fine texture — capturing "large detail" fidelity.
     *
     * @param {Uint16Array} labPixels    - 16-bit Lab interleaved (L,a,b per pixel, PS encoding 0-32768)
     * @param {Uint8Array}  colorIndices - Palette index per pixel
     * @param {number} width
     * @param {number} height
     * @param {Object} [options]
     * @param {number} [options.edgeThreshold=15] - Min perceptual ΔE for a "significant" edge
     * @returns {{ edgeSurvival: number, significantEdges: number, survivedEdges: number }}
     */
    edgeSurvival16(labPixels, colorIndices, width, height, options) {
        const threshold = (options && options.edgeThreshold) || 15;
        const thresholdSq = threshold * threshold;

        // 16-bit PS encoding → perceptual units
        const L_SCALE = 100 / 32768;
        const AB_SCALE = 128 / 16384;

        let significantEdges = 0;
        let survivedEdges = 0;

        // Horizontal edges (pixel i, pixel i+1 in same row)
        for (let y = 0; y < height; y++) {
            const rowOff = y * width;
            for (let x = 0; x < width - 1; x++) {
                const p1 = rowOff + x;
                const p2 = p1 + 1;
                const off1 = p1 * 3;
                const off2 = p2 * 3;

                const dL = (labPixels[off1] - labPixels[off2]) * L_SCALE;
                const da = (labPixels[off1 + 1] - labPixels[off2 + 1]) * AB_SCALE;
                const db = (labPixels[off1 + 2] - labPixels[off2 + 2]) * AB_SCALE;
                const dESq = dL * dL + da * da + db * db;

                if (dESq >= thresholdSq) {
                    significantEdges++;
                    if (colorIndices[p1] !== colorIndices[p2]) {
                        survivedEdges++;
                    }
                }
            }
        }

        // Vertical edges (pixel at row y, pixel at row y+1 in same column)
        for (let y = 0; y < height - 1; y++) {
            const row1Off = y * width;
            const row2Off = (y + 1) * width;
            for (let x = 0; x < width; x++) {
                const p1 = row1Off + x;
                const p2 = row2Off + x;
                const off1 = p1 * 3;
                const off2 = p2 * 3;

                const dL = (labPixels[off1] - labPixels[off2]) * L_SCALE;
                const da = (labPixels[off1 + 1] - labPixels[off2 + 1]) * AB_SCALE;
                const db = (labPixels[off1 + 2] - labPixels[off2 + 2]) * AB_SCALE;
                const dESq = dL * dL + da * da + db * db;

                if (dESq >= thresholdSq) {
                    significantEdges++;
                    if (colorIndices[p1] !== colorIndices[p2]) {
                        survivedEdges++;
                    }
                }
            }
        }

        const edgeSurvival = significantEdges > 0
            ? survivedEdges / significantEdges
            : 1; // no significant edges → trivially perfect

        return {
            edgeSurvival: parseFloat(edgeSurvival.toFixed(4)),
            significantEdges,
            survivedEdges
        };
    },

    /**
     * Estimate Partition Information Retained (0-100%) from 16-bit Lab source pixels
     * + screen partition indices, weighted equally across active chromatic hue sectors.
     *
     * When `options.paletteLab` is provided (color-aware mode, default for Navigator):
     *   1. vocabR2 (45%): Sector-equalized explained 3D CIELAB variance R² = SSB/SST
     *      across 4×4×4 Lab cells weighted by log2(1 + n_c) and normalized so each
     *      active source hue sector (C* >= 18, >= 0.12% area) + 1 neutral bucket
     *      carries equal weight 1 / (S_src + 1).
     *   2. sectorRetention (40%): Fraction of active source chromatic sectors where a
     *      screen preserves BOTH partition isolation (source conditional mean within
     *      ±20° of sector center, C* >= 18) AND actual printed ink hue (paletteLab[k]
     *      within ±22° of sector center, C* >= 18, with smooth hue-fit weighting).
     *      Prevents separations that map a distinct hue onto a wrong-hue ink from
     *      getting false credit.
     *   3. edgeSurvival (15%): Fraction of significant (ΔE >= 15) spatial boundaries
     *      separated onto distinct screens.
     *
     * When `options.paletteLab` is omitted (legacy palette-invariant mode):
     *   Preserves the original source-conditional-mean sectorRetention and 45/30/25 weights.
     *
     * @param {Uint16Array} labPixels    - 16-bit Lab interleaved (0-32768 engine encoding)
     * @param {Uint8Array|Uint16Array} colorIndices - Screen index per pixel
     * @param {number} paletteCount      - Upper bound on index count
     * @param {number} width
     * @param {number} height
     * @param {Object} [options]
     * @param {number} [options.edgeSurvival] - Precomputed edgeSurvival (0-1) to avoid rescanning
     * @param {Array<{L:number, a:number, b:number}>} [options.paletteLab] - Printed ink palette in perceptual Lab
     * @returns {{ infoRetained: number, vocabR2: number, sectorRetention: number, neutralLR2: number, keptSectors: number, sourceSectors: number, edgeSurvival: number, activeScreens: number }}
     */
    informationRetained16(labPixels, colorIndices, paletteCount, width, height, options) {
        const N = width * height;
        if (N <= 0 || !labPixels || !colorIndices) {
            return {
                infoRetained: 0, vocabR2: 0, sectorRetention: 0, neutralLR2: 0,
                keptSectors: 0, sourceSectors: 0, edgeSurvival: 0, activeScreens: 0
            };
        }

        const paletteLab = (options && Array.isArray(options.paletteLab)) ? options.paletteLab : null;
        const colorAware = paletteLab !== null;

        const K = Math.max(1, paletteCount | 0);
        const stride = K <= 32 ? 32 : K + 1;
        const L_SCALE = 100 / 32768;
        const AB_SCALE = 128 / 16384;
        const CHROMA_GATE = colorAware ? 18 : 20;
        const CHROMA_GATE_SQ = CHROMA_GATE * CHROMA_GATE;
        const MIN_SEC_PX = Math.max(25, Math.round(N * (colorAware ? 0.0012 : 0.0015)));
        const RAD_TO_DEG = 180 / Math.PI;

        const kCnt = new Float64Array(K);
        const kL = new Float64Array(K);
        const kA = new Float64Array(K);
        const kB = new Float64Array(K);
        const secCnt = new Float64Array(12);
        const secChromaSum = new Float64Array(12);

        const cellCount = new Map();
        const cellSector = new Map();
        const czCount = new Map();

        // Multi-tone neutral lightness fidelity tracking (color-aware mode):
        // Prevents separations that crush a multi-tone gray/white subject into
        // one flat mid-gray slab (or tint neutral areas) from outranking accurate ones.
        let neutralCnt = 0;
        let neutralSumL = 0;
        let neutralSumLSq = 0;
        let neutralSse = 0;

        for (let i = 0; i < N; i++) {
            const off = i * 3;
            const L = labPixels[off] * L_SCALE;
            const a = (labPixels[off + 1] - 16384) * AB_SCALE;
            const b = (labPixels[off + 2] - 16384) * AB_SCALE;
            const z = colorIndices[i];

            if (z < K) {
                kCnt[z]++;
                kL[z] += L;
                kA[z] += a;
                kB[z] += b;
            }

            let sec = -1;
            const cSq = a * a + b * b;
            if (cSq >= CHROMA_GATE_SQ) {
                const C = Math.sqrt(cSq);
                let hue = Math.atan2(b, a) * RAD_TO_DEG;
                if (hue < 0) hue += 360;
                sec = hue >= 360 ? 11 : (hue / 30) | 0;
                secCnt[sec]++;
                secChromaSum[sec] += C;
            } else if (colorAware) {
                neutralCnt++;
                neutralSumL += L;
                neutralSumLSq += L * L;
                const ink = (z < paletteLab.length && paletteLab[z]) ? paletteLab[z] : null;
                const dL = ink ? (L - ink.L) : L;
                const inkC2 = ink ? (ink.a * ink.a + ink.b * ink.b) : 0;
                // Penalize both lightness collapse and chromatic tinting of neutral areas
                neutralSse += dL * dL + 0.5 * Math.max(0, inkC2 - CHROMA_GATE_SQ);
            }

            const bL = (L * 0.25) | 0;
            const bA = ((a + 128) * 0.25) | 0;
            const bB = ((b + 128) * 0.25) | 0;
            const cell = (bL << 14) | (bA << 7) | bB;
            cellCount.set(cell, (cellCount.get(cell) || 0) + 1);
            if (!cellSector.has(cell)) {
                // Compute sector from cell center (orientation-invariant, independent of pixel scan order)
                const ca = (bA + 0.5) * 4 - 128;
                const cb = (bB + 0.5) * 4 - 128;
                let cSec = -1;
                if (ca * ca + cb * cb >= CHROMA_GATE_SQ) {
                    let ch = Math.atan2(cb, ca) * RAD_TO_DEG;
                    if (ch < 0) ch += 360;
                    cSec = ch >= 360 ? 11 : (ch / 30) | 0;
                }
                cellSector.set(cell, cSec);
            }

            if (z < K) {
                const cz = cell * stride + z;
                czCount.set(cz, (czCount.get(cz) || 0) + 1);
            }
        }

        const screens = [];
        for (let k = 0; k < K; k++) {
            if (kCnt[k] > 0) {
                const mL = kL[k] / kCnt[k];
                const mA = kA[k] / kCnt[k];
                const mB = kB[k] / kCnt[k];
                const mC = Math.sqrt(mA * mA + mB * mB);
                let mHue = Math.atan2(mB, mA) * RAD_TO_DEG;
                if (mHue < 0) mHue += 360;

                let inkC = colorAware ? 0 : mC;
                let inkHue = colorAware ? 0 : mHue;
                if (colorAware && k < paletteLab.length && paletteLab[k]) {
                    const ink = paletteLab[k];
                    inkC = Math.sqrt(ink.a * ink.a + ink.b * ink.b);
                    inkHue = Math.atan2(ink.b, ink.a) * RAD_TO_DEG;
                    if (inkHue < 0) inkHue += 360;
                }
                screens.push({ k, mL, mA, mB, mC, mHue, inkC, inkHue });
            }
        }
        const activeScreens = screens.length;

        // Evaluate active source hue sectors and screen retention.
        // Assign each screen to at most one active sector (its highest-scoring match)
        // so a single boundary ink cannot double-credit two adjacent hue sectors.
        let sourceSectors = 0;
        let keptSectors = 0;
        let keptSectorsScore = 0;
        const activeSecMask = new Uint8Array(12);
        const sectorBestRatio = new Float64Array(12);

        for (let s = 0; s < 12; s++) {
            if (secCnt[s] >= MIN_SEC_PX) {
                activeSecMask[s] = 1;
                sourceSectors++;
            }
        }

        if (sourceSectors > 0 && activeScreens > 1) {
            for (let j = 0; j < screens.length; j++) {
                const sc = screens[j];
                if (sc.mC < CHROMA_GATE) continue;
                if (colorAware && sc.inkC < CHROMA_GATE) continue;

                let bestSec = -1;
                let bestRatio = 0;
                for (let s = 0; s < 12; s++) {
                    if (!activeSecMask[s]) continue;
                    const srcMeanC = secChromaSum[s] / secCnt[s];
                    const secCenter = s * 30 + 15;
                    let r = 0;
                    if (colorAware) {
                        let dSrc = Math.abs(sc.mHue - secCenter);
                        if (dSrc > 180) dSrc = 360 - dSrc;
                        let dInk = Math.abs(sc.inkHue - secCenter);
                        if (dInk > 180) dInk = 360 - dInk;
                        if (dSrc <= 20 && dInk <= 22) {
                            const srcRatio = Math.min(1, sc.mC / (0.65 * srcMeanC));
                            const inkRatio = Math.min(1, sc.inkC / (0.65 * srcMeanC));
                            const hueFit = 1 - 0.3 * (dInk / 22);
                            r = Math.min(srcRatio, inkRatio) * hueFit;
                        }
                    } else {
                        let dHue = Math.abs(sc.mHue - secCenter);
                        if (dHue > 180) dHue = 360 - dHue;
                        if (dHue <= 18) {
                            r = Math.min(1, sc.mC / (0.65 * srcMeanC));
                        }
                    }
                    if (r > bestRatio) {
                        bestRatio = r;
                        bestSec = s;
                    }
                }
                if (bestSec >= 0 && bestRatio > sectorBestRatio[bestSec]) {
                    sectorBestRatio[bestSec] = bestRatio;
                }
            }
        }

        for (let s = 0; s < 12; s++) {
            if (activeSecMask[s]) {
                keptSectorsScore += sectorBestRatio[s];
                if (sectorBestRatio[s] >= (colorAware ? 0.70 : 0.75)) keptSectors++;
            }
        }
        const sectorRetention = sourceSectors > 0 ? keptSectorsScore / sourceSectors : 1;

        // Equalize total cell weight across active hue sectors (+ neutral bucket 12)
        const bucketTotW = new Float64Array(13);
        for (const [cell, nc] of cellCount.entries()) {
            const s = cellSector.get(cell);
            const bIdx = (s >= 0 && activeSecMask[s]) ? s : 12;
            bucketTotW[bIdx] += Math.log2(1 + nc);
        }
        let activeBuckets = 0;
        for (let b = 0; b < 13; b++) {
            if (bucketTotW[b] > 0) activeBuckets++;
        }

        let wTot = 0, sL = 0, sA = 0, sB = 0;
        const clW = new Float64Array(K);
        const clL = new Float64Array(K);
        const clA = new Float64Array(K);
        const clB = new Float64Array(K);

        for (const [cz, ncz] of czCount.entries()) {
            const z = cz % stride;
            const cell = (cz - z) / stride;
            const nc = cellCount.get(cell);
            const s = cellSector.get(cell);
            const bIdx = (s >= 0 && activeSecMask[s]) ? s : 12;
            const normFactor = bucketTotW[bIdx] > 0 ? 1 / (activeBuckets * bucketTotW[bIdx]) : 0;
            const w = Math.log2(1 + nc) * (ncz / nc) * normFactor;

            const L = ((cell >> 14) + 0.5) * 4;
            const a = (((cell >> 7) & 127) + 0.5) * 4 - 128;
            const b = ((cell & 127) + 0.5) * 4 - 128;

            wTot += w;
            sL += w * L;
            sA += w * a;
            sB += w * b;
            clW[z] += w;
            clL[z] += w * L;
            clA[z] += w * a;
            clB[z] += w * b;
        }

        let vocabR2 = 1;
        if (wTot > 0) {
            const mL = sL / wTot;
            const mA = sA / wTot;
            const mB = sB / wTot;

            let sst = 0;
            for (const [cell, nc] of cellCount.entries()) {
                const s = cellSector.get(cell);
                const bIdx = (s >= 0 && activeSecMask[s]) ? s : 12;
                const normFactor = bucketTotW[bIdx] > 0 ? 1 / (activeBuckets * bucketTotW[bIdx]) : 0;
                const w = Math.log2(1 + nc) * normFactor;
                const L = ((cell >> 14) + 0.5) * 4;
                const a = (((cell >> 7) & 127) + 0.5) * 4 - 128;
                const b = ((cell & 127) + 0.5) * 4 - 128;
                const dL = L - mL, da = a - mA, db = b - mB;
                sst += w * (dL * dL + da * da + db * db);
            }

            if (sst > 1e-9) {
                let ssb = 0;
                for (let k = 0; k < K; k++) {
                    if (clW[k] > 0) {
                        const muL = clL[k] / clW[k] - mL;
                        const muA = clA[k] / clW[k] - mA;
                        const muB = clB[k] / clW[k] - mB;
                        ssb += clW[k] * (muL * muL + muA * muA + muB * muB);
                    }
                }
                vocabR2 = Math.max(0, Math.min(1, ssb / sst));
            }
        }

        const edgeVal = (options && options.edgeSurvival != null)
            ? options.edgeSurvival
            : this.edgeSurvival16(labPixels, colorIndices, width, height, options).edgeSurvival;

        // Neutral tonal retention (color-aware only): activates when >=15% of pixels
        // are neutral AND span meaningful lightness variance (σL >= 12, e.g. white sky
        // + corrugated gray tin + dark wood). Scales weight smoothly with neutral area.
        const neutralFrac = N > 0 ? neutralCnt / N : 0;
        let neutralLR2 = 1;
        let hasMultiToneNeutrals = false;
        if (colorAware && neutralCnt >= 10 && neutralFrac >= 0.15) {
            const nMeanL = neutralSumL / neutralCnt;
            const nVarL = Math.max(0, (neutralSumLSq / neutralCnt) - nMeanL * nMeanL);
            if (Math.sqrt(nVarL) >= 12) {
                hasMultiToneNeutrals = true;
                const nSst = nVarL * neutralCnt;
                neutralLR2 = nSst > 1e-6 ? Math.max(0, Math.min(1, 1 - neutralSse / nSst)) : 1;
            }
        }

        let infoRetained;
        if (sourceSectors > 0) {
            if (colorAware) {
                const base = 0.45 * vocabR2 + 0.40 * sectorRetention + 0.15 * edgeVal;
                if (hasMultiToneNeutrals) {
                    const wN = Math.min(0.25, 0.10 + 0.35 * neutralFrac);
                    infoRetained = 100 * (wN * neutralLR2 + (1 - wN) * base);
                } else {
                    infoRetained = 100 * base;
                }
            } else {
                infoRetained = 100 * (0.45 * vocabR2 + 0.30 * sectorRetention + 0.25 * edgeVal);
            }
        } else {
            const base = 0.65 * vocabR2 + 0.35 * edgeVal;
            if (colorAware && hasMultiToneNeutrals) {
                const wN = Math.min(0.25, 0.10 + 0.35 * neutralFrac);
                infoRetained = 100 * (wN * neutralLR2 + (1 - wN) * base);
            } else {
                infoRetained = 100 * base;
            }
        }

        return {
            infoRetained: parseFloat(infoRetained.toFixed(1)),
            vocabR2: parseFloat((100 * vocabR2).toFixed(1)),
            sectorRetention: parseFloat((100 * sectorRetention).toFixed(1)),
            neutralLR2: parseFloat((100 * neutralLR2).toFixed(1)),
            keptSectors,
            sourceSectors,
            edgeSurvival: parseFloat((100 * edgeVal).toFixed(1)),
            activeScreens
        };
    }
};

module.exports = RevelationError;
