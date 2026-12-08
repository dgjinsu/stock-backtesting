// web/comparedata.js 나란히 비교(F-21 2/4 이슈 #94, 3/4 이슈 #96)의 DOM 없는 부분: 글, 요청 본문,
// 색 자리, 칸 상태, 상태 줄 글, 수익률 그래프 모델. node --test로 돈다. 함수 이름·인자·반환 모양·글은
// 이슈 #94·#96의 설계 메모(architect)를 따른다.
// 칸 상태(ColumnState) 모양:
//   { loading: true }                                          계산 중 (compare.js가 만든다)
//   { ok: true, data }                                         data는 /api/backtest 응답 그대로
//   { ok: false, title: "계산하지 못했습니다", detail, retry }    실패
// columnState의 reply 모양: 연결 실패면 null, 아니면 { status, json } (본문이 JSON이 아니면 json null).
// 수익률 그래프 모델(compareChart) 모양 (#96 설계 메모). 두 칸 모두 계산하지 못했으면 null:
//   { labels, lines: [{ key: "0:QLD", side, symbol, slot, dash, label: "QLD · 왼쪽", values }],
//     legend: [{ side, title: "왼쪽 · <이름>", items: [{ key, symbol, slot, dash, value, hidden }] }],
//     aria, notes }
// #94 부분은 숫자 기준값을 쓰지 않는다 (이슈 #94 테스트 계획). #96 그래프 부분은 expected.json과
// 상세 설계 4절 응답 예에서 옮긴 값만 쓴다 (이슈 #96 테스트 계획).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { backtestBody } from "../../web/conditions.js";
import { pct } from "../../web/format.js";
import { savedQuery } from "../../web/saveddata.js";
import {
  COLUMN_LOADING,
  COMPARE_ALL_FAILED,
  COMPARE_BUTTON,
  COMPARE_CHART_TITLE,
  COMPARE_CLOSE,
  COMPARE_DONE,
  COMPARE_LOADING,
  COMPARE_MAX_POINTS,
  COMPARE_ONE_FAILED,
  COMPARE_SAMPLED_NOTE,
  COMPARE_TITLE,
  DRAW_FAILED,
  SIDE_DASHES,
  SIDE_LABELS,
  alignSeries,
  columnState,
  compareAxis,
  compareBody,
  compareChart,
  compareSlots,
  compareStatus,
  sideFailedNote,
} from "../../web/comparedata.js";

// ---------- 글 ----------

test("COMPARE_TITLE·COMPARE_BUTTON·COMPARE_CLOSE: 이슈 #94의 글 그대로 ('고른 2개 비교'는 시안 글)", () => {
  assert.equal(COMPARE_TITLE, "나란히 비교");
  assert.equal(COMPARE_BUTTON, "고른 2개 비교");
  assert.equal(COMPARE_CLOSE, "비교 닫기");
});

test("COMPARE_LOADING·COMPARE_DONE·COMPARE_ONE_FAILED·COMPARE_ALL_FAILED: 상태 줄 글 넷", () => {
  assert.equal(COMPARE_LOADING, "두 조건을 계산하는 중입니다…");
  assert.equal(COMPARE_DONE, "두 조건을 계산했습니다");
  assert.equal(COMPARE_ONE_FAILED, "두 조건 중 1개는 계산하지 못했습니다");
  assert.equal(COMPARE_ALL_FAILED, "두 조건 모두 계산하지 못했습니다");
});

test("COLUMN_LOADING: 칸 하나의 계산 중 글", () => {
  assert.equal(COLUMN_LOADING, "계산하는 중…");
});

test("DRAW_FAILED: 칸을 그리다 던졌을 때의 상태 (app.js renderResult catch와 같은 글, 다시 시도 없음)", () => {
  assert.deepEqual(DRAW_FAILED, {
    ok: false,
    title: "계산하지 못했습니다",
    detail: "결과를 화면에 그리지 못했습니다. 새로고침한 뒤 다시 시도해 주세요.",
    retry: false,
  });
  assert.equal(Object.isFrozen(DRAW_FAILED), true);
});

// ---------- 요청 본문 ----------

/** 이슈 #94 완료 기준의 저장 query (브라우저 확인의 A 조건). */
const QUERY = "s=QQQ,QLD&from=2021-11-25&to=2026-11-24&freq=monthly&day=1&amt=2000000&cur=KRW";
/** QUERY의 /api/backtest 요청 본문 (이슈 #94 완료 기준 그대로). */
const BODY = {
  symbols: ["QQQ", "QLD"],
  start: "2021-11-25",
  end: "2026-11-24",
  freq: "monthly",
  anchor: 1,
  amount: 2_000_000,
  currency: "KRW",
  fractional: true,
  fee_pct: 0,
  tax: false,
  include_fx: true,
  rule: "none",
  ma_days: 200,
  switch_ref: "QQQ",
};
/** 이슈 #94 완료 기준: 레버리지 전환·정수 주만·수수료 0.25%·양도세·환율 제외. */
const ADV = "&rule=switch&frac=0&fee=0.25&tax=1&fx=0";
/** 이슈 #94 브라우저 확인의 B 조건: QLD 매주 월요일 50만원. */
const WEEKLY_QUERY = "s=QLD&from=2021-11-25&to=2026-11-24&freq=weekly&day=0&amt=500000&cur=KRW";

test("compareBody: 기본 조건 query → 이슈 #94의 요청 본문 (빠진 칸은 조건 패널 기본값)", () => {
  assert.deepEqual(compareBody(QUERY), BODY);
});

test("compareBody: include_daily는 싣지 않는다", () => {
  assert.equal("include_daily" in compareBody(QUERY), false);
  assert.equal("include_daily" in compareBody(QUERY + ADV), false);
});

test("compareBody: 고급 조건을 붙이면 rule·fractional·fee_pct·tax·include_fx만 바뀐다", () => {
  assert.deepEqual(compareBody(QUERY + ADV), {
    ...BODY,
    rule: "switch",
    fractional: false,
    fee_pct: 0.25,
    tax: true,
    include_fx: false,
  });
});

test("compareBody: 매주 월요일 50만원 (B 조건) → anchor 0", () => {
  assert.deepEqual(compareBody(WEEKLY_QUERY), {
    ...BODY,
    symbols: ["QLD"],
    freq: "weekly",
    anchor: 0,
    amount: 500_000,
  });
});

test("compareBody: query에 tab이 섞여 있어도 본문은 같다 (탭은 계산에 쓰지 않는다)", () => {
  assert.deepEqual(compareBody(`${QUERY}&tab=buys`), BODY);
});

