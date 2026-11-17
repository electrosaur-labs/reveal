/**
 * Minimal PSD Reader for Lab Color Mode
 *
 * Reads Lab PSDs and extracts the first pixel layer's image data.
 * Supports 16-bit PSDs with Lr16 layer format.
 */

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
 * Parse the ResolutionInfo image resource (ID 0x03ED / 1005) out of the
 * Image Resources section, if present. This is the document's real DPI as
 * saved by Photoshop — not a guess. Returns null if the section doesn't
 * contain a ResolutionInfo block (e.g. a non-Photoshop PSD writer).
 *
 * Deliberately narrow: walks the 8BIM resource blocks just far enough to
 * find 0x03ED, not a general-purpose resource parser. Image Resource Block
 * layout (repeated until the section is exhausted):
 *   Signature   4 bytes  '8BIM'
 *   Resource ID 2 bytes  UInt16BE
 *   Name        Pascal string (1 + N bytes), padded to even total length
 *   Data size   4 bytes  UInt32BE
 *   Data        `size` bytes, padded to even length
 *
 * ResolutionInfo data (first 6 of its 16 bytes — we only need horizontal):
 *   hRes      4 bytes  Fixed32 (16.16 fixed point) — px/inch or px/cm
 *   hResUnit  2 bytes  1 = pixels/inch, 2 = pixels/cm
 *
 * @param {Buffer} buffer
 * @param {number} start - Offset of the Image Resources section's data
 * @param {number} length - Length of the Image Resources section
 * @returns {number|null} DPI, or null if not found
 */
function parseResolutionInfo(buffer, start, length) {
    const end = start + length;
    let offset = start;

    while (offset < end - 10) {
        const sig = buffer.toString('ascii', offset, offset + 4);
        if (sig !== '8BIM') break; // malformed/unexpected — bail out safely

        const resourceId = buffer.readUInt16BE(offset + 4);
        offset += 6;

        // Pascal string name: length byte + chars, padded to even total.
        const nameLen = buffer.readUInt8(offset);
        let nameBlockLen = 1 + nameLen;
        if (nameBlockLen % 2 !== 0) nameBlockLen += 1;
        offset += nameBlockLen;

        const dataSize = buffer.readUInt32BE(offset);
        offset += 4;
        const dataStart = offset;

        if (resourceId === 0x03ED && dataSize >= 6) {
            const hResFixed = buffer.readInt32BE(dataStart);
            const hResUnit = buffer.readUInt16BE(dataStart + 4);
            let dpi = hResFixed / 65536;
            if (hResUnit === 2) dpi *= 2.54; // pixels/cm -> pixels/inch
            return dpi > 0 ? dpi : null;
        }

        offset += dataSize;
        if (dataSize % 2 !== 0) offset += 1; // pad to even
    }

    return null;
}

/**
 * Read a Lab PSD file and extract the first pixel layer's image data
 * @param {Buffer} buffer - PSD file buffer
 * @returns {Object} - { width, height, colorMode, depth, channels, data, dpi }
 *   - data: Uint8Array for 8-bit, Uint16Array for 16-bit (interleaved L,a,b)
 *   - dpi: Document resolution read from ResolutionInfo (0x03ED), or null
 *     if the PSD doesn't carry one
 */
