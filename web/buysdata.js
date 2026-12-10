// 매수 내역 탭(F-16)의 DOM 없는 부분: 거르기, 15줄 쪽, 분할 줄 자리, 요약 칸, 두 열 글, 평단가 변화
// 그래프 모델, CSV 옵션(패널 글·파일 만들기·날마다 평가금 확인), 그리고 결과 머리 두 줄과 카드의
// 매수 횟수 글. 그리기는 buys.js가 한다. 산 회차와 쉰 회차는 chartdata.js isRest 한 기준을 쓴다
// (lot_return_pct가 null이면 쉼, 상세 설계 4절, 결정 d76).

import {
  boughtFractional,
  buysCsv,
  csvFileName,
  isRest,
  priceTicks,
  restCount,
  splitsOf,
} from "./chartdata.js";
import { ALL_START } from "./conditions.js";
import {
  advancedTags,
  fx,
  fxIncluded,
  headTitle,
  headerFxText,
  investLabel,
  money,
  pct,
  price,
  qty,
} from "./format.js";
import { NO_WHOLE_SHARE_REASON, avgInvestNote } from "./results.js";

/** 한 쪽에 보이는 회차 수 (F-16). */
export const PAGE_ROWS = 15;
export const BUYS_INTRO = "한 번 살 때마다의 가격, 환율, 수량과 그때까지의 평단가";
export const CHEAP_LABEL = "지금 평단가보다 싸게 산 회차만";
export const NO_ROWS = "조건에 맞는 회차가 없습니다";

/**
 * 표 끝 두 열 (F-16, 결정 d59). BUY_COLUMNS에 넣지 않는다: BUY_COLUMNS는 CSV와 같이 쓰고, 이 두 열은
 * CSV에 넣지 않는다 (#69). strong은 굵게 보이는 열이다.
 */
export const RETURN_COLUMNS = [
  { key: "return_pct", title: "그날 수익률" },
  { key: "lot_return_pct", title: "이 회차 지금", strong: true },
];

const n = (value) => value.toLocaleString("ko-KR");

/**
 * 보기 상태를 바꾼다. view = { symbol, year(null이면 전체), cheap, page(1부터) }.
 * 종목·연도·체크를 바꾸면 1쪽으로 가고, change에 page가 있을 때만 그 쪽으로 간다 (F-16).
 */
export function nextView(view, change) {
  return { ...view, ...change, page: change.page ?? 1 };
}

/** 매수 연도들 ("2021" …), 오름차순·중복 없음. 쉰 회차도 센다. */
export function buyYears(buys) {
  return [...new Set(buys.map((row) => row.date.slice(0, 4)))].sort();
}

/** 지금 평단가가 없어(정수 주만에서 한 주도 못 삼) "싸게 산 회차만"을 쓸 수 없는지. */
export function cheapLocked(result) {
  const avg = result.summary.avg_cost_asset;
  return avg === null || avg === undefined;
}

/** 지금 평단가보다 싸게 산 회차: 산 회차이고 매수 가격 < 지금 평단가 (같으면 아니다, 결정 d58). */
function boughtCheap(row, avg) {
  return !isRest(row) && row.price < avg;
}

/** 분할 줄 글 (F-16). */
function splitText(split) {
  return `${split.date} ${split.ratio} 분할. 이 위의 가격·수량은 분할 반영값입니다.`;
}

/**
 * 한 쪽의 표. result는 /api/backtest results[] 한 줄, view는 nextView의 보기 상태.
 * - 거르기: 연도는 date 앞 4자리, 싸게는 boughtCheap. 회차 번호(no)는 거르기 전 번호다.
 * - 맞춘 값을 돌려준다: 그 종목에 없는 연도는 전체(null), 잠긴 체크는 false, 쪽은 1..pages.
 * - 분할 줄: 분할마다 거른 목록에서 분할일 전 마지막 줄 바로 뒤에 둔다. 그 줄이 이 쪽에 있을 때만 이 쪽에
 *   들어가고, 그런 줄이 없으면 두지 않는다. 쉰 회차도 보이는 줄로 센다 (그 줄의 종가도 분할 반영값이다).
 * 돌려주는 값: { year, cheap, page, total, pages, first, last, status, lines }.
 * lines는 { kind: "buy", no, row } 또는 { kind: "split", date, ratio, text }다.
 */
