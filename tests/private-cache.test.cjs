const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const source = file => fs.readFileSync(path.join(__dirname, "..", file), "utf8");
const content = source("content.js");
const url = "https://example.test/fixture?query=synthetic";
const index = "pageAITranslator.cacheIndex.v1";
const site = "pageAITranslator.siteRules.v1.ja.https://example.test";
const common = "pageAITranslator.glossary.v1.ja";
const noop = () => {};
const event = { addListener: noop };
const i18n = { getMessage: k => k, getUILanguage: () => "ja" };
const frame = () => new Promise(resolve => setImmediate(resolve));

function storage() {
  const data = { engine: "openai", [site]: { style: "faithful" } };
  const calls = [];
  return { data, calls, onChanged: event, local: {
    async get(keys) {
      calls.push(["get", keys]);
      if (keys === null) return structuredClone(data);
      return structuredClone(Object.fromEntries([].concat(keys).filter(k => k in data).map(k => [k, data[k]])));
    },
    async set(entries) {
      calls.push(["set", Object.keys(entries)]);
      Object.assign(data, structuredClone(entries));
    },
    async remove(keys) {
      calls.push(["remove", keys]);
      for (const k of [].concat(keys)) delete data[k];
    }
  } };
}

function documentPage(store, privacy, href = url) {
  const parent = { tagName: "P", closest: () => null };
  const node = { nodeType: 3, nodeValue: "Fireball skill", parentElement: parent, parentNode: parent, isConnected: true };
  const selection = { rangeCount: 1, isCollapsed: false, getRangeAt: () => ({
    startContainer: node, endContainer: node, commonAncestorContainer: node,
    startOffset: 0, endOffset: 8, intersectsNode: n => n === node
  }) };
  let receive;
  vm.runInNewContext(content, {
    URL, crypto: require("node:crypto").webcrypto, location: { href }, getComputedStyle: () => ({}), setTimeout: noop, clearTimeout: noop,
    Node: { TEXT_NODE: 3 }, NodeFilter: { SHOW_TEXT: 4 }, MutationObserver: class { observe() {} },
    document: { body: {}, documentElement: {}, addEventListener: noop,
      createTreeWalker() { const nodes = [node]; return { nextNode: () => nodes.shift() }; } },
    window: { addEventListener() {}, getSelection: () => selection },
    browser: { extension: { inIncognitoContext: privacy }, storage: store, i18n,
      runtime: { onMessage: { addListener: fn => { receive = fn; } } } }
  });
  async function send(type, extra) {
    const result = await receive({ type, ...extra });
    assert.equal(result.ok, true, result.error);
    return result;
  }
  async function translate(translation, replaceExisting = false) {
    const { items: [item], runToken } = await send(replaceExisting ? "GET_RETRANSLATION_ITEMS" : "GET_TRANSLATION_ITEMS");
    return send("APPLY_TRANSLATIONS", { replaceExisting, runToken, translations: [
      { id: item.id, source: item.text, translation }
    ] });
  }
  return { send, node, translate };
}

