// web/chartdata.js 그래프 데이터·매수 내역·CSV (F-07, F-08, F-13). node --test로 돈다.
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  BUY_COLUMNS,
  DASHES,
  RANGES,
  REST_LABEL,
  boughtFractional,
  buysCsv,
  csvFileName,
  dashOf,
  dateTick,
  investedLines,
  isRest,
  lastValue,
  logFirst,
  logFirstNote,
  logSafe,
  priceTicks,
  rangeFrom,
  rangeStart,
  restCount,
  restNote,
  sampledNote,
  sparkline,
  splitMarks,
  splitsOf,
} from "../../web/chartdata.js";

function buy(n, extra = {}) {
  return {
    date: `2026-01-${String(n).padStart(2, "0")}`,
    price: 10 + n,
    fx: 1300.5,
    qty: 1.5,
    cum_qty: 1.5 * n,
    avg_cost_asset: 10.25,
    avg_cost_invest: 13_330,
    invested: 20_000 * n,
    ...extra,
  };
}

const RESULTS = [
  { symbol: "QQQ", name: "Invesco QQQ Trust", currency: "USD", buys: [buy(1), buy(2)] },
  {
    symbol: "005930.KS",
    name: 'Samsung, "Electronics"',
    currency: "KRW",
    buys: [buy(1, { fx: 1, price: 76_325 })],
  },
];

test("DASHES: 종목 8개의 선 모양, 첫째는 실선", () => {
  assert.equal(DASHES.length, 8);
  assert.equal(DASHES[0], "");
});

test("dateTick: 1년 안쪽이면 날짜 전부, 길면 연-월", () => {
  assert.equal(dateTick(["2026-03-02", "2026-11-24"])("2026-05-04"), "2026-05-04");
  assert.equal(dateTick(["2021-11-26", "2026-11-24"])("2024-05-17"), "2024-05");
  assert.equal(dateTick([])("2024-05-17"), "2024-05-17");
});

test("dashOf: 시안의 선 모양 문자열을 Chart.js borderDash로", () => {
  assert.deepEqual(dashOf(0), []);
  assert.deepEqual(dashOf(1), [7, 4]);
  assert.deepEqual(dashOf(3), [10, 3, 2, 3]);
});

test("lastValue: 마지막 null 아닌 값", () => {
  assert.equal(lastValue([null, 1, 2, null]), 2);
  assert.equal(lastValue([null, null]), null);
  assert.equal(lastValue([]), null);
});

test("logSafe: 로그 축에 못 그리는 0 이하 값을 비운다", () => {
  assert.deepEqual(logSafe([null, 0, -5, 3, 1_000_000]), [null, null, null, 3, 1_000_000]);
});

test("investedLines: 종목들의 투자금이 같으면 회색 선 하나", () => {
  const chart = {
    dates: ["2026-01-02", "2026-01-03"],
    series: { QQQ: { invested: [100, 200] }, QLD: { invested: [100, 200] } },
  };
  assert.deepEqual(investedLines(chart, ["QQQ", "QLD"]), [{ symbol: null, values: [100, 200] }]);
});

test("investedLines: 상장일이 달라 투자금이 다르면 종목마다", () => {
  const chart = {
    dates: ["2026-01-02", "2026-01-03"],
    series: { QQQ: { invested: [100, 200] }, QQQM: { invested: [null, 100] } },
  };
  assert.deepEqual(investedLines(chart, ["QQQ", "QQQM"]), [
    { symbol: "QQQ", values: [100, 200] },
    { symbol: "QQQM", values: [null, 100] },
  ]);
});

test("buysCsv: UTF-8로 바꾸면 BOM(EF BB BF)으로 시작한다", () => {
  const bytes = new TextEncoder().encode(buysCsv(RESULTS, "KRW"));
  assert.deepEqual([...bytes.slice(0, 3)], [0xef, 0xbb, 0xbf]);
});

test("buysCsv: 모든 종목의 매수를 한 줄씩, 종목 통화를 같이", () => {
  const lines = buysCsv(RESULTS, "KRW").slice(1).trimEnd().split("\r\n");
  assert.equal(lines.length, 1 + 3);
  assert.equal(
    lines[0],
    "종목,통화,회차,날짜,종가,환율,산 수량,누적 수량,누적 평단가,원화 평단가,누적 투자금(KRW)",
  );
  assert.equal(BUY_COLUMNS.length, 8);
  assert.equal(lines[1], "QQQ,USD,1,2026-01-01,11,1300.5,1.5,1.5,10.25,13330,20000");
  assert.equal(lines[3], "005930.KS,KRW,1,2026-01-01,76325,1,1.5,1.5,10.25,13330,20000");
});

test("buysCsv: 투자 통화에 맞춘 열 이름", () => {
  const head = buysCsv(RESULTS, "USD").slice(1).split("\r\n")[0];
  assert.ok(head.includes("달러 평단가"));
  assert.ok(head.includes("누적 투자금(USD)"));
});

test("buysCsv: 쉼표·따옴표·줄바꿈이 든 값은 따옴표로 감싼다", () => {
  const tricky = [{ symbol: 'A,"B"', currency: "USD", buys: [buy(1, { date: "2026\n01" })] }];
  const line = buysCsv(tricky, "KRW").slice(1).split("\r\n").slice(1).join("\r\n");
  assert.ok(line.startsWith('"A,""B""",USD,1,"2026\n01",'));
});

test("buysCsv: 값이 없으면 빈 칸", () => {
  const rows = [{ symbol: "X", currency: "USD", buys: [buy(1, { avg_cost_asset: null })] }];
  const line = buysCsv(rows, "KRW").slice(1).split("\r\n")[1];
  assert.equal(line.split(",")[8], "");
});

// ---------- 쉰 매수일 (F-17, #41 댓글, 결정 d76(3): lot_return_pct가 null인 줄) ----------

/**
 * 레버리지 전환 결과처럼 60회 중 15회는 사지 않은 매수 내역 (9-8: 쉰 매수일 15번).
 * lot_return_pct가 없는 옛 응답 모양이라 isRest는 산 수량 0으로 본다.
 */
