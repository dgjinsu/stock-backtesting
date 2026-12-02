// 전략 비교 탭(F-15)의 DOM 없는 부분. node --test로 시험한다. 그리는 쪽은 strategy.js다.
// 요청 본문·저장 키·요청 묶음(결정 보드 d63), 탭 글, 카드 모델과 가장 좋은 값, 기준 종목·오류·저장본 글,
// 계산 방법 세 칸, 평가금 추이 그래프 모델(#66), 며칠에 사면 좋았을까·언제 시작했어도 모델과 글(#67).
// 글의 이평선 기간·금액·주기는 늘 그 응답의 params로 만든다 (계산 중 흐린 앞 응답 옆에 새 값이 붙지 않게).

import { lastValue, sampledNote } from "./chartdata.js";
import { BUY_RULES, RULE_MA_DAYS, RULE_SWITCH_REF, backtestBody } from "./conditions.js";
import { freqText, investLabel, money, pct, price, qty, rate, shownPrice } from "./format.js";
import { josa } from "./insights.js";
import { bestIndexes, refStaleAlert } from "./results.js";

/** 전략 다섯 개. engine.RULES와 같은 순서다 (상세 설계 4절 strategies). */
export const STRATEGY_KEYS = ["none", "ma_dip", "ma_hot", "switch", "lump_sum"];
/** 이평선 기간 (F-15, 상세 설계 4절 ma_days 검사). 처음은 RULE_MA_DAYS(200). */
export const MA_CHOICES = [20, 60, 120, 200];
export const STRATEGY_TITLE = "같은 돈, 다른 규칙";
export const STRATEGY_LOADING = "전략 5개를 계산하는 중…";
/** 기준 종목은 화면에서 고르지 않고 늘 QQQ다 (결정 d43, 시안 "레버리지 전환의 기준 종목: QQQ"). */
export const REF_LINE = `레버리지 전환의 기준 종목: ${RULE_SWITCH_REF}`;
/** 탭 끝 안내 (F-15). */
export const STRATEGY_NOTES = [
  "전략은 사기만 합니다. 이평선 아래로 내려갈 때 파는 전략은 다루지 않습니다.",
  "과거에 잘 맞은 규칙이 앞으로도 맞는다는 뜻이 아닙니다. 기간을 바꿔 보면 순위가 바뀔 수 있습니다.",
];
/** /api/backtest에만 있는 칸. 전략 요청 본문에서 뺀다 (그 밖의 조건 칸은 따라온다). */
const BACKTEST_ONLY = ["symbols", "rule", "tax", "ma_days", "switch_ref", "include_daily"];

/** 카드 이름 (결정 보드 d64): 조건 패널 매수 규칙(F-17) 이름에 "기본 적립"·"일시금"을 더한다. */
export function strategyName(key) {
  if (key === "none") return "기본 적립";
  if (key === "lump_sum") return "일시금";
  return BUY_RULES.find((r) => r.key === key)?.name ?? key;
}

/**
 * /api/strategy 요청 본문 (상세 설계 4절). cond는 보이는 결과를 계산한 조건(resultView.shown)이다.
 * backtestBody(cond)에서 백테스트 전용 칸을 빼고 종목·이평선·기준 종목을 넣는다. 그래서 backtestBody에
 * 새로 생기는 조건 칸(예: F-24 include_fx, 결정 d74)은 손대지 않아도 같은 값으로 따라온다.
 * 매수 규칙·양도세는 싣지 않는다 (기능 명세 "v2 화면 흐름" 3). 기준 종목은 늘 QQQ다 (결정 d43).
 */
export function strategyBody(cond, symbol, maDays) {
  const body = backtestBody(cond);
  for (const key of BACKTEST_ONLY) delete body[key];
  return { symbol, ...body, ma_days: maDays, switch_ref: RULE_SWITCH_REF };
}

/** 응답을 저장해 두는 키: (종목, 이평선) (결정 보드 d63). */
export function strategyKey(symbol, maDays) {
  return `${symbol}|${maDays}`;
}

/** 고른 종목: 다시 계산해도 그 종목이 있으면 그대로, 없으면 첫 종목. */
export function pickSymbol(symbols, previous) {
  return symbols.includes(previous) ? previous : (symbols[0] ?? null);
}

/** 금액 글 뒤 목적격 조사: "200만원을", "$1,500.00를". */
function withObject(text) {
  return `${text}${text.endsWith("원") ? "을" : "를"}`;
}