/** 화면 cond 모양 (conditions.js 머리 주석). 저장한 query의 본문이 저장할 때의 본문과 같은지 본다. */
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
  tax: false,
  includeFx: true,
  rule: "none",
};

const ROUND_TRIPS = [
  { id: "기본 조건", cond: COND },
  {
    id: "매주 수요일·레버리지 전환·정수 주·수수료·양도세·환율 제외",
    cond: {
      ...COND,
      codes: ["QLD"],
      freq: "weekly",
      weekDay: 2,
      amount: 500_000,
      fractional: false,
      fee: 0.25,
      tax: true,
      includeFx: false,
      rule: "switch",
    },
  },
  {
    id: "매일 달러 4종목, 이평선 아래 2배",
    cond: {
      ...COND,
      codes: ["QQQ", "QLD", "TQQQ", "SOXL"],
      freq: "daily",
      amount: 1500,
      currency: "USD",
      rule: "ma_dip",
    },
  },
];

for (const { id, cond } of ROUND_TRIPS) {
  test(`compareBody: 저장한 조건을 비교할 때의 본문은 저장할 때 계산한 본문과 같다 - ${id}`, () => {
    assert.deepEqual(compareBody(savedQuery(cond)), backtestBody(cond));
  });
}

// ---------- 색 자리 ----------

const SLOT_CASES = [
  {
    id: "(QQQ·QLD·TQQQ·SOXL | QLD) → QQQ 0, QLD 1, TQQQ 2, SOXL 3 (오른쪽 QLD는 왼쪽과 같은 자리)",
    left: ["QQQ", "QLD", "TQQQ", "SOXL"],
    right: ["QLD"],
    want: [
      ["QQQ", 0],
      ["QLD", 1],
      ["TQQQ", 2],
      ["SOXL", 3],
    ],
  },
  {
    id: "(QLD | QQQ·QLD) → QLD 0, 오른쪽에만 있는 QQQ 1",
    left: ["QLD"],
    right: ["QQQ", "QLD"],
    want: [
      ["QLD", 0],
      ["QQQ", 1],
    ],
  },
  {
    id: "(QQQ·QLD | QLD·QQQ) → 같은 종목은 왼쪽 순서의 자리",
    left: ["QQQ", "QLD"],
    right: ["QLD", "QQQ"],
    want: [
      ["QQQ", 0],
      ["QLD", 1],
    ],
  },
  {
    id: "서로 다른 5개 | 5개 → 오른쪽 넷째가 0, 다섯째가 1 (8을 넘으면 % 8)",
    left: ["QQQ", "QLD", "TQQQ", "SOXL", "SPY"],
    right: ["VOO", "SCHD", "JEPI", "005930.KS", "000660.KS"],
    want: [
      ["QQQ", 0],
      ["QLD", 1],
      ["TQQQ", 2],
      ["SOXL", 3],
      ["SPY", 4],
      ["VOO", 5],
      ["SCHD", 6],
      ["JEPI", 7],
      ["005930.KS", 0],
      ["000660.KS", 1],
    ],
  },
];

for (const { id, left, right, want } of SLOT_CASES) {
  test(`compareSlots: ${id}`, () => {
    assert.deepEqual(compareSlots(left, right), new Map(want));
  });
}

// ---------- 칸 상태 ----------

const END_MESSAGE = "끝날짜는 오늘(2026-12-08)보다 늦을 수 없습니다";
const START_MESSAGE = "시작일은 끝날짜보다 앞이어야 합니다";
const failed = (detail, retry) => ({ ok: false, title: "계산하지 못했습니다", detail, retry });

/** /api/backtest 200 응답 (상세 설계 4절 모양). 칸 상태는 results·errors만 보므로 숫자는 넣지 않는다. */
const ok200 = (results, errors) => ({
  status: 200,
  json: { params: { symbols: ["QLD", "ZZZZ"] }, results, errors, chart: { dates: [] } },
});

const FAILURE_CASES = [
  {
    id: "연결 실패(null) → 연결 글, 다시 시도 있음",
    reply: null,
    want: failed(
      "서버에 연결하지 못했습니다. 서버가 켜져 있는지 확인하고 다시 시도해 주세요.",
      true,
    ),
  },
  {
    id: "HTTP 500 → HTTP 글, 다시 시도 있음",
    reply: { status: 500, json: null },
    want: failed("서버가 계산하지 못했습니다 (HTTP 500). 잠시 뒤 다시 시도해 주세요.", true),
  },
  {
    id: "HTTP 404(본문 JSON) → HTTP 글, 다시 시도 있음",
    reply: { status: 404, json: { detail: "Not Found" } },
    want: failed("서버가 계산하지 못했습니다 (HTTP 404). 잠시 뒤 다시 시도해 주세요.", true),
  },
  {
    id: "200인데 본문이 JSON이 아님(json null) → HTTP 글, 다시 시도 있음",
    reply: { status: 200, json: null },
    want: failed("서버가 계산하지 못했습니다 (HTTP 200). 잠시 뒤 다시 시도해 주세요.", true),
  },
  {
    id: "200인데 results가 배열이 아님 → HTTP 글, 다시 시도 있음",
    reply: { status: 200, json: { errors: [] } },
    want: failed("서버가 계산하지 못했습니다 (HTTP 200). 잠시 뒤 다시 시도해 주세요.", true),
  },
  {
    id: "422 → detail 메시지, 다시 시도 없음 (이슈 #94 완료 기준)",
    reply: { status: 422, json: { detail: [{ field: "end", message: END_MESSAGE }] } },
    want: failed(END_MESSAGE, false),
  },
  {
    id: "422 메시지가 둘이면 ' · '로 잇는다",
    reply: {
      status: 422,
      json: {
        detail: [
          { field: "start", message: START_MESSAGE },
          { field: "end", message: END_MESSAGE },
        ],
      },
    },
    want: failed(
      "시작일은 끝날짜보다 앞이어야 합니다 · 끝날짜는 오늘(2026-12-08)보다 늦을 수 없습니다",
      false,
    ),
  },
  {
    id: "422인데 detail이 비면 '입력을 확인해 주세요', 다시 시도 없음",
    reply: { status: 422, json: { detail: [] } },
    want: failed("입력을 확인해 주세요", false),
  },
  {
    id: "422인데 본문이 JSON이 아니면(json null) '입력을 확인해 주세요', 다시 시도 없음",
    reply: { status: 422, json: null },
    want: failed("입력을 확인해 주세요", false),
  },
  {
    id: "200인데 results가 비고 errors가 ZZZZ 하나 → 'ZZZZ: 이유', 다시 시도 있음 (이슈 #94 완료 기준)",
    reply: ok200([], [{ symbol: "ZZZZ", message: "종목을 찾을 수 없습니다" }]),
    want: failed("ZZZZ: 종목을 찾을 수 없습니다", true),
  },
  {
    id: "200인데 results가 비고 errors가 둘 → 'SYM: 이유'를 한 칸 띄어 잇는다",
    reply: ok200(
      [],
      [
        { symbol: "ZZZZ", message: "종목을 찾을 수 없습니다" },
        { symbol: "YYYY", message: "기간 안에 매수일이 없습니다" },
      ],
    ),
    want: failed("ZZZZ: 종목을 찾을 수 없습니다 YYYY: 기간 안에 매수일이 없습니다", true),
  },
  {
    id: "200인데 results도 errors도 비면 '계산할 수 있는 종목이 없습니다.', 다시 시도 있음",
    reply: ok200([], []),
    want: failed("계산할 수 있는 종목이 없습니다.", true),
  },
];

