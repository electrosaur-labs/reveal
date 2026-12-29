/**
 * Navigator - Screen Print Color Separation UI
 *
 * Command plugin: invoked from Plugins → Navigator...
 * Opens a modal dialog, auto-ingests the active document,
 * and dismisses itself after production render completes.
 *
 * Modal (not modeless/panel) deliberately: Photoshop routes keyboard
 * events to its own main window while a non-modal UXP dialog is open,
 * so Ctrl/Alt+digit combos used for knob interaction were leaking
 * through as native PS shortcuts (e.g. layer opacity change) and
 * polluting the document's history. A true modal dialog gives this
 * panel exclusive keyboard focus, which stops that leak — verified to
 * not break executeAsModal-based production commit or the native
 * showColorPicker call nested inside this dialog (PaletteSurgeon).
 * Cost: the document can't be switched while this dialog is open,
 * which is why the document-lock/snap-back logic that used to guard
 * against that was removed as dead code.
 */

const { entrypoints, storage } = require("uxp");
const { app } = require("photoshop");
const Reveal = require("@electrosaur-labs/core");
const SessionState = require("./state/SessionState");
const PhotoshopBridge = require("./bridge/PhotoshopBridge");
const ProductionWorker = require("./bridge/ProductionWorker");
const Preview = require("./components/Preview");
const ArchetypeCarousel = require("./components/ArchetypeCarousel");
const MechanicalKnobs = require("./components/MechanicalKnobs");
const PaletteSurgeon = require("./components/PaletteSurgeon");
const CreditsController = require("./components/CreditsController");
const pluginManifest = require("../manifest.json");

const logger = Reveal.logger;

let _buildBannerLogged = false;

function logBuildBanner() {
    if (_buildBannerLogged) return;
    _buildBannerLogged = true;
    try {
        const buildId = typeof __BUILD_ID__ !== 'undefined' ? __BUILD_ID__ : 'dev';
        const buildTime = typeof __BUILD_TIME__ !== 'undefined' ? __BUILD_TIME__ : 'unknown';
        let hostLine = '';
        try {
            const uxpMod = require('uxp');
            const host = uxpMod && uxpMod.host;
            if (host && (host.name || host.version)) {
                hostLine = `Host: ${host.name || 'UXP'} ${host.version || ''}`.trim();
            }
        } catch (_) {
            /* uxp.host unavailable in headless/test environment */
        }
        const lines = [
            '==========================================',
            `${pluginManifest.name || 'Electrosaur: Reveal'} v${pluginManifest.version || '1.0.1'}`,
            `Build ID: ${buildId}`,
            `Build Time: ${buildTime}`,
        ];
        if (hostLine) lines.push(hostLine);
        lines.push('==========================================');
        for (const line of lines) {
            logger.log(line);
        }
    } catch (_) {
        /* never throw in test hosts */
    }
}

function upgradeActionDivButton(el) {
    if (!el || el._divButtonUpgraded) return el;
    el._divButtonUpgraded = true;
    const initDisabled = el.hasAttribute('disabled') || el.classList.contains('is-disabled');
    Object.defineProperty(el, 'disabled', {
        configurable: true,
        get() {
            return el.classList.contains('is-disabled');
        },
        set(v) {
            const d = Boolean(v);
            el.classList.toggle('is-disabled', d);
            el.setAttribute('aria-disabled', d ? 'true' : 'false');
            el.tabIndex = d ? -1 : 0;
        },
    });
    el.disabled = initDisabled;
    el.addEventListener('click', (e) => {
        if (el.disabled) {
            e.preventDefault();
            e.stopImmediatePropagation();
        }
    }, true);
    el.addEventListener('keydown', (e) => {
        if (!el.disabled && (e.key === 'Enter' || e.key === ' ')) {
            e.preventDefault();
            el.click();
        }
    });
    return el;
}

let sessionState = null;
let preview = null;
let carousel = null;
let knobs = null;
let surgeon = null;
let credits = null;
// splashShownAt removed — splash screen eliminated
let isIngesting = false;
let isProductionRunning = false;
let currentDocId = null;    // Track which document we've ingested
let dialogOpen = false;
let _blackSnapJustChecked = false;  // one-shot: warn only on the click that turned it on, not every reread
let _userSwappedArchetype = false;  // true if user explicitly swapped archetype before scoringComplete

// ─── Bootstrap ───────────────────────────────────────────

