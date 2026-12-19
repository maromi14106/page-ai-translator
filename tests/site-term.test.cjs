const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const root = path.resolve(__dirname, "..");
const code = fs.readFileSync(path.join(root, "site-rules.js"), "utf8");
const url = "https://game.example:8443/guide#abilities";
const candidate = { original: "백열격을 사용합니다.", corrected: "百裂撃を使用します。" };
const source = "백열격";
const target = "百裂撃";

function fixture() {
  const storage = {};
  let queue = Promise.resolve();
  const locks = {
    request(name, run) {
      assert.equal(name, "pageAITranslator.rules");
      const result = queue.then(run);
      queue = result.catch(() => {});
      return result;
    }
  };
  const local = {
    async get(keys) {
      const entries = [].concat(keys).filter(k => k in storage).map(k => [k, storage[k]]);
      return structuredClone(Object.fromEntries(entries));
    },
    async set(items) { Object.assign(storage, structuredClone(items)); },
    async remove(key) { delete storage[key]; }
  };
  const navigator = { locks };
  const rules = vm.runInNewContext(code + "\nSiteRules;", {
    browser: { storage: { local } }, msg: key => key, URL, TextEncoder, navigator,
    crypto: require("node:crypto").webcrypto
  });
  const scope = (pageUrl = url, language = "ja", incognito = false) =>
    rules.scope({ url: pageUrl, id: 5, incognito }, language);
  const read = (...args) => rules.read(scope(...args), { targetLanguage: args[1] ?? "ja" });
  return { rules, storage, scope, read, navigator };
}

test("only the selected pair is added; existing options, shared rules and cache survive", async () => {
  const { rules, storage, scope, read } = fixture();
  const { siteKey, commonKey } = scope();
  const site = { style: "formal", policy: "balanced", instructions: "Keep names", terms: [["A", "B"]] };
  const common = { terms: [[source, "白熱撃"]] };
  storage[commonKey] = structuredClone(common);
  storage[siteKey] = structuredClone(site);
  storage.cache = "untouched";
  const before = await read();
  const next = rules.addTerm(before, candidate, source, target);
  assert.deepEqual(storage[siteKey], site);
  await rules.update(siteKey, before.site, next, async () => {});
  assert.deepEqual(storage, {
    [siteKey]: { ...site, terms: [["A", "B"], [source, target]] },
    [commonKey]: common, cache: "untouched"
  });
  const after = await read();
  assert.notEqual(after.cacheProfile, before.cacheProfile);
  assert.equal(after.dictionary.get(source), target);
  assert.equal(after.dictionary.get("A"), "B");
  await rules.update(siteKey, after.site, site);
  assert.equal((await read()).cacheProfile, before.cacheProfile);
});

test("scope is exact origin and target language, never a URL path or title", async () => {
  const { rules, storage, scope, read } = fixture();
  const key = scope().siteKey;
  assert.equal(key, "pageAITranslator.siteRules.v1.ja.https://game.example:8443");
  storage[key] = rules.addTerm(await read(), candidate, source, target);
  assert.equal((await read("https://game.example:8443/other?q=test#here")).dictionary.get(source), target);
  for (const other of [
    "http://game.example:8443/", "https://game.example/", "https://a.game.example:8443/",
    "https://game.example.invalid:8443/", "https://game.example:8444/"
  ]) assert.equal((await read(other)).dictionary.has(source), false);
  assert.equal((await read(url, "en")).dictionary.has(source), false);
  assert.equal(scope("file:///guide"), null);
});

test("reject mismatched, blank, oversized, multiline, invisible-control and duplicate terms", async () => {
  const { rules, read } = fixture();
  const page = await read();
  const add = (s, t, c = candidate) => rules.addTerm(page, c, s, t);
  for (const [s, t] of [["wrong", target], [source, "wrong"], [source, ""], ["", target]]) {
    assert.throws(() => add(s, t), /termInvalid/);
  }
  for (const invalid of ["\n", "\t", "\r", "\u202e", "\u2028", "\udfff", "\x00", "x".repeat(101)]) {
    const text = "a" + invalid + "b";
    assert.throws(() => add(text, target, { ...candidate, original: text }), /termInvalid/);
    assert.throws(() => add(source, text, { ...candidate, corrected: text }), /termInvalid/);
  }
  for (const separator of ["=", "＝", "->", "→", "=>"]) {
    const s = "a" + separator + "b";
    assert.throws(() => add(s, target, { ...candidate, original: s }), /termInvalid/);
  }
  page.site = { terms: [[source, "白熱撃"]] };
  assert.throws(() => add(source, target), /siteDuplicateTerm/);
  page.site = { terms: [["A", "x".repeat(9995)]] };
  assert.throws(() => add(source, target), /glossaryTooLong/);
});

test("private and unknown privacy state fail closed", async () => {
  const { rules, read } = fixture();
  const page = await read(url, "ja", true);
  assert.throws(() => rules.addTerm(page, candidate, source, target), /termInvalid/);
  assert.equal(rules.scope({ url, id: 5 }, "ja").allowTermSave, false);
});

test("exact matches never call the engine; partial matches are masked and restored", async () => {
  const { rules, read, storage, scope } = fixture();
  storage[scope().siteKey] = rules.addTerm(await read(), candidate, source, target);
  const page = await read();
  const exact = await rules.translate(page, [{ id: "1", text: source }], () => assert.fail());
  assert.equal(exact[0].translation, target);
  const partial = await rules.translate(page, [{ id: 2, text: candidate.original }], async ([item]) => {
    assert.equal(item.text, "[[G1]]을 사용합니다.");
    return [{ id: 2, translation: "[[G1]]を使用します。" }];
  });
  assert.equal(partial[0].translation, candidate.corrected);
});

test("serialized stale edits and deletes cannot overwrite another window's registration", async () => {
  const { rules, storage, scope, read } = fixture();
  const { siteKey } = scope();
  const page = await read();
  const data = rules.addTerm(page, candidate, source, target);
  const results = await Promise.allSettled([
    rules.update(siteKey, {}, data, async () => {}),
    rules.update(siteKey, {}, { style: "another" }),
    rules.update(siteKey, {}, null)
  ]);
  assert.deepEqual(results.map(v => v.status), ["fulfilled", "rejected", "rejected"]);
  assert.match(results[1].reason.message, /termConflict/);
  assert.deepEqual(storage[siteKey].terms, [[source, target]]);
});

test("no writes on failed tab recheck or unavailable locking", async () => {
  const { rules, storage, scope, navigator } = fixture();
  const { siteKey } = scope();
  await assert.rejects(rules.update(siteKey, {}, {}, async () => { throw Error("stale"); }), /stale/);
  delete navigator.locks;
  await assert.rejects(rules.update(siteKey, {}, {}, async () => {}), /termConflict/);
  assert.deepEqual(storage, {});
});

test("all sidebar labels and term messages are present in the eight locales", () => {
  const html = fs.readFileSync(path.join(root, "sidebar.html"), "utf8");
  const labels = [...html.matchAll(/data-i18n(?:-placeholder)?="([^"]+)"/g)].map(match => match[1]);
  for (const locale of ["ja", "en", "de", "es", "fr", "ko", "zh_CN", "zh_TW"]) {
    const messages = JSON.parse(fs.readFileSync(path.join(root, "_locales", locale, "messages.json")));
    for (const key of [...labels, "termSaved", "termInvalid", "termConflict"]) {
      assert.ok(messages[key]?.message?.trim(), locale + " " + key);
    }
  }
});