export function buysPage(result, view) {
  const year = view.year && buyYears(result.buys).includes(view.year) ? view.year : null;
  const cheap = Boolean(view.cheap) && !cheapLocked(result);
  const avg = result.summary.avg_cost_asset;
  const rows = result.buys.flatMap((row, i) => {
    if (year !== null && row.date.slice(0, 4) !== year) return [];
    if (cheap && !boughtCheap(row, avg)) return [];
    return [{ no: i + 1, row }];
  });
  const total = rows.length;
  const pages = Math.max(1, Math.ceil(total / PAGE_ROWS));
  const page = Math.min(Math.max(1, Math.trunc(view.page) || 1), pages);
  const start = (page - 1) * PAGE_ROWS;
  const shown = rows.slice(start, start + PAGE_ROWS);
  // 분할을 거른 목록의 몇 번째 줄 뒤에 둘지 (-1이면 그 앞에 산 줄이 없어 두지 않는다)
  const after = new Map();
  const splits = splitsOf(result.notes).sort((a, b) => (a.date < b.date ? -1 : 1));
  for (const split of splits) {
    const at = rows.findLastIndex((item) => item.row.date < split.date);
    if (at >= 0) after.set(at, [...(after.get(at) ?? []), split]);
  }
  const lines = shown.flatMap((item, i) => [
    { kind: "buy", ...item },
    ...(after.get(start + i) ?? []).map((split) => ({
      kind: "split",
      ...split,
      text: splitText(split),
    })),
  ]);
  const first = total ? start + 1 : 0;
  const last = total ? start + shown.length : 0;
  const status = total ? `${n(total)}회 중 ${n(first)}–${n(last)}회 표시` : NO_ROWS;
  return { year, cheap, page, total, pages, first, last, status, lines };
}

/**
 * 쪽 번호 버튼들. null은 "…"다. 7쪽 이하면 모두, 넘으면 첫 쪽·끝 쪽과 지금 쪽 앞뒤 2쪽만 둔다
 * (매일 10년이면 약 167쪽). 한 쪽만 건너뛰면 "…" 대신 그 번호를 둔다.
 */
export function pageItems(page, pages) {
  if (pages <= 7) return Array.from({ length: pages }, (_, i) => i + 1);
  const keep = new Set([1, pages]);
  for (let p = page - 2; p <= page + 2; p += 1) if (p >= 1 && p <= pages) keep.add(p);
  const sorted = [...keep].sort((a, b) => a - b);
  const items = [];
  for (const p of sorted) {
    const previous = items.at(-1);
    if (previous !== undefined && p - previous === 2) items.push(p - 1);
    else if (previous !== undefined && p - previous > 2) items.push(null);
    items.push(p);
  }
  return items;
}

/**
 * 위 요약 칸 (F-16). 종목 전체 기준이고 연도·체크 거르기를 따르지 않는다. params는 API 응답의 params.
 * 돌려주는 값: [{ key, label, text, sub, title }]. sub는 작은 글씨, title은 툴팁(없으면 null).
 * - 매수: 쉰 회차가 있으면 "매수일 60회 · 산 날 45회"
 * - 평단가: 종목 통화, 작은 글씨로 투자 통화 평단가. 매수 규칙이라 없으면 "—"와 이유 (결정 d39),
 *   기본 규칙 정수 주만에 한 주도 못 사 평단가가 없으면 카드 ⓘ와 같은 이유 (결정 d52 ⑥)
 * - 평균 매수 환율: 종목 통화가 투자 통화와 같으면 칸이 없다
 * - 가장 싸게 / 비싸게: 산 회차만 본다
 */
