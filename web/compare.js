// 나란히 비교 화면 (F-21 2/4·3/4): 서랍에서 고른 두 조건을 따로 계산해 칸 둘에 나란히 그리고, 두 칸
// 위에 두 조건의 수익률을 한 그래프에 겹친다. 글·요청 본문·색 자리·칸 상태·그래프 모델은
// comparedata.js가 만든다. 카드·알림·고정 안내·요청·결과 가리기는 app.js가 initCompare로 넘긴 콜백을
// 쓴다 (app.js와 saved.js를 import하지 않는다). 그래프는 linechart.js의 chartSlot으로 그린다.
// 아는 DOM은 #compare 하나다. 주소에는 담지 않는다 (결정 보드 d91).

import { headLines } from "./buysdata.js";
import {
  COLUMN_LOADING,
  COMPARE_CHART_TITLE,
  COMPARE_CLOSE,
  COMPARE_LOADING,
  COMPARE_TITLE,
  DRAW_FAILED,
  columnState,
  compareBody,
  compareChart,
  compareSlots,
  compareStatus,
} from "./comparedata.js";
import { alertBox, h, keepFocus } from "./dom.js";
import { pct } from "./format.js";
import {
  MISSING_LEAD,
  chartSlot,
  cssVar,
  legendItems,
  lineChart,
  seriesLine,
} from "./linechart.js";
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
/**
 * 열린 비교 { gen, slots, slotOf, hidden, columns: [칸, 칸] }. 닫혀 있으면 null. slots는 compareSlots의
 * Map, hidden은 그래프에서 숨긴 선 key(`칸:종목`)의 Set이다 (열 때마다 비우고, 칸 다시 시도로는 둔다).
 */
let session = null;
/** 머리·상태 줄·그래프 상자·칸 자리. 처음 열 때 한 번 만든다 (상태 줄을 계속 써야 바뀐 글을 읽어 준다). */
let parts = null;
/** 그려 둔 그래프 자리 (linechart.js chartSlot). 닫을 때·새로 열 때·계산 중으로 돌아갈 때 치운다. */
let graph = null;

const MISSING = `${MISSING_LEAD} 아래 두 칸의 카드는 그대로 볼 수 있습니다.`;

/**
 * 콜백을 받는다.
 * - card(result, params, chart, slotOf, heading), alerts(data), notice(data): 요약 화면과 같은 부품.
 *   칸 이름이 h3이라 카드 종목 제목은 h4로 받는다 (이슈 #98)
 * - send(body): POST /api/backtest. 연결 실패면 null, 아니면 { status, json }. 던지지 않는다
 * - setComparing(on): 조건 패널·접힌 줄·처음 안내·결과를 가렸다 되돌린다. 켤 때 창 스크롤 자리를 떠
 *   두고(이미 켜져 있으면 처음 자리 그대로) 끌 때 되돌리므로, 창을 스크롤하기 전에 부른다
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
  const chartBody = h("div", { class: "box-body" });
  parts = {
    title,
    status: h("p", { class: "compare-status muted", role: "status" }),
    chartBox: h(
      "section",
      { class: "box compare-chart", "aria-labelledby": "compare-chart-h", hidden: true },
      h(
        "div",
        { class: "box-head" },
        h("h3", { id: "compare-chart-h", text: COMPARE_CHART_TITLE }),
      ),
      chartBody,
    ),
    chartBody,
    cols: h("div", { class: "compare-cols" }),
  };
  $("compare").replaceChildren(
    h("div", { class: "compare-head" }, title, close),
    parts.status,
    parts.chartBox,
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
  dropGraph();
  const bodies = items.map((item) => compareBody(item.query));
  const slots = compareSlots(bodies[0].symbols, bodies[1].symbols);
  const view = compareParts();
  session = {
    gen: generation,
    slots,
    slotOf: (code) => slots.get(code) ?? 0,
    hidden: new Set(),
    columns: items.map((item, i) => column(item, bodies[i], i)),
  };
  view.cols.replaceChildren(...session.columns.map((c) => c.section));
  app.setComparing(true); // 아래 제목 focus()가 창을 스크롤하기 전에 앞 화면의 스크롤 자리를 떠 둔다
  $("compare").hidden = false;
  view.title.focus(); // 결과 자리 맨 위라 focus()가 스크롤도 한다 (머리 줄에 가리지 않게 html scroll-padding-top)
  for (const c of session.columns) request(c);
}

/** 비교를 닫는다. 열려 있지 않으면 아무것도 하지 않는다. 포커스는 부른 쪽이 정한다. */
export function closeCompare() {
  if (!session) return;
  generation += 1;
  session = null;
  dropGraph();
  $("compare").hidden = true;
  parts.chartBox.hidden = true;
  parts.chartBody.replaceChildren();
  parts.cols.replaceChildren();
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
  try {
    syncChart();
  } catch (error) {
    console.error(error);
    dropGraph();
    parts.chartBox.hidden = true;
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
      ...data.results.map((r) => app.card(r, data.params, data.chart, slotOf, "h4")),
    ),
    app.notice(data),
  );
}