function initPlugin() {
    try {
        logBuildBanner();

        sessionState = new SessionState();

        // Wire Preview component
        preview = new Preview(
            document.getElementById('preview-img'),
            document.getElementById('status-text'),
            document.getElementById('preview-placeholder'),
            sessionState
        );

        // Archetype name now shown in stats panel via updateMatchScore()

        // Wire Archetype Carousel (non-fatal if it fails)
        try {
            carousel = new ArchetypeCarousel(
                document.getElementById('carousel'),
                sessionState
            );
        } catch (err) {
            logger.log('[Navigator] Carousel init failed: ' + err.message);
        }

        // Wire Mechanical Knobs (non-fatal)
        try {
            knobs = new MechanicalKnobs(
                document.getElementById('knobs-panel'),
                sessionState
            );
        } catch (err) {
            logger.log('[Navigator] Knobs init failed: ' + err.message);
        }

        // Wire Advanced panel toggle (native <details> can be unreliable in some UXP environments)
        const advPanel = document.getElementById('advanced-panel');
        if (advPanel) {
            const trigger = document.getElementById('advanced-panel-trigger');
            if (trigger) {
                trigger.addEventListener('click', () => {
                    advPanel.classList.toggle('is-open');
                });
            }
        }

        // Wire Screen Printing panel toggle
        const spPanel = document.getElementById('screen-printing-panel');
        if (spPanel) {
            const trigger = document.getElementById('screen-printing-panel-trigger');
            if (trigger) {
                trigger.addEventListener('click', () => {
                    spPanel.classList.toggle('is-open');
                });
            }
        }

        // Wire Palette Surgeon (non-fatal)
        try {
            surgeon = new PaletteSurgeon(
                document.getElementById('palette-surgeon'),
                sessionState
            );
            surgeon.setPickerStateCallback((open) => {
                const panel = document.getElementById('main-panel');
                if (panel) panel.classList.toggle('picker-modal-active', open);
            });
        } catch (err) {
            logger.log('[Navigator] PaletteSurgeon init failed: ' + err.message);
        }

        // Wire Credits Controller (non-fatal)
        try {
            const creditsOverlay = document.getElementById('credits-overlay');
            if (creditsOverlay) {
                credits = new CreditsController(creditsOverlay);
                const btnShowCredits = document.getElementById('btn-show-credits');
                if (btnShowCredits) {
                    btnShowCredits.addEventListener('click', () => {
                        credits.open();
                    });
                }
            }
        } catch (err) {
            logger.log('[Navigator] Credits init failed: ' + err.message);
        }

        // Wire proxy resolution dropdown
        const proxyRes = document.getElementById('proxy-resolution');
        if (proxyRes) {
            proxyRes.addEventListener('change', async (e) => {
                const size = parseInt(e.target.value, 10);
                logger.log(`[Navigator] Proxy resolution changed to ${size}`);
                if (!sessionState || !size) return;
                Reveal.ProxyEngine.setProxyTargetSize(size);
                _completedPhases = [];
                _showProgress(`Resampling at ${size}px`, 5);
                await new Promise(r => setTimeout(r, 80)); // yield — let splash paint before CPU work
                try {
                    await sessionState.reinitializeProxy();
                    logger.log(`[Navigator] Proxy reinitialized at ${size}px`);
                } catch (err) {
                    logger.log(`[Navigator] Proxy reinitialize failed: ${err.message}`);
                } finally {
                    _hideProgress();
                }
            });
        }

        // Wire whole-preview Zoom dropdown
        const previewZoom = document.getElementById('preview-zoom');
        if (previewZoom) {
            previewZoom.addEventListener('change', (e) => {
                if (preview) preview.setZoom(e.target.value);
            });
        }

        // Wire header, filter, and sort help buttons (click to expand)
        for (const id of ['header-help-btn', 'filter-help-btn', 'sort-help-btn']) {
            const btn = document.getElementById(id);
            const text = document.getElementById(id.replace('-btn', '-text'));
            if (btn && text) {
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
            }
        }

        // Wire Reset to Defaults button (knobs + palette surgery)
        const btnReset = document.getElementById('btn-reset-top');
        if (btnReset) {
            btnReset.addEventListener('click', () => {
                sessionState.resetToDefaults();
            });
            btnReset.disabled = true;
            const updateResetState = () => {
                btnReset.disabled = !sessionState.isCustomized();
            };
            sessionState.on('knobsCustomizedChanged', updateResetState);
            sessionState.on('paletteChanged', updateResetState);
        }

        // Wire Save / Load Config buttons
        const btnSaveConfig = document.getElementById('btn-save-config');
        if (btnSaveConfig) {
            btnSaveConfig.addEventListener('click', () => { handleSaveConfig(); });
        }
        const btnLoadConfig = document.getElementById('btn-load-config');
        if (btnLoadConfig) {
            btnLoadConfig.addEventListener('click', () => { handleLoadConfig(); });
        }

        // ─── Advanced Panel: Dropdowns & Checkboxes ───────────────
        // Wire all <select> dropdowns (change → updateParameter)
        // Note: 'meshSize' is intentionally excluded here — MechanicalKnobs owns
        // #picker-meshSize ('355-31' paired SAATI presets + #custom-mesh-row + #revert-meshSize).
        const PICKER_DEFS = [
            'engineType', 'splitMode', 'quantizer', 'distanceMetric', 'centroidStrategy', 'vibrancyMode',
            'substrateMode', 'ditherType', 'preprocessingIntensity'
        ];
        for (const key of PICKER_DEFS) {
            const picker = document.getElementById(`picker-${key}`);
            if (picker) {
                picker.addEventListener('change', (e) => {
                    sessionState.updateParameter(key, e.target.value);
                });
            }
            // Revert button
            const revertBtn = document.getElementById(`revert-${key}`);
            if (revertBtn) {
                revertBtn.addEventListener('click', () => {
                    sessionState.resetKnob(key);
                });
            }
        }

        // Wire all <input type="checkbox"> controls (change → updateParameter)
        const CHECKBOX_DEFS = [
            'enableHueGapAnalysis', 'enablePaletteReduction',
            'preserveWhite', 'preserveBlack', 'ignoreTransparent', 'medianPass'
        ];
        for (const key of CHECKBOX_DEFS) {
            const chk = document.getElementById(`chk-${key}`);
            if (chk) {
                chk.addEventListener('change', (e) => {
                    sessionState.updateParameter(key, e.target.checked);
                });
            }
            // Revert button
            const revertBtn = document.getElementById(`revert-${key}`);
            if (revertBtn) {
                revertBtn.addEventListener('click', () => {
                    sessionState.resetKnob(key);
                });
            }
        }

        // Sync Advanced pickers/checkboxes from config or state
        function syncAdvancedControls(source) {
            // Sync pickers — read from source (config obj or state)
            for (const key of PICKER_DEFS) {
                const picker = document.getElementById(`picker-${key}`);
                if (!picker) continue;
                const val = source[key];
                if (val !== undefined) {
                    picker.value = String(val);
                } else {
                    // Reset to first option when config doesn't specify (prevents stale browser cache)
                    picker.selectedIndex = 0;
                }
            }

            // Sync checkboxes
            for (const key of CHECKBOX_DEFS) {
                const chk = document.getElementById(`chk-${key}`);
                if (!chk) continue;
                const val = source[key];
                if (val !== undefined) {
                    chk.checked = !!val;
                }
            }

            // Sync revert icons for pickers and checkboxes
            for (const key of [...PICKER_DEFS, ...CHECKBOX_DEFS]) {
                const revertBtn = document.getElementById(`revert-${key}`);
                if (revertBtn) {
                    const dflt = sessionState.getKnobDefault(key);
                    const cur = source[key];
                    revertBtn.style.display = (dflt != null && cur !== dflt) ? 'inline-block' : 'none';
                }
            }
        }

        // Sync on config change (archetype swap, structural param change, reset)
        sessionState.on('configChanged', (config) => {
            syncAdvancedControls(config);
        });

        // Sync on proxy ready (initial load — pickers must reflect archetype values)
        sessionState.on('proxyReady', () => {
            syncAdvancedControls(sessionState.getState());
        });

        // ─── Structural change confirmation ─────────────────────
        const confirmBanner = document.getElementById('structural-confirm');
        const confirmOk = document.getElementById('structural-confirm-ok');
        const confirmCancel = document.getElementById('structural-confirm-cancel');

        sessionState.on('confirmStructuralChange', () => {
            if (confirmBanner) confirmBanner.setAttribute('style', 'display: block');
        });

        sessionState.on('revertParameter', ({ key, value }) => {
            if (confirmBanner) confirmBanner.setAttribute('style', 'display: none');
            // Snap slider/picker back to current value
            syncAdvancedControls(sessionState.getState());
            if (knobs) knobs.syncFromConfig(sessionState.getState());
        });

        if (confirmOk) {
            confirmOk.addEventListener('click', () => {
                confirmBanner.setAttribute('style', 'display: none');
                sessionState.confirmStructuralChange();
            });
        }
        if (confirmCancel) {
            confirmCancel.addEventListener('click', () => {
                confirmBanner.setAttribute('style', 'display: none');
                sessionState.cancelStructuralChange();
            });
        }

        // Progress events from SessionState (heavy CPU phases during loadImage)
        sessionState.on('progress', (data) => {
            _showProgress(data.label, data.percent);
        });

        // Carousel cards built during ingest — user sees them populate in real time.
        sessionState.on('carouselReady', () => {
            // Cards are built by ArchetypeCarousel._rebuild().
        });

        // Background scoring progress — update splash + stats panel ΔE.
        sessionState.on('archetypeScored', (data) => {
            const state = sessionState.getState();
            if (data.id === state.activeArchetypeId) {
                _setStatRated(document.getElementById('stat-delta'), 'deltaE', data.meanDeltaE, '\u0394E ');
            }
            // Update splash progress with scoring count
            _updateScoringProgress(data.computed, data.total);
        });

        // Track explicit manual archetype selection from carousel clicks so
        // scoringComplete never overrides the user's choice.
        sessionState.on('userSwappedArchetype', () => {
            _userSwappedArchetype = true;
        });

        const _revealWorkspaceUI = () => {
            const img = document.getElementById('preview-img');
            if (img) img.style.display = 'block';
            const placeholder = document.getElementById('preview-placeholder');
            if (placeholder) placeholder.style.display = 'none';
            const finalizeRow = document.getElementById('finalize-row');
            if (finalizeRow) finalizeRow.style.display = '';
            const hudPanel = document.getElementById('hud-panel');
            if (hudPanel) hudPanel.style.display = '';
            const surgeonEl = document.getElementById('palette-surgeon');
            if (surgeonEl) surgeonEl.style.display = 'block';
            const carouselElShow = document.getElementById('carousel');
            if (carouselElShow) carouselElShow.style.display = '';
            for (const id of ['carousel-filter-label', 'carousel-sort-label']) {
                const el = document.getElementById(id);
                if (el) el.style.display = 'inline';
            }
            for (const id of ['carousel-filter-select', 'carousel-sort-select']) {
                const el = document.getElementById(id);
                if (el) el.style.display = 'inline-block';
            }
            const sortDirEl = document.getElementById('carousel-sort-dir');
            if (sortDirEl) sortDirEl.style.display = 'inline-flex';
            const proxyResLabel = document.getElementById('proxy-resolution-label');
            if (proxyResLabel) proxyResLabel.style.display = 'inline';
            const proxyResEl = document.getElementById('proxy-resolution');
            if (proxyResEl) proxyResEl.style.display = 'inline-block';
            const previewZoomLabel = document.getElementById('preview-zoom-label');
            if (previewZoomLabel) previewZoomLabel.style.display = 'inline';
            const previewZoomEl = document.getElementById('preview-zoom');
            if (previewZoomEl) previewZoomEl.style.display = 'inline-block';
            const headerHelpBtn = document.getElementById('header-help-btn');
            if (headerHelpBtn) headerHelpBtn.style.display = 'inline-block';
            const btnTrapInspectEl = document.getElementById('btn-trap-inspect');
            if (btnTrapInspectEl) {
                btnTrapInspectEl.style.display = 'inline-block';
                btnTrapInspectEl.disabled = !(sessionState.state.trapSize > 0);
            }
            _hideProgress();
        };
        sessionState.on('revealUI', _revealWorkspaceUI);

        // Background scoring done — ArchetypeCarousel's listener already sorted cards;
        // ensure Card 1 (top-ranked) is active unless user explicitly picked one, then reveal UI.
        sessionState.on('scoringComplete', async () => {
            const topCardId = carousel && typeof carousel.getFirstCardId === 'function'
                ? carousel.getFirstCardId()
                : null;
            if (topCardId && !_userSwappedArchetype && sessionState.state.activeArchetypeId !== topCardId) {
                try {
                    await sessionState.swapArchetype(topCardId);
                } catch (err) {
                    logger.log(`[Navigator] Could not auto-select top card ${topCardId}: ${err.message}`);
                }
            }
            const carouselEl = document.getElementById('carousel');
            if (carouselEl) carouselEl.scrollLeft = 0;

            // Let carousel re-sort and card swatches render before revealing
            setTimeout(_revealWorkspaceUI, 150);
        });

        // When the user clicks a card, update the stats panel ΔE & Info from stored values
        sessionState.on('archetypeChanged', () => {
            _setStatRated(document.getElementById('stat-delta'), 'deltaE', sessionState.getArchetypeDeltaE(), '\u0394E ');
            const infoObj = sessionState.getArchetypeInfo && sessionState.getArchetypeInfo();
            if (infoObj && infoObj.infoRetained != null) {
                const infoEl = document.getElementById('stat-info');
                _setStatRated(infoEl, 'info', infoObj.infoRetained, 'Retained ', '%');
                if (infoEl) {
                    const secPart = infoObj.sourceSectors > 0 ? ` \u00b7 Hues ${infoObj.keptSectors}/${infoObj.sourceSectors}` : '';
                    infoEl.title = `Vocab ${infoObj.vocabR2 != null ? infoObj.vocabR2.toFixed(1) : '?'}%${secPart} \u00b7 Edge ${infoObj.edgeSurvival != null ? (infoObj.edgeSurvival <= 1 ? (infoObj.edgeSurvival * 100).toFixed(1) : infoObj.edgeSurvival.toFixed(1)) : '?'}% (partition info retained)`;
                }
            }
        });

        // Pulse 1: dnaReady fires ~50ms after ingest — update DNA stats immediately
        sessionState.on('dnaReady', (dna) => {
            const sectorEl = document.getElementById('dominant-sector');
            if (sectorEl && dna && dna.dominant_sector) {
                sectorEl.textContent = `Dominant: ${dna.dominant_sector}`;
            }
            updateDNADisplay();
        });

        // Show dominant sector (kept for backward compat with imageLoaded)
        sessionState.on('imageLoaded', (data) => {
            const sectorEl = document.getElementById('dominant-sector');
            if (sectorEl && data.dna && data.dna.dominant_sector) {
                sectorEl.textContent = `Dominant: ${data.dna.dominant_sector}`;
            }
        });

        // proxyReady: image is posterized but scoring still in progress.
        // Don't show UI yet — wait for scoringComplete to reveal everything together.
        sessionState.on('proxyReady', () => {
            // Sync controls but keep UI hidden until scoring completes
        });

        // Update inline stats in doc-header on every posterization
        sessionState.on('previewUpdated', (data) => {
            _showHeaderStats(true);

            // Hide processing overlay if active
            const overlay = document.getElementById('processing-overlay');
            if (overlay) overlay.classList.remove('visible');

            const infoEl = document.getElementById('stat-info');
            const deltaEl = document.getElementById('stat-delta');
            if (infoEl && data.infoRetained && data.infoRetained.infoRetained != null) {
                const ir = data.infoRetained;
                _setStatRated(infoEl, 'info', ir.infoRetained, 'Retained ', '%');
                const secPart = ir.sourceSectors > 0 ? ` \u00b7 Hues ${ir.keptSectors}/${ir.sourceSectors}` : '';
                infoEl.title = `Vocab ${ir.vocabR2.toFixed(1)}%${secPart} \u00b7 Edge ${ir.edgeSurvival.toFixed(1)}% (partition info retained)`;
            }
            _setStatRated(deltaEl, 'deltaE', sessionState.getArchetypeDeltaE(), '\u0394E ');

            // DNA Fidelity display
            const dnaFidelityEl = document.getElementById('dna-fidelity-text');
            if (dnaFidelityEl && data.dnaFidelity) {
                const f = data.dnaFidelity;
                const score = Math.round(f.fidelity);
                _setStatRated(dnaFidelityEl, 'dna', score, 'DNA ');
                const hueDeg = f.hueShiftDeg != null ? f.hueShiftDeg : 0;
                const dc = f.global && f.global.c ? f.global.c.delta : 0;
                const dSigL = f.global && f.global.l_std_dev ? f.global.l_std_dev.delta : 0;
                const summary = `Hue ${hueDeg}\u00b0 \u00b7 \u0394C ${dc >= 0 ? '+' : ''}${dc.toFixed(1)} \u00b7 \u0394\u03c3L ${dSigL >= 0 ? '+' : ''}${dSigL.toFixed(1)}`;
                dnaFidelityEl.title = f.alerts.length
                    ? `${summary}\n${f.alerts.join('\n')}`
                    : `${summary} (no drift alerts)`;
            }

            updateMatchScore();
            updateDNADisplay();
        });

        sessionState.on('processingStart', () => {
            const overlay = document.getElementById('processing-overlay');
            if (overlay) overlay.classList.add('visible');
        });

        sessionState.on('error', (err) => {
            const overlay = document.getElementById('processing-overlay');
            if (overlay) overlay.classList.remove('visible');
            _hideProgress();
            showErrorDialog('Update Failed', (err && err.message) ? err.message : String(err || 'An unknown error occurred'));
        });

        // ─── Black Snap (preprocessing — load-time only) ─────────
        // Not a reactive knob: it must run once, on the full-resolution
        // source, before DNA/proxy/anything derives from it (see
        // SessionState._loadImageImpl). Changing it after a document is
        // already loaded can't take effect without rereading the document
        // from Photoshop — which also wipes palette edits (SessionState.reset()
        // is unconditional on reread). The knob-help bubble text is the only
        // warning given for this; toggling just rereads immediately.
        const chkBlackSnap = document.getElementById('chk-blackSnap');

        if (chkBlackSnap) {
            // Reflect the session's current value whenever a document loads
            // (covers both initial load and post-reread re-sync).
            //
            // Black Snap + dithering fight each other (dithering reintroduces
            // the dot-level noise Black Snap exists to clean up), so whenever
            // Black Snap is on, dithering is forced to 'none' here — after
            // the reread/archetype-match has run, since that's what actually
            // sets ditherType and would otherwise clobber a value set any
            // earlier. Only warns on the reread caused by actually checking
            // the box, not on every subsequent reread while it stays checked.
            sessionState.on('proxyReady', () => {
                chkBlackSnap.checked = !!sessionState.state.blackSnap;

                if (sessionState.state.blackSnap && sessionState.state.ditherType !== 'none') {
                    sessionState.updateParameter('ditherType', 'none');
                    const ditherPicker = document.getElementById('picker-ditherType');
                    if (ditherPicker) ditherPicker.value = 'none';
                    if (_blackSnapJustChecked) {
                        showToast('Dithering disabled — Black Snap works best without it.');
                    }
                }
                _blackSnapJustChecked = false;
            });

            chkBlackSnap.addEventListener('change', () => {
                sessionState.state.blackSnap = chkBlackSnap.checked;
                if (chkBlackSnap.checked) _blackSnapJustChecked = true;
                // No document loaded yet — nothing to reread, just set the
                // value for the next initial load.
                if (sessionState.proxyEngine) {
                    ingestActiveDocument(true, { isInternalReread: true });
                }
            });
        }

        // Black Snap darkness threshold (L* ceiling) — same load-time-only
        // nature as the checkbox above: a reread, not a reactive knob. 'input'
        // only updates the live label (cheap); 'change' (fires once, on
        // release) is what actually triggers the reread, so dragging the
        // slider doesn't fire a reread per pixel of movement.
        const knobBlackSnapLMax = document.getElementById('knob-blackSnapLMax');
        const blackSnapLMaxVal = document.getElementById('blackSnapLMax-val');

        if (knobBlackSnapLMax) {
            sessionState.on('proxyReady', () => {
                const v = sessionState.state.blackSnapLMax;
                knobBlackSnapLMax.value = v;
                if (blackSnapLMaxVal) blackSnapLMaxVal.textContent = v;
            });

            knobBlackSnapLMax.addEventListener('input', () => {
                if (blackSnapLMaxVal) blackSnapLMaxVal.textContent = knobBlackSnapLMax.value;
            });

            knobBlackSnapLMax.addEventListener('change', () => {
                const newValue = parseFloat(knobBlackSnapLMax.value);
                sessionState.state.blackSnapLMax = newValue;
                if (blackSnapLMaxVal) blackSnapLMaxVal.textContent = newValue;
                // Only matters (and only worth a reread) if Black Snap is
                // actually on — otherwise just store it for next time.
                if (sessionState.proxyEngine && sessionState.state.blackSnap) {
                    ingestActiveDocument(true, { isInternalReread: true });
                }
            });
        }

        // Wire error overlay OK button
        const btnOk = document.getElementById('btn-error-ok');
        if (btnOk) {
            btnOk.addEventListener('click', () => {
                const overlay = document.getElementById('error-overlay');
                if (overlay) overlay.setAttribute('style', 'display: none');
                // If no document was ingested, close the dialog entirely
                if (!currentDocId) {
                    _closeDialog();
                }
            });
        }

        // Wire confirm overlay OK/Cancel buttons
        const btnConfirmOk = document.getElementById('btn-confirm-ok');
        if (btnConfirmOk) {
            btnConfirmOk.addEventListener('click', () => _resolveConfirmDialog(true));
        }
        const btnConfirmCancel = document.getElementById('btn-confirm-cancel');
        if (btnConfirmCancel) {
            btnConfirmCancel.addEventListener('click', () => _resolveConfirmDialog(false));
        }

        // Wire help toggle button
        const btnHelp = document.getElementById('btn-help-toggle');
        if (btnHelp) {
            btnHelp.addEventListener('click', () => {
                const panel = document.getElementById('knobs-panel');
                if (panel) panel.classList.toggle('show-help');
                btnHelp.classList.toggle('active');
            });
        }

        // Per-control help toggle: click ? button to show/hide inline help
        const explicitHelpIds = new Set(['filter-help-btn', 'sort-help-btn']);
        document.querySelectorAll('.knob-help-btn').forEach(btn => {
            if (explicitHelpIds.has(btn.id)) return;
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                // Find the associated help text: walk from the knob-row, or from the button itself
                const row = btn.closest('.knob-row');
                let helpEl = null;
                let start = row || btn;
                let sibling = start.nextElementSibling;
                while (sibling && !sibling.classList.contains('knob-help')) {
                    sibling = sibling.nextElementSibling;
                }
                helpEl = sibling;
                if (helpEl) {
                    helpEl.classList.toggle('visible');
                    btn.classList.toggle('active', helpEl.classList.contains('visible'));
                }
            });
        });
        document.addEventListener('click', (e) => {
            if (!e.target.classList.contains('knob-help-btn')) {
                document.querySelectorAll('.knob-help.visible').forEach(el => el.classList.remove('visible'));
                document.querySelectorAll('.knob-help-btn.active').forEach(el => el.classList.remove('active'));
            }
        });

        // Show Traps toggle
        const btnTrapInspect = document.getElementById('btn-trap-inspect');
        const trapSlider = document.getElementById('knob-trapSize');
        if (btnTrapInspect && preview) {
            btnTrapInspect.addEventListener('click', () => {
                if (preview.isTrapOverlayActive()) {
                    preview.hideTrapOverlay();
                    btnTrapInspect.textContent = 'Show Traps';
                    btnTrapInspect.classList.remove('active');
                } else {
                    preview.showTrapOverlay();
                    if (preview.isTrapOverlayActive()) {
                        btnTrapInspect.textContent = 'Hide Traps';
                        btnTrapInspect.classList.add('active');
                    }
                }
            });

            // Disable while a palette swatch is highlighted; re-enable when cleared
            sessionState.on('highlightChanged', (data) => {
                const highlightActive = data.colorIndex >= 0 || !!data.ghostBuffer;
                if (highlightActive) {
                    if (btnTrapInspect.classList.contains('active')) {
                        btnTrapInspect.textContent = 'Show Traps';
                        btnTrapInspect.classList.remove('active');
                    }
                    btnTrapInspect.disabled = true;
                } else {
                    btnTrapInspect.disabled = !(sessionState.state.trapSize > 0);
                }
            });

            // Live overlay update + disabled state when trap slider changes
            if (trapSlider) {
                trapSlider.addEventListener('change', () => {
                    const hasTrap = sessionState.state.trapSize > 0;
                    btnTrapInspect.disabled = !hasTrap;
                    if (!hasTrap && preview.isTrapOverlayActive()) {
                        preview.hideTrapOverlay();
                        btnTrapInspect.textContent = 'Show Traps';
                        btnTrapInspect.classList.remove('active');
                        return;
                    }
                    if (preview.isTrapOverlayActive()) {
                        preview.showTrapOverlay();
                    }
                });
            }
        }

        // Wire Finalize button (<div role="button" tabindex="0"> for solid green Torq fill)
        const btnFinalize = upgradeActionDivButton(document.getElementById('btn-finalize'));
        if (btnFinalize) {
            btnFinalize.addEventListener('click', () => handleFinalize());
        }

        // Keyboard shortcuts
        // Blink comparator uses pointer events on Preview instead.
        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && surgeon) {
                surgeon.deselect();
            }
        });

        // Listen for manual dialog dismiss (X button / Escape).
        // Re-show immediately if the Photoshop color picker is still open
        // (its own batchPlay/executeAsModal call can trigger a close event
        // on this dialog before the picker interaction has finished).
        const dialogEl = document.getElementById('navigatorDialog');
        if (dialogEl) {
            dialogEl.addEventListener('close', () => {
                if (surgeon && surgeon.isPickerOpen()) {
                    logger.log('[Navigator] Dialog closed while picker open — re-showing');
                    dialogEl.showModal({
                        resize: "both",
                        size: { width: 1100, height: 850, minWidth: 500, minHeight: 400, maxWidth: 3000, maxHeight: 3000 }
                    });
                    return;
                }
                if (credits && typeof credits.isOpen === 'function' && credits.isOpen()) {
                    if (credits.isManifestoOpen) {
                        logger.log('[Navigator] Dialog closed while on Manifesto — closing manifesto, keeping credits open');
                        credits.closeManifesto();
                    } else {
                        logger.log('[Navigator] Dialog closed while on Credits — closing credits and re-showing');
                        credits.close();
                    }
                    dialogEl.showModal({
                        resize: "both",
                        size: { width: 1100, height: 850, minWidth: 500, minHeight: 400, maxWidth: 3000, maxHeight: 3000 }
                    });
                    return;
                }
                _onDialogDismissed();
            });
        }

        logger.log('[Navigator] Init complete');
    } catch (err) {
        logger.log('[Navigator] FATAL init error: ' + err.message);
        setStatus('Init error: ' + err.message);
    }
}

