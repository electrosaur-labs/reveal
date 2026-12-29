/**
 * PaletteSurgeon - Per-swatch color editing.
 *
 * Interactions:
 *   click          → select/isolate that color (or deselect if same)
 *   drag A→B       → merge A into B (A takes B's color)
 *   shift+click    → merge selected into clicked swatch
 *   ctrl+click     → open Photoshop color picker to override color
 *   double-click   → open Photoshop color picker (same, but unreliable in UXP)
 *   revert button  → undo override for that swatch
 *   Escape         → deselect
 *
 * dataset.index on each swatch DOM element is the HARD BINDING
 * to the stable palette index. Event handlers ALWAYS read from DOM.
 */

const Reveal = require('@electrosaur-labs/core');
const logger = Reveal.logger;

const DBLCLICK_MS = 350;

class PaletteSurgeon {

    constructor(container, sessionState) {
        this._container = container;
        this._session = sessionState;

        this._state = 'IDLE';
        this._selectedIndex = -1;
        this._editingIndex = -1; // Index currently being edited via color picker

        // Manual double-click detection (UXP dblclick is unreliable)
        this._lastClickTime = 0;
        this._lastClickIndex = -1;

        // Guard: block clicks while Photoshop color picker modal is open
        this._pickerOpen = false;

        // Drag-to-merge state
        this._dragSourceIndex = -1;
        this._dragStartX = 0;
        this._dragStartY = 0;
        this._isDragging = false;
        this._dragOverIndex = -1;
        this._dragShiftKey = false;
        this._dragAltKey = false;
        this._dragClientX = 0;
        this._dragClientY = 0;
        this._dragScrollSpeed = 0;
        this._dragScrollTimer = null;

        // Currently selected suggested swatch index (within filtered list), -1 = none
        this._selectedSuggestionIdx = -1;
        // View mode for selected suggestion: 'integrated' (what-if) or 'solo' (isolation)
        this._suggestionViewMode = null;

        this._swatchElements = new Map();
        this._activeScreenCount = 0;
        this._nonDeletedScreenCount = 0;
        // Dummy stub (static "Click a color to isolate" header row removed to maximize preview height)
        this._headerText = { textContent: '' };

        // Palette help (? button placed on the single Palette row; sticky-note below)
        this._paletteHelp = this._createHelpBlock(
            'Palette (N) or (N+M) shows active inks plus any checked Suggested colors. ' +
            'Click a swatch to isolate it; Ctrl+click (or double-click) to pick a new color; ' +
            'drag onto another swatch to merge; Alt+click to delete. ' +
            'Select any edited/merged/deleted swatch and click \u21BA (or Alt+click) to revert it.'
        );

        // Single compact Palette row: Label | Swatches | ?
        this._paletteRow = document.createElement('div');
        this._paletteRow.className = 'surgeon-palette-row';

        this._paletteLabel = document.createElement('span');
        this._paletteLabel.className = 'surgeon-row-label';
        this._paletteLabel.textContent = 'Palette';
        this._paletteRow.appendChild(this._paletteLabel);

        this._grid = document.createElement('div');
        this._grid.className = 'surgeon-grid';
        this._paletteRow.appendChild(this._grid);

        // Compact right-side controls on Palette row: ? help
        this._actionsWrap = document.createElement('div');
        this._actionsWrap.className = 'surgeon-actions';
        this._actionsWrap.appendChild(this._paletteHelp.btn);
        this._paletteRow.appendChild(this._actionsWrap);
        this._container.appendChild(this._paletteRow);
        this._container.appendChild(this._paletteHelp.text);

        // Suggested colors tray on its own row below Palette
        this._suggestedTray = document.createElement('div');
        this._suggestedTray.className = 'surgeon-suggested-tray';
        this._suggestedTray.style.display = 'none';
        this._container.appendChild(this._suggestedTray);

        // Subscribe to state events
        this._session.on('previewUpdated', () => this._rebuild());
        const resetSelection = () => {
            this._state = 'IDLE';
            this._selectedIndex = -1;
            this._editingIndex = -1;
            this._selectedSuggestionIdx = -1;
            this._suggestionViewMode = null;
            this._activeScreenCount = 0;
            this._nonDeletedScreenCount = 0;
        };
        this._session.on('paletteReset', resetSelection);
        this._session.on('archetypeChanged', () => {
            resetSelection();
            this._session.clearHighlight();
        });
    }

    _updatePaletteCountLabel() {
        if (!this._paletteLabel) return;
        const checkedCount = (this._session._suggestions && this._session._suggestions.checkedSuggestions)
            ? this._session._suggestions.checkedSuggestions.length
            : 0;
        this._paletteLabel.textContent = checkedCount > 0
            ? `Palette (${this._activeScreenCount}+${checkedCount})`
            : `Palette (${this._activeScreenCount})`;
    }

    _getIdleHeaderText() {
        if (this._nonDeletedScreenCount > 0 && this._activeScreenCount < this._nonDeletedScreenCount) {
            return `${this._activeScreenCount} active screens \u2014 click to isolate`;
        }
        return 'Click a color to isolate';
    }

    /** Public: deselect (called by Escape key handler) */
    deselect() {
        this._state = 'IDLE';
        this._selectedIndex = -1;
        this._session.clearHighlight();
        this._headerText.textContent = this._getIdleHeaderText();
        this._updateSelectionCSS();
    }

    // ─── Rebuild ─────────────────────────────────────────────

