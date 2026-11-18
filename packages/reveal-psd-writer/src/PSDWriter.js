/**
 * PSDWriter - Minimal PSD file writer for 8-bit Lab documents with fill+mask layers
 *
 * Implements Adobe PSD specification for screen printing color separations.
 * Only supports: 8-bit Lab color mode, solid fill layers with masks.
 *
 * References:
 * - https://www.adobe.com/devnet-apps/photoshop/fileformatashtml/
 * - https://www.fileformat.info/format/psd/egff.htm
 */

const fs = require('fs');
const zlib = require('zlib');
const BinaryWriter = require('./BinaryWriter');
const DescriptorWriter = require('./DescriptorWriter');

const PSD_MAX_DIMENSION = 30000;
const PSD_MAX_FILE_BYTES = 0x7FFFFFFF; // 2 GiB - 1 signed 32-bit PSD ceiling

class PSDWriter {
    constructor(options = {}) {
        // Validate required options
        if (!options.width || !options.height) {
            throw new Error('width and height are required');
        }

        this.width = options.width;
        this.height = options.height;
        this.colorMode = options.colorMode || 'lab';
        this.bitsPerChannel = options.bitsPerChannel || 8;
        this.dpi = options.dpi && options.dpi > 0 ? options.dpi : 300;
        this.xmp = options.xmp || null;
        this.psb = options.psb !== undefined ? options.psb : 'auto'; // 'auto' | true | false
        this._activeIsPsb = false;
        this.layers = [];
        this.nextLayerID = 1;  // Counter for unique layer IDs
        this.thumbnail = null;  // Optional JPEG thumbnail for Resource 1033
        this.compression = options.compression !== undefined ? options.compression : 'rle';  // 'none', 'rle', or 'zip'
        this.flatMode = options.flat || false;  // Flat mode: 3 channels, minimal layers, better QuickLook support
        this.compositePixels = null;  // For flat mode: store composite pixels directly

        // Validate constraints
        if (this.colorMode !== 'lab') {
            throw new Error('Only Lab color mode is currently supported');
        }
        if (this.bitsPerChannel !== 8 && this.bitsPerChannel !== 16) {
            throw new Error('Only 8-bit and 16-bit per channel are supported');
        }
    }

    /**
     * PackBits RLE compression (PSD compression type 1)
     *
     * Encodes a single row of data using the PackBits algorithm.
     * Returns a Buffer with the compressed row data.
     *
     * PackBits encoding:
     * - n = -1 to -127: copy the next byte (-n + 1) times (run of identical bytes)
     * - n = 0 to 127: copy the next (n + 1) bytes verbatim (literal run)
     * - n = -128: NOP (skip)
     *
     * @param {Buffer|Uint8Array} row - Raw row data
     * @returns {Buffer} Compressed row data
     */
    _packBitsEncode(row) {
        const output = [];
        let pos = 0;
        const len = row.length;

        while (pos < len) {
            // Look for runs of identical bytes
            let runStart = pos;
            let runByte = row[pos];
            let runLen = 1;

            while (pos + runLen < len && row[pos + runLen] === runByte && runLen < 128) {
                runLen++;
            }

            if (runLen >= 3) {
                // Emit a run (replicate)
                output.push(-(runLen - 1));  // n = -(count - 1), so -n + 1 = count
                output.push(runByte);
                pos += runLen;
            } else {
                // Look for literal (non-run) sequence
                let literalStart = pos;
                let literalLen = 0;

                while (pos + literalLen < len && literalLen < 128) {
                    // Check if a run of 3+ starts here
                    let byte = row[pos + literalLen];
                    let ahead = 1;
                    while (pos + literalLen + ahead < len &&
                           row[pos + literalLen + ahead] === byte &&
                           ahead < 3) {
                        ahead++;
                    }

                    if (ahead >= 3) {
                        // A run starts here - stop the literal
                        break;
                    }

                    literalLen++;
                }

                if (literalLen === 0) literalLen = 1;

                // Emit a literal
                output.push(literalLen - 1);  // n = count - 1, so n + 1 = count
                for (let i = 0; i < literalLen; i++) {
                    output.push(row[pos + i]);
                }
                pos += literalLen;
            }
        }

        return Buffer.from(output);
    }

    /**
     * Compress a channel using RLE (PackBits) compression
     * Returns the compressed data with row byte counts prefix
     *
     * @param {Buffer|Uint8Array} channelData - Planar channel data (width × height bytes for 8-bit, or width × height × 2 for 16-bit)
     * @param {number} bytesPerPixel - 1 for 8-bit, 2 for 16-bit
     * @returns {Object} { rowByteCounts: Uint16Array, compressedData: Buffer, totalSize: number }
     */
    _compressChannelRLE(channelData, bytesPerPixel) {
        const rowByteCounts = new Uint32Array(this.height);
        const compressedRows = [];

        const rowBytes = this.width * bytesPerPixel;

        for (let y = 0; y < this.height; y++) {
            const rowStart = y * rowBytes;
            const rowEnd = rowStart + rowBytes;
            const row = channelData.slice(rowStart, rowEnd);

            const compressedRow = this._packBitsEncode(row);
            rowByteCounts[y] = compressedRow.length;
            compressedRows.push(compressedRow);
        }

        const compressedData = Buffer.concat(compressedRows);
        const countBytesPerRow = this._activeIsPsb ? 4 : 2;
        // Total size: 2 (compression type) + height*countBytesPerRow + compressed data
        const totalSize = 2 + (this.height * countBytesPerRow) + compressedData.length;

        return {
            rowByteCounts,
            compressedData,
            totalSize
        };
    }

    /**
     * Compress a planar channel using ZIP (compression=2 for 8-bit, compression=3
     * horizontal-delta prediction for 16-bit). Matches Photoshop's native 16-bit
     * layer/mask compression without PackBits uint16 scanline length limits.
     */
    _compressChannelZipSync(channelData, width, height, bytesPerPixel) {
        if (bytesPerPixel === 2) {
            const delta = Buffer.allocUnsafe(width * height * 2);
            const rowStride = width * 2;
            for (let y = 0; y < height; y++) {
                const rowOff = y * rowStride;
                let prev = channelData.readUInt16BE(rowOff);
                delta.writeUInt16BE(prev, rowOff);
                for (let x = 1; x < width; x++) {
                    const off = rowOff + x * 2;
                    const cur = channelData.readUInt16BE(off);
                    delta.writeUInt16BE((cur - prev) & 0xFFFF, off);
                    prev = cur;
                }
            }
            const compressedData = zlib.deflateSync(delta);
            return { zipCompression: 3, compressedData, totalSize: 2 + compressedData.length };
        }
        const compressedData = zlib.deflateSync(channelData);
        return { zipCompression: 2, compressedData, totalSize: 2 + compressedData.length };
    }

    /**
     * Compress an 8-bit or 16-bit mask into 16-bit ZIP-predicted format (compression=3)
     * in bounded row batches so gigapixel masks never allocate a multi-GB buffer.
     */
    async _compressMask16ZipStream(mask, maskIs8bit) {
        const width = this.width;
        const height = this.height;
        const rowStride = width * 2;
        const batchRows = Math.max(1, Math.min(256, Math.floor((8 * 1024 * 1024) / Math.max(rowStride, 1))));
        const deflater = zlib.createDeflate();
        const chunks = [];
        deflater.on('data', (c) => chunks.push(c));
        const done = new Promise((resolve, reject) => {
            deflater.on('end', resolve);
            deflater.on('error', reject);
        });

        for (let y0 = 0; y0 < height; y0 += batchRows) {
            const rows = Math.min(batchRows, height - y0);
            const deltaBatch = Buffer.allocUnsafe(rows * rowStride);
            for (let r = 0; r < rows; r++) {
                const y = y0 + r;
                const dstRow = r * rowStride;
                if (maskIs8bit) {
                    const srcRow = y * width;
                    let prev = mask[srcRow] * 257;
                    deltaBatch.writeUInt16BE(prev, dstRow);
                    for (let x = 1; x < width; x++) {
                        const cur = mask[srcRow + x] * 257;
                        deltaBatch.writeUInt16BE((cur - prev) & 0xFFFF, dstRow + x * 2);
                        prev = cur;
                    }
                } else {
                    const srcRow = y * rowStride;
                    let prev = (mask[srcRow] << 8) | mask[srcRow + 1];
                    deltaBatch.writeUInt16BE(prev, dstRow);
                    for (let x = 1; x < width; x++) {
                        const off = srcRow + x * 2;
                        const cur = (mask[off] << 8) | mask[off + 1];
                        deltaBatch.writeUInt16BE((cur - prev) & 0xFFFF, dstRow + x * 2);
                        prev = cur;
                    }
                }
            }
            if (!deflater.write(deltaBatch)) {
                await new Promise((resolve, reject) => {
                    const onDrain = () => { deflater.removeListener('error', onErr); resolve(); };
                    const onErr = (err) => { deflater.removeListener('drain', onDrain); reject(err); };
                    deflater.once('drain', onDrain);
                    deflater.once('error', onErr);
                });
            }
        }
        deflater.end();
        await done;
        const compressedData = Buffer.concat(chunks);
        return { zipCompression: 3, compressedData, totalSize: 2 + compressedData.length };
    }

