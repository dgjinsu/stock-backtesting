// web/conditions.js 조건 다루기 (F-02, F-04, F-09, F-10). node --test로 돈다.
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  BUY_RULES,
  COND_DEFAULTS,
  DEFAULT_RULE,
  DEFAULT_TAB,
  MAX_SYMBOLS,
  RESULT_TABS,
  RULE_FRACTIONAL_NOTE,
  RULE_MA_DAYS,
  RULE_SWITCH_REF,
  anchorOf,
  backtestBody,
  dailyBody,
  estimateBuys,
  isDate,
  nextTab,
  panelFold,
  readQuery,
  ruleFractionalNote,
  shiftYears,
  staleSymbols,
  symbolStatus,
  toQuery,
  todayKst,
  validate,
} from "../../web/conditions.js";
import * as conditionsModule from "../../web/conditions.js";

const BASE = {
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
};
const TODAY = "2026-11-24";

test("todayKst: 한국 시각 자정에 날짜가 바뀐다", () => {
  assert.equal(todayKst(Date.UTC(2026, 10, 23, 14, 59)), "2026-11-23");
  assert.equal(todayKst(Date.UTC(2026, 10, 23, 15, 0)), "2026-11-24");
});

test("shiftYears: N년 전의 다음 날", () => {
  assert.equal(shiftYears("2026-11-24", 5), "2021-11-25");
  assert.equal(shiftYears("2026-12-31", 1), "2026-01-01");
});

test("shiftYears: 날짜가 비었거나 잘못되면 null", () => {
  assert.equal(shiftYears("", 5), null);
  assert.equal(shiftYears("2026-13-01", 1), null);
  assert.equal(shiftYears("2026-02-31", 1), null);
  assert.equal(shiftYears(undefined, 1), null);
});

test("shiftYears: 2월 29일은 평년의 2월 28일로 본다", () => {
  assert.equal(shiftYears("2024-02-29", 1), "2023-03-01");
  assert.equal(shiftYears("2024-02-29", 4), "2020-03-01");
});

test("anchorOf: 주기마다 API의 anchor 값", () => {
  assert.equal(anchorOf({ ...BASE, freq: "monthly", monthDay: 31 }), 31);
  assert.equal(anchorOf({ ...BASE, freq: "weekly", weekDay: 0 }), 0);
  assert.equal(anchorOf({ ...BASE, freq: "daily" }), null);
});

test("toQuery: 예시 조건의 주소", () => {
  assert.equal(
    toQuery(BASE),
    "s=QQQ,QLD&from=2021-11-25&to=2026-11-24&freq=monthly&day=1&amt=2000000&cur=KRW",
  );
});

test("toQuery: 매일은 day를 빼고, 정수 주와 수수료는 있을 때만 넣는다", () => {
  const query = new URLSearchParams(
    toQuery({ ...BASE, freq: "daily", fractional: false, fee: 0.25 }),
  );
  assert.equal(query.get("day"), null);
  assert.equal(query.get("frac"), "0");
  assert.equal(query.get("fee"), "0.25");
});

test("readQuery: toQuery로 만든 주소를 그대로 되읽는다", () => {
  const cond = {
    ...BASE,
    freq: "weekly",
    weekDay: 0,
    currency: "USD",
    amount: 1500,
    fractional: false,
    fee: 0.1,
  };
  const found = readQuery(`?${toQuery(cond)}`);
  assert.deepEqual(found, {
    codes: ["QQQ", "QLD"],
    start: "2021-11-25",
    end: "2026-11-24",
    freq: "weekly",
    weekDay: 0,
    amount: 1500,
    currency: "USD",
    fractional: false,
    fee: 0.1,
  });
});

test("readQuery: 쉼표가 %2C로 바뀐 옛 주소도 읽는다", () => {
  assert.deepEqual(readQuery("?s=QQQ%2CQLD").codes, ["QQQ", "QLD"]);
});

test("toQuery: 특수 문자가 든 종목 코드는 인코딩한다", () => {
  assert.equal(
    new URLSearchParams(toQuery({ ...BASE, codes: ["^GSPC", "BRK-B"] })).get("s"),
    "^GSPC,BRK-B",
  );
});

test("readQuery: 잘못된 값은 버린다", () => {
  const found = readQuery(
    "?s=qqq,../etc,QQQ,SPY&from=2021-1-1&to=x&freq=yearly&day=40&amt=-5&cur=JPY&fee=20",
  );
  assert.deepEqual(found, { codes: ["QQQ", "SPY"] });
});

// ---------- 결과 탭 (F-11) ----------

const V1_QUERY = "s=QQQ,QLD&from=2021-11-25&to=2026-11-24&freq=monthly&day=1&amt=2000000&cur=KRW";

test("RESULT_TABS: 요약·분석·전략 비교·매수 내역 순서이고 요약이 기본", () => {
  assert.deepEqual(RESULT_TABS, ["summary", "analysis", "strategy", "buys"]);
  assert.equal(DEFAULT_TAB, "summary");
});

