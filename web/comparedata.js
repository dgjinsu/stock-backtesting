// 나란히 비교 (F-21 2/4·3/4): 글, 요청 본문, 색 자리, 칸 상태, 상태 줄 글, 수익률 그래프 모델.
// DOM·window·fetch를 쓰지 않는다. 화면은 compare.js가 그린다 (상세 설계 5절 "나란히 비교").
//
// 칸 상태 (ColumnState)
//   { loading: true }                      계산 중 (compare.js가 만든다)
//   { ok: true, data }                     data는 /api/backtest 응답 {params, results, errors, chart}
//   { ok: false, title, detail, retry }    실패. retry가 참이면 [다시 시도]를 둔다

import { lastValue } from "./chartdata.js";
import { MAX_SYMBOLS, backtestBody } from "./conditions.js";
import { pct } from "./format.js";
import { savedCond } from "./saveddata.js";

export const COMPARE_TITLE = "나란히 비교";
export const COMPARE_BUTTON = "고른 2개 비교";
export const COMPARE_CLOSE = "비교 닫기";
export const COMPARE_LOADING = "두 조건을 계산하는 중입니다…";
export const COMPARE_DONE = "두 조건을 계산했습니다";
export const COMPARE_ONE_FAILED = "두 조건 중 1개는 계산하지 못했습니다";
export const COMPARE_ALL_FAILED = "두 조건 모두 계산하지 못했습니다";
export const COLUMN_LOADING = "계산하는 중…";

const FAILED = "계산하지 못했습니다";
const OFFLINE = "서버에 연결하지 못했습니다. 서버가 켜져 있는지 확인하고 다시 시도해 주세요.";
const CHECK_INPUT = "입력을 확인해 주세요";
const NOTHING = "계산할 수 있는 종목이 없습니다.";

/** 칸을 그리다 던졌을 때. 요약 화면(app.js run)의 그리기 실패와 같은 글이고, 다시 시도는 없다. */
export const DRAW_FAILED = Object.freeze({
  ok: false,
  title: FAILED,
  detail: "결과를 화면에 그리지 못했습니다. 새로고침한 뒤 다시 시도해 주세요.",
  retry: false,
});

/** 저장한 조건(query) → /api/backtest 요청 본문. 서랍에서 그 줄을 눌러 계산할 때와 같다. */
export function compareBody(query) {
  return backtestBody(savedCond(query));
}

/**
 * 두 칸의 종목 → 색 자리 (0..7). 왼쪽 칸 종목 순서대로 매기고, 이어서 오른쪽 칸에만 있는 종목을
 * 매긴다. 같은 종목은 두 칸에서 같은 자리다 (색은 종목에 붙는다). 8개를 넘으면 처음부터 다시 돈다.
 */
export function compareSlots(leftCodes, rightCodes) {
  const slots = new Map();
  for (const code of [...leftCodes, ...rightCodes]) {
    if (!slots.has(code)) slots.set(code, slots.size % MAX_SYMBOLS);
  }
  return slots;
}

function failed(detail, retry) {
  return { ok: false, title: FAILED, detail, retry };
}

/**
 * /api/backtest 답 → 칸 상태. reply는 연결 실패면 null, 아니면 { status, json }이다.
 * 글은 요약 화면(app.js run·renderResult)과 같다. 422는 같은 조건이면 답도 같아 다시 시도를 두지 않는다.
 */
export function columnState(reply) {
  if (!reply) return failed(OFFLINE, true);
  const { status, json } = reply;
  if (status === 422) {
    const messages = (json?.detail ?? []).map((d) => d?.message).filter(Boolean);
    return failed(messages.join(" · ") || CHECK_INPUT, false);
  }
  if (status !== 200 || !json || !Array.isArray(json.results)) {
    return failed(`서버가 계산하지 못했습니다 (HTTP ${status}). 잠시 뒤 다시 시도해 주세요.`, true);
  }
  if (!json.results.length) {
    const reasons = (json.errors ?? []).map((e) => `${e.symbol}: ${e.message}`).join(" ");
    return failed(reasons || NOTHING, true);
  }
  return { ok: true, data: json };
}