    /**
     * Pre-compute compressed channel data for all layers
     * This is needed because layer records must contain channel sizes before the data is written
     */
    _prepareLayerChannelData() {
        const pixelCount = this.width * this.height;
        const bytesPerPixel = this.bitsPerChannel === 16 ? 2 : 1;
        const useRLE = this.compression === 'rle';
        const useZIP = this.compression === 'zip';

        for (const layer of this.layers) {
            if (layer._channelDataPrepared) {
                const countBytesPerRow = this._activeIsPsb ? 4 : 2;
                for (const ch of layer._channelData) {
                    if (ch.rowByteCounts) {
                        ch.totalSize = 2 + (this.height * countBytesPerRow) + ch.compressedData.length;
                    }
                }
                continue;
            }
            const isPixelLayer = layer.type === 'pixel';
            layer._channelData = [];

            if (this.bitsPerChannel === 16) {
                if (isPixelLayer) {
                    // Build planar channel buffers for pixel layer
                    const transparency = Buffer.alloc(pixelCount * 2);
                    const L_channel = Buffer.alloc(pixelCount * 2);
                    const a_channel = Buffer.alloc(pixelCount * 2);
                    const b_channel = Buffer.alloc(pixelCount * 2);

                    if (layer.pixels16bit) {
                        for (let i = 0; i < pixelCount; i++) {
                            transparency.writeUInt16BE(65535, i * 2);
                            L_channel[i * 2] = layer.pixels[i * 6];
                            L_channel[i * 2 + 1] = layer.pixels[i * 6 + 1];
                            a_channel[i * 2] = layer.pixels[i * 6 + 2];
                            a_channel[i * 2 + 1] = layer.pixels[i * 6 + 3];
                            b_channel[i * 2] = layer.pixels[i * 6 + 4];
                            b_channel[i * 2 + 1] = layer.pixels[i * 6 + 5];
                        }
                    } else {
                        for (let i = 0; i < pixelCount; i++) {
                            transparency.writeUInt16BE(65535, i * 2);
                            L_channel.writeUInt16BE(Math.round((layer.pixels[i * 3] / 255) * 65535), i * 2);
                            a_channel.writeUInt16BE(Math.round((layer.pixels[i * 3 + 1] / 255) * 65535), i * 2);
                            b_channel.writeUInt16BE(Math.round((layer.pixels[i * 3 + 2] / 255) * 65535), i * 2);
                        }
                    }

                    if (useZIP) {
                        layer._channelData.push(this._compressChannelZipSync(transparency, this.width, this.height, 2));
                        layer._channelData.push(this._compressChannelZipSync(L_channel, this.width, this.height, 2));
                        layer._channelData.push(this._compressChannelZipSync(a_channel, this.width, this.height, 2));
                        layer._channelData.push(this._compressChannelZipSync(b_channel, this.width, this.height, 2));
                    } else if (useRLE) {
                        layer._channelData.push(this._compressChannelRLE(transparency, 2));
                        layer._channelData.push(this._compressChannelRLE(L_channel, 2));
                        layer._channelData.push(this._compressChannelRLE(a_channel, 2));
                        layer._channelData.push(this._compressChannelRLE(b_channel, 2));
                    } else {
                        layer._channelData.push({ totalSize: 2 + transparency.length, raw: transparency });
                        layer._channelData.push({ totalSize: 2 + L_channel.length, raw: L_channel });
                        layer._channelData.push({ totalSize: 2 + a_channel.length, raw: a_channel });
                        layer._channelData.push({ totalSize: 2 + b_channel.length, raw: b_channel });
                    }
                } else {
                    // 16-bit fill layer: transparency/L/a/b have no pixel data (size 2 each)
                    layer._channelData.push({ totalSize: 2, empty: true });
                    layer._channelData.push({ totalSize: 2, empty: true });
                    layer._channelData.push({ totalSize: 2, empty: true });
                    layer._channelData.push({ totalSize: 2, empty: true });

                    if (useZIP) {
                        // Compute 16-bit delta directly row-by-row without keeping an extra mask16 copy
                        const rowStride = this.width * 2;
                        const delta = Buffer.allocUnsafe(pixelCount * 2);
                        const maskSrc = layer.mask;
                        if (layer.maskIs8bit) {
                            for (let y = 0; y < this.height; y++) {
                                const srcRow = y * this.width;
                                const dstRow = y * rowStride;
                                let prev = maskSrc[srcRow] * 257;
                                delta.writeUInt16BE(prev, dstRow);
                                for (let x = 1; x < this.width; x++) {
                                    const cur = maskSrc[srcRow + x] * 257;
                                    delta.writeUInt16BE((cur - prev) & 0xFFFF, dstRow + x * 2);
                                    prev = cur;
                                }
                            }
                        } else {
                            for (let y = 0; y < this.height; y++) {
                                const rowOff = y * rowStride;
                                let prev = (maskSrc[rowOff] << 8) | maskSrc[rowOff + 1];
                                delta.writeUInt16BE(prev, rowOff);
                                for (let x = 1; x < this.width; x++) {
                                    const off = rowOff + x * 2;
                                    const cur = (maskSrc[off] << 8) | maskSrc[off + 1];
                                    delta.writeUInt16BE((cur - prev) & 0xFFFF, off);
                                    prev = cur;
                                }
                            }
                        }
                        const compressedData = zlib.deflateSync(delta);
                        layer.mask = null;
                        layer._channelData.push({ zipCompression: 3, compressedData, totalSize: 2 + compressedData.length });
                    } else {
                        let maskData = layer.mask;
                        if (layer.maskIs8bit) {
                            const mask16 = Buffer.alloc(pixelCount * 2);
                            for (let i = 0; i < pixelCount; i++) {
                                mask16.writeUInt16BE(maskData[i] * 257, i * 2);
                            }
                            maskData = mask16;
                            layer.mask = null;
                        }
                        if (useRLE) {
                            layer._channelData.push(this._compressChannelRLE(maskData, 2));
                        } else {
                            layer._channelData.push({ totalSize: 2 + maskData.length, raw: maskData });
                        }
                    }
                }
            } else {
                // 8-bit mode
                if (isPixelLayer) {
                    const transparency = Buffer.alloc(pixelCount, 255);
                    const L_channel = Buffer.alloc(pixelCount);
                    const a_channel = Buffer.alloc(pixelCount);
                    const b_channel = Buffer.alloc(pixelCount);

                    for (let i = 0; i < pixelCount; i++) {
                        L_channel[i] = layer.pixels[i * 3];
                        a_channel[i] = layer.pixels[i * 3 + 1];
                        b_channel[i] = layer.pixels[i * 3 + 2];
                    }

                    if (useZIP) {
                        layer._channelData.push(this._compressChannelZipSync(transparency, this.width, this.height, 1));
                        layer._channelData.push(this._compressChannelZipSync(L_channel, this.width, this.height, 1));
                        layer._channelData.push(this._compressChannelZipSync(a_channel, this.width, this.height, 1));
                        layer._channelData.push(this._compressChannelZipSync(b_channel, this.width, this.height, 1));
                    } else if (useRLE) {
                        layer._channelData.push(this._compressChannelRLE(transparency, 1));
                        layer._channelData.push(this._compressChannelRLE(L_channel, 1));
                        layer._channelData.push(this._compressChannelRLE(a_channel, 1));
                        layer._channelData.push(this._compressChannelRLE(b_channel, 1));
                    } else {
                        layer._channelData.push({ totalSize: 2 + transparency.length, raw: transparency });
                        layer._channelData.push({ totalSize: 2 + L_channel.length, raw: L_channel });
                        layer._channelData.push({ totalSize: 2 + a_channel.length, raw: a_channel });
                        layer._channelData.push({ totalSize: 2 + b_channel.length, raw: b_channel });
                    }
                } else {
                    const clamp8 = (v) => Math.max(0, Math.min(255, Math.round(v)));
                    const transparency = Buffer.alloc(pixelCount, 255);
                    const L_channel = Buffer.alloc(pixelCount, clamp8((layer.color.L / 100) * 255));
                    const a_channel = Buffer.alloc(pixelCount, clamp8(layer.color.a + 128));
                    const b_channel = Buffer.alloc(pixelCount, clamp8(layer.color.b + 128));

                    if (useZIP) {
                        layer._channelData.push(this._compressChannelZipSync(transparency, this.width, this.height, 1));
                        layer._channelData.push(this._compressChannelZipSync(L_channel, this.width, this.height, 1));
                        layer._channelData.push(this._compressChannelZipSync(a_channel, this.width, this.height, 1));
                        layer._channelData.push(this._compressChannelZipSync(b_channel, this.width, this.height, 1));
                        layer._channelData.push(this._compressChannelZipSync(layer.mask, this.width, this.height, 1));
                    } else if (useRLE) {
                        layer._channelData.push(this._compressChannelRLE(transparency, 1));
                        layer._channelData.push(this._compressChannelRLE(L_channel, 1));
                        layer._channelData.push(this._compressChannelRLE(a_channel, 1));
                        layer._channelData.push(this._compressChannelRLE(b_channel, 1));
                        layer._channelData.push(this._compressChannelRLE(layer.mask, 1));
                    } else {
                        layer._channelData.push({ totalSize: 2 + transparency.length, raw: transparency });
                        layer._channelData.push({ totalSize: 2 + L_channel.length, raw: L_channel });
                        layer._channelData.push({ totalSize: 2 + a_channel.length, raw: a_channel });
                        layer._channelData.push({ totalSize: 2 + b_channel.length, raw: b_channel });
                        layer._channelData.push({ totalSize: 2 + layer.mask.length, raw: layer.mask });
                    }
                }
            }
            layer._channelDataPrepared = true;
        }
    }

