/**
 * PhotoshopBridge - Image ingest from active Photoshop document
 *
 * Reads Lab pixels via imaging.getPixels() with componentSize: 16.
 * Returns native 16-bit Lab encoding (L: 0-32768, a/b: 0-32768, 16384=neutral).
 *
 * History: Previously forced componentSize:8 due to suspected UXP bug where
 * 16-bit reads returned neutral a/b channels. Diagnostic testing (2026-02-16)
 * confirmed componentSize:16 returns correct chroma — switched to native 16-bit.
 *
 * Requirements:
 *   - Document must be in Lab color mode
 *   - Returns 3-channel Lab data (no alpha)
 *   - Always outputs 16-bit encoding (Photoshop standard: 0-32768)
 */

const { app, core, action } = require("photoshop");
const { imaging } = require("photoshop");
const Reveal = require('@electrosaur-labs/core');
const logger = Reveal.logger;

class PhotoshopBridge {

    /**
     * Get active document metadata (name, layer, mode).
     * Returns null if no document is open.
     */
    static getDocumentInfo() {
        const doc = app.activeDocument;
        if (!doc) return null;

        let layerName = '';
        try {
            if (doc.activeLayers && doc.activeLayers.length > 0) {
                layerName = doc.activeLayers[0].name;
            }
        } catch (_) { /* layer access can fail on locked backgrounds */ }

        let hasSelection = false;
        try {
            const b = doc.selection && doc.selection.bounds;
            if (b != null) {
                const left = typeof b.left === 'number' ? b.left : Number(b.left && b.left._value);
                const top = typeof b.top === 'number' ? b.top : Number(b.top && b.top._value);
                const right = typeof b.right === 'number' ? b.right : Number(b.right && b.right._value);
                const bottom = typeof b.bottom === 'number' ? b.bottom : Number(b.bottom && b.bottom._value);
                hasSelection =
                    (Number.isFinite(left) && Number.isFinite(right) && right > left && bottom > top) ||
                    (!Number.isFinite(left) && typeof b === 'object');
            }
        } catch (_) { /* no active selection */ }

        return {
            name: doc.name || 'Untitled',
            layerName: layerName,
            mode: String(doc.mode),
            width: doc.width,
            height: doc.height,
            resolution: doc.resolution,  // PPI (pixels per inch) — always set for an open document
            layerCount: doc.layers ? doc.layers.length : 1,
            hasSelection
        };
    }

    /**
     * Query ActionManager directly for whether the active document has an active selection.
     * Fallback for Photoshop UXP builds where `doc.selection.bounds` is lazy or unpopulated.
     */
    static async hasActiveSelectionAsync() {
        if (!action || typeof action.batchPlay !== 'function') return false;
        try {
            const res = await action.batchPlay([{
                _obj: 'get',
                _target: [
                    { _ref: 'property', _property: 'selection' },
                    { _ref: 'document', _enum: 'ordinal', _value: 'targetEnum' }
                ]
            }], {});
            const sel = res && res[0] && res[0].selection;
            return Boolean(sel && typeof sel === 'object');
        } catch (_) {
            return false;
        }
    }

