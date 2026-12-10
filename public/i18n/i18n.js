// GetVideosLocally interface translations.
//
// Load order: languages.js, then this file, then everything else. This file
// picks the language before the page renders, sets <html lang dir>, pulls the
// matching locale file in synchronously and exposes:
//
//   t('Download Now')                        -> translated string
//   t('Saved to {folder}', { folder })       -> with placeholders filled in
//   t.plural(n, '{count} video', '{count} videos')
//   t.translateDom(root)                     -> translate static markup
//
// English source text is the key, so untranslated strings fall back to English.
(function (root) {
    const registry = root.GVL_LANGUAGES;
    const SETTINGS_KEY = 'ytdUserSettings';
    const script = document.currentScript;
    const basePath = script && script.src ? script.src.replace(/[^/]*$/, '') : '/public/i18n/';

    function readSavedPreference() {
        try {
            const fromQuery = new URLSearchParams(location.search).get('lang');
            if (fromQuery) return fromQuery;
        } catch { /* no query string */ }
        try {
            const settings = JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}');
            if (typeof settings.language === 'string') return settings.language;
        } catch { /* storage unavailable */ }
        return 'auto';
    }

    function deviceLanguages() {
        const list = Array.isArray(navigator.languages) && navigator.languages.length
            ? navigator.languages
            : [navigator.language];
        return list.filter(Boolean);
    }

    function resolveLanguage(preference) {
        if (preference && preference !== 'auto') {
            const explicit = registry.matchLanguage(preference);
            if (explicit) return explicit;
        }
        return registry.matchFirstLanguage(deviceLanguages()) || 'en';
    }

    const preference = readSavedPreference();
    const language = registry.getLanguage(resolveLanguage(preference));
    const html = document.documentElement;
    html.lang = language.code;
    html.dir = language.dir;
    html.dataset.script = language.script;

    // Parser-inserted, so it runs before the scripts that follow this one.
    if (language.code !== 'en') {
        document.write(`<script src="${basePath}locales/${language.code}.js"><\/script>`);
    }

    function messages() {
        return (root.GVL_LOCALES && root.GVL_LOCALES[language.code]) || {};
    }

    // A name or path dropped into a sentence keeps its own reading direction (an
    // Arabic file name in English text, or a Latin one in Arabic text) and does
    // not pull the words around it out of order. FSI…PDI are invisible marks.
    const ISOLATED = new Set(['title', 'name', 'path', 'folder', 'file', 'filename']);
    const RTL_LETTER = /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF]/;
    // Sentences the app made with marks in the last moment, with where it put each
    // mark. A sentence counts once the app puts it on the page (see "placed" below).
    const recent = [];
    const RECENT_MS = 2000;
    function remember(output, added) {
        recent.push({ output, added, made: Date.now() });
        if (recent.length > 200) recent.shift();
    }
    function fill(text, vars) {
        if (!vars) return text;
        const added = [];
        let out = '';
        let last = 0;
        text.replace(/\{(\w+)\}/g, (match, name, at) => {
            out += text.slice(last, at);
            last = at + match.length;
            if (!(name in vars)) { out += match; return match; }
            const value = String(vars[name]);
            const isolate = ISOLATED.has(name) && value && (language.dir === 'rtl' || RTL_LETTER.test(value));
            if (!isolate) { out += value; return match; }
            added.push(out.length, out.length + 1 + value.length);
            out += `\u2068${value}\u2069`;
            return match;
        });
        out += text.slice(last);
        if (added.length) remember(out, added);
        return out;
    }

    // The marks only steer how a sentence is drawn: copying it (keyboard, menu or
    // right-click) gives the name back exactly as it is, without them. Only marks the
    // app added come off, and the app's marks are tied to the text on the page where
    // they were put, not found by looking for similar text: when the app sets a piece
    // of text to a sentence it has just made, that text remembers where its marks are.
    // Any other text (a raw file name, even one that looks like a sentence the app
    // made) keeps every mark it has. Text fields never hold the app's sentences, so
    // copying from them is left alone.
    const ISOLATE_MARK = /[\u2068\u2069]/;
    const isMark = (c) => c === '\u2068' || c === '\u2069';
    const placed = new WeakMap(); // text on the page -> positions of the app's marks
    function claim(node) {
        placed.delete(node);
        const data = node.data;
        if (!ISOLATE_MARK.test(data) || !recent.length) return;
        const body = data.trim();
        const lead = data.length - data.trimStart().length;
        for (let i = recent.length - 1; i >= 0; i--) {
            const { output, added } = recent[i];
            if (output === data) { placed.set(node, new Set(added)); return; }
            if (output === body) { placed.set(node, new Set(added.map((at) => lead + at))); return; }
        }
    }
    // A sentence the app put in an attribute (alt text, a tooltip, a label for screen
    // readers) is never copied, and it can no longer claim text either.
    function usedUp(value) {
        if (!value || !ISOLATE_MARK.test(value)) return;
        const body = value.trim();
        for (let i = recent.length - 1; i >= 0; i--) if (recent[i].output === body) recent.splice(i, 1);
    }
    function lookAt(element) {
        for (const attribute of element.attributes) usedUp(attribute.value);
    }
    function notice(records) {
        const cutoff = Date.now() - RECENT_MS;
        while (recent.length && recent[0].made < cutoff) recent.shift();
        const texts = [];
        for (const record of records) {
            if (record.type === 'attributes') {
                if (recent.length) usedUp(record.target.getAttribute(record.attributeName));
            } else if (record.type === 'characterData') {
                texts.push([record.target, true]);
            } else {
                for (const node of record.addedNodes) {
                    if (node.nodeType === Node.TEXT_NODE) { texts.push([node, false]); continue; }
                    if (node.nodeType !== Node.ELEMENT_NODE || !recent.length) continue;
                    lookAt(node);
                    const walker = document.createTreeWalker(node, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
                    for (let next = walker.nextNode(); next; next = walker.nextNode()) {
                        if (next.nodeType === Node.TEXT_NODE) texts.push([next, false]);
                        else lookAt(next);
                    }
                }
            }
        }
        // Text moved from one place to another keeps what it knew; changed text starts over.
        for (const [node, changed] of texts) if (changed || !placed.has(node)) claim(node);
    }
    const observer = new MutationObserver(notice);
    observer.observe(document.documentElement, { subtree: true, childList: true, characterData: true, attributes: true });
    // For each mark in the selection, in order: was it added by the app?
    function selectedMarks(selection) {
        const flags = [];
        for (let r = 0; r < selection.rangeCount; r++) {
            const range = selection.getRangeAt(r);
            const root = range.commonAncestorContainer;
            const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
            for (let node = root.nodeType === Node.TEXT_NODE ? root : walker.nextNode(); node; node = walker.nextNode()) {
                if (!range.intersectsNode(node)) continue;
                // Hidden text is not part of what gets copied.
                const parent = node.parentElement;
                if (parent && parent.checkVisibility && !parent.checkVisibility({ visibilityProperty: true })) continue;
                const from = node === range.startContainer ? range.startOffset : 0;
                const to = node === range.endContainer ? range.endOffset : node.data.length;
                if (!ISOLATE_MARK.test(node.data.slice(from, to))) continue;
                const added = placed.get(node);
                for (let i = from; i < to; i++) if (isMark(node.data[i])) flags.push(Boolean(added && added.has(i)));
            }
        }
        return flags;
    }
    function dropMarks(text, flags) {
        let k = 0;
        let out = '';
        for (const c of text) {
            if (isMark(c) && flags[k++]) continue;
            out += c;
        }
        return k === flags.length ? out : null;
    }
    document.addEventListener('copy', (event) => {
        if (!event.clipboardData) return;
        const field = document.activeElement;
        if (field && /^(INPUT|TEXTAREA)$/.test(field.tagName)) return;
        const selection = document.getSelection();
        const text = String(selection || '');
        if (!selection || !ISOLATE_MARK.test(text)) return;
        // Text the app has just put on the page may not have been noticed yet.
        notice(observer.takeRecords());
        // The copied text and the text on the page should show the same marks in the
        // same order; if they somehow do not, leave the text alone rather than guess.
        const plain = dropMarks(text, selectedMarks(selection)) ?? text;
        if (plain === text) return;
        event.clipboardData.setData('text/plain', plain);
        event.preventDefault();
    });

    function t(source, vars) {
        const value = messages()[source];
        const text = typeof value === 'string' && value ? value : (typeof value === 'object' && value ? value.other : source);
        return fill(text || source, vars);
    }

    let pluralRules;
    try { pluralRules = new Intl.PluralRules(language.code); } catch { pluralRules = new Intl.PluralRules('en'); }

    // Key is the English plural ("other") form. A translation may be a string or
    // an object of CLDR categories: { one, two, few, many, other, zero }.
    t.plural = function plural(count, one, other, vars) {
        const values = { count, ...(vars || {}) };
        const entry = messages()[other];
        if (entry && typeof entry === 'object') {
            const category = Number(count) === 0 && entry.zero ? 'zero' : pluralRules.select(Number(count));
            return fill(entry[category] || entry.other || other, values);
        }
        if (typeof entry === 'string' && entry) return fill(entry, values);
        return fill(Number(count) === 1 ? one : other, values);
    };

    t.has = (source) => Object.prototype.hasOwnProperty.call(messages(), source);
    t.lang = language.code;
    t.dir = language.dir;
    t.script = language.script;
    t.language = language;
    t.preference = preference;
    t.languages = registry.LANGUAGES;
    t.resolveLanguage = resolveLanguage;
    t.formatNumber = (value, options) => new Intl.NumberFormat(language.code, options).format(value);
    t.formatDate = (value, options) => new Intl.DateTimeFormat(language.code, options).format(value);

    // ---- Static markup -------------------------------------------------------
    // Text nodes and a few attributes are matched on their whitespace-collapsed
    // English text. Elements with data-i18n-key are translated as one HTML unit
    // (for sentences whose word order moves a link around).
    const ATTRIBUTES = ['placeholder', 'title', 'aria-label', 'alt', 'label', 'data-tooltip'];
    const SKIP = new Set(['SCRIPT', 'STYLE', 'CODE', 'PRE', 'TEXTAREA']);
    const originals = new WeakMap();

    function normalize(text) {
        return text.replace(/\s+/g, ' ').trim();
    }

    function translateText(node) {
        let original = originals.get(node);
        if (original === undefined) {
            original = node.nodeValue;
            originals.set(node, original);
        }
        const key = normalize(original);
        if (!key || !/[A-Za-z]/.test(key)) return;
        const translated = t(key);
        if (translated === key && node.nodeValue === original) return;
        const lead = original.match(/^\s*/)[0] ? ' ' : '';
        const trail = original.match(/\s*$/)[0] ? ' ' : '';
        node.nodeValue = lead + translated + trail;
    }

    function translateElement(element) {
        if (element.hasAttribute('data-i18n-key')) {
            let original = originals.get(element);
            if (original === undefined) {
                original = element.innerHTML;
                originals.set(element, original);
            }
            const key = element.getAttribute('data-i18n-key');
            if (!t.has(key)) { element.innerHTML = original; return true; }
            // Translations use bare tags (<a>…</a>); give the nth tag of each kind
            // the attributes of the nth matching element in the original markup.
            const source = document.createElement('template');
            source.innerHTML = original;
            const result = document.createElement('template');
            result.innerHTML = t(key);
            const seen = {};
            for (const node of result.content.querySelectorAll('*')) {
                const tag = node.tagName;
                const index = seen[tag] = (seen[tag] || 0) + 1;
                const match = source.content.querySelectorAll(tag)[index - 1];
                if (match) for (const attr of match.attributes) node.setAttribute(attr.name, attr.value);
            }
            element.replaceChildren(result.content);
            return true;
        }
        for (const attribute of ATTRIBUTES) {
            if (!element.hasAttribute(attribute)) continue;
            const store = `i18nSrc${attribute.replace(/-./g, (part) => part[1].toUpperCase())}`;
            if (!(store in element.dataset)) element.dataset[store] = element.getAttribute(attribute);
            const source = normalize(element.dataset[store]);
            if (/[A-Za-z]/.test(source)) element.setAttribute(attribute, t(source));
        }
        return false;
    }

    t.translateDom = function translateDom(rootNode) {
        const start = rootNode || document.body;
        if (!start) return;
        const visit = (node) => {
            if (node.nodeType === Node.TEXT_NODE) { translateText(node); return; }
            if (node.nodeType !== Node.ELEMENT_NODE || SKIP.has(node.tagName)) return;
            if (node.hasAttribute('data-i18n-skip')) return;
            if (translateElement(node)) return;
            for (const child of node.childNodes) visit(child);
        };
        visit(start);
        if (start === document.body) {
            const title = document.querySelector('title');
            if (title) {
                if (!title.dataset.i18nSrc) title.dataset.i18nSrc = normalize(title.textContent);
                document.title = t(title.dataset.i18nSrc);
            }
        }
    };

    root.t = t;
    root.gvlI18n = t;

    // Translate the static page as soon as it is parsed, before app scripts run
    // their DOMContentLoaded handlers and start adding their own (already
    // translated) content.
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', () => t.translateDom(), { once: true, capture: true });
    } else {
        t.translateDom();
    }
})(typeof self !== 'undefined' ? self : this);