    _rebuild() {
        const sep = this._session.getSeparationState();
        if (!sep) return;

        const { rgbPalette, colorIndices, width, height } = sep;
        if (!rgbPalette || !colorIndices) return;

        logger.log(`[Surgeon] _rebuild: ${rgbPalette.length} palette entries, ${colorIndices.length} pixels`);

        const pixelCount = width * height;
        const counts = new Uint32Array(rgbPalette.length);
        for (let i = 0; i < pixelCount; i++) {
            counts[colorIndices[i]]++;
        }

        if (this._session.mergeHistory.size > 0) {
            const summary = [...this._session.mergeHistory.entries()]
                .map(([t, srcs]) => `${t}←[${[...srcs].join(',')}]`).join(' ');
            logger.log(`[Surgeon] _rebuild mergeHistory (resolved): ${summary}`);
        }

        // If selected swatch was pruned away, deselect (but keep deleted swatches selected —
        // they always have zero counts because their pixels were merged into neighbors)
        if (this._state === 'SELECTED') {
            const isDeleted = this._session.deletedColors.has(this._selectedIndex);
            const isAdded = this._session.addedColors.has(this._selectedIndex);
            const isMergeSource = this._isMergeSource(this._selectedIndex);
            const isOverridden = this._session.paletteOverrides.has(this._selectedIndex);
            const isRawOverridden = this._session.rawOverrides
                ? this._session.rawOverrides.has(this._selectedIndex)
                : isOverridden;

            if (this._selectedIndex >= rgbPalette.length ||
                (counts[this._selectedIndex] === 0 && !isDeleted && !isAdded && !isMergeSource && !isRawOverridden)) {
                this._state = 'IDLE';
                this._selectedIndex = -1;
                this._session.clearHighlight();
                this._headerText.textContent = 'Click a color to isolate';
            }
        }

        // Cancel any in-flight drag before tearing down swatch DOM so listeners/timers never leak
        this._cancelActiveDrag();

        const prevScrollLeft = this._grid.scrollLeft;
        this._grid.innerHTML = '';
        this._swatchElements.clear();
        this._activeScreenCount = 0;
        this._nonDeletedScreenCount = 0;

        // Lab palette for D50 swatch rendering and gamut badges
        const identityPalette = this._session._paletteSurgery.getIdentityPalette();
        const colorMode = this._session.state.colorMode;

        for (let i = 0; i < rgbPalette.length; i++) {
            const isDeleted = this._session.deletedColors.has(i);
            const isAdded = this._session.addedColors.has(i);
            const isMergeSource = this._isMergeSource(i);
            const isOverridden = this._session.paletteOverrides.has(i);
            const isRawOverridden = this._session.rawOverrides
                ? this._session.rawOverrides.has(i)
                : isOverridden;

            // Hide baseline slots pruned to 0 pixels by Min Coverage or Screen Mesh floor
            // unless they carry explicit user surgery (deleted, added, merged, or overridden).
            // SessionState.exportProductionConfig() remaps pruned 0-pixel slots into their
            // nearest active palette neighbor so a hidden 0% slot can NEVER resurrect on
            // full-res Separate ("Preview = Production").
            if (counts[i] === 0 && !isDeleted && !isAdded && !isMergeSource && !isRawOverridden) {
                continue;
            }

            if (!isDeleted && !isMergeSource) {
                this._nonDeletedScreenCount++;
                if (counts[i] > 0) this._activeScreenCount++;
            }

            const mergeTargetIdx = (isDeleted || isMergeSource) ? this._getMergeTargetIndex(i) : -1;
            let pct;
            if (isDeleted) {
                pct = mergeTargetIdx >= 0 ? `\u2715#${mergeTargetIdx + 1}` : '\u2715';
            } else if (isMergeSource) {
                pct = mergeTargetIdx >= 0 ? `\u2192#${mergeTargetIdx + 1}` : '\u2192';
            } else {
                pct = ((counts[i] / pixelCount) * 100).toFixed(1) + '%';
            }

            // ── Compute swatch color using D50 (matches Photoshop rendering) ──
            // Use Identity Palette so deleted/merged swatches keep their own color
            const c = (identityPalette && identityPalette[i])
                ? Reveal.labToRgbD50(identityPalette[i])
                : (rgbPalette[i] || { r: 128, g: 128, b: 128 });

            // ── Swatch container with HARD-BOUND index ──
            const swatch = document.createElement('div');
            swatch.className = 'surgeon-swatch';
            swatch.dataset.index = i;
            if (this._state === 'SELECTED' && i === this._selectedIndex) {
                swatch.classList.add('surgeon-selected');
            }
            if (i === this._editingIndex) {
                swatch.classList.add('surgeon-editing');
            }

            // ── Color block (always unobstructed — no giant X over the ink) ──
            const colorBlock = document.createElement('span');
            colorBlock.className = 'surgeon-color';
            if (isOverridden && !isDeleted && !isMergeSource) colorBlock.classList.add('surgeon-overridden');
            colorBlock.style.background = `rgb(${c.r},${c.g},${c.b})`;
            colorBlock.style.display = 'inline-block'; // force visibility

            // ── Override dot ──
            const dot = document.createElement('span');
            dot.className = 'surgeon-override-dot';
            if (isOverridden && !isDeleted && !isMergeSource) dot.classList.add('visible');

            // ── Deleted / Merged swatch styling (subtle border + clear label beside color) ──
            if (isDeleted) {
                swatch.classList.add('surgeon-deleted');
                swatch.title = mergeTargetIdx >= 0
                    ? `#${i + 1} deleted \u2192 merged into #${mergeTargetIdx + 1} (click \u21BA or Alt+click to restore)`
                    : `#${i + 1} deleted (click \u21BA or Alt+click to restore)`;
            } else if (isMergeSource) {
                swatch.classList.add('surgeon-merged');
                swatch.title = mergeTargetIdx >= 0
                    ? `#${i + 1} merged into #${mergeTargetIdx + 1} (click \u21BA or Alt+click to restore)`
                    : `#${i + 1} merged (click \u21BA or Alt+click to restore)`;
            } else {
                swatch.title = `#${i + 1} (${pct})`;
            }

            // ── Added color badge ("+" on user-added swatches) ──
            if (isAdded) {
                const addBadge = document.createElement('span');
                addBadge.className = 'surgeon-add-badge';
                addBadge.textContent = '+';
                colorBlock.appendChild(addBadge);
            }

            // ── Gamut clip badge — flags swatches where D50 rendering still lost chroma ──
            if (identityPalette && identityPalette[i]) {
                const gamut = Reveal.labGamutInfo(identityPalette[i]);
                if (!gamut.inGamut) {
                    const clipBadge = document.createElement('span');
                    clipBadge.className = 'surgeon-clip-badge';
                    clipBadge.textContent = '\u26A0';  // \u26A0
                    const lab = identityPalette[i];
                    clipBadge.title = `Print-only color: exceeds monitor gamut\n${gamut.chromaLoss.toFixed(0)}% chroma lost (${gamut.iterations} iterations)\nTrue Lab: L=${lab.L.toFixed(1)} a=${lab.a.toFixed(1)} b=${lab.b.toFixed(1)}\nThe printed separation will be more vibrant than this swatch.`;
                    colorBlock.appendChild(clipBadge);
                }
            }

            // ── Merge badge ("+N" on target) ──
            const mergedSources = this._session.mergeHistory.get(i);
            const mergeCount = mergedSources ? mergedSources.size : 0;
            if (mergeCount > 0 && !isDeleted && !isMergeSource) {
                const srcList = [...mergedSources].sort((a, b) => a - b).map(s => `#${s + 1}`).join(', ');
                const badge = document.createElement('span');
                badge.className = 'surgeon-merge-badge';
                badge.textContent = `+${mergeCount}`;
                badge.title = `Absorbed ${srcList}`;
                swatch.title = `#${i + 1} (${pct}) \u2014 absorbed ${srcList}`;
                colorBlock.appendChild(badge);
            }

            // ── Percentage / status label ──
            const label = document.createElement('span');
            label.className = 'surgeon-pct';
            if (isDeleted) label.classList.add('surgeon-pct-deleted');
            else if (isMergeSource) label.classList.add('surgeon-pct-merged');
            label.textContent = pct;

            // Mirror swatch tooltip onto child nodes so UXP never displays a stale tooltip from another element
            colorBlock.title = swatch.title;
            label.title = swatch.title;

            swatch.appendChild(colorBlock);
            swatch.appendChild(dot);
            swatch.appendChild(label);

            // Compact inline revert icon (<span>, never a native <button> so UXP never blows it up over the swatch)
            const hasSurgery = isOverridden || isDeleted || isAdded || isMergeSource;
            if (hasSurgery) {
                const revertIcon = document.createElement('span');
                revertIcon.className = 'surgeon-revert-icon';
                const isSelected = (this._state === 'SELECTED' && i === this._selectedIndex);
                if (isDeleted || isMergeSource || isSelected) {
                    revertIcon.classList.add('visible');
                }
                revertIcon.textContent = '\u21BA';
                revertIcon.title = isAdded ? 'Remove added color' : 'Revert to original color';
                revertIcon.addEventListener('pointerdown', (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    const idx = parseInt(swatch.dataset.index, 10);
                    logger.log(`[Surgeon] REVERT clicked for index ${idx}`);
                    this._onRevert(idx);
                });
                swatch.appendChild(revertIcon);
            }

            // ── Pointer handlers: drag-to-merge + click + ctrl-click ──
            swatch.addEventListener('pointerdown', (e) => {
                if (this._pickerOpen) return;
                const idx = parseInt(e.currentTarget.dataset.index);

                // Ctrl+click → color picker (fires before OS/PS intercept)
                if (e.ctrlKey) {
                    if (!this._isDeadSwatch(idx)) {
                        e.preventDefault();
                        e.stopPropagation();
                        this._openColorPicker(idx);
                    }
                    return;
                }

                e.preventDefault();
                e.stopPropagation();

                // Cancel any prior in-flight drag BEFORE assigning the new drag state
                this._cancelActiveDrag();

                // Dead swatches: allow click (select → revert) but no drag
                // B/W mode: No merging allowed (strict 2-color)
                const isDead = this._isDeadSwatch(idx);
                const canDrag = !isDead && colorMode !== 'bw';
                this._dragSourceIndex = idx;
                this._dragStartX = e.clientX;
                this._dragStartY = e.clientY;
                this._dragClientX = e.clientX;
                this._dragClientY = e.clientY;
                this._isDragging = false;
                this._dragOverIndex = -1;
                this._dragShiftKey = e.shiftKey;
                this._dragAltKey = e.altKey;

                // Track drag on document (not the swatch) so scrolling the source
                // swatch out of view never drops pointermove in UXP.
                const onMove = (ev) => {
                    if (!canDrag || this._dragSourceIndex < 0) return;

                    this._dragClientX = ev.clientX;
                    this._dragClientY = ev.clientY;

                    const dx = ev.clientX - this._dragStartX;
                    const dy = ev.clientY - this._dragStartY;
                    if (dx * dx + dy * dy >= 25) this._isDragging = true;

                    if (this._isDragging) {
                        this._updateDragAutoScroll(ev.clientX);
                        this._updateDragHoverTarget(ev.clientX, ev.clientY);
                    }
                };

                const cleanupListeners = () => {
                    document.removeEventListener('pointermove', onMove);
                    document.removeEventListener('pointerup', onUp);
                    document.removeEventListener('pointercancel', onCancel);
                    if (typeof window !== 'undefined') window.removeEventListener('blur', onCancel);
                    if (this._activeDragCleanup === cleanupListeners) {
                        this._activeDragCleanup = null;
                    }
                };

                const onCancel = () => {
                    cleanupListeners();
                    this._stopDragAutoScroll();
                    if (this._dragOverIndex >= 0) {
                        const tgtEl = this._swatchElements.get(this._dragOverIndex);
                        if (tgtEl) tgtEl.classList.remove('surgeon-merge-target');
                    }
                    this._dragSourceIndex = -1;
                    this._dragOverIndex = -1;
                    this._isDragging = false;
                };

                // One-shot pointerup on document (proven to fire in UXP)
                const onUp = (ev) => {
                    cleanupListeners();
                    this._stopDragAutoScroll();

                    const wasDragging = this._isDragging;
                    const source = this._dragSourceIndex;

                    // Clean up merge target highlight
                    if (this._dragOverIndex >= 0) {
                        const tgtEl = this._swatchElements.get(this._dragOverIndex);
                        if (tgtEl) tgtEl.classList.remove('surgeon-merge-target');
                    }

                    // Resolve drop target via bounding-rect hit-test first, then ev.target fallback
                    let targetIdx = this._dragOverIndex;
                    if (targetIdx < 0 && wasDragging) {
                        targetIdx = this._hitTestSwatch(ev.clientX, ev.clientY);
                    }
                    if (targetIdx < 0) {
                        const hitSwatch = (ev.target && typeof ev.target.closest === 'function')
                            ? ev.target.closest('.surgeon-swatch[data-index]')
                            : null;
                        targetIdx = hitSwatch ? parseInt(hitSwatch.dataset.index, 10) : -1;
                    }

                    // Reset state
                    this._dragSourceIndex = -1;
                    this._dragOverIndex = -1;
                    this._isDragging = false;

                    if (wasDragging && targetIdx >= 0 && targetIdx !== source &&
                        !this._isDeadSwatch(targetIdx)) {
                        logger.log(`[Surgeon] MERGE ${source}→${targetIdx} (drag)`);
                        this._session.mergePaletteColors(source, targetIdx).catch(err => {
                            logger.log(`[PaletteSurgeon] Merge failed: ${err.message}`);
                        });
                    } else if (!wasDragging) {
                        this._onSwatchClick(source, this._dragShiftKey, this._dragAltKey);
                    }
                };

                this._activeDragCleanup = cleanupListeners;
                if (canDrag) document.addEventListener('pointermove', onMove);
                document.addEventListener('pointerup', onUp);
                document.addEventListener('pointercancel', onCancel);
                if (typeof window !== 'undefined') window.addEventListener('blur', onCancel);
            });

            // Hover partner highlight: hovering a merged/deleted source highlights its target,
            // and hovering a merge target highlights all sources absorbed into it.
            swatch.addEventListener('pointerenter', () => this._highlightMergePartners(i, true));
            swatch.addEventListener('pointerleave', () => this._highlightMergePartners(i, false));

            this._grid.appendChild(swatch);
            this._swatchElements.set(i, swatch);
        }

        // "+" add button — hide in B/W mode
        if (rgbPalette.length < 20 && colorMode !== 'bw') {
            const addBtn = document.createElement('div');
            addBtn.className = 'surgeon-swatch surgeon-add';
            const addColor = document.createElement('span');
            addColor.className = 'surgeon-color surgeon-add-color';
            addColor.textContent = '+';
            addBtn.appendChild(addColor);
            addBtn.onclick = () => this._openAddColorPicker();
            this._grid.appendChild(addBtn);
        }

        // Preserve horizontal scroll position so swatches never jump back to the left
        this._grid.scrollLeft = prevScrollLeft;

        // Show active ink count (+ checked suggestions) right on the Palette row label
        this._updatePaletteCountLabel();

        // Only reveal container once initial load splash has hidden
        const placeholder = document.getElementById('preview-placeholder');
        if (!placeholder || placeholder.style.display === 'none') {
            this._container.style.display = 'block';
        }

        // Render suggested colors below the palette
        if (colorMode === 'bw' || colorMode === 'grayscale') {
            this._suggestedTray.style.display = 'none';
        } else {
            this._renderSuggestedColors();
        }

        if (this._state === 'IDLE' && this._selectedSuggestionIdx < 0) {
            this._headerText.textContent = this._getIdleHeaderText();
        }
    }

