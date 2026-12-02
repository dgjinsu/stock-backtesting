// 전략 비교 탭(F-15)을 그린다: 탭 맨 위 → 고르기 줄 → 상태 줄 → 본문(알림·카드·평가금 추이·계산 방법·
// 며칠에 사면 좋았을까·언제 시작했어도) → 탭 끝 안내.
// 글·카드 모델·요청 묶음은 strategydata.js(DOM 없음)가 만들고, 여기서는 요소를 만들고 /api/strategy를
// 부른다. app.js는 import하지 않는다 (색 자리는 slotOf로 받는다). 그래프는 linechart.js의 그래프 자리다.
// 새 결과마다 strategyPanel이 저장이 빈 view를 만들고, 탭이 보일 때 showStrategy가 부른다 (결정 보드 d63).

import { sampledNote } from "./chartdata.js";
import { RULE_MA_DAYS } from "./conditions.js";
import { alertBox, h, keepFocus, segButtons, svgEl } from "./dom.js";
import { money } from "./format.js";
import {
  INVEST_LOOK,
  MISSING_LEAD,
  chartSlot,
  cssVar,
  investLine,
  legendItems,
  lineChart,
  seriesLine,
} from "./linechart.js";
import { basisText } from "./results.js";
import {
  ANCHOR_EMPTY,
  ANCHOR_TITLE,
  MA_CHOICES,
  REF_LINE,
  START_EMPTY,
  START_TITLE,
  STRATEGY_CHART_TITLE,
  STRATEGY_LOADING,
  STRATEGY_NOTES,
  STRATEGY_TITLE,
  anchorChart,
  anchorSubtitle,
  anchorText,
  failureOf,
  fractionalNote,
  methodCells,
  pickSymbol,
  refFetchedNote,
  startChart,
  startSubtitle,
  startText,
  strategyBody,
  strategyCards,
  strategyChart,
  strategyChartSubtitle,
  strategyIntro,
  strategyKey,
  strategyRequests,
  strategyStale,
  sweepNote,
} from "./strategydata.js";

/** 고른 종목·이평선. 다시 계산해도 남기고(그 종목이 있으면), 주소에는 담지 않는다 (F-11은 탭만). */
const picks = { symbol: null, maDays: RULE_MA_DAYS };
/** 지금 결과의 view. 새 결과(strategyPanel)나 실패 상자(clearStrategy)면 버린다. */
let active = null;

const MISSING = `${MISSING_LEAD} 전략 카드와 계산 방법은 그대로 볼 수 있습니다.`;

/** null·false를 빼고 자식을 바꾼다 (replaceChildren은 null을 글자 "null"로 넣는다). */
function fill(parent, ...children) {
  parent.replaceChildren(...children.filter((c) => c !== null && c !== undefined && c !== false));
}