/** 탭 맨 위 소개 글. 시안의 "매달"은 어느 주기에도 맞게 "매번"으로 쓴다. */
export function strategyIntro(params) {
  const amount = withObject(money(params.amount, params.currency));
  return `매번 ${amount} 넣는 건 같고, 언제 얼마나 살지만 바꿔 봅니다. 전략은 종목 하나씩 계산합니다.`;
}

/** 수익률 손익 색: 화면에 보이는 자리로 0이면 색이 없다. */
function toneOf(value, digits) {
  if (value === null || value === undefined) return "";
  const shown = Number(value.toFixed(digits));
  if (shown > 0) return "pos";
  if (shown < 0) return "neg";
  return "";
}

/**
 * 카드 칸 (F-15). better·digits는 bestIndexes 인자: 높을수록 좋은 칸(수익률·XIRR·최저 수익률), 낮을수록
 * 좋은 칸(평단가). 평가금은 칸이 아니라 크게 쓰는 값이고(투자금이 같아 수익률과 순서가 같다), 남은 현금은
 * 굵게 하지 않는다. 견주는 값은 화면에 보이는 자리다 (results.js 비교 표와 같은 규칙).
 */
function cellColumns(assetCurrency, investCurrency) {
  return [
    { key: "return_pct", label: "수익률", text: (v) => pct(v), tone: 2, better: "high", digits: 2 },
    { key: "xirr_pct", label: "XIRR", text: (v) => pct(v), tone: null, better: "high", digits: 2 },
    {
      key: "avg_cost_asset",
      label: "평단가",
      text: (v) => price(v, assetCurrency),
      tone: null,
      better: "low",
      digits: (v) => shownPrice(v, assetCurrency),
    },
    {
      key: "worst_return_pct",
      label: "최저 수익률",
      text: (v) => pct(v, 1),
      tone: 1,
      better: "high",
      digits: 1,
    },
    {
      key: "leftover_cash_invest",
      label: "남은 현금",
      text: (v) => money(v, investCurrency),
      tone: null,
      better: null,
      digits: 2,
    },
  ];
}

/** 일시금 총액: 응답의 일시금 invested, 없으면 금액 × 매수일 수 (카드 규칙 글과 그래프 부제가 같이 쓴다). */
function lumpTotalOf(response, buys) {
  const { params, result } = response;
  return result.strategies.lump_sum?.invested ?? params.amount * (buys ?? 0);
}

/**
 * 카드 5장 모델 (F-15, STRATEGY_KEYS 순서). response는 result가 null이 아닌 /api/strategy 응답,
 * buys는 같은 종목 /api/backtest 결과의 summary.buys다 (같은 조건이라 매수일 수가 같다, 결정 보드 d57).
 * 카드: { key, name, rule, base, value, cells: [{ key, label, text, tone, best }], foot, error }.
 * 계산하지 못한 전략(기준 종목만 실패한 레버리지 전환, 결정 d31)은 error { title, detail }, value null,
 * cells []이고, 가장 좋은 값은 남은 카드끼리 고른다.
 */