    // ─── Drag Auto-Scroll & Hover Target ────────────────────

    _updateDragHoverTarget(clientX, clientY) {
        // Hit-test via bounding rects (UXP lacks elementFromPoint)
        const overIdx = this._hitTestSwatch(clientX, clientY);
        if (overIdx === this._dragOverIndex) return;

        const prevIdx = this._dragOverIndex;
        this._dragOverIndex = overIdx;
        // Defer class changes — UXP may skip repaints during pointer capture
        setTimeout(() => {
            if (prevIdx >= 0) {
                const prev = this._swatchElements.get(prevIdx);
                if (prev) prev.classList.remove('surgeon-merge-target');
            }
            if (overIdx >= 0 && this._dragOverIndex === overIdx &&
                this._dragSourceIndex >= 0 && overIdx !== this._dragSourceIndex &&
                !this._isDeadSwatch(overIdx)) {
                const el = this._swatchElements.get(overIdx);
                if (el) el.classList.add('surgeon-merge-target');
            }
        }, 0);
    }

    _updateDragAutoScroll(clientX) {
        if (!this._grid) return;
        const rect = this._grid.getBoundingClientRect();
        const EDGE_PX = 28;
        let speed = 0;

        if (clientX >= rect.right - EDGE_PX) {
            const overshoot = Math.max(0, clientX - (rect.right - EDGE_PX));
            speed = Math.min(16, 5 + overshoot * 0.25);
        } else if (clientX <= rect.left + EDGE_PX) {
            const overshoot = Math.max(0, (rect.left + EDGE_PX) - clientX);
            speed = -Math.min(16, 5 + overshoot * 0.25);
        }

        this._dragScrollSpeed = speed;
        if (speed !== 0 && !this._dragScrollTimer) {
            this._dragScrollTimer = setInterval(() => {
                if (this._dragSourceIndex < 0 || !this._isDragging || this._dragScrollSpeed === 0) {
                    this._stopDragAutoScroll();
                    return;
                }
                const prev = this._grid.scrollLeft;
                this._grid.scrollLeft += this._dragScrollSpeed;
                if (this._grid.scrollLeft !== prev) {
                    this._updateDragHoverTarget(this._dragClientX, this._dragClientY);
                }
            }, 16);
        } else if (speed === 0 && this._dragScrollTimer) {
            this._stopDragAutoScroll();
        }
    }

