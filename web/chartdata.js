// 그래프 데이터, 매수 내역 열과 쉰 회차 판정, CSV를 만드는 순수 함수 (F-07, F-08, F-12, F-13). DOM 없음.

import { money } from "./format.js";

/** 종목 선 모양. 색(--c1~--c8)과 함께 종목에 붙는다 (상세 설계 5절). */
export const DASHES = ["", "7 4", "2 3", "10 3 2 3", "12 4", "4 4", "1 4", "8 3 1 3"];

const DAY_MS = 86_400_000;
const BOM = "\uFEFF"; // 엑셀이 UTF-8로 읽게 하는 표시

/** 시안의 선 모양("7 4")을 Chart.js borderDash([7, 4])로. 0번은 실선. */
export function dashOf(slot) {
  const text = DASHES[slot] ?? "";
  return text ? text.split(" ").map(Number) : [];
}

/**
 * x축 눈금 글자. 기간이 1년 안쪽이면 날짜 전부(같은 달이 여러 번 찍히지 않게), 길면 연-월.
 * dates는 그래프 날짜축 (오름차순).
 */
export function dateTick(dates) {
  const span = dates.length ? (Date.parse(dates.at(-1)) - Date.parse(dates[0])) / DAY_MS : 0;
  return span > 370 ? (iso) => iso.slice(0, 7) : (iso) => iso;
}

/** 마지막 null 아닌 값. 범례에 마지막 값을 적을 때 쓴다. */
export function lastValue(values) {
  for (let i = values.length - 1; i >= 0; i -= 1) {
    if (values[i] !== null && values[i] !== undefined) return values[i];
  }
  return null;
}

/** 로그 축은 0 이하를 그리지 못하므로 비운다. */
export function logSafe(values) {
  return values.map((v) => (v !== null && v > 0 ? v : null));
}

/**
 * 평가금 그래프의 회색 투자금 계단선. 종목마다 투자금이 같으면(대부분) 선 하나,
 * 상장일이 달라 다르면 종목마다 하나씩 (symbol로 선 모양을 맞춘다).
 */
export function investedLines(chart, symbols) {
  const lines = symbols.map((symbol) => ({ symbol, values: chart.series[symbol].invested }));
  const same = lines.every((line) => line.values.every((v, i) => v === lines[0].values[i]));
  return same && lines.length ? [{ symbol: null, values: lines[0].values }] : lines;
}

function investName(currency) {
  return currency === "KRW" ? "원화" : currency === "USD" ? "달러" : currency;
}

/**
 * 매수 내역 열. 화면 표와 CSV가 같이 쓴다. key는 API buys의 필드. invest는 투자 통화로 적는 두 열이고
 * CSV 옵션 "원화 평단가 · 누적 투자금"을 끄면 뺀다 (F-16).
 */
export const BUY_COLUMNS = [
  { key: "date", title: () => "날짜", csv: () => "날짜" },
  { key: "price", title: () => "종가", csv: () => "종가" },
  { key: "fx", title: () => "환율", csv: () => "환율" },
  { key: "qty", title: () => "산 수량", csv: () => "산 수량" },
  { key: "cum_qty", title: () => "누적 수량", csv: () => "누적 수량" },
  { key: "avg_cost_asset", title: () => "누적 평단가", csv: () => "누적 평단가" },
  {
    key: "avg_cost_invest",
    title: (cur) => `${investName(cur)} 평단가`,
    csv: (cur) => `${investName(cur)} 평단가`,
    invest: true,
  },
  {
    key: "invested",
    title: () => "누적 투자금",
    csv: (cur) => `누적 투자금(${cur})`,
    invest: true,
  },
];

/** 산 수량이 0인 회차(쉰 매수일)의 표시. 매수 내역 표의 산 수량 칸에 쓴다 (#41). */
export const REST_LABEL = "쉼";

/**
 * 사지 않은 회차인지: 레버리지 전환에서 쉰 날(F-17), 정수 주만에서 한 주 값이 모자란 날.
 * lot_return_pct가 null이면 쉼이다 (상세 설계 4절, 결정 d76). qty는 4자리로 반올림해 아주 적게 산 회차가
 * 0으로 보일 수 있어 보지 않는다. 그 필드가 없는 응답이면 qty 0으로 본다.
 */
export function isRest(row) {
  return row.lot_return_pct === undefined ? row.qty === 0 : row.lot_return_pct === null;
}

/** 쉰 회차 수. */
export function restCount(buys) {
  return buys.filter(isRest).length;
}

