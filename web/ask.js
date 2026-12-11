// 말로 묻기 화면 (F-25): 조건 패널 맨 위 구역(켜기 스위치·질문 칸·[묻기])과 결과 위 안내 상자.
// 글·판정·합치기는 askdata.js가 만든다. 패널에 넣고 계산하는 일은 app.js가 넘긴 fill이 한다
// (app.js를 import하지 않는다, saved.js와 같은 꼴). 서버에서 온 글은 textContent로만 넣는다.
// 질문 글은 주소·저장소·로그에 남기지 않는다. 저장소에는 스위치(ask-enabled)만 쓴다.

import {
  ASK_BUSY_LABEL,
  ASK_BUSY_STATUS,
  ASK_EMPTY,
  ASK_ENABLED_KEY,
  ASK_INVALID,
  ASK_LABEL,
  askBody,
  askGate,
  askSummary,
  mergeAsk,
  readAskEnabled,
  readAskReply,
  readAskStatus,
  writeAskEnabled,
} from "./askdata.js";
import { todayKst } from "./conditions.js";
import { alertBox, h } from "./dom.js";

const $ = (id) => document.getElementById(id);

/**
 * enabled: 스위치. status: "loading"(GET /api/ask 답 전) | "failed" | { available, backend }.
 * asking: POST /api/ask를 기다리는 중. composing: 한글 조합 중에 Enter를 눌러 조합이 끝나면 묻는다.
 */
const ask = { enabled: false, status: "loading", asking: false, composing: false };

/**
 * app.js가 넘긴 콜백: cond()는 지금 조건, fill(cond, { replaceSymbols, note })는 패널에 넣고 검사를
 * 통과하면 계산을 시작하고 true, setStatus(text)는 계산하기 아래 상태 줄, busy()는 계산 중인지,
 * refresh()는 계산하기 잠금과 상태 줄을 다시 맞춘다.
 */
const app = {
  cond: () => null,
  fill: () => false,
  setStatus: () => {},
  busy: () => false,
  refresh: () => {},
};

