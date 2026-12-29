// Compact top bar (Windows): there is no native title bar, so the app's own
// header is the title bar. It drags the window (style.css) and holds the app's
// own minimize, maximize and close buttons, which this file wires up.
// With the standard title bar, and outside the desktop app, nothing here runs
// and the buttons stay hidden. See backend/services/window-chrome.js.
(function () {
    'use strict';

    const api = window.electronAPI;
    if (!api || api.compactTitleBar !== true || typeof api.windowControl !== 'function') return;

    const root = document.documentElement;
    root.classList.add('compact-titlebar');

    // Maximize and Restore are two buttons; the stylesheet shows one of them.
    function setMaximized(maximized) {
        root.classList.toggle('window-maximized', maximized === true);
    }

    const BUTTONS = {
        windowMinimizeBtn: 'minimize',
        windowMaximizeBtn: 'toggle-maximize',
        windowRestoreBtn: 'toggle-maximize',
        windowCloseBtn: 'close',
    };

    function wire() {
        for (const [id, action] of Object.entries(BUTTONS)) {
            const button = document.getElementById(id);
            if (button) button.addEventListener('click', () => api.windowControl(action));
        }
    }

    if (typeof api.onWindowMaximized === 'function') api.onWindowMaximized(setMaximized);
    if (typeof api.getWindowChrome === 'function') {
        api.getWindowChrome().then((state) => setMaximized(state && state.maximized === true)).catch(() => {});
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', wire);
    else wire();
})();
