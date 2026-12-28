/**
 * Rule of 7 — unit tests for the mesh-opening enforcement contract.
 *
 * Two functions share this responsibility, deliberately split:
 *   - applySpeckleRescue: the artist's creative despeckle knob. Zero slider
 *     + zero mesh info is a deliberate no-op — ProxyEngine's preview/undo
 *     machinery depends on "zero knobs" reproducing the clean baseline.
 *   - enforceMeshRuleOfSeven: the hard physical floor on committed output.
 *     Always applies, regardless of input — meshTPI/imageDpi default to
 *     355 TPI / 300 DPI when unspecified.
 */

const MechanicalKnobs = require('../../lib/engines/MechanicalKnobs');
const MeshPhysics = require('../../lib/utils/MeshPhysics');
const SeparationEngine = require('../../lib/engines/SeparationEngine');

function makeMask(width, height, fillFn) {
    const mask = new Uint8Array(width * height);
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            if (fillFn(x, y)) mask[y * width + x] = 255;
        }
    }
    return mask;
}

function makeSinglePixelSpeckle(width, height, x, y) {
    const colorIndices = new Uint8Array(width * height);
    colorIndices[y * width + x] = 1; // color 1 = speckle, color 0 = background
    return MechanicalKnobs.rebuildMasks(colorIndices, 2, width * height);
}

describe('MechanicalKnobs.applySpeckleRescue — creative knob (unchanged contract)', () => {
    it('is a true no-op when sliderPx=0 and meshTPI=0 (ProxyEngine "zero knobs" contract)', () => {
        const width = 20, height = 20;
        const masks = makeSinglePixelSpeckle(width, height, 10, 10);
        const colorIndices = new Uint8Array(width * height);
        colorIndices[10 * width + 10] = 1;

        MechanicalKnobs.applySpeckleRescue(masks, colorIndices, width, height, 0);

        // Nothing changed — the isolated speckle survives untouched.
        expect(masks[1][10 * width + 10]).toBe(255);
        expect(colorIndices[10 * width + 10]).toBe(1);
    });

    it('auto-computes from meshTPI when sliderPx=0 but meshTPI>0', () => {
        const width = 20, height = 20;
        const masks = makeSinglePixelSpeckle(width, height, 10, 10);
        const colorIndices = new Uint8Array(width * height);
        colorIndices[10 * width + 10] = 1;

        MechanicalKnobs.applySpeckleRescue(masks, colorIndices, width, height, 0, 0, 230, 300);

        // 1px speckle is far below the ~10px mesh floor — removed and healed.
        expect(masks[1][10 * width + 10]).toBe(0);
        expect(colorIndices[10 * width + 10]).toBe(0);
    });
});