export function strategyCards(response, buys) {
  const { params, result, errors = [] } = response;
  const invest = params.currency;
  const amount = params.amount;
  const ma = params.ma_days ?? RULE_MA_DAYS;
  const ref = params.switch_ref ?? RULE_SWITCH_REF;
  const n = (value) => (value ?? 0).toLocaleString("ko-KR");
  const columns = cellColumns(result.currency, invest);
  const strategies = STRATEGY_KEYS.map((key) => result.strategies[key] ?? null);
  const best = columns.map((c) =>
    bestIndexes(
      strategies.map((s) => s?.[c.key] ?? null),
      c.better,
      c.digits,
    ),
  );
  const lumpTotal = lumpTotalOf(response, buys);
  const rules = {
    none: `${freqText(params.freq, params.anchor)} ${money(amount, invest)}`,
    ma_dip: `${ma}일선 아래면 ${money(amount * 2, invest)}, 위면 ${money(amount / 2, invest)} (같은 예산)`,
    ma_hot: `${ma}일선보다 20% 넘게 위면 ${money(amount / 2, invest)}만`,
    switch: `${ref}${josa(ref, "이/가")} ${ma}일선 위일 때만 ${result.symbol} 사기, 아래면 현금으로 모아 두기`,
    lump_sum: `${result.chart.dates[0]}에 ${withObject(money(lumpTotal, invest))} 한 번에`,
  };
  const foot = (key, s) =>
    ({
      none: `${n(buys)}번 모두 ${money(amount, invest)}씩`,
      ma_dip: `${ma}일선 아래였던 매수일 ${n(s.rule_days)}번 / ${n(buys)}번`,
      ma_hot: `과열이었던 매수일 ${n(s.rule_days)}번 / ${n(buys)}번`,
      switch: `쉰 매수일 ${n(s.rule_days)}번 / ${n(buys)}번, 다음 매수일에 모아서 삼`,
      lump_sum: `첫 매수일에 ${n(buys)}번 몫을 한 번에`,
    })[key];
  return STRATEGY_KEYS.map((key, i) => {
    const s = strategies[i];
    const card = { key, name: strategyName(key), rule: rules[key], base: key === "none" };
    if (s === null) {
      const reason = errors.find((e) => e.symbol === ref)?.message ?? "";
      return {
        ...card,
        value: null,
        cells: [],
        foot: null,
        error: {
          title: "계산하지 못했습니다",
          detail:
            `기준 종목 ${ref}를 받지 못해 레버리지 전환은 계산하지 못했습니다. ${reason}`.trim(),
        },
      };
    }
    return {
      ...card,
      value: money(s.value, invest),
      cells: columns.map((c, j) => ({
        key: c.key,
        label: c.label,
        text: c.text(s[c.key]),
        tone: c.tone === null ? "" : toneOf(s[c.key], c.tone),
        best: best[j].has(i),
      })),
      foot: foot(key, s),
      error: null,
    };
  });
}

// ---------- 평가금 추이 (#66) ----------

export const STRATEGY_CHART_TITLE = "평가금 추이";
export const INVESTED_LABEL = "누적 투자금 (적립)";

/**
 * 전략 선 모양 (시안 v2 전략 비교, B 토큰). color는 CSS 변수 이름, dash는 Chart.js borderDash 배열이다.
 * 기본 적립만 글자색·실선·굵게, 나머지 넷은 색과 선 모양이 서로 다르다.
 */
export const STRATEGY_LINES = {
  none: { color: "--text", dash: [], width: 2.5 },
  ma_dip: { color: "--c1", dash: [7, 4], width: 1.8 },
  ma_hot: { color: "--c3", dash: [2, 3], width: 1.8 },
  switch: { color: "--c2", dash: [], width: 1.8 },
  lump_sum: { color: "--c7", dash: [10, 3, 2, 3], width: 1.8 },
};

/**
 * 전략별 평가금 추이 그래프 모델 (F-15). response는 result가 null이 아닌 /api/strategy 응답, hidden은 범례로
 * 숨긴 전략 key의 Set이다 (바꾸지 않는다).
 * - lines: STRATEGY_KEYS 순서 중 chart.series에 있고 숨기지 않은 전략. 계산하지 못한 전략(기준 종목만
 *   실패한 레버리지 전환, 결정 d31)은 series에 없어 선·범례·aria에서 빠진다.
 * - legend: series에 있는 전략 전부와 마지막 평가금(카드 평가금과 같다, 9-8 보는 기간 없음).
 * - invested: 기본 적립의 누적 투자금 계단선 (늘 보인다). note: 점을 줄였으면 F-07 안내.
 */
export function strategyChart(response, hidden = new Set()) {
  const { params, result } = response;
  const chart = result.chart;
  const series = chart.series ?? {};
  const currency = params.currency;
  const keys = STRATEGY_KEYS.filter((key) => series[key]);
  const legend = keys.map((key) => ({
    key,
    label: strategyName(key),
    value: money(lastValue(series[key].value), currency),
    color: STRATEGY_LINES[key].color,
    dash: STRATEGY_LINES[key].dash,
    hidden: hidden.has(key),
  }));
  const lines = keys
    .filter((key) => !hidden.has(key))
    .map((key) => ({
      key,
      label: strategyName(key),
      values: series[key].value,
      ...STRATEGY_LINES[key],
    }));
  const investedValues = series.none?.invested;
  const invested = investedValues
    ? {
        label: INVESTED_LABEL,
        values: investedValues,
        value: money(lastValue(investedValues), currency),
      }
    : null;
  const parts = legend.map((i) => `${i.label} 마지막 ${i.value}${i.hidden ? " (숨김)" : ""}`);
  if (invested) parts.push(`${invested.label} 마지막 ${invested.value}`);
  return {
    labels: chart.dates,
    currency,
    lines,
    legend,
    invested,
    aria: `${result.symbol} 전략별 평가금 추이 그래프. ${parts.join(", ")}.`,
    note: sampledNote(chart),
  };
}

