// 저장한 조건 (F-21): 저장 형식, 읽기 검사, 목록 연산, 표시 글, 불러올 조건, 저장소 감싸기.
// DOM·window·현재 시각을 쓰지 않는다. 저장소(getItem·setItem이 있는 객체)와 now를 인자로 받아
// node --test로 시험한다. 화면은 saved.js가 그린다 (상세 설계 5절 "조건 저장·저장한 조건").
//
// 저장 형식 (localStorage "saved-conditions"):
//   {"version": 1, "items": [{"name", "query", "saved_at", "best"}]}
// - query: 주소 쿼리 글에서 tab을 뺀 것 (toQuery). 항목을 가르는 키이고, 읽을 때도 주소와 같은
//   readQuery로 읽는다. 계산 결과는 담지 않는다.
// - saved_at: 저장한 한국 날짜 (YYYY-MM-DD)
// - best: 대표 결과 {symbol, return_pct, xirr_pct}. 응답의 summary.best(최고 수익률 날)와는 다른 것이다.

import {
  COND_DEFAULTS,
  DEFAULT_TAB,
  backtestBody,
  isDate,
  readQuery,
  toQuery,
  todayKst,
} from "./conditions.js";
import {
  FX_OFF_TAG,
  advancedTags,
  eachText,
  fxIncluded,
  headTitle,
  pct,
  ruleTag,
  spanText,
} from "./format.js";

export const SAVED_KEY = "saved-conditions";
export const SAVED_VERSION = 1;
/** 저장해 두는 조건 수. 넘으면 가장 오래된(맨 아래) 것을 버린다. */
export const MAX_SAVED = 50;
/** 이름 길이 (글자 = 코드 포인트). 기본 이름(결과 머리 제목)이 잘리지 않게 80자다 (결정 보드 d90). */
export const MAX_NAME = 80;

export const SAVE_NOTE =
  "이 브라우저(localStorage)에만 저장됩니다. 브라우저 기록을 지우면 함께 사라집니다.";
/** 시안 v2 서랍 안내의 첫 문장 뒤에 고르기 안내 한 문장을 끼웠다 (이슈 #98, 결정 보드 d93 ④). */
export const DRAWER_NOTE =
  "줄을 누르면 그 조건으로 바로 계산합니다. " +
  "줄 앞 체크로 2개를 고르면 [고른 2개 비교]로 나란히 볼 수 있습니다. " +
  "이름 바꾸기·지우기는 줄 오른쪽 메뉴에서. 브라우저 기록을 지우면 함께 사라집니다.";
export const EMPTY_SAVED =
  "저장한 조건이 없습니다. 결과 위 [조건 저장]으로 지금 조건을 남길 수 있습니다.";
export const SAVED_DONE = "저장했습니다";
export const STORAGE_OFF =
  "이 브라우저에서는 저장소를 쓸 수 없어 저장한 조건을 읽거나 남기지 못합니다 (사생활 보호 모드 등). " +
  "계산과 링크 복사는 그대로 됩니다.";
export const STORAGE_FULL =
  "브라우저 저장 공간이 모자라 저장하지 못했습니다. 저장한 조건을 몇 개 지운 뒤 다시 시도해 주세요.";
export const LOAD_BUSY = "계산하는 중입니다. 끝난 뒤 다시 눌러 주세요.";

const DAY_MS = 86_400_000;
/** 저장한 query에 꼭 있어야 하는 조건 (종목은 따로 본다). */
const REQUIRED = ["start", "end", "freq", "amount", "currency"];

// ---------- 만들기 ----------

/** 조건 → 저장 키(query). 주소 쿼리 글에서 tab만 뺀 것이다. */
export function savedQuery(cond) {
  return toQuery({ ...cond, tab: DEFAULT_TAB });
}

