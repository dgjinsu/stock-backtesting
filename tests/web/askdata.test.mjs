// web/askdata.js 말로 묻기의 DOM 없는 부분 (F-25 7/8, 이슈 #120): 글 상수, 스위치 읽기·쓰기,
// GET·POST /api/ask 답 읽기, 잠금과 안내 고르기, 요청 본문, 합치기, "질문을 이렇게 이해했습니다" 글.
// node --test로 돈다. 함수 이름·반환 모양·규칙은 이슈 #120의 설계 메모(architect)를, 문구는 이슈 본문을,
// 기본값을 채웠을 때의 상자 글은 이슈 #120 "사용자 답 (2026-12-11)" 1을 따른다.
// 서버 글(안내·실패·422)은 상세 설계 4절 `POST /api/ask` 표에서 옮겼다.
// 끝에는 index.html(질문 칸·[묻기]·스위치), ask.js·askdata.js(innerHTML 없음), README(절 제목)를
// 글로 읽어 보는 완료 기준이 있다.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { COND_DEFAULTS, backtestBody } from "../../web/conditions.js";
import {
  ASK_BUSY_LABEL,
  ASK_BUSY_STATUS,
  ASK_EMPTY,
  ASK_ENABLED_KEY,
  ASK_INVALID,
  ASK_LABEL,
  ASK_MAX_CHARS,
  ASK_OFF,
  ASK_OFFLINE,
  ASK_READY,
  ASK_STATUS_FAILED,
  ASK_TITLE,
  ASK_UNAVAILABLE,
  askBody,
  askEnterAction,
  askGate,
  askSummary,
  mergeAsk,
  readAskEnabled,
  readAskReply,
  readAskStatus,
  writeAskEnabled,
} from "../../web/askdata.js";

/** 오늘 (한국 날짜). 완료 기준이 2026-12-10으로 고정한다. */
const TODAY = "2026-12-10";

/**
 * 처음 패널 (완료 기준): QQQ·QLD, 2021-12-11 ~ 2026-12-10, 매월 1일, 200만원 KRW, 규칙·고급 설정 기본.
 * 한 테스트가 바꿔도 다른 테스트에 번지지 않게 얼려 둔다.
 */
const PANEL = Object.freeze({
  codes: Object.freeze(["QQQ", "QLD"]),
  start: "2021-12-11",
  end: "2026-12-10",
  ...COND_DEFAULTS,
});

/** 끝날짜가 오늘이 아닌 패널. 기간을 채우면 끝날짜가 오늘로 바뀌는지 본다. */
const OLD_END = Object.freeze({ ...PANEL, end: "2025-06-30" });

// ---------- 이슈 본문의 글 ----------

const OFF = "말로 묻기가 꺼져 있습니다. 켜면 질문 글과 지금 조건이 Anthropic으로 전송됩니다.";
const READY = {
  "claude-code":
    "질문 글과 지금 조건이 이 PC의 Claude Code를 거쳐 Anthropic으로 전송되고, " +
    "Claude Code가 로그인한 계정의 사용량에서 나갑니다. " +
    "AI는 질문을 조건으로 바꾸기만 하고, 숫자는 이 앱이 계산합니다.",
  api:
    "질문 글과 지금 조건이 Anthropic(Claude API)으로 전송되고, 질문마다 요금이 나옵니다. " +
    "AI는 질문을 조건으로 바꾸기만 하고, 숫자는 이 앱이 계산합니다.",
};
const UNAVAILABLE = {
  "claude-code":
    "이 PC에서 Claude Code를 찾지 못했거나 실행하지 못해 쓸 수 없습니다. " +
    '준비 방법은 README의 "말로 묻기 준비"에 있습니다. 나머지 기능은 그대로 쓸 수 있습니다.',
  api:
    "Claude API 키가 없어 쓸 수 없습니다. " +
    '준비 방법은 README의 "말로 묻기 준비"에 있습니다. 나머지 기능은 그대로 쓸 수 있습니다.',
};
const STATUS_FAILED = "말로 묻기 상태를 확인하지 못했습니다. 새로고침해 주세요.";
const OFFLINE = "서버에 연결하지 못했습니다. 서버가 켜져 있는지 확인하고 다시 시도해 주세요.";
const INVALID = "조건을 채웠습니다. 표시된 칸을 고친 뒤 계산하기를 눌러 주세요.";

// ---------- 서버 글 (상세 설계 4절 POST /api/ask) ----------

const NOT_FOUND_SOME = "찾지 못한 종목: AAAAAA. 코드나 영문 이름으로 다시 물어봐 주세요.";
const ADVICE = "종목 추천과 전망은 답하지 않습니다. 과거에 이렇게 샀다면 어땠는지만 계산합니다.";
const IGNORED = "조건 패널에 없는 내용은 반영하지 않았습니다.";
const OFF_TOPIC = "적립식 백테스트 조건을 묻는 질문이 아니어서 계산하지 않았습니다.";
const QUESTION_422 = "질문은 1~300자로 넣어 주세요";
const CONDITIONS_422 = "조건 패널 값을 읽지 못했습니다. 새로고침한 뒤 다시 물어봐 주세요";
const LOOKUP = "종목을 확인하지 못했습니다. 잠시 뒤 다시 물어봐 주세요.";
const LIMIT = "오늘 질문 한도 50회를 다 썼습니다. 한국 시각 자정이 지나면 다시 쓸 수 있습니다.";
const TIMEOUT = "30초 안에 답을 받지 못했습니다. 잠시 뒤 다시 물어봐 주세요.";
const AUTH_CLAUDE_CODE =
  "Claude Code에 로그인돼 있지 않거나 로그인이 받아들여지지 않았습니다. " +
  "터미널에서 claude를 켜 로그인한 뒤 다시 물어봐 주세요.";
