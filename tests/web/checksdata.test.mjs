// web/checksdata.js 데이터 점검 상자(F-22 3/3, 이슈 #102)의 DOM 없는 부분: 상자 색, 줄 글(굵은 머리와
// 나머지), 노랑 상자 끝 줄, [외 N건] 버튼 글. node --test로 돈다. 함수 이름·반환 모양은 이슈 #102의
// 설계 메모(architect)가 이슈보다 우선이고, 줄 글은 이슈 본문 "Claude가 정한 것"의 틀 그대로다.
//   checkAlert(data) → null | { tone: "warn" | "info", lines: [{ head, rest }], shown: 3, foot }
//   moreText(hidden, open) → "외 5건 더 보기" | "접기"
// 내부 함수(checkTone·checkLines·crossLine·drawdownNote 등)는 내보내지 않아 checkAlert를 거쳐 본다.
// 절 순서는 설계 메모 "테스트를 둘 곳"의 사례 1~11이다.
// 응답은 테스트 안의 작은 객체로, results의 symbol·currency·summary.max_drawdown과 checks만 담는다.
// 숫자 출처
// - 교차 확인과 그날 등락(moves): 9-8 조건(2021-11-25 ~ 2026-11-24, 매월 1일 200만원)의 #101 응답이고
//   tests/test_api.py QLD_CHECKS·TQQQ_2026_11_20·MOVES_2026_11_20·SOXL_BASE_MISSING과 같다. QLD는
//   계산 규칙 8-5 표 "응답 (1자리)" 열이고, 2026-11-20 005930.KS 등락(−7.0)은 8-5 표 아래 글이다.
// - 평가금 최대 낙폭 날짜: QQQ·QLD·TQQQ·SOXL 모두 2026-11-20이다 (QLD는 expected.json v2.metrics).
// - 의심 항목(분할·병합·어긋남·빈 구간·같은 값)과 SOXX 값은 이슈 #102 줄 글 틀의 예이거나 시험용
//   값이다. fixture에는 의심 항목도 SOXX도 없다 (8-5).
import assert from "node:assert/strict";
import { test } from "node:test";

import { CHECK_FOOT, CHECK_SHOWN, checkAlert, moreText } from "../../web/checksdata.js";

const MINUS = "−"; // U+2212 (format.js MINUS)

// ---------- 응답 만들기 ----------

/** 평가금 최대 낙폭 날짜: 9-8 조건에서 QQQ·QLD·TQQQ·SOXL 모두 이날이다. */
const MDD_DAY = "2026-11-20";
/** 교차 확인 날이 아닌 날. 최대 낙폭 날짜를 옮길 때 쓴다. */
const OTHER_DAY = "2022-12-28";

/**
 * 응답 results 한 줄. checksdata.js가 읽는 symbol·currency·summary.max_drawdown만 채운다 (pct는 읽지
 * 않는 값). ddDate가 null이면 낙폭이 없는 결과다 (max_drawdown null, 결정 d25).
 */
function result(symbol, ddDate = MDD_DAY, currency = "USD") {
  return {
    symbol,
    currency,
    summary: { max_drawdown: ddDate ? { date: ddDate, pct: -40 } : null },
  };
}

/**
 * checks.items의 하루 항목 (split·mismatch·cross_check, 상세 설계 4절 kind별 칸). vs는 기초 ETF와 맞춰
 * 본 [base, leverage, expected_pct, diff_pp]이고, 맞춰 보지 못했으면 넷 다 null이다.
 */
function dayCheck(kind, symbol, date, pct, split = null, vs = [null, null, null, null]) {
  const [base, leverage, expected, diff] = vs;
  return { kind, symbol, date, pct, split, base, leverage, expected_pct: expected, diff_pp: diff };
}

/** 교차 확인 하나. values는 1자리 [pct, expected_pct, diff_pp] (test_api.py _cross_check와 같은 모양). */
function cross(symbol, date, values, leverage = 2, base = "QQQ") {
  const [pct, expected, diff] = values;
  return dayCheck("cross_check", symbol, date, pct, null, [base, leverage, expected, diff]);
}

/** 구간 항목 (gap·flat). gap의 price는 null이고, flat의 price는 그 종가(종목 통화)다. */
function rangeCheck(kind, symbol, start, end, days, price = null) {
  return { kind, symbol, start, end, days, price };
}

/** 맞춰 보지 못함. through는 기초 ETF의 마지막 날이고, 아예 받지 못했으면 null이다. */
function baseMissing(symbol, base, through = null) {
  return { kind: "base_missing", symbol, base, through };
}

/** /api/backtest 응답 (checksdata.js가 읽는 results·checks만). 테스트끼리 나눠 쓰지 않게 떠서 준다. */
function data(results, items, moves = {}) {
  return structuredClone({ results, checks: { items, moves } });
}

const heads = (alert) => alert.lines.map((line) => line.head);

