/**
 * Pass B Audit Invariant Tests
 *
 * Verifies stencil physics, mechanical knobs, dithering distance/ratio,
 * trapping parity/guards, 4-connected filament pruning, and MeshPhysics bounds.
 */
import { describe, it, expect } from 'vitest';
import MechanicalKnobs from '../../lib/engines/MechanicalKnobs';
import SeparationEngine from '../../lib/engines/SeparationEngine';
import DitheringStrategies from '../../lib/engines/DitheringStrategies';
import TrapEngine from '../../lib/engines/TrapEngine';
import MeshPhysics from '../../lib/utils/MeshPhysics';
import LabEncoding from '../../lib/color/LabEncoding';

function makeLab16Solid(width, height, L, a, b) {
    const buf = new Uint16Array(width * height * 3);
    const enc = LabEncoding.perceptualToEngine16(L, a, b);
    for (let i = 0; i < width * height; i++) {
        buf[i * 3] = enc.L16;
        buf[i * 3 + 1] = enc.a16;
        buf[i * 3 + 2] = enc.b16;
    }
    return buf;
}

describe('Pass B Invariants', () => {
    describe('MechanicalKnobs.applyShadowClamp / applyShadowClampAsync', () => {
        it('preserves solid interior pixels at clampPercent=40 on light ink (L=95)', async () => {
            const w = 12, h = 12;
            const palette = [
                { L: 10, a: 0, b: 0 },   // dark background
                { L: 95, a: 0, b: 0 }    // light foreground block
            ];

            const makeState = () => {
                const colorIndices = new Uint8Array(w * h); // 0 = dark bg
                const masks = [new Uint8Array(w * h).fill(255), new Uint8Array(w * h)];
                // 6x6 solid light block in the center (x=3..8, y=3..8)
                for (let y = 3; y <= 8; y++) {
                    for (let x = 3; x <= 8; x++) {
                        const i = y * w + x;
                        colorIndices[i] = 1;
                        masks[0][i] = 0;
                        masks[1][i] = 255;
                    }
                }
                return { masks, colorIndices };
            };

            const syncState = makeState();
            const asyncState = makeState();

            MechanicalKnobs.applyShadowClamp(syncState.masks, syncState.colorIndices, palette, w, h, 40);
            await MechanicalKnobs.applyShadowClampAsync(asyncState.masks, asyncState.colorIndices, palette, w, h, 40);

            // Solid interior (x=4..7, y=4..7) must survive (never wiped)
            let interiorAlive = 0;
            for (let y = 4; y <= 7; y++) {
                for (let x = 4; x <= 7; x++) {
                    if (syncState.masks[1][y * w + x] === 255) interiorAlive++;
                }
            }
            expect(interiorAlive).toBe(16);

            // Sync and async must produce bit-for-bit identical results
            expect(Array.from(asyncState.masks[0])).toEqual(Array.from(syncState.masks[0]));
            expect(Array.from(asyncState.masks[1])).toEqual(Array.from(syncState.masks[1]));
            expect(Array.from(asyncState.colorIndices)).toEqual(Array.from(syncState.colorIndices));
        });
    });

    describe('MechanicalKnobs.enforceMeshRuleOfSeven proxy dotFloorPx scaling', () => {
        it('does not collapse dotFloorPx to 1 on 5400px -> 1000px proxy at 355-31 / N=7', async () => {
            // Simulate a 20x20 patch scaled from a 5400px doc at proxy width 1000
            // (ratio 5.4x -> fullDotFloorPx=12 -> dotFloorPx=round(12/5.4)=2).
            // A 1x1 isolated speck must be removed, not skipped as a no-op.
            const w = 1000, h = 20;
            const colorIndices = new Uint8Array(w * h); // 0 = background
            const masks = [new Uint8Array(w * h).fill(255), new Uint8Array(w * h)];

            // Single 1x1 isolated speck of color 1 at (500, 10)
            const speckIdx = 10 * w + 500;
            colorIndices[speckIdx] = 1;
            masks[0][speckIdx] = 0;
            masks[1][speckIdx] = 255;

            const res = await MechanicalKnobs.enforceMeshRuleOfSeven(masks, colorIndices, w, h, {
                meshTPI: 355,
                threadDiaUm: 31,
                imageDpi: 300,
                originalWidth: 5400,
                ruleOfN: 7.0
            });

            expect(res.clustersRemoved).toBeGreaterThanOrEqual(1);
            expect(masks[1][speckIdx]).toBe(0);
            expect(masks[0][speckIdx]).toBe(255);
        });
    });

    describe('DitheringStrategies linear Bayer ratio & distanceMetric propagation', () => {
        it('produces linear ~25% duty cycle on an 8x8 Bayer tile at 25% midpoint (not ~10% quadratic)', async () => {
            const w = 8, h = 8;
            const palette = [
                { L: 0, a: 0, b: 0 },
                { L: 100, a: 0, b: 0 }
            ];
            const raw = makeLab16Solid(w, h, 25, 0, 0);

            const indices = await DitheringStrategies.bayer(raw, palette, w, h, null, 1);
            let countWhite = 0;
            for (let i = 0; i < indices.length; i++) {
                if (indices[i] === 1) countWhite++;
            }

            // Linear ratio = 25 / (25 + 75) = 0.25 -> exactly 16 of 64 Bayer cells
            // (Old quadratic bug gave 625 / (625 + 5625) = 0.10 -> only 6 cells!)
            expect(countWhite).toBe(16);
        });

        it('propagates distanceMetric (cie94 vs cie76) into dithered separation strategies', async () => {
            // Construct a saturated red-orange test color where CIE76 picks palette[0]
            // (closer in Euclidean chroma) while CIE94 picks palette[1] (penalizing L less
            // than saturated chroma/hue shift).
            const palette = [
                { L: 50, a: 60, b: 60 }, // ΔL=10, Δa=0, Δb=0 from target (60,60,60): CIE76=10, CIE94=10
                { L: 60, a: 74, b: 74 }  // ΔL=0, ΔC≈19.8 from target (60,60,60): CIE76≈19.8, CIE94≈4.1
            ];
            const w = 4, h = 4;
            const raw = makeLab16Solid(w, h, 60, 60, 60);

            const fs76 = await SeparationEngine.mapPixelsToPaletteAsync(raw, palette, null, w, h, {
                ditherType: 'floyd-steinberg',
                distanceMetric: 'cie76'
            });
            const fs94 = await SeparationEngine.mapPixelsToPaletteAsync(raw, palette, null, w, h, {
                ditherType: 'floyd-steinberg',
                distanceMetric: 'cie94'
            });

            // First pixel has zero accumulated error, so it directly reflects the metric choice
            expect(fs76[0]).toBe(0);
            expect(fs94[0]).toBe(1);
        });
    });

    describe('MeshPhysics.minDotPx bounds & NaN guards', () => {
        it('clamps openArea at 0.02 when threadDiaUm >= pitchUm instead of dropping to TPI-only floor', () => {
            // At 355 TPI, pitchUm ≈ 71.55 µm. threadDiaUm = 72 µm exceeds pitch.
            const floorAt70 = MeshPhysics.minDotPx(355, 300, 7, 70);
            const floorAt72 = MeshPhysics.minDotPx(355, 300, 7, 72);
            expect(floorAt72).toBeGreaterThanOrEqual(floorAt70);
            expect(floorAt72).toBeGreaterThanOrEqual(24);
        });

        it('handles NaN / Infinity arguments gracefully by falling back to defaults', () => {
            const def = MeshPhysics.minDotPx(355, 300, 7, 0);
            expect(MeshPhysics.minDotPx(NaN, NaN, NaN, NaN)).toBe(def);
            expect(MeshPhysics.minDotPx(Infinity, 300, 7, 0)).toBe(def);
        });
    });

    describe('TrapEngine.applyTrapping / applyTrappingAsync parity & guards', () => {
        it('produces bit-for-bit identical masks and trapSizes for sync and async', async () => {
            const w = 15, h = 10;
            const palette = [
                { L: 80, a: 0, b: 60 },  // lightest (yellow)
                { L: 50, a: 50, b: 0 },  // mid (red)
                { L: 15, a: 0, b: 0 }    // darkest (black)
            ];

            const makeMasks = () => {
                const masks = [new Uint8Array(w * h), new Uint8Array(w * h), new Uint8Array(w * h)];
                for (let y = 0; y < h; y++) {
                    for (let x = 0; x < w; x++) {
                        const i = y * w + x;
                        if (x < 5) masks[0][i] = 255;
                        else if (x < 10) masks[1][i] = 255;
                        else masks[2][i] = 255;
                    }
                }
                return masks;
            };

            const syncMasks = makeMasks();
            const asyncMasks = makeMasks();

            const syncRes = TrapEngine.applyTrapping(syncMasks, palette, w, h, 3);
            const asyncRes = await TrapEngine.applyTrappingAsync(asyncMasks, palette, w, h, 3);

            expect(syncRes.trappedCount).toBe(2);
            expect(asyncRes).toEqual(syncRes);
            for (let c = 0; c < 3; c++) {
                expect(Array.from(asyncMasks[c])).toEqual(Array.from(syncMasks[c]));
            }
        });

        it('guards against NaN maxTrapPixels and mismatched masks/palette lengths', () => {
            const masks = [new Uint8Array(16).fill(255), new Uint8Array(16).fill(255)];
            const palette = [{ L: 80, a: 0, b: 0 }, { L: 20, a: 0, b: 0 }];

            expect(TrapEngine.applyTrapping(masks, palette, 4, 4, NaN)).toEqual({ trappedCount: 0, trapSizes: [] });
            expect(TrapEngine.computeTrapZones(masks, palette, 4, 4, NaN)).toBeNull();
            expect(TrapEngine.applyTrapping([masks[0]], palette, 4, 4, 2)).toEqual({ trappedCount: 0, trapSizes: [] });
        });
    });

    describe('SeparationEngine._pruneUnsupportedFilaments 4-connectivity', () => {
        it('does not anchor a thin filament across a diagonal-only corner touch', () => {
            const w = 30, h = 20;
            const mask = new Uint8Array(w * h);

            // Solid 8x8 anchor block at x=2..9, y=2..9
            for (let y = 2; y <= 9; y++) {
                for (let x = 2; x <= 9; x++) {
                    mask[y * w + x] = 255;
                }
            }
            // Thin 1px horizontal tail starting diagonally at (10, 10) -> (22, 10)
            // Under 8-connectivity it connects at (9,9)-(10,10); under 4-connectivity it is disjoint.
            for (let x = 10; x <= 22; x++) {
                mask[10 * w + x] = 255;
            }

            // Under 4-connected BFS, geoDist stays -1 on the diagonal tail (unanchored by the 8x8 block),
            // whereas a 4-connected tail at (10, 9)..(22, 9) gets geoDist 1..13 and pixels beyond maxSpanPx are pruned.
            const res = SeparationEngine._pruneUnsupportedFilaments(mask, w, h, 4);
            // Verify anchor block is untouched
            expect(mask[5 * w + 5]).toBe(255);
            // And the diagonal-only tail was NOT anchored by the block's 4-connected BFS (0 pixels pruned from it,
            // leaving it to 4-connected _despeckleMaskBySpan to remove as a separate thin component)
            expect(res.pixelsPruned).toBe(0);
        });
    });
});