/**
 * 매수 내역 표 위 "쉼" 설명과 회차 수. 쉰 회차가 없으면 null. params는 API 응답의 params다.
 * 레버리지 전환은 기준 종목 문구, 기본 규칙에 정수 주만이면 한 주 값이 모자란 날 문구(4절: 남는 돈은 다음
 * 매수에 보탠다)이고, 그 밖의 규칙에서 쉰 줄이 생기면 일반 문구다 (9-6: 다른 규칙은 늘 조금이라도 산다).
 */
export function restNote(params, buys) {
  const rests = restCount(buys);
  if (!rests) return null;
  let why = "사지 않은 매수일";
  if (params.rule === "switch") {
    why = `기준 종목 ${params.switch_ref}가 ${params.ma_days}일선 아래라 사지 않고 현금으로 모은 매수일`;
  } else if ((params.rule ?? "none") === "none" && params.fractional === false) {
    why = "모은 돈이 한 주 값보다 적어 사지 않고 다음 매수에 보탠 매수일";
  }
  const n = (v) => v.toLocaleString("ko-KR");
  return `${REST_LABEL}: ${why} · ${n(buys.length)}회 중 ${n(rests)}회`;
}

/**
 * 소수점으로 샀는지. 매수 규칙(F-17)은 정수 주만을 골라도 소수점 매수로 계산한다 (계산 규칙 9-6,
 * params.fractional은 보낸 값 그대로). 매수 내역의 수량 자리를 맞출 때 쓴다.
 */
export function boughtFractional(params) {
  return params.fractional !== false || (params.rule ?? "none") !== "none";
}

