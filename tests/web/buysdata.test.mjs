// web/buysdata.js 매수 내역 탭의 DOM 없는 부분 (F-16, #68): 거르기, 15줄 쪽, 분할 줄 자리, 위 요약,
// 두 열 칸, 열 설명, 머리·카드 매수 글, 칸 글. node --test로 돈다.
// 함수 이름·반환 모양·규칙은 이슈 #68의 설계 메모(architect)를 따른다.
// 뒤쪽(#69): 평단가 변화 그래프 모델, 결과 머리 두 줄, CSV 옵션(조건 한 줄·패널 글·파일·날마다 평가금 확인).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import {
  AVG_CHART_EMPTY,
  AVG_CHART_NOTE,
  AVG_CHART_TITLE,
  BUYS_INTRO,
  CHEAP_LABEL,
  CSV_DEFAULTS,
  DAILY_STALE,
  NO_ROWS,
  PAGE_ROWS,
  RETURN_COLUMNS,
  avgCostChart,
  buyCell,
  buyYears,
  buysPage,
  buysSummary,
  cardBuysText,
  cheapLocked,
  columnsNote,
  csvChoices,
  csvCondition,
  csvFile,
  dailyOf,
  headLines,
  headerBuysText,
  nextView,
  pageItems,
  returnCell,
} from "../../web/buysdata.js";
import { buysCsv } from "../../web/chartdata.js";
import { price } from "../../web/format.js";
import { NO_WHOLE_SHARE_REASON, avgInvestReason } from "../../web/results.js";

const MINUS = "−"; // U+2212 (format.js MINUS)
const DASH = "–"; // U+2013, "60회 중 1–15회 표시"의 사이 표시

const EXPECTED = JSON.parse(
  readFileSync(new URL("../fixtures/expected.json", import.meta.url), "utf8"),
);
const V2 = EXPECTED.v2;
const caseOf = (name) => EXPECTED.cases.find((c) => c.name === name).results;

// ---------- 9-8 조건의 데이터 (결정 d68: expected.json 값은 거기서, 60줄은 상수로) ----------

/**
 * QLD 9-8 조건(매월 1일 200만원, 2021-11-25 ~ 2026-11-24, 원화, 기본 규칙)의 매수 60회:
 * [날짜, 매수 가격(달러), 이 회차 지금(lot_return_pct, %)].
 * 출처: tests/fixtures/yahoo로 부른 POST /api/backtest(위 조건, 종목 QQQ·QLD·TQQQ·SOXL, rule none)
 * 응답의 results[QLD].buys에서 date·price·lot_return_pct만 옮겼다. 스냅숏 파일은 두지 않는다.
 * 맞는지는 아래 "QLD_ROWS:"·"SWITCH_RESTS:" 테스트가 expected.json v2와 맞춰 본다.
 */
const QLD_ROWS = [
  ["2021-12-01", 42.32, 93.09],
  ["2022-01-03", 45.435, 79.11],
  ["2022-02-01", 37.295, 115.06],
  ["2022-03-01", 32.24, 149.65],
  ["2022-04-01", 35.935, 121.48],
  ["2022-05-02", 27.495, 178.45],
  ["2022-06-01", 24.965, 211.8],
  ["2022-07-01", 20.975, 257.87],
  ["2022-08-01", 25.98, 185.69],
  ["2022-09-01", 23.2, 210.4],
  ["2022-10-03", 19.195, 249.88],
  ["2022-11-01", 19.145, 254.38],
  ["2022-12-01", 21.49, 251.45],
  ["2023-01-03", 17.275, 340.54],
  ["2023-02-01", 22.155, 254.08],
  ["2023-03-01", 20.53, 256.25],
  ["2023-04-03", 24.66, 200.25],
  ["2023-05-01", 24.805, 191.42],
  ["2023-06-01", 29.37, 148.99],
  ["2023-07-03", 32.345, 127.2],
  ["2023-08-01", 34.32, 120.39],
  ["2023-09-01", 33.095, 120.49],
  ["2023-10-02", 30.15, 137.13],
  ["2023-11-01", 29.19, 145.26],
  ["2023-12-01", 34.555, 115.73],
  ["2024-01-02", 36.72, 103.5],
  ["2024-02-01", 40.03, 81.02],
  ["2024-03-01", 44.305, 63.4],
  ["2024-04-01", 43.945, 63.5],
  ["2024-05-01", 39.075, 78.54],
  ["2024-06-03", 44.845, 55.95],
  ["2024-07-01", 50.515, 38.63],
  ["2024-08-01", 45.445, 55.49],
  ["2024-09-03", 45.31, 59.49],
  ["2024-10-01", 48.925, 50.2],
  ["2024-11-01", 49.825, 41.3],
  ["2024-12-02", 55.285, 24.9],
  ["2025-01-02", 53.88, 21.75],
  ["2025-02-03", 55.115, 20.39],
  ["2025-03-03", 50.395, 31.39],
  ["2025-04-01", 45.135, 45.49],
  ["2025-05-01", 45.375, 49.62],
  ["2025-06-02", 53.17, 31.54],
  ["2025-07-01", 57.83, 23.95],
  ["2025-08-01", 58.935, 17.86],
  ["2025-09-02", 61.08, 13.61],
  ["2025-10-01", 69.26, -0.54],
  ["2025-11-03", 75.41, -10.19],
  ["2025-12-01", 71.35, -7.57],
  ["2026-01-02", 70.1, -4.49],
  ["2026-02-02", 72.73, -8.27],
  ["2026-03-02", 68.13, -1.37],
  ["2026-04-01", 62.49, 2.89],
  ["2026-05-01", 82.6, -20.61],
  ["2026-06-01", 99.63, -35.62],
  ["2026-07-01", 93.9, -33.53],
  ["2026-08-03", 86.62, -22.28],
  ["2026-09-01", 87.92, -19.55],
  ["2026-10-01", 96.24, -25.98],
  ["2026-11-02", 80.3, -9.19],
];

/**
 * 같은 조건 rule=switch(기준 종목 QQQ 200일선)에서 쉰 회차 번호 (lot_return_pct가 null인 줄).
 * 출처: 같은 조건 rule=switch로 부른 POST /api/backtest 응답의 results[QLD].buys. 나머지 45회의
 * date·price·lot_return_pct는 기본 규칙(QLD_ROWS)과 같다 (이 회차 지금은 매수 가격·환율과 끝날짜 값만 본다).
 */
const SWITCH_RESTS = [3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 41, 42, 53];

/** QLD_ROWS를 API buys 줄 모양으로. rests의 회차는 쉰 줄(lot_return_pct null)로 바꾼다. */
function rowsOf(rests = []) {
  return QLD_ROWS.map(([date, price, lot], i) => ({
    date,
    price,
    lot_return_pct: rests.includes(i + 1) ? null : lot,
  }));
}

const NONE_ROWS = rowsOf();
const SWITCH_ROWS = rowsOf(SWITCH_RESTS);

/**
 * 9-8 조건 QLD summary. expected.json에서 읽는다.
 * - 매수 횟수·평균 매수 환율: v2.metrics. 평단가: v2.strategies.none.avg_cost_asset
 * - 첫·마지막 매수일, 보유 수량, 원화 평단가, 평가 가격·환율: cases "월1일_200만원_5년"의 QLD.
 *   그 사례는 시작일이 하루 이르지만(2021-11-24) 첫 매수가 같은 2021-12-01이라 값이 같다
 *   (아래 "QLD_ROWS:" 테스트가 평단가로 맞춰 본다)
 */
const CASE_QLD = caseOf("월1일_200만원_5년").QLD;
const QLD_SUMMARY = {
  buys: V2.metrics.buys,
  first_buy: CASE_QLD.first_buy,
  last_buy: CASE_QLD.last_buy,
  shares: CASE_QLD.shares,
  avg_cost_asset: V2.strategies.none.avg_cost_asset,
  avg_cost_invest: CASE_QLD.avg_cost_invest,
  avg_buy_fx: V2.metrics.avg_buy_fx,
  eval_price: CASE_QLD.eval_price,
  eval_fx: CASE_QLD.eval_fx,
};

/**
 * 같은 조건 rule=switch의 QLD summary. 평단가는 v2.strategies.switch.avg_cost_asset.
 * 보유 수량 2393.9329는 expected.json에 없어 rule=switch 응답의 summary.shares에서 옮겼다.
 * 매수 규칙은 투자 통화 평단가를 정하지 않는다 (null, 결정 d39).
 */
const SWITCH_SUMMARY = {
  ...QLD_SUMMARY,
  shares: 2393.9329,
  avg_cost_asset: V2.strategies.switch.avg_cost_asset,
  avg_cost_invest: null,
};

/** API 응답의 params (요청 그대로): 9-8 조건. */
const PARAMS = {
  symbols: ["QQQ", "QLD", "TQQQ", "SOXL"],
  start: V2.period[0],
  end: V2.period[1],
  freq: V2.freq,
  anchor: V2.anchor,
  amount: V2.amount,
  currency: V2.invest_currency,
  fractional: true,
  fee_pct: 0,
  tax: false,
  rule: "none",
  ma_days: V2.ma_days,
  switch_ref: V2.switch_ref,
  include_daily: false,
};
const SWITCH_PARAMS = { ...PARAMS, rule: "switch" };

/** 응답의 notes 모양 그대로 (QLD는 분할 하나, TQQQ는 둘. 같은 응답의 results[].notes). */
const QLD_NOTES = ["2025-11-20 2:1 분할 반영"];
const TQQQ_NOTES = ["2022-01-13 2:1 분할 반영", "2025-11-20 2:1 분할 반영"];

/** results 한 줄. 기본은 9-8 QLD 기본 규칙. */
function result({
  symbol = "QLD",
  currency = "USD",
  notes = QLD_NOTES,
  summary = QLD_SUMMARY,
  buys = NONE_ROWS,
} = {}) {
  return { symbol, name: `${symbol} 이름`, currency, notes, summary, buys };
}

const QLD = result();
const QLD_SWITCH = result({ summary: SWITCH_SUMMARY, buys: SWITCH_ROWS });
/** TQQQ도 9-8 조건에서 QLD와 같은 날 산다 (같은 응답). 분할 줄 자리는 날짜만 보므로 QLD 줄을 쓴다. */
const TQQQ = result({ symbol: "TQQQ", notes: TQQQ_NOTES });

/** 처음 보기: 연도 전체(null), 싸게 산 회차만 끔, 1쪽. */
const ALL = { year: null, cheap: false, page: 1 };
const view = (change) => ({ ...ALL, ...change });

/** 쪽의 줄을 짧게: 산 줄은 회차 번호, 분할 줄은 "분할 날짜". */
function shape(lines) {
  return lines.map((line) => (line.kind === "buy" ? line.no : `분할 ${line.date}`));
}

/** a부터 b까지 (b 포함). */
function range(a, b) {
  return Array.from({ length: b - a + 1 }, (_, i) => a + i);
}

const SPLIT_TEXT = "2025-11-20 2:1 분할. 이 위의 가격·수량은 분할 반영값입니다.";

// ---------- 상수가 맞는지 (expected.json과 맞춰 본다) ----------

test("QLD_ROWS: 60회이고 첫·마지막 매수일, 평단가가 expected.json 9-8 값과 같다", () => {
  assert.equal(QLD_ROWS.length, V2.metrics.buys);
  assert.equal(QLD_ROWS[0][0], CASE_QLD.first_buy);
  assert.equal(QLD_ROWS.at(-1)[0], CASE_QLD.last_buy);
  assert.equal(CASE_QLD.avg_cost_asset, V2.strategies.none.avg_cost_asset);
});

test("QLD_ROWS: 1·14·60회의 이 회차 지금이 expected.json v2.buy_rows와 같다", () => {
  const dates = Object.keys(V2.buy_rows);
  assert.deepEqual(
    dates.map((d) => QLD_ROWS.findIndex((r) => r[0] === d) + 1),
    [1, 14, 60],
  );
  for (const date of dates) {
    const row = QLD_ROWS.find((r) => r[0] === date);
    assert.equal(row[2], V2.buy_rows[date].lot_return_pct, date);
  }
});

test("QLD_ROWS: 평단가보다 싸게 산 줄 24회, 평가 가격보다 싸게 산 줄 51회 (v2.metrics)", () => {
  const below = (limit) => QLD_ROWS.filter(([, price]) => price < limit).length;
  assert.equal(below(V2.strategies.none.avg_cost_asset), V2.metrics.buys_below_avg_cost);
  assert.equal(below(CASE_QLD.eval_price), V2.metrics.buys_below_eval_price);
});

test("SWITCH_RESTS: 산 줄 45회, 그중 평단가보다 싼 줄 12회·평가 가격보다 싼 줄 36회", () => {
  const bought = SWITCH_ROWS.filter((r) => r.lot_return_pct !== null);
  const below = (limit) => bought.filter((r) => r.price < limit).length;
  const expected = V2.rule_bought.switch;
  assert.equal(bought.length, expected.bought);
  assert.equal(below(V2.strategies.switch.avg_cost_asset), expected.buys_below_avg_cost);
  assert.equal(below(CASE_QLD.eval_price), expected.buys_below_eval_price);
});

// ---------- 문구 ----------

test("PAGE_ROWS·BUYS_INTRO·CHEAP_LABEL·NO_ROWS: 15줄 쪽과 이슈 #68 문구", () => {
  assert.equal(PAGE_ROWS, 15);
  assert.equal(BUYS_INTRO, "한 번 살 때마다의 가격, 환율, 수량과 그때까지의 평단가");
  assert.equal(CHEAP_LABEL, "지금 평단가보다 싸게 산 회차만");
  assert.equal(NO_ROWS, "조건에 맞는 회차가 없습니다");
});

test("RETURN_COLUMNS: '그날 수익률'과 굵은 '이 회차 지금'", () => {
  assert.deepEqual(RETURN_COLUMNS, [
    { key: "return_pct", title: "그날 수익률" },
    { key: "lot_return_pct", title: "이 회차 지금", strong: true },
  ]);
});

// ---------- 보기 상태 ----------

test("nextView: 종목·연도·체크를 바꾸면 1쪽으로 가고, 쪽을 바꾸면 그 쪽", () => {
  const before = { symbol: "QLD", year: "2022", cheap: false, page: 3 };
  assert.deepEqual(nextView(before, { cheap: true }), {
    symbol: "QLD",
    year: "2022",
    cheap: true,
    page: 1,
  });
  assert.deepEqual(nextView(before, { year: null }), {
    symbol: "QLD",
    year: null,
    cheap: false,
    page: 1,
  });
  assert.deepEqual(nextView(before, { symbol: "TQQQ" }), {
    symbol: "TQQQ",
    year: "2022",
    cheap: false,
    page: 1,
  });
  assert.deepEqual(nextView(before, { page: 2 }), { ...before, page: 2 });
  // 받은 보기는 바꾸지 않는다
  assert.deepEqual(before, { symbol: "QLD", year: "2022", cheap: false, page: 3 });
});

test("buyYears: 그 종목의 매수 연도, 오름차순·중복 없음", () => {
  assert.deepEqual(buyYears(QLD.buys), ["2021", "2022", "2023", "2024", "2025", "2026"]);
  const shuffled = [{ date: "2024-03-01" }, { date: "2022-01-03" }, { date: "2024-01-02" }];
  assert.deepEqual(buyYears(shuffled), ["2022", "2024"]);
  assert.deepEqual(buyYears([]), []);
});

test("cheapLocked: 평단가(summary.avg_cost_asset)가 없을 때만 잠근다", () => {
  assert.equal(cheapLocked(QLD), false);
  assert.equal(cheapLocked(QLD_SWITCH), false);
  assert.equal(cheapLocked(result({ summary: { ...QLD_SUMMARY, avg_cost_asset: null } })), true);
});

// ---------- 거르기·쪽 (QLD 9-8) ----------

test("buysPage: 처음에는 1쪽에 1~15회, '60회 중 1–15회 표시', 쪽 4개", () => {
  const page = buysPage(QLD, ALL);
  assert.equal(page.year, null);
  assert.equal(page.cheap, false);
  assert.equal(page.page, 1);
  assert.equal(page.total, 60);
  assert.equal(page.pages, 4);
  assert.equal(page.first, 1);
  assert.equal(page.last, 15);
  assert.equal(page.status, `60회 중 1${DASH}15회 표시`);
  assert.deepEqual(shape(page.lines), range(1, 15));
  assert.deepEqual(page.lines[0], { kind: "buy", no: 1, row: QLD.buys[0] });
});

