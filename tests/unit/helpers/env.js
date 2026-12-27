/**
 * Zero-dependency browser + Chrome extension API test harness for Node ESM unit tests.
 * Uses only built-in Node APIs so `node --test tests/unit` runs on Node 18 and 22.
 */

export function createClassList(initial = []) {
  const set = new Set(initial.filter(Boolean));
  return {
    add: (...names) => names.forEach(n => { if (n) set.add(n); }),
    remove: (...names) => names.forEach(n => set.delete(n)),
    contains: name => set.has(name),
    toggle: (name, force) => {
      if (force === undefined) {
        if (set.has(name)) { set.delete(name); return false; }
        set.add(name); return true;
      }
      if (force) set.add(name); else set.delete(name);
      return Boolean(force);
    },
    toString: () => [...set].join(" "),
  };
}

function camelToDataAttr(prop) {
  return "data-" + String(prop).replace(/[A-Z]/g, ch => "-" + ch.toLowerCase());
}

function dataAttrToCamel(attr) {
  return String(attr).replace(/^data-/, "").replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
}

function matchesSimpleSelector(el, selector) {
  if (!el || !selector) return false;
  const sel = selector.trim();
  if (sel.startsWith("#")) return el.id === sel.slice(1);
  if (sel.startsWith(".")) return el.classList?.contains(sel.slice(1)) ?? false;
  const attrMatch = sel.match(/^\[([a-zA-Z0-9_-]+)(?:=["']([^"']*)["'])?\]$/);
  if (attrMatch) {
    const [, attr, expected] = attrMatch;
    const actual = el.getAttribute?.(attr);
    if (actual === null || actual === undefined) return false;
    return expected === undefined ? true : String(actual) === expected;
  }
  const tagAttrMatch = sel.match(/^([a-zA-Z0-9]+)\[([a-zA-Z0-9_-]+)(?:=["']([^"']*)["'])?\]$/);
  if (tagAttrMatch) {
    const [, tag, attr, expected] = tagAttrMatch;
    if (String(el.tagName || "").toUpperCase() !== tag.toUpperCase()) return false;
    const actual = el.getAttribute?.(attr);
    if (actual === null || actual === undefined) return false;
    return expected === undefined ? true : String(actual) === expected;
  }
  return String(el.tagName || "").toUpperCase() === sel.toUpperCase();
}

