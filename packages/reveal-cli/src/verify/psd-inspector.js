/**
 * psd-inspector.js — Ground-Truth PSD Parser for Pre-Flight Separation Verification
 *
 * Extracts document geometry, DPI, embedded Manifest v2.1 XMP, and individual
 * plate layer masks directly from the binary PSD file. Zero external dependencies.
 */

'use strict';

const zlib = require('zlib');

const PSB_8BYTE_KEYS = new Set([
    'LMsk', 'Lr16', 'Lr32', 'Layr', 'Mt16', 'Mt32',
    'Mtrn', 'Alph', 'FMsk', 'lnk2', 'FEid', 'FXid', 'PxSD'
]);

function undoHorizontalPrediction(buf, width, height, is16Bit) {
    const out = Buffer.from(buf);
    if (is16Bit) {
        const rowStride = width * 2;
        for (let y = 0; y < height; y++) {
            const rowOff = y * rowStride;
            let acc = out.readUInt16BE(rowOff);
            for (let x = 1; x < width; x++) {
                const off = rowOff + x * 2;
                acc = (acc + out.readUInt16BE(off)) & 0xFFFF;
                out.writeUInt16BE(acc, off);
            }
        }
    } else {
        for (let y = 0; y < height; y++) {
            const rowOff = y * width;
            let acc = out[rowOff];
            for (let x = 1; x < width; x++) {
                acc = (acc + out[rowOff + x]) & 0xFF;
                out[rowOff + x] = acc;
            }
        }
    }
    return out;
}

/**
 * Extract Lab color from a Solid Color ('SoCo') descriptor block if present.
 */
function parseSoCoLabColor(buf) {
    if (!buf || buf.length < 40) return null;
    const readKeyDouble = (key4) => {
        const pat = Buffer.from('\x00\x00\x00\x00' + key4 + 'doub', 'ascii');
        const idx = buf.indexOf(pat);
        if (idx < 0 || idx + pat.length + 8 > buf.length) return null;
        return buf.readDoubleBE(idx + pat.length);
    };
    const L = readKeyDouble('Lmnc');
    const a = readKeyDouble('A   ');
    const b = readKeyDouble('B   ');
    if (L === null || a === null || b === null) return null;
    return { L, a, b };
}

/**
 * Parse ResolutionInfo (Resource ID 1005 / 0x03ED)
 */
function parseResolutionInfo(buffer, start, length) {
    const end = start + length;
    let offset = start;

    while (offset < end - 10) {
        const sig = buffer.toString('ascii', offset, offset + 4);
        if (sig !== '8BIM') break;

        const resourceId = buffer.readUInt16BE(offset + 4);
        offset += 6;

        const nameLen = buffer.readUInt8(offset);
        let nameBlock = 1 + nameLen;
        if (nameBlock % 2 !== 0) nameBlock++;
        offset += nameBlock;

        const dataSize = buffer.readUInt32BE(offset);
        offset += 4;

        if (resourceId === 1005 && dataSize >= 6) {
            const hResFixed = buffer.readInt32BE(offset);
            const hResUnit = buffer.readUInt16BE(offset + 4);
            let dpi = hResFixed / 65536;
            if (hResUnit === 2) dpi *= 2.54;
            return dpi > 0 ? Math.round(dpi) : null;
        }

        offset += dataSize;
        if (dataSize % 2 !== 0) offset++;
    }

    return null;
}

/**
 * Parse XMP Metadata (Resource ID 1060 / 0x0424)
 */
function parseXmpMetadata(buffer, start, length) {
    const end = start + length;
    let offset = start;

    while (offset < end - 10) {
        const sig = buffer.toString('ascii', offset, offset + 4);
        if (sig !== '8BIM') break;

        const resourceId = buffer.readUInt16BE(offset + 4);
        offset += 6;

        const nameLen = buffer.readUInt8(offset);
        let nameBlock = 1 + nameLen;
        if (nameBlock % 2 !== 0) nameBlock++;
        offset += nameBlock;

        const dataSize = buffer.readUInt32BE(offset);
        offset += 4;

        if (resourceId === 1060 && dataSize > 0) {
            return buffer.toString('utf8', offset, offset + dataSize);
        }

        offset += dataSize;
        if (dataSize % 2 !== 0) offset++;
    }

    return null;
}