export function buysSummary(result, params) {
  const s = result.summary;
  const cur = result.currency;
  const invest = params.currency;
  const rests = restCount(result.buys);
  const bought = result.buys.filter((row) => !isRest(row)).map((row) => row.price);
  const avgInvest =
    s.avg_cost_invest === null || s.avg_cost_invest === undefined
      ? "—"
      : money(s.avg_cost_invest, invest, { short: false });
  const cells = [
    {
      key: "buys",
      label: "매수",
      text: rests ? `매수일 ${n(s.buys)}회 · 산 날 ${n(s.buys - rests)}회` : `${n(s.buys)}회`,
      sub: null,
      title: null,
    },
    { key: "shares", label: "보유 수량", text: `${qty(s.shares)}주`, sub: null, title: null },
    {
      key: "avg",
      label: "평단가",
      text: price(s.avg_cost_asset, cur),
      sub: cur === invest ? null : avgInvest,
      title: cheapLocked(result)
        ? NO_WHOLE_SHARE_REASON
        : cur === invest
          ? null
          : avgInvestNote(params, s.avg_cost_invest),
    },
  ];
  if (cur !== invest && s.avg_buy_fx !== null && s.avg_buy_fx !== undefined) {
    cells.push({
      key: "avg_fx",
      label: "평균 매수 환율",
      text: `${fx(s.avg_buy_fx)}${invest === "KRW" ? "원" : ""}`,
      sub: null,
      title: null,
    });
  }
  cells.push({
    key: "range",
    label: "가장 싸게 / 비싸게",
    text: bought.length
      ? `${price(Math.min(...bought), cur)} / ${price(Math.max(...bought), cur)}`
      : "—",
    sub: null,
    title: null,
  });
  return cells;
}

/** 매수 내역 칸 글 (BUY_COLUMNS의 key). 같은 통화면 환율은 "—", 수량은 소수점이면 4자리를 채운다. */
export function buyCell(key, row, result, params) {
  const value = row[key];
  const invest = params.currency;
  switch (key) {
    case "date":
      return value;
    case "price":
    case "avg_cost_asset":
      return price(value, result.currency);
    case "fx":
      return result.currency === invest ? "—" : fx(value);
    case "qty":
    case "cum_qty":
      return qty(value, 4, { fixed: boughtFractional(params) });
    case "avg_cost_invest":
      return money(value, invest, { short: false });
    default:
      return money(value, invest);
  }
}

/**
 * 두 열 칸 (F-16): 소수 1자리와 손익 기호. 색은 화면에 보이는 1자리 값의 부호다 (−0.04는 "0.0%"라 색 없음).
 * 값이 없으면(쉰 회차의 이 회차 지금) "—".
 */
export function returnCell(value) {
  if (value === null || value === undefined) return { text: "—", tone: "" };
  const shown = Number(value.toFixed(1));
  return { text: pct(value, 1), tone: shown > 0 ? "pos" : shown < 0 ? "neg" : "" };
}

/**
 * 표 아래 두 열 설명. 괄호는 투자 통화 이름이다. 환율 변동 제외(F-24, include_fx false)에서 종목 통화가
 * 다르면 이 회차 지금은 종목 통화 수익률이라(결정 d72) 괄호를 "(달러, 환율 변동 제외)"로 쓴다.
 * include_fx가 없는 응답은 켬으로 본다.
 */
export function columnsNote(params, result) {
  const fxOff = !fxIncluded(params) && result.currency !== params.currency;
  const unit = fxOff
    ? `${investLabel(result.currency)}, 환율 변동 제외`
    : investLabel(params.currency);
  return (
    "'그날 수익률'은 그 매수일까지 넣은 돈 기준, " +
    `'이 회차 지금'은 그날 산 몫만 지금 팔았을 때(${unit})`
  );
}