export function createMockElement(tag = "div", id = "") {
  const listeners = new Map();
  const attrs = new Map();
  const datasetRaw = {};
  const parent = {
    style: { display: "" },
    classList: createClassList(),
    setAttribute() {},
    removeAttribute() {},
  };

  let _innerHTML = "";
  let _textContent = "";

  const el = {
    tagName: String(tag).toUpperCase(),
    id,
    value: "",
    checked: false,
    disabled: false,
    hidden: false,
    type: "",
    placeholder: "",
    title: "",
    selectionStart: 0,
    selectionEnd: 0,
    style: { display: "", cssText: "", setProperty() {}, removeProperty() {} },
    classList: createClassList(),
    options: [],
    selectedIndex: 0,
    children: [],
    childNodes: [],
    parentElement: parent,
    parentNode: parent,
    ownerDocument: null,
    focused: false,
    selected: false,

    dataset: new Proxy(datasetRaw, {
      get(target, prop) {
        return target[prop];
      },
      set(target, prop, val) {
        target[prop] = String(val);
        attrs.set(camelToDataAttr(prop), String(val));
        return true;
      },
      deleteProperty(target, prop) {
        delete target[prop];
        attrs.delete(camelToDataAttr(prop));
        return true;
      },
    }),

    get innerHTML() { return _innerHTML; },
    set innerHTML(v) {
      _innerHTML = String(v ?? "");
      _textContent = _innerHTML.replace(/<[^>]+>/g, "");
    },

    get textContent() { return _textContent; },
    set textContent(v) {
      _textContent = String(v ?? "");
    },

    get className() { return el.classList.toString(); },
    set className(v) {
      const next = String(v ?? "").split(/\s+/).filter(Boolean);
      const cur = el.classList.toString().split(/\s+/).filter(Boolean);
      cur.forEach(c => el.classList.remove(c));
      next.forEach(c => el.classList.add(c));
    },

    getAttribute(name) {
      if (name === "id") return el.id || null;
      if (name === "class") return el.classList.toString() || null;
      if (name === "value") return el.value;
      if (name === "disabled") return el.disabled ? "" : null;
      if (name === "hidden") return el.hidden ? "" : null;
      return attrs.has(name) ? attrs.get(name) : null;
    },
    setAttribute(name, value) {
      const s = String(value ?? "");
      attrs.set(name, s);
      if (name === "id") el.id = s;
      else if (name === "hidden") el.hidden = true;
      else if (name === "disabled") el.disabled = true;
      else if (name.startsWith("data-")) datasetRaw[dataAttrToCamel(name)] = s;
    },
    removeAttribute(name) {
      attrs.delete(name);
      if (name === "hidden") el.hidden = false;
      else if (name === "disabled") el.disabled = false;
      else if (name.startsWith("data-")) delete datasetRaw[dataAttrToCamel(name)];
    },
    hasAttribute(name) { return el.getAttribute(name) !== null; },

    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const arr = listeners.get(type);
      if (!arr) return;
      const idx = arr.indexOf(fn);
      if (idx >= 0) arr.splice(idx, 1);
    },
    dispatchEvent(evt) {
      const event = evt || { type: "" };
      if (!event.target) event.target = el;
      if (!event.currentTarget) event.currentTarget = el;
      if (!event.preventDefault) event.preventDefault = () => { event.defaultPrevented = true; };
      if (!event.stopPropagation) event.stopPropagation = () => { event.propagationStopped = true; };
      const arr = listeners.get(event.type) || [];
      for (const fn of [...arr]) fn.call(el, event);
      return !event.defaultPrevented;
    },
    click() {
      return el.dispatchEvent({ type: "click", target: el });
    },
    focus() { el.focused = true; },
    blur() { el.focused = false; },
    select() { el.selected = true; },

    appendChild(child) {
      el.children.push(child);
      el.childNodes.push(child);
      if (child && typeof child === "object") {
        child.parentElement = el;
        child.parentNode = el;
      }
      return child;
    },
    insertBefore(child, ref) {
      const idx = ref ? el.children.indexOf(ref) : -1;
      if (idx >= 0) {
        el.children.splice(idx, 0, child);
        el.childNodes.splice(idx, 0, child);
      } else {
        el.appendChild(child);
      }
      if (child && typeof child === "object") {
        child.parentElement = el;
        child.parentNode = el;
      }
      return child;
    },
    remove() {
      const p = el.parentElement;
      if (p?.children) {
        const idx = p.children.indexOf(el);
        if (idx >= 0) p.children.splice(idx, 1);
      }
    },
    replaceWith(next) {
      const p = el.parentElement;
      if (p?.children) {
        const idx = p.children.indexOf(el);
        if (idx >= 0) p.children[idx] = next;
      }
      if (next && typeof next === "object") {
        next.parentElement = p;
        next.parentNode = p;
      }
    },
    contains(node) {
      if (node === el) return true;
      return el.children.some(c => c?.contains?.(node));
    },
    closest(selector) {
      let cur = el;
      while (cur) {
        if (matchesSimpleSelector(cur, selector)) return cur;
        cur = cur.parentElement && cur.parentElement !== cur ? cur.parentElement : null;
      }
      return null;
    },
    querySelector(selector) {
      for (const child of el.children) {
        if (matchesSimpleSelector(child, selector)) return child;
        const found = child?.querySelector?.(selector);
        if (found) return found;
      }
      return null;
    },
    querySelectorAll(selector) {
      const out = [];
      for (const child of el.children) {
        if (matchesSimpleSelector(child, selector)) out.push(child);
        if (child?.querySelectorAll) out.push(...child.querySelectorAll(selector));
      }
      return out;
    },
    getBoundingClientRect() {
      return { top: 0, left: 0, right: 100, bottom: 40, width: 100, height: 40 };
    },
    scrollIntoView() {},
  };

  return el;
}

function createMemoryStorage() {
  const data = new Map();
  return {
    getItem: k => (data.has(k) ? data.get(k) : null),
    setItem: (k, v) => { data.set(String(k), String(v)); },
    removeItem: k => { data.delete(String(k)); },
    clear: () => { data.clear(); },
    get length() { return data.size; },
    key: idx => [...data.keys()][idx] ?? null,
    _data: data,
  };
}

function createChromeStorageArea() {
  const store = {};
  return {
    _data: store,
    async get(keys) {
      if (keys == null) return { ...store };
      if (typeof keys === "string") {
        return keys in store ? { [keys]: store[keys] } : {};
      }
      if (Array.isArray(keys)) {
        const out = {};
        for (const k of keys) if (k in store) out[k] = store[k];
        return out;
      }
      const out = { ...keys };
      for (const k of Object.keys(keys)) if (k in store) out[k] = store[k];
      return out;
    },
    async set(obj) {
      Object.assign(store, obj);
    },
    async remove(keys) {
      const list = Array.isArray(keys) ? keys : [keys];
      for (const k of list) delete store[k];
    },
    async clear() {
      for (const k of Object.keys(store)) delete store[k];
    },
  };
}