test("toQuery: 요약 탭은 기본값이라 tab을 넣지 않는다", () => {
  assert.equal(toQuery({ ...BASE, tab: "summary" }), V1_QUERY);
  assert.equal(new URLSearchParams(toQuery({ ...BASE, tab: "summary" })).get("tab"), null);
});

test("toQuery: 탭은 조건 뒤에 붙는다", () => {
  assert.equal(toQuery({ ...BASE, tab: "buys" }), `${V1_QUERY}&tab=buys`);
});

test("toQuery·readQuery: 분석·전략 비교·매수 내역 탭은 주소로 왕복한다", () => {
  for (const tab of ["analysis", "strategy", "buys"]) {
    const query = toQuery({ ...BASE, tab });
    assert.equal(new URLSearchParams(query).get("tab"), tab, tab);
    assert.equal(readQuery(`?${query}`).tab, tab, tab);
  }
});

test("toQuery: 모르는 탭 값은 넣지 않는다", () => {
  assert.equal(toQuery({ ...BASE, tab: "foo" }), V1_QUERY);
});

test("readQuery: 모르는 탭 값은 버린다", () => {
  for (const bad of ["foo", "", "BUYS", "Buys", "buys "]) {
    const found = readQuery(`?s=QQQ&tab=${encodeURIComponent(bad)}`);
    assert.equal("tab" in found, false, JSON.stringify(bad));
  }
});

test("readQuery: tab=summary는 요약으로 읽는다", () => {
  assert.equal(readQuery("?s=QQQ&tab=summary").tab, "summary");
});

test("readQuery: tab이 없는 v1 주소는 그대로 읽는다", () => {
  assert.deepEqual(readQuery(`?${V1_QUERY}`), {
    codes: ["QQQ", "QLD"],
    start: "2021-11-25",
    end: "2026-11-24",
    freq: "monthly",
    monthDay: 1,
    amount: 2_000_000,
    currency: "KRW",
  });
});

test("readQuery: 탭이 있어도 나머지 조건은 v1과 같게 읽는다", () => {
  const { tab, ...rest } = readQuery(`?${V1_QUERY}&tab=buys`);
  assert.equal(tab, "buys");
  assert.deepEqual(rest, readQuery(`?${V1_QUERY}`));
});

// ---------- 양도세 어림 (F-20) ----------

test("toQuery: 양도세를 켜면 tax=1, 끄면(기본) 뺀다", () => {
  assert.equal(toQuery({ ...BASE, tax: true }), `${V1_QUERY}&tax=1`);
  assert.equal(toQuery({ ...BASE, tax: false }), V1_QUERY);
  assert.equal(toQuery(BASE), V1_QUERY);
});

test("toQuery: tax는 조건이라 탭보다 앞에 둔다", () => {
  assert.equal(toQuery({ ...BASE, tax: true, tab: "buys" }), `${V1_QUERY}&tax=1&tab=buys`);
});

test("toQuery·readQuery: tax=1은 주소로 왕복한다", () => {
  const cond = { ...BASE, currency: "USD", amount: 1500, tax: true, tab: "analysis" };
  assert.deepEqual(readQuery(`?${toQuery(cond)}`), {
    codes: ["QQQ", "QLD"],
    start: "2021-11-25",
    end: "2026-11-24",
    freq: "monthly",
    monthDay: 1,
    amount: 1500,
    currency: "USD",
    tax: true,
    tab: "analysis",
  });
});

test("readQuery: tax가 1이 아니면 버린다 (꺼짐이 기본)", () => {
  for (const bad of ["0", "", "true", "2", "yes", " 1"]) {
    const found = readQuery(`?s=QQQ&tax=${encodeURIComponent(bad)}`);
    assert.equal("tax" in found, false, JSON.stringify(bad));
  }
  assert.equal("tax" in readQuery(`?${V1_QUERY}`), false);
});

// ---------- 매수 규칙 (F-17) ----------

/** 이슈 #41 완료 기준의 주소 (12단계 키 tab·tax·rule을 모두 넣었다). */
const STEP12_QUERY =
  "s=QLD&from=2021-11-25&to=2026-11-24&freq=monthly&day=1&amt=2000000&cur=KRW" +
  "&rule=ma_dip&tax=1&tab=buys";

test("BUY_RULES: F-17 순서와 이름, 시안 v2 설명", () => {
  assert.deepEqual(BUY_RULES, [
    { key: "none", name: "기본", desc: "매번 같은 금액" },
    { key: "ma_dip", name: "이평선 아래 2배·위 절반", desc: "200일선 아래면 2배, 위면 절반" },
    { key: "ma_hot", name: "과열 때 절반", desc: "200일선보다 20% 넘게 위면 절반" },
    { key: "switch", name: "레버리지 전환", desc: "QQQ가 200일선 위일 때만 사기" },
  ]);
});

test("DEFAULT_RULE·RULE_MA_DAYS·RULE_SWITCH_REF: 기본, 200일선, QQQ (결정 d43)", () => {
  assert.equal(DEFAULT_RULE, "none");
  assert.equal(RULE_MA_DAYS, 200);
  assert.equal(RULE_SWITCH_REF, "QQQ");
});