/** 대표 결과: summary.return_pct가 가장 높은 종목, 같으면 결과 순서가 앞인 종목. 수익률이 없으면 null. */
export function bestOf(results) {
  let best = null;
  for (const result of results ?? []) {
    const value = result?.summary?.return_pct;
    if (!Number.isFinite(value) || (best && value <= best.return_pct)) continue;
    const xirr = result.summary.xirr_pct;
    best = {
      symbol: result.symbol,
      return_pct: value,
      xirr_pct: Number.isFinite(xirr) ? xirr : null,
    };
  }
  return best;
}

/** 이름 다듬기: 앞뒤 공백을 자르고 MAX_NAME자까지 남긴다. 글이 아니거나 비면 null. */
export function cleanName(text) {
  if (typeof text !== "string") return null;
  const cut = Array.from(text.trim()).slice(0, MAX_NAME).join("").trimEnd();
  return cut || null;
}

/** 기본 이름: 결과 머리 제목 ("2개 종목 · 매월 1일 200만원 · 5년"). data는 응답 {params, results}. */
export function defaultName(data) {
  return cleanName(headTitle(data.params, data.results.length)) ?? "";
}

/** 저장할 항목. cond는 보이는 결과를 계산한 조건(폼 값이 아니다), data는 그 응답이다. */
export function savedItem({ name, cond, data, now }) {
  return {
    name: cleanName(name) ?? defaultName(data),
    query: savedQuery(cond),
    saved_at: todayKst(now),
    best: bestOf(data.results),
  };
}

// ---------- 목록 연산 (늘 새 배열을 돌려주고 받은 배열은 바꾸지 않는다) ----------

/** 저장한 글 → 항목 목록. 형식이 틀리면 빈 목록, 잘못된 항목은 버린다. 같은 query는 앞의 것만 남긴다. */
export function parseSaved(text) {
  if (typeof text !== "string" || !text) return [];
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    return [];
  }
  if (!raw || raw.version !== SAVED_VERSION || !Array.isArray(raw.items)) return [];
  const seen = new Set();
  const items = [];
  for (const entry of raw.items) {
    const item = cleanItem(entry);
    if (!item || seen.has(item.query)) continue;
    seen.add(item.query);
    items.push(item);
  }
  return items;
}

/** 항목 하나 검사. 이름이나 쓸 수 있는 query가 없으면 null. 날짜·대표 결과만 틀리면 그 칸만 null. */
function cleanItem(entry) {
  if (!entry || typeof entry !== "object") return null;
  const name = cleanName(entry.name);
  const query = entry.query;
  if (!name || typeof query !== "string" || !usableQuery(query)) return null;
  return {
    name,
    query,
    saved_at: isDate(entry.saved_at) ? entry.saved_at : null,
    best: cleanBest(entry.best),
  };
}

/** readQuery로 읽어 종목과 기간·주기·금액·통화가 모두 있는 query인지. */
function usableQuery(query) {
  const found = readQuery(query);
  return found.codes.length > 0 && REQUIRED.every((key) => key in found);
}

function cleanBest(best) {
  if (!best || typeof best !== "object") return null;
  const { symbol, return_pct: value, xirr_pct: xirr } = best;
  if (typeof symbol !== "string" || !symbol || !Number.isFinite(value)) return null;
  if (xirr !== null && !Number.isFinite(xirr)) return null;
  return { symbol, return_pct: value, xirr_pct: xirr };
}

export function serializeSaved(items) {
  return JSON.stringify({ version: SAVED_VERSION, items });
}

/** 맨 위에 더한다. 같은 query가 있으면 그 항목을 빼고 새 항목을 맨 위에 둔다. MAX_SAVED를 넘으면 맨 아래를 버린다. */
export function addSaved(items, item) {
  return [item, ...items.filter((i) => i.query !== item.query)].slice(0, MAX_SAVED);
}

/** 이름 바꾸기. 다듬은 이름이 비면 바꾸지 않는다. */
export function renameSaved(items, query, name) {
  const clean = cleanName(name);
  return items.map((i) => (clean && i.query === query ? { ...i, name: clean } : i));
}