function createChromeEvent() {
  const listeners = [];
  return {
    listeners,
    addListener(fn) { listeners.push(fn); },
    removeListener(fn) {
      const idx = listeners.indexOf(fn);
      if (idx >= 0) listeners.splice(idx, 1);
    },
    hasListener(fn) { return listeners.includes(fn); },
    async fire(...args) {
      const results = [];
      for (const fn of [...listeners]) results.push(await fn(...args));
      return results;
    },
  };
}

/**
 * Installs a deterministic browser + Chrome MV3 environment on globalThis.
 * Call once at the top of a test file before dynamically importing src modules.
 */
export function installBrowserEnv({ hidden = false, testMode = false } = {}) {
  const elementsById = new Map();
  const docListeners = new Map();
  const winListeners = new Map();
  const intervals = [];
  const clearedIntervals = [];
  const sentMessages = [];
  const badgeState = { text: "", color: "", title: "" };
  const alarmsStore = new Map();
  let cookiesList = [];
  let fetchImpl = async (url) => new Response("{}", {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });

  const body = createMockElement("body", "");
  const head = createMockElement("head", "");

  const getOrCreateEl = id => {
    if (!elementsById.has(id)) {
      const el = createMockElement("div", id);
      el.ownerDocument = document;
      elementsById.set(id, el);
    }
    return elementsById.get(id);
  };

  const addMapListener = (map, type, fn) => {
    if (!map.has(type)) map.set(type, []);
    map.get(type).push(fn);
  };
  const removeMapListener = (map, type, fn) => {
    const arr = map.get(type);
    if (!arr) return;
    const idx = arr.indexOf(fn);
    if (idx >= 0) arr.splice(idx, 1);
  };
  const dispatchMapEvent = (map, evt) => {
    const event = evt || { type: "" };
    const arr = map.get(event.type) || [];
    for (const fn of [...arr]) fn(event);
  };

  const document = {
    body,
    head,
    hidden,
    visibilityState: hidden ? "hidden" : "visible",
    activeElement: null,
    getElementById: id => (elementsById.has(id) ? elementsById.get(id) : null),
    createElement: tag => {
      const el = createMockElement(tag);
      el.ownerDocument = document;
      return el;
    },
    createTextNode: text => ({ nodeType: 3, textContent: String(text) }),
    createDocumentFragment: () => createMockElement("fragment"),
    querySelector: sel => {
      if (typeof sel === "string" && sel.startsWith("#") && /^[#\w-]+$/.test(sel)) {
        return elementsById.get(sel.slice(1)) || null;
      }
      return body.querySelector(sel);
    },
    querySelectorAll: sel => body.querySelectorAll(sel),
    addEventListener: (t, fn) => addMapListener(docListeners, t, fn),
    removeEventListener: (t, fn) => removeMapListener(docListeners, t, fn),
    dispatchEvent: evt => dispatchMapEvent(docListeners, evt),
    registerElement(id, el = createMockElement("div", id)) {
      el.id = id;
      el.ownerDocument = document;
      elementsById.set(id, el);
      return el;
    },
  };

  const localStorage = createMemoryStorage();
  const sessionStorage = createMemoryStorage();
  const storageLocal = createChromeStorageArea();
  const storageSession = createChromeStorageArea();

  const onAlarm = createChromeEvent();
  const onMessage = createChromeEvent();
  const onInstalled = createChromeEvent();
  const onStartup = createChromeEvent();

  const chrome = {
    storage: {
      local: storageLocal,
      session: storageSession,
      onChanged: createChromeEvent(),
    },
    cookies: {
      async getAll(filter = {}) {
        return cookiesList.filter(c => {
          if (filter.name && c.name !== filter.name) return false;
          if (filter.domain && !String(c.domain || "").includes(filter.domain.replace(/^\./, ""))) return false;
          if (filter.url && !String(filter.url).includes(String(c.domain || "").replace(/^\./, ""))) return false;
          return true;
        });
      },
      async get(filter = {}) {
        const matches = await this.getAll(filter);
        return matches[0] ?? null;
      },
    },
    alarms: {
      onAlarm,
      create(name, info) {
        alarmsStore.set(name, { name, ...info });
      },
      async get(name) {
        return alarmsStore.get(name) ?? null;
      },
      async getAll() {
        return [...alarmsStore.values()];
      },
      async clear(name) {
        return alarmsStore.delete(name);
      },
      async clearAll() {
        alarmsStore.clear();
        return true;
      },
    },
    action: {
      async setBadgeText({ text }) { badgeState.text = String(text ?? ""); },
      async setBadgeBackgroundColor({ color }) { badgeState.color = String(color ?? ""); },
      async setTitle({ title }) { badgeState.title = String(title ?? ""); },
    },
    runtime: {
      id: "test-extension-id",
      lastError: null,
      onMessage,
      onInstalled,
      onStartup,
      getURL: path => `chrome-extension://test-extension-id/${String(path).replace(/^\//, "")}`,
      async sendMessage(msg) {
        sentMessages.push(msg);
        return { ok: true };
      },
    },
    tabs: {
      async create() { return { id: 1 }; },
      async query() { return []; },
    },
    identity: {
      getAuthToken(_opts, cb) {
        cb?.("mock-oauth-token");
      },
      removeCachedAuthToken(_opts, cb) {
        cb?.();
      },
    },
  };

  const CSS = {
    escape: s => String(s).replace(/([^a-zA-Z0-9_-])/g, "\\$1"),
  };

  const origSetInterval = globalThis.setInterval;
  const origClearInterval = globalThis.clearInterval;
  let nextIntervalId = 1;

  const windowObj = {
    __POS_TEST_MODE: testMode,
    document,
    chrome,
    localStorage,
    sessionStorage,
    CSS,
    location: { href: "chrome-extension://test-extension-id/public/pos.html", reload() {} },
    navigator: { clipboard: { async writeText() {} } },
    addEventListener: (t, fn) => addMapListener(winListeners, t, fn),
    removeEventListener: (t, fn) => removeMapListener(winListeners, t, fn),
    dispatchEvent: evt => dispatchMapEvent(winListeners, evt),
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    setInterval: (fn, ms, ...args) => {
      const id = nextIntervalId++;
      intervals.push({ id, fn, ms, args, active: true });
      return id;
    },
    clearInterval: id => {
      clearedIntervals.push(id);
      const entry = intervals.find(x => x.id === id);
      if (entry) entry.active = false;
    },
    confirm: () => true,
    alert: () => {},
  };

  globalThis.window = windowObj;
  globalThis.document = document;
  globalThis.chrome = chrome;
  globalThis.localStorage = localStorage;
  globalThis.sessionStorage = sessionStorage;
  globalThis.CSS = CSS;
  Object.defineProperty(globalThis, "navigator", {
    value: windowObj.navigator,
    configurable: true,
    writable: true,
  });
  globalThis.fetch = (...args) => fetchImpl(...args);
  globalThis.setInterval = windowObj.setInterval;
  globalThis.clearInterval = windowObj.clearInterval;
  globalThis.requestAnimationFrame = cb => globalThis.setTimeout(cb, 0);
  globalThis.cancelAnimationFrame = id => globalThis.clearTimeout(id);

  if (typeof globalThis.DOMException === "undefined") {
    globalThis.DOMException = class DOMException extends Error {
      constructor(msg, name = "Error") {
        super(msg);
        this.name = name;
      }
    };
  }

  return {
    window: windowObj,
    document,
    chrome,
    elementsById,
    intervals,
    clearedIntervals,
    sentMessages,
    badgeState,
    alarmsStore,
    getOrCreateEl,
    setCookies(list) { cookiesList = [...list]; },
    setFetch(fn) { fetchImpl = fn; },
    setHidden(isHidden) {
      document.hidden = Boolean(isHidden);
      document.visibilityState = document.hidden ? "hidden" : "visible";
      dispatchMapEvent(docListeners, { type: "visibilitychange" });
    },
    fireWindowEvent(type, extra = {}) {
      dispatchMapEvent(winListeners, { type, ...extra });
    },
    resetAll() {
      localStorage.clear();
      sessionStorage.clear();
      Object.keys(storageLocal._data).forEach(k => delete storageLocal._data[k]);
      Object.keys(storageSession._data).forEach(k => delete storageSession._data[k]);
      alarmsStore.clear();
      sentMessages.length = 0;
      intervals.length = 0;
      clearedIntervals.length = 0;
      cookiesList = [];
      badgeState.text = "";
      badgeState.color = "";
      badgeState.title = "";
      document.hidden = false;
      document.visibilityState = "visible";
      windowObj.__POS_TEST_MODE = false;
      fetchImpl = async () => new Response("{}", {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    },
    restoreTimers() {
      globalThis.setInterval = origSetInterval;
      globalThis.clearInterval = origClearInterval;
    },
  };
}