test("buysPage: 4쪽은 46~60회, '60회 중 46–60회 표시'", () => {
  const page = buysPage(QLD, view({ page: 4 }));
  assert.equal(page.page, 4);
  assert.equal(page.first, 46);
  assert.equal(page.last, 60);
  assert.equal(page.status, `60회 중 46${DASH}60회 표시`);
  const buys = page.lines.filter((line) => line.kind === "buy");
  assert.deepEqual(
    buys.map((line) => line.no),
    range(46, 60),
  );
  assert.deepEqual(buys.at(-1).row, QLD.buys[59]);
});

test("buysPage: 연도 2022는 12회, '12회 중 1–12회 표시', 회차 번호는 거르기 전 번호", () => {
  const page = buysPage(QLD, view({ year: "2022" }));
  assert.equal(page.year, "2022");
  assert.equal(page.total, 12);
  assert.equal(page.pages, 1);
  assert.equal(page.status, `12회 중 1${DASH}12회 표시`);
  assert.deepEqual(
    page.lines.filter((line) => line.kind === "buy").map((line) => line.no),
    range(2, 13),
  );
});

test("buysPage: 싸게 산 회차만은 24회(v2 buys_below_avg_cost), '24회 중 1–15회 표시', 쪽 2개", () => {
  const page = buysPage(QLD, view({ cheap: true }));
  assert.equal(page.cheap, true);
  assert.equal(page.total, V2.metrics.buys_below_avg_cost);
  assert.equal(page.pages, 2);
  assert.equal(page.status, `24회 중 1${DASH}15회 표시`);
  assert.deepEqual(shape(page.lines), range(3, 17));
});

test("buysPage: 싸게 산 회차만 2쪽은 18~26회, '24회 중 16–24회 표시'", () => {
  const page = buysPage(QLD, view({ cheap: true, page: 2 }));
  assert.equal(page.first, 16);
  assert.equal(page.last, 24);
  assert.equal(page.status, `24회 중 16${DASH}24회 표시`);
  assert.deepEqual(
    page.lines.filter((line) => line.kind === "buy").map((line) => line.no),
    range(18, 26),
  );
});

test("buysPage: 평단가와 같은 가격에 산 회차는 싸게 산 회차가 아니다", () => {
  const rows = [
    { date: "2024-01-02", price: 10, lot_return_pct: 5 },
    { date: "2024-02-01", price: 9.99, lot_return_pct: 5.1 },
    { date: "2024-03-01", price: 10.01, lot_return_pct: 4.9 },
  ];
  const same = result({ notes: [], summary: { ...QLD_SUMMARY, avg_cost_asset: 10 }, buys: rows });
  const page = buysPage(same, view({ cheap: true }));
  assert.equal(page.total, 1);
  assert.deepEqual(shape(page.lines), [2]);
});

test("buysPage: 레버리지 전환의 싸게 산 회차만은 쉰 줄을 빼고 12회 (v2.rule_bought.switch)", () => {
  const page = buysPage(QLD_SWITCH, view({ cheap: true }));
  assert.equal(page.total, V2.rule_bought.switch.buys_below_avg_cost);
  assert.equal(page.status, `12회 중 1${DASH}12회 표시`);
  // 3~14회는 평단가보다 싸지만 쉰 줄이라 빠진다
  assert.deepEqual(
    page.lines.filter((line) => line.kind === "buy").map((line) => line.no),
    range(15, 26),
  );
});

test("buysPage: 없는 쪽(9쪽)은 마지막 쪽(4쪽)으로, 0쪽은 1쪽으로 맞춘다", () => {
  const last = buysPage(QLD, view({ page: 9 }));
  assert.equal(last.page, 4);
  assert.equal(last.status, `60회 중 46${DASH}60회 표시`);
  assert.equal(buysPage(QLD, view({ page: 0 })).page, 1);
});

test("buysPage: 연도 2021과 싸게 산 회차만을 같이 고르면 0회, '조건에 맞는 회차가 없습니다'", () => {
  const page = buysPage(QLD, view({ year: "2021", cheap: true }));
  assert.equal(page.total, 0);
  assert.equal(page.status, NO_ROWS);
  assert.deepEqual(page.lines, []);
});

test("buysPage: 평단가가 없어 잠긴 결과는 싸게 산 회차만을 켜도 거르지 않는다", () => {
  // 정수 주만 사서 끝날짜까지 한 주도 못 산 결과: 모든 줄이 쉼이고 평단가가 없다 (결정 d52 ⑥)
  const rows = NONE_ROWS.slice(0, 3).map((row) => ({ ...row, lot_return_pct: null }));
  const locked = result({
    notes: [],
    summary: { ...QLD_SUMMARY, buys: 3, avg_cost_asset: null, avg_cost_invest: null },
    buys: rows,
  });
  const page = buysPage(locked, view({ cheap: true }));
  assert.equal(page.cheap, false);
  assert.equal(page.total, 3);
  assert.equal(page.status, `3회 중 1${DASH}3회 표시`);
});

test("buysPage: 매일 10년쯤(2,500회)이면 167쪽, 글의 회차 수에 천 단위 쉼표", () => {
  const start = Date.UTC(2016, 0, 4);
  const rows = Array.from({ length: 2500 }, (_, i) => ({
    date: new Date(start + i * 86_400_000).toISOString().slice(0, 10),
    price: 10,
    lot_return_pct: 0,
  }));
  const daily = result({ notes: [], summary: { ...QLD_SUMMARY, buys: 2500 }, buys: rows });
  const first = buysPage(daily, ALL);
  assert.equal(first.pages, 167);
  assert.equal(first.status, `2,500회 중 1${DASH}15회 표시`);
  const last = buysPage(daily, view({ page: 167 }));
  assert.equal(last.first, 2491);
  assert.equal(last.last, 2500);
  assert.equal(last.status, `2,500회 중 2,491${DASH}2,500회 표시`);
});

// ---------- 분할 줄 자리 ----------

test("buysPage 분할 줄: QLD 4쪽 48회(2025-11-03)와 49회(2025-12-01) 사이에 2025-11-20 2:1 분할", () => {
  const page = buysPage(QLD, view({ page: 4 }));
  assert.deepEqual(shape(page.lines), [46, 47, 48, "분할 2025-11-20", ...range(49, 60)]);
  assert.deepEqual(page.lines[3], {
    kind: "split",
    date: "2025-11-20",
    ratio: "2:1",
    text: SPLIT_TEXT,
  });
  for (const no of [1, 2, 3]) {
    const lines = buysPage(QLD, view({ page: no })).lines;
    assert.ok(
      lines.every((line) => line.kind === "buy"),
      `${no}쪽에는 분할 줄이 없다`,
    );
  }
});

test("buysPage 분할 줄: TQQQ는 1쪽 2·3회 사이에 2022-01-13, 4쪽 48·49회 사이에 2025-11-20", () => {
  const first = buysPage(TQQQ, ALL);
  assert.deepEqual(shape(first.lines), [1, 2, "분할 2022-01-13", ...range(3, 15)]);
  assert.deepEqual(first.lines[2], {
    kind: "split",
    date: "2022-01-13",
    ratio: "2:1",
    text: "2022-01-13 2:1 분할. 이 위의 가격·수량은 분할 반영값입니다.",
  });
  const last = buysPage(TQQQ, view({ page: 4 }));
  assert.deepEqual(shape(last.lines), [46, 47, 48, "분할 2025-11-20", ...range(49, 60)]);
  assert.equal(last.lines[3].text, SPLIT_TEXT);
});

test("buysPage 분할 줄: 쪽의 15번째 줄 바로 뒤 분할은 그 쪽 끝에 두고 다음 쪽 맨 앞에는 없다", () => {
  // 가정한 분할: 15회(2023-02-01)와 16회(2023-03-01) 사이
  const boundary = result({ notes: ["2023-02-15 2:1 분할 반영"] });
  const first = buysPage(boundary, ALL);
  assert.deepEqual(shape(first.lines), [...range(1, 15), "분할 2023-02-15"]);
  assert.equal(first.status, `60회 중 1${DASH}15회 표시`); // 분할 줄은 15줄에 세지 않는다
  const second = buysPage(boundary, view({ page: 2 }));
  assert.deepEqual(shape(second.lines), range(16, 30));
});

test("buysPage 분할 줄: 분할일에 산 줄은 분할 뒤라 그 줄 앞에 둔다", () => {
  // 가정한 분할: 3회 매수일(2022-02-01)과 같은 날
  const sameDay = result({ notes: ["2022-02-01 2:1 분할 반영"] });
  assert.deepEqual(shape(buysPage(sameDay, ALL).lines), [1, 2, "분할 2022-02-01", ...range(3, 15)]);
});

test("buysPage 분할 줄: 분할일 전에 산 줄이 없으면 두지 않는다", () => {
  // 가정한 분할: 첫 매수(2021-12-01)보다 앞
  const before = result({ notes: ["2021-11-26 2:1 분할 반영"] });
  for (const no of [1, 2, 3, 4]) {
    const lines = buysPage(before, view({ page: no })).lines;
    assert.ok(
      lines.every((line) => line.kind === "buy"),
      `${no}쪽`,
    );
  }
});

test("buysPage 분할 줄: 싸게 산 회차만이면 분할 전 마지막 보이는 줄(26회) 뒤, 2쪽 끝", () => {
  const first = buysPage(QLD, view({ cheap: true }));
  assert.ok(first.lines.every((line) => line.kind === "buy"));
  const second = buysPage(QLD, view({ cheap: true, page: 2 }));
  assert.deepEqual(shape(second.lines), [...range(18, 26), "분할 2025-11-20"]);
});

test("buysPage 분할 줄: 연도 2025면 48회(2025-11-03) 뒤, 2022면 끝(13회) 뒤, 2026이면 없다", () => {
  const y2025 = buysPage(QLD, view({ year: "2025" }));
  assert.deepEqual(shape(y2025.lines), [...range(38, 48), "분할 2025-11-20", 49]);
  // 거른 목록에서 분할일 전에 산 마지막 보이는 줄이 13회라 그 뒤 (싸게 산 회차만과 같은 규칙)
  const y2022 = buysPage(QLD, view({ year: "2022" }));
  assert.deepEqual(shape(y2022.lines), [...range(2, 13), "분할 2025-11-20"]);
  const y2026 = buysPage(QLD, view({ year: "2026" }));
  assert.equal(y2026.total, 11);
  assert.deepEqual(shape(y2026.lines), range(50, 60));
});

test("buysPage 분할 줄: 쉰 회차도 보이는 줄로 센다 (레버리지 전환 42회 쉼 바로 뒤)", () => {
  // 가정한 분할: 42회(2025-05-01, 쉼)와 43회(2025-06-02) 사이
  const rest = result({
    notes: ["2025-05-15 2:1 분할 반영"],
    summary: SWITCH_SUMMARY,
    buys: SWITCH_ROWS,
  });
  const page = buysPage(rest, view({ page: 3 }));
  assert.deepEqual(shape(page.lines), [...range(31, 42), "분할 2025-05-15", 43, 44, 45]);
});

// ---------- 쪽 번호 ----------

const PAGE_ITEMS = [
  [1, 1, [1]],
  [1, 4, [1, 2, 3, 4]],
  [7, 7, [1, 2, 3, 4, 5, 6, 7]],
  [1, 167, [1, 2, 3, null, 167]],
  [4, 167, [1, 2, 3, 4, 5, 6, null, 167]],
  [6, 167, [1, null, 4, 5, 6, 7, 8, null, 167]],
  [167, 167, [1, null, 165, 166, 167]],
];

for (const [page, pages, items] of PAGE_ITEMS) {
  test(`pageItems: ${pages}쪽 중 ${page}쪽 → ${items.map((i) => i ?? "…").join(" ")}`, () => {
    assert.deepEqual(pageItems(page, pages), items);
  });
}

// ---------- 위 요약 ----------

/** 요약 칸 하나. */
function itemOf(items, key) {
  const item = items.find((i) => i.key === key);
  assert.ok(item, `요약에 ${key} 칸이 없다`);
  return item;
}

test("buysSummary: QLD 기본 규칙 60회 · 2,336.31주 · $37.97(51,363원) · 1,352.57원 · $17.28/$99.63", () => {
  const items = buysSummary(QLD, PARAMS);
  assert.deepEqual(
    items.map((i) => [i.key, i.label, i.text]),
    [
      ["buys", "매수", "60회"],
      ["shares", "보유 수량", "2,336.31주"],
      ["avg", "평단가", "$37.97"],
      ["avg_fx", "평균 매수 환율", "1,352.57원"],
      ["range", "가장 싸게 / 비싸게", "$17.28 / $99.63"],
    ],
  );
  const avg = itemOf(items, "avg");
  assert.equal(avg.sub, "51,363원");
  assert.equal(avg.title, null); // 기본 규칙은 원화 평단가가 있어 이유를 달지 않는다
});

test("buysSummary: 레버리지 전환은 '매수일 60회 · 산 날 45회', 원화 평단가 '—'과 이유(결정 d39)", () => {
  const items = buysSummary(QLD_SWITCH, SWITCH_PARAMS);
  assert.equal(itemOf(items, "buys").text, "매수일 60회 · 산 날 45회");
  assert.equal(itemOf(items, "shares").text, "2,393.93주");
  const avg = itemOf(items, "avg");
  assert.equal(avg.text, "$37.06");
  assert.equal(avg.sub, "—");
  assert.equal(avg.title, avgInvestReason("KRW"));
  assert.equal(itemOf(items, "avg_fx").text, "1,352.57원");
});

test("buysSummary: 가장 싸게 / 비싸게는 산 줄만 본다 (14회 $17.28은 쉼이라 $20.53)", () => {
  assert.equal(itemOf(buysSummary(QLD_SWITCH, SWITCH_PARAMS), "range").text, "$20.53 / $99.63");
});

test("buysSummary: 기본 규칙 정수 주만에 한 주도 못 사 평단가가 없으면 '—'와 그 이유 (결정 d52 ⑥)", () => {
  // 카드 ⓘ(avgInvestTip)와 같은 이유를 요약 평단가 칸에 단다 (PR #79 Actions 리뷰 참고 1)
  const none = result({
    summary: { ...QLD_SUMMARY, avg_cost_asset: null, avg_cost_invest: null, shares: 0 },
    buys: NONE_ROWS.map((row) => ({ ...row, lot_return_pct: null })),
  });
  const avg = itemOf(buysSummary(none, { ...PARAMS, fractional: false }), "avg");
  assert.equal(avg.text, "—");
  assert.equal(avg.sub, "—");
  assert.equal(avg.title, NO_WHOLE_SHARE_REASON);
});

test("buysSummary: 통화가 같으면 평균 매수 환율 칸이 없고 평단가 작은 글씨도 없다", () => {
  // 달러 투자에 달러 종목: cases "월1일_1500달러_5년" QQQ. 원화 투자에 한국 종목: "…_삼성전자".
  // summary는 그 사례 값, avg_buy_fx는 통화가 같아 null (상세 설계 4절). buys는 칸 모양만 보려고
  // 1·60회 두 줄만 둔다: 가격은 QQQ는 9-8 응답, 삼성전자는 tests/fixtures/yahoo/005930.KS.json 종가.
  // lot_return_pct는 산 줄이라는 표시로만 0을 둔다 (값은 이 테스트에서 보지 않는다)
  const usd = caseOf("월1일_1500달러_5년").QQQ;
  const qqq = result({
    symbol: "QQQ",
    notes: [],
    summary: { ...usd, avg_buy_fx: null },
    buys: [
      { date: "2021-12-01", price: 387.12, lot_return_pct: 0 },
      { date: "2026-11-02", price: 681.09, lot_return_pct: 0 },
    ],
  });
  const usdItems = buysSummary(qqq, { ...PARAMS, currency: "USD", amount: 1500 });
  assert.deepEqual(
    usdItems.map((i) => i.key),
    ["buys", "shares", "avg", "range"],
  );
  assert.equal(itemOf(usdItems, "avg").text, "$424.06");
  assert.equal(itemOf(usdItems, "avg").sub, null);

  const krw = caseOf("월1일_200만원_5년_삼성전자")["005930.KS"];
  const samsung = result({
    symbol: "005930.KS",
    currency: "KRW",
    notes: [],
    summary: { ...krw, avg_buy_fx: null },
    buys: [
      { date: "2021-12-01", price: 74_400, lot_return_pct: 0 },
      { date: "2026-11-02", price: 229_000, lot_return_pct: 0 },
    ],
  });
  const krwItems = buysSummary(samsung, PARAMS);
  assert.deepEqual(
    krwItems.map((i) => i.key),
    ["buys", "shares", "avg", "range"],
  );
  assert.equal(itemOf(krwItems, "avg").text, "76,325원");
  assert.equal(itemOf(krwItems, "avg").sub, null);
  assert.equal(itemOf(krwItems, "range").text, "74,400원 / 229,000원");
});

