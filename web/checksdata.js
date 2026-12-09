// 데이터 점검 상자 (F-22, 계산 규칙 8절, 결정 d98 2·7): /api/backtest 응답의 checks로 상자 색과 줄 글을
// 만든다. DOM 없음. 그리기는 app.js checkBox가 한다 (결과 위 알림 뒤, 탭 앞에 하나. 나란히 비교에는 없다).
//
// 상자 모양 (checkAlert가 돌려주는 것)
// - tone: 의심 항목(분할·어긋남·빈 구간·같은 값)이 하나라도 있으면 "warn"(노랑), 교차 확인과 기초 ETF
//   못 맞춤뿐이면 "info"(파랑). .alert 클래스 이름 그대로다.
// - lines: 서버 순서(의심 → 못 맞춤 → 교차 확인, 각각 최근 날짜부터) 그대로이고, 교차 확인은 날짜마다
//   한 줄이다. 줄은 { head: 굵은 머리, rest: 나머지 }이고, 한 문장뿐인 줄은 rest가 ""다.
// - shown: 처음 보이는 줄 수. 나머지는 [외 N건 더 보기]로 편다.
// - foot: 노랑 상자 끝 줄. 줄 수에 세지 않고 늘 보인다. 파랑이면 null.
// 숫자는 서버가 한 번 반올림한 소수 1자리 값이다 (상세 설계 4절 checks). 교차 확인 줄의 그날 등락은
// moves, 괄호 안 값은 항목 pct에서 가져온다. 시안의 "다음 거래일에 대부분 회복" 같은 해석은 넣지 않는다.

import { MINUS, pct, price, qty, rate } from "./format.js";
import { josa } from "./insights.js";

export const CHECK_SHOWN = 3; // 처음 보이는 줄 수 (d98 7)
export const CHECK_FOOT = "계산은 받은 주가 그대로 했습니다."; // 노랑 상자 끝 줄 (F-22 "계산은 그대로 한다")

/** 의심 항목. 하나라도 있으면 노랑이다 (d98 2). 교차 확인·못 맞춤은 안내라 파랑이다. */
const SUSPICIOUS = new Set(["split", "mismatch", "gap", "flat"]);

const DRAWDOWN = "평가금 최대 낙폭이 이날 찍힙니다.";

/** 배수: 2 → "2배", -3 → "−3배". format.js times는 "2.01배" 꼴이라 따로 쓴다. */
function timesText(leverage) {
  return leverage < 0 ? `${MINUS}${-leverage}배` : `${leverage}배`;
}

/** 차이(%p): 0.5 → "0.5%p". */
function ppText(diff) {
  return `${rate(diff, 1)}p`;
}

/** null을 빼고 문장을 잇는다. */
function joinSentences(parts) {
  return parts.filter(Boolean).join(" ");
}

/** 기초 ETF × 배수로 기대한 그날 등락: "QQQ의 2배(−11.3%)". */
function baseText(item) {
  return `${item.base}의 ${timesText(item.leverage)}(${pct(item.expected_pct, 1)})`;
}

/**
 * 최대 낙폭 문장 (d98 7). symbol이 있으면 그 결과만 본다 (분할·어긋남 줄). 그날이 평가금 최대 낙폭 날인
 * 결과가 결과 전부면 이름 없이, 일부면 결과 순서대로 이름을 붙인다 ("QLD·TQQQ 평가금 …"). 없으면 null.
 */
function drawdownNote(results, day, symbol = null) {
  const pool = symbol === null ? results : results.filter((r) => r.symbol === symbol);
  const hit = pool.filter((r) => r.summary?.max_drawdown?.date === day);
  if (!hit.length) return null;
  if (hit.length === results.length) return DRAWDOWN;
  return `${hit.map((r) => r.symbol).join("·")} ${DRAWDOWN}`;
}

/**
 * 그날 요청 종목 등락: "QQQ −5.7%, QLD −10.9%." 결과 순서로 row(moves[날짜])에 있는 종목만 쓴다.
 * JS 객체는 정수처럼 보이는 키를 앞으로 옮기니 row의 키 순서는 쓰지 않는다. row가 없으면 null.
 */
function movesText(row, results) {
  if (!row) return null;
  const parts = results
    .filter((r) => Object.hasOwn(row, r.symbol))
    .map((r) => `${r.symbol} ${pct(row[r.symbol], 1)}`);
  return parts.length ? `${parts.join(", ")}.` : null;
}

/** 교차 확인 하나: "QLD(−10.9%)가 QQQ의 2배(−11.3%)와 0.5%p 차이로". */
function crossPart(item) {
  const who = `${item.symbol}(${pct(item.pct, 1)})${josa(item.symbol, "이/가")}`;
  return `${who} ${baseText(item)}와 ${ppText(item.diff_pp)} 차이로`;
}

/** 같은 날 교차 확인들을 한 줄로 (그날 처음 나온 자리). items는 서버 순서(같은 날은 종목 순서)다. */
function crossLine(day, items, row, results) {
  const check =
    `교차 확인: ${items.map(crossPart).join(", ")} 맞아서, ` +
    "데이터 오류보다는 시장 전체가 움직인 날로 보입니다.";
  return {
    head: `${day} 하루 등락이 큽니다.`,
    rest: joinSentences([movesText(row, results), check, drawdownNote(results, day)]),
  };
}

