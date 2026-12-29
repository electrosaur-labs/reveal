/**
 * Preview - Renders the 512px proxy buffer into an <img> element.
 *
 * UXP does NOT support ImageData or canvas putImageData.
 * Uses jpeg-js to encode RGBA -> JPEG -> base64 data URL -> img.src.
 *
 * Base64 encoding uses btoa() + String.fromCharCode() — the same pattern
 * proven in the working reveal-adobe plugin. Do NOT use Buffer polyfill.
 */

const jpeg = require("jpeg-js");
const { uint8ToBase64 } = require("../utils/base64");

const JPEG_QUALITY = 95;

class Preview {

    /**
     * @param {HTMLImageElement} imgElement - The <img> to render into
     * @param {HTMLElement} statusElement - Element for timing display
     * @param {HTMLElement} placeholderElement - Placeholder text element (for error display)
     * @param {import('../state/SessionState')} sessionState
     */
    constructor(imgElement, statusElement, placeholderElement, sessionState) {
        this._img = imgElement;
        this._status = statusElement;
        this._placeholder = placeholderElement;
        this._session = sessionState;
        this._dimensions = null;

        // Blink comparator state
        this._showingOriginal = false;
        this._holdTimer = null;
        this._blinkInterval = null;
        this._blinkMode = false;

        // Corner label for "ORIGINAL" indicator
        this._originalLabel = this._createOriginalLabel();

        // Trap overlay state
        this._trapOverlayActive = false;
        this._trapsLabel = this._createTrapsLabel();

        // Preview zoom state ('fit', '1', '2')
        this._zoomMode = 'fit';

        this._bindEvents();
        this._bindBlinkComparator();
    }

    _bindEvents() {
        this._session.on('proxyReady', (data) => this._onProxyReady(data));
        this._session.on('previewUpdated', (data) => this._onPreviewUpdated(data));
        this._session.on('scoringPreview', (data) => this._onScoringPreview(data));
        this._session.on('processingStart', () => this._onProcessingStart());
        this._session.on('error', (err) => this._onError(err));
        this._session.on('highlightChanged', (data) => this._onHighlightChanged(data));
    }

    /**
     * Blink comparator: click preview to toggle original/posterized.
     * Hold click > 300ms to enter blink mode (alternates every 400ms).
     * Release from blink snaps back to posterized.
     */
    _bindBlinkComparator() {
        if (!this._img) return;

        this._img.addEventListener('pointerdown', (e) => {
            // Skip if highlight or suggestion ghost active, or no preview ready
            if (this._session.state.highlightColorIndex >= 0) return;
            if (this._session.state.highlightColorIndex === -2) return;
            if (!this._session.state.proxyBufferReady) return;

            // Immediate: toggle between original and posterized
            this._tappedToOriginal = !this._showingOriginal;
            if (this._showingOriginal) {
                this.showPosterized();
            } else {
                this.showOriginal();
            }

            // After 300ms, enter blink mode
            this._holdTimer = setTimeout(() => {
                this._blinkMode = true;
                this._blinkInterval = setInterval(() => {
                    if (this._showingOriginal) {
                        this.showPosterized();
                    } else {
                        this.showOriginal();
                    }
                }, 400);
            }, 300);
        });

        this._img.addEventListener('pointerup', () => {
            this._clearBlinkTimers();

            if (this._blinkMode) {
                // Was holding — snap back to posterized
                this._blinkMode = false;
                this.showPosterized();
            }
            // Tap: leave toggled (tap again to swap back)
        });

        const cancelBlink = () => {
            if (this._holdTimer || this._blinkInterval) {
                this._clearBlinkTimers();
                this._blinkMode = false;
                this.showPosterized();
            }
        };

        this._img.addEventListener('pointerleave', cancelBlink);
        this._img.addEventListener('pointercancel', cancelBlink);
        if (typeof window !== 'undefined') {
            this._onWindowBlur = cancelBlink;
            window.addEventListener('blur', this._onWindowBlur);
        }
    }