    /**
     * Add a solid color fill layer with mask
     *
     * @param {Object} options - Layer options
     * @param {string} options.name - Layer name
     * @param {Object} options.color - Lab color { L, a, b }
     * @param {Uint8Array} options.mask - Layer mask (8-bit: width×height bytes, 16-bit: width×height×2 bytes)
     */
    addFillLayer(options) {
        if (!options.name) {
            throw new Error('Layer name is required');
        }
        if (!options.color || typeof options.color.L === 'undefined') {
            throw new Error('Lab color is required');
        }
        // Validate mask size: 8-bit (1 byte/pixel) or 16-bit (2 bytes/pixel)
        const pixelCount = this.width * this.height;
        const expectedSize8 = pixelCount;
        const expectedSize16 = pixelCount * 2;

        if (!options.mask) {
            throw new Error('Mask is required');
        }
        if (options.mask.length !== expectedSize8 && options.mask.length !== expectedSize16) {
            throw new Error(`Mask must be ${expectedSize8} bytes (8-bit) or ${expectedSize16} bytes (16-bit)`);
        }

        // Store mask by reference — 8→16 conversion deferred to write time
        const mask = options.mask;
        const maskIs8bit = (mask.length === expectedSize8);

        this.layers.push({
            id: this.nextLayerID++,
            name: options.name,
            type: 'fill',
            color: options.color,
            mask: mask,
            maskIs8bit: maskIs8bit
        });
    }

    /**
     * Add a pixel layer with actual Lab image data
     *
     * @param {Object} options - Layer options
     * @param {string} options.name - Layer name
     * @param {Uint8Array} options.pixels - Lab pixel data (3 bytes per pixel: L, a, b in byte encoding)
     * @param {boolean} [options.visible=true] - Layer visibility
     */
    addPixelLayer(options) {
        if (!options.name) {
            throw new Error('Layer name is required');
        }
        if (!options.pixels) {
            throw new Error('Pixel data is required');
        }

        const pixelCount = this.width * this.height;
        const expectedSize8 = pixelCount * 3;  // L, a, b (8-bit encoding)
        const expectedSize16 = pixelCount * 6; // L, a, b (native 16-bit: 2 bytes each)

        // Detect pixel format: 8-bit encoding (3 bytes) or native 16-bit (6 bytes)
        let pixels16bit = null;
        if (options.pixels.length === expectedSize16 && this.bitsPerChannel === 16) {
            // Native 16-bit format: store directly
            pixels16bit = Buffer.from(options.pixels);
        } else if (options.pixels.length === expectedSize8) {
            // 8-bit encoding: will be scaled to 16-bit during write if needed
        } else {
            throw new Error(
                `Pixel data must be ${expectedSize8} bytes (${this.width}×${this.height}×3 8-bit) ` +
                `or ${expectedSize16} bytes (${this.width}×${this.height}×6 native 16-bit), ` +
                `got ${options.pixels.length} bytes`
            );
        }

        // Accept buffer/view by reference to avoid copying large pixel data
        const pixelBuf = pixels16bit || (
            Buffer.isBuffer(options.pixels)
                ? options.pixels
                : (ArrayBuffer.isView(options.pixels)
                    ? Buffer.from(options.pixels.buffer, options.pixels.byteOffset, options.pixels.byteLength)
                    : Buffer.from(options.pixels))
        );
        this.layers.push({
            id: this.nextLayerID++,
            name: options.name,
            type: 'pixel',
            pixels: pixelBuf,
            pixels16bit: pixels16bit !== null,  // Flag indicating native 16-bit format
            visible: options.visible !== undefined ? options.visible : true
        });
    }

    /**
     * Set thumbnail for Resource 1033 (Adobe dialogs) and Finder preview
     *
     * @param {Object} options - Thumbnail options
     * @param {Buffer} options.jpegData - JPEG-encoded thumbnail image (RGB)
     * @param {number} options.width - Thumbnail width in pixels
     * @param {number} options.height - Thumbnail height in pixels
     */
    setThumbnail(options) {
        if (!options.jpegData || !options.width || !options.height) {
            throw new Error('jpegData, width, and height are required');
        }
        this.thumbnail = {
            jpegData: Buffer.from(options.jpegData),
            width: options.width,
            height: options.height
        };
    }

    /**
     * Set composite pixels for flat mode (no layers, just merged image)
     * This creates PSDs that work well with QuickLook.
     *
     * @param {Uint8Array} pixels - Lab pixel data (3 bytes per pixel: L, a, b in byte encoding)
     */
    setComposite(pixels) {
        const expectedSize = this.width * this.height * 3;
        if (pixels.length !== expectedSize) {
            throw new Error(`Composite must be ${expectedSize} bytes (${this.width}×${this.height}×3), got ${pixels.length}`);
        }
        // Accept buffer/view by reference to avoid copying large data
        this.compositePixels = Buffer.isBuffer(pixels)
            ? pixels
            : (ArrayBuffer.isView(pixels)
                ? Buffer.from(pixels.buffer, pixels.byteOffset, pixels.byteLength)
                : Buffer.from(pixels));
    }

    /**
     * Set composite pixels in native 16-bit Lab encoding.
     * Use this for 16-bit PSD files to avoid 8→16 upscaling loss.
     *
     * @param {Buffer} pixels - 16-bit Lab pixel data (6 bytes per pixel: L, a, b as big-endian uint16)
     */
    setComposite16(pixels) {
        const expectedSize = this.width * this.height * 6;
        if (pixels.length !== expectedSize) {
            throw new Error(`Composite16 must be ${expectedSize} bytes (${this.width}×${this.height}×6), got ${pixels.length}`);
        }
        this.compositePixels = Buffer.from(pixels);
        this.compositePixels16bit = true;
    }

    _validateWriteReady() {
        if (!this.compositePixels) {
            throw new Error(
                'PSDWriter: setComposite() must be called before write(). ' +
                'Without composite data, QuickLook shows a blank preview.'
            );
        }
        if (!this.thumbnail) {
            throw new Error(
                'PSDWriter: setThumbnail() must be called before write(). ' +
                'Without a thumbnail, Finder shows a generic file icon.'
            );
        }
        if (this.layers.length === 0 && !this.flatMode) {
            throw new Error(
                'PSDWriter: at least one layer (addFillLayer or addPixelLayer) is required. ' +
                'Use { flat: true } for layerless composite-only PSDs.'
            );
        }
    }

