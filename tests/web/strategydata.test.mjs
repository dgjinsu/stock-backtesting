// web/strategydata.js 전략 비교 탭(F-15)의 DOM 없는 부분 (#65, #66). node --test로 돈다.
// 함수 이름·인자·반환 모양·규칙은 이슈 #65·#66의 설계 메모(architect)를 따른다.
// 카드 모델 모양 (이 테스트가 정한다):
//   { key, name, rule, base, value, cells: [{ key, label, text, best }], foot, error }
//   value는 평가금 글(크게), cells는 수익률·XIRR·평단가·최저 수익률·남은 현금 순서, foot는 바닥 한 줄.
//   계산하지 못한 카드는 error { title, detail }, value null, cells []이고, 성공한 카드는 error null.
// 평가금 추이 그래프 모델 모양 (#66 설계 메모, 선 모양은 댓글 끝 "구현할 때 정한 것"):
//   { labels, currency, lines: [{ key, label, values, color, dash, width }],
//     legend: [{ key, label, value, color, dash, hidden }],
//     invested: { label, values, value } | null, aria, note }
//   lines는 STRATEGY_KEYS 순서 중 series에 있고 숨기지 않은 전략, legend는 series에 있는 전략 전부.
// 응답 묶음(strategyRequests)의 reply 모양: 연결 실패면 null, 아니면 { status, json }.
// 며칠에 사면 좋았을까·언제 시작했어도? 모델 모양 (#67 설계 메모, 끝 "구현할 때 정한 것"·결정 보드 d79):
//   anchorChart: null | { currency, missing, current, yTicks: [{ label, top }],
//     points: [{ day, label, value, text, left, top, kind, current, title }],
//     xTicks: [{ label, left }], aria }
//     점은 값 있는 기준일만 ANCHOR_DAYS 순서, kind "low"|"high"|"", 점의 current는 boolean,
//     그래프의 current는 지금 조건 기준일 숫자(그 점 값이 null이어도) 또는 null.
//   startChart: null | { bars: [{ month, value, text, tone, left, width, top, height, title }],
//     zeroTop, yTicks: [{ label, top }], xTicks: [{ label, left }], gains, losses, aria }
//   좌표(left·top·width·height·zeroTop)는 0~1 비율을 소수 4자리로 반올림한 숫자이고 top은 0이 위다.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { sampledNote } from "../../web/chartdata.js";
import { BUY_RULES, backtestBody } from "../../web/conditions.js";
import { money, pct, price } from "../../web/format.js";
import { basisText, refStaleAlert } from "../../web/results.js";
import {
  ANCHOR_DAYS,
  ANCHOR_EMPTY,
  ANCHOR_TITLE,
  INVESTED_LABEL,
  MA_CHOICES,
  STRATEGY_CHART_TITLE,
  STRATEGY_KEYS,
  STRATEGY_LINES,
  STRATEGY_LOADING,
  STRATEGY_NOTES,
  STRATEGY_TITLE,
  START_EMPTY,
  START_TITLE,
  anchorChart,
  anchorSubtitle,
  anchorText,
  canStore,
  dayLabel,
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
  strategyName,
  strategyRequests,
  strategyStale,
  sweepNote,
} from "../../web/strategydata.js";

const MINUS = "−"; // U+2212 (format.js MINUS)

const EXPECTED = JSON.parse(
  readFileSync(new URL("../fixtures/expected.json", import.meta.url), "utf8"),
);
const V2 = EXPECTED.v2;

/** 9-8 응답의 invested: 상세 설계 4절 응답 예 (5개 모두 같은 총액, 9-6). expected.json에는 없다. */
const INVESTED = 120_000_000;
/** 같은 종목 /api/backtest의 summary.buys (9-8 조건은 매수 60번, 계산 규칙 7절, 결정 d57). */
const BUYS = 60;
/** 첫 매수일: expected.json v2.buy_rows의 1회 날짜 (상세 설계 4절 chart.dates 첫날과 같다). */
const FIRST_BUY = Object.keys(V2.buy_rows)[0];

/** 전략 값에 invested를 붙인다. 계산하지 못한 전략(null)은 그대로 둔다. */
function withInvested(strategies) {
  return Object.fromEntries(
    Object.entries(strategies).map(([key, s]) => [
      key,
      s === null ? null : { ...s, invested: INVESTED },
    ]),
  );
}

/**
 * 9-8 조건의 /api/strategy params (요청 그대로, expected.json v2 조건).
 * 소수점·수수료 0은 계산 규칙 9-8 머리말이다.
 */
const PARAMS = {
  symbol: V2.symbol,
  start: V2.period[0],
  end: V2.period[1],
  freq: V2.freq,
  anchor: V2.anchor,
  amount: V2.amount,
  currency: V2.invest_currency,
  fractional: true,
  fee_pct: 0,
  ma_days: V2.ma_days,
  switch_ref: V2.switch_ref,
};

/** 9-8 응답의 switch_ref (상세 설계 4절 응답 예). QLD·QQQ는 같은 거래소라 same_day. */
const SWITCH_REF = { symbol: "QQQ", basis: "same_day", stale: false, data_through: "2026-11-23" };

/**
 * 응답의 chart.series (상세 설계 4절): 계산한 전략만 키가 있고(계산하지 못한 null 전략은 키가 없다, 4절 오류),
 * 첫 매수일과 마지막 날 두 점이다. 마지막 value는 그 전략의 평가금(카드 값)이다 (test_api.py가 보는
 * series[rule].value[-1] ≈ strategies[rule].value). invested는 적립이면 한 번 몫에서 총액까지 오르고,
 * 일시금은 첫날 총액을 다 넣는다 (9-6). return_pct는 첫날 0에서 그 전략의 수익률까지.
 */
function chartSeries(strategies, amount) {
  return Object.fromEntries(
    Object.entries(strategies)
      .filter(([, s]) => s !== null)
      .map(([key, s]) => {
        const first = key === "lump_sum" ? INVESTED : amount;
        return [
          key,
          { value: [first, s.value], invested: [first, INVESTED], return_pct: [0, s.return_pct] },
        ];
      }),
  );
}

/**
 * /api/strategy 응답 (상세 설계 4절 모양). 기본은 9-8 응답이고 strategies는 expected.json v2.strategies.
 * chart.series는 strategies로 채운다 (chartSeries). 바꿔 보기는 v2.anchor_sweep·start_sweep이고
 * result로 바꾼다 (#67).
 */
function response({ params = {}, result = {}, strategies = {}, errors = [] } = {}) {
  const merged = { ...V2.strategies, ...strategies };
  const p = { ...PARAMS, ...params };
  return {
    params: p,
    result: {
      symbol: "QLD",
      name: "ProShares Ultra QQQ",
      currency: "USD",
      notes: ["2025-11-20 2:1 분할 반영"],
      data_through: "2026-11-23",
      stale: false,
      listed_from: null,
      switch_ref: SWITCH_REF,
      strategies: withInvested(merged),
      chart: {
        dates: [FIRST_BUY, "2026-11-23"],
        series: chartSeries(merged, p.amount),
        total_days: 1250,
      },
      anchor_sweep: V2.anchor_sweep,
      start_sweep: V2.start_sweep,
      ...result,
    },
    errors,
  };
}

const R98 = response();
/** 같은 결과를 20일선으로 계산한 응답. 글이 응답의 params.ma_days를 따르는지만 본다. */
const R20 = response({ params: { ma_days: 20 } });
/** 005930.KS, 같은 조건 (계산 규칙 9-8 다른 거래소 사례). 레버리지 전환은 v2.switch_cross_exchange. */
const KS = response({
  params: { symbol: "005930.KS" },
  result: {
    symbol: "005930.KS",
    name: "Samsung Electronics Co., Ltd.",
    currency: "KRW",
    notes: [],
    switch_ref: { ...SWITCH_REF, basis: "previous_day" },
  },
  strategies: { switch: V2.switch_cross_exchange },
});
/** 기준 종목만 받지 못한 응답 (상세 설계 4절 오류, 결정 d31). */
const REF_ERROR = { symbol: "QQQ", message: "'QQQ' 종목을 찾을 수 없습니다." };
const REF_FAILED = response({
  result: { switch_ref: null },
  strategies: { switch: null },
  errors: [REF_ERROR],
});
/** 종목을 받지 못한 응답: result null. */
function failed(errors) {
  return { params: PARAMS, result: null, errors };
}
const QLD_ERROR = { symbol: "QLD", message: "'QLD' 종목을 찾을 수 없습니다." };

const CELL_KEYS = [
  "return_pct",
  "xirr_pct",
  "avg_cost_asset",
  "worst_return_pct",
  "leftover_cash_invest",
];

/** 카드 한 장을 화면처럼 이은 글: "평가금 · 수익률 · XIRR · 평단가 · 최저 수익률 · 남은 현금 · 바닥". */
function cardLine(card) {
  return [card.value, ...card.cells.map((c) => c.text), card.foot].join(" · ");
}

/** key 카드. */
function cardOf(cards, key) {
  const card = cards.find((c) => c.key === key);
  assert.ok(card, `${key} 카드가 없다`);
  return card;
}

/** 칸마다 굵은(best) 카드 key들: { return_pct: ["lump_sum"], ... }. */
function bestKeys(cards) {
  const best = Object.fromEntries(CELL_KEYS.map((k) => [k, []]));
  for (const card of cards) {
    for (const cell of card.cells) if (cell.best) best[cell.key].push(card.key);
  }
  return best;
}

const ruleName = (key) => BUY_RULES.find((r) => r.key === key).name;

// ---------- 상수와 이름 ----------

test("STRATEGY_KEYS: engine.RULES 순서 none·ma_dip·ma_hot·switch·lump_sum", () => {
  assert.deepEqual(STRATEGY_KEYS, ["none", "ma_dip", "ma_hot", "switch", "lump_sum"]);
});

test("MA_CHOICES: 이평선은 20·60·120·200일 (상세 설계 4절 ma_days)", () => {
  assert.deepEqual(MA_CHOICES, [20, 60, 120, 200]);
});

test("STRATEGY_TITLE·STRATEGY_LOADING: 탭 맨 위 제목과 계산 중 글", () => {
  assert.equal(STRATEGY_TITLE, "같은 돈, 다른 규칙");
  assert.equal(STRATEGY_LOADING, "전략 5개를 계산하는 중…");
});

test("STRATEGY_NOTES: 탭 끝 안내 두 문장 (F-15)", () => {
  assert.deepEqual(STRATEGY_NOTES, [
    "전략은 사기만 합니다. 이평선 아래로 내려갈 때 파는 전략은 다루지 않습니다.",
    "과거에 잘 맞은 규칙이 앞으로도 맞는다는 뜻이 아닙니다. 기간을 바꿔 보면 순위가 바뀔 수 있습니다.",
  ]);
});

test("strategyName: 기본 적립, BUY_RULES 이름 셋, 일시금 (결정 d64)", () => {
  assert.equal(strategyName("none"), "기본 적립");
  for (const key of ["ma_dip", "ma_hot", "switch"]) assert.equal(strategyName(key), ruleName(key));
  assert.equal(strategyName("lump_sum"), "일시금");
});

// ---------- 탭 맨 위 한 줄 ----------

const INTRO_TAIL = "넣는 건 같고, 언제 얼마나 살지만 바꿔 봅니다. 전략은 종목 하나씩 계산합니다.";

test("strategyIntro: 원화 200만원은 이슈 글 그대로 (시안의 '매달' 대신 '매번')", () => {
  assert.equal(strategyIntro(PARAMS), `매번 200만원을 ${INTRO_TAIL}`);
});

test("strategyIntro: 주기가 매주·매일이어도 '매번'", () => {
  const weekly = { ...PARAMS, freq: "weekly", anchor: 0 };
  const daily = { ...PARAMS, freq: "daily", anchor: null };
  assert.equal(strategyIntro(weekly), `매번 200만원을 ${INTRO_TAIL}`);
  assert.equal(strategyIntro(daily), `매번 200만원을 ${INTRO_TAIL}`);
});

test("strategyIntro: 달러 투자는 달러 금액 (format.js money 글)", () => {
  const text = strategyIntro({ ...PARAMS, currency: "USD", amount: 1500 });
  assert.match(text, /^매번 \$1,500\.00(을|를) /);
  assert.ok(text.endsWith(INTRO_TAIL), text);
});

// ---------- 요청 본문 (상세 설계 4절 /api/strategy) ----------