    /** Clean up timers and global window listeners. */
    destroy() {
        this._clearBlinkTimers();
        if (typeof window !== 'undefined' && this._onWindowBlur) {
            window.removeEventListener('blur', this._onWindowBlur);
            this._onWindowBlur = null;
        }
    }

    /** @private */
    _clearBlinkTimers() {
        if (this._holdTimer) { clearTimeout(this._holdTimer); this._holdTimer = null; }
        if (this._blinkInterval) { clearInterval(this._blinkInterval); this._blinkInterval = null; }
    }

    // ─── Trap Overlay ─────────────────────────────────────────

    _createTrapsLabel() {
        const label = document.createElement('span');
        label.textContent = 'TRAPS';
        label.setAttribute('style',
            'position: absolute; top: 8px; right: 8px; ' +
            'font-size: 11px; font-weight: bold; color: #ffffff; ' +
            'background: rgba(180,60,60,0.85); padding: 2px 6px; border-radius: 3px; ' +
            'pointer-events: none; z-index: 10; display: none;'
        );
        if (this._img && this._img.parentElement) {
            this._img.parentElement.appendChild(label);
        }
        return label;
    }

    showTrapOverlay() {
        if (!this._dimensions) return;
        const buf = this._session.generateTrapOverlayBuffer();
        if (!buf) return;
        this._trapOverlayActive = true;
        this._renderBuffer(buf, this._dimensions.width, this._dimensions.height);
        if (this._trapsLabel) this._trapsLabel.style.display = 'block';
    }

    hideTrapOverlay() {
        this._trapOverlayActive = false;
        if (this._trapsLabel) this._trapsLabel.style.display = 'none';
        this.showPosterized();
    }

    isTrapOverlayActive() { return this._trapOverlayActive; }

    _onScoringPreview(data) {
        try {
            if (!this._dimensions || !data.previewBuffer) return;
            this._renderBuffer(data.previewBuffer, this._dimensions.width, this._dimensions.height);
        } catch (_) {
            // Non-critical — scoring continues even if preview render fails
        }
    }

    /**
     * Set whole-preview zoom mode: 'fit' (fit container), '1' (100%), or '2' (200%).
     * @param {string|number} mode
     */
    setZoom(mode) {
        this._zoomMode = String(mode || 'fit');
        this._applyZoomLayout();
    }

    resetZoom() {
        this._zoomMode = 'fit';
        this._applyZoomLayout();
    }

    _applyZoomLayout() {
        if (!this._img) return;
        const container = this._img.parentElement;
        if (this._zoomMode === 'fit' || !this._dimensions) {
            if (container) {
                container.style.overflow = 'hidden';
                container.style.alignItems = 'center';
                container.style.justifyContent = 'center';
                container.scrollLeft = 0;
                container.scrollTop = 0;
            }
            this._img.style.width = '100%';
            this._img.style.height = '100%';
            this._img.style.maxWidth = '100%';
            this._img.style.maxHeight = '100%';
            this._img.style.objectFit = 'contain';
        } else {
            const factor = parseFloat(this._zoomMode) || 1;
            const w = Math.round(this._dimensions.width * factor);
            const h = Math.round(this._dimensions.height * factor);
            if (container) {
                container.style.overflow = 'auto';
                container.style.alignItems = 'flex-start';
                container.style.justifyContent = 'flex-start';
            }
            this._img.style.width = `${w}px`;
            this._img.style.height = `${h}px`;
            this._img.style.maxWidth = 'none';
            this._img.style.maxHeight = 'none';
            this._img.style.objectFit = 'fill';
        }
    }

    _onProxyReady(data) {
        try {
            this._dimensions = data.dimensions;
            this._renderBuffer(data.previewBuffer, data.dimensions.width, data.dimensions.height);
            this._applyZoomLayout();
            this._setStatus(`${data.dimensions.width}\u00d7${data.dimensions.height} proxy | ${data.elapsedMs.toFixed(0)}ms`);
        } catch (err) {
            this._showError('Preview render failed: ' + err.message);
        }
    }

