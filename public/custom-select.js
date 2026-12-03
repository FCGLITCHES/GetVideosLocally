/*
 * The app's own dropdown list.
 *
 * Every <select> in the app keeps working as before: it stays in the page, holds
 * the value and fires "change". This file only replaces the list that opens.
 * Instead of the operating system's menu, a list drawn in the app's theme opens
 * under the field.
 *
 * It listens on the whole document, so selects added later (the setup wizard,
 * lists filled by script) are covered without any extra call.
 */
(function () {
    'use strict';

    const VIEWPORT_MARGIN = 8;
    const FIELD_GAP = 6;
    const MAX_PANEL_HEIGHT = 400;
    // A narrow field (the theme picker in the header) may open a wider list.
    const MIN_LIST_WIDTH = 220;
    const MIN_PANEL_HEIGHT = 120;
    const TYPEAHEAD_RESET_MS = 700;
    const SVG_NS = 'http://www.w3.org/2000/svg';

    let panelCount = 0;
    // The open list: { select, panel, rows: [{ element, option }], activeIndex, observer }
    let open = null;
    let typeahead = { text: '', at: 0 };
    let repositionFrame = 0;

    function isCustomSelect(element) {
        return element instanceof HTMLSelectElement
            && !element.multiple
            && element.size <= 1
            && !element.hasAttribute('data-native-select');
    }

    function selectFromEvent(event) {
        const target = event.target;
        if (!(target instanceof Element)) return null;
        const select = target.closest('select');
        return select && isCustomSelect(select) ? select : null;
    }

    function createCheckIcon() {
        const svg = document.createElementNS(SVG_NS, 'svg');
        svg.setAttribute('class', 'gvl-select-check');
        svg.setAttribute('viewBox', '0 0 24 24');
        svg.setAttribute('aria-hidden', 'true');
        const path = document.createElementNS(SVG_NS, 'path');
        path.setAttribute('d', 'm5 12.5 4.5 4.5L19 7.5');
        svg.appendChild(path);
        return svg;
    }

    function createRow(option, rows) {
        const row = document.createElement('div');
        row.className = 'gvl-select-option';
        row.setAttribute('role', 'option');
        row.id = `${open.panel.id}-option-${rows.length}`;
        row.dataset.index = String(rows.length);
        row.setAttribute('aria-selected', option.selected ? 'true' : 'false');
        if (option.disabled || option.parentElement?.disabled) {
            row.setAttribute('aria-disabled', 'true');
        }

        const label = document.createElement('span');
        label.className = 'gvl-select-option-label';
        label.textContent = option.label || option.textContent || '';
        row.title = label.textContent;
        row.append(label, createCheckIcon());
        rows.push({ element: row, option });
        return row;
    }

    function buildRows() {
        const { select, panel } = open;
        const rows = [];
        const fragment = document.createDocumentFragment();

        Array.from(select.children).forEach((child) => {
            if (child instanceof HTMLOptGroupElement) {
                const group = document.createElement('div');
                group.className = 'gvl-select-group';
                group.setAttribute('role', 'group');
                const heading = document.createElement('div');
                heading.className = 'gvl-select-group-label';
                heading.textContent = child.label;
                heading.id = `${panel.id}-group-${fragment.childElementCount}`;
                group.setAttribute('aria-labelledby', heading.id);
                group.appendChild(heading);
                Array.from(child.children).forEach((option) => {
                    if (option instanceof HTMLOptionElement && !option.hidden) {
                        group.appendChild(createRow(option, rows));
                    }
                });
                fragment.appendChild(group);
            } else if (child instanceof HTMLOptionElement && !child.hidden) {
                fragment.appendChild(createRow(child, rows));
            }
        });

        panel.replaceChildren(fragment);
        open.rows = rows;
    }

    function isRowEnabled(index) {
        const row = open?.rows[index];
        return Boolean(row) && row.element.getAttribute('aria-disabled') !== 'true';
    }

    function setActive(index, { scroll = true } = {}) {
        if (!open || !isRowEnabled(index)) return;
        open.rows.forEach((row, rowIndex) => {
            row.element.toggleAttribute('data-active', rowIndex === index);
        });
        open.activeIndex = index;
        open.select.setAttribute('aria-activedescendant', open.rows[index].element.id);
        if (scroll) scrollRowIntoView(open.rows[index].element);
    }

    function scrollRowIntoView(row) {
        const panel = open.panel;
        const top = row.offsetTop;
        const bottom = top + row.offsetHeight;
        if (top < panel.scrollTop) {
            panel.scrollTop = top - 6;
        } else if (bottom > panel.scrollTop + panel.clientHeight) {
            panel.scrollTop = bottom - panel.clientHeight + 6;
        }
    }

    function moveActive(step) {
        if (!open || open.rows.length === 0) return;
        let index = open.activeIndex;
        for (let tries = 0; tries < open.rows.length; tries += 1) {
            index += step;
            if (index < 0 || index >= open.rows.length) return;
            if (isRowEnabled(index)) {
                setActive(index);
                return;
            }
        }
    }

    function moveToEdge(fromStart) {
        if (!open) return;
        const order = open.rows.map((row, index) => index);
        if (!fromStart) order.reverse();
        const index = order.find(isRowEnabled);
        if (index !== undefined) setActive(index);
    }

    function movePage(direction) {
        if (!open || open.rows.length === 0) return;
        const rowHeight = open.rows[0].element.offsetHeight || 36;
        const pageRows = Math.max(1, Math.floor(open.panel.clientHeight / rowHeight) - 1);
        let index = Math.min(open.rows.length - 1, Math.max(0, open.activeIndex + direction * pageRows));
        while (index > 0 && index < open.rows.length - 1 && !isRowEnabled(index)) index += direction;
        if (isRowEnabled(index)) setActive(index);
    }

    // Typing letters jumps to the next choice that starts with them.
    function typeToFind(character) {
        const now = Date.now();
        const text = now - typeahead.at > TYPEAHEAD_RESET_MS ? character : typeahead.text + character;
        typeahead = { text, at: now };
        const needle = text.toLocaleLowerCase();
        const count = open.rows.length;
        // One repeated letter steps through the choices that start with it.
        const sameLetter = needle.length > 1 && [...needle].every(letter => letter === needle[0]);
        const search = sameLetter ? needle[0] : needle;
        const start = needle.length === 1 || sameLetter ? open.activeIndex + 1 : open.activeIndex;
        for (let offset = 0; offset < count; offset += 1) {
            const index = (start + offset + count) % count;
            const label = open.rows[index].element.textContent.trim().toLocaleLowerCase();
            if (label.startsWith(search) && isRowEnabled(index)) {
                setActive(index);
                return;
            }
        }
    }

    function place() {
        if (!open) return;
        const { select, panel } = open;
        const field = select.getBoundingClientRect();
        if (!select.isConnected || select.disabled || (field.width === 0 && field.height === 0)) {
            closeList();
            return;
        }

        const viewportWidth = document.documentElement.clientWidth;
        const viewportHeight = window.innerHeight;
        if (field.bottom < 0 || field.top > viewportHeight) {
            closeList();
            return;
        }

        // The list is as wide as its field; long names are cut with an ellipsis.
        const widest = Math.min(Math.max(field.width, MIN_LIST_WIDTH), viewportWidth - VIEWPORT_MARGIN * 2);
        panel.style.minWidth = `${Math.round(Math.min(field.width, widest))}px`;
        panel.style.maxWidth = `${Math.round(widest)}px`;
        panel.style.maxHeight = '';

        const spaceBelow = viewportHeight - field.bottom - FIELD_GAP - VIEWPORT_MARGIN;
        const spaceAbove = field.top - FIELD_GAP - VIEWPORT_MARGIN;
        const wanted = Math.min(MAX_PANEL_HEIGHT, panel.scrollHeight + 2);
        const above = spaceBelow < Math.min(wanted, MIN_PANEL_HEIGHT * 1.6) && spaceAbove > spaceBelow;
        const height = Math.max(Math.min(wanted, above ? spaceAbove : spaceBelow), Math.min(wanted, MIN_PANEL_HEIGHT));
        panel.style.maxHeight = `${Math.floor(height)}px`;
        panel.dataset.side = above ? 'above' : 'below';

        const panelWidth = panel.offsetWidth;
        const rightToLeft = getComputedStyle(select).direction === 'rtl';
        let left = rightToLeft ? field.right - panelWidth : field.left;
        left = Math.min(left, viewportWidth - VIEWPORT_MARGIN - panelWidth);
        left = Math.max(left, VIEWPORT_MARGIN);
        const top = above
            ? Math.max(VIEWPORT_MARGIN, field.top - FIELD_GAP - panel.offsetHeight)
            : field.bottom + FIELD_GAP;

        panel.style.left = `${Math.round(left)}px`;
        panel.style.top = `${Math.round(top)}px`;
    }

    function queuePlace() {
        if (!open || repositionFrame) return;
        repositionFrame = requestAnimationFrame(() => {
            repositionFrame = 0;
            place();
        });
    }

    function openList(select) {
        if (open) closeList();
        if (select.disabled || select.options.length === 0) return;

        panelCount += 1;
        const panel = document.createElement('div');
        panel.className = 'gvl-select-panel';
        panel.id = `gvl-select-panel-${panelCount}`;
        panel.setAttribute('role', 'listbox');
        const name = select.getAttribute('aria-label')
            || (select.labels && select.labels[0] ? select.labels[0].textContent.trim() : '');
        if (name) panel.setAttribute('aria-label', name);
        // Screens with their own colours (the setup wizard) name them here.
        if (select.dataset.dropdownTone) panel.dataset.tone = select.dataset.dropdownTone;
        panel.dir = getComputedStyle(select).direction;

        open = { select, panel, rows: [], activeIndex: -1, observer: null };
        buildRows();
        document.body.appendChild(panel);
        // The top layer keeps the list above dialogs and the setup wizard.
        if (typeof panel.showPopover === 'function') {
            panel.setAttribute('popover', 'manual');
            try {
                panel.showPopover();
            } catch {
                panel.removeAttribute('popover');
            }
        }

        select.setAttribute('data-dropdown-open', '');
        select.setAttribute('aria-expanded', 'true');
        select.setAttribute('aria-controls', panel.id);

        place();
        const selectedIndex = open.rows.findIndex(row => row.option.selected);
        const firstEnabled = open.rows.findIndex((row, index) => isRowEnabled(index));
        setActive(isRowEnabled(selectedIndex) ? selectedIndex : firstEnabled, { scroll: false });
        centreActiveRow();
        typeahead = { text: '', at: 0 };

        // Choices can change while the list is open (formats swap the quality list).
        open.observer = new MutationObserver(() => {
            if (!open) return;
            const previous = open.rows[open.activeIndex]?.option;
            buildRows();
            const index = open.rows.findIndex(row => row.option === previous);
            const fallback = open.rows.findIndex(row => row.option.selected);
            open.activeIndex = -1;
            setActive(index >= 0 ? index : Math.max(0, fallback), { scroll: false });
            place();
        });
        open.observer.observe(select, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['disabled', 'label', 'hidden'] });
    }

    function centreActiveRow() {
        const row = open?.rows[open.activeIndex]?.element;
        if (!row) return;
        const panel = open.panel;
        panel.scrollTop = Math.max(0, row.offsetTop - (panel.clientHeight - row.offsetHeight) / 2);
    }

    function closeList() {
        if (!open) return;
        const { select, panel, observer } = open;
        open = null;
        observer?.disconnect();
        if (repositionFrame) {
            cancelAnimationFrame(repositionFrame);
            repositionFrame = 0;
        }
        select.removeAttribute('data-dropdown-open');
        select.removeAttribute('aria-activedescendant');
        select.removeAttribute('aria-controls');
        select.setAttribute('aria-expanded', 'false');
        panel.remove();
    }

    function choose(index) {
        if (!open || !isRowEnabled(index)) return;
        const { select, rows } = open;
        const option = rows[index].option;
        const changed = !option.selected;
        closeList();
        if (!changed) return;
        option.selected = true;
        select.dispatchEvent(new Event('input', { bubbles: true }));
        select.dispatchEvent(new Event('change', { bubbles: true }));
    }

    // ---- Mouse and touch -------------------------------------------------

    document.addEventListener('mousedown', (event) => {
        if (open && open.panel.contains(event.target)) {
            // Keep the keyboard focus on the field while a choice is clicked.
            event.preventDefault();
            return;
        }

        const select = selectFromEvent(event);
        if (!select) {
            if (open) closeList();
            return;
        }
        if (event.button !== 0) return;

        // Stops the operating system's menu from opening.
        event.preventDefault();
        if (select.disabled) return;
        select.focus({ preventScroll: true });
        if (open && open.select === select) {
            closeList();
        } else {
            openList(select);
        }
    }, true);

    document.addEventListener('click', (event) => {
        if (!open || !(event.target instanceof Element)) return;
        const row = event.target.closest('.gvl-select-option');
        if (row && open.panel.contains(row)) {
            event.preventDefault();
            choose(Number(row.dataset.index));
        }
    }, true);

    document.addEventListener('pointermove', (event) => {
        if (!open || !(event.target instanceof Element)) return;
        const row = event.target.closest('.gvl-select-option');
        if (row && open.panel.contains(row)) {
            const index = Number(row.dataset.index);
            if (index !== open.activeIndex) setActive(index, { scroll: false });
        }
    }, true);

    // ---- Keyboard --------------------------------------------------------

    const OPENING_KEYS = new Set(['ArrowDown', 'ArrowUp', 'Enter', ' ', 'F4']);

    document.addEventListener('keydown', (event) => {
        if (event.defaultPrevented || event.ctrlKey || event.metaKey) return;
        const select = selectFromEvent(event);

        if (open && (!select || select === open.select)) {
            const key = event.key;
            if (key === 'Tab') {
                closeList();
                return;
            }
            let handled = true;
            if (key === 'Escape') {
                closeList();
            } else if (key === 'ArrowDown' && event.altKey) {
                closeList();
            } else if (key === 'ArrowUp' && event.altKey) {
                closeList();
            } else if (key === 'ArrowDown') {
                moveActive(1);
            } else if (key === 'ArrowUp') {
                moveActive(-1);
            } else if (key === 'Home') {
                moveToEdge(true);
            } else if (key === 'End') {
                moveToEdge(false);
            } else if (key === 'PageDown') {
                movePage(1);
            } else if (key === 'PageUp') {
                movePage(-1);
            } else if (key === 'Enter' || (key === ' ' && Date.now() - typeahead.at > TYPEAHEAD_RESET_MS)) {
                choose(open.activeIndex);
            } else if (key.length === 1 && !event.altKey) {
                typeToFind(key);
            } else {
                handled = false;
            }
            if (handled) {
                event.preventDefault();
                // Escape must not also close the dialog the field sits in.
                event.stopImmediatePropagation();
            }
            return;
        }

        if (select && !select.disabled && !event.altKey && OPENING_KEYS.has(event.key)) {
            event.preventDefault();
            openList(select);
        } else if (select && !select.disabled && event.altKey && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
            event.preventDefault();
            openList(select);
        }
    }, true);

    // Space and Enter also arrive as "keypress", which is what opens the
    // system menu in some builds.
    document.addEventListener('keypress', (event) => {
        if ((event.key === ' ' || event.key === 'Enter') && selectFromEvent(event)) {
            event.preventDefault();
        }
    }, true);

    // ---- Keeping the list in place ---------------------------------------

    window.addEventListener('resize', queuePlace);
    window.addEventListener('scroll', (event) => {
        if (open && event.target !== open.panel) queuePlace();
    }, true);
    window.addEventListener('blur', closeList);
    document.addEventListener('focusout', (event) => {
        if (open && event.target === open.select) {
            // Focus moved somewhere else (not into the list, which never takes it).
            const next = event.relatedTarget;
            if (!(next instanceof Node) || !open.panel.contains(next)) closeList();
        }
    }, true);

    window.gvlCustomSelect = {
        close: closeList,
        open(select) {
            if (isCustomSelect(select)) openList(select);
        },
        get isOpen() {
            return Boolean(open);
        }
    };
})();
