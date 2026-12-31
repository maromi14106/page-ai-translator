const MAX_TOTAL_CHARS = 30000;
const MAX_BATCH_CHARS = 1800;
const MAX_BATCH_ITEMS = 25;
const MAX_SELECTION_CHARS = 5000;
const CACHE_INDEX_KEY = "pageAITranslator.cacheIndex.v1";
const CACHE_PREFIXES = [
  "pageAITranslator.cache.v1.",
  "pageAITranslator.cache.v2."
];

const TARGET_LANGUAGES = {
  "ja": { name: "Japanese", label: "日本語" },
  "en": { name: "English", label: "English" },
  "ko": { name: "Korean", label: "한국어" },
  "zh-CN": { name: "Simplified Chinese", label: "简体中文" },
  "zh-TW": { name: "Traditional Chinese", label: "繁體中文" },
  "fr": { name: "French", label: "Français" },
  "de": { name: "German", label: "Deutsch" },
  "es": { name: "Spanish", label: "Español" }
};

const UI_LOCALE = browser.i18n.getUILanguage();

function msg(key, substitutions) {
  return browser.i18n.getMessage(key, substitutions) || key;
}

function applyStaticI18n() {
  document.documentElement.lang = UI_LOCALE.replace("_", "-");
  document.title = msg("extensionName");

  for (const element of document.querySelectorAll("[data-i18n]")) {
    element.textContent = msg(element.dataset.i18n);
  }

  for (const element of document.querySelectorAll("[data-i18n-placeholder]")) {
    element.setAttribute(
      "placeholder",
      msg(element.dataset.i18nPlaceholder)
    );
  }
}

applyStaticI18n();

document.getElementById("extensionVersion").textContent =
  `v${browser.runtime.getManifest().version}`;

const engine = document.getElementById("engine");
const openaiSettings = document.getElementById("openaiSettings");
const ollamaSettings = document.getElementById("ollamaSettings");
const openaiModel = document.getElementById("openaiModel");
const openaiKey = document.getElementById("openaiKey");
const ollamaModel = document.getElementById("ollamaModel");
const refreshModelsButton = document.getElementById("refreshModelsButton");

const targetLanguage = document.getElementById("targetLanguage");
const translationStyle = document.getElementById("translationStyle");
const terminologyPolicy = document.getElementById("terminologyPolicy");
const customInstructions = document.getElementById("customInstructions");

const translateButton = document.getElementById("translateButton");
const retranslateButton = document.getElementById("retranslateButton");
const cancelButton = document.getElementById("cancelButton");
const showOriginalButton = document.getElementById("showOriginalButton");
const showTranslationButton = document.getElementById("showTranslationButton");
const translateSelectionButton = document.getElementById("translateSelectionButton");
const manualEditButton = document.getElementById("manualEditButton");
const manualEditPanel = document.getElementById("manualEditPanel");
const manualEditText = document.getElementById("manualEditText");
const manualEditSave = document.getElementById("manualEditSave");
const manualEditUndo = document.getElementById("manualEditUndo");
const manualEditCancel = document.getElementById("manualEditCancel");
let manualEditTarget = null;
const termPanel = document.getElementById("termPanel");
const termOriginal = document.getElementById("termOriginal");
const termCorrected = document.getElementById("termCorrected");
const termSource = document.getElementById("termSource");
const termTarget = document.getElementById("termTarget");
const termSave = document.getElementById("termSave");
const termFeedback = document.getElementById("termFeedback");
let termContext = null;

const pageState = document.getElementById("pageState");
const pageStats = document.getElementById("pageStats");
const cacheState = document.getElementById("cacheState");
const clearCacheButton = document.getElementById("clearCacheButton");
const peekOriginalButton = document.getElementById("peekOriginalButton");
const peekOriginalPanel = document.getElementById("peekOriginalPanel");
const peekOriginalText = document.getElementById("peekOriginalText");
const peekCompare = document.getElementById("peekCompare");
const peekTranslationPanel = document.getElementById("peekTranslationPanel");
const peekTranslationText = document.getElementById("peekTranslationText");
let peekRevision = 0;

function closePeek() {
  ++peekRevision;
  peekOriginalPanel.hidden = true;
  peekOriginalText.value = "";
  peekCompare.checked = false;
  peekTranslationPanel.hidden = true;
  peekTranslationText.value = "";
  peekOriginalButton.setAttribute("aria-expanded", "false");
}

peekCompare.addEventListener("change", () => {
  peekTranslationPanel.hidden = peekOriginalPanel.hidden || !peekCompare.checked;
});

document.getElementById("peekOriginalClose").addEventListener("click", () => {
  closePeek();
  peekOriginalButton.focus();
});

peekOriginalButton.addEventListener("click", async () => {
  closePeek();
  const rev = peekRevision;
  try {
    const page = await checkedPage();
    const tab = await getActiveTab();
    if (rev !== peekRevision || activePage !== page || tab.id !== page.tabId ||
        SiteRules.scope(tab, page.language)?.url !== page.url || isTranslating) return;
    const result = await browser.tabs.sendMessage(tab.id, {
      type: "GET_SELECTED_ORIGINAL", documentUrl: tab.url, cacheProfile: page.cacheProfile
    }, { frameId: 0 });
    const latest = await getActiveTab();
    if (rev !== peekRevision || activePage !== page || latest.id !== tab.id ||
        latest.url !== tab.url || isTranslating) return;
    if (!result?.ok || typeof result.original !== "string" || !result.original.trim() ||
        typeof result.translation !== "string" || !result.translation.trim()) {
      return showMessage(msg("peekSelect"));
    }
    peekOriginalText.value = result.original;
    peekTranslationText.value = result.translation;
    peekOriginalPanel.hidden = false;
    peekOriginalButton.setAttribute("aria-expanded", "true");
    peekOriginalText.focus();
  } catch (error) {
    if (rev === peekRevision) showMessage(friendlyError(error));
  }
});
const selectionStats = document.getElementById("selectionStats");
const result = document.getElementById("result");
const progressWrap = document.getElementById("progressWrap");
const progress = document.getElementById("progress");
const progressText = document.getElementById("progressText");
const progressCount = document.getElementById("progressCount");
const refreshCacheListButton = document.getElementById("refreshCacheListButton");
const clearAllCachesButton = document.getElementById("clearAllCachesButton");
const cacheSummary = document.getElementById("cacheSummary");
const cacheList = document.getElementById("cacheList");
const cacheRows = new Map();
const cachePanel = document.getElementById("cachePanel");
let cacheAllowed = false;

