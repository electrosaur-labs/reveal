/**
 * TrapEngine - Color Trapping for Screen Print Separations
 *
 * Expands lighter colors under darker colors to prevent white gaps
 * from press misregistration. Works directly on single-channel binary
 * masks (255/0) — no RGBA conversion needed.
 *
 * Algorithm (identical to trapper-photoshop, adapted for Lab masks):
 *   1. Sort palette indices by Lab L descending (lightest first)
 *   2. Skip white (L >= 98) — paper/substrate doesn't trap
 *   3. Darkest color gets 0 trap (defines sharp edges)
 *   4. Linear interpolation: trapPx = round(maxTrap * (1 - pos / (total - 1)))
 *   5. For each color: build darker mask, dilate into it
 *   6. Dilation: iterative 4-connected, double-buffered, early termination
 *
 * DESIGN: Pure JS, static methods, no I/O, no Photoshop dependencies.
 * Applied AFTER all other knobs (minVolume, speckleRescue, shadowClamp),
 * BEFORE layer creation. Production-only — NOT in 512px proxy preview
 * (trap pixel sizes are resolution-dependent).
 *
 * @module TrapEngine
 */

class TrapEngine {

    /**
     * Prepare sorted trappable palette indices (lightest non-white first, empty masks excluded).
     * @private
     */
    static _prepareTrappable(masks, labPalette, maxTrapPixels) {
        if (!Number.isFinite(maxTrapPixels) || maxTrapPixels <= 0) return null;
        if (!masks || !labPalette || masks.length === 0 || labPalette.length === 0) return null;
        if (masks.length < labPalette.length) return null;

        const paletteSize = labPalette.length;
        const sortedIndices = [];
        for (let i = 0; i < paletteSize; i++) {
            sortedIndices.push(i);
        }
        sortedIndices.sort((a, b) => labPalette[b].L - labPalette[a].L);

        const trappable = [];
        for (const idx of sortedIndices) {
            if (labPalette[idx].L >= 98) continue; // Skip white/substrate
            const mask = masks[idx];
            if (!mask) continue;
            let hasPixels = false;
            for (let i = 0, len = mask.length; i < len; i++) {
                if (mask[i] === 255) { hasPixels = true; break; }
            }
            if (hasPixels) trappable.push(idx);
        }

        return trappable.length > 1 ? trappable : null;
    }

    /**
     * Main entry point. Modifies masks in place.
     *
     * Iterates darkest → lightest while accumulating a single union `darkerMask`
     * buffer (O(K·N) time, 2 buffers total). Since every dilated pixel is only
     * added inside `darkerMask`, unioning the dilated mask into `darkerMask` is
     * mathematically identical to unioning the original masks.
     *
     * @param {Array<Uint8Array>} masks - Per-color binary masks (255=ink, 0=no ink)
     * @param {Array<{L, a, b}>} labPalette - Lab colors for lightness sorting
     * @param {number} width - Image width in pixels
     * @param {number} height - Image height in pixels
     * @param {number} maxTrapPixels - Maximum trap expansion (0=off, 1-10 typical)
     * @returns {{trappedCount: number, trapSizes: Array<{index: number, trapPx: number, expandedPixels: number}>}}
     */
    static applyTrapping(masks, labPalette, width, height, maxTrapPixels) {
        const trappable = TrapEngine._prepareTrappable(masks, labPalette, maxTrapPixels);
        if (!trappable) {
            return { trappedCount: 0, trapSizes: [] };
        }

        const pixelCount = width * height;
        const total = trappable.length;
        const trapSizes = new Array(total);
        const darkerMask = new Uint8Array(pixelCount);
        const snapshot = new Uint8Array(pixelCount);
        let trappedCount = 0;

        for (let pos = total - 1; pos >= 0; pos--) {
            const idx = trappable[pos];
            const trapPx = Math.round(maxTrapPixels * (1 - pos / (total - 1)));
            let expanded = 0;

            if (trapPx > 0) {
                expanded = TrapEngine._dilateMaskInto(
                    masks[idx], darkerMask, trapPx, width, height, snapshot
                );
                if (expanded > 0) trappedCount++;
            }

            trapSizes[pos] = { index: idx, trapPx, expandedPixels: expanded };

            // Accumulate into darkerMask for all lighter colors above this one
            if (pos > 0) {
                const mask = masks[idx];
                for (let i = 0; i < pixelCount; i++) {
                    if (mask[i] === 255) darkerMask[i] = 255;
                }
            }
        }

        return { trappedCount, trapSizes };
    }

