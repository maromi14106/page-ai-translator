# Page AI Translator v1.2.3

- Private windows keep translations in the current document only. The extension does not read, update or display saved translation caches there. Site-specific rules still apply but cannot be changed there. Shared settings and provider requests are unchanged.
- Earlier versions could store private translations alongside normal entries. The update does not erase these entries. Use cache management in a regular window to delete entries individually or clear all translation caches. See [PRIVACY.md](PRIVACY.md).
- The sidebar now displays the installed version from the extension manifest. No new permissions were added.

# Page AI Translator v1.2.1

Firefox lists this release as 1.2.1 in the Add-ons Manager (about:addons). The sidebar still displays v1.2.0.

## Glossaries and site rules

- Create a shared glossary for each target language. Give a term a different translation on one site by saving it under “This site”. A site is defined by its scheme, host and port.
- Import and export a glossary as JSON. Review imported terms before saving them.
- Set the writing style, terminology preference and extra instructions for a site. Site instructions apply alongside your default instructions.
- Translate complete glossary matches on the device. For terms within longer passages, the extension sends placeholders to the selected provider and inserts your preferred terms locally. If a placeholder cannot be restored reliably, the sidebar reports the affected text.

## Selection and page translation

- Translate only the text you select. Other paragraphs and links keep their current text. When a full translation already exists, “Show translation” restores it.
- Retranslate the entire page from the original after confirmation. If retranslation is cancelled or fails, the previous result remains available.
- Find the cache for your current settings and switch back to translations saved under other rules. Existing translations from v1.1.0 remain available for matching pages and settings.

No new permissions or translation providers were added. See [PRIVACY.md](PRIVACY.md) for the information stored locally and sent with translation requests.

# Page AI Translator v1.1.0

- The sidebar follows the Firefox display language independently of the target language. It supports Japanese, English, Korean, Simplified Chinese, Traditional Chinese, French, German and Spanish.
- Localized the extension name, description, shortcut description, progress messages, error guidance and cache controls.

# Page AI Translator v1.0.0

## Release hardening

- Correct Firefox data-transmission declaration for OpenAI mode.
- Optional `websiteContent` consent is requested before OpenAI translation.
- Firefox 140+ minimum version for the built-in data-consent flow.
- Ollama remains the local translation option.
- Removed the unused `activeTab` API permission.
- Simplified redundant host permission entries.
- Updated stale error wording.
- Added privacy documentation.
- Added package integrity validation.

## Core feature set

- OpenAI API and Ollama translation engines.
- Full-page translation.
- Selected-text translation.
- 8 target languages.
- Translation style, terminology, and custom rules.
- Cancel and resume behavior.
- Original/translated instant display switching.
- Dynamic-page detection.
- Translation-profile-aware persistent cache.
- Cache list, per-entry deletion, and delete-all.
- Ctrl+Shift+. sidebar shortcut.

## Selection handling

- Selection translation no longer depends only on the live `window.getSelection()` state at the moment the sidebar button is clicked.
- The content script remembers the last valid page selection.
- A collapsed selection caused by moving focus to the sidebar does not erase the stored selection.
- Selection is captured before the OpenAI website-content consent prompt is requested.
- Stale selection offsets are rejected if the page changes the selected text before translation is applied.

## Consent handling

- Fixed the Firefox error `permissions.request may only be called from a user input handler`.
- Removed the awaited `permissions.getAll()` check before requesting OpenAI website-content consent.
- `permissions.request()` is now the first asynchronous operation in OpenAI translation button handlers.
- Selection translation keeps the last-selection snapshot, so the permission prompt can safely appear before selection retrieval.

## Sidebar actions

- After a successful full-page translation, the translated text is shown automatically.
- After a successful selected-text translation, the translated text is shown automatically.
- Removed the redundant `翻訳対象を確認` button.
- Untranslated counts and page state continue to update automatically.