test("toQuery: 기본 규칙은 rule을 넣지 않는다", () => {
  assert.equal(toQuery({ ...BASE, rule: "none" }), V1_QUERY);
  assert.equal(toQuery(BASE), V1_QUERY);
});

test("toQuery: rule은 통화 뒤, 정수 주·수수료·양도세·탭 앞에 둔다 (조건 패널 순서)", () => {
  assert.equal(toQuery({ ...BASE, rule: "ma_dip" }), `${V1_QUERY}&rule=ma_dip`);
  assert.equal(
    toQuery({ ...BASE, rule: "switch", fractional: false, fee: 0.1, tax: true, tab: "buys" }),
    `${V1_QUERY}&rule=switch&frac=0&fee=0.1&tax=1&tab=buys`,
  );
});

test("toQuery·readQuery: 기본이 아닌 규칙 셋은 주소로 왕복한다", () => {
  for (const rule of ["ma_dip", "ma_hot", "switch"]) {
    const query = toQuery({ ...BASE, rule });
    assert.equal(new URLSearchParams(query).get("rule"), rule, rule);
    assert.equal(readQuery(`?${query}`).rule, rule, rule);
  }
});

test("toQuery: 모르는 규칙 값은 넣지 않는다", () => {
  for (const bad of ["lump_sum", "abc", "", undefined]) {
    assert.equal(toQuery({ ...BASE, rule: bad }), V1_QUERY, String(bad));
  }
});

test("readQuery: rule=lump_sum, rule=abc 같은 잘못된 값은 버린다 (기본값을 쓴다)", () => {
  for (const bad of ["lump_sum", "abc", "", "MA_DIP", "ma_dip ", "Switch"]) {
    const found = readQuery(`?s=QLD&rule=${encodeURIComponent(bad)}`);
    assert.equal("rule" in found, false, JSON.stringify(bad));
  }
});

test("readQuery: rule=none은 기본으로 읽고, rule이 없는 v1 주소에는 rule이 없다", () => {
  assert.equal(readQuery("?s=QLD&rule=none").rule, "none");
  assert.equal("rule" in readQuery(`?${V1_QUERY}`), false);
});

test("toQuery: 12단계 키(rule·tax·tab)를 모두 넣으면 이슈 #41 완료 기준 주소", () => {
  const cond = { ...BASE, codes: ["QLD"], rule: "ma_dip", tax: true, tab: "buys" };
  assert.equal(toQuery(cond), STEP12_QUERY);
});

test("readQuery: 12단계 키를 모두 넣은 주소의 조건과 tab이 그대로 돌아온다", () => {
  const found = readQuery(`?${STEP12_QUERY}`);
  assert.deepEqual(found, {
    codes: ["QLD"],
    start: "2021-11-25",
    end: "2026-11-24",
    freq: "monthly",
    monthDay: 1,
    amount: 2_000_000,
    currency: "KRW",
    rule: "ma_dip",
    tax: true,
    tab: "buys",
  });
  // 읽은 값을 기본 조건에 얹어 다시 주소로 만들면 같은 주소 (새 탭에 붙여 열어도 같다)
  const { tab, ...rest } = found;
  assert.equal(toQuery({ ...BASE, ...rest, tab }), STEP12_QUERY);
});

test("backtestBody: 요청에 rule·ma_days·switch_ref를 싣는다 (기본 200일선·QQQ, 결정 d43)", () => {
  assert.deepEqual(backtestBody(BASE), {
    symbols: ["QQQ", "QLD"],
    start: "2021-11-25",
    end: "2026-11-24",
    freq: "monthly",
    anchor: 1,
    amount: 2_000_000,
    currency: "KRW",
    fractional: true,
    fee_pct: 0,
    tax: false,
    rule: "none",
    ma_days: 200,
    switch_ref: "QQQ",
    include_fx: true,
  });
});

test("backtestBody: 고른 규칙과 양도세를 싣고, 탭은 싣지 않는다", () => {
  const body = backtestBody({ ...BASE, rule: "switch", tax: true, tab: "buys" });
  assert.equal(body.rule, "switch");
  assert.equal(body.ma_days, 200);
  assert.equal(body.switch_ref, "QQQ");
  assert.equal(body.tax, true);
  assert.equal("tab" in body, false);
});

test("backtestBody: 매주는 요일, 매일은 anchor null", () => {
  assert.equal(backtestBody({ ...BASE, freq: "weekly", weekDay: 4 }).anchor, 4);
  assert.equal(backtestBody({ ...BASE, freq: "daily" }).anchor, null);
});

test("backtestBody: 모르는 규칙 값이면 기본으로 보낸다", () => {
  assert.equal(backtestBody({ ...BASE, rule: "lump_sum" }).rule, "none");
});

// ---------- 환율 변동 포함 (F-24, 이슈 #75) ----------
// cond.includeFx는 없으면 켬이다. 끔(false)일 때만 주소에 fx=0을 넣고, 순서는 …tax·fx·tab이다.