let isTranslating = false;
let cancelRequested = false;
let currentController = null;
let lastOllamaModels = [];
let activePage = null;
let pageRevision = 0;
let pageUnavailable = false;
let settingsReady = false;
const ruleEditor = createRulesEditor(updatePageState, async page => {
  if (await checkedPage() !== page || !cacheAllowed || !page.canSaveSite) {
    throw new Error(msg("errorPageDisconnected"));
  }
});

function showMessage(message) {
  result.innerHTML = "";
  const p = document.createElement("p");
  p.textContent = message;
  result.appendChild(p);
}

function currentTargetLanguage() {
  return TARGET_LANGUAGES[targetLanguage.value] ?? TARGET_LANGUAGES.ja;
}

function getCacheProfileObject() {
  return {
    targetLanguage: targetLanguage.value,
    translationStyle: translationStyle.value,
    terminologyPolicy: terminologyPolicy.value,
    customInstructions: customInstructions.value.trim()
  };
}

function getCacheProfileMeta(page) {
  const profile = page.effective;
  return {
    targetLanguage: profile.targetLanguage,
    targetLanguageLabel: TARGET_LANGUAGES[profile.targetLanguage].label,
    translationStyle: profile.translationStyle,
    terminologyPolicy: profile.terminologyPolicy,
    hasCustomInstructions: !!(profile.customInstructions || page.site.instructions),
    termCount: page.dictionary.size,
    siteRules: Object.keys(page.site).length > 0
  };
}

function profileLabel(meta) {
  if (!meta) {
    return msg("profileDefault", TARGET_LANGUAGES.ja.label);
  }

  const language =
    TARGET_LANGUAGES[meta.targetLanguage]?.label ??
    meta.targetLanguageLabel ??
    meta.targetLanguage ??
    msg("unknown");

  const styleLabels = {
    natural: msg("styleShortNatural"),
    faithful: msg("styleShortFaithful"),
    concise: msg("styleShortConcise")
  };

  const style =
    styleLabels[meta.translationStyle] ??
    meta.translationStyle ??
    msg("styleShortStandard");

  const labels = [msg("profileLabel", [language, style])];
  if (meta.termCount) labels.push(msg("glossaryCount", String(meta.termCount)));
  if (meta.siteRules) labels.push(msg("cacheSiteRules"));
  if (meta.hasCustomInstructions) labels.push(msg("cacheExtraRules"));
  return labels.join(" · ");
}

function markCacheRows() {
  for (const [row, item] of cacheRows) {
    const samePage = item.url === activePage?.url;
    const current = samePage && item.key === activePage.persistentCacheKey &&
      (!item.profile || item.profile === activePage.cacheProfile);
    const scope = row.querySelector(".cache-scope");
    scope.hidden = !samePage;
    scope.textContent = samePage
      ? msg(current ? "cacheForSettings" : "cacheOtherSettings")
      : "";
    row.classList.toggle("current-cache", current);
  }
}

function updatePageDisplay(state) {
  const cachedCount = state?.cachedCount ?? state?.translatedCount ?? 0;
  const pendingNodeCount = state?.pendingNodeCount ?? 0;
  const pendingCharacterCount =
    state?.pendingCharacterCount ?? 0;
  const displayMode = state?.displayMode ?? "original";

  translateButton.hidden = cachedCount > 0 && pendingNodeCount === 0;
  retranslateButton.hidden = cachedCount === 0;
  retranslateButton.classList.toggle("secondary", pendingNodeCount > 0);
  retranslateButton.disabled = isTranslating || !activePage || cachedCount === 0;

  if (cachedCount > 0 && pendingNodeCount > 0) {
    pageState.textContent =
      msg("pagePartiallyTranslated", String(cachedCount));
    translateButton.textContent = msg(
      state.hasPartialSelection ? "buttonTranslatePendingTo" : "buttonTranslateNewText",
      currentTargetLanguage().label
    );
  } else if (cachedCount > 0) {
    pageState.textContent =
      displayMode === "translated"
        ? msg("pageShowingTranslation", String(cachedCount))
        : displayMode === "original"
          ? msg("pageShowingOriginal", String(cachedCount))
          : msg("pageMixed", String(cachedCount));
  } else {
    pageState.textContent = msg("pageOriginal");
    translateButton.textContent =
      msg("buttonTranslatePageTo", currentTargetLanguage().label);
  }

  pageStats.textContent =
    msg("statsNodesChars", [String(pendingNodeCount), pendingCharacterCount.toLocaleString(UI_LOCALE)]);

  const persistentPairCount =
    cacheAllowed ? state?.persistentPairCount ?? 0 : 0;

  if (activePage) {
    activePage.persistentCacheKey = cacheAllowed ? state?.persistentCacheKey ?? null : null;
  }
  markCacheRows();

  cacheState.textContent =
    persistentPairCount > 0
      ? msg("countEntries", String(persistentPairCount))
      : msg("none");

  clearCacheButton.disabled =
    isTranslating || persistentPairCount === 0;

  showOriginalButton.classList.toggle(
    "active-view",
    cachedCount > 0 && displayMode === "original"
  );

  showTranslationButton.classList.toggle(
    "active-view",
    cachedCount > 0 && displayMode === "translated"
  );

  showOriginalButton.disabled =
    isTranslating || cachedCount === 0;

  showTranslationButton.disabled =
    isTranslating || cachedCount === 0;
}

function updateEngineUI() {
  const usingOpenAI = engine.value === "openai";
  openaiSettings.classList.toggle("hidden", !usingOpenAI);
  ollamaSettings.classList.toggle("hidden", usingOpenAI);
}

// A tab can visit A -> B -> A while retaining the exact same document and DOM.
// Latch the browser's URL/loading event for this operation; comparing only the
// final URL or node text cannot distinguish that round-trip.
let translationTab = null;
let translationLeftPage = false;

function setTranslating(value) {
  translationTab = value ? activePage?.tabId ?? null : null;
  translationLeftPage = false;
  isTranslating = value;
  ruleEditor.lock(value);

  engine.disabled = value;
  openaiModel.disabled = value;
  openaiKey.disabled = value;
  ollamaModel.disabled = value;
  refreshModelsButton.disabled = value;
  targetLanguage.disabled = value;
  translationStyle.disabled = value;
  terminologyPolicy.disabled = value;
  customInstructions.disabled = value;
  translateSelectionButton.disabled = value || !activePage;
  manualEditButton.disabled = value || !activePage;
  peekOriginalButton.disabled = value || !activePage;
  if (value) closePeek();
  if (value) closeManualEditor();
  translateButton.disabled = value || !activePage;
  retranslateButton.disabled = value || !activePage || retranslateButton.hidden;
  showOriginalButton.disabled = value;
  showTranslationButton.disabled = value;
  clearCacheButton.disabled = value || !cacheAllowed;
  refreshCacheListButton.disabled = value || !cacheAllowed;
  clearAllCachesButton.disabled = value || !cacheAllowed;

  cancelButton.classList.toggle("hidden", !value);

  // キャンセルを一度押すと disabled=true になるため、
  // 次回の翻訳開始時には必ず操作可能な状態へ戻す。
  if (value) {
    cancelButton.disabled = false;
  } else {
    clearProgress();
  }
}