const SWITCH_BUYS = Array.from({ length: 60 }, (_, i) => buy(1, { qty: i % 4 === 1 ? 0 : 1.25 }));
const RULE_PARAMS = { fractional: true, rule: "switch", ma_days: 200, switch_ref: "QQQ" };

test("REST_LABEL·isRest: lot_return_pct가 없는 옛 응답은 산 수량이 0인 회차가 '쉼'", () => {
  assert.equal(REST_LABEL, "쉼");
  assert.equal(isRest(buy(1, { qty: 0 })), true);
  assert.equal(isRest(buy(1, { qty: 0.0001 })), false);
  assert.equal(isRest(buy(1)), false);
});

test("isRest: lot_return_pct가 null이면 쉼, 숫자면 qty가 0으로 보여도 산 회차 (결정 d76)", () => {
  assert.equal(isRest(buy(1, { lot_return_pct: null })), true);
  assert.equal(isRest(buy(1, { qty: 0, lot_return_pct: null })), true);
  // qty는 소수 4자리로 반올림해 아주 적게 산 회차가 0으로 올 수 있다 (상세 설계 4절)
  assert.equal(isRest(buy(1, { qty: 0, lot_return_pct: 12.34 })), false);
  assert.equal(isRest(buy(1, { lot_return_pct: 0 })), false);
});

test("restCount: 쉰 회차 수", () => {
  assert.equal(restCount(SWITCH_BUYS), 15);
  assert.equal(restCount([buy(1), buy(2)]), 0);
  assert.equal(restCount([]), 0);
});

test("restCount: lot_return_pct가 있으면 그것으로 센다 (qty 0으로 반올림된 산 회차는 빼고)", () => {
  const buys = [
    buy(1, { qty: 0, lot_return_pct: 3.5 }),
    buy(2, { qty: 0, lot_return_pct: null }),
    buy(3, { lot_return_pct: 1.25 }),
  ];
  assert.equal(restCount(buys), 1);
});

test("restNote: 레버리지 전환은 기준 종목이 이평선 아래라 현금으로 모은 날", () => {
  assert.equal(
    restNote(RULE_PARAMS, SWITCH_BUYS),
    "쉼: 기준 종목 QQQ가 200일선 아래라 사지 않고 현금으로 모은 매수일 · 60회 중 15회",
  );
});

test("restNote: 정수 주만 살 때 한 주 값이 모자라 못 산 날도 쉼으로 알린다", () => {
  const buys = [buy(1), buy(2, { qty: 0 }), buy(3)];
  assert.equal(
    restNote({ fractional: false, rule: "none" }, buys),
    "쉼: 모은 돈이 한 주 값보다 적어 사지 않고 다음 매수에 보탠 매수일 · 3회 중 1회",
  );
  // rule이 없는 v1 응답은 기본 규칙이다
  assert.equal(
    restNote({ fractional: false }, buys),
    "쉼: 모은 돈이 한 주 값보다 적어 사지 않고 다음 매수에 보탠 매수일 · 3회 중 1회",
  );
});

/** 산 줄 사이에 쉰 줄(lot_return_pct null) 하나. */
const ONE_REST = [
  buy(1, { lot_return_pct: 5.5 }),
  buy(2, { qty: 0, lot_return_pct: null }),
  buy(3, { lot_return_pct: 4.25 }),
];

test("restNote: 레버리지 전환이 아닌 매수 규칙(ma_dip)에서 쉰 줄이 생기면 일반 문구", () => {
  const ruleParams = { rule: "ma_dip", ma_days: 200, switch_ref: "QQQ" };
  assert.equal(
    restNote({ ...ruleParams, fractional: true }, ONE_REST),
    "쉼: 사지 않은 매수일 · 3회 중 1회",
  );
  // 매수 규칙은 정수 주만을 골라도 소수점으로 사므로(9-6) 정수 주 문구를 쓰지 않는다
  assert.equal(
    restNote({ ...ruleParams, fractional: false }, ONE_REST),
    "쉼: 사지 않은 매수일 · 3회 중 1회",
  );
});

test("restNote: 기본 규칙에 소수점 매수인데 쉰 줄이 있으면 일반 문구", () => {
  assert.equal(
    restNote({ fractional: true, rule: "none" }, ONE_REST),
    "쉼: 사지 않은 매수일 · 3회 중 1회",
  );
});

test("restNote: 쉰 회차가 없으면 null", () => {
  assert.equal(restNote(RULE_PARAMS, [buy(1), buy(2)]), null);
  assert.equal(restNote({ fractional: true }, [buy(1)]), null);
});

test("boughtFractional: 매수 규칙은 정수 주만을 골라도 소수점으로 샀다 (9-6)", () => {
  assert.equal(boughtFractional({ fractional: true, rule: "none" }), true);
  assert.equal(boughtFractional({ fractional: false, rule: "none" }), false);
  assert.equal(boughtFractional({ fractional: false, rule: "ma_dip" }), true);
  assert.equal(boughtFractional({ fractional: false }), false); // rule이 없는 v1 응답
});

test("csvFileName: 종목과 기간을 넣는다", () => {
  const params = { symbols: ["QQQ", "QLD"], start: "2021-11-25", end: "2026-11-24" };
  assert.equal(csvFileName(params), "적립식_QQQ-QLD_2021-11-25_2026-11-24.csv");
});

test("sampledNote: 줄였으면 안내 문장, 아니면 null", () => {
  assert.equal(
    sampledNote({ dates: new Array(1000), total_days: 2512 }),
    "기간이 길어 그래프는 2,512일 중 1,000점만 골라 그렸습니다. 첫날·마지막 날·최고·최저 수익률 날은 빠지지 않았고, 계산은 모든 날로 했습니다.",
  );
  assert.equal(sampledNote({ dates: new Array(10), total_days: 10 }), null);
});

// ---------- 그래프 더하기 (F-13) ----------