    /**
     * Encode Section 5 (merged composite + extra opaque alpha channels) as PackBits RLE
     * directly row-by-row from compositePixels without allocating full-canvas planar buffers,
     * and reusing a single encoded row across all opaque alpha scanlines.
     */
    _encodeSection5RleRows() {
        const width = this.width;
        const height = this.height;
        const extraAlphaCount = this.layers.length > 0 ? Math.min(this.layers.length, 4) : 0;
        const pixelLayer = this.compositePixels ? null : this.layers.find(l => l.type === 'pixel');
        const pixelSource = this.compositePixels || (pixelLayer ? pixelLayer.pixels : null);
        const compositeIs16bit = (pixelLayer && pixelLayer.pixels16bit) || (this.compositePixels && this.compositePixels16bit);

        const channelRows = []; // Array of { counts: Uint32Array, rows: Buffer[], sharedRow?: Buffer }
        let maxRowBytes = 0;
        let totalCompressedPayload = 0;

        if (this.bitsPerChannel === 16) {
            const rowBuf = Buffer.allocUnsafe(width * 2);
            for (let ch = 0; ch < 3; ch++) {
                const counts = new Uint32Array(height);
                const rows = new Array(height);
                const neutralVal = ch === 0 ? 65535 : 32768;
                for (let y = 0; y < height; y++) {
                    if (pixelSource) {
                        if (compositeIs16bit) {
                            const srcRow = y * width * 6 + ch * 2;
                            for (let x = 0; x < width; x++) {
                                rowBuf[x * 2] = pixelSource[srcRow + x * 6];
                                rowBuf[x * 2 + 1] = pixelSource[srcRow + x * 6 + 1];
                            }
                        } else {
                            const srcRow = y * width * 3 + ch;
                            for (let x = 0; x < width; x++) {
                                const v = pixelSource[srcRow + x * 3];
                                rowBuf[x * 2] = v;
                                rowBuf[x * 2 + 1] = v; // v * 257
                            }
                        }
                    } else {
                        for (let x = 0; x < width; x++) {
                            rowBuf.writeUInt16BE(neutralVal, x * 2);
                        }
                    }
                    const enc = this._packBitsEncode(rowBuf);
                    rows[y] = enc;
                    counts[y] = enc.length;
                    totalCompressedPayload += enc.length;
                    if (enc.length > maxRowBytes) maxRowBytes = enc.length;
                }
                channelRows.push({ counts, rows });
            }

            if (extraAlphaCount > 0) {
                rowBuf.fill(0xFF); // 65535 opaque
                const encAlphaRow = this._packBitsEncode(rowBuf);
                if (encAlphaRow.length > maxRowBytes) maxRowBytes = encAlphaRow.length;
                const alphaCounts = new Uint32Array(height).fill(encAlphaRow.length);
                for (let a = 0; a < extraAlphaCount; a++) {
                    totalCompressedPayload += encAlphaRow.length * height;
                    channelRows.push({ counts: alphaCounts, sharedRow: encAlphaRow });
                }
            }
        } else {
            const rowBuf = Buffer.allocUnsafe(width);
            for (let ch = 0; ch < 3; ch++) {
                const counts = new Uint32Array(height);
                const rows = new Array(height);
                for (let y = 0; y < height; y++) {
                    if (pixelSource) {
                        const srcRow = y * width * 3 + ch;
                        for (let x = 0; x < width; x++) {
                            rowBuf[x] = pixelSource[srcRow + x * 3];
                        }
                    } else {
                        rowBuf.fill(128);
                    }
                    const enc = this._packBitsEncode(rowBuf);
                    rows[y] = enc;
                    counts[y] = enc.length;
                    totalCompressedPayload += enc.length;
                    if (enc.length > maxRowBytes) maxRowBytes = enc.length;
                }
                channelRows.push({ counts, rows });
            }

            if (extraAlphaCount > 0) {
                rowBuf.fill(255);
                const encAlphaRow = this._packBitsEncode(rowBuf);
                if (encAlphaRow.length > maxRowBytes) maxRowBytes = encAlphaRow.length;
                const alphaCounts = new Uint32Array(height).fill(encAlphaRow.length);
                for (let a = 0; a < extraAlphaCount; a++) {
                    totalCompressedPayload += encAlphaRow.length * height;
                    channelRows.push({ counts: alphaCounts, sharedRow: encAlphaRow });
                }
            }
        }

        return { channelRows, maxRowBytes, totalCompressedPayload };
    }

    _determinePsbMode(sec5RleInfo) {
        if (this.psb === true) return true;
        if (this.psb === false) return false;
        if (this.width > PSD_MAX_DIMENSION || this.height > PSD_MAX_DIMENSION) return true;
        if (sec5RleInfo && sec5RleInfo.maxRowBytes > 65535) return true;

        let layerBytes = 1024 +
            (this.thumbnail ? 38 + this.thumbnail.jpegData.length : 0) +
            (this.xmp ? 12 + (Buffer.isBuffer(this.xmp) ? this.xmp.length : Buffer.byteLength(String(this.xmp), 'utf8')) : 0);
        for (const lyr of this.layers) {
            if (lyr._channelData) {
                for (const ch of lyr._channelData) {
                    layerBytes += ch.totalSize;
                    if (ch.rowByteCounts) {
                        for (let y = 0; y < ch.rowByteCounts.length; y++) {
                            if (ch.rowByteCounts[y] > 65535) return true;
                        }
                    }
                }
            }
        }
        const extraAlphaCount = this.layers.length > 0 ? Math.min(this.layers.length, 4) : 0;
        const totalChannels = 3 + extraAlphaCount;
        const bytesPerSample = this.bitsPerChannel === 16 ? 2 : 1;
        const sec5Bytes = sec5RleInfo
            ? 2 + totalChannels * this.height * 2 + sec5RleInfo.totalCompressedPayload
            : 2 + totalChannels * this.width * this.height * bytesPerSample;

        return (layerBytes + sec5Bytes + 65536) > PSD_MAX_FILE_BYTES;
    }

    /**
     * Write complete PSD/PSB file in memory and return a Buffer.
     * For monumental (> 100 MP) images, prefer `await writer.writeToFile(filePath)`
     * which streams directly to disk without a contiguous Buffer allocation.
     *
     * @returns {Buffer} Complete PSD/PSB file data
     */
    write() {
        this._validateWriteReady();

        // macOS ImageIO / QuickLook cannot decode RLE Section 5 in Lab PSDs (drops both
        // Finder icon and Spacebar preview). When compression === 'zip', keep Section 4
        // ZIP-compressed while leaving Section 5 uncompressed on .psd; only RLE-encode
        // Section 5 if compression === 'rle' explicitly or the file promotes to .psb.
        let sec5RleInfo = this.compression === 'rle' ? this._encodeSection5RleRows() : null;

        this._activeIsPsb = this.psb === true || (this.psb === 'auto' && (this.width > PSD_MAX_DIMENSION || this.height > PSD_MAX_DIMENSION));
        if (!this.flatMode) {
            this._prepareLayerChannelData();
        }
        const needPsb = this._determinePsbMode(sec5RleInfo);
        if (needPsb !== this._activeIsPsb) {
            this._activeIsPsb = needPsb;
            if (!this.flatMode) {
                this._prepareLayerChannelData();
            }
        }
        if (this._activeIsPsb && this.compression === 'zip' && !sec5RleInfo) {
            sec5RleInfo = this._encodeSection5RleRows();
        }

        const writer = new BinaryWriter();
        this._writeHeader(writer);
        this._writeColorModeData(writer);
        this._writeImageResources(writer);
        this._writeLayerAndMaskInfo(writer);
        this._writeImageData(writer, sec5RleInfo);

        return writer.toBuffer();
    }