for (const privacy of [true, undefined, null]) {
  test("no persistent access, including same URL, selection and retranslation, privacy=" + privacy, async () => {
    const store = storage();
    const normal = documentPage(store, false);
    assert.equal((await normal.translate("Regular")).persistentPairCount, 1);
    const before = structuredClone(store.data);
    store.calls.length = 0;
    const page = documentPage(store, privacy);
    const shown = await page.send("SHOW_TRANSLATED_TEXT");
    assert.equal(page.node.nodeValue, "Fireball skill");
    assert.equal(shown.cachedCount, 0);
    assert.equal(shown.persistentCacheKey, null);
    assert.equal((await page.translate("Temporary")).persistentPairCount, 0);
    await page.send("SHOW_ORIGINAL_TEXT");
    assert.equal(page.node.nodeValue, "Fireball skill");
    await page.send("SHOW_TRANSLATED_TEXT");
    assert.equal(page.node.nodeValue, "Temporary");
    await page.translate("New translation", true);
    assert.equal(page.node.nodeValue, "New translation");
    const refreshed = await page.send("REFRESH_PERSISTENT_CACHE_STATUS");
    assert.equal(refreshed.persistentPairCount, 0);
    await page.send("DELETE_PERSISTENT_CACHE");
    const other = documentPage(store, privacy, url + "&unique=private");
    const { items: [item], runToken } = await other.send("GET_SELECTION_ITEMS");
    await other.send("APPLY_SELECTION_TRANSLATIONS", { runToken, translations: [{ id: item.id, translation: "火球" }] });
    assert.equal(other.node.nodeValue, "火球 skill");
    await other.send("GET_TRANSLATION_STATE", { cacheProfile: '{"targetLanguage":"en"}' });
    const reload = documentPage(store, privacy);
    await reload.send("SHOW_TRANSLATED_TEXT");
    assert.equal(reload.node.nodeValue, "Fireball skill");
    assert.deepEqual(store.calls, []);
    assert.deepEqual(store.data, before);
    const regularReload = documentPage(store, false);
    await regularReload.send("SHOW_TRANSLATED_TEXT");
    assert.equal(regularReload.node.nodeValue, "Regular");
    await regularReload.send("DELETE_PERSISTENT_CACHE");
    assert.deepEqual(store.data[index], []);
    assert.equal(store.data[site].style, "faithful");
  });
}

async function sidebar(store, context, incognito, onPeek) {
  const active = { url, id: 1, incognito };
  const queried = [];
  const sent = [];
  const parts = new Map();
  function element() {
    const handlers = {};
    return {
      children: [], options: [], classList: { toggle: noop, add: noop, remove: noop },
      value: "", setAttribute: noop, focus: noop, querySelector() { return this.children[0]; },
      appendChild(child) { this.children.push(child); },
      set textContent(v) { this.text = v; this.children = []; }, get textContent() { return this.text; },
      set innerHTML(v) { this.children = []; },
      addEventListener(k, f) { handlers[k] = f; }, emit(k = "click") { return handlers[k](); }
    };
  }
  function el(id) {
    if (!parts.has(id)) parts.set(id, element());
    return parts.get(id);
  }
  el("targetLanguage").value = "ja";
  const sandbox = vm.createContext({
    document: { documentElement: {}, querySelectorAll: () => [], getElementById: el, createElement: element },
    URL, TextEncoder, crypto: require("node:crypto").webcrypto, confirm: () => true,
    navigator: { locks: { request: (key, run) => run() } },
    browser: { extension: { inIncognitoContext: context }, storage: store, i18n,
      runtime: { getManifest: () => ({ version: "test" }), onMessage: event },
      tabs: {
        onActivated: event, onUpdated: event,
        async query(options) {
          queried.push(options);
          if (active.fail) throw Error("no tab");
          return [{ ...active }];
        },
        async sendMessage(id, request, options) {
          sent.push(request.type);
          if (request.type === "GET_SELECTED_ORIGINAL" && onPeek) return onPeek(id, request, options);
          return { ok: true, persistentPairCount: 12, persistentCacheKey: "synthetic" };
        }
      }
    }
  });
  for (const file of ["site-rules.js", "rules-editor.js", "sidebar.js"]) vm.runInContext(source(file), sandbox);
  await frame();
  assert.ok(queried.length && queried.every(q => q.active && q.currentWindow));
  assert.ok(sent.includes("GET_TRANSLATION_STATE"));
  return { el, sent, active, sandbox };
}