/** 보이는 결과를 계산한 조건(resultView.shown, conditions.js cond 모양). 9-8 조건에 레버리지 전환·양도세. */
const COND = {
  codes: ["QQQ", "QLD"],
  start: "2021-11-25",
  end: "2026-11-24",
  freq: "monthly",
  monthDay: 1,
  weekDay: 0,
  amount: 2_000_000,
  currency: "KRW",
  fractional: true,
  fee: 0,
  tax: true,
  rule: "switch",
};
/** 상세 설계 4절 /api/strategy 요청 예. */
const STRATEGY_REQUEST = {
  symbol: "QLD",
  start: "2021-11-25",
  end: "2026-11-24",
  freq: "monthly",
  anchor: 1,
  amount: 2_000_000,
  currency: "KRW",
  fractional: true,
  fee_pct: 0,
  include_fx: true,
  ma_days: 200,
  switch_ref: "QQQ",
};
/** backtestBody에서 빼는 키 (설계 메모). 그 밖의 키는 strategyBody에 같은 값으로 따라온다. */
const BACKTEST_ONLY = ["symbols", "rule", "tax", "ma_days", "switch_ref", "include_daily"];

test("strategyBody: 9-8 조건은 상세 설계 4절 /api/strategy 요청 예와 같다", () => {
  assert.deepEqual(strategyBody(COND, "QLD", 200), STRATEGY_REQUEST);
});

test("strategyBody: 종목 목록·매수 규칙·양도세·include_daily는 싣지 않는다", () => {
  const body = strategyBody(COND, "QLD", 200);
  for (const key of ["symbols", "rule", "tax", "include_daily"]) {
    assert.equal(Object.hasOwn(body, key), false, `${key}가 실렸다`);
  }
});

test("strategyBody: 매주는 요일, 매일은 anchor null", () => {
  assert.equal(strategyBody({ ...COND, freq: "weekly", weekDay: 4 }, "QLD", 200).anchor, 4);
  assert.equal(strategyBody({ ...COND, freq: "daily" }, "QLD", 200).anchor, null);
});

test("strategyBody: 고른 종목과 이평선을 싣고, 기준 종목은 늘 QQQ (결정 d43)", () => {
  const body = strategyBody(COND, "QQQ", 20);
  assert.equal(body.symbol, "QQQ");
  assert.equal(body.ma_days, 20);
  assert.equal(body.switch_ref, "QQQ");
  assert.equal(strategyBody({ ...COND, rule: "none" }, "QLD", 120).switch_ref, "QQQ");
});

/** backtestBody를 따라오는지 볼 조건들. 기본값이 아닌 칸을 골고루 바꾼다. */
const FOLLOW_CASES = [
  { id: "9-8 조건 (레버리지 전환·양도세)", cond: COND },
  {
    id: "정수 주·수수료 0.25%·달러·매주 금요일·기본 규칙",
    cond: { ...COND, fractional: false, fee: 0.25, currency: "USD", freq: "weekly", weekDay: 4 },
  },
  {
    id: "매일·과열 때 절반·양도세 끔",
    cond: { ...COND, freq: "daily", rule: "ma_hot", tax: false, amount: 50_000 },
  },
  { id: "환율 변동 제외 (F-24, 이슈 #75)", cond: { ...COND, includeFx: false } },
];

for (const { id, cond } of FOLLOW_CASES) {
  test(`strategyBody: backtestBody에서 백테스트 전용 키만 빼고 같은 값이 따라온다, ${id}`, () => {
    const full = backtestBody(cond);
    const body = strategyBody(cond, "QLD", 60);
    const shared = Object.keys(full).filter((k) => !BACKTEST_ONLY.includes(k));
    for (const key of shared) assert.deepEqual(body[key], full[key], key);
    assert.deepEqual(
      Object.keys(body).sort(),
      [...shared, "symbol", "ma_days", "switch_ref"].sort(),
    );
    assert.equal(body.symbol, "QLD");
    assert.equal(body.ma_days, 60);
  });
}

test("strategyBody: 환율 끔(includeFx false)이면 include_fx false를 싣는다 (F-24, 이슈 #75)", () => {
  const body = strategyBody({ ...COND, includeFx: false }, "QLD", 200);
  assert.deepEqual(body, { ...STRATEGY_REQUEST, include_fx: false });
});

test("strategyBody: 환율 켬이거나 includeFx가 없으면 include_fx true", () => {
  assert.equal(strategyBody({ ...COND, includeFx: true }, "QLD", 200).include_fx, true);
  assert.equal(strategyBody(COND, "QLD", 200).include_fx, true);
});

// ---------- 저장 키와 종목 고르기 ----------

test("strategyKey: 종목과 이평선 기간 (QLD|200)", () => {
  assert.equal(strategyKey("QLD", 200), "QLD|200");
  assert.notEqual(strategyKey("QLD", 20), strategyKey("QLD", 200));
  assert.notEqual(strategyKey("QQQ", 200), strategyKey("QLD", 200));
});

test("pickSymbol: 처음은 첫 종목, 다시 계산해도 그 종목이 있으면 그대로, 없으면 첫 종목", () => {
  assert.equal(pickSymbol(["QQQ", "QLD"], null), "QQQ");
  assert.equal(pickSymbol(["QQQ", "QLD"], "QLD"), "QLD");
  assert.equal(pickSymbol(["QQQ", "TQQQ"], "QLD"), "QQQ");
  assert.equal(pickSymbol(["005930.KS"], "QLD"), "005930.KS");
});

// ---------- 전략 카드: 9-8 (expected.json v2.strategies) ----------

/** 9-8 200일 카드 글 (이슈 #65 완료 기준). */
const CARDS_98 = {
  none: `2억 2,582만원 · +88.19% · +25.75% · $37.97 · ${MINUS}39.4% · 0원 · 60번 모두 200만원씩`,
  ma_dip:
    `2억 919만원 · +74.33% · +22.55% · $36.09 · ${MINUS}38.2% · 2,864만원 · ` +
    "200일선 아래였던 매수일 18번 / 60번",
  // 최저 수익률 −35.45는 화면 자리(소수 1자리)로 −35.5%다. 9-8 표·시안은 −35.4% (결정 d61)
  ma_hot:
    `2억 1,720만원 · +81.00% · +24.12% · $36.95 · ${MINUS}35.5% · 1,575만원 · ` +
    "과열이었던 매수일 16번 / 60번",
  switch:
    `2억 3,139만원 · +92.83% · +26.78% · $37.06 · ${MINUS}24.8% · 0원 · ` +
    "쉰 매수일 15번 / 60번, 다음 매수일에 모아서 삼",
  lump_sum:
    `2억 3,171만원 · +93.09% · +14.11% · $42.32 · ${MINUS}57.5% · 0원 · ` +
    "첫 매수일에 60번 몫을 한 번에",
};

/** 9-8 규칙 한 줄 (시안 글에 이평선 기간·금액·종목·주기를 넣은 것, 이슈 #65). */
const RULES_98 = {
  none: "매월 1일 200만원",
  ma_dip: "200일선 아래면 400만원, 위면 100만원 (같은 예산)",
  ma_hot: "200일선보다 20% 넘게 위면 100만원만",
  switch: "QQQ가 200일선 위일 때만 QLD 사기, 아래면 현금으로 모아 두기",
  lump_sum: "2021-12-01에 1억 2,000만원을 한 번에",
};

/** 9-8 굵은 칸 (시안과 같다). 평가금은 칸이 아니고, 남은 현금은 굵게 하지 않는다. */
const BEST_98 = {
  return_pct: ["lump_sum"],
  xirr_pct: ["switch"],
  avg_cost_asset: ["ma_dip"],
  worst_return_pct: ["switch"],
  leftover_cash_invest: [],
};

test("strategyCards: 9-8 카드 다섯 장, 순서는 STRATEGY_KEYS, 이름은 결정 d64", () => {
  const cards = strategyCards(R98, BUYS);
  assert.deepEqual(
    cards.map((c) => c.key),
    ["none", "ma_dip", "ma_hot", "switch", "lump_sum"],
  );
  assert.deepEqual(
    cards.map((c) => c.name),
    ["기본 적립", ruleName("ma_dip"), ruleName("ma_hot"), ruleName("switch"), "일시금"],
  );
});

for (const [key, line] of Object.entries(CARDS_98)) {
  test(`strategyCards: 9-8 ${key} 카드 글 (평가금 · 칸 다섯 · 바닥 한 줄)`, () => {
    assert.equal(cardLine(cardOf(strategyCards(R98, BUYS), key)), line);
  });
}

test("strategyCards: 과열 때 절반 최저 수익률은 화면 자리로 −35.5% (결정 d61)", () => {
  const worst = cardOf(strategyCards(R98, BUYS), "ma_hot").cells[3];
  assert.equal(worst.key, "worst_return_pct");
  assert.equal(worst.text, `${MINUS}35.5%`);
});

test("strategyCards: 9-8 규칙 한 줄에 이평선 기간·금액·종목·주기·첫 매수일·총액", () => {
  const cards = strategyCards(R98, BUYS);
  assert.deepEqual(Object.fromEntries(cards.map((c) => [c.key, c.rule])), RULES_98);
});

test("strategyCards: 칸은 수익률·XIRR·평단가·최저 수익률·남은 현금 순서", () => {
  for (const card of strategyCards(R98, BUYS)) {
    assert.deepEqual(
      card.cells.map((c) => c.key),
      CELL_KEYS,
      card.key,
    );
    assert.deepEqual(
      card.cells.map((c) => c.label),
      ["수익률", "XIRR", "평단가", "최저 수익률", "남은 현금"],
      card.key,
    );
  }
});

test("strategyCards: 9-8 굵은 칸은 수익률 일시금, XIRR·최저 수익률 레버리지 전환, 평단가 이평선 아래 2배·위 절반", () => {
  assert.deepEqual(bestKeys(strategyCards(R98, BUYS)), BEST_98);
});

test("strategyCards: 남은 현금은 굵게 하지 않고, 평가금은 칸이 아니라 value 글이다", () => {
  for (const card of strategyCards(R98, BUYS)) {
    assert.equal(cellOf(card, "leftover_cash_invest").best, false, card.key);
    assert.equal(typeof card.value, "string", card.key);
    assert.equal(
      card.cells.some((c) => c.key === "value"),
      false,
      card.key,
    );
  }
});

test("strategyCards: 테두리를 굵게 하는 base는 기본 적립만 true", () => {
  const cards = strategyCards(R98, BUYS);
  assert.deepEqual(
    cards.map((c) => c.base),
    [true, false, false, false, false],
  );
});

test("strategyCards: 계산한 카드는 error가 null", () => {
  for (const card of strategyCards(R98, BUYS)) assert.equal(card.error, null, card.key);
});

/** key 칸. */
function cellOf(card, key) {
  const cell = card.cells.find((c) => c.key === key);
  assert.ok(cell, `${card.key} 카드에 ${key} 칸이 없다`);
  return cell;
}

// ---------- 전략 카드: 이평선·주기는 그 응답의 params로 ----------

test("strategyCards: 20일선 응답은 규칙 세 줄이 20일선", () => {
  const cards = strategyCards(R20, BUYS);
  assert.equal(cardOf(cards, "ma_dip").rule, "20일선 아래면 400만원, 위면 100만원 (같은 예산)");
  assert.equal(cardOf(cards, "ma_hot").rule, "20일선보다 20% 넘게 위면 100만원만");
  assert.equal(
    cardOf(cards, "switch").rule,
    "QQQ가 20일선 위일 때만 QLD 사기, 아래면 현금으로 모아 두기",
  );
  assert.equal(cardOf(cards, "none").rule, RULES_98.none);
  assert.equal(cardOf(cards, "lump_sum").rule, RULES_98.lump_sum);
});

test("strategyCards: 20일선 응답은 이평선 아래 바닥 글도 20일선", () => {
  const cards = strategyCards(R20, BUYS);
  assert.equal(cardOf(cards, "ma_dip").foot, "20일선 아래였던 매수일 18번 / 60번");
  assert.equal(cardOf(cards, "ma_hot").foot, "과열이었던 매수일 16번 / 60번");
});

test("strategyCards: 기본 적립 규칙 글의 주기는 응답 params대로 (매주 월요일, 매일)", () => {
  const weekly = response({ params: { freq: "weekly", anchor: 0 } });
  const daily = response({ params: { freq: "daily", anchor: null } });
  assert.equal(cardOf(strategyCards(weekly, BUYS), "none").rule, "매주 월요일 200만원");
  assert.equal(cardOf(strategyCards(daily, BUYS), "none").rule, "매일 200만원");
});