/** 그래프 부제 (시안): "QLD · 원화 · 일시금은 첫 매수일에 1억 2,000만원을 한 번에 넣은 경우". */
export function strategyChartSubtitle(response, buys) {
  const { params, result } = response;
  const total = withObject(money(lumpTotalOf(response, buys), params.currency));
  return `${result.symbol} · ${investLabel(params.currency)} · 일시금은 첫 매수일에 ${total} 한 번에 넣은 경우`;
}

// ---------- 며칠에 사면 좋았을까·언제 시작했어도 (#67, 9-7) ----------

export const ANCHOR_TITLE = "며칠에 사면 좋았을까";
export const START_TITLE = "언제 시작했어도?";
/** anchor_sweep 키 29개(1~28일, 말일 31)이자 점그래프 x 자리 순서. */
export const ANCHOR_DAYS = [...Array.from({ length: 28 }, (_, i) => i + 1), 31];
export const ANCHOR_EMPTY = "29개 기준일 모두 값이 없어 그릴 점이 없습니다.";
export const START_EMPTY = "시작할 달이 없습니다 (끝날짜가 든 달의 6개월 전 달까지만 봅니다).";
/** 점그래프 x 눈금 기준일. */
const ANCHOR_X = [1, 5, 10, 15, 20, 25, 31];
/** 막대그래프 x 눈금은 이보다 많으면 솎는다. */
const MAX_X_TICKS = 10;

/** 좌표는 0~1 비율이고 소수 4자리로 둔다 (그리는 쪽이 퍼센트로 바꾼다). */
const round4 = (value) => Number(value.toFixed(4));

/** 기준일 글: 31은 "말일", 그 밖은 "24일". */
export function dayLabel(day) {
  return day === 31 ? "말일" : `${day}일`;
}

/** 지금 조건의 기준일: 매월이고 1~28일·말일이면 그 날, 아니면(매일·매주·매월 29·30일) null. */
function currentAnchor(params) {
  return params.freq === "monthly" && ANCHOR_DAYS.includes(params.anchor) ? params.anchor : null;
}

/** 가격 글 뒤 조사 "으로/로": "76,325원으로", "$37.97로", "$37.90으로" (숫자는 읽는 소리로). */
function withRo(text) {
  const last = text.at(-1);
  const final = last === "원" || "036".includes(last);
  return `${text}${final ? "으로" : "로"}`;
}

/**
 * 가격 눈금: [lo, hi] 안의 step 배수를 위에서 아래로. step은 {1, 2, 5} × 10^k 가운데 배수가
 * 4개 이하가 되는 가장 작은 값이고 unit(가격 글의 최소 자리)보다 작지 않다.
 */
function priceTicks(lo, hi, unit) {
  const count = (step) => Math.floor(hi / step + 1e-9) - Math.ceil(lo / step - 1e-9) + 1;
  let step = unit;
  for (let k = Math.round(Math.log10(unit)); k < 20; k += 1) {
    const found = [1, 2, 5].map((m) => m * 10 ** k).find((s) => s >= unit && count(s) <= 4);
    if (found) {
      step = found;
      break;
    }
  }
  const ticks = [];
  for (let i = Math.floor(hi / step + 1e-9); i * step >= lo - 1e-9; i -= 1) {
    ticks.push(Number((i * step).toFixed(10)));
  }
  return ticks;
}

/** "24일 $37.57", 같은 화면 값이 여럿이면 "5일·24일 $37.57". */
function namedDays(points) {
  return `${points.map((p) => p.label).join("·")} ${points[0].text}`;
}

/**
 * 며칠에 사면 좋았을까 점그래프 모델 (F-15, 9-7). response는 result가 있는 /api/strategy 응답.
 * 값이 있는 기준일만 점이 되고(null은 그리지 않지만 x 자리는 그대로), 지금 조건 점은 크다(d67).
 * 가장 낮은·높은 점은 화면 값(shownPrice)으로 견주고 여럿이면 모두 칠한다. 모두 같거나 점이 하나면
 * 칠하지 않는다. 세로 범위는 값 범위에 10% 여백이고 0을 넣지 않는다 (결정 보드 d79). 값이 있는 점이
 * 없으면 null.
 */