    /**
     * Stream complete PSD/PSB file directly to `filePath` without concatenating
     * a giant Buffer in memory (prevents > 2 GB / > 4 GB Buffer & PSD ceiling crashes).
     *
     * @param {string} filePath
     * @returns {Promise<number>} Total file size in bytes
     */
    async writeToFile(filePath) {
        this._validateWriteReady();

        // Stream-compress 16-bit ZIP masks in bounded row batches when compression === 'zip'
        if (!this.flatMode && this.compression === 'zip' && this.bitsPerChannel === 16) {
            for (const layer of this.layers) {
                if (layer.type !== 'pixel' && !layer._channelDataPrepared) {
                    layer._channelData = [
                        { totalSize: 2, empty: true },
                        { totalSize: 2, empty: true },
                        { totalSize: 2, empty: true },
                        { totalSize: 2, empty: true },
                        await this._compressMask16ZipStream(layer.mask, layer.maskIs8bit)
                    ];
                    layer.mask = null;
                    layer._channelDataPrepared = true;
                }
            }
        }

        // macOS ImageIO / QuickLook cannot decode RLE Section 5 in Lab PSDs (drops both
        // Finder icon and Spacebar preview). When compression === 'zip', keep Section 4
        // ZIP-compressed while leaving Section 5 uncompressed on .psd; only RLE-encode
        // Section 5 if compression === 'rle' explicitly or the file promotes to .psb.
        let sec5RleInfo = this.compression === 'rle' ? this._encodeSection5RleRows() : null;

        this._activeIsPsb = this.psb === true || (this.psb === 'auto' && (this.width > PSD_MAX_DIMENSION || this.height > PSD_MAX_DIMENSION));
        if (!this.flatMode) {
            this._prepareLayerChannelData();
        }
        const needPsb = this._determinePsbMode(sec5RleInfo);
        if (needPsb !== this._activeIsPsb) {
            this._activeIsPsb = needPsb;
            if (!this.flatMode) {
                this._prepareLayerChannelData();
            }
        }
        if (this._activeIsPsb && this.compression === 'zip' && !sec5RleInfo) {
            sec5RleInfo = this._encodeSection5RleRows();
        }

        const headerWriter = new BinaryWriter();
        this._writeHeader(headerWriter);
        this._writeColorModeData(headerWriter);
        this._writeImageResources(headerWriter);
        this._writeLayerAndMaskInfo(headerWriter);

        const fd = fs.openSync(filePath, 'w');
        let totalWritten = 0;
        try {
            totalWritten += headerWriter.writeToFd(fd);
            totalWritten += this._streamImageDataToFd(fd, sec5RleInfo);
        } finally {
            fs.closeSync(fd);
        }
        return totalWritten;
    }

    /**
     * Section 1: File Header (26 bytes)
     */
    _writeHeader(writer) {
        writer.writeString('8BPS');  // Signature
        writer.writeUint16(this._activeIsPsb ? 2 : 1); // 1 = PSD, 2 = PSB (Large Document Format)

        // Reserved: 6 bytes of zeros
        for (let i = 0; i < 6; i++) {
            writer.writeUint8(0);
        }

        const extraAlphaCount = this.layers.length > 0 ? Math.min(this.layers.length, 4) : 0;
        const channelCount = 3 + extraAlphaCount;
        writer.writeUint16(channelCount);
        writer.writeUint32(this.height);
        writer.writeUint32(this.width);
        writer.writeUint16(this.bitsPerChannel);  // Depth
        writer.writeUint16(9);        // Mode: 9 = Lab
    }

    /**
     * Section 2: Color Mode Data
     *
     * For Lab mode, this section is empty (just length field = 0)
     */
    _writeColorModeData(writer) {
        writer.writeUint32(0);  // Length = 0 for Lab mode
    }

    /**
     * Section 3: Image Resources
     *
     * Write resolution info (required by Photoshop)
     */
    _writeImageResources(writer) {
        const startPos = writer.tell();
        const updateLength = writer.reserveUint32();

        // Resource 1005: ResolutionInfo
        writer.writeString('8BIM');     // Signature
        writer.writeUint16(1005);       // ID: ResolutionInfo
        writer.writeUint8(0);           // Name length (0 = no name)
        writer.writeUint8(0);           // Padding

        // Data length: 16 bytes
        writer.writeUint32(16);

        // Resolution: fixed-point 16.16 format
        const fixedDpi = Math.round(this.dpi * 65536) >>> 0;
        // Horizontal resolution
        writer.writeUint32(fixedDpi);
        writer.writeUint16(1);          // Unit: 1 = pixels/inch
        writer.writeUint16(1);          // Width unit: 1 = inches

        // Vertical resolution
        writer.writeUint32(fixedDpi);
        writer.writeUint16(1);          // Unit: 1 = pixels/inch
        writer.writeUint16(1);          // Height unit: 1 = inches

        // Resource 1077: DisplayInfo (copy exact format from reference 16-bit file)
        writer.writeString('8BIM');     // Signature
        writer.writeUint16(1077);       // ID: DisplayInfo
        writer.writeUint8(0);           // Name length
        writer.writeUint8(0);           // Padding
        writer.writeUint32(56);         // Data length

        // Write exact DisplayInfo structure from reference (56 bytes)
        const displayInfo = Buffer.from(
            '000000010000ffff0000000000000064' +
            '010000ffff0000000000000032' +
            '010000ffff0000000000000032' +
            '010000ffff000000000000003201',
            'hex'
        );
        writer.writeBytes(displayInfo);

        // Resource 1060: XMP Metadata (optional separation manifest)
        if (this.xmp) {
            const xmpBuf = Buffer.isBuffer(this.xmp) ? this.xmp : Buffer.from(String(this.xmp), 'utf8');
            writer.writeString('8BIM');
            writer.writeUint16(1060);
            writer.writeUint8(0);
            writer.writeUint8(0);
            writer.writeUint32(xmpBuf.length);
            writer.writeBytes(xmpBuf);
            if (xmpBuf.length % 2 !== 0) {
                writer.writeUint8(0);
            }
        }

        // Resource 1033: Thumbnail (JPEG) - for Adobe dialogs and Finder preview
        if (this.thumbnail) {
            this._writeThumbnailResource(writer);
        }

        // Update section length
        const length = writer.tell() - startPos - 4;
        updateLength(length);
    }

    /**
     * Write Resource 1033: Thumbnail Resource
     *
     * Format: 28-byte header + JPEG data
     * This provides thumbnails for Adobe "Open" dialogs and macOS Finder
     */
    _writeThumbnailResource(writer) {
        const { jpegData, width, height } = this.thumbnail;

        // Build 28-byte thumbnail header
        const header = Buffer.alloc(28);
        const headerView = new DataView(header.buffer);

        // Format: 1 = kJpegRGB
        headerView.setUint32(0, 1, false);
        // Width & Height
        headerView.setUint32(4, width, false);
        headerView.setUint32(8, height, false);
        // WidthBytes: Padded row stride (width * 3 bytes RGB, padded to 4-byte boundary)
        const widthBytes = Math.floor((width * 24 + 31) / 32) * 4;
        headerView.setUint32(12, widthBytes, false);
        // Total Size (uncompressed RGB data size)
        headerView.setUint32(16, widthBytes * height, false);
        // Compressed Size (JPEG size)
        headerView.setUint32(20, jpegData.length, false);
        // BPP (24 = RGB) and Planes (1)
        headerView.setUint16(24, 24, false);
        headerView.setUint16(26, 1, false);

        // Total resource data = header + JPEG
        const resourceData = Buffer.concat([header, jpegData]);

        // Write 8BIM resource block
        writer.writeString('8BIM');     // Signature
        writer.writeUint16(1036);       // ID: Thumbnail Resource (working PS files use 1036)
        writer.writeUint8(0);           // Name length (0 = no name)
        writer.writeUint8(0);           // Padding

        // Data length
        writer.writeUint32(resourceData.length);

        // Resource data (header + JPEG)
        writer.writeBytes(resourceData);

        // Pad to even length if necessary
        if (resourceData.length % 2 !== 0) {
            writer.writeUint8(0);
        }
    }

    /**
     * Section 4: Layer and Mask Information
     *
     * This is the most complex section, containing all layer data
     */
    _writeLayerAndMaskInfo(writer) {
        const isPsb = this._activeIsPsb;
        const lenFieldSize = isPsb ? 8 : 4;
        const startPos = writer.tell();
        const updateSectionLength = isPsb ? writer.reserveUint64() : writer.reserveUint32();

        if (this.flatMode) {
            if (isPsb) writer.writeUint64(0); else writer.writeUint32(0);
            writer.writeUint32(0);  // Global layer mask length = 0 (always 4 bytes)
        } else if (this.bitsPerChannel === 16) {
            if (isPsb) writer.writeUint64(0); else writer.writeUint32(0);  // Layer info length = 0
            writer.writeUint32(0);  // Global mask length = 0 (always 4 bytes)

            // Mt16 block (empty marker; 8-byte length in PSB)
            writer.writeString('8BIM');
            writer.writeString('Mt16');
            if (isPsb) writer.writeUint64(0); else writer.writeUint32(0);

            // Lr16 block with actual layer data
            this._writeLr16Block(writer);

            // Global layer mask info (LMsk block) - required for 16-bit files
            this._writeGlobalLayerMask(writer);
        } else {
            // 8-bit format: traditional layer info section
            this._writeLayerInfo(writer);
            writer.writeUint32(0);  // Global mask length = 0
        }

        const sectionLength = writer.tell() - startPos - lenFieldSize;
        updateSectionLength(sectionLength);
    }

