/**
 * Neutral Sovereignty spread guard & neutralLR2 ranking invariant tests.
 */
import { describe, it, expect } from 'vitest';
import RevealMk20Engine from '../../lib/engines/RevealMk20Engine';
import RevelationError from '../../lib/metrics/RevelationError';
import LabEncoding from '../../lib/color/LabEncoding';

function enc16(L, a, b) {
    const e = LabEncoding.perceptualToEngine16(L, a, b);
    return [e.L16, e.a16, e.b16];
}

function fillRect16(buf, w, x0, y0, x1, y1, L, a, b) {
    const [L16, a16, b16] = enc16(L, a, b);
    for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
            const off = (y * w + x) * 3;
            buf[off] = L16; buf[off + 1] = a16; buf[off + 2] = b16;
        }
    }
}

describe('Neutral Sovereignty & Neutral Tonal R Invariants', () => {
    describe('RevealMk20Engine Neutral Sovereignty spread guard', () => {
        it('bypasses 1-slot Neutral Sovereignty when neutrals have multi-tone spread (σL >= 12)', () => {
            const w = 20, h = 20;
            const buf = new Uint16Array(w * h * 3);
            // 25% dark neutral (L=20), 25% light neutral (L=85) -> σL ≈ 32.5 >= 12
            // 25% orange, 25% blue
            fillRect16(buf, w, 0, 0, 10, 10, 20, 0, 0);
            fillRect16(buf, w, 10, 0, 20, 10, 85, 0, 0);
            fillRect16(buf, w, 0, 10, 10, 20, 60, 50, 60);
            fillRect16(buf, w, 10, 10, 20, 20, 40, -5, -45);

            const res = RevealMk20Engine.posterize(buf, w, h, 6, {
                format: 'lab',
                bitDepth: 16,
                preserveWhite: false,
                preserveBlack: false,
                neutralSovereigntyThreshold: 15,
                snapThreshold: 0,
                enablePaletteReduction: false,
                densityFloor: 0
            });

            const neutrals = res.paletteLab
                .filter(c => Math.hypot(c.a, c.b) < 12)
                .map(c => c.L)
                .sort((a, b) => a - b);

            // Must retain BOTH dark (<=30) and light (>=75) neutral inks rather than 1 flat L≈52 gray
            expect(neutrals.length).toBeGreaterThanOrEqual(2);
            expect(neutrals[0]).toBeLessThan(30);
            expect(neutrals[neutrals.length - 1]).toBeGreaterThan(75);
        });

        it('still activates 1-slot Neutral Sovereignty for a genuinely flat neutral backdrop (σL < 12)', () => {
            const w = 20, h = 20;
            const buf = new Uint16Array(w * h * 3);
            // 50% flat mid-gray (L=50..54 -> σL ≈ 2 < 12) + 50% chromatic
            fillRect16(buf, w, 0, 0, 10, 10, 50, 0, 0);
            fillRect16(buf, w, 10, 0, 20, 10, 54, 0, 0);
            fillRect16(buf, w, 0, 10, 10, 20, 60, 50, 60);
            fillRect16(buf, w, 10, 10, 20, 20, 40, -5, -45);

            const res = RevealMk20Engine.posterize(buf, w, h, 4, {
                format: 'lab',
                bitDepth: 16,
                preserveWhite: false,
                preserveBlack: false,
                neutralSovereigntyThreshold: 15,
                snapThreshold: 0,
                enablePaletteReduction: false,
                densityFloor: 0
            });

            const sovereign = res.paletteLab.filter(c => c._sovereignNeutral);
            expect(sovereign.length).toBe(1);
            expect(sovereign[0].L).toBeCloseTo(52, 0);
        });
    });

    describe('RevelationError.informationRetained16 neutralLR2', () => {
        it('ranks multi-tone neutral preservation strictly higher than flat-gray collapse or tinted neutrals', () => {
            const w = 20, h = 20;
            const n = w * h;
            const buf = new Uint16Array(n * 3);
            fillRect16(buf, w, 0, 0, 10, 10, 20, 0, 0);   // dark gray
            fillRect16(buf, w, 10, 0, 20, 10, 85, 0, 0);  // light gray / sky
            fillRect16(buf, w, 0, 10, 10, 20, 60, 50, 60); // orange
            fillRect16(buf, w, 10, 10, 20, 20, 40, -5, -45); // blue

            // Good separation: 2 distinct grays + orange + blue
            const idxGood = new Uint8Array(n);
            const palGood = [
                { L: 20, a: 0, b: 0 },
                { L: 85, a: 0, b: 0 },
                { L: 60, a: 50, b: 60 },
                { L: 40, a: -5, b: -45 }
            ];
            // Flat-gray collapse: 1 mid-gray (L=52.5) for both dark & light grays
            const idxFlat = new Uint8Array(n);
            const palFlat = [
                { L: 52.5, a: 0, b: 0 },
                { L: 60, a: 50, b: 60 },
                { L: 40, a: -5, b: -45 }
            ];

            for (let y = 0; y < h; y++) {
                for (let x = 0; x < w; x++) {
                    const i = y * w + x;
                    if (y < 10 && x < 10) { idxGood[i] = 0; idxFlat[i] = 0; }
                    else if (y < 10)      { idxGood[i] = 1; idxFlat[i] = 0; }
                    else if (x < 10)      { idxGood[i] = 2; idxFlat[i] = 1; }
                    else                  { idxGood[i] = 3; idxFlat[i] = 2; }
                }
            }

            // Tinted neutrals: same L=20/85 but mapped to saturated chromatic inks
            const palTinted = [
                { L: 20, a: 70, b: 70 },
                { L: 85, a: -70, b: -70 },
                { L: 60, a: 50, b: 60 },
                { L: 40, a: -5, b: -45 }
            ];

            const rGood = RevelationError.informationRetained16(buf, idxGood, 4, w, h, { paletteLab: palGood, edgeSurvival: 1 });
            const rFlat = RevelationError.informationRetained16(buf, idxFlat, 3, w, h, { paletteLab: palFlat, edgeSurvival: 1 });
            const rTinted = RevelationError.informationRetained16(buf, idxGood, 4, w, h, { paletteLab: palTinted, edgeSurvival: 1 });

            expect(rGood.neutralLR2).toBeGreaterThan(95);
            expect(rFlat.neutralLR2).toBeLessThan(5);
            expect(rTinted.neutralLR2).toBeLessThan(5);
            expect(rGood.infoRetained).toBeGreaterThan(rFlat.infoRetained + 15);
            expect(rGood.infoRetained).toBeGreaterThan(rTinted.infoRetained + 15);
        });

        it('applies neutralLR2 on all-neutral (sourceSectors === 0) images and returns finite neutralLR2 on 0-pixel input', () => {
            const w = 10, h = 10;
            const buf = new Uint16Array(w * h * 3);
            fillRect16(buf, w, 0, 0, 10, 5, 10, 0, 0);
            fillRect16(buf, w, 0, 5, 10, 10, 90, 0, 0);
            const idx = new Uint8Array(w * h);
            for (let i = 50; i < 100; i++) idx[i] = 1;

            const rTrue = RevelationError.informationRetained16(buf, idx, 2, w, h, {
                paletteLab: [{ L: 10, a: 0, b: 0 }, { L: 90, a: 0, b: 0 }],
                edgeSurvival: 1
            });
            const rNeon = RevelationError.informationRetained16(buf, idx, 2, w, h, {
                paletteLab: [{ L: 10, a: 80, b: 80 }, { L: 90, a: -80, b: -80 }],
                edgeSurvival: 1
            });
            expect(rTrue.sourceSectors).toBe(0);
            expect(rTrue.infoRetained).toBe(100);
            expect(rNeon.neutralLR2).toBe(0);
            expect(rNeon.infoRetained).toBeLessThan(80);

            const rEmpty = RevelationError.informationRetained16(new Uint16Array(0), new Uint8Array(0), 0, 0, 0, { paletteLab: [] });
            expect(Number.isFinite(rEmpty.neutralLR2)).toBe(true);
            expect(rEmpty.neutralLR2).toBe(0);
        });
    });
});