// ---------- 수익률 그래프 (F-21 3/4) ----------

function dropGraph() {
  graph?.destroy();
  graph = null;
}

/**
 * 칸 상태에 맞춰 그래프 상자를 바꾼다. 한 칸이라도 계산 중이면 범례를 비우고 그래프 자리(340px) 전체에
 * 계산 중 글을 둔다 (칸이 밀리지 않게). 둘 다 실패면 상자를 숨기고, 아니면 계산된 칸으로 그린다.
 */
function syncChart() {
  const { chartBox, chartBody } = parts;
  const states = session.columns.map((c) => c.state);
  if (states.some((state) => !state || state.loading)) {
    dropGraph();
    chartBox.hidden = false;
    chartBody.setAttribute("aria-busy", "true");
    const waiting = h("p", { class: "chart-missing", text: COMPARE_LOADING });
    chartBody.replaceChildren(
      h("div", { class: "compare-legends" }),
      h("div", { class: "compare-plot" }, h("div", { class: "chart-wrap" }, waiting)),
    );
    return;
  }
  chartBody.setAttribute("aria-busy", "false");
  if (states.every((state) => !state.ok)) {
    dropGraph();
    chartBox.hidden = true;
    chartBody.replaceChildren();
    return;
  }
  drawGraph(
    session.columns.map((c) => ({ name: c.item.name, data: c.state.ok ? c.state.data : null })),
  );
}

/**
 * 두 칸 그래프를 새로 만든다. 범례로 선을 숨기면 그 선만 빼고 세로축을 남은 선에 다시 맞추며,
 * 포커스는 누른 버튼에 남긴다. Chart.js가 없어도 범례(마지막 값)와 안내는 쓴다 (chartSlot).
 * 안내는 그래프와 같은 340px 자리에 두어, 안내가 있으면 그만큼 그래프가 낮아진다 (결정 보드 d101).
 */
function drawGraph(sides) {
  dropGraph();
  const { hidden, slots } = session;
  const legends = h("div", { class: "compare-legends" });
  const wrap = h("div", { class: "chart-wrap" });
  const notes = h("div", { class: "chart-hints", hidden: true });
  parts.chartBody.replaceChildren(legends, h("div", { class: "compare-plot" }, wrap, notes));
  parts.chartBox.hidden = false; // 숨긴 채 그리면 캔버스 크기가 0이다
  const toggle = (key) => {
    if (hidden.has(key)) hidden.delete(key);
    else hidden.add(key);
    keepFocus(legends, slot.draw);
  };
  const paint = (ChartJs) => {
    const model = compareChart(sides, slots, hidden);
    legends.replaceChildren(...model.legend.map((row) => legendRow(row, toggle)));
    // 안내를 먼저 써야 Chart.js가 그래프 자리에서 안내를 뺀 높이를 잰다 (뒤에 쓰면 한 번 튄다)
    notes.replaceChildren(...model.notes.map((text) => h("p", { class: "hint", text })));
    notes.hidden = !model.notes.length;
    if (!ChartJs) return null;
    return lineChart(ChartJs, wrap, {
      aria: model.aria,
      labels: model.labels,
      datasets: model.lines.map((line) =>
        seriesLine(line.label, line.values, {
          color: cssVar(`--c${line.slot + 1}`),
          dash: [...line.dash],
        }),
      ),
      format: pct,
      tick: (v) => `${v}%`,
      zeroLine: true,
    });
  };
  const slot = chartSlot(wrap, paint, { missing: MISSING });
  graph = slot;
  slot.draw();
}

/** 범례 한 줄: 줄 머리("왼쪽 · 이름", 넘치면 말줄임)와 종목 버튼. 견본은 그래프 선과 같은 색·모양. */
function legendRow({ title, items }, toggle) {
  return h(
    "div",
    { class: "compare-legend-row" },
    h("span", { class: "compare-legend-head", "aria-hidden": "true", title, text: title }),
    h(
      "ul",
      { class: "legend", "aria-label": `${title} 범례와 마지막 값` },
      ...legendItems(
        items.map((item) => ({
          label: item.symbol,
          value: item.value,
          hidden: item.hidden,
          toggle: item.key,
          slot: item.slot,
          look: { dash: item.dash.join(" "), cap: "butt" },
        })),
        toggle,
      ),
    ),
  );
}