    /**
     * Write Lr16 block (16-bit layer data) directly without a duplicate buffer copy.
     */
    _writeLr16Block(writer) {
        const isPsb = this._activeIsPsb;
        const lenFieldSize = isPsb ? 8 : 4;
        writer.writeString('8BIM');
        writer.writeString('Lr16');

        this._prepareLayerChannelData();

        const lr16LenStart = writer.tell();
        const updateLr16Len = isPsb ? writer.reserveUint64() : writer.reserveUint32();

        writer.writeInt16(-this.layers.length);

        for (const layer of this.layers) {
            this._writeLayerRecord(writer, layer);
        }

        for (const layer of this.layers) {
            this._writeLayerChannelData(writer, layer);
        }

        const lr16ByteLen = writer.tell() - lr16LenStart - lenFieldSize;
        updateLr16Len(lr16ByteLen);

        const padding = (4 - (lr16ByteLen % 4)) % 4;
        for (let i = 0; i < padding; i++) {
            writer.writeUint8(0);
        }
    }

    /**
     * Write global layer mask info block (LMsk) for 16-bit files
     */
    _writeGlobalLayerMask(writer) {
        writer.writeString('8BIM');
        writer.writeString('LMsk');
        if (this._activeIsPsb) writer.writeUint64(14); else writer.writeUint32(14);

        writer.writeUint16(0);
        writer.writeUint16(0xFFFF);
        writer.writeUint16(0);
        writer.writeUint16(0);
        writer.writeUint16(0);
        writer.writeUint16(50);
        writer.writeUint8(128);
        writer.writeUint8(0);

        // Pad 14-byte payload to 4-byte boundary (+2 bytes)
        writer.writeUint8(0);
        writer.writeUint8(0);
    }

    /**
     * Write layer info subsection
     */
    _writeLayerInfo(writer) {
        const isPsb = this._activeIsPsb;
        const lenFieldSize = isPsb ? 8 : 4;
        const startPos = writer.tell();
        const updateLayerInfoLength = isPsb ? writer.reserveUint64() : writer.reserveUint32();

        this._prepareLayerChannelData();

        writer.writeInt16(-this.layers.length);

        for (const layer of this.layers) {
            this._writeLayerRecord(writer, layer);
        }

        for (const layer of this.layers) {
            this._writeLayerChannelData(writer, layer);
        }

        // Adobe PSD/PSB spec: Layer Info length must be rounded up to a multiple of 2
        if ((writer.tell() - startPos - lenFieldSize) % 2 !== 0) {
            writer.writeUint8(0);
        }
        const layerInfoLength = writer.tell() - startPos - lenFieldSize;
        updateLayerInfoLength(layerInfoLength);
    }

    /**
     * Write a single layer record
     */
    _writeLayerRecord(writer, layer) {
        const isPixelLayer = layer.type === 'pixel';

        // Bounding rectangle
        if (this.bitsPerChannel === 16 && !isPixelLayer) {
            // 16-bit fill layers: zero-size bounds
            writer.writeInt32(0);  // Top
            writer.writeInt32(0);  // Left
            writer.writeInt32(0);  // Bottom
            writer.writeInt32(0);  // Right
        } else {
            // Pixel layers and 8-bit layers: full canvas bounds
            writer.writeInt32(0);              // Top
            writer.writeInt32(0);              // Left
            writer.writeInt32(this.height);   // Bottom
            writer.writeInt32(this.width);    // Right
        }

        // Number of channels
        // Pixel layers: 1 transparency + 3 Lab channels (no mask)
        // Fill layers: 1 transparency + 3 Lab channels + 1 user mask
        const channelCount = isPixelLayer ? 4 : 5;
        writer.writeUint16(channelCount);

        // Get pre-computed channel sizes from _prepareLayerChannelData
        const channelData = layer._channelData;

        // Channel information
        // Format: Channel ID (2 bytes) + Length (4 bytes)

        const writeChanLen = (sz) => {
            if (this._activeIsPsb) writer.writeUint64(sz);
            else writer.writeUint32(sz);
        };

        // Transparency mask (ID = -1)
        writer.writeInt16(-1);
        writeChanLen(channelData[0].totalSize);

        // L channel (ID = 0)
        writer.writeInt16(0);
        writeChanLen(channelData[1].totalSize);

        // a channel (ID = 1)
        writer.writeInt16(1);
        writeChanLen(channelData[2].totalSize);

        // b channel (ID = 2)
        writer.writeInt16(2);
        writeChanLen(channelData[3].totalSize);

        // User mask (ID = -2) - only for fill layers
        if (!isPixelLayer) {
            writer.writeInt16(-2);
            writeChanLen(channelData[4].totalSize);
        }

        // Blend mode signature
        writer.writeString('8BIM');
        writer.writeString('norm');  // Normal blend mode

        // Opacity (0-255)
        // NOTE: Opacity controls transparency (0=transparent, 255=opaque)
        // Visibility is controlled by bit 1 in flags, NOT opacity!
        writer.writeUint8(255);  // Always fully opaque

        // Clipping (0 = base)
        writer.writeUint8(0);

        // Flags:
        // bit 0: transparency protected
        // bit 1: HIDDEN (0 = visible, 1 = hidden) - NOTE: inverted logic!
        // bit 2: obsolete
        // bit 3: pixel data irrelevant to appearance (for fill layers)
        // bit 4: pixel data irrelevant (for fill layers)
        let flags = 0x00;

        // Set visibility bit (bit 1) - NOTE: bit 1 is a "hidden" flag, not "visible"!
        if (layer.visible === false) {
            flags |= 0x02;  // bit 1 = hidden
        }

        // Set pixel data irrelevance bits for fill layers
        if (!isPixelLayer) {
            flags |= 0x18;  // bits 3 and 4 set
        }

        writer.writeUint8(flags);

        // Filler
        writer.writeUint8(0);

        // Extra data section
        const extraStartPos = writer.tell();
        const updateExtraLength = writer.reserveUint32();

        // Layer mask data
        this._writeLayerMask(writer);

        // Layer blending ranges (40 bytes for Lab mode)
        writer.writeUint32(40);  // Length

        // Gray blend ranges (8 bytes): source and dest, black and white
        writer.writeUint8(0);    // Source black low
        writer.writeUint8(0);    // Source black high
        writer.writeUint8(255);  // Source white low
        writer.writeUint8(255);  // Source white high
        writer.writeUint8(0);    // Dest black low
        writer.writeUint8(0);    // Dest black high
        writer.writeUint8(255);  // Dest white low
        writer.writeUint8(255);  // Dest white high

        // Channel blend ranges: 4 ranges × 8 bytes (Lab has 3 channels, but format uses 4)
        for (let i = 0; i < 4; i++) {
            writer.writeUint8(0);    // Source black low
            writer.writeUint8(0);    // Source black high
            writer.writeUint8(255);  // Source white low
            writer.writeUint8(255);  // Source white high
            writer.writeUint8(0);    // Dest black low
            writer.writeUint8(0);    // Dest black high
            writer.writeUint8(255);  // Dest white low
            writer.writeUint8(255);  // Dest white high
        }

        // Layer name (Pascal string)
        writer.writePascalString(layer.name);

        // Additional layer information: Solid Color (SoCo) - only for fill layers
        if (!isPixelLayer) {
            this._writeSolidColorInfo(writer, layer.color);
        }

        // Additional layer information: Unicode layer name (luni)
        this._writeUnicodeLayerName(writer, layer.name);

        // Additional layer information: Layer ID (lyid) - required for 16-bit
        this._writeLayerID(writer, layer.id);

        // Note: Omitting optional metadata blocks (clbl, infx, knko, lspf, lclr, shmd, fxrp)
        // These are not strictly required and may cause validation warnings if not perfect

        // Update extra data length (total bytes after the length field)
        const extraLength = writer.tell() - extraStartPos - 4;
        updateExtraLength(extraLength);
    }

