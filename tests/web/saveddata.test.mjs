// web/saveddata.js 저장한 조건의 DOM 없는 부분 (F-21 1/4, 이슈 #92): 저장 형식, 읽기 검사, 목록 연산,
// 표시 글(조건 한 줄·대표 결과·저장 날짜·기본 이름), 불러올 조건, 저장소 감싸기. node --test로 돈다.
// 함수 이름·반환 모양·규칙은 이슈 #92의 설계 메모(architect)를 따른다. 이름 최대 길이는 메모대로 MAX_NAME
// 상수로 쓰고, 그 값(80)은 한 테스트에서만 본다.
// 비교에 고르기(F-21 2/4, 이슈 #94: MAX_PICK·PICK_LIMIT·togglePick·prunePicks·pickedItems)는 이슈 #94의
// 설계 메모를 따른다. 고른 것은 query 배열이다.
// 서랍 알림 두 칸(F-21 4/4, 이슈 #98: NO_NOTICE·noticeAfterRead·noticeAfterWrite)과 [고른 2개 비교]
// 판정(PICK_GONE·picksForCompare)은 이슈 #98의 할 일과 완료 기준을 따른다.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { RESULT_TABS, backtestBody } from "../../web/conditions.js";
import {
  DRAWER_NOTE,
  EMPTY_SAVED,
  LOAD_BUSY,
  MAX_NAME,
  MAX_PICK,
  MAX_SAVED,
  NO_NOTICE,
  PICK_GONE,
  PICK_LIMIT,
  SAVED_DONE,
  SAVED_KEY,
  SAVED_VERSION,
  SAVE_NOTE,
  STORAGE_FULL,
  STORAGE_OFF,
  addSaved,
  bestOf,
  bestText,
  cleanName,
  defaultName,
  noticeAfterRead,
  noticeAfterWrite,
  parseSaved,
  pickedItems,
  picksForCompare,
  prunePicks,
  readSaved,
  removeSaved,
  renameSaved,
  savedCond,
  savedDateText,
  savedItem,
  savedLine,
  savedQuery,
  savedRow,
  serializeSaved,
  togglePick,
  updateSaved,
  writeSaved,
} from "../../web/saveddata.js";

const MINUS = "−"; // U+2212 (format.js MINUS)

const EXPECTED = JSON.parse(
  readFileSync(new URL("../fixtures/expected.json", import.meta.url), "utf8"),
);
const caseOf = (name) => EXPECTED.cases.find((c) => c.name === name).results;
/** 9-8 조건(매월 1일 200만원, 5년, 원화)의 종목별 기준값. */
const CASE = caseOf("월1일_200만원_5년");

/** 지금 시각: 한국 2026-12-08 12:00 (설계 메모). */
const NOW = Date.UTC(2026, 11, 8, 3);
const TODAY = "2026-12-08";
/** 해가 바뀐 날: 한국 2027-01-01 12:00. */
const NEW_YEAR = Date.UTC(2027, 0, 1, 3);

// ---------- 조건과 응답 ----------

/** 이슈 #92 완료 기준의 조건 (화면 cond 모양). 보던 탭은 요약이다. */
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
  tab: "summary",
};
/** COND의 저장 query (이슈 #92 완료 기준의 주소에서 앞 ?를 뺀 글). */
const QUERY = "s=QQQ,QLD&from=2021-11-25&to=2026-11-24&freq=monthly&day=1&amt=2000000&cur=KRW";

/** 고급 조건을 모두 바꾼 조건: QLD 매주 수요일 50만원, 레버리지 전환, 정수 주만, 수수료 0.25%,
 * 양도세, 환율 제외. 분석 탭을 보던 중이다. */
const ADV_COND = {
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
  tab: "analysis",
};
const ADV_QUERY =
  "s=QLD&from=2021-11-25&to=2026-11-24&freq=weekly&day=2&amt=500000&cur=KRW" +
  "&rule=switch&frac=0&fee=0.25&tax=1&fx=0";

/** 설계 메모가 조건 한 줄을 미리 돌려 본 query (from이 2021-11-24). */
const LINE_QUERY = "s=QQQ,QLD&from=2021-11-24&to=2026-11-24&freq=monthly&day=1&amt=2000000&cur=KRW";
const QLD_QUERY = "s=QLD&from=2021-11-25&to=2026-11-24&freq=monthly&day=1&amt=2000000&cur=KRW";
const FOUR_QUERY =
  "s=QQQ,QLD,TQQQ,SOXL&from=2021-11-25&to=2026-11-24&freq=monthly&day=1&amt=2000000&cur=KRW";

/** /api/backtest results 한 줄에서 대표 결과가 읽는 부분 (상세 설계 4절 모양, 숫자는 expected.json). */
const resultOf = (symbol) => ({
  symbol,
  summary: { return_pct: CASE[symbol].return_pct, xirr_pct: CASE[symbol].xirr_pct },
});
const RESULTS = [resultOf("QQQ"), resultOf("QLD")];
/** COND로 계산한 응답의 저장에 쓰는 부분: params(요청 그대로)와 results. */
const DATA = { params: backtestBody(COND), results: RESULTS };

const bestOfCase = (symbol) => ({
  symbol,
  return_pct: CASE[symbol].return_pct,
  xirr_pct: CASE[symbol].xirr_pct,
});
const BEST_QLD = bestOfCase("QLD");

/** 저장한 조건 한 항목 (저장 형식 그대로). */
const SAVED_ITEM = { name: "QQQ·QLD 5년", query: QUERY, saved_at: "2026-12-07", best: BEST_QLD };

/** 목록 연산용 항목. n마다 금액이 달라 query가 다르다. */
function itemOf(n, extra = {}) {
  return {
    name: `조건 ${n}`,
    query: `s=QLD&from=2021-11-25&to=2026-11-24&freq=monthly&day=1&amt=${n * 10_000}&cur=KRW`,
    saved_at: TODAY,
    best: null,
    ...extra,
  };
}
const A = itemOf(1);
const B = itemOf(2);
const C = itemOf(3);

/** localStorage에 들어 있는 글 모양: {"version": …, "items": […]}. */
const stored = (items, version = SAVED_VERSION) => JSON.stringify({ version, items });

/** QUERY에서 key= 조각 하나를 뺀 글. */
const without = (key) =>
  QUERY.split("&")
    .filter((part) => !part.startsWith(`${key}=`))
    .join("&");

// ---------- 가짜 저장소 ----------

const securityError = () => new DOMException("저장소를 쓸 수 없음", "SecurityError");
const quotaError = () => new DOMException("저장 공간 참", "QuotaExceededError");

/**
 * Map으로 만든 가짜 localStorage (getItem·setItem). initial은 키 → 글.
 * getError·setError를 주면 그 메서드가 그 예외를 던진다. calls에 부른 순서대로 [메서드, 키]를 남긴다.
 */
