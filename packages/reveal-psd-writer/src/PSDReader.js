/**
 * PSDReader - Minimal PSD file parser for analyzing fill+mask layer structure
 *
 * This reads and dumps PSD file structure to help us understand the exact
 * byte format Photoshop uses for fill layers with masks.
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

class PSDReader {
    constructor(buffer, options = {}) {
        this.buffer = buffer;
        this.offset = 0;
        this.version = options.version || 1;
        this.depth = options.depth || 8;
    }

    /**
     * Read the entire PSD file structure
     */
    read() {
        const header = this.readHeader();
        this.version = header.version;
        this.depth = header.depth;
        const result = {
            header,
            colorModeData: this.readColorModeData(),
            imageResources: this.readImageResources(),
            layerAndMaskInfo: this.readLayerAndMaskInfo(),
            // Skip image data for now
        };

        return result;
    }

    /**
     * Read file header (26 bytes)
     */
    readHeader() {
        const header = {
            signature: this.readString(4),
            version: this.readUint16(),
            reserved: this.readBytes(6),
            channels: this.readUint16(),
            height: this.readUint32(),
            width: this.readUint32(),
            depth: this.readUint16(),
            mode: this.readUint16()
        };

        return header;
    }

    /**
     * Read color mode data section
     */
    readColorModeData() {
        const length = this.readUint32();
        const data = this.readBytes(length);
        return { length, data };
    }

    /**
     * Read image resources section
     */
    readImageResources() {
        const length = this.readUint32();
        const startOffset = this.offset;
        const resources = [];

        while (this.offset < startOffset + length) {
            resources.push(this.readImageResource());
        }

        return { length, resources };
    }

    /**
     * Read a single image resource
     */
    readImageResource() {
        const signature = this.readString(4);
        const id = this.readUint16();
        const nameLength = this.readUint8();
        const name = nameLength > 0 ? this.readString(nameLength) : '';

        // Pad to even
        if ((nameLength + 1) % 2 !== 0) {
            this.offset++;
        }

        const dataLength = this.readUint32();
        const data = this.readBytes(dataLength);

        // Pad to even
        if (dataLength % 2 !== 0) {
            this.offset++;
        }

        return { signature, id, name, dataLength, data };
    }

    /**
     * Read layer and mask information section
     */
    readLayerAndMaskInfo() {
        const isPsb = this.version === 2;
        const sectionLength = isPsb ? this.readUint64() : this.readUint32();
        const sectionStart = this.offset;

        const layerInfo = this.readLayerInfo();

        // Global layer mask info (4-byte length in both PSD and PSB)
        const globalMaskLength = this.readUint32();
        const globalMask = this.readBytes(globalMaskLength);

        // Additional layer information (for 16-bit layers, large docs, etc.)
        // Global tagged blocks in Section 4 are padded to 4-byte boundaries.
        const additionalInfo = [];
        console.log(`\nAfter global mask: offset=${this.offset}, sectionStart=${sectionStart}, sectionLength=${sectionLength}, sectionEnd=${sectionStart + sectionLength}`);
        while (this.offset + 12 <= sectionStart + sectionLength) {
            console.log(`  Reading tagged block at offset ${this.offset}...`);
            const sig = this.readString(4);
            if (sig !== '8BIM' && sig !== '8B64') break;
            const key = this.readString(4);
            const use8ByteLen = isPsb && (sig === '8B64' || PSB_8BYTE_KEYS.has(key));
            const length = use8ByteLen ? this.readUint64() : this.readUint32();
            const data = this.readBytes(length);
            const pad = (4 - (length % 4)) % 4;
            if (this.offset + pad <= sectionStart + sectionLength) {
                this.offset += pad;
            }

            console.log(`  Global tagged block: sig="${sig}", key="${key}", length=${length} bytes`);

            additionalInfo.push({ sig, key, length, data });

            // Check for 16-bit layer info
            if (key === 'Lr16') {
                console.log(`\n*** Found Lr16 block (16-bit layer info): ${length} bytes ***`);
                // Parse 16-bit layer info from this block
                // Note: Lr16 data starts directly with layer count, no length field
                const lr16Reader = new PSDReader(data, { version: this.version, depth: 16 });
                const layerCount = lr16Reader.readInt16();
                const actualCount = Math.abs(layerCount);
                const layers = [];

                console.log(`Reading ${actualCount} layer records from Lr16 block...`);

                for (let i = 0; i < actualCount; i++) {
                    console.log(`\n=== Layer ${i + 1} ===`);
                    layers.push(lr16Reader.readLayerRecord());
                }

                console.log(`\n=== Reading channel image data for ${actualCount} layers ===`);

                for (let i = 0; i < layers.length; i++) {
                    console.log(`\nLayer ${i + 1} channel data:`);
                    layers[i].channelData = lr16Reader.readLayerChannelData(layers[i]);
                }

                // Replace empty layerInfo with 16-bit version
                if (layerInfo.layers.length === 0) {
                    layerInfo.layers = layers;
                    layerInfo.layerCount = layerCount;
                }
            }
        }

        return {
            sectionLength,
            layerInfo,
            globalMaskLength,
            globalMask,
            additionalInfo
        };
    }

    /**
     * Read layer info subsection
     */
    readLayerInfo() {
        const length = this.version === 2 ? this.readUint64() : this.readUint32();
        const startOffset = this.offset;

        // If length is 0, skip layer info entirely (used in 16-bit files)
        if (length === 0) {
            console.log(`\nLayer info length = 0, skipping (likely 16-bit format with Lr16 block)`);
            return {
                length: 0,
                layerCount: 0,
                layers: []
            };
        }

        const layerCount = this.readInt16();
        const actualCount = Math.abs(layerCount);
        const layers = [];

        console.log(`\nReading ${actualCount} layer records...`);

        for (let i = 0; i < actualCount; i++) {
            console.log(`\n=== Layer ${i + 1} ===`);
            layers.push(this.readLayerRecord());
        }

        console.log(`\n=== Reading channel image data for ${actualCount} layers ===`);

        // Read channel image data for each layer
        for (let i = 0; i < layers.length; i++) {
            console.log(`\nLayer ${i + 1} channel data:`);
            layers[i].channelData = this.readLayerChannelData(layers[i]);
        }

        // Advance to exact end of layerInfo (accounts for 2-byte spec padding)
        this.offset = startOffset + length;

        return {
            length,
            layerCount,
            layers
        };
    }

    /**
     * Read a single layer record
     */
    readLayerRecord() {
        const layer = {
            top: this.readInt32(),
            left: this.readInt32(),
            bottom: this.readInt32(),
            right: this.readInt32()
        };

        layer.width = layer.right - layer.left;
        layer.height = layer.bottom - layer.top;

        const channelCount = this.readUint16();
        layer.channels = [];

        console.log(`  Bounds: (${layer.top}, ${layer.left}, ${layer.bottom}, ${layer.right}) = ${layer.width}x${layer.height}`);
        console.log(`  Channels: ${channelCount}`);

        for (let i = 0; i < channelCount; i++) {
            const channelID = this.readInt16();
            const dataLength = this.version === 2 ? this.readUint64() : this.readUint32();
            layer.channels.push({ channelID, dataLength });
            console.log(`    Channel ${i}: ID=${channelID}, length=${dataLength} bytes`);
        }

        layer.blendModeSignature = this.readString(4);
        layer.blendModeKey = this.readString(4);
        layer.opacity = this.readUint8();
        layer.clipping = this.readUint8();
        layer.flags = this.readUint8();
        layer.filler = this.readUint8();

        console.log(`  Blend: ${layer.blendModeKey}, opacity=${layer.opacity}, flags=0x${layer.flags.toString(16)}`);

        const extraDataLength = this.readUint32();
        const extraDataStart = this.offset;

        console.log(`  Extra data: ${extraDataLength} bytes`);

        // Layer mask data
        layer.mask = this.readLayerMask();

        // Blending ranges
        layer.blendingRangesLength = this.readUint32();
        layer.blendingRanges = this.readBytes(layer.blendingRangesLength);
        console.log(`  Blending ranges: ${layer.blendingRangesLength} bytes`);

        // Layer name
        layer.name = this.readPascalString();
        console.log(`  Name: "${layer.name}"`);

        // Additional layer information
        layer.additionalInfo = [];
        while (this.offset < extraDataStart + extraDataLength) {
            const info = this.readAdditionalLayerInfo();
            layer.additionalInfo.push(info);
        }

        return layer;
    }

    /**
     * Read layer mask data
     */
    readLayerMask() {
        const length = this.readUint32();

        if (length === 0) {
            console.log(`  Mask: none`);
            return { length: 0 };
        }

        const mask = {
            length,
            top: this.readInt32(),
            left: this.readInt32(),
            bottom: this.readInt32(),
            right: this.readInt32(),
            defaultColor: this.readUint8(),
            flags: this.readUint8()
        };

        console.log(`  Mask: bounds=(${mask.top}, ${mask.left}, ${mask.bottom}, ${mask.right}), color=${mask.defaultColor}, flags=0x${mask.flags.toString(16)}`);

        // Read remaining bytes based on length
        const remaining = length - 18;  // 4*4 + 1 + 1 = 18 bytes read
        if (remaining > 0) {
            mask.extraData = this.readBytes(remaining);
            console.log(`  Mask extra data: ${remaining} bytes`);
        }

        return mask;
    }

    /**
     * Read Pascal string (length byte + string, padded to 4-byte boundary)
     */
    readPascalString() {
        const length = this.readUint8();
        const str = length > 0 ? this.readString(length) : '';

        // Pad to 4-byte boundary (including length byte)
        const totalLength = 1 + length;
        const padding = (4 - (totalLength % 4)) % 4;
        this.offset += padding;

        return str;
    }

    /**
     * Read additional layer information
     */
    readAdditionalLayerInfo() {
        const signature = this.readString(4);
        const key = this.readString(4);
        const length = this.readUint32();
        const data = this.readBytes(length);

        console.log(`  Additional info: sig="${signature}", key="${key}", length=${length} bytes`);

        // Try to parse known types
        let parsed = null;
        if (key === 'SoCo') {
            console.log(`    -> Solid Color fill layer detected!`);
            parsed = this.parseSolidColorDescriptor(data);
        }

        return { signature, key, length, data, parsed };
    }

    /**
     * Parse solid color descriptor
     */
    parseSolidColorDescriptor(data) {
        // This is complex - for now just dump hex
        const hex = Buffer.from(data).toString('hex');
        console.log(`    Descriptor hex (first 100 bytes): ${hex.substring(0, 200)}...`);
        return { hex };
    }

    /**
     * Read channel image data for a layer
     */
    readLayerChannelData(layer) {
        const channelData = [];

        for (const channel of layer.channels) {
            const compression = this.readUint16();
            const dataLength = channel.dataLength - 2;  // Minus compression bytes

            // Determine dimensions based on channel type
            // User mask channel (ID=-2) uses mask bounds, not layer bounds
            let channelHeight, channelWidth;
            if (channel.channelID === -2 && layer.mask && layer.mask.length > 0) {
                channelHeight = (layer.mask.bottom - layer.mask.top) || 0;
                channelWidth = (layer.mask.right - layer.mask.left) || 0;
            } else {
                channelHeight = layer.height || 0;
                channelWidth = layer.width || 0;
            }

            let data;
            let decompressedData = null;

            if (compression === 0) {
                // Raw uncompressed
                data = this.readBytes(dataLength);
                decompressedData = data;
                console.log(`  Channel ID=${channel.channelID}: compression=RAW, data=${dataLength} bytes`);
            } else if (compression === 1) {
                // RLE compressed
                const rowByteCounts = [];
                for (let y = 0; y < channelHeight; y++) {
                    rowByteCounts.push(this.version === 2 ? this.readUint32() : this.readUint16());
                }

                // Calculate total compressed data size
                const compressedSize = rowByteCounts.reduce((a, b) => a + b, 0);
                const compressedData = this.readBytes(compressedSize);

                // Decompress using PackBits
                decompressedData = this.decompressRLE(compressedData, rowByteCounts, channelWidth);

                data = compressedData;
                console.log(`  Channel ID=${channel.channelID}: compression=RLE, rows=${channelHeight}, compressed=${compressedSize} bytes, decompressed=${decompressedData.length} bytes`);
            } else if (compression === 2 || compression === 3) {
                data = this.readBytes(dataLength);
                if (dataLength > 0 && channelWidth > 0 && channelHeight > 0) {
                    const inflated = zlib.inflateSync(data);
                    decompressedData = compression === 3
                        ? undoHorizontalPrediction(inflated, channelWidth, channelHeight, this.depth === 16)
                        : inflated;
                } else {
                    decompressedData = Buffer.alloc(0);
                }
                console.log(`  Channel ID=${channel.channelID}: compression=ZIP(${compression}), compressed=${dataLength} bytes, decompressed=${decompressedData.length} bytes`);
            } else {
                // Unknown compression - just read raw bytes
                data = this.readBytes(dataLength);
                console.log(`  Channel ID=${channel.channelID}: compression=${compression} (unknown), data=${dataLength} bytes`);
            }

            channelData.push({ compression, data, decompressedData });
        }

        return channelData;
    }

    /**
     * Decompress RLE (PackBits) data
     *
     * @param {Buffer} compressedData - The compressed row data
     * @param {number[]} rowByteCounts - Byte count for each row
     * @param {number} rowWidth - Width of each row in pixels (for 16-bit: width * 2 bytes)
     * @returns {Buffer} Decompressed data
     */
    decompressRLE(compressedData, rowByteCounts, rowWidth) {
        const output = [];
        let inputOffset = 0;

        for (const rowByteCount of rowByteCounts) {
            const rowEnd = inputOffset + rowByteCount;

            while (inputOffset < rowEnd) {
                const n = compressedData.readInt8(inputOffset++);

                if (n >= 0) {
                    // Literal run: copy next (n + 1) bytes
                    const count = n + 1;
                    for (let i = 0; i < count && inputOffset < rowEnd; i++) {
                        output.push(compressedData[inputOffset++]);
                    }
                } else if (n > -128) {
                    // Replicate run: repeat next byte (-n + 1) times
                    const count = -n + 1;
                    const value = compressedData[inputOffset++];
                    for (let i = 0; i < count; i++) {
                        output.push(value);
                    }
                }
                // n === -128 is a NOP
            }
            inputOffset = rowEnd;
        }

        return Buffer.from(output);
    }

    // ===== Low-level read methods =====

    readUint8() {
        return this.buffer.readUInt8(this.offset++);
    }

    readUint16() {
        const value = this.buffer.readUInt16BE(this.offset);
        this.offset += 2;
        return value;
    }

    readInt16() {
        const value = this.buffer.readInt16BE(this.offset);
        this.offset += 2;
        return value;
    }

    readUint32() {
        const value = this.buffer.readUInt32BE(this.offset);
        this.offset += 4;
        return value;
    }

    readUint64() {
        const value = Number(this.buffer.readBigUInt64BE(this.offset));
        this.offset += 8;
        return value;
    }

    readInt32() {
        const value = this.buffer.readInt32BE(this.offset);
        this.offset += 4;
        return value;
    }

    readString(length) {
        const str = this.buffer.toString('ascii', this.offset, this.offset + length);
        this.offset += length;
        return str;
    }

    readBytes(length) {
        const bytes = this.buffer.slice(this.offset, this.offset + length);
        this.offset += length;
        return bytes;
    }
}

module.exports = PSDReader;