    /**
     * Read the active document's pixels as 16-bit Lab.
     *
     * Uses native componentSize: 16 — returns Photoshop standard encoding
     * (L: 0-32768, a/b: 0-32768, 16384=neutral) directly as Uint16Array.
     *
     * @param {number} [maxSize] - Maximum dimension (long edge). Photoshop handles resize.
     * @returns {Promise<{labPixels: Uint16Array, width: number, height: number, originalWidth: number, originalHeight: number}>}
     */
    static async getDocumentLab(maxSize) {
        const doc = app.activeDocument;
        if (!doc) {
            throw new Error('No active document');
        }

        const docWidth = doc.width;
        const docHeight = doc.height;

        // Build getPixels args — native 16-bit Lab read across full document bounds
        const getPixelsArgs = {
            documentID: doc.id,
            componentSize: 16,
            targetComponentCount: 3,
            colorSpace: "Lab",
            sourceBounds: { left: 0, top: 0, right: docWidth, bottom: docHeight }
        };

        // Use targetSize for proxy-size reads (let Photoshop handle downsampling)
        if (maxSize) {
            const scale = Math.min(1.0, maxSize / docWidth, maxSize / docHeight);
            getPixelsArgs.targetSize = {
                width: Math.round(docWidth * scale),
                height: Math.round(docHeight * scale)
            };
        }

        // Read and extract pixels in a single modal scope, disposing native imageData to prevent C++ heap leaks
        const { rawPixels, actualWidth, actualHeight } = await core.executeAsModal(async () => {
            const pixelData = await imaging.getPixels(getPixelsArgs);
            if (pixelData.imageData) {
                try {
                    const w = pixelData.imageData.width;
                    const h = pixelData.imageData.height;
                    const data = await pixelData.imageData.getData({ chunky: true });
                    return { rawPixels: data, actualWidth: w, actualHeight: h };
                } finally {
                    if (typeof pixelData.imageData.dispose === 'function') {
                        pixelData.imageData.dispose();
                    }
                }
            } else if (pixelData.pixels) {
                return {
                    rawPixels: pixelData.pixels,
                    actualWidth: maxSize ? getPixelsArgs.targetSize.width : docWidth,
                    actualHeight: maxSize ? getPixelsArgs.targetSize.height : docHeight
                };
            }
            throw new Error('Unexpected pixel data format from imaging.getPixels');
        }, { commandName: "Navigator: Read Document Pixels" });

        // Validate channel count (3 channels: L, a, b)
        const expectedPixels = actualWidth * actualHeight * 3;
        if (rawPixels.length !== expectedPixels) {
            throw new Error(
                `Unexpected pixel count: got ${rawPixels.length}, expected ${expectedPixels} ` +
                `(${actualWidth}x${actualHeight}x3)`
            );
        }

        // rawPixels is already native 16-bit Lab (Uint16Array, 0-32768 encoding)
        return {
            labPixels: rawPixels,
            width: actualWidth,
            height: actualHeight,
            originalWidth: docWidth,
            originalHeight: docHeight
        };
    }

    /**
     * Read a native-resolution tile from the active document.
     * Used by Loupe for 1:1 pixel inspection of a small region.
     *
     * @param {{left: number, top: number, right: number, bottom: number}} rect - Document pixel bounds
     * @returns {Promise<{labPixels: Uint16Array, width: number, height: number}>}
     */
    static async getTileLab(rect, targetSize) {
        const doc = app.activeDocument;
        if (!doc) {
            throw new Error('No active document');
        }

        // Clamp to document bounds
        const left = Math.max(0, rect.left);
        const top = Math.max(0, rect.top);
        const right = Math.min(doc.width, rect.right);
        const bottom = Math.min(doc.height, rect.bottom);

        if (right <= left || bottom <= top) {
            throw new Error('Tile rect is outside document bounds');
        }

        const getPixelsArgs = {
            documentID: doc.id,
            componentSize: 16,
            targetComponentCount: 3,
            colorSpace: "Lab",
            sourceBounds: { left, top, right, bottom }
        };

        // Optional PS-side downsampling (used by loupe zoom > 1:1)
        if (targetSize) {
            getPixelsArgs.targetSize = targetSize;
        }

        const { rawPixels, actualWidth, actualHeight } = await core.executeAsModal(async () => {
            const pixelData = await imaging.getPixels(getPixelsArgs);
            if (pixelData.imageData) {
                try {
                    const w = pixelData.imageData.width;
                    const h = pixelData.imageData.height;
                    const data = await pixelData.imageData.getData({ chunky: true });
                    return { rawPixels: data, actualWidth: w, actualHeight: h };
                } finally {
                    if (typeof pixelData.imageData.dispose === 'function') {
                        pixelData.imageData.dispose();
                    }
                }
            } else if (pixelData.pixels) {
                return {
                    rawPixels: pixelData.pixels,
                    actualWidth: targetSize ? targetSize.width : (right - left),
                    actualHeight: targetSize ? targetSize.height : (bottom - top)
                };
            }
            throw new Error('Unexpected pixel data format from imaging.getPixels');
        }, { commandName: "Navigator: Read Tile Pixels" });

        // rawPixels is already native 16-bit Lab (Uint16Array, 0-32768 encoding)
        return {
            labPixels: rawPixels,
            width: actualWidth,
            height: actualHeight
        };
    }