/** 분할·병합 의심. split이 "1:"로 시작하면 병합(1:10)이고, 아니면 분할(2:1)이다. */
function splitLine(item, results) {
  const word = item.split.startsWith("1:") ? "병합" : "분할";
  const head =
    `${item.date} ${item.symbol} 하루 등락 ${pct(item.pct, 1)}가 ` +
    `${item.split} ${word} 비율과 거의 같습니다.`;
  const versus = item.base ? `${baseText(item)}와는 ${ppText(item.diff_pp)} 다릅니다.` : null;
  return {
    head,
    rest: joinSentences([
      `${word}이 반영되지 않았을 수 있습니다.`,
      versus,
      drawdownNote(results, item.date, item.symbol),
    ]),
  };
}

/** 기초 ETF × 배수와 3%p 넘게 어긋난 날. */
function mismatchLine(item, results) {
  const head =
    `${item.date} ${item.symbol} 하루 등락 ${pct(item.pct, 1)}가 ` +
    `${baseText(item)}와 ${ppText(item.diff_pp)} 다릅니다.`;
  return {
    head,
    rest: joinSentences([
      "데이터가 틀렸을 수 있습니다.",
      drawdownNote(results, item.date, item.symbol),
    ]),
  };
}

/** 빈 구간: start·end는 빈 구간 앞뒤 거래일, days는 그사이 빈 평일 수다. */
function gapLine(item) {
  return {
    head: `${item.symbol}${josa(item.symbol, "은/는")} ${item.start} 다음 거래일이 ${item.end}입니다.`,
    rest: `그사이 평일 ${qty(item.days, 0)}일의 종가가 없습니다.`,
  };
}

/** 같은 종가가 이어진 구간. 가격은 그 종목 통화로 쓴다 (점검하는 종목은 늘 결과에 있다, 8-1). */
function flatLine(item, results) {
  const currency = results.find((r) => r.symbol === item.symbol)?.currency;
  const head =
    `${item.symbol} 종가가 ${item.start} ~ ${item.end} ${qty(item.days, 0)}거래일 동안 ` +
    `같은 값(${price(item.price, currency)})입니다.`;
  return { head, rest: "값이 갱신되지 않았을 수 있습니다." };
}

/** 기초 ETF와 맞춰 보지 못함. through가 있으면 기초 ETF가 먼저 끝난 것이고, 없으면 받지 못한 것이다. */
function baseMissingLine(item) {
  const { base, symbol, through } = item;
  const head = through
    ? `${base} 데이터가 ${through}까지라 그 뒤 ${symbol}${josa(symbol, "은/는")} ` +
      "기초 ETF와 맞춰 보지 못했습니다."
    : `${base}${josa(base, "을/를")} 받지 못해 ${symbol}${josa(symbol, "을/를")} ` +
      "기초 ETF와 맞춰 보지 못했습니다.";
  return { head, rest: "" };
}

/** 교차 확인 말고 항목마다 한 줄인 kind. 여기 없는 kind(서버가 나중에 늘린 것)는 건너뛴다. */
const LINES = {
  split: splitLine,
  mismatch: mismatchLine,
  gap: gapLine,
  flat: flatLine,
  base_missing: baseMissingLine,
};

/** 줄 목록. 서버 순서 그대로이고, 교차 확인은 그 날짜가 처음 나온 자리에 그날 묶음 한 줄을 둔다. */
function checkLines(checks, results) {
  const crossByDay = new Map(); // 날짜 → 그날 교차 확인들 (서버 순서)
  for (const item of checks.items) {
    if (item.kind !== "cross_check") continue;
    if (!crossByDay.has(item.date)) crossByDay.set(item.date, []);
    crossByDay.get(item.date).push(item);
  }
  const lines = [];
  for (const item of checks.items) {
    if (item.kind === "cross_check") {
      const group = crossByDay.get(item.date);
      if (group[0] !== item) continue; // 그날 줄은 첫 항목 자리에 이미 넣었다
      lines.push(crossLine(item.date, group, checks.moves?.[item.date], results));
    } else if (Object.hasOwn(LINES, item.kind)) {
      lines.push(LINES[item.kind](item, results));
    }
  }
  return lines;
}

/** 상자 색: 의심 항목이 하나라도 있으면 노랑(warn), 아니면 파랑(info). 모르는 kind는 세지 않는다. */
function checkTone(items) {
  return items.some((item) => SUSPICIOUS.has(item.kind)) ? "warn" : "info";
}

/**
 * 데이터 점검 상자. data는 /api/backtest 응답이고, 읽는 것은 checks.items·checks.moves와
 * results[].symbol·currency·summary.max_drawdown뿐이다 (data를 바꾸지 않는다).
 * checks가 없거나(옛 응답) 만든 줄이 없으면 null이다.
 */
export function checkAlert(data) {
  const checks = data?.checks;
  if (!checks?.items?.length) return null;
  const lines = checkLines(checks, data.results ?? []);
  if (!lines.length) return null;
  const tone = checkTone(checks.items);
  return { tone, lines, shown: CHECK_SHOWN, foot: tone === "warn" ? CHECK_FOOT : null };
}

/** [외 N건] 버튼 글. hidden은 접힌 줄 수다: "외 5건 더 보기", 펼쳤으면 "접기". */
export function moreText(hidden, open) {
  return open ? "접기" : `외 ${qty(hidden, 0)}건 더 보기`;
}