function readPsd(buffer) {
    let offset = 0;

    // Helper functions
    const readUInt16BE = () => { const v = buffer.readUInt16BE(offset); offset += 2; return v; };
    const readInt16BE = () => { const v = buffer.readInt16BE(offset); offset += 2; return v; };
    const readUInt32BE = () => { const v = buffer.readUInt32BE(offset); offset += 4; return v; };
    const readInt32BE = () => { const v = buffer.readInt32BE(offset); offset += 4; return v; };
    const readUInt64BE = () => { const v = Number(buffer.readBigUInt64BE(offset)); offset += 8; return v; };
    const readBytes = (count) => { const bytes = buffer.slice(offset, offset + count); offset += count; return bytes; };
    const skip = (count) => { offset += count; };

    // ===== FILE HEADER (26 bytes) =====
    const signature = readBytes(4).toString('ascii');
    if (signature !== '8BPS') {
        throw new Error(`Invalid PSD signature: ${signature}`);
    }

    const version = readUInt16BE();
    if (version !== 1 && version !== 2) {
        throw new Error(`Unsupported PSD version: ${version}`);
    }
    const isPsb = version === 2;

    skip(6); // Reserved

    const headerChannels = readUInt16BE();
    const height = readUInt32BE();
    const width = readUInt32BE();
    const depth = readUInt16BE();
    const colorMode = readUInt16BE();

    if (colorMode !== 9) {
        throw new Error(`Only Lab color mode (9) supported, got: ${colorMode}`);
    }

    if (depth !== 8 && depth !== 16) {
        throw new Error(`Only 8-bit or 16-bit depth supported, got: ${depth}`);
    }

    // ===== COLOR MODE DATA SECTION =====
    const colorModeDataLength = readUInt32BE();
    skip(colorModeDataLength);

    // ===== IMAGE RESOURCES SECTION =====
    const imageResourcesLength = readUInt32BE();
    const imageResourcesStart = offset;
    const dpi = parseResolutionInfo(buffer, imageResourcesStart, imageResourcesLength);
    skip(imageResourcesLength);

    // ===== LAYER AND MASK INFORMATION SECTION =====
    const layerMaskLength = isPsb ? readUInt64BE() : readUInt32BE();
    const layerSectionEnd = offset + layerMaskLength;

    let layerPixelData = null;

    if (layerMaskLength > 0) {
        const standardLayerInfoLen = isPsb ? readUInt64BE() : readUInt32BE();

        if (standardLayerInfoLen === 0 && depth === 16) {
            // Skip Global Layer Mask Info (4-byte length in both PSD and PSB)
            if (offset + 4 <= layerSectionEnd) {
                const globalMaskLen = readUInt32BE();
                skip(globalMaskLen);
            }

            // 16-bit PSD/PSB: walk Global Additional Layer Info blocks (4-byte aligned)
            while (offset + 12 <= layerSectionEnd) {
                const sig = buffer.slice(offset, offset + 4).toString('ascii');
                if (sig !== '8BIM' && sig !== '8B64') {
                    break;
                }

                const key = buffer.slice(offset + 4, offset + 8).toString('ascii');
                offset += 8;
                const use8Byte = isPsb && (sig === '8B64' || PSB_8BYTE_KEYS.has(key));
                const blockLen = use8Byte ? readUInt64BE() : readUInt32BE();

                if (key === 'Lr16') {
                    layerPixelData = parseLayers(buffer, offset, depth, width, height, isPsb);
                    break;
                } else {
                    const pad = (4 - (blockLen % 4)) % 4;
                    offset += blockLen + pad;
                }
            }
        } else if (standardLayerInfoLen > 0) {
            layerPixelData = parseLayers(buffer, offset, depth, width, height, isPsb);
        }
    }

    // Skip to end of layer section
    offset = layerSectionEnd;

    // If we got full-canvas pixel layer data, use it; otherwise read composite
    let channelData;
    const pixelCount = width * height;

    if (layerPixelData && layerPixelData[0] && layerPixelData[1] && layerPixelData[2]) {
        channelData = [layerPixelData[0], layerPixelData[1], layerPixelData[2]];
    } else {
        channelData = readComposite(buffer, offset, width, height, depth, headerChannels, isPsb);
    }

    // Convert planar Lab data to interleaved format
    if (depth === 8) {
        const data = new Uint8Array(pixelCount * 3);
        for (let i = 0; i < pixelCount; i++) {
            data[i * 3 + 0] = channelData[0][i];
            data[i * 3 + 1] = channelData[1][i];
            data[i * 3 + 2] = channelData[2][i];
        }
        return { width, height, colorMode, depth, channels: 3, data, dpi };
    } else {
        // 16-bit: return full 16-bit values as Uint16Array
        const data = new Uint16Array(pixelCount * 3);
        for (let i = 0; i < pixelCount; i++) {
            // Read big-endian 16-bit values
            data[i * 3 + 0] = (channelData[0][i * 2] << 8) | channelData[0][i * 2 + 1];
            data[i * 3 + 1] = (channelData[1][i * 2] << 8) | channelData[1][i * 2 + 1];
            data[i * 3 + 2] = (channelData[2][i * 2] << 8) | channelData[2][i * 2 + 1];
        }
        return { width, height, colorMode, depth, channels: 3, data, dpi };
    }
}

