const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const code = fs.readFileSync(path.resolve(__dirname, "../content.js"), "utf8");
const original = "백열격을 사용합니다.";
const machine = "白熱撃を使用します。";
const corrected = "百裂撃を使用します。";
const profile = '{"targetLanguage":"ja","translationStyle":"natural","terminologyPolicy":"balanced","customInstructions":""}';

const launcher = fs.readFileSync(path.resolve(__dirname, "../launcher.js"), "utf8");
function harness(storage = new Map(), options = {}) {
  const sourceText = options.sourceText ?? original;
  const location = { href: options.url ?? "https://example.test/fixture" };
  const active = { incognito: !!options.incognito };
  let store;
  const api = { onMessage: { addListener: fn => { store = fn; } } };
  let listener, selection, onMutations;
  let writes = 0;
  let reads = 0;
  const node = (tagName, nodeValue) => {
    const parentElement = { tagName, closest: () => null };
    return { nodeType: 3, nodeValue, parentNode: parentElement, parentElement, isConnected: true };
  };
  const [first, second, link] = [node("P", sourceText), node("P", sourceText), node("A", "Details")];
  const body = { nodeName: "BODY", childNodes: [] };
  const rows = [first, second, link];
  rows.forEach((n,i) => {
    Object.assign(n.parentElement, {
      nodeName: n.parentElement.tagName, id: options.anonymous ? "" : "row-" + i,
      parentNode: body, childNodes: [n]
    });
    n.nodeName = "#text";
    body.childNodes.push(n.parentElement);
  });
  const browser = {
    extension: { inIncognitoContext: active.incognito },
    runtime: { sendMessage: message => store(message, { tab: active }), onMessage: { addListener: fn => { listener = fn; } } },
    i18n: { getMessage: key => key },
    storage: { local: {
      get: async keys => { reads++; return Object.fromEntries([].concat(keys).filter(k => storage.has(k)).map(k => [k, structuredClone(storage.get(k))])); },
      set: async entries => {
        if (options.fail && Object.keys(entries).some(k => k.endsWith(".manual.v1"))) throw Error("quota");
        writes++; Object.entries(entries).forEach(([k, v]) => storage.set(k, structuredClone(v))); },
      remove: async keys => [].concat(keys).forEach(k => storage.delete(k))
    } }
  };
  vm.runInNewContext(launcher, { browser: {
    runtime: api, storage: browser.storage, action: { onClicked: { addListener() {} } },
    commands: { onCommand: { addListener() {} } }
  } });
  const context = vm.createContext({
    console: { error() {} },
    browser, URL, location, TextEncoder, crypto: require("node:crypto").webcrypto,
    Node: { TEXT_NODE: 3 }, NodeFilter: { SHOW_TEXT: 4 },
    MutationObserver: class { constructor(fn) { onMutations = fn; } observe() {} },
    setTimeout: () => 0, clearTimeout() {},
    window: { addEventListener() {}, getSelection: () => selection },
    getComputedStyle: () => ({}),
    document: { body, documentElement: {}, addEventListener() {},
      createTreeWalker() {
        const ns = rows.filter(n => n.isConnected);
        return { nextNode: () => ns.shift() };
      }
    }
  });
  vm.runInContext(code, context);
  const send = (type, options) => listener({ type, cacheProfile: profile, ...options });
  function select(start, end = start, from = 0, to = end.nodeValue.length) {
    selection = { rangeCount: 1, isCollapsed: false, getRangeAt: () => ({
      commonAncestorContainer: start === end ? start : body,
      startContainer: start, endContainer: end, startOffset: from, endOffset: to,
      intersectsNode: n => n === start || n === end
    }) };
  }
  async function translate(value = machine, replaceExisting = false) {
    const { items, runToken } = await send(replaceExisting ? "GET_RETRANSLATION_ITEMS" : "GET_TRANSLATION_ITEMS");
    assert.equal(items[0].text, sourceText.trim());
    assert.equal(items[1].text, sourceText.trim());
    return send("APPLY_TRANSLATIONS", { replaceExisting, runToken,
      translations: items.map(i => ({ id: i.id, source: i.text, translation: i.text === sourceText.trim() ? value : "詳細" })) });
  }
  return { send, select, translate, first, second, link, writes: () => writes, reads: () => reads, clear: () => { selection = undefined; }, storage, location, rows, body,
    mutate(n, value) {
      n.nodeValue = value;
      // Consume the prior simulated write, then process the site's mutation.
      onMutations(Array.from({ length: 8 }, () => ({ type: "characterData", target: n })));
    }
  };
}

