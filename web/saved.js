// 저장한 조건 화면 (F-21): 결과 머리의 [조건 저장]과 그 패널, 머리의 [저장한 조건 N]과 서랍.
// 서랍 줄의 체크로 2개를 골라 [고른 2개 비교]를 누르면 나란히 비교를 연다 (F-21 2/4).
// 저장 형식·검사·고르기·글은 saveddata.js가 만든다. 계산은 app.js가 넘긴 load(cond), 비교는
// compare(items)가 한다 (app.js·compare.js를 import하지 않는다). 패널과 서랍은 CSV 옵션 패널과 같은 대화 상자 규칙을 따른다:
// 열면 첫 컨트롤에 포커스, Esc·[취소]·저장 성공은 닫고 연 버튼으로 포커스, 바깥을 누르거나 Tab으로
// 벗어나면 닫기만 한다.

import { COMPARE_BUTTON } from "./comparedata.js";
import { h, icon } from "./dom.js";
import {
  DRAWER_NOTE,
  EMPTY_SAVED,
  LOAD_BUSY,
  MAX_NAME,
  MAX_PICK,
  NO_NOTICE,
  PICK_LIMIT,
  SAVED_DONE,
  SAVED_KEY,
  SAVE_NOTE,
  addSaved,
  defaultName,
  noticeAfterRead,
  noticeAfterWrite,
  picksForCompare,
  prunePicks,
  readSaved,
  removeSaved,
  renameSaved,
  savedCond,
  savedItem,
  savedRow,
  togglePick,
  updateSaved,
} from "./saveddata.js";

/** 책갈피 아이콘 (시안 v2: 머리 [저장한 조건 N]과 결과 머리 [조건 저장]이 같이 쓴다). */
const BOOKMARK_ICON = ["M6 4h12v17l-6-4-6 4z"];
const SAVE_LABEL = "조건 저장";

const $ = (id) => document.getElementById(id);

/** 브라우저 저장소. 사생활 보호 모드 등에서는 localStorage를 읽기만 해도 던질 수 있다. */
function storage() {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

/**
 * app.js가 넘긴 콜백: load(cond)는 폼에 넣고 계산한다, busy()는 계산 중인지(폼 계산이나 비교 계산),
 * compare(items)는 고른 두 조건 [{name, query}, …]으로 나란히 비교를 연다.
 */
const app = { load: () => {}, busy: () => false, compare: () => {} };

/**
 * 서랍 상태. menu는 메뉴를 연 줄, confirm은 [지우기]를 한 번 누른 줄, renaming은 이름을 바꾸는 줄의
 * query다. notice는 서랍 알림 두 칸 {storage, action}이다 (saveddata.js NO_NOTICE): storage는 저장소를
 * 쓸 수 없다는 알림, action은 방금 누른 것의 답이다. 한 칸에 담으면 서로 지운다 (이슈 #98).
 */
const drawer = {
  open: false,
  items: [],
  menu: null,
  confirm: null,
  renaming: null,
  notice: NO_NOTICE,
};

/** renderDrawer에 넘기면 포커스를 서랍 자체로 보낸다 (다 지웠을 때, 비교를 열지 못했을 때). */
const TO_DRAWER = Symbol("서랍");

/**
 * 비교에 고른 조건의 query (2개까지). 서랍을 닫아도 남고 새로고침하면 없어진다 (저장하지 않는다,
 * 결정 보드 d92). 목록을 다시 읽거나 지울 때 목록에 없는 것은 뺀다.
 */
let picked = [];

/**
 * 서랍의 고정 부분: 다시 그리는 본문, 알림 두 줄(위가 방금 누른 것의 답, 아래가 저장소), 안내. 알림
 * 줄(role="alert")은 처음 한 번만 만들고 글이 바뀔 때만 고친다. 다시 그릴 때마다 새로 만들면 메뉴를
 * 열고 닫을 때마다 같은 알림을 또 읽는다.
 */
let parts = null;

function drawerParts() {
  if (!parts) {
    const alert = () => h("p", { class: "saved-error", role: "alert", hidden: true });
    parts = { body: h("div", { class: "saved-body" }), action: alert(), storage: alert() };
    const note = h("p", { class: "saved-note", text: DRAWER_NOTE });
    $("saved-drawer").replaceChildren(parts.body, parts.action, parts.storage, note);
  }
  return parts;
}

/** 알림 두 줄을 drawer.notice에 맞춘다. 글이 같은 줄은 건드리지 않는다 (같은 알림을 또 읽지 않게). */
function paintNotice() {
  const shown = drawerParts();
  for (const key of ["action", "storage"]) {
    const text = drawer.notice[key];
    if (shown[key].textContent !== text) shown[key].textContent = text;
    shown[key].hidden = !text;
  }
}

/** [고른 2개 비교]는 정확히 2개를 골랐을 때만 누를 수 있다. 목록이 비어 버튼이 없으면 건너뛴다. */
function paintCompareButton() {
  const button = $("saved-drawer").querySelector(".saved-compare");
  if (button) button.disabled = picked.length !== MAX_PICK;
}

/** 방금 누른 것의 답을 적는다 (""면 지운다). 저장소 알림은 그대로 둔다. */
function setAction(text) {
  drawer.notice = { ...drawer.notice, action: text };
}

function setCount(n) {
  $("saved-count").textContent = String(n);
}

/** 머리 버튼 개수를 저장소에서 다시 센다. 읽지 못하면 0. */
function refreshCount() {
  setCount(readSaved(storage()).items.length);
}

// ---------- 머리 [저장한 조건 N]과 서랍 ----------

/** 머리 버튼과 서랍을 엮고 처음 개수를 읽는다. */
export function initSaved({ load, busy, compare }) {
  app.load = load;
  app.busy = busy;
  app.compare = compare;
  const button = $("saved-open");
  const wrap = button.parentElement;
  button.prepend(icon(BOOKMARK_ICON));
  button.addEventListener("click", () => setDrawer(!drawer.open, { focus: true }));
  wrap.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || !drawer.open) return;
    event.stopPropagation();
    setDrawer(false, { focus: true });
  });
  // Tab으로 서랍 밖에 나가면 닫는다. relatedTarget이 없으면(창 밖, 누름) 그대로 둔다
  wrap.addEventListener("focusout", (event) => {
    if (drawer.open && event.relatedTarget && !wrap.contains(event.relatedTarget)) setDrawer(false);
  });
  // 다른 탭에서 저장하거나 지우면 개수를 맞추고, 서랍이 열려 있으면 목록도 다시 그린다
  window.addEventListener("storage", (event) => {
    if (event.key === SAVED_KEY || event.key === null) syncDrawer();
  });
  refreshCount();
}