test("basisText: 9-8 응답의 기준 종목 basis는 같은 날 종가로 판단 (이평선과 상관없다)", () => {
  for (const reply of [R98, R20]) {
    const ref = reply.result.switch_ref;
    const text = basisText(ref.basis, [reply.result.symbol], ref.symbol, reply.params.ma_days);
    assert.equal(text, "같은 날 종가로 판단");
  }
});

// ---------- 전략 카드: 다른 거래소 기준 종목 (005930.KS, v2.switch_cross_exchange) ----------

test("strategyCards: 005930.KS 레버리지 전환 카드는 원화 평단가 (v2.switch_cross_exchange)", () => {
  const card = cardOf(strategyCards(KS, BUYS), "switch");
  assert.equal(
    cardLine(card),
    `2억 9,811만원 · +148.42% · +37.64% · 76,241원 · ${MINUS}26.2% · 0원 · ` +
      "쉰 매수일 14번 / 60번, 다음 매수일에 모아서 삼",
  );
  assert.equal(card.rule, "QQQ가 200일선 위일 때만 005930.KS 사기, 아래면 현금으로 모아 두기");
});

test("basisText: 005930.KS 응답의 기준 종목 basis는 previous_day 글 (결정 d29)", () => {
  const ref = KS.result.switch_ref;
  assert.equal(
    basisText(ref.basis, [KS.result.symbol], ref.symbol, KS.params.ma_days),
    "005930.KS는 QQQ와 거래소가 달라 매수일보다 앞선 마지막 거래일의 " +
      "QQQ 종가·200일선으로 판단했습니다.",
  );
});

// ---------- 전략 카드: 기준 종목만 실패 (결정 d31) ----------

test("strategyCards: 기준 종목만 실패하면 다섯 장 중 레버리지 전환만 오류 글", () => {
  const cards = strategyCards(REF_FAILED, BUYS);
  assert.deepEqual(
    cards.map((c) => c.key),
    STRATEGY_KEYS,
  );
  const card = cardOf(cards, "switch");
  assert.equal(card.name, ruleName("switch"));
  assert.deepEqual(card.error, {
    title: "계산하지 못했습니다",
    detail:
      "기준 종목 QQQ를 받지 못해 레버리지 전환은 계산하지 못했습니다. " +
      "'QQQ' 종목을 찾을 수 없습니다.",
  });
  assert.equal(card.value, null);
  assert.deepEqual(card.cells, []);
});

test("strategyCards: 기준 종목만 실패해도 나머지 네 장은 9-8 글 그대로", () => {
  const cards = strategyCards(REF_FAILED, BUYS);
  for (const key of ["none", "ma_dip", "ma_hot", "lump_sum"]) {
    const card = cardOf(cards, key);
    assert.equal(cardLine(card), CARDS_98[key], key);
    assert.equal(card.rule, RULES_98[key], key);
    assert.equal(card.error, null, key);
  }
});

test("strategyCards: 기준 종목만 실패하면 굵은 칸을 네 장 안에서 다시 고른다", () => {
  assert.deepEqual(bestKeys(strategyCards(REF_FAILED, BUYS)), {
    return_pct: ["lump_sum"],
    xirr_pct: ["none"],
    avg_cost_asset: ["ma_dip"],
    worst_return_pct: ["ma_hot"],
    leftover_cash_invest: [],
  });
});

// ---------- 전략 카드: 계산 불가와 같은 값 ----------

test("strategyCards: XIRR이 null이면 계산 불가이고 굵지 않다 (다음으로 큰 값이 굵다)", () => {
  const reply = response({ strategies: { switch: { ...V2.strategies.switch, xirr_pct: null } } });
  const cards = strategyCards(reply, BUYS);
  const xirr = cellOf(cardOf(cards, "switch"), "xirr_pct");
  assert.equal(xirr.text, "계산 불가");
  assert.equal(xirr.best, false);
  assert.deepEqual(bestKeys(cards).xirr_pct, ["none"]);
});

test("strategyCards: 화면 자리로 같아 보이면 모두 굵게 (평단가 shownPrice, 최저 수익률 소수 1자리)", () => {
  // 과열 때 절반 평단가 36.0912는 $36.09(이평선 아래 2배·위 절반 36.0893과 같은 글),
  // 최저 수익률 −24.84는 −24.8%(레버리지 전환 −24.76과 같은 글)
  const hot = { ...V2.strategies.ma_hot, avg_cost_asset: 36.0912, worst_return_pct: -24.84 };
  const best = bestKeys(strategyCards(response({ strategies: { ma_hot: hot } }), BUYS));
  assert.deepEqual(best.avg_cost_asset, ["ma_dip", "ma_hot"]);
  assert.deepEqual(best.worst_return_pct, ["ma_hot", "switch"]);
});

// ---------- 평가금 추이 그래프 (#66) ----------

/** 전략 선 색·모양·굵기: #66 설계 메모 댓글 "구현할 때 정한 것" (시안 v2 전략 비교, B 토큰). */
const LOOKS = {
  none: { color: "--text", dash: [], width: 2.5 },
  ma_dip: { color: "--c1", dash: [7, 4], width: 1.8 },
  ma_hot: { color: "--c3", dash: [2, 3], width: 1.8 },
  switch: { color: "--c2", dash: [], width: 1.8 },
  lump_sum: { color: "--c7", dash: [10, 3, 2, 3], width: 1.8 },
};

/** 9-8 범례 마지막 값: v2.strategies 평가금을 투자 통화(원) 글로 (카드 평가금과 같다). */
const LAST_98 = Object.fromEntries(
  Object.entries(V2.strategies).map(([key, s]) => [key, money(s.value, PARAMS.currency)]),
);

/** 9-8 aria 앞부분과 투자금 끝. 범례 항목은 "이름 마지막 값"을 ", "로 잇는다. */
const ARIA_HEAD = "QLD 전략별 평가금 추이 그래프. ";
const ARIA_INVESTED = ", 누적 투자금 (적립) 마지막 1억 2,000만원.";

/** key 범례 항목. */
function legendOf(chart, key) {
  const item = chart.legend.find((i) => i.key === key);
  assert.ok(item, `${key} 범례가 없다`);
  return item;
}

test("STRATEGY_CHART_TITLE·INVESTED_LABEL: 그래프 제목 '평가금 추이'와 투자금 선 이름 (시안 v2)", () => {
  assert.equal(STRATEGY_CHART_TITLE, "평가금 추이");
  assert.equal(INVESTED_LABEL, "누적 투자금 (적립)");
});

test("STRATEGY_LINES: 전략 선 모양은 #66 '구현할 때 정한 것' 그대로", () => {
  assert.deepEqual(STRATEGY_LINES, LOOKS);
});

test("STRATEGY_LINES: 키는 STRATEGY_KEYS와 같은 순서", () => {
  assert.deepEqual(Object.keys(STRATEGY_LINES), STRATEGY_KEYS);
});

test("STRATEGY_LINES: 기본 적립만 글자색(--text) 실선이고 가장 굵다", () => {
  const { none, ...others } = STRATEGY_LINES;
  assert.equal(none.color, "--text");
  assert.deepEqual(none.dash, []);
  for (const [key, look] of Object.entries(others)) {
    assert.notEqual(look.color, "--text", key);
    assert.ok(look.width < none.width, `${key} 굵기 ${look.width}`);
  }
});

test("STRATEGY_LINES: 기본 적립 밖의 넷은 (색, 선 모양) 쌍이 서로 다르다", () => {
  const pairs = STRATEGY_KEYS.filter((k) => k !== "none").map((k) => {
    const look = STRATEGY_LINES[k];
    return `${look.color}|${look.dash.join(" ")}`;
  });
  assert.equal(new Set(pairs).size, 4, pairs.join(", "));
});

test("strategyChart: 9-8은 선 5개가 STRATEGY_KEYS 순서이고 이름은 strategyName", () => {
  const { lines } = strategyChart(R98);
  assert.deepEqual(
    lines.map((l) => l.key),
    ["none", "ma_dip", "ma_hot", "switch", "lump_sum"],
  );
  assert.deepEqual(
    lines.map((l) => l.label),
    ["기본 적립", ruleName("ma_dip"), ruleName("ma_hot"), ruleName("switch"), "일시금"],
  );
});

test("strategyChart: 선 값은 series[전략].value, 색·모양·굵기는 STRATEGY_LINES", () => {
  const { series } = R98.result.chart;
  assert.deepEqual(
    strategyChart(R98).lines,
    Object.entries(LOOKS).map(([key, look]) => ({
      key,
      label: strategyName(key),
      values: series[key].value,
      ...look,
    })),
  );
});

test("strategyChart: series 키 순서와 상관없이 선·범례는 STRATEGY_KEYS 순서", () => {
  const { series } = R98.result.chart;
  const reversed = Object.fromEntries(Object.entries(series).reverse());
  const reply = response({ result: { chart: { ...R98.result.chart, series: reversed } } });
  const chart = strategyChart(reply);
  assert.deepEqual(
    chart.lines.map((l) => l.key),
    STRATEGY_KEYS,
  );
  assert.deepEqual(
    chart.legend.map((i) => i.key),
    STRATEGY_KEYS,
  );
});

test("strategyChart: 날짜축은 chart.dates, 통화는 종목 통화가 아니라 투자 통화 params.currency", () => {
  const chart = strategyChart(R98);
  assert.deepEqual(chart.labels, R98.result.chart.dates);
  assert.equal(chart.currency, "KRW");
});

test("strategyChart: 9-8 범례 마지막 값은 카드 평가금과 같다 (기본 적립 2억 2,582만원, v2.strategies)", () => {
  const chart = strategyChart(R98);
  const cards = strategyCards(R98, BUYS);
  for (const item of chart.legend) {
    assert.equal(item.value, cardOf(cards, item.key).value, item.key);
  }
  assert.equal(legendOf(chart, "none").value, "2억 2,582만원");
  assert.deepEqual(Object.fromEntries(chart.legend.map((i) => [i.key, i.value])), LAST_98);
});

test("strategyChart: 숨김이 없으면 범례 5개 모두 hidden false, 색·모양은 STRATEGY_LINES", () => {
  assert.deepEqual(
    strategyChart(R98).legend,
    Object.entries(LOOKS).map(([key, look]) => ({
      key,
      label: strategyName(key),
      value: LAST_98[key],
      color: look.color,
      dash: look.dash,
      hidden: false,
    })),
  );
});

test("strategyChart: 일시금을 숨기면 선 4개, 범례는 5개 그대로이고 일시금만 hidden", () => {
  const chart = strategyChart(R98, new Set(["lump_sum"]));
  assert.deepEqual(
    chart.lines.map((l) => l.key),
    ["none", "ma_dip", "ma_hot", "switch"],
  );
  assert.deepEqual(
    chart.legend.map((i) => [i.key, i.hidden]),
    [
      ["none", false],
      ["ma_dip", false],
      ["ma_hot", false],
      ["switch", false],
      ["lump_sum", true],
    ],
  );
  assert.equal(legendOf(chart, "lump_sum").value, LAST_98.lump_sum); // 숨겨도 마지막 값은 적는다
});

test("strategyChart: 일시금을 숨겨도 투자금 선은 그대로", () => {
  assert.deepEqual(strategyChart(R98, new Set(["lump_sum"])).invested, strategyChart(R98).invested);
});

test("strategyChart: 다섯 전략을 모두 숨기면 선 0개, 범례는 모두 hidden, 투자금 선은 남는다", () => {
  const chart = strategyChart(R98, new Set(STRATEGY_KEYS));
  assert.deepEqual(chart.lines, []);
  assert.deepEqual(
    chart.legend.map((i) => i.hidden),
    [true, true, true, true, true],
  );
  assert.notEqual(chart.invested, null);
});

test("strategyChart: 넘긴 hidden Set을 바꾸지 않는다", () => {
  const hidden = new Set(["lump_sum"]);
  strategyChart(R98, hidden);
  assert.deepEqual([...hidden], ["lump_sum"]);
});

test("strategyChart: 기준 종목만 실패하면 레버리지 전환은 선·범례·aria에 없다 (결정 d31)", () => {
  assert.equal(Object.hasOwn(REF_FAILED.result.chart.series, "switch"), false); // 상세 설계 4절 오류
  const chart = strategyChart(REF_FAILED);
  const four = ["none", "ma_dip", "ma_hot", "lump_sum"];
  assert.deepEqual(
    chart.lines.map((l) => l.key),
    four,
  );
  assert.deepEqual(
    chart.legend.map((i) => i.key),
    four,
  );
  assert.equal(chart.aria.includes(strategyName("switch")), false, chart.aria);
});

