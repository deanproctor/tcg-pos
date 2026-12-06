/**
 * typeahead.js — reusable accessible dropdown typeahead + set-code & card-name bindings.
 */
import { numMatches } from "../api/httpHelpers.js";
import { app, el, esc } from "./posState.js";

const _TYPEAHEAD_SKIP_TYPES = new Set(["token", "memorabilia", "minigame"]);
let _setTypeaheadInited      = false;
let _cardNameTypeaheadInited = false;

/**
 * Shared dropdown typeahead controller (eliminates duplicated keyboard/focus/pick
 * plumbing between the Set Code and Card Name inputs).
 */
function attachTypeahead(input, { listId, getMatches, renderItem, getValue }) {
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

  const show = matches => {
    activeIdx = -1;
    list.innerHTML = matches.slice(0, 10).map((item, i) => renderItem(item, i)).join("");
    list.hidden = matches.length === 0;
  };
  const pick = val => {
    input.value = val;
    list.hidden = true;
    activeIdx   = -1;
    picking = true;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    picking = false;
  };
  const highlight = idx => {
    [...list.querySelectorAll(".set-typeahead-item")].forEach((itemEl, i) =>
      itemEl.classList.toggle("set-typeahead-item--active", i === idx)
    );
  };

  input.addEventListener("input", () => {
    if (picking) return;
    const q = input.value.trim().toLowerCase();
    show(q ? getMatches(q) : []);
  });
  input.addEventListener("keydown", e => {
    if (list.hidden) return;
    const items = list.querySelectorAll(".set-typeahead-item");
    if      (e.key === "ArrowDown") { e.preventDefault(); activeIdx = Math.min(activeIdx + 1, items.length - 1); highlight(activeIdx); }
    else if (e.key === "ArrowUp")   { e.preventDefault(); activeIdx = Math.max(activeIdx - 1, 0); highlight(activeIdx); }
    else if (e.key === "Enter" && activeIdx >= 0) { e.preventDefault(); pick(getValue(items[activeIdx])); }
    else if (e.key === "Escape")    { list.hidden = true; }
  });
  input.addEventListener("blur", () => setTimeout(() => { list.hidden = true; }, 150));
  list.addEventListener("mousedown", e => {
    const itemEl = e.target.closest(".set-typeahead-item");
    if (itemEl) { e.preventDefault(); pick(getValue(itemEl)); }
  });
}

function getSetTypeaheadCandidates() {
  if (app.productLineId === 1 && app.scryfallSets.length) {
    return app.scryfallSets
      .filter(s => !_TYPEAHEAD_SKIP_TYPES.has(s.type))
      .sort((a, b) => {
        const rank = t => t === "expansion" ? 0 : t === "core" ? 1 : t === "masters" ? 2 : 3;
        const dr = rank(a.type) - rank(b.type);
        return dr !== 0 ? dr : a.name.localeCompare(b.name);
      });
  }
  const byCode = new Map();
  const plLow  = app.activeConfig.productLineName.toLowerCase();
  if (app.inventory?.nameIndex) {
    for (const entries of app.inventory.nameIndex.values()) {
      for (const e of entries) {
        if (e.productLine && e.productLine.toLowerCase() !== plLow) continue;
        const code = (e._tcgSetCode || e._setCode || "").toUpperCase();
        if (code && !byCode.has(code)) byCode.set(code, { code, name: e.setName || code });
      }
    }
  }
  return [...byCode.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export function initSetTypeahead() {
  if (!el.manualSet || _setTypeaheadInited) return;
  _setTypeaheadInited = true;

  attachTypeahead(el.manualSet, {
    listId: "set-typeahead-list",
    getMatches: q => {
      if (!app.activeConfig.showSetCode) return [];
      return getSetTypeaheadCandidates().filter(s =>
        s.code.toLowerCase().startsWith(q) || s.name.toLowerCase().includes(q)
      );
    },
    renderItem: (s, i) =>
      `<li class="set-typeahead-item" data-idx="${i}" data-code="${esc(s.code)}" role="option">` +
        `<span class="sta-code">${esc(s.code)}</span>` +
        `<span class="sta-name">${esc(s.name)}</span>` +
      `</li>`,
    getValue: itemEl => itemEl.dataset.code,
  });
}

export function initCardNameTypeahead() {
  if (!el.manualName || _cardNameTypeaheadInited) return;
  _cardNameTypeaheadInited = true;

  attachTypeahead(el.manualName, {
    listId: "name-typeahead-list",
    getMatches: q => {
      if (!app.inventory?.nameIndex) return [];
      const plQ       = app.activeConfig.productLineName.trim().toLowerCase();
      const inStockOn = el.btnInStockToggle.classList.contains("active");
      const setCode   = el.manualSet.value.trim().toUpperCase();
      const setNameQ  = (app.productLineId === 1 && setCode) ? (app.setNameByCode.get(setCode) || "").toLowerCase() : "";
      const rawNum    = el.manualNum.value.trim();
      const condQ     = inStockOn ? el.manualCond.value.trim().toLowerCase() : "";
      const foilQ     = (inStockOn && app.activeConfig.showFoilSelect !== false) ? el.manualFoil.value.trim().toLowerCase() : "";

      const prefixHits = [], wordHits = [], subHits = [];
      for (const [nameLower, entries] of app.inventory.nameIndex) {
        const pos = nameLower.indexOf(q);
        if (pos < 0) continue;

        const hasMatch = entries.some(e => {
          if (inStockOn && e.qty <= 0) return false;
          if (plQ && e.productLine && e.productLine.toLowerCase() !== plQ) return false;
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
        if (!hasMatch) continue;

        const disp = entries[0].cardName;
        if (pos === 0)                                 prefixHits.push(disp);
        else if (/\s|-|\/|'/.test(nameLower[pos - 1])) wordHits.push(disp);
        else                                           subHits.push(disp);
      }

      prefixHits.sort((a, b) => a.localeCompare(b));
      wordHits.sort((a, b) => a.localeCompare(b));
      subHits.sort((a, b) => a.localeCompare(b));
      return [...prefixHits, ...wordHits, ...subHits];
    },
    renderItem: (name, i) =>
      `<li class="set-typeahead-item" data-idx="${i}" data-name="${esc(name)}" role="option">` +
        `<span class="sta-name" style="color:var(--text)">${esc(name)}</span>` +
      `</li>`,
    getValue: itemEl => itemEl.dataset.name,
  });
}
