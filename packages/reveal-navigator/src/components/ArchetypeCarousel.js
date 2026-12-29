/**
 * ArchetypeCarousel - Horizontal card strip for archetype navigation
 *
 * Two-phase rendering:
 *   1. carouselReady — builds cards immediately with DNA scores (~400ms)
 *   2. scoringComplete — rebuilds with ΔE-sorted order (~7-18s background)
 *
 * Active card shows real palette swatches from proxy separation.
 * Vanilla+ pattern: subscribes to SessionState events.
 */

const Reveal = require("@electrosaur-labs/core");
const logger = require('@electrosaur-labs/core').logger;

const TOP_SHORTLIST_SIZE = 6;

// Sector → approximate hue for visual indicator
const SECTOR_HUES = {
    red: 0, orange: 30, yellow: 60, chartreuse: 90,
    green: 120, cyan: 180, azure: 210, blue: 240,
    purple: 270, magenta: 300, pink: 330, rose: 345
};

class ArchetypeCarousel {

    /**
     * @param {HTMLElement} container - DOM element to render cards into
     * @param {import('../state/SessionState')} sessionState
     */
    constructor(container, sessionState) {
        this._container = container;
        this._session = sessionState;
        this._cards = [];           // Ranked archetype data
        this._activeId = null;      // Currently active archetype
        this._hoveredId = null;
        this._activeFilter = 'top'; // Current group filter ('top', style group, or 'all')
        this._activeSort = 'score'; // Current sort axis
        this._sortAscending = true; // Sort direction
        this._eagerSet = null;      // Set of tier-1 archetype IDs (scored eagerly)

        // Listener bookkeeping for destroy() cleanup
        this._chipListeners = [];   // [{element, event, handler}]
        this._sessionListeners = []; // [{event, handler}]

        this._initFilterChips();
        this._initSortChips();
        this._initTooltip();
        this._bindEvents();
    }

    /**
     * Clean up all event listeners and DOM content.
     * Call before discarding the carousel instance.
     */
    destroy() {
        // Remove DOM chip listeners
        for (const { element, event, handler } of this._chipListeners) {
            element.removeEventListener(event, handler);
        }
        this._chipListeners = [];

        // Remove session event listeners
        for (const { event, handler } of this._sessionListeners) {
            this._session.off(event, handler);
        }
        this._sessionListeners = [];

        // Clear card DOM (implicitly removes card-level listeners)
        this._container.innerHTML = '';
        this._cards = [];
    }

    /**
     * Initialize filter dropdown (moved into top controls row).
     */
    _initFilterChips() {
        this._filterSelect = document.getElementById('carousel-filter-select');
        if (this._filterSelect) {
            const handler = (e) => {
                const group = e.target.value || 'top';
                if (group !== 'top' && !this._expanded) {
                    this._expandCarousel({ skipFilterSync: true });
                }
                this._setFilter(group, { autoSelectFirst: true });
            };
            this._filterSelect.addEventListener('change', handler);
            this._chipListeners.push({ element: this._filterSelect, event: 'change', handler });
        }
    }

    /**
     * Initialize sort dropdown + direction toggle (moved into top controls row).
     */
    _initSortChips() {
        this._sortSelect = document.getElementById('carousel-sort-select');
        this._sortDirBtn = document.getElementById('carousel-sort-dir');

        if (this._sortSelect) {
            const handler = (e) => {
                const axis = e.target.value || 'score';
                this._activeSort = axis;
                // DNA & Retained: higher is better (descending), others: lower is better (ascending)
                this._sortAscending = axis !== 'dna' && axis !== 'info';
                this._applySortChipState();
                this._sortCards();
            };
            this._sortSelect.addEventListener('change', handler);
            this._chipListeners.push({ element: this._sortSelect, event: 'change', handler });
        }

        if (this._sortDirBtn) {
            const dirHandler = () => {
                this._sortAscending = !this._sortAscending;
                this._applySortChipState();
                this._sortCards();
            };
            this._sortDirBtn.addEventListener('click', dirHandler);
            this._chipListeners.push({ element: this._sortDirBtn, event: 'click', handler: dirHandler });
        }
    }

    /**
     * Update sort dropdown & direction arrow state.
     */
    _applySortChipState() {
        if (this._sortSelect && this._sortSelect.value !== this._activeSort) {
            this._sortSelect.value = this._activeSort;
        }
        if (this._sortDirBtn) {
            this._sortDirBtn.textContent = this._sortAscending ? '\u25B2' : '\u25BC';
            this._sortDirBtn.title = this._sortAscending ? 'Ascending (click to flip)' : 'Descending (click to flip)';
        }
    }

