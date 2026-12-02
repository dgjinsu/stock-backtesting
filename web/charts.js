// 요약 탭 아래쪽 그래프 4개(F-07, F-13). Chart.js 4는 index.html에서 불러온다. 매수 내역·CSV는 buys.js.

import {
  RANGES,
  dashOf,
  investedLines,
  lastValue,
  logFirst,
  logFirstNote,
  logSafe,
  rangeFrom,
  rangeStart,
  sampledNote,
  splitMarks,
} from "./chartdata.js";
import { h, keepFocus, segButtons } from "./dom.js";
import { money, pct, price } from "./format.js";
import {
  INVEST_LOOK,
  MISSING_LEAD,
  chartSlot,
  cssVar,
  investLine,
  legendItems,
  lineChart,
  refLine,
  seriesLine,
} from "./linechart.js";

const TABS = [
  { key: "value", label: "평가금·투자금" },
  { key: "return", label: "수익률" },
  { key: "drawdown", label: "낙폭" },
  { key: "price", label: "주가·평단가" },
];

const DRAWDOWN_HINT =
  "낙폭: 그날 평가금이 그때까지의 최고 평가금보다 얼마나 낮은지. 적립 중이라 넣은 돈도 평가금에 들어갑니다.";
const SPLIT_HINT =
  "세로선은 주식 분할일입니다. 과거 가격은 분할을 반영해 지금 주식 수 기준으로 바뀌어 있습니다.";

/**
 * 다시 계산해도 유지하는 보기 상태. logPicked는 사용자가 마지막으로 고른 축이고, log는 지금 축이다
 * (새 결과가 로그 축 먼저에 걸리면 log만 켠다). hidden(범례로 숨긴 종목)은 새 결과마다 비운다.
 */
const view = {
  tab: "value",
  log: false,
  logPicked: false,
  range: "all",
  hidden: new Set(),
  priceSymbol: null,
};
let current = null; // { data, slotOf, slot, wrap, legend, hints, logFirst }

