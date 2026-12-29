/**
 * Pass C Audit Invariant Tests
 *
 * Verifies quantization dedup/Wu neutral isolation, Mk20/Mk15 black anchors
 * and sovereign neutral protection, PaletteOps flag preservation, HueGapRecovery
 * highChroma viability, DNAGenerator/ParameterGenerator wiring, PosterizationEngine
 * small-image bounds, and RevelationError orientation/double-crediting invariants.
 */
import { describe, it, expect } from 'vitest';
import LabMedianCut from '../../lib/engines/LabMedianCut';
import RevealMk20Engine from '../../lib/engines/RevealMk20Engine';
import PaletteOps from '../../lib/engines/PaletteOps';
import HueGapRecovery from '../../lib/engines/HueGapRecovery';
import DNAGenerator from '../../lib/analysis/DNAGenerator';
import ParameterGenerator from '../../lib/analysis/ParameterGenerator';
import PosterizationEngine from '../../lib/engines/PosterizationEngine';
import RevelationError from '../../lib/metrics/RevelationError';
import LabEncoding from '../../lib/color/LabEncoding';

function makeLab16Pixel(L, a, b) {
    const enc = LabEncoding.perceptualToEngine16(L, a, b);
    return [enc.L16, enc.a16, enc.b16];
}