/**
 * 다른 탭에서 바뀐 목록을 맞춘다. 서랍이 닫혀 있거나 이름을 바꾸는 중이면 개수만 맞춘다 (이름 바꾸기는
 * 저장하거나 취소할 때 저장소를 다시 읽어 그린다). 메뉴·확인을 연 줄이 없어졌으면 닫는다.
 */
function syncDrawer() {
  if (!drawer.open || drawer.renaming) {
    refreshCount();
    return;
  }
  reloadDrawer();
  const has = (query) => drawer.items.some((item) => item.query === query);
  if (!has(drawer.menu)) drawer.menu = null;
  if (!has(drawer.confirm)) drawer.confirm = null;
  renderDrawer();
}

/**
 * 저장소에서 목록을 다시 읽어 서랍 상태와 머리 개수에 넣는다. 없어진 조건은 고른 것에서 뺀다. 알림은
 * base의 동작 알림을 두고 저장소 칸만 읽기 결과로 맞춘다 (다른 탭이 저장해도 떠 있던 알림이 남는다).
 */
function reloadDrawer(base = drawer.notice) {
  const read = readSaved(storage());
  drawer.items = read.items;
  drawer.notice = noticeAfterRead(base, read);
  picked = prunePicks(picked, drawer.items);
  setCount(read.items.length);
}

function outside(event) {
  if (!$("saved-open").parentElement.contains(event.target)) setDrawer(false);
}

function setDrawer(next, { focus = false } = {}) {
  if (drawer.open === next) return;
  drawer.open = next;
  const panel = $("saved-drawer");
  const button = $("saved-open");
  panel.hidden = !next;
  button.setAttribute("aria-expanded", String(next));
  if (next) {
    // 열 때마다 저장소를 다시 읽는다 (다른 탭에서 바꿨을 수 있다). 지난번 알림은 남기지 않는다
    Object.assign(drawer, { menu: null, confirm: null, renaming: null });
    reloadDrawer(NO_NOTICE);
    renderDrawer();
    document.addEventListener("pointerdown", outside);
    (panel.querySelector(".saved-main") ?? panel).focus();
  } else {
    drawer.renaming = null;
    document.removeEventListener("pointerdown", outside);
    if (focus) button.focus();
  }
}