/** 이슈 #75 완료 기준의 주소: QLD, 9-8 조건, 양도세 켬, 환율 끔, 분석 탭. */
const FX_OFF_QUERY =
  "s=QLD&from=2021-11-25&to=2026-11-24&freq=monthly&day=1&amt=2000000&cur=KRW" +
  "&tax=1&fx=0&tab=analysis";
const FX_OFF_COND = { ...BASE, codes: ["QLD"], tax: true, includeFx: false, tab: "analysis" };

test("toQuery: 환율 끔이면 fx=0을 tax 뒤·tab 앞에 둔다 (이슈 #75 완료 기준 주소)", () => {
  assert.equal(toQuery(FX_OFF_COND), FX_OFF_QUERY);
});

test("toQuery: 환율 끔만 바꾸면 v1 주소 끝에 fx=0", () => {
  assert.equal(toQuery({ ...BASE, includeFx: false }), `${V1_QUERY}&fx=0`);
});

test("toQuery: fx는 규칙·정수 주·수수료·양도세 뒤, 탭 앞 (조건 패널 순서)", () => {
  const cond = {
    ...BASE,
    rule: "switch",
    fractional: false,
    fee: 0.1,
    tax: true,
    includeFx: false,
    tab: "buys",
  };
  assert.equal(toQuery(cond), `${V1_QUERY}&rule=switch&frac=0&fee=0.1&tax=1&fx=0&tab=buys`);
});

test("toQuery: 환율 켬이거나 includeFx가 없으면 fx 키가 없고 지금 주소와 같다", () => {
  assert.equal(toQuery({ ...BASE, includeFx: true }), V1_QUERY);
  assert.equal(toQuery(BASE), V1_QUERY);
  const on = { ...FX_OFF_COND, includeFx: true };
  assert.equal(toQuery(on), FX_OFF_QUERY.replace("&fx=0", ""));
  assert.equal(new URLSearchParams(toQuery(on)).get("fx"), null);
});

test("readQuery: fx=0이면 includeFx false", () => {
  assert.equal(readQuery(`?${V1_QUERY}&fx=0`).includeFx, false);
});

test("readQuery: fx가 0이 아니면(1, abc, 빈 값 등) 버리고 includeFx를 두지 않는다 (켬이 기본)", () => {
  for (const bad of ["1", "abc", "", "false", "00", " 0"]) {
    const found = readQuery(`?s=QLD&fx=${encodeURIComponent(bad)}`);
    assert.equal("includeFx" in found, false, JSON.stringify(bad));
  }
});

test("readQuery: fx 키가 없는 주소에는 includeFx가 없다", () => {
  assert.equal("includeFx" in readQuery(`?${V1_QUERY}`), false);
  assert.equal("includeFx" in readQuery(`?${STEP12_QUERY}`), false);
});

test("readQuery: 이슈 #75 주소의 조건과 tab이 그대로 돌아온다", () => {
  assert.deepEqual(readQuery(`?${FX_OFF_QUERY}`), {
    codes: ["QLD"],
    start: "2021-11-25",
    end: "2026-11-24",
    freq: "monthly",
    monthDay: 1,
    amount: 2_000_000,
    currency: "KRW",
    tax: true,
    includeFx: false,
    tab: "analysis",
  });
});

test("toQuery·readQuery: fx=0 주소를 읽어 기본 조건에 얹고 다시 만들면 같은 주소", () => {
  const { tab, ...rest } = readQuery(`?${FX_OFF_QUERY}`);
  assert.equal(toQuery({ ...BASE, ...rest, tab }), FX_OFF_QUERY);
});

test("backtestBody: 환율 끔이면 include_fx false", () => {
  assert.equal(backtestBody({ ...BASE, includeFx: false }).include_fx, false);
  assert.equal(backtestBody(FX_OFF_COND).include_fx, false);
});

test("backtestBody: 환율 켬이거나 includeFx가 없으면 include_fx true", () => {
  assert.equal(backtestBody({ ...BASE, includeFx: true }).include_fx, true);
  assert.equal(backtestBody(BASE).include_fx, true);
});

test("backtestBody: 환율 끔이어도 다른 칸은 그대로이고 탭은 싣지 않는다", () => {
  const { include_fx: off, ...rest } = backtestBody(FX_OFF_COND);
  const { include_fx: on, ...same } = backtestBody({ ...FX_OFF_COND, includeFx: true });
  assert.equal(off, false);
  assert.equal(on, true);
  assert.deepEqual(rest, same);
  assert.equal("tab" in rest, false);
});

test("ruleFractionalNote: 기본이 아닌 규칙에서 정수 주만을 골랐을 때만 안내 (계산 규칙 9-6)", () => {
  assert.equal(RULE_FRACTIONAL_NOTE, "매수 규칙은 소수점 매수로 계산합니다");
  for (const rule of ["ma_dip", "ma_hot", "switch"]) {
    assert.equal(
      ruleFractionalNote({ rule, fractional: false }),
      "매수 규칙은 소수점 매수로 계산합니다",
      rule,
    );
    assert.equal(ruleFractionalNote({ rule, fractional: true }), null, rule);
  }
  assert.equal(ruleFractionalNote({ rule: "none", fractional: false }), null);
  assert.equal(ruleFractionalNote({ fractional: false }), null);
});

