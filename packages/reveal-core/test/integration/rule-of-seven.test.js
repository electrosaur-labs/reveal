/**
 * Rule of 7 — end-to-end guarantee test.
 *
 * "No isolated element in the separation can be smaller than 7 mesh
 * openings" is a hard physical requirement, not an implementation detail.
 * This test verifies it holds on real fixture images, across every
 * dither type, after MechanicalKnobs.enforceMeshRuleOfSeven runs — using
 * a verifier that is DELIBERATELY independent of the fix's own
 * distance-transform implementation (prefix-sum window scan + flood fill,
 * not the Felzenszwalb erosion test SeparationEngine uses internally).
 */

import { describe, test, expect, beforeAll } from 'vitest';
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const PosterizationEngine = require('../../lib/engines/PosterizationEngine');
const SeparationEngine = require('../../lib/engines/SeparationEngine');
const MechanicalKnobs = require('../../lib/engines/MechanicalKnobs');
const MeshPhysics = require('../../lib/utils/MeshPhysics');

function loadFixture(filename) {
    const gz = fs.readFileSync(path.join(__dirname, '../fixtures', filename));
    const raw = zlib.gunzipSync(gz);
    const width = raw.readUInt32LE(4);
    const height = raw.readUInt32LE(8);
    const pixels = new Uint16Array(raw.buffer, raw.byteOffset + 14, width * height * 3);
    return { pixels, width, height };
}

/**
 * Independent Rule-of-7 verifier: returns the sizes of connected
 * components that are neither a big-enough DOT nor a thin-but-elongated
 * LINE. An empty return means every isolated element in the mask is
 * Rule-of-7 compliant.
 *
 * Mirrors the contract SeparationEngine._despeckleMaskBySpan implements
 * (inscribed disk of the full diameter ANYWHERE = dot; thin but with
 * bounding-box diagonal >= 2x the dot diameter = line), but via a
 * brute-force per-pixel radius scan rather than the Felzenszwalb two-pass
 * distance transform used internally — a different algorithm, so this
 * test can't share a bug with the implementation it's checking.
 */
function hasInscribedDisk(mask, width, height, cx, cy, radius) {
    const r2 = radius * radius;
    const rCeil = Math.ceil(radius);
    for (let dy = -rCeil; dy <= rCeil; dy++) {
        for (let dx = -rCeil; dx <= rCeil; dx++) {
            if (dx * dx + dy * dy > r2) continue;
            const x = cx + dx, y = cy + dy;
            if (x < 0 || x >= width || y < 0 || y >= height) return false;
            if (mask[y * width + x] === 0) return false;
        }
    }
    return true;
}

function findRuleOfSevenViolations(mask, width, height, requiredSpan) {
    const pixelCount = width * height;
    const componentId = new Int32Array(pixelCount).fill(-1);
    let numComponents = 0;
    const stack = new Int32Array(pixelCount);

    for (let i = 0; i < pixelCount; i++) {
        if (mask[i] === 0 || componentId[i] !== -1) continue;
        const id = numComponents++;
        let sp = 0;
        stack[sp++] = i;
        componentId[i] = id;
        while (sp > 0) {
            const idx = stack[--sp];
            const x = idx % width, y = (idx / width) | 0;
            // 4-connectivity (edge-sharing only, matching physical stencil openings)
            if (x > 0 && mask[idx - 1] !== 0 && componentId[idx - 1] === -1) {
                componentId[idx - 1] = id; stack[sp++] = idx - 1;
            }
            if (x < width - 1 && mask[idx + 1] !== 0 && componentId[idx + 1] === -1) {
                componentId[idx + 1] = id; stack[sp++] = idx + 1;
            }
            if (y > 0 && mask[idx - width] !== 0 && componentId[idx - width] === -1) {
                componentId[idx - width] = id; stack[sp++] = idx - width;
            }
            if (y < height - 1 && mask[idx + width] !== 0 && componentId[idx + width] === -1) {
                componentId[idx + width] = id; stack[sp++] = idx + width;
            }
        }
    }

    if (numComponents === 0) return [];

    const dotRadius = requiredSpan / 2;
    const lineRadius = Math.max(0.5, requiredSpan / 4);
    const minLineLength = requiredSpan * 2;

    const hasDotSpan = new Uint8Array(numComponents);
    const hasLineWidth = new Uint8Array(numComponents);
    const sizes = new Int32Array(numComponents);
    const minX = new Int32Array(numComponents).fill(Infinity);
    const maxX = new Int32Array(numComponents).fill(-Infinity);
    const minY = new Int32Array(numComponents).fill(Infinity);
    const maxY = new Int32Array(numComponents).fill(-Infinity);

    for (let i = 0; i < pixelCount; i++) {
        const id = componentId[i];
        if (id < 0) continue;
        sizes[id]++;
        const x = i % width, y = (i / width) | 0;
        if (x < minX[id]) minX[id] = x;
        if (x > maxX[id]) maxX[id] = x;
        if (y < minY[id]) minY[id] = y;
        if (y > maxY[id]) maxY[id] = y;
        if (!hasDotSpan[id] && hasInscribedDisk(mask, width, height, x, y, dotRadius)) hasDotSpan[id] = 1;
        if (!hasLineWidth[id] && hasInscribedDisk(mask, width, height, x, y, lineRadius)) hasLineWidth[id] = 1;
    }

    const violations = [];
    for (let id = 0; id < numComponents; id++) {
        let survives = !!hasDotSpan[id];
        if (!survives && hasLineWidth[id]) {
            const bboxW = maxX[id] - minX[id];
            const bboxH = maxY[id] - minY[id];
            const diagonal = Math.sqrt(bboxW * bboxW + bboxH * bboxH);
            survives = diagonal >= minLineLength;
        }
        if (!survives) violations.push(sizes[id]);
    }
    return violations;
}