/**
 * 서랍을 다시 그린다. focusKey가 TO_DRAWER면 서랍으로, 글이면 그 data-focus 요소로, 없으면 지금 포커스
 * 자리로 돌아간다.
 */
function renderDrawer(focusKey) {
  const panel = $("saved-drawer");
  const active = document.activeElement;
  const key = focusKey ?? (panel.contains(active) ? active.dataset.focus : undefined);
  const now = Date.now();
  const n = drawer.items.length;
  const rows = drawer.items.map((item, i) => row(savedRow(item, now), i));
  // 저장소를 읽지 못했으면 "없습니다" 대신 저장소 알림 줄의 이유만 보인다
  const empty = drawer.notice.storage ? null : h("p", { class: "saved-empty", text: EMPTY_SAVED });
  const head = h(
    "div",
    { class: "saved-head" },
    "저장한 조건 ",
    h("span", { class: "mono", text: n }),
    "개",
  );
  // 시안 v2: 머리 줄 오른쪽 채운 주 버튼. 2개를 골랐을 때만 누를 수 있다 (결정 보드 d92)
  const compare = n
    ? h("button", {
        type: "button",
        class: "primary saved-compare",
        "data-focus": "compare",
        disabled: picked.length !== MAX_PICK,
        onclick: startCompare,
        text: COMPARE_BUTTON,
      })
    : null;
  drawerParts().body.replaceChildren(
    h("div", { class: "saved-head-row" }, head, compare),
    n ? h("ul", { class: "saved-list" }, ...rows) : empty,
  );
  paintNotice();
  if (!key) return;
  const target =
    key === TO_DRAWER ? null : panel.querySelector(`[data-focus="${CSS.escape(key)}"]`);
  // 서랍으로 보내라고 했거나, 포커스가 있던 줄이 없어졌거나(다른 탭) 그 버튼이 잠겼으면 서랍으로 옮긴다
  if (!target || target.disabled) {
    panel.focus();
    return;
  }
  target.focus();
  if (target.tagName === "INPUT") target.select();
}

/**
 * 서랍 줄: 왼쪽 비교 고르기 체크, 본문 버튼(누르면 계산), 오른쪽 ⋯ 메뉴 버튼, 펼친 메뉴
 * ([이름 바꾸기] [지우기]). 체크는 본문 밖이라 이름을 바꾸는 중에도 남는다.
 */
function row(view, index) {
  const { query, best } = view;
  const chosen = picked.includes(query);
  // 24px 칸 전체를 label로 감싸 누르는 자리를 넓힌다. 이름은 화면에 안 보이는 글로 단다
  const check = h("input", {
    type: "checkbox",
    class: "saved-check",
    "data-focus": `pick:${query}`,
    checked: chosen,
  });
  check.addEventListener("change", () => onPick(query, check));
  const pick = h(
    "label",
    { class: "saved-pick" },
    check,
    h("span", { class: "sr", text: `${view.name} 비교에 고르기` }),
  );
  const menuId = `saved-menu-${index}`;
  const menuOpen = drawer.menu === query;
  const body =
    drawer.renaming === query
      ? renameForm(view, index)
      : h(
          "button",
          {
            type: "button",
            class: "saved-main",
            "data-focus": `main:${query}`,
            onclick: () => openItem(query),
          },
          h(
            "span",
            { class: "saved-text" },
            h("span", { class: "saved-name", text: view.name }),
            h("span", { class: "saved-line", text: view.line }),
          ),
          h(
            "span",
            { class: "saved-side" },
            best ? h("span", { class: `saved-best mono ${best.tone}`, text: best.text }) : null,
            view.date ? h("span", { class: "saved-date", text: view.date }) : null,
          ),
        );
  const menuButton = h("button", {
    type: "button",
    class: "saved-more",
    "data-focus": `menu:${query}`,
    "aria-label": `${view.name} 메뉴`,
    "aria-expanded": String(menuOpen),
    "aria-controls": menuId,
    onclick: () => toggleMenu(query),
    text: "⋯",
  });
  const confirming = drawer.confirm === query;
  const menu = h(
    "div",
    { class: "saved-menu", id: menuId, hidden: !menuOpen },
    h("button", {
      type: "button",
      class: "ghost",
      "data-focus": `rename:${query}`,
      onclick: () => startRename(query),
      text: "이름 바꾸기",
    }),
    h("button", {
      type: "button",
      class: confirming ? "ghost saved-danger" : "ghost",
      "data-focus": `remove:${query}`,
      onclick: () => remove(query, index),
      text: confirming ? "지우기 확인" : "지우기",
    }),
  );
  return h(
    "li",
    { class: chosen ? "saved-row picked" : "saved-row" },
    h("div", { class: "saved-top" }, pick, body, menuButton),
    menu,
  );
}

