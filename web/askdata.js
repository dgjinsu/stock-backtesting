// 말로 묻기 (F-25): 스위치 저장, 쓸 수 있나 판정, 질문 칸 키 판단, 요청 본문, 응답 읽기,
// 패널 조건에 합치기, 안내 글.
// DOM·window·현재 시각을 쓰지 않는다. 저장소·오늘·응답을 인자로 받아 node --test로 시험한다.
// 화면은 ask.js가 그린다 (상세 설계 5절 "말로 묻기"). 질문 글은 여기서 저장하거나 주소에 싣지 않는다.

import {
  ALL_START,
  amountAfterCurrency,
  anchorOf,
  backtestBody,
  shiftYears,
} from "./conditions.js";
import { FX_OFF_TAG, advancedTags, freqText, money, ruleTag } from "./format.js";

/** 켜기 스위치를 기억하는 localStorage 키. 켬은 "1"만이고 끄면 키를 지운다 (결정 d107). */
export const ASK_ENABLED_KEY = "ask-enabled";
/** 질문 길이 한도 (글자). index.html의 maxlength, 서버 MAX_QUESTION_CHARS와 같다. */
export const ASK_MAX_CHARS = 300;
const BACKENDS = ["claude-code", "api"];

const README_HINT = '준비 방법은 README의 "말로 묻기 준비"에 있습니다.';
const OTHERS_OK = "나머지 기능은 그대로 쓸 수 있습니다.";
const NOTE_TAIL = "AI는 질문을 조건으로 바꾸기만 하고, 숫자는 이 앱이 계산합니다.";

export const ASK_OFF =
  "말로 묻기가 꺼져 있습니다. 켜면 질문 글과 지금 조건이 Anthropic으로 전송됩니다.";
/** 켜짐이고 쓸 수 있을 때 질문 칸 아래 안내 (방법별). */
export const ASK_READY = Object.freeze({
  "claude-code":
    "질문 글과 지금 조건이 이 PC의 Claude Code를 거쳐 Anthropic으로 전송되고, " +
    `Claude Code가 로그인한 계정의 사용량에서 나갑니다. ${NOTE_TAIL}`,
  api: `질문 글과 지금 조건이 Anthropic(Claude API)으로 전송되고, 질문마다 요금이 나옵니다. ${NOTE_TAIL}`,
});
/** 켜짐인데 쓸 수 없을 때 (방법별, 결정 d108: 로그인 안 됨은 처음 물을 때 알린다). */
export const ASK_UNAVAILABLE = Object.freeze({
  "claude-code": `이 PC에서 Claude Code를 찾지 못했거나 실행하지 못해 쓸 수 없습니다. ${README_HINT} ${OTHERS_OK}`,
  api: `Claude API 키가 없어 쓸 수 없습니다. ${README_HINT} ${OTHERS_OK}`,
});
export const ASK_STATUS_FAILED = "말로 묻기 상태를 확인하지 못했습니다. 새로고침해 주세요.";
export const ASK_BUSY_STATUS = "질문을 조건으로 바꾸는 중입니다…";
export const ASK_LABEL = "묻기";
export const ASK_BUSY_LABEL = "묻는 중…";
export const ASK_INVALID = "조건을 채웠습니다. 표시된 칸을 고친 뒤 계산하기를 눌러 주세요.";
export const ASK_OFFLINE =
  "서버에 연결하지 못했습니다. 서버가 켜져 있는지 확인하고 다시 시도해 주세요.";
/** 빈 질문. 서버 FIELD_MESSAGES["question"]과 같은 글이다. */
export const ASK_EMPTY = `질문은 1~${ASK_MAX_CHARS}자로 넣어 주세요`;
export const ASK_TITLE = "질문을 이렇게 이해했습니다:";
const ASK_KEPT = "질문에 없는 조건은 조건 패널 값을 그대로 썼습니다";

/** 스위치가 켜졌는지. 저장소 값이 "1"일 때만 true. 저장소가 없거나 읽기가 던지면 false. */
export function readAskEnabled(storage) {
  try {
    return storage?.getItem(ASK_ENABLED_KEY) === "1";
  } catch {
    return false;
  }
}

/** 켜면 "1"을 쓰고 끄면 지운다. 썼으면 true, 던지면 false (그때는 이 화면에서만 바뀐다). */
export function writeAskEnabled(storage, on) {
  try {
    if (on) storage.setItem(ASK_ENABLED_KEY, "1");
    else storage.removeItem(ASK_ENABLED_KEY);
    return true;
  } catch {
    return false;
  }
}

/**
 * GET /api/ask 답. reply는 연결 실패면 null, 아니면 { status, json }.
 * 200이고 available이 참·거짓이고 backend가 아는 값일 때만 { available, backend }, 아니면 null.
 */