async function apply(f, value, undo = false) {
  f.select(f.first);
  const { draft } = await f.send("GET_MANUAL_EDIT");
  assert.ok(draft);
  const result = await f.send("APPLY_MANUAL_EDIT", { token: draft.token, text: value, undo });
  assert.equal(result.ok, true);
  return draft;
}

test("edit only one identical occurrence and undo without changing machine pairs", async () => {
  const f = harness();
  await f.translate();
  const before = structuredClone(f.storage);
  await apply(f, corrected);
  assert.equal(f.first.nodeValue, corrected);
  assert.equal(f.second.nodeValue, machine);
  assert.equal(f.link.nodeValue, "詳細");
  await f.send("SHOW_ORIGINAL_TEXT");
  assert.equal(f.first.nodeValue, original);
  await f.send("SHOW_TRANSLATED_TEXT");
  assert.equal(f.first.nodeValue, corrected);
  assert.equal((await apply(f, "", true)).canUndo, true);
  assert.equal(f.first.nodeValue, machine);
  assert.deepEqual(f.storage, before);
});

test("full retranslation uses original, keeps correction and updates undo target", async () => {
  const f = harness();
  await f.translate();
  await apply(f, corrected);
  await f.translate("新しい機械訳。", true);
  assert.equal(f.first.nodeValue, corrected);
  assert.equal(f.second.nodeValue, "新しい機械訳。");
  await apply(f, "", true);
  assert.equal(f.first.nodeValue, "新しい機械訳。");
});

test("profile switch isolates edits; returning to the original on reload restores them", async () => {
  const f = harness();
  await f.translate();
  await apply(f, corrected);
  await f.send("GET_TRANSLATION_STATE", { cacheProfile: profile.replace("natural", "concise") });
  assert.equal(f.first.nodeValue, original);
  const reloaded = harness(f.storage);
  await reloaded.send("SHOW_TRANSLATED_TEXT");
  assert.equal(reloaded.first.nodeValue, corrected);
  assert.equal(reloaded.second.nodeValue, machine);
});

test("multi-node, stale and detached edit targets are rejected", async () => {
  const f = harness();
  await f.translate();
  f.select(f.first, f.second);
  assert.equal((await f.send("GET_MANUAL_EDIT")).draft, null);
  f.select(f.first);
  let draft = (await f.send("GET_MANUAL_EDIT")).draft;
  f.mutate(f.first, "サイト側で書き換えた文。");
  assert.equal((await f.send("APPLY_MANUAL_EDIT", { token: draft.token, text: corrected })).ok, false);
  f.select(f.second);
  draft = (await f.send("GET_MANUAL_EDIT")).draft;
  f.second.isConnected = false;
  assert.equal((await f.send("APPLY_MANUAL_EDIT", { token: draft.token, text: corrected })).ok, false);
});

test("a saved one-character correction can still be selected and undone", async () => {
  const f = harness();
  await f.translate();
  await apply(f, "✓");
  assert.equal(f.first.nodeValue, "✓");
  assert.equal((await apply(f, "", true)).canUndo, true);
  assert.equal(f.first.nodeValue, machine);
});