/** 상태 줄 글: 하나라도 계산 중이면 계산 중, 아니면 실패한 칸 수에 따라. */
export function compareStatus(columns) {
  if (columns.some((c) => c?.loading)) return COMPARE_LOADING;
  const bad = columns.filter((c) => c?.ok === false).length;
  if (bad === 0) return COMPARE_DONE;
  return bad === 1 ? COMPARE_ONE_FAILED : COMPARE_ALL_FAILED;
}

// ---------- 수익률 그래프 (F-21 3/4) ----------

export const COMPARE_CHART_TITLE = "수익률 그래프";
/** 합친 축의 최대 점 수. 서버가 한 조건의 그래프를 줄이는 기준(engine.build_chart)과 같다. */
export const COMPARE_MAX_POINTS = 1000;
/** 칸 이름. 0이 왼쪽, 1이 오른쪽. */
export const SIDE_LABELS = Object.freeze(["왼쪽", "오른쪽"]);
/** 칸마다 선 모양 (Chart.js borderDash). 왼쪽 실선, 오른쪽 긴 점선. 색은 종목에 붙는다. */
export const SIDE_DASHES = Object.freeze([Object.freeze([]), Object.freeze([7, 4])]);
export const COMPARE_SAMPLED_NOTE =
  "기간이 길어 그래프는 날짜를 골라 그렸습니다. 조건마다 첫날·마지막 날·최고·최저 수익률 날은 " +
  "빠지지 않았고, 한 조건에 없는 날은 그 조건의 바로 앞 값으로 이었습니다. " +
  "계산은 모든 날로 했습니다.";

/** 한 칸만 계산하지 못했을 때 그래프 아래 글. */
export function sideFailedNote(side, name) {
  return `계산하지 못한 ${SIDE_LABELS[side]} 조건(${name})은 그래프에 없습니다.`;
}

/**
 * 한 칸의 값(dates와 같은 길이)을 합친 축에 맞춘다. 그 칸의 첫날보다 앞이나 마지막 날보다 뒤는
 * null이고, 그 사이는 축 날짜와 같거나 앞선 마지막 날의 값이다 (null은 null). 늘 새 배열이다.
 */
export function alignSeries(dates, values, axis) {
  const out = [];
  const last = dates.at(-1);
  let j = -1;
  for (const day of axis) {
    while (j + 1 < dates.length && dates[j + 1] <= day) j += 1;
    out.push(j < 0 || day > last ? null : (values[j] ?? null));
  }
  return out;
}

/** 있는 칸(null이 아닌 chart)의 날짜를 합쳐 중복 없이 오름차순. */
function unionDates(charts) {
  const days = new Set();
  for (const chart of charts) for (const day of chart?.dates ?? []) days.add(day);
  return [...days].sort();
}

/**
 * 합친 날짜(union)가 maxPoints보다 많으면 첫날~끝날 폭을 maxPoints-1등분한 자리마다 그 자리와 같거나
 * 늦은 첫 날짜를 고른다. 첫날·끝날과 union에 있는 must는 늘 넣는다. 늘 새 배열이다.
 */
function reduceAxis(union, must, maxPoints) {
  if (union.length <= maxPoints) return [...union];
  const picked = new Set([union[0], union.at(-1)]);
  const first = Date.parse(union[0]);
  const span = Date.parse(union.at(-1)) - first;
  let j = 0;
  for (let k = 0; k < maxPoints; k += 1) {
    const at = first + (span * k) / (maxPoints - 1);
    while (j < union.length && Date.parse(union[j]) < at) j += 1;
    if (j < union.length) picked.add(union[j]);
  }
  const known = new Set(union);
  for (const day of must) if (known.has(day)) picked.add(day);
  return [...picked].sort();
}