function setProgress(label, current, total) {
  progressWrap.classList.remove("hidden");
  progressText.textContent = label;
  progressCount.textContent = `${current} / ${total}`;
  progress.max = Math.max(total, 1);
  progress.value = current;
}

function clearProgress() {
  progressWrap.classList.add("hidden");
  progress.value = 0;
}

async function loadSettings() {
  const stored = await browser.storage.local.get([
    "engine",
    "openaiModel",
    "ollamaModel",
    "targetLanguage",
    "translationStyle",
    "terminologyPolicy",
    "customInstructions"
  ]);

  if (stored.engine) engine.value = stored.engine;
  if (stored.openaiModel) openaiModel.value = stored.openaiModel;
  if (stored.targetLanguage && TARGET_LANGUAGES[stored.targetLanguage]) {
    targetLanguage.value = stored.targetLanguage;
  }
  if (stored.translationStyle) translationStyle.value = stored.translationStyle;
  if (stored.terminologyPolicy) terminologyPolicy.value = stored.terminologyPolicy;
  if (typeof stored.customInstructions === "string") {
    customInstructions.value = stored.customInstructions;
  }

  updateEngineUI();

  if (engine.value === "ollama") {
    await refreshOllamaModels(stored.ollamaModel || "");
  }
}

async function saveSettings() {
  await browser.storage.local.set({
    engine: engine.value,
    openaiModel: openaiModel.value.trim(),
    ollamaModel: ollamaModel.value,
    targetLanguage: targetLanguage.value,
    translationStyle: translationStyle.value,
    terminologyPolicy: terminologyPolicy.value,
    customInstructions: customInstructions.value.trim()
  });
}

engine.addEventListener("change", async () => {
  updateEngineUI();
  await saveSettings();

  if (engine.value === "ollama" && lastOllamaModels.length === 0) {
    await refreshOllamaModels();
  }
});

openaiModel.addEventListener("change", saveSettings);
ollamaModel.addEventListener("change", saveSettings);
for (const input of [targetLanguage, translationStyle, terminologyPolicy, customInstructions]) {
  input.addEventListener("change", async () => {
    await Promise.all([saveSettings(), updatePageState(), refreshCacheList()]);
  });
}

// A sidebar belongs to one window. Never expose global cache data unless
// both the extension page and its active tab are known to be non-private.
function isRegularTab(tab) {
  return browser.extension?.inIncognitoContext === false && tab?.incognito === false;
}

function setCacheAccess(tab) {
  cacheAllowed = isRegularTab(tab);
  cachePanel.hidden = !cacheAllowed;
  document.getElementById("temporaryCacheHint").hidden = cacheAllowed;
  if (!cacheAllowed) {
    cacheRows.clear();
    cacheList.textContent = "";
    cacheSummary.textContent = "";
    cacheState.textContent = "";
    clearCacheButton.disabled = true;
    refreshCacheListButton.disabled = true;
    clearAllCachesButton.disabled = true;
    if (activePage) activePage.persistentCacheKey = null;
  }
}

async function getActiveTab() {
  let active;
  try {
    const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id) throw new Error(msg("errorNoActiveTab"));
    active = tab;
    return active;
  } finally {
    setCacheAccess(active);
  }
}

async function checkCacheAccess() {
  try {
    await getActiveTab();
    return cacheAllowed;
  } catch {
    return false;
  }
}

function isMissingReceiverError(error) {
  const text = error?.message || String(error);

  return (
    text.includes("Receiving end does not exist") ||
    text.includes("Could not establish connection")
  );
}

async function injectContentScript(tabId) {
  await browser.scripting.executeScript({
    target: { tabId },
    files: ["content.js"]
  });
}

async function ensureContentScript(tabId) {
  try {
    const ping = await browser.tabs.sendMessage(tabId, {
      type: "PING_CONTENT_SCRIPT"
    });

    if (ping?.ok) return;
  } catch (error) {
    if (!isMissingReceiverError(error)) {
      throw error;
    }
  }

  await injectContentScript(tabId);

  const ping = await browser.tabs.sendMessage(tabId, {
    type: "PING_CONTENT_SCRIPT"
  });

  if (!ping?.ok) {
    throw new Error(msg("errorContentScriptStart"));
  }
}

async function checkedPage() {
  const page = activePage;
  const tab = await getActiveTab();
  const scope = SiteRules.scope(tab, targetLanguage.value);
  if (!page || page !== activePage || page.tabId !== tab.id ||
      page.url !== scope?.url || page.language !== targetLanguage.value) {
    throw new Error(msg("errorPageDisconnected"));
  }
  return page;
}

async function sendToTab(page, type, payload = {}) {
  const tabId = page.tabId;
  const rejectRetiredRun = () => {
    if (payload.runToken && translationLeftPage && translationTab === tabId)
      throw new Error(msg("errorPageDisconnected"));
  };
  rejectRetiredRun();
  await ensureContentScript(tabId);
  rejectRetiredRun();
  const request = {
    type,
    expectedUrl: page.url,
    cacheProfile: page.cacheProfile,
    cacheProfileMeta: getCacheProfileMeta(page),
    ...payload
  };

  try {
    const response = await browser.tabs.sendMessage(tabId, request);

    if (!response?.ok) {
      throw new Error(response?.error || msg("errorPageOperation"));
    }

    return response;
  } catch (error) {
    if (!isMissingReceiverError(error)) {
      throw error;
    }

    rejectRetiredRun();
    await injectContentScript(tabId);
    rejectRetiredRun();

    const response = await browser.tabs.sendMessage(tabId, request);

    if (!response?.ok) {
      throw new Error(response?.error || msg("errorPageOperation"));
    }

    return response;
  }
}

function makeBatches(items) {
  const batches = [];
  let current = [];
  let currentChars = 0;

  for (const item of items) {
    const itemChars = item.text.length;

    if (
      current.length > 0 &&
      (
        currentChars + itemChars > MAX_BATCH_CHARS ||
        current.length >= MAX_BATCH_ITEMS
      )
    ) {
      batches.push(current);
      current = [];
      currentChars = 0;
    }

    current.push(item);
    currentChars += itemChars;
  }

  if (current.length) {
    batches.push(current);
  }

  return batches;
}