export function anchorChart(response) {
  const { params, result } = response;
  const currency = result.currency;
  const sweep = result.anchor_sweep ?? {};
  const current = currentAnchor(params);
  const present = ANCHOR_DAYS.map((day, index) => ({
    day,
    index,
    value: sweep[String(day)] ?? null,
  })).filter((p) => p.value !== null);
  if (!present.length) return null;
  const values = present.map((p) => p.value);
  const shown = (v) => shownPrice(v, currency);
  const min = Math.min(...values);
  const max = Math.max(...values);
  const flat = shown(min) === shown(max);
  const lows = flat ? new Set() : bestIndexes(values, "low", shown);
  const highs = flat ? new Set() : bestIndexes(values, "high", shown);
  const unit = currency === "KRW" ? 1 : Math.abs(max) < 1 ? 0.0001 : 0.01;
  // 화면 값이 모두 같으면 원래 값의 작은 차이를 그리지 않는다: 점은 모두 그 값 높이에 두고 범위도 같은
  // 값일 때처럼 잡는다. 글("모두 $37.97로 같습니다")과 그래프가 맞는다 (PR #86 Actions 리뷰)
  const plot = flat ? shown : (v) => v;
  const pmin = plot(min);
  const pmax = plot(max);
  const pad = pmax > pmin ? (pmax - pmin) * 0.1 : Math.max(Math.abs(pmax) * 0.01, unit);
  const lo = pmin - pad;
  const hi = pmax + pad;
  const top = (v) => round4((hi - v) / (hi - lo));
  const left = (index) => round4((index + 0.5) / ANCHOR_DAYS.length);
  const points = present.map((p, i) => {
    const text = price(p.value, currency);
    return {
      day: p.day,
      label: dayLabel(p.day),
      value: p.value,
      text,
      left: left(p.index),
      top: top(plot(p.value)),
      kind: lows.has(i) ? "low" : highs.has(i) ? "high" : "",
      current: p.day === current,
      title: `${dayLabel(p.day)}: 평단가 ${text}`,
    };
  });
  const missing = ANCHOR_DAYS.length - present.length;
  const low = points.filter((p) => p.kind === "low");
  const high = points.filter((p) => p.kind === "high");
  const parts = low.length
    ? [`가장 낮은 ${namedDays(low)}`, `가장 높은 ${namedDays(high)}`]
    : [points.length === 1 ? namedDays(points) : `모든 기준일 ${points[0].text}`];
  const now = points.find((p) => p.current);
  if (now) parts.push(`지금 조건 ${namedDays([now])}`);
  const gap = missing ? ` 값이 없는 기준일 ${missing}개.` : "";
  return {
    currency,
    points,
    missing,
    current,
    yTicks: priceTicks(lo, hi, unit).map((v) => ({ label: price(v, currency), top: top(v) })),
    xTicks: ANCHOR_X.map((day) => ({ label: dayLabel(day), left: left(ANCHOR_DAYS.indexOf(day)) })),
    aria: `${result.symbol} 기준일별 평단가 그래프. ${parts.join(", ")}.${gap}`,
  };
}

/**
 * 며칠에 사면 좋았을까 아래 글 (사실 문장만, d62): 가장 낮은·높은 평단가와 차이(반올림 전 값으로),
 * 지금 조건 점(없으면 d67·d79 문장), 값이 없는 기준일 수.
 */
export function anchorText(response) {
  const chart = anchorChart(response);
  if (!chart) return ANCHOR_EMPTY;
  const { params } = response;
  const { points } = chart;
  const low = points.filter((p) => p.kind === "low");
  const high = points.filter((p) => p.kind === "high");
  const parts = [];
  if (points.length === 1) {
    parts.push(`값이 있는 기준일은 ${points[0].label} 하나뿐입니다 (평단가 ${points[0].text}).`);
  } else if (!low.length) {
    const same = withRo(points[0].text);
    parts.push(`${qty(points.length, 0)}개 기준일의 평단가가 모두 ${same} 같습니다.`);
  } else {
    const values = points.map((p) => p.value);
    const min = Math.min(...values);
    const max = Math.max(...values);
    parts.push(
      `가장 낮은 평단가는 ${namedDays(low)}, 가장 높은 평단가는 ${namedDays(high)}입니다.`,
    );
    parts.push(`차이는 ${rate(((max - min) / min) * 100, 1)}입니다.`);
  }
  const cond = freqText(params.freq, params.anchor);
  if (chart.current === null) {
    parts.push(`지금 조건(${cond})은 매월 1~28일·말일 가운데 하나가 아니라 큰 점이 없습니다.`);
  } else if (points.some((p) => p.current)) {
    parts.push(`큰 점이 지금 조건(${dayLabel(chart.current)})입니다.`);
  } else {
    parts.push(`지금 조건(${cond})은 값이 없어 큰 점이 없습니다.`);
  }
  if (chart.missing) parts.push(`${chart.missing}개 기준일은 값이 없습니다.`);
  return parts.join(" ");
}