/** 그날 교차 확인 줄. 없으면 그 자리에서 실패한다. */
function lineOn(alert, day) {
  const head = `${day} 하루 등락이 큽니다.`;
  const line = alert.lines.find((l) => l.head === head);
  assert.ok(line, `"${head}" 줄이 없다: ${JSON.stringify(heads(alert))}`);
  return line;
}

// ---------- 9-8 조건 응답의 점검 값 (#101) ----------

/** QLD 교차 확인: 날짜 → [pct, expected_pct, diff_pp], 최근 날짜부터 (8-5 표 "응답 (1자리)" 열). */
const QLD_CHECKS = {
  "2026-11-23": [13.2, 14.0, 0.8],
  "2026-11-20": [-10.9, -11.3, 0.5],
  "2026-11-05": [-12.7, -13.0, 0.2],
  "2025-04-09": [23.5, 24.0, 0.5],
  "2025-04-04": [-12.2, -12.4, 0.2],
  "2025-04-03": [-10.7, -10.7, 0.0],
  "2022-11-10": [14.8, 14.8, 0.0],
  "2022-09-13": [-11.0, -11.0, 0.0],
};
/** TQQQ 교차 확인 (배수 3, QLD와 같은 8일). 2026-11-20은 test_api.py TQQQ_2026_11_20이다. */
const TQQQ_CHECKS = {
  "2026-11-23": [19.2, 21.0, 1.8],
  "2026-11-20": [-15.9, -17.0, 1.1],
  "2026-11-05": [-18.9, -19.5, 0.6],
  "2025-04-09": [35.2, 36.0, 0.8],
  "2025-04-04": [-18.3, -18.6, 0.3],
  "2025-04-03": [-16.1, -16.1, 0.0],
  "2022-11-10": [21.9, 22.1, 0.3],
  "2022-09-13": [-16.5, -16.5, 0.0],
};
const CHECK_DAYS = Object.keys(QLD_CHECKS);
/** moves의 QQQ·SOXL 자기 등락 (CHECK_DAYS 순서). QQQ 2025-04-03 −5.4는 test_api.py와 같다. */
const QQQ_MOVES = [7.0, -5.7, -6.5, 12.0, -6.2, -5.4, 7.4, -5.5];
const SOXL_MOVES = [39.9, -31.8, -38.7, 54.8, -23.5, -29.8, 30.7, -18.2];
/** 날짜 → 종목 → 그날 자기 등락. QLD·TQQQ는 기초 ETF와 같은 날 거래해서 교차 확인 pct와 같다. */
const MOVE_OF = Object.fromEntries(
  CHECK_DAYS.map((day, i) => [
    day,
    { QQQ: QQQ_MOVES[i], QLD: QLD_CHECKS[day][0], TQQQ: TQQQ_CHECKS[day][0], SOXL: SOXL_MOVES[i] },
  ]),
);

/** symbols(결과 순서)의 moves: 교차 확인 날짜(최근부터)마다 { 종목: 그날 등락 }. */
function movesOf(symbols, days = CHECK_DAYS) {
  return Object.fromEntries(
    days.map((day) => [day, Object.fromEntries(symbols.map((s) => [s, MOVE_OF[day][s]]))]),
  );
}

/** QLD 교차 확인 items (서버 순서: 최근 날짜부터). */
const qldCross = (days = CHECK_DAYS) => days.map((day) => cross("QLD", day, QLD_CHECKS[day]));

/** QLD·TQQQ 교차 확인 items. 같은 날은 결과 순서(QLD 다음 TQQQ)다 (8-4). */
const qldTqqqCross = () =>
  CHECK_DAYS.flatMap((day) => [
    cross("QLD", day, QLD_CHECKS[day]),
    cross("TQQQ", day, TQQQ_CHECKS[day], 3),
  ]);

/** 사례 1: QLD 한 종목 9-8 (상세 설계 4절 응답 예). 의심 항목 없이 교차 확인 8개뿐이다. */
const qldOnly = () => data([result("QLD")], qldCross(), movesOf(["QLD"]));

/** 사례 2·4: QQQ·QLD. 교차 확인은 짝 표 종목 QLD뿐이고 moves는 두 종목이다. 인자는 최대 낙폭 날짜. */
const qqqQld = (qqqDd = MDD_DAY, qldDd = MDD_DAY) =>
  data([result("QQQ", qqqDd), result("QLD", qldDd)], qldCross(), movesOf(["QQQ", "QLD"]));

const FOUR = ["QQQ", "QLD", "TQQQ", "SOXL"];
/** 사례 3: 4종목. SOXX를 받지 못해 SOXL 못 맞춤이 맨 앞이고, 그 뒤 QLD·TQQQ 교차 확인 16개다. */
const fourSymbols = () =>
  data(
    FOUR.map((symbol) => result(symbol)),
    [baseMissing("SOXL", "SOXX"), ...qldTqqqCross()],
    movesOf(FOUR),
  );