    _stopDragAutoScroll() {
        this._dragScrollSpeed = 0;
        if (this._dragScrollTimer) {
            clearInterval(this._dragScrollTimer);
            this._dragScrollTimer = null;
        }
    }

    _cancelActiveDrag() {
        if (this._activeDragCleanup) {
            this._activeDragCleanup();
            this._activeDragCleanup = null;
        }
        this._stopDragAutoScroll();
        if (this._dragOverIndex >= 0) {
            const tgtEl = this._swatchElements.get(this._dragOverIndex);
            if (tgtEl) tgtEl.classList.remove('surgeon-merge-target');
        }
        this._dragSourceIndex = -1;
        this._dragOverIndex = -1;
        this._isDragging = false;
    }

    _isDeadSwatch(idx) {
        return this._session.deletedColors.has(idx) || this._isMergeSource(idx);
    }

    // ─── Merge Partner Lookup & Edits Drawer ────────────────

    _getMergeTargetIndex(sourceIdx) {
        if (!this._session.mergeHistory) return -1;
        for (const [targetIdx, sources] of this._session.mergeHistory.entries()) {
            if (sources && sources.has(sourceIdx)) return targetIdx;
        }
        return -1;
    }

    _highlightMergePartners(idx, active) {
        const partners = new Set();
        const target = this._getMergeTargetIndex(idx);
        if (target >= 0) partners.add(target);
        const sources = this._session.mergeHistory ? this._session.mergeHistory.get(idx) : null;
        if (sources) {
            for (const s of sources) partners.add(s);
        }
        for (const pIdx of partners) {
            const el = this._swatchElements.get(pIdx);
            if (el) el.classList.toggle('surgeon-partner-highlight', active);
        }
    }