for (const { id, reply, want } of FAILURE_CASES) {
  test(`columnState: ${id}`, () => {
    assert.deepEqual(columnState(reply), want);
  });
}

const OK_CASES = [
  {
    id: "results가 있고 errors가 하나(일부 종목 실패) → ok와 응답 그대로 (이슈 #94 완료 기준)",
    reply: ok200([{ symbol: "QLD" }], [{ symbol: "ZZZZ", message: "종목을 찾을 수 없습니다" }]),
  },
  {
    id: "results가 있고 errors가 없음 → ok와 응답 그대로",
    reply: ok200([{ symbol: "QLD" }], []),
  },
];

for (const { id, reply } of OK_CASES) {
  test(`columnState: ${id}`, () => {
    assert.deepEqual(columnState(reply), { ok: true, data: reply.json });
  });
}

// ---------- 상태 줄 ----------

const LOADING = { loading: true };
const DONE = { ok: true, data: ok200([{ symbol: "QLD" }], []).json };
const CONNECT_FAILED = failed(
  "서버에 연결하지 못했습니다. 서버가 켜져 있는지 확인하고 다시 시도해 주세요.",
  true,
);
const INPUT_FAILED = failed(END_MESSAGE, false);

const STATUS_CASES = [
  {
    id: "둘 다 계산 중",
    columns: [LOADING, LOADING],
    want: "두 조건을 계산하는 중입니다…",
  },
  {
    id: "왼쪽은 됐고 오른쪽은 계산 중",
    columns: [DONE, LOADING],
    want: "두 조건을 계산하는 중입니다…",
  },
  {
    id: "왼쪽은 실패, 오른쪽은 계산 중 (하나라도 계산 중이면 계산 중)",
    columns: [CONNECT_FAILED, LOADING],
    want: "두 조건을 계산하는 중입니다…",
  },
  { id: "둘 다 됨", columns: [DONE, DONE], want: "두 조건을 계산했습니다" },
  {
    id: "오른쪽만 실패 (422, 다시 시도 없음)",
    columns: [DONE, INPUT_FAILED],
    want: "두 조건 중 1개는 계산하지 못했습니다",
  },
  {
    id: "왼쪽만 실패 (연결 실패)",
    columns: [CONNECT_FAILED, DONE],
    want: "두 조건 중 1개는 계산하지 못했습니다",
  },
  {
    id: "둘 다 실패",
    columns: [CONNECT_FAILED, INPUT_FAILED],
    want: "두 조건 모두 계산하지 못했습니다",
  },
  {
    id: "그리다 던진 칸(DRAW_FAILED)도 실패로 센다",
    columns: [DONE, DRAW_FAILED],
    want: "두 조건 중 1개는 계산하지 못했습니다",
  },
  {
    id: "DRAW_FAILED와 연결 실패면 둘 다 실패",
    columns: [DRAW_FAILED, CONNECT_FAILED],
    want: "두 조건 모두 계산하지 못했습니다",
  },
];

for (const { id, columns, want } of STATUS_CASES) {
  test(`compareStatus: ${id}`, () => {
    assert.equal(compareStatus(columns), want);
  });
}

// ---------- 수익률 그래프: 준비 (F-21 3/4, 이슈 #96) ----------

const EXPECTED = JSON.parse(
  readFileSync(new URL("../fixtures/expected.json", import.meta.url), "utf8"),
);

/** expected.json 7절 사례의 종목별 값. */
function caseResults(name) {
  const found = EXPECTED.cases.find((c) => c.name === name);
  assert.ok(found, `expected.json에 ${name} 사례가 없다`);
  return found.results;
}

/** 왼쪽 A: QQQ·QLD 매월 1일 200만원 5년 (이슈 #96 브라우저 확인의 A 조건). */
const MONTHLY = caseResults("월1일_200만원_5년");
/** 오른쪽 B: QLD 매주 월요일 50만원 5년 (B 조건). */
const WEEKLY = caseResults("매주월요일_50만원_5년");
/** 그래프 마지막 날: 상세 설계 4절 응답 예의 eval_date (끝날짜 2026-11-24 직전 거래일). */
const EVAL_DATE = "2026-11-23";
/** 왼쪽 QLD 최고: 상세 설계 4절 응답 예의 summary.best. */
const QLD_BEST = { date: "2026-06-02", return_pct: 211.55 };
/** 왼쪽 QLD 최저: 값은 expected.json v2.strategies.none, 날짜는 4절 응답 예의 summary.worst. */
const QLD_WORST = { date: "2022-06-16", return_pct: EXPECTED.v2.strategies.none.worst_return_pct };
/** 서버가 줄이기 전 날짜 수: 상세 설계 4절 응답 예의 chart.total_days. */
const TOTAL_DAYS = 1250;

const DAY_MS = 86_400_000;

/** start부터 end까지 step일마다의 ISO 날짜 (달력 날, 끝날 포함). */
function everyDays(start, end, step = 1) {
  const dates = [];
  for (let t = Date.parse(start); t <= Date.parse(end); t += step * DAY_MS) {
    dates.push(new Date(t).toISOString().slice(0, 10));
  }
  return dates;
}

/** dates마다 marks[날짜], marks에 없는 날은 0. */
function spikes(dates, marks) {
  return dates.map((date) => marks[date] ?? 0);
}

/** compareAxis에 넘길 chart (상세 설계 4절 모양). 축은 dates만 본다. */
function chartOf(dates) {
  return { dates, series: {}, total_days: dates.length };
}