/**
 * 결과 머리 둘째 줄의 매수 부분 (F-06). 쉰 회차가 없으면 v1 글 그대로이고, 있으면 "매수일"이라고 쓴다
 * (산 횟수는 카드와 매수 내역 요약에 있다). 종목마다 횟수·첫·끝 매수일이 다르면 범위로 쓴다.
 */
export function headerBuysText(results) {
  const rests = results.some((r) => restCount(r.buys) > 0);
  const kinds = new Set(
    results.map((r) => `${r.summary.buys}|${r.summary.first_buy}|${r.summary.last_buy}`),
  );
  const first = results[0].summary;
  if (kinds.size === 1) {
    const span = `(${first.first_buy} ~ ${first.last_buy})`;
    return rests
      ? `종목마다 매수일 ${n(first.buys)}회 ${span}`
      : `종목마다 ${n(first.buys)}회 매수 ${span}`;
  }
  const counts = results.map((r) => r.summary.buys);
  // 범위 숫자는 v1처럼 천 단위 쉼표 없이 쓴다 (쉰 회차가 없을 때 글이 바뀌지 않게)
  return `${rests ? "매수일" : "매수"} ${Math.min(...counts)}~${Math.max(...counts)}회 (종목마다 다름)`;
}

/** 카드 매수 줄 앞부분: "60회", 쉰 회차가 있으면 "매수일 60회 (15회 쉼)". */
export function cardBuysText(result) {
  const s = result.summary;
  const rests = restCount(result.buys);
  return rests ? `매수일 ${n(s.buys)}회 (${n(rests)}회 쉼)` : `${n(s.buys)}회`;
}

/**
 * 결과 머리의 제목과 둘째 줄 (F-06). 화면(app.js)과 CSV 맨 위 조건 한 줄이 같이 쓴다.
 * results·params는 API 응답의 것이다. 둘째 줄: "기간 · 매수 횟수 · 평가 기준일 종가, 환율".
 */
export function headLines(results, params) {
  const latest = results
    .map((r) => r.data_through)
    .sort()
    .at(-1);
  const from = params.start <= ALL_START ? "상장일" : params.start;
  const fxText = headerFxText(results, params);
  return {
    title: headTitle(params, results.length),
    sub: `${from} ~ ${params.end} · ${headerBuysText(results)} · 평가 ${latest} 종가${fxText}`,
  };
}

// ---------- 평단가 변화 그래프 (F-16, #69) ----------

export const AVG_CHART_TITLE = "평단가가 어떻게 움직였나";
export const AVG_CHART_NOTE = "점이 평단가 선보다 아래면 그 매수는 평단가를 낮춘 매수입니다.";
export const AVG_CHART_EMPTY = "산 회차가 없어 그릴 점이 없습니다.";
/** 가로 눈금은 이보다 많으면 솎는다. */
const MAX_X_TICKS = 10;

/** 좌표는 판 안 0~1 비율이고 소수 4자리로 둔다 (그리는 쪽이 퍼센트로 바꾼다). */
const round4 = (value) => Number(value.toFixed(4));

/**
 * 세로 눈금 글: 모든 눈금을 같은 자리수로 쓴다. 자리수는 간격의 소수 자리수이고, 정수가 아니면 가격처럼
 * 2자리 이상이다 ("$25", "$7.50", "$0.075"). 원화는 늘 정수다. 0도 다른 눈금과 같은 자리수다.
 */