function translationInstructions(page, tag) {
  const profile = page.effective;
  const target = TARGET_LANGUAGES[profile.targetLanguage].name;

  const styleRules = {
    natural:
      `Write natural, fluent ${target} that reads as if originally written in ${target}, while preserving the original meaning.`,
    faithful:
      `Stay close to the source wording and structure. Prefer fidelity over paraphrasing, while keeping the ${target} grammatical and readable.`,
    concise:
      `Use concise ${target}. Remove unnecessary verbosity but do not omit factual meaning.`
  };

  const terminologyRules = {
    balanced:
      `Use terminology natural to the domain and to ${target}. Keep established loanwords, product names, abbreviations, or source-language terms when that is more natural.`,
    preserve:
      "Preserve common technical terms, product names, skill names, abbreviations, and established source-language terminology when practical.",
    japanese:
      `Translate terminology into understandable ${target} where a natural equivalent exists, while preserving product names and proper nouns.`
  };

  const rules = [
    "You are a web-page translation engine.",
    `Translate every supplied text item into ${target}.`,
    styleRules[profile.translationStyle] ?? styleRules.natural,
    terminologyRules[profile.terminologyPolicy] ?? terminologyRules.balanced,
    "Preserve names, numbers, URLs, symbols, formatting intent, and product names.",
    "Do not add explanations, translator notes, headings, or commentary.",
    "Return exactly one translation for every supplied id."
  ];

  const extra = profile.customInstructions;

  if (extra) {
    rules.push(
      `Additional user translation rules: ${extra}`
    );
  }

  if (page.site.instructions) {
    rules.push("Specific instructions for this site: " + page.site.instructions);
  }
  if (tag) {
    rules.push(
      "Treat tokens of the form [[" + tag + "1]], [[" + tag + "2]], etc. as proper names. " +
      "Keep every such token exactly once in its own item. Copy all brackets, letters " +
      "and digits unchanged. These tokens are replaced locally after translation."
    );
    if (profile.targetLanguage === "ja") {
      const noun = "[[" + tag + "1]]";
      rules.push(
        "Use the appropriate Japanese noun modifier before a term. " +
        `For example, 'this ${noun}' becomes 'この${noun}'. Avoid duplicate particles.`
      );
    }
  }
  return rules.join(" ");
}

function translationSchema() {
  return {
    type: "object",
    properties: {
      translations: {
        type: "array",
        items: {
          type: "object",
          properties: {
            id: { type: "string" },
            translation: { type: "string" }
          },
          required: ["id", "translation"],
          additionalProperties: false
        }
      }
    },
    required: ["translations"],
    additionalProperties: false
  };
}

function validateTranslations(items, translations) {
  if (!Array.isArray(translations)) {
    throw new Error(msg("errorTranslationsArrayMissing"));
  }

  const expectedIds = new Set(items.map((item) => String(item.id)));
  const resultById = new Map();

  for (const entry of translations) {
    const id = String(entry?.id ?? "");
    const translation = entry?.translation;

    if (expectedIds.has(id) && typeof translation === "string") {
      resultById.set(id, translation);
    }
  }

  const missing = [...expectedIds].filter(
    (id) => !resultById.has(id)
  );

  if (missing.length) {
    throw new Error(msg("errorTranslationsMissing", String(missing.length)));
  }

  return items.map((item) => ({
    id: String(item.id),
    translation: resultById.get(String(item.id))
  }));
}

function extractOpenAIOutputText(data) {
  const pieces = [];

  for (const output of data?.output ?? []) {
    for (const content of output?.content ?? []) {
      if (
        content?.type === "output_text" &&
        typeof content.text === "string"
      ) {
        pieces.push(content.text);
      }
    }
  }

  return pieces.join("");
}

function newAbortController() {
  currentController = new AbortController();
  return currentController;
}

async function ensureOpenAIWebsiteContentConsent() {
  if (engine.value !== "openai") {
    return;
  }

  // permissions.request() はユーザー操作ハンドラーの有効な間に
  // 呼ぶ必要がある。事前に getAll()/contains() を await しない。
  const granted = await browser.permissions.request({
    data_collection: ["websiteContent"]
  });

  if (!granted) {
    throw new Error(
      msg("errorOpenAIConsent")
    );
  }
}

async function translateWithOpenAI(items, page, tag) {
  const apiKey = openaiKey.value.trim();
  const model = openaiModel.value.trim();

  if (!apiKey) {
    throw new Error(msg("errorOpenAIKeyRequired"));
  }

  if (!model) {
    throw new Error(msg("errorOpenAIModelRequired"));
  }

  const controller = newAbortController();

  const response = await fetch(
    "https://api.openai.com/v1/responses",
    {
      method: "POST",
      signal: controller.signal,
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        model,
        instructions: translationInstructions(page, tag),
        input: JSON.stringify({
          target_language: currentTargetLanguage().name,
          items
        }),
        text: {
          format: {
            type: "json_schema",
            name: "web_page_translations",
            strict: true,
            schema: translationSchema()
          }
        }
      })
    }
  );

  const data = await response.json().catch(() => null);

  if (!response.ok) {
    throw new Error(
      `OpenAI API: ${
        data?.error?.message ||
        `${response.status} ${response.statusText}`
      }`
    );
  }

  const outputText = extractOpenAIOutputText(data);

  if (!outputText) {
    throw new Error(msg("errorOpenAIResultMissing"));
  }

  let parsed;
  try {
    parsed = JSON.parse(outputText);
  } catch {
    throw new Error(msg("errorOpenAIJson"));
  }

  return validateTranslations(items, parsed.translations);
}

async function fetchOllamaModels() {
  const controller = newAbortController();

  const response = await fetch(
    "http://127.0.0.1:11434/api/tags",
    {
      method: "GET",
      signal: controller.signal,
      headers: {
        Accept: "application/json"
      }
    }
  );

  const text = await response.text();

  if (!response.ok) {
    throw new Error(
      msg("ollamaConnectionTestHttp", [String(response.status), response.statusText])
    );
  }

  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(msg("errorOllamaConnectionJson"));
  }

  return Array.isArray(data?.models)
    ? data.models.map((item) => item?.name).filter(Boolean)
    : [];
}