test("RANGES: 최근 1년, 3년, 전체 순서이고 전체는 years가 null", () => {
  assert.deepEqual(
    RANGES.map((r) => [r.label, r.years]),
    [
      ["최근 1년", 1],
      ["3년", 3],
      ["전체", null],
    ],
  );
});

const LONG = [
  "2021-12-01",
  "2023-11-22",
  "2023-11-23",
  "2023-11-24",
  "2025-11-21",
  "2025-11-24",
  "2026-06-22",
  "2026-11-23",
];

test("rangeStart: 마지막 날짜의 1년 전 날 이후 첫 위치", () => {
  // 2026-11-23의 1년 전은 2025-11-23(일), 그 뒤 첫 날짜는 2025-11-24
  assert.equal(rangeStart(LONG, 1), 5);
});

test("rangeStart: 3년 전 날 그날이 날짜축에 있으면 그날부터", () => {
  assert.equal(rangeStart(LONG, 3), 2);
});

test("rangeStart: 전체(null)이거나 기간이 N년보다 짧으면 0", () => {
  assert.equal(rangeStart(LONG, null), 0);
  assert.equal(rangeStart(["2026-03-02", "2026-06-01", "2026-11-23"], 1), 0);
  assert.equal(rangeStart(["2024-01-02", "2026-11-23"], 3), 0);
  assert.equal(rangeStart([], 1), 0);
});

test("rangeStart: 2월 29일의 1년 전은 2월 28일로 본다", () => {
  assert.equal(rangeStart(["2027-02-26", "2027-02-28", "2027-03-01", "2028-02-29"], 1), 1);
});

test("rangeFrom: 보는 기간 시작 날짜는 마지막 날짜의 N년 전 날 (날짜축에 없어도)", () => {
  assert.equal(rangeFrom(LONG, 1), "2025-11-23");
  assert.equal(rangeFrom(LONG, 3), "2023-11-23");
  assert.equal(rangeFrom(["2027-02-26", "2028-02-29"], 1), "2027-02-28");
});

test("rangeFrom: 전체(null)이거나 기간이 N년보다 짧으면 첫 날짜, 날짜가 없으면 null", () => {
  assert.equal(rangeFrom(LONG, null), "2021-12-01");
  assert.equal(rangeFrom(["2026-03-02", "2026-11-23"], 1), "2026-03-02");
  assert.equal(rangeFrom([], 1), null);
});

test("logFirst: 가장 큰 최고 평가금이 가장 작은 것의 5배를 넘으면 그 종목", () => {
  const peaks = [
    { symbol: "QQQ", value: 228_690_000 },
    { symbol: "QLD", value: 342_707_723 },
    { symbol: "SOXL", value: 1_577_680_000 },
  ];
  assert.deepEqual(logFirst(peaks), { symbol: "SOXL", value: 1_577_680_000 });
});

test("logFirst: 정확히 5배면 null, 조금이라도 넘으면 종목", () => {
  const at = (value) => [
    { symbol: "A", value: 100 },
    { symbol: "B", value },
  ];
  assert.equal(logFirst(at(500)), null);
  assert.equal(logFirst(at(500.01))?.symbol, "B");
});

test("logFirst: 종목이 1개면 null", () => {
  assert.equal(logFirst([{ symbol: "SOXL", value: 1_577_680_000 }]), null);
  assert.equal(logFirst([]), null);
});

test("logFirst: 값이 null인 종목은 건너뛴다", () => {
  const peaks = [
    { symbol: "X", value: null },
    { symbol: "QQQ", value: 100 },
    { symbol: "SOXL", value: 600 },
  ];
  assert.equal(logFirst(peaks)?.symbol, "SOXL");
  assert.equal(logFirst([peaks[0], peaks[2]]), null);
});

test("logFirst: 최고 평가금이 0이거나 음수인 종목도 null처럼 건너뛴다", () => {
  const zero = { symbol: "Z", value: 0 };
  const negative = { symbol: "N", value: -50 };
  // 0 이하를 빼면 600 / 100 = 6배라 걸린다
  const over = [zero, negative, { symbol: "QQQ", value: 100 }, { symbol: "SOXL", value: 600 }];
  assert.deepEqual(logFirst(over), { symbol: "SOXL", value: 600 });
  // 0을 가장 작은 값으로 쓰면 무엇이든 5배를 넘지만, 빼고 보면 400 / 100 = 4배라 걸리지 않는다
  const under = [zero, negative, { symbol: "QQQ", value: 100 }, { symbol: "QLD", value: 400 }];
  assert.equal(logFirst(under), null);
  // 0 이하를 빼고 종목이 하나만 남으면 null
  assert.equal(logFirst([zero, negative, { symbol: "SOXL", value: 600 }]), null);
});

test("logFirstNote: 이유 한 줄에 종목과 최고 평가금을 적는다 (시안 v2)", () => {
  assert.equal(
    logFirstNote({ symbol: "SOXL", value: 1_577_680_000 }, "KRW"),
    "로그 축: 같은 간격이 같은 배수입니다. SOXL 평가금(최고 15억 7,768만원)이 다른 종목보다 훨씬 커서 로그 축으로 먼저 보여 줍니다.",
  );
  assert.ok(
    logFirstNote({ symbol: "SOXL", value: 1_200_000 }, "USD").includes("(최고 $1,200,000)"),
  );
});

test("splitsOf: notes에서 분할 날짜와 비율을 읽고 다른 글은 건너뛴다", () => {
  const notes = ["2025-11-20 2:1 분할 반영", "다른 안내", "2022-01-13 1:10 분할 반영"];
  assert.deepEqual(splitsOf(notes), [
    { date: "2025-11-20", ratio: "2:1" },
    { date: "2022-01-13", ratio: "1:10" },
  ]);
  assert.deepEqual(splitsOf([]), []);
  assert.deepEqual(splitsOf(undefined), []);
});