    _highlightIndices(indices, active) {
        for (const idx of indices) {
            const el = this._swatchElements.get(idx);
            if (el) el.classList.toggle('surgeon-partner-highlight', active);
        }
    }

    _swatchRgb(idx, identityPalette, rgbPalette) {
        if (identityPalette && identityPalette[idx]) {
            return Reveal.labToRgbD50(identityPalette[idx]);
        }
        return (rgbPalette && rgbPalette[idx]) || { r: 128, g: 128, b: 128 };
    }

    // ─── Click ───────────────────────────────────────────────

    _onSwatchClick(i, shiftKey, altKey) {
        if (this._pickerOpen) return;

        // Clear any suggested swatch selection
        if (this._selectedSuggestionIdx >= 0) {
            this._selectedSuggestionIdx = -1;
            this._suggestionViewMode = null;
            this._renderSuggestedColors();
        }

        const isDeleted = this._session.deletedColors.has(i);
        const isMergeSource = this._isMergeSource(i);
        const colorMode = this._session.state.colorMode;

        // Alt+click → delete swatch (merge into nearest neighbor)
        if (altKey) {
            if (colorMode === 'bw') {
                this._headerText.textContent = 'Deletion disabled in B/W mode';
                return;
            }
            if (isDeleted || isMergeSource) {
                this._onRevert(i);
            } else {
                this._onDeleteSwatch(i);
            }
            return;
        }

        // Shift+click → merge the currently selected swatch into this one
        // (documented at the top of this file; was wired through from the
        // pointerdown handler but never actually implemented here).
        if (shiftKey) {
            if (colorMode === 'bw') {
                this._headerText.textContent = 'Merging disabled in B/W mode';
                return;
            }
            const source = this._selectedIndex;
            if (this._state === 'SELECTED' && source >= 0 && source !== i &&
                !this._isDeadSwatch(source) && !isDeleted && !isMergeSource) {
                logger.log(`[Surgeon] MERGE ${source}→${i} (shift+click)`);
                this._state = 'IDLE';
                this._selectedIndex = -1;
                this._session.clearHighlight();
                this._headerText.textContent = 'Click a color to isolate';
                this._updateSelectionCSS();
                this._session.mergePaletteColors(source, i).catch(err => {
                    logger.log(`[PaletteSurgeon] Merge failed: ${err.message}`);
                });
            }
            return;
        }

        const now = Date.now();

        // Double-click detection: same swatch within threshold
        if (i === this._lastClickIndex && (now - this._lastClickTime) < DBLCLICK_MS) {
            this._lastClickTime = 0;
            this._lastClickIndex = -1;
            if (!this._isDeadSwatch(i)) {
                this._openColorPicker(i);
            }
            return;
        }
        this._lastClickTime = now;
        this._lastClickIndex = i;

        // Plain click: select/deselect
        if (this._state === 'SELECTED' && this._selectedIndex === i) {
            // Same swatch → deselect
            this._state = 'IDLE';
            this._selectedIndex = -1;
            this._session.clearHighlight();
            this._headerText.textContent = this._getIdleHeaderText();
        } else {
        // Different swatch or IDLE → select this one
        this._selectedIndex = i;
        this._state = 'SELECTED';
        this._session.setHighlight(i);
        
        if (colorMode === 'bw') {
            this._headerText.textContent = 'B/W mode: Edits and merges disabled';
        } else if (isDeleted || isMergeSource) {
            this._headerText.textContent = 'Deleted \u2014 click \u21BA or Alt+click to restore';
        } else {
            this._headerText.textContent = 'Drag merge \u2022 Alt+click delete \u2022 Dbl-click edit';
        }
        }

        this._updateSelectionCSS();
    }