function unescapeXmlEntities(str) {
    return String(str)
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'")
        .replace(/&#39;/g, "'")
        .replace(/&#34;/g, '"')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&#(\d+);/g, (m, dec) => {
            const cp = parseInt(dec, 10);
            return cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
        })
        .replace(/&#x([0-9a-fA-F]+);/g, (m, hex) => {
            const cp = parseInt(hex, 16);
            return cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
        })
        .replace(/&amp;/g, '&');
}

/**
 * Extract Reveal Manifest v2.1 fields from raw XMP string
 */
function parseRevealManifest(xmpString) {
    if (!xmpString || typeof xmpString !== 'string') {
        return null;
    }

    let prefix = 'reveal';
    const tagRe = /<[A-Za-z_][\w:.-]*\b(?:[^>"']|"[^"]*"|'[^']*')*>/g;
    let tagMatch;
    while ((tagMatch = tagRe.exec(xmpString)) !== null) {
        const nsMatch = tagMatch[0].match(
            /\bxmlns:([A-Za-z_][\w.-]*)=["']http:\/\/electrosaur\.org\/reveal\/[^"']*["']/i
        );
        if (nsMatch && nsMatch[1]) {
            prefix = nsMatch[1];
            break;
        }
    }
    const escPrefix = prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

    if (!new RegExp(`${escPrefix}:`, 'i').test(xmpString)) {
        return null;
    }

    const getTag = (name) => {
        const escName = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const elRegex = new RegExp(`<${escPrefix}:${escName}\\b[^>]*>([\\s\\S]*?)<\\/${escPrefix}:${escName}>`, 'i');
        const elMatch = xmpString.match(elRegex);
        if (elMatch && elMatch[1] !== undefined) {
            return unescapeXmlEntities(elMatch[1].trim());
        }
        const attrRegex = new RegExp(`(?:^|[\\s<])${escPrefix}:${escName}=(?:"([^"]*)"|'([^']*)')`, 'i');
        const attrMatch = xmpString.match(attrRegex);
        if (attrMatch) {
            const rawVal = attrMatch[1] !== undefined ? attrMatch[1] : attrMatch[2];
            return unescapeXmlEntities(rawVal.trim());
        }
        return null;
    };

    const getNum = (name, fallback = null) => {
        const val = getTag(name);
        if (val === null) return fallback;
        const n = parseFloat(val);
        return isNaN(n) ? fallback : n;
    };

    const manifestVersion = getTag('manifestVersion') || '1.0';
    const dpi = getNum('dpi', 300);
    const meshSize = getNum('meshSize', 0);
    const threadDiaUm = getNum('threadDiaUm', 0);
    const ruleOfN = getNum('ruleOfN', 7.0);
    const minDotPx = getNum('minDotPx', 0);
    const trapSize = getNum('trapSize', 0);
    const trapPx = getNum('trapPx', 0);
    const dualScale = getTag('dualScale') === 'true';
    const minVolume = getNum('minVolume', 0);
    const shadowClamp = getNum('shadowClamp', 0);
    const screenCount = getNum('screenCount', null) ?? getNum('plateCount', 0);
    const archetype = getTag('archetype');
    const generator = getTag('generator');

    // Parse palette items
    const palette = [];
    const paletteRegex = new RegExp(
        `<${escPrefix}:palette\\b[^>]*>[\\s\\S]*?<rdf:Seq\\b[^>]*>([\\s\\S]*?)<\\/rdf:Seq>[\\s\\S]*?<\\/${escPrefix}:palette>`,
        'i'
    );
    const seqMatch = xmpString.match(paletteRegex);
    if (seqMatch) {
        const itemRegex = /<rdf:li\b[^>]*>([^<]+)<\/rdf:li>/gi;
        let itemMatch;
        while ((itemMatch = itemRegex.exec(seqMatch[1])) !== null) {
            const raw = unescapeXmlEntities(itemMatch[1].trim());
            // Format: #HEX L=XX a=YY b=ZZ (or with coverage)
            const parts = raw.split(/\s+/);
            const hex = parts[0];
            let L = 0, a = 0, b = 0, coverage = '';
            for (let i = 1; i < parts.length; i++) {
                if (parts[i].startsWith('L=')) L = parseFloat(parts[i].slice(2));
                else if (parts[i].startsWith('a=')) a = parseFloat(parts[i].slice(2));
                else if (parts[i].startsWith('b=')) b = parseFloat(parts[i].slice(2));
                else if (parts[i].endsWith('%')) coverage = parts[i];
            }
            palette.push({ hex, L, a, b, coverage, raw });
        }
    }

    return {
        manifestVersion,
        dpi,
        meshSize,
        threadDiaUm,
        ruleOfN,
        minDotPx,
        trapSize,
        trapPx,
        dualScale,
        minVolume,
        shadowClamp,
        screenCount: screenCount || palette.length,
        plateCount: screenCount || palette.length, // Deprecated alias
        archetype,
        generator,
        palette
    };
}

/**
 * Decompress PackBits RLE scanlines
 */
function decompressPackBits(buffer, offset, rowByteCounts, rowWidth, is16Bit = false) {
    const bytesPerRow = is16Bit ? rowWidth * 2 : rowWidth;
    const totalBytes = bytesPerRow * rowByteCounts.length;
    const result = Buffer.alloc(totalBytes);
    let readPos = offset;
    let writePos = 0;

    for (let row = 0; row < rowByteCounts.length; row++) {
        const rowEnd = readPos + rowByteCounts[row];
        const rowTargetEnd = writePos + bytesPerRow;

        while (readPos < rowEnd && writePos < rowTargetEnd) {
            const header = buffer.readInt8(readPos++);
            if (header >= 0) {
                const rawCount = header + 1;
                const count = Math.min(rawCount, rowTargetEnd - writePos);
                buffer.copy(result, writePos, readPos, readPos + count);
                readPos += rawCount;
                writePos += count;
            } else if (header !== -128) {
                const count = Math.min(1 - header, rowTargetEnd - writePos);
                const value = buffer[readPos++];
                result.fill(value, writePos, writePos + count);
                writePos += count;
            }
        }
        readPos = rowEnd;
    }

    return result;
}

/**
 * Parse full PSD file structure and extract separation plates
 *
 * @param {Buffer} buffer - Binary PSD buffer
 * @returns {Object} { width, height, dpi, manifest, plates: Array<{ name, color: {L,a,b}, mask: Uint8Array }> }
 */
function inspectPsd(buffer) {
    if (buffer.length < 26) {
        throw new Error('Buffer too small to be a valid PSD');
    }

    const signature = buffer.toString('ascii', 0, 4);
    if (signature !== '8BPS') {
        throw new Error(`Invalid PSD signature: ${signature}`);
    }

    const version = buffer.readUInt16BE(4);
    if (version !== 1 && version !== 2) {
        throw new Error(`Unsupported PSD version: ${version}`);
    }
    const isPsb = version === 2;
    const readSectionLen = (pos) => (isPsb ? Number(buffer.readBigUInt64BE(pos)) : buffer.readUInt32BE(pos));
    const secLenBytes = isPsb ? 8 : 4;

    const channels = buffer.readUInt16BE(12);
    const height = buffer.readUInt32BE(14);
    const width = buffer.readUInt32BE(18);
    const depth = buffer.readUInt16BE(22);
    const colorMode = buffer.readUInt16BE(24);

    let offset = 26;

    // Section 2: Color Mode Data
    const colorModeLen = buffer.readUInt32BE(offset);
    offset += 4 + colorModeLen;

    // Section 3: Image Resources
    const imgResLen = buffer.readUInt32BE(offset);
    offset += 4;
    const imgResStart = offset;

    const dpi = parseResolutionInfo(buffer, imgResStart, imgResLen);
    const xmpString = parseXmpMetadata(buffer, imgResStart, imgResLen);
    const manifest = parseRevealManifest(xmpString);

    offset = imgResStart + imgResLen;

    // Section 4: Layer and Mask Information
    if (offset >= buffer.length) {
        return { width, height, depth, colorMode, dpi, xmpString, manifest, screens: [], plates: [] };
    }

    const layerAndMaskSectionLen = readSectionLen(offset);
    offset += secLenBytes;
    const layerSectionEnd = offset + layerAndMaskSectionLen;

    if (layerAndMaskSectionLen === 0) {
        return {
            width,
            height,
            depth,
            colorMode,
            dpi: dpi || (manifest ? manifest.dpi : 300),
            xmpString,
            manifest,
            screens: [],
            plates: []
        };
    }

    const layerInfoLen = readSectionLen(offset);
    offset += secLenBytes;
    const layerInfoStart = offset;

    let layerCount = 0;
    let layers = [];

    // If standard layerInfo length > 0, parse 8-bit layers
    if (layerInfoLen > 0) {
        layerCount = buffer.readInt16BE(offset);
        offset += 2;
        const actualCount = Math.abs(layerCount);

        for (let i = 0; i < actualCount; i++) {
            layers.push(parseLayerRecord(buffer, offset, isPsb));
            offset = layers[layers.length - 1].nextOffset;
        }

        // Read channel data
        for (let i = 0; i < layers.length; i++) {
            offset = readLayerChannelImages(buffer, offset, layers[i], width, height, depth === 16, isPsb);
        }
    } else if (offset + 4 <= layerSectionEnd) {
        // Look for 16-bit layers in Lr16 tagged block (Section 4 global blocks are 4-byte aligned)
        offset = layerInfoStart + layerInfoLen;
        const globalMaskLen = buffer.readUInt32BE(offset);
        offset += 4 + globalMaskLen;

        while (offset + 12 <= layerSectionEnd) {
            const tagSig = buffer.toString('ascii', offset, offset + 4);
            if (tagSig !== '8BIM' && tagSig !== '8B64') break;
            const tagKey = buffer.toString('ascii', offset + 4, offset + 8);
            const use8ByteLen = isPsb && (tagSig === '8B64' || PSB_8BYTE_KEYS.has(tagKey));
            const tagLen = use8ByteLen
                ? Number(buffer.readBigUInt64BE(offset + 8))
                : buffer.readUInt32BE(offset + 8);
            offset += 8 + (use8ByteLen ? 8 : 4);

            if ((tagKey === 'Lr16' || tagKey === 'Layr') && tagLen > 2) {
                const lr16Count = buffer.readInt16BE(offset);
                offset += 2;
                const actualCount = Math.abs(lr16Count);
                const layerIs16 = tagKey === 'Lr16' || depth === 16;

                for (let i = 0; i < actualCount; i++) {
                    layers.push(parseLayerRecord(buffer, offset, isPsb));
                    offset = layers[layers.length - 1].nextOffset;
                }

                for (let i = 0; i < layers.length; i++) {
                    offset = readLayerChannelImages(buffer, offset, layers[i], width, height, layerIs16, isPsb);
                }
                break;
            }

            const pad = (4 - (tagLen % 4)) % 4;
            offset += tagLen + pad;
        }
    }

    // Convert raw layers into screen definitions
    const screens = [];
    const plates = screens; // Alias for backwards compatibility
    const totalPixels = width * height;

    for (let li = 0; li < layers.length; li++) {
        const lyr = layers[li];
        if (!lyr.maskChannel) continue;

        // Parse Lab color from SoCo descriptor (ground truth), layer name, or manifest fallback
        let L = null, a = 0, b = 0;
        const labMatch = lyr.name.match(/L(-?\d+(?:\.\d+)?)\s+a([+-]?\d+(?:\.\d+)?)\s+b([+-]?\d+(?:\.\d+)?)/i);
        if (lyr.socoColor) {
            L = lyr.socoColor.L;
            a = lyr.socoColor.a;
            b = lyr.socoColor.b;
        } else if (labMatch) {
            L = parseFloat(labMatch[1]);
            a = parseFloat(labMatch[2]);
            b = parseFloat(labMatch[3]);
        } else if (manifest && manifest.palette && manifest.palette[li]) {
            L = manifest.palette[li].L;
            a = manifest.palette[li].a;
            b = manifest.palette[li].b;
        }

        // Build full-size binary mask (1 for foreground, 0 for background)
        const binaryMask = new Uint8Array(totalPixels);
        const decomp = lyr.maskChannel.decompressedData;

        if (lyr.maskBounds && decomp) {
            const { top, left, bottom, right } = lyr.maskBounds;
            const maskW = right - left;
            const maskH = bottom - top;
            const bytesPerPixel = lyr.is16Bit ? 2 : 1;

            for (let y = 0; y < maskH; y++) {
                const docY = top + y;
                if (docY < 0 || docY >= height) continue;

                for (let x = 0; x < maskW; x++) {
                    const docX = left + x;
                    if (docX < 0 || docX >= width) continue;

                    const srcIdx = (y * maskW + x) * bytesPerPixel;
                    const val = decomp[srcIdx]; // high byte for 16-bit
                    if (val > 127) {
                        binaryMask[docY * width + docX] = 1;
                    }
                }
            }
        }

        screens.push({
            name: lyr.name,
            color: { L: L != null ? L : 50, a, b },
            mask: binaryMask
        });
    }

    return {
        width,
        height,
        depth,
        colorMode,
        dpi: dpi || (manifest ? manifest.dpi : 300),
        xmpString,
        manifest,
        screens,
        plates: screens // Deprecated alias
    };
}

/**
 * Parse a single layer record structure
 */
function parseLayerRecord(buffer, offset, isPsb = false) {
    let p = offset;
    const top = buffer.readInt32BE(p); p += 4;
    const left = buffer.readInt32BE(p); p += 4;
    const bottom = buffer.readInt32BE(p); p += 4;
    const right = buffer.readInt32BE(p); p += 4;
    const channelCount = buffer.readUInt16BE(p); p += 2;

    const channels = [];
    for (let c = 0; c < channelCount; c++) {
        const channelID = buffer.readInt16BE(p); p += 2;
        const dataLength = isPsb ? Number(buffer.readBigUInt64BE(p)) : buffer.readUInt32BE(p);
        p += isPsb ? 8 : 4;
        channels.push({ channelID, dataLength });
    }

    p += 4; // blend sig '8BIM'
    const blendModeKey = buffer.toString('ascii', p, p + 4); p += 4;
    const opacity = buffer.readUInt8(p++);
    const clipping = buffer.readUInt8(p++);
    const flags = buffer.readUInt8(p++);
    p++; // filler

    const extraLen = buffer.readUInt32BE(p); p += 4;
    const extraEnd = p + extraLen;

    // Layer mask data
    const maskDataLen = buffer.readUInt32BE(p); p += 4;
    let maskBounds = null;
    if (maskDataLen >= 16) {
        maskBounds = {
            top: buffer.readInt32BE(p),
            left: buffer.readInt32BE(p + 4),
            bottom: buffer.readInt32BE(p + 8),
            right: buffer.readInt32BE(p + 12)
        };
    }
    p += maskDataLen;

    // Blending ranges
    const blendRangesLen = buffer.readUInt32BE(p); p += 4;
    p += blendRangesLen;

    // Pascal string name (padded to 4 bytes)
    const nameLen = buffer.readUInt8(p++);
    const name = nameLen > 0 ? buffer.toString('ascii', p, p + nameLen) : '';
    p += nameLen;
    const namePad = (4 - ((1 + nameLen) % 4)) % 4;
    p += namePad;

    // Scan per-layer Additional Layer Info for 'SoCo' (Solid Color) and 'luni'
    let socoColor = null;
    while (p + 12 <= extraEnd) {
        const aSig = buffer.toString('ascii', p, p + 4);
        if (aSig !== '8BIM' && aSig !== '8B64') break;
        const aKey = buffer.toString('ascii', p + 4, p + 8);
        const use8 = isPsb && (aSig === '8B64' || PSB_8BYTE_KEYS.has(aKey));
        const aLen = use8 ? Number(buffer.readBigUInt64BE(p + 8)) : buffer.readUInt32BE(p + 8);
        p += 8 + (use8 ? 8 : 4);
        if (aKey === 'SoCo' && p + aLen <= extraEnd) {
            socoColor = parseSoCoLabColor(buffer.subarray(p, p + aLen));
        }
        p += aLen;
        // Per-layer blocks in Photoshop may be 0-, 2-, or 4-byte padded with zeros;
        // valid signatures ('8BIM'/'8B64') start with 0x38, so consuming up to 3 zero pad bytes is exact.
        let padRem = (4 - (aLen % 4)) % 4;
        while (padRem > 0 && p < extraEnd && buffer[p] === 0) {
            p++;
            padRem--;
        }
    }

    p = extraEnd;

    return {
        top, left, bottom, right,
        width: right - left,
        height: bottom - top,
        channels,
        blendModeKey,
        opacity,
        flags,
        name,
        socoColor,
        maskBounds,
        nextOffset: p
    };
}

/**
 * Read and decompress channel image data for a layer
 */
function readLayerChannelImages(buffer, offset, layer, docWidth, docHeight, is16Bit, isPsb = false) {
    let p = offset;

    for (let c = 0; c < layer.channels.length; c++) {
        const ch = layer.channels[c];
        const compression = buffer.readUInt16BE(p); p += 2;
        const payloadLen = ch.dataLength - 2;

        let maskH = layer.height;
        let maskW = layer.width;

        if (ch.channelID === -2 && layer.maskBounds) {
            maskH = layer.maskBounds.bottom - layer.maskBounds.top;
            maskW = layer.maskBounds.right - layer.maskBounds.left;
        }

        if (ch.channelID === -2 && maskH > 0 && maskW > 0 && payloadLen >= 0) {
            let decompressed = null;
            if (compression === 0) {
                // Raw uncompressed (legacy reveal-cli 16-bit PSDs)
                decompressed = buffer.subarray(p, p + payloadLen);
                p += payloadLen;
            } else if (compression === 1) {
                // PackBits RLE (uint16 row counts in PSD, uint32 in PSB)
                const rowByteCounts = [];
                for (let r = 0; r < maskH; r++) {
                    if (isPsb) {
                        rowByteCounts.push(buffer.readUInt32BE(p)); p += 4;
                    } else {
                        rowByteCounts.push(buffer.readUInt16BE(p)); p += 2;
                    }
                }
                const compBytes = rowByteCounts.reduce((a, b) => a + b, 0);
                decompressed = decompressPackBits(buffer, p, rowByteCounts, maskW, is16Bit);
                p += compBytes;
            } else if (compression === 2 || compression === 3) {
                // ZIP (2 = raw deflate, 3 = horizontal-delta prediction + deflate — Photoshop 16-bit default)
                const compSlice = buffer.subarray(p, p + payloadLen);
                p += payloadLen;
                const inflated = zlib.inflateSync(compSlice);
                const actual16 = inflated.length === maskW * maskH * 2;
                decompressed = compression === 3
                    ? undoHorizontalPrediction(inflated, maskW, maskH, actual16)
                    : inflated;
                is16Bit = actual16;
            } else {
                p += payloadLen;
            }

            if (decompressed) {
                layer.maskChannel = {
                    channelID: ch.channelID,
                    decompressedData: decompressed
                };
                layer.is16Bit = decompressed.length === maskW * maskH * 2;
            }
        } else {
            p += payloadLen;
        }
    }

    return p;
}

module.exports = {
    inspectPsd,
    parseRevealManifest,
    parseResolutionInfo,
    parseXmpMetadata
};
