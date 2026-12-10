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
    // Every value wrapped so far (the most recent ones), so copying can take off
    // exactly those wrappers and leave any marks that are part of a name itself.
    const wrapped = new Set();
    function remember(value) {
        wrapped.delete(value);
        wrapped.add(value);
        if (wrapped.size > 2000) wrapped.delete(wrapped.values().next().value);
    }
    function fill(text, vars) {
        if (!vars) return text;
        return text.replace(/\{(\w+)\}/g, (match, name) => {
            if (!(name in vars)) return match;
            const value = String(vars[name]);
            const isolate = ISOLATED.has(name) && value && (language.dir === 'rtl' || RTL_LETTER.test(value));
            if (!isolate) return value;
            remember(value);
            return `\u2068${value}\u2069`;
        });
    }

    // The marks only steer how a sentence is drawn: copying it (keyboard, menu or
    // right-click) gives the name back exactly as it is, without them.
    const ISOLATE_MARK = /[\u2068\u2069]/;
    function unwrap(text) {
        let out = text;
        for (const value of wrapped) {
            const pair = `\u2068${value}\u2069`;
            if (out.includes(pair)) out = out.split(pair).join(value);
        }
        // A selection that starts or ends inside a name has only half of its pair:
        // an opening mark followed by the start of a name right up to the end, or the
        // end of a name from the very start followed by a closing mark.
        // The part of the name must be non-empty, or a mark that starts or ends the
        // selected text would always count as ours, even when it belongs to the name.
        const values = [...wrapped];
        for (let open = out.length - 1; open >= 0; open--) {
            if (out[open] !== '\u2068') continue;
            const rest = out.slice(open + 1);
            if (rest && values.some((value) => value.startsWith(rest))) {
                out = out.slice(0, open) + rest;
                break;
            }
        }
        for (let close = 0; close < out.length; close++) {
            if (out[close] !== '\u2069') continue;
            const head = out.slice(0, close);
            if (head && values.some((value) => value.endsWith(head))) {
                out = head + out.slice(close + 1);
                break;
            }
        }
        return out;
    }
    function copiedText() {
        const field = document.activeElement;
        if (field && /^(INPUT|TEXTAREA)$/.test(field.tagName) && typeof field.selectionStart === 'number') {
            return field.value.slice(field.selectionStart, field.selectionEnd);
        }
        return String(document.getSelection() || '');
    }
    document.addEventListener('copy', (event) => {
        const text = copiedText();
        if (!event.clipboardData || !ISOLATE_MARK.test(text)) return;
        const plain = unwrap(text);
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
