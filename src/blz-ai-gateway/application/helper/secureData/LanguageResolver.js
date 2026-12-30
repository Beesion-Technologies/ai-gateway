// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

// Small, high-frequency function words per language — enough to tell es/pt/en
// apart on ordinary sentences without pulling a language-detection dependency.
// Words shared by es and pt (de, que, a, o, se, por, para, com/con…) are left
// out on purpose: only distinguishing words count.
const STOPWORDS = {
    es: ['el', 'la', 'los', 'las', 'y', 'en', 'un', 'una', 'es', 'del', 'al', 'lo', 'su', 'pero', 'muy', 'esta', 'hola', 'gracias', 'usted', 'llamá', 'llama', 'nosotros', 'también', 'cuando', 'donde', 'tiene', 'hay', 'yo', 'mi', 'con', 'quiero', 'necesito'],
    pt: ['os', 'as', 'um', 'uma', 'é', 'do', 'da', 'dos', 'das', 'na', 'em', 'não', 'você', 'obrigado', 'obrigada', 'olá', 'oi', 'também', 'quando', 'onde', 'tem', 'eu', 'meu', 'minha', 'com', 'ligue', 'preciso', 'quero', 'são'],
    en: ['the', 'and', 'is', 'are', 'of', 'to', 'in', 'an', 'it', 'you', 'your', 'please', 'hello', 'thanks', 'thank', 'with', 'for', 'this', 'that', 'call', 'my', 'i', 'we', 'have', 'need', 'want', 'when', 'where'],
};

// E-mail addresses and URLs, removed before counting stopwords.
// The lookbehind keeps it linear: a long run of letters is tried once, not from each letter.
const NOT_PROSE = /(?<![\p{L}\p{N}._%+-])[\p{L}\p{N}._%+-]+@[\p{L}\p{N}.-]+\.[\p{L}]{2,}|\b(?:https?:\/\/|www\.)\S+/gu;

/**
 * LanguageResolver — decides in which languages a text is analyzed.
 *
 * strategy 'all'    → every supported language (no detection — max coverage).
 * strategy 'detect' → the detected language, or languages.default when the
 *                     text is too short/ambiguous to tell.
 *
 * detect() is also used to pick the REPLACE dictionary locale.
 */
module.exports = class LanguageResolver {

    /**
     * @param {string} text
     * @param {{ supported: string[], default: string, strategy: string }} languages
     * @returns {string[]}
     */
    static forText(text, languages) {
        if (languages.strategy !== 'detect') return [...languages.supported];
        return [LanguageResolver.detect(text, languages.supported) ?? languages.default];
    }

    /**
     * @param {string} text
     * @param {string[]} [supported=['es','pt','en']]
     * @returns {string|null} Detected language, or null if inconclusive.
     */
    static detect(text, supported = ['es', 'pt', 'en']) {
        // E-mails and URLs are not prose: their parts (".com", "do", "da"…) would count as
        // stopwords — every "@acme.com" would vote for pt — so they are left out.
        const prose = (text || '').replace(NOT_PROSE, ' ');
        const words = prose.toLowerCase().match(/[\p{L}]+/gu) ?? [];
        if (!words.length) return null;
        const scores = supported
            .filter(lang => STOPWORDS[lang])
            .map(lang => ({ lang, score: words.filter(w => STOPWORDS[lang].includes(w)).length }))
            .sort((a, b) => b.score - a.score);
        const [best, second] = scores;
        if (!best || best.score === 0) return null;
        if (second && best.score === second.score) return null;
        return best.lang;
    }
};