/**
 * Parse layer records and extract first pixel layer's data
 */
function parseLayers(buffer, startOffset, depth, docWidth, docHeight, isPsb = false) {
    let offset = startOffset;

    const readInt16BE = () => { const v = buffer.readInt16BE(offset); offset += 2; return v; };
    const readUInt16BE = () => { const v = buffer.readUInt16BE(offset); offset += 2; return v; };
    const readInt32BE = () => { const v = buffer.readInt32BE(offset); offset += 4; return v; };
    const readUInt32BE = () => { const v = buffer.readUInt32BE(offset); offset += 4; return v; };
    const readUInt64BE = () => { const v = Number(buffer.readBigUInt64BE(offset)); offset += 8; return v; };

    const layerCount = readInt16BE();
    const absLayerCount = Math.abs(layerCount);

    if (absLayerCount === 0) return null;

    const layerRecords = [];

    for (let i = 0; i < absLayerCount; i++) {
        const top = readInt32BE();
        const left = readInt32BE();
        const bottom = readInt32BE();
        const right = readInt32BE();

        const layerWidth = right - left;
        const layerHeight = bottom - top;

        const numChannels = readUInt16BE();

        const channelInfo = [];
        for (let j = 0; j < numChannels; j++) {
            const channelID = readInt16BE();
            const dataLen = isPsb ? readUInt64BE() : readUInt32BE();
            channelInfo.push({ channelID, dataLen });
        }

        // Blend mode signature (4) + blend mode (4) + opacity (1) + clipping (1) + flags (1) + filler (1)
        const flags = buffer.readUInt8(offset + 10);
        offset += 12;

        // Extra data
        const extraLen = readUInt32BE();
        offset += extraLen;

        // Flags bits 3+4 (0x18): bit 3 (0x08) marks Photoshop 5.0+ validity for bit 4 (0x10, pixel data irrelevant)
        const isFillIrrelevant = (flags & 0x18) === 0x18;

        layerRecords.push({
            top,
            left,
            width: layerWidth,
            height: layerHeight,
            channelInfo,
            isPixelLayer: !isFillIrrelevant && top === 0 && left === 0 && layerWidth === docWidth && layerHeight === docHeight
        });
    }

    let targetLayerIdx = -1;
    for (let i = 0; i < layerRecords.length; i++) {
        if (layerRecords[i].isPixelLayer) {
            targetLayerIdx = i;
            break;
        }
    }

    if (targetLayerIdx < 0) return null;

    for (let i = 0; i < targetLayerIdx; i++) {
        for (const ch of layerRecords[i].channelInfo) {
            offset += ch.dataLen;
        }
    }

    const targetLayer = layerRecords[targetLayerIdx];
    const layerPixelData = {};
    const bytesPerPixel = depth === 16 ? 2 : 1;
    const expectedSize = targetLayer.width * targetLayer.height * bytesPerPixel;

    for (const { channelID, dataLen } of targetLayer.channelInfo) {
        if (channelID >= 0 && channelID <= 2) {
            const compression = readUInt16BE();
            const dataAfterCompression = dataLen - 2;

            let channelBytes;
            if (compression === 0) {
                channelBytes = buffer.slice(offset, offset + dataAfterCompression);
                offset += dataAfterCompression;
            } else if (compression === 1) {
                channelBytes = decompressRLE(buffer, offset, targetLayer.height, expectedSize, isPsb);
                offset += dataAfterCompression;
            } else if (compression === 2 || compression === 3) {
                const compressedSlice = buffer.subarray(offset, offset + dataAfterCompression);
                offset += dataAfterCompression;
                const inflated = zlib.inflateSync(compressedSlice);
                channelBytes = compression === 3
                    ? undoHorizontalPrediction(inflated, targetLayer.width, targetLayer.height, depth === 16)
                    : inflated;
            } else {
                return null;
            }

            layerPixelData[channelID] = channelBytes;
        } else {
            offset += dataLen;
        }
    }

    return layerPixelData;
}

/**
 * Decompress RLE (PackBits) data
 */