test("splitMarks: 날짜축에 그날이 있으면 그 위치에 '2:1 분할'", () => {
  const dates = ["2021-12-01", "2022-01-12", "2022-01-13", "2022-01-14", "2026-11-23"];
  assert.deepEqual(splitMarks(["2022-01-13 2:1 분할 반영"], dates), [
    { index: 2, date: "2022-01-13", ratio: "2:1", label: "2:1 분할" },
  ]);
});

test("splitMarks: 줄인 날짜축에서 그날이 없으면 그 뒤 첫 날짜에 그린다", () => {
  const dates = ["2021-12-01", "2025-11-18", "2025-11-24", "2026-11-23"];
  const marks = splitMarks(["2025-11-20 2:1 분할 반영"], dates);
  assert.deepEqual(
    marks.map((m) => [m.date, m.index]),
    [["2025-11-20", 2]],
  );
});

test("splitMarks: 끝날짜 뒤와 보는 기간 앞의 분할은 빠진다", () => {
  const dates = ["2025-11-24", "2026-06-22", "2026-11-23"];
  const notes = [
    "2022-01-13 2:1 분할 반영",
    "2026-06-22 3:1 분할 반영",
    "2026-12-01 2:1 분할 반영",
  ];
  assert.deepEqual(
    splitMarks(notes, dates).map((m) => [m.date, m.index]),
    [["2026-06-22", 1]],
  );
  assert.deepEqual(splitMarks(notes, []), []);
});

test("splitMarks: 줄인 축의 최근 1년에서 첫 점보다 앞이어도 보는 기간 안이면 첫 점에 그린다", () => {
  // 리뷰 재현 사례: 1년 전 날은 2025-11-23, 잘린 축의 첫 점은 2025-11-26
  const dates = ["2021-12-01", "2025-11-19", "2025-11-26", "2026-06-22", "2026-11-23"];
  const labels = dates.slice(rangeStart(dates, 1));
  const from = rangeFrom(dates, 1);
  assert.deepEqual(labels, ["2025-11-26", "2026-06-22", "2026-11-23"]);
  assert.deepEqual(splitMarks(["2025-11-24 2:1 분할 반영"], labels, from), [
    { index: 0, date: "2025-11-24", ratio: "2:1", label: "2:1 분할" },
  ]);
  // 보는 기간(1년 전 날) 앞의 분할은 여전히 빠진다
  assert.deepEqual(splitMarks(["2025-11-20 2:1 분할 반영"], labels, from), []);
});

// ---------- 카드의 작은 수익률 그래프 (F-12) ----------

const BOX = { width: 40, height: 22, pad: 1 };

test("sparkline: x는 날짜축 위치, y는 값이 클수록 위. 0%가 범위에 들어간다", () => {
  // 값 0~20: y = 1 + (20 − v) / 20 × 20. x = 위치 × 40 / 4
  assert.deepEqual(sparkline([0, 5, 10, 15, 20], BOX), {
    path: "M0 21L10 16L20 11L30 6L40 1",
    area: "M0 22L0 21L10 16L20 11L30 6L40 1L40 22Z",
    zeroY: 21,
    last: 20,
    min: 0,
    max: 20,
  });
});

test("sparkline: null은 건너뛰고, 빈 자리 뒤에서 선을 새로 시작한다", () => {
  const line = sparkline([null, 0, 10, null, 20], BOX);
  assert.equal(line.path, "M10 21L20 11M40 1");
  assert.equal(line.last, 20);
});

test("sparkline: 첫 매수 전 null은 그리지 않고 x 자리는 날짜축 그대로", () => {
  assert.equal(sparkline([null, null, 10, 20, 20], BOX).path, "M20 11L30 1L40 1");
});

test("sparkline: 손실과 이익이 섞이면 0% 선이 가운데쯤", () => {
  const line = sparkline([-10, 10], BOX);
  assert.equal(line.path, "M0 21L40 1");
  assert.equal(line.zeroY, 11);
  assert.deepEqual([line.min, line.max], [-10, 10]);
});

test("sparkline: 모두 0보다 크면 0% 선은 맨 아래, 모두 작으면 맨 위", () => {
  assert.equal(sparkline([10, 20], BOX).zeroY, 21);
  assert.equal(sparkline([-10, -20], BOX).zeroY, 1);
});

test("sparkline: 값이 모두 같으면(모두 0) 가운데 가로선", () => {
  const line = sparkline([0, 0, 0], BOX);
  assert.equal(line.path, "M0 11L20 11L40 11");
  assert.equal(line.zeroY, 11);
});

test("sparkline: 날짜가 하나면 가운데에 둔다", () => {
  assert.equal(sparkline([5], BOX).path, "M20 1");
  assert.equal(sparkline([null, 5], BOX).path, "M40 1"); // 날짜가 둘이면 그 자리
});

test("sparkline: 좌표는 소수 1자리로 줄인다", () => {
  const line = sparkline([0, 1, 3], { width: 10, height: 10, pad: 0 });
  // y(1) = (3 − 1) / 3 × 10 = 6.666… → 6.7
  assert.equal(line.path, "M0 10L5 6.7L10 0");
});

test("sparkline: 그릴 값이 없으면 null", () => {
  assert.equal(sparkline([], BOX), null);
  assert.equal(sparkline([null, null], BOX), null);
  assert.equal(sparkline(undefined, BOX), null);
});

test("sparkline: 기본 상자는 300×48 (카드는 높이 54로 부른다)", () => {
  const line = sparkline([0, 100]);
  assert.equal(line.path, "M0 46L300 2");
  assert.equal(line.zeroY, 46);
});

// ---------- 작은 수익률 그래프의 선 아래 면 (#52) ----------

/** path를 선 조각(M으로 시작하는 연속 구간)마다 점 좌표 글자로: "M0 1L2 3M5 6" → [["0 1", "2 3"], ["5 6"]]. */
function runsOf(path) {
  return path
    .split("M")
    .slice(1)
    .map((run) => run.split("L"));
}

/** area를 닫힌 조각마다 점 좌표 글자로. 조각은 모두 M으로 시작해 Z로 닫혀야 한다. */
function piecesOf(area) {
  assert.match(area, /^(M[^MZ]+Z)+$/);
  return area
    .slice(0, -1)
    .split("Z")
    .map((piece) => piece.slice(1).split("L"));
}