export function removeSaved(items, query) {
  return items.filter((i) => i.query !== query);
}

// ---------- 고르기 (나란히 비교, F-21 2/4) ----------

/** 나란히 비교에 고를 수 있는 조건 수. */
export const MAX_PICK = 2;
export const PICK_LIMIT = "2개까지 고를 수 있습니다. 고른 것 하나를 풀고 다시 골라 주세요.";
export const PICK_GONE =
  "고른 조건이 다른 탭에서 지워져 비교를 열지 못했습니다. 2개를 다시 골라 주세요.";

/**
 * 고르기를 켜거나 끈다. picked는 고른 query 배열이다. 늘 새 배열을 돌려주고 받은 배열은 바꾸지 않는다.
 * 이미 MAX_PICK개인데 새 query를 고르면 그대로 두고 refused: true (먼저 고른 것을 저절로 풀지 않는다).
 */
export function togglePick(picked, query) {
  if (picked.includes(query)) return { picked: picked.filter((q) => q !== query), refused: false };
  if (picked.length >= MAX_PICK) return { picked: [...picked], refused: true };
  return { picked: [...picked, query], refused: false };
}

/** 목록(items)에 없는 query를 뺀다 (이 탭이나 다른 탭에서 지운 조건). 순서는 그대로다. */
export function prunePicks(picked, items) {
  const listed = new Set(items.map((item) => item.query));
  return picked.filter((query) => listed.has(query));
}

/** 고른 항목을 서랍 목록 순서로 (위 줄이 먼저). 비교 칸 순서다. */
export function pickedItems(items, picked) {
  return items.filter((item) => picked.includes(item.query));
}

/**
 * [고른 2개 비교]를 누른 뒤 다시 읽은 목록(read, readSaved 결과)으로 판정한다. 목록에 없는 것은 고른
 * 것에서 빼고, 2개가 남으면 items는 서랍 목록 순서의 두 항목이다. 아니면 items는 null이고, 빠진 것이
 * 있고 읽기가 됐으면 action은 PICK_GONE이다 (읽기 실패는 저장소 알림이 알리고, "지워졌다"는 틀릴 수
 * 있다). 받은 배열은 바꾸지 않는다.
 */
export function picksForCompare(read, picked) {
  const kept = prunePicks(picked, read.items);
  if (kept.length === MAX_PICK)
    return { picked: kept, items: pickedItems(read.items, kept), action: "" };
  const lost = kept.length < picked.length;
  return { picked: kept, items: null, action: lost && read.ok ? PICK_GONE : "" };
}

// ---------- 서랍 알림 (이슈 #98) ----------

/**
 * 서랍 알림 두 칸. storage는 저장소를 쓸 수 없다는 알림(STORAGE_OFF), action은 방금 누른 것의 답
 * (LOAD_BUSY·PICK_LIMIT·PICK_GONE·STORAGE_FULL)이다. 저장소 상태는 오래 가고 동작의 답은 다음에 누를
 * 때 지우므로, 한 칸에 담으면 서로를 지운다. 아래 함수는 늘 새 객체를 돌려주고 받은 것은 바꾸지 않는다.
 */
export const NO_NOTICE = Object.freeze({ storage: "", action: "" });

/** 저장소를 다시 읽은 뒤 (다른 탭 동기화, 이름 바꾸기 Esc): 저장소 칸만 읽기 결과로 맞추고 동작 칸은 둔다. */
export function noticeAfterRead(notice, read) {
  return { storage: read.ok ? "" : read.reason, action: notice.action };
}

/** 쓴 뒤 (updateSaved 결과): 성공이면 둘 다 비우고, 저장소를 쓸 수 없으면 저장소 칸, 그 밖은 동작 칸. */
export function noticeAfterWrite(result) {
  if (result.ok) return { storage: "", action: "" };
  if (result.reason === STORAGE_OFF) return { storage: STORAGE_OFF, action: "" };
  return { storage: "", action: result.reason };
}