// ─── Document Validation & Ingest ────────────────────────

function validateDocument() {
    const info = PhotoshopBridge.getDocumentInfo();

    if (!info) {
        return { ok: false, title: 'No Document', message: 'Open a document in Photoshop first.' };
    }

    if (info.mode !== 'labColorMode') {
        return {
            ok: false,
            title: 'Wrong Color Mode',
            message: `Navigator requires a Lab color document.\n\nCurrent mode: ${info.mode}\n\nConvert via Image \u2192 Mode \u2192 Lab Color.`
        };
    }

    if (info.layerCount > 1) {
        return {
            ok: false,
            title: 'Flatten First',
            message: `Navigator requires a single-layer document.\n\nCurrent layers: ${info.layerCount}\n\nFlatten via Layer \u2192 Flatten Image.`
        };
    }

    if (info.hasSelection) {
        return {
            ok: false,
            title: 'Active Selection',
            message: 'Reveal operates on the entire document.\n\nDeselect via Select \u2192 Deselect (Cmd/Ctrl+D) before running Reveal.'
        };
    }

    return { ok: true, info };
}

function showErrorDialog(title, message) {
    const overlay = document.getElementById('error-overlay');
    const titleEl = document.getElementById('error-title');
    const msgEl = document.getElementById('error-message');

    if (!overlay) {
        logger.log(`[Navigator] Error: ${title} — ${message}`);
        return;
    }

    if (titleEl) titleEl.textContent = title;
    if (msgEl) msgEl.textContent = message;
    overlay.setAttribute('style', 'display: flex');
}