/**
 * area가 선 조각마다 `M{첫 x} {bottom}`에서 올라가 선의 점(path와 같은 좌표 글자)을 같은 순서로
 * 지나고 `L{끝 x} {bottom}Z`로 바닥까지 내려와 닫히는지 본다.
 */
function assertAreaUnder(line, bottom) {
  const runs = runsOf(line.path);
  const pieces = piecesOf(line.area);
  const x = (point) => point.split(" ")[0];
  assert.equal(pieces.length, runs.length, line.area);
  runs.forEach((run, k) => {
    assert.deepEqual(pieces[k], [`${x(run[0])} ${bottom}`, ...run, `${x(run.at(-1))} ${bottom}`]);
  });
}

test("sparkline: area는 첫 점 x의 바닥에서 올라가 선을 지나 끝 점 x의 바닥으로 내려와 닫힌다", () => {
  // x = 위치 × 40 / 3, y = 1 + (10 − v) / 15 × 20. 바닥은 height 22
  const line = sparkline([null, 0, 10, -5], BOX);
  assert.equal(line.path, "M13.3 14.3L26.7 1L40 21");
  assert.equal(line.area, "M13.3 22L13.3 14.3L26.7 1L40 21L40 22Z");
  assertAreaUnder(line, 22);
});

test("sparkline: 빈 자리로 나뉜 선은 area도 조각마다 따로 바닥까지 닫힌다", () => {
  const line = sparkline([0, 5, null, 3, 4], BOX);
  assert.equal(line.path, "M0 21L10 1M30 9L40 5");
  assertAreaUnder(line, 22);
  assert.equal(line.area.match(/M/g).length, 2);
  assert.equal(line.area.match(/Z/g).length, 2);
});

test("sparkline: area 바닥은 height다. 기본 48, 카드 그래프 높이 54", () => {
  const values = [null, 0, 10, -5];
  assertAreaUnder(sparkline(values), 48);
  assertAreaUnder(sparkline(values, { height: 54 }), 54);
});

// ---------- 작은 그래프의 세로 범위 지정 (F-14 낙폭 그래프, #60) ----------

test("sparkline: domain을 주면 그 범위로 y를 잡는다 (위 끝은 pad, 아래 끝은 height − pad)", () => {
  // [−100, 0]: y = 1 + (0 − v) / 100 × 20. −50은 값 범위로는 맨 아래지만 domain에서는 가운데
  const domain = [-100, 0];
  assert.equal(sparkline([0, -50], { ...BOX, domain }).path, "M0 1L40 11");
  const line = sparkline([0, -50, -100], { ...BOX, domain });
  assert.equal(line.path, "M0 1L20 11L40 21");
  assert.equal(line.zeroY, 1);
});

test("sparkline: domain은 값 범위와 상관없이 쓴다 (값이 범위의 일부만 차지해도)", () => {
  // 값만 보면 [−20, 0]이라 −20이 맨 아래(21)지만, domain [−100, 0]에서는 위쪽 5에 놓인다
  const line = sparkline([-10, -20], { ...BOX, domain: [-100, 0] });
  assert.equal(line.path, "M0 3L40 5");
  assert.equal(line.zeroY, 1);
  assert.equal(line.area, "M0 22L0 3L40 5L40 22Z");
});

test("sparkline: 여러 선에 같은 domain을 주면 같은 값은 같은 y (공통 축)", () => {
  const box = { width: 30, height: 300, pad: 0, domain: [-50, 0] };
  const a = sparkline([0, -10, -50, -25], box);
  const b = sparkline([null, -10, -24.9, -25], box);
  assert.equal(a.path, "M0 0L10 60L20 300L30 150");
  assert.equal(b.path, "M10 60L20 149.4L30 150");
});

test("sparkline: domain null은 주지 않은 것과 같다 (카드 그래프)", () => {
  const values = [null, 0, 10, -5];
  assert.deepEqual(sparkline(values, { ...BOX, domain: null }), sparkline(values, BOX));
});

// ---------- CSV 옵션 (F-16, 이슈 #69): 투자 통화 두 열 빼기, 조건 한 줄, 날마다 평가금 블록 ----------
// buysCsv(results, investCurrency,
//   { invest = true, head = null, daily = null, includeFx = true } = {})
// 옵션을 풀어 부르는 일(종목 고르기, 조건 한 줄 글, 파일 이름)은 buysdata.js csvFile이 한다.
// includeFx(F-24, false면 환율 변동 제외 표시)는 아래 "날마다 머리의 환율 변동 제외 표시"에서 본다.

const BOM = "﻿";
const CSV_TITLE =
  "종목,통화,회차,날짜,종가,환율,산 수량,누적 수량,누적 평단가,원화 평단가,누적 투자금(KRW)";
const CSV_TITLE_ASSET = "종목,통화,회차,날짜,종가,환율,산 수량,누적 수량,누적 평단가";
/** RESULTS(QQQ 두 줄, 005930.KS 한 줄)의 매수 줄. */
const CSV_ROWS = [
  "QQQ,USD,1,2026-01-01,11,1300.5,1.5,1.5,10.25,13330,20000",
  "QQQ,USD,2,2026-01-02,12,1300.5,1.5,3,10.25,13330,40000",
  "005930.KS,KRW,1,2026-01-01,76325,1,1.5,1.5,10.25,13330,20000",
];
/** 같은 줄에서 투자 통화 두 열(원화 평단가, 누적 투자금)을 뺀 것. */
const CSV_ROWS_ASSET = [
  "QQQ,USD,1,2026-01-01,11,1300.5,1.5,1.5,10.25",
  "QQQ,USD,2,2026-01-02,12,1300.5,1.5,3,10.25",
  "005930.KS,KRW,1,2026-01-01,76325,1,1.5,1.5,10.25",
];