const NO_KEY_API =
  "Claude API 키가 없어 말로 묻기를 쓸 수 없습니다. " +
  '준비 방법은 README의 "말로 묻기 준비"에 있습니다.';

// ---------- 가짜 저장소 ----------

const securityError = () => new DOMException("저장소를 쓸 수 없음", "SecurityError");

/**
 * Map으로 만든 가짜 localStorage (getItem·setItem·removeItem). initial은 키 → 글.
 * fail에 메서드 이름을 넣으면 그 메서드가 SecurityError를 던진다.
 * calls에 부른 순서대로 [메서드, 키] (setItem은 [메서드, 키, 값])를 남긴다.
 */
function fakeStorage(initial = {}, { fail = [] } = {}) {
  const map = new Map(Object.entries(initial));
  const calls = [];
  const guard = (name) => {
    if (fail.includes(name)) throw securityError();
  };
  return {
    map,
    calls,
    getItem(key) {
      calls.push(["getItem", key]);
      guard("getItem");
      return map.has(key) ? map.get(key) : null;
    },
    setItem(key, value) {
      calls.push(["setItem", key, value]);
      guard("setItem");
      map.set(key, String(value));
    },
    removeItem(key) {
      calls.push(["removeItem", key]);
      guard("removeItem");
      map.delete(key);
    },
  };
}

// ---------- 상수 ----------

test("ASK_ENABLED_KEY·ASK_MAX_CHARS: 스위치 키 ask-enabled, 질문은 300자까지", () => {
  assert.equal(ASK_ENABLED_KEY, "ask-enabled");
  assert.equal(ASK_MAX_CHARS, 300); // 서버 MAX_QUESTION_CHARS (상세 설계 4절)
});

test("안내 글 상수: 꺼짐·방법별 쓸 수 있음·방법별 쓸 수 없음·상태 확인 실패가 이슈 글 그대로", () => {
  assert.equal(ASK_OFF, OFF);
  assert.equal(ASK_READY["claude-code"], READY["claude-code"]);
  assert.equal(ASK_READY.api, READY.api);
  assert.equal(ASK_UNAVAILABLE["claude-code"], UNAVAILABLE["claude-code"]);
  assert.equal(ASK_UNAVAILABLE.api, UNAVAILABLE.api);
  assert.equal(ASK_STATUS_FAILED, STATUS_FAILED);
});

test("묻기 글 상수: [묻기]·묻는 중·상태 줄·검사에 걸림·연결 실패·상자 제목이 이슈 글 그대로", () => {
  assert.equal(ASK_LABEL, "묻기");
  assert.equal(ASK_BUSY_LABEL, "묻는 중…"); // U+2026
  assert.equal(ASK_BUSY_STATUS, "질문을 조건으로 바꾸는 중입니다…");
  assert.equal(ASK_INVALID, INVALID);
  assert.equal(ASK_OFFLINE, OFFLINE);
  assert.equal(ASK_TITLE, "질문을 이렇게 이해했습니다:");
});

test("ASK_EMPTY: 빈 질문 글은 서버 422 question 글과 같다 (설계 메모 새로 정함 5)", () => {
  assert.equal(ASK_EMPTY, QUESTION_422);
});

// ---------- 스위치 읽기·쓰기 (완료 기준 1, 더 볼 것 11) ----------

const ENABLED_CASES = [
  { id: "키 없음 → 꺼짐", storage: () => fakeStorage(), want: false },
  { id: '"0" → 꺼짐', storage: () => fakeStorage({ "ask-enabled": "0" }), want: false },
  { id: '"true" → 꺼짐', storage: () => fakeStorage({ "ask-enabled": "true" }), want: false },
  {
    id: "getItem이 던짐(SecurityError) → 꺼짐",
    storage: () => fakeStorage({ "ask-enabled": "1" }, { fail: ["getItem"] }),
    want: false,
  },
  { id: "저장소 없음(null) → 꺼짐", storage: () => null, want: false },
  { id: '"1" → 켜짐', storage: () => fakeStorage({ "ask-enabled": "1" }), want: true },
];

for (const { id, storage, want } of ENABLED_CASES) {
  test(`readAskEnabled: ${id}`, () => {
    assert.equal(readAskEnabled(storage()), want);
  });
}

test('readAskEnabled: "ask-enabled" 키만 읽는다', () => {
  const storage = fakeStorage({ "ask-enabled": "1" });
  readAskEnabled(storage);
  assert.deepEqual(storage.calls, [["getItem", "ask-enabled"]]);
});

test('writeAskEnabled: 켜면 "ask-enabled"에 "1"을 쓰고 true', () => {
  const storage = fakeStorage();
  assert.equal(writeAskEnabled(storage, true), true);
  assert.deepEqual(storage.calls, [["setItem", "ask-enabled", "1"]]);
  assert.equal(readAskEnabled(storage), true);
});

test('writeAskEnabled: 끄면 "ask-enabled"를 지우고 true ("0"을 쓰지 않는다)', () => {
  const storage = fakeStorage({ "ask-enabled": "1" });
  assert.equal(writeAskEnabled(storage, false), true);
  assert.deepEqual(storage.calls, [["removeItem", "ask-enabled"]]);
  assert.equal(storage.map.has("ask-enabled"), false);
});

const WRITE_FAIL_CASES = [
  { id: "켤 때 setItem이 던짐", on: true, storage: () => fakeStorage({}, { fail: ["setItem"] }) },
  {
    id: "끌 때 removeItem이 던짐",
    on: false,
    storage: () => fakeStorage({ "ask-enabled": "1" }, { fail: ["removeItem"] }),
  },
  { id: "저장소 없음(null)에 켬", on: true, storage: () => null },
  { id: "저장소 없음(null)에 끔", on: false, storage: () => null },
];