function fakeStorage(initial = {}, { getError = null, setError = null } = {}) {
  const map = new Map(Object.entries(initial));
  const calls = [];
  return {
    map,
    calls,
    getItem(key) {
      calls.push(["getItem", key]);
      if (getError) throw getError;
      return map.has(key) ? map.get(key) : null;
    },
    setItem(key, value) {
      calls.push(["setItem", key]);
      if (setError) throw setError;
      map.set(key, String(value));
    },
  };
}

// ---------- 상수 ----------

test("SAVED_KEY·SAVED_VERSION·MAX_SAVED: 저장 키 saved-conditions, 형식 버전 1, 50개까지", () => {
  assert.equal(SAVED_KEY, "saved-conditions");
  assert.equal(SAVED_VERSION, 1);
  assert.equal(MAX_SAVED, 50);
});

test("MAX_NAME: 이름은 80자까지 (설계 메모 '정한 것' 1, 기본 이름이 잘리지 않게)", () => {
  assert.equal(MAX_NAME, 80);
});

test("SAVE_NOTE·EMPTY_SAVED·SAVED_DONE: 이슈 #92의 글 그대로", () => {
  assert.equal(
    SAVE_NOTE,
    "이 브라우저(localStorage)에만 저장됩니다. 브라우저 기록을 지우면 함께 사라집니다.",
  );
  assert.equal(
    EMPTY_SAVED,
    "저장한 조건이 없습니다. 결과 위 [조건 저장]으로 지금 조건을 남길 수 있습니다.",
  );
  assert.equal(SAVED_DONE, "저장했습니다");
});

test("DRAWER_NOTE: 이슈 #98의 글 그대로 (첫 문장 뒤에 줄 앞 체크로 고르기 안내)", () => {
  assert.equal(
    DRAWER_NOTE,
    "줄을 누르면 그 조건으로 바로 계산합니다. " +
      "줄 앞 체크로 2개를 고르면 [고른 2개 비교]로 나란히 볼 수 있습니다. " +
      "이름 바꾸기·지우기는 줄 오른쪽 메뉴에서. 브라우저 기록을 지우면 함께 사라집니다.",
  );
});

test("STORAGE_OFF·STORAGE_FULL·LOAD_BUSY·PICK_LIMIT·PICK_GONE: 비지 않은 서로 다른 안내 글", () => {
  const texts = [STORAGE_OFF, STORAGE_FULL, LOAD_BUSY, PICK_LIMIT, PICK_GONE];
  for (const text of texts) {
    assert.equal(typeof text, "string");
    assert.ok(text.trim().length > 0);
  }
  assert.equal(new Set(texts).size, texts.length);
});

// ---------- 저장 query: toQuery에서 tab만 뺀 글 ----------

test("savedQuery: 요약 탭 조건은 이슈 #92 완료 기준 주소의 query", () => {
  assert.equal(savedQuery(COND), QUERY);
});

for (const tab of RESULT_TABS) {
  test(`savedQuery: 보던 탭(${tab})은 넣지 않는다`, () => {
    const query = savedQuery({ ...COND, tab });
    assert.equal(query, QUERY);
    assert.equal(query.includes("tab="), false);
  });
}

test("savedQuery: 기본이 아닌 규칙·정수 주·수수료·양도세·환율 제외는 주소 순서대로 남고 tab만 빠진다", () => {
  assert.equal(savedQuery(ADV_COND), ADV_QUERY);
  assert.equal(savedQuery(ADV_COND).includes("tab="), false);
});

test("savedQuery: 받은 조건을 바꾸지 않는다", () => {
  const cond = { ...COND, codes: [...COND.codes], tab: "buys" };
  savedQuery(cond);
  assert.deepEqual(cond, { ...COND, tab: "buys" });
});

// ---------- 불러올 조건: readQuery에 조건 패널 기본값을 채운 것 ----------

test("savedCond: 기본 조건 query는 조건 패널 기본값이 채워진 조건", () => {
  assert.deepEqual(savedCond(QUERY), {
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
  });
});

test("savedCond: query에 tab이 섞여 있어도 tab은 돌려주지 않는다 (불러온 뒤 탭은 보던 탭)", () => {
  const cond = savedCond(`${QUERY}&tab=buys`);
  assert.equal("tab" in cond, false);
  assert.deepEqual(cond, savedCond(QUERY));
});

const ROUND_TRIPS = [
  { id: "기본 조건 (이슈 #92 완료 기준)", cond: COND },
  { id: "매주·레버리지 전환·정수 주·수수료·양도세·환율 제외", cond: ADV_COND },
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
  { id: "매월 말일, 상장 이후 전체", cond: { ...COND, start: "1970-01-02", monthDay: 31 } },
];

for (const { id, cond } of ROUND_TRIPS) {
  test(`savedCond: 저장했다 불러온 조건의 backtestBody가 저장할 때와 같다 - ${id}`, () => {
    assert.deepEqual(backtestBody(savedCond(savedQuery(cond))), backtestBody(cond));
  });
}

// ---------- 이름 다듬기 ----------

const CLEAN_CASES = [
  { id: "앞뒤 공백을 자른다", text: "  QLD 5년  ", want: "QLD 5년" },
  { id: "다듬을 것이 없으면 그대로", text: "QLD 5년", want: "QLD 5년" },
  { id: "가운데 공백은 둔다", text: "QQQ  QLD", want: "QQQ  QLD" },
  { id: "빈 글은 null", text: "", want: null },
  { id: "공백뿐이면 null", text: "   ", want: null },
  { id: "탭·줄바꿈뿐이면 null", text: "\t\n", want: null },
  { id: "null은 null", text: null, want: null },
  { id: "undefined는 null", text: undefined, want: null },
  { id: "글이 아니면(숫자) null", text: 42, want: null },
];

for (const { id, text, want } of CLEAN_CASES) {
  test(`cleanName: ${id}`, () => {
    assert.equal(cleanName(text), want);
  });
}

test("cleanName: MAX_NAME + 1자는 MAX_NAME자까지 남긴다", () => {
  assert.equal(cleanName("가".repeat(MAX_NAME + 1)), "가".repeat(MAX_NAME));
  assert.equal(cleanName("가".repeat(MAX_NAME)), "가".repeat(MAX_NAME));
});

test("cleanName: 길이는 코드 포인트로 센다 (이모지 하나가 한 자)", () => {
  const cut = cleanName("📈".repeat(MAX_NAME + 1));
  assert.equal(cut, "📈".repeat(MAX_NAME));
  assert.equal(Array.from(cut).length, MAX_NAME);
});

test("cleanName: 앞 공백을 먼저 자르고 MAX_NAME자로 자른 뒤 끝 공백을 다시 자른다", () => {
  assert.equal(cleanName(`   ${"가".repeat(MAX_NAME)}`), "가".repeat(MAX_NAME));
  assert.equal(cleanName(`${"가".repeat(MAX_NAME - 1)} 나`), "가".repeat(MAX_NAME - 1));
});