test("strategyChart: 기준 종목만 실패해도 나머지 네 범례 마지막 값과 투자금 선은 9-8 그대로", () => {
  const chart = strategyChart(REF_FAILED);
  for (const item of chart.legend) assert.equal(item.value, LAST_98[item.key], item.key);
  assert.deepEqual(chart.invested, strategyChart(R98).invested);
});

test("strategyChart: 투자금 선은 series.none.invested, 이름 '누적 투자금 (적립)', 마지막 1억 2,000만원", () => {
  assert.deepEqual(strategyChart(R98).invested, {
    label: "누적 투자금 (적립)",
    values: R98.result.chart.series.none.invested,
    value: "1억 2,000만원",
  });
});

test("strategyChart: series에 기본 적립이 없으면 투자금 선은 null", () => {
  const { none, ...rest } = R98.result.chart.series;
  assert.ok(none);
  const reply = response({ result: { chart: { ...R98.result.chart, series: rest } } });
  assert.equal(strategyChart(reply).invested, null);
});

test("strategyChart: aria는 종목, 전략별 마지막 평가금, 투자금 마지막 값 (9-8 숨김 없음)", () => {
  assert.equal(
    strategyChart(R98).aria,
    `${ARIA_HEAD}기본 적립 마지막 2억 2,582만원, 이평선 아래 2배·위 절반 마지막 2억 919만원, ` +
      "과열 때 절반 마지막 2억 1,720만원, 레버리지 전환 마지막 2억 3,139만원, " +
      `일시금 마지막 2억 3,171만원${ARIA_INVESTED}`,
  );
});

test("strategyChart: aria에서 숨긴 전략은 값 뒤에 ' (숨김)' (9-8 일시금 숨김)", () => {
  assert.equal(
    strategyChart(R98, new Set(["lump_sum"])).aria,
    `${ARIA_HEAD}기본 적립 마지막 2억 2,582만원, 이평선 아래 2배·위 절반 마지막 2억 919만원, ` +
      "과열 때 절반 마지막 2억 1,720만원, 레버리지 전환 마지막 2억 3,139만원, " +
      `일시금 마지막 2억 3,171만원 (숨김)${ARIA_INVESTED}`,
  );
});

test("strategyChart: total_days 1,250이 점 수보다 많으면 note는 sampledNote 글 (F-07)", () => {
  const want = sampledNote(R98.result.chart);
  assert.equal(typeof want, "string");
  assert.equal(strategyChart(R98).note, want);
});

test("strategyChart: 점을 줄이지 않았으면(total_days = dates 길이) note는 null", () => {
  const { dates } = R98.result.chart;
  const reply = response({ result: { chart: { ...R98.result.chart, total_days: dates.length } } });
  assert.equal(strategyChart(reply).note, null);
});

test("strategyChartSubtitle: 9-8은 종목 · 투자 통화 · 일시금 총액 (원은 '을')", () => {
  assert.equal(
    strategyChartSubtitle(R98, BUYS),
    "QLD · 원화 · 일시금은 첫 매수일에 1억 2,000만원을 한 번에 넣은 경우",
  );
});

test("strategyChartSubtitle: 달러 투자는 '달러'와 달러 총액 (금액 뒤 '를'), 일시금 카드 규칙과 같은 금액", () => {
  const total = 90_000; // 매번 $1,500 × 60번
  const reply = response({
    params: { currency: "USD", amount: 1500 },
    result: {
      strategies: {
        ...R98.result.strategies,
        lump_sum: { ...V2.strategies.lump_sum, invested: total },
      },
    },
  });
  assert.equal(
    strategyChartSubtitle(reply, BUYS),
    `QLD · 달러 · 일시금은 첫 매수일에 ${money(total, "USD")}를 한 번에 넣은 경우`,
  );
  assert.equal(
    cardOf(strategyCards(reply, BUYS), "lump_sum").rule,
    `${FIRST_BUY}에 ${money(total, "USD")}를 한 번에`,
  );
});

test("strategyChartSubtitle: 일시금 invested가 없으면 amount × buys (strategyCards 일시금 총액과 같다)", () => {
  const reply = response({
    result: { strategies: { ...R98.result.strategies, lump_sum: V2.strategies.lump_sum } },
  });
  assert.equal(
    strategyChartSubtitle(reply, 59),
    "QLD · 원화 · 일시금은 첫 매수일에 1억 1,800만원을 한 번에 넣은 경우",
  );
  assert.equal(
    cardOf(strategyCards(reply, 59), "lump_sum").rule,
    `${FIRST_BUY}에 1억 1,800만원을 한 번에`,
  );
});

// ---------- 계산 방법 세 칸 (시안) ----------

test("methodCells: 같은 예산 · 안 쓴 현금도 평가금 · 미래 데이터 금지 세 칸", () => {
  const cells = methodCells(R98);
  assert.deepEqual(
    cells.map((c) => c.title),
    ["같은 예산", "안 쓴 현금도 평가금", "미래 데이터 금지"],
  );
  assert.ok(cells[0].text.includes("200만원"), cells[0].text);
  assert.ok(cells[1].text.includes("달러 현금"), cells[1].text);
  assert.ok(cells[2].text.includes("매수일의 200일선"), cells[2].text);
});

test("methodCells: 현금은 종목 통화라 005930.KS는 원화 현금", () => {
  const cells = methodCells(KS);
  assert.ok(cells[1].text.includes("원화 현금"), cells[1].text);
  assert.equal(
    cells.some((c) => c.text.includes("달러")),
    false,
  );
});

test("methodCells: 20일선 응답은 매수일의 20일선", () => {
  const cells = methodCells(R20);
  assert.ok(cells[2].text.includes("매수일의 20일선"), cells[2].text);
  assert.equal(
    cells.some((c) => c.text.includes("200일선")),
    false,
  );
});

// ---------- 카드 위 안내: 소수점 매수, 따로 받은 기준 종목 ----------

test("fractionalNote: 정수 주만으로 요청했으면 소수점 매수 안내, 아니면 null (결정 d28)", () => {
  assert.equal(fractionalNote({ ...PARAMS, fractional: false }), "전략은 소수점 매수로 계산합니다");
  assert.equal(fractionalNote(PARAMS), null);
});

const REF_FETCHED =
  "레버리지 전환의 기준 종목 QQQ를 따로 받아 썼습니다. " +
  "기준 종목은 계산에만 쓰고 결과 카드에는 넣지 않습니다.";

test("refFetchedNote: 기준 종목이 결과 종목에 없으면 따로 받아 썼다는 글 (시안 늘어나는 상태 5)", () => {
  assert.equal(refFetchedNote(["QLD"], R98), REF_FETCHED);
  assert.equal(refFetchedNote(["005930.KS"], KS), REF_FETCHED);
});

test("refFetchedNote: 기준 종목이 결과 종목에 있으면 null", () => {
  assert.equal(refFetchedNote(["QQQ", "QLD"], R98), null);
});

test("refFetchedNote: 기준 종목을 받지 못했으면(switch_ref null) null", () => {
  assert.equal(refFetchedNote(["QLD"], REF_FAILED), null);
});

// ---------- 저장본 노랑 알림 (F-10) ----------

const STALE_REF = { ...SWITCH_REF, stale: true, data_through: "2026-11-20" };
const STOCK_STALE_TITLE = "QLD는 2026-11-20까지 저장된 데이터로 계산했습니다.";

test("strategyStale: 종목과 기준 종목을 새로 받았으면 []", () => {
  assert.deepEqual(strategyStale(R98), []);
  assert.deepEqual(strategyStale(REF_FAILED), []); // 기준 종목 실패는 저장본이 아니다
});

test("strategyStale: result.stale이면 종목 저장본 알림 (날짜는 종목 data_through)", () => {
  const alerts = strategyStale(response({ result: { stale: true, data_through: "2026-11-20" } }));
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].title, STOCK_STALE_TITLE);
  assert.equal(typeof alerts[0].detail, "string");
});

test("strategyStale: switch_ref.stale이면 refStaleAlert와 같은 글 (그 응답의 이평선 기간)", () => {
  for (const ma of [200, 20]) {
    const reply = response({ params: { ma_days: ma }, result: { switch_ref: STALE_REF } });
    const want = refStaleAlert([{ switch_ref: STALE_REF }], reply.params);
    assert.deepEqual(strategyStale(reply), [want]);
    assert.equal(want.title, "기준 종목 QQQ는 2026-11-20까지 저장된 데이터로 판단했습니다.");
    assert.ok(want.detail.includes(`${ma}일선`), want.detail);
  }
});

test("strategyStale: 종목과 기준 종목이 모두 저장본이면 종목 알림이 먼저", () => {
  const reply = response({
    result: { stale: true, data_through: "2026-11-20", switch_ref: STALE_REF },
  });
  const alerts = strategyStale(reply);
  assert.equal(alerts.length, 2);
  assert.equal(alerts[0].title, STOCK_STALE_TITLE);
  assert.deepEqual(alerts[1], refStaleAlert([{ switch_ref: STALE_REF }], reply.params));
});

// ---------- 탭 안 빨강 상자 (F-10) ----------

const NOT_CONNECTED = {
  title: "계산하지 못했습니다",
  detail: "서버에 연결하지 못했습니다. 서버가 켜져 있는지 확인하고 다시 시도해 주세요.",
};

test("failureOf: 연결 실패(reply null)는 app.js와 같은 연결 실패 글", () => {
  assert.deepEqual(failureOf(null, "QLD"), NOT_CONNECTED);
});

test("failureOf: HTTP 오류는 상태 번호를 적는다", () => {
  assert.deepEqual(failureOf({ status: 500, json: null }, "QLD"), {
    title: "계산하지 못했습니다",
    detail: "서버가 계산하지 못했습니다 (HTTP 500). 잠시 뒤 다시 시도해 주세요.",
  });
});

/** result null 응답의 종목 줄 (상세 설계 4절 오류: 메시지는 /api/backtest와 같다). */
const RESULT_NULL_CASES = [
  { id: "없는 종목", message: "'QLD' 종목을 찾을 수 없습니다." },
  { id: "기간 안 매수일 없음", message: "QLD: 기간 안에 매수일이 없습니다" },
  { id: "환율을 받지 못함", message: "USDKRW=X 환율을 받지 못해 계산하지 못했습니다." },
  { id: "환율 없는 날", message: "USDKRW=X 환율이 2021-12-01 이전에는 없습니다" },
];

for (const { id, message } of RESULT_NULL_CASES) {
  test(`failureOf: result null이면 종목과 이유 (F-10 빨강 상자), ${id}`, () => {
    const reply = { status: 200, json: failed([{ symbol: "QLD", message }]) };
    assert.deepEqual(failureOf(reply, "QLD"), {
      title: "QLD는 계산하지 못했습니다.",
      detail: message,
    });
  });
}

test("failureOf: result null에 종목 줄과 기준 종목 줄이 같이 있으면 종목 줄 이유", () => {
  const reply = { status: 200, json: failed([QLD_ERROR, REF_ERROR]) };
  assert.deepEqual(failureOf(reply, "QLD"), {
    title: "QLD는 계산하지 못했습니다.",
    detail: QLD_ERROR.message,
  });
});

test("failureOf: 성공과 기준 종목만 실패한 응답은 null (카드를 그린다)", () => {
  assert.equal(failureOf({ status: 200, json: R98 }, "QLD"), null);
  assert.equal(failureOf({ status: 200, json: REF_FAILED }, "QLD"), null);
});

// ---------- 저장해 둘 응답 (결정 보드 d63) ----------

const STORE_CASES = [
  { id: "성공", reply: { status: 200, json: R98 }, want: true },
  { id: "연결 실패", reply: null, want: false },
  { id: "HTTP 500", reply: { status: 500, json: null }, want: false },
  { id: "HTTP 422", reply: { status: 422, json: { detail: [] } }, want: false },
  { id: "result null", reply: { status: 200, json: failed([QLD_ERROR]) }, want: false },
  { id: "기준 종목만 실패", reply: { status: 200, json: REF_FAILED }, want: false },
];

for (const { id, reply, want } of STORE_CASES) {
  test(`canStore: 200·result 있음·errors 빔일 때만 저장, ${id}`, () => {
    assert.equal(canStore(reply), want);
  });
}

// ---------- 요청 묶음: 저장·같이 기다리기·늦게 온 응답 (결정 보드 d63) ----------

const K200 = "QLD|200";
const K20 = "QLD|20";
const BODY_200 = STRATEGY_REQUEST;
const BODY_20 = { ...STRATEGY_REQUEST, ma_days: 20 };
const OK_200 = { status: 200, json: R98 };
const OK_20 = { status: 200, json: R20 };

