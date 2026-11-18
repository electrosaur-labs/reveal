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

    // Build 8-bit Lab composite for QuickLook / Section 5 preview (clamp to [0, 255] so +128 never wraps to 0)
    const clampByte = (v) => Math.max(0, Math.min(255, Math.round(v)));
    const pal8 = new Uint8Array(paletteLab.length * 3);
    for (let c = 0; c < paletteLab.length; c++) {
        const color = paletteLab[c];
        pal8[c * 3]     = clampByte((color.L / 100) * 255);
        pal8[c * 3 + 1] = clampByte(color.a + 128);
        pal8[c * 3 + 2] = clampByte(color.b + 128);
    }
    const lab8bit = Buffer.allocUnsafe(pixelCount * 3);
    for (let i = 0; i < pixelCount; i++) {
        const pOff = colorIndices[i] * 3;
        const dOff = i * 3;
        lab8bit[dOff]     = pal8[pOff];
        lab8bit[dOff + 1] = pal8[pOff + 1];
        lab8bit[dOff + 2] = pal8[pOff + 2];
    }

    // Thumbnail: sample lab8bit directly onto thumbW x thumbH (< 200 KB) and convert via
    // LabEncoding.lab8bitToRgb (D65) so Finder Resource 1036 matches Section 5 QuickLook,
    // without hitting sharp's 268 MP pixel limit on gigapixel inputs.
    const thumbScale = Math.min(256 / width, 256 / height, 1);
    const thumbW = Math.max(1, Math.round(width * thumbScale));
    const thumbH = Math.max(1, Math.round(height * thumbScale));
    const thumbLab8 = new Uint8Array(thumbW * thumbH * 3);
    for (let ty = 0; ty < thumbH; ty++) {
        const sy = Math.min(height - 1, Math.floor(((ty + 0.5) * height) / thumbH));
        const rowOff = sy * width;
        for (let tx = 0; tx < thumbW; tx++) {
            const sx = Math.min(width - 1, Math.floor(((tx + 0.5) * width) / thumbW));
            const si = (rowOff + sx) * 3;
            const di = (ty * thumbW + tx) * 3;
            thumbLab8[di]     = lab8bit[si];
            thumbLab8[di + 1] = lab8bit[si + 1];
            thumbLab8[di + 2] = lab8bit[si + 2];
        }
    }
    const thumbRgb = LabEncoding.lab8bitToRgb(thumbLab8, thumbW * thumbH);
    const jpegData = await sharp(Buffer.from(thumbRgb.buffer, thumbRgb.byteOffset, thumbRgb.byteLength), {
        raw: { width: thumbW, height: thumbH, channels: 3 }
    }).jpeg({ quality: 85 }).toBuffer();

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