function csvCell(value) {
  if (value === null || value === undefined) return "";
  const text = String(value);
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

/**
 * 준 종목들의 매수 내역 CSV. 엑셀에서 한글이 깨지지 않게 UTF-8 BOM을 붙이고 줄 끝은 CRLF.
 * 숫자는 API가 보낸 값 그대로 (반올림은 서버가 계산 규칙 자리수로 이미 했다). 옵션(F-16)을 주지
 * 않으면 v1 파일 그대로다.
 * - invest: false면 투자 통화 두 열(평단가·누적 투자금)을 머리와 줄에서 뺀다.
 * - head: 맨 위 조건 한 줄 (한 칸. 쉼표가 있으면 따옴표로 싼다).
 * - daily: { [종목]: { dates, value, invested, return_pct } }. 매수 줄 뒤 빈 줄 하나 다음에 날마다
 *   평가금 블록을 붙인다 (결과 순서, 상세 설계 4절 daily). 없는 종목은 건너뛴다.
 * - includeFx: false면(환율 변동 제외 결과, F-24) 날마다 머리의 평가금·수익률에 ", 환율 변동 제외"를
 *   붙인다 (결정 보드 d101). 투자금은 넣은 돈이라 그대로다.
 */
export function buysCsv(
  results,
  investCurrency,
  { invest = true, head = null, daily = null, includeFx = true } = {},
) {
  const columns = BUY_COLUMNS.filter((c) => invest || !c.invest);
  // "통화"(종목 통화: 종가·평단가의 단위)와 "회차"는 BUY_COLUMNS에 없다 (화면은 줄 번호로 보인다)
  const title = ["종목", "통화", "회차", ...columns.map((c) => c.csv(investCurrency))];
  const lines = [...(head === null ? [] : [csvCell(head)]), title.join(",")];
  for (const result of results) {
    result.buys.forEach((row, i) => {
      const cells = [result.symbol, result.currency, i + 1, ...columns.map((c) => row[c.key])];
      lines.push(cells.map(csvCell).join(","));
    });
  }
  if (daily) {
    const cur = investCurrency;
    const off = includeFx ? "" : ", 환율 변동 제외"; // 쉼표가 있어 csvCell이 따옴표로 싼다
    const dailyTitle = [
      "날짜",
      "종목",
      `평가금(${cur}${off})`,
      `투자금(${cur})`,
      `수익률(%${off})`,
    ];
    lines.push("", dailyTitle.map(csvCell).join(","));
    for (const result of results) {
      const d = daily[result.symbol];
      if (!d) continue;
      d.dates.forEach((date, i) => {
        const cells = [date, result.symbol, d.value[i], d.invested[i], d.return_pct[i]];
        lines.push(cells.map(csvCell).join(","));
      });
    }
  }
  return `${BOM}${lines.join("\r\n")}\r\n`;
}

/** CSV 파일 이름: 적립식_QQQ-QLD_2021-11-25_2026-11-24.csv */
export function csvFileName(params) {
  return `적립식_${params.symbols.join("-")}_${params.start}_${params.end}.csv`;
}

/** 그래프 점을 줄였으면 그래프 아래에 적을 문장 (F-07). */
export function sampledNote(chart) {
  if (!(chart.total_days > chart.dates.length)) return null;
  const n = (v) => v.toLocaleString("ko-KR");
  return (
    `기간이 길어 그래프는 ${n(chart.total_days)}일 중 ${n(chart.dates.length)}점만 골라 그렸습니다. ` +
    "첫날·마지막 날·최고·최저 수익률 날은 빠지지 않았고, 계산은 모든 날로 했습니다."
  );
}

// ---------- 그래프 더하기 (F-13) ----------

/** 보는 기간. years가 null이면 전체. 계산은 그대로고 그리는 구간만 바뀐다. */
export const RANGES = [
  { key: "1y", label: "최근 1년", years: 1 },
  { key: "3y", label: "3년", years: 3 },
  { key: "all", label: "전체", years: null },
];

/** iso의 years년 전 날. 그해에 2월 29일이 없으면 2월 28일. */
function yearsBefore(iso, years) {
  const [y, m, d] = iso.split("-").map(Number);
  const lastDay = new Date(Date.UTC(y - years, m, 0)).getUTCDate();
  return new Date(Date.UTC(y - years, m - 1, Math.min(d, lastDay))).toISOString().slice(0, 10);
}

/**
 * 보는 기간 시작 날짜: 마지막 날짜의 years년 전 날(그날 포함). 날짜축에 없는 날일 수 있다.
 * 전체(null)이거나 날짜축이 years년보다 짧으면 첫 날짜, 날짜가 없으면 null.
 */
export function rangeFrom(dates, years) {
  if (!dates.length) return null;
  if (!years) return dates[0];
  const from = yearsBefore(dates.at(-1), years);
  return from > dates[0] ? from : dates[0];
}

/** 보는 기간의 첫 위치: rangeFrom 이후 첫 날짜. 전체이거나 날짜축이 years년보다 짧으면 0. */
export function rangeStart(dates, years) {
  const from = rangeFrom(dates, years);
  return from === null
    ? 0
    : Math.max(
        dates.findIndex((d) => d >= from),
        0,
      );
}

/** 가장 큰 최고 평가금이 가장 작은 것의 이 배수를 넘으면 로그 축으로 먼저 연다. */
const LOG_FIRST_RATIO = 5;

/**
 * 로그 축 먼저: peaks([{symbol, value}], value는 종목의 최고 평가금)에서 가장 큰 값이
 * 가장 작은 값의 5배를 넘으면 가장 큰 종목 {symbol, value}, 아니면 null.
 * 값이 없거나(null) 0 이하인 종목은 건너뛴다 (로그 축에 못 그린다). 종목이 하나면 null.
 */
export function logFirst(peaks) {
  const valid = peaks.filter((p) => p.value !== null && p.value !== undefined && p.value > 0);
  if (valid.length < 2) return null;
  const top = valid.reduce((a, b) => (b.value > a.value ? b : a));
  const low = Math.min(...valid.map((p) => p.value));
  return top.value > low * LOG_FIRST_RATIO ? { symbol: top.symbol, value: top.value } : null;
}

/** 로그 축으로 먼저 연 이유 한 줄 (시안 v2). currency는 투자 통화. */
export function logFirstNote(pick, currency) {
  return (
    "로그 축: 같은 간격이 같은 배수입니다. " +
    `${pick.symbol} 평가금(최고 ${money(pick.value, currency)})이 다른 종목보다 훨씬 커서 ` +
    "로그 축으로 먼저 보여 줍니다."
  );
}

const SPLIT_NOTE = /^(\d{4}-\d{2}-\d{2}) (\S+) 분할 반영$/;

/** results[].notes("2025-11-20 2:1 분할 반영", 상세 설계 4절)에서 분할만 읽는다. */
export function splitsOf(notes) {
  return (notes ?? []).flatMap((note) => {
    const match = SPLIT_NOTE.exec(note);
    return match ? [{ date: match[1], ratio: match[2] }] : [];
  });
}

/**
 * 분할일 세로선: dates(지금 그리는 날짜축)에서 그날, 점을 줄여 그날이 없으면 그 뒤 첫 날짜의
 * 위치. from(보는 기간 시작 날짜, rangeFrom) 앞이나 날짜축 뒤(끝날짜 뒤 분할)는 뺀다.
 * 줄인 축에서는 from과 첫 점 사이의 분할도 보는 기간 안이라 첫 점에 그린다.
 */
export function splitMarks(notes, dates, from = dates[0]) {
  if (!dates.length) return [];
  return splitsOf(notes).flatMap((split) => {
    if (split.date < from || split.date > dates.at(-1)) return [];
    const index = dates.findIndex((d) => d >= split.date);
    return [{ index, ...split, label: `${split.ratio} 분할` }];
  });
}

// ---------- 가격 눈금 (전략 비교 며칠에, 매수 내역 평단가 그래프) ----------

/**
 * 가격 눈금: [lo, hi] 안의 step 배수를 위에서 아래로. step은 steps × 10^k 가운데 배수가 max개 이하가
 * 되는 가장 작은 값이고 unit(가격 글의 최소 자리)보다 작지 않다.
 */
export function priceTicks(lo, hi, unit, { steps = [1, 2, 5], max = 4 } = {}) {
  const count = (step) => Math.floor(hi / step + 1e-9) - Math.ceil(lo / step - 1e-9) + 1;
  let step = unit;
  for (let k = Math.round(Math.log10(unit)); k < 20; k += 1) {
    const found = steps.map((m) => m * 10 ** k).find((s) => s >= unit && count(s) <= max);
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

// ---------- 카드의 작은 수익률 그래프 (F-12) ----------

/** 좌표를 소수 1자리로 줄인다 (path 글자 수를 줄인다). −0은 0으로. */
function coord(value) {
  return Math.round(value * 10) / 10 || 0;
}

/**
 * 카드의 작은 수익률 그래프: values(chart.series[종목].return_pct)를 width×height 상자의 SVG path로.
 * Chart.js 없이 SVG로 그려서 카드가 많아도 그래프 인스턴스가 늘지 않는다.
 * - x는 날짜축 위치로 고르게 나눈다 (카드끼리 같은 날짜축). 날짜가 하나면 가운데.
 * - y는 값이 클수록 위이고, 범위에 0을 넣어 0% 선(zeroY)이 늘 상자 안에 있다. 위아래 pad만큼 띄운다.
 * - null은 건너뛰고, 빈 자리 뒤 첫 점에서 선을 새로 시작한다 (첫 매수 전 날짜는 null이다).
 * - area는 선 아래를 바닥(height)까지 채우는 면이다. 빈 자리로 나뉜 조각마다 따로 닫는다 (B 카드).
 * - domain([min, max])을 주면 값에서 범위를 잡지 않고 그 범위로 y를 정한다. 여러 선이 같은 세로축을
 *   쓸 때다 (분석 탭 낙폭 그래프, F-14). 주지 않으면(null) 위처럼 값과 0으로 잡는다.
 * 돌려주는 값: { path, area, zeroY, last(마지막 null 아닌 값), min, max }. 그릴 값이 없으면 null.
 */
export function sparkline(values, { width = 300, height = 48, pad = 2, domain = null } = {}) {
  const points = (values ?? []).flatMap((v, i) => (v === null || v === undefined ? [] : [i]));
  if (!points.length) return null;
  const present = points.map((i) => values[i]);
  const min = domain ? domain[0] : Math.min(0, ...present);
  const max = domain ? domain[1] : Math.max(0, ...present);
  const n = values.length;
  const xOf = (i) => (n === 1 ? width / 2 : (i / (n - 1)) * width);
  const yOf = (v) =>
    max === min ? height / 2 : pad + ((max - v) / (max - min)) * (height - 2 * pad);
  let path = "";
  // 선 아래 면: 조각마다 첫 점 x의 바닥에서 올라가 선을 지나 끝 점 x의 바닥으로 내려와 닫는다
  let area = "";
  let previous = -2;
  const bottom = coord(height);
  for (const i of points) {
    const x = coord(xOf(i));
    const y = coord(yOf(values[i]));
    const joined = i === previous + 1;
    if (!joined && area) area += `L${coord(xOf(previous))} ${bottom}Z`;
    if (!joined) area += `M${x} ${bottom}`;
    path += `${joined ? "L" : "M"}${x} ${y}`;
    area += `L${x} ${y}`;
    previous = i;
  }
  area += `L${coord(xOf(previous))} ${bottom}Z`;
  return { path, area, zeroY: coord(yOf(0)), last: lastValue(values), min, max };
}