async function refreshOllamaModels(preferred = "") {
  try {
    refreshModelsButton.disabled = true;
    const models = await fetchOllamaModels();
    currentController = null;
    lastOllamaModels = models;

    const stored = preferred || ollamaModel.value;

    ollamaModel.innerHTML = "";

    if (!models.length) {
      const option = document.createElement("option");
      option.value = "";
      option.textContent = msg("ollamaModelNotFound");
      ollamaModel.appendChild(option);
      showMessage(msg("ollamaConnectedNoModels"));
      return;
    }

    for (const model of models) {
      const option = document.createElement("option");
      option.value = model;
      option.textContent = model;
      ollamaModel.appendChild(option);
    }

    if (stored && models.includes(stored)) {
      ollamaModel.value = stored;
    } else {
      ollamaModel.value = models[0];
    }

    await saveSettings();
    showMessage(
      msg("ollamaConnectedModels", String(models.length))
    );
  } catch (error) {
    if (error?.name !== "AbortError") {
      showMessage(
        msg("ollamaModelFetchError", error?.message || String(error))
      );
    }
  } finally {
    currentController = null;
    refreshModelsButton.disabled = isTranslating;
  }
}

async function translateWithOllama(items, page, tag) {
  const model = ollamaModel.value;

  if (!model) {
    throw new Error(msg("errorOllamaModelRequired"));
  }

  const controller = newAbortController();

  const response = await fetch(
    "http://127.0.0.1:11434/api/chat",
    {
      method: "POST",
      signal: controller.signal,
      headers: {
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        model,
        stream: false,
        format: translationSchema(),
        options: {
          temperature: 0
        },
        messages: [
          {
            role: "system",
            content: translationInstructions(page, tag)
          },
          {
            role: "user",
            content: JSON.stringify({
              target_language: currentTargetLanguage().name,
              items,
              // Keep style instructions close to the text for local models.
              ...(page.effective.customInstructions ? { user_instructions: page.effective.customInstructions } : {}),
              ...(page.site.instructions ? { site_instructions: page.site.instructions } : {})
            })
          }
        ]
      })
    }
  );

  const data = await response.json().catch(() => null);

  if (!response.ok) {
    throw new Error(
      `Ollama: ${
        data?.error ||
        `${response.status} ${response.statusText}`
      }`
    );
  }

  const content = data?.message?.content;

  if (typeof content !== "string" || !content.trim()) {
    throw new Error(msg("errorOllamaResultMissing"));
  }

  let parsed;
  try {
    parsed = JSON.parse(content);
  } catch {
    throw new Error(msg("errorOllamaJson"));
  }

  return validateTranslations(items, parsed.translations);
}

async function translateBatch(items, page) {
  try {
    return await SiteRules.translate(page, items, (pending, tag) =>
      engine.value === "ollama"
        ? translateWithOllama(pending, page, tag)
        : translateWithOpenAI(pending, page, tag)
    );
  } finally {
    currentController = null;
  }
}

function friendlyError(error) {
  const raw = error?.message || String(error);

  if (raw.includes("Missing host permission")) {
    return msg("errorHostPermission");
  }

  if (
    raw.includes("Cannot access") ||
    raw.includes("restricted")
  ) {
    return msg("errorProtectedPage");
  }

  if (
    engine.value === "ollama" &&
    (raw.includes("Ollama: 403") || raw.includes("HTTP 403"))
  ) {
    return msg("errorOllamaForbidden");
  }

  if (
    raw.includes("NetworkError") ||
    raw.includes("Failed to fetch")
  ) {
    return engine.value === "ollama"
      ? msg("errorOllamaNetwork")
      : msg("errorGeneric", raw);
  }

  if (isMissingReceiverError(error)) {
    return msg("errorPageDisconnected");
  }

  return msg("errorGeneric", raw);
}

async function updatePageState() {
  if (isTranslating || !settingsReady) return;
  const revision = ++pageRevision;
  const defaults = getCacheProfileObject();
  const previous = activePage;
  activePage = null;
  ruleEditor.lock(true);
  translateButton.disabled = true;
  retranslateButton.disabled = true;
  translateSelectionButton.disabled = true;
  manualEditButton.disabled = true;
  peekOriginalButton.disabled = true;
  closePeek();
  closeManualEditor();
  showOriginalButton.disabled = true;
  showTranslationButton.disabled = true;
  clearCacheButton.disabled = true;
  try {
    const tab = await getActiveTab();
    if (revision !== pageRevision) return;
    const scope = SiteRules.scope(tab, defaults.targetLanguage);
    if (!scope) throw new Error(msg(tab.url ? "errorProtectedPage" : "errorHostPermission"));
    scope.canSaveSite = isRegularTab(tab);
    scope.allowTermSave = scope.canSaveSite;
    const page = await SiteRules.read(scope, defaults);
    if (revision !== pageRevision) return;
    const response = await sendToTab(page, "GET_TRANSLATION_STATE");
    if (revision !== pageRevision) return;

    if (!previous || previous.tabId !== page.tabId || previous.url !== page.url ||
        previous.cacheProfile !== page.cacheProfile) {
      document.getElementById("selectionStatus").classList.add("hidden");
      if (previous || pageUnavailable) {
        clearProgress();
        showMessage(msg("statusReady"));
      }
    }
    ruleEditor.show(page);
    pageUnavailable = false;
    activePage = page;
    translateButton.disabled = false;
    translateSelectionButton.disabled = false;
    manualEditButton.disabled = false;
    peekOriginalButton.disabled = false;
    updatePageDisplay(response);
  } catch (error) {
    if (revision !== pageRevision) return;
    activePage = null;
    pageUnavailable = true;
    ruleEditor.show(null);
    translateButton.hidden = false;
    translateButton.textContent = msg("buttonTranslatePageTo", currentTargetLanguage().label);
    retranslateButton.hidden = true;
    markCacheRows();
    pageState.textContent = msg("pageUnsupported");
    pageStats.textContent = "—";
    cacheState.textContent = "—";
    document.getElementById("selectionStatus").classList.add("hidden");
    clearProgress();
    showMessage(friendlyError(error));
  } finally {
    if (revision === pageRevision) ruleEditor.lock(false);
  }
}

function formatCacheDate(timestamp) {
  const value = Number(timestamp);

  if (!Number.isFinite(value) || value <= 0) {
    return msg("dateUnknown");
  }

  return new Date(value).toLocaleString(UI_LOCALE);
}

async function readCacheIndex() {
  if (!cacheAllowed) return [];
  const stored = await browser.storage.local.get(CACHE_INDEX_KEY);
  const index = Array.isArray(stored[CACHE_INDEX_KEY])
    ? stored[CACHE_INDEX_KEY]
    : [];

  return index
    .filter((item) => item?.key && item?.url)
    .sort(
      (a, b) =>
        Number(b?.updatedAt ?? 0) -
        Number(a?.updatedAt ?? 0)
    );
}