/** 9-8 교차 확인 8일의 줄 머리 (서버 순서: 최근 날짜부터, 날짜마다 한 줄). */
const QLD_HEADS = [
  "2026-11-23 하루 등락이 큽니다.",
  "2026-11-20 하루 등락이 큽니다.",
  "2026-11-05 하루 등락이 큽니다.",
  "2025-04-09 하루 등락이 큽니다.",
  "2025-04-04 하루 등락이 큽니다.",
  "2025-04-03 하루 등락이 큽니다.",
  "2022-11-10 하루 등락이 큽니다.",
  "2022-09-13 하루 등락이 큽니다.",
];

/** 교차 확인 줄 나머지의 끝 문장 (최대 낙폭 문장 앞). */
const CROSS_TAIL = "데이터 오류보다는 시장 전체가 움직인 날로 보입니다.";
/** 결과 모두가 그날 최대 낙폭일 때의 문장 (이름 없음). */
const DD_ALL = "평가금 최대 낙폭이 이날 찍힙니다.";

// ---------- 사례 1: QLD 한 종목 9-8 ----------

test("checkAlert: QLD 9-8 (교차 확인 8개) → 파랑, 끝 줄 없음, 8줄 중 3줄이 보이고 5줄이 남는다", () => {
  const alert = checkAlert(qldOnly());
  assert.equal(alert.tone, "info");
  assert.equal(alert.foot, null);
  assert.equal(alert.lines.length, 8);
  assert.equal(alert.shown, 3);
  assert.equal(alert.lines.length - alert.shown, 5);
});

test("checkAlert: QLD 9-8 → 처음 세 줄 머리는 2026-11-23·11-20·11-05의 '… 하루 등락이 큽니다.'", () => {
  assert.deepEqual(heads(checkAlert(qldOnly())).slice(0, 3), [
    "2026-11-23 하루 등락이 큽니다.",
    "2026-11-20 하루 등락이 큽니다.",
    "2026-11-05 하루 등락이 큽니다.",
  ]);
});

test("checkAlert: QLD 9-8 → 줄은 서버 순서(최근 날짜부터) 그대로이고 교차 확인은 날짜마다 한 줄", () => {
  assert.deepEqual(heads(checkAlert(qldOnly())), QLD_HEADS);
});

test("checkAlert: QLD 9-8 → 2026-11-20 줄 나머지는 이슈 글 그대로 (최대 낙폭 문장으로 끝난다)", () => {
  assert.equal(
    lineOn(checkAlert(qldOnly()), "2026-11-20").rest,
    `QLD ${MINUS}10.9%. 교차 확인: QLD(${MINUS}10.9%)가 QQQ의 2배(${MINUS}11.3%)와 0.5%p 차이로 ` +
      "맞아서, 데이터 오류보다는 시장 전체가 움직인 날로 보입니다. 평가금 최대 낙폭이 이날 찍힙니다.",
  );
});

test("checkAlert: QLD 9-8 → 2026-11-23 줄에는 최대 낙폭 문장이 없다 (오른 날은 + 기호)", () => {
  const rest = lineOn(checkAlert(qldOnly()), "2026-11-23").rest;
  assert.ok(!rest.includes("최대 낙폭"), rest);
  assert.equal(
    rest,
    "QLD +13.2%. 교차 확인: QLD(+13.2%)가 QQQ의 2배(+14.0%)와 0.8%p 차이로 맞아서, " + CROSS_TAIL,
  );
});

test("checkAlert: QLD 9-8 → 차이가 0이면 '0.0%p'로 쓴다 (2022-11-10 줄)", () => {
  assert.equal(
    lineOn(checkAlert(qldOnly()), "2022-11-10").rest,
    "QLD +14.8%. 교차 확인: QLD(+14.8%)가 QQQ의 2배(+14.8%)와 0.0%p 차이로 맞아서, " + CROSS_TAIL,
  );
});

// ---------- 사례 2: QQQ·QLD ----------

test("checkAlert: QQQ·QLD (둘 다 낙폭 11-20) → 11-20 줄은 두 종목 등락으로 시작, 이름 없는 문장으로 끝", () => {
  const rest = lineOn(checkAlert(qqqQld()), "2026-11-20").rest;
  assert.ok(rest.startsWith(`QQQ ${MINUS}5.7%, QLD ${MINUS}10.9%.`), rest);
  assert.ok(rest.endsWith("보입니다. 평가금 최대 낙폭이 이날 찍힙니다."), rest);
});

test("checkAlert: QQQ·QLD (최대 낙폭이 교차 확인 날이 아님) → 이슈의 교차 확인 틀 그대로, 낙폭 문장 없음", () => {
  const alert = checkAlert(qqqQld(OTHER_DAY, OTHER_DAY));
  assert.equal(
    lineOn(alert, "2026-11-20").rest,
    `QQQ ${MINUS}5.7%, QLD ${MINUS}10.9%. 교차 확인: QLD(${MINUS}10.9%)가 QQQ의 2배(${MINUS}11.3%)와 ` +
      "0.5%p 차이로 맞아서, 데이터 오류보다는 시장 전체가 움직인 날로 보입니다.",
  );
  for (const line of alert.lines) assert.ok(!line.rest.includes("최대 낙폭"), line.head);
});