    /**
     * Sort cards in the DOM by the active sort axis.
     */
    _sortCards() {
        // Only sort archetype cards (keep "Show All" pinned at the end)
        const cards = Array.from(this._container.querySelectorAll('.carousel-card:not(.carousel-more)'));
        if (cards.length === 0) return;

        const axis = this._activeSort;
        const asc = this._sortAscending;

        cards.sort((a, b) => {
            // Unscored (grayed) cards sink to bottom, preserving DNA order among themselves
            const aUnscored = a.classList.contains('unscored');
            const bUnscored = b.classList.contains('unscored');
            if (aUnscored && !bUnscored) return 1;
            if (!aUnscored && bUnscored) return -1;
            if (aUnscored && bUnscored) {
                const aDna = parseFloat(a.dataset.dnaScore) || 0;
                const bDna = parseFloat(b.dataset.dnaScore) || 0;
                return bDna - aDna;
            }

            let aVal, bVal;
            if (axis === 'score') {
                const aRaw = parseFloat(a.dataset.sortScore);
                const bRaw = parseFloat(b.dataset.sortScore);
                aVal = Number.isFinite(aRaw) ? aRaw : 999;
                bVal = Number.isFinite(bRaw) ? bRaw : 999;
            } else if (axis === 'de') {
                const aRaw = parseFloat(a.dataset.deltaE);
                const bRaw = parseFloat(b.dataset.deltaE);
                aVal = Number.isFinite(aRaw) ? aRaw : 999;
                bVal = Number.isFinite(bRaw) ? bRaw : 999;
            } else if (axis === 'dna') {
                const aRaw = parseFloat(a.dataset.dnaScore);
                const bRaw = parseFloat(b.dataset.dnaScore);
                aVal = Number.isFinite(aRaw) ? aRaw : 0;
                bVal = Number.isFinite(bRaw) ? bRaw : 0;
            } else if (axis === 'info') {
                const aRaw = parseFloat(a.dataset.infoRetained);
                const bRaw = parseFloat(b.dataset.infoRetained);
                aVal = Number.isFinite(aRaw) ? aRaw : -1;
                bVal = Number.isFinite(bRaw) ? bRaw : -1;
            } else if (axis === 'screens') {
                const aRaw = parseInt(a.dataset.screenCount, 10);
                const bRaw = parseInt(b.dataset.screenCount, 10);
                aVal = Number.isFinite(aRaw) && aRaw > 0 ? aRaw : 999;
                bVal = Number.isFinite(bRaw) && bRaw > 0 ? bRaw : 999;
            }
            const primary = asc ? aVal - bVal : bVal - aVal;
            if (primary !== 0) return primary;
            // Tiebreak by sortScore ascending (best composite quality first)
            const aScoreRaw = parseFloat(a.dataset.sortScore);
            const bScoreRaw = parseFloat(b.dataset.sortScore);
            const aScore = Number.isFinite(aScoreRaw) ? aScoreRaw : 999;
            const bScore = Number.isFinite(bScoreRaw) ? bScoreRaw : 999;
            return aScore - bScore;
        });

        // Re-insert sorted, update debug indices, apply recommended badges
        let recommendedCount = 0;
        for (let i = 0; i < cards.length; i++) {
            this._container.appendChild(cards[i]);

            // Update card sort label to reflect the active sort axis when helpful
            const sortLabel = cards[i].querySelector('.card-sort-label');
            if (sortLabel) {
                if (axis === 'screens' && cards[i].dataset.screenCount) {
                    sortLabel.textContent = `${cards[i].dataset.screenCount}c`;
                } else if (cards[i].dataset.infoRetained) {
                    sortLabel.textContent = `R:${Math.round(parseFloat(cards[i].dataset.infoRetained))}%`;
                }
            }

            // Recommended badges only when sorted by score (the composite metric)
            const oldBadge = cards[i].querySelector('.recommended-badge');
            if (oldBadge) oldBadge.remove();
            cards[i].classList.remove('recommended');
            if (axis === 'score') {
                const sortVal = parseFloat(cards[i].dataset.sortScore);
                if (!isNaN(sortVal) && sortVal < 900 && recommendedCount < 3) {
                    cards[i].classList.add('recommended');
                    recommendedCount++;
                }
            }

        }

        // Keep "Show All" button at the end of the strip when present
        if (this._moreBtn && this._moreBtn.parentNode === this._container) {
            this._container.appendChild(this._moreBtn);
        }

        this._scrollToActive();
    }