/** 가짜 send: 부를 때마다 { body, resolve }를 calls에 쌓고, 테스트가 손으로 응답을 푼다. */
function fakeSend() {
  const calls = [];
  const send = (body) => new Promise((resolve) => calls.push({ body, resolve }));
  return { send, calls };
}

/** pick 안의 await가 send까지 가도록 한 바퀴 돌린다. */
function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

test("strategyRequests: 200 → 20 → 200은 send 두 번, 200으로 돌아가면 저장한 응답", async () => {
  const { send, calls } = fakeSend();
  const requests = strategyRequests(send);
  const first = requests.pick(K200, BODY_200);
  await flush();
  calls[0].resolve(OK_200);
  const r1 = await first;
  assert.deepEqual(r1.reply, OK_200);
  assert.equal(r1.latest, true);

  const second = requests.pick(K20, BODY_20);
  await flush();
  calls[1].resolve(OK_20);
  const r2 = await second;
  assert.deepEqual(r2.reply, OK_20);
  assert.equal(r2.latest, true);

  const back = await requests.pick(K200, BODY_200);
  await flush();
  assert.equal(calls.length, 2);
  assert.deepEqual(
    calls.map((c) => c.body),
    [BODY_200, BODY_20],
  );
  assert.deepEqual(back.reply, OK_200);
  assert.equal(back.latest, true);
  assert.deepEqual(requests.saved(K200), OK_200);
  assert.deepEqual(requests.saved(K20), OK_20);
});

test("strategyRequests: 200(느림) 뒤 20(빠름)이면 늦게 온 200은 latest false지만 저장한다", async () => {
  const { send, calls } = fakeSend();
  const requests = strategyRequests(send);
  const slow = requests.pick(K200, BODY_200);
  const fast = requests.pick(K20, BODY_20);
  await flush();
  assert.equal(calls.length, 2);

  calls[1].resolve(OK_20);
  assert.equal((await fast).latest, true);
  calls[0].resolve(OK_200);
  const late = await slow;
  assert.deepEqual(late.reply, OK_200);
  assert.equal(late.latest, false);
  assert.deepEqual(requests.saved(K200), OK_200);

  const again = await requests.pick(K200, BODY_200);
  await flush();
  assert.equal(calls.length, 2); // 저장한 200을 다시 보내지 않는다
  assert.equal(again.latest, true);
});

test("strategyRequests: 20 가는 중에 저장한 200으로 돌아가면 200이 latest, 늦게 온 20은 저장만", async () => {
  const { send, calls } = fakeSend();
  const requests = strategyRequests(send);
  const first = requests.pick(K200, BODY_200);
  await flush();
  calls[0].resolve(OK_200);
  await first;

  const pending = requests.pick(K20, BODY_20);
  await flush();
  const back = await requests.pick(K200, BODY_200);
  assert.equal(back.latest, true);
  assert.deepEqual(back.reply, OK_200);

  calls[1].resolve(OK_20);
  const late = await pending;
  assert.equal(late.latest, false);
  assert.deepEqual(requests.saved(K20), OK_20);
  assert.equal(calls.length, 2);
});

/** 저장하지 않는 응답: 다시 고르면 다시 보낸다. */
const RETRY_CASES = [
  { id: "연결 실패", reply: null },
  { id: "HTTP 500", reply: { status: 500, json: null } },
  { id: "result null", reply: { status: 200, json: failed([QLD_ERROR]) } },
  { id: "기준 종목만 실패", reply: { status: 200, json: REF_FAILED } },
];

for (const { id, reply } of RETRY_CASES) {
  test(`strategyRequests: 저장하지 않고 다시 고르면 다시 보낸다, ${id}`, async () => {
    const { send, calls } = fakeSend();
    const requests = strategyRequests(send);
    const first = requests.pick(K200, BODY_200);
    await flush();
    calls[0].resolve(reply);
    const r1 = await first;
    assert.deepEqual(r1.reply, reply);
    assert.equal(r1.latest, true);
    assert.equal(requests.saved(K200) ?? null, null);

    const again = requests.pick(K200, BODY_200);
    await flush();
    assert.equal(calls.length, 2);
    calls[1].resolve(OK_200);
    assert.deepEqual((await again).reply, OK_200);
    assert.deepEqual(requests.saved(K200), OK_200);
  });
}

test("strategyRequests: 가는 중인 같은 key를 두 번 고르면 send 한 번, 둘 다 그 응답", async () => {
  const { send, calls } = fakeSend();
  const requests = strategyRequests(send);
  const first = requests.pick(K200, BODY_200);
  const second = requests.pick(K200, BODY_200);
  await flush();
  assert.equal(calls.length, 1);
  calls[0].resolve(OK_200);
  const [r1, r2] = await Promise.all([first, second]);
  assert.deepEqual(r1.reply, OK_200);
  assert.deepEqual(r2.reply, OK_200);
  assert.equal(r2.latest, true);
});

test("strategyRequests: 200 가는 중에 20을 골랐다가 200으로 돌아오면 200은 다시 보내지 않는다", async () => {
  const { send, calls } = fakeSend();
  const requests = strategyRequests(send);
  requests.pick(K200, BODY_200);
  const p20 = requests.pick(K20, BODY_20);
  const back = requests.pick(K200, BODY_200);
  await flush();
  assert.equal(calls.length, 2);

  calls[1].resolve(OK_20);
  assert.equal((await p20).latest, false); // 마지막으로 고른 것은 200
  calls[0].resolve(OK_200);
  const r = await back;
  assert.deepEqual(r.reply, OK_200);
  assert.equal(r.latest, true);
});

test("strategyRequests: 고른 적 없는 key는 saved가 비었다", () => {
  const { send } = fakeSend();
  assert.equal(strategyRequests(send).saved(K200) ?? null, null);
});

test("strategyRequests: 20이 가는 중에 이미 그린 200으로 돌아가면(select) 늦게 온 20은 latest가 아니다", async () => {
  // strategy.js showStrategy가 부르는 순서 그대로: 그린 key·저장한 key로 돌아갈 때는 pick 없이 select만 한다
  const { send, calls } = fakeSend();
  const requests = strategyRequests(send);
  const first = requests.pick(K200, BODY_200);
  await flush();
  calls[0].resolve(OK_200);
  await first;

  const pending = requests.pick(K20, BODY_20);
  await flush();
  requests.select(K200);
  calls[1].resolve(OK_20);
  const late = await pending;
  assert.equal(late.latest, false);
  assert.deepEqual(requests.saved(K20), OK_20); // 늦게 왔어도 저장한다
  assert.equal(calls.length, 2);
});

test("strategyRequests: select는 보내지 않는다", async () => {
  const { send, calls } = fakeSend();
  const requests = strategyRequests(send);
  requests.select(K200);
  await flush();
  assert.equal(calls.length, 0);
  assert.equal(requests.saved(K200) ?? null, null);
});

// ---------- 며칠에 사면 좋았을까 · 언제 시작했어도? (#67) ----------

/** 9-8 매수일 바꿔 보기 (expected.json v2.anchor_sweep, 1~28일과 말일 "31" 29개). */
const ANCHOR_98 = V2.anchor_sweep;
/** 9-8 시작 시점 바꿔 보기 (expected.json v2.start_sweep, 2021-12 ~ 2026-05 54개). */
const START_98 = V2.start_sweep;
/** 요약 탭 QLD (계산 규칙 7절 "매월 1일 200만원" 줄). 9-8과 매수일이 같다 (9-8 머리말). */
const SUMMARY_QLD = EXPECTED.cases.find((c) => c.name === "월1일_200만원_5년").results.QLD;
/** #63 재현: 25·26일은 그 기준일로 사는 날 환율이 없어 null (결정 d56). */
const ANCHOR_63 = { ...ANCHOR_98, 25: null, 26: null };
/**
 * 화면 값(shownPrice)이 같은 가장 낮은·높은 점이 둘씩: 5일 $37.57(원값은 24일보다 크다),
 * 2일 $38.27(원값은 15일보다 작다). 어느 원값으로 재도 차이는 1.8%다.
 */
const ANCHOR_TIES = { ...ANCHOR_98, 2: 38.2651, 5: 37.5749 };
/** 29개 기준일 모두 1일 값. */
const ANCHOR_SAME = Object.fromEntries(Object.keys(ANCHOR_98).map((k) => [k, ANCHOR_98["1"]]));
/** 화면 값은 모두 $37.97이고 원래 값은 37.9712 ~ 37.9742로 조금씩 다르다 (PR #86 리뷰). */
const ANCHOR_NEAR_SAME = Object.fromEntries(
  Object.keys(ANCHOR_98).map((k, i) => [k, 37.9712 + (i % 4) * 0.001]),
);
/** 24일만 값이 있다. */
const ANCHOR_ONLY_24 = Object.fromEntries(
  Object.keys(ANCHOR_98).map((k) => [k, k === "24" ? ANCHOR_98["24"] : null]),
);
/** 29개 기준일 모두 null. */
const ANCHOR_ALL_NULL = Object.fromEntries(Object.keys(ANCHOR_98).map((k) => [k, null]));

/** anchor_sweep(과 params)만 바꾼 9-8 응답. */
function anchorOf(sweep, params = {}) {
  return response({ params, result: { anchor_sweep: sweep } });
}

/** start_sweep(과 params)만 바꾼 9-8 응답. */
function startOf(sweep, params = {}) {
  return response({ params, result: { start_sweep: sweep } });
}

/** 9-8 start_sweep 값을 f(값, 달)로 바꾼 사본 (키 순서는 그대로). */
function mapStart(f) {
  return Object.fromEntries(Object.entries(START_98).map(([k, v]) => [k, f(v, k)]));
}

/** 소수 4자리 반올림 (설계 메모 "좌표는 0~1 비율(소수 4자리)"). */
function round4(x) {
  return Math.round(x * 1e4) / 1e4;
}

/** 좌표 하나: 0~1 숫자이고 소수 4자리로 반올림돼 있다 (−0도 0으로 본다, 퍼센트 글자가 같다). */
function assertRatio(value, name) {
  assert.equal(typeof value, "number", `${name}가 숫자가 아니다`);
  assert.ok(value >= 0 && value <= 1, `${name} = ${value}가 0~1 밖이다`);
  assert.ok(Number(value.toFixed(4)) === value, `${name} = ${value}가 소수 4자리가 아니다`);
}

/** 좌표가 0이다 (−0도 0으로 본다). */
function assertZero(value, name) {
  assert.ok(value === 0, `${name} = ${value}가 0이 아니다`);
}

/** 기준일 day의 점. */
function pointOf(chart, day) {
  const point = chart.points.find((p) => p.day === day);
  assert.ok(point, `${day}일 점이 없다`);
  return point;
}

/** 시작 달 month의 막대. */
function barOf(chart, month) {
  const bar = chart.bars.find((b) => b.month === month);
  assert.ok(bar, `${month} 막대가 없다`);
  return bar;
}

/** kind가 있는 점: { 15: "high", 24: "low" }. */
function kindsOf(chart) {
  return Object.fromEntries(chart.points.filter((p) => p.kind).map((p) => [p.day, p.kind]));
}

/** 큰 점(current true)인 기준일들. */
function currentDays(chart) {
  return chart.points.filter((p) => p.current).map((p) => p.day);
}

/** 위에서 아래로 놓인 눈금 글 (top 오름차순). */
function labelsTopDown(ticks) {
  return [...ticks].sort((a, b) => a.top - b.top).map((t) => t.label);
}

/** 이름이 label인 눈금. */
function tickOf(ticks, label) {
  const tick = ticks.find((t) => t.label === label);
  assert.ok(tick, `${label} 눈금이 없다`);
  return tick;
}

// ----- 상수와 부제 -----

test("ANCHOR_TITLE·START_TITLE: 두 묶음 제목 (시안 v2 전략 비교)", () => {
  assert.equal(ANCHOR_TITLE, "며칠에 사면 좋았을까");
  assert.equal(START_TITLE, "언제 시작했어도?");
});

test("ANCHOR_DAYS: 1~28일과 말일(31) 29개, 오름차순", () => {
  assert.deepEqual(ANCHOR_DAYS, [...Array.from({ length: 28 }, (_, i) => i + 1), 31]);
});

test("ANCHOR_DAYS: 9-8 anchor_sweep 키와 같다 (상세 설계 4절 키 29개)", () => {
  assert.deepEqual(ANCHOR_DAYS.map(String), Object.keys(ANCHOR_98));
});