test("checkAlert: 그날 쉰 결과(moves에 없음)는 등락에서 빠지고, 낙폭 문장의 '결과 모두'에는 센다", () => {
  // 한국 휴장일에 미국이 급락한 날: 005930.KS는 그날 moves 줄에 없다 (상세 설계 4절 moves)
  const results = [result("QQQ"), result("QLD"), result("005930.KS", OTHER_DAY, "KRW")];
  const alert = checkAlert(data(results, qldCross(), movesOf(["QQQ", "QLD"])));
  assert.equal(
    lineOn(alert, "2026-11-20").rest,
    `QQQ ${MINUS}5.7%, QLD ${MINUS}10.9%. 교차 확인: QLD(${MINUS}10.9%)가 QQQ의 2배(${MINUS}11.3%)와 ` +
      "0.5%p 차이로 맞아서, 데이터 오류보다는 시장 전체가 움직인 날로 보입니다. " +
      "QQQ·QLD 평가금 최대 낙폭이 이날 찍힙니다.",
  );
});

// ---------- 사례 3: 4종목 (QQQ·QLD·TQQQ·SOXL, SOXX 못 받음) ----------

test("checkAlert: 4종목 → 첫 줄은 SOXL 못 맞춤(나머지 없음), 그다음 11-23·11-20 줄, 파랑, 9줄", () => {
  const alert = checkAlert(fourSymbols());
  assert.equal(alert.tone, "info");
  assert.equal(alert.lines.length, 9);
  assert.deepEqual(alert.lines[0], {
    head: "SOXX를 받지 못해 SOXL을 기초 ETF와 맞춰 보지 못했습니다.",
    rest: "",
  });
  assert.equal(alert.lines[1].head, "2026-11-23 하루 등락이 큽니다.");
  assert.equal(alert.lines[2].head, "2026-11-20 하루 등락이 큽니다.");
  assert.deepEqual(heads(alert).slice(1), QLD_HEADS);
});

test("checkAlert: 4종목 → 11-20 줄 나머지에 네 종목 등락과 QLD·TQQQ 교차 확인 둘 (메모 글 그대로)", () => {
  assert.equal(
    lineOn(checkAlert(fourSymbols()), "2026-11-20").rest,
    `QQQ ${MINUS}5.7%, QLD ${MINUS}10.9%, TQQQ ${MINUS}15.9%, SOXL ${MINUS}31.8%. 교차 확인: ` +
      `QLD(${MINUS}10.9%)가 QQQ의 2배(${MINUS}11.3%)와 0.5%p 차이로, ` +
      `TQQQ(${MINUS}15.9%)가 QQQ의 3배(${MINUS}17.0%)와 1.1%p 차이로 맞아서, ` +
      "데이터 오류보다는 시장 전체가 움직인 날로 보입니다. 평가금 최대 낙폭이 이날 찍힙니다.",
  );
});

// ---------- 사례 4: 최대 낙폭이 일부 결과만 그날 ----------

test("checkAlert: QQQ·QLD에서 QQQ만 낙폭 날이 다르면 그날 결과 이름 (11-20은 QLD, 11-05는 QQQ)", () => {
  const alert = checkAlert(qqqQld("2026-11-05", MDD_DAY));
  const rest1120 = lineOn(alert, "2026-11-20").rest;
  assert.ok(rest1120.endsWith("보입니다. QLD 평가금 최대 낙폭이 이날 찍힙니다."), rest1120);
  const rest1105 = lineOn(alert, "2026-11-05").rest;
  assert.ok(rest1105.endsWith("보입니다. QQQ 평가금 최대 낙폭이 이날 찍힙니다."), rest1105);
  const noted = alert.lines.filter((line) => line.rest.includes("최대 낙폭"));
  assert.equal(noted.length, 2);
});

test("checkAlert: QQQ·QLD·TQQQ에서 QLD·TQQQ만 11-20 → 'QLD·TQQQ 평가금 최대 낙폭이 이날 찍힙니다.'", () => {
  const results = [result("QQQ", OTHER_DAY), result("QLD"), result("TQQQ")];
  const alert = checkAlert(data(results, qldTqqqCross(), movesOf(["QQQ", "QLD", "TQQQ"])));
  assert.equal(
    lineOn(alert, "2026-11-20").rest,
    `QQQ ${MINUS}5.7%, QLD ${MINUS}10.9%, TQQQ ${MINUS}15.9%. 교차 확인: ` +
      `QLD(${MINUS}10.9%)가 QQQ의 2배(${MINUS}11.3%)와 0.5%p 차이로, ` +
      `TQQQ(${MINUS}15.9%)가 QQQ의 3배(${MINUS}17.0%)와 1.1%p 차이로 맞아서, ` +
      "데이터 오류보다는 시장 전체가 움직인 날로 보입니다. QLD·TQQQ 평가금 최대 낙폭이 이날 찍힙니다.",
  );
});