/** 브라우저 저장소. 사생활 보호 모드 등에서는 localStorage를 읽기만 해도 던질 수 있다. */
function storage() {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

/** 구역을 엮고, 스위치를 읽고, 스위치와 상관없이 GET /api/ask를 한 번 부른다 (AI로는 아무것도 가지 않는다). */
export function initAsk({ cond, fill, setStatus, busy, refresh }) {
  Object.assign(app, { cond, fill, setStatus, busy, refresh });
  ask.enabled = readAskEnabled(storage());
  $("ask-switch").addEventListener("click", toggle);
  const input = $("ask-q");
  input.addEventListener("keydown", onKey);
  // 조합을 새로 시작하면 지난 Enter의 기다림은 버린다 (묻지 않은 채 남아 있다 저절로 묻지 않게)
  input.addEventListener("compositionstart", () => {
    ask.composing = false;
  });
  input.addEventListener("compositionend", () => {
    if (!ask.composing) return;
    ask.composing = false;
    submit();
  });
  $("ask-go").addEventListener("click", () => submit());
  // 다른 탭에서 스위치를 바꾸면 따라간다 (한 탭에서 끄면 열린 다른 탭에서도 보내지 않게)
  window.addEventListener("storage", (event) => {
    if (event.key !== ASK_ENABLED_KEY && event.key !== null) return;
    const enabled = readAskEnabled(storage());
    if (enabled === ask.enabled) return;
    ask.enabled = enabled;
    setMessage([]);
    render();
  });
  render();
  loadStatus();
}

/** 묻는 중인가 (app.js가 계산하기 잠금·계산·서랍에 쓴다). */
export function asking() {
  return ask.asking;
}

/** 계산 중 상태가 바뀌면 [묻기] 잠금을 다시 맞춘다 (app.js setLoading이 부른다). */
export function syncAsk() {
  render();
}

/** 계산을 시작하면 질문 칸 아래 글을 지운다. 지난 질문의 글이 새 결과와 섞여 보이지 않게 한다. */
export function clearAskMessage() {
  setMessage([]);
}

/**
 * 결과 위 파랑 상자 (F-10 info): 굵은 "질문을 이렇게 이해했습니다:"와 글, 그 아래 서버 안내 목록.
 * note = { title, detail, notices }. 말로 물어 나온 결과에만 붙는다.
 */
export function askBox(note) {
  const list = note.notices.length
    ? h(
        "ul",
        { class: "ask-notices", role: "list" },
        ...note.notices.map((text) => h("li", { text })),
      )
    : null;
  return alertBox("info", { title: note.title, detail: note.detail }, list);
}

async function getJson(url, init) {
  try {
    const response = await fetch(url, init);
    return { status: response.status, json: await response.json().catch(() => null) };
  } catch {
    return null;
  }
}

async function loadStatus() {
  ask.status = readAskStatus(await getJson("/api/ask")) ?? "failed";
  render();
}

function render() {
  const { locked, hint } = askGate(ask.enabled, ask.status);
  const sw = $("ask-switch");
  sw.setAttribute("aria-checked", String(ask.enabled));
  sw.disabled = ask.asking;
  $("ask-q").disabled = locked || ask.asking;
  const go = $("ask-go");
  go.disabled = locked || ask.asking || app.busy();
  go.textContent = ask.asking ? ASK_BUSY_LABEL : ASK_LABEL;
  $("ask-hint").textContent = hint;
  $("ask-hint").hidden = !hint;
}

/** 질문 칸 아래 글 (role="alert"). 줄마다 문단이고, 빈 목록이면 지운다. */
function setMessage(lines) {
  $("ask-msg").replaceChildren(...lines.map((text) => h("p", { text })));
}

function toggle() {
  if (ask.asking) return;
  ask.enabled = !ask.enabled;
  writeAskEnabled(storage(), ask.enabled); // 쓰지 못해도 이 화면에서는 바뀐다
  setMessage([]);
  render();
}

/**
 * 질문 칸(여러 줄 textarea, #132)의 Enter는 [묻기]이고 줄을 바꾸지 않는다. Shift+Enter는 줄바꿈이라
 * 그대로 두고, Ctrl·Alt·Meta+Enter는 아무것도 하지 않는다.
 */
function onKey(event) {
  if (event.key !== "Enter" || event.shiftKey) return;
  event.preventDefault();
  if (event.altKey || event.ctrlKey || event.metaKey) return;
  // 한글 조합 중 Enter는 조합을 끝낸 뒤(compositionend) 한 번 묻는다. 맥 사파리처럼
  // compositionend가 먼저 오면 이 keydown은 isComposing false·keyCode 229이니 바로 묻는다
  if (event.isComposing) {
    ask.composing = true;
    return;
  }
  submit();
}

/** 잠긴 칸에서 body로 빠진 포커스를 되돌린다 (계산하기의 setLoading과 같은 생각). */
let focusBeforeAsking = null;

function setAsking(on) {
  ask.asking = on;
  if (on) focusBeforeAsking = document.activeElement;
  render();
  // 계산하기 잠금과 상태 줄을 맞춘다. 묻는 중 글은 그 뒤에 써야 검사 글 지우기에 지워지지 않는다
  if (on) {
    app.refresh();
    app.setStatus(ASK_BUSY_STATUS);
  } else {
    app.setStatus("");
    app.refresh();
  }
  if (!on) {
    const lost = !document.activeElement || document.activeElement === document.body;
    const back = focusBeforeAsking;
    if (lost && back && back !== document.body && back.isConnected && !back.disabled) {
      back.focus({ preventScroll: true });
    }
    focusBeforeAsking = null;
  }
}

async function submit() {
  ask.composing = false;
  if (ask.asking || app.busy() || askGate(ask.enabled, ask.status).locked) return;
  const question = $("ask-q").value.trim();
  if (!question) {
    setMessage([ASK_EMPTY]);
    return;
  }
  setMessage([]);
  setAsking(true);
  const reply = await getJson("/api/ask", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(askBody(question, app.cond())),
  });
  setAsking(false);
  const answer = readAskReply(reply);
  if (!answer.filled) {
    setMessage(answer.lines);
    return;
  }
  const merged = mergeAsk(app.cond(), answer.conditions, todayKst());
  const note = { ...askSummary(answer.conditions, merged), notices: answer.notices };
  const replaceSymbols = Array.isArray(answer.conditions.symbols);
  if (!app.fill(merged, { replaceSymbols, note })) setMessage([ASK_INVALID, ...answer.notices]);
}