export function readAskStatus(reply) {
  const json = reply?.status === 200 ? reply.json : null;
  if (typeof json?.available !== "boolean" || !BACKENDS.includes(json.backend)) return null;
  return { available: json.available, backend: json.backend };
}

/**
 * 질문 칸·[묻기]를 잠글지와 질문 칸 아래 안내. status는 "loading"(GET 답 전), "failed"(받지 못함),
 * 또는 readAskStatus 값이다. 꺼짐이면 무엇이든 꺼짐 안내다.
 */
export function askGate(enabled, status) {
  if (!enabled) return { locked: true, hint: ASK_OFF };
  if (status === "loading") return { locked: true, hint: "" };
  if (!status || status === "failed") return { locked: true, hint: ASK_STATUS_FAILED };
  if (!status.available) return { locked: true, hint: ASK_UNAVAILABLE[status.backend] };
  return { locked: false, hint: ASK_READY[status.backend] };
}

/**
 * 질문 칸(여러 줄 textarea, #132)의 keydown을 어떻게 다룰지.
 * - "pass": 브라우저에 맡긴다. Enter가 아닌 키, Shift+Enter(줄바꿈)
 * - "block": 막기만 한다. Ctrl·Alt·Meta를 같이 누른 Enter (Shift가 같이 눌려도)
 * - "wait": 막고, 한글 조합이 끝난 뒤(compositionend) 한 번 묻는다
 * - "submit": 막고 바로 묻는다. 조합이 먼저 끝나고 온 Enter(맥 사파리, isComposing false·keyCode 229)도
 */
export function askEnterAction(event) {
  if (event.key !== "Enter") return "pass";
  if (event.altKey || event.ctrlKey || event.metaKey) return "block";
  if (event.shiftKey) return "pass";
  return event.isComposing ? "wait" : "submit";
}

/** 유한한 수면 그대로, 아니면 null. */
function finite(value) {
  return Number.isFinite(value) ? value : null;
}

/**
 * POST /api/ask 본문. conditions는 backtestBody의 칸에서 ma_days·switch_ref를 뺀 12칸이다.
 * 빈 값은 키를 남기고 null로 보낸다 (JSON.stringify가 undefined 키를 빼면 서버가 422로 막는다).
 */
export function askBody(question, cond) {
  const { ma_days: _ma, switch_ref: _ref, ...conditions } = backtestBody(cond);
  return {
    question: String(question ?? "").trim(),
    conditions: {
      ...conditions,
      start: cond.start || null,
      end: cond.end || null,
      anchor: anchorOf(cond) ?? null,
      amount: finite(cond.amount),
      fee_pct: finite(cond.fee),
    },
  };
}

/** 모양을 모르는 실패 글. */
function unknownFailure(status) {
  return `서버가 질문을 처리하지 못했습니다 (HTTP ${status}). 잠시 뒤 다시 물어봐 주세요.`;
}

/** 비지 않은 글만, 같은 글은 한 번. */
function messages(items) {
  const lines = [];
  for (const item of Array.isArray(items) ? items : []) {
    const text = item?.message;
    if (typeof text === "string" && text && !lines.includes(text)) lines.push(text);
  }
  return lines;
}

/**
 * POST /api/ask 답. reply는 연결 실패면 null, 아니면 { status, json }.
 * filled면 { filled: true, conditions, notices }, 아니면 질문 칸 아래에 적을 { filled: false, lines }.
 */
export function readAskReply(reply) {
  if (!reply) return { filled: false, lines: [ASK_OFFLINE] };
  const { status, json } = reply;
  if (status === 200 && json && Array.isArray(json.notices)) {
    const notices = messages(json.notices);
    const conditions = json.conditions;
    if (json.outcome === "filled" && conditions && typeof conditions === "object") {
      return { filled: true, conditions, notices };
    }
    if (json.outcome === "none" && notices.length) return { filled: false, lines: notices };
  }
  if (status === 422) {
    const lines = messages(json?.detail);
    if (lines.length) return { filled: false, lines };
  }
  const message = json?.detail?.message;
  if (status !== 200 && typeof message === "string" && message) {
    return { filled: false, lines: [message] };
  }
  return { filled: false, lines: [unknownFailure(status)] };
}

/** 응답 칸에 값이 있는가 (키가 없거나 null이면 아니다). */
function has(filled, key) {
  return filled?.[key] !== undefined && filled[key] !== null;
}