    /**
     * Write solid color fill layer information ('SoCo')
     */
    _writeSolidColorInfo(writer, color) {
        // Signature
        writer.writeString('8BIM');

        // Key: 'SoCo' = Solid Color
        writer.writeString('SoCo');

        // Write descriptor
        const descriptorData = DescriptorWriter.writeSolidColorLab(color);

        // Length
        writer.writeUint32(descriptorData.length);

        // Descriptor data
        writer.writeBytes(descriptorData);

        // Note: No padding for per-layer blocks (only global blocks need padding)
    }

    /**
     * Write Unicode layer name ('luni')
     */
    _writeUnicodeLayerName(writer, name) {
        // Signature
        writer.writeString('8BIM');

        // Key: 'luni' = Unicode layer name
        writer.writeString('luni');

        // Calculate data length: 4 (length) + 2 * charCount + 2 (null terminator)
        const dataLength = 4 + (name.length * 2) + 2;

        // Length
        writer.writeUint32(dataLength);

        // String length (in characters)
        writer.writeUint32(name.length);

        // Unicode characters (UTF-16 BE)
        for (let i = 0; i < name.length; i++) {
            writer.writeUint16(name.charCodeAt(i));
        }

        // Null terminator
        writer.writeUint16(0);

        // Note: No padding for per-layer blocks (only global blocks need padding)
    }

    /**
     * Write layer ID ('lyid')
     */
    _writeLayerID(writer, id) {
        writer.writeString('8BIM');
        writer.writeString('lyid');
        writer.writeUint32(4);  // Length: 4 bytes
        writer.writeUint32(id);
    }

    /**
     * Write blend clipping ('clbl')
     */
    _writeLayerBlendClipping(writer) {
        writer.writeString('8BIM');
        writer.writeString('clbl');
        writer.writeUint32(4);  // Length: 4 bytes
        writer.writeUint8(0);   // Blend clipped layers as a group: base
        writer.writeUint8(0);   // Padding
        writer.writeUint8(0);   // Padding
        writer.writeUint8(0);   // Padding
    }

    /**
     * Write blend interior elements ('infx')
     */
    _writeLayerBlendInterior(writer) {
        writer.writeString('8BIM');
        writer.writeString('infx');
        writer.writeUint32(4);  // Length: 4 bytes
        writer.writeUint8(0);   // Blend interior elements: disabled
        writer.writeUint8(0);   // Padding
        writer.writeUint8(0);   // Padding
        writer.writeUint8(0);   // Padding
    }

    /**
     * Write knockout ('knko')
     */
    _writeLayerKnockout(writer) {
        writer.writeString('8BIM');
        writer.writeString('knko');
        writer.writeUint32(4);  // Length: 4 bytes
        writer.writeUint8(0);   // Knockout: none
        writer.writeUint8(0);   // Padding
        writer.writeUint8(0);   // Padding
        writer.writeUint8(0);   // Padding
    }

    /**
     * Write layer protected ('lspf')
     */
    _writeLayerProtected(writer) {
        writer.writeString('8BIM');
        writer.writeString('lspf');
        writer.writeUint32(4);  // Length: 4 bytes
        writer.writeUint8(0);   // Protection flags: none
        writer.writeUint8(0);   // Padding
        writer.writeUint8(0);   // Padding
        writer.writeUint8(0);   // Padding
    }

    /**
     * Write sheet color setting ('lclr')
     */
    _writeLayerSheetColor(writer) {
        writer.writeString('8BIM');
        writer.writeString('lclr');
        writer.writeUint32(8);  // Length: 8 bytes
        writer.writeUint16(0);  // Color: none
        writer.writeUint16(0);  // Padding
        writer.writeUint16(0);  // Padding
        writer.writeUint16(0);  // Padding
    }

    /**
     * Write metadata setting ('shmd')
     */
    _writeLayerMetadata(writer) {
        writer.writeString('8BIM');
        writer.writeString('shmd');
        writer.writeUint32(72); // Length: 72 bytes

        // Use exact shmd content from reference file
        const shmdData = Buffer.from(
            '000000013842494d6375737400000000' +
            '00000034000000100000000100000000' +
            '00086d65746164617461000000010000' +
            '00096c6179657254696d65646f756241' +
            'da5b6f2950834d00',
            'hex'
        );
        writer.writeBytes(shmdData);
    }

    /**
     * Write reference point ('fxrp')
     */
    _writeLayerReferencePoint(writer) {
        writer.writeString('8BIM');
        writer.writeString('fxrp');
        writer.writeUint32(16); // Length: 16 bytes
        writer.writeUint32(0);  // X: 0.0 (double, first half)
        writer.writeUint32(0);  // X: 0.0 (double, second half)
        writer.writeUint32(0);  // Y: 0.0 (double, first half)
        writer.writeUint32(0);  // Y: 0.0 (double, second half)
    }

    /**
     * Write layer mask data
     */
    _writeLayerMask(writer) {
        const startPos = writer.tell();
        const updateMaskLength = writer.reserveUint32();

        // Mask bounding rectangle (covers entire layer)
        writer.writeInt32(0);              // Top
        writer.writeInt32(0);              // Left
        writer.writeInt32(this.height);   // Bottom
        writer.writeInt32(this.width);    // Right

        // Default color (0 = white/transparent, 255 = black/opaque)
        // 0 means areas outside the mask bounds are transparent
        writer.writeUint8(0);

        // Flags: bit 0=position relative to layer, bit 1=disabled, bit 2=invert
        // All zeros = position absolute, mask enabled, not inverted
        writer.writeUint8(0);

        // Padding to make mask data size even (required by spec)
        writer.writeUint16(0);

        // Update mask data length (total bytes after the length field)
        const maskLength = writer.tell() - startPos - 4;
        updateMaskLength(maskLength);
    }

    /**
     * Write pre-computed channel data
     */
    _writePrecomputedChannel(writer, channelInfo) {
        if (channelInfo.empty) {
            writer.writeUint16(0);
        } else if (channelInfo.zipCompression) {
            writer.writeUint16(channelInfo.zipCompression); // 2 = ZIP, 3 = ZIP + prediction
            writer.writeBytes(channelInfo.compressedData);
        } else if (channelInfo.rowByteCounts) {
            writer.writeUint16(1);  // RLE compression
            if (this._activeIsPsb) {
                for (let y = 0; y < this.height; y++) {
                    writer.writeUint32(channelInfo.rowByteCounts[y]);
                }
            } else {
                for (let y = 0; y < this.height; y++) {
                    writer.writeUint16(channelInfo.rowByteCounts[y]);
                }
            }
            writer.writeBytes(channelInfo.compressedData);
        } else {
            writer.writeUint16(0);
            writer.writeBytes(channelInfo.raw);
        }
    }

    /**
     * Write channel image data for a layer (using pre-computed data)
     */
    _writeLayerChannelData(writer, layer) {
        const channelData = layer._channelData;

        // Write all pre-computed channels
        for (const channelInfo of channelData) {
            this._writePrecomputedChannel(writer, channelInfo);
        }
    }