test("ANCHOR_EMPTY·START_EMPTY: 점·막대가 없을 때 글 (설계 메모, 이슈)", () => {
  assert.equal(ANCHOR_EMPTY, "29개 기준일 모두 값이 없어 그릴 점이 없습니다.");
  assert.equal(START_EMPTY, "시작할 달이 없습니다 (끝날짜가 든 달의 6개월 전 달까지만 봅니다).");
});

const DAY_LABELS = [
  { day: 1, want: "1일" },
  { day: 24, want: "24일" },
  { day: 28, want: "28일" },
  { day: 31, want: "말일" },
];

for (const { day, want } of DAY_LABELS) {
  test(`dayLabel: ${day} → '${want}'`, () => {
    assert.equal(dayLabel(day), want);
  });
}

test("anchorSubtitle: 9-8은 'QLD · 매월 1일 ~ 28일, 말일에 각각 샀을 때의 평단가'", () => {
  assert.equal(anchorSubtitle(R98), "QLD · 매월 1일 ~ 28일, 말일에 각각 샀을 때의 평단가");
});

test("anchorSubtitle: 요청이 매주여도 매월이고 (9-7은 늘 매월), 종목은 응답 종목", () => {
  const weekly = { freq: "weekly", anchor: 0 };
  assert.equal(anchorSubtitle(anchorOf(ANCHOR_98, weekly)), anchorSubtitle(R98));
  assert.equal(
    anchorSubtitle({ ...KS, params: { ...KS.params, ...weekly } }),
    "005930.KS · 매월 1일 ~ 28일, 말일에 각각 샀을 때의 평단가",
  );
});

test("startSubtitle: 9-8은 '그 달부터 지금까지 매월 1일 200만원을 샀다면, 지금 수익률'", () => {
  assert.equal(startSubtitle(R98), "그 달부터 지금까지 매월 1일 200만원을 샀다면, 지금 수익률");
});

/** 부제의 주기·금액은 지금 요청(params)대로 (이슈 "지금 주기로 쓴다"). 금액 글은 format.js money. */
const START_SUBTITLE_CASES = [
  {
    id: "매주 월요일 $500.00 (금액 뒤 '를')",
    params: { freq: "weekly", anchor: 0, amount: 500, currency: "USD" },
    want: `그 달부터 지금까지 매주 월요일 ${money(500, "USD")}를 샀다면, 지금 수익률`,
  },
  {
    id: "매일 200만원",
    params: { freq: "daily", anchor: null },
    want: "그 달부터 지금까지 매일 200만원을 샀다면, 지금 수익률",
  },
  {
    id: "매월 말일 200만원",
    params: { anchor: 31 },
    want: "그 달부터 지금까지 매월 말일 200만원을 샀다면, 지금 수익률",
  },
];

for (const { id, params, want } of START_SUBTITLE_CASES) {
  test(`startSubtitle: 주기·금액은 응답 params대로, ${id}`, () => {
    assert.equal(startSubtitle(startOf(START_98, params)), want);
  });
}

test("sweepNote: 정수 주만이면 두 바꿔 보기 안내 (docs/4 4절, 이슈)", () => {
  assert.equal(
    sweepNote({ ...PARAMS, fractional: false }),
    "며칠에·언제 시작은 정수 주만으로, 전략 카드는 소수점 매수로 계산했습니다",
  );
});

test("sweepNote: 소수점 매수이거나 fractional이 없으면 null", () => {
  assert.equal(sweepNote(PARAMS), null);
  const rest = { ...PARAMS };
  delete rest.fractional;
  assert.equal(sweepNote(rest), null);
});

// ----- 며칠에 사면 좋았을까: 9-8 점그래프 -----

test("anchorChart: 9-8은 점 29개가 ANCHOR_DAYS 순서", () => {
  const chart = anchorChart(R98);
  assert.equal(chart.points.length, 29);
  assert.deepEqual(
    chart.points.map((p) => p.day),
    ANCHOR_DAYS,
  );
});

test("anchorChart: 점 value는 anchor_sweep 값, label은 dayLabel, text는 종목 통화 price", () => {
  const chart = anchorChart(R98);
  for (const point of chart.points) {
    assert.equal(point.value, ANCHOR_98[String(point.day)], `${point.day}일 value`);
    assert.equal(point.label, dayLabel(point.day), `${point.day}일 label`);
    assert.equal(point.text, price(point.value, "USD"), `${point.day}일 text`);
  }
  assert.equal(chart.currency, "USD");
});

test("anchorChart: 점 title은 '24일: 평단가 $37.57', 말일은 '말일: 평단가 $37.95' (d57)", () => {
  const chart = anchorChart(R98);
  assert.equal(pointOf(chart, 24).title, "24일: 평단가 $37.57");
  assert.equal(pointOf(chart, 15).title, "15일: 평단가 $38.27");
  assert.equal(pointOf(chart, 31).title, "말일: 평단가 $37.95");
  for (const p of chart.points) assert.equal(p.title, `${p.label}: 평단가 ${p.text}`);
});

test("anchorChart: 점 글·통화는 종목 통화(result.currency)다 (005930.KS는 원)", () => {
  const chart = anchorChart(KS);
  assert.equal(chart.currency, "KRW");
  assert.equal(pointOf(chart, 24).text, price(ANCHOR_98["24"], "KRW"));
});

test("anchorChart: 점 left는 (ANCHOR_DAYS index + 0.5) / 29 (1일 0.0172, 말일 0.9828)", () => {
  const chart = anchorChart(R98);
  assert.equal(pointOf(chart, 1).left, 0.0172);
  assert.equal(pointOf(chart, 24).left, 0.8103);
  assert.equal(pointOf(chart, 31).left, 0.9828);
  chart.points.forEach((p, i) => assert.equal(p.left, round4((i + 0.5) / 29), `${p.day}일 left`));
});

test("anchorChart: 9-8 점·눈금 좌표는 모두 0~1, 소수 4자리 숫자", () => {
  const chart = anchorChart(R98);
  for (const p of chart.points) {
    assertRatio(p.left, `${p.day}일 left`);
    assertRatio(p.top, `${p.day}일 top`);
  }
  for (const t of chart.yTicks) assertRatio(t.top, `세로 눈금 ${t.label} top`);
  for (const t of chart.xTicks) assertRatio(t.left, `가로 눈금 ${t.label} left`);
});

test("anchorChart: 9-8 가장 낮은 24일은 kind low, 가장 높은 15일은 kind high, 나머지는 ''", () => {
  const chart = anchorChart(R98);
  assert.deepEqual(kindsOf(chart), { 15: "high", 24: "low" });
  for (const p of chart.points) assert.ok(["low", "high", ""].includes(p.kind), `${p.day}일 kind`);
});

test("anchorChart: 9-8 가장 낮은 점 top 0.9167, 가장 높은 점 top 0.0833 (위아래 10% 여백)", () => {
  const chart = anchorChart(R98);
  assert.equal(pointOf(chart, 24).top, 0.9167); // 11/12
  assert.equal(pointOf(chart, 15).top, 0.0833); // 1/12
});

test("anchorChart: top은 0이 위라서 평단가가 높을수록 작다", () => {
  const chart = anchorChart(R98);
  const byValue = [...chart.points].sort((a, b) => a.value - b.value);
  for (let i = 1; i < byValue.length; i += 1) {
    const [lower, higher] = [byValue[i - 1], byValue[i]];
    assert.ok(higher.top <= lower.top, `${higher.day}일이 ${lower.day}일보다 아래다`);
  }
});

test("anchorChart: 9-8 세로 눈금은 위에서 아래로 $38.20 $38.00 $37.80 $37.60", () => {
  assert.deepEqual(labelsTopDown(anchorChart(R98).yTicks), [
    "$38.20",
    "$38.00",
    "$37.80",
    "$37.60",
  ]);
});

test("anchorChart: 9-8 점은 세로 눈금 사이 제자리 (1일 $37.97은 $38.00과 $37.80 사이)", () => {
  const chart = anchorChart(R98);
  const top = (label) => tickOf(chart.yTicks, label).top;
  assert.ok(pointOf(chart, 15).top < top("$38.20"), "15일 $38.27은 $38.20 위");
  assert.ok(top("$38.00") < pointOf(chart, 1).top, "1일 $37.97은 $38.00 아래");
  assert.ok(pointOf(chart, 1).top < top("$37.80"), "1일 $37.97은 $37.80 위");
  assert.ok(top("$37.60") < pointOf(chart, 24).top, "24일 $37.57은 $37.60 아래");
});

test("anchorChart: 9-8 가로 눈금은 1일·5일·10일·15일·20일·25일·말일, left는 그 기준일 점 left", () => {
  const chart = anchorChart(R98);
  assert.deepEqual(
    chart.xTicks.map((t) => t.label),
    ["1일", "5일", "10일", "15일", "20일", "25일", "말일"],
  );
  const days = [1, 5, 10, 15, 20, 25, 31];
  chart.xTicks.forEach((t, i) => assert.equal(t.left, pointOf(chart, days[i]).left, t.label));
});

test("anchorChart: 9-8 지금 조건은 1일 (그래프 current 1, 큰 점은 1일 하나, 점 current는 boolean)", () => {
  const chart = anchorChart(R98);
  assert.equal(chart.current, 1);
  assert.deepEqual(currentDays(chart), [1]);
  for (const p of chart.points) assert.equal(typeof p.current, "boolean", `${p.day}일 current`);
});

test("anchorChart: 큰 점 1일 $37.97은 요약 탭 QLD 평단가와 같다 (7절)", () => {
  const big = anchorChart(R98).points.find((p) => p.current);
  assert.equal(big.value, SUMMARY_QLD.avg_cost_asset);
  assert.equal(big.text, price(SUMMARY_QLD.avg_cost_asset, "USD"));
  assert.equal(big.text, "$37.97");
});

test("anchorChart: 9-8 aria는 종목, 가장 낮은·높은 점, 지금 조건 점", () => {
  assert.equal(
    anchorChart(R98).aria,
    "QLD 기준일별 평단가 그래프. 가장 낮은 24일 $37.57, 가장 높은 15일 $38.27, 지금 조건 1일 $37.97.",
  );
});

test("anchorText: 9-8은 이슈 글 그대로 (가장 낮은 24일·가장 높은 15일, 차이 1.8%, 큰 점 1일)", () => {
  assert.equal(
    anchorText(R98),
    "가장 낮은 평단가는 24일 $37.57, 가장 높은 평단가는 15일 $38.27입니다. 차이는 1.8%입니다. " +
      "큰 점이 지금 조건(1일)입니다.",
  );
});

test("anchorText: 차이는 가장 높은 평단가 ÷ 가장 낮은 평단가 − 1 (100과 110.5면 10.5%, PR #86 리뷰)", () => {
  // 가장 높은 값으로 나누면 9.5%라 분모가 바뀌면 갈린다
  const sweep = Object.fromEntries(ANCHOR_DAYS.map((d) => [String(d), 105]));
  sweep["5"] = 100;
  sweep["15"] = 110.5;
  assert.match(anchorText(anchorOf(sweep)), /차이는 10\.5%입니다\./);
});

// ----- 며칠에 사면 좋았을까: 지금 조건 -----

/** 지금 조건이 매월 1~28일·말일이 아닌 요청 (결정 d67). 매주 화요일은 anchor 1이지만 매월 1일이 아니다. */
const NOT_IN_SWEEP_CASES = [
  { id: "매주 월요일", params: { freq: "weekly", anchor: 0 }, freq: "매주 월요일" },
  { id: "매주 화요일 (anchor 1)", params: { freq: "weekly", anchor: 1 }, freq: "매주 화요일" },
  { id: "매일", params: { freq: "daily", anchor: null }, freq: "매일" },
  { id: "매월 29일", params: { anchor: 29 }, freq: "매월 29일" },
  { id: "매월 30일", params: { anchor: 30 }, freq: "매월 30일" },
];

for (const { id, params } of NOT_IN_SWEEP_CASES) {
  test(`anchorChart: ${id} 요청은 그래프 current null이고 큰 점이 없다`, () => {
    const chart = anchorChart(anchorOf(ANCHOR_98, params));
    assert.equal(chart.current, null);
    assert.deepEqual(currentDays(chart), []);
    assert.equal(chart.points.length, 29);
    assert.deepEqual(kindsOf(chart), { 15: "high", 24: "low" });
  });
}

test("anchorChart: 매주 월요일 aria도 가장 낮은·높은 점으로 시작한다", () => {
  const chart = anchorChart(anchorOf(ANCHOR_98, { freq: "weekly", anchor: 0 }));
  const head = "QLD 기준일별 평단가 그래프. 가장 낮은 24일 $37.57, 가장 높은 15일 $38.27";
  assert.ok(chart.aria.startsWith(head), chart.aria);
});