/**
 * 수익률 막대 범위: 0을 넣고, step은 {1, 2, 2.5, 5} × 10^k(5 이상) 가운데 칸이 5개 이하가 되는
 * 가장 작은 값. 값이 모두 0이면 0 ~ step.
 */
function returnRange(values) {
  const min = Math.min(0, ...values);
  const max = Math.max(0, ...values);
  const span = (step) => Math.ceil(max / step - 1e-9) - Math.floor(min / step + 1e-9);
  let step = 5;
  for (let k = 0; k < 12; k += 1) {
    const found = [1, 2, 2.5, 5].map((m) => m * 10 ** k).find((s) => s >= 5 && span(s) <= 5);
    if (found) {
      step = found;
      break;
    }
  }
  const lo = Math.floor(min / step + 1e-9) * step;
  const top = Math.ceil(max / step - 1e-9) * step;
  return { lo, hi: top === lo ? lo + step : top, step };
}

/** 막대 x 눈금: 1월인 막대마다 연도. 둘보다 적으면 달마다 "YY-MM". 많으면 첫 것을 남기고 솎는다. */
function monthTicks(months) {
  const n = months.length;
  const at = (i) => round4((i + 0.5) / n);
  let ticks = months.flatMap((m, i) =>
    m.endsWith("-01") ? [{ label: m.slice(0, 4), left: at(i) }] : [],
  );
  if (ticks.length < 2) ticks = months.map((m, i) => ({ label: m.slice(2), left: at(i) }));
  if (ticks.length > MAX_X_TICKS) {
    const every = Math.ceil(ticks.length / MAX_X_TICKS);
    ticks = ticks.filter((_, i) => i % every === 0);
  }
  return ticks;
}

/** 가장 나쁜 시작: 값이 가장 작은 막대, 같으면 앞 달. */
function worstBar(bars) {
  return bars.reduce((worst, bar) => (bar.value < worst.value ? bar : worst));
}

/**
 * 언제 시작했어도 막대그래프 모델 (F-15, 9-7). 시작한 달(키 오름차순)마다 막대 하나, 0% 기준선.
 * 손익 색은 값 < 0이면 neg, 0은 이익 pos다 (insights.js와 같다). start_sweep이 {}면 null.
 */
export function startChart(response) {
  const { result } = response;
  const entries = Object.entries(result.start_sweep ?? {}).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  if (!entries.length) return null;
  const n = entries.length;
  const { lo, hi, step } = returnRange(entries.map(([, v]) => v));
  const top = (v) => round4((hi - v) / (hi - lo));
  const zeroTop = top(0);
  const width = round4(0.76 / n);
  const bars = entries.map(([month, value], i) => {
    const y = top(value);
    const pos = value >= 0;
    return {
      month,
      value,
      text: pct(value),
      tone: pos ? "pos" : "neg",
      left: round4((i + 0.12) / n),
      width,
      top: pos ? y : zeroTop,
      height: pos ? round4(zeroTop - y) : round4(y - zeroTop),
      title: `${month} 시작: 수익률 ${pct(value)}`,
    };
  });
  const yTicks = [];
  for (let v = hi; v >= lo - 1e-9; v -= step) {
    const value = Number(v.toFixed(10));
    yTicks.push({ label: pct(value, 0), top: top(value) });
  }
  const gains = bars.filter((b) => b.tone === "pos").length;
  const losses = n - gains;
  const worst = worstBar(bars);
  return {
    bars,
    zeroTop,
    yTicks,
    xTicks: monthTicks(bars.map((b) => b.month)),
    gains,
    losses,
    aria:
      `${result.symbol} 시작 달별 지금 수익률 막대그래프. ` +
      `${bars[0].month} ~ ${bars.at(-1).month} ${qty(n, 0)}개월 중 ` +
      `이익 ${qty(gains, 0)}개월, 원금 아래 ${qty(losses, 0)}개월. ` +
      `가장 나쁜 시작 ${worst.month} ${worst.text}.`,
  };
}