    // ─── Delete Swatch ─────────────────────────────────────────

    _onDeleteSwatch(i) {
        const colorMode = this._session.state.colorMode;
        if (colorMode === 'bw') return; // Blocking deletion in B/W

        // Reset selection state
        const prevState = this._state;
        const prevIndex = this._selectedIndex;
        this._state = 'IDLE';
        this._selectedIndex = -1;
        this._session.clearHighlight();
        this._headerText.textContent = 'Click a color to isolate';
        this._updateSelectionCSS();

        // Smart removal for user-added colors
        if (this._session.addedColors.has(i)) {
            logger.log(`[Surgeon] REMOVE added color ${i} (alt+click)`);
            this._session.removeAddedColor(i).catch(err => {
                logger.log(`[PaletteSurgeon] Remove failed: ${err.message}`);
                this._state = prevState;
                this._selectedIndex = prevIndex;
                this._updateSelectionCSS();
            });
            return;
        }

        logger.log(`[Surgeon] DELETE swatch ${i} (alt+click)`);
        this._session.deletePaletteColor(i).catch(err => {
            logger.log(`[PaletteSurgeon] Delete failed: ${err.message}`);
            this._state = prevState;
            this._selectedIndex = prevIndex;
            this._headerText.textContent = 'Delete failed — try again';
            this._updateSelectionCSS();
        });
    }

    isPickerOpen() { return this._pickerOpen; }

    /** Register a callback invoked with `true` when picker opens, `false` when it closes. */
    setPickerStateCallback(fn) { this._onPickerStateChange = fn; }

    _setPickerOpen(val) {
        this._pickerOpen = val;
        if (this._onPickerStateChange) this._onPickerStateChange(val);
    }

    // ─── Color Picker ────────────────────────────────────────

    async _openColorPicker(i) {
        const colorMode = this._session.state.colorMode;
        if (colorMode === 'bw') return; // Strictly disabled for B/W

        const sep = this._session.getSeparationState();
        if (!sep) return;

        const rgb = sep.rgbPalette[i];
        if (!rgb) return;

        this._setPickerOpen(true);
        this._editingIndex = i;
        this._headerText.textContent = 'Opening color picker...';
        this._rebuild(); // Show "depressed" state

        try {
            const { core, action, app } = require("photoshop");
            let result = null;

            await core.executeAsModal(async () => {
                // Save original Photoshop foreground color so we never clobber the user's PS swatch
                const origFg = app.foregroundColor && app.foregroundColor.rgb
                    ? {
                        r: Math.round(app.foregroundColor.rgb.red),
                        g: Math.round(app.foregroundColor.rgb.green),
                        b: Math.round(app.foregroundColor.rgb.blue)
                    }
                    : null;
                try {
                    // Set the foreground color first
                    await action.batchPlay([{
                        _obj: "set",
                        _target: [{ _ref: "color", _property: "foregroundColor" }],
                        to: {
                            _obj: "RGBColor",
                            red: rgb.r, grain: rgb.g, blue: rgb.b
                        }
                    }], {});

                    // Show the picker
                    await action.batchPlay([{
                        _obj: "showColorPicker"
                    }], {});

                    const c = app.foregroundColor;
                    const newR = Math.round(c.rgb.red);
                    const newG = Math.round(c.rgb.green);
                    const newB = Math.round(c.rgb.blue);

                    if (newR !== rgb.r || newG !== rgb.g || newB !== rgb.b) {
                        result = { r: newR, g: newG, b: newB };
                    }
                } finally {
                    if (origFg) {
                        try {
                            await action.batchPlay([{
                                _obj: "set",
                                _target: [{ _ref: "color", _property: "foregroundColor" }],
                                to: {
                                    _obj: "RGBColor",
                                    red: origFg.r, grain: origFg.g, blue: origFg.b
                                }
                            }], {});
                        } catch (restoreErr) {
                            logger.log(`[PaletteSurgeon] FG restore skipped: ${restoreErr.message}`);
                        }
                    }
                }
            }, { commandName: "Pick Swatch Color" });

            this._setPickerOpen(false);
            this._editingIndex = -1;

            this._state = 'IDLE';
            this._selectedIndex = -1;
            this._session.clearHighlight();
            this._headerText.textContent = 'Click a color to isolate';
            this._updateSelectionCSS();

            if (result) {
                const lab = Reveal.rgbToLab(result.r, result.g, result.b);
                if (colorMode === 'grayscale') {
                    // Fallback for Grayscale: Discard chroma, keep only L
                    lab.a = 0; lab.b = 0; 
                }
                await this._session.overridePaletteColor(i, lab);
                logger.log(`[PaletteSurgeon] Color ${i} overridden: rgb(${result.r},${result.g},${result.b})`);
            }
        } catch (err) {
            logger.log(`[PaletteSurgeon] Color picker error: ${err.message}`);
            this._state = 'IDLE';
            this._selectedIndex = -1;
            this._editingIndex = -1;
            this._headerText.textContent = 'Click a color to isolate';
            this._rebuild();
        } finally {
            this._setPickerOpen(false);
            this._editingIndex = -1;
        }
    }