test("anchorChart: 지금 조건 24일이면 가장 낮은 점이 큰 점 (kind low이고 current true)", () => {
  const chart = anchorChart(anchorOf(ANCHOR_98, { anchor: 24 }));
  assert.equal(chart.current, 24);
  assert.deepEqual(currentDays(chart), [24]);
  assert.equal(pointOf(chart, 24).kind, "low");
  assert.ok(chart.aria.endsWith("지금 조건 24일 $37.57."), chart.aria);
});

test("anchorChart: 지금 조건 말일(31)이면 말일 점이 큰 점", () => {
  const chart = anchorChart(anchorOf(ANCHOR_98, { anchor: 31 }));
  assert.equal(chart.current, 31);
  assert.deepEqual(currentDays(chart), [31]);
  assert.equal(pointOf(chart, 31).kind, "");
});

// ----- 며칠에 사면 좋았을까: null 점 (#63 재현, 결정 d56) -----

test("anchorChart: #63 재현(25·26일 null)은 점 27개이고 25·26일이 없다", () => {
  const chart = anchorChart(anchorOf(ANCHOR_63));
  assert.equal(chart.points.length, 27);
  assert.deepEqual(
    chart.points.map((p) => p.day),
    ANCHOR_DAYS.filter((d) => d !== 25 && d !== 26),
  );
});

test("anchorChart: #63 재현에서 남은 점의 left·top·kind는 9-8과 같다 (null이 있어도 자리 그대로)", () => {
  const full = anchorChart(R98);
  const chart = anchorChart(anchorOf(ANCHOR_63));
  for (const p of chart.points) {
    const q = pointOf(full, p.day);
    assert.deepEqual([p.left, p.top, p.kind], [q.left, q.top, q.kind], `${p.day}일`);
  }
  assert.equal(pointOf(chart, 27).left, 0.9138); // ANCHOR_DAYS index 26
});

test("anchorChart: #63 재현에서도 눈금은 9-8과 같다 (가로 눈금 25일 그대로)", () => {
  const full = anchorChart(R98);
  const chart = anchorChart(anchorOf(ANCHOR_63));
  assert.deepEqual(chart.xTicks, full.xTicks);
  assert.deepEqual(chart.yTicks, full.yTicks);
});

test("anchorChart: #63 재현 aria 끝에 ' 값이 없는 기준일 2개.'", () => {
  assert.equal(
    anchorChart(anchorOf(ANCHOR_63)).aria,
    "QLD 기준일별 평단가 그래프. 가장 낮은 24일 $37.57, 가장 높은 15일 $38.27, " +
      "지금 조건 1일 $37.97. 값이 없는 기준일 2개.",
  );
});

test("anchorChart: 지금 조건 25일이 null이면 그래프 current는 25지만 큰 점이 없다", () => {
  const chart = anchorChart(anchorOf(ANCHOR_63, { anchor: 25 }));
  assert.equal(chart.current, 25);
  assert.deepEqual(currentDays(chart), []);
});

// ----- 며칠에 사면 좋았을까: 같은 값·점 하나·점 없음 -----

test("anchorChart: 화면 값이 같은 가장 낮은·높은 점은 모두 칠한다 (5일·24일 low, 2일·15일 high)", () => {
  assert.deepEqual(kindsOf(anchorChart(anchorOf(ANCHOR_TIES))), {
    2: "high",
    5: "low",
    15: "high",
    24: "low",
  });
});

test("anchorChart: 29개 모두 같은 값이면 kind는 모두 ''이고 top은 모두 같은 0~1 값", () => {
  const chart = anchorChart(anchorOf(ANCHOR_SAME));
  assert.equal(chart.points.length, 29);
  assert.deepEqual(kindsOf(chart), {});
  for (const p of chart.points) assertRatio(p.top, `${p.day}일 top`);
  assert.equal(new Set(chart.points.map((p) => p.top)).size, 1);
  assert.deepEqual(currentDays(chart), [1]);
});

test("anchorChart: 화면 값만 같고 원래 값이 조금씩 달라도 점 높이는 하나, 눈금이 있다 (PR #86)", () => {
  const chart = anchorChart(anchorOf(ANCHOR_NEAR_SAME));
  assert.deepEqual(kindsOf(chart), {});
  assert.equal(new Set(chart.points.map((p) => p.top)).size, 1);
  assert.ok(chart.yTicks.length > 0, "세로 눈금이 비었다");
  assert.equal(chart.points[0].top, anchorChart(anchorOf(ANCHOR_SAME)).points[0].top);
});

test("anchorChart: 값 있는 점이 하나면 그 점만, kind '', 좌표는 0~1", () => {
  const chart = anchorChart(anchorOf(ANCHOR_ONLY_24, { anchor: 24 }));
  assert.equal(chart.points.length, 1);
  const only = pointOf(chart, 24);
  assert.equal(only.kind, "");
  assert.equal(only.current, true);
  assert.equal(only.left, 0.8103);
  assertRatio(only.top, "24일 top");
});

test("anchorChart: 값 있는 점이 하나이고 지금 조건 1일이 null이면 그래프 current 1, 큰 점 없음", () => {
  const chart = anchorChart(anchorOf(ANCHOR_ONLY_24));
  assert.equal(chart.current, 1);
  assert.deepEqual(currentDays(chart), []);
});

const ANCHOR_NONE_CASES = [
  { id: "29개 모두 null", sweep: ANCHOR_ALL_NULL },
  { id: "anchor_sweep {}", sweep: {} },
];

for (const { id, sweep } of ANCHOR_NONE_CASES) {
  test(`anchorChart·anchorText: ${id}이면 그래프 null, 글은 ANCHOR_EMPTY`, () => {
    const reply = anchorOf(sweep);
    assert.equal(anchorChart(reply), null);
    assert.equal(anchorText(reply), ANCHOR_EMPTY);
  });
}

// ----- 며칠에 사면 좋았을까: 글 (이슈, 결정 d67·d79) -----

const LOW_HIGH_98 =
  "가장 낮은 평단가는 24일 $37.57, 가장 높은 평단가는 15일 $38.27입니다. 차이는 1.8%입니다.";

const ANCHOR_TEXT_CASES = [
  {
    id: "지금 조건 매월 24일 (가장 낮은 점)",
    sweep: ANCHOR_98,
    params: { anchor: 24 },
    want: `${LOW_HIGH_98} 큰 점이 지금 조건(24일)입니다.`,
  },
  {
    id: "지금 조건 매월 말일",
    sweep: ANCHOR_98,
    params: { anchor: 31 },
    want: `${LOW_HIGH_98} 큰 점이 지금 조건(말일)입니다.`,
  },
  ...NOT_IN_SWEEP_CASES.map(({ id, params, freq }) => ({
    id: `지금 조건 ${id}, 큰 점 없음 안내 (결정 d67)`,
    sweep: ANCHOR_98,
    params,
    want: `${LOW_HIGH_98} 지금 조건(${freq})은 매월 1~28일·말일 가운데 하나가 아니라 큰 점이 없습니다.`,
  })),
  {
    id: "#63 재현 25·26일 null, 매월 1일",
    sweep: ANCHOR_63,
    params: {},
    want: `${LOW_HIGH_98} 큰 점이 지금 조건(1일)입니다. 2개 기준일은 값이 없습니다.`,
  },
  {
    id: "#63 재현, 지금 조건 매월 25일이 null",
    sweep: ANCHOR_63,
    params: { anchor: 25 },
    want:
      `${LOW_HIGH_98} 지금 조건(매월 25일)은 값이 없어 큰 점이 없습니다. ` +
      "2개 기준일은 값이 없습니다.",
  },
  {
    id: "#63 재현, 매주 월요일",
    sweep: ANCHOR_63,
    params: { freq: "weekly", anchor: 0 },
    want:
      `${LOW_HIGH_98} 지금 조건(매주 월요일)은 매월 1~28일·말일 가운데 하나가 아니라 ` +
      "큰 점이 없습니다. 2개 기준일은 값이 없습니다.",
  },
  {
    id: "화면 값이 같은 가장 낮은·높은 점이 둘씩",
    sweep: ANCHOR_TIES,
    params: {},
    want:
      "가장 낮은 평단가는 5일·24일 $37.57, 가장 높은 평단가는 2일·15일 $38.27입니다. " +
      "차이는 1.8%입니다. 큰 점이 지금 조건(1일)입니다.",
  },
  {
    id: "29개 모두 같은 값",
    sweep: ANCHOR_SAME,
    params: {},
    want: "29개 기준일의 평단가가 모두 $37.97로 같습니다. 큰 점이 지금 조건(1일)입니다.",
  },
  {
    id: "화면 값만 모두 같음 (37.9712 ~ 37.9743)",
    sweep: ANCHOR_NEAR_SAME,
    params: {},
    want: "29개 기준일의 평단가가 모두 $37.97로 같습니다. 큰 점이 지금 조건(1일)입니다.",
  },
  {
    id: "값 있는 점 하나 (24일), 지금 조건 매월 24일",
    sweep: ANCHOR_ONLY_24,
    params: { anchor: 24 },
    want:
      "값이 있는 기준일은 24일 하나뿐입니다 (평단가 $37.57). 큰 점이 지금 조건(24일)입니다. " +
      "28개 기준일은 값이 없습니다.",
  },
  {
    id: "값 있는 점 하나 (24일), 지금 조건 매월 1일은 null",
    sweep: ANCHOR_ONLY_24,
    params: {},
    want:
      "값이 있는 기준일은 24일 하나뿐입니다 (평단가 $37.57). " +
      "지금 조건(매월 1일)은 값이 없어 큰 점이 없습니다. 28개 기준일은 값이 없습니다.",
  },
];

for (const { id, sweep, params, want } of ANCHOR_TEXT_CASES) {
  test(`anchorText: ${id}`, () => {
    assert.equal(anchorText(anchorOf(sweep, params)), want);
  });
}

// ----- 언제 시작했어도?: 9-8 막대 -----

test("startChart: 9-8은 막대 54개, 2021-12 ~ 2026-05 오름차순", () => {
  const chart = startChart(R98);
  assert.equal(chart.bars.length, 54);
  assert.deepEqual(
    chart.bars.map((b) => b.month),
    Object.keys(START_98),
  );
  assert.equal(chart.bars[0].month, "2021-12");
  assert.equal(chart.bars.at(-1).month, "2026-05");
});

test("startChart: 9-8 첫 막대 +88.19%는 요약 탭 QLD 수익률과 같다 (7절)", () => {
  const first = startChart(R98).bars[0];
  assert.equal(first.value, SUMMARY_QLD.return_pct);
  assert.equal(first.text, pct(SUMMARY_QLD.return_pct));
  assert.equal(first.text, "+88.19%");
});

test("startChart: 9-8 2025-03 +0.82%, 2025-04 −0.71%, 2026-05 −23.82%, text는 pct 2자리", () => {
  const chart = startChart(R98);
  assert.equal(barOf(chart, "2025-03").text, "+0.82%");
  assert.equal(barOf(chart, "2025-04").text, `${MINUS}0.71%`);
  assert.equal(barOf(chart, "2026-05").text, `${MINUS}23.82%`);
  for (const b of chart.bars) {
    assert.equal(b.value, START_98[b.month], `${b.month} value`);
    assert.equal(b.text, pct(START_98[b.month]), `${b.month} text`);
  }
});

test("startChart: 막대 title은 '2025-03 시작: 수익률 +0.82%' (XIRR 없음, d57)", () => {
  const chart = startChart(R98);
  assert.equal(barOf(chart, "2025-03").title, "2025-03 시작: 수익률 +0.82%");
  assert.equal(barOf(chart, "2025-04").title, `2025-04 시작: 수익률 ${MINUS}0.71%`);
  for (const b of chart.bars) assert.equal(b.title, `${b.month} 시작: 수익률 ${b.text}`);
});

test("startChart: 9-8 이익 40개·원금 아래 14개, tone은 앞 40개 pos·뒤 14개 neg", () => {
  const chart = startChart(R98);
  assert.equal(chart.gains, 40);
  assert.equal(chart.losses, 14);
  assert.deepEqual(
    chart.bars.map((b) => b.tone),
    [...Array(40).fill("pos"), ...Array(14).fill("neg")],
  );
});

test("startChart: 막대 left = (i + 0.12) / n, width = 0.76 / n (소수 4자리)", () => {
  const chart = startChart(R98);
  assert.equal(chart.bars[0].left, 0.0022);
  assert.equal(chart.bars[0].width, 0.0141);
  assert.equal(chart.bars.at(-1).left, 0.9837);
  chart.bars.forEach((b, i) => {
    assert.equal(b.left, round4((i + 0.12) / 54), `${b.month} left`);
    assert.equal(b.width, round4(0.76 / 54), `${b.month} width`);
  });
});