test("nextTab: →는 다음 탭, 마지막에서는 처음으로", () => {
  assert.equal(nextTab("summary", "ArrowRight"), "analysis");
  assert.equal(nextTab("strategy", "ArrowRight"), "buys");
  assert.equal(nextTab("buys", "ArrowRight"), "summary");
});

test("nextTab: ←는 앞 탭, 처음에서는 마지막으로", () => {
  assert.equal(nextTab("strategy", "ArrowLeft"), "analysis");
  assert.equal(nextTab("summary", "ArrowLeft"), "buys");
});

test("nextTab: Home은 처음, End는 마지막 탭", () => {
  assert.equal(nextTab("analysis", "Home"), "summary");
  assert.equal(nextTab("analysis", "End"), "buys");
  assert.equal(nextTab("summary", "Home"), "summary");
});

test("nextTab: 다른 키나 모르는 탭이면 null", () => {
  for (const key of ["Enter", " ", "Tab", "ArrowDown", "ArrowUp"]) {
    assert.equal(nextTab("summary", key), null, key);
  }
  assert.equal(nextTab("foo", "ArrowRight"), null);
});

test("panelFold: 결과가 없으면 접힌 줄도 없고 패널은 편다", () => {
  for (const tab of RESULT_TABS) {
    assert.deepEqual(panelFold({ hasResult: false, tab, expanded: false }), {
      bar: false,
      collapsed: false,
    });
  }
});

test("panelFold: 요약 탭은 늘 패널을 편다", () => {
  for (const expanded of [false, true]) {
    assert.deepEqual(panelFold({ hasResult: true, tab: "summary", expanded }), {
      bar: false,
      collapsed: false,
    });
  }
});

test("panelFold: 요약이 아닌 탭은 접고, 조건 펼치기를 누르면 줄을 둔 채 편다", () => {
  for (const tab of ["analysis", "strategy", "buys"]) {
    assert.deepEqual(panelFold({ hasResult: true, tab, expanded: false }), {
      bar: true,
      collapsed: true,
    });
    assert.deepEqual(panelFold({ hasResult: true, tab, expanded: true }), {
      bar: true,
      collapsed: false,
    });
  }
});

test("isDate: 달력에 있는 날짜만", () => {
  assert.equal(isDate("2024-02-29"), true);
  assert.equal(isDate("2026-02-29"), false);
  assert.equal(isDate("2020-13-45"), false);
  assert.equal(isDate("2026-1-1"), false);
  assert.equal(isDate(null), false);
});

test("readQuery: 달력에 없는 날짜는 버린다", () => {
  assert.deepEqual(readQuery("?s=QQQ&from=2026-02-31&to=2020-13-45"), { codes: ["QQQ"] });
});

test("readQuery: 범위를 벗어난 요일·날짜는 버린다", () => {
  assert.equal(readQuery("?freq=weekly&day=5").weekDay, undefined);
  assert.equal(readQuery("?freq=monthly&day=0").monthDay, undefined);
  assert.equal(readQuery("?freq=monthly").monthDay, undefined);
});

test("readQuery: 종목은 8개까지", () => {
  const codes = Array.from({ length: 10 }, (_, i) => `S${i}`);
  assert.equal(readQuery(`?s=${codes.join(",")}`).codes.length, MAX_SYMBOLS);
});

test("validate: 올바른 조건은 오류가 없다", () => {
  assert.deepEqual(validate(BASE, TODAY), {});
});

test("validate: 항목마다 한국어 메시지", () => {
  assert.deepEqual(validate({ ...BASE, codes: [] }, TODAY), {
    symbols: "종목을 하나 이상 넣어 주세요",
  });
  assert.deepEqual(validate({ ...BASE, start: "2026-11-24" }, TODAY), {
    start: "시작일은 끝날짜보다 앞이어야 합니다",
  });
  assert.deepEqual(validate({ ...BASE, end: "2026-11-25" }, TODAY), {
    end: "끝날짜는 오늘(2026-11-24)보다 늦을 수 없습니다",
  });
  assert.deepEqual(validate({ ...BASE, amount: 0 }, TODAY), { amount: "금액은 0보다 커야 합니다" });
  assert.deepEqual(validate({ ...BASE, fee: 11 }, TODAY), { fee: "수수료는 0~10%입니다" });
  assert.deepEqual(validate({ ...BASE, fee: Number.NaN }, TODAY), { fee: "수수료는 0~10%입니다" });
});

test("validate: 날짜가 비면 그 칸에 알린다", () => {
  assert.deepEqual(validate({ ...BASE, start: "", end: "" }, TODAY), {
    start: "시작일을 넣어 주세요",
    end: "끝날짜를 넣어 주세요",
  });
});