    // ─── Add Color Picker ──────────────────────────────────────

    async _openAddColorPicker() {
        const colorMode = this._session.state.colorMode;
        if (colorMode === 'bw') return; // Strictly disabled for B/W
        if (this._pickerOpen) return;

        this._setPickerOpen(true);
        this._headerText.textContent = 'Pick a color to add...';

        try {
            const { core, action, app } = require("photoshop");
            let result = null;

            const seedR = 128, seedG = 128, seedB = 128;

            await core.executeAsModal(async () => {
                const origFg = app.foregroundColor && app.foregroundColor.rgb
                    ? {
                        r: Math.round(app.foregroundColor.rgb.red),
                        g: Math.round(app.foregroundColor.rgb.green),
                        b: Math.round(app.foregroundColor.rgb.blue)
                    }
                    : null;
                try {
                    await action.batchPlay([{
                        _obj: "set",
                        _target: [{ _ref: "color", _property: "foregroundColor" }],
                        to: {
                            _obj: "RGBColor",
                            red: seedR, grain: seedG, blue: seedB
                        }
                    }], {});

                    await action.batchPlay([{
                        _obj: "showColorPicker"
                    }], {});

                    const c = app.foregroundColor;
                    const newR = Math.round(c.rgb.red);
                    const newG = Math.round(c.rgb.green);
                    const newB = Math.round(c.rgb.blue);

                    if (newR !== seedR || newG !== seedG || newB !== seedB) {
                        result = { r: newR, g: newG, b: newB };
                    }
                } finally {
                    if (origFg) {
                        try {
                            await action.batchPlay([{
                                _obj: "set",
                                _target: [{ _ref: "color", _property: "foregroundColor" }],
                                to: {
                                    _obj: "RGBColor",
                                    red: origFg.r, grain: origFg.g, blue: origFg.b
                                }
                            }], {});
                        } catch (restoreErr) {
                            logger.log(`[PaletteSurgeon] FG restore skipped: ${restoreErr.message}`);
                        }
                    }
                }
            }, { commandName: "Pick New Color" });

            this._setPickerOpen(false);

            if (result) {
                const lab = Reveal.rgbToLab(result.r, result.g, result.b);
                if (colorMode === 'grayscale') {
                    // Fallback for Grayscale: Discard chroma, keep only L
                    lab.a = 0; lab.b = 0;
                }
                logger.log(`[PaletteSurgeon] Adding color: rgb(${result.r},${result.g},${result.b}) → Lab(${lab.L.toFixed(1)},${lab.a.toFixed(1)},${lab.b.toFixed(1)})`);
                await this._session.addPaletteColor(lab);
            }

            this._headerText.textContent = 'Click a color to isolate';
        } catch (err) {
            logger.log(`[PaletteSurgeon] Add color picker error: ${err.message}`);
            this._headerText.textContent = 'Click a color to isolate';
        } finally {
            this._setPickerOpen(false);
        }
    }

    // ─── Revert ──────────────────────────────────────────────

    _onRevert(i) {
        if (this._pickerOpen) return;

        if (this._session.addedColors.has(i)) {
            this._state = 'IDLE';
            this._selectedIndex = -1;
            this._session.clearHighlight();
            this._headerText.textContent = 'Click a color to isolate';
            this._session.removeAddedColor(i).catch(err => {
                logger.log(`[PaletteSurgeon] Remove added color failed: ${err.message}`);
            });
            return;
        }

        this._session.revertPaletteColor(i).catch(err => {
            logger.log(`[PaletteSurgeon] Revert failed: ${err.message}`);
        });
    }

    // ─── Suggested Colors ─────────────────────────────────────

    _isSuggestionAdded(suggestion) {
        return this._session.isSuggestionChecked(suggestion);
    }

    _removeSuggestion(suggestion) {
        this._session.removeCheckedSuggestion(suggestion);
    }

    _deltaE(c1, c2) {
        return Reveal.LabDistance.cie76(c1, c2);
    }

    _isTooCloseToCurrentPalette(suggestion) {
        const sep = this._session.getSeparationState();
        if (!sep || !sep.palette) return false;
        const PALETTE_EXCLUSION_DE = 15;
        for (const pal of sep.palette) {
            if (this._deltaE(suggestion, pal) < PALETTE_EXCLUSION_DE) return true;
        }
        return false;
    }