/**
 * results 한 줄과 그 종목의 chart.series[종목].return_pct(values). 그래프 모델은 summary에서
 * 최고·최저의 날짜만 읽는다 (축에 남길 날). summary를 주지 않으면 수익률·최고는 마지막 점, 최저는 첫 점.
 */
function held(symbol, dates, values, summary = {}) {
  return {
    symbol,
    values,
    summary: {
      return_pct: values.at(-1),
      best: { date: dates.at(-1), return_pct: values.at(-1) },
      worst: { date: dates[0], return_pct: values[0] },
      ...summary,
    },
  };
}

/**
 * /api/backtest 응답 (상세 설계 4절 모양). 그래프 모델이 읽는 필드만 채운다. chart.series는 종목
 * 이름이 키인 객체이고 계산된 종목만 있다. total은 chart.total_days이고, 주지 않으면 줄이지 않은 것.
 */
function backtest(dates, rows, total = dates.length) {
  return {
    params: { symbols: rows.map((row) => row.symbol) },
    errors: [],
    results: rows.map(({ symbol, summary }) => ({ symbol, summary })),
    chart: {
      dates,
      series: Object.fromEntries(
        rows.map(({ symbol, values }) => [symbol, { return_pct: values }]),
      ),
      total_days: total,
    },
  };
}

/** 서버가 점을 줄인 칸: chart.total_days(1,250)가 dates 수보다 많다. */
function sampled(side) {
  const chart = { ...side.data.chart, total_days: TOTAL_DAYS };
  return { ...side, data: { ...side.data, chart } };
}

/** label로 찾은 선. */
function lineOf(chart, label) {
  const line = chart.lines.find((l) => l.label === label);
  assert.ok(line, `${label} 선이 없다`);
  return line;
}

/** A·B의 그래프 날짜: 첫 매수일(expected.json first_buy, 그날 수익률 0)과 마지막 날 두 점. */
const A_DATES = [MONTHLY.QLD.first_buy, EVAL_DATE];
const B_DATES = [WEEKLY.QLD.first_buy, EVAL_DATE];
/** 마지막 return_pct와 summary.return_pct는 expected.json에서 옮긴다 (이슈 #96 완료 기준). */
const A = backtest(A_DATES, [
  held("QQQ", A_DATES, [0, MONTHLY.QQQ.return_pct]),
  held("QLD", A_DATES, [0, MONTHLY.QLD.return_pct]),
]);
const B = backtest(B_DATES, [held("QLD", B_DATES, [0, WEEKLY.QLD.return_pct])]);
/** 이슈 #96 완료 기준: 왼쪽 A(QQQ·QLD), 오른쪽 B(QLD). */
const SIDES = [
  { name: "A", data: A },
  { name: "B", data: B },
];
/** 색 자리: QQQ 0, QLD 1 (두 칸의 QLD는 같은 자리). */
const SLOT_OF = compareSlots(["QQQ", "QLD"], ["QLD"]);
const NO_A = { name: "A", data: null };
const NO_B = { name: "B", data: null };
/** 날짜가 A와 같은 오른쪽 칸 (B의 수익률). */
const B_SAME = {
  name: "B",
  data: backtest(A_DATES, [held("QLD", A_DATES, [0, WEEKLY.QLD.return_pct])]),
};

/**
 * 최고·최저 날 남기기 (이슈 #96 완료 기준, maxPoints 5). A는 첫 매수일부터 마지막 날까지 매일,
 * B는 2021-11-29부터 7일마다(매주 월요일 261번, expected.json buys). 서버는 줄이지 않았다(total_days =
 * dates 수). 값은 최저·최고·마지막 날만 기준값이고 나머지 날은 0이라, 자리를 잘못 맞추면 0이 나온다.
 */
const DENSE_A = everyDays(MONTHLY.QLD.first_buy, EVAL_DATE);
const DENSE_B = everyDays(WEEKLY.QLD.first_buy, EVAL_DATE, 7);
const DENSE_QLD = spikes(DENSE_A, {
  [QLD_WORST.date]: QLD_WORST.return_pct,
  [QLD_BEST.date]: QLD_BEST.return_pct,
  [EVAL_DATE]: MONTHLY.QLD.return_pct,
});
const DENSE_SIDES = [
  {
    name: "A",
    data: backtest(DENSE_A, [
      held("QQQ", DENSE_A, spikes(DENSE_A, { [EVAL_DATE]: MONTHLY.QQQ.return_pct })),
      held("QLD", DENSE_A, DENSE_QLD, { best: QLD_BEST, worst: QLD_WORST }),
    ]),
  },
  {
    name: "B",
    data: backtest(DENSE_B, [
      held("QLD", DENSE_B, spikes(DENSE_B, { [EVAL_DATE]: WEEKLY.QLD.return_pct })),
    ]),
  },
];

/** 짧은 날짜 묶음 (2024년 1월 매일). */
const DAYS_5 = everyDays("2024-01-01", "2024-01-05");
const DAYS_6 = everyDays("2024-01-01", "2024-01-06");
const DAYS_11 = everyDays("2024-01-01", "2024-01-11");
/** 1,001일 (2023-01-01 ~ 2025-09-27): COMPARE_MAX_POINTS보다 하나 많다. */
const DAYS_1001 = everyDays("2023-01-01", "2025-09-27");

// ---------- 수익률 그래프: 상수와 글 ----------

test("COMPARE_MAX_POINTS·SIDE_LABELS·SIDE_DASHES: 이슈 #96 상수 그대로", () => {
  assert.equal(COMPARE_MAX_POINTS, 1000); // engine.build_chart의 max_points와 같다 (상세 설계 3절)
  assert.deepEqual(SIDE_LABELS, ["왼쪽", "오른쪽"]);
  assert.deepEqual(SIDE_DASHES, [[], [7, 4]]); // 왼쪽 실선, 오른쪽 긴 점선 (Chart.js borderDash)
});

test("COMPARE_CHART_TITLE·COMPARE_SAMPLED_NOTE: 이슈 #96의 글 그대로", () => {
  assert.equal(COMPARE_CHART_TITLE, "수익률 그래프");
  assert.equal(
    COMPARE_SAMPLED_NOTE,
    "기간이 길어 그래프는 날짜를 골라 그렸습니다. 조건마다 첫날·마지막 날·최고·최저 수익률 날은 " +
      "빠지지 않았고, 한 조건에 없는 날은 그 조건의 바로 앞 값으로 이었습니다. " +
      "계산은 모든 날로 했습니다.",
  );
});