/**
 * 언제 시작했어도 아래 글 (사실 문장만, d62): 원금 아래인 달이 끝에 몰려 있으면(첫 손실 달부터 끝까지
 * 모두 손실) 경계 두 달, 섞여 있으면 개월 수, 모두 이익·모두 원금 아래(d79)·비었음.
 */
export function startText(response) {
  const chart = startChart(response);
  if (!chart) return START_EMPTY;
  const { bars, gains, losses } = chart;
  const n = qty(bars.length, 0);
  const worst = worstBar(bars);
  if (!losses) return `${n}개월 모두 지금 이익입니다.`;
  if (!gains) {
    return `${n}개월 모두 지금 원금 아래입니다 (가장 나쁜 ${worst.month} 시작 ${worst.text}).`;
  }
  const k = bars.findIndex((b) => b.tone === "neg");
  if (k >= 1 && bars.slice(k).every((b) => b.tone === "neg")) {
    return (
      `${bars[k - 1].month}까지 시작했다면 지금 모두 이익입니다. ` +
      `${bars[k].month} 이후에 시작했다면 아직 원금 아래입니다 ` +
      `(${qty(bars.length - k, 0)}개월, 가장 나쁜 ${worst.month} 시작 ${worst.text}).`
    );
  }
  return (
    `${n}개월 중 ${qty(gains, 0)}개월은 지금 이익, ${qty(losses, 0)}개월은 원금 아래입니다. ` +
    `가장 나쁜 시작은 ${worst.month} ${worst.text}입니다.`
  );
}

/** 며칠에 부제 (시안): "QLD · 매월 1일 ~ 28일, 말일에 각각 샀을 때의 평단가". */
export function anchorSubtitle(response) {
  return `${response.result.symbol} · 매월 1일 ~ 28일, 말일에 각각 샀을 때의 평단가`;
}

/** 언제 시작 부제 (시안, 지금 주기로): "그 달부터 지금까지 매월 1일 200만원을 샀다면, 지금 수익률". */
export function startSubtitle(response) {
  const { params } = response;
  const amount = withObject(money(params.amount, params.currency));
  return `그 달부터 지금까지 ${freqText(params.freq, params.anchor)} ${amount} 샀다면, 지금 수익률`;
}

/** 두 바꿔 보기 위 안내: 정수 주만이면 전략 카드와 계산 방식이 다르다 (상세 설계 4절, 결정 d28). */
export function sweepNote(params) {
  return params.fractional === false
    ? "며칠에·언제 시작은 정수 주만으로, 전략 카드는 소수점 매수로 계산했습니다"
    : null;
}

/** 계산 방법 세 칸 (시안). 금액은 투자 통화, 현금은 종목 통화, 이평선 기간은 그 응답의 값이다. */
export function methodCells(response) {
  const { params, result } = response;
  const amount = money(params.amount, params.currency);
  const ma = params.ma_days ?? RULE_MA_DAYS;
  return [
    {
      title: "같은 예산",
      text:
        `매번 ${withObject(amount)} 현금에 넣고, 규칙이 정한 만큼(${amount} × 배수)만 꺼내 삽니다. ` +
        "현금이 모자라면 있는 만큼만. 투자금은 기본 적립과 똑같이 늘어납니다.",
    },
    {
      title: "안 쓴 현금도 평가금",
      text:
        `규칙 때문에 덜 산 돈은 ${investLabel(result.currency)} 현금으로 들고 있고, 평가금에 넣어 ` +
        "비교합니다. 그래서 덜 사는 규칙은 오를 때 손해를 봅니다.",
    },
    {
      title: "미래 데이터 금지",
      text: `매수일의 ${ma}일선은 그날 종가까지로만 계산합니다. 상장 후 ${ma}거래일 전에는 배수 1로 삽니다.`,
    },
  ];
}

/** 정수 주만으로 요청했으면 카드 위 안내 (계산 규칙 9-6, 결정 d28). 아니면 null. */
export function fractionalNote(params) {
  return params.fractional === false ? "전략은 소수점 매수로 계산합니다" : null;
}