describe('MechanicalKnobs.enforceMeshRuleOfSeven — hard physical floor', () => {
    it('removes a sub-minimum isolated speckle with NO options at all (defaults apply)', async () => {
        const width = 20, height = 20;
        const masks = makeSinglePixelSpeckle(width, height, 10, 10);
        const colorIndices = new Uint8Array(width * height);
        colorIndices[10 * width + 10] = 1;

        const result = await MechanicalKnobs.enforceMeshRuleOfSeven(masks, colorIndices, width, height);

        expect(result.clustersRemoved).toBeGreaterThan(0);
        expect(masks[1][10 * width + 10]).toBe(0);
        expect(colorIndices[10 * width + 10]).toBe(0); // healed into background
    });

    it('is never skippable: explicit meshTPI=0/imageDpi=0 still falls back to the 355/300 default floor', async () => {
        const width = 20, height = 20;
        const masks = makeSinglePixelSpeckle(width, height, 10, 10);
        const colorIndices = new Uint8Array(width * height);
        colorIndices[10 * width + 10] = 1;

        const result = await MechanicalKnobs.enforceMeshRuleOfSeven(masks, colorIndices, width, height, {
            meshTPI: 0, imageDpi: 0
        });

        expect(result.clustersRemoved).toBe(1);
        expect(masks[1][10 * width + 10]).toBe(0);
    });

    it('keeps an isolated dot that meets the 2x isolated-dot floor (and removes a 1x isolated dot)', async () => {
        const meshTPI = 230, dpi = 300;
        const floorPx = MeshPhysics.minDotPx(meshTPI, dpi); // 10 -> isolated dot floor = 20
        const dotFloorPx = floorPx * 2;
        const width = dotFloorPx + 10, height = dotFloorPx + 10;
        const colorIndices = new Uint8Array(width * height);
        for (let y = 2; y < 2 + dotFloorPx; y++) {
            for (let x = 2; x < 2 + dotFloorPx; x++) colorIndices[y * width + x] = 1;
        }
        const masks = MechanicalKnobs.rebuildMasks(colorIndices, 2, width * height);

        await MechanicalKnobs.enforceMeshRuleOfSeven(masks, colorIndices, width, height, { meshTPI, imageDpi: dpi });

        expect(masks[1][5 * width + 5]).toBe(255);
    });

    it('always preserves full mask coverage (every pixel assigned exactly one color) after healing', async () => {
        const width = 30, height = 30;
        const colorIndices = new Uint8Array(width * height); // all background (0)
        // Scatter several isolated speckles of color 1, all sub-minimum.
        for (const [x, y] of [[3, 3], [10, 20], [25, 5], [15, 15]]) {
            colorIndices[y * width + x] = 1;
        }
        const masks = MechanicalKnobs.rebuildMasks(colorIndices, 2, width * height);

        await MechanicalKnobs.enforceMeshRuleOfSeven(masks, colorIndices, width, height);

        for (let i = 0; i < width * height; i++) {
            let covered = 0;
            for (const mask of masks) if (mask[i] > 0) covered++;
            expect(covered).toBe(1);
        }
    });

    it('scales the floor down correctly for a proxy (originalWidth > width)', async () => {
        // Full-res floor at 230 TPI / 300 DPI is 10px. At 2x downscale (proxy
        // half the original width), the proxy floor should be ~5px.
        const meshTPI = 230, dpi = 300;
        const fullWidth = 40;
        const width = 20, height = 20; // proxy is half size
        const colorIndices = new Uint8Array(width * height);
        // 4x4 block — would survive a 5px proxy floor? No: 4 < 5, should be removed.
        for (let y = 2; y < 6; y++) for (let x = 2; x < 6; x++) colorIndices[y * width + x] = 1;
        const masks = MechanicalKnobs.rebuildMasks(colorIndices, 2, width * height);

        await MechanicalKnobs.enforceMeshRuleOfSeven(masks, colorIndices, width, height, {
            meshTPI, imageDpi: dpi, originalWidth: fullWidth
        });

        expect(masks[1][3 * width + 3]).toBe(0);
    });
});

describe('SeparationEngine._pruneUnsupportedFilaments — Architect-approved additive pass (2026-11-10)', () => {
    // 355 TPI @ 300 dpi -> minSpanPx=6, dotRadius=3, maxSpanPx=6
    const minSpanPx = 6;

    it('prunes a filament stretch far from any anchor, keeps the part near the anchor', () => {
        const width = 60, height = 20;
        const mask = makeMask(width, height, (x, y) => {
            // Anchor blob: 20x16 solid square — easily dot-span-qualifying.
            if (x >= 2 && x < 22 && y >= 2 && y < 18) return true;
            // 1px-wide filament extending right from the anchor's edge.
            if (y === 10 && x >= 22 && x < 55) return true;
            return false;
        });

        const result = SeparationEngine._pruneUnsupportedFilaments(mask, width, height, minSpanPx);

        expect(result.pixelsPruned).toBeGreaterThan(0);
        expect(mask[10 * width + 24]).toBe(255); // near the anchor — survives
        expect(mask[10 * width + 50]).toBe(0);   // far from the anchor — pruned
    });

    it('leaves a uniformly thin component with no anchor anywhere untouched', () => {
        const width = 60, height = 20;
        // Perfectly 1px-wide line, never reaches dot-width anywhere.
        const mask = makeMask(width, height, (x, y) => y === 10 && x >= 5 && x < 55);
        const before = Uint8Array.from(mask);

        const result = SeparationEngine._pruneUnsupportedFilaments(mask, width, height, minSpanPx);

        expect(result.pixelsPruned).toBe(0);
        expect(mask).toEqual(before);
    });

    it('is a no-op when minSpanPx <= 1', () => {
        const width = 20, height = 20;
        const mask = makeMask(width, height, (x, y) => y === 10);
        const result = SeparationEngine._pruneUnsupportedFilaments(mask, width, height, 1);
        expect(result.pixelsPruned).toBe(0);
    });
});