// ---------- 대표 결과 ----------

test("bestOf: 월1일_200만원_5년의 QQQ·QLD → 수익률이 높은 QLD와 그 수익률·XIRR", () => {
  assert.deepEqual(bestOf(RESULTS), BEST_QLD);
});

test("bestOf: 결과 순서가 바뀌어도 QLD", () => {
  assert.deepEqual(bestOf([resultOf("QLD"), resultOf("QQQ")]), BEST_QLD);
});

test("bestOf: 4종목(QQQ·QLD·TQQQ·SOXL) → TQQQ (시안 'TQQQ +99.40%')", () => {
  const results = ["QQQ", "QLD", "TQQQ", "SOXL"].map(resultOf);
  assert.deepEqual(bestOf(results), bestOfCase("TQQQ"));
});

test("bestOf: 수익률이 같으면 결과 순서가 앞인 종목", () => {
  const twin = { ...resultOf("QLD"), symbol: "QLD2" };
  assert.equal(bestOf([resultOf("QQQ"), twin, resultOf("QLD")]).symbol, "QLD2");
  assert.equal(bestOf([resultOf("QLD"), twin]).symbol, "QLD");
});

test("bestOf: 수익률이 null인 종목은 건너뛴다", () => {
  const none = { symbol: "QLD", summary: { return_pct: null, xirr_pct: null } };
  assert.deepEqual(bestOf([none, resultOf("QQQ")]), bestOfCase("QQQ"));
});

test("bestOf: 수익률이 모두 null이거나 결과가 없으면 null", () => {
  const none = (symbol) => ({ symbol, summary: { return_pct: null, xirr_pct: null } });
  assert.equal(bestOf([none("QQQ"), none("QLD")]), null);
  assert.equal(bestOf([]), null);
});

test("bestOf: 응답의 summary.best(최고 수익률 날)는 보지 않는다", () => {
  const withBestDay = (symbol, dayPct) => {
    const r = resultOf(symbol);
    return { ...r, summary: { ...r.summary, best: { date: "2026-06-02", return_pct: dayPct } } };
  };
  const results = [withBestDay("QQQ", 300), withBestDay("QLD", 211.55)];
  assert.deepEqual(bestOf(results), BEST_QLD);
});

const BEST_TEXT_CASES = [
  {
    id: "종목이 둘 이상이면 종목 기호와 수익률",
    item: { ...SAVED_ITEM, query: QUERY, best: BEST_QLD },
    want: { text: "QLD +88.19%", tone: "pos" },
  },
  {
    id: "종목이 하나면 기호 없이 수익률만",
    item: { ...SAVED_ITEM, query: QLD_QUERY, best: BEST_QLD },
    want: { text: "+88.19%", tone: "pos" },
  },
  {
    id: "4종목의 대표 TQQQ (시안)",
    item: { ...SAVED_ITEM, query: FOUR_QUERY, best: bestOfCase("TQQQ") },
    want: { text: "TQQQ +99.40%", tone: "pos" },
  },
  {
    id: "손실이면 빼기 기호와 neg",
    item: { ...SAVED_ITEM, best: { symbol: "QLD", return_pct: -39.39, xirr_pct: -12.5 } },
    want: { text: `QLD ${MINUS}39.39%`, tone: "neg" },
  },
  {
    id: "0이면 부호 없이 빈 tone",
    item: { ...SAVED_ITEM, best: { symbol: "QLD", return_pct: 0, xirr_pct: 0 } },
    want: { text: "QLD 0.00%", tone: "" },
  },
];

for (const { id, item, want } of BEST_TEXT_CASES) {
  test(`bestText: ${id}`, () => {
    assert.deepEqual(bestText(item), want);
  });
}

test("bestText: 대표 결과가 없으면 null", () => {
  assert.equal(bestText({ ...SAVED_ITEM, best: null }), null);
});

// ---------- 조건 한 줄 ----------

const LINE_CASES = [
  {
    id: "기본 조건은 종목 · 주기 금액 · 기간 (이슈 #92 완료 기준)",
    query: LINE_QUERY,
    want: "QQQ·QLD · 매월 1일 200만원 · 5년",
  },
  {
    id: "레버리지 전환·양도세·환율 제외를 뒤에 붙인다 (이슈 #92 완료 기준)",
    query: `${LINE_QUERY}&rule=switch&tax=1&fx=0`,
    want:
      "QQQ·QLD · 매월 1일 200만원 · 5년 · 레버리지 전환 (QQQ 200일선) · 양도세 반영 · " +
      "환율 제외",
  },
  {
    id: "매주 월요일 50만원에 정수 주만·수수료 (시안)",
    query:
      "s=QLD&from=2021-11-24&to=2026-11-24&freq=weekly&day=0&amt=500000&cur=KRW" +
      "&frac=0&fee=0.25",
    want: "QLD · 매주 월요일 50만원 · 5년 · 정수 주만 · 수수료 0.25%",
  },
  {
    id: "매수 규칙이면 정수 주만을 골라도 적지 않는다 (9-6)",
    query: `${QLD_QUERY}&rule=ma_dip&frac=0`,
    want: "QLD · 매월 1일 200만원 · 5년 · 이평선 아래 2배·위 절반 (200일선)",
  },
  {
    id: "이슈 #92 완료 기준 주소(from 2021-11-25)도 5년",
    query: QUERY,
    want: "QQQ·QLD · 매월 1일 200만원 · 5년",
  },
  {
    id: "전체 기간은 상장 이후 전체, 달러 말일",
    query: "s=QQQ&from=1970-01-02&to=2026-11-24&freq=monthly&day=31&amt=1500&cur=USD",
    want: "QQQ · 매월 말일 $1,500.00 · 상장 이후 전체",
  },
  {
    id: "query에 tab이 있어도 조건 한 줄은 같다",
    query: `${LINE_QUERY}&tab=buys`,
    want: "QQQ·QLD · 매월 1일 200만원 · 5년",
  },
];

for (const { id, query, want } of LINE_CASES) {
  test(`savedLine: ${id}`, () => {
    assert.equal(savedLine(query), want);
  });
}

// ---------- 기본 이름: 결과 머리 제목 ----------

test("defaultName: 같은 조건, 종목 2개 → 2개 종목 · 매월 1일 200만원 · 5년 (이슈 #92 완료 기준)", () => {
  assert.equal(defaultName(DATA), "2개 종목 · 매월 1일 200만원 · 5년");
});

test("defaultName: 종목 수는 결과가 나온 종목 수", () => {
  const data = { params: backtestBody(COND), results: [resultOf("QLD")] };
  assert.equal(defaultName(data), "1개 종목 · 매월 1일 200만원 · 5년");
});

