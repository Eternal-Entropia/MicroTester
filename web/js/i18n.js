// MicroTester built-in localization engine.
// Locale dictionaries live in web/i18n/*.js and map English source text to translations.
(function () {
    'use strict';

    const STORAGE_KEY = 'microtester_language';
    const SUPPORTED = ['en', 'es', 'zh-CN', 'ru', 'fr', 'hi', 'de'];
    const ATTR_NAMES = ['title', 'placeholder', 'aria-label', 'alt'];
    const SKIP_SELECTOR = 'script,style,noscript,textarea,code,pre,kbd,samp,svg,[data-i18n-ignore],[translate="no"],.notranslate';

    const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
    const normalize = (value) => String(value).replace(/\s+/g, ' ').trim();

    let currentLang = 'en';
    let dict = null;       // English source -> translation
    let reverse = null;    // translation -> English source
    let observer = null;
    let loadSeq = 0;

    const textState = new WeakMap(); // Text node -> { source, original, translated }
    const attrState = new WeakMap(); // Element -> { attrName: { source, original, translated } }

    function normalizeLang(lang) {
        if (!lang) return 'en';
        if (lang === 'zh' || lang === 'zh-cn' || lang === 'zh_CN' || lang === 'zh-CN') return 'zh-CN';
        return SUPPORTED.indexOf(lang) !== -1 ? lang : 'en';
    }

    function getSavedLang() {
        let saved = null;
        try { saved = localStorage.getItem(STORAGE_KEY); } catch (e) { /* storage unavailable */ }
        return normalizeLang(saved);
    }

    function isSkipped(el) {
        return !!(el && el.nodeType === 1 && el.closest && el.closest(SKIP_SELECTOR));
    }

    function splitWhitespace(raw) {
        const lead = raw.match(/^\s*/)[0];
        const trail = raw.match(/\s*$/)[0];
        const core = raw.slice(lead.length, raw.length - trail.length);
        return { lead, core, trail };
    }

    function resolveSource(norm) {
        if (dict && hasOwn(dict, norm)) return { source: norm, isTranslation: false };
        if (reverse && hasOwn(reverse, norm)) return { source: reverse[norm], isTranslation: true };
        return { source: norm, isTranslation: false };
    }

    function loadLocale(lang) {
        return new Promise((resolve, reject) => {
            if (window.MT_LOCALES && window.MT_LOCALES[lang]) {
                resolve(window.MT_LOCALES[lang]);
                return;
            }
            const id = 'mt-locale-' + lang;
            let script = document.getElementById(id);
            if (!script) {
                script = document.createElement('script');
                script.id = id;
                script.async = true;
                script.src = 'i18n/' + lang + '.js';
                document.head.appendChild(script);
            }
            const onLoad = () => {
                if (window.MT_LOCALES && window.MT_LOCALES[lang]) resolve(window.MT_LOCALES[lang]);
                else reject(new Error('Locale data missing: ' + lang));
            };
            const onError = () => reject(new Error('Locale file failed to load: ' + lang));
            script.addEventListener('load', onLoad, { once: true });
            script.addEventListener('error', onError, { once: true });
        });
    }

    function buildReverse(d) {
        const rev = Object.create(null);
        for (const key of Object.keys(d)) {
            const value = normalize(d[key]);
            if (value && !hasOwn(rev, value)) rev[value] = key;
        }
        return rev;
    }

    function translateTextNode(node) {
        if (!node || node.nodeType !== 3) return;
        if (isSkipped(node.parentElement)) return;
        const raw = node.nodeValue;
        if (!raw) return;
        const parts = splitWhitespace(raw);
        if (!parts.core) return;
        const norm = normalize(parts.core);

        let rec = textState.get(node);
        if (rec && norm !== rec.translated) rec = null;

        if (!rec) {
            const resolved = resolveSource(norm);
            const original = resolved.isTranslation ? parts.lead + resolved.source + parts.trail : raw;
            rec = { source: resolved.source, original: original, translated: norm };
            textState.set(node, rec);
        }

        const translated = (dict && hasOwn(dict, rec.source)) ? String(dict[rec.source]) : rec.source;
        const nextRaw = parts.lead + translated + parts.trail;
        rec.translated = normalize(translated);
        if (node.nodeValue !== nextRaw) node.nodeValue = nextRaw;
    }

    function storeAttrRec(states, attr, raw) {
        const parts = splitWhitespace(raw);
        const norm = normalize(parts.core);
        if (!norm) return null;
        const resolved = resolveSource(norm);
        return {
            source: resolved.source,
            original: resolved.isTranslation ? parts.lead + resolved.source + parts.trail : raw,
            translated: norm
        };
    }

    function translateAttribute(el, attr) {
        if (!el || el.nodeType !== 1 || isSkipped(el)) return;
        const raw = el.getAttribute(attr);
        if (raw == null) return;
        const parts = splitWhitespace(raw);
        if (!parts.core) return;
        const norm = normalize(parts.core);

        let states = attrState.get(el);
        if (!states) { states = Object.create(null); attrState.set(el, states); }
        let rec = states[attr];
        if (rec && norm !== rec.translated) rec = null;
        if (!rec) {
            rec = storeAttrRec(states, attr, raw);
            if (!rec) return;
            states[attr] = rec;
        }
        const translated = (dict && hasOwn(dict, rec.source)) ? String(dict[rec.source]) : rec.source;
        const nextVal = parts.lead + translated + parts.trail;
        rec.translated = normalize(translated);
        if (raw !== nextVal) el.setAttribute(attr, nextVal);
    }

    function translateElementAttributes(el) {
        for (let i = 0; i < ATTR_NAMES.length; i++) translateAttribute(el, ATTR_NAMES[i]);
    }

    function processTree(root) {
        if (!root) return;
        if (root.nodeType === 3) { translateTextNode(root); return; }
        if (root.nodeType === 1) {
            if (isSkipped(root)) return;
            translateElementAttributes(root);
        } else if (root.nodeType !== 9 && root.nodeType !== 11) {
            return;
        }
        for (let child = root.firstChild; child; child = child.nextSibling) processTree(child);
    }

    function restoreEnglishTree(root) {
        if (!root) return;
        if (root.nodeType === 3) {
            const rec = textState.get(root);
            if (rec) {
                if (normalize(root.nodeValue) === rec.translated) root.nodeValue = rec.original;
                textState.delete(root);
            }
            return;
        }
        if (root.nodeType === 1) {
            const states = attrState.get(root);
            if (states) {
                for (const attr of Object.keys(states)) {
                    const rec = states[attr];
                    if (rec && normalize(root.getAttribute(attr) || '') === rec.translated) {
                        root.setAttribute(attr, rec.original);
                    }
                }
                attrState.delete(root);
            }
        } else if (root.nodeType !== 9 && root.nodeType !== 11) {
            return;
        }
        for (let child = root.firstChild; child; child = child.nextSibling) restoreEnglishTree(child);
    }

    function startObserver() {
        if (observer || typeof MutationObserver === 'undefined') return;
        observer = new MutationObserver((mutations) => {
            if (currentLang === 'en') return;
            for (const mutation of mutations) {
                if (mutation.type === 'childList') {
                    mutation.addedNodes.forEach(processTree);
                } else if (mutation.type === 'characterData') {
                    translateTextNode(mutation.target);
                } else if (mutation.type === 'attributes') {
                    translateAttribute(mutation.target, mutation.attributeName);
                }
            }
        });
        observer.observe(document.documentElement, {
            childList: true,
            subtree: true,
            characterData: true,
            attributes: true,
            attributeFilter: ATTR_NAMES
        });
    }

    async function setLanguage(lang) {
        lang = normalizeLang(lang);
        const seq = ++loadSeq;
        let nextDict = null;
        if (lang !== 'en') {
            try {
                nextDict = await loadLocale(lang);
            } catch (err) {
                console.warn('[i18n]', err.message || err);
                if (seq !== loadSeq) return currentLang;
                lang = 'en';
            }
        }
        if (seq !== loadSeq) return currentLang;

        if (observer) { observer.disconnect(); observer = null; }

        if (lang === 'en') {
            restoreEnglishTree(document);
            dict = null;
            reverse = null;
        } else {
            // Switching directly between two languages: restore the English
            // originals first, otherwise the old translation would be treated
            // as source text and left untranslated.
            if (currentLang !== 'en' && currentLang !== lang) restoreEnglishTree(document);
            dict = nextDict || {};
            reverse = buildReverse(dict);
            processTree(document);
        }

        currentLang = lang;
        document.documentElement.lang = lang;
        const select = document.getElementById('cfgLanguage');
        if (select && select.value !== lang) select.value = lang;
        if (lang !== 'en') startObserver();
        return lang;
    }

    function bindSelect(select) {
        if (!select || select.dataset.i18nBound === '1') return;
        select.dataset.i18nBound = '1';
        select.addEventListener('change', () => {
            const lang = normalizeLang(select.value);
            try { localStorage.setItem(STORAGE_KEY, lang); } catch (e) { /* storage unavailable */ }
            setLanguage(lang);
        });
    }

    function init() {
        const select = document.getElementById('cfgLanguage');
        const saved = getSavedLang();
        if (select) {
            select.value = saved;
            bindSelect(select);
        }
        if (saved !== 'en') setLanguage(saved);
        else document.documentElement.lang = 'en';
    }

    window.addEventListener('storage', (event) => {
        if (event.key !== STORAGE_KEY) return;
        const lang = normalizeLang(event.newValue);
        const select = document.getElementById('cfgLanguage');
        if (select) select.value = lang;
        setLanguage(lang);
    });

    window.MT_I18n = {
        setLanguage: setLanguage,
        getLanguage: () => currentLang,
        languages: SUPPORTED.slice()
    };

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})();