/**
 * 이름 바꾸기 칸 (그 줄 자리). Enter는 저장, Esc는 취소. 저장하지 않고 다른 메뉴·줄을 누르거나 서랍을
 * 닫아도 취소다 (칸을 벗어날 때 바로 다시 그리면 옮겨 가던 버튼이 바뀌어 그 누름이 사라진다).
 */
function renameForm(view, index) {
  const id = `saved-rename-${index}`;
  const input = h("input", {
    id,
    type: "text",
    class: "field saved-rename",
    value: view.name,
    maxlength: MAX_NAME,
    autocomplete: "off",
    "data-focus": `rename-input:${view.query}`,
  });
  input.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    event.stopPropagation(); // 서랍은 닫지 않는다
    reloadDrawer(); // 이름을 바꾸는 동안 다른 탭에서 바뀐 목록을 맞춘다
    endRename(view.query);
  });
  const form = h(
    "form",
    { class: "saved-rename-form" },
    h("label", { class: "sr", for: id, text: `${view.name} 새 이름` }),
    input,
  );
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    commit(updateSaved(storage(), (items) => renameSaved(items, view.query, input.value)));
    endRename(view.query);
  });
  return form;
}

function openItem(query) {
  if (app.busy()) {
    setAction(LOAD_BUSY);
    renderDrawer(`main:${query}`);
    return;
  }
  // 먼저 닫고 포커스를 머리 버튼으로 돌린다. 계산 중 잠금이 숨은 줄 버튼을 포커스로 기억하지 않게
  setDrawer(false, { focus: true });
  app.load(savedCond(query));
}

/**
 * 체크를 바꾼다. 서랍을 다시 그리지 않고 그 줄·버튼·알림만 고친다 (이름을 바꾸던 칸의 글과 포커스를
 * 지키려고). 이미 2개면 체크를 되돌리고 알린다 (먼저 고른 것을 저절로 풀지 않는다, 결정 보드 d91).
 */
function onPick(query, box) {
  const { picked: next, refused } = togglePick(picked, query);
  if (refused) {
    box.checked = false;
    setAction(PICK_LIMIT);
  } else {
    picked = next;
    setAction("");
    box.closest(".saved-row").classList.toggle("picked", picked.includes(query));
  }
  paintNotice();
  paintCompareButton();
}

/**
 * [고른 2개 비교]: 계산 중이면 알리기만 한다. 아니면 저장소를 다시 읽어(이름을 바꾸는 동안 다른 탭에서
 * 지웠을 수 있다) 고른 두 조건을 서랍 목록 순서로 넘긴다. 포커스는 비교 화면이 옮긴다. 고른 것이
 * 지워져 열지 못하면 까닭(PICK_GONE)을 알리고 포커스를 서랍으로 보낸다 (버튼은 잠긴다).
 */
function startCompare() {
  if (app.busy()) {
    setAction(LOAD_BUSY);
    paintNotice();
    return;
  }
  const read = readSaved(storage());
  // 고른 것을 먼저 빼면(reloadDrawer) 지워진 것이 있었는지 알 수 없어 picksForCompare가 판정한다
  const result = picksForCompare(read, picked);
  drawer.items = read.items;
  drawer.notice = { ...noticeAfterRead(drawer.notice, read), action: result.action };
  picked = result.picked;
  setCount(read.items.length);
  if (!result.items) {
    drawer.renaming = null;
    renderDrawer(TO_DRAWER);
    return;
  }
  setDrawer(false);
  app.compare(result.items.map(({ name, query }) => ({ name, query })));
}

function toggleMenu(query) {
  setAction(""); // "계산하는 중입니다" 같은 지난 알림이 남지 않게
  drawer.menu = drawer.menu === query ? null : query;
  drawer.confirm = null;
  drawer.renaming = null;
  renderDrawer(`menu:${query}`);
}

function startRename(query) {
  setAction("");
  drawer.renaming = query;
  drawer.menu = null;
  drawer.confirm = null;
  renderDrawer(`rename-input:${query}`);
}

function endRename(query) {
  drawer.renaming = null;
  renderDrawer(`menu:${query}`);
}