test("checkAlert: 최대 낙폭이 null인 결과(낙폭 없음, 결정 d25)는 그날로 치지 않는다", () => {
  const rest = lineOn(checkAlert(qqqQld(null, MDD_DAY)), "2026-11-20").rest;
  assert.ok(rest.endsWith("보입니다. QLD 평가금 최대 낙폭이 이날 찍힙니다."), rest);
});

// ---------- 사례 5: 의심 줄 (분할·병합·어긋남·같은 값·빈 구간) ----------

/** 2:1 분할, 기초 ETF와 맞춰 봄 (이슈 틀의 예). */
const SPLIT_QLD = dayCheck("split", "QLD", "2025-11-20", -50.1, "2:1", ["QQQ", 2, -1.0, 49.1]);
/** 1:10 병합, 기초 ETF 값 없음 (SOXX를 받지 못했다. 시험용 값). */
const MERGE_SOXL = dayCheck("split", "SOXL", "2024-07-01", 899.6, "1:10");
/** 어긋남 (이슈 틀의 예). */
const MISMATCH_QLD = dayCheck("mismatch", "QLD", "2024-05-01", 1.0, null, ["QQQ", 2, 5.2, 4.2]);
/** 같은 값 6거래일, 원화 종가 72,800원 (이슈 틀의 예). */
const FLAT_KS = rangeCheck("flat", "005930.KS", "2024-03-04", "2024-03-11", 6, 72800);
/** 빈 구간: 2017 추석 연휴, 평일 6일 (계산 규칙 8-6). */
const GAP_KS = rangeCheck("gap", "005930.KS", "2017-09-29", "2017-10-10", 6);
const KS = (ddDate = MDD_DAY) => result("005930.KS", ddDate, "KRW");

/**
 * 의심 항목이 다 있는 응답 (QLD·SOXL·005930.KS). items는 서버 순서(8-4)다: 의심(최근 날짜부터, 구간은 끝
 * 날짜) → 못 맞춤 → 교차 확인. 그날 등락은 8-5 표 아래 글의 2026-11-20 값이다.
 */
const suspect = () =>
  data(
    [result("QLD"), result("SOXL"), KS()],
    [
      SPLIT_QLD,
      MERGE_SOXL,
      MISMATCH_QLD,
      FLAT_KS,
      GAP_KS,
      baseMissing("SOXL", "SOXX"),
      cross("QLD", "2026-11-20", QLD_CHECKS["2026-11-20"]),
    ],
    { "2026-11-20": { QLD: -10.9, SOXL: -31.8, "005930.KS": -7.0 } },
  );

/** suspect()의 줄 (이슈 #102 줄 글 틀 그대로). 의심 줄의 날짜는 최대 낙폭 날(11-20)과 다르다. */
const SUSPECT_LINES = [
  {
    id: "2:1 분할 (기초 ETF와 맞춰 봄)",
    head: `2025-11-20 QLD 하루 등락 ${MINUS}50.1%가 2:1 분할 비율과 거의 같습니다.`,
    rest: `분할이 반영되지 않았을 수 있습니다. QQQ의 2배(${MINUS}1.0%)와는 49.1%p 다릅니다.`,
  },
  {
    id: "1:10 병합 (기초 ETF 값 없음)",
    head: "2024-07-01 SOXL 하루 등락 +899.6%가 1:10 병합 비율과 거의 같습니다.",
    rest: "병합이 반영되지 않았을 수 있습니다.",
  },
  {
    id: "어긋남",
    head: "2024-05-01 QLD 하루 등락 +1.0%가 QQQ의 2배(+5.2%)와 4.2%p 다릅니다.",
    rest: "데이터가 틀렸을 수 있습니다.",
  },
  {
    id: "같은 값 (원화 가격)",
    head: "005930.KS 종가가 2024-03-04 ~ 2024-03-11 6거래일 동안 같은 값(72,800원)입니다.",
    rest: "값이 갱신되지 않았을 수 있습니다.",
  },
  {
    id: "빈 구간 (005930.KS는)",
    head: "005930.KS는 2017-09-29 다음 거래일이 2017-10-10입니다.",
    rest: "그사이 평일 6일의 종가가 없습니다.",
  },
  {
    id: "못 맞춤 (SOXL을)",
    head: "SOXX를 받지 못해 SOXL을 기초 ETF와 맞춰 보지 못했습니다.",
    rest: "",
  },
  {
    id: "교차 확인 (의심 줄 뒤)",
    head: "2026-11-20 하루 등락이 큽니다.",
    rest:
      `QLD ${MINUS}10.9%, SOXL ${MINUS}31.8%, 005930.KS ${MINUS}7.0%. ` +
      `교차 확인: QLD(${MINUS}10.9%)가 QQQ의 2배(${MINUS}11.3%)와 0.5%p 차이로 맞아서, ` +
      "데이터 오류보다는 시장 전체가 움직인 날로 보입니다. 평가금 최대 낙폭이 이날 찍힙니다.",
  },
];