for (const { id, on, storage } of WRITE_FAIL_CASES) {
  test(`writeAskEnabled: ${id} → false (던지지 않는다)`, () => {
    assert.equal(writeAskEnabled(storage(), on), false);
  });
}

// ---------- GET /api/ask 답 읽기 (더 볼 것 12) ----------

const STATUS_CASES = [
  {
    id: "200·쓸 수 있음·claude-code → { available, backend }",
    reply: { status: 200, json: { available: true, max_chars: 300, backend: "claude-code" } },
    want: { available: true, backend: "claude-code" },
  },
  {
    id: "200·쓸 수 없음·api → { available, backend }",
    reply: { status: 200, json: { available: false, max_chars: 300, backend: "api" } },
    want: { available: false, backend: "api" },
  },
  {
    id: "available이 없음 → null",
    reply: { status: 200, json: { max_chars: 300, backend: "api" } },
    want: null,
  },
  {
    id: 'available이 글 "true" → null',
    reply: { status: 200, json: { available: "true", max_chars: 300, backend: "api" } },
    want: null,
  },
  {
    id: 'backend가 모르는 값("other") → null',
    reply: { status: 200, json: { available: true, max_chars: 300, backend: "other" } },
    want: null,
  },
  {
    id: "backend가 없음 → null",
    reply: { status: 200, json: { available: true, max_chars: 300 } },
    want: null,
  },
  { id: "HTTP 500 → null", reply: { status: 500, json: null }, want: null },
  {
    id: "200이 아니면 모양이 같아도 null (HTTP 404)",
    reply: { status: 404, json: { available: true, max_chars: 300, backend: "api" } },
    want: null,
  },
  {
    id: "200인데 본문이 JSON이 아님(json null) → null",
    reply: { status: 200, json: null },
    want: null,
  },
  { id: "연결 실패(null) → null", reply: null, want: null },
];

for (const { id, reply, want } of STATUS_CASES) {
  test(`readAskStatus: ${id}`, () => {
    assert.deepEqual(readAskStatus(reply), want);
  });
}

// ---------- 잠금과 안내 고르기 (완료 기준 2, 더 볼 것 13) ----------

const GATE_CASES = [
  {
    id: "꺼짐 (상태를 받기 전) → 잠금, 꺼짐 글",
    enabled: false,
    status: "loading",
    want: { locked: true, hint: OFF },
  },
  {
    id: "꺼짐 (상태 확인 실패) → 잠금, 꺼짐 글",
    enabled: false,
    status: "failed",
    want: { locked: true, hint: OFF },
  },
  {
    id: "꺼짐 (claude-code 쓸 수 있음) → 잠금, 꺼짐 글",
    enabled: false,
    status: { available: true, backend: "claude-code" },
    want: { locked: true, hint: OFF },
  },
  {
    id: "꺼짐 (api 쓸 수 없음) → 잠금, 꺼짐 글",
    enabled: false,
    status: { available: false, backend: "api" },
    want: { locked: true, hint: OFF },
  },
  {
    id: "켜짐·쓸 수 있음·claude-code → 열림, Claude Code 안내",
    enabled: true,
    status: { available: true, backend: "claude-code" },
    want: { locked: false, hint: READY["claude-code"] },
  },
  {
    id: "켜짐·쓸 수 있음·api → 열림, Claude API 안내",
    enabled: true,
    status: { available: true, backend: "api" },
    want: { locked: false, hint: READY.api },
  },
  {
    id: "켜짐·쓸 수 없음·claude-code → 잠금, Claude Code 준비 안내",
    enabled: true,
    status: { available: false, backend: "claude-code" },
    want: { locked: true, hint: UNAVAILABLE["claude-code"] },
  },
  {
    id: "켜짐·쓸 수 없음·api → 잠금, API 키 준비 안내",
    enabled: true,
    status: { available: false, backend: "api" },
    want: { locked: true, hint: UNAVAILABLE.api },
  },
  {
    id: '켜짐·상태를 받기 전("loading") → 잠금, 빈 안내 (설계 메모 새로 정함 5)',
    enabled: true,
    status: "loading",
    want: { locked: true, hint: "" },
  },
  {
    id: '켜짐·상태 확인 실패("failed") → 잠금, 새로고침 안내',
    enabled: true,
    status: "failed",
    want: { locked: true, hint: STATUS_FAILED },
  },
];

for (const { id, enabled, status, want } of GATE_CASES) {
  test(`askGate: ${id}`, () => {
    assert.deepEqual(askGate(enabled, status), want);
  });
}

// ---------- 요청 본문 (완료 기준 9, 더 볼 것 10) ----------

test("askBody: conditions 칸 이름은 backtestBody에서 ma_days·switch_ref를 뺀 것", () => {
  const want = Object.keys(backtestBody(PANEL))
    .filter((key) => key !== "ma_days" && key !== "switch_ref")
    .sort();
  const keys = Object.keys(askBody("q", PANEL).conditions).sort();
  assert.deepEqual(keys, want);
  assert.equal(keys.includes("ma_days"), false);
  assert.equal(keys.includes("switch_ref"), false);
});

test("askBody: 처음 패널이면 상세 설계 4절 POST /api/ask 요청 예와 같다", () => {
  assert.deepEqual(askBody("QQQ와 QLD를 최근 2년 비교해 줘", PANEL), {
    question: "QQQ와 QLD를 최근 2년 비교해 줘",
    conditions: {
      symbols: ["QQQ", "QLD"],
      start: "2021-12-11",
      end: "2026-12-10",
      freq: "monthly",
      anchor: 1,
      amount: 2000000,
      currency: "KRW",
      fractional: true,
      fee_pct: 0,
      tax: false,
      rule: "none",
      include_fx: true,
    },
  });
});