function decompressRLE(buffer, startOffset, numRows, expectedSize, isPsb = false) {
    let offset = startOffset;

    const rowByteCounts = [];
    for (let row = 0; row < numRows; row++) {
        if (isPsb) {
            rowByteCounts.push(buffer.readUInt32BE(offset));
            offset += 4;
        } else {
            rowByteCounts.push(buffer.readUInt16BE(offset));
            offset += 2;
        }
    }

    const result = Buffer.alloc(expectedSize);
    let writePos = 0;

    for (let row = 0; row < numRows; row++) {
        const rowEnd = offset + rowByteCounts[row];

        while (offset < rowEnd && writePos < expectedSize) {
            const header = buffer.readInt8(offset++);

            if (header >= 0) {
                const count = Math.min(header + 1, expectedSize - writePos);
                buffer.copy(result, writePos, offset, offset + count);
                offset += header + 1;
                writePos += count;
            } else if (header !== -128) {
                const count = Math.min(1 - header, expectedSize - writePos);
                const value = buffer[offset++];
                result.fill(value, writePos, writePos + count);
                writePos += count;
            }
        }
        offset = rowEnd;
    }

    return result;
}

/**
 * Read composite image data (fallback)
 */
function readComposite(buffer, startOffset, width, height, depth, channels, isPsb = false) {
    let offset = startOffset;

    const compression = buffer.readUInt16BE(offset);
    offset += 2;

    const channelData = [];
    const bytesPerChannel = width * height * (depth === 16 ? 2 : 1);
    const countStride = isPsb ? 4 : 2;

    if (compression === 2 || compression === 3) {
        const inflated = zlib.inflateSync(buffer.subarray(offset));
        for (let c = 0; c < Math.min(channels, 3); c++) {
            const slice = inflated.subarray(c * bytesPerChannel, (c + 1) * bytesPerChannel);
            channelData.push(
                compression === 3
                    ? undoHorizontalPrediction(slice, width, height, depth === 16)
                    : slice
            );
        }
        return channelData;
    }

    for (let c = 0; c < Math.min(channels, 3); c++) {
        let channelBytes;

        if (compression === 0) {
            channelBytes = buffer.slice(offset, offset + bytesPerChannel);
            offset += bytesPerChannel;
        } else if (compression === 1) {
            const rowCountsStart = offset;
            const totalRows = height * channels;
            let dataOffset = rowCountsStart + (totalRows * countStride);

            for (let prevC = 0; prevC < c; prevC++) {
                for (let row = 0; row < height; row++) {
                    const rcOff = rowCountsStart + (prevC * height + row) * countStride;
                    dataOffset += isPsb ? buffer.readUInt32BE(rcOff) : buffer.readUInt16BE(rcOff);
                }
            }

            channelBytes = decompressRLEComposite(buffer, rowCountsStart + c * height * countStride, dataOffset, height, bytesPerChannel, isPsb);
        } else {
            throw new Error(`Unsupported PSD composite compression mode: ${compression}`);
        }

        channelData.push(channelBytes);
    }

    return channelData;
}

/**
 * Decompress RLE for composite section
 */
function decompressRLEComposite(buffer, rowCountOffset, dataOffset, numRows, expectedSize, isPsb = false) {
    let offset = dataOffset;
    const countStride = isPsb ? 4 : 2;

    const result = Buffer.alloc(expectedSize);
    let writePos = 0;

    for (let row = 0; row < numRows; row++) {
        const rcOff = rowCountOffset + row * countStride;
        const rowByteCount = isPsb ? buffer.readUInt32BE(rcOff) : buffer.readUInt16BE(rcOff);
        const rowEnd = offset + rowByteCount;

        while (offset < rowEnd && writePos < expectedSize) {
            const header = buffer.readInt8(offset++);

            if (header >= 0) {
                const count = Math.min(header + 1, expectedSize - writePos);
                buffer.copy(result, writePos, offset, offset + count);
                offset += header + 1;
                writePos += count;
            } else if (header !== -128) {
                const count = Math.min(1 - header, expectedSize - writePos);
                const value = buffer[offset++];
                result.fill(value, writePos, writePos + count);
                writePos += count;
            }
        }
        offset = rowEnd;
    }

    return result;
}

module.exports = { readPsd, parseResolutionInfo };