test("correction is hashed by scope and never stored in the shared translation pairs", async () => {
  const f = harness();
  await f.translate();
  const machineRecords = structuredClone(f.storage);
  await apply(f, corrected);
  for (const [k, v] of machineRecords) assert.deepEqual(f.storage.get(k), v);
  const companion = [...f.storage.keys()].find(k => k.endsWith(".manual.v1"));
  const edits = f.storage.get(companion);
  assert.deepEqual(Object.values(edits), [corrected]);
  assert.match(Object.keys(edits)[0], /^[0-9a-f]{64}:0$/);
  assert.ok(!JSON.stringify(edits).includes("row-0"));
  const next = harness(f.storage);
  await next.send("SHOW_TRANSLATED_TEXT");
  assert.equal(next.first.nodeValue, corrected);
  await next.translate("新しい機械訳。", true);
  const after = harness(f.storage);
  await after.send("SHOW_TRANSLATED_TEXT");
  assert.equal(after.first.nodeValue, corrected);
  assert.equal(after.second.nodeValue, "新しい機械訳。");
  await apply(after, "", true);
  const undone = harness(f.storage);
  await undone.send("SHOW_TRANSLATED_TEXT");
  assert.equal(undone.first.nodeValue, "新しい機械訳。");
  assert.equal(f.storage.has(companion), false);
});

test("no restore across site, path, query, fragment, profile or private window", async () => {
  const f = harness();
  await f.translate();
  await apply(f, corrected);
  for (const url of ["https://other.test/fixture", "https://example.test/b",
    "https://example.test/fixture?q=1", "https://example.test/fixture#b"]) {
    const other = harness(f.storage, { url });
    await other.send("SHOW_TRANSLATED_TEXT");
    assert.notEqual(other.first.nodeValue, corrected);
  }
  const g = harness(f.storage);
  await g.send("SHOW_TRANSLATED_TEXT", { cacheProfile: profile.replace("ja", "en") });
  assert.equal(g.first.nodeValue, original);
  const priv = harness(f.storage, { incognito: true });
  await priv.send("SHOW_TRANSLATED_TEXT");
  assert.equal(priv.first.nodeValue, original);
  await priv.translate();
  await apply(priv, "Private");
  assert.ok(!JSON.stringify([...f.storage]).includes("Private"));
  f.location.href += "#other";
  await f.send("SHOW_TRANSLATED_TEXT");
  assert.equal(f.first.nodeValue, machine);
});

test("a shifted, removed, changed or ambiguous duplicate cannot inherit a correction", async () => {
  const f = harness();
  await f.translate();
  await apply(f, corrected);
  for (const mutate of [
    g => { g.first.isConnected = false; g.body.childNodes.shift(); },
    g => { g.first.parentElement.id = "another-row"; },
    g => { g.rows.reverse(); g.body.childNodes.reverse(); },
    g => { g.first.nodeValue = original.replace(" ", "  "); }
  ]) {
    const g = harness(f.storage);
    mutate(g);
    await g.send("SHOW_TRANSLATED_TEXT");
    assert.notEqual(g.first.nodeValue, corrected);
    assert.equal(g.second.nodeValue, machine);
  }
  const anon = harness(new Map(), { anonymous: true });
  await anon.translate();
  await apply(anon, corrected);
  assert.equal(anon.first.nodeValue, corrected);
  assert.equal([...anon.storage.keys()].some(k => k.endsWith(".manual.v1")), false);
});

test("stale layout and failed writes do not falsely report success", async () => {
  const f = harness(new Map(), { fail: true });
  await f.translate();
  f.select(f.first);
  const { draft } = await f.send("GET_MANUAL_EDIT");
  const commit = () => f.send("APPLY_MANUAL_EDIT", { token: draft.token, text: corrected });
  assert.equal((await commit()).error, "manualEditWriteFailed");
  assert.equal(f.first.nodeValue, machine);
  f.first.parentElement.id = "other";
  assert.equal((await commit()).error, "manualEditStale");
  assert.equal(f.first.nodeValue, machine);
});