test("askBody: question은 앞뒤 공백을 뺀 글", () => {
  const body = askBody("  QQQ와 QLD를 최근 2년 비교해 줘 \n", PANEL);
  assert.equal(body.question, "QQQ와 QLD를 최근 2년 비교해 줘");
});

const NULL_CASES = [
  {
    id: "금액 칸이 빔(amount undefined) → amount null",
    cond: { amount: undefined },
    key: "amount",
  },
  { id: "amount NaN → amount null", cond: { amount: NaN }, key: "amount" },
  { id: "amount Infinity → amount null", cond: { amount: Infinity }, key: "amount" },
  { id: "수수료 칸이 빔(fee NaN) → fee_pct null", cond: { fee: NaN }, key: "fee_pct" },
  { id: "fee undefined → fee_pct null", cond: { fee: undefined }, key: "fee_pct" },
  { id: "매일 주기 → anchor null", cond: { freq: "daily" }, key: "anchor" },
  { id: '시작일 칸이 빔("") → start null', cond: { start: "" }, key: "start" },
  { id: '끝날짜 칸이 빔("") → end null', cond: { end: "" }, key: "end" },
];

for (const { id, cond, key } of NULL_CASES) {
  test(`askBody: ${id}, JSON으로 보내도 키가 남는다 (PR #129 리뷰)`, () => {
    const body = askBody("q", { ...PANEL, ...cond });
    assert.equal(body.conditions[key], null);
    const sent = JSON.parse(JSON.stringify(body)).conditions;
    assert.equal(Object.hasOwn(sent, key), true, `${key} 키가 빠지면 서버가 422 conditions다`);
    assert.equal(sent[key], null);
    assert.equal(Object.keys(sent).length, 12);
  });
}

// ---------- POST /api/ask 답 읽기 (더 볼 것 14) ----------

const USAGE = { used: 1, limit: 50 };
const notice = (kind, message) => ({ kind, message });
const ok200 = (outcome, conditions, notices) => ({
  status: 200,
  json: { outcome, conditions, notices, usage: USAGE },
});
const failure = (status, code, message) => ({ status, json: { detail: { code, message } } });
const unknown = (status) =>
  `서버가 질문을 처리하지 못했습니다 (HTTP ${status}). 잠시 뒤 다시 물어봐 주세요.`;

const REPLY_CASES = [
  {
    id: "연결 실패(null) → 연결 글",
    reply: null,
    want: { filled: false, lines: [OFFLINE] },
  },
  {
    id: "200 filled → 조건과 notices 글 (받은 순서)",
    reply: ok200("filled", { symbols: ["QQQ"] }, [
      notice("not_found", NOT_FOUND_SOME),
      notice("advice", ADVICE),
    ]),
    want: { filled: true, conditions: { symbols: ["QQQ"] }, notices: [NOT_FOUND_SOME, ADVICE] },
  },
  {
    id: "200 filled, notices 없음 → 빈 notices",
    reply: ok200("filled", { symbols: ["QQQ", "QLD"], period: { kind: "years", years: 2 } }, []),
    want: {
      filled: true,
      conditions: { symbols: ["QQQ", "QLD"], period: { kind: "years", years: 2 } },
      notices: [],
    },
  },
  {
    id: "200 none → notices 글이 칸 아래 줄",
    reply: ok200("none", {}, [notice("off_topic", OFF_TOPIC)]),
    want: { filled: false, lines: [OFF_TOPIC] },
  },
  {
    id: "200 none, 안내 둘 → 받은 순서대로 두 줄",
    reply: ok200("none", {}, [notice("advice", ADVICE), notice("ignored", IGNORED)]),
    want: { filled: false, lines: [ADVICE, IGNORED] },
  },
  {
    id: "422 question → detail 글",
    reply: { status: 422, json: { detail: [{ field: "question", message: QUESTION_422 }] } },
    want: { filled: false, lines: [QUESTION_422] },
  },
  {
    id: "422 question·conditions → 두 줄 (받은 순서)",
    reply: {
      status: 422,
      json: {
        detail: [
          { field: "question", message: QUESTION_422 },
          { field: "conditions", message: CONDITIONS_422 },
        ],
      },
    },
    want: { filled: false, lines: [QUESTION_422, CONDITIONS_422] },
  },
  {
    id: "422 같은 글이 둘 → 한 번",
    reply: {
      status: 422,
      json: {
        detail: [
          { field: "conditions", message: CONDITIONS_422 },
          { field: "conditions", message: CONDITIONS_422 },
        ],
      },
    },
    want: { filled: false, lines: [CONDITIONS_422] },
  },
  {
    id: "503 lookup → detail.message",
    reply: failure(503, "lookup", LOOKUP),
    want: { filled: false, lines: [LOOKUP] },
  },
  {
    id: "503 no_key (api) → detail.message",
    reply: failure(503, "no_key", NO_KEY_API),
    want: { filled: false, lines: [NO_KEY_API] },
  },
  {
    id: "429 limit → detail.message",
    reply: failure(429, "limit", LIMIT),
    want: { filled: false, lines: [LIMIT] },
  },
  {
    id: "504 timeout → detail.message",
    reply: failure(504, "timeout", TIMEOUT),
    want: { filled: false, lines: [TIMEOUT] },
  },
  {
    id: "502 auth (claude-code) → detail.message",
    reply: failure(502, "auth", AUTH_CLAUDE_CODE),
    want: { filled: false, lines: [AUTH_CLAUDE_CODE] },
  },
  {
    id: "500 본문 없음(json null) → HTTP 글 (새 글)",
    reply: { status: 500, json: null },
    want: { filled: false, lines: [unknown(500)] },
  },
  {
    id: '404 detail이 글("Not Found") → HTTP 글',
    reply: { status: 404, json: { detail: "Not Found" } },
    want: { filled: false, lines: [unknown(404)] },
  },
  {
    id: "200인데 본문이 JSON이 아님(json null) → HTTP 글",
    reply: { status: 200, json: null },
    want: { filled: false, lines: [unknown(200)] },
  },
  {
    id: "200 filled인데 conditions가 객체가 아님(null) → HTTP 글",
    reply: ok200("filled", null, []),
    want: { filled: false, lines: [unknown(200)] },
  },
  {
    id: '200인데 모르는 outcome("maybe") → HTTP 글',
    reply: ok200("maybe", {}, [notice("off_topic", OFF_TOPIC)]),
    want: { filled: false, lines: [unknown(200)] },
  },
];