const SIDE_FAILED_CASES = [
  {
    id: "(1, 'B') → 오른쪽 (이슈 #96 완료 기준)",
    side: 1,
    name: "B",
    want: "계산하지 못한 오른쪽 조건(B)은 그래프에 없습니다.",
  },
  {
    id: "(0, 'A') → 왼쪽",
    side: 0,
    name: "A",
    want: "계산하지 못한 왼쪽 조건(A)은 그래프에 없습니다.",
  },
];

for (const { id, side, name, want } of SIDE_FAILED_CASES) {
  test(`sideFailedNote: ${id}`, () => {
    assert.equal(sideFailedNote(side, name), want);
  });
}

// ---------- 수익률 그래프: alignSeries ----------

/** 이슈 #96 완료 기준의 준비: 한 칸의 날짜 셋과 합친 축 일곱 날. */
const ALIGN_DATES = ["2024-01-02", "2024-01-04", "2024-01-08"];
const ALIGN_AXIS = [
  "2024-01-01",
  "2024-01-02",
  "2024-01-03",
  "2024-01-04",
  "2024-01-05",
  "2024-01-08",
  "2024-01-09",
];

const ALIGN_CASES = [
  {
    id: "값 [1, 2, 3] → 범위 밖은 null, 그날이 없으면 그 앞 마지막 날짜의 값 (이슈 #96 완료 기준)",
    values: [1, 2, 3],
    want: [null, 1, 1, 2, 2, 3, null],
  },
  {
    id: "값 [null, 2, 3] → 원래 값이 null이면 그 값을 이어 쓴 자리도 null (이슈 #96 완료 기준)",
    values: [null, 2, 3],
    want: [null, null, null, 2, 2, 3, null],
  },
];

for (const { id, values, want } of ALIGN_CASES) {
  test(`alignSeries: ${id}`, () => {
    assert.deepEqual(alignSeries(ALIGN_DATES, values, ALIGN_AXIS), want);
  });
}

test("alignSeries: 첫날·마지막 날과 같은 축 날짜는 그 값, 하루라도 앞이나 뒤면 null", () => {
  assert.deepEqual(alignSeries(ALIGN_DATES, [1, 2, 3], ["2024-01-01", "2024-01-02"]), [null, 1]);
  assert.deepEqual(alignSeries(ALIGN_DATES, [1, 2, 3], ["2024-01-08", "2024-01-09"]), [3, null]);
});

test("alignSeries: axis가 dates와 같아도 values와 다른 새 배열 (Chart.js가 data 배열을 고친다)", () => {
  const dates = Object.freeze([...ALIGN_DATES]);
  const values = Object.freeze([1, 2, 3]);
  const aligned = alignSeries(dates, values, dates);
  assert.deepEqual(aligned, [1, 2, 3]);
  assert.notStrictEqual(aligned, values);
});

test("alignSeries: axis가 비면 []", () => {
  assert.deepEqual(alignSeries(ALIGN_DATES, [1, 2, 3], []), []);
});

// ---------- 수익률 그래프: compareAxis ----------

test("compareAxis: 줄이지 않을 때 두 칸 날짜를 합쳐 중복 없이 오름차순 (이슈 #96 완료 기준)", () => {
  const left = chartOf(["2024-01-02", "2024-01-04"]);
  const right = chartOf(["2024-01-03", "2024-01-04", "2024-01-05"]);
  const want = ["2024-01-02", "2024-01-03", "2024-01-04", "2024-01-05"];
  assert.deepEqual(compareAxis([left, right], [], 10), want);
});

const ONE_SIDE = chartOf(["2024-01-02", "2024-01-04", "2024-01-05"]);
const ONE_SIDE_CASES = [
  { id: "[A, null] → A의 날짜 그대로 (이슈 #96 완료 기준)", charts: [ONE_SIDE, null] },
  { id: "[null, B] → B의 날짜 그대로", charts: [null, ONE_SIDE] },
];

for (const { id, charts } of ONE_SIDE_CASES) {
  test(`compareAxis: ${id}, 새 배열이다`, () => {
    const axis = compareAxis(charts, [], 10);
    assert.deepEqual(axis, ONE_SIDE.dates);
    assert.notStrictEqual(axis, ONE_SIDE.dates);
  });
}

/** 이슈 #96 완료 기준의 줄이는 경우: A는 10년 10일마다, B는 2025년 매일, maxPoints 100. */
const DECADE = chartOf(everyDays("2016-01-01", "2025-12-31", 10));
const YEAR_2025 = chartOf(everyDays("2025-01-01", "2025-12-31"));
/** must: B 첫날과 2025-06-15. */
const REDUCE_MUST = [YEAR_2025.dates[0], "2025-06-15"];

test("compareAxis: 줄일 때 길이는 102(maxPoints 100 + must 2) 이하 (이슈 #96 완료 기준)", () => {
  const axis = compareAxis([DECADE, YEAR_2025], REDUCE_MUST, 100);
  assert.ok(axis.length <= 102, `길이 ${axis.length}`);
});

test("compareAxis: 줄여도 합친 날짜의 첫날 2016-01-01·끝날 2025-12-31과 must가 들어 있다", () => {
  const axis = compareAxis([DECADE, YEAR_2025], REDUCE_MUST, 100);
  for (const date of ["2016-01-01", "2025-12-31", ...REDUCE_MUST]) {
    assert.ok(axis.includes(date), date);
  }
});

test("compareAxis: 줄여도 오름차순이고 중복이 없다 (이슈 #96 완료 기준)", () => {
  const axis = compareAxis([DECADE, YEAR_2025], REDUCE_MUST, 100);
  for (let i = 1; i < axis.length; i += 1) {
    assert.ok(axis[i - 1] < axis[i], `${axis[i - 1]} → ${axis[i]}`);
  }
});

test("compareAxis: 2025년 날짜는 must를 빼고 14개 이하 (합치기만 하면 365개, 이슈 #96 완료 기준)", () => {
  assert.equal(YEAR_2025.dates.length, 365);
  const axis = compareAxis([DECADE, YEAR_2025], REDUCE_MUST, 100);
  const rest = axis.filter((d) => d.startsWith("2025-") && !REDUCE_MUST.includes(d));
  assert.ok(rest.length <= 14, `2025년 ${rest.length}개`);
});