test("the wrong tab cannot overwrite a correction it did not load", async () => {
  const f = harness();
  await f.translate();
  const g = harness(f.storage);
  await g.send("SHOW_TRANSLATED_TEXT");
  g.select(g.first);
  const { draft } = await g.send("GET_MANUAL_EDIT");
  await apply(f, corrected);
  assert.equal((await g.send("APPLY_MANUAL_EDIT", { token: draft.token, text: "Other" })).ok, false);
  const other = harness(f.storage);
  await other.send("SHOW_TRANSLATED_TEXT");
  assert.equal(other.first.nodeValue, corrected);
});

test("deletion and pruning also clear the companion, never unrelated settings", async () => {
  const f = harness();
  f.storage.set("other", "safe");
  await f.translate();
  await apply(f, corrected);
  const companion = [...f.storage.keys()].find(k => k.endsWith(".manual.v1"));
  const temp = harness(structuredClone(f.storage));
  await temp.send("DELETE_PERSISTENT_CACHE");
  assert.equal(temp.storage.has(companion), false);
  assert.equal(temp.storage.get("other"), "safe");
  for (let i = 1; i <= 30; i++) {
    await harness(f.storage, { url: "https://example.test/fixture/" + i }).translate();
  }
  assert.equal(f.storage.has(companion), false);
  assert.equal(f.storage.get("other"), "safe");
});

test("an external normalized-equivalent change invalidates the exact source and edit", async () => {
  const f = harness();
  await f.translate();
  await apply(f, corrected);
  await f.send("SHOW_ORIGINAL_TEXT");
  const changed = original.replace(" ", "  ");
  f.mutate(f.first, changed);
  await f.send("SHOW_TRANSLATED_TEXT");
  assert.equal(f.first.nodeValue, machine);
  await f.send("SHOW_ORIGINAL_TEXT");
  assert.equal(f.first.nodeValue, changed);
});

test("a normalized-equivalent manual edit is never selected as original", async () => {
  const f = harness();
  await f.translate();
  await apply(f, original.replace(" ", "  "));
  f.select(f.first);
  assert.equal((await f.send("GET_SELECTION_ITEMS")).items.length, 0);
});

test("only a real correction offers a term; promotion validation never writes", async () => {
  const f = harness();
  await f.translate();
  f.select(f.first);
  const originalDraft = (await f.send("GET_MANUAL_EDIT")).draft;
  assert.equal(originalDraft.term, null);
  const { term } = await f.send("APPLY_MANUAL_EDIT", { token: originalDraft.token, text: corrected });
  assert.equal(term.original, original);
  assert.equal(term.corrected, corrected);
  const writes = f.writes();
  const check = token => f.send("VALIDATE_MANUAL_TERM", { token });
  assert.equal((await check(term.token)).ok, true);
  assert.equal((await check("not-a-token")).ok, false);
  f.select(f.first);
  const draft = (await f.send("GET_MANUAL_EDIT")).draft;
  assert.equal((await check(term.token)).ok, false);
  assert.equal((await check(draft.term.token)).ok, true);
  assert.equal(f.writes(), writes);
  assert.equal((await f.send("APPLY_MANUAL_EDIT", { token: draft.token, undo: true })).term, null);
  assert.equal((await check(draft.term.token)).ok, false);
  assert.ok(![...f.storage.keys()].some(key => /glossary|siteRules/.test(key)));
});

test("private correction has no candidate, including on reopen", async () => {
  const f = harness(new Map(), { incognito: true });
  await f.translate();
  const writes = f.writes();
  f.select(f.first);
  const { draft } = await f.send("GET_MANUAL_EDIT");
  const result = await f.send("APPLY_MANUAL_EDIT", { token: draft.token, text: corrected });
  assert.equal(result.temporary, true);
  assert.equal(result.term, null);
  f.select(f.first);
  assert.equal((await f.send("GET_MANUAL_EDIT")).draft.term, null);
  assert.equal(f.writes(), writes);
});