for (const { id, reply, want } of REPLY_CASES) {
  test(`readAskReply: ${id}`, () => {
    assert.deepEqual(readAskReply(reply), want);
  });
}

// ---------- 합치기 (완료 기준 3~8, 더 볼 것 16) ----------

const MERGE_CASES = [
  {
    id: "종목 QQQ·QLD, 최근 2년 → 2024-12-11 ~ 2026-12-10, 나머지 그대로 (완료 기준)",
    cond: PANEL,
    filled: { symbols: ["QQQ", "QLD"], period: { kind: "years", years: 2 } },
    want: { ...PANEL, start: "2024-12-11" },
  },
  {
    id: "QLD 5년 매주 월요일 50만원 KRW → 그 값들 (완료 기준)",
    cond: PANEL,
    filled: {
      symbols: ["QLD"],
      period: { kind: "years", years: 5 },
      freq: "weekly",
      anchor: 0,
      amount: 500000,
      currency: "KRW",
    },
    want: { ...PANEL, codes: ["QLD"], freq: "weekly", weekDay: 0, amount: 500000 },
  },
  {
    id: "기간 전체(all) → 1970-01-02 ~ 오늘 (완료 기준)",
    cond: PANEL,
    filled: { period: { kind: "all" } },
    want: { ...PANEL, start: "1970-01-02", end: "2026-12-10" },
  },
  {
    id: "기간 dates, 끝 null → 2022-01-01 ~ 오늘 (완료 기준)",
    cond: PANEL,
    filled: { period: { kind: "dates", start: "2022-01-01", end: null } },
    want: { ...PANEL, start: "2022-01-01", end: "2026-12-10" },
  },
  {
    id: "끝날짜가 오늘이 아닌 패널에 최근 2년 → 끝날짜도 오늘",
    cond: OLD_END,
    filled: { period: { kind: "years", years: 2 } },
    want: { ...OLD_END, start: "2024-12-11", end: "2026-12-10" },
  },
  {
    id: "끝날짜가 오늘이 아닌 패널에 전체 → 1970-01-02 ~ 오늘",
    cond: OLD_END,
    filled: { period: { kind: "all" } },
    want: { ...OLD_END, start: "1970-01-02", end: "2026-12-10" },
  },
  {
    id: "끝날짜가 오늘이 아닌 패널에 dates 끝 null → 끝은 오늘",
    cond: OLD_END,
    filled: { period: { kind: "dates", start: "2022-01-01", end: null } },
    want: { ...OLD_END, start: "2022-01-01", end: "2026-12-10" },
  },
  {
    id: "dates 끝이 있으면 그 날",
    cond: PANEL,
    filled: { period: { kind: "dates", start: "2022-01-01", end: "2024-06-30" } },
    want: { ...PANEL, start: "2022-01-01", end: "2024-06-30" },
  },
  {
    id: "통화만 USD, 금액이 원화 기본값 2,000,000 → 1,500 (완료 기준)",
    cond: PANEL,
    filled: { currency: "USD" },
    want: { ...PANEL, currency: "USD", amount: 1500 },
  },
  {
    id: "통화만 USD, 금액 3,000,000 → 금액 그대로, 통화만 USD (완료 기준)",
    cond: { ...PANEL, amount: 3000000 },
    filled: { currency: "USD" },
    want: { ...PANEL, amount: 3000000, currency: "USD" },
  },
  {
    id: "달러 패널 1,500에 통화만 KRW → 2,000,000",
    cond: { ...PANEL, currency: "USD", amount: 1500 },
    filled: { currency: "KRW" },
    want: { ...PANEL, currency: "KRW", amount: 2000000 },
  },
  {
    id: "통화와 금액이 같이 오면 온 금액",
    cond: PANEL,
    filled: { currency: "USD", amount: 1000 },
    want: { ...PANEL, currency: "USD", amount: 1000 },
  },
  {
    id: "통화가 지금과 같으면 금액 그대로",
    cond: PANEL,
    filled: { currency: "KRW" },
    want: PANEL,
  },
  {
    id: "양도세·환율·규칙 → 그 세 칸만 (완료 기준)",
    cond: PANEL,
    filled: { tax: true, include_fx: false, rule: "switch" },
    want: { ...PANEL, tax: true, includeFx: false, rule: "switch" },
  },
  {
    id: "fee_pct·fractional → fee·fractional",
    cond: PANEL,
    filled: { fee_pct: 0.25, fractional: false },
    want: { ...PANEL, fee: 0.25, fractional: false },
  },
  {
    id: "값이 false·0·none이어도 키가 있으면 바꾼다",
    cond: { ...PANEL, fractional: false, fee: 0.25, tax: true, includeFx: false, rule: "ma_dip" },
    filled: { rule: "none", fractional: true, fee_pct: 0, tax: false, include_fx: true },
    want: PANEL,
  },
  {
    id: "값이 null인 칸은 바꾸지 않는다",
    cond: PANEL,
    filled: { amount: null, currency: null, rule: null },
    want: PANEL,
  },
  {
    id: "매월 31일 → monthDay 31",
    cond: PANEL,
    filled: { freq: "monthly", anchor: 31 },
    want: { ...PANEL, monthDay: 31 },
  },
  {
    id: "매주 금요일 → weekDay 4, monthDay 그대로",
    cond: PANEL,
    filled: { freq: "weekly", anchor: 4 },
    want: { ...PANEL, freq: "weekly", weekDay: 4 },
  },
  {
    id: "주기 없이 anchor만 오면 합친 주기(매주)의 요일",
    cond: { ...PANEL, freq: "weekly" },
    filled: { anchor: 2 },
    want: { ...PANEL, freq: "weekly", weekDay: 2 },
  },
  {
    id: "매일이면 anchor를 버린다 (monthDay·weekDay 그대로)",
    cond: PANEL,
    filled: { freq: "daily", anchor: 3 },
    want: { ...PANEL, freq: "daily" },
  },
  {
    id: "끝날짜가 오늘보다 늦어도 그대로 넣는다 (검사는 패널이 한다)",
    cond: PANEL,
    filled: { period: { kind: "dates", start: "2022-01-01", end: "2027-01-01" } },
    want: { ...PANEL, start: "2022-01-01", end: "2027-01-01" },
  },
];