// ---------- 두 열 칸 (그날 수익률, 이 회차 지금) ----------

/** 이슈 #68 완료 기준의 화면 글과 색: [그날 수익률, 이 회차 지금]. */
const SHOWN = {
  "2021-12-01": [
    { text: "0.0%", tone: "" },
    { text: "+93.1%", tone: "pos" },
  ],
  "2023-01-03": [
    { text: `${MINUS}33.5%`, tone: "neg" },
    { text: "+340.5%", tone: "pos" },
  ],
  "2026-11-02": [
    { text: "+107.2%", tone: "pos" },
    { text: `${MINUS}9.2%`, tone: "neg" },
  ],
};

test("returnCell: QLD 1·14·60회 두 열은 소수 1자리, 손익 기호와 색 (v2.buy_rows)", () => {
  for (const [date, row] of Object.entries(V2.buy_rows)) {
    const [day, lot] = SHOWN[date];
    assert.deepEqual(returnCell(row.return_pct), day, `${date} 그날 수익률`);
    assert.deepEqual(returnCell(row.lot_return_pct), lot, `${date} 이 회차 지금`);
  }
});

test("returnCell: 값이 없으면(쉰 회차의 이 회차 지금) '—'에 색 없음", () => {
  assert.deepEqual(returnCell(null), { text: "—", tone: "" });
});

test("returnCell: 0.0%로 보이는 작은 값은 부호와 색이 없다", () => {
  assert.deepEqual(returnCell(-0.04), { text: "0.0%", tone: "" });
  assert.deepEqual(returnCell(0.04), { text: "0.0%", tone: "" });
});

// ---------- 표 아래 열 설명 ----------

const NOTE_HEAD =
  "'그날 수익률'은 그 매수일까지 넣은 돈 기준, '이 회차 지금'은 그날 산 몫만 지금 팔았을 때";

test("columnsNote: 원화 투자는 '(원화)'로 끝난다 (결정 d59, 투자 통화)", () => {
  assert.equal(
    columnsNote(PARAMS, QLD),
    "'그날 수익률'은 그 매수일까지 넣은 돈 기준, '이 회차 지금'은 그날 산 몫만 지금 팔았을 때(원화)",
  );
  assert.equal(columnsNote({ ...PARAMS, include_fx: true }, QLD), `${NOTE_HEAD}(원화)`);
});

test("columnsNote: 달러 투자에 달러 종목은 '(달러)'", () => {
  assert.equal(columnsNote({ ...PARAMS, currency: "USD" }, QLD), `${NOTE_HEAD}(달러)`);
});

test("columnsNote: include_fx가 false이고 통화가 다르면 '(달러, 환율 변동 제외)'", () => {
  assert.equal(
    columnsNote({ ...PARAMS, include_fx: false }, QLD),
    `${NOTE_HEAD}(달러, 환율 변동 제외)`,
  );
});

test("columnsNote: include_fx가 false여도 통화가 같으면 '(달러)'", () => {
  const usd = { ...PARAMS, currency: "USD", include_fx: false };
  assert.equal(columnsNote(usd, QLD), `${NOTE_HEAD}(달러)`);
});

// ---------- 머리·카드의 매수 글 (산 횟수와 매수일 수, PR #48 참고 1) ----------

/** 9-8 조건의 네 종목. 모두 같은 날 60번 산다 (같은 응답). 머리 글은 summary와 쉰 줄만 본다. */
function four(summary, buys) {
  return ["QQQ", "QLD", "TQQQ", "SOXL"].map((symbol) => result({ symbol, summary, buys }));
}

test("headerBuysText: 종목마다 같고 쉰 줄이 없으면 지금 글 그대로", () => {
  assert.equal(
    headerBuysText(four(QLD_SUMMARY, NONE_ROWS)),
    "종목마다 60회 매수 (2021-12-01 ~ 2026-11-02)",
  );
});

test("headerBuysText: 쉰 줄이 있으면 '종목마다 매수일 60회 (…)'", () => {
  assert.equal(
    headerBuysText(four(SWITCH_SUMMARY, SWITCH_ROWS)),
    "종목마다 매수일 60회 (2021-12-01 ~ 2026-11-02)",
  );
});

test("headerBuysText: 매수 횟수가 종목마다 다르면 '매수 58~60회', 쉰 줄이 있으면 '매수일 58~60회'", () => {
  const later = { ...QLD_SUMMARY, buys: 58, first_buy: "2022-02-01" };
  const none = [QLD, result({ symbol: "QQQM", summary: later, buys: NONE_ROWS.slice(2) })];
  assert.equal(headerBuysText(none), "매수 58~60회 (종목마다 다름)");
  const rests = [
    QLD_SWITCH,
    result({ symbol: "QQQM", summary: later, buys: SWITCH_ROWS.slice(2) }),
  ];
  assert.equal(headerBuysText(rests), "매수일 58~60회 (종목마다 다름)");
});

test("cardBuysText: 쉰 줄이 없으면 '60회', 있으면 '매수일 60회 (15회 쉼)'", () => {
  assert.equal(cardBuysText(QLD), "60회");
  assert.equal(cardBuysText(QLD_SWITCH), "매수일 60회 (15회 쉼)");
});

// ---------- 칸 글 (charts.js cell()에서 옮긴 규칙) ----------

/** QLD 9-8 1회 줄 전체 (같은 응답의 results[QLD].buys[0]). */
const QLD_FIRST = {
  date: "2021-12-01",
  price: 42.32,
  fx: 1182.86,
  qty: 39.9531,
  cum_qty: 39.9531,
  avg_cost_asset: 42.32,
  avg_cost_invest: 50059.0,
  invested: 2_000_000.0,
  return_pct: 0.0,
  lot_return_pct: 93.09,
};

test("buyCell: QLD 1회 줄의 칸 글", () => {
  const text = (key) => buyCell(key, QLD_FIRST, QLD, PARAMS);
  assert.equal(text("date"), "2021-12-01");
  assert.equal(text("price"), "$42.32");
  assert.equal(text("fx"), "1,182.86");
  assert.equal(text("qty"), "39.9531");
  assert.equal(text("cum_qty"), "39.9531");
  assert.equal(text("avg_cost_asset"), "$42.32");
  assert.equal(text("avg_cost_invest"), "50,059원"); // 원화 평단가는 줄이지 않는다
  assert.equal(text("invested"), "200만원"); // 누적 투자금은 억·만으로 줄인다
});

test("buyCell: 통화가 같으면 환율은 '—'", () => {
  const usd = { ...PARAMS, currency: "USD" };
  assert.equal(buyCell("fx", { ...QLD_FIRST, fx: 1 }, QLD, usd), "—");
});

test("buyCell: 기본 규칙 정수 주만은 수량 자리를 채우지 않고, 매수 규칙은 4자리를 채운다 (9-6)", () => {
  const row = { ...QLD_FIRST, qty: 47, cum_qty: 47 };
  assert.equal(buyCell("qty", row, QLD, { ...PARAMS, fractional: false }), "47");
  const rule = { ...SWITCH_PARAMS, fractional: false };
  assert.equal(buyCell("qty", row, QLD_SWITCH, rule), "47.0000");
});

test("buyCell: 매수 규칙이라 투자 통화 평단가가 없으면 '—'", () => {
  const row = { ...QLD_FIRST, avg_cost_invest: null };
  assert.equal(buyCell("avg_cost_invest", row, QLD_SWITCH, SWITCH_PARAMS), "—");
});

// ====================================================================================
// 이슈 #69: 평단가 변화 그래프, 결과 머리 두 줄, CSV 옵션, 날마다 평가금 확인 (F-16)
// 이름·모양·글은 이슈 #69 설계 메모와 그 끝 "구현할 때 정한 것"(결정 보드 d82)을 따른다.
// ====================================================================================

/**
 * 9-8 조건 QLD의 매수 60줄 전체 칸(기본 규칙 none, 레버리지 전환 switch)과 data_through.
 * 만든 방법(파일의 source에도 있다): tests/fixtures/yahoo 저장본을 tests/helpers.py FakeYahoo로 물린
 * src.main 앱에 TestClient로 POST /api/backtest를 보낸 응답에서 옮겼다 (네트워크 없음).
 * 회차별 평단가(avg_cost_asset)가 expected.json에 없어 둔 파일이다. 끝 값·쉰 회차·두 열은 바로 아래
 * "web_buys_qld.json:" 테스트가 expected.json·QLD_ROWS와 맞춰 본다.
 */
const BUYS_98 = JSON.parse(
  readFileSync(new URL("../fixtures/web_buys_qld.json", import.meta.url), "utf8"),
);
const fullRows = (rows) =>
  rows.map((cells) => Object.fromEntries(BUYS_98.columns.map((key, i) => [key, cells[i]])));
const FULL_NONE = fullRows(BUYS_98.none);
const FULL_SWITCH = fullRows(BUYS_98.switch);
/** 9-8 응답의 평가 기준일 (results[].data_through, 저장본의 마지막 거래일). */
const DATA_THROUGH = BUYS_98.data_through;

const BOM = "﻿";
const SYMBOLS_98 = ["QQQ", "QLD", "TQQQ", "SOXL"];
/** 9-8 네 종목 값 (expected.json cases "월1일_200만원_5년", QLD_SUMMARY와 같은 출처). */
const CASE_98 = caseOf("월1일_200만원_5년");

/**
 * 9-8 응답의 summary 한 종목. 평균 매수 환율과 거래일 수는 v2.metrics(QLD) 값을 네 종목에 같이 쓴다:
 * 네 종목 모두 같은 날 사고 날짜축이 같아 응답에서도 같다 (1,352.57원, 1,250 거래일).
 */
function summary98(symbol) {
  return {
    ...CASE_98[symbol],
    avg_buy_fx: V2.metrics.avg_buy_fx,
    trading_days: V2.metrics.trading_days,
  };
}

/**
 * 9-8 응답 results 한 줄 (기본 규칙). 줄은 네 종목 모두 QLD 60줄을 쓴다: 네 종목이 같은 날 60번 사고,
 * 다른 종목은 CSV 줄 수·칸 모양과 머리 글만 본다 (평단가 그래프의 값은 QLD로만 본다).
 */
function result98(symbol, change = {}) {
  return {
    symbol,
    name: `${symbol} 이름`,
    currency: "USD",
    notes: symbol === "QLD" ? QLD_NOTES : symbol === "TQQQ" ? TQQQ_NOTES : [],
    data_through: DATA_THROUGH,
    summary: summary98(symbol),
    buys: FULL_NONE,
    ...change,
  };
}

const QLD_98 = result98("QLD");
/** 같은 조건 rule=switch의 QLD. 평가금·평단가는 v2.strategies.switch, 원화 평단가는 없다 (d39). */
const SWITCH_98 = result98("QLD", {
  summary: {
    ...summary98("QLD"),
    shares: SWITCH_SUMMARY.shares,
    avg_cost_asset: V2.strategies.switch.avg_cost_asset,
    avg_cost_invest: null,
    value: V2.strategies.switch.value,
    return_pct: V2.strategies.switch.return_pct,
    xirr_pct: V2.strategies.switch.xirr_pct,
  },
  buys: FULL_SWITCH,
});
const FOUR_98 = SYMBOLS_98.map((symbol) => result98(symbol));
const FOUR_SWITCH_98 = SYMBOLS_98.map((symbol) => ({ ...SWITCH_98, symbol }));
/** 화면이 들고 있는 응답 (data = { results, params }). */
const DATA_98 = { params: PARAMS, results: FOUR_98 };

/** 좌표가 0~1 사이 소수 4자리 숫자다. */
function assertRatio(value, name) {
  assert.equal(typeof value, "number", `${name}가 숫자가 아니다`);
  assert.ok(value >= 0 && value <= 1, `${name} = ${value}가 0~1 밖이다`);
  assert.ok(Number(value.toFixed(4)) === value, `${name} = ${value}가 소수 4자리가 아니다`);
}

/** 그래프에서 회차 no의 점. */
function pointAt(chart, no) {
  const point = chart.points.find((p) => p.no === no);
  assert.ok(point, `${no}회 점이 없다`);
  return point;
}

// ---------- fixture가 맞는지 (expected.json·QLD_ROWS와 맞춰 본다) ----------

test("web_buys_qld.json: none 60줄의 날짜·가격·이 회차 지금이 QLD_ROWS와 같다", () => {
  assert.equal(FULL_NONE.length, V2.metrics.buys);
  assert.deepEqual(
    FULL_NONE.map((row) => [row.date, row.price, row.lot_return_pct]),
    QLD_ROWS,
  );
});

test("web_buys_qld.json: switch의 쉰 줄은 SWITCH_RESTS이고 그 줄 평단가는 앞 줄 값 그대로", () => {
  assert.deepEqual(
    FULL_SWITCH.flatMap((row, i) => (row.lot_return_pct === null ? [i + 1] : [])),
    SWITCH_RESTS,
  );
  assert.deepEqual(
    FULL_SWITCH.map((row) => [row.date, row.price]),
    QLD_ROWS.map(([date, price]) => [date, price]),
  );
  for (const no of SWITCH_RESTS) {
    assert.equal(
      FULL_SWITCH[no - 1].avg_cost_asset,
      FULL_SWITCH[no - 2].avg_cost_asset,
      `${no}회 평단가`,
    );
  }
});

test("web_buys_qld.json: 끝 회차 평단가·투자금·수량이 expected.json 9-8 값과 같다", () => {
  assert.equal(FULL_NONE.at(-1).avg_cost_asset, V2.strategies.none.avg_cost_asset);
  assert.equal(FULL_SWITCH.at(-1).avg_cost_asset, V2.strategies.switch.avg_cost_asset);
  assert.equal(FULL_NONE.at(-1).invested, CASE_QLD.invested);
  // 수량 허용 오차 ±0.0001 (계산 규칙 7절)
  assert.ok(Math.abs(FULL_NONE.at(-1).cum_qty - CASE_QLD.shares) <= 0.0001);
});

test("web_buys_qld.json: 1·14·60회 두 열(그날 수익률·이 회차 지금)이 v2.buy_rows와 같다", () => {
  for (const [date, want] of Object.entries(V2.buy_rows)) {
    const row = FULL_NONE.find((r) => r.date === date);
    assert.equal(row.return_pct, want.return_pct, `${date} 그날 수익률`);
    assert.equal(row.lot_return_pct, want.lot_return_pct, `${date} 이 회차 지금`);
  }
});

// ---------- 평단가 변화 그래프: 문구 ----------

test("AVG_CHART_TITLE·AVG_CHART_NOTE·AVG_CHART_EMPTY: 그래프 제목, 아래 글, 빈 글 (이슈 #69)", () => {
  assert.equal(AVG_CHART_TITLE, "평단가가 어떻게 움직였나");
  assert.equal(AVG_CHART_NOTE, "점이 평단가 선보다 아래면 그 매수는 평단가를 낮춘 매수입니다.");
  assert.equal(AVG_CHART_EMPTY, "산 회차가 없어 그릴 점이 없습니다.");
});

// ---------- 평단가 변화 그래프: 9-8 QLD (이슈 #69 완료 기준) ----------

test("avgCostChart: 9-8 QLD는 점 60개 (회차 1~60, 통화 USD)", () => {
  const chart = avgCostChart(QLD_98);
  assert.equal(chart.count, V2.metrics.buys);
  assert.equal(chart.currency, "USD");
  assert.equal(chart.points.length, 60);
  assert.deepEqual(
    chart.points.map((p) => p.no),
    range(1, 60),
  );
  assert.deepEqual(
    chart.points.map((p) => [p.date, p.price]),
    FULL_NONE.map((row) => [row.date, row.price]),
  );
});

test("avgCostChart: 9-8 QLD 계단선 끝 $37.97, 지금 가격 $71.91 (top 0.3438)", () => {
  const chart = avgCostChart(QLD_98);
  assert.deepEqual(chart.end, { value: V2.strategies.none.avg_cost_asset, text: "$37.97" });
  // 세로 범위는 0 ~ 99.63(가장 비싸게 산 55회) × 1.1 = 109.593
  assert.deepEqual(chart.now, { value: CASE_QLD.eval_price, text: "$71.91", top: 0.3438 });
});