test("candidate invalidated on profile, URL, source or saved correction change", async () => {
  for (const change of [
    f => { f.location.href += "#elsewhere"; },
    f => { f.location.href += "?new"; },
    f => { f.first.isConnected = false; },
    f => f.mutate(f.first, "別の文章"),
    f => f.send("GET_TRANSLATION_STATE", { cacheProfile: "different" }),
    f => f.send("SHOW_ORIGINAL_TEXT"),
    f => f.storage.delete([...f.storage.keys()].find(k => k.endsWith(".manual.v1"))),
    async f => {
      const second = harness(f.storage);
      await second.send("SHOW_TRANSLATED_TEXT");
      await apply(second, "別の訳語");
    }
  ]) {
    const f = harness();
    await f.translate();
    await apply(f, corrected);
    f.select(f.first);
    const { token } = (await f.send("GET_MANUAL_EDIT")).draft.term;
    await change(f);
    assert.equal((await f.send("VALIDATE_MANUAL_TERM", { token })).ok, false, String(change));
  }
});

test("a4: private duplicate edits leave the normal occurrence record untouched across reload", async () => {
  const store = new Map();
  const options = { sourceText: "질풍 난무" };
  const normal = harness(store, options);
  await normal.translate("疾風の舞");
  await apply(normal, "疾風乱舞");
  const saved = structuredClone(store);
  const privateOptions = { ...options, incognito: true };
  const hidden = harness(store, privateOptions);
  await hidden.send("SHOW_TRANSLATED_TEXT");
  assert.equal(hidden.first.nodeValue, options.sourceText);
  await hidden.translate("仮の訳");
  await apply(hidden, "このページだけ");
  assert.equal(hidden.first.nodeValue, "このページだけ");
  assert.equal(hidden.second.nodeValue, "仮の訳");
  assert.equal((await hidden.send("REFRESH_PERSISTENT_CACHE_STATUS")).persistentPairCount, 0);
  const newPrivate = harness(store, privateOptions);
  await newPrivate.send("SHOW_TRANSLATED_TEXT");
  assert.equal(newPrivate.first.nodeValue, options.sourceText);
  assert.deepEqual(store, saved);
  const newNormal = harness(store, options);
  await newNormal.send("SHOW_TRANSLATED_TEXT");
  assert.equal(newNormal.first.nodeValue, "疾風乱舞");
  assert.equal(newNormal.second.nodeValue, "疾風の舞");
});

const peek = (f, extra = {}) => f.send("GET_SELECTED_ORIGINAL", { documentUrl: f.location.href, ...extra });

test("peek reads exact live text only and makes no storage calls or changes", async () => {
  const f = harness(new Map(), { sourceText: "  백열격을 사용합니다.  " });
  await f.translate();
  f.select(f.first, f.first, 3, 5);
  const counts = [f.reads(), f.writes()];
  const prior = f.first.nodeValue;
  const match = await peek(f);
  assert.equal(match.original, "  백열격을 사용합니다.  ");
  assert.equal(match.translation, prior);
  assert.equal(f.first.nodeValue, prior);
  assert.deepEqual([f.reads(), f.writes()], counts);
});

test("peek binds to occurrence even after manual edits and does not invalidate an active edit", async () => {
  const f = harness(); await f.translate(); await apply(f, corrected); f.select(f.first);
  const draft = (await f.send("GET_MANUAL_EDIT")).draft;
  const match = await peek(f);
  assert.equal(match.original, original);
  assert.equal(match.translation, corrected);
  assert.equal((await f.send("APPLY_MANUAL_EDIT", { token: draft.token, text: "", undo: true })).ok, true);
  f.select(f.first);
  assert.equal((await peek(f)).translation, machine);
});

test("peek rejects cross-unit, no selection after earlier selection, modified and detached nodes", async () => {
  const f = harness(); await f.translate(); f.select(f.first); assert.equal((await peek(f)).original, original);
  f.clear(); assert.equal((await peek(f)).original, null);
  f.select(f.first, f.second); assert.equal((await peek(f)).original, null);
  f.select(f.first); f.mutate(f.first, "別の内容"); assert.equal((await peek(f)).original, null);
  f.select(f.link); f.link.isConnected = false; assert.equal((await peek(f)).original, null);
});