// ---------- 표시 ----------

/**
 * 조건 한 줄 (시안 v2 서랍): "QQQ·QLD · 매월 1일 200만원 · 5년". 기본이 아닌 매수 규칙·정수 주·수수료·
 * 양도세·환율 제외는 접힌 조건 줄(condLine)과 같은 글로 같은 순서에 붙인다.
 */
export function savedLine(query) {
  const params = backtestBody(savedCond(query));
  return [
    params.symbols.join("·"),
    eachText(params),
    spanText(params),
    ruleTag(params),
    ...advancedTags(params),
    fxIncluded(params) ? null : FX_OFF_TAG,
  ]
    .filter(Boolean)
    .join(" · ");
}

/** 대표 결과 글과 손익 색: 종목이 둘 이상이면 "QLD +88.19%", 하나면 "+88.19%". 없으면 null. */
export function bestText(item) {
  const best = item?.best;
  if (!best) return null;
  const value = pct(best.return_pct);
  const shown = Number(best.return_pct.toFixed(2)); // 화면에 0.00%로 보이면 색을 넣지 않는다
  const many = readQuery(item.query).codes.length > 1;
  return {
    text: many ? `${best.symbol} ${value}` : value,
    tone: shown > 0 ? "pos" : shown < 0 ? "neg" : "",
  };
}

/** 저장 날짜 글: "오늘 저장", "어제 저장", 같은 해면 "03-05 저장", 다른 해면 "2025-12-31 저장". */
export function savedDateText(savedAt, now) {
  if (!isDate(savedAt)) return "";
  const today = todayKst(now);
  if (savedAt === today) return "오늘 저장";
  if (savedAt === todayKst(now - DAY_MS)) return "어제 저장";
  return savedAt.slice(0, 4) === today.slice(0, 4) ? `${savedAt.slice(5)} 저장` : `${savedAt} 저장`;
}

/** 서랍 줄 하나에 그릴 값. */
export function savedRow(item, now) {
  return {
    name: item.name,
    query: item.query,
    line: savedLine(item.query),
    best: bestText(item),
    date: savedDateText(item.saved_at, now),
  };
}

// ---------- 불러오기 ----------

/** 불러올 조건: query를 readQuery로 읽고 빠진 칸은 조건 패널 기본값으로 채운다. 탭은 넣지 않는다. */
export function savedCond(query) {
  const { tab: _tab, ...found } = readQuery(query);
  return { ...COND_DEFAULTS, ...found };
}

// ---------- 저장소 ----------

/** 저장한 목록을 읽는다. 저장소를 쓸 수 없으면(던지면) 빈 목록과 이유. */
export function readSaved(storage) {
  try {
    return { ok: true, items: parseSaved(storage.getItem(SAVED_KEY)) };
  } catch {
    return { ok: false, items: [], reason: STORAGE_OFF };
  }
}

/** 목록을 쓴다. 저장 공간이 차면 STORAGE_FULL, 그 밖의 실패는 STORAGE_OFF. */
export function writeSaved(storage, items) {
  try {
    storage.setItem(SAVED_KEY, serializeSaved(items));
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: quotaError(error) ? STORAGE_FULL : STORAGE_OFF };
  }
}

function quotaError(error) {
  return (
    error?.name === "QuotaExceededError" ||
    error?.name === "NS_ERROR_DOM_QUOTA_REACHED" ||
    error?.code === 22
  );
}

/** 읽고, change(목록)로 바꾸고, 쓴다. 실패하면 앞 목록(읽기 실패면 빈 목록)과 이유. */
export function updateSaved(storage, change) {
  const read = readSaved(storage);
  if (!read.ok) return read;
  const items = change(read.items);
  const wrote = writeSaved(storage, items);
  return wrote.ok ? { ok: true, items } : { ok: false, items: read.items, reason: wrote.reason };
}