function tickText(value, currency, step) {
  const places = (String(Number(step.toFixed(10))).split(".")[1] ?? "").length;
  const digits = currency === "KRW" || places === 0 ? 0 : Math.max(2, places);
  const text = value.toLocaleString("ko-KR", {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
  if (currency === "KRW") return `${text}원`;
  return currency === "USD" ? `$${text}` : `${text} ${currency}`;
}

/**
 * 가로 눈금: 첫 회차와 연도가 바뀌는 회차마다 연도. 둘보다 적으면 달이 바뀌는 회차마다 "YY-MM".
 * 많으면 첫 것부터 솎고, 첫 눈금이 다음 눈금에 바짝 붙으면 뺀다. lefts[i]는 i번째 회차의 x 자리다.
 */
function buyTicks(dates, lefts) {
  const changes = (cut) =>
    dates.flatMap((date, i) =>
      i === 0 || cut(date) !== cut(dates[i - 1]) ? [{ label: cut(date), left: lefts[i] }] : [],
    );
  let ticks = changes((date) => date.slice(0, 4));
  if (ticks.length < 2) ticks = changes((date) => date.slice(2, 7));
  if (ticks.length > MAX_X_TICKS) {
    const every = Math.ceil(ticks.length / MAX_X_TICKS);
    ticks = ticks.filter((_, i) => i % every === 0);
  }
  // 첫 눈금이 다음 눈금에 바짝 붙으면(12월에 시작한 첫 해) 글이 겹쳐서 뺀다: 첫 간격이 그다음 간격의
  // 절반보다 좁을 때 (결정 보드 d82)
  const gap = (i) => ticks[i + 1].left - ticks[i].left;
  if (ticks.length > 2 && gap(0) < gap(1) / 2) ticks = ticks.slice(1);
  return ticks;
}

/**
 * 평단가 변화 그래프 모델 (F-16). result는 /api/backtest results[] 한 줄이다. 연도·싸게 산 회차
 * 거르기는 쓰지 않는다 (시안). 산 회차가 없으면 null.
 * - x는 회차 순서다: left = (i + 0.5) / n. 쉰 회차도 자리를 차지해 표의 회차 번호·분할 줄과 맞는다.
 * - points: 산 줄(isRest가 아님)의 매수 가격. steps: 누적 평단가 계단선으로, 평단가가 있는 첫 회차부터
 *   끝 회차까지 한 줄씩이다 (쉰 회차는 앞 값 그대로, 정수 주만이라 평단가가 없는 앞 회차는 비운다).
 * - 세로 범위는 0 ~ max(매수 가격, 지금 가격) × 1.1이고 눈금은 5개 이하다.
 * - splits: 분할일 전 마지막 회차와 그다음 회차 사이(left = k / n). 그 앞에 회차가 없으면 뺀다.
 *   오른쪽 끝에 가까우면(0.8 넘음) 글을 선 왼쪽에 둔다 (side "left").
 */
export function avgCostChart(result) {
  const cur = result.currency;
  const buys = result.buys;
  const total = buys.length;
  const bought = buys.flatMap((row, i) => (isRest(row) ? [] : [{ row, i }]));
  if (!bought.length) return null;
  const prices = bought.map((b) => b.row.price);
  const evalPrice = result.summary.eval_price ?? null;
  const hi = Math.max(...prices, evalPrice ?? 0) * 1.1;
  const top = (value) => round4(1 - value / hi);
  const lefts = buys.map((_, i) => round4((i + 0.5) / total));
  const points = bought.map(({ row, i }) => ({
    no: i + 1,
    date: row.date,
    price: row.price,
    left: lefts[i],
    top: top(row.price),
    title: `${row.date} ${price(row.price, cur)} (그때 평단가 ${price(row.avg_cost_asset, cur)})`,
  }));
  const present = (value) => value !== null && value !== undefined;
  const first = buys.findIndex((row) => present(row.avg_cost_asset));
  const steps = (first < 0 ? [] : buys.slice(first)).map((row, j) => ({
    no: first + j + 1,
    value: row.avg_cost_asset,
    left: lefts[first + j],
    top: top(row.avg_cost_asset),
  }));
  const last = steps.at(-1) ?? null;
  const end = last ? { value: last.value, text: price(last.value, cur) } : null;
  const now =
    evalPrice === null
      ? null
      : { value: evalPrice, text: price(evalPrice, cur), top: top(evalPrice) };
  const splits = splitsOf(result.notes)
    .sort((a, b) => (a.date < b.date ? -1 : 1))
    .flatMap((split) => {
      const k = buys.filter((row) => row.date < split.date).length;
      if (!k) return [];
      const left = round4(k / total);
      const label = `${split.ratio} 분할 ${split.date}`;
      return [{ ...split, left, label, side: left > 0.8 ? "left" : "right" }];
    });
  const unit = cur === "KRW" ? 1 : hi < 1 ? 0.0001 : 0.01;
  const ticks = priceTicks(0, hi, unit, { steps: [1, 2, 2.5, 5], max: 5 });
  const step = ticks.length > 1 ? ticks[0] - ticks[1] : unit;
  const rests = total - bought.length;
  const count = rests
    ? `매수일 ${n(total)}회 중 산 날 ${n(bought.length)}회`
    : `${n(total)}회 매수`;
  const range = `${price(Math.min(...prices), cur)} ~ ${price(Math.max(...prices), cur)}`;
  const tail = [end ? `누적 평단가 마지막 ${end.text}` : null, now ? `지금 가격 ${now.text}` : null]
    .filter(Boolean)
    .join(", ");
  const splitText = splits.length
    ? ` 분할 ${splits.map((sp) => `${sp.date} ${sp.ratio}`).join(", ")}.`
    : "";
  return {
    currency: cur,
    count: total,
    points,
    steps,
    end,
    now,
    splits,
    yTicks: ticks.map((v) => ({ label: tickText(v, cur, step), top: top(v) })),
    xTicks: buyTicks(
      buys.map((row) => row.date),
      lefts,
    ),
    legend: [
      { key: "price", label: "매수 가격" },
      { key: "avg", label: "누적 평단가" },
      ...(now ? [{ key: "now", label: `지금 가격 ${now.text}` }] : []),
    ],
    aria:
      `${result.symbol} 평단가 변화 그래프. ${count}, 매수 가격 ${range}.` +
      `${tail ? ` ${tail}.` : ""}${splitText}`,
  };
}

// ---------- CSV 옵션 (F-16, #69) ----------

/** CSV 패널 기본값. 결과 머리 [CSV]는 이 값으로 바로 내려받는다. symbol은 쓸 때 보는 종목을 넣는다. */
export const CSV_DEFAULTS = { scope: "all", invest: true, daily: false, header: true };
const DAILY_FAILED = "날마다 평가금을 받지 못했습니다.";
export const DAILY_STALE =
  "그사이 주가 데이터가 바뀌어 화면의 결과와 맞지 않습니다. 다시 계산한 뒤 내려받아 주세요.";

/**
 * CSV 맨 위 조건 한 줄 (결정 보드 d82): 결과 머리 제목 · 둘째 줄, 그 뒤에 기본값이 아닌 고급 조건
 * (정수 주만·수수료·양도세 반영). results는 파일에 담는 결과들이다.
 */
export function csvCondition(results, params) {
  const { title, sub } = headLines(results, params);
  return [title, sub, ...advancedTags(params)].join(" · ");
}

/** CSV 패널의 고르기 글 (시안). data는 응답 { results, params }, symbol은 지금 보는 종목이다. */
export function csvChoices(data, symbol) {
  const { results, params } = data;
  const rows = (list) => n(list.reduce((sum, r) => sum + r.buys.length, 0));
  // 지금 종목만 글은 파일에 실제로 담는 종목(csvResults: 결과에 없으면 첫 종목)으로 쓴다
  const one = csvResults(data, { scope: "one", symbol });
  const days = Math.max(...results.map((r) => r.summary.trading_days ?? 0));
  return {
    all: `모든 종목 (${n(results.length)}개, ${rows(results)}줄)`,
    one: `지금 보는 종목만 (${one[0].symbol}, ${rows(one)}줄)`,
    invest: `${investLabel(params.currency)} 평단가 · 누적 투자금`,
    daily: `날마다 평가금 (약 ${n(days)}줄 × 종목)`,
    header: "맨 위에 조건 한 줄",
  };
}

/** 파일에 담는 결과들: 지금 종목만이면 그 종목 하나(결과에 없으면 첫 종목), 아니면 모두. */
function csvResults(data, options) {
  if (options.scope !== "one") return data.results;
  const one = data.results.find((r) => r.symbol === options.symbol) ?? data.results[0];
  return [one];
}

/** 파일에 담는 종목 코드들 (날마다 평가금도 이 종목들만 다시 받는다). */
export function csvSymbols(data, options) {
  return csvResults(data, options).map((r) => r.symbol);
}

/** 파일 이름: 적립식_{담은 종목들}_{시작}_{끝}.csv. 지금 종목만이면 그 종목 하나다. */
export function csvName(data, options) {
  return csvFileName({ ...data.params, symbols: csvSymbols(data, options) });
}

/**
 * CSV 파일 { name, text }. options는 { scope: "all" | "one", symbol, invest, daily, header }다.
 * 날마다 평가금을 켰으면 daily({ [종목]: daily })를 줘야 한다 (블록이 조용히 빠진 파일을 만들지 않는다).
 * 지금 종목만이면 이름과 조건 한 줄도 그 종목 하나로 쓴다. 환율 변동 제외(params.include_fx false)
 * 결과면 날마다 머리에 그 표시를 붙인다 (조건 한 줄을 끈 파일에서도 알 수 있게, 결정 보드 d101).
 */
export function csvFile(data, options, daily = null) {
  if (options.daily && !daily) throw new Error("날마다 평가금 데이터가 없습니다");
  const results = csvResults(data, options);
  const { params } = data;
  return {
    name: csvName(data, options),
    text: buysCsv(results, params.currency, {
      invest: options.invest,
      head: options.header ? csvCondition(results, params) : null,
      daily: options.daily ? daily : null,
      includeFx: fxIncluded(params),
    }),
  };
}

/**
 * 다시 받은 응답(include_daily)에서 날마다 평가금을 꺼낸다 → { daily, error } (하나는 null).
 * reply는 연결 실패면 null, 아니면 { status, json }. symbols 종목마다 daily가 있고, 기준일과 마지막
 * 평가금이 화면(data)의 결과와 같아야 한다. 그사이 캐시가 새 거래일로 바뀌었으면 매수 내역과 어긋나므로
 * 다시 계산하라고 알린다 (결정 보드 d82).
 */
export function dailyOf(data, reply, symbols) {
  const fail = (reason) => ({ daily: null, error: `${DAILY_FAILED} ${reason}` });
  if (reply === null || reply === undefined) return fail("서버에 연결하지 못했습니다.");
  if (reply.status !== 200 || !reply.json) {
    return fail(`서버가 계산하지 못했습니다 (HTTP ${reply.status}).`);
  }
  const daily = {};
  for (const symbol of symbols) {
    const fresh = (reply.json.results ?? []).find((r) => r.symbol === symbol);
    if (!fresh) {
      const line = (reply.json.errors ?? []).find((e) => e.symbol === symbol);
      return fail(line?.message ?? `${symbol} 결과가 없습니다.`);
    }
    if (!fresh.daily) return fail("응답에 날마다 평가금이 없습니다.");
    const shown = data.results.find((r) => r.symbol === symbol);
    const same =
      shown &&
      fresh.data_through === shown.data_through &&
      fresh.daily.value.at(-1) === shown.summary.value;
    if (!same) return { daily: null, error: DAILY_STALE };
    daily[symbol] = fresh.daily;
  }
  return { daily, error: null };
}