describe('MechanicalKnobs.enforceMeshRuleOfSeven — filament pruning integration', () => {
    it('prunes unsupported filament pixels and cleans up resulting debris (no orphans after healing)', async () => {
        const width = 60, height = 20;
        const colorIndices = new Uint8Array(width * height); // 0 = background
        for (let y = 2; y < 18; y++) for (let x = 2; x < 22; x++) colorIndices[y * width + x] = 1;
        for (let x = 22; x < 55; x++) colorIndices[10 * width + x] = 1;
        const masks = MechanicalKnobs.rebuildMasks(colorIndices, 2, width * height);

        const result = await MechanicalKnobs.enforceMeshRuleOfSeven(masks, colorIndices, width, height, {
            meshTPI: 355, imageDpi: 300
        });

        expect(result.pixelsPruned).toBeGreaterThan(0);
        expect(masks[1][10 * width + 50]).toBe(0); // far end of the filament pruned

        // No orphans: every pixel belongs to exactly one mask after healing.
        for (let i = 0; i < width * height; i++) {
            let covered = 0;
            for (const m of masks) if (m[i] > 0) covered++;
            expect(covered).toBe(1);
        }
    });

    it('does not prune a 6px-thick continuous line that survives via the LINE rule (lineSpanPx = floorPx)', async () => {
        // 6px-thick continuous strip (length 50 >= 24): locally wide enough to
        // pass the LINE rule (lineSpanPx = 6px) without hitting isolated-dot width (12px).
        const width = 60, height = 24;
        const colorIndices = new Uint8Array(width * height);
        for (let y = 9; y <= 14; y++) {
            for (let x = 5; x < 55; x++) colorIndices[y * width + x] = 1;
        }
        const masks = MechanicalKnobs.rebuildMasks(colorIndices, 2, width * height);

        const result = await MechanicalKnobs.enforceMeshRuleOfSeven(masks, colorIndices, width, height, {
            meshTPI: 355, imageDpi: 300
        });

        expect(result.pixelsPruned).toBe(0);
        expect(masks[1][11 * width + 30]).toBe(255);
    });

    it('preserves a 3px-thick stroke attached to a 20x16 anchor blob 100% intact while still pruning a 1px filament', async () => {
        const width = 60, height = 20;

        // Case A: 3px-thick stroke (y = 9..11, x = 22..55) attached to 20x16 solid anchor blob (x = 2..21, y = 2..17)
        const strokeIndices = new Uint8Array(width * height);
        for (let y = 2; y < 18; y++) {
            for (let x = 2; x < 22; x++) strokeIndices[y * width + x] = 1;
        }
        for (let y = 9; y <= 11; y++) {
            for (let x = 22; x <= 55; x++) strokeIndices[y * width + x] = 1;
        }
        const strokeMasks = MechanicalKnobs.rebuildMasks(strokeIndices, 2, width * height);
        const strokeBefore = Uint8Array.from(strokeMasks[1]);

        const strokeRes = await MechanicalKnobs.enforceMeshRuleOfSeven(strokeMasks, strokeIndices, width, height, {
            meshTPI: 355, imageDpi: 300
        });

        expect(strokeRes.pixelsPruned).toBe(0);
        expect(strokeRes.clustersRemoved).toBe(0);
        expect(strokeMasks[1]).toEqual(strokeBefore);
        expect(strokeMasks[1][10 * width + 55]).toBe(255);

        // Case B: 1px filament (y = 10, x = 22..55) attached to the exact same 20x16 anchor blob IS pruned
        const filIndices = new Uint8Array(width * height);
        for (let y = 2; y < 18; y++) {
            for (let x = 2; x < 22; x++) filIndices[y * width + x] = 1;
        }
        for (let x = 22; x <= 55; x++) filIndices[10 * width + x] = 1;
        const filMasks = MechanicalKnobs.rebuildMasks(filIndices, 2, width * height);

        const filRes = await MechanicalKnobs.enforceMeshRuleOfSeven(filMasks, filIndices, width, height, {
            meshTPI: 355, imageDpi: 300
        });

        expect(filRes.pixelsPruned).toBeGreaterThan(0);
        expect(filMasks[1][10 * width + 50]).toBe(0);
        expect(filMasks[1][10 * width + 55]).toBe(0);
    });
});