test("checkAlert: 의심 항목이 있으면 노랑이고 줄은 서버 순서 (의심 → 못 맞춤 → 교차 확인)", () => {
  const alert = checkAlert(suspect());
  assert.equal(alert.tone, "warn");
  assert.deepEqual(
    heads(alert),
    SUSPECT_LINES.map((line) => line.head),
  );
});

for (const [index, { id, head, rest }] of SUSPECT_LINES.entries()) {
  test(`checkAlert: 의심 응답 ${index + 1}번째 줄은 ${id}의 틀 그대로`, () => {
    assert.deepEqual(checkAlert(suspect()).lines[index], { head, rest });
  });
}

test("checkAlert: 인버스 어긋남 → 배수를 'QQQ의 −3배(+15.6%)'로 쓴다", () => {
  // 시험용 값: SQQQ(QQQ −3배)가 +10.1%인 날 QQQ × −3은 +15.6%
  const item = dayCheck("mismatch", "SQQQ", "2024-04-15", 10.1, null, ["QQQ", -3, 15.6, 5.5]);
  assert.deepEqual(checkAlert(data([result("SQQQ")], [item])).lines, [
    {
      head: `2024-04-15 SQQQ 하루 등락 +10.1%가 QQQ의 ${MINUS}3배(+15.6%)와 5.5%p 다릅니다.`,
      rest: "데이터가 틀렸을 수 있습니다.",
    },
  ]);
});

test("checkAlert: 10:1 분할 → '1'로 시작해도 '1:'이 아니니 병합이 아니라 분할 (계산 규칙 8-3, k = 2~20)", () => {
  // 시험용 값: 10:1 분할이 반영되지 않으면 하루 등락이 −90%쯤이다
  const item = dayCheck("split", "SOXL", "2021-03-02", -90.0, "10:1");
  assert.deepEqual(checkAlert(data([result("SOXL")], [item])).lines, [
    {
      head: `2021-03-02 SOXL 하루 등락 ${MINUS}90.0%가 10:1 분할 비율과 거의 같습니다.`,
      rest: "분할이 반영되지 않았을 수 있습니다.",
    },
  ]);
});

test("checkAlert: SOXL·SOXX 교차 확인 → 받침 있는 코드 뒤는 'SOXL(−31.8%)이'", () => {
  // SOXX × 3 값(−32.7%, 차이 0.9%p)은 시험용 값이다 (fixture에 SOXX가 없다)
  const item = cross("SOXL", "2026-11-20", [-31.8, -32.7, 0.9], 3, "SOXX");
  const alert = checkAlert(data([result("SOXL")], [item], { "2026-11-20": { SOXL: -31.8 } }));
  assert.equal(
    alert.lines[0].rest,
    `SOXL ${MINUS}31.8%. 교차 확인: SOXL(${MINUS}31.8%)이 SOXX의 3배(${MINUS}32.7%)와 ` +
      "0.9%p 차이로 맞아서, 데이터 오류보다는 시장 전체가 움직인 날로 보입니다. " +
      DD_ALL,
  );
});

/** 의심 항목 하나와 교차 확인 하나. 의심 항목이 하나라도 있으면 노랑이다 (d98 2). */
const ONE_SUSPECT = [
  { id: "분할", item: SPLIT_QLD },
  { id: "어긋남", item: MISMATCH_QLD },
  { id: "빈 구간", item: GAP_KS },
  { id: "같은 값", item: FLAT_KS },
];

for (const { id, item } of ONE_SUSPECT) {
  test(`checkAlert: ${id} 하나와 교차 확인 하나 → 노랑, 의심 줄이 앞`, () => {
    const moves = { "2026-11-20": { QLD: -10.9, "005930.KS": -7.0 } };
    const items = [item, cross("QLD", "2026-11-20", QLD_CHECKS["2026-11-20"])];
    const alert = checkAlert(data([result("QLD"), KS()], items, moves));
    assert.equal(alert.tone, "warn");
    assert.equal(alert.lines.length, 2);
    assert.equal(alert.lines[1].head, "2026-11-20 하루 등락이 큽니다.");
  });
}

test("checkAlert: 못 맞춤뿐이면 파랑 (의심 항목이 아니다). 종목마다 한 문장이고 나머지는 빈 글", () => {
  // test_api.py: QQQ를 못 받은 QLD·TQQQ 요청의 checks
  const items = [baseMissing("QLD", "QQQ"), baseMissing("TQQQ", "QQQ")];
  assert.deepEqual(checkAlert(data([result("QLD"), result("TQQQ")], items)), {
    tone: "info",
    lines: [
      { head: "QQQ를 받지 못해 QLD를 기초 ETF와 맞춰 보지 못했습니다.", rest: "" },
      { head: "QQQ를 받지 못해 TQQQ를 기초 ETF와 맞춰 보지 못했습니다.", rest: "" },
    ],
    shown: 3,
    foot: null,
  });
});

// ---------- 사례 6: 최대 낙폭 문장 (분할·어긋남 줄은 그 종목만) ----------