test("defaultName: 규칙과 환율 제외가 붙은 결과 머리 제목도 잘리지 않는다", () => {
  const params = backtestBody({ ...COND, rule: "switch", includeFx: false });
  assert.equal(
    defaultName({ params, results: RESULTS }),
    "2개 종목 · 매월 1일 200만원 · 5년 · 레버리지 전환 (QQQ 200일선) · 환율 제외",
  );
});

// ---------- 저장 날짜 글 ----------

const DATE_CASES = [
  { id: "오늘", savedAt: TODAY, now: NOW, want: "오늘 저장" },
  { id: "어제", savedAt: "2026-12-07", now: NOW, want: "어제 저장" },
  { id: "같은 해는 MM-DD", savedAt: "2026-11-24", now: NOW, want: "11-24 저장" },
  { id: "같은 해 1월 1일", savedAt: "2026-01-01", now: NOW, want: "01-01 저장" },
  { id: "다른 해는 YYYY-MM-DD", savedAt: "2025-12-08", now: NOW, want: "2025-12-08 저장" },
  { id: "해가 바뀌는 어제", savedAt: "2026-12-31", now: NEW_YEAR, want: "어제 저장" },
  { id: "해가 바뀐 그저께", savedAt: "2026-12-30", now: NEW_YEAR, want: "2026-12-30 저장" },
  {
    id: "한국 자정 직후면 하루 전은 어제 (UTC로는 같은 날)",
    savedAt: "2026-12-07",
    now: Date.UTC(2026, 11, 7, 15, 0),
    want: "어제 저장",
  },
  {
    id: "한국 자정 직전이면 아직 오늘",
    savedAt: "2026-12-07",
    now: Date.UTC(2026, 11, 7, 14, 59),
    want: "오늘 저장",
  },
  { id: "저장 날짜가 없으면(null) 빈 글", savedAt: null, now: NOW, want: "" },
];

for (const { id, savedAt, now, want } of DATE_CASES) {
  test(`savedDateText: ${id}`, () => {
    assert.equal(savedDateText(savedAt, now), want);
  });
}

// ---------- 저장할 항목 만들기 ----------

test("savedItem: 다듬은 이름, tab 뺀 query, 한국 날짜, 대표 결과", () => {
  const item = savedItem({ name: "  QQQ·QLD 5년 ", cond: COND, data: DATA, now: NOW });
  assert.deepEqual(item, { name: "QQQ·QLD 5년", query: QUERY, saved_at: TODAY, best: BEST_QLD });
});

test("savedItem: 보던 탭은 query에 넣지 않는다", () => {
  const item = savedItem({ name: "QLD", cond: { ...COND, tab: "buys" }, data: DATA, now: NOW });
  assert.equal(item.query, QUERY);
});

test("savedItem: 저장 날짜는 한국 날짜 (UTC 12-07 15:00은 한국 12-08)", () => {
  const now = Date.UTC(2026, 11, 7, 15, 0);
  assert.equal(savedItem({ name: "QLD", cond: COND, data: DATA, now }).saved_at, TODAY);
});

test("savedItem: 수익률이 모두 null이면 best는 null", () => {
  const none = (symbol) => ({ symbol, summary: { return_pct: null, xirr_pct: null } });
  const data = { ...DATA, results: [none("QQQ"), none("QLD")] };
  assert.equal(savedItem({ name: "QLD", cond: COND, data, now: NOW }).best, null);
});

// ---------- 서랍 한 줄 ----------

test("savedRow: 이름, query, 조건 한 줄, 대표 결과 글, 저장 날짜 글", () => {
  const item = { name: "QQQ·QLD 5년", query: QUERY, saved_at: TODAY, best: BEST_QLD };
  assert.deepEqual(savedRow(item, NOW), {
    name: "QQQ·QLD 5년",
    query: QUERY,
    line: "QQQ·QLD · 매월 1일 200만원 · 5년",
    best: { text: "QLD +88.19%", tone: "pos" },
    date: "오늘 저장",
  });
});

test("savedRow: 대표 결과와 저장 날짜가 없으면 best null, date 빈 글", () => {
  const item = { name: "QLD 5년", query: QLD_QUERY, saved_at: null, best: null };
  assert.deepEqual(savedRow(item, NOW), {
    name: "QLD 5년",
    query: QLD_QUERY,
    line: "QLD · 매월 1일 200만원 · 5년",
    best: null,
    date: "",
  });
});

// ---------- 읽기 (parseSaved) ----------

const EMPTY_TEXTS = [
  { id: "null", text: null },
  { id: "undefined", text: undefined },
  { id: "빈 글", text: "" },
  { id: "JSON이 아님 ({)", text: "{" },
  { id: "글이 아님 (숫자)", text: 42 },
  { id: "JSON null", text: "null" },
  { id: "JSON 배열", text: "[]" },
  { id: "JSON 숫자", text: "42" },
  { id: "version 2", text: stored([SAVED_ITEM], 2) },
  { id: 'version이 글 "1"', text: stored([SAVED_ITEM], "1") },
  { id: "version 없음", text: JSON.stringify({ items: [SAVED_ITEM] }) },
  {
    id: "items가 배열이 아님 (객체)",
    text: JSON.stringify({ version: 1, items: { 0: SAVED_ITEM } }),
  },
  { id: "items가 배열이 아님 (글)", text: JSON.stringify({ version: 1, items: "QQQ" }) },
  { id: "items 없음", text: JSON.stringify({ version: 1 }) },
];

for (const { id, text } of EMPTY_TEXTS) {
  test(`parseSaved: ${id} → 빈 목록`, () => {
    assert.deepEqual(parseSaved(text), []);
  });
}

const BAD_ITEMS = [
  { id: "이름 없음", item: { ...SAVED_ITEM, name: undefined } },
  { id: "이름이 빈 글", item: { ...SAVED_ITEM, name: "" } },
  { id: "이름이 공백뿐", item: { ...SAVED_ITEM, name: "   " } },
  { id: "이름이 글이 아님", item: { ...SAVED_ITEM, name: 42 } },
  { id: "query 없음", item: { ...SAVED_ITEM, query: undefined } },
  { id: "query가 빈 글", item: { ...SAVED_ITEM, query: "" } },
  { id: "query가 글이 아님", item: { ...SAVED_ITEM, query: 42 } },
  { id: "query에 종목 없음", item: { ...SAVED_ITEM, query: without("s") } },
  {
    id: "query의 종목이 모두 잘못됨",
    item: { ...SAVED_ITEM, query: QUERY.replace("s=QQQ,QLD", "s=../etc") },
  },
  { id: "query에 from 없음", item: { ...SAVED_ITEM, query: without("from") } },
  {
    id: "query의 from이 달력에 없는 날",
    item: { ...SAVED_ITEM, query: QUERY.replace("from=2021-11-25", "from=2021-02-31") },
  },
  { id: "query에 to 없음", item: { ...SAVED_ITEM, query: without("to") } },
  { id: "query에 freq 없음", item: { ...SAVED_ITEM, query: without("freq") } },
  {
    id: "query의 freq가 모르는 값",
    item: { ...SAVED_ITEM, query: QUERY.replace("freq=monthly", "freq=yearly") },
  },
  { id: "query에 amt 없음", item: { ...SAVED_ITEM, query: without("amt") } },
  {
    id: "query의 amt가 0",
    item: { ...SAVED_ITEM, query: QUERY.replace("amt=2000000", "amt=0") },
  },
  { id: "query에 cur 없음", item: { ...SAVED_ITEM, query: without("cur") } },
  {
    id: "query의 cur가 모르는 통화",
    item: { ...SAVED_ITEM, query: QUERY.replace("cur=KRW", "cur=JPY") },
  },
  { id: "항목이 null", item: null },
  { id: "항목이 글", item: "QQQ" },
  { id: "항목이 배열", item: [SAVED_ITEM] },
];

