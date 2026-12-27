/**
 * typeahead.js — reusable accessible dropdown typeahead + set-code & card-name bindings.
 */
import { numMatches } from "../api/httpHelpers.js";
import { app, el, SUPPORTED_PL_NAMES, getProductLineConfigById, renderProductLineBadge, getRowProductLineId, esc } from "./posState.js";

const _SUPPORTED_PL_SET = new Set(SUPPORTED_PL_NAMES.map(n => n.toLowerCase()));

const _TYPEAHEAD_SKIP_TYPES = new Set(["token", "memorabilia", "minigame"]);
let _setTypeaheadInited      = false;
let _cardNameTypeaheadInited = false;
let _pcTypeaheadInited       = false;
let _verifyTypeaheadInited   = false;

/**
 * Shared dropdown typeahead controller (eliminates duplicated keyboard/focus/pick
 * plumbing between the Set Code and Card Name inputs).
 */
export function attachTypeahead(input, { listId, getMatches, renderItem, getValue, onPick = null, getEmptyHint = null }) {
  const wrap = input.closest(".field") || input.parentElement;
  wrap.style.position = "relative";

  const list = document.createElement("ul");
  list.id        = listId;
  list.className = "set-typeahead-list";
  list.setAttribute("role", "listbox");
  list.hidden = true;
  wrap.appendChild(list);

  let activeIdx = -1;
  let picking   = false;
  let blurTimer = null;

  const show = (matches, q = "") => {
    activeIdx = -1;
    if (matches.length > 0) {
      list.innerHTML = matches.slice(0, 10).map((item, i) => renderItem(item, i)).join("");
      list.hidden = false;
    } else if (typeof getEmptyHint === "function" && q.length >= 2) {
      const hint = getEmptyHint(q);
      if (hint) {
        list.innerHTML = `<li class="set-typeahead-hint" role="presentation">${esc(hint)}</li>`;
        list.hidden = false;
      } else {
        list.hidden = true;
      }
    } else {
      list.hidden = true;
    }
  };
  const pick = val => {
    input.value = val;
    list.hidden = true;
    activeIdx   = -1;
    picking = true;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    picking = false;
    onPick?.(val);
  };
  const highlight = idx => {
    const items = [...list.querySelectorAll(".set-typeahead-item")];
    items.forEach((itemEl, i) =>
      itemEl.classList.toggle("set-typeahead-item--active", i === idx)
    );
    if (idx >= 0 && items[idx]) items[idx].scrollIntoView({ block: "nearest" });
  };

  input.addEventListener("focus", () => {
    if (blurTimer) { clearTimeout(blurTimer); blurTimer = null; }
  });
  input.addEventListener("input", () => {
    if (blurTimer) { clearTimeout(blurTimer); blurTimer = null; }
    if (picking) return;
    const q = input.value.trim().toLowerCase();
    show(q ? getMatches(q) : [], q);
  });
  input.addEventListener("keydown", e => {
    if (list.hidden) return;
    const items = list.querySelectorAll(".set-typeahead-item");
    if      (e.key === "ArrowDown") { e.preventDefault(); activeIdx = Math.min(activeIdx + 1, items.length - 1); highlight(activeIdx); }
    else if (e.key === "ArrowUp")   { e.preventDefault(); activeIdx = activeIdx <= 0 ? -1 : activeIdx - 1; highlight(activeIdx); }
    else if (e.key === "Enter") {
      if (activeIdx >= 0 && items[activeIdx]) {
        e.preventDefault();
        pick(getValue(items[activeIdx]));
      } else {
        list.hidden = true;
        activeIdx   = -1;
      }
    }
    else if (e.key === "Escape")    { e.preventDefault(); e.stopPropagation(); list.hidden = true; }
  });
  input.form?.addEventListener("submit", () => {
    list.hidden = true;
    activeIdx   = -1;
  });
  input.addEventListener("blur", () => {
    if (blurTimer) clearTimeout(blurTimer);
    blurTimer = setTimeout(() => { list.hidden = true; blurTimer = null; }, 150);
  });
  list.addEventListener("mousedown", e => {
    const itemEl = e.target.closest(".set-typeahead-item");
    if (itemEl) { e.preventDefault(); pick(getValue(itemEl)); }
  });
}