for (const { id, cond, filled, want } of MERGE_CASES) {
  test(`mergeAsk: ${id}`, () => {
    assert.deepEqual(mergeAsk(cond, filled, TODAY), want);
  });
}

test("mergeAsk: conditions가 {}면 한 칸도 바뀌지 않고 새 객체다 (완료 기준)", () => {
  const merged = mergeAsk(PANEL, {}, TODAY);
  assert.deepEqual(merged, PANEL);
  assert.notStrictEqual(merged, PANEL);
});

test("mergeAsk: 받은 cond와 conditions를 바꾸지 않는다", () => {
  const cond = structuredClone({ ...PANEL });
  const filled = {
    symbols: ["QLD"],
    period: { kind: "dates", start: "2022-01-01", end: null },
    freq: "weekly",
    anchor: 2,
    currency: "USD",
    rule: "switch",
    fractional: false,
    fee_pct: 0.25,
    tax: true,
    include_fx: false,
  };
  const condBefore = structuredClone(cond);
  const filledBefore = structuredClone(filled);
  mergeAsk(cond, filled, TODAY);
  assert.deepEqual(cond, condBefore);
  assert.deepEqual(filled, filledBefore);
});

// ---------- "질문을 이렇게 이해했습니다" 글 (완료 기준 3·4, 더 볼 것 15) ----------

/** 상자에 보이는 글: alertBox가 굵은 title 뒤에 한 칸 띄우고 detail을 붙인다. */
function summaryText(filled, cond) {
  const { title, detail } = askSummary(filled, cond);
  return `${title} ${detail}`;
}

test("askSummary: title은 '질문을 이렇게 이해했습니다:'", () => {
  const filled = { symbols: ["QQQ", "QLD"], period: { kind: "years", years: 2 } };
  assert.equal(askSummary(filled, { ...PANEL, start: "2024-12-11" }).title, ASK_TITLE);
  assert.equal(ASK_TITLE, "질문을 이렇게 이해했습니다:");
});