test("avgCostChart: 9-8 QLD 계단선은 회차마다 한 줄, 값은 그 회차 avg_cost_asset", () => {
  const chart = avgCostChart(QLD_98);
  assert.equal(chart.steps.length, 60);
  assert.deepEqual(
    chart.steps.map((s) => [s.no, s.value]),
    FULL_NONE.map((row, i) => [i + 1, row.avg_cost_asset]),
  );
  assert.deepEqual(chart.steps[0], { no: 1, value: 42.32, left: 0.0083, top: 0.6138 });
  assert.deepEqual(chart.steps.at(-1), {
    no: 60,
    value: V2.strategies.none.avg_cost_asset,
    left: 0.9917,
    top: 0.6535,
  });
  // 계단 자리는 그 회차 점 자리와 같다
  assert.deepEqual(
    chart.steps.map((s) => s.left),
    chart.points.map((p) => p.left),
  );
});

test("avgCostChart: 9-8 QLD 분할은 48회 뒤 left 0.8에 '2:1 분할 2025-11-20', 글은 선 오른쪽", () => {
  assert.deepEqual(avgCostChart(QLD_98).splits, [
    { date: "2025-11-20", ratio: "2:1", left: 0.8, label: "2:1 분할 2025-11-20", side: "right" },
  ]);
});

test("avgCostChart: 9-8 QLD 분할선은 48회 점(0.7917)과 49회 점(0.8083) 사이", () => {
  const chart = avgCostChart(QLD_98);
  assert.equal(pointAt(chart, 48).date, "2025-11-03");
  assert.equal(pointAt(chart, 49).date, "2025-12-01");
  assert.equal(pointAt(chart, 48).left, 0.7917);
  assert.equal(pointAt(chart, 49).left, 0.8083);
  assert.ok(pointAt(chart, 48).left < chart.splits[0].left);
  assert.ok(chart.splits[0].left < pointAt(chart, 49).left);
});

test("avgCostChart: 9-8 QLD 14회 점은 '2023-01-03 $17.28 (그때 평단가 $26.00)'", () => {
  // 14회 줄: 가격 17.275, 그때 평단가 26.0002 (web_buys_qld.json none)
  assert.deepEqual(pointAt(avgCostChart(QLD_98), 14), {
    no: 14,
    date: "2023-01-03",
    price: 17.275,
    left: 0.225,
    top: 0.8424,
    title: "2023-01-03 $17.28 (그때 평단가 $26.00)",
  });
});

test("avgCostChart: 9-8 QLD 1회 점은 그때 평단가가 그 가격, 60회 점은 그때 평단가 $37.97", () => {
  const chart = avgCostChart(QLD_98);
  assert.equal(pointAt(chart, 1).title, "2021-12-01 $42.32 (그때 평단가 $42.32)");
  assert.equal(pointAt(chart, 1).left, 0.0083);
  assert.equal(pointAt(chart, 60).title, "2026-11-02 $80.30 (그때 평단가 $37.97)");
  assert.equal(pointAt(chart, 60).left, 0.9917);
});

test("avgCostChart: 9-8 QLD 가장 비싸게 산 55회 $99.63이 맨 위 (top 0.0909, 위 여백 10%)", () => {
  const chart = avgCostChart(QLD_98);
  assert.equal(pointAt(chart, 55).price, 99.63);
  assert.equal(pointAt(chart, 55).top, 0.0909);
  assert.equal(Math.min(...chart.points.map((p) => p.top)), 0.0909);
});

test("avgCostChart: top은 0이 위라서 가격이 높을수록 작다", () => {
  const byPrice = [...avgCostChart(QLD_98).points].sort((a, b) => a.price - b.price);
  for (let i = 1; i < byPrice.length; i += 1) {
    const [lower, higher] = [byPrice[i - 1], byPrice[i]];
    assert.ok(higher.top <= lower.top, `${higher.no}회가 ${lower.no}회보다 아래다`);
  }
});

test("avgCostChart: 9-8 QLD 세로 눈금은 위에서 아래로 $100 $75 $50 $25 $0", () => {
  // 0 ~ 109.593을 {1, 2, 2.5, 5} × 10^k 간격 5개 이하로: 25 간격. 간격이 1 이상이라 정수 글
  assert.deepEqual(avgCostChart(QLD_98).yTicks, [
    { label: "$100", top: 0.0875 },
    { label: "$75", top: 0.3156 },
    { label: "$50", top: 0.5438 },
    { label: "$25", top: 0.7719 },
    { label: "$0", top: 1 },
  ]);
});

/**
 * 9-8 조건 가로 눈금: 연도가 바뀌는 2·14·26·38·50회 자리. 첫 회차(1회, 2021-12)의 "2021"은 다음 눈금과
 * 한 칸 차이라 첫 간격이 그다음 간격의 절반보다 좁아 뺀다 (글이 겹친다, 결정 보드 d82).
 */
const X_TICKS_98 = [
  { label: "2022", left: 0.025 },
  { label: "2023", left: 0.225 },
  { label: "2024", left: 0.425 },
  { label: "2025", left: 0.625 },
  { label: "2026", left: 0.825 },
];

test("avgCostChart: 9-8 QLD 가로 눈금은 연도가 바뀌는 회차의 연도, 바짝 붙은 첫 2021은 뺀다", () => {
  const chart = avgCostChart(QLD_98);
  assert.deepEqual(chart.xTicks, X_TICKS_98);
  for (const [i, no] of [2, 14, 26, 38, 50].entries()) {
    assert.equal(chart.xTicks[i].left, pointAt(chart, no).left, `${no}회 자리`);
  }
});

test("avgCostChart: 9-8 QLD 범례는 매수 가격 · 누적 평단가 · 지금 가격 $71.91", () => {
  assert.deepEqual(avgCostChart(QLD_98).legend, [
    { key: "price", label: "매수 가격" },
    { key: "avg", label: "누적 평단가" },
    { key: "now", label: "지금 가격 $71.91" },
  ]);
});

test("avgCostChart: 9-8 QLD aria는 횟수, 가격 범위, 끝 평단가, 지금 가격, 분할", () => {
  assert.equal(
    avgCostChart(QLD_98).aria,
    "QLD 평단가 변화 그래프. 60회 매수, 매수 가격 $17.28 ~ $99.63. " +
      "누적 평단가 마지막 $37.97, 지금 가격 $71.91. 분할 2025-11-20 2:1.",
  );
});

test("avgCostChart: 9-8 QLD 좌표는 모두 0~1, 소수 4자리 숫자 (기본 규칙·레버리지 전환)", () => {
  for (const chart of [avgCostChart(QLD_98), avgCostChart(SWITCH_98)]) {
    for (const p of chart.points) {
      assertRatio(p.left, `${p.no}회 점 left`);
      assertRatio(p.top, `${p.no}회 점 top`);
    }
    for (const s of chart.steps) {
      assertRatio(s.left, `${s.no}회 계단 left`);
      assertRatio(s.top, `${s.no}회 계단 top`);
    }
    assertRatio(chart.now.top, "지금 가격 top");
    for (const split of chart.splits) assertRatio(split.left, `분할 ${split.date} left`);
    for (const t of chart.yTicks) assertRatio(t.top, `세로 눈금 ${t.label} top`);
    for (const t of chart.xTicks) assertRatio(t.left, `가로 눈금 ${t.label} left`);
  }
});

// ---------- 평단가 변화 그래프: 쉰 회차 (rule=switch, 이슈 #69 완료 기준) ----------

test("avgCostChart: rule=switch면 점 45개 (산 줄만), count는 매수일 60회", () => {
  const chart = avgCostChart(SWITCH_98);
  assert.equal(chart.count, 60);
  assert.equal(chart.points.length, V2.rule_bought.switch.bought);
  assert.deepEqual(
    chart.points.map((p) => p.no),
    range(1, 60).filter((no) => !SWITCH_RESTS.includes(no)),
  );
});

test("avgCostChart: rule=switch 쉰 회차 자리에는 점이 없고, 산 회차 자리는 기본 규칙과 같다", () => {
  const chart = avgCostChart(SWITCH_98);
  const none = avgCostChart(QLD_98); // 기본 규칙은 60회 모두 점이 있어 회차마다 자리를 읽는다
  const lefts = new Set(chart.points.map((p) => p.left));
  for (const no of SWITCH_RESTS) {
    assert.equal(lefts.has(pointAt(none, no).left), false, `${no}회(쉼) 자리에 점이 있다`);
  }
  for (const p of chart.points) assert.equal(p.left, pointAt(none, p.no).left, `${p.no}회 자리`);
  assert.equal(pointAt(chart, 15).left, 0.2417); // 3~14회를 쉬고 15회에 산다
});

test("avgCostChart: rule=switch 계단선은 쉰 회차에도 있고 값이 앞 회차와 같다", () => {
  const chart = avgCostChart(SWITCH_98);
  const none = avgCostChart(QLD_98);
  assert.equal(chart.steps.length, 60);
  assert.deepEqual(
    chart.steps.map((s) => s.no),
    range(1, 60),
  );
  for (const no of SWITCH_RESTS) {
    const [before, rest] = [chart.steps[no - 2], chart.steps[no - 1]];
    assert.equal(rest.no, no);
    assert.equal(rest.value, before.value, `${no}회(쉼) 값`);
    assert.equal(rest.top, before.top, `${no}회(쉼) top`);
    assert.equal(rest.left, pointAt(none, no).left, `${no}회(쉼) left`);
  }
  // 2회에 산 뒤 3~14회를 쉬어 14회까지 2회 평단가 43.819 그대로다 (web_buys_qld.json switch)
  assert.equal(chart.steps[1].value, 43.819);
  assert.equal(chart.steps[13].value, 43.819);
  assert.equal(chart.steps[14].value, 23.8347);
});

test("avgCostChart: rule=switch 계단선 끝은 $37.06 (v2.strategies.switch 평단가)", () => {
  const chart = avgCostChart(SWITCH_98);
  assert.deepEqual(chart.end, { value: V2.strategies.switch.avg_cost_asset, text: "$37.06" });
  assert.equal(chart.now.text, "$71.91");
});

test("avgCostChart: rule=switch 점 title의 평단가는 그 줄 값 (16회 그때 평단가 $23.61)", () => {
  // 16회 줄: 가격 20.53, 그때 평단가 23.6064 (기본 규칙의 16회는 25.3119)
  assert.equal(
    pointAt(avgCostChart(SWITCH_98), 16).title,
    "2023-03-01 $20.53 (그때 평단가 $23.61)",
  );
  assert.equal(pointAt(avgCostChart(QLD_98), 16).title, "2023-03-01 $20.53 (그때 평단가 $25.31)");
});

test("avgCostChart: rule=switch aria는 '매수일 60회 중 산 날 45회', 가격 범위는 산 줄만", () => {
  // 가장 싼 14회 $17.28은 쉰 줄이라 산 줄 가운데 가장 싼 16회 $20.53부터다
  assert.equal(
    avgCostChart(SWITCH_98).aria,
    "QLD 평단가 변화 그래프. 매수일 60회 중 산 날 45회, 매수 가격 $20.53 ~ $99.63. " +
      "누적 평단가 마지막 $37.06, 지금 가격 $71.91. 분할 2025-11-20 2:1.",
  );
});

test("avgCostChart: rule=switch 가로 눈금은 쉰 회차(14회 2023-01-03)여도 그 회차 자리", () => {
  assert.deepEqual(avgCostChart(SWITCH_98).xTicks, X_TICKS_98);
});

// ---------- 평단가 변화 그래프: 손으로 만든 작은 사례 (좌표, 계단선) ----------

/**
 * 손으로 만든 5회차. 좌표를 보려고 정한 값이고 가격·평단가를 공식으로 계산한 것이 아니다.
 * 가장 비싸게 산 가격 100 → 세로 범위 0 ~ 110. 3회는 쉰 줄이고 평단가는 응답처럼 앞 값 그대로다.
 * lot_return_pct는 산 줄 표시로만 둔다.
 */
const HAND_ROWS = [
  { date: "2024-01-02", price: 44, avg_cost_asset: 44, lot_return_pct: 25 },
  { date: "2024-02-01", price: 22, avg_cost_asset: 33, lot_return_pct: 150 },
  { date: "2024-03-01", price: 11, avg_cost_asset: 33, lot_return_pct: null },
  { date: "2024-04-01", price: 100, avg_cost_asset: 55, lot_return_pct: -45 },
  { date: "2024-05-02", price: 66, avg_cost_asset: 60.5, lot_return_pct: -16.67 },
];

/** 손으로 만든 결과 한 줄 (종목 QLD, 달러, 지금 가격 55). summary의 칸은 summary로 바꾼다. */
function hand(buys, { summary = {}, notes = [], currency = "USD" } = {}) {
  return result({
    currency,
    notes,
    summary: { ...QLD_SUMMARY, buys: buys.length, eval_price: 55, ...summary },
    buys,
  });
}

const HAND = hand(HAND_ROWS, { notes: ["2024-02-15 2:1 분할 반영"] });

test("avgCostChart: 점은 산 줄만, left (위치 + 0.5) / n, top 1 − 가격 / (가장 큰 값 × 1.1)", () => {
  const chart = avgCostChart(HAND);
  assert.equal(chart.count, 5);
  assert.deepEqual(chart.points, [
    {
      no: 1,
      date: "2024-01-02",
      price: 44,
      left: 0.1,
      top: 0.6,
      title: "2024-01-02 $44.00 (그때 평단가 $44.00)",
    },
    {
      no: 2,
      date: "2024-02-01",
      price: 22,
      left: 0.3,
      top: 0.8,
      title: "2024-02-01 $22.00 (그때 평단가 $33.00)",
    },
    {
      no: 4,
      date: "2024-04-01",
      price: 100,
      left: 0.7,
      top: 0.0909,
      title: "2024-04-01 $100.00 (그때 평단가 $55.00)",
    },
    {
      no: 5,
      date: "2024-05-02",
      price: 66,
      left: 0.9,
      top: 0.4,
      title: "2024-05-02 $66.00 (그때 평단가 $60.50)",
    },
  ]);
});

test("avgCostChart: 계단선은 회차마다 { no, value, left, top }, 쉰 3회는 앞 값 33 그대로", () => {
  const chart = avgCostChart(HAND);
  assert.deepEqual(chart.steps, [
    { no: 1, value: 44, left: 0.1, top: 0.6 },
    { no: 2, value: 33, left: 0.3, top: 0.7 },
    { no: 3, value: 33, left: 0.5, top: 0.7 },
    { no: 4, value: 55, left: 0.7, top: 0.5 },
    { no: 5, value: 60.5, left: 0.9, top: 0.45 },
  ]);
  assert.deepEqual(chart.end, { value: 60.5, text: "$60.50" });
});

test("avgCostChart: 지금 가격 선은 { value, text, top }, 세로 눈금은 $100 ~ $0", () => {
  const chart = avgCostChart(HAND);
  assert.deepEqual(chart.now, { value: 55, text: "$55.00", top: 0.5 });
  assert.deepEqual(chart.yTicks, [
    { label: "$100", top: 0.0909 },
    { label: "$75", top: 0.3182 },
    { label: "$50", top: 0.5455 },
    { label: "$25", top: 0.7727 },
    { label: "$0", top: 1 },
  ]);
});

test("avgCostChart: 손으로 만든 사례의 분할(2회 뒤 0.4), 범례, aria", () => {
  const chart = avgCostChart(HAND);
  assert.deepEqual(chart.splits, [
    { date: "2024-02-15", ratio: "2:1", left: 0.4, label: "2:1 분할 2024-02-15", side: "right" },
  ]);
  assert.deepEqual(chart.legend, [
    { key: "price", label: "매수 가격" },
    { key: "avg", label: "누적 평단가" },
    { key: "now", label: "지금 가격 $55.00" },
  ]);
  assert.equal(
    chart.aria,
    "QLD 평단가 변화 그래프. 매수일 5회 중 산 날 4회, 매수 가격 $22.00 ~ $100.00. " +
      "누적 평단가 마지막 $60.50, 지금 가격 $55.00. 분할 2024-02-15 2:1.",
  );
});