    /**
     * Async variant of applyTrapping that yields between colors so 20MP+
     * production runs inside Photoshop's executeAsModal never trip host timeouts.
     * Produces bit-for-bit identical masks to applyTrapping.
     */
    static async applyTrappingAsync(masks, labPalette, width, height, maxTrapPixels) {
        const trappable = TrapEngine._prepareTrappable(masks, labPalette, maxTrapPixels);
        if (!trappable) {
            return { trappedCount: 0, trapSizes: [] };
        }

        const pixelCount = width * height;
        const total = trappable.length;
        const trapSizes = new Array(total);
        const darkerMask = new Uint8Array(pixelCount);
        const snapshot = new Uint8Array(pixelCount);
        const yieldToHost = () => new Promise(resolve => setTimeout(resolve, 0));
        let trappedCount = 0;

        for (let pos = total - 1; pos >= 0; pos--) {
            const idx = trappable[pos];
            const trapPx = Math.round(maxTrapPixels * (1 - pos / (total - 1)));
            let expanded = 0;

            if (trapPx > 0) {
                expanded = TrapEngine._dilateMaskInto(
                    masks[idx], darkerMask, trapPx, width, height, snapshot
                );
                if (expanded > 0) trappedCount++;
            }

            trapSizes[pos] = { index: idx, trapPx, expandedPixels: expanded };

            if (pos > 0) {
                const mask = masks[idx];
                for (let i = 0; i < pixelCount; i++) {
                    if (mask[i] === 255) darkerMask[i] = 255;
                }
            }

            await yieldToHost();
        }

        return { trappedCount, trapSizes };
    }

    /**
     * Build a union mask of all colors darker than the current position.
     *
     * @param {Array<Uint8Array>} masks - All per-color masks
     * @param {Array<number>} trappable - Sorted indices (lightest first)
     * @param {number} currentPos - Position in trappable array
     * @param {number} width
     * @param {number} height
     * @returns {Uint8Array} Binary mask (255 where any darker color exists)
     * @private
     */
    static _buildDarkerMask(masks, trappable, currentPos, width, height) {
        const pixelCount = width * height;
        const darkerMask = new Uint8Array(pixelCount);

        // OR together all masks for colors darker than current
        for (let pos = currentPos + 1; pos < trappable.length; pos++) {
            const mask = masks[trappable[pos]];
            for (let i = 0; i < pixelCount; i++) {
                if (mask[i] === 255) darkerMask[i] = 255;
            }
        }

        return darkerMask;
    }

    /**
     * Iterative 4-connected dilation constrained to darker mask area.
     * Double-buffered: snapshot per iteration to avoid order-dependent artifacts.
     * Early termination if no expansion occurred in an iteration.
     *
     * @param {Uint8Array} mask - Source color mask (mutated in place)
     * @param {Uint8Array} darkerMask - Constraint: only expand where darker ink exists
     * @param {number} iterations - Number of 1-pixel dilation steps
     * @param {number} width
     * @param {number} height
     * @returns {number} Total pixels added
     * @private
     */
    static _dilateMaskInto(mask, darkerMask, iterations, width, height, sharedSnapshot = null) {
        const pixelCount = width * height;
        let totalAdded = 0;

        // Snapshot buffer for double-buffering (reuse caller buffer when provided)
        const snapshot = sharedSnapshot || new Uint8Array(pixelCount);

        for (let iter = 0; iter < iterations; iter++) {
            // Take snapshot of current mask state
            snapshot.set(mask);

            let addedThisIteration = 0;

            for (let y = 0; y < height; y++) {
                for (let x = 0; x < width; x++) {
                    const i = y * width + x;

                    // Only expand INTO empty pixels that are in darker territory
                    if (mask[i] !== 0) continue;
                    if (darkerMask[i] === 0) continue;

                    // Check 4-connected neighbors in the snapshot
                    let hasNeighbor = false;

                    // Top
                    if (y > 0 && snapshot[i - width] === 255) hasNeighbor = true;
                    // Bottom
                    if (!hasNeighbor && y < height - 1 && snapshot[i + width] === 255) hasNeighbor = true;
                    // Left
                    if (!hasNeighbor && x > 0 && snapshot[i - 1] === 255) hasNeighbor = true;
                    // Right
                    if (!hasNeighbor && x < width - 1 && snapshot[i + 1] === 255) hasNeighbor = true;

                    if (hasNeighbor) {
                        mask[i] = 255;
                        addedThisIteration++;
                    }
                }
            }

            totalAdded += addedThisIteration;

            // Early termination: no expansion means we've filled all reachable territory
            if (addedThisIteration === 0) break;
        }

        return totalAdded;
    }

    /**
     * Compute trap expansion zones without mutating the source masks.
     * Returns the pixels added by trapping for each color (XOR of original vs trapped).
     *
     * @param {Array<Uint8Array>} masks - Per-color binary masks (not mutated)
     * @param {Array<{L, a, b}>} labPalette
     * @param {number} width
     * @param {number} height
     * @param {number} maxTrapPixels
     * @returns {{zones: Array<Uint8Array>, trapSizes: Array} | null} null if no trapping occurs
     */
    static computeTrapZones(masks, labPalette, width, height, maxTrapPixels) {
        if (!Number.isFinite(maxTrapPixels) || maxTrapPixels <= 0 || !masks || !labPalette || masks.length === 0 || masks.length < labPalette.length) return null;

        const cloned = masks.map(m => new Uint8Array(m));
        const result = TrapEngine.applyTrapping(cloned, labPalette, width, height, maxTrapPixels);

        if (result.trappedCount === 0) return null;

        const zones = masks.map((original, i) => {
            const zone = new Uint8Array(original.length);
            const trapped = cloned[i];
            for (let p = 0; p < zone.length; p++) {
                if (original[p] === 0 && trapped[p] === 255) zone[p] = 255;
            }
            return zone;
        });

        return { zones, trapSizes: result.trapSizes };
    }
}

module.exports = TrapEngine;
