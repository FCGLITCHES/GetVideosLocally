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
    // Every sentence that got marks (the most recent ones), with where in it the app
    // put them, so copying can take off exactly those and leave any marks that are
    // part of a name itself, even when the same name is shown elsewhere on its own.
    const wrapped = new Map();
    function remember(output, added) {
        wrapped.delete(output);
        wrapped.set(output, added);
        if (wrapped.size > 2000) wrapped.delete(wrapped.keys().next().value);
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
    // app added come off. A mark counts as added when the full text it sits in (not
    // just the selected part) holds a sentence the app made and the mark is at one of
    // the places the app put a mark in that sentence. Marks that are part of a name
    // itself stay, even when the selection starts or ends inside the name.
    const ISOLATE_MARK = /[\u2068\u2069]/;
    const isMark = (c) => c === '\u2068' || c === '\u2069';
    function addedMarks(data) {
        const found = new Set();
        if (!ISOLATE_MARK.test(data)) return found;
        for (const [output, added] of wrapped) {
            for (let at = data.indexOf(output); at >= 0; at = data.indexOf(output, at + 1)) {
                for (const i of added) found.add(at + i);
            }
        }
        return found;
    }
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
                const added = addedMarks(node.data);
                for (let i = from; i < to; i++) if (isMark(node.data[i])) flags.push(added.has(i));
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
    function copiedText() {
        const field = document.activeElement;
        if (field && /^(INPUT|TEXTAREA)$/.test(field.tagName) && typeof field.selectionStart === 'number') {
            const { value, selectionStart: from, selectionEnd: to } = field;
            const text = value.slice(from, to);
            if (!ISOLATE_MARK.test(text)) return { text, plain: text };
            const added = addedMarks(value);
            let plain = '';
            for (let i = from; i < to; i++) if (!added.has(i)) plain += value[i];
            return { text, plain };
        }
        const selection = document.getSelection();
        const text = String(selection || '');
        if (!selection || !ISOLATE_MARK.test(text)) return { text, plain: text };
        // The copied text and the text nodes should show the same marks in the same
        // order; if they somehow do not, leave the text alone rather than guess.
        return { text, plain: dropMarks(text, selectedMarks(selection)) ?? text };
    }
    document.addEventListener('copy', (event) => {
        if (!event.clipboardData) return;
        const { text, plain } = copiedText();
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