for (const [context, incognito] of [[true, true], [false, true], [true, false], [undefined, false], [false, undefined]]) {
  test("sidebar hides cache and makes site rules read-only: window=" + context + ", tab=" + incognito, async () => {
    const store = storage();
    await documentPage(store, false).translate("Regular");
    const before = structuredClone(store.data);
    store.calls.length = 0;
    const { el, sent, sandbox } = await sidebar(store, context, incognito);
    assert.equal(el("cachePanel").hidden, true);
    assert.equal(el("temporaryCacheHint").hidden, false);
    assert.equal(el("cacheList").children.length, 0);
    for (const id of ["refreshCacheListButton", "clearCacheButton", "clearAllCachesButton"]) {
      assert.equal(el(id).disabled, true);
      await el(id).emit();
    }
    await sandbox.clearAllTranslationCaches();
    await frame();
    assert.ok(!sent.includes("DELETE_PERSISTENT_CACHE"));
    await el("siteTab").emit();
    assert.equal(el("siteStyle").value, "faithful");
    assert.equal(el("siteGlossary").disabled, true);
    assert.equal(el("saveSite").disabled, true);
    assert.equal(el("removeSite").hidden, true);
    el("siteGlossary").value = "Fireball = Private";
    await el("siteGlossary").emit("input");
    await el("saveSite").emit();
    await el("removeSite").emit();
    assert.deepEqual(store.data, before);
    assert.ok(store.calls.every(([op, keys]) =>
      op === "get" && keys !== null && [].concat(keys).every(k => !k.startsWith("pageAITranslator.cache"))));
    await el("commonTab").emit();
    assert.equal(el("siteGlossary").disabled, false);
    el("siteGlossary").value = "Fireball = 火球";
    await el("siteGlossary").emit("input");
    await el("saveSite").emit();
    assert.deepEqual(store.data[common], { terms: [["Fireball", "火球"]] });
  });
}

test("regular sidebar can edit a site; stale tab or lost access blocks destructive controls", async () => {
  const store = storage();
  await documentPage(store, false).translate("Regular");
  const { el, active, sandbox } = await sidebar(store, false, false);
  assert.equal(el("cachePanel").hidden, false);
  assert.equal(el("cacheList").children.length, 1);
  const staleDelete = el("cacheList").children[0].children[3].children[0];
  await el("siteTab").emit();
  el("siteGlossary").value = "Fireball = 火球";
  await el("siteGlossary").emit("input");
  await el("saveSite").emit();
  assert.deepEqual(store.data[site].terms, [["Fireball", "火球"]]);
  const before = structuredClone(store.data);
  active.incognito = true;
  await el("removeSite").emit();
  await staleDelete.emit();
  assert.equal(el("cachePanel").hidden, true);
  assert.equal(el("cacheList").children.length, 0);
  active.fail = true;
  await sandbox.clearAllTranslationCaches();
  assert.deepEqual(store.data, before);
  active.fail = false;
  active.incognito = false;
  await sandbox.refreshCacheList();
  await sandbox.clearAllTranslationCaches();
  assert.equal(store.data[index], undefined);
  assert.deepEqual(store.data[site], before[site]);
});

test("compare toggles a read-only snapshot with no further messages or storage and clears both fields", async () => {
  const store = storage();
  const { el, sent } = await sidebar(store, true, true, (id, request, options) => {
    assert.equal(id, 1);
    assert.equal(request.documentUrl, url);
    assert.equal(options.frameId, 0);
    return { ok: true, original: "Fireball", translation: "火の玉" };
  });
  sent.length = 0;
  store.calls.length = 0;
  await el("peekOriginalButton").emit();
  assert.equal(el("peekOriginalPanel").hidden, false);
  assert.equal(el("peekOriginalText").value, "Fireball");
  assert.equal(el("peekTranslationPanel").hidden, true);
  el("peekCompare").checked = true;
  await el("peekCompare").emit("change");
  assert.equal(el("peekTranslationText").value, "火の玉");
  assert.equal(el("peekTranslationPanel").hidden, false);
  el("peekCompare").checked = false;
  await el("peekCompare").emit("change");
  assert.equal(el("peekTranslationPanel").hidden, true);
  await el("peekOriginalClose").emit();
  assert.equal(el("peekOriginalText").value, "");
  assert.equal(el("peekTranslationText").value, "");
  assert.deepEqual(sent, ["GET_SELECTED_ORIGINAL"]);
  assert.deepEqual(store.calls, []);
});

test("late compare response cannot render after the displayed document changes", async () => {
  let finish;
  const { el, active } = await sidebar(storage(), false, false, () => new Promise(resolve => { finish = resolve; }));
  const pending = el("peekOriginalButton").emit();
  await frame();
  active.url = "https://different.test/";
  finish({ ok: true, original: "Fireball", translation: "火の玉" });
  await pending;
  assert.equal(el("peekOriginalPanel").hidden, true);
  assert.equal(el("peekOriginalText").value, "");
  assert.equal(el("peekTranslationText").value, "");
});
