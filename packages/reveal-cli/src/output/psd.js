/**
 * psd.js — Layered PSD writer
 *
 * Creates a Lab PSD with fill+mask layers, one per palette color,
 * sorted by lightness (lightest on top).
 */

const fs = require('fs');
const sharp = require('sharp');
const { PSDWriter } = require('@electrosaur-labs/psd-writer');
const { LabEncoding } = require('@electrosaur-labs/core');

/**
 * Write a layered Lab PSD.
 *
 * @param {Array<{L,a,b}>} paletteLab
 * @param {Array<{r,g,b}>} paletteRgb
 * @param {Array<Uint8Array>} masks - Per-color binary masks
 * @param {Uint32Array|Int32Array} colorIndices - Per-pixel color index
 * @param {number} width
 * @param {number} height
 * @param {string} outputPath
 */
async function writePsd(paletteLab, paletteRgb, masks, colorIndices, width, height, outputPath, options = {}) {
    const pixelCount = width * height;

    const writer = new PSDWriter({
        width,
        height,
        colorMode: 'lab',
        bitsPerChannel: 16,
        compression: 'zip',
        dpi: options.dpi || 300,
        xmp: options.xmp || null,
        documentName: require('path').basename(outputPath, '.psd')
    });

    // Build 8-bit Lab composite for QuickLook / Section 5 preview
    const lab8bit = Buffer.allocUnsafe(pixelCount * 3);
    for (let i = 0; i < pixelCount; i++) {
        const color = paletteLab[colorIndices[i]];
        lab8bit[i * 3]     = Math.round((color.L / 100) * 255);
        lab8bit[i * 3 + 1] = Math.round(color.a + 128);
        lab8bit[i * 3 + 2] = Math.round(color.b + 128);
    }

    // Thumbnail: sample directly onto thumbW x thumbH (< 200 KB) so gigapixel
    // documents never hit sharp's 268 MP pixel limit or allocate multi-GB RGB buffers.
    const thumbScale = Math.min(256 / width, 256 / height, 1);
    const thumbW = Math.max(1, Math.round(width * thumbScale));
    const thumbH = Math.max(1, Math.round(height * thumbScale));
    const thumbRgb = Buffer.allocUnsafe(thumbW * thumbH * 3);
    for (let ty = 0; ty < thumbH; ty++) {
        const sy = Math.min(height - 1, Math.floor(((ty + 0.5) * height) / thumbH));
        const rowOff = sy * width;
        for (let tx = 0; tx < thumbW; tx++) {
            const sx = Math.min(width - 1, Math.floor(((tx + 0.5) * width) / thumbW));
            const rgb = paletteRgb[colorIndices[rowOff + sx]];
            const di = (ty * thumbW + tx) * 3;
            thumbRgb[di]     = Math.max(0, Math.min(255, Math.round(rgb.r)));
            thumbRgb[di + 1] = Math.max(0, Math.min(255, Math.round(rgb.g)));
            thumbRgb[di + 2] = Math.max(0, Math.min(255, Math.round(rgb.b)));
        }
    }
    const jpegData = await sharp(thumbRgb, {
        raw: { width: thumbW, height: thumbH, channels: 3 }
    }).jpeg({ quality: 80 }).toBuffer();

    writer.setThumbnail({ jpegData, width: thumbW, height: thumbH });
    writer.setComposite(lab8bit);

    // Sort layers by lightness descending
    const layerOrder = paletteLab.map((color, i) => ({ index: i, L: color.L }));
    layerOrder.sort((a, b) => b.L - a.L);

    // Add fill+mask layers
    for (let li = 0; li < layerOrder.length; li++) {
        const { index } = layerOrder[li];
        const color = paletteLab[index];
        const rgb = paletteRgb[index];
        const hex = '#' + [rgb.r, rgb.g, rgb.b].map(c => Math.round(c).toString(16).padStart(2, '0')).join('').toUpperCase();
        const aSign = color.a >= 0 ? '+' : '';
        const bSign = color.b >= 0 ? '+' : '';

        writer.addFillLayer({
            name: `[${li + 1}] ${hex} L${Math.round(color.L)} a${aSign}${Math.round(color.a)} b${bSign}${Math.round(color.b)}`,
            color: color,
            mask: masks[index]
        });
    }

    return writer.writeToFile(outputPath);
}

module.exports = { writePsd };