for (const { id, item } of BAD_ITEMS) {
  test(`parseSaved: ${id}인 항목은 빠지고 앞뒤 항목은 순서대로 남는다`, () => {
    assert.deepEqual(parseSaved(stored([A, item, B])), [A, B]);
  });
}

test("parseSaved: 잘못된 항목이 여럿 섞여도 남은 항목은 저장 순서 그대로", () => {
  const text = stored([
    C,
    { ...SAVED_ITEM, name: "" },
    A,
    { ...SAVED_ITEM, query: without("s") },
    null,
    B,
  ]);
  assert.deepEqual(parseSaved(text), [C, A, B]);
});

test("parseSaved: 이름은 cleanName으로 다듬어 읽는다", () => {
  const text = stored([
    { ...A, name: "  QLD 5년  " },
    { ...B, name: "가".repeat(MAX_NAME + 5) },
  ]);
  assert.deepEqual(parseSaved(text), [
    { ...A, name: "QLD 5년" },
    { ...B, name: "가".repeat(MAX_NAME) },
  ]);
});

const BAD_SAVED_AT = [
  { id: "달력에 없는 날", value: "2026-13-45" },
  { id: "자리가 모자란 날짜", value: "2026-12-8" },
  { id: "숫자", value: 20261208 },
  { id: "null", value: null },
  { id: "없음", value: undefined },
];

for (const { id, value } of BAD_SAVED_AT) {
  test(`parseSaved: saved_at이 ${id}이면 그 칸만 null이고 항목은 남는다`, () => {
    assert.deepEqual(parseSaved(stored([{ ...SAVED_ITEM, saved_at: value }])), [
      { ...SAVED_ITEM, saved_at: null },
    ]);
  });
}

const BAD_BEST = [
  { id: "글", value: "QLD" },
  { id: "숫자", value: 88.19 },
  { id: "배열", value: [BEST_QLD] },
  { id: "symbol 없음", value: { return_pct: 88.19, xirr_pct: 25.75 } },
  { id: "return_pct가 글", value: { symbol: "QLD", return_pct: "88.19", xirr_pct: 25.75 } },
  { id: "xirr_pct가 글", value: { symbol: "QLD", return_pct: 88.19, xirr_pct: "25.75" } },
  { id: "xirr_pct 없음", value: { symbol: "QLD", return_pct: 88.19 } },
  { id: "없음", value: undefined },
];

for (const { id, value } of BAD_BEST) {
  test(`parseSaved: best가 ${id}이면 그 칸만 null이고 항목은 남는다`, () => {
    assert.deepEqual(parseSaved(stored([{ ...SAVED_ITEM, best: value }])), [
      { ...SAVED_ITEM, best: null },
    ]);
  });
}

test("parseSaved: 같은 query가 또 나오면 앞의 것만 남긴다", () => {
  const text = stored([A, { ...A, name: "다른 이름", saved_at: "2026-01-01" }, B]);
  assert.deepEqual(parseSaved(text), [A, B]);
});

// ---------- 쓰기 → 읽기 ----------

test("serializeSaved: 형식은 {version: 1, items: […]}", () => {
  assert.deepEqual(JSON.parse(serializeSaved([SAVED_ITEM])), {
    version: SAVED_VERSION,
    items: [SAVED_ITEM],
  });
});

test("serializeSaved → parseSaved: 쓰고 다시 읽으면 같은 목록", () => {
  const items = [
    SAVED_ITEM,
    { name: "QLD 고급", query: ADV_QUERY, saved_at: "2025-03-01", best: BEST_QLD },
    { ...A, saved_at: null },
    B,
  ];
  assert.deepEqual(parseSaved(serializeSaved(items)), items);
});

test("serializeSaved → parseSaved: 빈 목록도 빈 목록", () => {
  assert.deepEqual(parseSaved(serializeSaved([])), []);
});

// ---------- 더하기 ----------

/** itemOf(1)부터 itemOf(n)까지 차례로 더한 목록: 맨 위가 itemOf(n). */
const filled = (n) =>
  Array.from({ length: n }, (_, i) => itemOf(i + 1)).reduce(
    (items, item) => addSaved(items, item),
    [],
  );

test("addSaved: 새 항목은 맨 위", () => {
  assert.deepEqual(addSaved([], A), [A]);
  assert.deepEqual(addSaved([A, B], C), [C, A, B]);
});

test("addSaved: 같은 query를 다시 더하면 개수는 그대로이고 새 이름·best·saved_at으로 맨 위", () => {
  const again = { ...B, name: "새 이름", saved_at: "2026-12-09", best: BEST_QLD };
  const items = addSaved([A, B, C], again);
  assert.equal(items.length, 3);
  assert.deepEqual(items, [again, A, C]);
});

test("addSaved: 받은 목록을 바꾸지 않고 새 배열을 돌려준다", () => {
  const items = [A, B];
  const added = addSaved(items, C);
  assert.notEqual(added, items);
  assert.deepEqual(items, [A, B]);
});

test("addSaved: MAX_SAVED개까지 쌓인다 (맨 아래가 가장 오래된 것)", () => {
  const items = filled(MAX_SAVED);
  assert.equal(items.length, MAX_SAVED);
  assert.deepEqual(items[0], itemOf(MAX_SAVED));
  assert.deepEqual(items.at(-1), itemOf(1));
});

test("addSaved: MAX_SAVED + 1번째를 더하면 가장 오래된 것이 빠진다", () => {
  const items = addSaved(filled(MAX_SAVED), itemOf(MAX_SAVED + 1));
  assert.equal(items.length, MAX_SAVED);
  assert.deepEqual(items[0], itemOf(MAX_SAVED + 1));
  assert.deepEqual(items.at(-1), itemOf(2));
  assert.equal(
    items.some((item) => item.query === itemOf(1).query),
    false,
  );
});

test("addSaved: 꽉 찬 목록에 같은 query를 다시 더하면 그 항목만 맨 위로 오고 빠지는 것은 없다", () => {
  const again = itemOf(1, { name: "다시 저장" });
  const items = addSaved(filled(MAX_SAVED), again);
  assert.equal(items.length, MAX_SAVED);
  assert.deepEqual(items[0], again);
  assert.deepEqual(items.at(-1), itemOf(2));
});