function getSetTypeaheadCandidates(plId = app.productLineId) {
  const byKey = new Map();
  const cfg   = getProductLineConfigById(plId);

  const addCandidate = (code, name, itemPlId) => {
    const c = String(code || "").trim().toUpperCase();
    const n = String(name || "").trim();
    if (!c && !n) return;
    const dedup = c ? `${itemPlId}|${c}` : `${itemPlId}|name:${n.toLowerCase()}`;
    if (!byKey.has(dedup)) {
      byKey.set(dedup, { code: c, name: n || c, plId: itemPlId });
    }
  };

  // 1. MTG Scryfall sets (for MTG or All)
  if ((plId === 1 || plId === 0) && app.scryfallSets.length) {
    const sfSorted = app.scryfallSets
      .filter(s => !_TYPEAHEAD_SKIP_TYPES.has(s.type))
      .sort((a, b) => {
        const rank = t => t === "expansion" ? 0 : t === "core" ? 1 : t === "masters" ? 2 : 3;
        const dr = rank(a.type) - rank(b.type);
        return dr !== 0 ? dr : a.name.localeCompare(b.name);
      });
    for (const s of sfSorted) addCandidate(s.code, s.name, 1);
  }

  // 2. Live TCGplayer catalog sets for PKM / ONE / RFT (for matching line or All)
  for (const [catPlId, sets] of app.catalogSetsByPl) {
    if (plId !== 0 && catPlId !== plId) continue;
    for (const s of sets) {
      addCandidate(s.code, s.name, catPlId);
    }
  }

  // 3. Inventory-derived set codes (including dash-prefixed collector numbers like OP01-047)
  const plLow = (cfg.productLineName || "").toLowerCase();
  if (app.inventory?.nameIndex) {
    for (const entries of app.inventory.nameIndex.values()) {
      for (const e of entries) {
        if (e.productLine) {
          const ePl = e.productLine.toLowerCase();
          if (plLow ? ePl !== plLow : !_SUPPORTED_PL_SET.has(ePl)) continue;
        }
        const dashCode = (e.number && e.number.includes("-"))
          ? e.number.slice(0, e.number.lastIndexOf("-")).toUpperCase()
          : "";
        const code = (e._tcgSetCode || e._setCode || dashCode || "").toUpperCase();
        if (code) addCandidate(code, e.setName || code, getRowProductLineId(e));
      }
    }
  }

  const list = [...byKey.values()];
  if (plId === 1) return list; // Preserve Scryfall expansion-first sort for MTG
  return list.sort((a, b) => {
    // Prefer entries that have an official short set code
    if (Boolean(a.code) !== Boolean(b.code)) return a.code ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
}

function getSetMatches(q, plId = app.productLineId) {
  const cfg = getProductLineConfigById(plId);
  if (!cfg.showSetCode) return [];
  return getSetTypeaheadCandidates(plId).filter(s =>
    (s.code && s.code.toLowerCase().startsWith(q)) ||
    s.name.toLowerCase().includes(q)
  );
}

function renderSetItem(s, i, plId = app.productLineId) {
  const badge = plId === 0 ? renderProductLineBadge({ productLineId: s.plId }) : "";
  const val   = s.code || s.name;
  return `<li class="set-typeahead-item" data-idx="${i}" data-code="${esc(val)}" role="option">` +
    badge +
    (s.code ? `<span class="sta-code">${esc(s.code)}</span>` : "") +
    `<span class="sta-name">${esc(s.name)}</span>` +
  `</li>`;
}

export function initSetTypeahead() {
  if (!el.manualSet || _setTypeaheadInited) return;
  _setTypeaheadInited = true;

  attachTypeahead(el.manualSet, {
    listId:     "set-typeahead-list",
    getMatches: q => getSetMatches(q, app.productLineId),
    renderItem: (s, i) => renderSetItem(s, i, app.productLineId),
    getValue:   itemEl => itemEl.dataset.code,
  });
}

function getInventoryCardNameMatches(q, {
  setInput    = null,
  numInput    = null,
  condInput   = null,
  foilInput   = null,
  inStockOnly = false,
  plId        = app.productLineId,
} = {}) {
  if (!app.inventory?.nameIndex) return [];
  const cfg      = getProductLineConfigById(plId);
  const plQ      = (cfg.productLineName || "").trim().toLowerCase();
  const setCode  = (setInput?.value || "").trim().toUpperCase();
  const setNameQ = setCode
    ? (((plId === 1 || plId === 0) ? (app.setNameByCode.get(setCode) || "") : "")
        || app.catalogSetNameByCode.get(`${plId}|${setCode}`)
        || app.catalogSetNameByCode.get(setCode)
        || "").toLowerCase()
    : "";
  const rawNum   = (numInput?.value || "").trim();
  const condQ    = (inStockOnly && condInput) ? condInput.value.trim().toLowerCase() : "";
  const foilQ    = (inStockOnly && foilInput && cfg.showFoilSelect !== false)
    ? foilInput.value.trim().toLowerCase()
    : "";

  const prefixHits = [], wordHits = [], subHits = [];
  for (const [nameLower, entries] of app.inventory.nameIndex) {
    const pos = nameLower.indexOf(q);
    if (pos < 0) continue;

    const matchedEntry = entries.find(e => {
      if (inStockOnly && e.qty <= 0) return false;
      if (e.productLine) {
        const ePl = e.productLine.toLowerCase();
        if (plQ ? ePl !== plQ : !_SUPPORTED_PL_SET.has(ePl)) return false;
      }
      if (setCode) {
        const codeMatch = (e._setCode && e._setCode.toUpperCase() === setCode) ||
                          (e._tcgSetCode && e._tcgSetCode.toUpperCase() === setCode);
        const nameMatch = setNameQ && e.setName && e.setName.toLowerCase() === setNameQ;
        if (!codeMatch && !nameMatch) return false;
      }
      if (rawNum && !numMatches(e.number, rawNum)) return false;
      if (condQ && e.condition.toLowerCase() !== condQ) return false;
      if (foilQ && e.foilType.toLowerCase()  !== foilQ) return false;
      return true;
    });
    if (!matchedEntry) continue;

    const item = {
      name:      matchedEntry.cardName,
      badgeHtml: plId === 0 ? renderProductLineBadge(matchedEntry) : "",
    };
    if (pos === 0)                                 prefixHits.push(item);
    else if (/\s|-|\/|'/.test(nameLower[pos - 1])) wordHits.push(item);
    else                                           subHits.push(item);
  }

  const byName = (a, b) => a.name.localeCompare(b.name);
  prefixHits.sort(byName);
  wordHits.sort(byName);
  subHits.sort(byName);
  return [...prefixHits, ...wordHits, ...subHits];
}

function renderCardNameItem(item, i) {
  return `<li class="set-typeahead-item" data-idx="${i}" data-name="${esc(item.name)}" role="option">` +
    item.badgeHtml +
    `<span class="sta-name" style="color:var(--text)">${esc(item.name)}</span>` +
  `</li>`;
}

export function initCardNameTypeahead() {
  if (!el.manualName || _cardNameTypeaheadInited) return;
  _cardNameTypeaheadInited = true;

  attachTypeahead(el.manualName, {
    listId: "name-typeahead-list",
    getMatches: q => {
      if (!window.__POS_TEST_MODE && el.btnInStockToggle?.classList.contains("active") && app.inventory.size > 0) {
        return [];
      }
      return getInventoryCardNameMatches(q, {
        setInput:    el.manualSet,
        numInput:    el.manualNum,
        condInput:   el.manualCond,
        foilInput:   el.manualFoil,
        inStockOnly: el.btnInStockToggle.classList.contains("active"),
      });
    },
    renderItem: renderCardNameItem,
    getValue:   itemEl => itemEl.dataset.name,
    onPick:     () => el.manualForm?.requestSubmit(),
    getEmptyHint: () => !el.btnInStockToggle.classList.contains("active")
      ? "Not in local inventory — press Enter to search TCGplayer catalog"
      : null,
  });
}

export function initVerifyTypeahead({ getPlId = () => app.productLineId } = {}) {
  if (_verifyTypeaheadInited) return;
  if (!el.verifyName && !el.verifySet) return;
  _verifyTypeaheadInited = true;

  if (el.verifySet) {
    attachTypeahead(el.verifySet, {
      listId:     "verify-set-typeahead-list",
      getMatches: q => getSetMatches(q, getPlId()),
      renderItem: (s, i) => renderSetItem(s, i, getPlId()),
      getValue:   itemEl => itemEl.dataset.code,
    });
  }
  if (el.verifyName) {
    attachTypeahead(el.verifyName, {
      listId:     "verify-name-typeahead-list",
      getMatches: q => getInventoryCardNameMatches(q, {
        setInput:    el.verifySet,
        numInput:    el.verifyNum,
        inStockOnly: false,
        plId:        getPlId(),
      }),
      renderItem: renderCardNameItem,
      getValue:   itemEl => itemEl.dataset.name,
      onPick:     () => el.verifyForm?.requestSubmit(),
      getEmptyHint: () => "Not in local inventory — press Enter to search TCGplayer catalog",
    });
  }
}

export function initPriceCheckTypeahead({ onPickName = null, getPlId = () => app.productLineId } = {}) {
  if (_pcTypeaheadInited) return;
  if (!el.pcName && !el.pcSet) return;
  _pcTypeaheadInited = true;

  if (el.pcSet) {
    attachTypeahead(el.pcSet, {
      listId:     "pc-set-typeahead-list",
      getMatches: q => getSetMatches(q, getPlId()),
      renderItem: (s, i) => renderSetItem(s, i, getPlId()),
      getValue:   itemEl => itemEl.dataset.code,
    });
  }
  if (el.pcName) {
    attachTypeahead(el.pcName, {
      listId: "pc-name-typeahead-list",
      getMatches: q => getInventoryCardNameMatches(q, {
        setInput:    el.pcSet,
        numInput:    el.pcNum,
        inStockOnly: false,
        plId:        getPlId(),
      }),
      renderItem: renderCardNameItem,
      getValue:   itemEl => itemEl.dataset.name,
      onPick:     onPickName,
    });
  }
}