test("avgCostChart: 세로 범위는 산 줄 가격만 본다 (쉰 줄의 높은 종가는 넣지 않는다)", () => {
  const rows = HAND_ROWS.map((row, i) => (i === 2 ? { ...row, price: 500 } : row));
  const chart = avgCostChart(hand(rows));
  assert.equal(pointAt(chart, 4).top, 0.0909);
  assert.equal(chart.now.top, 0.5);
  assert.deepEqual(
    chart.yTicks.map((t) => t.label),
    ["$100", "$75", "$50", "$25", "$0"],
  );
});

test("avgCostChart: 지금 가격이 산 가격보다 높으면 세로 범위는 지금 가격 × 1.1", () => {
  // 지금 가격 200 → 0 ~ 220, 눈금은 50 간격 5개
  const chart = avgCostChart(hand(HAND_ROWS, { summary: { eval_price: 200 } }));
  assert.deepEqual(chart.now, { value: 200, text: "$200.00", top: 0.0909 });
  assert.equal(pointAt(chart, 4).top, 0.5455);
  assert.equal(pointAt(chart, 1).top, 0.8);
  assert.equal(chart.steps[3].top, 0.75);
  assert.deepEqual(
    chart.yTicks.map((t) => t.label),
    ["$200", "$150", "$100", "$50", "$0"],
  );
});

test("avgCostChart: 평단가가 null인 앞 회차(정수 주만에 못 산 날)는 steps에 없다", () => {
  // 1·2회는 한 주 값이 모자라 못 샀고(평단가 null) 3회에 처음 샀다. 값은 손으로 정했다
  const rows = [
    { date: "2024-01-02", price: 300, avg_cost_asset: null, lot_return_pct: null },
    { date: "2024-02-01", price: 320, avg_cost_asset: null, lot_return_pct: null },
    { date: "2024-03-01", price: 100, avg_cost_asset: 100, lot_return_pct: 0 },
    { date: "2024-04-01", price: 50, avg_cost_asset: 75, lot_return_pct: 100 },
  ];
  const chart = avgCostChart(hand(rows, { summary: { eval_price: 100 } }));
  assert.equal(chart.count, 4);
  assert.deepEqual(
    chart.points.map((p) => [p.no, p.left, p.top]),
    [
      [3, 0.625, 0.0909],
      [4, 0.875, 0.5455],
    ],
  );
  assert.deepEqual(chart.steps, [
    { no: 3, value: 100, left: 0.625, top: 0.0909 },
    { no: 4, value: 75, left: 0.875, top: 0.3182 },
  ]);
  assert.deepEqual(chart.end, { value: 75, text: "$75.00" });
});

test("avgCostChart: 산 회차가 없으면 null (모두 쉰 줄, 줄이 없음)", () => {
  // 산 회차가 있으면 그래프가 나온다 (함수가 늘 null을 주는 것과 가른다)
  assert.notEqual(avgCostChart(HAND), null);
  const rests = HAND_ROWS.map((row) => ({ ...row, avg_cost_asset: null, lot_return_pct: null }));
  assert.equal(avgCostChart(hand(rests)), null);
  assert.equal(avgCostChart(hand([])), null);
  // 9-8 QLD 60줄을 모두 쉰 줄로 바꿔도 (정수 주만에 끝까지 한 주도 못 삼, 결정 d52 ⑥)
  const none = result98("QLD", {
    summary: { ...summary98("QLD"), avg_cost_asset: null, avg_cost_invest: null, shares: 0 },
    buys: FULL_NONE.map((row) => ({ ...row, avg_cost_asset: null, lot_return_pct: null })),
  });
  assert.equal(avgCostChart(none), null);
});

test("avgCostChart: eval_price가 없으면 now는 null, 범례는 둘, aria에 지금 가격이 없다", () => {
  for (const evalPrice of [null, undefined]) {
    const chart = avgCostChart(hand(HAND_ROWS, { summary: { eval_price: evalPrice } }));
    assert.equal(chart.now, null);
    assert.deepEqual(chart.legend, [
      { key: "price", label: "매수 가격" },
      { key: "avg", label: "누적 평단가" },
    ]);
    assert.equal(
      chart.aria,
      "QLD 평단가 변화 그래프. 매수일 5회 중 산 날 4회, 매수 가격 $22.00 ~ $100.00. " +
        "누적 평단가 마지막 $60.50.",
    );
    // 세로 범위는 산 가격만으로 잡는다
    assert.equal(pointAt(chart, 4).top, 0.0909);
  }
});

test("avgCostChart: 원화 종목은 글이 원 단위 ('200,000원', 눈금 '50,000원')", () => {
  // 손으로 만든 두 회차 (값은 좌표를 보려고 정했다). 가장 큰 값 200,000 → 0 ~ 220,000
  const rows = [
    { date: "2025-12-01", price: 100_000, avg_cost_asset: 100_000, lot_return_pct: 50 },
    { date: "2026-01-02", price: 200_000, avg_cost_asset: 133_333.3333, lot_return_pct: -25 },
  ];
  const krw = hand(rows, { summary: { eval_price: 150_000 }, currency: "KRW" });
  const chart = avgCostChart(krw);
  assert.equal(chart.currency, "KRW");
  assert.equal(pointAt(chart, 2).title, "2026-01-02 200,000원 (그때 평단가 133,333원)");
  assert.deepEqual(chart.end, { value: 133_333.3333, text: "133,333원" });
  assert.deepEqual(chart.now, { value: 150_000, text: "150,000원", top: 0.3182 });
  assert.deepEqual(chart.yTicks, [
    { label: "200,000원", top: 0.0909 },
    { label: "150,000원", top: 0.3182 },
    { label: "100,000원", top: 0.5455 },
    { label: "50,000원", top: 0.7727 },
    { label: "0원", top: 1 },
  ]);
  assert.equal(chart.legend[2].label, "지금 가격 150,000원");
  assert.equal(
    chart.aria,
    "QLD 평단가 변화 그래프. 2회 매수, 매수 가격 100,000원 ~ 200,000원. " +
      "누적 평단가 마지막 133,333원, 지금 가격 150,000원.",
  );
});

test("avgCostChart: 세로 눈금 간격이 1보다 작으면 모든 눈금을 소수 2자리로 (PR #90 리뷰)", () => {
  // 가장 큰 값 1.5 → 0 ~ 1.65, 눈금은 0.5 간격 (1.5, 1, 0.5, 0)
  const rows = [
    { date: "2024-01-02", price: 1.2, avg_cost_asset: 1.2, lot_return_pct: 0 },
    { date: "2024-02-01", price: 1.5, avg_cost_asset: 1.3333, lot_return_pct: -20 },
  ];
  const chart = avgCostChart(hand(rows, { summary: { eval_price: 1.2 } }));
  assert.deepEqual(
    chart.yTicks.map((t) => t.label),
    ["$1.50", "$1.00", "$0.50", "$0.00"],
  );
  assert.deepEqual(
    chart.yTicks.map((t) => t.top),
    [0.0909, 0.3939, 0.697, 1],
  );
});

// ---------- 평단가 변화 그래프: 매일 10년 ----------

test("avgCostChart: 매일 10년쯤(2,500회)도 점 2,500개, 계단선 2,500줄, 자리는 같은 식", () => {
  const start = Date.UTC(2016, 0, 4);
  const rows = Array.from({ length: 2500 }, (_, i) => ({
    date: new Date(start + i * 86_400_000).toISOString().slice(0, 10),
    price: 10 + (i % 7),
    avg_cost_asset: 12,
    lot_return_pct: 0,
  }));
  const chart = avgCostChart(hand(rows));
  assert.equal(chart.count, 2500);
  assert.equal(chart.points.length, 2500);
  assert.equal(chart.steps.length, 2500);
  assert.equal(chart.points[0].left, 0.0002);
  assert.equal(chart.points.at(-1).no, 2500);
  assert.equal(chart.points.at(-1).left, 0.9998);
  for (const p of chart.points) assertRatio(p.left, `${p.no}회 left`);
  // 2016-01-04부터 2,500일은 2022-11-07까지라 연도 눈금이 일곱 개
  assert.deepEqual(
    chart.xTicks.map((t) => t.label),
    ["2016", "2017", "2018", "2019", "2020", "2021", "2022"],
  );
  assert.equal(chart.xTicks[0].left, 0.0002);
});

// ---------- 평단가 변화 그래프: 분할 자리 ----------

/** 9-8 QLD 줄에 notes만 바꾼 결과 (가정한 분할의 자리를 본다, buysPage 분할 줄 테스트와 같다). */
const withNotes = (notes, change = {}) => result98("QLD", { notes, ...change });

test("avgCostChart 분할: TQQQ는 2회 뒤(0.0333)와 48회 뒤(0.8) 둘, aria에 날짜순으로", () => {
  // TQQQ도 9-8 조건에서 QLD와 같은 날 산다. 분할 자리는 날짜만 보므로 QLD 줄을 쓴다
  const chart = avgCostChart(withNotes(TQQQ_NOTES, { symbol: "TQQQ" }));
  assert.deepEqual(chart.splits, [
    { date: "2022-01-13", ratio: "2:1", left: 0.0333, label: "2:1 분할 2022-01-13", side: "right" },
    { date: "2025-11-20", ratio: "2:1", left: 0.8, label: "2:1 분할 2025-11-20", side: "right" },
  ]);
  assert.ok(chart.aria.startsWith("TQQQ 평단가 변화 그래프. 60회 매수, "), chart.aria);
  assert.ok(chart.aria.endsWith(" 분할 2022-01-13 2:1, 2025-11-20 2:1."), chart.aria);
});

test("avgCostChart 분할: notes 순서와 상관없이 날짜순이고 받은 notes는 바꾸지 않는다", () => {
  const notes = [...TQQQ_NOTES].reverse();
  const chart = avgCostChart(withNotes(notes));
  assert.deepEqual(
    chart.splits.map((s) => [s.date, s.left]),
    [
      ["2022-01-13", 0.0333],
      ["2025-11-20", 0.8],
    ],
  );
  assert.deepEqual(notes, [...TQQQ_NOTES].reverse());
});

test("avgCostChart 분할: 첫 회차보다 앞선 분할은 뺀다 (앞선 회차가 0)", () => {
  // 가정한 분할: 첫 매수(2021-12-01)보다 앞
  const chart = avgCostChart(withNotes(["2021-11-26 2:1 분할 반영", "2025-11-20 2:1 분할 반영"]));
  assert.deepEqual(
    chart.splits.map((s) => [s.date, s.left]),
    [["2025-11-20", 0.8]],
  );
  assert.deepEqual(avgCostChart(withNotes(["2021-11-26 2:1 분할 반영"])).splits, []);
});

test("avgCostChart 분할: 마지막 회차 뒤 분할은 오른쪽 끝(left 1), 글은 선 왼쪽", () => {
  // 가정한 분할: 60회(2026-11-02) 뒤, 끝날짜 앞
  assert.deepEqual(avgCostChart(withNotes(["2026-11-10 3:1 분할 반영"])).splits, [
    { date: "2026-11-10", ratio: "3:1", left: 1, label: "3:1 분할 2026-11-10", side: "left" },
  ]);
});

test("avgCostChart 분할: left가 0.8보다 크면 글은 왼쪽 (49회 뒤 0.8167), 0.8까지는 오른쪽", () => {
  // 가정한 분할: 49회(2025-12-01)와 50회(2026-01-02) 사이
  const after49 = avgCostChart(withNotes(["2025-12-15 2:1 분할 반영"])).splits[0];
  assert.equal(after49.left, 0.8167);
  assert.equal(after49.side, "left");
  // 가정한 분할: 47회(2025-10-01)와 48회(2025-11-03) 사이
  const after47 = avgCostChart(withNotes(["2025-10-15 2:1 분할 반영"])).splits[0];
  assert.equal(after47.left, 0.7833);
  assert.equal(after47.side, "right");
});

test("avgCostChart 분할: 분할일에 산 회차는 분할 뒤로 센다 (그날보다 앞선 회차만)", () => {
  // 가정한 분할: 3회 매수일(2022-02-01)과 같은 날 → 앞선 회차 2
  assert.equal(avgCostChart(withNotes(["2022-02-01 2:1 분할 반영"])).splits[0].left, 0.0333);
});

test("avgCostChart 분할: 쉰 회차도 회차로 센다 (rule=switch 42회 쉼 뒤 0.7)", () => {
  // 가정한 분할: 42회(2025-05-01, 쉼)와 43회(2025-06-02) 사이
  const chart = avgCostChart({ ...SWITCH_98, notes: ["2025-05-15 2:1 분할 반영"] });
  assert.deepEqual(chart.splits, [
    { date: "2025-05-15", ratio: "2:1", left: 0.7, label: "2:1 분할 2025-05-15", side: "right" },
  ]);
});

test("avgCostChart 분할: 분할이 없으면 splits는 비고 aria에 분할 문장이 없다", () => {
  const chart = avgCostChart(withNotes([]));
  assert.deepEqual(chart.splits, []);
  assert.equal(
    chart.aria,
    "QLD 평단가 변화 그래프. 60회 매수, 매수 가격 $17.28 ~ $99.63. " +
      "누적 평단가 마지막 $37.97, 지금 가격 $71.91.",
  );
});

test("avgCostChart 분할: 분할이 아닌 notes는 건너뛴다", () => {
  const chart = avgCostChart(withNotes(["상장일이 시작일보다 늦습니다", ...QLD_NOTES]));
  assert.deepEqual(
    chart.splits.map((s) => s.date),
    ["2025-11-20"],
  );
});

// ---------- 평단가 변화 그래프: 가로 눈금 ----------

/** 날짜들로 만든 산 줄 (가격·평단가는 눈금과 상관없는 값). */
const datedRows = (dates) =>
  dates.map((date) => ({ date, price: 10, avg_cost_asset: 10, lot_return_pct: 0 }));
const xTicksOf = (dates) => avgCostChart(hand(datedRows(dates))).xTicks;

test("avgCostChart 가로 눈금: 연도 눈금이 둘보다 적으면 첫 회차와 달이 바뀌는 회차에 'YY-MM'", () => {
  assert.deepEqual(avgCostChart(HAND).xTicks, [
    { label: "24-01", left: 0.1 },
    { label: "24-02", left: 0.3 },
    { label: "24-03", left: 0.5 },
    { label: "24-04", left: 0.7 },
    { label: "24-05", left: 0.9 },
  ]);
});

test("avgCostChart 가로 눈금: 같은 달 안의 회차에는 눈금이 없다 (매주 6회)", () => {
  const weekly = [
    "2024-01-08",
    "2024-01-15",
    "2024-01-22",
    "2024-01-29",
    "2024-02-05",
    "2024-02-12",
  ];
  assert.deepEqual(xTicksOf(weekly), [
    { label: "24-01", left: 0.0833 },
    { label: "24-02", left: 0.75 },
  ]);
});

test("avgCostChart 가로 눈금: 연도가 한 번 바뀌면 눈금 둘이라 연도로 쓴다", () => {
  assert.deepEqual(xTicksOf(["2023-11-01", "2023-12-01", "2024-01-02", "2024-02-01"]), [
    { label: "2023", left: 0.125 },
    { label: "2024", left: 0.625 },
  ]);
});

test("avgCostChart 가로 눈금: 회차가 하나면 그 달 하나", () => {
  assert.deepEqual(xTicksOf(["2024-03-01"]), [{ label: "24-03", left: 0.5 }]);
});

const yearly = (from, count) => Array.from({ length: count }, (_, i) => `${from + i}-01-04`);

/** lefts는 남은 눈금 가운데 앞 둘의 자리다 (솎으면 둘째가 건너뛴 회차 자리). */
const X_THIN_CASES = [
  {
    id: "연도 10개는 그대로",
    dates: yearly(2010, 10),
    labels: ["2010", "2011", "2012", "2013", "2014", "2015", "2016", "2017", "2018", "2019"],
    lefts: [0.05, 0.15],
  },
  {
    id: "연도 12개는 둘에 하나 (ceil(12 / 10) = 2)",
    dates: yearly(2010, 12),
    labels: ["2010", "2012", "2014", "2016", "2018", "2020"],
    lefts: [0.0417, 0.2083],
  },
  {
    id: "연도 21개는 셋에 하나 (ceil(21 / 10) = 3)",
    dates: yearly(2000, 21),
    labels: ["2000", "2003", "2006", "2009", "2012", "2015", "2018"],
    lefts: [0.0238, 0.1667],
  },
  {
    id: "한 해 안 12달은 둘에 하나",
    dates: Array.from({ length: 12 }, (_, i) => `2024-${String(i + 1).padStart(2, "0")}-02`),
    labels: ["24-01", "24-03", "24-05", "24-07", "24-09", "24-11"],
    lefts: [0.0417, 0.2083],
  },
];