    /**
     * Section 5: Image Data (composite/merged preview) — in-memory BinaryWriter path
     */
    _writeImageData(writer, sec5RleInfo) {
        if (sec5RleInfo) {
            writer.writeUint16(1); // PackBits RLE
            const isPsb = this._activeIsPsb;
            for (const ch of sec5RleInfo.channelRows) {
                for (let y = 0; y < this.height; y++) {
                    if (isPsb) writer.writeUint32(ch.counts[y]);
                    else writer.writeUint16(ch.counts[y]);
                }
            }
            for (const ch of sec5RleInfo.channelRows) {
                if (ch.sharedRow) {
                    for (let y = 0; y < this.height; y++) {
                        writer.writeBytes(ch.sharedRow);
                    }
                } else {
                    for (let y = 0; y < this.height; y++) {
                        writer.writeBytes(ch.rows[y]);
                    }
                }
            }
            return;
        }

        // Uncompressed (type 0)
        const pixelCount = this.width * this.height;
        const extraAlphaCount = this.layers.length > 0 ? Math.min(this.layers.length, 4) : 0;
        const pixelLayer = this.compositePixels ? null : this.layers.find(layer => layer.type === 'pixel');
        const pixelSource = this.compositePixels || (pixelLayer ? pixelLayer.pixels : null);
        const compositeIs16bit = this.compositePixels && this.compositePixels16bit;

        writer.writeUint16(0);

        if (this.bitsPerChannel === 16) {
            if (pixelSource) {
                if ((pixelLayer && pixelLayer.pixels16bit) || compositeIs16bit) {
                    for (let ch = 0; ch < 3; ch++) {
                        const channelBuf = Buffer.allocUnsafe(pixelCount * 2);
                        const srcOff = ch * 2;
                        for (let i = 0; i < pixelCount; i++) {
                            channelBuf[i * 2] = pixelSource[i * 6 + srcOff];
                            channelBuf[i * 2 + 1] = pixelSource[i * 6 + srcOff + 1];
                        }
                        writer.writeBytes(channelBuf);
                    }
                } else {
                    for (let ch = 0; ch < 3; ch++) {
                        const channelBuf = Buffer.allocUnsafe(pixelCount * 2);
                        for (let i = 0; i < pixelCount; i++) {
                            channelBuf.writeUInt16BE(pixelSource[i * 3 + ch] * 257, i * 2);
                        }
                        writer.writeBytes(channelBuf);
                    }
                }
            } else {
                const neutralValues = [65535, 32768, 32768];
                for (let ch = 0; ch < 3; ch++) {
                    const channelBuf = Buffer.allocUnsafe(pixelCount * 2);
                    for (let i = 0; i < pixelCount; i++) {
                        channelBuf.writeUInt16BE(neutralValues[ch], i * 2);
                    }
                    writer.writeBytes(channelBuf);
                }
            }

            if (extraAlphaCount > 0) {
                const alphaBuf = Buffer.allocUnsafe(pixelCount * 2);
                alphaBuf.fill(0xFF);
                for (let a = 0; a < extraAlphaCount; a++) {
                    writer.writeBytes(alphaBuf);
                }
            }
        } else {
            if (pixelSource) {
                for (let ch = 0; ch < 3; ch++) {
                    const channelBuf = Buffer.allocUnsafe(pixelCount);
                    for (let i = 0; i < pixelCount; i++) {
                        channelBuf[i] = pixelSource[i * 3 + ch];
                    }
                    writer.writeBytes(channelBuf);
                }
            } else {
                const neutralBuf = Buffer.alloc(pixelCount, 128);
                for (let ch = 0; ch < 3; ch++) {
                    writer.writeBytes(neutralBuf);
                }
            }

            if (extraAlphaCount > 0) {
                const alphaBuf = Buffer.alloc(pixelCount, 255);
                for (let a = 0; a < extraAlphaCount; a++) {
                    writer.writeBytes(alphaBuf);
                }
            }
        }
    }

    /**
     * Stream Section 5 directly to an open file descriptor in bounded batches.
     */
    _streamImageDataToFd(fd, sec5RleInfo) {
        const MAX_WRITE_CHUNK = 64 * 1024 * 1024;
        let written = 0;
        const writeBuf = (b) => {
            let off = 0;
            while (off < b.length) {
                const chunkLen = Math.min(MAX_WRITE_CHUNK, b.length - off);
                const n = fs.writeSync(fd, b, off, chunkLen);
                if (n <= 0) {
                    throw new Error('Short/zero write to PSD file descriptor');
                }
                off += n;
                written += n;
            }
        };

        if (sec5RleInfo) {
            const compHdr = Buffer.allocUnsafe(2);
            compHdr.writeUInt16BE(1, 0);
            writeBuf(compHdr);

            const isPsb = this._activeIsPsb;
            const countBytesPerChannel = this.height * (isPsb ? 4 : 2);
            for (const ch of sec5RleInfo.channelRows) {
                const countBuf = Buffer.allocUnsafe(countBytesPerChannel);
                if (isPsb) {
                    for (let y = 0; y < this.height; y++) countBuf.writeUInt32BE(ch.counts[y], y * 4);
                } else {
                    for (let y = 0; y < this.height; y++) countBuf.writeUInt16BE(ch.counts[y], y * 2);
                }
                writeBuf(countBuf);
            }

            for (const ch of sec5RleInfo.channelRows) {
                if (ch.sharedRow) {
                    const batchRows = Math.max(1, Math.min(this.height, Math.floor((1024 * 1024) / Math.max(ch.sharedRow.length, 1))));
                    const batchBuf = Buffer.allocUnsafe(ch.sharedRow.length * batchRows);
                    for (let r = 0; r < batchRows; r++) ch.sharedRow.copy(batchBuf, r * ch.sharedRow.length);
                    let y = 0;
                    while (y + batchRows <= this.height) {
                        writeBuf(batchBuf);
                        y += batchRows;
                    }
                    while (y < this.height) {
                        writeBuf(ch.sharedRow);
                        y++;
                    }
                } else {
                    let pending = [];
                    let pendingLen = 0;
                    for (let y = 0; y < this.height; y++) {
                        pending.push(ch.rows[y]);
                        pendingLen += ch.rows[y].length;
                        if (pendingLen >= 1024 * 1024) {
                            writeBuf(Buffer.concat(pending, pendingLen));
                            pending = [];
                            pendingLen = 0;
                        }
                    }
                    if (pendingLen > 0) writeBuf(Buffer.concat(pending, pendingLen));
                }
            }
            return written;
        }

        // Uncompressed Section 5 streamed in bounded row batches
        const compHdr = Buffer.allocUnsafe(2);
        compHdr.writeUInt16BE(0, 0);
        writeBuf(compHdr);

        const width = this.width;
        const height = this.height;
        const extraAlphaCount = this.layers.length > 0 ? Math.min(this.layers.length, 4) : 0;
        const pixelLayer = this.compositePixels ? null : this.layers.find(l => l.type === 'pixel');
        const pixelSource = this.compositePixels || (pixelLayer ? pixelLayer.pixels : null);
        const compositeIs16bit = (pixelLayer && pixelLayer.pixels16bit) || (this.compositePixels && this.compositePixels16bit);
        const bytesPerSample = this.bitsPerChannel === 16 ? 2 : 1;
        const rowStride = width * bytesPerSample;
        const batchRows = Math.max(1, Math.min(256, Math.floor((8 * 1024 * 1024) / Math.max(rowStride, 1))));
        const batchBuf = Buffer.allocUnsafe(batchRows * rowStride);

        for (let ch = 0; ch < 3; ch++) {
            for (let y0 = 0; y0 < height; y0 += batchRows) {
                const rows = Math.min(batchRows, height - y0);
                const slice = rows === batchRows ? batchBuf : batchBuf.subarray(0, rows * rowStride);
                if (this.bitsPerChannel === 16) {
                    const neutralVal = ch === 0 ? 65535 : 32768;
                    for (let r = 0; r < rows; r++) {
                        const y = y0 + r;
                        const dstRow = r * rowStride;
                        if (pixelSource) {
                            if (compositeIs16bit) {
                                const srcRow = y * width * 6 + ch * 2;
                                for (let x = 0; x < width; x++) {
                                    slice[dstRow + x * 2] = pixelSource[srcRow + x * 6];
                                    slice[dstRow + x * 2 + 1] = pixelSource[srcRow + x * 6 + 1];
                                }
                            } else {
                                const srcRow = y * width * 3 + ch;
                                for (let x = 0; x < width; x++) {
                                    const v = pixelSource[srcRow + x * 3];
                                    slice[dstRow + x * 2] = v;
                                    slice[dstRow + x * 2 + 1] = v;
                                }
                            }
                        } else {
                            for (let x = 0; x < width; x++) slice.writeUInt16BE(neutralVal, dstRow + x * 2);
                        }
                    }
                } else {
                    for (let r = 0; r < rows; r++) {
                        const y = y0 + r;
                        const dstRow = r * rowStride;
                        if (pixelSource) {
                            const srcRow = y * width * 3 + ch;
                            for (let x = 0; x < width; x++) slice[dstRow + x] = pixelSource[srcRow + x * 3];
                        } else {
                            slice.fill(128, dstRow, dstRow + width);
                        }
                    }
                }
                writeBuf(slice);
            }
        }

        if (extraAlphaCount > 0) {
            batchBuf.fill(0xFF);
            for (let a = 0; a < extraAlphaCount; a++) {
                for (let y0 = 0; y0 < height; y0 += batchRows) {
                    const rows = Math.min(batchRows, height - y0);
                    writeBuf(rows === batchRows ? batchBuf : batchBuf.subarray(0, rows * rowStride));
                }
            }
        }

        return written;
    }
}

module.exports = PSDWriter;
