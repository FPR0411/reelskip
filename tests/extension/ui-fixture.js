// Minimal deterministic DOM for the real options/popup scripts; no live Chrome APIs.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { sharedOrigin, apiBaseAddress } from "../../extension/lib/core.js";
import { API_PRESETS, DEFAULT_API_BASE_URL } from "../../extension/lib/constants.js";
import { bindModelSettings } from "../../extension/lib/model-settings.js";
import { modelSource } from "../../extension/lib/asr-config.js";
import { createAutoSave } from "../../extension/lib/auto-save.js";

export function uiFixture(name, chrome, extras = {}) {
  const html = readFileSync(new URL(`../../extension/${name}.html`, import.meta.url), "utf8");
  class Element {
    constructor(tag = "div") {
      this.tag = tag;
      this.children = [];
      this.style = {};
      this.dataset = {};
      this.events = new Map();
      this.disabled = false;
      this.hidden = false;
      this.checked = false;
      this.value = "";
      this.textContent = "";
      this.classList = {
        toggle() {},
        add() {},
        remove() {},
        contains() {
          return false;
        },
      };
    }
    append(...children) {
      for (const child of children) {
        // Real DOM coerces non-node arguments to text nodes; mirror that so
        // `append(" ", tag)` does not insert a bare string into the child tree.
        if (child instanceof Element) {
          this.children.push(child);
        } else {
          const node = new Element("#text");
          node.textContent = String(child);
          this.children.push(node);
        }
      }
    }
    replaceChildren(...children) {
      this.children = children;
      this.textContent = "";
    }
    addEventListener(type, fn) {
      this.events.set(type, fn);
    }
    setAttribute(name, value) {
      this[name] = String(value);
    }
    checkValidity() {
      if (this.type !== "number") {
        return true;
      }
      const number = Number(this.value);
      return (
        String(this.value).trim() !== "" &&
        Number.isFinite(number) &&
        number >= this.min &&
        number <= this.max
      );
    }
    click() {
      // Anchor-click downloads are captured via the injected Blob/URL stubs.
    }
    async emit(type, isTrusted = true) {
      if (type === "click" && (this.disabled || this.hidden)) {
        return;
      }
      await this.events.get(type)?.({ isTrusted, preventDefault() {} });
    }
  }
  const elements = new Map();
  for (const match of html.matchAll(/<([a-z][a-z0-9-]*)\b[^>]*\bid="([^"]+)"[^>]*>/g)) {
    const element = new Element(match[1]);
    element.disabled = /\bdisabled\b/.test(match[0]);
    element.hidden = /\bhidden\b/.test(match[0]);
    element.type = match[0].match(/\btype="([^"]+)"/)?.[1];
    element.min = Number(match[0].match(/\bmin="([^"]+)"/)?.[1] ?? -Infinity);
    element.max = Number(match[0].match(/\bmax="([^"]+)"/)?.[1] ?? Infinity);
    elements.set(match[2], element);
  }
  const get = (id) => {
    assert.ok(elements.has(id), `Unknown HTML id: ${id}`);
    return elements.get(id);
  };
  const walk = (element) => [element, ...element.children.flatMap(walk)];
  const all = () => [...elements.values()].flatMap(walk);
  const events = new Map();
  let interval;
  // Every download source now needs optional host access, so a fixture that does not care
  // about permissions still has to answer the request instead of crashing on `undefined`.
  const granted = { contains: async () => true, request: async () => true };
  const chromeApi = chrome.permissions ? chrome : { ...chrome, permissions: granted };
  const sandbox = {
    chrome: chromeApi,
    sharedOrigin,
    apiBaseAddress,
    API_PRESETS,
    DEFAULT_API_BASE_URL,
    bindModelSettings,
    modelSource,
    createAutoSave,
    // Navigation owns real DOM geometry; section-navigation.test.js covers that binding.
    bindSectionNavigation: () => () => {},
    // Deterministic cache stand-in: ordinary options tests perform no model downloads.
    AsrModelCache: class {
      async status() {
        return { cached: false, bytes: 239233841 };
      }
    },
    URL,
    Blob,
    confirm: () => true,
    setTimeout,
    setInterval: (fn) => {
      interval = fn;
      return 1;
    },
    clearInterval: () => {
      interval = null;
    },
    window: {
      addEventListener(type, fn) {
        if (!events.has(type)) {
          events.set(type, []);
        }
        events.get(type).push(fn);
      },
    },
    document: {
      getElementById: get,
      createElement: (tag) => new Element(tag),
      createTextNode: (text) => {
        const node = new Element("#text");
        node.textContent = String(text);
        return node;
      },
      querySelectorAll: (selector) => {
        assert.equal(selector, "[data-segment-action]");
        return all().filter((element) => element.dataset.segmentAction);
      },
    },
  };
  Object.assign(sandbox, extras);
  vm.createContext(sandbox);
  vm.runInContext(
    readFileSync(new URL("../../extension/player-core.js", import.meta.url), "utf8"),
    sandbox,
  );
  const source = readFileSync(new URL(`../../extension/${name}.js`, import.meta.url), "utf8");
  if (name === "popup") {
    vm.runInContext(
      readFileSync(new URL("../../extension/export.js", import.meta.url), "utf8"),
      sandbox,
    );
    vm.runInContext(
      readFileSync(new URL("../../extension/popup-view.js", import.meta.url), "utf8"),
      sandbox,
    );
  }
  vm.runInContext(source.replace(/^import .*;\r?\n/gm, ""), sandbox);
  return {
    get,
    all,
    poll: () => interval?.(),
    close: () => events.get("pagehide")?.forEach((fn) => fn()),
    sandbox,
    Element,
  };
}