/** POST /api/strategy. 연결 실패면 null, 아니면 { status, json } (본문이 JSON이 아니면 json null). */
async function send(body) {
  let response;
  try {
    response = await fetch("/api/strategy", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  } catch {
    return null;
  }
  let json = null;
  try {
    json = await response.json();
  } catch {
    json = null;
  }
  return { status: response.status, json };
}

/** 앞 view를 버린다: 늦게 온 응답을 그리지 않고, 평가금 추이 그래프를 치운다. */
function dispose(view) {
  if (!view) return;
  view.disposed = true;
  dropGraph(view);
}

/**
 * 전략 비교 탭 패널의 자식들. 새 결과마다 부른다. 앞 view를 버리고 저장이 빈 view를 만든다.
 * 범례로 숨긴 전략(hidden)은 view에 두어 새 결과에서는 모두 보이고, 종목·이평선을 바꾸면 남는다.
 */
export function strategyPanel(data, slotOf, shown) {
  dispose(active);
  const symbols = data.results.map((r) => r.symbol);
  picks.symbol = pickSymbol(symbols, picks.symbol);
  const view = {
    data,
    slotOf,
    shown,
    symbols,
    requests: strategyRequests(send),
    drawnKey: null,
    disposed: false,
    hidden: new Set(),
    graph: null, // { slot, legend }: 그린 평가금 추이
    picksRow: h("div", { class: "st-picks" }),
    refLine: h("p", { class: "st-ref", text: REF_LINE }),
    refNote: h("p", { class: "hint st-ref-note", hidden: true }),
    status: h("p", { class: "st-status", role: "status" }),
    body: h("div", { class: "st-body", tabindex: "-1" }),
  };
  active = view;
  renderPicks(view);
  return [
    h(
      "div",
      { class: "st-head" },
      h("h3", { text: STRATEGY_TITLE }),
      h("p", { class: "an-intro", text: strategyIntro(data.params) }),
    ),
    h(
      "div",
      { class: "st-tools" },
      view.picksRow,
      h("div", { class: "st-refs" }, view.refLine, view.refNote),
    ),
    view.status,
    view.body,
    h("ul", { class: "an-notes" }, ...STRATEGY_NOTES.map((text) => h("li", { text }))),
  ];
}

/** 탭이 보일 때. 고른 (종목, 이평선)을 그렸으면 그대로, 저장돼 있으면 그리고, 없으면 부른다. */
export function showStrategy() {
  const view = active;
  if (!view || view.disposed || !picks.symbol || !view.shown) return;
  const key = strategyKey(picks.symbol, picks.maDays);
  // 이미 그렸거나 저장한 key로 돌아가도 고른 key를 알린다. 가는 중인 앞 요청이 늦게 와도 그리지 않는다
  view.requests.select(key);
  if (view.drawnKey === key) {
    setBusy(view, false);
    return;
  }
  const saved = view.requests.saved(key);
  if (saved) {
    setBusy(view, false);
    draw(view, saved);
    view.drawnKey = key;
    return;
  }
  setBusy(view, true);
  const symbol = picks.symbol;
  view.requests
    .pick(key, strategyBody(view.shown, symbol, picks.maDays))
    .then(({ reply, latest }) => {
      if (view.disposed || !latest) return; // 늦게 온 앞 요청은 저장만 하고 그리지 않는다
      setBusy(view, false);
      const ok = draw(view, reply, symbol);
      view.drawnKey = ok ? key : null; // 실패는 저장하지 않으니 다시 시도하면 다시 부른다
    });
}

/** 결과 자리가 실패 상자로 바뀔 때. 지금 view를 버린다. */
export function clearStrategy() {
  dispose(active);
  active = null;
}

function setBusy(view, on) {
  view.status.textContent = on ? STRATEGY_LOADING : "";
  view.body.classList.toggle("dim", on);
  if (on) view.body.setAttribute("aria-busy", "true");
  else view.body.removeAttribute("aria-busy");
}

function pick(change) {
  const view = active;
  if (!view) return;
  Object.assign(picks, change);
  keepFocus(view.picksRow, () => renderPicks(view));
  showStrategy();
}

/** 고르기 줄: 종목(결과 종목이 하나면 두지 않는다)과 이평선. */
function renderPicks(view) {
  const symbolItems = view.symbols.map((code) => ({
    key: code,
    label: code,
    slot: view.slotOf(code),
  }));
  const maItems = MA_CHOICES.map((days) => ({ key: days, label: `${days}일` }));
  fill(
    view.picksRow,
    view.symbols.length > 1
      ? h(
          "div",
          { class: "st-pick" },
          h("span", { class: "lbl", "aria-hidden": "true", text: "종목" }),
          segButtons(
            symbolItems,
            (i) => i.key === picks.symbol,
            (i) => pick({ symbol: i.key }),
            "전략을 계산할 종목",
          ),
        )
      : null,
    h(
      "div",
      { class: "st-pick" },
      h("span", { class: "lbl", "aria-hidden": "true", text: "이평선" }),
      segButtons(
        maItems,
        (i) => i.key === picks.maDays,
        (i) => pick({ maDays: i.key }),
        "이평선 기간",
      ),
    ),
  );
}

/** 응답을 그린다. 실패면 빨강 상자와 다시 시도를 두고 false. */
function draw(view, reply, symbol = picks.symbol) {
  // 다시 시도를 키보드로 눌렀으면 버튼이 사라져도 포커스가 body로 빠지지 않게 새 본문으로 옮긴다
  const hadFocus = view.body.contains(document.activeElement);
  const ok = drawBody(view, reply, symbol);
  if (hadFocus) (view.body.querySelector(".st-retry") ?? view.body).focus();
  return ok;
}

function drawBody(view, reply, symbol) {
  dropGraph(view);
  const failure = failureOf(reply, symbol);
  if (failure) {
    view.refLine.textContent = REF_LINE;
    view.refNote.hidden = true;
    fill(
      view.body,
      alertBox(
        "bad",
        failure,
        h("button", {
          type: "button",
          class: "st-retry",
          onclick: showStrategy,
          text: "다시 시도",
        }),
      ),
    );
    return false;
  }
  const response = reply.json;
  const result = response.result;
  const ma = response.params.ma_days ?? RULE_MA_DAYS;
  const ref = result.switch_ref;
  const basis = ref ? basisText(ref.basis, [result.symbol], ref.symbol, ma) : null;
  view.refLine.textContent = basis ? `${REF_LINE} · ${basis}` : REF_LINE;
  const fetched = refFetchedNote(view.symbols, response);
  view.refNote.textContent = fetched ?? "";
  view.refNote.hidden = !fetched;
  const buys = view.data.results.find((r) => r.symbol === result.symbol)?.summary.buys;
  const note = fractionalNote(response.params);
  fill(
    view.body,
    note ? h("p", { class: "hint st-frac", text: note }) : null,
    ...strategyStale(response).map((alert) => alertBox("warn", alert)),
    h(
      "ul",
      { class: "st-cards", "aria-label": `${result.symbol} 전략 5개` },
      ...strategyCards(response, buys).map(cardItem),
    ),
    graphBox(view, response, buys),
    methodsBox(response),
    sweepBoxes(response),
  );
  view.graph.slot.draw(); // 본문은 이미 문서에 있다
  return true;
}

/** 전략 카드 하나: 이름·규칙 한 줄 → 평가금 → 칸 → 바닥 한 줄. 기준 종목만 실패하면 오류 글. */
function cardItem(card) {
  const head = h(
    "div",
    { class: "st-card-head" },
    h("h4", { text: card.name }),
    h("p", { class: "st-rule", text: card.rule }),
  );
  if (card.error) {
    return h(
      "li",
      { class: "st-card st-card-error" },
      head,
      h("p", { class: "st-error-title", text: card.error.title }),
      h("p", { class: "st-error-detail", text: card.error.detail }),
    );
  }
  return h(
    "li",
    { class: card.base ? "st-card base" : "st-card" },
    head,
    h("p", { class: "st-value", text: card.value }),
    h(
      "dl",
      { class: "st-cells" },
      ...card.cells.map((cell) =>
        h(
          "div",
          {},
          h("dt", { text: cell.label }),
          h(
            "dd",
            { class: cell.tone || null },
            cell.best ? h("strong", { text: cell.text }) : cell.text,
            cell.best ? h("span", { class: "sr", text: " (가장 좋은 값)" }) : null,
          ),
        ),
      ),
    ),
    card.foot ? h("p", { class: "st-fact", text: card.foot }) : null,
  );
}

// ---------- 평가금 추이 (#66) ----------

function dropGraph(view) {
  view.graph?.slot.destroy();
  view.graph = null;
}

/** 범례로 전략 선을 숨기거나 다시 보인다. 카드는 다시 그리지 않는다. */
function toggleLine(view, key) {
  if (view.hidden.has(key)) view.hidden.delete(key);
  else view.hidden.add(key);
  const graph = view.graph;
  if (graph) keepFocus(graph.legend, graph.slot.draw);
}

/**
 * 전략별 평가금 추이 상자 (F-15, 시안 v2 전략 비교, 겉모습은 요약 탭 그래프와 같은 B 판·눈금·툴팁).
 * 범례 전략 항목은 숨기는 버튼, 누적 투자금은 늘 보이는 항목이다. 점을 줄였으면 그래프 아래 F-07 안내.
 */
function graphBox(view, response, buys) {
  const wrap = h("div", { class: "chart-wrap" });
  const legend = h("ul", { class: "legend", "aria-label": "범례와 마지막 값" });
  const paint = (ChartJs) => {
    const model = strategyChart(response, view.hidden);
    legend.replaceChildren(
      ...legendItems(
        [
          ...model.legend.map((item) => ({
            label: item.label,
            value: item.value,
            hidden: item.hidden,
            toggle: item.key,
            look: { color: `var(${item.color})`, dash: item.dash.join(" ") },
          })),
          ...(model.invested
            ? [{ label: model.invested.label, value: model.invested.value, look: INVEST_LOOK }]
            : []),
        ],
        (key) => toggleLine(view, key),
      ),
    );
    if (!ChartJs) return null;
    const format = (v) => money(v, model.currency);
    return lineChart(ChartJs, wrap, {
      aria: model.aria,
      labels: model.labels,
      // 앞 데이터셋이 위에 그려진다: 기본 적립이 맨 위, 투자금이 맨 아래. 툴팁도 이 순서다
      datasets: [
        ...model.lines.map((line) =>
          seriesLine(line.label, line.values, {
            color: cssVar(line.color),
            dash: line.dash,
            width: line.width,
          }),
        ),
        ...(model.invested ? [investLine(model.invested.label, model.invested.values)] : []),
      ],
      format,
      tick: format,
    });
  };
  view.graph = { slot: chartSlot(wrap, paint, { missing: MISSING }), legend };
  const note = sampledNote(response.result.chart);
  return h(
    "section",
    { class: "box", "aria-labelledby": "st-chart-h" },
    boxHead("st-chart-h", STRATEGY_CHART_TITLE, strategyChartSubtitle(response, buys)),
    h(
      "div",
      { class: "box-body" },
      legend,
      wrap,
      note ? h("p", { class: "hint", text: note }) : null,
    ),
  );
}

/** 제목과 그 아래 부제가 있는 상자 머리 (평가금 추이, 며칠에, 언제 시작). */
function boxHead(id, title, subtitle) {
  return h(
    "div",
    { class: "box-head" },
    h(
      "div",
      { class: "st-chart-title" },
      h("h3", { id, text: title }),
      h("p", { class: "sub", text: subtitle }),
    ),
  );
}

// ---------- 며칠에 사면 좋았을까·언제 시작했어도 (#67) ----------

/** 0~1 비율 → SVG·CSS 퍼센트. */
const at = (ratio) => `${(ratio * 100).toFixed(2)}%`;

/** SVG 툴팁: title 속성으로는 뜨지 않아 <title> 자식 요소로 단다. */
function withTitle(el, text) {
  const title = svgEl("title");
  title.textContent = text;
  el.append(title);
  return el;
}

/**
 * 두 바꿔 보기 그래프의 틀 (낙폭 그래프와 같은 모양): 세로 눈금 글, 점 격자 판과 가로 눈금선(0%는
 * 진하게), viewBox 없는 SVG(퍼센트 좌표라 점이 원으로 남고 폭이 바뀌어도 다시 그리지 않는다), 가로
 * 눈금 글. 눈금 글은 HTML이고 읽는 값은 SVG aria-label에 있다. marks(svg)가 점·막대를 그린다.
 */
function sweepFigure(chart, marks) {
  const svg = svgEl("svg", { class: "st-sw-svg", role: "img", "aria-label": chart.aria });
  marks(svg);
  const zero = (t) => chart.zeroTop !== undefined && t.top === chart.zeroTop;
  return [
    h(
      "div",
      { class: "st-sw-chart" },
      h(
        "div",
        { class: "st-sw-y", "aria-hidden": "true" },
        ...chart.yTicks.map((t) => h("span", { style: `top: ${at(t.top)}`, text: t.label })),
      ),
      h(
        "div",
        { class: "st-sw-plot" },
        ...chart.yTicks.map((t) =>
          h("div", {
            class: zero(t) ? "st-sw-grid zero" : "st-sw-grid",
            style: `top: ${at(t.top)}`,
          }),
        ),
        svg,
      ),
    ),
    h(
      "div",
      { class: "st-sw-x", "aria-hidden": "true" },
      ...chart.xTicks.map((t) => h("span", { style: `left: ${at(t.left)}`, text: t.label })),
    ),
  ];
}

/** 점: 보통 점 → 가장 낮은·높은 점 → 지금 조건 큰 점 순서로 그려 큰 점이 맨 위다. */
function anchorDots(chart) {
  return (svg) => {
    const rank = (p) => (p.current ? 2 : p.kind ? 1 : 0);
    for (const p of [...chart.points].sort((a, b) => rank(a) - rank(b))) {
      const cls = ["st-dot", p.current ? "now" : "", p.kind].filter(Boolean).join(" ");
      const r = p.current ? 8 : p.kind ? 5 : 4.25;
      const dot = svgEl("circle", { class: cls, cx: at(p.left), cy: at(p.top), r });
      svg.append(withTitle(dot, p.title));
    }
  };
}

/** 막대: 띠 전체에 투명 rect를 깔아 가는 막대·0% 막대에도 툴팁이 뜬다. 0%여도 1px은 보인다. */
function startBars(chart) {
  return (svg) => {
    const n = chart.bars.length;
    const MIN = 0.005;
    chart.bars.forEach((bar, i) => {
      const g = withTitle(svgEl("g"), bar.title);
      g.append(
        svgEl("rect", { class: "st-hit", x: at(i / n), y: "0%", width: at(1 / n), height: "100%" }),
      );
      const height = Math.max(bar.height, MIN);
      const y = bar.tone === "pos" ? bar.top + bar.height - height : bar.top;
      g.append(
        svgEl("rect", {
          class: `st-bar ${bar.tone}`,
          x: at(bar.left),
          y: at(y),
          width: at(bar.width),
          height: at(height),
        }),
      );
      svg.append(g);
    });
  };
}

/** 그래프 상자 하나 (며칠에·언제 시작). chart가 null이면 그래프 대신 empty 글만 둔다. */
function sweepBox(id, title, subtitle, chart, marks, text, empty) {
  return h(
    "section",
    { class: "box", "aria-labelledby": id },
    boxHead(id, title, subtitle),
    h(
      "div",
      { class: "box-body" },
      ...(chart
        ? [...sweepFigure(chart, marks(chart)), h("p", { class: "st-sw-text", text })]
        : [h("p", { class: "st-sw-text st-sw-empty", text: empty })]),
    ),
  );
}

/**
 * 며칠에 사면 좋았을까·언제 시작했어도 (F-15, 9-7, 시안 v2 전략 비교). 넓으면 두 상자가 나란히, 좁으면
 * 위아래다. 정수 주만으로 요청했으면 위에 계산 방식 안내 한 줄.
 */
function sweepBoxes(response) {
  const note = sweepNote(response.params);
  return h(
    "div",
    { class: "st-sweeps" },
    note ? h("p", { class: "hint st-sw-note", text: note }) : null,
    sweepBox(
      "st-anchor-h",
      ANCHOR_TITLE,
      anchorSubtitle(response),
      anchorChart(response),
      anchorDots,
      anchorText(response),
      ANCHOR_EMPTY,
    ),
    sweepBox(
      "st-start-h",
      START_TITLE,
      startSubtitle(response),
      startChart(response),
      startBars,
      startText(response),
      START_EMPTY,
    ),
  );
}

/** 계산 방법 세 칸 (시안): 같은 예산 / 안 쓴 현금도 평가금 / 미래 데이터 금지. */
function methodsBox(response) {
  return h(
    "section",
    { class: "box", "aria-labelledby": "st-method-h" },
    h("div", { class: "box-head" }, h("h3", { id: "st-method-h", text: "계산 방법" })),
    h(
      "ol",
      { class: "st-methods" },
      ...methodCells(response).map((cell) =>
        h("li", {}, h("strong", { text: cell.title }), h("p", { text: cell.text })),
      ),
    ),
  );
}