test("estimateBuys: 예시 조건(5년 매월 1일)은 60회", () => {
  assert.equal(estimateBuys(BASE), 60);
});

test("estimateBuys: 매월 31일은 짧은 달에 말일로 센다", () => {
  assert.equal(estimateBuys({ ...BASE, start: "2026-01-01", end: "2026-06-30", monthDay: 31 }), 6);
});

test("estimateBuys: 매주와 매일은 어림값", () => {
  assert.equal(
    estimateBuys({ ...BASE, freq: "weekly", start: "2025-11-25", end: "2026-11-24" }),
    52,
  );
  assert.equal(
    estimateBuys({ ...BASE, freq: "daily", start: "2025-11-24", end: "2026-11-24" }),
    252,
  );
});

test("estimateBuys: 기간이 없으면 0", () => {
  assert.equal(estimateBuys({ ...BASE, start: "2026-11-24", end: "2026-11-24" }), 0);
});

const IDLE = { loading: false, sending: new Set(), bad: new Map(), stale: new Map() };

test("symbolStatus: 아무 일 없으면 기본", () => {
  assert.equal(symbolStatus("QQQ", IDLE), null);
});

test("symbolStatus: 계산 중이고 보낸 종목만 받는 중", () => {
  const busy = { ...IDLE, loading: true, sending: new Set(["QQQ"]) };
  assert.deepEqual(symbolStatus("QQQ", busy), { cls: "busy", text: "받는 중" });
  assert.equal(symbolStatus("QLD", busy), null); // 계산 중에 넣은 종목
  assert.equal(symbolStatus("QQQ", { ...busy, loading: false }), null);
});

test("symbolStatus: 다시 계산하면 앞에서 실패한 종목도 받는 중", () => {
  const state = {
    ...IDLE,
    loading: true,
    sending: new Set(["XXXX"]),
    bad: new Map([["XXXX", "'XXXX' 종목을 찾을 수 없습니다."]]),
  };
  assert.equal(symbolStatus("XXXX", state).cls, "busy");
});

test("symbolStatus: 실패 이유에 따라 찾을 수 없음 / 계산 못 함", () => {
  const bad = new Map([
    ["XXXX", "'XXXX' 종목을 찾을 수 없습니다."],
    ["QLD", "주가를 받지 못했습니다. 잠시 뒤 다시 시도해 주세요."],
  ]);
  assert.equal(symbolStatus("XXXX", { ...IDLE, bad }).text, "찾을 수 없음");
  assert.equal(symbolStatus("QLD", { ...IDLE, bad }).text, "계산 못 함");
});

test("symbolStatus: 저장본은 짧게, 전체 날짜는 title", () => {
  const stale = new Map([["QLD", "2026-11-20"]]);
  assert.deepEqual(symbolStatus("QLD", { ...IDLE, stale }), {
    cls: "stale",
    text: "저장본 11-20",
    title: "2026-11-20까지 저장된 데이터로 계산",
  });
});

// ---------- 종목 줄 저장본 맵 (F-01, 이슈 #59) ----------
// 그 종목의 주가(price)가 저장본일 때만 "저장본 MM-DD"를 붙인다. 환율만 저장본이면 붙이지 않는다.

/**
 * /api/backtest 결과 한 줄의 저장본 부분 (상세 설계 4절). stale은 stale_sources가 비어 있지 않은 것과 같고,
 * 주가가 저장본이면 결과의 data_through는 price 줄의 기준일과 같다. 날짜는 계산 규칙 7절(주가 11-23,
 * 환율 11-24)이다.
 */
function staleResult(symbol, kinds) {
  const sources = kinds.map((kind) =>
    kind === "price"
      ? { symbol, kind, data_through: "2026-11-23" }
      : { symbol: "USDKRW=X", kind, data_through: "2026-11-24" },
  );
  return { symbol, data_through: "2026-11-23", stale: sources.length > 0, stale_sources: sources };
}

const LISTED = new Set(["QQQ", "QLD", "TQQQ"]);

test("staleSymbols: 환율(fx)만 저장본인 결과는 맵에 없다", () => {
  const results = [staleResult("QQQ", ["fx"]), staleResult("QLD", ["fx"])];
  assert.deepEqual(staleSymbols(results, LISTED), new Map());
});

test("staleSymbols: 양도세 환율(tax_fx)만 저장본인 결과도 맵에 없다", () => {
  assert.deepEqual(staleSymbols([staleResult("QQQ", ["tax_fx"])], LISTED), new Map());
});

test("staleSymbols: 주가(price)가 저장본이면 그 price의 data_through로 들어간다", () => {
  const results = [
    staleResult("QQQ", ["fx"]),
    staleResult("QLD", ["price", "fx"]),
    staleResult("TQQQ", []),
  ];
  assert.deepEqual(staleSymbols(results, LISTED), new Map([["QLD", "2026-11-23"]]));
});

test("staleSymbols: 지금 패널에 없는 종목(listed에 없음)은 뺀다", () => {
  const results = [staleResult("QLD", ["price", "fx"]), staleResult("SOXL", ["price", "fx"])];
  assert.deepEqual(staleSymbols(results, LISTED), new Map([["QLD", "2026-11-23"]]));
});