test("compareAxis: 폭 10일을 3등분(maxPoints 4) → 등분 자리와 같거나 늦은 첫 날짜, must 없이도 끝날", () => {
  // 등분 자리는 첫날부터 0, 3.3, 6.7, 10일째 (10은 3으로 나눠떨어지지 않는다)
  const want = ["2024-01-01", "2024-01-05", "2024-01-08", "2024-01-11"];
  assert.deepEqual(compareAxis([chartOf(DAYS_11), null], [], 4), want);
});

test("compareAxis: 12일을 maxPoints 8로 줄여도 첫날·끝날이 들어간다 (등분 자리의 부동소수)", () => {
  // 11일 폭을 7등분한 간격(밀리초)을 일곱 번 더하면 끝날보다 아주 조금 커진다
  const dates = everyDays("2024-01-01", "2024-01-12");
  const axis = compareAxis([chartOf(dates), null], [], 8);
  assert.equal(axis[0], "2024-01-01");
  assert.equal(axis.at(-1), "2024-01-12");
  assert.ok(axis.length <= 8, `길이 ${axis.length}`);
});

test("compareAxis: 합친 날짜 수가 maxPoints와 같으면 그대로", () => {
  assert.deepEqual(compareAxis([chartOf(DAYS_5), null], [], 5), DAYS_5);
});

test("compareAxis: 합친 날짜가 maxPoints보다 하나 많으면 줄인다 (폭 5일을 4등분)", () => {
  // 등분 자리는 0, 1.25, 2.5, 3.75, 5일째라 2024-01-02가 빠진다
  const want = ["2024-01-01", "2024-01-03", "2024-01-04", "2024-01-05", "2024-01-06"];
  assert.deepEqual(compareAxis([chartOf(DAYS_6), null], [], 5), want);
});

test("compareAxis: 줄일 때 합친 날짜에 있는 must는 더하고, 없는 must는 버린다", () => {
  const must = ["2024-01-03", "2023-12-31", "2024-01-12"];
  const want = ["2024-01-01", "2024-01-03", "2024-01-05", "2024-01-08", "2024-01-11"];
  assert.deepEqual(compareAxis([chartOf(DAYS_11), null], must, 4), want);
});

test("compareAxis: 줄이지 않을 때도 합친 날짜에 없는 must는 더하지 않는다", () => {
  assert.deepEqual(compareAxis([chartOf(DAYS_5), null], ["2023-12-31"], 10), DAYS_5);
});

test("compareAxis: must는 Set이어도 된다 (Iterable)", () => {
  const want = ["2024-01-01", "2024-01-03", "2024-01-05", "2024-01-08", "2024-01-11"];
  assert.deepEqual(compareAxis([chartOf(DAYS_11), null], new Set(["2024-01-03"]), 4), want);
});

test("compareAxis: 넘긴 chart.dates와 must를 바꾸지 않는다 (얼려 넘겨도 된다)", () => {
  const charts = [chartOf(Object.freeze([...DAYS_11])), chartOf(Object.freeze([...DAYS_5]))];
  const must = Object.freeze(["2024-01-03"]);
  assert.doesNotThrow(() => compareAxis(charts, must, 4));
  assert.doesNotThrow(() => compareAxis(charts, must, 100));
});

test("compareAxis: maxPoints를 주지 않으면 COMPARE_MAX_POINTS (1,000일은 그대로, 1,001일은 줄인다)", () => {
  assert.equal(DAYS_1001.length, 1001);
  const days1000 = DAYS_1001.slice(0, 1000);
  assert.deepEqual(compareAxis([chartOf(days1000), null], []), days1000);
  const axis = compareAxis([chartOf(DAYS_1001), null], []);
  assert.ok(axis.length <= COMPARE_MAX_POINTS, `길이 ${axis.length}`);
  assert.equal(axis[0], DAYS_1001[0]);
  assert.equal(axis.at(-1), DAYS_1001.at(-1));
});

// ---------- 수익률 그래프: compareChart 선 ----------

test("compareChart: 선 이름·색 자리·선 모양·key (왼쪽 results 순서 뒤에 오른쪽, 이슈 #96 완료 기준)", () => {
  const { lines } = compareChart(SIDES, SLOT_OF);
  assert.deepEqual(
    lines.map((line) => line.label),
    ["QQQ · 왼쪽", "QLD · 왼쪽", "QLD · 오른쪽"],
  );
  assert.deepEqual(
    lines.map((line) => line.slot),
    [0, 1, 1],
  );
  assert.deepEqual(
    lines.map((line) => line.dash),
    [[], [], [7, 4]],
  );
  assert.deepEqual(
    lines.map((line) => line.key),
    ["0:QQQ", "0:QLD", "1:QLD"],
  );
});

test("compareChart: 선의 side와 symbol", () => {
  assert.deepEqual(
    compareChart(SIDES, SLOT_OF).lines.map((line) => [line.side, line.symbol]),
    [
      [0, "QQQ"],
      [0, "QLD"],
      [1, "QLD"],
    ],
  );
});

test("compareChart: 축은 두 칸 날짜를 합친 것이고 선 값은 응답 return_pct를 그 축에 맞춘 것", () => {
  const chart = compareChart(SIDES, SLOT_OF);
  // 오른쪽 첫 매수(2021-11-29)는 왼쪽 첫 매수(2021-12-01)보다 앞이라 그날 왼쪽 선은 비고,
  // 2021-12-01의 오른쪽 선은 바로 앞 값(첫 매수일 0)을 잇는다 (expected.json first_buy)
  assert.deepEqual(chart.labels, ["2021-11-29", "2021-12-01", "2026-11-23"]);
  assert.deepEqual(lineOf(chart, "QQQ · 왼쪽").values, [null, 0, MONTHLY.QQQ.return_pct]);
  assert.deepEqual(lineOf(chart, "QLD · 왼쪽").values, [null, 0, MONTHLY.QLD.return_pct]);
  assert.deepEqual(lineOf(chart, "QLD · 오른쪽").values, [0, 0, WEEKLY.QLD.return_pct]);
});

test("compareChart: 날짜가 다른 두 칸 (A d2~d4, B d1~d3) → 축 d1~d4, A 선 앞과 B 선 끝이 null", () => {
  const days = ["2024-01-01", "2024-01-02", "2024-01-03", "2024-01-04"];
  const left = days.slice(1);
  const right = days.slice(0, 3);
  const sides = [
    { name: "A", data: backtest(left, [held("QLD", left, [1, 2, 3])]) },
    { name: "B", data: backtest(right, [held("QLD", right, [1, 2, 3])]) },
  ];
  const chart = compareChart(sides, compareSlots(["QLD"], ["QLD"]));
  assert.deepEqual(chart.labels, days);
  assert.deepEqual(lineOf(chart, "QLD · 왼쪽").values, [null, 1, 2, 3]);
  assert.deepEqual(lineOf(chart, "QLD · 오른쪽").values, [1, 2, 3, null]);
});