let _confirmDialogResolve = null;

function _resolveConfirmDialog(result) {
    const overlay = document.getElementById('confirm-overlay');
    if (overlay) overlay.setAttribute('style', 'display: none');
    const resolve = _confirmDialogResolve;
    _confirmDialogResolve = null;
    if (resolve) resolve(result);
}

/**
 * @returns {Promise<boolean>} true if the user confirmed, false if cancelled.
 */
function showConfirmDialog(title, message, confirmLabel = 'OK') {
    const overlay = document.getElementById('confirm-overlay');
    const titleEl = document.getElementById('confirm-title');
    const msgEl = document.getElementById('confirm-message');
    const okBtn = document.getElementById('btn-confirm-ok');

    if (!overlay) return Promise.resolve(true); // no UI to confirm with — don't block the caller

    // A second confirm while one is already pending shouldn't orphan the
    // first caller's promise.
    if (_confirmDialogResolve) _resolveConfirmDialog(false);

    if (titleEl) titleEl.textContent = title;
    if (msgEl) msgEl.textContent = message;
    if (okBtn) okBtn.textContent = confirmLabel;
    overlay.setAttribute('style', 'display: flex');

    return new Promise(resolve => { _confirmDialogResolve = resolve; });
}

/**
 * @param {boolean} showDialog - If true, validation errors show a modal dialog.
 *                                If false (auto-ingest), errors go to status bar only.
 * @param {Object} [opts]
 * @param {boolean} [opts.isInternalReread=false] - Preserve blackSnap/archetype only on internal reread.
 */
