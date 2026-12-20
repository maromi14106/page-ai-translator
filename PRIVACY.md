# Page AI Translator - Privacy

## OpenAI mode

When the user starts a translation in OpenAI mode, the extension sends text to be translated, target language and translation instructions to `https://api.openai.com`. It does not add the site address, page title or glossary list to these requests.

Firefox's optional `websiteContent` data-collection permission is requested before OpenAI translation is used.

The OpenAI API key entered in the sidebar is not saved to `browser.storage.local`.

## Ollama mode

When Ollama is selected, translation requests including the applicable rules are sent to the local Ollama endpoint at `http://127.0.0.1:11434`.

The extension does not send Ollama translation text to a server operated by the extension developer.

## Glossaries and site rules

Firefox `storage.local` stores saved glossaries by target language. Site overrides use the web origin (scheme, host and port) and target language. These records contain the terms, style, terminology preference and instructions you choose to save. You can delete each set in its editor. Switching sites or languages does not start a translation.

An exact match for a complete text item is replaced on the device. For matching terms within an item, the extension substitutes numbered markers before sending the text to the chosen AI provider and inserts your translation locally. The site-specific translation takes precedence over a shared entry for the same source. This feature does not redact private information. Unmatched text and custom instructions are still sent to the selected provider.

JSON export creates a local copy of the glossary being edited, including its target language. It excludes the site address, API key, translation history and other rules. Import reads the file locally and changes the draft until you save.

## Local cache

Page URLs, original text, translations and translation settings (including global custom instructions) can be stored in Firefox `storage.local` so cached translations can be restored without another AI request. The cache identifies glossaries and site instructions by a digest. Translated page content may contain glossary terms.

Users can delete the current translation-profile cache, individual cached entries, or all translation caches from the sidebar.
Deleting rules leaves previous caches in place. Clearing caches does not remove saved rules or exported files.

## Manual corrections and explicit site glossary registration

When you apply a correction, the extension can store the edited text in Firefox `storage.local` in a companion record separate from machine translation pairs. An on-device SHA-256 fingerprint covers the full page URL (including any fragment), translation profile, original text and page structure. The companion stores the fingerprint, text position and correction, not the raw fingerprint inputs. The machine cache described above remains separate. A fingerprint is not encryption: avoid entering secrets. Edits are displayed as ordinary page text that the site itself can read.

The extension does not make a translation request when you edit, restore or undo. It does not automatically add edits to a glossary. Manual corrections are session-only in private windows, when the position is ambiguous, or when local hashing or an eligible cache is unavailable. In private windows neither machine translations nor corrections are written to or loaded from the persistent cache. Undo removes an individual saved correction. Removing or evicting a translation cache also removes its associated saved corrections.

In a regular window you can separately select a source term and a translation from a correction and explicitly add them to this site’s glossary. This action saves only the chosen pair in the existing origin- and target-language-specific rules, not the surrounding passages. It makes no translation request and does not use Firefox Sync. The term survives undoing the correction or clearing the translation cache. To remove it, delete its line in the site glossary and save. This shortcut is unavailable in private windows.

## Inspecting the original and translation

The sidebar can display the retained original for a selected unit in an already translated page. You can optionally show the corresponding text displayed on the page, including manual corrections. This feature uses the current document only. It does not request a translation, write to the page or storage, or load from the persistent cache. Closing the panel or switching the page clears the comparison. Private browsing restrictions remain unchanged.

## Private browsing

If you allow the extension in private windows, it keeps translations in the current document only. It does not read, write, list or delete persistent translation caches there. You can switch between the original and the translation until you reload or close the page. The same restrictions apply when Firefox cannot establish a normal browsing context.

Saved glossaries and rules still apply. Site-specific rules are read-only because saving one would store the current origin. Changes you explicitly make to shared glossaries and global settings still persist. Translation requests still go to the selected provider as described above.

Earlier versions could save translations from private windows, including the page URL and query, original text and translation. An update does not delete existing entries because they cannot reliably be distinguished from regular entries. To remove them, use cache management in a regular window. You can delete individual entries or clear all translation caches, including regular ones.

## Telemetry

The extension does not implement analytics, advertising, crash-report upload, or developer-operated telemetry.