// ---------- 이름 바꾸기 ----------

test("renameSaved: 앞뒤 공백을 잘라 그 항목의 이름만 바꾸고 자리는 그대로", () => {
  assert.deepEqual(renameSaved([A, B, C], B.query, "  QLD 5년  "), [
    A,
    { ...B, name: "QLD 5년" },
    C,
  ]);
});

test("renameSaved: 빈 이름이나 공백뿐인 이름이면 바꾸지 않는다", () => {
  assert.deepEqual(renameSaved([A, B, C], B.query, ""), [A, B, C]);
  assert.deepEqual(renameSaved([A, B, C], B.query, "   "), [A, B, C]);
});

test("renameSaved: MAX_NAME + 1자 이름은 MAX_NAME자까지 남긴다", () => {
  const items = renameSaved([A, B], A.query, "가".repeat(MAX_NAME + 1));
  assert.equal(items[0].name, "가".repeat(MAX_NAME));
  assert.deepEqual(items[1], B);
});

test("renameSaved: 없는 query면 목록이 그대로", () => {
  assert.deepEqual(renameSaved([A, B], C.query, "새 이름"), [A, B]);
});

test("renameSaved: 받은 목록과 항목을 바꾸지 않는다", () => {
  const items = [{ ...A }, { ...B }];
  const renamed = renameSaved(items, A.query, "새 이름");
  assert.notEqual(renamed, items);
  assert.deepEqual(items, [A, B]);
});

// ---------- 지우기 ----------

test("removeSaved: 그 query의 항목만 빠진다", () => {
  assert.deepEqual(removeSaved([A, B, C], B.query), [A, C]);
});

test("removeSaved: 없는 query면 목록이 그대로", () => {
  assert.deepEqual(removeSaved([A, B], C.query), [A, B]);
});

test("removeSaved: 받은 목록을 바꾸지 않는다", () => {
  const items = [A, B];
  const removed = removeSaved(items, A.query);
  assert.notEqual(removed, items);
  assert.deepEqual(items, [A, B]);
});

// ---------- 비교에 고르기 (F-21 2/4, 이슈 #94) ----------

/** 목록 연산용 항목 A·B·C의 query. 고른 것은 query 배열이다. */
const QA = A.query;
const QB = B.query;
const QC = C.query;

test("MAX_PICK: 비교에 고르는 조건은 2개까지", () => {
  assert.equal(MAX_PICK, 2);
});

test("PICK_LIMIT: 이슈 #94의 글 그대로", () => {
  assert.equal(PICK_LIMIT, "2개까지 고를 수 있습니다. 고른 것 하나를 풀고 다시 골라 주세요.");
});

test("PICK_GONE: 이슈 #98의 글 그대로", () => {
  assert.equal(
    PICK_GONE,
    "고른 조건이 다른 탭에서 지워져 비교를 열지 못했습니다. 2개를 다시 골라 주세요.",
  );
});

const TOGGLE_CASES = [
  {
    id: "[] + a → [a]",
    picked: [],
    query: QA,
    want: { picked: [QA], refused: false },
  },
  {
    id: "[a] + b → [a, b]",
    picked: [QA],
    query: QB,
    want: { picked: [QA, QB], refused: false },
  },
  {
    id: "[a, b] + c → 그대로 [a, b]이고 refused",
    picked: [QA, QB],
    query: QC,
    want: { picked: [QA, QB], refused: true },
  },
  {
    id: "[a, b] + a → a를 풀어 [b]",
    picked: [QA, QB],
    query: QA,
    want: { picked: [QB], refused: false },
  },
  {
    id: "[a, b] + b → b를 풀어 [a]",
    picked: [QA, QB],
    query: QB,
    want: { picked: [QA], refused: false },
  },
  {
    id: "[a] + a → []",
    picked: [QA],
    query: QA,
    want: { picked: [], refused: false },
  },
];

for (const { id, picked, query, want } of TOGGLE_CASES) {
  test(`togglePick: ${id}`, () => {
    // 복사본을 넘긴다: 받은 배열을 바꾸는 구현이 표를 고쳐 아래 '그대로' 시험을 비껴가지 않게
    assert.deepEqual(togglePick([...picked], query), want);
  });
}

for (const { id, picked, query } of TOGGLE_CASES) {
  test(`togglePick: 받은 배열은 그대로이고 새 배열을 돌려준다 - ${id}`, () => {
    const given = Object.freeze([...picked]);
    const { picked: next } = togglePick(given, query);
    assert.deepEqual(given, picked);
    assert.notEqual(next, given);
  });
}

test("togglePick: 거절할 때도 받은 배열과 다른 배열(내용은 같은 복사본)을 돌려준다", () => {
  const given = [QA, QB];
  const result = togglePick(given, QC);
  assert.equal(result.refused, true);
  assert.notEqual(result.picked, given);
  assert.deepEqual(result.picked, [QA, QB]);
  assert.deepEqual(given, [QA, QB]);
});

const PRUNE_CASES = [
  {
    id: "[a, b]와 목록 [b, c] → [b] (이슈 #94 완료 기준)",
    picked: [QA, QB],
    items: [B, C],
    want: [QB],
  },
  {
    id: "모두 목록에 있으면 그대로",
    picked: [QA, QB],
    items: [A, B, C],
    want: [QA, QB],
  },
  {
    id: "순서는 고른 순서 그대로 (목록 순서로 바꾸지 않는다)",
    picked: [QC, QA],
    items: [A, B, C],
    want: [QC, QA],
  },
  { id: "목록이 비면 빈 배열", picked: [QA, QB], items: [], want: [] },
  { id: "고른 것이 없으면 빈 배열", picked: [], items: [A, B], want: [] },
];

for (const { id, picked, items, want } of PRUNE_CASES) {
  test(`prunePicks: ${id}`, () => {
    assert.deepEqual(prunePicks([...picked], [...items]), want);
  });
}

test("prunePicks: 받은 배열과 목록을 바꾸지 않는다", () => {
  const picked = Object.freeze([QA, QB]);
  const items = Object.freeze([B, C]);
  prunePicks(picked, items);
  assert.deepEqual(picked, [QA, QB]);
  assert.deepEqual(items, [B, C]);
});

const PICKED_CASES = [
  {
    id: "목록 [x, y, z], 고른 것 [z, x] → [x, z] (서랍 목록 순서, 이슈 #94 완료 기준)",
    items: [A, B, C],
    picked: [QC, QA],
    want: [A, C],
  },
  {
    id: "고른 순서가 목록 순서와 같으면 그대로",
    items: [A, B, C],
    picked: [QA, QB],
    want: [A, B],
  },
  {
    id: "목록에 없는 query는 건너뛴다",
    items: [A, B],
    picked: [QC, QA],
    want: [A],
  },
  { id: "고른 것이 없으면 빈 배열", items: [A, B, C], picked: [], want: [] },
];