const SPLIT_REST = `분할이 반영되지 않았을 수 있습니다. QQQ의 2배(${MINUS}1.0%)와는 49.1%p 다릅니다.`;
const MISMATCH_REST = "데이터가 틀렸을 수 있습니다.";

const DAY_NOTE_CASES = [
  {
    id: "결과 하나, 분할 날이 최대 낙폭 날 → 이름 없이",
    results: [result("QLD", "2025-11-20")],
    item: SPLIT_QLD,
    rest: `${SPLIT_REST} ${DD_ALL}`,
  },
  {
    id: "결과 하나, 어긋남 날이 최대 낙폭 날 → 이름 없이",
    results: [result("QLD", "2024-05-01")],
    item: MISMATCH_QLD,
    rest: `${MISMATCH_REST} ${DD_ALL}`,
  },
  {
    id: "결과 둘, 둘 다 분할 날이 최대 낙폭 날 → 그 종목 이름만",
    results: [result("QQQ", "2025-11-20"), result("QLD", "2025-11-20")],
    item: SPLIT_QLD,
    rest: `${SPLIT_REST} QLD 평가금 최대 낙폭이 이날 찍힙니다.`,
  },
  {
    id: "결과 둘, 어긋남 날이 그 종목 최대 낙폭 날 → 그 종목 이름",
    results: [result("QQQ"), result("QLD", "2024-05-01")],
    item: MISMATCH_QLD,
    rest: `${MISMATCH_REST} QLD 평가금 최대 낙폭이 이날 찍힙니다.`,
  },
  {
    id: "다른 결과(QQQ)만 분할 날이 최대 낙폭 날 → 문장 없음",
    results: [result("QQQ", "2025-11-20"), result("QLD")],
    item: SPLIT_QLD,
    rest: SPLIT_REST,
  },
  {
    id: "다른 결과(QQQ)만 어긋남 날이 최대 낙폭 날 → 문장 없음",
    results: [result("QQQ", "2024-05-01"), result("QLD")],
    item: MISMATCH_QLD,
    rest: MISMATCH_REST,
  },
];

for (const { id, results, item, rest } of DAY_NOTE_CASES) {
  test(`checkAlert: 분할·어긋남 줄의 최대 낙폭 문장, ${id}`, () => {
    const alert = checkAlert(data(results, [item]));
    assert.equal(alert.lines.length, 1);
    assert.equal(alert.lines[0].rest, rest);
  });
}

/** 빈 구간·같은 값·못 맞춤 줄은 날짜가 최대 낙폭 날과 같아도 문장을 붙이지 않는다. */
const NO_NOTE_CASES = [
  {
    id: "빈 구간 앞 날",
    results: [KS("2017-09-29")],
    item: GAP_KS,
    rest: "그사이 평일 6일의 종가가 없습니다.",
  },
  {
    id: "빈 구간 뒤 날",
    results: [KS("2017-10-10")],
    item: GAP_KS,
    rest: "그사이 평일 6일의 종가가 없습니다.",
  },
  {
    id: "같은 값 첫날",
    results: [KS("2024-03-04")],
    item: FLAT_KS,
    rest: "값이 갱신되지 않았을 수 있습니다.",
  },
  {
    id: "같은 값 끝날",
    results: [KS("2024-03-11")],
    item: FLAT_KS,
    rest: "값이 갱신되지 않았을 수 있습니다.",
  },
  {
    id: "못 맞춤 through",
    results: [result("QLD", "2026-11-20")],
    item: baseMissing("QLD", "QQQ", "2026-11-20"),
    rest: "",
  },
];

for (const { id, results, item, rest } of NO_NOTE_CASES) {
  test(`checkAlert: 빈 구간·같은 값·못 맞춤 줄은 최대 낙폭 날짜가 같아도 문장 없음 (${id})`, () => {
    const alert = checkAlert(data(results, [item]));
    assert.equal(alert.lines.length, 1);
    assert.equal(alert.lines[0].rest, rest);
  });
}

// ---------- 사례 7: 못 맞춤 줄 (through) ----------

const BASE_MISSING_CASES = [
  {
    id: "QQQ를 받지 못함 → QLD를",
    item: baseMissing("QLD", "QQQ"),
    head: "QQQ를 받지 못해 QLD를 기초 ETF와 맞춰 보지 못했습니다.",
  },
  {
    id: "SOXX를 받지 못함 → SOXL을",
    item: baseMissing("SOXL", "SOXX"),
    head: "SOXX를 받지 못해 SOXL을 기초 ETF와 맞춰 보지 못했습니다.",
  },
  {
    id: "QQQ가 2026-11-20에 끝남 → 그 뒤 QLD는",
    item: baseMissing("QLD", "QQQ", "2026-11-20"),
    head: "QQQ 데이터가 2026-11-20까지라 그 뒤 QLD는 기초 ETF와 맞춰 보지 못했습니다.",
  },
  {
    id: "SOXX가 2026-11-20에 끝남 → 그 뒤 SOXL은",
    item: baseMissing("SOXL", "SOXX", "2026-11-20"),
    head: "SOXX 데이터가 2026-11-20까지라 그 뒤 SOXL은 기초 ETF와 맞춰 보지 못했습니다.",
  },
];