test("staleSymbols → symbolStatus: 환율만 저장본인 종목 줄은 기본, 주가 저장본은 저장본 MM-DD", () => {
  const stale = staleSymbols([staleResult("QQQ", ["fx"]), staleResult("QLD", ["price"])], LISTED);
  assert.equal(symbolStatus("QQQ", { ...IDLE, stale }), null);
  assert.equal(symbolStatus("QLD", { ...IDLE, stale }).text, "저장본 11-23");
});

// ---------- CSV 날마다 평가금 요청 본문 (F-16, 이슈 #69, 결정 d60) ----------
// dailyBody(cond, symbols) = { ...backtestBody(cond), symbols, include_daily: true }
// cond는 보이는 결과를 계산한 조건, symbols는 결과가 나온 종목이다 (실패한 종목은 다시 부르지 않는다).

test("dailyBody: backtestBody에 결과가 나온 종목과 include_daily true를 얹는다", () => {
  assert.deepEqual(dailyBody(BASE, ["QLD"]), {
    symbols: ["QLD"],
    start: "2021-11-25",
    end: "2026-11-24",
    freq: "monthly",
    anchor: 1,
    amount: 2_000_000,
    currency: "KRW",
    fractional: true,
    fee_pct: 0,
    tax: false,
    rule: "none",
    ma_days: 200,
    switch_ref: "QQQ",
    include_fx: true,
    include_daily: true,
  });
});

test("dailyBody: symbols와 include_daily 말고는 backtestBody 그대로 (규칙·환율 제외·양도세 등)", () => {
  const cond = {
    ...BASE,
    rule: "switch",
    fractional: false,
    fee: 0.25,
    tax: true,
    includeFx: false,
    tab: "buys",
  };
  const { symbols, include_daily: daily, ...rest } = dailyBody(cond, ["QQQ"]);
  const { symbols: codes, ...same } = backtestBody(cond);
  assert.deepEqual(symbols, ["QQQ"]);
  assert.equal(daily, true);
  assert.deepEqual(rest, same);
  assert.deepEqual(codes, ["QQQ", "QLD"]); // backtestBody는 조건의 종목 그대로다
  assert.equal(rest.rule, "switch");
  assert.equal(rest.include_fx, false);
  assert.equal(rest.tax, true);
  assert.equal(rest.fee_pct, 0.25);
  assert.equal(rest.fractional, false);
  assert.equal("tab" in rest, false);
});

const DAILY_BODY_CASES = [
  { id: "기본 조건", change: {} },
  { id: "이평선 아래 2배·위 절반", change: { rule: "ma_dip" } },
  { id: "모르는 규칙 값은 기본 규칙으로", change: { rule: "lump_sum" } },
  { id: "환율 변동 제외", change: { includeFx: false } },
  { id: "양도세 켬", change: { tax: true } },
  { id: "매주 금요일 달러", change: { freq: "weekly", weekDay: 4, amount: 500, currency: "USD" } },
  { id: "매일", change: { freq: "daily" } },
];

for (const { id, change } of DAILY_BODY_CASES) {
  test(`dailyBody: backtestBody의 칸이 그대로 따라온다 - ${id}`, () => {
    const cond = { ...BASE, ...change };
    assert.deepEqual(dailyBody(cond, ["QLD"]), {
      ...backtestBody(cond),
      symbols: ["QLD"],
      include_daily: true,
    });
  });
}

test("dailyBody: 종목은 조건의 codes가 아니라 준 symbols, 준 순서 그대로", () => {
  const cond = { ...BASE, codes: ["QQQ", "XXXX", "QLD", "TQQQ"] };
  assert.deepEqual(dailyBody(cond, ["TQQQ", "QQQ"]).symbols, ["TQQQ", "QQQ"]);
  assert.deepEqual(dailyBody(cond, ["QLD"]).symbols, ["QLD"]);
});

test("dailyBody: 받은 조건과 종목 배열을 바꾸지 않는다", () => {
  const cond = { ...BASE, codes: ["QQQ", "QLD"] };
  const symbols = ["QLD"];
  const body = dailyBody(cond, symbols);
  assert.equal(body.include_daily, true);
  assert.deepEqual(cond, { ...BASE, codes: ["QQQ", "QLD"] });
  assert.deepEqual(symbols, ["QLD"]);
});

test("backtestBody: 평소 요청에는 include_daily를 싣지 않는다 (dailyBody만 켠다)", () => {
  assert.equal("include_daily" in backtestBody(BASE), false);
  assert.equal(dailyBody(BASE, ["QLD"]).include_daily, true);
});

// ---------- 조건 패널 기본값 (이슈 #92) ----------
// COND_DEFAULTS는 조건 패널 처음 값이다 (app.js state 초깃값에서 옮김). 종목·날짜·탭은 기본값이 없다.
// 저장한 조건을 불러올 때 readQuery가 돌려주지 않은 칸을 이 값으로 채운다.