    /**
     * Apply a group filter to the carousel cards.
     * @param {string} group - 'all', 'faithful', 'graphic', or 'dramatic'
     */
    _setFilter(group, { autoSelectFirst = false } = {}) {
        this._activeFilter = group;

        if (this._filterSelect && this._filterSelect.value !== group) {
            this._filterSelect.value = group;
        }

        // Show/hide cards based on filter ('top' = tier 1 shortlist, 'all' = everything, else group)
        const cards = Array.from(this._container.querySelectorAll('.carousel-card'));
        let activeVisible = false;
        let firstVisibleId = null;
        cards.forEach(card => {
            if (card.classList.contains('carousel-more')) {
                card.setAttribute('style', group === 'top' ? '' : 'display: none;');
                return;
            }
            const visible = group === 'all'
                ? true
                : group === 'top'
                ? card.dataset.tier === '1'
                : card.dataset.group === group;
            card.setAttribute('style', visible ? '' : 'display: none;');
            if (visible) {
                if (!firstVisibleId) firstVisibleId = card.dataset.id;
                if (card.dataset.id === this._activeId) activeVisible = true;
            }
        });

        this._container.scrollLeft = 0;

        // If the currently active archetype is hidden by the new Show filter, select the first visible card
        if (autoSelectFirst && !activeVisible && firstVisibleId && firstVisibleId !== this._activeId) {
            const overlay = document.getElementById('processing-overlay');
            if (overlay) overlay.classList.add('visible');
            this._session.swapArchetype(firstVisibleId)
                .then(() => { if (overlay) overlay.classList.remove('visible'); })
                .catch(err => {
                    if (overlay) overlay.classList.remove('visible');
                    logger.error(`[ArchetypeCarousel] Filter auto-select failed: ${err.message}`);
                });
        }
    }

    /**
     * Create a shared tooltip element for description hover.
     */
    _initTooltip() {
        this._tooltipEl = document.createElement('div');
        this._tooltipEl.className = 'archetype-tooltip';
        this._tooltipEl.setAttribute('style', 'display: none;');
    }

    /**
     * Show tooltip above a card element.
     * @param {HTMLElement} card
     * @param {string} text
     */
    _showTooltip(card, text) {
        if (!text || !this._tooltipEl) return;
        this._tooltipEl.textContent = text;
        card.style.position = 'relative';
        card.appendChild(this._tooltipEl);
        this._tooltipEl.setAttribute('style', 'display: block;');
    }

    /**
     * Hide the tooltip.
     */
    _hideTooltip() {
        if (!this._tooltipEl) return;
        this._tooltipEl.setAttribute('style', 'display: none;');
        if (this._tooltipEl.parentNode) {
            this._tooltipEl.parentNode.removeChild(this._tooltipEl);
        }
    }

    /**
     * Derive trait badges from archetype parameters.
     * @param {Object} archetype
     * @returns {string[]} Trait names
     */
    _deriveTraits(archetype) {
        const params = archetype.parameters;
        if (!params) return [];

        const traits = [];
        if (params.blackBias > 5) traits.push('High Contrast');
        if (params.vibrancyBoost > 1.3) traits.push('Vivid');
        if (params.vibrancyBoost < 1.0 ||
            (params.vibrancyMode === 'linear' && params.blackBias < 3)) {
            traits.push('Soft');
        }
        if (params.vibrancyMode === 'linear' && params.paletteReduction >= 10) {
            traits.push('Flat');
        }
        return traits;
    }