test("startChart: 9-8 막대·눈금 좌표와 zeroTop은 모두 0~1, 소수 4자리 숫자", () => {
  const chart = startChart(R98);
  assertRatio(chart.zeroTop, "zeroTop");
  for (const b of chart.bars) {
    for (const key of ["left", "width", "top", "height"]) assertRatio(b[key], `${b.month} ${key}`);
  }
  for (const t of chart.yTicks) assertRatio(t.top, `세로 눈금 ${t.label} top`);
  for (const t of chart.xTicks) assertRatio(t.left, `가로 눈금 ${t.label} left`);
});

test("startChart: 9-8 세로 눈금은 위에서 아래로 +100% ~ −25%, zeroTop 0.8", () => {
  const chart = startChart(R98);
  assert.deepEqual(labelsTopDown(chart.yTicks), [
    "+100%",
    "+75%",
    "+50%",
    "+25%",
    "0%",
    `${MINUS}25%`,
  ]);
  assert.equal(chart.zeroTop, 0.8);
  assert.equal(tickOf(chart.yTicks, "0%").top, chart.zeroTop);
  assertZero(tickOf(chart.yTicks, "+100%").top, "+100% 눈금 top");
  assert.equal(tickOf(chart.yTicks, `${MINUS}25%`).top, 1);
});

test("startChart: 양수 막대는 바닥이 zeroTop, 음수 막대는 top이 zeroTop (9-8 54개)", () => {
  const chart = startChart(R98);
  for (const b of chart.bars) {
    if (b.value >= 0) assert.equal(round4(b.top + b.height), chart.zeroTop, b.month);
    else assert.equal(b.top, chart.zeroTop, b.month);
    assert.ok(b.height > 0, `${b.month} height`);
  }
});

test("startChart: 9-8 막대 top·height (−25%~+100%에서 2021-12, 2025-03, 2025-04, 2026-05)", () => {
  const chart = startChart(R98);
  const box = (month) => {
    const b = barOf(chart, month);
    return { top: b.top, height: b.height };
  };
  assert.deepEqual(box("2021-12"), { top: 0.0945, height: 0.7055 });
  assert.deepEqual(box("2025-03"), { top: 0.7934, height: 0.0066 });
  assert.deepEqual(box("2025-04"), { top: 0.8, height: 0.0057 });
  assert.deepEqual(box("2026-05"), { top: 0.8, height: 0.1906 });
});

test("startChart: 9-8 가로 눈금은 1월 막대마다 연도 2022~2026, left는 그 1월 막대 띠 안", () => {
  const chart = startChart(R98);
  assert.deepEqual(
    chart.xTicks.map((t) => t.label),
    ["2022", "2023", "2024", "2025", "2026"],
  );
  const months = Object.keys(START_98);
  for (const t of chart.xTicks) {
    const i = months.indexOf(`${t.label}-01`);
    const inBand = t.left >= round4(i / 54) && t.left <= round4((i + 1) / 54);
    assert.ok(inBand, `${t.label} left ${t.left}`);
  }
});

test("startChart: 9-8 aria는 종목, 기간, 이익·원금 아래 달 수, 가장 나쁜 시작", () => {
  assert.equal(
    startChart(R98).aria,
    "QLD 시작 달별 지금 수익률 막대그래프. 2021-12 ~ 2026-05 54개월 중 이익 40개월, " +
      `원금 아래 14개월. 가장 나쁜 시작 2026-05 ${MINUS}23.82%.`,
  );
});

// ----- 언제 시작했어도?: 0·한쪽만·긴 기간·빈 값·키 순서 -----

test("startChart: 수익률 0은 이익 (tone pos, gains에 센다, insights.js와 같다)", () => {
  const chart = startChart(startOf({ ...START_98, "2025-04": 0 }));
  const zero = barOf(chart, "2025-04");
  assert.equal(zero.tone, "pos");
  assert.equal(zero.text, "0.00%");
  assert.equal(zero.title, "2025-04 시작: 수익률 0.00%");
  assert.equal(chart.gains, 41);
  assert.equal(chart.losses, 13);
});

test("startChart: 모두 이익이면 0% 기준선이 맨 아래 (zeroTop 1)", () => {
  const chart = startChart(startOf(mapStart((v) => Math.abs(v))));
  assert.equal(chart.zeroTop, 1);
  assert.equal(chart.gains, 54);
  assert.equal(chart.losses, 0);
  assert.equal(tickOf(chart.yTicks, "0%").top, 1);
  for (const b of chart.bars) assert.equal(round4(b.top + b.height), 1, b.month);
});

test("startChart: 모두 원금 아래면 0% 기준선이 맨 위 (zeroTop 0)", () => {
  const chart = startChart(startOf(mapStart((v) => -Math.abs(v))));
  assertZero(chart.zeroTop, "zeroTop");
  assert.equal(chart.gains, 0);
  assert.equal(chart.losses, 54);
  assertZero(tickOf(chart.yTicks, "0%").top, "0% 눈금 top");
  for (const b of chart.bars) assertZero(b.top, `${b.month} top`);
});

/** 2000-01 ~ 2019-12 240개월 (1월 20번). 값은 9-8 값을 돌려 쓴다. */
const START_VALUES = Object.values(START_98);
const START_LONG = Object.fromEntries(
  Array.from({ length: 240 }, (_, i) => [
    `${2000 + Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, "0")}`,
    START_VALUES[i % START_VALUES.length],
  ]),
);

test("startChart: 1월이 10번 넘으면 가로 눈금을 10개 이하로 솎는다 (20년 240개월)", () => {
  const chart = startChart(startOf(START_LONG));
  assert.equal(chart.bars.length, 240);
  assert.ok(chart.xTicks.length >= 2 && chart.xTicks.length <= 10, `${chart.xTicks.length}개`);
  const labels = chart.xTicks.map((t) => t.label);
  for (const label of labels) assert.match(label, /^20[01]\d$/);
  assert.deepEqual(labels, [...labels].sort());
  assert.equal(new Set(labels).size, labels.length);
});

/** from부터 n개월 start_sweep (값은 9-8 값을 돌려 쓴다). */
function monthsFrom(year, month, n) {
  return Object.fromEntries(
    Array.from({ length: n }, (_, i) => {
      const m = month - 1 + i;
      const key = `${year + Math.floor(m / 12)}-${String((m % 12) + 1).padStart(2, "0")}`;
      return [key, START_VALUES[i % START_VALUES.length]];
    }),
  );
}

test("startChart: 1월 막대가 없으면 달마다 YY-MM 눈금 (2025-03 ~ 2025-09, PR #86 리뷰)", () => {
  const chart = startChart(startOf(monthsFrom(2025, 3, 7)));
  assert.deepEqual(
    chart.xTicks.map((t) => t.label),
    ["25-03", "25-04", "25-05", "25-06", "25-07", "25-08", "25-09"],
  );
  assert.equal(chart.xTicks[0].left, round4(0.5 / 7));
});

test("startChart: 1월 막대가 하나면 달마다 YY-MM, 10개 넘으면 첫 것부터 솎는다 (12개월)", () => {
  const chart = startChart(startOf(monthsFrom(2025, 6, 12)));
  assert.deepEqual(
    chart.xTicks.map((t) => t.label),
    ["25-06", "25-08", "25-10", "25-12", "26-02", "26-04"],
  );
});

test("startChart·startText: start_sweep이 {}(짧은 기간)이면 그래프 null, 글은 START_EMPTY", () => {
  const reply = startOf({});
  assert.equal(startChart(reply), null);
  assert.equal(startText(reply), START_EMPTY);
});

/**
 * 키 순서를 섞은 9-8 start_sweep. 응답은 오름차순이지만 화면이 순서에 기대지 않게 본다.
 * (anchor_sweep 키는 정수 모양이라 JS 객체가 늘 오름차순으로 돌아 섞을 수 없다.)
 */
const START_SHUFFLED = [
  { id: "거꾸로", sweep: Object.fromEntries(Object.entries(START_98).reverse()) },
  {
    id: "가운데부터 돌림",
    sweep: Object.fromEntries([
      ...Object.entries(START_98).slice(27),
      ...Object.entries(START_98).slice(0, 27),
    ]),
  },
];

for (const { id, sweep } of START_SHUFFLED) {
  test(`startChart·startText: start_sweep 키 순서를 섞어도(${id}) 9-8과 같다`, () => {
    const reply = startOf(sweep);
    assert.deepEqual(startChart(reply), startChart(R98));
    assert.equal(startText(reply), startText(R98));
  });
}

// ----- 언제 시작했어도?: 글 (이슈 "글 네 가지", 결정 d79) -----

const START_TEXT_CASES = [
  {
    id: "9-8 원금 아래가 끝에 몰림 (2025-04부터 14개월)",
    sweep: START_98,
    want:
      "2025-03까지 시작했다면 지금 모두 이익입니다. 2025-04 이후에 시작했다면 아직 원금 아래입니다 " +
      `(14개월, 가장 나쁜 2026-05 시작 ${MINUS}23.82%).`,
  },
  {
    id: "끝에 몰림, 마지막 한 달만 원금 아래",
    sweep: mapStart((v, k) => (k === "2026-05" ? v : Math.abs(v))),
    want:
      "2026-04까지 시작했다면 지금 모두 이익입니다. 2026-05 이후에 시작했다면 아직 원금 아래입니다 " +
      `(1개월, 가장 나쁜 2026-05 시작 ${MINUS}23.82%).`,
  },
  {
    id: "끝에 몰림, 2025-04가 0이면 이익으로 센다",
    sweep: { ...START_98, "2025-04": 0 },
    want:
      "2025-04까지 시작했다면 지금 모두 이익입니다. 2025-05 이후에 시작했다면 아직 원금 아래입니다 " +
      `(13개월, 가장 나쁜 2026-05 시작 ${MINUS}23.82%).`,
  },
  {
    id: "끝에 몰림, 가장 나쁜 값이 같으면 앞 달 (2025-10과 2026-05)",
    sweep: { ...START_98, "2025-10": -23.82 },
    want:
      "2025-03까지 시작했다면 지금 모두 이익입니다. 2025-04 이후에 시작했다면 아직 원금 아래입니다 " +
      `(14개월, 가장 나쁜 2025-10 시작 ${MINUS}23.82%).`,
  },
  {
    id: "섞임, 앞쪽 2022-06이 원금 아래",
    sweep: { ...START_98, "2022-06": -1.5 },
    want:
      "54개월 중 39개월은 지금 이익, 15개월은 원금 아래입니다. " +
      `가장 나쁜 시작은 2026-05 ${MINUS}23.82%입니다.`,
  },
  {
    id: "섞임, 첫 달 2021-12부터 원금 아래 (첫 손실 자리 0은 몰림이 아니다)",
    sweep: { ...START_98, "2021-12": -1.5 },
    want:
      "54개월 중 39개월은 지금 이익, 15개월은 원금 아래입니다. " +
      `가장 나쁜 시작은 2026-05 ${MINUS}23.82%입니다.`,
  },
  {
    id: "섞임, 가장 나쁜 값이 같으면 앞 달 (2022-06과 2026-05)",
    sweep: { ...START_98, "2022-06": -23.82 },
    want:
      "54개월 중 39개월은 지금 이익, 15개월은 원금 아래입니다. " +
      `가장 나쁜 시작은 2022-06 ${MINUS}23.82%입니다.`,
  },
  {
    id: "모두 이익",
    sweep: mapStart((v) => Math.abs(v)),
    want: "54개월 모두 지금 이익입니다.",
  },
  {
    id: "모두 이익, 원금 아래였던 14개월이 0",
    sweep: mapStart((v) => Math.max(v, 0)),
    want: "54개월 모두 지금 이익입니다.",
  },
  {
    id: "모두 원금 아래",
    sweep: mapStart((v) => (v < 0 ? v : -0.5)),
    want: `54개월 모두 지금 원금 아래입니다 (가장 나쁜 2026-05 시작 ${MINUS}23.82%).`,
  },
  {
    id: "비었음 {}",
    sweep: {},
    want: "시작할 달이 없습니다 (끝날짜가 든 달의 6개월 전 달까지만 봅니다).",
  },
];

for (const { id, sweep, want } of START_TEXT_CASES) {
  test(`startText: ${id}`, () => {
    assert.equal(startText(startOf(sweep)), want);
  });
}