    _onPreviewUpdated(data) {
        try {
            if (!this._dimensions) return;

            // Snap back from original view — the posterized data just changed
            this._showingOriginal = false;

            // If trap overlay is active, recompute and show it instead of normal preview
            if (this._trapOverlayActive) {
                const overlayBuf = this._session.generateTrapOverlayBuffer();
                if (overlayBuf) {
                    this._renderBuffer(overlayBuf, this._dimensions.width, this._dimensions.height);
                    this._setStatus(`${data.elapsedMs.toFixed(0)}ms`);
                    return;
                }
                // Trap became invalid (e.g. trapSize set to 0) — fall through to normal render
                this._trapOverlayActive = false;
                if (this._trapsLabel) this._trapsLabel.style.display = 'none';
            }
            if (this._originalLabel) this._originalLabel.setAttribute('style',
                'position: absolute; top: 8px; left: 8px; ' +
                'font-size: 11px; font-weight: bold; color: #e0a030; ' +
                'background: rgba(0,0,0,0.6); padding: 2px 6px; border-radius: 3px; ' +
                'pointer-events: none; z-index: 10; display: none;'
            );

            // If a color is highlighted, regenerate isolation preview from updated separation
            const highlightIdx = this._session.state.highlightColorIndex;
            if (highlightIdx === -2 && this._session.ghostLabColor) {
                // Suggestion ghost active — regenerate from stored Lab color
                const ghostBuf = this._session.generateSuggestionGhostPreview(this._session.ghostLabColor, this._session.ghostMode);
                if (ghostBuf) {
                    this._renderBuffer(ghostBuf, this._dimensions.width, this._dimensions.height);
                } else {
                    this._renderBuffer(data.previewBuffer, this._dimensions.width, this._dimensions.height);
                }
            } else if (highlightIdx >= 0) {
                const hlBuf = this._session.generateHighlightPreview(highlightIdx);
                if (hlBuf) {
                    this._renderBuffer(hlBuf, this._dimensions.width, this._dimensions.height);
                } else {
                    this._renderBuffer(data.previewBuffer, this._dimensions.width, this._dimensions.height);
                }
            } else {
                this._renderBuffer(data.previewBuffer, this._dimensions.width, this._dimensions.height);
            }

            this._setStatus(`${data.elapsedMs.toFixed(0)}ms`);
        } catch (err) {
            this._showError('Update failed: ' + err.message);
        }
    }

    _onHighlightChanged(data) {
        try {
            if (!this._dimensions) return;

            // Any highlight (swatch click or ghost) dismisses the trap overlay and original view
            if (data.colorIndex >= 0 || data.ghostBuffer) {
                this._showingOriginal = false;
                if (this._originalLabel) this._originalLabel.style.display = 'none';
                if (this._trapOverlayActive) {
                    this._trapOverlayActive = false;
                    if (this._trapsLabel) this._trapsLabel.style.display = 'none';
                }
            }

            if (data.ghostBuffer) {
                // Ghost preview for suggested color hover
                this._renderBuffer(data.ghostBuffer, this._dimensions.width, this._dimensions.height);
            } else if (data.colorIndex >= 0) {
                const hlBuf = this._session.generateHighlightPreview(data.colorIndex);
                if (hlBuf) {
                    this._renderBuffer(hlBuf, this._dimensions.width, this._dimensions.height);
                }
            } else {
                // Restore normal preview
                const normalBuf = this._session.getPreview();
                if (normalBuf) {
                    this._renderBuffer(normalBuf, this._dimensions.width, this._dimensions.height);
                }
            }
        } catch (err) {
            this._showError('Highlight failed: ' + err.message);
        }
    }

    _onProcessingStart() {
        this._setStatus('Analyzing...');
    }

    _onError(err) {
        this._showError(err.message);
    }