/**
 * Posterize + separate a fixture with the given dither type, returning
 * per-color masks BEFORE any mechanical knobs are applied.
 */
async function separateFixture(fixture, ditherType) {
    const { pixels, width, height } = fixture;
    const pixelCount = width * height;

    const posterizeResult = PosterizationEngine.posterize(
        pixels, width, height, 8, {
            engineType: 'distilled',
            format: 'lab',
            bitDepth: 16,
            enablePaletteReduction: false,
            snapThreshold: 0,
            densityFloor: 0,
        }
    );
    const labPalette = posterizeResult.paletteLab;

    const colorIndices = await SeparationEngine.mapPixelsToPaletteAsync(
        pixels, labPalette, null, width, height, { ditherType }
    );

    const masks = MechanicalKnobs.rebuildMasks(colorIndices, labPalette.length, pixelCount);
    return { masks, colorIndices, width, height, pixelCount };
}

describe('Rule of 7 — jethro 800×547', () => {
    let fixture;
    const MESH_TPI = 230, DPI = 300;
    const REQUIRED_SPAN = MeshPhysics.minDotPx(MESH_TPI, DPI) * 2; // 20 (2x isolated-dot floor)

    beforeAll(() => {
        fixture = loadFixture('jethro-800-lab16.labbin.gz');
    });

    const DITHER_TYPES = ['none', 'floyd-steinberg', 'atkinson', 'stucki', 'bayer'];

    for (const ditherType of DITHER_TYPES) {
        test(`${ditherType}: zero violations after enforceMeshRuleOfSeven`, async () => {
            const { masks, colorIndices, width, height } = await separateFixture(fixture, ditherType);

            await MechanicalKnobs.enforceMeshRuleOfSeven(masks, colorIndices, width, height, {
                meshTPI: MESH_TPI, imageDpi: DPI
            });

            const allViolations = [];
            for (const mask of masks) {
                allViolations.push(...findRuleOfSevenViolations(mask, width, height, REQUIRED_SPAN));
            }

            expect(allViolations).toEqual([]);
        }, 30000);
    }

    test('sanity: the verifier actually finds violations on RAW (unenforced) separation for at least one dither type', async () => {
        // This proves the test is discriminating, not vacuously true —
        // raw separations (before enforceMeshRuleOfSeven) are expected to
        // contain sub-mesh isolated elements.
        const { masks, width, height } = await separateFixture(fixture, 'floyd-steinberg');

        let totalViolations = 0;
        for (const mask of masks) {
            totalViolations += findRuleOfSevenViolations(mask, width, height, REQUIRED_SPAN).length;
        }

        expect(totalViolations).toBeGreaterThan(0);
    }, 30000);

    test('default options (no meshTPI/imageDpi passed) still enforce the MeshPhysics default floor', async () => {
        const { masks, colorIndices, width, height } = await separateFixture(fixture, 'atkinson');

        await MechanicalKnobs.enforceMeshRuleOfSeven(masks, colorIndices, width, height);

        // Verify against the ACTUAL default (not the explicit MESH_TPI/DPI
        // constants above, which are a deliberately different explicit value
        // used by the other tests in this block) so this test tracks
        // whatever MeshPhysics.DEFAULT_MESH_TPI/DEFAULT_DPI actually are.
        const defaultRequiredSpan = MeshPhysics.minDotPx() * 2;
        const allViolations = [];
        for (const mask of masks) {
            allViolations.push(...findRuleOfSevenViolations(mask, width, height, defaultRequiredSpan));
        }
        expect(allViolations).toEqual([]);
    }, 30000);
});

describe('Rule of 7 — horse 350×512', () => {
    let fixture;
    const MESH_TPI = 305, DPI = 300; // a finer mesh -> smaller (but still enforced) floor
    const REQUIRED_SPAN = MeshPhysics.minDotPx(MESH_TPI, DPI) * 2;

    beforeAll(() => {
        fixture = loadFixture('horse-350x512-lab16.labbin.gz');
    });

    for (const ditherType of ['none', 'bayer', 'stucki']) {
        test(`${ditherType} @ 305 TPI: zero violations after enforceMeshRuleOfSeven`, async () => {
            const { masks, colorIndices, width, height } = await separateFixture(fixture, ditherType);

            await MechanicalKnobs.enforceMeshRuleOfSeven(masks, colorIndices, width, height, {
                meshTPI: MESH_TPI, imageDpi: DPI
            });

            const allViolations = [];
            for (const mask of masks) {
                allViolations.push(...findRuleOfSevenViolations(mask, width, height, REQUIRED_SPAN));
            }
            expect(allViolations).toEqual([]);
        }, 30000);
    }
});