for (const { id, items, picked, want } of PICKED_CASES) {
  test(`pickedItems: ${id}`, () => {
    assert.deepEqual(pickedItems([...items], [...picked]), want);
  });
}

test("pickedItems: 저장 항목을 그대로 돌려준다 (name·query·saved_at·best)", () => {
  assert.deepEqual(pickedItems([A, SAVED_ITEM, B], [SAVED_ITEM.query, QB]), [SAVED_ITEM, B]);
});

// ---------- [고른 2개 비교] 판정 (F-21 4/4, 이슈 #98) ----------

/** 저장소를 읽지 못했을 때 readSaved가 돌려주는 모양 (아래 readSaved 시험과 같다). */
const READ_OFF = { ok: false, items: [], reason: STORAGE_OFF };

const COMPARE_CASES = [
  {
    id: "둘 다 남으면 서랍 목록 순서의 두 항목이고 알림이 없다",
    read: { ok: true, items: [B, C, A] },
    picked: [QA, QB],
    want: { picked: [QA, QB], items: [B, A], action: "" },
  },
  {
    id: "고른 것 하나가 지워졌으면 남은 하나만 고른 채 열지 않고 PICK_GONE",
    read: { ok: true, items: [A, C] },
    picked: [QA, QB],
    want: { picked: [QA], items: null, action: PICK_GONE },
  },
  {
    id: "고른 것 둘 다 지워졌으면 고른 것이 비고 PICK_GONE",
    read: { ok: true, items: [C] },
    picked: [QA, QB],
    want: { picked: [], items: null, action: PICK_GONE },
  },
  {
    id: "읽기가 실패하면 고른 것이 비고 action은 빈 글 (저장소 칸이 알린다)",
    read: READ_OFF,
    picked: [QA, QB],
    want: { picked: [], items: null, action: "" },
  },
  {
    id: "1개만 골랐고 빠진 것이 없으면 열지 않고 알림도 없다",
    read: { ok: true, items: [A, B] },
    picked: [QA],
    want: { picked: [QA], items: null, action: "" },
  },
];

for (const { id, read, picked, want } of COMPARE_CASES) {
  test(`picksForCompare: ${id}`, () => {
    assert.deepEqual(picksForCompare({ ...read, items: [...read.items] }, [...picked]), want);
  });
}

test("picksForCompare: 받은 읽기 결과와 고른 배열(얼림)은 그대로다", () => {
  const picked = Object.freeze([QA, QB]);
  const read = Object.freeze({ ok: true, items: Object.freeze([B, C, A]) });
  const gone = Object.freeze({ ok: true, items: Object.freeze([A, C]) });

  assert.deepEqual(picksForCompare(read, picked), { picked: [QA, QB], items: [B, A], action: "" });
  assert.deepEqual(picksForCompare(gone, picked).picked, [QA]);
  assert.deepEqual(picked, [QA, QB]);
  assert.deepEqual(read, { ok: true, items: [B, C, A] });
  assert.deepEqual(gone, { ok: true, items: [A, C] });
});

// ---------- 저장소 감싸기 ----------

test("readSaved: 저장한 것이 없으면 성공과 빈 목록", () => {
  assert.deepEqual(readSaved(fakeStorage()), { ok: true, items: [] });
});

test("readSaved: SAVED_KEY의 글을 읽어 목록으로", () => {
  const storage = fakeStorage({ [SAVED_KEY]: stored([SAVED_ITEM, A]) });
  assert.deepEqual(readSaved(storage), { ok: true, items: [SAVED_ITEM, A] });
  assert.deepEqual(storage.calls, [["getItem", SAVED_KEY]]);
});

test("readSaved: 저장된 글이 깨졌으면 읽기는 성공이고 빈 목록", () => {
  assert.deepEqual(readSaved(fakeStorage({ [SAVED_KEY]: "{" })), { ok: true, items: [] });
});

test("readSaved: getItem이 던지면(SecurityError) 빈 목록과 실패(STORAGE_OFF)", () => {
  const storage = fakeStorage({ [SAVED_KEY]: stored([A]) }, { getError: securityError() });
  assert.deepEqual(readSaved(storage), { ok: false, items: [], reason: STORAGE_OFF });
});

test("readSaved: storage가 null·undefined면 빈 목록과 실패(STORAGE_OFF)", () => {
  assert.deepEqual(readSaved(null), { ok: false, items: [], reason: STORAGE_OFF });
  assert.deepEqual(readSaved(undefined), { ok: false, items: [], reason: STORAGE_OFF });
});

test("writeSaved: SAVED_KEY에 serializeSaved 글을 쓰고 성공", () => {
  const storage = fakeStorage();
  assert.deepEqual(writeSaved(storage, [SAVED_ITEM, A]), { ok: true });
  assert.equal(storage.map.get(SAVED_KEY), serializeSaved([SAVED_ITEM, A]));
  assert.deepEqual(readSaved(storage), { ok: true, items: [SAVED_ITEM, A] });
});

test("writeSaved: setItem이 QuotaExceededError를 던지면 실패(STORAGE_FULL)", () => {
  const storage = fakeStorage({}, { setError: quotaError() });
  assert.deepEqual(writeSaved(storage, [A]), { ok: false, reason: STORAGE_FULL });
});

// 브라우저마다 공간 참 예외가 다르다: Firefox 옛 판은 이름이, 옛 WebKit은 code 22만 맞는다
const QUOTA_ERRORS = [
  { id: "이름 NS_ERROR_DOM_QUOTA_REACHED", error: { name: "NS_ERROR_DOM_QUOTA_REACHED" } },
  { id: "code 22", error: { name: "Error", code: 22 } },
];

for (const { id, error } of QUOTA_ERRORS) {
  test(`writeSaved: setItem이 ${id}인 예외를 던지면 실패(STORAGE_FULL)`, () => {
    const storage = fakeStorage({}, { setError: error });
    assert.deepEqual(writeSaved(storage, [A]), { ok: false, reason: STORAGE_FULL });
  });
}

test("writeSaved: setItem이 다른 예외(SecurityError)를 던지면 실패(STORAGE_OFF)", () => {
  const storage = fakeStorage({}, { setError: securityError() });
  assert.deepEqual(writeSaved(storage, [A]), { ok: false, reason: STORAGE_OFF });
});

test("writeSaved: storage가 null이면 실패(STORAGE_OFF)", () => {
  assert.deepEqual(writeSaved(null, [A]), { ok: false, reason: STORAGE_OFF });
});

