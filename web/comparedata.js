// 나란히 비교 (F-21 2/4): 글, 요청 본문, 색 자리, 칸 상태, 상태 줄 글. DOM·window·fetch를 쓰지 않는다.
// 화면은 compare.js가 그린다 (상세 설계 5절 "나란히 비교").
//
// 칸 상태 (ColumnState)
//   { loading: true }                                   계산 중 (compare.js가 만든다)
//   { ok: true, data }                                  data는 /api/backtest 응답 {params, results, errors, chart}
//   { ok: false, title, detail, retry }                 실패. retry가 참이면 [다시 시도]를 둔다

import { MAX_SYMBOLS, backtestBody } from "./conditions.js";
import { savedCond } from "./saveddata.js";

export const COMPARE_TITLE = "나란히 비교";
export const COMPARE_BUTTON = "고른 2개 비교";
export const COMPARE_CLOSE = "비교 닫기";
export const COMPARE_LOADING = "두 조건을 계산하는 중입니다…";
export const COMPARE_DONE = "두 조건을 계산했습니다";
export const COMPARE_ONE_FAILED = "두 조건 중 1개는 계산하지 못했습니다";
export const COMPARE_ALL_FAILED = "두 조건 모두 계산하지 못했습니다";
export const COLUMN_LOADING = "계산하는 중…";

const FAILED = "계산하지 못했습니다";
const OFFLINE = "서버에 연결하지 못했습니다. 서버가 켜져 있는지 확인하고 다시 시도해 주세요.";
const CHECK_INPUT = "입력을 확인해 주세요";
const NOTHING = "계산할 수 있는 종목이 없습니다.";

/** 칸을 그리다 던졌을 때. 요약 화면(app.js run)의 그리기 실패와 같은 글이고, 다시 시도는 없다. */
export const DRAW_FAILED = Object.freeze({
  ok: false,
  title: FAILED,
  detail: "결과를 화면에 그리지 못했습니다. 새로고침한 뒤 다시 시도해 주세요.",
  retry: false,
});

/** 저장한 조건(query) → /api/backtest 요청 본문. 서랍에서 그 줄을 눌러 계산할 때와 같다. */
export function compareBody(query) {
  return backtestBody(savedCond(query));
}

/**
 * 두 칸의 종목 → 색 자리 (0..7). 왼쪽 칸 종목 순서대로 매기고, 이어서 오른쪽 칸에만 있는 종목을
 * 매긴다. 같은 종목은 두 칸에서 같은 자리다 (색은 종목에 붙는다). 8개를 넘으면 처음부터 다시 돈다.
 */
export function compareSlots(leftCodes, rightCodes) {
  const slots = new Map();
  for (const code of [...leftCodes, ...rightCodes]) {
    if (!slots.has(code)) slots.set(code, slots.size % MAX_SYMBOLS);
  }
  return slots;
}

function failed(detail, retry) {
  return { ok: false, title: FAILED, detail, retry };
}

/**
 * /api/backtest 답 → 칸 상태. reply는 연결 실패면 null, 아니면 { status, json }이다.
 * 글은 요약 화면(app.js run·renderResult)과 같다. 422는 같은 조건이면 답도 같아 다시 시도를 두지 않는다.
 */
export function columnState(reply) {
  if (!reply) return failed(OFFLINE, true);
  const { status, json } = reply;
  if (status === 422) {
    const messages = (json?.detail ?? []).map((d) => d?.message).filter(Boolean);
    return failed(messages.join(" · ") || CHECK_INPUT, false);
  }
  if (status !== 200 || !json || !Array.isArray(json.results)) {
    return failed(`서버가 계산하지 못했습니다 (HTTP ${status}). 잠시 뒤 다시 시도해 주세요.`, true);
  }
  if (!json.results.length) {
    const reasons = (json.errors ?? []).map((e) => `${e.symbol}: ${e.message}`).join(" ");
    return failed(reasons || NOTHING, true);
  }
  return { ok: true, data: json };
}

/** 상태 줄 글: 하나라도 계산 중이면 계산 중, 아니면 실패한 칸 수에 따라. */
export function compareStatus(columns) {
  if (columns.some((c) => c?.loading)) return COMPARE_LOADING;
  const bad = columns.filter((c) => c?.ok === false).length;
  if (bad === 0) return COMPARE_DONE;
  return bad === 1 ? COMPARE_ONE_FAILED : COMPARE_ALL_FAILED;
}