async function ingestActiveDocument(showDialog, { isInternalReread = false } = {}) {
    if (isIngesting) return;
    isIngesting = true;

    const sameDocument = isInternalReread;
    const preservedBlackSnap = (sameDocument && sessionState) ? sessionState.state.blackSnap : false;
    const preservedBlackSnapLMax = (sameDocument && sessionState)
        ? sessionState.state.blackSnapLMax
        : Reveal.BlackSnap.DEFAULT_L_MAX;
    const preservedArchetypeId = (sameDocument && sessionState) ? sessionState.state.activeArchetypeId : null;

    // Immediately clear stale content so old preview never flashes
    _clearUI();
    if (sessionState) {
        sessionState.reset();
        sessionState.state.blackSnap = preservedBlackSnap;
        sessionState.state.blackSnapLMax = preservedBlackSnapLMax;
    }


    _showProgress('Preparing\u2026', 0);
    await new Promise(r => setTimeout(r, 20)); // yield so progress bar paints

    try {
        const validation = validateDocument();
        if (!validation.ok) {
            if (showDialog) {
                showErrorDialog(validation.title, validation.message);
            }
            setStatus(validation.title);
            _hideProgress();
            currentDocId = null;
            return;
        }

        if (await PhotoshopBridge.hasActiveSelectionAsync()) {
            const selMsg = 'Reveal operates on the entire document.\n\nDeselect via Select \u2192 Deselect (Cmd/Ctrl+D) before running Reveal.';
            if (showDialog) {
                showErrorDialog('Active Selection', selMsg);
            }
            setStatus('Active Selection');
            _hideProgress();
            currentDocId = null;
            return;
        }

        // Track which document we're ingesting
        try {
            currentDocId = app.activeDocument ? app.activeDocument.id : null;
        } catch (_) {
            currentDocId = null;
        }

        updateDocumentHeader(validation.info);

        // ── Phase 1: INGEST — the slow bridge call (2-3s for large docs) ──
        _showProgress('Acquiring image data\u2026', 10);
        await new Promise(r => setTimeout(r, 20)); // yield so progress bar paints

        // Read full-res pixels — ProxyEngine handles downsampling internally.
        // PS GPU downsampling (targetSize) was tested but loses minority color
        // signals like green on the Jethro image. Photoshop's bicubic resample
        // averages out sparse green pixels that JS bilinear preserves.
        // The preservedUnifyThreshold fix helps but doesn't fully compensate.
        const { labPixels, width, height, originalWidth, originalHeight } =
            await PhotoshopBridge.getDocumentLab();
        logger.log(`[Navigator] Ingested ${width}x${height} from ${validation.info.name}`);

        // Must be set BEFORE loadImage() -- _loadImageImpl reads
        // this.imageResolution during the load itself (black snap's edge
        // radius, mechanical knobs' mesh dpi), not just afterward (trap
        // overlay, production commit). sessionState.reset() (called at the
        // top of this function) already zeroed it back to null; setting it
        // after loadImage would mean the load runs on unknown/stale data.
        // No fallback: validation.info.resolution is the real document
        // resolution (PhotoshopBridge reads doc.resolution directly), and
        // validateDocument() above already rejected the "no document" case.
        sessionState.imageResolution = validation.info.resolution;

        // ── Phases 2-3 are driven by SessionState.loadImage progress events ──
        // Progress screen stays visible until background scoring completes (scoringComplete event).
        await sessionState.loadImage(labPixels, width, height, originalWidth, originalHeight);

        // Restore a manually-picked archetype that loadImage's own DNA
        // auto-match just overwrote (same-document reread only — see
        // preservedArchetypeId above). Goes through the normal swap path
        // so pseudo-archetypes (Chameleon/Distilled/Salamander) and cached
        // per-archetype state restore correctly, same as a user-driven swap.
        if (preservedArchetypeId && preservedArchetypeId !== sessionState.state.activeArchetypeId) {
            try {
                logger.log(`[Navigator] Restoring archetype after reread: ${preservedArchetypeId}`);
                await sessionState.swapArchetype(preservedArchetypeId);
            } catch (err) {
                logger.log(`[Navigator] Could not restore archetype ${preservedArchetypeId}: ${err.message}`);
            }
            // swapArchetype() cancelled background scoring so scoringComplete will not fire —
            // reveal the workspace UI directly instead of hanging on the splash screen.
            sessionState.emit('revealUI');
        } else {
            _showProgress('Scoring archetypes\u2026', 85);
        }

    } catch (err) {
        logger.log(`[Navigator] Ingest failed: ${err.message}`);
        if (showDialog) {
            showErrorDialog('Ingest Failed', err.message);
        }
        setStatus('Error: ' + err.message);
        _hideProgress();
    } finally {
        isIngesting = false;
    }
}