for (const { id, dates, labels, lefts } of X_THIN_CASES) {
  test(`avgCostChart 가로 눈금: 10개가 넘으면 첫 것부터 솎는다 - ${id}`, () => {
    const ticks = xTicksOf(dates);
    assert.deepEqual(
      ticks.map((t) => t.label),
      labels,
    );
    assert.deepEqual(
      ticks.slice(0, 2).map((t) => t.left),
      lefts,
    );
  });
}

// ---------- 결과 머리 두 줄 (app.js header에서 옮김) ----------

const TITLE_98 = "4개 종목 · 매월 1일 200만원 · 5년";
const BUYS_98_TEXT = "종목마다 60회 매수 (2021-12-01 ~ 2026-11-02)";
const SUB_98 = `2021-11-25 ~ 2026-11-24 · ${BUYS_98_TEXT} · 평가 2026-11-23 종가, 환율 1,344.16원`;

test("headLines: 9-8 네 종목 원화의 제목과 둘째 줄", () => {
  assert.deepEqual(headLines(FOUR_98, PARAMS), { title: TITLE_98, sub: SUB_98 });
});

test("headLines: 제목의 종목 수는 결과가 나온 종목 수 (params.symbols가 아니다)", () => {
  const three = FOUR_98.slice(0, 3);
  assert.equal(headLines(three, PARAMS).title, "3개 종목 · 매월 1일 200만원 · 5년");
  assert.equal(headLines([QLD_98], PARAMS).title, "1개 종목 · 매월 1일 200만원 · 5년");
  assert.equal(headLines([QLD_98], PARAMS).sub, SUB_98);
});

test("headLines: 시작일이 전체면 제목은 '상장 이후 전체', 둘째 줄은 '상장일 ~'", () => {
  const lines = headLines(FOUR_98, { ...PARAMS, start: "1970-01-02" });
  assert.equal(lines.title, "4개 종목 · 매월 1일 200만원 · 상장 이후 전체");
  assert.equal(
    lines.sub,
    `상장일 ~ 2026-11-24 · ${BUYS_98_TEXT} · 평가 2026-11-23 종가, 환율 1,344.16원`,
  );
});

test("headLines: 평가 기준일은 가장 늦은 data_through", () => {
  const mixed = [
    result98("QQQ"),
    result98("QLD", { data_through: "2026-11-24" }),
    result98("TQQQ", { data_through: "2026-11-20" }),
  ];
  assert.equal(
    headLines(mixed, PARAMS).sub,
    `2021-11-25 ~ 2026-11-24 · ${BUYS_98_TEXT} · 평가 2026-11-24 종가, 환율 1,344.16원`,
  );
});

test("headLines: 레버리지 전환은 제목 끝에 규칙 이름, 둘째 줄은 '종목마다 매수일 60회'", () => {
  assert.deepEqual(headLines(FOUR_SWITCH_98, SWITCH_PARAMS), {
    title: `${TITLE_98} · 레버리지 전환 (QQQ 200일선)`,
    sub:
      "2021-11-25 ~ 2026-11-24 · 종목마다 매수일 60회 (2021-12-01 ~ 2026-11-02) · " +
      "평가 2026-11-23 종가, 환율 1,344.16원",
  });
});

test("headLines: 환율 변동 제외면 제목 끝 '환율 제외', 둘째 줄 끝 '평균 매수 환율로 평가'", () => {
  assert.deepEqual(headLines(FOUR_98, { ...PARAMS, include_fx: false }), {
    title: `${TITLE_98} · 환율 제외`,
    sub: `2021-11-25 ~ 2026-11-24 · ${BUYS_98_TEXT} · 평가 2026-11-23 종가, 평균 매수 환율로 평가`,
  });
});

/**
 * 원화로 산 삼성전자 (cases "…_삼성전자"). 통화가 같아 환율 글이 없다. 줄은 칸 모양만 보는 두 줄이고,
 * 기준일 2026-11-24는 한국 종목이 미국 종목보다 하루 늦게 끝나는 모양으로 정한 값이다.
 */
const SAMSUNG = {
  symbol: "005930.KS",
  name: "005930.KS 이름",
  currency: "KRW",
  notes: [],
  data_through: "2026-11-24",
  summary: { ...caseOf("월1일_200만원_5년_삼성전자")["005930.KS"], avg_buy_fx: null },
  buys: FULL_NONE.slice(0, 2).map((row) => ({ ...row, fx: 1 })),
};
const SAMSUNG_PARAMS = { ...PARAMS, symbols: ["005930.KS"] };
const SAMSUNG_SUB = `2021-11-25 ~ 2026-11-24 · ${BUYS_98_TEXT} · 평가 2026-11-24 종가`;

test("headLines: 종목 통화가 투자 통화와 같으면 둘째 줄이 '종가'로 끝난다", () => {
  assert.deepEqual(headLines([SAMSUNG], SAMSUNG_PARAMS), {
    title: "1개 종목 · 매월 1일 200만원 · 5년",
    sub: SAMSUNG_SUB,
  });
});

test("headLines: 종목마다 매수 횟수가 다르면 '매수 58~60회 (종목마다 다름)'", () => {
  const later = { ...summary98("QQQ"), buys: 58, first_buy: "2022-02-01" };
  const mixed = [QLD_98, result98("QQQ", { summary: later, buys: FULL_NONE.slice(2) })];
  assert.equal(
    headLines(mixed, PARAMS).sub,
    "2021-11-25 ~ 2026-11-24 · 매수 58~60회 (종목마다 다름) · " +
      "평가 2026-11-23 종가, 환율 1,344.16원",
  );
});

// ---------- CSV 맨 위 조건 한 줄 (결정 보드 d82) ----------

test("csvCondition: 고급 조건이 기본이면 제목 · 둘째 줄", () => {
  assert.equal(csvCondition(FOUR_98, PARAMS), `${TITLE_98} · ${SUB_98}`);
});

const CONDITION_TAG_CASES = [
  { id: "정수 주만", change: { fractional: false }, tail: " · 정수 주만" },
  { id: "수수료 0.25%", change: { fee_pct: 0.25 }, tail: " · 수수료 0.25%" },
  { id: "양도세 반영", change: { tax: true }, tail: " · 양도세 반영" },
  {
    id: "셋 다면 조건 패널 순서",
    change: { fractional: false, fee_pct: 0.25, tax: true },
    tail: " · 정수 주만 · 수수료 0.25% · 양도세 반영",
  },
];

for (const { id, change, tail } of CONDITION_TAG_CASES) {
  test(`csvCondition: 기본값이 아닌 고급 조건은 끝에 덧붙인다 - ${id}`, () => {
    assert.equal(csvCondition(FOUR_98, { ...PARAMS, ...change }), `${TITLE_98} · ${SUB_98}${tail}`);
  });
}

test("csvCondition: 매수 규칙은 제목에 이름이 있고, 정수 주만을 골라도 적지 않는다 (9-6)", () => {
  const params = { ...SWITCH_PARAMS, fractional: false, tax: true };
  assert.equal(
    csvCondition(FOUR_SWITCH_98, params),
    `${TITLE_98} · 레버리지 전환 (QQQ 200일선) · 2021-11-25 ~ 2026-11-24 · ` +
      "종목마다 매수일 60회 (2021-12-01 ~ 2026-11-02) · " +
      "평가 2026-11-23 종가, 환율 1,344.16원 · 양도세 반영",
  );
});

test("csvCondition: 환율 제외는 제목에 이미 있어 끝에 다시 붙이지 않는다", () => {
  assert.equal(
    csvCondition(FOUR_98, { ...PARAMS, include_fx: false, tax: true }),
    `${TITLE_98} · 환율 제외 · 2021-11-25 ~ 2026-11-24 · ${BUYS_98_TEXT} · ` +
      "평가 2026-11-23 종가, 평균 매수 환율로 평가 · 양도세 반영",
  );
});

test("csvCondition: 준 결과만으로 쓴다 (한 종목이면 '1개 종목 …')", () => {
  assert.equal(csvCondition([QLD_98], PARAMS), `1개 종목 · 매월 1일 200만원 · 5년 · ${SUB_98}`);
});

// ---------- CSV 옵션 패널 글 ----------

test("CSV_DEFAULTS: 모든 종목, 투자 통화 두 열 켬, 날마다 평가금 끔, 조건 한 줄 켬", () => {
  assert.deepEqual(CSV_DEFAULTS, { scope: "all", invest: true, daily: false, header: true });
});

test("csvChoices: 9-8 네 종목, 지금 QLD (이슈 #69 패널 글)", () => {
  assert.deepEqual(csvChoices(DATA_98, "QLD"), {
    all: "모든 종목 (4개, 240줄)",
    one: "지금 보는 종목만 (QLD, 60줄)",
    invest: "원화 평단가 · 누적 투자금",
    daily: "날마다 평가금 (약 1,250줄 × 종목)",
    header: "맨 위에 조건 한 줄",
  });
});

test("csvChoices: 지금 보는 종목을 바꾸면 그 종목과 그 줄 수", () => {
  const later = { ...summary98("TQQQ"), buys: 58, first_buy: "2022-02-01" };
  const data = {
    params: PARAMS,
    results: [QLD_98, result98("TQQQ", { summary: later, buys: FULL_NONE.slice(2) })],
  };
  const choices = csvChoices(data, "TQQQ");
  assert.equal(choices.all, "모든 종목 (2개, 118줄)");
  assert.equal(choices.one, "지금 보는 종목만 (TQQQ, 58줄)");
  assert.equal(csvChoices(data, "QLD").one, "지금 보는 종목만 (QLD, 60줄)");
});

test("csvChoices: 달러 투자면 '달러 평단가 · 누적 투자금'", () => {
  const data = { params: { ...PARAMS, currency: "USD", amount: 1500 }, results: FOUR_98 };
  assert.equal(csvChoices(data, "QLD").invest, "달러 평단가 · 누적 투자금");
});

test("csvChoices: 줄 수는 천 단위 쉼표, 날마다 수는 trading_days 가운데 가장 큰 값", () => {
  // 매일 10년쯤: 종목마다 2,500회, 거래일 수는 종목마다 다르다 (값은 글 모양을 보려고 정했다)
  const rows = Array.from({ length: 2500 }, () => FULL_NONE[0]);
  const many = (symbol, days) =>
    result98(symbol, {
      summary: { ...summary98(symbol), buys: 2500, trading_days: days },
      buys: rows,
    });
  const data = { params: PARAMS, results: [many("QQQ", 2498), many("QLD", 2513)] };
  assert.deepEqual(csvChoices(data, "QQQ"), {
    all: "모든 종목 (2개, 5,000줄)",
    one: "지금 보는 종목만 (QQQ, 2,500줄)",
    invest: "원화 평단가 · 누적 투자금",
    daily: "날마다 평가금 (약 2,513줄 × 종목)",
    header: "맨 위에 조건 한 줄",
  });
});

// ---------- CSV 파일 (이슈 #69 완료 기준) ----------

const CSV_TITLE =
  "종목,통화,회차,날짜,종가,환율,산 수량,누적 수량,누적 평단가,원화 평단가,누적 투자금(KRW)";
const CSV_TITLE_ASSET = "종목,통화,회차,날짜,종가,환율,산 수량,누적 수량,누적 평단가";
const DAILY_TITLE = "날짜,종목,평가금(KRW),투자금(KRW),수익률(%)";
const NAME_ALL = "적립식_QQQ-QLD-TQQQ-SOXL_2021-11-25_2026-11-24.csv";
const NAME_QLD = "적립식_QLD_2021-11-25_2026-11-24.csv";
/** 1회·60회 줄에서 종목 뒤 칸들 (web_buys_qld.json none 첫 줄·끝 줄의 CSV 여덟 칸). */
const LINE_1 = "USD,1,2021-12-01,42.32,1182.86,39.9531,39.9531,42.32,50059,2000000";
const LINE_60 = "USD,60,2026-11-02,80.3,1325.52,18.7901,2336.3125,37.9743,51363,120000000";

/**
 * CSV 글을 줄들로 나눈다. BOM으로 시작하고 CRLF로 끝나며 다른 줄 끝이 없는지 먼저 본다.
 * 첫 빈 줄 앞은 매수 부분(buys), 뒤는 날마다 블록(daily, 없으면 빈 배열).
 */
function csvParts(text) {
  assert.ok(text.startsWith(BOM), "BOM으로 시작하지 않는다");
  assert.ok(text.endsWith("\r\n"), "CRLF로 끝나지 않는다");
  assert.equal(text.replaceAll("\r\n", "").includes("\n"), false, "CRLF가 아닌 줄 끝이 있다");
  const lines = text.slice(1, -2).split("\r\n");
  const gap = lines.indexOf("");
  return gap < 0
    ? { buys: lines, daily: [] }
    : { buys: lines.slice(0, gap), daily: lines.slice(gap + 1) };
}

/**
 * 다시 받은 응답의 daily 한 종목 (상세 설계 4절 모양). 9-8 응답의 첫 이틀과 끝날만 남긴 모양이다:
 * 끝 값은 그 종목 summary(평가금·투자금·수익률)이고, 앞 두 줄은 QLD 응답의 값을 네 종목에 같이 쓴다.
 */
function smallDaily(symbol) {
  const s = summary98(symbol);
  return {
    dates: [s.first_buy, "2021-12-02", DATA_THROUGH],
    value: [2_000_000, 2_019_671, s.value],
    invested: [2_000_000, 2_000_000, s.invested],
    return_pct: [0, 0.98, s.return_pct],
  };
}
const SMALL_DAILY = Object.fromEntries(SYMBOLS_98.map((symbol) => [symbol, smallDaily(symbol)]));
/** SMALL_DAILY의 QLD 세 줄 (끝 줄은 카드 평가금 225,824,590원 · 투자금 1억 2,000만원 · +88.19%). */
const QLD_DAILY_LINES = [
  "2021-12-01,QLD,2000000,2000000,0",
  "2021-12-02,QLD,2019671,2000000,0.98",
  "2026-11-23,QLD,225824590,120000000,88.19",
];

/** 패널 기본값에 지금 보는 종목 QLD (결과 머리 [CSV]가 쓰는 옵션). */
const optionsOf = (change = {}) => ({ ...CSV_DEFAULTS, symbol: "QLD", ...change });

test("csvFile: 기본값 네 종목은 첫 줄 조건 한 줄, 둘째 줄 머리, 그 뒤 240줄 (완료 기준)", () => {
  const file = csvFile(DATA_98, optionsOf());
  assert.equal(file.name, NAME_ALL);
  const { buys, daily } = csvParts(file.text);
  // 조건 한 줄은 쉼표("종가, 환율 1,344.16원")가 있어 따옴표로 싼 한 칸이다
  assert.equal(buys[0], `"${TITLE_98} · ${SUB_98}"`);
  assert.equal(buys[1], CSV_TITLE);
  assert.equal(buys.length, 2 + 240);
  assert.deepEqual(daily, []);
  const rows = buys.slice(2);
  for (const [i, symbol] of SYMBOLS_98.entries()) {
    const own = rows.slice(i * 60, (i + 1) * 60);
    assert.ok(
      own.every((line, k) => line.startsWith(`${symbol},USD,${k + 1},`)),
      `${symbol} 60줄이 결과 순서·회차 순서가 아니다`,
    );
  }
  assert.equal(rows[60], `QLD,${LINE_1}`);
  assert.equal(rows[119], `QLD,${LINE_60}`);
});

test("csvFile: 기본값 파일은 UTF-8 BOM(EF BB BF)으로 시작하고 줄 끝은 모두 CRLF", () => {
  const { text } = csvFile(DATA_98, optionsOf());
  const bytes = new TextEncoder().encode(text);
  assert.deepEqual([...bytes.slice(0, 3)], [0xef, 0xbb, 0xbf]);
  assert.equal(text.split("\r\n").length, 2 + 240 + 1); // 끝 CRLF 뒤 빈 조각 하나
  assert.equal(text.replaceAll("\r\n", "").includes("\n"), false);
  assert.ok(text.endsWith(`SOXL,${LINE_60}\r\n`)); // 네 종목이 QLD 줄을 같이 쓴다 (result98)
});