test("compareChart: 축이 응답 dates와 같아도 선 values는 응답 배열이 아니다 (Chart.js가 고친다)", () => {
  const chart = compareChart([SIDES[0], NO_B], SLOT_OF);
  const response = A.chart.series.QLD.return_pct;
  const { values } = lineOf(chart, "QLD · 왼쪽");
  assert.deepEqual(values, response);
  assert.notStrictEqual(values, response);
});

test("compareChart: 모든 선의 values 길이는 labels 길이와 같다", () => {
  const charts = [
    compareChart(SIDES, SLOT_OF),
    compareChart(SIDES, SLOT_OF, new Set(["0:QQQ"])),
    compareChart([SIDES[0], NO_B], SLOT_OF),
    compareChart([NO_A, SIDES[1]], SLOT_OF),
    compareChart(DENSE_SIDES, SLOT_OF, new Set(), 5),
  ];
  for (const chart of charts) {
    for (const line of chart.lines) {
      assert.equal(line.values.length, chart.labels.length, line.label);
    }
  }
});

// ---------- 수익률 그래프: compareChart 범례·aria·숨김 ----------

test("compareChart: 범례는 계산된 칸마다 한 줄, 제목은 '왼쪽 · A'·'오른쪽 · B' (이슈 #96 완료 기준)", () => {
  const { legend } = compareChart(SIDES, SLOT_OF);
  assert.deepEqual(
    legend.map((row) => [row.side, row.title]),
    [
      [0, "왼쪽 · A"],
      [1, "오른쪽 · B"],
    ],
  );
});

test("compareChart: 범례 항목은 칸 안 results 순서, 값은 +54.22%·+88.19%·+88.47% (이슈 #96)", () => {
  const { legend } = compareChart(SIDES, SLOT_OF);
  assert.deepEqual(
    legend.map((row) => row.items),
    [
      [
        { key: "0:QQQ", symbol: "QQQ", slot: 0, dash: [], value: "+54.22%", hidden: false },
        { key: "0:QLD", symbol: "QLD", slot: 1, dash: [], value: "+88.19%", hidden: false },
      ],
      [{ key: "1:QLD", symbol: "QLD", slot: 1, dash: [7, 4], value: "+88.47%", hidden: false }],
    ],
  );
});

test("compareChart: 범례 값은 그 칸 카드의 수익률 글 pct(summary.return_pct)와 같다", () => {
  const { legend } = compareChart(SIDES, SLOT_OF);
  for (const row of legend) {
    for (const item of row.items) {
      const result = SIDES[row.side].data.results.find((r) => r.symbol === item.symbol);
      assert.equal(item.value, pct(result.summary.return_pct), item.key);
    }
  }
});

test("compareChart: hidden {'1:QLD'}이면 선은 2개이고 오른쪽 QLD가 빠진다 (이슈 #96 완료 기준)", () => {
  const { lines } = compareChart(SIDES, SLOT_OF, new Set(["1:QLD"]));
  assert.deepEqual(
    lines.map((line) => line.key),
    ["0:QQQ", "0:QLD"],
  );
});

test("compareChart: hidden {'1:QLD'}이어도 범례 항목은 3개이고 오른쪽 QLD만 hidden: true", () => {
  const { legend } = compareChart(SIDES, SLOT_OF, new Set(["1:QLD"]));
  const items = legend.flatMap((row) => row.items);
  assert.deepEqual(
    items.map((item) => [item.key, item.hidden]),
    [
      ["0:QQQ", false],
      ["0:QLD", false],
      ["1:QLD", true],
    ],
  );
  assert.equal(items[2].value, "+88.47%"); // 숨겨도 마지막 값은 적는다
});

test("compareChart: hidden {'1:QLD'}의 aria는 칸마다 이름과 마지막 값, 숨긴 항목 뒤에 '(숨김)'", () => {
  const { aria } = compareChart(SIDES, SLOT_OF, new Set(["1:QLD"]));
  assert.equal(
    aria,
    "수익률 그래프. 왼쪽 A: QQQ 마지막 +54.22%, QLD 마지막 +88.19%. 오른쪽 B: QLD 마지막 +88.47% (숨김).",
  );
});

test("compareChart: 숨김이 없으면 aria에 '(숨김)'이 없다", () => {
  assert.equal(
    compareChart(SIDES, SLOT_OF).aria,
    "수익률 그래프. 왼쪽 A: QQQ 마지막 +54.22%, QLD 마지막 +88.19%. 오른쪽 B: QLD 마지막 +88.47%.",
  );
});

test("compareChart: 받은 hidden Set을 바꾸지 않는다 (이슈 #96 완료 기준)", () => {
  const hidden = new Set(["1:QLD"]);
  compareChart(SIDES, SLOT_OF, hidden);
  assert.deepEqual([...hidden], ["1:QLD"]);
});

test("compareChart: 선을 모두 숨기면 선 0개, 범례 항목은 모두 hidden, labels는 그대로", () => {
  const chart = compareChart(SIDES, SLOT_OF, new Set(["0:QQQ", "0:QLD", "1:QLD"]));
  assert.deepEqual(chart.lines, []);
  assert.deepEqual(
    chart.legend.map((row) => row.items.map((item) => item.hidden)),
    [[true, true], [true]],
  );
  assert.deepEqual(chart.labels, compareChart(SIDES, SLOT_OF).labels);
});

// ---------- 수익률 그래프: compareChart 한 칸 실패 ----------

test("compareChart: 오른쪽 칸만 null이면 범례는 왼쪽 한 줄, 선은 왼쪽 둘, 축은 왼쪽 날짜", () => {
  const chart = compareChart([SIDES[0], NO_B], SLOT_OF);
  assert.deepEqual(
    chart.legend.map((row) => [row.side, row.title]),
    [[0, "왼쪽 · A"]],
  );
  assert.deepEqual(
    chart.lines.map((line) => line.key),
    ["0:QQQ", "0:QLD"],
  );
  assert.deepEqual(chart.labels, A_DATES);
});