const SUMMARY_CASES = [
  {
    id: "종목·최근 2년 → 이슈 예문 그대로 (완료 기준)",
    filled: { symbols: ["QQQ", "QLD"], period: { kind: "years", years: 2 } },
    cond: { ...PANEL, start: "2024-12-11" },
    want:
      "질문을 이렇게 이해했습니다: 종목 QQQ·QLD · 기간 최근 2년 (2024-12-11 ~ 2026-12-10). " +
      "질문에 없는 조건은 조건 패널 값을 그대로 썼습니다 (매월 1일 · 200만원).",
  },
  {
    id: "종목·기간·주기·금액을 모두 채움 → 둘째 문장 없음 (완료 기준)",
    filled: {
      symbols: ["QLD"],
      period: { kind: "years", years: 5 },
      freq: "weekly",
      anchor: 0,
      amount: 500000,
      currency: "KRW",
    },
    cond: { ...PANEL, codes: ["QLD"], freq: "weekly", weekDay: 0, amount: 500000 },
    want:
      "질문을 이렇게 이해했습니다: 종목 QLD · 기간 최근 5년 (2021-12-11 ~ 2026-12-10) · " +
      "주기 매주 월요일 · 금액 50만원.",
  },
  {
    id: "기간 전체 → '기간 전체 (상장일 ~ 끝날짜)'",
    filled: { period: { kind: "all" } },
    cond: { ...PANEL, start: "1970-01-02" },
    want:
      "질문을 이렇게 이해했습니다: 기간 전체 (상장일 ~ 2026-12-10). " +
      "질문에 없는 조건은 조건 패널 값을 그대로 썼습니다 (QQQ·QLD · 매월 1일 · 200만원).",
  },
  {
    id: "기간 dates → '기간 시작 ~ 끝'",
    filled: { period: { kind: "dates", start: "2022-01-01", end: null } },
    cond: { ...PANEL, start: "2022-01-01" },
    want:
      "질문을 이렇게 이해했습니다: 기간 2022-01-01 ~ 2026-12-10. " +
      "질문에 없는 조건은 조건 패널 값을 그대로 썼습니다 (QQQ·QLD · 매월 1일 · 200만원).",
  },
  {
    id: "통화만 USD (금액 200만원 → $1,500) → 금액을 채운 것으로 친다",
    filled: { currency: "USD" },
    cond: { ...PANEL, currency: "USD", amount: 1500 },
    want:
      "질문을 이렇게 이해했습니다: 금액 $1,500.00. 질문에 없는 조건은 조건 패널 값을 그대로 " +
      "썼습니다 (QQQ·QLD · 2021-12-11 ~ 2026-12-10 · 매월 1일).",
  },
  {
    id: "규칙·양도세·환율 → ruleTag·advancedTags·FX_OFF_TAG 글",
    filled: { tax: true, include_fx: false, rule: "switch" },
    cond: { ...PANEL, tax: true, includeFx: false, rule: "switch" },
    want:
      "질문을 이렇게 이해했습니다: 레버리지 전환 (QQQ 200일선) · 양도세 반영 · 환율 제외. " +
      "질문에 없는 조건은 조건 패널 값을 그대로 썼습니다 " +
      "(QQQ·QLD · 2021-12-11 ~ 2026-12-10 · 매월 1일 · 200만원).",
  },
  {
    id: "규칙·고급 설정을 기본값으로 채움 → 패널 이름 (사용자 답 1)",
    filled: { rule: "none", fractional: true, fee_pct: 0, tax: false, include_fx: true },
    cond: PANEL,
    want:
      "질문을 이렇게 이해했습니다: 매수 규칙 기본 · 소수점 매수 · 수수료 0% · " +
      "양도세 반영 안 함 · 환율 변동 포함. 질문에 없는 조건은 조건 패널 값을 그대로 썼습니다 " +
      "(QQQ·QLD · 2021-12-11 ~ 2026-12-10 · 매월 1일 · 200만원).",
  },
  {
    id: "양도세 끔만 채움 → '양도세 반영 안 함' (첫 문장이 비지 않는다, 사용자 답 1)",
    filled: { tax: false },
    cond: PANEL,
    want:
      "질문을 이렇게 이해했습니다: 양도세 반영 안 함. 질문에 없는 조건은 조건 패널 값을 그대로 " +
      "썼습니다 (QQQ·QLD · 2021-12-11 ~ 2026-12-10 · 매월 1일 · 200만원).",
  },
  {
    id: "규칙과 정수 주만을 같이 채움 → '정수 주만'도 적는다 (advancedTags는 칸 하나씩)",
    filled: { rule: "ma_dip", fractional: false },
    cond: { ...PANEL, rule: "ma_dip", fractional: false },
    want:
      "질문을 이렇게 이해했습니다: 이평선 아래 2배·위 절반 (200일선) · 정수 주만. " +
      "질문에 없는 조건은 조건 패널 값을 그대로 썼습니다 " +
      "(QQQ·QLD · 2021-12-11 ~ 2026-12-10 · 매월 1일 · 200만원).",
  },
  {
    id: "수수료 0.25% → '수수료 0.25%'",
    filled: { fee_pct: 0.25 },
    cond: { ...PANEL, fee: 0.25 },
    want:
      "질문을 이렇게 이해했습니다: 수수료 0.25%. 질문에 없는 조건은 조건 패널 값을 그대로 " +
      "썼습니다 (QQQ·QLD · 2021-12-11 ~ 2026-12-10 · 매월 1일 · 200만원).",
  },
  {
    id: "주기만 채움 → '주기 매주 수요일', 둘째 문장에 주기 없음",
    filled: { freq: "weekly", anchor: 2 },
    cond: { ...PANEL, freq: "weekly", weekDay: 2 },
    want:
      "질문을 이렇게 이해했습니다: 주기 매주 수요일. 질문에 없는 조건은 조건 패널 값을 그대로 " +
      "썼습니다 (QQQ·QLD · 2021-12-11 ~ 2026-12-10 · 200만원).",
  },
  {
    id: "금액만 채움 → '금액 50만원', 둘째 문장에 금액 없음",
    filled: { amount: 500000 },
    cond: { ...PANEL, amount: 500000 },
    want:
      "질문을 이렇게 이해했습니다: 금액 50만원. 질문에 없는 조건은 조건 패널 값을 그대로 " +
      "썼습니다 (QQQ·QLD · 2021-12-11 ~ 2026-12-10 · 매월 1일).",
  },
  {
    id: "안 채운 기간이 전체(시작 1970-01-02) → 둘째 문장에 '상장일 ~ 끝날짜'",
    filled: { symbols: ["QQQ"] },
    cond: { ...PANEL, codes: ["QQQ"], start: "1970-01-02" },
    want:
      "질문을 이렇게 이해했습니다: 종목 QQQ. 질문에 없는 조건은 조건 패널 값을 그대로 썼습니다 " +
      "(상장일 ~ 2026-12-10 · 매월 1일 · 200만원).",
  },
  {
    id: "모든 칸을 채움 → 조건 패널 순서, 둘째 문장 없음",
    filled: {
      symbols: ["QLD"],
      period: { kind: "years", years: 5 },
      freq: "weekly",
      anchor: 0,
      amount: 500000,
      currency: "KRW",
      rule: "switch",
      fractional: false,
      fee_pct: 0.25,
      tax: true,
      include_fx: false,
    },
    cond: {
      ...PANEL,
      codes: ["QLD"],
      freq: "weekly",
      weekDay: 0,
      amount: 500000,
      rule: "switch",
      fractional: false,
      fee: 0.25,
      tax: true,
      includeFx: false,
    },
    want:
      "질문을 이렇게 이해했습니다: 종목 QLD · 기간 최근 5년 (2021-12-11 ~ 2026-12-10) · " +
      "주기 매주 월요일 · 금액 50만원 · 레버리지 전환 (QQQ 200일선) · 정수 주만 · " +
      "수수료 0.25% · 양도세 반영 · 환율 제외.",
  },
];