/** 날마다 평가금 (상세 설계 4절 daily 모양). 값은 칸 모양을 보려고 손으로 정했다. */
const DAILY = {
  QQQ: {
    dates: ["2026-01-01", "2026-01-02", "2026-01-05"],
    value: [20000, 41000, 39500.5],
    invested: [20000, 40000, 40000],
    return_pct: [0, 2.5, -1.25],
  },
  "005930.KS": {
    dates: ["2026-01-01", "2026-01-02"],
    value: [20000, 20400],
    invested: [20000, 20000],
    return_pct: [0, 2],
  },
};
const DAILY_TITLE = "날짜,종목,평가금(KRW),투자금(KRW),수익률(%)";
const DAILY_QQQ = [
  "2026-01-01,QQQ,20000,20000,0",
  "2026-01-02,QQQ,41000,40000,2.5",
  "2026-01-05,QQQ,39500.5,40000,-1.25",
];
const DAILY_KS = ["2026-01-01,005930.KS,20000,20000,0", "2026-01-02,005930.KS,20400,20000,2"];

/** 줄들을 CSV 파일 글로: BOM, CRLF로 잇고 끝에도 CRLF. */
const csvText = (lines) => `${BOM}${lines.join("\r\n")}\r\n`;

test("BUY_COLUMNS: 투자 통화로 적는 두 열(avg_cost_invest·invested)만 invest: true", () => {
  assert.deepEqual(
    BUY_COLUMNS.filter((column) => column.invest === true).map((column) => column.key),
    ["avg_cost_invest", "invested"],
  );
  for (const column of BUY_COLUMNS.filter((c) => c.invest !== true)) {
    assert.equal("invest" in column, false, `${column.key} 열에는 invest가 없다`);
  }
});

test("buysCsv: 셋째 인자 없이 부르면 지금 파일과 글자 그대로 (BOM, 머리, 줄, CRLF)", () => {
  assert.equal(buysCsv(RESULTS, "KRW"), csvText([CSV_TITLE, ...CSV_ROWS]));
});

const CSV_SAME_AS_DEFAULT = [
  { id: "빈 옵션", options: {} },
  { id: "기본값을 그대로 적은 옵션", options: { invest: true, head: null, daily: null } },
  { id: "head·daily만 null인 옵션", options: { head: null, daily: null } },
  { id: "includeFx true만 있는 옵션", options: { includeFx: true } },
  {
    id: "includeFx까지 기본값을 모두 적은 옵션",
    options: { invest: true, head: null, daily: null, includeFx: true },
  },
];

for (const { id, options } of CSV_SAME_AS_DEFAULT) {
  test(`buysCsv: ${id}은 옵션 없이 부른 것과 같다`, () => {
    assert.equal(buysCsv(RESULTS, "KRW", options), buysCsv(RESULTS, "KRW"));
  });
}

test("buysCsv: invest false면 머리와 줄에서 투자 통화 두 열이 빠진다", () => {
  assert.equal(
    buysCsv(RESULTS, "KRW", { invest: false }),
    csvText([CSV_TITLE_ASSET, ...CSV_ROWS_ASSET]),
  );
});

test("buysCsv: invest false면 달러 투자의 '달러 평단가'·'누적 투자금(USD)'도 없다", () => {
  const text = buysCsv(RESULTS, "USD", { invest: false });
  assert.equal(text, csvText([CSV_TITLE_ASSET, ...CSV_ROWS_ASSET]));
  assert.equal(text.includes("달러 평단가"), false);
  assert.equal(text.includes("누적 투자금"), false);
});

test("buysCsv: head를 주면 BOM 바로 뒤 첫 줄이 그 글 한 칸, 둘째 줄이 머리", () => {
  const head = "2개 종목 · 매월 1일 200만원 · 5년";
  const text = buysCsv(RESULTS, "KRW", { head });
  assert.ok(text.startsWith(`${BOM}${head}\r\n${CSV_TITLE}\r\n`));
  assert.equal(text, csvText([head, CSV_TITLE, ...CSV_ROWS]));
});

test("buysCsv: head에 쉼표가 있으면 따옴표로 싸고, 안의 따옴표는 두 번 쓴다", () => {
  const comma = "평가 2026-11-23 종가, 환율 1,344.16원";
  assert.equal(
    buysCsv(RESULTS, "KRW", { head: comma }),
    csvText([`"${comma}"`, CSV_TITLE, ...CSV_ROWS]),
  );
  const quoted = buysCsv(RESULTS, "KRW", { head: '조건 "QLD", 5년' });
  assert.ok(quoted.startsWith(`${BOM}"조건 ""QLD"", 5년"\r\n${CSV_TITLE}\r\n`));
});

test("buysCsv: daily를 주면 매수 줄 뒤 빈 줄 하나, 날마다 머리, 결과 순서로 종목마다 줄", () => {
  assert.equal(
    buysCsv(RESULTS, "KRW", { daily: DAILY }),
    csvText([CSV_TITLE, ...CSV_ROWS, "", DAILY_TITLE, ...DAILY_QQQ, ...DAILY_KS]),
  );
});

test("buysCsv: 날마다 블록 앞 빈 줄은 CRLF만이고 하나뿐, 파일은 CRLF 하나로 끝난다", () => {
  const text = buysCsv(RESULTS, "KRW", { daily: DAILY });
  assert.ok(text.includes(`${CSV_ROWS.at(-1)}\r\n\r\n${DAILY_TITLE}\r\n`));
  assert.equal(text.includes("\r\n\r\n\r\n"), false);
  assert.ok(text.endsWith(`${DAILY_KS.at(-1)}\r\n`));
  assert.equal(text.endsWith("\r\n\r\n"), false);
  assert.equal(text.replaceAll("\r\n", "").includes("\n"), false);
});

test("buysCsv: 날마다 머리의 통화는 investCurrency", () => {
  const lines = buysCsv(RESULTS, "USD", { daily: DAILY }).slice(1).split("\r\n");
  const gap = lines.indexOf("");
  assert.ok(gap > 0, "빈 줄이 없다");
  assert.equal(lines[gap + 1], "날짜,종목,평가금(USD),투자금(USD),수익률(%)");
});