/** 이슈 #92 완료 기준의 종목과 기간. */
const SPAN = { codes: ["QQQ", "QLD"], start: "2021-11-25", end: "2026-11-24" };

test("COND_DEFAULTS: 매월 1일 200만원 원화, 소수점, 수수료 0, 양도세 끔, 환율 포함, 기본 규칙", () => {
  assert.deepEqual(
    { ...COND_DEFAULTS },
    {
      freq: "monthly",
      monthDay: 1,
      weekDay: 0,
      amount: 2_000_000,
      currency: "KRW",
      fractional: true,
      fee: 0,
      tax: false,
      includeFx: true,
      rule: DEFAULT_RULE,
    },
  );
});

test("COND_DEFAULTS: 얼려 두어 바꿀 수 없다", () => {
  assert.equal(Object.isFrozen(COND_DEFAULTS), true);
});

test("toQuery: 기본값 조건은 주기·날·금액·통화만 있고 규칙·고급 설정 키가 없다 (v1 주소)", () => {
  const query = toQuery({ ...SPAN, ...COND_DEFAULTS });
  assert.equal(query, V1_QUERY);
  assert.deepEqual(
    [...new URLSearchParams(query).keys()],
    ["s", "from", "to", "freq", "day", "amt", "cur"],
  );
});

test("toQuery: 기본값 조건에 요약 탭을 얹어도 tab 키가 없다", () => {
  assert.equal(toQuery({ ...SPAN, ...COND_DEFAULTS, tab: DEFAULT_TAB }), V1_QUERY);
});

test("backtestBody: 기본값 조건은 예시 조건(BASE)과 같은 요청", () => {
  assert.deepEqual(backtestBody({ ...SPAN, ...COND_DEFAULTS }), backtestBody(BASE));
});

const DEFAULTS_ROUND_TRIPS = [
  { id: "기본값 조건", change: {} },
  {
    id: "매주 수요일·레버리지 전환·정수 주·수수료·양도세·환율 제외",
    change: {
      freq: "weekly",
      weekDay: 2,
      rule: "switch",
      fractional: false,
      fee: 0.25,
      tax: true,
      includeFx: false,
    },
  },
  { id: "매일 달러", change: { freq: "daily", amount: 1500, currency: "USD" } },
];

for (const { id, change } of DEFAULTS_ROUND_TRIPS) {
  test(`readQuery: 주소에서 읽은 값을 COND_DEFAULTS에 얹으면 그 조건이 돌아온다 - ${id}`, () => {
    const cond = { ...SPAN, ...COND_DEFAULTS, ...change };
    assert.deepEqual({ ...COND_DEFAULTS, ...readQuery(toQuery(cond)) }, cond);
  });
}

// ---------- 통화별 기본 금액 (이슈 #120) ----------
// 투자 통화를 바꿀 때의 금액 기본값 바꾸기(상세 설계 5절 "투자 통화": 2,000,000원 ↔ $1,500)는 app.js에서
// conditions.js로 옮긴다. 말로 묻기에서 통화만 바뀔 때(askdata.js mergeAsk)도 같은 규칙을 쓴다.
// 두 이름은 네임스페이스로 읽는다 (위의 이름 import에 넣으면 이름이 없을 때 이 파일 전체가 실패한다).
const { DEFAULT_AMOUNTS, amountAfterCurrency } = conditionsModule;

test("DEFAULT_AMOUNTS: 원화 2,000,000, 달러 1,500이고 얼려 두었다", () => {
  assert.deepEqual({ ...DEFAULT_AMOUNTS }, { KRW: 2_000_000, USD: 1_500 });
  assert.equal(Object.isFrozen(DEFAULT_AMOUNTS), true);
});

test("COND_DEFAULTS: 금액은 원화 기본 금액(DEFAULT_AMOUNTS.KRW)", () => {
  assert.equal(COND_DEFAULTS.amount, DEFAULT_AMOUNTS.KRW);
});

const CURRENCY_CASES = [
  { id: "원화 기본값 → 달러: 1,500", args: [2_000_000, "KRW", "USD"], want: 1_500 },
  { id: "달러 기본값 → 원화: 2,000,000", args: [1_500, "USD", "KRW"], want: 2_000_000 },
  { id: "원화 기본값이 아님 → 달러: 그대로", args: [3_000_000, "KRW", "USD"], want: 3_000_000 },
  { id: "달러 기본값이 아님 → 원화: 그대로", args: [100, "USD", "KRW"], want: 100 },
  { id: "앞 통화가 아닌 새 통화의 기본값 → 그대로", args: [1_500, "KRW", "USD"], want: 1_500 },
  { id: "같은 통화(원화) → 그대로", args: [2_000_000, "KRW", "KRW"], want: 2_000_000 },
  { id: "같은 통화(달러) → 그대로", args: [1_500, "USD", "USD"], want: 1_500 },
];

for (const { id, args, want } of CURRENCY_CASES) {
  test(`amountAfterCurrency: ${id}`, () => {
    assert.equal(amountAfterCurrency(...args), want);
  });
}