for (const { id, filled, cond, want } of SUMMARY_CASES) {
  test(`askSummary: ${id}`, () => {
    assert.equal(summaryText(filled, cond), want);
  });
}

test("askSummary: 종목·기간·주기·금액을 모두 채우면 '조건 패널 값을 그대로' 문장이 없다", () => {
  const filled = {
    symbols: ["QLD"],
    period: { kind: "years", years: 5 },
    freq: "weekly",
    anchor: 0,
    amount: 500000,
    currency: "KRW",
  };
  const cond = mergeAsk(PANEL, filled, TODAY);
  assert.doesNotMatch(summaryText(filled, cond), /조건 패널 값을 그대로/);
});

// ---------- 질문 칸 키: askEnterAction (이슈 #132, 리뷰 권장 2) ----------

const KEY = { key: "Enter", shiftKey: false, altKey: false, ctrlKey: false, metaKey: false };
const ENTER_CASES = [
  ["Enter → 묻기", {}, "submit"],
  ["Shift+Enter → 줄바꿈(브라우저에 맡김)", { shiftKey: true }, "pass"],
  ["Ctrl+Enter → 막기만", { ctrlKey: true }, "block"],
  ["Alt+Enter → 막기만", { altKey: true }, "block"],
  ["Meta+Enter → 막기만", { metaKey: true }, "block"],
  ["Ctrl+Shift+Enter → 막기만 (Shift가 있어도 줄바꿈 아님)", { ctrlKey: true, shiftKey: true }, "block"],
  ["Alt+Shift+Enter → 막기만", { altKey: true, shiftKey: true }, "block"],
  ["한글 조합 중 Enter → 조합이 끝난 뒤 묻기", { isComposing: true }, "wait"],
  ["한글 조합 중 Shift+Enter → 줄바꿈", { isComposing: true, shiftKey: true }, "pass"],
  ["조합이 먼저 끝나고 온 Enter(사파리, keyCode 229) → 바로 묻기", { isComposing: false, keyCode: 229 }, "submit"],
  ["Enter가 아닌 키 → 그대로", { key: "a" }, "pass"],
  ["Shift만 → 그대로", { key: "Shift", shiftKey: true }, "pass"],
];
for (const [id, over, want] of ENTER_CASES) {
  test(`askEnterAction: ${id}`, () => {
    assert.equal(askEnterAction({ ...KEY, ...over }), want);
  });
}

// ---------- 글로 읽어 보는 것: index.html, ask.js·askdata.js, README ----------

const readText = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const HTML = readText("../../web/index.html");

/** index.html에서 id가 그것인 요소의 여는 태그 (없으면 실패). */
function openTag(id) {
  const pattern = new RegExp(`<[a-z]+\\b[^>]*\\sid\\s*=\\s*"${id}"[^>]*>`, "i");
  const tag = HTML.match(pattern)?.[0];
  assert.ok(tag, `index.html에 id="${id}"인 요소가 있어야 한다`);
  return tag;
}

/** 여는 태그에서 속성 값 (없으면 null). */
function attr(tag, name) {
  return tag.match(new RegExp(`\\s${name}\\s*=\\s*"([^"]*)"`, "i"))?.[1] ?? null;
}

test('index.html 질문 칸(#ask-q): textarea rows="3", maxlength="300", autocomplete="off"', () => {
  const input = openTag("ask-q");
  // 패널 폭 여러 줄 칸 (이슈 #132): 한 줄 칸은 짧은 질문도 앞이 잘렸다
  assert.match(input, /^<textarea\b/i);
  assert.equal(attr(input, "rows"), "3");
  assert.equal(attr(input, "maxlength"), String(ASK_MAX_CHARS));
  assert.equal(attr(input, "maxlength"), "300");
  // 브라우저 입력 기록에 질문 글이 남지 않게 (질문 글은 어디에도 남기지 않는다)
  assert.equal(attr(input, "autocomplete"), "off");
});

test("index.html [묻기]는 질문 칸 아래(뒤)에 온다 (질문 칸이 패널 폭을 다 쓴다, 이슈 #132)", () => {
  assert.ok(HTML.indexOf('id="ask-q"') < HTML.indexOf('id="ask-go"'));
  // 질문 칸과 [묻기]를 한 줄로 나눠 쓰던 .ask-row가 없다
  assert.doesNotMatch(HTML, /class="ask-row"/);
});

test('index.html [묻기](#ask-go): type="button" (submit이면 누를 때마다 계산하기도 돈다)', () => {
  const button = openTag("ask-go");
  assert.match(button, /^<button\b/i);
  assert.equal(attr(button, "type"), "button");
});

test('index.html 말로 묻기 스위치(#ask-switch): type="button", role="switch"', () => {
  const button = openTag("ask-switch");
  assert.match(button, /^<button\b/i);
  assert.equal(attr(button, "type"), "button");
  assert.equal(attr(button, "role"), "switch");
});

for (const file of ["ask.js", "askdata.js"]) {
  test(`${file}: innerHTML을 쓰지 않는다 (완료 기준 grep, 서버 글은 textContent)`, () => {
    assert.doesNotMatch(readText(`../../web/${file}`), /innerHTML/);
  });
}

test('README: "## 말로 묻기 준비" 절이 있다 (서버와 화면 안내가 가리키는 절)', () => {
  const lines = readText("../../README.md").split(/\r?\n/);
  assert.ok(lines.includes("## 말로 묻기 준비"), "README에 `## 말로 묻기 준비` 절이 없다");
});
