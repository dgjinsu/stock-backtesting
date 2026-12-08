// web/comparedata.js 나란히 비교(F-21 2/4, 이슈 #94)의 DOM 없는 부분: 글, 요청 본문, 색 자리, 칸 상태,
// 상태 줄 글. node --test로 돈다. 함수 이름·인자·반환 모양·글은 이슈 #94의 설계 메모(architect)를 따른다.
// 칸 상태(ColumnState) 모양:
//   { loading: true }                                          계산 중 (compare.js가 만든다)
//   { ok: true, data }                                         data는 /api/backtest 응답 그대로
//   { ok: false, title: "계산하지 못했습니다", detail, retry }    실패
// columnState의 reply 모양: 연결 실패면 null, 아니면 { status, json } (본문이 JSON이 아니면 json null).
// 숫자 기준값은 쓰지 않는다 (이슈 #94 테스트 계획).
import assert from "node:assert/strict";
import { test } from "node:test";

import { backtestBody } from "../../web/conditions.js";
import { savedQuery } from "../../web/saveddata.js";
import {
  COLUMN_LOADING,
  COMPARE_ALL_FAILED,
  COMPARE_BUTTON,
  COMPARE_CLOSE,
  COMPARE_DONE,
  COMPARE_LOADING,
  COMPARE_ONE_FAILED,
  COMPARE_TITLE,
  DRAW_FAILED,
  columnState,
  compareBody,
  compareSlots,
  compareStatus,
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
