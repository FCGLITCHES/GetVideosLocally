// Compact top bar (Windows): the app's own header is the title bar, and Windows
// draws the minimize, maximize and close buttons into its corner. This file
// tells the stylesheet how much room those buttons take and keeps their colors
// in step with the theme. With the standard title bar (and outside the desktop
// app) there is no overlay and nothing here runs.
// See backend/services/window-chrome.js.
(function () {
    'use strict';

    const overlay = navigator.windowControlsOverlay;
    if (!overlay || typeof overlay.getTitlebarAreaRect !== 'function') return;

    const root = document.documentElement;
    const INSETS = ['--window-controls-left', '--window-controls-right'];
    let lastSent = '';

    function measure() {
        // Full screen has no window buttons: the header goes back to normal.
        const visible = overlay.visible === true;
        root.classList.toggle('compact-titlebar', visible);
        if (!visible) {
            INSETS.forEach((name) => root.style.removeProperty(name));
            return;
        }
        const area = overlay.getTitlebarAreaRect();
        // The header ends where the page scrollbar starts, so measure from there.
        const pageWidth = root.clientWidth || window.innerWidth;
        const px = (value) => `${Math.max(0, Math.round(value))}px`;
        root.style.setProperty('--window-controls-left', px(area.x));
        root.style.setProperty('--window-controls-right', px(pageWidth - area.x - area.width));
    }

    function toHex(color) {
        const value = String(color || '').trim();
        const short = value.match(/^#([0-9a-f])([0-9a-f])([0-9a-f])$/i);
        if (short) return `#${short[1]}${short[1]}${short[2]}${short[2]}${short[3]}${short[3]}`.toLowerCase();
        return /^#[0-9a-f]{6}$/i.test(value) ? value.toLowerCase() : '';
    }

    // The buttons sit at the end of the header, so they take the color the
    // header's gradient ends on, and the header's text color for their symbols.
    function syncColors() {
        const send = window.electronAPI && window.electronAPI.setTitleBarOverlay;
        if (typeof send !== 'function' || overlay.visible !== true) return;
        const style = getComputedStyle(root);
        const stops = style.getPropertyValue('--header-gradient').match(/#[0-9a-f]{3,8}\b/gi) || [];
        const color = toHex(stops[stops.length - 1]);
        const symbolColor = toHex(style.getPropertyValue('--header-text'));
        if (!color || !symbolColor) return;
        const key = `${color} ${symbolColor}`;
        if (key === lastSent) return;
        lastSent = key;
        send({ color, symbolColor, height: 40 });
    }

    function refresh() {
        measure();
        syncColors();
    }

    overlay.addEventListener('geometrychange', refresh);
    window.addEventListener('resize', measure);
    new MutationObserver(syncColors).observe(root, { attributes: true, attributeFilter: ['data-theme'] });
    document.addEventListener('DOMContentLoaded', refresh);
    refresh();
})();