    /**
     * Write human-readable IPTC fields via batchPlay fileInfo.
     * These show up in Photoshop's File > File Info dialog:
     *   headline, instructions, author, keywords, caption.
     *
     * The structured machine-readable data lives in the reveal:
     * XMP namespace (written by writeStructuredXMP). This method
     * only writes the human-readable summary.
     *
     * Must be called inside executeAsModal.
     *
     * @param {Object} manifest - Manifest object from SessionState.buildManifest()
     */
    static async writeManifestIPTC(manifest) {
        const archetypeName = (manifest.archetype && manifest.archetype.name) || 'Unknown';
        const layerCount = (manifest.metrics && manifest.metrics.layerCount) || 0;

        // Headline: archetype name + color count
        const headline = `Reveal: ${archetypeName} — ${layerCount} colors`;

        // Caption: human-readable summary (replaces old JSON blob)
        const captionLines = [];
        captionLines.push(`Reveal Navigator v1.0.0 — Color Separation`);
        captionLines.push(`Archetype: ${archetypeName} (score: ${manifest.archetype ? manifest.archetype.score : 'n/a'})`);
        if (manifest.palette && manifest.palette.length > 0) {
            captionLines.push(`Palette: ${manifest.palette.map(c => c.hex).join(', ')}`);
        }
        if (manifest.config) {
            captionLines.push(`Metric: ${manifest.config.distanceMetric || 'cie76'}, Dither: ${manifest.config.ditherType || 'none'}`);
        }
        if (manifest.metrics && manifest.metrics.avgDeltaE != null) {
            captionLines.push(`Avg ΔE: ${manifest.metrics.avgDeltaE.toFixed(2)}`);
        }
        if (manifest.knobs) {
            const k = manifest.knobs;
            const parts = [];
            if (k.minVolume != null) parts.push(`minVol=${k.minVolume}`);
            if (k.speckleRescue != null) parts.push(`speckle=${k.speckleRescue}`);
            if (k.shadowClamp != null) parts.push(`shadow=${k.shadowClamp}`);
            if (k.trapSize != null) parts.push(`trap=${k.trapSize}`);
            if (parts.length > 0) captionLines.push(`Knobs: ${parts.join(', ')}`);
        }
        captionLines.push(`Full metadata in reveal: XMP namespace.`);

        // Keywords: archetype name + hex codes
        const keywords = [archetypeName];
        if (manifest.palette) {
            for (const c of manifest.palette) {
                if (c.hex) keywords.push(c.hex);
            }
        }

        const fileInfoDesc = {
            _obj: "fileInfo",
            caption: captionLines.join('\n'),
            headline: headline,
            instructions: captionLines.slice(1, -1).join('\n'), // same content minus header/footer
            byline: (manifest.meta && manifest.meta.generator) || 'Reveal Navigator v1.0.0'
        };
        if (keywords.length > 0) {
            fileInfoDesc.keywords = keywords;
        }

        await action.batchPlay([{
            _obj: "set",
            _target: [
                { _ref: "property", _property: "fileInfo" },
                { _ref: "document", _enum: "ordinal", _value: "targetEnum" }
            ],
            to: fileInfoDesc
        }], {});
    }