/**
 * 응답 conditions를 지금 조건에 합친다. 값이 온 칸만 바꾸고 나머지는 cond 그대로다.
 * today는 한국 날짜(YYYY-MM-DD). 새 객체를 돌려주고 cond는 바꾸지 않는다. 끝날짜가 오늘보다 늦은
 * 것 같은 잘못은 거르지 않는다 (패널 검사가 맡는다, 상세 설계 7절).
 */
export function mergeAsk(cond, filled, today) {
  const next = { ...cond, codes: [...cond.codes] };
  if (has(filled, "symbols")) next.codes = [...filled.symbols];
  if (has(filled, "period")) {
    const period = filled.period;
    if (period.kind === "years") {
      next.end = today;
      next.start = shiftYears(today, period.years);
    } else if (period.kind === "all") {
      next.start = ALL_START;
      next.end = today;
    } else if (period.kind === "dates") {
      next.start = period.start;
      next.end = period.end ?? today;
    }
  }
  if (has(filled, "freq")) next.freq = filled.freq;
  if (has(filled, "anchor")) {
    if (next.freq === "weekly") next.weekDay = filled.anchor;
    else if (next.freq === "monthly") next.monthDay = filled.anchor;
  }
  if (has(filled, "currency")) {
    // 통화 버튼을 누른 것과 같다: 금액이 앞 통화의 기본값이면 새 통화의 기본값으로
    if (!has(filled, "amount")) {
      next.amount = amountAfterCurrency(next.amount, cond.currency, filled.currency);
    }
    next.currency = filled.currency;
  }
  if (has(filled, "amount")) next.amount = filled.amount;
  if (has(filled, "rule")) next.rule = filled.rule;
  if (has(filled, "fractional")) next.fractional = filled.fractional;
  if (has(filled, "fee_pct")) next.fee = filled.fee_pct;
  if (has(filled, "tax")) next.tax = filled.tax;
  if (has(filled, "include_fx")) next.includeFx = filled.include_fx;
  return next;
}

/** 기간 날짜 글. 시작이 "전체"면 상장일 (조건 줄 condLine과 같다). */
function range(cond) {
  return `${cond.start <= ALL_START ? "상장일" : cond.start} ~ ${cond.end}`;
}

/** 채운 기간 글. */
function periodText(period, cond) {
  if (period.kind === "years") return `기간 최근 ${period.years}년 (${range(cond)})`;
  if (period.kind === "all") return `기간 전체 (${range(cond)})`;
  return `기간 ${range(cond)}`;
}

/**
 * 결과 위 상자 글. filled는 응답 conditions, cond는 mergeAsk로 합친 조건이다.
 * 첫 문장은 채운 칸을 조건 패널 순서로, 둘째 문장은 종목·기간·주기·금액 가운데 채우지 않은 것의
 * 패널 값이다 (모두 채웠으면 없다). 매수 규칙·고급 설정은 채웠을 때만, 기본값이어도 패널 이름으로 적는다
 * (2026-12-11 사용자 답). `${title} ${detail}`이 한 문단이다 (alertBox가 굵은 title 뒤에 붙인다).
 */
export function askSummary(filled, cond) {
  const params = { ...backtestBody(cond) };
  const freqFilled = has(filled, "freq") || has(filled, "anchor");
  const amountFilled = has(filled, "amount") || has(filled, "currency");
  const said = [];
  const kept = [];
  const codes = cond.codes.join("·");
  if (has(filled, "symbols")) said.push(`종목 ${codes}`);
  else kept.push(codes);
  if (has(filled, "period")) said.push(periodText(filled.period, cond));
  else kept.push(range(cond));
  const freq = freqText(params.freq, params.anchor);
  if (freqFilled) said.push(`주기 ${freq}`);
  else kept.push(freq);
  const amount = money(params.amount, params.currency);
  if (amountFilled) said.push(`금액 ${amount}`);
  else kept.push(amount);
  if (has(filled, "rule")) said.push(ruleTag({ rule: filled.rule }) ?? "매수 규칙 기본");
  if (has(filled, "fractional")) {
    said.push(advancedTags({ fractional: filled.fractional })[0] ?? "소수점 매수");
  }
  if (has(filled, "fee_pct")) {
    said.push(advancedTags({ fee_pct: filled.fee_pct })[0] ?? `수수료 ${filled.fee_pct}%`);
  }
  if (has(filled, "tax")) said.push(advancedTags({ tax: filled.tax })[0] ?? "양도세 반영 안 함");
  if (has(filled, "include_fx")) said.push(filled.include_fx ? "환율 변동 포함" : FX_OFF_TAG);
  const first = said.length ? `${said.join(" · ")}.` : "";
  const second = kept.length ? `${ASK_KEPT} (${kept.join(" · ")}).` : "";
  return { title: ASK_TITLE, detail: [first, second].filter(Boolean).join(" ") };
}