for (const { id, item, head } of BASE_MISSING_CASES) {
  test(`checkAlert: 못 맞춤 줄, ${id} (나머지 없음, 파랑)`, () => {
    assert.deepEqual(checkAlert(data([result(item.symbol)], [item])), {
      tone: "info",
      lines: [{ head, rest: "" }],
      shown: 3,
      foot: null,
    });
  });
}

test("checkAlert: QQQ가 QLD 평가일보다 먼저(11-20) 끝남 → 못 맞춤 줄이 맨 앞, 그 뒤 교차 확인 7줄", () => {
  // test_api.py: QQQ를 2026-11-20까지만 주면 2026-11-23은 맞춰 볼 수 없어 교차 확인은 7개다
  const days = CHECK_DAYS.filter((day) => day <= "2026-11-20");
  const items = [baseMissing("QLD", "QQQ", "2026-11-20"), ...qldCross(days)];
  const alert = checkAlert(data([result("QLD")], items, movesOf(["QLD"], days)));
  assert.equal(alert.tone, "info");
  assert.equal(alert.lines.length, 8);
  assert.deepEqual(alert.lines[0], {
    head: "QQQ 데이터가 2026-11-20까지라 그 뒤 QLD는 기초 ETF와 맞춰 보지 못했습니다.",
    rest: "",
  });
  assert.deepEqual(heads(alert).slice(1), QLD_HEADS.slice(1));
});

// ---------- 사례 8: 끝 줄 ----------

test("CHECK_FOOT·CHECK_SHOWN: 노랑 상자 끝 줄 글과 처음 보이는 줄 수 (d98 7)", () => {
  assert.equal(CHECK_FOOT, "계산은 받은 주가 그대로 했습니다.");
  assert.equal(CHECK_SHOWN, 3);
});

test("checkAlert: 노랑이면 foot이 끝 줄이고 줄이 3줄보다 적어도 있다 (줄 수에 세지 않는다)", () => {
  assert.deepEqual(checkAlert(data([KS()], [GAP_KS])), {
    tone: "warn",
    lines: [
      {
        head: "005930.KS는 2017-09-29 다음 거래일이 2017-10-10입니다.",
        rest: "그사이 평일 6일의 종가가 없습니다.",
      },
    ],
    shown: 3,
    foot: "계산은 받은 주가 그대로 했습니다.",
  });
  const many = checkAlert(suspect());
  assert.equal(many.foot, CHECK_FOOT);
  assert.equal(many.lines.length, SUSPECT_LINES.length);
  for (const line of many.lines) assert.notEqual(line.head, CHECK_FOOT);
});

test("checkAlert: 파랑이면 foot이 null (교차 확인과 못 맞춤뿐)", () => {
  assert.equal(checkAlert(qldOnly()).foot, null);
  assert.equal(checkAlert(fourSymbols()).foot, null);
});

// ---------- 사례 9: 상자가 없는 때 ----------

test("checkAlert: checks가 없는 옛 응답 → null", () => {
  assert.equal(checkAlert({ results: [result("QLD")] }), null);
});

test("checkAlert: checks가 비었으면 ({ items: [], moves: {} }) → null", () => {
  // test_api.py: 005930.KS 한 종목은 짝 표 밖이고 fixture에 의심 항목이 없어 checks가 빈다
  assert.equal(checkAlert(data([KS()], [])), null);
});

test("checkAlert: 모르는 kind는 줄도 색도 만들지 않는다 (그것뿐이면 null)", () => {
  const future = { kind: "volume", symbol: "QLD", date: "2026-11-20" };
  assert.equal(checkAlert(data([result("QLD")], [future])), null);
  const alert = checkAlert(data([result("QLD")], [future, ...qldCross()], movesOf(["QLD"])));
  assert.equal(alert.tone, "info");
  assert.deepEqual(heads(alert), QLD_HEADS);
});

// ---------- 사례 10: [외 N건] 버튼 글 ----------

test("moreText: 접혀 있으면 '외 N건 더 보기', 펼쳤으면 '접기'", () => {
  assert.equal(moreText(5, false), "외 5건 더 보기");
  assert.equal(moreText(5, true), "접기");
  assert.equal(moreText(1, false), "외 1건 더 보기");
});

test("moreText: QLD 9-8 상자의 남은 줄 수로 → '외 5건 더 보기' (이슈 브라우저 확인)", () => {
  const alert = checkAlert(qldOnly());
  assert.equal(moreText(alert.lines.length - alert.shown, false), "외 5건 더 보기");
});

// ---------- 사례 11: data를 바꾸지 않는다 ----------

test("checkAlert: data를 바꾸지 않는다", () => {
  for (const response of [qldOnly(), fourSymbols(), suspect()]) {
    const before = structuredClone(response);
    checkAlert(response);
    assert.deepEqual(response, before);
  }
});