test("csvFile: 새 두 열(그날 수익률·이 회차 지금)은 넣지 않는다 (줄마다 11칸)", () => {
  const { buys } = csvParts(csvFile(DATA_98, optionsOf({ header: false })).text);
  assert.equal(buys[0], CSV_TITLE);
  assert.equal(buys[0].includes("수익률"), false);
  assert.equal(buys[0].includes("이 회차 지금"), false);
  assert.ok(buys.every((line) => line.split(",").length === 11));
});

test("csvFile: 지금 종목만(QLD)은 60줄, 이름 '적립식_QLD_…', 조건 한 줄은 '1개 종목 …'", () => {
  const file = csvFile(DATA_98, optionsOf({ scope: "one" }));
  assert.equal(file.name, NAME_QLD);
  const { buys } = csvParts(file.text);
  assert.equal(buys[0], `"1개 종목 · 매월 1일 200만원 · 5년 · ${SUB_98}"`);
  assert.equal(buys[1], CSV_TITLE);
  assert.equal(buys.length, 2 + 60);
  assert.equal(buys[2], `QLD,${LINE_1}`);
  assert.equal(buys.at(-1), `QLD,${LINE_60}`);
  assert.ok(buys.slice(2).every((line) => line.startsWith("QLD,USD,")));
});

test("csvFile: 지금 종목만이면 조건 한 줄의 매수 횟수·기준일도 그 종목 것 (결정 d82)", () => {
  const later = { ...summary98("TQQQ"), buys: 58, first_buy: "2022-02-01" };
  const tqqq = result98("TQQQ", {
    data_through: "2026-11-20",
    summary: later,
    buys: FULL_NONE.slice(2),
  });
  const data = { params: PARAMS, results: [QLD_98, tqqq] };
  assert.equal(
    csvParts(csvFile(data, optionsOf({ symbol: "TQQQ" })).text).buys[0],
    '"2개 종목 · 매월 1일 200만원 · 5년 · 2021-11-25 ~ 2026-11-24 · ' +
      '매수 58~60회 (종목마다 다름) · 평가 2026-11-23 종가, 환율 1,344.16원"',
  );
  const file = csvFile(data, optionsOf({ scope: "one", symbol: "TQQQ" }));
  assert.equal(file.name, "적립식_TQQQ_2021-11-25_2026-11-24.csv");
  const { buys } = csvParts(file.text);
  assert.equal(
    buys[0],
    '"1개 종목 · 매월 1일 200만원 · 5년 · 2021-11-25 ~ 2026-11-24 · ' +
      '종목마다 58회 매수 (2022-02-01 ~ 2026-11-02) · 평가 2026-11-20 종가, 환율 1,344.16원"',
  );
  assert.equal(buys.length, 2 + 58);
});

test("csvFile: 지금 종목만인데 그 종목이 결과에 없으면 첫 종목", () => {
  for (const symbol of ["XXXX", undefined]) {
    const file = csvFile(DATA_98, optionsOf({ scope: "one", symbol }));
    assert.equal(file.name, "적립식_QQQ_2021-11-25_2026-11-24.csv");
    const { buys } = csvParts(file.text);
    assert.equal(buys.length, 2 + 60);
    assert.ok(buys.slice(2).every((line) => line.startsWith("QQQ,USD,")));
  }
});

test("csvFile: 파일 이름의 종목은 담은 결과의 종목 (계산에 실패한 종목은 넣지 않는다)", () => {
  const data = {
    params: { ...PARAMS, symbols: ["QQQ", "XXXX", "QLD"] },
    results: [result98("QQQ"), QLD_98],
  };
  assert.equal(csvFile(data, optionsOf()).name, "적립식_QQQ-QLD_2021-11-25_2026-11-24.csv");
});

test("csvFile: 원화 평단가·누적 투자금을 끄면 머리와 줄에 그 두 열이 없다 (줄마다 9칸)", () => {
  const { buys } = csvParts(csvFile(DATA_98, optionsOf({ invest: false })).text);
  assert.equal(buys[1], CSV_TITLE_ASSET);
  assert.equal(buys.length, 2 + 240);
  assert.equal(buys[2 + 60], "QLD,USD,1,2021-12-01,42.32,1182.86,39.9531,39.9531,42.32");
  assert.ok(buys.slice(1).every((line) => line.split(",").length === 9));
});

test("csvFile: 조건 한 줄을 끄면 첫 줄이 머리다", () => {
  const { buys } = csvParts(csvFile(DATA_98, optionsOf({ header: false })).text);
  assert.equal(buys[0], CSV_TITLE);
  assert.equal(buys.length, 1 + 240);
  assert.equal(buys[1 + 60], `QLD,${LINE_1}`);
});

test("csvFile: 쉼표가 없는 조건 한 줄은 따옴표 없이 쓴다 (원화로 산 한국 종목)", () => {
  const data = { params: SAMSUNG_PARAMS, results: [SAMSUNG] };
  const file = csvFile(data, optionsOf({ symbol: "005930.KS" }));
  assert.equal(file.name, "적립식_005930.KS_2021-11-25_2026-11-24.csv");
  assert.equal(csvParts(file.text).buys[0], `1개 종목 · 매월 1일 200만원 · 5년 · ${SAMSUNG_SUB}`);
});

test("csvFile: 조건 한 줄에 기본값이 아닌 고급 조건이 붙는다 (csvCondition)", () => {
  const data = { params: { ...PARAMS, fee_pct: 0.25, tax: true }, results: FOUR_98 };
  assert.equal(
    csvParts(csvFile(data, optionsOf()).text).buys[0],
    `"${TITLE_98} · ${SUB_98} · 수수료 0.25% · 양도세 반영"`,
  );
});

test("csvFile: 달러 투자면 열 이름과 날마다 머리의 통화가 USD", () => {
  // 달러 투자에 달러 종목: cases "월1일_1500달러_5년" QQQ. 줄은 칸 모양만 보는 두 줄
  const usd = {
    params: { ...PARAMS, symbols: ["QQQ"], currency: "USD", amount: 1500 },
    results: [
      result98("QQQ", {
        summary: { ...caseOf("월1일_1500달러_5년").QQQ, avg_buy_fx: null },
        buys: FULL_NONE.slice(0, 2).map((row) => ({ ...row, fx: 1 })),
      }),
    ],
  };
  const daily = { QQQ: smallDaily("QQQ") };
  const parts = csvParts(csvFile(usd, optionsOf({ symbol: "QQQ", daily: true }), daily).text);
  assert.equal(
    parts.buys[0],
    '"1개 종목 · 매월 1일 $1,500.00 · 5년 · 2021-11-25 ~ 2026-11-24 · ' +
      `${BUYS_98_TEXT} · 평가 2026-11-23 종가"`,
  );
  assert.equal(
    parts.buys[1],
    "종목,통화,회차,날짜,종가,환율,산 수량,누적 수량,누적 평단가,달러 평단가,누적 투자금(USD)",
  );
  assert.equal(parts.daily[0], "날짜,종목,평가금(USD),투자금(USD),수익률(%)");
});

// ----- 날마다 평가금 블록 -----

test("csvFile: 날마다 평가금을 켜면 매수 줄 뒤 빈 줄 하나, 머리, 결과 순서로 종목마다 줄", () => {
  const file = csvFile(DATA_98, optionsOf({ daily: true }), SMALL_DAILY);
  assert.equal(file.name, NAME_ALL);
  const { buys, daily } = csvParts(file.text);
  assert.equal(buys.length, 2 + 240);
  assert.equal(daily[0], DAILY_TITLE);
  assert.equal(daily.length, 1 + 4 * 3);
  assert.deepEqual(daily.slice(4, 7), QLD_DAILY_LINES);
  assert.deepEqual(
    daily.slice(1).map((line) => line.split(",")[1]),
    SYMBOLS_98.flatMap((symbol) => [symbol, symbol, symbol]),
  );
  // 빈 줄은 CRLF만이고 하나뿐이다
  assert.ok(file.text.includes(`SOXL,${LINE_60}\r\n\r\n${DAILY_TITLE}\r\n`));
  assert.equal(file.text.includes("\r\n\r\n\r\n"), false);
});

test("csvFile: 9-8 날마다 블록은 종목마다 1,250줄이고 끝 평가금이 카드 평가금 (완료 기준)", () => {
  // 종목마다 trading_days(v2.metrics 1,250)줄짜리 daily. 날짜·중간 값은 줄 수를 보려고 채운 값이고
  // (실제 거래일이 아니다), 끝 값만 응답 규칙대로 summary.value다 (상세 설계 4절 daily)
  const days = V2.metrics.trading_days;
  const first = Date.UTC(2021, 11, 1);
  const longDaily = (r) => ({
    dates: Array.from({ length: days }, (_, i) =>
      new Date(first + i * 86_400_000).toISOString().slice(0, 10),
    ),
    value: Array.from({ length: days }, (_, i) =>
      i === days - 1 ? r.summary.value : 2_000_000 + i,
    ),
    invested: Array.from({ length: days }, () => r.summary.invested),
    return_pct: Array.from({ length: days }, () => r.summary.return_pct),
  });
  const daily = Object.fromEntries(FOUR_98.map((r) => [r.symbol, longDaily(r)]));
  const parts = csvParts(csvFile(DATA_98, optionsOf({ daily: true }), daily).text);
  assert.equal(parts.buys.length, 2 + 240);
  assert.equal(parts.daily[0], DAILY_TITLE);
  assert.equal(parts.daily.length, 1 + 4 * 1250);
  for (const r of FOUR_98) {
    const own = parts.daily.filter((line) => line.split(",")[1] === r.symbol);
    assert.equal(own.length, r.summary.trading_days, `${r.symbol} 줄 수`);
    assert.equal(Number(own.at(-1).split(",")[2]), r.summary.value, `${r.symbol} 끝 평가금`);
  }
  const qld = parts.daily.filter((line) => line.split(",")[1] === "QLD");
  assert.equal(qld.length, 1250);
  assert.equal(qld.at(-1), `${daily.QLD.dates.at(-1)},QLD,225824590,120000000,88.19`);
});

test("csvFile: 지금 종목만에 날마다 평가금을 켜면 그 종목 줄만 붙는다", () => {
  const file = csvFile(DATA_98, optionsOf({ scope: "one", daily: true }), SMALL_DAILY);
  assert.equal(file.name, NAME_QLD);
  const { buys, daily } = csvParts(file.text);
  assert.equal(buys.length, 2 + 60);
  assert.deepEqual(daily, [DAILY_TITLE, ...QLD_DAILY_LINES]);
});

test("csvFile: 날마다 평가금을 끄면 daily를 줘도 블록이 없다", () => {
  const off = csvFile(DATA_98, optionsOf({ daily: false }), SMALL_DAILY);
  assert.equal(off.text, csvFile(DATA_98, optionsOf()).text);
  assert.deepEqual(csvParts(off.text).daily, []);
});

test("csvFile: 날마다 평가금을 켰는데 daily가 없으면 Error를 던진다", () => {
  const options = optionsOf({ daily: true });
  // daily를 주면 만든다 (함수가 없어서 던지는 것과 가른다)
  assert.equal(typeof csvFile(DATA_98, options, SMALL_DAILY).text, "string");
  assert.throws(() => csvFile(DATA_98, options), Error);
  assert.throws(() => csvFile(DATA_98, options, null), Error);
});

test("csvFile: 글은 buysCsv(담은 결과, 투자 통화, { invest, head: 조건 한 줄, daily })다", () => {
  const one = [QLD_98];
  const picked = { scope: "one", symbol: "QLD", invest: false, daily: true, header: true };
  assert.equal(
    csvFile(DATA_98, picked, SMALL_DAILY).text,
    buysCsv(one, "KRW", {
      invest: false,
      head: csvCondition(one, PARAMS),
      daily: SMALL_DAILY,
    }),
  );
  // 조건 한 줄·날마다를 끄고 두 열을 두면 옵션이 생기기 전 파일과 같다
  const plain = { scope: "all", symbol: "QLD", invest: true, daily: false, header: false };
  assert.equal(csvFile(DATA_98, plain).text, buysCsv(FOUR_98, "KRW"));
});

// ----- 옵션 조합 (종목 × 두 열 × 조건 한 줄 × 날마다) -----

const CSV_COMBOS = [];
for (const scope of ["all", "one"]) {
  for (const invest of [true, false]) {
    for (const header of [true, false]) {
      for (const daily of [true, false]) CSV_COMBOS.push({ scope, invest, header, daily });
    }
  }
}
const onOff = (on) => (on ? "켬" : "끔");

for (const options of CSV_COMBOS) {
  const id = [
    options.scope === "all" ? "모든 종목" : "QLD만",
    `두 열 ${onOff(options.invest)}`,
    `조건 한 줄 ${onOff(options.header)}`,
    `날마다 ${onOff(options.daily)}`,
  ].join(", ");
  test(`csvFile 옵션 조합: ${id}`, () => {
    const file = csvFile(
      DATA_98,
      { ...options, symbol: "QLD" },
      options.daily ? SMALL_DAILY : null,
    );
    const symbols = options.scope === "all" ? SYMBOLS_98 : ["QLD"];
    assert.equal(file.name, options.scope === "all" ? NAME_ALL : NAME_QLD);
    const { buys, daily } = csvParts(file.text);
    const lines = [...buys];
    if (options.header) {
      const head = lines.shift();
      assert.ok(head.startsWith(`"${symbols.length}개 종목 · 매월 1일 200만원 · 5년 · `), head);
    }
    assert.equal(lines.shift(), options.invest ? CSV_TITLE : CSV_TITLE_ASSET);
    assert.equal(lines.length, 60 * symbols.length);
    const cells = options.invest ? 11 : 9;
    assert.ok(lines.every((line) => line.split(",").length === cells));
    assert.deepEqual([...new Set(lines.map((line) => line.split(",")[0]))], symbols);
    if (options.daily) {
      assert.equal(daily[0], DAILY_TITLE);
      assert.equal(daily.length, 1 + 3 * symbols.length);
      assert.deepEqual([...new Set(daily.slice(1).map((line) => line.split(",")[1]))], symbols);
    } else {
      assert.deepEqual(daily, []);
    }
  });
}

// ----- 날마다 머리의 환율 변동 제외 표시 (F-24, PR #90 리뷰 참고 2, 결정 보드 d101) -----
// csvFile은 buysCsv에 includeFx: fxIncluded(params)를 넘긴다. 응답 params.include_fx가 false면 날마다
// 머리의 평가금·수익률에 ", 환율 변동 제외"를 붙인다. 조건 한 줄을 끈 파일에서도 알 수 있게 하는 것이고,
// 결과 머리 "· 환율 제외"처럼 담은 종목이 모두 투자 통화여도 붙인다. 투자금 칸과 다른 줄은 그대로다
// (결정 보드 d82 (7)을 바꿈).

const DAILY_TITLE_FX_OFF =
  '날짜,종목,"평가금(KRW, 환율 변동 제외)",투자금(KRW),"수익률(%, 환율 변동 제외)"';
/**
 * 9-8 네 종목을 환율 변동 제외(include_fx: false)로 계산한 화면 데이터. 매수 줄의 CSV 칸(가격·환율·
 * 수량·평단가·투자금)은 매수 때 정해져 끔에서도 같아(계산 규칙 9-9) FOUR_98을 그대로 쓴다. 날마다 값도
 * SMALL_DAILY를 그대로 넘긴다: csvFile은 받은 값을 옮기기만 해서 머리 글과 줄이 그대로인지만 본다.
 */
const FX_OFF_98 = { params: { ...PARAMS, include_fx: false }, results: FOUR_98 };
/** FX_OFF_98의 조건 한 줄: 제목 끝 "환율 제외", 둘째 줄 끝 "평균 매수 환율로 평가" (csvCondition). */
const FX_OFF_HEAD =
  `"${TITLE_98} · 환율 제외 · 2021-11-25 ~ 2026-11-24 · ${BUYS_98_TEXT} · ` +
  '평가 2026-11-23 종가, 평균 매수 환율로 평가"';