    _renderSuggestedColors() {
        const cachedSuggestions = this._session.getSuggestedColors();
        const suggestions = (cachedSuggestions || []).filter(s =>
            this._isSuggestionAdded(s) || !this._isTooCloseToCurrentPalette(s)
        );

        this._updatePaletteCountLabel();

        if (suggestions.length === 0) {
            this._suggestedTray.style.display = 'none';
            this._suggestedTray.innerHTML = '';
            return;
        }

        this._suggestedTray.innerHTML = '';
        this._suggestedTray.style.display = 'flex';

        const label = document.createElement('span');
        label.className = 'surgeon-row-label';
        label.textContent = 'Suggested';
        this._suggestedTray.appendChild(label);

        const sugHelp = this._createHelpBlock(
            'Colors detected in the image but missing from your palette. ' +
            'Click once to isolate, click again for a "what if" preview. ' +
            'Ctrl+click toggles inclusion in the separation (updates Palette N+M count).'
        );

        const row = document.createElement('div');
        row.className = 'surgeon-suggested-row';

        for (let si = 0; si < suggestions.length; si++) {
            const suggestion = suggestions[si];
            const rgb = Reveal.labToRgbD50({ L: suggestion.L, a: suggestion.a, b: suggestion.b });
            const pctMatch = suggestion.reason && suggestion.reason.match(/([\d.]+)%/);
            const pctStr = pctMatch ? pctMatch[1] + '%' : '';

            const isAdded = this._isSuggestionAdded(suggestion);
            const isSelected = (si === this._selectedSuggestionIdx);
            const idx = si;

            const wrapper = document.createElement('div');
            wrapper.className = 'surgeon-suggested-item';

            const swatch = document.createElement('div');
            swatch.className = 'surgeon-suggested-swatch';
            swatch.style.background = `rgb(${rgb.r},${rgb.g},${rgb.b})`;
            swatch.title = pctStr
                ? `Suggested (${pctStr}) — click to preview, Ctrl+click to ${isAdded ? 'remove' : 'include'}`
                : `Suggested — click to preview, Ctrl+click to ${isAdded ? 'remove' : 'include'}`;
            if (isAdded) swatch.classList.add('added');
            if (isSelected) swatch.classList.add('surgeon-selected');

            swatch.addEventListener('pointerdown', (e) => {
                if (!e.ctrlKey || this._pickerOpen) return;
                e.preventDefault(); e.stopPropagation();
                swatch._ctrlHandled = true;
                if (isAdded) {
                    this._removeSuggestion(suggestion);
                    if (this._selectedSuggestionIdx === idx) {
                        this._selectedSuggestionIdx = -1;
                        this._suggestionViewMode = null;
                        this._session.clearHighlight();
                    }
                } else {
                    this._session.addCheckedSuggestion(suggestion);
                    this._selectedSuggestionIdx = idx;
                    this._suggestionViewMode = 'integrated';
                    this._session.setSuggestionGhost({ L: suggestion.L, a: suggestion.a, b: suggestion.b }, 'integrated');
                }
                this._renderSuggestedColors();
            });

            swatch.onclick = (e) => {
                if (swatch._ctrlHandled) { swatch._ctrlHandled = false; return; }
                e.stopPropagation();
                if (this._pickerOpen) return;
                if (this._state === 'SELECTED') {
                    this._state = 'IDLE'; this._selectedIndex = -1;
                    this._updateSelectionCSS();
                }
                if (this._selectedSuggestionIdx === idx) {
                    if (this._suggestionViewMode === 'solo') {
                        this._suggestionViewMode = 'integrated';
                        this._session.setSuggestionGhost({ L: suggestion.L, a: suggestion.a, b: suggestion.b }, 'integrated');
                    } else {
                        this._selectedSuggestionIdx = -1; this._suggestionViewMode = null;
                        this._session.clearHighlight();
                    }
                } else {
                    this._selectedSuggestionIdx = idx; this._suggestionViewMode = 'solo';
                    this._session.setSuggestionGhost({ L: suggestion.L, a: suggestion.a, b: suggestion.b }, 'solo');
                }
                this._renderSuggestedColors();
            };

            wrapper.appendChild(swatch);
            if (pctStr) {
                const pctLabel = document.createElement('span');
                pctLabel.className = 'surgeon-suggested-pct';
                pctLabel.textContent = pctStr;
                wrapper.appendChild(pctLabel);
            }
            row.appendChild(wrapper);
        }

        this._suggestedTray.appendChild(row);
        this._suggestedTray.appendChild(sugHelp.btn);
        this._suggestedTray.appendChild(sugHelp.text);
    }

    // ─── Selection CSS ───────────────────────────────────────

    _updateSelectionCSS() {
        const isOverriddenMap = this._session.paletteOverrides;
        const deletedColors = this._session.deletedColors;
        for (const [idx, swatch] of this._swatchElements) {
            const selected = (this._state === 'SELECTED' && idx === this._selectedIndex);
            if (selected) {
                swatch.classList.add('surgeon-selected');
            } else {
                swatch.classList.remove('surgeon-selected');
            }
            const revertBtn = swatch.querySelector('.surgeon-revert-icon');
            if (revertBtn) {
                const addedColors = this._session.addedColors;
                const isMergeSource = this._isMergeSource(idx);
                const isDeleted = deletedColors.has(idx);
                // Persistent visibility for dead swatches (deleted or merged source)
                // Otherwise only visible when selected and has some other edit
                if (isDeleted || isMergeSource || (selected && (isOverriddenMap.has(idx) || addedColors.has(idx)))) {
                    revertBtn.classList.add('visible');
                } else {
                    revertBtn.classList.remove('visible');
                }
            }
        }
    }

    _isDeadSwatch(i) {
        if (this._session.deletedColors.has(i)) return true;
        return this._isMergeSource(i);
    }

    _isMergeSource(i) {
        for (const sources of this._session.mergeHistory.values()) {
            if (sources.has(i)) return true;
        }
        return false;
    }

    _hitTestSwatch(clientX, clientY) {
        for (const [idx, el] of this._swatchElements) {
            const r = el.getBoundingClientRect();
            if (clientX >= r.left && clientX <= r.right &&
                clientY >= r.top && clientY <= r.bottom) {
                return idx;
            }
        }
        return -1;
    }

    _createHelpBlock(helpText) {
        const btn = document.createElement('button');
        btn.className = 'knob-help-btn';
        btn.title = 'Help';
        btn.textContent = '?';
        const text = document.createElement('span');
        text.className = 'knob-help';
        text.textContent = helpText;
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            const isVisible = text.classList.contains('visible');
            document.querySelectorAll('.knob-help.visible').forEach(el => el.classList.remove('visible'));
            document.querySelectorAll('.knob-help-btn.active').forEach(el => el.classList.remove('active'));
            if (!isVisible) {
                text.classList.add('visible');
                btn.classList.add('active');
            }
        });
        return { btn, text };
    }
}

module.exports = PaletteSurgeon;