test("compareChart: 왼쪽 칸만 null이면 범례 한 줄의 side는 1이고 key는 '1:QLD'", () => {
  const chart = compareChart([NO_A, SIDES[1]], SLOT_OF);
  assert.equal(chart.legend.length, 1);
  assert.equal(chart.legend[0].side, 1);
  assert.equal(chart.legend[0].title, "오른쪽 · B");
  assert.deepEqual(
    chart.legend[0].items.map((item) => item.key),
    ["1:QLD"],
  );
  assert.deepEqual(
    chart.lines.map((line) => [line.key, line.label, line.dash]),
    [["1:QLD", "QLD · 오른쪽", [7, 4]]],
  );
});

test("compareChart: 두 칸 모두 null이면 null (이슈 #96 완료 기준)", () => {
  assert.equal(compareChart([NO_A, NO_B], SLOT_OF), null);
});

test("compareChart: results에 있고 chart.series에 없는 종목은 선·범례에서 빠지고 던지지 않는다", () => {
  const series = { QLD: A.chart.series.QLD };
  const left = { name: "A", data: { ...A, chart: { ...A.chart, series } } };
  const chart = compareChart([left, SIDES[1]], SLOT_OF);
  assert.deepEqual(
    chart.lines.map((line) => line.key),
    ["0:QLD", "1:QLD"],
  );
  assert.deepEqual(
    chart.legend.map((row) => row.items.map((item) => item.key)),
    [["0:QLD"], ["1:QLD"]],
  );
});

// ---------- 수익률 그래프: compareChart notes ----------

const RIGHT_FAILED = "계산하지 못한 오른쪽 조건(B)은 그래프에 없습니다.";
const LEFT_FAILED = "계산하지 못한 왼쪽 조건(A)은 그래프에 없습니다.";

const NOTES_CASES = [
  {
    id: "날짜가 같고 줄이지 않았으면 [] (이슈 #96 완료 기준)",
    sides: [SIDES[0], B_SAME],
    want: [],
  },
  {
    id: "날짜가 달라도 줄이지 않았으면 []",
    sides: SIDES,
    want: [],
  },
  {
    id: "오른쪽 칸만 서버가 점을 줄였어도(total_days > dates.length) 붙는다 (이슈 #96 완료 기준)",
    sides: [SIDES[0], sampled(SIDES[1])],
    want: [COMPARE_SAMPLED_NOTE],
  },
  {
    id: "왼쪽 칸만 서버가 점을 줄였어도 붙는다",
    sides: [sampled(SIDES[0]), SIDES[1]],
    want: [COMPARE_SAMPLED_NOTE],
  },
  {
    id: "서버는 줄이지 않았고 합친 축을 줄였으면(maxPoints 5) 붙는다 (이슈 #96 완료 기준)",
    sides: DENSE_SIDES,
    maxPoints: 5,
    want: [COMPARE_SAMPLED_NOTE],
  },
  {
    id: "오른쪽 칸만 계산하지 못했으면 [sideFailedNote(1, 'B')] (이슈 #96 완료 기준)",
    sides: [SIDES[0], NO_B],
    want: [RIGHT_FAILED],
  },
  {
    id: "왼쪽 칸만 계산하지 못했으면 [sideFailedNote(0, 'A')]",
    sides: [NO_A, SIDES[1]],
    want: [LEFT_FAILED],
  },
  {
    id: "서버가 줄였고 오른쪽 칸 실패 → [COMPARE_SAMPLED_NOTE, sideFailedNote(1, 'B')] 순서",
    sides: [sampled(SIDES[0]), NO_B],
    want: [COMPARE_SAMPLED_NOTE, RIGHT_FAILED],
  },
  {
    id: "합친 축을 줄였고 왼쪽 칸 실패 → [COMPARE_SAMPLED_NOTE, sideFailedNote(0, 'A')] 순서",
    sides: [NO_A, DENSE_SIDES[1]],
    maxPoints: 5,
    want: [COMPARE_SAMPLED_NOTE, LEFT_FAILED],
  },
];

for (const { id, sides, maxPoints, want } of NOTES_CASES) {
  test(`compareChart: notes - ${id}`, () => {
    assert.deepEqual(compareChart(sides, SLOT_OF, new Set(), maxPoints).notes, want);
  });
}

// ---------- 수익률 그래프: compareChart 축 줄이기 ----------

test("compareChart: maxPoints 5로 줄여도 왼쪽 QLD 최저(2022-06-16)·최고(2026-06-02) 날이 축에 남는다", () => {
  assert.equal(DENSE_B.length, WEEKLY.QLD.buys); // 테스트 데이터: 매주 월요일 261번
  const { labels } = compareChart(DENSE_SIDES, SLOT_OF, new Set(), 5);
  assert.ok(labels.length < DENSE_A.length, `길이 ${labels.length}`);
  assert.ok(labels.includes(QLD_WORST.date), QLD_WORST.date);
  assert.ok(labels.includes(QLD_BEST.date), QLD_BEST.date);
});

test("compareChart: maxPoints 5로 줄인 축에서 그 자리의 'QLD · 왼쪽' 값은 −39.39와 211.55", () => {
  const chart = compareChart(DENSE_SIDES, SLOT_OF, new Set(), 5);
  const { values } = lineOf(chart, "QLD · 왼쪽");
  assert.equal(values[chart.labels.indexOf(QLD_WORST.date)], QLD_WORST.return_pct);
  assert.equal(values[chart.labels.indexOf(QLD_BEST.date)], QLD_BEST.return_pct);
});

test("compareChart: 선을 숨겨도 labels는 같다 (숨긴 왼쪽 QLD의 최저·최고 날도 축에 남는다)", () => {
  const shown = compareChart(DENSE_SIDES, SLOT_OF, new Set(), 5);
  const hidden = compareChart(DENSE_SIDES, SLOT_OF, new Set(["0:QLD"]), 5);
  assert.deepEqual(hidden.labels, shown.labels);
  assert.ok(hidden.labels.includes(QLD_WORST.date), QLD_WORST.date);
  assert.ok(hidden.labels.includes(QLD_BEST.date), QLD_BEST.date);
});

test("compareChart: maxPoints를 주지 않으면 COMPARE_MAX_POINTS로 줄인다 (1,001일 → 1,000점 이하)", () => {
  const data = backtest(DAYS_1001, [held("QLD", DAYS_1001, spikes(DAYS_1001, {}))]);
  const sides = [
    { name: "A", data },
    { name: "B", data },
  ];
  const chart = compareChart(sides, compareSlots(["QLD"], ["QLD"]));
  assert.ok(chart.labels.length <= COMPARE_MAX_POINTS, `길이 ${chart.labels.length}`);
  assert.deepEqual(chart.notes, [COMPARE_SAMPLED_NOTE]);
});
