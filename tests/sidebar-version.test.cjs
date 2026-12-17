const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const root = path.resolve(__dirname, "..");
const sidebar = fs.readFileSync(path.join(root, "sidebar.js"), "utf8");
const html = fs.readFileSync(path.join(root, "sidebar.html"), "utf8");
const manifest = JSON.parse(fs.readFileSync(path.join(root, "manifest.json"), "utf8"));

test("sidebar starts without a hardcoded version", () => {
  assert.match(html, /<p class="version" id="extensionVersion"><\/p>/);
});

for (const [locale, version] of [["ja", manifest.version], ["en-US", "9.8.7"]]) {
  test("sidebar displays the installed manifest version in " + locale, () => {
    const versionLabel = { textContent: "" };
    const startup = sidebar.split('const engine = document.getElementById("engine");')[0];
    assert.ok(startup.length < sidebar.length);
    const document = {
      documentElement: {},
      getElementById(id) {
        assert.equal(id, "extensionVersion");
        return versionLabel;
      },
      querySelectorAll() { return []; }
    };
    vm.runInNewContext(startup, {
      document,
      browser: {
        runtime: { getManifest: () => ({ version }) },
        i18n: { getUILanguage: () => locale, getMessage: () => "" }
      }
    });
    assert.equal(versionLabel.textContent, "v" + version);
  });
}
