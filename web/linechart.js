// 선 그래프 공용 부분 (Chart.js 4, 리디자인 B): 요약 탭 그래프(charts.js, F-07·F-13), 전략 비교 탭
// 평가금 추이(strategy.js, F-15), 나란히 비교 수익률 그래프(compare.js, F-21)가 같이 쓴다.
// 테마 값, 플러그인(기준선·빛·판), 선 데이터셋, 범례 버튼, 그래프 옵션, Chart.js를 기다릴 때·못 불러올
// 때 안내, 테마·글꼴이 바뀔 때 다시 그리기.
// 그래프마다 상태는 chartSlot 하나에 담고, 살아 있는 자리를 모아 두었다가 함께 다시 그린다.
// 그래프 자리를 더하면 그 자리를 치우는 길(결과를 바꾸거나 지울 때)에서 꼭 destroy()를 부른다 (PR #85 리뷰).

import { dateTick } from "./chartdata.js";
import { h, swatch } from "./dom.js";

export const cssVar = (name) =>
  getComputedStyle(document.documentElement).getPropertyValue(name).trim();

/** 그래프를 만들 때 한 번 읽는 테마 값 (리디자인 B). 테마를 바꾸면 그래프를 새로 만들어 다시 읽는다. */
export function chartTheme() {
  return {
    dark: document.documentElement.classList.contains("dark"),
    mono: cssVar("--font-mono"),
    muted: cssVar("--muted"),
    axis: cssVar("--axis"),
    grid: cssVar("--grid"),
    line2: cssVar("--line2"),
    bg: cssVar("--bg"),
    acc: cssVar("--acc"),
    tip: cssVar("--tip"),
    tipfg: cssVar("--tipfg"),
    tipacc: cssVar("--tipacc"),
  };
}

/** 마우스를 올린 날의 세로 기준선: 강조색 실선, 투명도 0.6 (B). 색은 플러그인 옵션 color. */
const crosshair = {
  id: "crosshair",
  afterDatasetsDraw(chart, _args, options) {
    const active = chart.tooltip?.getActiveElements() ?? [];
    if (!active.length) return;
    const { ctx, chartArea } = chart;
    const x = Math.round(active[0].element.x) + 0.5;
    ctx.save();
    ctx.beginPath();
    ctx.moveTo(x, chartArea.top);
    ctx.lineTo(x, chartArea.bottom);
    ctx.lineWidth = 1;
    ctx.globalAlpha = 0.6;
    ctx.strokeStyle = options.color;
    ctx.stroke();
    ctx.restore();
  },
};

/**
 * 다크에서 종목 선에 그 색의 빛을 준다 (B, CSS drop-shadow 0 0 3px와 비슷하게). 데이터셋에 glow가
 * 있는 선만이다. 라이트에서는 이 플러그인을 넣지 않는다 (결정 d52 ③). 캔버스 그림자는 배율을 따르지
 * 않아 화면 배율을 곱한다.
 */
const glow = {
  id: "glow",
  beforeDatasetDraw(chart, { index }) {
    const dataset = chart.data.datasets[index];
    if (!dataset.glow) return;
    chart.ctx.save();
    chart.ctx.shadowColor = dataset.borderColor;
    chart.ctx.shadowBlur = 3 * chart.currentDevicePixelRatio;
  },
  afterDatasetDraw(chart, { index }) {
    if (chart.data.datasets[index].glow) chart.ctx.restore();
  },
};

/**
 * 그리는 판 자리(chartArea)를 그래프 상자의 CSS 변수 --plot으로 넘긴다. .chart-wrap::before가
 * 그 자리에 점 격자를 깐다 (B). 캔버스 안에 그리지 않아 마우스를 움직여도 다시 그리지 않는다.
 */
const plotBoard = {
  id: "plotBoard",
  afterLayout(chart) {
    const { top, right, bottom, left } = chart.chartArea;
    const inset = `${top}px ${chart.width - right}px ${chart.height - bottom}px ${left}px`;
    chart.canvas.parentNode?.style.setProperty("--plot", inset);
  },
};

// ---------- 선 데이터셋 ----------

/**
 * 값 선 (B): 기본 1.8px, 다크에서 빛(glow 플러그인), 마우스를 올린 점은 바탕색 속에 선 색 2px 테두리.
 * color는 읽은 색 값(cssVar), dash는 Chart.js borderDash 배열이다.
 */
export function seriesLine(label, values, { color, dash = [], width = 1.8 }, extra = {}) {
  return {
    label,
    data: values,
    borderColor: color,
    backgroundColor: color,
    borderDash: dash,
    borderWidth: width,
    glow: true,
    pointRadius: 0,
    pointHoverRadius: 3.5,
    pointHoverBorderWidth: 2,
    pointHoverBorderColor: color,
    pointHoverBackgroundColor: cssVar("--bg"),
    ...extra,
  };
}