async function refreshCurrentPersistentStatus() {
  try {
    const page = await checkedPage();
    const response = await sendToTab(
      page,
      "REFRESH_PERSISTENT_CACHE_STATUS"
    );
    if (page === activePage) updatePageDisplay(response);
  } catch {
    // 対象外ページなどでは無視。
  }
}

async function refreshCacheList() {
  try {
    refreshCacheListButton.disabled = true;

    if (!await checkCacheAccess()) return;
    const index = await readCacheIndex();
    if (!cacheAllowed) return;

    cacheRows.clear();
    cacheList.innerHTML = "";
    cacheSummary.textContent =
      index.length > 0
        ? msg("cacheSummarySaved", String(index.length))
        : msg("cacheSummaryEmpty");

    clearAllCachesButton.disabled =
      isTranslating || index.length === 0;

    for (const item of index) {
      const wrapper = document.createElement("div");
      wrapper.className = "cache-item";
      cacheRows.set(wrapper, item);

      const scope = document.createElement("div");
      scope.className = "cache-scope";
      wrapper.appendChild(scope);

      const url = document.createElement("div");
      url.className = "cache-item-url";
      url.textContent = item.url;
      wrapper.appendChild(url);

      const meta = document.createElement("div");
      meta.className = "cache-item-meta";
      meta.textContent = msg("cacheItemMeta", [
        profileLabel(item.profileMeta),
        Number(item.pairCount ?? 0).toLocaleString(UI_LOCALE),
        formatCacheDate(item.updatedAt)
      ]);
      wrapper.appendChild(meta);

      const actions = document.createElement("div");
      actions.className = "cache-item-actions";

      const removeButton = document.createElement("button");
      removeButton.type = "button";
      removeButton.className = "ghost";
      removeButton.textContent = msg("buttonDeleteThisCache");

      removeButton.addEventListener("click", async () => {
        if (!await checkCacheAccess()) return;
        removeButton.disabled = true;

        try {
          await browser.storage.local.remove([item.key, item.key + ".manual.v1"]);

          const latest = await readCacheIndex();
          if (!cacheAllowed) return;
          await browser.storage.local.set({
            [CACHE_INDEX_KEY]: latest.filter(
              (entry) => entry.key !== item.key
            )
          });

          await refreshCurrentPersistentStatus();
          await refreshCacheList();

          showMessage(
            msg("cacheDeletedSelected")
          );
        } catch (error) {
          showMessage(friendlyError(error));
        }
      });

      actions.appendChild(removeButton);
      wrapper.appendChild(actions);
      cacheList.appendChild(wrapper);
    }
    markCacheRows();
  } catch (error) {
    cacheSummary.textContent =
      msg("cacheListError", error?.message || String(error));
  } finally {
    refreshCacheListButton.disabled = isTranslating || !cacheAllowed;
  }
}

async function clearAllTranslationCaches() {
  if (!await checkCacheAccess()) return;
  const stored = await browser.storage.local.get(null);
  if (!cacheAllowed) return;
  const keys = Object.keys(stored).filter(
    (key) =>
      key === CACHE_INDEX_KEY ||
      CACHE_PREFIXES.some((prefix) => key.startsWith(prefix))
  );

  if (keys.length > 0) {
    await browser.storage.local.remove(keys);
  }

  await refreshCurrentPersistentStatus();
  await refreshCacheList();
}

refreshModelsButton.addEventListener("click", () => {
  refreshOllamaModels();
});

refreshCacheListButton.addEventListener("click", () => {
  refreshCacheList();
});

clearAllCachesButton.addEventListener("click", async () => {
  if (!await checkCacheAccess()) return;
  if (
    !confirm(
      msg("confirmClearAllCaches")
    )
  ) {
    return;
  }

  try {
    clearAllCachesButton.disabled = true;
    await clearAllTranslationCaches();
    showMessage(
      msg("cacheAllDeleted")
    );
  } catch (error) {
    showMessage(friendlyError(error));
  }
});

function requireEngineForUnmatched(page, items) {
  if (items.every(item => page.dictionary.has(item.text))) return;
  if (engine.value === "openai" && !openaiKey.value.trim()) {
    throw new Error(msg("errorOpenAIKeyRequired"));
  }
  if (engine.value === "ollama" && !ollamaModel.value) {
    throw new Error(msg("errorOllamaModelRequired"));
  }
}

async function showTranslatedAfterTranslation(page, runToken) {
  const response = await sendToTab(
    page,
    "SHOW_TRANSLATED_TEXT", { runToken }
  );

  updatePageDisplay(response);
  return response;
}

function showTranslationResult(key, changed, skipped) {
  const summary = msg(key, String(changed));
  showMessage(skipped
    ? summary + " " + msg("glossarySkipped", String(skipped))
    : summary);
}

function showTermPanel(page, candidate) {
  termContext = page?.allowTermSave && candidate ? { page, candidate } : null;
  termPanel.hidden = !termContext;
  termPanel.open = false;
  termFeedback.textContent = "";
  termSource.value = termTarget.value = "";
  termSave.disabled = true;
  termOriginal.value = termContext ? candidate.original : "";
  termCorrected.value = termContext ? candidate.corrected : "";
  document.getElementById("termScope").textContent = termContext
    ? page.origin + " → " + TARGET_LANGUAGES[page.language].label : "";
}

function updateTermFields() {
  termFeedback.textContent = "";
  termSave.disabled = !termSource.value.trim() || !termTarget.value.trim();
}

for (const [context, field] of [[termOriginal, termSource], [termCorrected, termTarget]]) {
  context.addEventListener("select", () => {
    const selected = context.value.slice(context.selectionStart, context.selectionEnd).trim();
    if (!selected || !termContext) return;
    // A single-line input silently drops newlines. Reject rather than joining terms.
    field.value = /[\r\n]/.test(selected) ? "" : selected;
    updateTermFields();
    if (!field.value) termFeedback.textContent = msg("termInvalid");
  });
  field.addEventListener("input", updateTermFields);
}

termSave.addEventListener("click", async () => {
  const context = termContext;
  if (!context || isTranslating) return;
  const { page, candidate } = context;
  try {
    await ruleEditor.registerTerm(page, candidate, termSource.value.trim(), termTarget.value.trim(),
      async () => {
        await sendToTab(page, "VALIDATE_MANUAL_TERM", { token: candidate.token });
        if (await checkedPage() !== page || !cacheAllowed || context !== termContext || isTranslating) {
          throw new Error(msg("manualEditStale"));
        }
      });
  } catch (error) {
    if (context === termContext) termFeedback.textContent = friendlyError(error);
  }
});