test("buysCsv: 날마다 줄은 daily 키 순서가 아니라 results 순서", () => {
  const reversed = { "005930.KS": DAILY["005930.KS"], QQQ: DAILY.QQQ };
  assert.equal(
    buysCsv(RESULTS, "KRW", { daily: reversed }),
    csvText([CSV_TITLE, ...CSV_ROWS, "", DAILY_TITLE, ...DAILY_QQQ, ...DAILY_KS]),
  );
  const flipped = [RESULTS[1], RESULTS[0]];
  assert.ok(
    buysCsv(flipped, "KRW", { daily: DAILY }).endsWith(
      `${["", DAILY_TITLE, ...DAILY_KS, ...DAILY_QQQ].join("\r\n")}\r\n`,
    ),
  );
});

test("buysCsv: daily에 없는 종목은 건너뛰고, results에 없는 종목의 daily는 쓰지 않는다", () => {
  assert.equal(
    buysCsv(RESULTS, "KRW", { daily: { "005930.KS": DAILY["005930.KS"] } }),
    csvText([CSV_TITLE, ...CSV_ROWS, "", DAILY_TITLE, ...DAILY_KS]),
  );
  assert.equal(
    buysCsv([RESULTS[0]], "KRW", { daily: DAILY }),
    csvText([CSV_TITLE, ...CSV_ROWS.slice(0, 2), "", DAILY_TITLE, ...DAILY_QQQ]),
  );
});

test("buysCsv: head·invest false·daily를 같이 주면 조건 줄, 줄인 머리, 매수 줄, 빈 줄, 날마다", () => {
  const head = "2개 종목 · 매월 1일 200만원 · 5년, 환율 1,344.16원";
  assert.equal(
    buysCsv(RESULTS, "KRW", { invest: false, head, daily: DAILY }),
    csvText([
      `"${head}"`,
      CSV_TITLE_ASSET,
      ...CSV_ROWS_ASSET,
      "",
      DAILY_TITLE,
      ...DAILY_QQQ,
      ...DAILY_KS,
    ]),
  );
});

test("buysCsv: 옵션을 줘도 UTF-8 BOM(EF BB BF)은 맨 앞 하나뿐이다", () => {
  const text = buysCsv(RESULTS, "KRW", { invest: false, head: "조건", daily: DAILY });
  assert.ok(text.startsWith(`${BOM}조건\r\n`));
  const bytes = new TextEncoder().encode(text);
  assert.deepEqual([...bytes.slice(0, 3)], [0xef, 0xbb, 0xbf]);
  assert.equal(text.indexOf(BOM, 1), -1);
});

// ---------- 날마다 머리의 환율 변동 제외 표시 (F-24, PR #90 리뷰 참고 2, 결정 보드 d101) ----------
// includeFx가 false이고 daily가 있으면 날마다 머리의 평가금·수익률 두 칸에 ", 환율 변동 제외"를
// 붙인다 (쉼표가 있어 따옴표로 싼다). 투자금은 넣은 돈이라 그대로이고 다른 줄은 바뀌지 않는다. 조건
// 한 줄을 끈 파일에서도 환율 변동을 뺐는지 알 수 있게 하려는 것이다 (결정 보드 d82 (7)을 바꿈).
// 옵션 이름과 기본값(includeFx = true)은 같은 뜻의 results.js afterTax, analysisdata.js
// profitIntro·profitNotes 옵션과 같다.

const DAILY_TITLE_FX_OFF =
  '날짜,종목,"평가금(KRW, 환율 변동 제외)",투자금(KRW),"수익률(%, 환율 변동 제외)"';

test("buysCsv: includeFx false와 daily를 주면 날마다 머리의 평가금·수익률에 ', 환율 변동 제외'", () => {
  assert.equal(
    buysCsv(RESULTS, "KRW", { daily: DAILY, includeFx: false }),
    csvText([CSV_TITLE, ...CSV_ROWS, "", DAILY_TITLE_FX_OFF, ...DAILY_QQQ, ...DAILY_KS]),
  );
});

test("buysCsv: includeFx false 날마다 머리의 통화도 investCurrency (달러 투자면 USD)", () => {
  const text = buysCsv(RESULTS, "USD", { daily: DAILY, includeFx: false });
  const lines = text.slice(1).split("\r\n");
  const gap = lines.indexOf("");
  assert.ok(gap > 0, "빈 줄이 없다");
  assert.equal(
    lines[gap + 1],
    '날짜,종목,"평가금(USD, 환율 변동 제외)",투자금(USD),"수익률(%, 환율 변동 제외)"',
  );
});

test("buysCsv: includeFx false는 날마다 머리만 바꾸고 조건 줄·매수 머리·매수 줄·날마다 줄은 그대로", () => {
  const head = "2개 종목 · 매월 1일 200만원 · 5년 · 환율 제외, 평균 매수 환율로 평가";
  assert.equal(
    buysCsv(RESULTS, "KRW", { invest: false, head, daily: DAILY, includeFx: false }),
    csvText([
      `"${head}"`,
      CSV_TITLE_ASSET,
      ...CSV_ROWS_ASSET,
      "",
      DAILY_TITLE_FX_OFF,
      ...DAILY_QQQ,
      ...DAILY_KS,
    ]),
  );
});

test("buysCsv: includeFx를 true로 주면 daily가 있어도 날마다 머리는 지금 그대로", () => {
  assert.equal(
    buysCsv(RESULTS, "KRW", { daily: DAILY, includeFx: true }),
    csvText([CSV_TITLE, ...CSV_ROWS, "", DAILY_TITLE, ...DAILY_QQQ, ...DAILY_KS]),
  );
});