/** 평단가·투자금 계단선. */
export function refLine(label, values, { dash = [], color = cssVar("--ref"), width = 1.5 } = {}) {
  return {
    label,
    data: values,
    borderColor: color,
    backgroundColor: color,
    borderDash: dash,
    borderWidth: width,
    stepped: true,
    pointRadius: 0,
    pointHoverRadius: 2,
  };
}

/** 하나로 합친 투자금 선의 점선 (B). */
const INVEST_DASH = [3, 3];

/** 하나로 합친 투자금 선: 회색(muted) 점선 계단선 (B). */
export function investLine(label, values) {
  return refLine(label, values, { dash: INVEST_DASH, color: cssVar("--muted"), width: 1.4 });
}

/** 하나로 합친 투자금 범례 견본: 그래프와 같은 회색 점선. */
export const INVEST_LOOK = { color: "var(--muted)", dash: INVEST_DASH.join(" "), cap: "butt" };

// ---------- 범례 ----------

/**
 * 범례 항목들. items: { label, value, hidden, toggle?, slot?, look?, ref? }. toggle이 있는 항목은
 * 누르면 onToggle(toggle)을 부르는 버튼이다 (aria-pressed: 보이면 true). 숨김은 색만으로 알리지 않고
 * 줄 긋기와 "숨김" 글자로 알린다. 투자금·평단가는 버튼이 아니다.
 */
export function legendItems(items, onToggle) {
  return items.map((item) => {
    const content = [
      swatch(item.slot, 22, item.look ?? (item.ref ? { color: "var(--ref)" } : {})),
      h("span", { class: "lg-label", text: item.label }),
      h("strong", { text: item.value }),
      // 버튼 안에서는 aria-pressed가 상태를 알리므로 이름이 바뀌지 않게 읽지 않는다 (APG 토글
      // 버튼). 버튼이 아닌 투자금 항목은 상태를 알릴 다른 수단이 없어 읽게 둔다
      item.hidden
        ? h("span", {
            class: "lg-off",
            text: "숨김",
            "aria-hidden": item.toggle ? "true" : null,
          })
        : null,
    ];
    const li = (...children) => h("li", { class: item.hidden ? "off" : null }, ...children);
    if (!item.toggle) return li(...content);
    return li(
      h(
        "button",
        {
          type: "button",
          class: "lg-btn",
          "aria-pressed": String(!item.hidden),
          "data-focus": `legend:${item.toggle}`,
          title: "누르면 그래프에서 숨기거나 다시 보입니다", // 상태와 상관없이 같은 글
          onclick: () => onToggle(item.toggle),
        },
        ...content,
      ),
    );
  });
}

// ---------- 그래프 ----------

/**
 * 선 그래프 하나를 wrap에 만든다 (B 판·눈금·툴팁). aria는 캔버스 aria-label, format은 툴팁 값,
 * tick은 세로 눈금 글이다. plugins(theme)는 그래프마다 더하는 플러그인(분할일 등)을 돌려준다.
 */
export function lineChart(
  ChartJs,
  wrap,
  { aria, labels, datasets, format, tick, log = false, zeroLine = false, plugins = () => [] },
) {
  const canvas = h("canvas", { role: "img", "aria-label": aria });
  wrap.replaceChildren(canvas);
  const theme = chartTheme();
  ChartJs.defaults.font.family = theme.mono; // 축 글자·툴팁은 mono (B)
  const tickText = dateTick(labels);
  return new ChartJs(canvas, {
    type: "line",
    data: { labels, datasets },
    plugins: [plotBoard, crosshair, ...(theme.dark ? [glow] : []), ...plugins(theme)],
    options: {
      responsive: true,
      maintainAspectRatio: false,
      animation: false,
      normalized: true,
      interaction: { mode: "index", intersect: false },
      scales: {
        x: {
          grid: { display: false },
          border: { color: theme.line2 },
          ticks: {
            color: theme.muted,
            font: { size: 11 },
            maxRotation: 0,
            autoSkip: true,
            maxTicksLimit: 8,
            callback(value) {
              return tickText(String(this.getLabelForValue(value)));
            },
          },
        },
        y: {
          type: log ? "logarithmic" : "linear",
          border: { display: false },
          grid: {
            color: (ctx) => (zeroLine && ctx.tick?.value === 0 ? theme.axis : theme.grid),
            lineWidth: (ctx) => (zeroLine && ctx.tick?.value === 0 ? 2 : 1),
            drawTicks: false,
          },
          ticks: {
            color: theme.muted,
            font: { size: 11 },
            padding: 8,
            maxTicksLimit: 7,
            callback: (value) => tick(Number(value)),
          },
        },
      },
      plugins: {
        legend: { display: false },
        crosshair: { color: theme.acc },
        // 툴팁 (B): mono 12px, 강조색 테두리, 날짜는 강조색 굵게. 라이트 툴팁도 어두워서 날짜와
        // 테두리는 두 테마 모두 라임(--tipacc)이다 (라이트 --acc는 어두운 바탕에서 대비가 모자란다)
        tooltip: {
          backgroundColor: theme.tip,
          borderColor: theme.tipacc,
          borderWidth: 1,
          cornerRadius: 8,
          caretSize: 0,
          padding: { x: 12, y: 10 },
          titleColor: theme.tipacc,
          titleFont: { size: 12, weight: 700 },
          titleMarginBottom: 6,
          bodyColor: theme.tipfg,
          bodyFont: { size: 12 },
          boxWidth: 8,
          boxHeight: 8,
          boxPadding: 6,
          usePointStyle: false,
          filter: (item) => item.raw !== null && item.raw !== undefined,
          callbacks: {
            label: (item) => `${item.dataset.label}  ${format(item.raw)}`,
          },
        },
      },
    },
  });
}