function closeManualEditor() {
  showTermPanel(null);
  manualEditPanel.hidden = true;
  manualEditTarget = null;
  manualEditText.value = "";
}

manualEditButton.addEventListener("click", async () => {
  closePeek();
  closeManualEditor();
  try {
    const page = await checkedPage();
    const { draft } = await sendToTab(page, "GET_MANUAL_EDIT");
    if (activePage !== page || isTranslating) return;
    if (!draft) return showMessage(msg("manualEditSelect"));
    manualEditTarget = { page, token: draft.token };
    manualEditText.value = draft.text;
    manualEditSave.disabled = !draft.text || draft.text.length > 5000;
    manualEditUndo.hidden = !draft.canUndo;
    manualEditPanel.hidden = false;
    showTermPanel(page, draft.term);
    manualEditText.focus();
    manualEditText.select();
  } catch (error) {
    showMessage(friendlyError(error));
  }
});

async function commitManualEditor(undo) {
  const target = manualEditTarget;
  const text = manualEditText.value.trim();
  if (!target || isTranslating || (!undo && !text)) return;
  closeManualEditor();
  try {
    const page = await checkedPage();
    if (page !== target.page) return;
    const state = await sendToTab(page, "APPLY_MANUAL_EDIT", { token: target.token, text, undo });
    if (activePage !== page || isTranslating) return;
    updatePageDisplay(state);
    showTermPanel(page, state.term);
    showMessage(msg(undo ? "manualEditReverted" :
      state.temporary ? "manualEditTemporary" : "manualEditApplied"));
  } catch (error) {
    showMessage(friendlyError(error));
  }
}

manualEditText.addEventListener("input", () => {
  showTermPanel(null);
  manualEditSave.disabled = !manualEditText.value.trim() || manualEditText.value.length > 5000;
});
manualEditSave.addEventListener("click", () => commitManualEditor(false));
manualEditUndo.addEventListener("click", () => commitManualEditor(true));
manualEditCancel.addEventListener("click", closeManualEditor);

translateSelectionButton.addEventListener("click", async () => {
  if (isTranslating || !activePage) return;

  cancelRequested = false;
  setTranslating(true);
  clearProgress();

  try {
    // Keep permissions.request inside the user gesture, before any other await.
    if (engine.value === "openai" && openaiKey.value.trim()) {
      await ensureOpenAIWebsiteContentConsent();
    }

    // RC2でページ側に最後の有効なSelectionを保持しているため、
    // 許可ダイアログ後でもここで安全に取得できる。
    const context = await checkedPage();

    const selected = await sendToTab(
      context,
      "GET_SELECTION_ITEMS"
    );

    document.getElementById("selectionStatus").classList.remove("hidden");
    selectionStats.textContent =
      selected.nodeCount > 0
        ? msg("selectionStats", [String(selected.nodeCount), selected.characterCount.toLocaleString(UI_LOCALE)])
        : msg("selectionNone");

    if (!selected.items.length) {
      showMessage(
        msg("selectionPrompt")
      );
      return;
    }

    if (selected.characterCount > MAX_SELECTION_CHARS) {
      throw new Error(
        msg("errorSelectionTooLong", [
        selected.characterCount.toLocaleString(UI_LOCALE),
        MAX_SELECTION_CHARS.toLocaleString(UI_LOCALE)
      ])
      );
    }

    requireEngineForUnmatched(context, selected.items);
    await saveSettings();

    const batches = makeBatches(selected.items);
    const allTranslations = [];

    for (let index = 0; index < batches.length; index += 1) {
      if (cancelRequested) break;

      await sendToTab(context, "CHECK_TRANSLATION_RUN", { runToken: selected.runToken });
      if (cancelRequested) break;
      setProgress(
        msg("progressSelectionAI"),
        index,
        batches.length
      );

      showMessage(
        msg("messageSelectionAIBatch", [String(index + 1), String(batches.length)])
      );

      let translations;

      try {
        translations = await translateBatch(batches[index], context);
      } catch (error) {
        if (
          cancelRequested ||
          error?.name === "AbortError"
        ) {
          break;
        }

        throw new Error(
          msg("errorSelectionBatch", [
          String(index + 1),
          String(batches.length),
          error?.message || String(error)
        ])
        );
      }

      allTranslations.push(...translations);

      setProgress(
        msg("progressSelection"),
        index + 1,
        batches.length
      );
    }

    if (cancelRequested) {
      showMessage(
        msg("selectionCancelled")
      );
      return;
    }

    const skipped = selected.items.length - allTranslations.length;
    if (!allTranslations.length) {
      showMessage(msg("glossarySkipped", String(skipped)));
      return;
    }
    const applied = await sendToTab(
      context,
      "APPLY_SELECTION_TRANSLATIONS",
      { translations: allTranslations, runToken: selected.runToken }
    );

    // The content script has already displayed only the selected spans.
    // Showing all cached translations here would also change unrelated nodes.
    updatePageDisplay(applied);
    showTranslationResult("selectionComplete", applied.changedCount, skipped);
  } catch (error) {
    showMessage(friendlyError(error));
  } finally {
    currentController = null;
    setTranslating(false);
    await Promise.all([updatePageState(), refreshCacheList()]);
  }
});

translateButton.addEventListener("click", () => translatePage(false));
retranslateButton.addEventListener("click", () => translatePage(true));

