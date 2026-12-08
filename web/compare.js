// 나란히 비교 화면 (F-21 2/4): 서랍에서 고른 두 조건을 따로 계산해 칸 둘에 나란히 그린다.
// 글·요청 본문·색 자리·칸 상태는 comparedata.js가 만든다. 카드·알림·고정 안내·요청·결과 가리기는
// app.js가 initCompare로 넘긴 콜백을 쓴다 (app.js와 saved.js를 import하지 않는다).
// 아는 DOM은 #compare 하나다. 주소에는 담지 않는다 (결정 보드 d91).

import { headLines } from "./buysdata.js";
import {
  COLUMN_LOADING,
  COMPARE_CLOSE,
  COMPARE_TITLE,
  DRAW_FAILED,
  columnState,
  compareBody,
  compareSlots,
  compareStatus,
} from "./comparedata.js";
import { alertBox, h } from "./dom.js";
import { savedLine } from "./saveddata.js";

const $ = (id) => document.getElementById(id);

/** app.js가 넘긴 콜백. initCompare 전에는 아무것도 하지 않는다. */
const app = {
  card: () => null,
  alerts: () => [],
  notice: () => null,
  send: async () => null,
  setComparing: () => {},
  returnFocus: () => {},
};

/** 열 때·닫을 때 올린다. 늦게 온 앞 비교의 응답을 버린다. */
let generation = 0;
/** 열린 비교 { gen, slotOf, columns: [칸, 칸] }. 닫혀 있으면 null. */
let session = null;
/** 머리·상태 줄·칸 자리. 처음 열 때 한 번 만든다 (상태 줄을 계속 써야 바뀐 글을 읽어 준다). */
let parts = null;

/**
 * 콜백을 받는다.
 * - card(result, params, chart, slotOf), alerts(data), notice(data): 요약 화면과 같은 부품
 * - send(body): POST /api/backtest. 연결 실패면 null, 아니면 { status, json }. 던지지 않는다
 * - setComparing(on): 조건 패널·접힌 줄·처음 안내·결과를 가렸다 되돌린다
 * - returnFocus(): [비교 닫기] 뒤 포커스 자리 ([저장한 조건 N])
 */
export function initCompare(callbacks) {
  Object.assign(app, callbacks);
}

function compareParts() {
  if (parts) return parts;
  const title = h("h2", { id: "compare-h", tabindex: "-1", text: COMPARE_TITLE });
  const close = h("button", {
    type: "button",
    class: "ghost compare-close",
    onclick: () => {
      closeCompare();
      app.returnFocus();
    },
    text: COMPARE_CLOSE,
  });
  parts = {
    title,
    status: h("p", { class: "compare-status muted", role: "status" }),
    cols: h("div", { class: "compare-cols" }),
  };
  $("compare").replaceChildren(
    h("div", { class: "compare-head" }, title, close),
    parts.status,
    parts.cols,
  );
  return parts;
}

/**
 * 고른 두 조건으로 비교를 연다. items는 [{name, query}, {name, query}]이고 서랍 목록 순서다(첫째가
 * 왼쪽 칸). 이미 열려 있으면 앞 비교를 버리고 바꾼다. 색은 연 순간 두 조건의 종목으로 정한다.
 */
export function openCompare(items) {
  generation += 1;
  const bodies = items.map((item) => compareBody(item.query));
  const slots = compareSlots(bodies[0].symbols, bodies[1].symbols);
  const view = compareParts();
  session = {
    gen: generation,
    slotOf: (code) => slots.get(code) ?? 0,
    columns: items.map((item, i) => column(item, bodies[i], i)),
  };
  view.cols.replaceChildren(...session.columns.map((c) => c.section));
  app.setComparing(true);
  $("compare").hidden = false;
  view.title.focus(); // 결과 자리 맨 위라 focus()가 스크롤도 한다 (머리 줄에 가리지 않게 html scroll-padding-top)
  for (const c of session.columns) request(c);
}

/** 비교를 닫는다. 열려 있지 않으면 아무것도 하지 않는다. 포커스는 부른 쪽이 정한다. */
export function closeCompare() {
  if (!session) return;
  generation += 1;
  session = null;
  $("compare").hidden = true;
  parts?.cols.replaceChildren();
  app.setComparing(false);
}

/** 열린 비교에 계산 중인 칸이 있는지 (서랍 줄 누르기·[고른 2개 비교]를 막는다). */
export function compareBusy() {
  return Boolean(session?.columns.some((c) => c.state?.loading));
}

/** 칸 하나: 이름, 조건 한 줄, 결과 머리 둘째 줄(계산 뒤), 본문(계산 중·결과·실패). */
function column(item, body, index) {
  const nameId = `compare-name-${index}`;
  const sub = h("p", { class: "compare-sub mono", hidden: true });
  const box = h("div", { class: "compare-body", tabindex: "-1" });
  const section = h(
    "section",
    { class: "compare-col", "aria-labelledby": nameId },
    h("h3", { class: "compare-name", id: nameId, text: item.name }),
    h("p", { class: "compare-line muted", text: savedLine(item.query) }),
    sub,
    box,
  );
  return { item, body, ticket: 0, state: null, section, sub, box };
}

/** 그 칸만 /api/backtest를 부른다. 닫았거나 새 비교를 열었거나 이 칸을 다시 불렀으면 답을 버린다. */
function request(col) {
  const gen = session.gen;
  const ticket = ++col.ticket;
  setColumn(col, { loading: true });
  app.send(col.body).then((reply) => {
    if (session?.gen !== gen || col.ticket !== ticket) return;
    setColumn(col, readReply(reply));
  });
}

/** 답 → 칸 상태. 답 모양이 틀려 던져도 칸이 "계산하는 중…"에 머물지 않게 그리기 실패로 바꾼다. */
function readReply(reply) {
  try {
    return columnState(reply);
  } catch (error) {
    console.error(error);
    return DRAW_FAILED;
  }
}

function setColumn(col, state) {
  // 다시 시도를 키보드로 눌렀으면 버튼이 사라져도 포커스가 body로 빠지지 않게 새 본문으로 옮긴다
  const hadFocus = col.box.contains(document.activeElement);
  col.state = state;
  try {
    drawColumn(col);
  } catch (error) {
    console.error(error);
    col.state = DRAW_FAILED;
    drawColumn(col);
  }
  if (hadFocus) (col.box.querySelector(".compare-retry") ?? col.box).focus();
  parts.status.textContent = compareStatus(session.columns.map((c) => c.state));
}

function drawColumn(col) {
  const { state, box, sub } = col;
  box.setAttribute("aria-busy", String(Boolean(state.loading)));
  if (state.loading) {
    sub.hidden = true;
    box.replaceChildren(h("p", { class: "compare-wait muted", text: COLUMN_LOADING }));
    return;
  }
  if (!state.ok) {
    sub.hidden = true;
    const retry = state.retry
      ? h("button", {
          type: "button",
          class: "compare-retry",
          onclick: () => request(col),
          text: "다시 시도",
        })
      : null;
    box.replaceChildren(alertBox("bad", state, retry));
    return;
  }
  const { data } = state;
  sub.textContent = headLines(data.results, data.params).sub;
  sub.hidden = false;
  const slotOf = session.slotOf;
  box.replaceChildren(
    ...app.alerts(data),
    h(
      "div",
      { class: "cards" },
      ...data.results.map((r) => app.card(r, data.params, data.chart, slotOf)),
    ),
    app.notice(data),
  );
}