    /**
     * Tier 2: Write structured XMP with custom reveal: namespace.
     *
     * Uses raw string injection into the existing XMP packet — avoids
     * XMPMeta.serialize() which changes padding and causes UXP to
     * reject the write with errors -1715/-25920.
     *
     * Experimental — may fail on some UXP versions. Caller should
     * wrap in try/catch and treat failure as non-fatal.
     *
     * Must be called inside executeAsModal.
     *
     * @param {Object} manifest - Manifest object from SessionState.buildManifest()
     * @returns {Promise<boolean>} true if structured XMP was written and verified
     */
    static async writeStructuredXMP(manifest) {
        const REVEAL_NS = 'http://electrosaur.org/reveal/1.0/';

        // ── Step 1: Read existing XMP from document ──
        const getResult = await action.batchPlay([{
            _obj: "get",
            _target: [
                { _ref: "property", _property: "XMPMetadataAsUTF8" },
                { _ref: "document", _enum: "ordinal", _value: "targetEnum" }
            ]
        }], {});

        const existingXMP = (getResult && getResult[0] && getResult[0].XMPMetadataAsUTF8)
            ? getResult[0].XMPMetadataAsUTF8
            : '';
        if (!existingXMP) throw new Error('No existing XMP packet to modify');

        // Resolve any existing prefix bound on XML tags to http://electrosaur.org/reveal/... (collision-safe)
        const boundPrefixes = new Set();
        let matchedPrefix = null;
        const tagRe = /<[A-Za-z_][\w:.-]*\b(?:[^>"']|"[^"]*"|'[^']*')*>/g;
        let tagMatch;
        while ((tagMatch = tagRe.exec(existingXMP)) !== null) {
            const tag = tagMatch[0];
            const ourMatch = tag.match(
                /\bxmlns:([A-Za-z_][\w.-]*)=["']http:\/\/electrosaur\.org\/reveal\/[^"']*["']/
            );
            if (ourMatch && ourMatch[1] && !matchedPrefix) {
                matchedPrefix = ourMatch[1];
            }
            const anyRe = /\bxmlns:([A-Za-z_][\w.-]*)=["'][^"']*["']/g;
            let anyMatch;
            while ((anyMatch = anyRe.exec(tag)) !== null) {
                boundPrefixes.add(anyMatch[1]);
            }
        }
        let prefix = matchedPrefix;
        const hasNsBinding = Boolean(matchedPrefix);
        if (!prefix) {
            prefix = 'reveal';
            let idx = 1;
            while (boundPrefixes.has(prefix)) {
                prefix = `reveal${idx++}`;
            }
        }
        const escPrefix = prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

        // ── Step 2: Build reveal XML block ──
        const xml = PhotoshopBridge._buildRevealXML(manifest, prefix);

        // ── Step 3: Inject into existing XMP via string surgery ──
        let modified = existingXMP;

        // Strip any previous reveal comment block, child elements, and XMPToolkit-compacted attributes
        modified = modified.replace(
            /\r?\n?[ \t]*<!-- REVEAL:BEGIN -->[\s\S]*?<!-- REVEAL:END -->/g, ''
        );
        const prefixes =
            prefix === 'reveal' || boundPrefixes.has('reveal') ? [prefix] : [prefix, 'reveal'];
        for (const p of prefixes) {
            const ep = p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            modified = modified.replace(
                new RegExp(`\\r?\\n?[ \\t]*<${ep}:([A-Za-z0-9_]+)\\b[^>]*>[\\s\\S]*?<\\/${ep}:\\1>`, 'g'),
                ''
            );
            modified = modified.replace(
                new RegExp(`\\r?\\n?[ \\t]*<${ep}:[A-Za-z0-9_]+\\b[^>]*\\/>`, 'g'),
                ''
            );
            const attrRe = new RegExp(`\\s+${ep}:[A-Za-z0-9_]+=(?:"[^"]*"|'[^']*')`, 'g');
            modified = modified.replace(
                /<rdf:Description\b(?:[^>"']|"[^"]*"|'[^']*')*>/g,
                (tag) => tag.replace(attrRe, '')
            );
        }

        // Add namespace declaration to rdf:Description if missing (URI-verified & safe on self-closing <rdf:Description ... />)
        const descHasNs = new RegExp(
            `<rdf:Description\\b(?:[^>"']|"[^"]*"|'[^']*')*?\\bxmlns:${escPrefix}=["']http:\\/\\/electrosaur\\.org\\/reveal\\/[^"']*["']`
        ).test(modified);
        if (!hasNsBinding && !descHasNs) {
            modified = modified.replace(
                /(<rdf:Description\b(?:[^>"']|"[^"]*"|'[^']*')*?)(\s*\/?>)/,
                `$1\n            xmlns:${prefix}="${REVEAL_NS}"$2`
            );
        }

        // Inject immediately after root <rdf:Description ...> opening tag (never inside nested <xmpMM:History> structs!)
        const scopedOpenRe = new RegExp(
            `(<rdf:Description\\b(?:[^>"']|"[^"]*"|'[^']*')*?\\bxmlns:${escPrefix}=["']http:\\/\\/electrosaur\\.org\\/reveal\\/[^"']*["'](?:[^>"']|"[^"]*"|'[^']*')*?)(?:(\\s*\\/>)|(>))`
        );
        if (scopedOpenRe.test(modified)) {
            modified = modified.replace(scopedOpenRe, (_, openAttrs, selfClose) =>
                selfClose !== undefined
                    ? `${openAttrs}>\n${xml}\n         </rdf:Description>`
                    : `${openAttrs}>\n${xml}`
            );
        } else {
            modified = modified.replace(
                /(<rdf:Description\b(?:[^>"']|"[^"]*"|'[^']*')*?)(?:(\s*\/>)|(>))/,
                (_, openAttrs, selfClose) =>
                    selfClose !== undefined
                        ? `${openAttrs}>\n${xml}\n         </rdf:Description>`
                        : `${openAttrs}>\n${xml}`
            );
        }

        // ── Step 4: Write back ──
        await action.batchPlay([{
            _obj: "set",
            _target: [
                { _ref: "property", _property: "XMPMetadataAsUTF8" },
                { _ref: "document", _enum: "ordinal", _value: "targetEnum" }
            ],
            to: {
                _obj: "document",
                XMPMetadataAsUTF8: modified
            }
        }], {});

        // ── Step 5: Verify round-trip ──
        const verifyResult = await action.batchPlay([{
            _obj: "get",
            _target: [
                { _ref: "property", _property: "XMPMetadataAsUTF8" },
                { _ref: "document", _enum: "ordinal", _value: "targetEnum" }
            ]
        }], {});

        const verifyXMP = (verifyResult && verifyResult[0] && verifyResult[0].XMPMetadataAsUTF8) || '';
        if (!verifyXMP.includes('electrosaur.org/reveal')) {
            throw new Error('Structured XMP did not persist after round-trip');
        }

        return true;
    }

    /**
     * Build the reveal: namespace XML block from a manifest.
     * Returns a string suitable for injection into an rdf:Description element.
     *
     * @param {Object} manifest
     * @returns {string} XML fragment
     */
    static _buildRevealXML(manifest, prefix = 'reveal') {
        const I = '         '; // 9-space indent to match Photoshop XMP formatting
        const P = prefix || 'reveal';
        const lines = [];
        lines.push(`${I}<!-- REVEAL:BEGIN -->`);

        const esc = (v) => String(v)
            .replace(/&/g, '&amp;').replace(/</g, '&lt;')
            .replace(/>/g, '&gt;').replace(/"/g, '&quot;')
            .replace(/'/g, '&apos;');

        // ── Meta ──
        // reveal:version = plugin version; reveal:dnaVersion = DNA schema version
        const pluginVersion = (manifest.meta && manifest.meta.generator)
            ? manifest.meta.generator.replace(/.*v/i, '') : '1.0.0';
        lines.push(`${I}<${P}:manifestVersion>2.1</${P}:manifestVersion>`);
        lines.push(`${I}<${P}:version>${esc(pluginVersion)}</${P}:version>`);
        if (manifest.dna && manifest.dna.version) {
            lines.push(`${I}<${P}:dnaVersion>${esc(manifest.dna.version)}</${P}:dnaVersion>`);
        }
        const dpi = (manifest.meta && (manifest.meta.resolution || manifest.meta.dpi)) || 300;
        if (manifest.meta) {
            lines.push(`${I}<${P}:generator>${esc(manifest.meta.generator)}</${P}:generator>`);
            lines.push(`${I}<${P}:timestamp>${esc(manifest.meta.timestamp)}</${P}:timestamp>`);
            lines.push(`${I}<${P}:filename>${esc(manifest.meta.filename)}</${P}:filename>`);
            lines.push(`${I}<${P}:width>${manifest.meta.width}</${P}:width>`);
            lines.push(`${I}<${P}:height>${manifest.meta.height}</${P}:height>`);
            lines.push(`${I}<${P}:dpi>${dpi}</${P}:dpi>`);
            lines.push(`${I}<${P}:bitDepth>${manifest.meta.bitDepth}</${P}:bitDepth>`);
        }

        // ── Archetype ──
        if (manifest.archetype) {
            const a = manifest.archetype;
            lines.push(`${I}<${P}:archetype>${esc(a.id)}</${P}:archetype>`);
            lines.push(`${I}<${P}:archetypeName>${esc(a.name)}</${P}:archetypeName>`);
            lines.push(`${I}<${P}:archetypeScore>${a.score}</${P}:archetypeScore>`);
            if (a.breakdown) {
                const b = a.breakdown;
                lines.push(`${I}<${P}:scoreStructural>${b.structural || 0}</${P}:scoreStructural>`);
                lines.push(`${I}<${P}:scoreSector>${b.sectorAffinity || 0}</${P}:scoreSector>`);
                lines.push(`${I}<${P}:scorePattern>${b.pattern || 0}</${P}:scorePattern>`);
            }
        }

        // ── Config ──
        if (manifest.config) {
            const c = manifest.config;
            if (c.targetColors != null) lines.push(`${I}<${P}:targetColors>${c.targetColors}</${P}:targetColors>`);
            if (c.distanceMetric) lines.push(`${I}<${P}:distanceMetric>${esc(c.distanceMetric)}</${P}:distanceMetric>`);
            if (c.ditherType) lines.push(`${I}<${P}:ditherType>${esc(c.ditherType)}</${P}:ditherType>`);
            if (c.engineType) lines.push(`${I}<${P}:engineType>${esc(c.engineType)}</${P}:engineType>`);
        }

        // ── Metrics ──
        if (manifest.metrics) {
            const m = manifest.metrics;
            if (m.avgDeltaE != null) lines.push(`${I}<${P}:avgDeltaE>${m.avgDeltaE.toFixed(2)}</${P}:avgDeltaE>`);
            lines.push(`${I}<${P}:layerCount>${m.layerCount || 0}</${P}:layerCount>`);
            lines.push(`${I}<${P}:elapsedMs>${m.elapsedMs || 0}</${P}:elapsedMs>`);
        }

        // ── DNA ──
        if (manifest.dna) {
            const g = manifest.dna.global || manifest.dna.signature || {};
            if (g.l != null || g.meanL != null) lines.push(`${I}<${P}:dnaL>${(g.l || g.meanL || 0).toFixed(1)}</${P}:dnaL>`);
            if (g.c != null || g.meanC != null) lines.push(`${I}<${P}:dnaC>${(g.c || g.meanC || 0).toFixed(1)}</${P}:dnaC>`);
            if (g.k != null || g.blackness != null) lines.push(`${I}<${P}:dnaK>${(g.k || g.blackness || 0).toFixed(3)}</${P}:dnaK>`);
            if (g.hue_entropy != null || g.entropy != null) lines.push(`${I}<${P}:dnaEntropy>${(g.hue_entropy || g.entropy || 0).toFixed(2)}</${P}:dnaEntropy>`);
            if (g.temperature_bias != null || g.temperature != null) lines.push(`${I}<${P}:dnaTemperature>${(g.temperature_bias || g.temperature || 0).toFixed(2)}</${P}:dnaTemperature>`);
            const ds = manifest.dna.dominant_sector || (manifest.dna.statistics && manifest.dna.statistics.dominantSector);
            if (ds) lines.push(`${I}<${P}:dominantSector>${esc(ds)}</${P}:dominantSector>`);
        }

        // ── Knobs ──
        if (manifest.knobs) {
            const k = manifest.knobs;
            lines.push(`${I}<${P}:minVolume>${k.minVolume || 0}</${P}:minVolume>`);
            lines.push(`${I}<${P}:speckleRescue>${k.speckleRescue || 0}</${P}:speckleRescue>`);
            lines.push(`${I}<${P}:shadowClamp>${k.shadowClamp || 0}</${P}:shadowClamp>`);
            lines.push(`${I}<${P}:trapSize>${k.trapSize || 0}</${P}:trapSize>`);
            const trapPx = k.trapSize > 0 ? Math.max(1, Math.round(k.trapSize * dpi / 72)) : 0;
            lines.push(`${I}<${P}:trapPx>${trapPx}</${P}:trapPx>`);
            const meshTPI = k.meshSize || 0;
            lines.push(`${I}<${P}:meshSize>${meshTPI}</${P}:meshSize>`);
            const threadDiaUm = k.threadDiaUm != null
                ? k.threadDiaUm
                : (meshTPI > 0 ? Reveal.MeshPhysics.getDefaultThreadDiaUm(meshTPI) : 0);
            lines.push(`${I}<${P}:threadDiaUm>${threadDiaUm}</${P}:threadDiaUm>`);
            const ruleOfN = k.ruleOfN != null ? k.ruleOfN : 7.0;
            lines.push(`${I}<${P}:ruleOfN>${ruleOfN}</${P}:ruleOfN>`);
            const minDotPx = meshTPI > 0 ? Reveal.MeshPhysics.minDotPx(meshTPI, dpi, ruleOfN, threadDiaUm) : 0;
            lines.push(`${I}<${P}:minDotPx>${minDotPx}</${P}:minDotPx>`);
            lines.push(`${I}<${P}:dualScale>true</${P}:dualScale>`);
        }

        const screenCount = (manifest.metrics && manifest.metrics.layerCount > 0)
            ? manifest.metrics.layerCount
            : ((manifest.palette && manifest.palette.length) || 0);
        lines.push(`${I}<${P}:screenCount>${screenCount}</${P}:screenCount>`);
        lines.push(`${I}<${P}:plateCount>${screenCount}</${P}:plateCount>`);

        // ── Palette (ordered list) ──
        if (manifest.palette && manifest.palette.length > 0) {
            lines.push(`${I}<${P}:palette>`);
            lines.push(`${I} <rdf:Seq>`);
            for (const c of manifest.palette) {
                lines.push(`${I}  <rdf:li>${esc(c.hex)} L=${c.L} a=${c.a} b=${c.b} ${c.coverage}</rdf:li>`);
            }
            lines.push(`${I} </rdf:Seq>`);
            lines.push(`${I}</${P}:palette>`);
        }

        // ── Rankings (top 5) ──
        if (manifest.archetype && manifest.archetype.rankings) {
            const top5 = manifest.archetype.rankings.slice(0, 5);
            lines.push(`${I}<${P}:rankings>`);
            lines.push(`${I} <rdf:Seq>`);
            for (const r of top5) {
                lines.push(`${I}  <rdf:li>${esc(r.name)}: ${r.score}</rdf:li>`);
            }
            lines.push(`${I} </rdf:Seq>`);
            lines.push(`${I}</${P}:rankings>`);
        }

        // ── Surgery ──
        if (manifest.surgery) {
            const s = manifest.surgery;
            const hasOverrides = s.overrides && Object.keys(s.overrides).length > 0;
            const hasMerges = s.merges && Object.keys(s.merges).length > 0;
            const hasDeletions = s.deletions && s.deletions.length > 0;
            const hasAdded = s.added && (Array.isArray(s.added) ? s.added.length > 0 : Object.keys(s.added).length > 0);
            if (hasOverrides || hasMerges || hasDeletions || hasAdded) {
                if (hasOverrides) {
                    for (const [idx, lab] of Object.entries(s.overrides)) {
                        lines.push(`${I}<${P}:override_${idx}>L=${lab.L} a=${lab.a} b=${lab.b}</${P}:override_${idx}>`);
                    }
                }
                if (hasMerges) {
                    for (const [targetIdx, sources] of Object.entries(s.merges)) {
                        const srcList = Array.isArray(sources) ? sources.join(',') : String(sources);
                        lines.push(`${I}<${P}:merge_${targetIdx}>${esc(srcList)}</${P}:merge_${targetIdx}>`);
                    }
                }
                if (hasDeletions) {
                    lines.push(`${I}<${P}:deletions>${s.deletions.join(',')}</${P}:deletions>`);
                }
                if (hasAdded) {
                    const addedEntries = Array.isArray(s.added)
                        ? s.added.map((lab, i) => [String(i), lab])
                        : Object.entries(s.added);
                    for (const [idx, lab] of addedEntries) {
                        lines.push(`${I}<${P}:added_${idx}>L=${lab.L} a=${lab.a} b=${lab.b}</${P}:added_${idx}>`);
                    }
                }
            }
        }

        lines.push(`${I}<!-- REVEAL:END -->`);
        return lines.join('\n');
    }

    /**
     * Convert 8-bit Lab encoding to 16-bit Lab encoding (legacy utility).
     *
     * 8-bit:  L 0-255 (→0-100), a/b 0-255 (128=neutral, →-128..+127)
     * 16-bit: L 0-32768 (→0-100), a/b 0-32768 (16384=neutral, →-128..+128)
     */
    static lab8to16(lab8) {
        const lab16 = new Uint16Array(lab8.length);
        const lScale = 32768 / 255;
        const abScale = 16384 / 128;

        for (let i = 0; i < lab8.length; i += 3) {
            lab16[i]     = Math.round(lab8[i] * lScale);
            lab16[i + 1] = Math.round((lab8[i + 1] - 128) * abScale + 16384);
            lab16[i + 2] = Math.round((lab8[i + 2] - 128) * abScale + 16384);
        }

        return lab16;
    }
}

module.exports = PhotoshopBridge;