function updateDocumentHeader(info) {
    const nameEl = document.getElementById('doc-name');

    if (!info) {
        info = PhotoshopBridge.getDocumentInfo();
    }

    if (!info) {
        if (nameEl) nameEl.textContent = 'No document';
        return;
    }

    if (nameEl) nameEl.textContent = info.name;
}

const HEADER_STAT_IDS = [
    'stat-archetype-name',
    'stat-sep-info', 'stat-info',
    'stat-sep-delta', 'stat-delta',
    'stat-sep-fidelity', 'dna-fidelity-text',
    'stat-sep-score', 'stat-score'
];

// Color-code a metric value: green = good, yellow = ok, red = bad.
// No labels — just the number in color. Thresholds calibrated for screen print.
function _rateColor(value, metric) {
    if (value == null || value !== value) return '#ccc';
    switch (metric) {
        case 'score':   // sortScore: lower = better
            if (value < 5)   return '#5cd65c';
            if (value < 8)   return '#8bd68b';
            if (value < 12)  return '#e0c97f';
            return '#e07f7f';
        case 'info':    // Partition Info Retained %: higher = better
            if (value >= 80) return '#5cd65c';
            if (value >= 70) return '#8bd68b';
            if (value >= 55) return '#e0c97f';
            return '#e07f7f';
        case 'deltaE':  // mean ΔE: lower = better
            if (value < 6)   return '#5cd65c';
            if (value < 10)  return '#8bd68b';
            if (value < 15)  return '#e0c97f';
            return '#e07f7f';
        case 'dna':     // DNA fidelity: higher = better
            if (value > 80)  return '#5cd65c';
            if (value > 65)  return '#8bd68b';
            if (value > 50)  return '#e0c97f';
            return '#e07f7f';
        case 'match':   // Match %: higher = better
            if (value > 70)  return '#5cd65c';
            if (value > 55)  return '#8bd68b';
            if (value > 40)  return '#e0c97f';
            return '#e07f7f';
        default: return '#ccc';
    }
}

function _setStatRated(el, metric, value, prefix, suffix) {
    if (!el) return;
    if (value == null || value !== value) { el.textContent = ''; return; }
    const num = Number.isInteger(value) ? value.toString() : value.toFixed(1);
    el.textContent = `${prefix}${num}${suffix || ''}`;
    el.style.color = _rateColor(value, metric);
}

function _showHeaderStats(visible) {
    const display = visible ? '' : 'none';
    for (const id of HEADER_STAT_IDS) {
        const el = document.getElementById(id);
        if (el) el.style.display = display;
    }
}

function updateMatchScore() {
    const scoreEl = document.getElementById('stat-score');
    const nameEl = document.getElementById('stat-archetype-name');
    if (!sessionState) return;

    const state = sessionState.getState();
    const activeId = state.activeArchetypeId;
    if (!activeId) return;

    // Find the active archetype's score from the ranked list
    const scores = sessionState.getAllArchetypeScores();
    const match = scores.find(s => s.id === activeId);

    if (scoreEl && match) {
        _setStatRated(scoreEl, 'match', match.score, 'Match ', '%');
    }

    // Update archetype name in stats line
    if (nameEl) {
        if (activeId === 'dynamic_interpolator') {
            nameEl.textContent = 'Chameleon';
        } else if (activeId === 'distilled') {
            nameEl.textContent = 'Distilled';
        } else {
            const Reveal = require('@electrosaur-labs/core');
            const archetypes = Reveal.ArchetypeLoader.loadArchetypes();
            const arch = archetypes.find(a => a.id === activeId);
            nameEl.textContent = arch ? arch.name : activeId;
        }
    }

}

function updateDNADisplay() {
    // DNA details removed from stats panel (consolidated to single line).
    // DNA score is now shown inline via updateMatchScore.
}

function setStatus(text) {
    const el = document.getElementById('status-text');
    if (el) el.textContent = text;
}

let _toastTimer = null;
/** Brief, non-blocking notice (e.g. an automatic side-effect the user should know about). */
function showToast(message, durationMs = 3500) {
    const el = document.getElementById('toast');
    if (!el) return;
    clearTimeout(_toastTimer);
    el.textContent = message;
    el.classList.add('visible');
    _toastTimer = setTimeout(() => el.classList.remove('visible'), durationMs);
}

// Phase swatch colors — one per progress step
const PHASE_COLORS = ['#e06060', '#e09040', '#d0c040', '#50b070', '#4090d0', '#8060c0'];
let _completedPhases = [];

function _showProgress(label, percent) {
    const bar = document.getElementById('ingest-progress');
    const fill = document.getElementById('ingest-progress-fill');
    const progressEl = document.getElementById('splash-progress');
    if (bar) bar.style.display = 'block';
    if (fill && percent != null) fill.style.width = percent + '%';

    if (progressEl) {
        const shortLabel = label.replace(/[\u2026.]+$/, '').trim();
        const pct = percent != null ? percent : 0;

        // If this is a new phase, move the previous one to [OK]
        const currentActive = progressEl.querySelector('.splash-active-text');
        if (currentActive && currentActive.textContent !== shortLabel.toUpperCase()) {
             _completedPhases.push(currentActive.textContent.toLowerCase());
        }

        let html = '<div class="splash-header">REVEAL CORE PROCESS LOG [v1.0.1]</div>';

        // Progress bar at top of process log so it is always visible
        html += '<div class="splash-bar"><div class="splash-bar-fill" style="width:' + pct + '%"></div></div>';

        // Completed phases with [OK]
        for (let i = 0; i < _completedPhases.length; i++) {
            html += '<div class="splash-line">' +
                _completedPhases[i].toUpperCase() + ': <span class="splash-ok">[OK]</span></div>';
        }

        // Current phase with [IN PROGRESS...]
        html += '<div class="splash-line">' +
            shortLabel.toUpperCase() + ': <span class="splash-active">[IN PROGRESS...]</span>' +
            '<span class="splash-active-text" style="display:none">' + shortLabel.toUpperCase() + '</span></div>';

        // Date
        const now = new Date();
        const dateStr = now.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }).toUpperCase() +
            ' | ' + now.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
        html += '<div class="splash-date">' + dateStr + '</div>';

        progressEl.innerHTML = html;
    }
    setStatus(label);
}