/** 기준 종목이 결과 종목에 없어 따로 받아 썼으면 안내 (시안 v2 늘어나는 상태 5, 결정 보드 d65). */
export function refFetchedNote(resultSymbols, response) {
  const ref = response.result?.switch_ref;
  if (!ref || resultSymbols.includes(ref.symbol)) return null;
  return `레버리지 전환의 기준 종목 ${ref.symbol}를 따로 받아 썼습니다. 기준 종목은 계산에만 쓰고 결과 카드에는 넣지 않습니다.`;
}

/**
 * 저장본으로 계산했다는 F-10 노랑 알림들 [{ title, detail }]: 종목(종목이나 환율이 저장본, result.stale)
 * 다음 기준 종목(switch_ref.stale, results.js refStaleAlert와 같은 글). /api/strategy에는 stale_sources가
 * 없어 날짜는 종목의 data_through다.
 */
export function strategyStale(response) {
  const { result, params } = response;
  const alerts = [];
  if (result.stale) {
    alerts.push({
      title:
        `${result.symbol}${josa(result.symbol, "은/는")} ` +
        `${result.data_through}까지 저장된 데이터로 계산했습니다.`,
      detail: "Yahoo Finance에서 새로 받지 못했습니다.",
    });
  }
  const ref = refStaleAlert([result], params);
  if (ref) alerts.push(ref);
  return alerts;
}

/**
 * 탭 안 F-10 빨강 상자 { title, detail }. reply는 연결 실패면 null, 아니면 { status, json }이다.
 * 기준 종목만 실패한 응답은 카드를 그리므로 null이다. 글은 app.js의 연결·HTTP 오류와 종목 알림과 같다.
 */
export function failureOf(reply, symbol) {
  if (reply === null || reply === undefined) {
    return {
      title: "계산하지 못했습니다",
      detail: "서버에 연결하지 못했습니다. 서버가 켜져 있는지 확인하고 다시 시도해 주세요.",
    };
  }
  if (reply.status !== 200 || !reply.json) {
    return {
      title: "계산하지 못했습니다",
      detail: `서버가 계산하지 못했습니다 (HTTP ${reply.status}). 잠시 뒤 다시 시도해 주세요.`,
    };
  }
  if (reply.json.result) return null;
  const errors = reply.json.errors ?? [];
  const line = errors.find((e) => e.symbol === symbol) ?? errors[0];
  return {
    title: `${symbol}${josa(symbol, "은/는")} 계산하지 못했습니다.`,
    detail: line?.message ?? "",
  };
}

/** 저장해 둘 응답: 200이고 결과가 있고 오류가 없을 때만 (실패와 기준 종목만 실패는 다시 부른다). */
export function canStore(reply) {
  return Boolean(
    reply && reply.status === 200 && reply.json?.result && (reply.json.errors ?? []).length === 0,
  );
}

/**
 * 요청 묶음 (결정 보드 d63). send(body)는 /api/strategy를 부르고 연결 실패면 null, 아니면
 * { status, json }을 준다. pick(key, body)는 { reply, latest }를 준다. select(key)는 보내지 않고 고른 key만
 * 알린다 (이미 그렸거나 저장한 key로 돌아갈 때. 그러면 가는 중인 앞 요청은 latest가 아니다).
 * - 저장한 key면 보내지 않는다. 가는 중인 같은 key면 그 요청을 같이 기다린다.
 * - 응답은 canStore일 때만 저장한다. 늦게 온 앞 요청도 저장한다 (다시 고르면 바로 그린다).
 * - latest는 응답이 왔을 때 그 key가 마지막으로 고른 key인지다. 그리는 쪽은 latest일 때만 그린다.
 */
export function strategyRequests(send) {
  const saved = new Map();
  const pending = new Map();
  let lastKey = null;
  return {
    saved: (key) => saved.get(key),
    select(key) {
      lastKey = key;
    },
    async pick(key, body) {
      lastKey = key;
      if (saved.has(key)) return { reply: saved.get(key), latest: lastKey === key };
      let request = pending.get(key);
      if (!request) {
        request = Promise.resolve()
          .then(() => send(body))
          .catch(() => null)
          .then((reply) => {
            if (canStore(reply)) saved.set(key, reply);
            return reply;
          })
          .finally(() => pending.delete(key));
        pending.set(key, request);
      }
      const reply = await request;
      return { reply, latest: lastKey === key };
    },
  };
}
