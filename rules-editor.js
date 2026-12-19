function createRulesEditor(refresh, checkSiteAccess) {
  const el = id => document.getElementById(id);
  const glossary = el("siteGlossary");
  const style = el("siteStyle");
  const policy = el("sitePolicy");
  const instructions = el("siteInstructions");
  const feedback = el("siteFeedback");
  const summary = el("ruleSummary");
  const importFile = el("importFile");
  const drafts = new Map();
  let page = null;
  let local = false;
  let saving = false;
  let locked = false;
  let importKey = null;

  for (const [control, source] of [[style, "translationStyle"], [policy, "terminologyPolicy"]]) {
    for (const option of el(source).options) control.appendChild(option.cloneNode(true));
  }

  function key() {
    return local ? page?.siteKey : page?.commonKey;
  }

  function readOnlySite() {
    return local && page?.canSaveSite !== true;
  }

  function saved() {
    return local ? page.site : page.common;
  }

  function initial() {
    const entry = saved();
    return {
      text: SiteRules.format(entry.terms ?? []),
      style: entry.style || "",
      policy: entry.policy || "",
      instructions: entry.instructions || ""
    };
  }

  function notice(text = "", error = false) {
    feedback.textContent = text;
    feedback.classList.toggle("error", error);
  }

  function updateControls() {
    // Do not start a translation with the previous rules during a storage write.
    el("translationControls").disabled = saving;
    el("siteFields").disabled = !page || locked || saving;
    summary.disabled = !page || locked || saving;
    if (!page) {
      summary.textContent = "";
      el("siteBadge").textContent = "";
      return;
    }
    const dirty = drafts.has(key());
    const anyDraft = drafts.has(page.commonKey) || drafts.has(page.siteKey);
    const hasSite = Object.keys(page.site).length > 0;
    const count = msg("glossaryCount", String(page.dictionary.size));
    const status = [count];
    if (hasSite) status.push(msg("siteActive"));
    else status.push(msg("commonTab"));
    if (page.site.instructions || page.effective.customInstructions) {
      status.push(msg("cacheExtraRules"));
    }
    if (anyDraft) status.push(msg("siteUnsaved"));
    summary.textContent = status.join(" · ");
    el("siteBadge").textContent = anyDraft ? msg("siteUnsaved") : count;
    const readOnly = readOnlySite();
    for (const control of [glossary, style, policy, instructions, el("importTerms")]) {
      control.disabled = readOnly;
    }
    el("saveSite").disabled = readOnly || !dirty;
    el("revertSite").hidden = readOnly || !dirty;
    el("removeSite").hidden = readOnly || dirty || !Object.keys(saved()).length;
    el("exportTerms").disabled = !glossary.value.trim();
    el("commonTab").classList.toggle("draft", drafts.has(page.commonKey));
    el("siteTab").classList.toggle("draft", drafts.has(page.siteKey));
  }

  function render() {
    const data = page ? drafts.get(key()) ?? initial() : null;
    glossary.value = data?.text ?? "";
    style.value = data?.style ?? "";
    policy.value = data?.policy ?? "";
    instructions.value = data?.instructions ?? "";
    el("commonTab").setAttribute("aria-pressed", String(!local));
    el("siteTab").setAttribute("aria-pressed", String(local));
    el("siteOverrides").hidden = !local;
    el("siteScope").textContent = page
      ? (local ? page.origin + " → " : "") + TARGET_LANGUAGES[page.language].label
      : msg("pageUnsupported");
    notice(drafts.has(key()) ? msg("siteDraftHint") : "");
    updateControls();
  }

  function edit() {
    if (!page || readOnlySite()) return;
    const draft = {
      text: glossary.value, style: style.value,
      policy: policy.value, instructions: instructions.value
    };
    if (JSON.stringify(initial()) === JSON.stringify(draft)) drafts.delete(key());
    else drafts.set(key(), { ...draft, base: drafts.get(key())?.base ?? saved() });
    notice(drafts.has(key()) ? msg("siteDraftHint") : "");
    updateControls();
  }

  function collect() {
    const terms = SiteRules.parse(glossary.value);
    SiteRules.format(terms);
    const data = terms.length ? { terms } : {};
    if (local) {
      if (style.value) data.style = style.value;
      if (policy.value) data.policy = policy.value;
      if (instructions.value.trim()) data.instructions = instructions.value.trim();
    }
    return data;
  }

  async function commit(remove) {
    if (!page || saving || locked || readOnlySite()) return;
    const scopeKey = key();
    const context = page;
    const verify = async () => {
      await checkSiteAccess(context);
      if (context !== page || locked || scopeKey !== key()) {
        throw new Error(msg("errorPageDisconnected"));
      }
    };
    try {
      const data = remove ? {} : collect();
      const empty = !Object.keys(data).length;
      if (empty && !confirm(msg("siteConfirmDelete", el("siteScope").textContent))) return;
      saving = true;
      updateControls();
      // Recheck after acquiring the shared lock. Keep the regular editor
      // available without Web Locks, but never write a private site's origin.
      if (local && !navigator.locks) await verify();
      await SiteRules.update(scopeKey, drafts.get(scopeKey)?.base ?? saved(),
        empty ? null : data, local && navigator.locks ? verify : undefined);
      drafts.delete(scopeKey);
      await refresh();
      if (scopeKey === key()) notice(msg(empty ? "siteDeleted" : "siteSaved"));
    } catch (error) {
      if (scopeKey === key()) notice(error.message, true);
    } finally {
      saving = false;
      updateControls();
    }
  }

  async function registerTerm(context, candidate, source, target, validate) {
    if (!page?.canSaveSite || context !== page || saving || locked || drafts.has(page.siteKey)) {
      throw new Error(msg("termConflict"));
    }
    const data = SiteRules.addTerm(context, candidate, source, target);
    saving = true;
    updateControls();
    try {
      await SiteRules.update(context.siteKey, context.site, data, async () => {
        await validate();
        if (context !== page || locked || drafts.has(context.siteKey)) {
          throw new Error(msg("manualEditStale"));
        }
      });
      await refresh();
      if (page?.siteKey !== context.siteKey || page.tabId !== context.tabId) return;
      local = true;
      render();
      notice(msg("termSaved"));
      el("sitePanel").open = true;
      glossary.focus();
      glossary.setSelectionRange(glossary.value.length, glossary.value.length);
      el("sitePanel").scrollIntoView({ block: "start" });
    } finally {
      saving = false;
      updateControls();
    }
  }

  summary.addEventListener("click", () => {
    el("sitePanel").open = true;
    el("sitePanel").querySelector("summary").focus();
    el("sitePanel").scrollIntoView({ block: "start" });
  });
  el("commonTab").addEventListener("click", () => { local = false; render(); });
  el("siteTab").addEventListener("click", () => { local = true; render(); });
  for (const input of [glossary, instructions]) input.addEventListener("input", edit);
  for (const input of [style, policy]) input.addEventListener("change", edit);
  el("saveSite").addEventListener("click", () => commit(false));
  el("removeSite").addEventListener("click", () => commit(true));
  el("revertSite").addEventListener("click", () => {
    drafts.delete(key());
    render();
  });

  el("exportTerms").addEventListener("click", () => {
    try {
      const data = {
        version: 1, targetLanguage: page.language,
        terms: SiteRules.parse(glossary.value)
      };
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
      const link = document.createElement("a");
      link.href = URL.createObjectURL(blob);
      link.download = "PageAITranslator-glossary-" + page.language + ".json";
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 30000);
    } catch (error) {
      notice(error.message, true);
    }
  });
  el("importTerms").addEventListener("click", () => {
    importKey = key();
    importFile.value = "";
    importFile.click();
  });
  importFile.addEventListener("change", async () => {
    const file = importFile.files[0];
    const scopeKey = importKey;
    if (!file || !page || readOnlySite() || key() !== scopeKey) return;
    try {
      if (file.size > 256 * 1024) throw new Error(msg("glossaryInvalidFile"));
      const text = await file.text();
      if (!page || readOnlySite() || key() !== scopeKey || saving || locked) return;
      const value = SiteRules.importText(text, page.language);
      if (glossary.value.trim() && !confirm(msg("glossaryReplace"))) return;
      glossary.value = value;
      edit();
    } catch (error) {
      if (key() === scopeKey) notice(error.message, true);
    }
  });

  return {
    registerTerm,
    show(next) {
      page = next;
      render();
    },
    lock(value) {
      locked = value;
      updateControls();
    },
    shouldReload(changes) {
      return !saving && page && [page.siteKey, page.commonKey].some(k =>
        changes[k] && JSON.stringify(changes[k].newValue) !== JSON.stringify(changes[k].oldValue)
      );
    }
  };
}