function _updateScoringProgress(computed, total) {
    const progressEl = document.getElementById('splash-progress');
    if (!progressEl) return;
    
    // Ensure "SCORING ARCHETYPES" is the active line if not already
    const activeText = progressEl.querySelector('.splash-active-text');
    if (!activeText || activeText.textContent !== 'SCORING ARCHETYPES') {
        _showProgress('Scoring archetypes\u2026', 85);
    }

    const pct = total > 0 ? Math.round(85 + (computed / total) * 15) : 90;
    const fill = document.getElementById('ingest-progress-fill');
    if (fill) fill.style.width = pct + '%';
    // Update just the progress bar and active line inside splash
    const barFill = progressEl.querySelector('.splash-bar-fill');
    if (barFill) barFill.style.width = pct + '%';
    const activeLine = progressEl.querySelector('.splash-active');
    if (activeLine) activeLine.textContent = `[${computed}/${total}] IN PROGRESS...`;
}

function _hideProgress() {
    const bar = document.getElementById('ingest-progress');
    const fill = document.getElementById('ingest-progress-fill');
    if (fill) fill.style.width = '100%';
    setTimeout(() => {
        if (bar) bar.style.display = 'none';
        if (fill) fill.style.width = '0%';
    }, 300);
    _completedPhases = [];
    setStatus('');
}

// ─── Save / Load Config ─────────────────────────────────
// Explicit, user-triggered persistence of the archetype/knobs/surgery
// config to a standalone JSON file — distinct from the XMP manifest
// baked into the PSD, which is passive provenance only. Blind replay by
// design (SessionState.applySavedConfig docstring): no attempt here to
// verify the loaded file matches the current document.

function _suggestedConfigFilename() {
    const info = PhotoshopBridge.getDocumentInfo();
    if (info && info.name) {
        const base = info.name.replace(/\.[^.]+$/, '');
        return `${base}-reveal.json`;
    }
    return 'reveal.json';
}

async function handleSaveConfig() {
    if (!sessionState || !sessionState.proxyEngine) return;

    let config;
    try {
        config = sessionState.exportSavedConfig();
    } catch (err) {
        showErrorDialog('Save Config Failed', err.message || String(err));
        return;
    }

    try {
        const file = await storage.localFileSystem.getFileForSaving(_suggestedConfigFilename(), { types: ['json'] });
        if (!file) return; // user cancelled the dialog

        // getFileForSaving() returns the chosen entry whether or not it
        // already existed on disk -- a non-empty read means the user
        // picked an existing file's name, so confirm before clobbering it.
        let alreadyExists = false;
        try {
            const existing = await file.read();
            alreadyExists = !!existing && existing.length > 0;
        } catch (_) { alreadyExists = false; }

        if (alreadyExists) {
            const proceed = await showConfirmDialog(
                'Overwrite File?',
                `"${file.name}" already exists and will be overwritten. Continue?`,
                'Overwrite'
            );
            if (!proceed) return;
        }

        await file.write(JSON.stringify(config, null, 2));
        showToast('Config saved');
    } catch (err) {
        logger.log('[Navigator] Save config failed: ' + (err && err.message));
        showErrorDialog('Save Config Failed', err.message || String(err));
    }
}

async function handleLoadConfig() {
    if (!sessionState || !sessionState.proxyEngine) return;
    if (isProductionRunning || isIngesting) return;

    let file;
    try {
        file = await storage.localFileSystem.getFileForOpening({ types: ['json'] });
        if (!file) return; // user cancelled the dialog
    } catch (err) {
        showErrorDialog('Load Config Failed', err.message || String(err));
        return;
    }

    let config;
    try {
        const text = await file.read();
        config = JSON.parse(text);
    } catch (err) {
        showErrorDialog('Load Config Failed', 'Could not parse config file: ' + (err.message || String(err)));
        return;
    }

    // Lock out other actions that could race with the replay (archetype
    // swap + knob updates + palette surgery, each separately awaited).
    const btnSave = document.getElementById('btn-save-config');
    const btnLoad = document.getElementById('btn-load-config');
    const btnReset = document.getElementById('btn-reset-top');
    const btnFinalize = document.getElementById('btn-finalize');
    const carouselEl = document.getElementById('carousel');
    const toDisable = [btnSave, btnLoad, btnReset, btnFinalize].filter(Boolean);
    toDisable.forEach(b => { b.disabled = true; });
    if (carouselEl) carouselEl.style.pointerEvents = 'none';

    try {
        _userSwappedArchetype = true;
        await sessionState.applySavedConfig(config);
        showToast('Config applied');
    } catch (err) {
        logger.log('[Navigator] Apply config failed: ' + (err && err.message));
        showErrorDialog('Load Config Failed', err.message || String(err));
    } finally {
        toDisable.forEach(b => { b.disabled = false; });
        if (carouselEl) carouselEl.style.pointerEvents = '';
        // btnReset's disabled state is driven by isCustomized(), not a
        // plain re-enable — a replayed config is almost always "dirty"
        // relative to the archetype defaults.
        if (btnReset) btnReset.disabled = !sessionState.isCustomized();
    }
}

// ─── Finalize ────────────────────────────────────────────

async function handleFinalize() {
    if (!sessionState || !sessionState.proxyEngine) return;
    if (isProductionRunning) return;

    const labPalette = sessionState.getPalette();
    if (!labPalette || labPalette.length === 0) {
        showErrorDialog('No Palette', 'Navigate an archetype first.');
        return;
    }

    isProductionRunning = true;

    // Disable UI immediately
    const btn = document.getElementById('btn-finalize');
    const carouselEl = document.getElementById('carousel');
    if (btn) btn.disabled = true;
    if (carouselEl) carouselEl.style.pointerEvents = 'none';

    // Yield to repaint before heavy I/O
    await new Promise(r => setTimeout(r, 50));

    try {
        const worker = new ProductionWorker(sessionState);
        const result = await worker.execute();

        logger.log(`[Navigator] Production render complete: ${result.layerCount} layers, ${result.elapsedMs}ms`);

        // Dismiss dialog — work is done
        _closeDialog();

    } catch (err) {
        // DIAGNOSTIC (2026-11-11): err.message has been showing up as the
        // literal string "undefined" — meaning err is NOT a standard Error
        // (or at least .message isn't populated). Dumping everything we can
        // get out of it to find out what it actually is before guessing
        // again at the root cause.
        let diag = `typeof=${typeof err}`;
        try { diag += ` name=${err && err.name}`; } catch (_) {}
        try { diag += ` number=${err && err.number}`; } catch (_) {}
        try { diag += ` description=${err && err.description}`; } catch (_) {}
        try { diag += ` keys=${err ? Object.getOwnPropertyNames(err).join(',') : 'n/a'}`; } catch (_) {}
        try { diag += ` json=${JSON.stringify(err)}`; } catch (_) {}
        try { diag += ` stack=${err && err.stack}`; } catch (_) {}
        logger.log('[Navigator] Production render failed: ' + err.message);
        logger.log('[Navigator] Production render failure DIAGNOSTIC: ' + diag);
        showErrorDialog('Production Failed', err.message);
        // Restore UI on failure
        if (btn) btn.disabled = false;
        if (carouselEl) carouselEl.style.pointerEvents = '';
    } finally {
        isProductionRunning = false;
    }
}