async function translatePage(retranslate) {
  if (isTranslating || !activePage) return;
  if (retranslate ? retranslateButton.hidden : translateButton.hidden) return;
  if (retranslate) {
    const cost = engine.value === "openai" ? "\n\n" + msg("retranslationCost") : "";
    if (!confirm(msg("confirmRetranslation") + cost)) return;
  }

  cancelRequested = false;
  setTranslating(true);
  clearProgress();

  try {
    if (engine.value === "openai" && openaiKey.value.trim()) {
      await ensureOpenAIWebsiteContentConsent();
    }

    await saveSettings();

    const context = await checkedPage();

    setProgress(msg("progressGettingText"), 0, 1);
    showMessage(msg("messageGettingText"));

    const page = await sendToTab(
      context,
      retranslate ? "GET_RETRANSLATION_ITEMS" : "GET_TRANSLATION_ITEMS",
      { untranslatedOnly: !retranslate }
    );

    updatePageDisplay(page);

    if (!page.items.length) {
      showMessage(
        msg("noUntranslatedText")
      );
      return;
    }

    if (page.characterCount > MAX_TOTAL_CHARS) {
      throw new Error(
        msg("errorPageTooLong", [
        page.characterCount.toLocaleString(UI_LOCALE),
        MAX_TOTAL_CHARS.toLocaleString(UI_LOCALE)
      ])
      );
    }

    requireEngineForUnmatched(context, page.items);
    const batches = makeBatches(page.items);
    progress.max = batches.length;

    let changedTotal = 0;
    let skipped = 0;
    const replacements = [];

    for (let index = 0; index < batches.length; index += 1) {
      if (cancelRequested) break;

      await sendToTab(context, "CHECK_TRANSLATION_RUN", { runToken: page.runToken });
      if (cancelRequested) break;
      setProgress(
        msg("progressAI"),
        index,
        batches.length
      );

      showMessage(
        msg("messageAIBatch", [String(index + 1), String(batches.length)])
      );

      let translations;

      try {
        translations = await translateBatch(batches[index], context);
      } catch (error) {
        if (
          cancelRequested ||
          error?.name === "AbortError"
        ) {
          break;
        }

        throw new Error(
          msg("errorBatch", [
          String(index + 1),
          String(batches.length),
          error?.message || String(error)
        ])
        );
      }

      if (cancelRequested) break;

      skipped += batches[index].length - translations.length;
      if (retranslate) {
        // Preserve the previous translation if any batch is cancelled or fails.
        if (skipped || translations.some(entry => !entry.translation.trim())) {
          showMessage(msg("retranslationNotApplied"));
          return;
        }
        for (const [i, entry] of translations.entries()) {
          replacements.push({ ...entry, source: batches[index][i].text });
        }
        if (index + 1 < batches.length) {
          setProgress(msg("progressTranslating"), index + 1, batches.length);
          continue;
        }
        cancelButton.disabled = true;
      }
      if (!translations.length) {
        setProgress(msg("progressTranslating"), index + 1, batches.length);
        continue;
      }

      setProgress(
        msg("progressApplying"),
        index,
        batches.length
      );

      let applied;

      try {
        applied = await sendToTab(
          context,
          "APPLY_TRANSLATIONS",
          retranslate
            ? { translations: replacements, replaceExisting: true, runToken: page.runToken }
            : { translations, runToken: page.runToken }
        );
      } catch (error) {
        throw new Error(
          msg("errorApplyBatch", [
          String(index + 1),
          String(batches.length),
          error?.message || String(error)
        ])
        );
      }

      changedTotal += applied.changedCount;

      setProgress(
        msg("progressTranslating"),
        index + 1,
        batches.length
      );
    }

    if (cancelRequested) {
      showTranslationResult("translationCancelled", changedTotal, skipped);
    } else if (skipped === page.items.length) {
      showMessage(msg("glossarySkipped", String(skipped)));
    } else {
      await showTranslatedAfterTranslation(context, page.runToken);

      showTranslationResult("translationComplete", changedTotal, skipped);
    }
  } catch (error) {
    showMessage(friendlyError(error));
  } finally {
    currentController = null;
    setTranslating(false);
    await Promise.all([updatePageState(), refreshCacheList()]);
  }
}

cancelButton.addEventListener("click", () => {
  if (!isTranslating) return;

  cancelRequested = true;
  cancelButton.disabled = true;
  progressText.textContent = msg("progressCancelling");
  showMessage(msg("messageCancelling"));

  if (currentController) {
    currentController.abort();
  }
});

showOriginalButton.addEventListener("click", async () => {
  closePeek();
  try {
    showOriginalButton.disabled = true;
    showMessage(msg("messageSwitchingOriginal"));

    const page = await checkedPage();
    const response = await sendToTab(
      page,
      "SHOW_ORIGINAL_TEXT"
    );

    updatePageDisplay(response);
    showMessage(
      msg("messageOriginalShown")
    );
  } catch (error) {
    showMessage(friendlyError(error));
  } finally {
    await updatePageState();
  }
});

showTranslationButton.addEventListener("click", async () => {
  closePeek();
  try {
    showTranslationButton.disabled = true;
    showMessage(msg("messageSwitchingTranslation"));

    const page = await checkedPage();
    const response = await sendToTab(
      page,
      "SHOW_TRANSLATED_TEXT"
    );

    updatePageDisplay(response);
    showMessage(
      msg("messageTranslationShown")
    );
  } catch (error) {
    showMessage(friendlyError(error));
  } finally {
    await updatePageState();
  }
});

clearCacheButton.addEventListener("click", async () => {
  if (!await checkCacheAccess()) return;
  try {
    clearCacheButton.disabled = true;
    showMessage(msg("messageDeletingCurrentCache"));

    const page = await checkedPage();
    if (!cacheAllowed) return;
    const response = await sendToTab(
      page,
      "DELETE_PERSISTENT_CACHE"
    );

    updatePageDisplay(response);

    showMessage(
      msg("messageCurrentCacheDeleted")
    );
  } catch (error) {
    showMessage(friendlyError(error));
  } finally {
    await Promise.all([updatePageState(), refreshCacheList()]);
  }
});

browser.runtime.onMessage.addListener(
  (message, sender) => {
    if (
      message?.type !== "PAGE_CONTENT_CHANGED" ||
      isTranslating
    ) {
      return undefined;
    }

    getActiveTab()
      .then((tab) => {
        if (sender?.tab?.id !== tab.id || activePage?.tabId !== tab.id ||
            message.cacheProfile !== activePage.cacheProfile ||
            message.pageUrl !== activePage.url || isTranslating) {
          return;
        }

        closePeek();
        updatePageDisplay(message);

        if (
          message.isTranslated &&
          message.pendingNodeCount > 0
        ) {
          showMessage(
            msg("messageNewTextDetected", String(message.pendingNodeCount))
          );
        }
      })
      .catch(() => {});

    return undefined;
  }
);

browser.tabs.onActivated.addListener(() => {
  updatePageState();
});

browser.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && ruleEditor.shouldReload(changes)) updatePageState();
});

browser.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (isTranslating && tabId === translationTab &&
      (typeof changeInfo.url === "string" || changeInfo.status === "loading")) {
    translationLeftPage = true;
    cancelRequested = true;
    currentController?.abort();
  }
  if (tab.active && (changeInfo.status === "loading" || changeInfo.url)) closePeek();
  if (
    tab.active &&
    (changeInfo.status === "complete" || changeInfo.url)
  ) {
    updatePageState();
  }
});

loadSettings()
  .then(() => {
    settingsReady = true;
    return updatePageState();
  })
  .catch((error) => {
    console.error(error);
    showMessage(
      msg("initializationError", error?.message || String(error))
    );
  });

refreshCacheList();
