document.addEventListener('DOMContentLoaded', () => {
    // Disclaimer modal (first launch)
    const modalDisclaimer = document.getElementById('modalDisclaimer');
    const btnDisclaimerAgree = document.getElementById('btnDisclaimerAgree');
    if (modalDisclaimer && btnDisclaimerAgree) {
        if (!localStorage.getItem('mt_disclaimer_accepted')) {
            modalDisclaimer.classList.add('active');
        }
        btnDisclaimerAgree.addEventListener('click', () => {
            localStorage.setItem('mt_disclaimer_accepted', '1');
            modalDisclaimer.classList.remove('active');
        });
    }

    // Reset all site data (bottom of Settings): clears calibrations,
    // offsets and every setting stored in localStorage, then reloads.
    const btnResetAllData = document.getElementById('btnResetAllData');
    if (btnResetAllData) {
        btnResetAllData.addEventListener('click', () => {
            if (!confirm('Reset ALL saved data for this site?\n\nThis clears all calibrations (VDDA, RL/RH, offsets, FR reference curves) and all settings stored on this browser, then reloads the page.\n\nThis cannot be undone.')) return;
            try { localStorage.clear(); } catch (e) { /* storage unavailable */ }
            try { sessionStorage.clear(); } catch (e) { /* storage unavailable */ }
            location.reload();
        });
    }

    // 0. Sidebar Collapse Toggle
    const btnToggleSidebar = document.getElementById('btnToggleSidebar');
    const sidebar = document.getElementById('sidebar');

    if (btnToggleSidebar && sidebar) {
        if (localStorage.getItem('sidebar_collapsed') === 'true') {
            sidebar.classList.add('collapsed');
        }

        btnToggleSidebar.addEventListener('click', () => {
            sidebar.classList.toggle('collapsed');
            localStorage.setItem('sidebar_collapsed', sidebar.classList.contains('collapsed'));
            // Dispatch resize event to trigger canvas redrawing
            window.dispatchEvent(new Event('resize'));
        });
    }

    // 1. Sidebar Tab Switching
    //    A single click shows the panel on its own (classic behaviour).
    //    A TRIPLE click (three quick clicks on the same entry) splits the
    //    window in two: the previously selected function stays on top, the
    //    clicked one opens at the bottom. The splitter between them can be
    //    dragged, a double click on it closes the split again.
    const navItems = document.querySelectorAll('.nav-item[data-panel]');
    const tabPanels = document.querySelectorAll('.tab-panel');
    const topBarTitle = document.getElementById('topBarTitle');
    const contentArea = document.querySelector('.content-area');

    let splitterEl = null;
    let splitTopId = null;      // the panel on top of a split window
    let splitBottomId = null;   // the panel at the bottom of a split window
    let lastSingleId = null;    // the panel that was shown on its own last

    function navItemFor(panelId) {
        if (!panelId) return null;
        for (const n of navItems) {
            if (n.getAttribute('data-panel') === panelId) return n;
        }
        return null;
    }

    function panelFor(item) {
        if (!item) return null;
        return document.getElementById('panel-' + item.getAttribute('data-panel'));
    }

    function setTitle(item) {
        if (!topBarTitle || !item) return;
        const textSpan = item.querySelector('span:not(.nav-item-icon)');
        if (textSpan) topBarTitle.innerText = textSpan.innerText;
    }

    // Panels that draw a canvas preview need a nudge when they become visible.
    function refreshPreviews() {
        if (window.updateSigPreview) setTimeout(() => window.updateSigPreview(), 20);
        if (window.updatePwmDacPreview) setTimeout(() => window.updatePwmDacPreview(), 20);
        if (window.updateLogicPreview) setTimeout(() => window.updateLogicPreview(), 20);
        if (window.renderFrCanvas) setTimeout(() => window.renderFrCanvas(), 20);
    }

    function showSingle(item) {
        const panel = panelFor(item);
        if (!panel) return;

        // leave the split mode
        if (contentArea) {
            contentArea.classList.remove('split-2');
            contentArea.style.removeProperty('--split-top');
        }
        if (splitterEl && splitterEl.parentNode) splitterEl.parentNode.removeChild(splitterEl);
        splitTopId = null;
        splitBottomId = null;

        navItems.forEach(n => n.classList.remove('active'));
        tabPanels.forEach(p => { p.classList.remove('active'); p.style.order = ''; });
        item.classList.add('active');
        panel.classList.add('active');
        lastSingleId = item.getAttribute('data-panel');

        setTitle(item);
        refreshPreviews();
        window.dispatchEvent(new Event('resize'));
    }

    function showSplit(topItem, bottomItem) {
        const topPanel = panelFor(topItem);
        const bottomPanel = panelFor(bottomItem);
        if (!topPanel || !bottomPanel || topItem === bottomItem) {
            showSingle(bottomItem);
            return;
        }

        navItems.forEach(n => n.classList.remove('active'));
        tabPanels.forEach(p => p.classList.remove('active'));
        topPanel.classList.add('active');
        bottomPanel.classList.add('active');
        // the grid places the items by their order: top, splitter, bottom
        topPanel.style.order = '1';
        bottomPanel.style.order = '3';

        if (!splitterEl) {
            splitterEl = document.createElement('div');
            splitterEl.className = 'panel-splitter';
            splitterEl.title = 'Drag to resize - double click to close the split';
            splitterEl.addEventListener('pointerdown', onSplitterDown);
            splitterEl.addEventListener('dblclick', () => {
                const item = navItemFor(splitBottomId);
                if (item) showSingle(item);
            });
        }
        splitterEl.style.order = '2';
        if (contentArea) {
            contentArea.appendChild(splitterEl);
            contentArea.classList.add('split-2');
        }

        splitTopId = topItem.getAttribute('data-panel');
        splitBottomId = bottomItem.getAttribute('data-panel');
        bottomItem.classList.add('active');   // the menu marks the current (bottom) window

        setTitle(bottomItem);
        refreshPreviews();
        window.dispatchEvent(new Event('resize'));
    }

    function onSplitterDown(e) {
        e.preventDefault();
        if (!contentArea) return;
        const rect = contentArea.getBoundingClientRect();
        if (splitterEl) splitterEl.classList.add('dragging');
        let raf = 0;
        const move = (ev) => {
            if (raf) return;
            raf = requestAnimationFrame(() => {
                raf = 0;
                const pct = ((ev.clientY - rect.top) / rect.height) * 100;
                const v = Math.min(85, Math.max(15, pct));
                contentArea.style.setProperty('--split-top', v + '%');
                window.dispatchEvent(new Event('resize'));
            });
        };
        const up = () => {
            window.removeEventListener('pointermove', move);
            window.removeEventListener('pointerup', up);
            window.removeEventListener('pointercancel', up);
            if (splitterEl) splitterEl.classList.remove('dragging');
            document.body.style.userSelect = '';
        };
        document.body.style.userSelect = 'none';
        window.addEventListener('pointermove', move);
        window.addEventListener('pointerup', up);
        window.addEventListener('pointercancel', up);
    }

    // The double click that splits the window can be switched off in the
    // settings page (Settings > Window).
    let splitEnabled = localStorage.getItem('mt_split_double_click') !== '0';
    let splitJustNow = false;
    const cfgSplitToggle = document.getElementById('cfgSplitOnDoubleClick');
    if (cfgSplitToggle) {
        cfgSplitToggle.checked = splitEnabled;
        cfgSplitToggle.addEventListener('change', () => {
            splitEnabled = cfgSplitToggle.checked;
            localStorage.setItem('mt_split_double_click', splitEnabled ? '1' : '0');
            if (!splitEnabled && splitTopId) {
                // close a split that is still open
                const item = navItemFor(splitBottomId);
                if (item) showSingle(item);
            }
        });
    }

    navItems.forEach(item => {
        // hint: a double click opens the panel in the second window
        const title = item.getAttribute('title') || '';
        if (title && title.indexOf('double click') < 0) {
            item.setAttribute('title', title + ' - double click: split the window');
        }
        let clickCount = 0;
        let lastClick = 0;
        let prevId = null;      // the panel selected before this click sequence
        item.addEventListener('click', () => {
            if (!splitEnabled) {
                clickCount = 0;
                showSingle(item);
                return;
            }
            // the click right after a split belongs to the same sequence -
            // ignore it, otherwise a triple click would close the split again
            if (splitJustNow) {
                splitJustNow = false;
                lastClick = Date.now();
                return;
            }
            const now = Date.now();
            if (now - lastClick >= 700) {
                // a new click sequence starts: remember what was selected
                // before it, so the double click can keep it on top
                prevId = lastSingleId;
                clickCount = 0;
            }
            clickCount++;
            lastClick = now;
            if (clickCount >= 2) {
                clickCount = 0;
                splitJustNow = true;
                setTimeout(function () { splitJustNow = false; }, 400);
                // split: the previously selected function stays on top
                const topItem = navItemFor(splitTopId || prevId) || item;
                showSplit(topItem, item);
            } else {
                showSingle(item);
            }
        });
    });

    // 2. Settings Toggle
    const btnSettings = document.getElementById('btnSettings');
    const voltConfig = document.getElementById('voltConfig');
    if (btnSettings && voltConfig) {
        btnSettings.addEventListener('click', () => {
            voltConfig.classList.toggle('collapsed');
        });
    }

    // 3. Mode Toggles
    //    - #modeToggle : DC / AC   (what kind of signal is averaged)
    //    - #funcToggle : V / A     (voltage or current)
    // Both only update the state here; the panel applies everything that
    // depends on it (cards, shunt fields, forced 1:1 input range).
    function bindToggle(toggleId, apply) {
        const toggle = document.getElementById(toggleId);
        if (!toggle) return;
        const options = toggle.querySelectorAll('.mode-toggle-option');
        options.forEach(opt => {
            opt.addEventListener('click', (e) => {
                // Prevent event bubbling if clicking exactly on option
                e.stopPropagation();

                options.forEach(o => o.classList.remove('active'));
                opt.classList.add('active');

                const value = opt.getAttribute('data-value');
                toggle.setAttribute('data-mode', value);
                apply(value);
            });
        });
    }

    bindToggle('modeToggle', (value) => {
        if (window.voltConfig) window.voltConfig.mode = value;
        if (window.onMultiModeChanged) window.onMultiModeChanged();
    });

    bindToggle('funcToggle', (value) => {
        if (window.voltConfig) window.voltConfig.function = value;
        if (window.onMultiModeChanged) window.onMultiModeChanged();
    });
    // The panel itself applies the mode-dependent UI on load (app.js runs
    // first, so the multimeter module syncs the initial state there).
    
    // Bias Toggle is handled by multimeter.js

});