test("peek rejects stale tab URL, fragment or profile before cache/storage work", async () => {
  const f = harness(); await f.translate(); f.select(f.first);
  const counts = [f.reads(), f.writes()];
  assert.equal((await peek(f, { cacheProfile: "other" })).original, null);
  assert.equal((await peek(f, { documentUrl: "https://other.test" })).original, null);
  f.location.href += "#new";
  assert.equal((await peek(f)).original, null);
  assert.deepEqual([f.reads(), f.writes()], counts);
  assert.equal(f.first.nodeValue, machine);
});

test("peek rejects untracked, original-only and partial translation views", async () => {
  const f = harness(); f.select(f.first); assert.equal((await peek(f)).original, null);
  await f.translate(); await f.send("SHOW_ORIGINAL_TEXT"); assert.equal((await peek(f)).original, null);
  const g = harness(); g.select(g.first, g.first, 0, 3);
  const { items, runToken } = await g.send("GET_SELECTION_ITEMS");
  assert.equal(items.length, 1);
  await g.send("APPLY_SELECTION_TRANSLATIONS", { runToken, translations: [{id:items[0].id, translation:"部分"}] });
  g.select(g.first); assert.equal((await peek(g)).original, null);
});

test("private peek uses only a retained live pair, no hydration/writes", async () => {
  const f = harness(new Map(), { incognito:true }); await f.translate(); f.select(f.link);
  const counts = [f.reads(), f.writes()];
  const match = await peek(f);
  assert.equal(match.original, "Details");
  assert.equal(match.translation, "詳細");
  assert.deepEqual([f.reads(), f.writes()], counts);
  assert.equal(f.storage.size, 0);
});

test("older collection and a different document cannot apply to reused IDs, even with the same text", async () => {
  const a = harness(), b = harness();
  const old = await a.send("GET_TRANSLATION_ITEMS"), current = await a.send("GET_TRANSLATION_ITEMS");
  const other = await b.send("GET_TRANSLATION_ITEMS");
  assert.notEqual(old.runToken, current.runToken);
  assert.notEqual(old.runToken, other.runToken);
  assert.equal(old.items[0].id, other.items[0].id);
  const translations = [{id: old.items[0].id, translation: machine}];
  for (const [world, token] of [[a, old.runToken], [b, old.runToken], [b, undefined]]) {
    const before = [world.reads(), world.writes()];
    const result = await world.send("APPLY_TRANSLATIONS", {runToken: token, translations});
    assert.equal(result.ok, false); assert.deepEqual([world.reads(),world.writes()], before);
    assert.equal(world.first.nodeValue, original);
  }
  const ok = await b.send("APPLY_TRANSLATIONS", {runToken: other.runToken, translations});
  assert.equal(ok.changedCount, 1); assert.equal(b.first.nodeValue, machine);
});

test("changed full-page text including whitespace is skipped with no cache write", async () => {
  const f = harness(), r = await f.send("GET_TRANSLATION_ITEMS");
  const before = f.writes();
  f.first.nodeValue = " "+original+" ";
  const result = await f.send("APPLY_TRANSLATIONS", { runToken: r.runToken,
    translations:[{id:r.items[0].id, translation:machine}]});
  assert.equal(result.ok, true); assert.equal(result.changedCount,0);
  assert.equal(f.writes(),before); assert.equal(f.first.nodeValue," "+original+" ");
});

test("a stale automatic show cannot display previous cache; explicit toggle is independent", async () => {
  const f = harness(); await f.translate(); await f.send("SHOW_ORIGINAL_TEXT");
  const old = await f.send("GET_TRANSLATION_ITEMS"); await f.send("GET_TRANSLATION_ITEMS");
  const bad=await f.send("SHOW_TRANSLATED_TEXT",{runToken:old.runToken});
  assert.equal(bad.ok,false); assert.equal(f.first.nodeValue,original);
  assert.equal((await f.send("SHOW_TRANSLATED_TEXT")).ok,true); assert.equal(f.first.nodeValue,machine);
});