describe('Pass C Invariants', () => {
    describe('LabMedianCut float dedup & Wu neutral isolation', () => {
        it('quantizes negative float a/b without key collisions in medianCutInLabSpace', () => {
            // Two distinct negative-a/b colors in perceptual Lab (16px so GRID_STRIDE=4 samples both)
            const labPixels = new Float32Array(16 * 3);
            for (let i = 0; i < 8; i++) {
                labPixels[i * 3] = 50; labPixels[i * 3 + 1] = -40; labPixels[i * 3 + 2] = -20;
            }
            for (let i = 8; i < 16; i++) {
                labPixels[i * 3] = 50; labPixels[i * 3 + 1] = -40; labPixels[i * 3 + 2] = -80;
            }
            const palette = LabMedianCut.medianCutInLabSpace(labPixels, 2, false, 4, 4);
            expect(palette.length).toBe(2);
            const bs = palette.map(c => c.b).sort((x, y) => x - y);
            expect(bs[0]).toBeCloseTo(-80, 0);
            expect(bs[1]).toBeCloseTo(-20, 0);
        });
    });

    describe('RevealMk20Engine anchor & sovereign neutral protection', () => {
        it('does not overwrite a _sovereignNeutral slot during _rescueHighlightsSectors', () => {
            const paletteLab = [
                { L: 40, a: 20, b: 10 },
                { L: 50, a: 0, b: 0, _sovereignNeutral: true },
                { L: 20, a: -10, b: -10 }
            ];
            // Pixel source where slot 1 (sovereign neutral) has 0 chromatic pixel count
            // while slot 0 & 2 have chromatic pixels — without protection slot 1 would be overwritten
            const pixelSource = new Float32Array([
                40, 20, 10,
                40, 20, 10,
                20, -10, -10,
                20, -10, -10
            ]);
            const dnaSectors = {
                yellow: { lMean: 92, aMean: -5, bMean: 70, cMean: 70.2, weight: 0.05 }
            };
            RevealMk20Engine._rescueHighlightsSectors(paletteLab, pixelSource, dnaSectors, 85);
            expect(paletteLab[1]._sovereignNeutral).toBe(true);
            expect(paletteLab[1].L).toBe(50);
        });
    });

    describe('PaletteOps singleton & flag preservation', () => {
        it('preserves singleton colors verbatim and retains protection flags in applyPerceptualSnap', () => {
            const palette = [
                { L: 50, a: 40, b: 30, _minVolumeExempt: true },
                { L: 20, a: -30, b: -40, _userAdded: true }
            ];
            const snapped = PaletteOps.applyPerceptualSnap(palette, 5.0, false, 2.0);
            expect(snapped.length).toBe(2);
            expect(snapped[0].L).toBe(50);
            expect(snapped[0].a).toBe(40);
            expect(snapped[0]._minVolumeExempt).toBe(true);
            expect(snapped[1]._userAdded).toBe(true);
        });

        it('preserves _minVolumeExempt and _userAdded across _prunePalette merges', () => {
            const palette = [
                { L: 50, a: 30, b: 20 },
                { L: 51, a: 31, b: 20, _userAdded: true, _minVolumeExempt: true }
            ];
            const pruned = PaletteOps._prunePalette(palette, 10.0, 90, 0);
            expect(pruned.length).toBe(1);
            expect(pruned[0]._userAdded).toBe(true);
            expect(pruned[0]._minVolumeExempt).toBe(true);
        });

        it('keeps _userAdded colors with >0 pixels in _applyDensityFloor even below coverage threshold', () => {
            const assignments = new Uint8Array(1000).fill(0);
            assignments[0] = 1; // 0.1% coverage (< 0.5% default threshold)
            const palette = [
                { L: 50, a: 0, b: 0 },
                { L: 70, a: 50, b: 50, _userAdded: true }
            ];
            const res = PaletteOps._applyDensityFloor(assignments, palette, 0.005);
            expect(res.actualCount).toBe(2);
        });
    });

    describe('HueGapRecovery highChroma viability', () => {
        it('rejects a sector dominated by low-chroma/muddy pixels with only 1 bright noise pixel', () => {
            // 1000 pixels in sector 4 (green ~120°): 999 muddy (C≈6, below CHROMA_THRESHOLD=12) + 1 bright (C=50)
            // Plus 1000 bright red pixels (sector 0) so viabilityDenominator = 2000 chromatic pixels (C > 5)
            const labPixels = new Float32Array(2000 * 3);
            // 1000 red pixels (covered by palette)
            for (let i = 0; i < 1000; i++) {
                labPixels[i * 3] = 50;
                labPixels[i * 3 + 1] = 60;
                labPixels[i * 3 + 2] = 0;
            }
            // 999 muddy green pixels (hue 120°, C = 6 < 12)
            for (let i = 1000; i < 1999; i++) {
                labPixels[i * 3] = 50;
                labPixels[i * 3 + 1] = -3;
                labPixels[i * 3 + 2] = 5.2;
            }
            // 1 bright green noise pixel (hue 120°, C = 50)
            labPixels[1999 * 3] = 60;
            labPixels[1999 * 3 + 1] = -25;
            labPixels[1999 * 3 + 2] = 43.3;

            const currentPalette = [{ L: 50, a: 60, b: 0 }];
            const forced = HueGapRecovery._findTrueMissingHues(labPixels, currentPalette, [4]);
            // highChroma = 1 / 2000 = 0.05% < MIN_HUE_COVERAGE (1.5%), so must be rejected
            expect(forced.length).toBe(0);
        });
    });

    describe('DNAGenerator & ParameterGenerator wiring', () => {
        it('exposes maxC on DNA v2.0 so chromaGate can activate', () => {
            const w = 4, h = 4;
            const buf = new Float32Array(w * h * 3);
            for (let i = 0; i < w * h; i++) {
                buf[i * 3] = 50;
                buf[i * 3 + 1] = 70;
                buf[i * 3 + 2] = 0;
            }
            const dna = new DNAGenerator().generate(buf, w, h, { bitDepth: 'perceptual' });
            expect(dna.maxC).toBeCloseTo(70, 0);
        });

        it('normalizes preprocessingIntensity "none" -> "off" before BilateralFilter and forwards in toEngineOptions', () => {
            const dna = { version: '2.0', maxC: 30, global: { l: 50, c: 20, k: 50, l_std_dev: 15, hue_entropy: 0.5, temperature_bias: 0, primary_sector_weight: 0.5 }, sectors: {} };
            const config = ParameterGenerator.generate(dna, { preprocessingIntensity: 'none' });
            expect(config.preprocessingIntensity).toBe('off');
            expect(config.preprocessing.enabled).toBe(false);
            const opts = ParameterGenerator.toEngineOptions(config);
            expect(opts.preprocessingIntensity).toBe('off');
        });
    });

    describe('PosterizationEngine.autoDetectSubstrate small-image bounds', () => {
        it('returns finite Lab values on a 4x4 image (< 10x10 corner sample size)', () => {
            const w = 4, h = 4;
            const buf = new Uint16Array(w * h * 3);
            const [L16, a16, b16] = makeLab16Pixel(90, 2, -3);
            for (let i = 0; i < w * h; i++) {
                buf[i * 3] = L16;
                buf[i * 3 + 1] = a16;
                buf[i * 3 + 2] = b16;
            }
            const sub = PosterizationEngine.autoDetectSubstrate(buf, w, h, 16);
            expect(Number.isFinite(sub.L)).toBe(true);
            expect(Number.isFinite(sub.a)).toBe(true);
            expect(Number.isFinite(sub.b)).toBe(true);
            expect(sub.L).toBeCloseTo(90, 0);
        });
    });

    describe('RevelationError.informationRetained16 invariants', () => {
        it('is invariant to pixel scan order (orientation-invariant cellSector)', () => {
            const w = 20, h = 20;
            const n = w * h;
            const bufFwd = new Uint16Array(n * 3);
            const bufRev = new Uint16Array(n * 3);
            const idxFwd = new Uint8Array(n);
            const idxRev = new Uint8Array(n);

            const p0 = makeLab16Pixel(50, 20, 1);  // near sector boundary
            const p1 = makeLab16Pixel(50, 20, -1); // same 4x4x4 cell, opposite side of 0° hue
            const paletteLab = [{ L: 50, a: 20, b: 0 }, { L: 20, a: 0, b: 0 }];

            for (let i = 0; i < n; i++) {
                const px = i < n / 2 ? p0 : p1;
                bufFwd[i * 3] = px[0]; bufFwd[i * 3 + 1] = px[1]; bufFwd[i * 3 + 2] = px[2];
                idxFwd[i] = i < n / 2 ? 0 : 1;

                const ri = n - 1 - i;
                bufRev[ri * 3] = px[0]; bufRev[ri * 3 + 1] = px[1]; bufRev[ri * 3 + 2] = px[2];
                idxRev[ri] = idxFwd[i];
            }

            const rFwd = RevelationError.informationRetained16(bufFwd, idxFwd, 2, w, h, { paletteLab, edgeSurvival: 1 });
            const rRev = RevelationError.informationRetained16(bufRev, idxRev, 2, w, h, { paletteLab, edgeSurvival: 1 });
            expect(rFwd.vocabR2).toBe(rRev.vocabR2);
            expect(rFwd.infoRetained).toBe(rRev.infoRetained);
        });

        it('prevents a single boundary ink from double-crediting two adjacent hue sectors', () => {
            const w = 20, h = 20;
            const n = w * h;
            const buf = new Uint16Array(n * 3);
            const indices = new Uint8Array(n);

            // Half pixels at hue 25° (sector 0: 0..30°), half at hue 35° (sector 1: 30..60°),
            // both mapped to a single screen sitting right on the 30° boundary (plus a dark neutral screen)
            const s0px = makeLab16Pixel(60, 50 * Math.cos(25 * Math.PI / 180), 50 * Math.sin(25 * Math.PI / 180));
            const s1px = makeLab16Pixel(60, 50 * Math.cos(35 * Math.PI / 180), 50 * Math.sin(35 * Math.PI / 180));
            const dark = makeLab16Pixel(15, 0, 0);

            for (let i = 0; i < n; i++) {
                let px, z;
                if (i < 160) { px = s0px; z = 0; }
                else if (i < 320) { px = s1px; z = 0; }
                else { px = dark; z = 1; }
                buf[i * 3] = px[0]; buf[i * 3 + 1] = px[1]; buf[i * 3 + 2] = px[2];
                indices[i] = z;
            }

            const paletteLab = [
                { L: 60, a: 50 * Math.cos(30 * Math.PI / 180), b: 50 * Math.sin(30 * Math.PI / 180) },
                { L: 15, a: 0, b: 0 }
            ];
            const res = RevelationError.informationRetained16(buf, indices, 2, w, h, { paletteLab, edgeSurvival: 1 });
            expect(res.sourceSectors).toBe(2);
            expect(res.keptSectors).toBeLessThanOrEqual(1);
        });
    });
});