/** includeFx false를 줬지만 날마다 블록이 없는 옵션과, 옵션 없이 부른 파일의 줄 (위에서 본 글). */
const FX_OFF_NO_DAILY_CASES = [
  { id: "includeFx false만", options: { includeFx: false }, want: [CSV_TITLE, ...CSV_ROWS] },
  {
    id: "daily null",
    options: { includeFx: false, daily: null },
    want: [CSV_TITLE, ...CSV_ROWS],
  },
  {
    id: "조건 한 줄·invest false와 같이",
    options: { includeFx: false, invest: false, head: "조건" },
    want: ["조건", CSV_TITLE_ASSET, ...CSV_ROWS_ASSET],
  },
];

for (const { id, options, want } of FX_OFF_NO_DAILY_CASES) {
  test(`buysCsv: includeFx false여도 daily가 없으면 includeFx 없이 부른 파일과 같다 - ${id}`, () => {
    const text = buysCsv(RESULTS, "KRW", options);
    assert.equal(text, csvText(want));
    assert.equal(text.includes("환율 변동 제외"), false);
  });
}

// ---------- 가격 눈금 (strategydata.js에서 옮겨 내보냄, 이슈 #69) ----------
// priceTicks(lo, hi, unit, { steps = [1, 2, 5], max = 4 } = {}): [lo, hi] 안의 step 배수를 큰 값부터.
// step은 steps × 10^k 가운데 배수 개수가 max 이하가 되는 가장 작은 값이고 unit보다 작지 않다.

const TICK_DEFAULT_CASES = [
  {
    // 9-8 매수일 바꿔 보기 값 범위 37.5742 ~ 38.2687에 위아래 10% 여백 (strategydata.js anchorChart)
    id: "9-8 며칠에 그래프 범위는 0.2 간격 4개 ($38.20 … $37.60)",
    args: [37.5047, 38.3382, 0.01],
    want: [38.2, 38, 37.8, 37.6],
  },
  {
    id: "원 단위(unit 1) 76,000 ~ 77,000은 500 간격 3개",
    args: [76_000, 77_000, 1],
    want: [77_000, 76_500, 76_000],
  },
  {
    id: "간격은 unit보다 작아지지 않는다 (0.01)",
    args: [37.97, 37.98, 0.01],
    want: [37.98, 37.97],
  },
  {
    id: "1보다 작은 가격(unit 0.0001)은 0.005 간격",
    args: [0.4512, 0.463, 0.0001],
    want: [0.46, 0.455],
  },
  { id: "0 ~ 817은 500 간격 2개", args: [0, 817, 0.01], want: [500, 0] },
];

for (const { id, args, want } of TICK_DEFAULT_CASES) {
  test(`priceTicks 기본값({1, 2, 5} × 10^k, 4개 이하): ${id}`, () => {
    assert.deepEqual(priceTicks(...args), want);
    assert.deepEqual(priceTicks(...args, {}), want);
    assert.deepEqual(priceTicks(...args, { steps: [1, 2, 5], max: 4 }), want);
  });
}

/** 매수 내역 평단가 그래프의 세로 눈금 옵션 (buysdata.js avgCostChart). */
const TICK_WIDE = { steps: [1, 2, 2.5, 5], max: 5 };

const TICK_WIDE_CASES = [
  { id: "0 ~ 817은 200 간격 5개", args: [0, 817, 0.01], want: [800, 600, 400, 200, 0] },
  {
    id: "9-8 QLD 평단가 그래프 범위 0 ~ 109.593(99.63 × 1.1)은 25 간격 5개",
    args: [0, 109.593, 0.01],
    want: [100, 75, 50, 25, 0],
  },
  {
    // 이슈 #69 명세의 예는 [75, 50, 25, 0]인데, 같은 명세의 규칙(배수가 5개 이하인 가장 작은 간격)으로는
    // 25보다 작은 20이 먼저 맞는다 (0·20·40·60 네 개). 규칙을 따랐다. 예가 맞다면 규칙을 다시 정해야 한다
    id: "0 ~ 79.1은 20 간격 4개 (25보다 작은 20이 먼저 맞는다)",
    args: [0, 79.1, 0.01],
    want: [60, 40, 20, 0],
  },
  {
    id: "원 단위 0 ~ 220,000은 50,000 간격 5개",
    args: [0, 220_000, 1],
    want: [200_000, 150_000, 100_000, 50_000, 0],
  },
  { id: "0 ~ 12.1은 2.5 간격 5개", args: [0, 12.1, 0.01], want: [10, 7.5, 5, 2.5, 0] },
  { id: "0 ~ 1.65는 0.5 간격 4개", args: [0, 1.65, 0.01], want: [1.5, 1, 0.5, 0] },
];

for (const { id, args, want } of TICK_WIDE_CASES) {
  test(`priceTicks steps [1, 2, 2.5, 5]·max 5: ${id}`, () => {
    assert.deepEqual(priceTicks(...args, TICK_WIDE), want);
  });
}

test("priceTicks: max만 5로 늘리면 {1, 2, 5} 가운데서 고른다 (0 ~ 109.593은 50 간격)", () => {
  assert.deepEqual(priceTicks(0, 109.593, 0.01, { max: 5 }), [100, 50, 0]);
});

test("priceTicks: steps만 바꾸면 4개 이하로 고른다 (0 ~ 109.593은 50 간격)", () => {
  assert.deepEqual(priceTicks(0, 109.593, 0.01, { steps: [1, 2, 2.5, 5] }), [100, 50, 0]);
});

test("priceTicks: 값은 큰 것부터이고 모두 [lo, hi] 안, 개수는 max 이하", () => {
  const ranges = [
    [37.5047, 38.3382, 0.01],
    [0, 109.593, 0.01],
    [76_000, 77_000, 1],
  ];
  for (const [lo, hi, unit] of ranges) {
    for (const options of [undefined, TICK_WIDE]) {
      const ticks = priceTicks(lo, hi, unit, options);
      assert.ok(ticks.length >= 1 && ticks.length <= (options?.max ?? 4), `${ticks}`);
      assert.deepEqual(
        ticks,
        [...ticks].sort((a, b) => b - a),
      );
      assert.ok(ticks.every((v) => v >= lo && v <= hi));
    }
  }
});
