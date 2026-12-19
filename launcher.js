async function toggleSidebar() {
  try {
    await browser.sidebarAction.toggle();
  } catch (error) {
    console.error(
      "Page AI Translator: sidebar toggle failed",
      error
    );
  }
}

browser.action.onClicked.addListener(toggleSidebar);

browser.commands.onCommand.addListener((command) => {
  if (command === "toggle-sidebar") {
    toggleSidebar();
  }
});

// Serialize companion-store updates across tabs. The machine cache still
// owns expiration/deletion, but no correction can enter its source pairs.
let correctionQueue = Promise.resolve();
async function storeCorrection(message) {
  const { key, url, profile, slot, text, expected } = message;
  const validSlot = value => typeof value === "string" && /^[0-9a-f]{64}:\d{1,4}$/.test(value);
  if (typeof key !== "string" || !/^pageAITranslator\.cache\.v[12]\.[0-9a-f]{8}\.\d+$/.test(key) ||
      !validSlot(slot) ||
      (text !== null && (typeof text !== "string" || !text.trim() || text.length > 5000))) {
    return { status: "conflict" };
  }
  const companion = key + ".manual.v1";
  const stored = await browser.storage.local.get([key, companion]);
  const entry = stored[key];
  if (!entry || !Array.isArray(entry.pairs) || entry.url !== url ||
      (entry.version === 2 ? entry.profile !== profile : entry.version !== 1)) {
    return { status: "temporary" };
  }
  const edits = { ...stored[companion] };
  if ((edits[slot] ?? null) !== expected) {
    return { status: "conflict" };
  }
  if (text === null) delete edits[slot];
  else edits[slot] = text;
  const count = Object.keys(edits).length;
  if (count > 100) return { status: "full" };
  if (count) await browser.storage.local.set({ [companion]: edits });
  else await browser.storage.local.remove(companion);
  // Deletion/pruning may have raced the write. Don't leave orphaned edits.
  if (!(await browser.storage.local.get(key))[key]) {
    await browser.storage.local.remove(companion);
    return { status: "temporary" };
  }
  return { status: "saved" };
}

browser.runtime.onMessage.addListener((message, sender) => {
  if (message?.type !== "STORE_MANUAL_CORRECTION") return undefined;
  if (sender.tab?.incognito !== false) return Promise.resolve({ status: "temporary" });
  correctionQueue = correctionQueue.then(() => storeCorrection(message))
    .catch(() => ({ status: "failed" }));
  return correctionQueue;
});