    _bindEvents() {
        const on = (event, handler) => {
            this._session.on(event, handler);
            this._sessionListeners.push({ event, handler });
        };

        // Build carousel immediately when top-match preview is ready (DNA scores only).
        on('carouselReady', (data) => {
            this._rebuild(data.scores, data.eagerSet);
        });
        // Update individual card ΔE + edge survival + info retained as each archetype is scored in the background.
        on('archetypeScored', (data) => {
            this._updateCardDeltaE(data.id, data.meanDeltaE, data.targetColors, data.sortScore, data.edgeSurvival, data.infoRetained, data.keptSectors, data.sourceSectors);
        });
        // All scored — sort by displayed ΔE (includes live values from clicked cards).
        on('scoringComplete', () => {
            this.sortByDisplayedDeltaE();
        });
        on('archetypeChanged', (data) => {
            this._activeId = data.archetypeId;
            this._updateActiveCard();
        });
        on('configChanged', (config) => {
            if (config.id && config.id !== this._activeId) {
                this._activeId = config.id;
                this._updateActiveCard();
            }
        });
        // Rebuild swatches AFTER posterization completes (not before)
        on('previewUpdated', (data) => this._refreshActiveSwatches(data));

        // Dirty indicator — orange dot when knobs OR palette surgery is customized
        on('knobsCustomizedChanged', () => {
            this._updateCustomizedBadge(this._session.isCustomized());
        });
        on('paletteChanged', () => {
            this._updateCustomizedBadge(this._session.isCustomized());
        });
    }