/**
 * 두 칸 chart(null이면 빠진다)의 날짜를 합친 축. 줄일 때는 must(Iterable)의 날짜를 남긴다.
 * 넘긴 배열을 바꾸지 않는다.
 */
export function compareAxis(charts, must, maxPoints = COMPARE_MAX_POINTS) {
  return reduceAxis(unionDates(charts), must, maxPoints);
}

/**
 * 나란히 비교 수익률 그래프 모델. sides는 [{ name, data }] 두 칸이고 data는 /api/backtest 응답이거나
 * 계산하지 못했으면 null이다. slots는 compareSlots의 Map(종목 → 색 자리), hidden은 숨긴 선 key(`칸:종목`)의 Set이다.
 * 두 칸 모두 null이면 null.
 *
 * - labels: 두 칸 날짜를 합친 축. 줄여도 칸마다 첫날·마지막 날·종목별 최고·최저 날은 남긴다.
 *   숨긴 선과 상관없이 같다.
 * - lines: 왼쪽 results 순서, 이어서 오른쪽. 숨긴 선과 chart.series에 없는 종목은 빠진다.
 * - legend: 계산된 칸마다 한 줄. 숨긴 항목도 hidden: true로 남고 마지막 값을 적는다.
 * - notes: 날짜를 골라 그렸으면 COMPARE_SAMPLED_NOTE, 이어서 한 칸만 실패했으면 sideFailedNote.
 */
export function compareChart(sides, slots, hidden = new Set(), maxPoints = COMPARE_MAX_POINTS) {
  const computed = sides.map((side, index) => ({ ...side, index })).filter((s) => s.data);
  if (!computed.length) return null;
  const must = [];
  for (const { data } of computed) {
    must.push(data.chart.dates[0], data.chart.dates.at(-1));
    for (const { summary } of data.results) must.push(summary?.best?.date, summary?.worst?.date);
  }
  const charts = computed.map(({ data }) => data.chart);
  const union = unionDates(charts);
  const labels = reduceAxis(union, must, maxPoints);
  const lines = [];
  const legend = [];
  for (const { name, index: side, data } of computed) {
    const { dates, series } = data.chart;
    const items = [];
    for (const { symbol } of data.results) {
      if (!series[symbol]) continue;
      const key = `${side}:${symbol}`;
      const slot = slots.get(symbol) ?? 0;
      const dash = SIDE_DASHES[side];
      const values = series[symbol].return_pct;
      const off = hidden.has(key);
      items.push({ key, symbol, slot, dash, value: pct(lastValue(values)), hidden: off });
      if (off) continue;
      const label = `${symbol} · ${SIDE_LABELS[side]}`;
      lines.push({
        key,
        side,
        symbol,
        slot,
        dash,
        label,
        values: alignSeries(dates, values, labels),
      });
    }
    legend.push({ side, title: `${SIDE_LABELS[side]} · ${name}`, items });
  }
  const notes = [];
  const serverSampled = charts.some((chart) => chart.total_days > chart.dates.length);
  if (serverSampled || labels.length < union.length) notes.push(COMPARE_SAMPLED_NOTE);
  if (computed.length === 1) {
    const failed = sides.findIndex((side) => !side.data);
    notes.push(sideFailedNote(failed, sides[failed].name));
  }
  return { labels, lines, legend, notes, aria: compareAria(legend, sides) };
}

/** 그래프 aria: 칸마다 이름과 종목별 마지막 값, 숨긴 항목 뒤에 "(숨김)". */
function compareAria(legend, sides) {
  const rows = legend.map(({ side, items }) => {
    const values = items.map((item) => {
      const tail = item.hidden ? " (숨김)" : "";
      return `${item.symbol} 마지막 ${item.value}${tail}`;
    });
    return ` ${SIDE_LABELS[side]} ${sides[side].name}: ${values.join(", ")}.`;
  });
  return `${COMPARE_CHART_TITLE}.${rows.join("")}`;
}