test("updateSaved: 읽은 목록을 change에 넘기고 돌려받은 목록을 쓴다", () => {
  const storage = fakeStorage({ [SAVED_KEY]: stored([A]) });
  const seen = [];
  const result = updateSaved(storage, (items) => {
    seen.push(items);
    return addSaved(items, B);
  });
  assert.equal(result.ok, true);
  assert.deepEqual(seen, [[A]]);
  assert.deepEqual(readSaved(storage), { ok: true, items: [B, A] });
});

test("updateSaved: 더하기·이름 바꾸기·지우기가 저장소에 남는다", () => {
  const storage = fakeStorage();
  updateSaved(storage, (items) => addSaved(items, A));
  updateSaved(storage, (items) => addSaved(items, B));
  updateSaved(storage, (items) => renameSaved(items, A.query, "  새 이름 "));
  updateSaved(storage, (items) => removeSaved(items, B.query));
  assert.deepEqual(readSaved(storage).items, [{ ...A, name: "새 이름" }]);
});

test("updateSaved: getItem이 던지면 쓰지 않고 실패(STORAGE_OFF)", () => {
  const storage = fakeStorage({ [SAVED_KEY]: stored([A]) }, { getError: securityError() });
  const result = updateSaved(storage, (items) => addSaved(items, B));
  assert.equal(result.ok, false);
  assert.equal(result.reason, STORAGE_OFF);
  assert.equal(
    storage.calls.some(([method]) => method === "setItem"),
    false,
  );
  assert.equal(storage.map.get(SAVED_KEY), stored([A]));
});

test("updateSaved: setItem이 QuotaExceededError를 던지면 실패(STORAGE_FULL)이고 저장본은 그대로", () => {
  const storage = fakeStorage({ [SAVED_KEY]: stored([A]) }, { setError: quotaError() });
  const result = updateSaved(storage, (items) => addSaved(items, B));
  assert.equal(result.ok, false);
  assert.equal(result.reason, STORAGE_FULL);
  assert.equal(storage.map.get(SAVED_KEY), stored([A]));
});

test("updateSaved: storage가 null이면 실패(STORAGE_OFF)", () => {
  const result = updateSaved(null, (items) => addSaved(items, A));
  assert.equal(result.ok, false);
  assert.equal(result.reason, STORAGE_OFF);
});

// ---------- 서랍 알림 두 칸 {storage, action} (F-21 4/4, 이슈 #98) ----------

/** 다시 읽기가 된 결과 (readSaved 모양). 실패 모양 READ_OFF는 [고른 2개 비교] 판정에 있다. */
const READ_OK = { ok: true, items: [A] };

test("NO_NOTICE: 저장소 칸과 동작 칸이 모두 빈 글이고 얼려 있다", () => {
  assert.deepEqual(NO_NOTICE, { storage: "", action: "" });
  assert.equal(Object.isFrozen(NO_NOTICE), true);
});

const AFTER_READ_CASES = [
  {
    id: "계산 중 알림은 다시 읽어도 남는다 (다른 탭 동기화가 지우지 않는다)",
    notice: { storage: "", action: LOAD_BUSY },
    read: READ_OK,
    want: { storage: "", action: LOAD_BUSY },
  },
  {
    id: "공간 참 알림도 다시 읽어도 남는다",
    notice: { storage: "", action: STORAGE_FULL },
    read: READ_OK,
    want: { storage: "", action: STORAGE_FULL },
  },
  {
    id: "저장소 알림은 다시 읽기가 되면 지운다",
    notice: { storage: STORAGE_OFF, action: "" },
    read: READ_OK,
    want: { storage: "", action: "" },
  },
  {
    id: "읽기가 실패하면 저장소 칸만 STORAGE_OFF이고 2개까지 알림은 남는다",
    notice: { storage: "", action: PICK_LIMIT },
    read: READ_OFF,
    want: { storage: STORAGE_OFF, action: PICK_LIMIT },
  },
];

for (const { id, notice, read, want } of AFTER_READ_CASES) {
  test(`noticeAfterRead: ${id}`, () => {
    assert.deepEqual(noticeAfterRead({ ...notice }, { ...read, items: [...read.items] }), want);
  });
}

test("noticeAfterRead: 얼린 notice(NO_NOTICE 등)를 넣어도 던지지 않고 다른 새 객체를 돌려준다", () => {
  const busy = Object.freeze({ storage: "", action: LOAD_BUSY });
  const kept = noticeAfterRead(busy, READ_OK);
  assert.deepEqual(kept, { storage: "", action: LOAD_BUSY });
  assert.notEqual(kept, busy);

  // 서랍을 열 때: noticeAfterRead(NO_NOTICE, read)
  const opened = noticeAfterRead(NO_NOTICE, READ_OFF);
  assert.deepEqual(opened, { storage: STORAGE_OFF, action: "" });
  assert.notEqual(opened, NO_NOTICE);
  assert.deepEqual(NO_NOTICE, { storage: "", action: "" });
});

test("noticeAfterWrite: 쓰기 성공이면 두 칸 모두 빈 글 (얼린 NO_NOTICE가 아닌 새 객체)", () => {
  const next = noticeAfterWrite(Object.freeze({ ok: true, items: Object.freeze([A]) }));
  assert.deepEqual(next, { storage: "", action: "" });
  assert.notEqual(next, NO_NOTICE);
});

test("noticeAfterWrite: setItem SecurityError로 못 지운 결과는 저장소 칸이고 줄 [A]는 남는다", () => {
  // 읽기는 되고 쓰기만 막힌 경우: 줄이 남은 채 저장소 알림이 뜬다 (이슈 #98 배경 2)
  const storage = fakeStorage({ [SAVED_KEY]: stored([A]) }, { setError: securityError() });
  const result = updateSaved(storage, (items) => removeSaved(items, A.query));
  assert.equal(result.reason, STORAGE_OFF);
  assert.deepEqual(result.items, [A]);
  assert.deepEqual(noticeAfterWrite(result), { storage: STORAGE_OFF, action: "" });
});

test("noticeAfterWrite: getItem SecurityError로 읽지도 못한 결과는 저장소 칸이고 줄은 비었다", () => {
  // 읽기부터 막힌 경우: 줄이 다 사라지고 저장소 알림만 보인다 (#98 설계 메모 추천)
  const storage = fakeStorage({ [SAVED_KEY]: stored([A]) }, { getError: securityError() });
  const result = updateSaved(storage, (items) => removeSaved(items, A.query));
  assert.deepEqual(result.items, []);
  assert.deepEqual(noticeAfterWrite(result), { storage: STORAGE_OFF, action: "" });
});

test("noticeAfterWrite: setItem QuotaExceededError로 못 바꾼 이름은 동작 칸 STORAGE_FULL", () => {
  const storage = fakeStorage({ [SAVED_KEY]: stored([A, B]) }, { setError: quotaError() });
  const result = updateSaved(storage, (items) => renameSaved(items, A.query, "새 이름"));
  assert.equal(result.reason, STORAGE_FULL);
  assert.deepEqual(noticeAfterWrite(result), { storage: "", action: STORAGE_FULL });
});
