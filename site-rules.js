// A site is a single web origin. Never put page paths or titles in rule keys.
const SiteRules = (() => {
  const limit = 10000;
  const separator = /=>|->|→|=|＝|\t/u;

  function scope(tab, language) {
    if (!/^https?:\/\//i.test(tab?.url ?? "")) return null;
    const url = new URL(tab.url);
    url.hash = "";
    return {
      tabId: tab.id,
      allowTermSave: tab.incognito === false,
      url: url.href,
      origin: url.origin,
      language,
      commonKey: "pageAITranslator.glossary.v1." + language,
      siteKey: "pageAITranslator.siteRules.v1." + language + "." + url.origin
    };
  }

  function parse(text) {
    const terms = new Map();
    for (const [index, line] of text.split(/\r?\n/).entries()) {
      if (!line.trim()) continue;
      const match = separator.exec(line);
      const source = match && line.slice(0, match.index).trim();
      const target = match && line.slice(match.index + match[0].length).trim();
      if (!source || !target) {
        throw new Error(msg("siteInvalidTerm", String(index + 1)));
      }
      if (terms.has(source)) {
        throw new Error(msg("siteDuplicateTerm", String(index + 1)));
      }
      terms.set(source, target);
    }
    return [...terms];
  }

  function format(terms) {
    const text = terms.map(([source, target]) => source + " = " + target).join("\n");
    if (text.length > limit) throw new Error(msg("glossaryTooLong", String(limit)));
    return text;
  }

  function addTerm(page, candidate, source, target) {
    const valid = (value, context) => typeof value === "string" && value.length > 0 &&
      value.length <= 100 && value === value.trim() &&
      !/[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u.test(value) &&
      context.includes(value);
    if (!page.allowTermSave || !candidate ||
        !valid(source, candidate.original) || !valid(target, candidate.corrected) ||
        separator.test(source) || source === target) throw new Error(msg("termInvalid"));
    const terms = [...(page.site.terms ?? []), [source, target]];
    // The same duplicate, size and round-trip guarantees as manual entry.
    if (JSON.stringify(parse(format(terms))) !== JSON.stringify(terms)) {
      throw new Error(msg("termInvalid"));
    }
    return { ...page.site, terms };
  }

  // Serialize all editor writes across sidebar windows, including ordinary
  // saves/deletes. Never let a stale draft replace a newly registered term.
  async function update(key, expected, next, guard) {
    const write = async () => {
      const latest = (await browser.storage.local.get(key))[key] ?? {};
      if (JSON.stringify(latest) !== JSON.stringify(expected)) {
        throw new Error(msg("termConflict"));
      }
      if (guard) await guard();
      if (next) await browser.storage.local.set({ [key]: next });
      else await browser.storage.local.remove(key);
    };
    if (navigator.locks) return navigator.locks.request("pageAITranslator.rules", write);
    // Keep the original manual editor usable in restricted contexts.
    if (guard) throw new Error(msg("termConflict"));
    return write();
  }

  function importText(text, language) {
    let input;
    try {
      input = JSON.parse(text.replace(/^\uFEFF/, ""));
    } catch {
      throw new Error(msg("glossaryInvalidFile"));
    }
    if (
      input?.version !== 1 || !Array.isArray(input.terms) ||
      !input.terms.every(pair =>
        Array.isArray(pair) && pair.length === 2 &&
        pair.every(value => typeof value === "string" &&
          value.trim() && !/[\r\n]/.test(value)) && !separator.test(pair[0])
      )
    ) {
      throw new Error(msg("glossaryInvalidFile"));
    }
    if (input.targetLanguage !== language) {
      throw new Error(msg("glossaryLanguageMismatch"));
    }
    return format(parse(format(input.terms)));
  }

  async function signature(dictionary, instructions) {
    // Keep v1.1.0 identities unchanged when the new rules are unused. The
    // cache stores a digest, not another copy of the dictionary or site rules.
    const sorted = [...dictionary].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
    const data = JSON.stringify([sorted, instructions]);
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(data));
    return Array.from(new Uint8Array(digest), byte =>
      byte.toString(16).padStart(2, "0")
    ).join("");
  }

  async function read(scope, defaults) {
    const entries = await browser.storage.local.get([scope.commonKey, scope.siteKey]);
    const common = entries[scope.commonKey] ?? {};
    const site = entries[scope.siteKey] ?? {};
    // A site-specific entry takes precedence for the same source string.
    const dictionary = new Map([...(common.terms ?? []), ...(site.terms ?? [])]);
    const effective = {
      ...defaults,
      translationStyle: site.style || defaults.translationStyle,
      terminologyPolicy: site.policy || defaults.terminologyPolicy
    };
    if (dictionary.size || site.instructions) {
      effective.rulesSignature = await signature(dictionary, site.instructions || "");
    }
    // Alpha 1 could cache a preferred term that the model had ignored.
    // Do not reuse those entries, or change identities for non-glossary pages.
    if (dictionary.size) effective.glossaryVersion = 2;
    return {
      ...scope, common, site, dictionary, effective,
      cacheProfile: JSON.stringify(effective)
    };
  }

  function termPattern(dictionary) {
    // Prefer longer phrases at the same position. Avoid fragments of words
    // such as "domain" in "subdomain", while allowing adjacent CJK text.
    const word = /[\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}\p{N}_]/u;
    const terms = [...dictionary.keys()]
      .sort((a, b) => b.length - a.length)
      .map(source => {
        const left = word.test(source[0]) ? "(?<!" + word.source + ")" : "";
        const right = word.test(source.at(-1)) ? "(?!" + word.source + ")" : "";
        return left + source.replace(/[.*+?^$()|[\]{}\\]/g, "\\$&") + right;
      });
    // Leave web addresses and email addresses intact.
    const address = /(?:https?:\/\/|www\.)[^\s<>]+|[\w.+-]+@[\w.-]+/;
    return new RegExp(address.source + "|" + terms.join("|"), "gu");
  }

  function restore(text, terms, tag) {
    // Tokens can change position, but must occur exactly once in their own
    // item. Never guess where a missing term belongs or cache damaged text.
    const token = new RegExp("\\[\\[" + tag + "\\d+\\]\\]", "g");
    const seen = new Set();
    let invalid = false;
    const result = text.replace(token, match => {
      if (!terms.has(match) || seen.has(match)) invalid = true;
      seen.add(match);
      // A callback preserves literal dollar signs and never reprocesses a term.
      return terms.get(match) ?? "";
    });
    if (invalid || seen.size !== terms.size || text.replace(token, "").includes("[[" + tag)) {
      return null;
    }
    return result;
  }

  async function translate(page, items, request) {
    const { dictionary } = page;
    if (!dictionary.size) return request(items, "");
    const pending = items.filter(item => !dictionary.has(item.text));
    const byId = new Map();
    if (pending.length) {
      let tag = "G";
      while (pending.some(item => item.text.includes("[[" + tag))) tag += "G";
      const pattern = termPattern(dictionary);
      const termsById = new Map();
      let serial = 0;
      const masked = pending.map(item => {
        const terms = new Map();
        const text = item.text.replace(pattern, source => {
          if (!dictionary.has(source)) return source;
          const marker = "[[" + tag + (++serial) + "]]";
          terms.set(marker, dictionary.get(source));
          return marker;
        });
        termsById.set(String(item.id), terms);
        return { ...item, text };
      });
      const results = await request(masked, serial ? tag : "");
      for (const { id, translation } of results) {
        const key = String(id);
        const value = serial ? restore(translation, termsById.get(key), tag) : translation;
        if (value !== null) byId.set(key, value);
      }
    }
    const translated = [];
    for (const item of items) {
      const id = String(item.id);
      const translation = dictionary.get(item.text) ?? byId.get(id);
      if (translation !== undefined) translated.push({ id, translation });
    }
    return translated;
  }

  return { scope, parse, format, addTerm, update, importText, read, translate, limit };
})();