/** Dismiss the dialog after successful render and reset UI for next invocation. */
function _closeDialog() {
    _resetFinalizeUI();

    currentDocId = null;
    dialogOpen = false;

    // Close dialog FIRST — before reset, so the UI dismisses immediately
    const dialog = document.getElementById('navigatorDialog');
    if (dialog) {
        try {
            dialog.close('done');
            logger.log('[Navigator] Dialog closed');
        } catch (err) {
            logger.log('[Navigator] dialog.close() failed: ' + err.message);
        }
    }

    // Clear session state after dialog is dismissed
    try {
        if (sessionState) sessionState.reset();
    } catch (err) {
        logger.log('[Navigator] reset() failed: ' + err.message);
    }
}

/** Reset finalize-related UI elements to their initial state. */
function _resetFinalizeUI() {
    const btn = document.getElementById('btn-finalize');
    const carouselEl = document.getElementById('carousel');
    if (btn) btn.disabled = false;
    if (carouselEl) carouselEl.style.pointerEvents = '';
}

// ─── UI Reset ────────────────────────────────────────────

/**
 * Immediately clear all visible UI to blank state.
 * Called at the start of every new ingest so stale content from the
 * previous session never flashes on screen.
 */
function _clearUI() {
    // Hide preview image, show placeholder
    const img = document.getElementById('preview-img');
    const placeholder = document.getElementById('preview-placeholder');
    if (img) img.style.display = 'none';
    if (placeholder) {
        placeholder.style.display = 'flex';
        placeholder.style.color = '';
        // Restore splash structure if it was replaced by an error message
        if (!placeholder.querySelector('#splash-progress')) {
            placeholder.innerHTML = '<div id="splash-progress"></div>';
        }
        const progress = placeholder.querySelector('#splash-progress');
        if (progress) progress.textContent = 'Loading\u2026';
    }

    // Hide palette surgeon (preserve its internal DOM built by PaletteSurgeon) and clear+hide carousel
    const surgeonEl = document.getElementById('palette-surgeon');
    if (surgeonEl) {
        surgeonEl.style.display = 'none';
    }
    const carouselEl = document.getElementById('carousel');
    if (carouselEl) {
        carouselEl.innerHTML = '';
        carouselEl.style.display = 'none';
    }

    // Hide inline stats in header
    _showHeaderStats(false);

    // Hide finalize row
    const finalizeRow = document.getElementById('finalize-row');
    if (finalizeRow) finalizeRow.style.display = 'none';

    // Hide right panel and header controls (shown on proxyReady)
    const hudPanel = document.getElementById('hud-panel');
    if (hudPanel) hudPanel.style.display = 'none';
    for (const id of ['carousel-filter-label', 'carousel-filter-select', 'carousel-sort-label', 'carousel-sort-select', 'carousel-sort-dir']) {
        const el = document.getElementById(id);
        if (el) el.style.display = 'none';
    }
    const filterSel = document.getElementById('carousel-filter-select');
    if (filterSel) filterSel.value = 'top';
    const sortSel = document.getElementById('carousel-sort-select');
    if (sortSel) sortSel.value = 'score';
    const proxyResEl = document.getElementById('proxy-resolution');
    if (proxyResEl) { proxyResEl.style.display = 'none'; proxyResEl.value = '1000'; }
    Reveal.ProxyEngine.setProxyTargetSize(1000);
    const proxyResLabel = document.getElementById('proxy-resolution-label');
    if (proxyResLabel) proxyResLabel.style.display = 'none';
    const previewZoomLabel = document.getElementById('preview-zoom-label');
    if (previewZoomLabel) previewZoomLabel.style.display = 'none';
    const previewZoomEl = document.getElementById('preview-zoom');
    if (previewZoomEl) { previewZoomEl.style.display = 'none'; previewZoomEl.value = 'fit'; }
    const headerHelpBtn = document.getElementById('header-help-btn');
    if (headerHelpBtn) headerHelpBtn.style.display = 'none';
    const headerHelpText = document.getElementById('header-help-text');
    if (headerHelpText) headerHelpText.classList.remove('visible');
    if (preview) preview.resetZoom();
    _userSwappedArchetype = false;
    const btnTrapInspectReset = document.getElementById('btn-trap-inspect');
    if (btnTrapInspectReset) { btnTrapInspectReset.style.display = 'none'; btnTrapInspectReset.textContent = 'Show Traps'; btnTrapInspectReset.classList.remove('active'); }

    // Reset all pickers to first option (prevents stale browser/UXP cache),
    // then restore #picker-meshSize to its canonical 355-31 default.
    document.querySelectorAll('#knobs-panel select, #advanced-panel select').forEach(sel => { sel.selectedIndex = 0; });
    const meshPicker = document.getElementById('picker-meshSize');
    if (meshPicker) meshPicker.value = '355-31';
    document.querySelectorAll('#knobs-panel input[type="checkbox"], #advanced-panel input[type="checkbox"]').forEach(chk => {
        chk.checked = chk.defaultChecked;
    });

    // Clear status
    setStatus('');
}

/**
 * Handle dialog dismissed by user (X button / Escape) without Commit.
 * Resets state so the next invocation starts clean.
 */
function _onDialogDismissed() {
    if (!dialogOpen) return;
    logger.log('[Navigator] Dialog dismissed by user');

    currentDocId = null;
    dialogOpen = false;
    if (sessionState) sessionState.reset();
    _clearUI();
}

// ─── Show Dialog (command entrypoint) ────────────────────

async function showDialog() {
    try {
        const dialog = document.getElementById('navigatorDialog');
        if (!dialog) {
            logger.log('[Navigator] Dialog element not found');
            return;
        }

        // Initialize plugin on first open
        if (!sessionState) {
            initPlugin();
        }

        // Guard against re-entry while Navigator is already open
        if (dialogOpen) {
            logger.log('[Navigator] Already open — ignoring re-invocation');
            return;
        }

        // Reset any stale state from previous session
        if (sessionState) sessionState.reset();
        _clearUI();

        dialogOpen = true;

        try {
            // Validate before showing dialog — reject with native PS alert (no big dialog)
            const validation = validateDocument();
            if (!validation.ok) {
                dialogOpen = false;
                await app.showAlert(validation.title + '\n\n' + validation.message);
                return;
            }

            if (await PhotoshopBridge.hasActiveSelectionAsync()) {
                dialogOpen = false;
                await app.showAlert(
                    'Active Selection\n\nReveal operates on the entire document.\n\nDeselect via Select \u2192 Deselect (Cmd/Ctrl+D) before running Reveal.'
                );
                return;
            }

            // Show dialog immediately — user sees empty Navigator with status text.
            // Ingest runs inside the visible dialog; UI populates when ready.
            // EXPERIMENT (showModal): was dialog.show(...) — testing whether a
            // true modal dialog stops Ctrl/Alt+digit from leaking to Photoshop's
            // main window and firing its opacity shortcut (see history pollution
            // bug). Must verify executeAsModal-based production commit and the
            // native showColorPicker batchPlay still work from inside this.
            dialog.showModal({
                resize: "both",
                size: {
                    width: 1100,
                    height: 850,
                    minWidth: 500,
                    minHeight: 400,
                    maxWidth: 3000,
                    maxHeight: 3000
                }
            });
        } catch (openErr) {
            dialogOpen = false;
            throw openErr;
        }

        await ingestActiveDocument(false);

        logger.log('[Navigator] Dialog shown');

    } catch (err) {
        logger.log('[Navigator] Error showing dialog: ' + err.message);
    }
}

// ─── UXP Entrypoints ────────────────────────────────────

logBuildBanner();
entrypoints.setup({
    commands: {
        "navigator.showDialog": showDialog
    }
});

// Initialize on load
initPlugin();