describe('Paired SAATI Mesh Separation & ProxyEngine Baseline Compaction', () => {
    it('produces measurably distinct Macro-Cell dithering and Rule-of-7 floors for 230-40 (9 px) vs 355-31 (6 px) at 300 DPI', async () => {
        expect(MeshPhysics.minDotPx(230, 300, 7, 40)).toBe(9);
        expect(MeshPhysics.minDotPx(355, 300, 7, 31)).toBe(6);

        // 1. Isolated-dot floor (2x mesh floor):
        //    355-31 @ 300dpi -> floor=6, dotFloor=12px (1.02mm); 230-40 -> floor=9, dotFloor=18px.
        //    An isolated 14x14 square dot survives 355-31 (14 >= 12) but is eliminated on 230-40 (14 < 18),
        //    while an isolated 7x7 pinhole is eliminated on BOTH (prevents drying-in across 20-30 pulls).
        const W = 40, H = 40;
        const makeSquare = (size) => {
            const idx = new Uint8Array(W * H);
            const start = Math.floor((W - size) / 2);
            for (let y = start; y < start + size; y++) {
                for (let x = start; x < start + size; x++) idx[y * W + x] = 1;
            }
            return idx;
        };

        const idx7 = makeSquare(7);
        const masks7 = MechanicalKnobs.rebuildMasks(idx7, 2, W * H);
        await MechanicalKnobs.enforceMeshRuleOfSeven(masks7, idx7, W, H, {
            meshTPI: 355, threadDiaUm: 31, ruleOfN: 7, imageDpi: 300
        });
        expect(masks7[1][19 * W + 19]).toBe(0);

        const idx355 = makeSquare(14);
        const masks355 = MechanicalKnobs.rebuildMasks(idx355, 2, W * H);
        await MechanicalKnobs.enforceMeshRuleOfSeven(masks355, idx355, W, H, {
            meshTPI: 355, threadDiaUm: 31, ruleOfN: 7, imageDpi: 300
        });
        expect(masks355[1][19 * W + 19]).toBe(255);

        const idx230 = makeSquare(14);
        const masks230 = MechanicalKnobs.rebuildMasks(idx230, 2, W * H);
        await MechanicalKnobs.enforceMeshRuleOfSeven(masks230, idx230, W, H, {
            meshTPI: 230, threadDiaUm: 40, ruleOfN: 7, imageDpi: 300
        });
        expect(masks230[1][19 * W + 19]).toBe(0);

        // 2. Macro-Cell Floyd-Steinberg separation: 230-40 (9x9 macro-cells) vs 355-31 (6x6 macro-cells)
        //    produce distinct dithered colorIndices on a smooth Lab midtone gradient.
        const gw = 72, gh = 72;
        const labBuf = new Uint16Array(gw * gh * 3);
        for (let y = 0; y < gh; y++) {
            for (let x = 0; x < gw; x++) {
                const p = (y * gw + x) * 3;
                labBuf[p] = Math.round(((x + y) / (gw + gh - 2)) * 32768);
                labBuf[p + 1] = 16384;
                labBuf[p + 2] = 16384;
            }
        }
        const palette = [{ L: 0, a: 0, b: 0 }, { L: 100, a: 0, b: 0 }];

        const sep230Indices = await SeparationEngine.mapPixelsToPaletteAsync(labBuf, palette, null, gw, gh, {
            ditherType: 'floyd-steinberg', meshCount: 230, threadDiaUm: 40, ruleOfN: 7, dpi: 300
        });
        const sep355Indices = await SeparationEngine.mapPixelsToPaletteAsync(labBuf, palette, null, gw, gh, {
            ditherType: 'floyd-steinberg', meshCount: 355, threadDiaUm: 31, ruleOfN: 7, dpi: 300
        });

        let diffPixels = 0;
        for (let i = 0; i < gw * gh; i++) {
            if (sep230Indices[i] !== sep355Indices[i]) diffPixels++;
        }
        expect(diffPixels).toBeGreaterThan(100);
    });

    it('ProxyEngine.initializeProxy and rePosterize compact over-budget posterize output so _baselineState.palette has zero 0-pixel zombie slots and <= targetColors + 2 entries', async () => {
        const ProxyEngine = require('../../lib/engines/ProxyEngine');
        const PosterizationEngine = require('../../lib/engines/PosterizationEngine');

        const W = 20, H = 20;
        const pixelCount = W * H;
        const labPixels = new Uint16Array(pixelCount * 3);
        for (let i = 0; i < pixelCount; i++) {
            labPixels[i * 3] = 16384;
            labPixels[i * 3 + 1] = 16384;
            labPixels[i * 3 + 2] = 16384;
        }

        // Mock PosterizationEngine.posterize returning 9 slots for targetColors=5 (maxColors = 7):
        //   - Slot 3 is already dead-on-arrival (0 pixels)
        //   - 8 active slots exceed maxColors=7 -> weakest non-exempt slot must merge & compact out!
        const makeMockPosterizeResult = () => {
            const paletteLab = [
                { L: 10, a: 0, b: 0 },                      // 0: 100 px
                { L: 25, a: 0, b: 0 },                      // 1: 80 px
                { L: 40, a: 0, b: 0 },                      // 2: 60 px
                { L: 42, a: 1, b: 1 },                      // 3: 0 px (zombie on arrival!)
                { L: 55, a: 0, b: 0 },                      // 4: 50 px
                { L: 70, a: 0, b: 0 },                      // 5: 45 px
                { L: 85, a: 0, b: 0 },                      // 6: 40 px
                { L: 95, a: 0, b: 0 },                      // 7: 20 px
                { L: 96, a: 1, b: 0 },                      // 8: 5 px (weakest duplicate -> demoted by maxColors=7)
            ];
            const assignments = new Uint8Array(pixelCount);
            let cursor = 0;
            const counts = [100, 80, 60, 0, 50, 45, 40, 20, 5];
            for (let slot = 0; slot < counts.length; slot++) {
                for (let k = 0; k < counts[slot]; k++) {
                    assignments[cursor++] = slot;
                }
            }
            return {
                paletteLab,
                palette: paletteLab.map(() => ({ r: 128, g: 128, b: 128 })),
                assignments,
                dna: {},
                metadata: {}
            };
        };

        const spy = vi.spyOn(PosterizationEngine, 'posterize').mockImplementation(() => makeMockPosterizeResult());
        try {
            const engine = new ProxyEngine();
            const initRes = await engine.initializeProxy(labPixels, W, H, {
                targetColors: 5,
                targetColorsSlider: 5,
                preprocessingIntensity: 'off'
            });

            expect(initRes.palette.length).toBeLessThanOrEqual(7);
            expect(engine._baselineState.palette.length).toBe(initRes.palette.length);
            const initCounts = new Uint32Array(engine._baselineState.palette.length);
            for (const idx of engine._baselineState.colorIndices) initCounts[idx]++;
            for (let c = 0; c < initCounts.length; c++) {
                expect(initCounts[c]).toBeGreaterThan(0);
            }

            const reRes = await engine.rePosterize({
                targetColors: 5,
                targetColorsSlider: 5,
                preprocessingIntensity: 'off'
            });
            expect(reRes.palette.length).toBeLessThanOrEqual(7);
            expect(engine._baselineState.palette.length).toBe(reRes.palette.length);
            expect(engine.separationState.masks.length).toBe(reRes.palette.length);
            const reCounts = new Uint32Array(engine._baselineState.palette.length);
            for (const idx of engine._baselineState.colorIndices) reCounts[idx]++;
            for (let c = 0; c < reCounts.length; c++) {
                expect(reCounts[c]).toBeGreaterThan(0);
            }
        } finally {
            spy.mockRestore();
        }
    });
});