function withAlpha(hex, alpha) {
  const n = Number.parseInt(hex.replace("#", ""), 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`;
}

/**
 * 주식 분할일 세로 점선과 "2:1 분할 2025-11-20" 글자 (F-13). marks는 splitMarks 결과, theme은
 * chartTheme() 값이다. 마우스를 움직일 때마다 다시 그리므로 색과 글꼴은 여기서 읽지 않는다.
 */
function splitLines(marks, theme) {
  const xOf = (chart, mark) => chart.scales.x.getPixelForValue(mark.index);
  return {
    id: "splitLines",
    // 선은 주가 선 아래에, 글자는 위에 그린다
    beforeDatasetsDraw(chart) {
      const { ctx, chartArea } = chart;
      ctx.save();
      ctx.lineWidth = 1;
      ctx.setLineDash([2, 3]);
      ctx.strokeStyle = theme.muted;
      for (const mark of marks) {
        const x = Math.round(xOf(chart, mark)) + 0.5;
        ctx.beginPath();
        ctx.moveTo(x, chartArea.top);
        ctx.lineTo(x, chartArea.bottom);
        ctx.stroke();
      }
      ctx.restore();
    },
    afterDatasetsDraw(chart) {
      const { ctx, chartArea } = chart;
      ctx.save();
      ctx.font = `11px ${theme.mono}`;
      ctx.textBaseline = "middle";
      for (const mark of marks) {
        const x = xOf(chart, mark);
        const text = `${mark.label} ${mark.date}`;
        const width = ctx.measureText(text).width + 8;
        const left = x + 4 + width > chartArea.right ? x - 4 - width : x + 4;
        ctx.fillStyle = theme.bg; // 점 격자 판(--bg) 위에서 글자만 또렷하게
        ctx.fillRect(left, chartArea.top + 2, width, 16);
        ctx.fillStyle = theme.muted;
        ctx.fillText(text, left + 4, chartArea.top + 10);
      }
      ctx.restore();
    },
  };
}

// ---------- 그래프 데이터 ----------

/** 종목 선 (B): 종목 색과 선 모양, 1.8px (linechart.js seriesLine). */
function symbolLine(label, values, slot, extra = {}) {
  return seriesLine(label, values, { color: cssVar(`--c${slot + 1}`), dash: dashOf(slot) }, extra);
}

/**
 * 종목마다 선 하나인 그래프(수익률, 낙폭). 범례로 숨긴 종목은 datasets에서 빼서
 * 세로축이 남은 종목에 맞춰진다. 범례 값은 보는 기간과 상관없이 마지막 값이다.
 */
function perSymbolModel(data, slotOf, cut, key, format) {
  const series = data.chart.series;
  const symbols = data.results.map((r) => r.symbol);
  return {
    format,
    tick: (v) => `${v}%`,
    datasets: symbols
      .filter((s) => !view.hidden.has(s))
      .map((s) => symbolLine(s, cut(series[s][key]), slotOf(s))),
    legend: symbols.map((s) => ({
      slot: slotOf(s),
      label: s,
      value: format(lastValue(series[s][key])),
      toggle: s,
      hidden: view.hidden.has(s),
    })),
    zeroLine: true,
  };
}

/**
 * 지금 탭의 날짜축, datasets, 값 형식, 범례 항목, 그래프 아래 안내.
 * 보는 기간(F-13)은 날짜축과 선을 같은 위치에서 자른다 (범례 마지막 값과 툴팁 값은 그대로).
 */
function tabModel(data, slotOf) {
  const chart = data.chart;
  const invest = data.params.currency;
  const symbols = data.results.map((r) => r.symbol);
  const years = RANGES.find((r) => r.key === view.range)?.years ?? null;
  const from = rangeFrom(chart.dates, years); // 분할일은 잘린 축의 첫 점이 아니라 이 날짜로 거른다
  const start = rangeStart(chart.dates, years);
  const cut = (values) => values.slice(start);
  const labels = cut(chart.dates);
  if (view.tab === "return") {
    const model = perSymbolModel(data, slotOf, cut, "return_pct", (v) => pct(v));
    return { labels, ...model, hints: [] };
  }
  if (view.tab === "drawdown") {
    // 범례 마지막 값은 카드의 "평가금 최고점 대비"와 같은 자리수
    const model = perSymbolModel(data, slotOf, cut, "drawdown", (v) => pct(v, 1));
    return { labels, ...model, hints: [DRAWDOWN_HINT] };
  }
  if (view.tab === "price") {
    const symbol = symbols.includes(view.priceSymbol) ? view.priceSymbol : symbols[0];
    view.priceSymbol = symbol;
    const result = data.results.find((r) => r.symbol === symbol);
    const cur = result.currency;
    const series = chart.series[symbol];
    const pos = cssVar("--pos");
    const neg = cssVar("--neg");
    const marks = splitMarks(result.notes, labels, from);
    return {
      labels,
      format: (v) => price(v, cur),
      tick: (v) => (v === 0 ? "0" : price(v, cur)),
      datasets: [
        symbolLine(`${symbol} 주가`, cut(series.price), slotOf(symbol), {
          fill: { target: 1, above: withAlpha(pos, 0.12), below: withAlpha(neg, 0.12) },
        }),
        refLine("평단가", cut(series.avg_cost)),
      ],
      legend: [
        {
          slot: slotOf(symbol),
          label: `${symbol} 주가`,
          value: price(lastValue(series.price), cur),
        },
        { ref: true, slot: 0, label: "평단가", value: price(lastValue(series.avg_cost), cur) },
      ],
      marks,
      hints: [
        "주가가 평단가 위인 구간(초록)은 이익, 아래(빨강)는 손실입니다.",
        marks.length ? SPLIT_HINT : null,
      ],
    };
  }
  const invested = investedLines(chart, symbols);
  const prep = (values) => cut(view.log ? logSafe(values) : values);
  // 종목마다 나뉜 투자금 선은 그 종목과 같이 숨긴다. 하나로 합친 선(symbol null)은 늘 보인다
  const off = (symbol) => symbol !== null && view.hidden.has(symbol);
  return {
    labels,
    format: (v) => money(v, invest),
    tick: (v) => money(v, invest),
    datasets: [
      ...symbols
        .filter((s) => !off(s))
        .map((s) => symbolLine(s, prep(chart.series[s].value), slotOf(s))),
      ...invested
        .filter((line) => !off(line.symbol))
        .map((line) =>
          line.symbol
            ? refLine(`투자금 ${line.symbol}`, prep(line.values), {
                dash: dashOf(slotOf(line.symbol)),
              })
            : investLine("투자금", prep(line.values)),
        ),
    ],
    legend: [
      ...symbols.map((s) => ({
        slot: slotOf(s),
        label: s,
        value: money(lastValue(chart.series[s].value), invest),
        toggle: s,
        hidden: off(s),
      })),
      ...invested.map((line) => ({
        ref: true,
        slot: line.symbol ? slotOf(line.symbol) : 0, // 종목마다 나뉘면 회색 선을 선 모양으로 가른다
        // 하나로 합친 선은 그래프와 같은 회색 점선 견본
        look: line.symbol ? null : INVEST_LOOK,
        label: line.symbol ? `투자금 ${line.symbol}` : "투자금",
        value: money(lastValue(line.values), invest),
        hidden: off(line.symbol),
      })),
    ],
    log: view.log,
    hints: [view.log && current.logFirst ? logFirstNote(current.logFirst, invest) : null],
  };
}

// ---------- 그리기 ----------

/** 범례로 종목을 숨기거나 다시 보인다. 그래프 종류를 바꿔도 유지하고, 새 결과에서 모두 보인다. */
function toggleSymbol(symbol) {
  if (view.hidden.has(symbol)) view.hidden.delete(symbol);
  else view.hidden.add(symbol);
  keepFocus(current.legend, draw);
}

const MISSING = `${MISSING_LEAD} 위의 숫자와 아래 매수 내역은 그대로 볼 수 있습니다.`;

/** 결과를 지울 때(전체 실패 등) 그래프를 치운다. */
export function clearCharts() {
  current?.slot.destroy();
  current = null;
}

/** 지금 탭을 다시 그린다. 결과가 바뀌었거나 지워졌으면 그리지 않는다 (chartSlot). */
function draw() {
  current?.slot.draw();
}

/** 범례·안내를 다시 쓰고, Chart.js가 있으면 지금 탭 그래프를 만든다 (chartSlot의 paint). */
function paint(ChartJs) {
  const { data, slotOf, wrap, legend, hints } = current;
  const model = tabModel(data, slotOf);
  legend.replaceChildren(...legendItems(model.legend, toggleSymbol));
  const lines = model.hints.filter(Boolean);
  hints.replaceChildren(...lines.map((text) => h("p", { class: "hint", text })));
  hints.hidden = !lines.length;
  return ChartJs ? newChart(ChartJs, wrap, model) : null;
}

function newChart(ChartJs, wrap, model) {
  const values = model.legend
    .map((i) => `${i.label} 마지막 ${i.value}${i.hidden ? " (숨김)" : ""}`)
    .join(", ");
  const range = RANGES.find((r) => r.key === view.range);
  const span = range?.years ? `(${range.label})` : "";
  const marks = model.marks ?? [];
  const splits = marks.length
    ? ` 세로 점선: ${marks.map((m) => `${m.date} ${m.label}`).join(", ")}.`
    : "";
  return lineChart(ChartJs, wrap, {
    aria: `${TABS.find((t) => t.key === view.tab).label} 그래프${span}. ${values}.${splits}`,
    labels: model.labels,
    datasets: model.datasets,
    format: model.format,
    tick: model.tick,
    log: model.log,
    zeroLine: model.zeroLine,
    plugins: (theme) => (marks.length ? [splitLines(marks, theme)] : []),
  });
}

function chartTools(data, slotOf) {
  const tools = h("div", { class: "chart-tools" });
  const rebuild = () => {
    keepFocus(tools, () => tools.replaceChildren(...chartToolsChildren(data, slotOf, rebuild)));
    draw();
  };
  tools.replaceChildren(...chartToolsChildren(data, slotOf, rebuild));
  return tools;
}

function chartToolsChildren(data, slotOf, rebuild) {
  const children = [
    segButtons(
      TABS,
      (t) => t.key === view.tab,
      (t) => {
        view.tab = t.key;
        rebuild();
      },
      "그래프 종류",
    ),
  ];
  if (view.tab === "value") {
    children.push(
      segButtons(
        [
          { key: false, label: "일반" },
          { key: true, label: "로그" },
        ],
        (o) => o.key === view.log,
        (o) => {
          view.log = o.key;
          view.logPicked = o.key;
          rebuild();
        },
        "세로축",
      ),
    );
  }
  if (view.tab === "price" && data.results.length > 1) {
    const symbols = data.results.map((r) => r.symbol);
    if (!symbols.includes(view.priceSymbol)) view.priceSymbol = symbols[0];
    children.push(
      segButtons(
        symbols.map((s) => ({ key: s, label: s, slot: slotOf(s) })),
        (o) => o.key === view.priceSymbol,
        (o) => {
          view.priceSymbol = o.key;
          rebuild();
        },
        "종목",
      ),
    );
  }
  children.push(
    segButtons(
      RANGES,
      (r) => r.key === view.range,
      (r) => {
        view.range = r.key;
        rebuild();
      },
      "보는 기간",
    ),
  );
  return children;
}

/**
 * 그래프 상자. 요소를 문서에 붙인 뒤(같은 작업 안) 그린다. 새 결과마다 불리므로 여기서
 * 숨긴 종목을 비우고, 로그 축 먼저(F-13)에 걸리면 평가금 그래프를 로그 축으로 연다.
 * 걸리지 않으면 사용자가 마지막으로 고른 축을 둔다.
 */
export function chartSection(data, slotOf) {
  clearCharts();
  const wrap = h("div", { class: "chart-wrap" });
  const legend = h("ul", { class: "legend", "aria-label": "범례와 마지막 값" });
  const hints = h("div", { class: "chart-hints", hidden: true });
  const peaks = data.results.map((r) => ({
    symbol: r.symbol,
    value: r.summary.peak_value?.value ?? null,
  }));
  const pick = logFirst(peaks);
  view.hidden = new Set();
  view.log = pick ? true : view.logPicked;
  const slot = chartSlot(wrap, paint, { missing: MISSING });
  current = { data, slotOf, slot, wrap, legend, hints, logFirst: pick };
  const note = sampledNote(data.chart);
  queueMicrotask(draw);
  return h(
    "section",
    { class: "box", "aria-labelledby": "chart-h" },
    h(
      "div",
      { class: "box-head" },
      h("h3", { id: "chart-h", text: "그래프" }),
      chartTools(data, slotOf),
    ),
    h(
      "div",
      { class: "box-body" },
      legend,
      wrap,
      hints,
      note ? h("p", { class: "hint", text: note }) : null,
    ),
  );
}