    /**
     * Rebuild the full card strip from scored archetypes.
     * All cards are created and visible. Tier-1 (eager) cards get background-
     * scored with ΔE/edge data; tier-2 cards are grayed out until clicked.
     *
     * @param {Array} [scores] - Pre-sorted scores (by DNA or ΔE).
     * @param {Set<string>} [eagerSet] - Tier-1 IDs that will be eager-scored
     */
    _rebuild(scores, eagerSet) {
        if (!scores) scores = this._session.getAllArchetypeScores();
        if (!scores || scores.length === 0) return;

        const archetypes = Reveal.ArchetypeLoader.loadArchetypes();
        const archetypeMap = new Map(archetypes.map(a => [a.id, a]));

        // Active archetype from session state
        const state = this._session.getState();
        this._activeId = state.activeArchetypeId;

        this._cards = scores;
        this._eagerSet = eagerSet || null;

        const SYNTHETIC_IDS = new Set(['dynamic_interpolator', 'distilled', 'salamander']);

        // Score-ordered: all archetypes sorted by DNA score descending (no synthetic pinning)
        const orderedScores = scores.slice().sort((a, b) => (b.score || 0) - (a.score || 0));

        this._container.innerHTML = '';
        this._container.scrollLeft = 0;
        this._expanded = false;
        this._pendingCards = [];
        this._activeFilter = 'top';
        this._activeSort = 'score';
        this._sortAscending = true;
        if (this._filterSelect) {
            this._filterSelect.value = 'top';
            const topOpt = this._filterSelect.querySelector('option[value="top"]');
            const topCount = Math.min(TOP_SHORTLIST_SIZE, orderedScores.length);
            if (topOpt) topOpt.textContent = `Top ${topCount}`;
        }
        this._applySortChipState();

        for (let i = 0; i < orderedScores.length; i++) {
            const match = orderedScores[i];
            // Chameleon is synthetic — not in ArchetypeLoader
            const archetype = archetypeMap.get(match.id) || match._synthetic;
            if (!archetype) continue;

            const isSynth = SYNTHETIC_IDS.has(match.id);
            const isTier1 = !eagerSet || eagerSet.has(match.id);
            const card = this._createCard(match, archetype, i);
            card.dataset.tier = isTier1 ? '1' : '2';

            if (!isTier1) {
                card.classList.add('unscored');
            }

            if (isSynth) {
                card.classList.add('synthetic');
            }

            if (isTier1) {
                // Curated shortlist: show immediately
                this._container.appendChild(card);
            } else {
                // Remaining cards; revealed on "Show All" click
                this._pendingCards.push(card);
            }
        }

        // Add "Show All" button after curated shortlist
        this._moreBtn = document.createElement('div');
        this._moreBtn.className = 'carousel-card carousel-more';
        this._moreBtn.innerHTML = `<div class="card-name">Show All</div>`;
        this._moreBtn.addEventListener('pointerup', () => {
            this._expandCarousel({ skipFilterSync: true });
            this._setFilter('all');
        });
        this._container.appendChild(this._moreBtn);

        // Hide filter+sort until expanded (only synthetics visible initially)
        const filterRow = document.getElementById('carousel-filter-row');
        if (filterRow) filterRow.setAttribute('style', 'display: none;');

        // Scroll to first card (top-scored) on initial build
        const firstCard = this._container.querySelector('.carousel-card');
        if (firstCard) firstCard.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'nearest' });
    }

    /**
     * Expand the carousel: replace "More" with all remaining archetype cards.
     */
    _expandCarousel({ skipFilterSync = false } = {}) {
        if (this._expanded) return;
        this._expanded = true;

        // Remove "More" button
        if (this._moreBtn && this._moreBtn.parentNode) {
            this._moreBtn.remove();
        }

        // Append all stashed cards
        for (const card of this._pendingCards) {
            this._container.appendChild(card);
        }
        this._pendingCards = [];

        if (!skipFilterSync && this._activeFilter === 'top') {
            this._activeFilter = 'all';
            if (this._filterSelect) this._filterSelect.value = 'all';
        }
        if (this._activeFilter !== 'all') {
            this._setFilter(this._activeFilter);
        }
        this._sortCards();
        this._scrollToActive();
    }

    /**
     * Create a single archetype card element.
     * All cards start with hue indicators; only the active card
     * gets real swatches via _refreshActiveSwatches after posterization.
     */
    _createCard(match, archetype, sortIndex) {
        const isSynthetic = match.id === 'dynamic_interpolator' || match.id === 'distilled' || match.id === 'salamander';
        const isActive = match.id === this._activeId;
        const card = document.createElement('div');
        card.className = 'carousel-card' + (isActive ? ' active' : '');
        card.dataset.id = match.id;
        card.dataset.group = isSynthetic ? 'specialist' : (archetype.group || 'all');

        // Score bar — Retained % (0-100) when available, else inverted sortScore or DNA
        const hasSort = match.sortScore != null;
        const hasEdge = match.edgeSurvival != null;
        const hasDE = match.meanDeltaE != null;
        const hasScore = match.score != null;
        const hasInfo = match.infoRetained != null;
        const scorePercent = hasInfo
            ? Math.min(100, Math.max(0, match.infoRetained))
            : hasSort
            ? Math.min(100, Math.max(0, 100 - match.sortScore))
            : hasScore ? Math.min(100, Math.max(0, match.score)) : 0;

        const deStr = hasDE ? match.meanDeltaE.toFixed(1) : '-';
        const edgeStr = hasEdge ? (match.edgeSurvival * 100).toFixed(0) + '%' : '-';
        const infoStr = hasInfo ? Math.round(match.infoRetained) + '%' : '';
        const colorsStr = match.targetColors ? `${match.targetColors}c` : '';
        const dnaStr = match.score != null ? match.score.toFixed(0) + '%' : '';
        if (match.sortScore != null) card.dataset.sortScore = match.sortScore.toFixed(2);
        if (match.meanDeltaE != null) card.dataset.deltaE = match.meanDeltaE.toFixed(2);
        if (match.infoRetained != null) card.dataset.infoRetained = match.infoRetained.toFixed(1);
        if (match.score != null) card.dataset.dnaScore = match.score.toFixed(2);
        if (match.targetColors != null) card.dataset.screenCount = match.targetColors;
        const hueIndicator = this._buildHueIndicator(archetype);
        card.dataset.hueHtml = hueIndicator;

        const sortStr = match.sortScore != null ? Math.round(Math.min(100, Math.max(0, 100 - match.sortScore / 9))) : '';
        const labelStr = infoStr ? `R:${infoStr}` : sortStr;
        const secStr = (match.sourceSectors != null && match.sourceSectors > 0)
            ? ` (${match.keptSectors}/${match.sourceSectors} hues)`
            : '';
        const infoTitle = hasInfo ? `Retained ${match.infoRetained.toFixed(1)}%${secStr} \u00b7 ` : '';
        card.title = `${infoTitle}\u0394E ${deStr} \u00b7 Edge ${edgeStr} \u00b7 ${colorsStr || '?'} colors \u00b7 DNA ${dnaStr}`;
        card.innerHTML =
            `<div class="card-top-row">` +
                `<div class="card-name">${archetype.name}</div>` +
                `<span class="card-sort-label" title="Retained partition information">${labelStr}</span>` +
            `</div>` +
            `<div class="card-score-bar"><div class="card-score-fill" style="width:${scorePercent}%"></div></div>`;

        // Store description for tooltip
        const description = archetype.description || '';
        card.dataset.description = description;

        // Click → swap archetype
        // Use pointerup instead of click: UXP scrollable containers consume
        // the first click for focus, requiring a double-click to activate.
        card.addEventListener('pointerup', (e) => {
            if (match.id !== this._activeId) {
                this._session.emit('userSwappedArchetype', { archetypeId: match.id });
                const overlay = document.getElementById('processing-overlay');
                if (overlay) overlay.classList.add('visible');
                card.classList.add('scoring');
                // Yield to let overlay paint before heavy work
                setTimeout(() => {
                    this._session.swapArchetype(match.id)
                        .then(() => {
                            card.classList.remove('scoring');
                            if (overlay) overlay.classList.remove('visible');
                        })
                        .catch(err => {
                            card.classList.remove('scoring');
                            if (overlay) overlay.classList.remove('visible');
                            logger.error(`[ArchetypeCarousel] swapArchetype failed: ${err.message}`);
                        });
                }, 30);
            }
        });

        // Hover: tooltip + highlight
        card.addEventListener('mouseenter', () => {
            this._hoveredId = match.id;
            if (description) this._showTooltip(card, description);
        });

        card.addEventListener('mouseleave', () => {
            this._hoveredId = null;
            this._hideTooltip();
        });

        return card;
    }

    /**
     * Build a small hue dot strip from archetype preferred_sectors.
     */
    _buildHueIndicator(archetype) {
        const sectors = archetype.preferred_sectors || [];
        if (sectors.length === 0) {
            // Synthetic/universal — rainbow strip
            return [0, 30, 60, 120, 210, 300].map(h =>
                `<span class="card-swatch" style="background:hsl(${h},60%,50%)"></span>`
            ).join('');
        }
        return sectors.slice(0, 5).map(sector => {
            const hue = SECTOR_HUES[sector] !== undefined ? SECTOR_HUES[sector] : 0;
            return `<span class="card-swatch" style="background:hsl(${hue},60%,50%)"></span>`;
        }).join('');
    }

    /**
     * Get RGB palette colors that have at least one pixel assigned.
     * Filters out zero-coverage slots left by minVolume/merge so the
     * active card swatches match what PaletteSurgeon displays.
     */
    _getActiveRgbPalette() {
        const sep = this._session.getSeparationState();
        if (!sep) return null;
        const { rgbPalette, colorIndices } = sep;
        if (!rgbPalette || !colorIndices) return null;

        const counts = new Uint32Array(rgbPalette.length);
        for (let i = 0, len = colorIndices.length; i < len; i++) counts[colorIndices[i]]++;

        return rgbPalette.filter((_, i) => counts[i] > 0);
    }

    /**
     * Update a single card's displayed ΔE + edge survival from a background scoring event.
     * Skips the active card — its ΔE is synced to the live value by previewUpdated.
     */
    _updateCardDeltaE(id, meanDeltaE, targetColors, sortScore, edgeSurvival, infoRetained, keptSectors, sourceSectors) {
        let card = this._container.querySelector(`.carousel-card[data-id="${id}"]`);
        if (!card && this._pendingCards) {
            card = this._pendingCards.find(c => c.dataset.id === id);
        }
        if (!card) return;

        // Card has been scored — remove grayed-out state
        card.classList.remove('unscored');

        const de = meanDeltaE.toFixed(1);
        const edgeStr = edgeSurvival != null ? (edgeSurvival * 100).toFixed(0) + '%' : '-';
        const colorsStr = targetColors ? `${targetColors}c` : '';
        if (sortScore != null) card.dataset.sortScore = sortScore.toFixed(2);
        card.dataset.deltaE = meanDeltaE.toFixed(2);
        if (infoRetained != null) card.dataset.infoRetained = infoRetained.toFixed(1);
        if (targetColors != null) card.dataset.screenCount = targetColors;
        const scoreFill = card.querySelector('.card-score-fill');
        const fillPct = infoRetained != null
            ? Math.min(100, Math.max(0, infoRetained))
            : sortScore != null
            ? Math.min(100, Math.max(0, 100 - sortScore))
            : null;
        if (scoreFill && fillPct != null) {
            scoreFill.style.width = fillPct + '%';
        }
        // Show Retained % on the card label when available, else fallback to inverted sort score
        const sortLabel = card.querySelector('.card-sort-label');
        if (sortLabel) {
            if (infoRetained != null) {
                sortLabel.textContent = `R:${Math.round(infoRetained)}%`;
            } else if (fillPct != null) {
                sortLabel.textContent = Math.round(fillPct);
            }
        }
        // Update tooltip with full details
        const secStr = (sourceSectors != null && sourceSectors > 0)
            ? ` (${keptSectors}/${sourceSectors} hues)`
            : '';
        const infoPrefix = infoRetained != null ? `Retained ${infoRetained.toFixed(1)}%${secStr} \u00b7 ` : '';
        card.title = `${infoPrefix}\u0394E ${de} \u00b7 Edge ${edgeStr} \u00b7 ${colorsStr || '?'} colors`;
    }

    /**
     * Update which card has the 'active' highlight.
     * Does NOT refresh swatches — that's done by previewUpdated after
     * posterization completes with correct palette data.
     */
    _updateActiveCard() {
        // Auto-expand if active card is in pending list
        if (!this._expanded && this._pendingCards && this._pendingCards.some(c => c.dataset.id === this._activeId)) {
            this._expandCarousel();
        }
        const cards = this._container.querySelectorAll('.carousel-card');
        cards.forEach(card => {
            card.classList.toggle('active', card.dataset.id === this._activeId);
        });
        this._scrollToActive();
    }

    /**
     * Refresh swatches + stats on the active card AFTER posterization completes.
     * Also reverts all non-active cards back to hue indicators.
     *
     * @param {Object} data - previewUpdated event data (palette, elapsedMs, accuracyDeltaE)
     */
    _refreshActiveSwatches(data) {
        const cards = this._container.querySelectorAll('.carousel-card');

        cards.forEach(card => {
            const isActive = card.classList.contains('active');

            if (isActive) {
                card.classList.remove('unscored');

                if (data && data.infoRetained && data.infoRetained.infoRetained != null) {
                    const ir = data.infoRetained.infoRetained;
                    card.dataset.infoRetained = ir.toFixed(1);
                    const sortLabel = card.querySelector('.card-sort-label');
                    if (sortLabel && this._activeSort !== 'screens') sortLabel.textContent = `R:${Math.round(ir)}%`;
                }

                const rgbPalette = this._getActiveRgbPalette();
                if (!rgbPalette || rgbPalette.length === 0) return;
                card.dataset.screenCount = rgbPalette.length;
            }
        });
    }

    /**
     * Show or remove the orange "customized" dot on the active card's name.
     * @param {boolean} customized
     */
    _updateCustomizedBadge(customized) {
        const activeCard = this._container.querySelector('.carousel-card.active');
        if (!activeCard) return;

        const nameEl = activeCard.querySelector('.card-name');
        if (!nameEl) return;

        // Remove existing badge if any
        const existing = nameEl.querySelector('.card-customized');
        if (existing) existing.remove();

        if (customized) {
            const dot = document.createElement('span');
            dot.className = 'card-customized';
            dot.textContent = '\u2022';
            nameEl.appendChild(dot);
        }
    }

    /**
     * Return the archetype ID of the first card currently in the carousel.
     * @returns {string|null}
     */
    getFirstCardId() {
        const first = this._container.querySelector('.carousel-card:not(.carousel-more)');
        return first ? (first.dataset.id || null) : null;
    }

    /**
     * Re-sort carousel cards after scoring completes.
     * Switches to score sort (color-aware R), keeps the Top 6 winners as tier 1,
     * and stashes ranks 7+ behind "Show All" when collapsed.
     */
    sortByDisplayedDeltaE() {
        this._activeSort = 'score';
        this._sortAscending = true;
        this._applySortChipState();
        this._sortCards();

        // Assign tier 1 to Top 6 winners; move ranks 7+ out of collapsed strip
        const cards = Array.from(this._container.querySelectorAll('.carousel-card:not(.carousel-more)'));
        for (let i = 0; i < cards.length; i++) {
            const isTop = i < TOP_SHORTLIST_SIZE;
            cards[i].dataset.tier = isTop ? '1' : '2';
            if (!isTop && !this._expanded) {
                cards[i].remove();
                this._pendingCards.push(cards[i]);
            }
        }
        if (this._filterSelect) {
            const topOpt = this._filterSelect.querySelector('option[value="top"]');
            const topCount = Math.min(TOP_SHORTLIST_SIZE, cards.length);
            if (topOpt && topCount > 0) topOpt.textContent = `Top ${topCount}`;
        }
        if (this._activeFilter === 'top') {
            this._setFilter('top');
        }
    }

    _scrollToActive() {
        const activeCard = this._container.querySelector('.carousel-card.active');
        if (activeCard) {
            activeCard.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'nearest' });
        }
    }
}

module.exports = ArchetypeCarousel;