    /**
     * Show error non-destructively in status (only replaces placeholder when no preview is visible yet).
     */
    _showError(msg) {
        this._setStatus(`Error: ${msg}`);
        if (!this._dimensions && this._placeholder) {
            this._placeholder.textContent = msg;
            this._placeholder.style.display = 'block';
            this._placeholder.style.color = '#ff6b6b';
        }
    }

    // ─── Blink Comparator ─────────────────────────────────────

    /**
     * Create the "ORIGINAL" corner label overlay.
     * @returns {HTMLElement}
     * @private
     */
    _createOriginalLabel() {
        const label = document.createElement('span');
        label.textContent = 'ORIGINAL';
        label.setAttribute('style',
            'position: absolute; top: 8px; left: 8px; ' +
            'font-size: 11px; font-weight: bold; color: #e0a030; ' +
            'background: rgba(0,0,0,0.6); padding: 2px 6px; border-radius: 3px; ' +
            'pointer-events: none; z-index: 10; display: none;'
        );
        // Insert label next to the preview image
        if (this._img && this._img.parentElement) {
            this._img.parentElement.appendChild(label);
        }
        return label;
    }

    /**
     * Show the original (pre-posterization) proxy image.
     * No-op if highlight is active or no preview available.
     */
    showOriginal() {
        if (!this._dimensions) return;
        if (this._session.state.highlightColorIndex >= 0) return;
        if (this._session.state.highlightColorIndex === -2) return;

        const original = this._session.getOriginalPreviewBuffer();
        if (!original) return;

        this._renderBuffer(original.buffer, original.width, original.height);
        this._showingOriginal = true;
        if (this._originalLabel) this._originalLabel.setAttribute('style',
            'position: absolute; top: 8px; left: 8px; ' +
            'font-size: 11px; font-weight: bold; color: #e0a030; ' +
            'background: rgba(0,0,0,0.6); padding: 2px 6px; border-radius: 3px; ' +
            'pointer-events: none; z-index: 10; display: block;'
        );
        // Hide TRAPS label while showing original (overlay not applicable)
        if (this._trapsLabel) this._trapsLabel.style.display = 'none';
    }

    /**
     * Show the posterized preview (normal view), restoring trap overlay if active.
     */
    showPosterized() {
        if (!this._dimensions) return;

        this._showingOriginal = false;
        if (this._originalLabel) this._originalLabel.setAttribute('style',
            'position: absolute; top: 8px; left: 8px; ' +
            'font-size: 11px; font-weight: bold; color: #e0a030; ' +
            'background: rgba(0,0,0,0.6); padding: 2px 6px; border-radius: 3px; ' +
            'pointer-events: none; z-index: 10; display: none;'
        );

        if (this._trapOverlayActive) {
            this.showTrapOverlay();
            return;
        }

        const buf = this._session.getPreview();
        if (!buf) return;
        this._renderBuffer(buf, this._dimensions.width, this._dimensions.height);
    }

    /** @returns {boolean} Whether the original image is currently displayed */
    isShowingOriginal() {
        return this._showingOriginal;
    }

    /**
     * Encode RGBA buffer to JPEG and display via base64 data URL.
     * Uses the exact same btoa() pattern proven in reveal-adobe.
     */
    _renderBuffer(rgbaBuffer, width, height) {
        if (!rgbaBuffer || !width || !height) {
            throw new Error('No preview data');
        }

        // Ensure the buffer is Uint8Array for jpeg-js
        let data = rgbaBuffer;
        if (data instanceof Uint8ClampedArray) {
            data = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
        }

        const jpegData = jpeg.encode({
            data: data,
            width: width,
            height: height
        }, JPEG_QUALITY);

        const base64 = uint8ToBase64(jpegData.data);
        this._img.src = `data:image/jpeg;base64,${base64}`;

        // Image visibility is controlled by index.js scoringComplete handler.
        // Don't force display here — it bypasses the splash gate.
    }

    _setStatus(text) {
        if (this._status) this._status.textContent = text;
    }

}

module.exports = Preview;
