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
        // Dialogs open under the top bar; its height follows the text size.
        const bar = document.querySelector('.header');
        if (!bar) return;
        const measure = () => root.style.setProperty('--titlebar-height', `${bar.getBoundingClientRect().height}px`);
        measure();
        new ResizeObserver(measure).observe(bar, { box: 'border-box' });
    }

    // The content scrolls in its own box here (#appScroll, see style.css), not the
    // page. Keys pressed with nothing focused used to scroll the page, so they
    // are passed on to the box.
    function scrollKeys(event) {
        if (event.defaultPrevented || event.ctrlKey || event.altKey || event.metaKey) return;
        const target = event.target;
        const onPage = target === document.body || target === root;
        // Focus on a button or link in the top bar or the footer (closing Settings
        // puts it back on the gear) is outside the box as well.
        const onBar = !onPage && target instanceof Element && target.closest('.header, .footer') !== null;
        if (!onPage && !onBar) return;
        // These use the same keys themselves.
        if (onBar && target.closest('input, select, textarea, [contenteditable], [role="combobox"], [role="listbox"]')) return;
        // Space presses a focused button or follows a focused link.
        if (onBar && event.key === ' ') return;
        // A dialog is open: the page behind it stays where it is.
        if (document.body.classList.contains('modal-open') || document.body.style.overflow === 'hidden') return;
        const box = document.getElementById('appScroll');
        if (!box) return;
        const page = Math.max(40, box.clientHeight * 0.875);
        let top;
        if (event.key === 'PageDown' || (event.key === ' ' && !event.shiftKey)) top = box.scrollTop + page;
        else if (event.key === 'PageUp' || (event.key === ' ' && event.shiftKey)) top = box.scrollTop - page;
        else if (event.key === 'ArrowDown') top = box.scrollTop + 40;
        else if (event.key === 'ArrowUp') top = box.scrollTop - 40;
        else if (event.key === 'Home') top = 0;
        else if (event.key === 'End') top = box.scrollHeight;
        else return;
        event.preventDefault();
        box.scrollTo({ top });
    }
    document.addEventListener('keydown', scrollKeys);

    if (typeof api.onWindowMaximized === 'function') api.onWindowMaximized(setMaximized);
    if (typeof api.getWindowChrome === 'function') {
        api.getWindowChrome().then((state) => setMaximized(state && state.maximized === true)).catch(() => {});
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', wire);
    else wire();
})();