/** 지우기: 처음 누르면 "지우기 확인"으로 바꾸고, 한 번 더 누르면 지운다. 지운 뒤 포커스는 다음 줄. */
function remove(query, index) {
  if (drawer.confirm !== query) {
    setAction("");
    drawer.confirm = query;
    renderDrawer(`remove:${query}`);
    return;
  }
  const ok = commit(updateSaved(storage(), (items) => removeSaved(items, query)));
  drawer.menu = null;
  drawer.confirm = null;
  drawer.renaming = null;
  if (!ok) {
    renderDrawer(`menu:${query}`);
    return;
  }
  // 포커스는 다음 줄, 없으면 앞 줄, 다 지웠으면 서랍
  const next = drawer.items[index] ?? drawer.items[index - 1];
  renderDrawer(next ? `main:${next.query}` : TO_DRAWER);
}

/**
 * 바꾼 결과를 서랍에 반영한다. 실패하면 알림 줄에 이유를 적고(저장소를 쓸 수 없으면 저장소 줄, 공간이
 * 차면 동작 줄) 저장소에 있는 목록을 그린다.
 */
function commit(result) {
  drawer.items = result.items;
  drawer.notice = noticeAfterWrite(result);
  picked = prunePicks(picked, drawer.items);
  setCount(result.items.length);
  return result.ok;
}

// ---------- 결과 머리 [조건 저장] ----------

/**
 * 결과 머리의 [조건 저장]과 이름 패널 (role="dialog"). data는 응답 {params, results}, shown은 그 결과를
 * 계산한 조건(resultView.shown)이다. 저장하는 것은 폼 값이 아니라 이 조건이다 (링크 복사와 같다).
 */
export function saveButton(data, shown) {
  let open = false;
  let timer = 0;
  const label = h("span", { text: SAVE_LABEL });
  const button = h(
    "button",
    {
      type: "button",
      class: "ghost",
      "aria-expanded": "false",
      "aria-controls": "saved-save",
      "aria-haspopup": "dialog",
    },
    icon(BOOKMARK_ICON),
    label,
  );
  const input = h("input", {
    id: "saved-name",
    type: "text",
    class: "field",
    maxlength: MAX_NAME,
    autocomplete: "off",
  });
  const error = h("p", { class: "saved-error", role: "alert", hidden: true });
  const cancel = h("button", { type: "button", class: "ghost", text: "취소" });
  const form = h(
    "form",
    { class: "saved-form" },
    h("label", { class: "saved-label", for: "saved-name", text: "이름" }),
    input,
    h("p", { class: "saved-note", text: SAVE_NOTE }),
    error,
    h(
      "div",
      { class: "saved-actions" },
      cancel,
      h("button", { type: "submit", class: "primary saved-submit", text: "저장" }),
    ),
  );
  const panel = h(
    "div",
    {
      id: "saved-save",
      class: "saved-pop",
      role: "dialog",
      "aria-label": SAVE_LABEL,
      hidden: true,
    },
    h("div", { class: "saved-pop-title", "aria-hidden": "true", text: SAVE_LABEL }),
    form,
  );
  const node = h("div", { class: "saved-save-wrap" }, button, panel);

  const showError = (text) => {
    error.textContent = text ?? "";
    error.hidden = !text;
  };
  const outsidePanel = (event) => {
    if (!node.isConnected) document.removeEventListener("pointerdown", outsidePanel);
    else if (!node.contains(event.target)) setOpen(false);
  };
  function setOpen(next, { focus = false } = {}) {
    if (open === next) return;
    open = next;
    panel.hidden = !open;
    button.setAttribute("aria-expanded", String(open));
    if (open) {
      showError(null);
      input.value = defaultName(data);
      document.addEventListener("pointerdown", outsidePanel);
      input.focus();
      input.select();
    } else {
      document.removeEventListener("pointerdown", outsidePanel);
      if (focus) button.focus();
    }
  }

  button.addEventListener("click", () => setOpen(!open, { focus: true }));
  cancel.addEventListener("click", () => setOpen(false, { focus: true }));
  node.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || !open) return;
    event.stopPropagation();
    setOpen(false, { focus: true });
  });
  node.addEventListener("focusout", (event) => {
    if (open && event.relatedTarget && !node.contains(event.relatedTarget)) setOpen(false);
  });
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const item = savedItem({ name: input.value, cond: shown, data, now: Date.now() });
    const result = updateSaved(storage(), (items) => addSaved(items, item));
    if (!result.ok) {
      showError(result.reason);
      return;
    }
    setCount(result.items.length);
    setOpen(false, { focus: true });
    label.textContent = SAVED_DONE;
    clearTimeout(timer);
    timer = setTimeout(() => (label.textContent = SAVE_LABEL), 2000);
  });
  return node;
}