// ---------- 그래프 자리 ----------

/** 못 불러올 때 안내의 앞부분. 뒤에 그 탭에서 대신 볼 수 있는 것을 붙인다. */
export const MISSING_LEAD = "그래프 도구(Chart.js)를 불러오지 못했습니다. 새로고침해 주세요.";
const LOADING = "그래프 도구를 불러오는 중입니다…";
const FAILED = "그래프를 그리지 못했습니다. 새로고침한 뒤 다시 계산해 주세요.";

/** 살아 있는 그래프 자리. 테마·글꼴이 바뀌면 모두 다시 그린다. */
const slots = new Set();
/** Chart.js를 기다리는 자리. 받거나 실패하면 다시 그린다. */
const waiting = new Set();
let listening = false;

function drawWaiting() {
  const list = [...waiting];
  waiting.clear();
  for (const slot of list) slot.draw();
}

/**
 * Chart.js가 아직 없으면 안내를 두고 기다린다. index.html의 script는 async라 늦거나 못 받아도
 * 화면은 먼저 뜬다. 실패하면 onerror가, 받았는데 Chart가 없으면 onload(index.html)와 여기서
 * data-failed를 단다. 리스너는 한 번만 건다.
 */
function waitForChartJs(slot, wrap, missing) {
  const script = document.getElementById("chartjs");
  const failed = !script || script.dataset.failed;
  wrap.replaceChildren(h("p", { class: "chart-missing", text: failed ? missing : LOADING }));
  if (failed) return;
  waiting.add(slot);
  if (listening) return;
  listening = true;
  script.addEventListener(
    "load",
    () => {
      if (!globalThis.Chart) script.dataset.failed = "1";
      drawWaiting();
    },
    { once: true },
  );
  script.addEventListener("error", drawWaiting, { once: true });
}

/**
 * 그래프 자리 하나. paint(ChartJs)는 범례·안내를 다시 쓰고, ChartJs가 있으면 lineChart로 만든 그래프를
 * 돌려준다 (Chart.js가 아직 없으면 null을 받는다). draw()는 앞 그래프를 치우고 다시 그린다. wrap이
 * 문서에 없으면 그리지 않는다. 그리다 난 오류는 그래프 자리에 알린다. destroy()는 그래프를 치우고
 * 다시 그리지 않게 자리에서 뺀다. missing은 Chart.js를 못 불러왔을 때 글이다.
 */
export function chartSlot(wrap, paint, { missing }) {
  let chart = null;
  const slot = {
    draw() {
      if (!wrap.isConnected) return;
      try {
        chart?.destroy();
        chart = null;
        const ChartJs = globalThis.Chart ?? null;
        const made = paint(ChartJs);
        if (!ChartJs) waitForChartJs(slot, wrap, missing);
        else chart = made ?? null;
      } catch (error) {
        console.error(error);
        wrap.replaceChildren(h("p", { class: "chart-missing", text: FAILED }));
      }
    },
    destroy() {
      chart?.destroy();
      chart = null;
      slots.delete(slot);
      waiting.delete(slot);
    },
  };
  slots.add(slot);
  return slot;
}

function drawAll() {
  for (const slot of slots) slot.draw();
}

document.addEventListener("themechange", drawAll);
// 캔버스 글자(축·툴팁·분할일)는 그릴 때의 글꼴로 남는다. JetBrains Mono가 늦게 오면 한 번 다시 그린다
document.fonts?.load(`11px "JetBrains Mono"`).then(drawAll, () => {});
