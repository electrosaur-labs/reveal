/**
 * Pass D Audit Invariant Tests
 *
 * Verifies ScoringManager cancel/reset races, SuggestionManager deduplication,
 * PhotoshopBridge XMP serialization of merges/added, SessionState debounce/gen
 * guards, and ProxyEngine clean-baseline preservation on addColorAndReseparate.
 */
import { describe, it, expect, vi } from 'vitest';
const ScoringManager = require('../src/state/ScoringManager');
const SuggestionManager = require('../src/state/SuggestionManager');
const PhotoshopBridge = require('../src/bridge/PhotoshopBridge');
const SessionState = require('../src/state/SessionState');

describe('Pass D Invariants', () => {
    describe('ScoringManager cancel & reset races', () => {
        it('increments scoringGeneration on reset() instead of resetting to 0', () => {
            const sm = new ScoringManager();
            const g0 = sm.scoringGeneration;
            sm.cancelScoring();
            const g1 = sm.scoringGeneration;
            expect(g1).toBeGreaterThan(g0);
            sm.reset();
            expect(sm.scoringGeneration).toBeGreaterThan(g1);
        });

        it('does not emit scoringComplete when cancelled mid-loop', async () => {
            const sm = new ScoringManager();
            const onComplete = vi.fn();
            sm.on('scoringComplete', onComplete);

            const fakeProxy = {
                getPaletteWithQuality: vi.fn(async () => {
                    // Cancel before the await resolves
                    sm.cancelScoring();
                    return { meanDeltaE: 5, activeColorCount: 6, edgeSurvival: 0.9, infoRetained: 80 };
                })
            };
            const dna = {
                version: '2.0', maxC: 40,
                global: { l: 50, c: 20, k: 50, l_std_dev: 15, hue_entropy: 0.5, temperature_bias: 0, primary_sector_weight: 0.4 },
                sectors: {}
            };
            sm.initialize(fakeProxy, dna);

            const scores = [{ id: 'everyday_photo', score: 80 }];
            await sm.scoreArchetypes(scores, 'everyday_photo', sm.scoringGeneration, null, {});

            expect(onComplete).not.toHaveBeenCalled();
        });
    });

    describe('SuggestionManager.addCheckedSuggestion deduplication', () => {
        it('does not add duplicate checked suggestions within ΔE < 4', () => {
            const mgr = new SuggestionManager();
            mgr.addCheckedSuggestion({ L: 60, a: 40, b: 30 });
            mgr.addCheckedSuggestion({ L: 60.5, a: 40.5, b: 30 }); // ΔE ≈ 0.7 < 4
            mgr.addCheckedSuggestion({ L: 20, a: -30, b: -40 });   // distinct
            expect(mgr.checkedSuggestions.length).toBe(2);
        });
    });

    describe('PhotoshopBridge._buildRevealXML surgery serialization', () => {
        it('serializes surgery.merges and surgery.added into reveal: XMP', () => {
            const xml = PhotoshopBridge._buildRevealXML({
                version: '1.0',
                archetype: { id: 'distilled', name: 'Distilled', score: 85, rankings: [] },
                palette: [{ hex: '#FF0000', L: 53, a: 80, b: 67, coverage: '50%' }],
                surgery: {
                    overrides: { 0: { L: 55, a: 75, b: 60 } },
                    merges: { 0: [2, 3] },
                    deletions: [4],
                    added: { '8': { L: 70, a: -20, b: 40 } }
                }
            });
            expect(xml).toContain('<reveal:override_0>L=55 a=75 b=60</reveal:override_0>');
            expect(xml).toContain('<reveal:merge_0>2,3</reveal:merge_0>');
            expect(xml).toContain('<reveal:deletions>4</reveal:deletions>');
            expect(xml).toContain('<reveal:added_8>L=70 a=-20 b=40</reveal:added_8>');
        });
    });

    describe('SessionState lifecycle guards', () => {
        it('increments _sessionGen on reset()', () => {
            const ss = new SessionState();
            const g0 = ss._sessionGen;
            ss.reset();
            expect(ss._sessionGen).toBe(g0 + 1);
        });

        it('clears pending _debounceTimer at the start of swapArchetype', async () => {
            const ss = new SessionState();
            const spy = vi.fn();
            ss._debounceTimer = setTimeout(spy, 10);
            // Calling swapArchetype when uninitialized throws before clearing, so stub minimal state
            ss.imageDNA = { version: '2.0', global: { l: 50, c: 20, k: 50, l_std_dev: 15, hue_entropy: 0.5, temperature_bias: 0, primary_sector_weight: 0.4 }, sectors: {} };
            ss.proxyEngine = {
                rePosterize: vi.fn(async () => ({ palette: [{ L: 50, a: 0, b: 0 }], elapsedMs: 1 })),
                updateProxy: vi.fn(async () => ({ previewBuffer: new Uint8ClampedArray(4), elapsedMs: 1 })),
                getBaselineSnapshot: vi.fn(() => null),
                _baselineState: { palette: [{ L: 50, a: 0, b: 0 }] },
                proxyBuffer: new Uint16Array([16384, 16384, 16384]),
                separationState: { palette: [{ L: 50, a: 0, b: 0 }], colorIndices: new Uint8Array(1), width: 1, height: 1 }
            };
            await ss.swapArchetype('everyday_photo');
            expect(ss._debounceTimer).toBeNull();
            await new Promise(r => setTimeout(r, 25));
            expect(spy).not.toHaveBeenCalled();
        });
    });

    describe('ProxyEngine clean baseline on addColorAndReseparate', () => {
        it('does not bake live separationState overrides into _baselineState when adding a color', async () => {
            const Reveal = require('@electrosaur-labs/core');
            const proxy = new Reveal.ProxyEngine();
            const w = 4, h = 4;
            const buf = new Uint16Array(w * h * 3);
            for (let i = 0; i < w * h; i++) {
                buf[i * 3] = 16384; buf[i * 3 + 1] = 16384; buf[i * 3 + 2] = 16384;
            }
            proxy.proxyBuffer = buf;
            proxy._rawProxyBuffer = buf;
            proxy.separationState = {
                palette: [{ L: 50, a: 0, b: 0 }],
                rgbPalette: [{ r: 128, g: 128, b: 128 }],
                colorIndices: new Uint8Array(w * h),
                masks: [new Uint8Array(w * h).fill(255)],
                width: w, height: h, distanceMetric: 'cie76', metadata: {}
            };
            proxy._snapshotBaseline();

            // Simulate a live override in separationState (different from baseline L=50)
            proxy.separationState.palette[0] = { L: 90, a: 50, b: 50 };

            await proxy.addColorAndReseparate({ L: 20, a: -10, b: -10 });

            // Baseline slot 0 must still be the clean original L=50, NOT the live override L=90
            expect(proxy._baselineState.palette[0].L).toBe(50);
            expect(proxy._baselineState.palette.length).toBe(2);
            expect(proxy._baselineState.palette[1]._userAdded).toBe(true);
        });
    });
});
