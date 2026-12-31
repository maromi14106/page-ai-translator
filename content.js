(() => {
  if (globalThis.__pageAITranslatorLoaded) {
    return;
  }

  globalThis.__pageAITranslatorLoaded = true;

  const SKIPPED_TAGS = new Set([
    "SCRIPT", "STYLE", "NOSCRIPT", "CODE", "PRE",
    "TEXTAREA", "INPUT", "SELECT", "OPTION", "SVG", "CANVAS"
  ]);

  const LEGACY_CACHE_PREFIX = "pageAITranslator.cache.v1.";
  const CACHE_PREFIX = "pageAITranslator.cache.v2.";
  const CACHE_INDEX_KEY = "pageAITranslator.cacheIndex.v1";
  const DEFAULT_CACHE_PROFILE =
    '{"targetLanguage":"ja","translationStyle":"natural","terminologyPolicy":"balanced","customInstructions":""}';
  // Firefox shares storage.local across windows. The content script's own
  // context is authoritative; no message can opt a private document in.
  const allowPersistentCache = browser.extension?.inIncognitoContext === false;
  const MAX_CACHED_PAGES = 30;
  const MAX_PAIRS_PER_PAGE = 2500;

  const nodeToId = new Map();
  const idToNode = new Map();
  const translationById = new Map();
  // Keep live edits bound to physical nodes, never normalized source text.
  // Never insert them into the shared machine cache by source string.
  let manualEdits = new WeakMap();
  let manualDraft = null;
  let termCandidate = null;
  let manualUrl = "";
  let nextManualToken = 0;
  const cacheByOriginal = new Map();
  const extensionMutationCounts = new WeakMap();

  // 選択範囲翻訳用。GET_SELECTION_ITEMSのたびに作り直す。
  const selectionRecords = new Map();

  // サイドバーへフォーカスを移した際にFirefoxがSelectionを
  // collapseしても翻訳できるよう、最後の有効な選択範囲を保持する。
  let lastSelectionSnapshot = [];
  // Internal-only collection receipt. Never put it in a model prompt or persistent storage.
  let pendingRun = null;
  window.addEventListener("pagehide", () => {
    pendingRun = null;
    selectionRecords.clear();
    lastSelectionSnapshot = [];
  }, true);

  function beginRun(kind, items) {
    const words = crypto.getRandomValues(new Uint32Array(4));
    const token = Array.from(words, n => n.toString(16).padStart(8, "0")).join("");
    const originals = new Map();
    if (kind !== "selection") {
      for (const { id } of items) {
        const node = idToNode.get(id);
        if (node?.isConnected) originals.set(id, { node, raw: node.nodeValue });
      }
    }
    pendingRun = { token, kind, originals, href: location.href, profile: currentCacheProfile };
    return token;
  }
  function currentRun(run) {
    return !!run && run === pendingRun && run.href === location.href &&
      run.profile === currentCacheProfile;
  }
  function requireRun(run) {
    if (!currentRun(run)) throw new Error(browser.i18n.getMessage("errorPageDisconnected"));
  }
  function matchesCollectedNode(run, id, node) {
    const captured = run.originals.get(id);
    return !!captured && node?.isConnected && captured.node === node && captured.raw === node.nodeValue;
  }

  let nextId = 1;
  let notifyTimer = null;
  let preferredView = "translated";
  let persistentPairCount = 0;
  let currentCacheProfile = "";
  let currentPageUrl = "";
  let currentCacheProfileMeta = null;
  let profileLoadPromise = Promise.resolve();

  function normalizeText(text) {
    return String(text ?? "")
      .normalize("NFKC")
      .replace(/[\u200B-\u200D\u2060\uFEFF]/g, "")
      .replace(/\s+/g, " ")
      .trim();
  }

  function canonicalPageUrl() {
    const url = new URL(location.href);
    url.hash = "";
    return url.href;
  }

  function fnv1aHash(text) {
    let hash = 0x811c9dc5;

    for (let index = 0; index < text.length; index += 1) {
      hash ^= text.charCodeAt(index);
      hash = Math.imul(hash, 0x01000193);
    }

    return (hash >>> 0).toString(16).padStart(8, "0");
  }

  function cacheStorageKey() {
    const url = canonicalPageUrl();

    if (currentCacheProfile === DEFAULT_CACHE_PROFILE) {
      return `${LEGACY_CACHE_PREFIX}${fnv1aHash(url)}.${url.length}`;
    }

    const identity = `${url}\n${currentCacheProfile}`;

    return `${CACHE_PREFIX}${fnv1aHash(identity)}.${identity.length}`;
  }

  function resetProfileMemory() {
    manualEdits = new WeakMap();
    manualDraft = null;
    termCandidate = null;
    translationById.clear();
    cacheByOriginal.clear();
    persistentPairCount = 0;
  }

  function restoreOriginalBeforeProfileSwitch() {
    let changedCount = 0;

    for (const [id, pair] of translationById.entries()) {
      const node = idToNode.get(id);

      if (
        !node ||
        !node.isConnected ||
        !pair ||
        typeof pair.original !== "string" ||
        typeof pair.translation !== "string"
      ) {
        continue;
      }

      const current = normalizeText(node.nodeValue);
      const translated = normalizeText(displayedTranslation(node, pair));

      // 現在画面に旧プロファイルの訳文が表示されている場合だけ、
      // 翻訳設定を切り替える前に保持済み原文へ戻す。
      if (
        (current === translated || node.nodeValue === pair.selectionPreview) &&
        setNodeRawText(node, pair.original)
      ) {
        changedCount += 1;
      }
    }

    preferredView = "original";
    return changedCount;
  }

  async function ensureCacheProfile(profile, meta = null) {
    const nextProfile =
      typeof profile === "string" && profile
        ? profile
        : DEFAULT_CACHE_PROFILE;

    const nextUrl = canonicalPageUrl();
    if (nextProfile === currentCacheProfile && nextUrl === currentPageUrl &&
        manualUrl === location.href) {
      if (meta) {
        currentCacheProfileMeta = meta;
      }
      await profileLoadPromise;
      return;
    }

    pendingRun = null;
    if (currentCacheProfile) {
      restoreOriginalBeforeProfileSwitch();
      selectionRecords.clear();
      if (manualUrl !== location.href) lastSelectionSnapshot = [];
    }

    manualUrl = location.href;
    currentPageUrl = nextUrl;
    currentCacheProfile = nextProfile;
    currentCacheProfileMeta = meta;
    resetProfileMemory();

    profileLoadPromise = loadPersistentCache().catch(
      (error) => {
        console.error(
          "Page AI Translator: persistent cache load failed",
          error
        );
        persistentPairCount = 0;
      }
    );

    await profileLoadPromise;
  }

  function isElementVisible(element) {
    if (!element) return false;

    const style = getComputedStyle(element);

    return (
      style.display !== "none" &&
      style.visibility !== "hidden" &&
      style.opacity !== "0"
    );
  }

  function isTranslatableTextNode(node, source = node.nodeValue) {
    const text = source?.trim();

    if (!text || text.length < 2) return false;

    const parent = node.parentElement;

    if (!parent || SKIPPED_TAGS.has(parent.tagName)) {
      return false;
    }

    if (
      parent.closest(
        "script, style, noscript, code, pre, textarea, input, select, option, svg, canvas"
      )
    ) {
      return false;
    }

    if (!isElementVisible(parent)) return false;
    if (!/[\p{L}\p{M}]/u.test(text)) return false;

    return true;
  }

  function getOrAssignId(node) {
    if (nodeToId.has(node)) {
      return nodeToId.get(node);
    }

    const id = String(nextId++);
    nodeToId.set(node, id);
    idToNode.set(id, node);

    return id;
  }

  function markExtensionMutation(node) {
    const count = extensionMutationCounts.get(node) ?? 0;
    extensionMutationCounts.set(node, count + 1);
  }

  function consumeExtensionMutation(node) {
    const count = extensionMutationCounts.get(node) ?? 0;

    if (count <= 0) return false;

    if (count === 1) {
      extensionMutationCounts.delete(node);
    } else {
      extensionMutationCounts.set(node, count - 1);
    }

    return true;
  }

  function indexPair(pair) {
    const originalKey = normalizeText(pair.original);
    if (originalKey) {
      cacheByOriginal.set(originalKey, pair);
    }
  }

  function rememberPair(id, original, translation, partial = false) {
    const pair = { original, translation, partial };
    translationById.set(id, pair);
    indexPair(pair);
    return pair;
  }

  function adoptCachedPair(node, id, currentText) {
    if (translationById.has(id)) {
      return translationById.get(id);
    }

    const key = normalizeText(currentText);

    if (!key) {
      return null;
    }

    // A page can contain both a glossary source and its target as real text.
    // A normalized cache hit must not replace this occurrence's exact original.
    const pair = cacheByOriginal.get(key) ?? null;

    if (!pair) return null;
    const local = { ...pair, original: node.nodeValue };
    translationById.set(id, local);
    return local;
  }

  function displayedTranslation(node, pair) {
    const edit = manualEdits.get(node);
    return edit && edit.original === pair.original ? edit.text : pair.translation;
  }

  // No page fragments, headings or DOM paths are stored verbatim. A changed
  // fingerprint means "don't restore", never "try the next identical string".
  function occurrenceSnapshot() {
    if (!document.body || browser.extension?.inIncognitoContext !== false ||
        !globalThis.crypto?.subtle || manualUrl !== location.href) return null;

    const nodes = [];
    const rows = [];
    const anchors = [];
    const counts = new Map();
    const positions = new WeakMap();
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let heading = "";
    let size = 0;
    let node;
    while ((node = walker.nextNode())) {
      const parent = node.parentElement;
      if (!parent || parent.closest(
        "script, style, noscript, code, pre, textarea, input, select, option, svg, canvas, [contenteditable]"
      )) continue;
      const source = translationById.get(nodeToId.get(node))?.original ?? node.nodeValue;
      if (!source?.trim()) continue;
      if (nodes.length >= 4000 || (size += source.length) > 250000) return null;
      const path = [];
      const ids = [];
      for (let child = node; child !== document.body; child = child.parentNode) {
        const container = child.parentNode;
        if (!container || path.length >= 48) return null;
        if (!positions.has(child)) {
          let i = 0;
          for (const sibling of container.childNodes) positions.set(sibling, i++);
        }
        const id = child.id || "";
        const href = child.nodeName === "A" ? child.getAttribute?.("href") : null;
        if ((size += id.length + (href?.length ?? 0)) > 250000) return null;
        if (id) ids.push(id);
        path.push([child.nodeName, id, positions.get(child), href]);
      }
      if (parent.closest("h1,h2,h3,h4,h5,h6")) heading = source;
      // A mere ordinal cannot disambiguate repeated paragraphs. Require a
      // distinguishing ID chain or heading, in addition to the layout check.
      const anchor = JSON.stringify([normalizeText(source), ids, heading]);
      counts.set(anchor, (counts.get(anchor) ?? 0) + 1);
      nodes.push(node);
      anchors.push(anchor);
      rows.push([path, source]);
    }
    return {
      nodes, unique: anchors.map(key => counts.get(key) === 1),
      identity: JSON.stringify([manualUrl, currentCacheProfile, document.body.id, rows])
    };
  }

  async function occurrenceDigest(snapshot) {
    const bytes = new TextEncoder().encode(snapshot.identity);
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    return Array.from(new Uint8Array(digest), n => n.toString(16).padStart(2, "0")).join("");
  }

  async function restoreManualEdits() {
    if (!persistentPairCount || browser.extension?.inIncognitoContext !== false) return;
    const key = cacheStorageKey() + ".manual.v1";
    const edits = (await browser.storage.local.get(key))[key];
    if (!edits || typeof edits !== "object" || manualUrl !== location.href) return;
    const snapshot = occurrenceSnapshot();
    if (!snapshot) return;
    const digest = await occurrenceDigest(snapshot);
    // Page scripts can replace or reorder nodes while crypto is pending.
    const now = occurrenceSnapshot();
    if (!now || now.identity !== snapshot.identity) return;
    for (const [index, node] of snapshot.nodes.entries()) {
      if (!snapshot.unique[index] || now.nodes[index] !== node || manualEdits.has(node)) continue;
      const pair = translationById.get(nodeToId.get(node));
      if (!pair || pair.partial) continue;
      const slot = digest + ":" + index;
      const text = edits[slot];
      if (typeof text === "string" && text.trim() && text.length <= 5000) {
        manualEdits.set(node, { original: pair.original, text, slot });
      }
    }
  }

  // A suggestion is only a short-lived reference to the correction. No glossary
  // write here, and no reuse after navigation, an external edit or a profile switch.
  function offerTerm(node, pair) {
    termCandidate = null;
    const edit = manualEdits.get(node);
    if (!edit || edit.original !== pair.original ||
        browser.extension?.inIncognitoContext !== false) return null;
    const token = crypto.getRandomValues(new Uint32Array(4)).join("-");
    termCandidate = { token, node, pair, edit, shown: node.nodeValue };
    return { token, original: edit.original.trim(), corrected: edit.text };
  }

  async function validateTerm(message) {
    const candidate = termCandidate;
    if (!candidate || candidate.token !== message.token ||
        browser.extension?.inIncognitoContext !== false) return false;
    const { node, pair, edit, shown } = candidate;
    if (edit.slot) {
      const key = cacheStorageKey() + ".manual.v1";
      if ((await browser.storage.local.get(key))[key]?.[edit.slot] !== edit.text) return false;
    }
    return candidate === termCandidate && manualUrl === location.href &&
      currentCacheProfile === message.cacheProfile && preferredView === "translated" &&
      node.isConnected && node.nodeValue === shown && manualEdits.get(node) === edit &&
      translationById.get(nodeToId.get(node)) === pair;
  }

  // This is a read of an already displayed occurrence, not a cache lookup.
  function selectedPassage(request) {
    if (!currentCacheProfile || request.cacheProfile !== currentCacheProfile ||
        request.documentUrl !== location.href || manualUrl !== location.href ||
        preferredView !== "translated") return null;
    const selection = window.getSelection();
    if (!selection || selection.rangeCount !== 1 || selection.isCollapsed) return null;
    const range = selection.getRangeAt(0);
    const node = range.startContainer;
    if (node !== range.endContainer || node.nodeType !== Node.TEXT_NODE ||
        !node.isConnected || !node.nodeValue.slice(range.startOffset, range.endOffset).trim()) return null;
    const id = nodeToId.get(node);
    const pair = translationById.get(id);
    if (!pair || pair.partial || pair.selectionPreview !== undefined ||
        typeof pair.original !== "string" || !isTranslatableTextNode(node, pair.original) ||
        node.nodeValue.trim() !== displayedTranslation(node, pair).trim()) return null;
    return { original: pair.original, translation: node.nodeValue };
  }

  function openManualDraft() {
    termCandidate = null;
    manualDraft = null;
    captureCurrentSelectionSnapshot();
    const selection = validatedSelectionSnapshot(lastSelectionSnapshot);
    if (selection.length !== 1 || selection.length !== lastSelectionSnapshot.length) return null;
    const id = selection[0].nodeId;
    const node = idToNode.get(id);
    const pair = translationById.get(id);
    if (!node?.isConnected || !pair || pair.partial || preferredView !== "translated" ||
        node.nodeValue === pair.selectionPreview ||
        node.nodeValue?.trim() !== displayedTranslation(node, pair).trim()) return null;
    const token = ++nextManualToken;
    manualDraft = { token, id, node, original: pair.original, shown: node.nodeValue, pair,
      snapshot: occurrenceSnapshot() };
    return { token, text: displayedTranslation(node, pair).trim(),
      canUndo: manualEdits.has(node), term: offerTerm(node, pair) };
  }

  async function applyManualDraft(token, value, undo) {
    const draft = manualDraft;
    if (!draft || draft.token !== token || (!undo &&
        (typeof value !== "string" || !value.trim() || value.length > 5000))) return null;
    const { node, original, pair, snapshot } = draft;
    const isCurrent = () => manualDraft === draft && preferredView === "translated" &&
      manualUrl === location.href && node.isConnected && node.nodeValue === draft.shown &&
      translationById.get(draft.id) === pair;
    if (!isCurrent()) return null;

    const previous = manualEdits.get(node);
    const text = undo || value.trim() === pair.translation.trim() ? null : value.trim();
    const index = snapshot?.nodes.indexOf(node) ?? -1;
    let slot = text === null ? previous?.slot : undefined;
    if (snapshot && snapshot.unique[index] && text !== null && persistentPairCount &&
        cacheByOriginal.size <= MAX_PAIRS_PER_PAGE) {
      slot = (await occurrenceDigest(snapshot)) + ":" + index;
    }
    // Never migrate a saved edit to another layout implicitly. Undo still
    // targets its original saved slot even after the rest of the page changes.
    if (previous?.slot && previous.slot !== slot && persistentPairCount) return null;
    if (!isCurrent() || (snapshot && occurrenceSnapshot()?.identity !== snapshot.identity)) return null;
    if (slot) {
      const saved = await browser.runtime.sendMessage({
        type: "STORE_MANUAL_CORRECTION", key: cacheStorageKey(),
        url: currentPageUrl, profile: currentCacheProfile,
        slot, text, expected: previous?.slot ? previous.text : null
      });
      if (saved?.status === "conflict") return null;
      if (saved?.status === "temporary") slot = undefined;
      else if (saved?.status !== "saved") throw new Error(browser.i18n.getMessage("manualEditWriteFailed"));
      if (!isCurrent()) return null;
    }

    if (text === null) manualEdits.delete(node);
    else manualEdits.set(node, { original, text, slot });
    setNodeText(node, displayedTranslation(node, pair));
    manualDraft = null;
    lastSelectionSnapshot = [];
    return { temporary: text !== null && !slot, term: offerTerm(node, pair) };
  }

  function setNodeText(node, text) {
    const current = node.nodeValue ?? "";
    const leading = current.match(/^\s*/)?.[0] ?? "";
    const trailing = current.match(/\s*$/)?.[0] ?? "";
    const nextValue = `${leading}${text.trim()}${trailing}`;

    if (current === nextValue) {
      return false;
    }

    markExtensionMutation(node);
    node.nodeValue = nextValue;

    return true;
  }


  function setNodeRawText(node, nextValue) {
    const current = node.nodeValue ?? "";

    if (current === nextValue) {
      return false;
    }

    markExtensionMutation(node);
    node.nodeValue = nextValue;

    return true;
  }

  function buildSelectionSnapshot(range) {
    const root =
      range.commonAncestorContainer.nodeType === Node.TEXT_NODE
        ? range.commonAncestorContainer.parentNode
        : range.commonAncestorContainer;

    if (!root) {
      return [];
    }

    const nodes = [];

    if (range.commonAncestorContainer.nodeType === Node.TEXT_NODE) {
      nodes.push(range.commonAncestorContainer);
    } else {
      const walker = document.createTreeWalker(
        root,
        NodeFilter.SHOW_TEXT
      );

      let node;

      while ((node = walker.nextNode())) {
        nodes.push(node);
      }
    }

    const snapshot = [];

    for (const node of nodes) {
      const tracked = translationById.get(nodeToId.get(node));
      if (!node?.isConnected || !isTranslatableTextNode(node, tracked?.original)) {
        continue;
      }

      let intersects = false;

      try {
        intersects = range.intersectsNode(node);
      } catch {
        intersects = false;
      }

      if (!intersects) {
        continue;
      }

      const fullText = node.nodeValue ?? "";
      let start = 0;
      let end = fullText.length;

      if (node === range.startContainer) {
        start = range.startOffset;
      }

      if (node === range.endContainer) {
        end = range.endOffset;
      }

      start = Math.max(
        0,
        Math.min(start, fullText.length)
      );

      end = Math.max(
        start,
        Math.min(end, fullText.length)
      );

      const rawSegment = fullText.slice(start, end);
      const leading =
        rawSegment.match(/^\s*/)?.[0] ?? "";
      const trailing =
        rawSegment.match(/\s*$/)?.[0] ?? "";

      const coreStart = start + leading.length;
      const coreEnd = end - trailing.length;
      const text = fullText.slice(coreStart, coreEnd);

      if (
        text.length < 1 ||
        (!tracked && !/[\p{L}\p{M}]/u.test(text))
      ) {
        continue;
      }

      const nodeId = getOrAssignId(node);

      snapshot.push({
        nodeId,
        start: coreStart,
        end: coreEnd,
        originalSegment: text
      });
    }

    return snapshot;
  }

  function captureCurrentSelectionSnapshot() {
    const selection = window.getSelection();

    if (
      !selection ||
      selection.rangeCount === 0 ||
      selection.isCollapsed
    ) {
      // 空選択で最後の有効なSelectionを上書きしない。
      return false;
    }

    let range;

    try {
      range = selection.getRangeAt(0);
    } catch {
      return false;
    }

    const snapshot = buildSelectionSnapshot(range);

    if (!snapshot.length) {
      return false;
    }

    lastSelectionSnapshot = snapshot;
    return true;
  }

  function validatedSelectionSnapshot(snapshot) {
    const valid = [];

    for (const record of snapshot) {
      const node = idToNode.get(record.nodeId);

      if (!node || !node.isConnected) {
        continue;
      }

      const fullText = node.nodeValue ?? "";
      const currentSegment = fullText.slice(
        record.start,
        record.end
      );

      // 選択後にサイト側が文章を書き換えた場合は、
      // staleなオフセットで別文字列を置換しない。
      if (currentSegment !== record.originalSegment) {
        continue;
      }

      valid.push(record);
    }

    return valid;
  }

  function collectSelectionItems() {
    selectionRecords.clear();

    // まず現在のSelectionを取得する。サイドバーへのフォーカス移動で
    // Selectionが消えていれば、最後にページ側で記録したSelectionを使う。
    captureCurrentSelectionSnapshot();

    const snapshot =
      validatedSelectionSnapshot(lastSelectionSnapshot);

    const items = [];

    for (const record of snapshot) {
      const pair = translationById.get(record.nodeId);
      if (pair && idToNode.get(record.nodeId)?.nodeValue !== pair.original) continue;
      const selectionId =
        `selection:${record.nodeId}:${record.start}:${record.end}`;

      selectionRecords.set(selectionId, {
        ...record
      });

      items.push({
        id: selectionId,
        text: record.originalSegment
      });
    }

    return items;
  }

  document.addEventListener(
    "selectionchange",
    () => {
      captureCurrentSelectionSnapshot();
    }
  );

  document.addEventListener(
    "mouseup",
    () => {
      captureCurrentSelectionSnapshot();
    },
    true
  );

  document.addEventListener(
    "keyup",
    () => {
      captureCurrentSelectionSnapshot();
    },
    true
  );

  function collectItems({ untranslatedOnly = false } = {}) {
    if (!document.body) return [];

    const walker = document.createTreeWalker(
      document.body,
      NodeFilter.SHOW_TEXT
    );

    const items = [];
    let node;

    while ((node = walker.nextNode())) {
      // A valid original may have been translated to a single character.
      const tracked = translationById.get(nodeToId.get(node));
      if (!isTranslatableTextNode(node, tracked?.original)) continue;

      const id = getOrAssignId(node);
      const text = node.nodeValue?.trim() ?? "";

      if (!text && !tracked) continue;

      const pair = adoptCachedPair(node, id, text);

      if (untranslatedOnly && pair && !pair.partial) {
        continue;
      }

      // Always start from the original, even in translated or mixed view.
      items.push({ id, text: pair?.original.trim() ?? text });
    }

    return items;
  }

  function collectUniquePairs(source) {
    const unique = new Map();

    for (const pair of source.values()) {
      const key = normalizeText(pair.original);

      if (!key) continue;

      unique.set(key, {
        original: pair.original,
        translation: pair.translation,
        ...(pair.partial ? { partial: true } : {})
      });
    }

    return [...unique.values()].slice(0, MAX_PAIRS_PER_PAGE);
  }

  async function prunePersistentCache() {
    if (!allowPersistentCache) return;
    const stored = await browser.storage.local.get(CACHE_INDEX_KEY);
    const index = Array.isArray(stored[CACHE_INDEX_KEY])
      ? stored[CACHE_INDEX_KEY]
      : [];

    index.sort(
      (a, b) =>
        Number(b?.updatedAt ?? 0) -
        Number(a?.updatedAt ?? 0)
    );

    const keep = index.slice(0, MAX_CACHED_PAGES);
    const remove = index.slice(MAX_CACHED_PAGES);

    if (remove.length) {
      await browser.storage.local.remove(
        remove.map((item) => item?.key).filter(Boolean).flatMap(key => [key, key + ".manual.v1"])
      );
    }

    await browser.storage.local.set({
      [CACHE_INDEX_KEY]: keep
    });
  }

  async function savePersistentCache(source = cacheByOriginal, run = null) {
    if (run) requireRun(run);
    if (!allowPersistentCache) return;
    const pairs = collectUniquePairs(source);
    const key = cacheStorageKey();
    const url = canonicalPageUrl();

    if (!pairs.length) {
      await deletePersistentCache();
      return;
    }

    const entry = {
      version: 2,
      url,
      profile: currentCacheProfile,
      profileMeta: currentCacheProfileMeta,
      updatedAt: Date.now(),
      pairs
    };

    const stored = await browser.storage.local.get(CACHE_INDEX_KEY);
    const index = Array.isArray(stored[CACHE_INDEX_KEY])
      ? stored[CACHE_INDEX_KEY]
      : [];

    if (run) requireRun(run);
    const nextIndex = index.filter(
      (item) => item?.key !== key
    );

    nextIndex.unshift({
      key,
      url,
      profile: entry.profile,
      profileMeta: entry.profileMeta,
      updatedAt: entry.updatedAt,
      pairCount: pairs.length
    });

    await browser.storage.local.set({
      [key]: entry,
      [CACHE_INDEX_KEY]: nextIndex
    });

    if (currentPageUrl === url && currentCacheProfile === entry.profile) {
      persistentPairCount = pairs.length;
    }

    if (nextIndex.length > MAX_CACHED_PAGES) await prunePersistentCache();
  }

  async function loadPersistentCache() {
    if (!allowPersistentCache) return;
    const key = cacheStorageKey();
    const stored = await browser.storage.local.get(key);
    if (key !== cacheStorageKey() || currentPageUrl !== canonicalPageUrl()) return;
    const entry = stored[key];

    if (!entry || !Array.isArray(entry.pairs)) {
      persistentPairCount = 0;
      return;
    }

    const isLegacyDefault =
      entry.version === 1 &&
      currentCacheProfile === DEFAULT_CACHE_PROFILE &&
      entry.url === canonicalPageUrl();

    const isCurrentProfile =
      entry.version === 2 &&
      entry.url === canonicalPageUrl() &&
      entry.profile === currentCacheProfile;

    if (!isLegacyDefault && !isCurrentProfile) {
      persistentPairCount = 0;
      return;
    }

    for (const pair of entry.pairs) {
      if (
        typeof pair?.original !== "string" ||
        typeof pair?.translation !== "string"
      ) {
        continue;
      }

      indexPair({
        original: pair.original,
        translation: pair.translation,
        partial: pair.partial === true
      });
    }

    persistentPairCount = entry.pairs.length;
  }

  async function deletePersistentCache() {
    if (!allowPersistentCache) return;
    const key = cacheStorageKey();

    await browser.storage.local.remove([key, key + ".manual.v1"]);

    const stored = await browser.storage.local.get(CACHE_INDEX_KEY);
    const index = Array.isArray(stored[CACHE_INDEX_KEY])
      ? stored[CACHE_INDEX_KEY]
      : [];

    await browser.storage.local.set({
      [CACHE_INDEX_KEY]: index.filter(
        (item) => item?.key !== key
      )
    });

    persistentPairCount = 0;
  }

  async function replaceTranslations(translations, run) {
    // Stage the complete result. A failed write must leave the previous
    // translation available both on screen and in the tab's memory.
    const profile = currentCacheProfile;
    const url = currentPageUrl;
    const originals = new Map(collectItems().map(item => [item.id, item.text]));
    const nextCache = new Map(cacheByOriginal);
    const changes = [];
    for (const { id, translation, source } of translations) {
      const node = idToNode.get(id);
      if (!node?.isConnected || typeof translation !== "string" || !translation.trim() ||
          !matchesCollectedNode(run, id, node) || !originals.has(id) || originals.get(id) !== source) {
        throw new Error(browser.i18n.getMessage("retranslationNotApplied"));
      }
      const before = node.nodeValue;
      const original = translationById.get(id)?.original ?? before;
      nextCache.set(normalizeText(original), { original, translation });
      changes.push({ id, node, before, original, translation });
    }

    await savePersistentCache(nextCache, run);
    requireRun(run);
    if (profile !== currentCacheProfile || url !== currentPageUrl || url !== canonicalPageUrl()) {
      throw new Error(browser.i18n.getMessage("errorPageDisconnected"));
    }

    let changedCount = 0;
    for (const { id, node, before, original, translation } of changes) {
      if (!node.isConnected || node.nodeValue !== before) continue;
      const pair = rememberPair(id, original, translation);
      if (preferredView === "translated") setNodeText(node, displayedTranslation(node, pair));
      changedCount += 1;
    }
    return changedCount;
  }

  async function applyTranslations(translations, replaceExisting, run) {
    await profileLoadPromise;
    requireRun(run);
    if (replaceExisting) return replaceTranslations(translations, run);

    let changedCount = 0;

    for (const entry of translations) {
      const id = String(entry?.id ?? "");
      const node = idToNode.get(id);

      if (
        !matchesCollectedNode(run, id, node) ||
        typeof entry?.translation !== "string"
      ) {
        continue;
      }

      run.originals.delete(id);
      let pair = translationById.get(id);

      if (!pair || pair.partial) {
        pair = rememberPair(
          id,
          pair?.original ?? node.nodeValue ?? "",
          entry.translation
        );
        changedCount += 1;
      }

      if (preferredView === "translated") setNodeText(node, displayedTranslation(node, pair));
    }

    if (changedCount) await savePersistentCache(cacheByOriginal, run);

    return changedCount;
  }


  async function applySelectionTranslations(translations, run) {
    await profileLoadPromise;
    requireRun(run);

    const byNodeId = new Map();

    for (const entry of translations) {
      const record = selectionRecords.get(
        String(entry?.id ?? "")
      );

      if (
        !record ||
        typeof entry?.translation !== "string"
      ) {
        continue;
      }

      const list = byNodeId.get(record.nodeId) ?? [];

      list.push({
        ...record,
        translation: entry.translation
      });

      byNodeId.set(record.nodeId, list);
    }

    let changedCount = 0;
    let cacheChanged = false;

    for (const [nodeId, records] of byNodeId.entries()) {
      const node = idToNode.get(nodeId);

      if (!node || !node.isConnected) {
        continue;
      }

      const originalFull = node.nodeValue ?? "";
      let nextFull = originalFull;
      let valid = true;

      // オフセットがずれないよう後ろから置換する。
      records.sort((a, b) => b.start - a.start);

      for (const record of records) {
        const currentSegment = nextFull.slice(
          record.start,
          record.end
        );

        if (
          currentSegment !== record.originalSegment
        ) {
          valid = false;
          break;
        }

        nextFull =
          nextFull.slice(0, record.start) +
          record.translation +
          nextFull.slice(record.end);
      }

      if (!valid || nextFull === originalFull) {
        continue;
      }

      const tracked = translationById.get(nodeId);
      const saved = tracked && !tracked.partial
        ? tracked
        : cacheByOriginal.get(normalizeText(originalFull));
      if (saved && !saved.partial) {
        // A selection is a temporary view of this node. Keep its complete
        // translation for view toggles, other occurrences and page reloads.
        translationById.set(nodeId, {
          ...saved, original: originalFull, selectionPreview: nextFull
        });
      } else {
        rememberPair(
          nodeId,
          originalFull,
          nextFull,
          records.length !== 1 || records[0].originalSegment !== originalFull.trim()
        );
        cacheChanged = true;
      }

      // This is an explicit request to display the selected spans, even
      // when the rest of the page has been switched back to its original.
      setNodeRawText(node, nextFull);
      changedCount += records.length;
    }

    selectionRecords.clear();
    lastSelectionSnapshot = [];
    if (cacheChanged) await savePersistentCache(cacheByOriginal, run);

    return changedCount;
  }

  async function showOriginalText() {
    await profileLoadPromise;

    preferredView = "original";
    let changedCount = 0;

    collectItems({ untranslatedOnly: false });

    for (const [id, pair] of translationById.entries()) {
      const node = idToNode.get(id);

      if (!node || !node.isConnected || !pair) {
        continue;
      }

      if (pair.selectionPreview !== undefined) delete pair.selectionPreview;
      if (setNodeText(node, pair.original)) {
        changedCount += 1;
      }
    }

    return changedCount;
  }

  async function showTranslatedText(run = null) {
    await profileLoadPromise;
    if (run) requireRun(run);

    const scope = manualEdits;
    collectItems({ untranslatedOnly: false });
    await restoreManualEdits();
    if (run) requireRun(run);
    if (scope !== manualEdits || manualUrl !== location.href) {
      throw new Error(browser.i18n.getMessage("errorPageDisconnected"));
    }
    preferredView = "translated";
    let changedCount = 0;

    for (const [id, pair] of translationById.entries()) {
      const node = idToNode.get(id);

      if (!node || !node.isConnected || !pair) {
        continue;
      }

      if (pair.selectionPreview !== undefined) delete pair.selectionPreview;
      if (setNodeText(node, displayedTranslation(node, pair))) {
        changedCount += 1;
      }
    }

    return changedCount;
  }

  async function getState() {
    await profileLoadPromise;

    const pendingItems = collectItems({
      untranslatedOnly: true
    });

    let cachedCount = 0;
    let hasPartialSelection = false;
    let shownAsTranslationCount = 0;
    let shownAsOriginalCount = 0;

    for (const [id, pair] of translationById.entries()) {
      const node = idToNode.get(id);

      if (!node?.isConnected || !pair) {
        continue;
      }

      cachedCount += 1;
      if (pair.partial) hasPartialSelection = true;

      const current = normalizeText(node.nodeValue);

      if (current === normalizeText(displayedTranslation(node, pair))) {
        shownAsTranslationCount += 1;
      } else if (current === normalizeText(pair.original)) {
        shownAsOriginalCount += 1;
      }
    }

    let displayMode = "mixed";

    if (
      cachedCount === 0 ||
      shownAsOriginalCount === cachedCount
    ) {
      displayMode = "original";
    } else if (
      shownAsTranslationCount === cachedCount
    ) {
      displayMode = "translated";
    }

    return {
      cachedCount,
      hasPartialSelection,
      translatedCount: cachedCount,
      hasTranslationCache:
        cachedCount > 0 || persistentPairCount > 0,
      persistentPairCount,
      persistentCacheKey: persistentPairCount > 0 ? cacheStorageKey() : null,
      isTranslated:
        cachedCount > 0 &&
        displayMode === "translated",
      displayMode,
      pendingNodeCount: pendingItems.length,
      pendingCharacterCount: pendingItems.reduce(
        (sum, item) => sum + item.text.length,
        0
      )
    };
  }

  function scheduleContentChangedNotification() {
    if (notifyTimer !== null) {
      clearTimeout(notifyTimer);
    }

    notifyTimer = setTimeout(async () => {
      notifyTimer = null;

      const state = await getState();

      browser.runtime.sendMessage({
        type: "PAGE_CONTENT_CHANGED",
        pageUrl: currentPageUrl,
        cacheProfile: currentCacheProfile,
        ...state
      }).catch(() => {});
    }, 500);
  }

  function handleExternalMutation(record) {
    if (record.type === "characterData") {
      const node = record.target;

      if (consumeExtensionMutation(node)) {
        return false;
      }

      const id = nodeToId.get(node);

      if (id && translationById.has(id)) {
        // A site can change the exact source without changing its normalized
        // cache key. Never reuse an edit or overwrite those new characters.
        const pair = translationById.get(id);
        const leading = pair.original.match(/^\s*/)?.[0] ?? "";
        const trailing = pair.original.match(/\s*$/)?.[0] ?? "";
        const renderedTranslation = leading + displayedTranslation(node, pair).trim() + trailing;

        const matchesKnownPair =
          node.nodeValue === pair.original ||
          node.nodeValue === renderedTranslation ||
          node.nodeValue === pair.selectionPreview;

        if (!matchesKnownPair) {
          translationById.delete(id);
          manualEdits.delete(node);
        }
      }

      return true;
    }

    if (record.type === "childList") {
      return (
        record.addedNodes.length > 0 ||
        record.removedNodes.length > 0
      );
    }

    return false;
  }

  const observer = new MutationObserver((records) => {
    let externalChange = false;

    for (const record of records) {
      if (handleExternalMutation(record)) {
        externalChange = true;
      }
    }

    if (externalChange) {
      scheduleContentChangedNotification();
    }
  });

  if (document.documentElement) {
    observer.observe(document.documentElement, {
      subtree: true,
      childList: true,
      characterData: true
    });
  }

  browser.runtime.onMessage.addListener((message) => {
    const run = async () => {
      const kind = message?.type === "APPLY_SELECTION_TRANSLATIONS" ? "selection" :
        message?.type === "APPLY_TRANSLATIONS" ? (message.replaceExisting ? "replace" : "page") : null;
      const tied = !!kind || message?.type === "CHECK_TRANSLATION_RUN" ||
        (message?.type === "SHOW_TRANSLATED_TEXT" && Object.hasOwn(message, "runToken"));
      const captured = pendingRun;
      if (tied) {
        // Reject before any profile access; old replies must not even switch the active cache.
        requireRun(captured);
        if (message.runToken !== captured.token || (kind && kind !== captured.kind) ||
            (message.cacheProfile && message.cacheProfile !== captured.profile))
          throw new Error(browser.i18n.getMessage("errorPageDisconnected"));
      }
      // Never hydrate, restore or switch profiles as a side effect of inspecting.
      if (message?.type === "GET_SELECTED_ORIGINAL") {
        const passage = selectedPassage(message);
        return { ok: true, original: passage?.original ?? null,
          translation: passage?.translation ?? null };
      }
      if (message?.type !== "PING_CONTENT_SCRIPT") {
        const disconnected = () => ({
          ok: false,
          error: browser.i18n.getMessage("errorPageDisconnected")
        });
        if (message?.expectedUrl && message.expectedUrl !== canonicalPageUrl()) {
          return disconnected();
        }
        if (message?.type === "VALIDATE_MANUAL_TERM") {
          return await validateTerm(message) ? { ok: true } :
            { ok: false, error: browser.i18n.getMessage("manualEditStale") };
        }
        await ensureCacheProfile(
          message?.cacheProfile,
          message?.cacheProfileMeta ?? null
        );
        if (currentPageUrl !== canonicalPageUrl() ||
            (message?.cacheProfile && message.cacheProfile !== currentCacheProfile)) {
          return disconnected();
        }
      }

      if (tied) requireRun(captured);
      if (message?.type === "CHECK_TRANSLATION_RUN") return { ok: true };
      if (message?.type === "PING_CONTENT_SCRIPT") {
        return {
          ok: true,
          url: location.href
        };
      }

      if (message?.type === "GET_TRANSLATION_STATE") {
        return {
          ok: true,
          ...(await getState())
        };
      }

      if (message?.type === "GET_TRANSLATION_ITEMS" ||
          message?.type === "GET_RETRANSLATION_ITEMS") {
        const items = collectItems({
          untranslatedOnly: message.type === "GET_TRANSLATION_ITEMS" &&
            message.untranslatedOnly === true
        });
        const runToken = beginRun(message.type === "GET_RETRANSLATION_ITEMS" ? "replace" : "page", items);

        return {
          ok: true, runToken,
          items,
          nodeCount: items.length,
          characterCount: items.reduce(
            (sum, item) => sum + item.text.length,
            0
          ),
          ...(await getState())
        };
      }

      if (message?.type === "APPLY_TRANSLATIONS") {
        return {
          ok: true,
          changedCount: await applyTranslations(
            message.translations ?? [], message.replaceExisting === true, captured
          ),
          ...(await getState())
        };
      }

      if (message?.type === "GET_MANUAL_EDIT") {
        return { ok: true, draft: openManualDraft() };
      }

      if (message?.type === "APPLY_MANUAL_EDIT") {
        const result = await applyManualDraft(message.token, message.text, message.undo === true);
        if (!result) {
          return { ok: false, error: browser.i18n.getMessage("manualEditStale") };
        }
        return { ok: true, ...result, ...(await getState()) };
      }

      if (message?.type === "GET_SELECTION_ITEMS") {
        const items = collectSelectionItems();
        const runToken = beginRun("selection", items);

        return {
          ok: true, runToken,
          items,
          nodeCount: items.length,
          characterCount: items.reduce(
            (sum, item) => sum + item.text.length,
            0
          ),
          ...(await getState())
        };
      }

      if (message?.type === "APPLY_SELECTION_TRANSLATIONS") {
        const changedCount = await applySelectionTranslations(message.translations ?? [], captured);
        if (captured === pendingRun) pendingRun = null;
        return {
          ok: true, changedCount,
          ...(await getState())
        };
      }

      if (message?.type === "SHOW_ORIGINAL_TEXT") {
        return {
          ok: true,
          changedCount: await showOriginalText(),
          ...(await getState())
        };
      }

      if (message?.type === "SHOW_TRANSLATED_TEXT") {
        return {
          ok: true,
          changedCount: await showTranslatedText(tied ? captured : null),
          ...(await getState())
        };
      }

      if (message?.type === "DELETE_PERSISTENT_CACHE") {
        await deletePersistentCache();

        return {
          ok: true,
          ...(await getState())
        };
      }

      if (message?.type === "REFRESH_PERSISTENT_CACHE_STATUS") {
        persistentPairCount = 0;
        if (!allowPersistentCache) return { ok: true, ...(await getState()) };
        const key = cacheStorageKey();
        const stored = await browser.storage.local.get(key);
        const entry = stored[key];

        if (
          entry &&
          Array.isArray(entry.pairs)
        ) {
          persistentPairCount = entry.pairs.length;
        }

        return {
          ok: true,
          ...(await getState())
        };
      }

      return undefined;
    };

    return run().catch((error) => {
      console.error(
        "Page AI Translator content:",
        error
      );

      return {
        ok: false,
        error: error?.message || String(error)
      };
    });
  });
})();