test("csvFile: include_fx false에 날마다 평가금을 켜면 날마다 머리 평가금·수익률에 '환율 변동 제외'", () => {
  const file = csvFile(FX_OFF_98, optionsOf({ daily: true }), SMALL_DAILY);
  assert.equal(file.name, NAME_ALL);
  const { buys, daily } = csvParts(file.text);
  assert.equal(buys[0], FX_OFF_HEAD);
  assert.equal(buys[1], CSV_TITLE);
  assert.equal(buys.length, 2 + 240);
  assert.equal(daily[0], DAILY_TITLE_FX_OFF);
  assert.equal(daily.length, 1 + 4 * 3);
  assert.deepEqual(daily.slice(4, 7), QLD_DAILY_LINES);
  // 조건 한 줄과 날마다 머리 말고는 환율 변동을 넣은 파일(DATA_98)과 줄마다 같다
  const on = csvParts(csvFile(DATA_98, optionsOf({ daily: true }), SMALL_DAILY).text);
  assert.deepEqual(buys.slice(1), on.buys.slice(1));
  assert.deepEqual(daily.slice(1), on.daily.slice(1));
  // 빈 줄은 CRLF만이고 하나뿐이다
  assert.ok(file.text.includes(`SOXL,${LINE_60}\r\n\r\n${DAILY_TITLE_FX_OFF}\r\n`));
  assert.equal(file.text.includes("\r\n\r\n\r\n"), false);
});

test("csvFile: 조건 한 줄을 끈 파일에서도 날마다 머리로 환율 변동 제외를 알 수 있다 (PR #90 리뷰)", () => {
  const options = optionsOf({ header: false, daily: true });
  const { buys, daily } = csvParts(csvFile(FX_OFF_98, options, SMALL_DAILY).text);
  assert.equal(buys[0], CSV_TITLE);
  assert.equal(buys.length, 1 + 240);
  assert.equal(daily[0], DAILY_TITLE_FX_OFF);
  assert.deepEqual(daily.slice(4, 7), QLD_DAILY_LINES);
});

test("csvFile: 담은 종목이 모두 투자 통화(원화로 산 한국 종목)여도 환율 변동 제외면 날마다 머리에 붙인다", () => {
  // 통화가 같아 값은 켬과 같지만(9-9) 결과 머리 "· 환율 제외"처럼 조건을 적는 글이라 붙인다.
  // 끝 줄은 cases "…_삼성전자"의 평가금·투자금·수익률이다 (SAMSUNG.summary)
  const data = { params: { ...SAMSUNG_PARAMS, include_fx: false }, results: [SAMSUNG] };
  const s = SAMSUNG.summary;
  const daily = {
    "005930.KS": {
      dates: [s.first_buy, SAMSUNG.data_through],
      value: [2_000_000, s.value],
      invested: [2_000_000, s.invested],
      return_pct: [0, s.return_pct],
    },
  };
  const options = optionsOf({ symbol: "005930.KS", daily: true });
  const parts = csvParts(csvFile(data, options, daily).text);
  assert.equal(parts.buys[0], `1개 종목 · 매월 1일 200만원 · 5년 · 환율 제외 · ${SAMSUNG_SUB}`);
  assert.deepEqual(parts.daily, [
    DAILY_TITLE_FX_OFF,
    "2021-12-01,005930.KS,2000000,2000000,0",
    "2026-11-24,005930.KS,297777653,120000000,148.15",
  ]);
});

const FX_ON_CASES = [
  // PARAMS에는 include_fx 키가 없다 (F-24 전 응답 모양이고 켬으로 본다)
  { id: "include_fx 키가 없는 응답", params: PARAMS },
  { id: "include_fx true", params: { ...PARAMS, include_fx: true } },
];

for (const { id, params } of FX_ON_CASES) {
  test(`csvFile: 환율 변동을 넣은 응답이면 날마다 머리는 지금 그대로 (includeFx true) - ${id}`, () => {
    const data = { params, results: FOUR_98 };
    const { text } = csvFile(data, optionsOf({ daily: true }), SMALL_DAILY);
    assert.equal(csvParts(text).daily[0], DAILY_TITLE);
    assert.equal(text.includes("환율 변동 제외"), false);
    const head = csvCondition(FOUR_98, params);
    const options = { invest: true, head, daily: SMALL_DAILY, includeFx: true };
    assert.equal(text, buysCsv(FOUR_98, "KRW", options));
  });
}

test("csvFile: 환율 변동 제외여도 날마다 평가금을 끄면 날마다 블록도 '환율 변동 제외'도 없다", () => {
  const off = csvFile(FX_OFF_98, optionsOf({ daily: false }), SMALL_DAILY);
  assert.deepEqual(csvParts(off.text).daily, []);
  assert.equal(off.text.includes("환율 변동 제외"), false);
  assert.equal(off.text, csvFile(FX_OFF_98, optionsOf()).text);
  // 조건 한 줄까지 끄면 환율 변동을 넣은 파일과 바이트까지 같다
  const plain = optionsOf({ daily: false, header: false });
  assert.equal(csvFile(FX_OFF_98, plain, SMALL_DAILY).text, csvFile(DATA_98, plain).text);
});

test("csvFile: 달러 투자에 환율 변동 제외면 날마다 머리는 '평가금(USD, 환율 변동 제외)'·'투자금(USD)'", () => {
  // 위 "달러 투자면 …" 테스트와 같은 데이터(cases "월1일_1500달러_5년" QQQ)를 끔으로 계산한 것
  const usd = {
    params: { ...PARAMS, symbols: ["QQQ"], currency: "USD", amount: 1500, include_fx: false },
    results: [
      result98("QQQ", {
        summary: { ...caseOf("월1일_1500달러_5년").QQQ, avg_buy_fx: null },
        buys: FULL_NONE.slice(0, 2).map((row) => ({ ...row, fx: 1 })),
      }),
    ],
  };
  const daily = { QQQ: smallDaily("QQQ") };
  const parts = csvParts(csvFile(usd, optionsOf({ symbol: "QQQ", daily: true }), daily).text);
  assert.equal(
    parts.buys[1],
    "종목,통화,회차,날짜,종가,환율,산 수량,누적 수량,누적 평단가,달러 평단가,누적 투자금(USD)",
  );
  assert.equal(
    parts.daily[0],
    '날짜,종목,"평가금(USD, 환율 변동 제외)",투자금(USD),"수익률(%, 환율 변동 제외)"',
  );
});

test("csvFile: 지금 종목만(QLD)에 환율 변동 제외·날마다를 켜면 그 종목 세 줄과 끔 머리", () => {
  const file = csvFile(FX_OFF_98, optionsOf({ scope: "one", daily: true }), SMALL_DAILY);
  assert.equal(file.name, NAME_QLD);
  const { buys, daily } = csvParts(file.text);
  assert.equal(buys.length, 2 + 60);
  assert.deepEqual(daily, [DAILY_TITLE_FX_OFF, ...QLD_DAILY_LINES]);
});

test("csvFile: include_fx false면 글은 buysCsv(…, { invest, head, daily, includeFx: false })다", () => {
  const one = [QLD_98];
  const picked = { scope: "one", symbol: "QLD", invest: false, daily: true, header: true };
  const text = csvFile(FX_OFF_98, picked, SMALL_DAILY).text;
  assert.equal(
    text,
    buysCsv(one, "KRW", {
      invest: false,
      head: csvCondition(one, FX_OFF_98.params),
      daily: SMALL_DAILY,
      includeFx: false,
    }),
  );
  // buysCsv가 includeFx를 모르면 위 같음은 저절로 맞으므로, 머리가 실제로 바뀌었는지도 본다
  assert.equal(csvParts(text).daily[0], DAILY_TITLE_FX_OFF);
});

// ---------- 다시 받은 날마다 평가금 확인 ----------

const DAILY_FAIL = "날마다 평가금을 받지 못했습니다.";

/** include_daily: true로 다시 받은 응답의 results 한 줄. */
function dailyRow(symbol, change = {}) {
  return { ...result98(symbol), daily: smallDaily(symbol), ...change };
}

/** 다시 받은 응답 (HTTP 200). rows는 results, errors는 종목 오류. */
function replyOf(rows, errors = []) {
  const symbols = rows.map((row) => row.symbol);
  return {
    status: 200,
    json: { params: { ...PARAMS, symbols, include_daily: true }, results: rows, errors },
  };
}

/** 네 종목 모두 화면과 맞는 응답에서 종목 하나의 줄만 바꾼다. */
function replyWith(symbol, change) {
  return replyOf(SYMBOLS_98.map((s) => (s === symbol ? dailyRow(s, change) : dailyRow(s))));
}

test("DAILY_STALE: 그사이 데이터가 바뀌어 어긋났을 때의 글 (이슈 #69)", () => {
  assert.equal(
    DAILY_STALE,
    "그사이 주가 데이터가 바뀌어 화면의 결과와 맞지 않습니다. 다시 계산한 뒤 내려받아 주세요.",
  );
});

test("dailyOf: 응답이 화면과 맞으면 종목마다 daily, error는 null", () => {
  const reply = replyOf(SYMBOLS_98.map((symbol) => dailyRow(symbol)));
  const got = dailyOf(DATA_98, reply, SYMBOLS_98);
  assert.equal(got.error, null);
  assert.deepEqual(got.daily, SMALL_DAILY);
  assert.deepEqual(Object.keys(got.daily), SYMBOLS_98);
});

test("dailyOf: daily는 symbols 순서이고 symbols에 든 종목만 담는다", () => {
  const reply = replyOf(SYMBOLS_98.map((symbol) => dailyRow(symbol)));
  const got = dailyOf(DATA_98, reply, ["TQQQ", "QLD"]);
  assert.equal(got.error, null);
  assert.deepEqual(Object.keys(got.daily), ["TQQQ", "QLD"]);
  assert.deepEqual(got.daily.QLD, smallDaily("QLD"));
  assert.deepEqual(got.daily.TQQQ, smallDaily("TQQQ"));
});

test("dailyOf: 돌려준 daily를 csvFile에 넘기면 날마다 블록이 붙는다", () => {
  const reply = replyOf(SYMBOLS_98.map((symbol) => dailyRow(symbol)));
  const { daily } = dailyOf(DATA_98, reply, SYMBOLS_98);
  const parts = csvParts(csvFile(DATA_98, optionsOf({ daily: true }), daily).text);
  assert.equal(parts.daily.length, 1 + 4 * 3);
  assert.deepEqual(parts.daily.slice(4, 7), QLD_DAILY_LINES);
});

test("dailyOf: 연결에 실패하면(reply null) '서버에 연결하지 못했습니다'", () => {
  assert.deepEqual(dailyOf(DATA_98, null, SYMBOLS_98), {
    daily: null,
    error: `${DAILY_FAIL} 서버에 연결하지 못했습니다.`,
  });
});

const DAILY_HTTP_CASES = [
  { id: "500, 본문 없음", reply: { status: 500, json: null } },
  { id: "422, 본문이 있어도", reply: { status: 422, json: { detail: [] } } },
  { id: "503", reply: { status: 503, json: { detail: "잠시 뒤 다시 시도해 주세요." } } },
];

for (const { id, reply } of DAILY_HTTP_CASES) {
  test(`dailyOf: HTTP 200이 아니면 '서버가 계산하지 못했습니다 (HTTP 상태)' - ${id}`, () => {
    assert.deepEqual(dailyOf(DATA_98, reply, SYMBOLS_98), {
      daily: null,
      error: `${DAILY_FAIL} 서버가 계산하지 못했습니다 (HTTP ${reply.status}).`,
    });
  });
}

test("dailyOf: HTTP 200이어도 json이 없으면 '서버가 계산하지 못했습니다 …'", () => {
  // 화면과 맞는 응답은 통과한다 (함수가 늘 실패를 주는 것과 가른다)
  const ok = replyOf(SYMBOLS_98.map((symbol) => dailyRow(symbol)));
  assert.equal(dailyOf(DATA_98, ok, SYMBOLS_98).error, null);
  for (const json of [null, undefined]) {
    const got = dailyOf(DATA_98, { status: 200, json }, SYMBOLS_98);
    assert.equal(got.daily, null);
    assert.ok(got.error.startsWith(`${DAILY_FAIL} 서버가 계산하지 못했습니다`), got.error);
  }
});

test("dailyOf: 응답에 없는 종목은 그 종목의 errors 메시지를 이유로 적는다", () => {
  const rows = ["QQQ", "TQQQ", "SOXL"].map((symbol) => dailyRow(symbol));
  const reply = replyOf(rows, [{ symbol: "QLD", message: "'QLD' 종목을 찾을 수 없습니다." }]);
  assert.deepEqual(dailyOf(DATA_98, reply, SYMBOLS_98), {
    daily: null,
    error: `${DAILY_FAIL} 'QLD' 종목을 찾을 수 없습니다.`,
  });
});

test("dailyOf: 응답에 없는 종목인데 errors에도 없으면 '{종목} 결과가 없습니다.'", () => {
  const rows = ["QQQ", "TQQQ", "SOXL"].map((symbol) => dailyRow(symbol));
  const other = [{ symbol: "XXXX", message: "'XXXX' 종목을 찾을 수 없습니다." }];
  for (const errors of [[], other]) {
    assert.deepEqual(dailyOf(DATA_98, replyOf(rows, errors), SYMBOLS_98), {
      daily: null,
      error: `${DAILY_FAIL} QLD 결과가 없습니다.`,
    });
  }
});

test("dailyOf: 종목의 daily가 null이면 '응답에 날마다 평가금이 없습니다'", () => {
  assert.deepEqual(dailyOf(DATA_98, replyWith("TQQQ", { daily: null }), SYMBOLS_98), {
    daily: null,
    error: `${DAILY_FAIL} 응답에 날마다 평가금이 없습니다.`,
  });
});

test("dailyOf: data_through가 화면과 다르면 DAILY_STALE 글 그대로 (앞말 없음)", () => {
  // 그사이 캐시가 새 거래일로 바뀐 응답: 한 종목의 기준일이 하루 늦다
  const reply = replyWith("SOXL", { data_through: "2026-11-24" });
  assert.deepEqual(dailyOf(DATA_98, reply, SYMBOLS_98), { daily: null, error: DAILY_STALE });
});

test("dailyOf: 끝 평가금이 화면 summary.value와 다르면 DAILY_STALE 글 그대로", () => {
  const moved = smallDaily("QLD");
  moved.value = [...moved.value.slice(0, -1), moved.value.at(-1) + 1];
  const reply = replyWith("QLD", { daily: moved });
  assert.deepEqual(dailyOf(DATA_98, reply, SYMBOLS_98), { daily: null, error: DAILY_STALE });
});

test("dailyOf: 한 종목만 다시 받을 때도 같은 확인을 한다 (지금 종목만)", () => {
  const ok = dailyOf(DATA_98, replyOf([dailyRow("QLD")]), ["QLD"]);
  assert.deepEqual(ok, { daily: { QLD: smallDaily("QLD") }, error: null });
  const stale = replyOf([dailyRow("QLD", { data_through: "2026-11-24" })]);
  assert.deepEqual(dailyOf(DATA_98, stale, ["QLD"]), { daily: null, error: DAILY_STALE });
});

// ---------- PR #90 리뷰 반영 ----------

test("avgCostChart: 눈금 간격이 2.5면 세로 눈금 글은 가격 글 ($7.50, $2.50), 정수로 줄이지 않는다", () => {
  const row = (date, price) => ({ date, price, fx: 1, qty: 1, cum_qty: 1, avg_cost_asset: price,
    avg_cost_invest: price, invested: 1, return_pct: 0, lot_return_pct: 0 });
  const result = {
    symbol: "ABC",
    currency: "USD",
    notes: [],
    buys: [row("2025-01-02", 9.5), row("2025-02-03", 8)],
    summary: { eval_price: 9 },
  };
  assert.deepEqual(
    avgCostChart(result).yTicks.map((t) => t.label),
    ["$10.00", "$7.50", "$5.00", "$2.50", "$0.00"],
  );
});

test("csvChoices: 지금 보는 종목이 결과에 없으면 파일처럼 첫 종목 글 (PR #90 리뷰)", () => {
  const data = { results: [QLD_98], params: PARAMS };
  assert.match(csvChoices(data, "NONE").one, /^지금 보는 종목만 \(QLD, 60줄\)$/);
});

test("avgCostChart: 눈금 간격이 0.025면 세로 눈금 글은 3자리 ($0.075, $0.025), 반올림하지 않는다", () => {
  const row = (date, price) => ({ date, price, fx: 1, qty: 1, cum_qty: 1, avg_cost_asset: price,
    avg_cost_invest: price, invested: 1, return_pct: 0, lot_return_pct: 0 });
  const result = {
    symbol: "ABC",
    currency: "USD",
    notes: [],
    buys: [row("2025-01-02", 0.1), row("2025-02-03", 0.08)],
    summary: { eval_price: 0.09 },
  };
  assert.deepEqual(
    avgCostChart(result).yTicks.map((t) => t.label),
    ["$0.100", "$0.075", "$0.050", "$0.025", "$0.000"],
  );
});
