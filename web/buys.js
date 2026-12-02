// 매수 내역 탭(F-16)을 그린다: 탭 머리(CSV 옵션 패널) → 고르기 줄 → 요약 칸 → 평단가 변화 그래프 →
// 표(15줄 쪽, 분할 줄) → 열 설명과 쪽 번호. 글·좌표·거르기·CSV 만들기는 buysdata.js(DOM 없음)가 하고,
// 여기서는 요소만 만든다. app.js와 charts.js는 import하지 않는다 (색 자리는 slotOf, 날마다 평가금 요청은
// loadDaily로 받는다). 결과 머리의 [CSV] 버튼도 여기 있다.

import {
  AVG_CHART_EMPTY,
  AVG_CHART_NOTE,
  AVG_CHART_TITLE,
  BUYS_INTRO,
  CHEAP_LABEL,
  CSV_DEFAULTS,
  NO_ROWS,
  RETURN_COLUMNS,
  avgCostChart,
  buyCell,
  buyYears,
  buysPage,
  buysSummary,
  cheapLocked,
  columnsNote,
  csvChoices,
  csvFile,
  csvName,
  csvSymbols,
  dailyOf,
  nextView,
  pageItems,
  returnCell,
} from "./buysdata.js";
import { BUY_COLUMNS, REST_LABEL, isRest, restNote } from "./chartdata.js";
import {
  h,
  icon,
  keepFocus,
  plotFigure,
  ratioPct,
  segButtons,
  svgEl,
  swatch,
  withTitle,
} from "./dom.js";
import { avgInvestNote } from "./results.js";

// 보는 종목·연도·체크·쪽. 다시 계산하면 종목은 결과에 있으면 그대로, 나머지는 처음으로 (buysSection)
let view = { symbol: null, year: null, cheap: false, page: 1 };

const COLS = 1 + BUY_COLUMNS.length + RETURN_COLUMNS.length; // 회차 + 열들 (분할 줄 colspan)

// ---------- CSV (F-08) ----------

/** { name, text }를 파일로 내려받는다. */
function saveFile({ name, text }) {
  const url = URL.createObjectURL(new Blob([text], { type: "text/csv;charset=utf-8" }));
  const link = h("a", { href: url, download: name });
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const DOWNLOAD_ICON = ["M12 4v11", "M7 10l5 5 5-5", "M5 20h14"];
const BOM_NOTE = "UTF-8 BOM이라 엑셀에서 한글이 깨지지 않습니다";

/** 결과 머리의 [CSV]. 패널 기본값(모든 종목, 조건 한 줄, 투자 통화 두 열)으로 바로 내려받는다. */
export function csvButton(data, label = "CSV") {
  return h(
    "button",
    {
      type: "button",
      class: "ghost",
      title: "모든 종목의 매수 내역 (엑셀에서 열 수 있는 UTF-8 CSV)",
      onclick: () => saveFile(csvFile(data, { ...CSV_DEFAULTS, symbol: null })),
    },
    icon(DOWNLOAD_ICON),
    label,
  );
}

/**
 * 탭 머리의 [CSV 내려받기]와 옵션 패널 (F-16, 시안 v2 매수 내역). 버튼(aria-expanded)이 바로 뒤의
 * 패널(role="dialog")을 연다. 열면 고른 라디오에 포커스를 두고, Esc·닫기·저장 성공은 닫고 버튼으로
 * 포커스를 돌린다. 바깥을 누르거나 Tab으로 벗어나면 닫기만 한다. symbolNow()는 지금 보는 종목이다.
 * 날마다 평가금을 켜면 loadDaily(종목들)로 같은 조건을 다시 받아 붙인다 (결정 d60). 받는 동안 [내려받기]는
 * aria-disabled다 (disabled는 포커스를 잃는다). 돌려주는 값: { node, refresh }.
 */
function csvPanel(data, symbolNow, loadDaily) {
  const pick = { ...CSV_DEFAULTS };
  let open = false;
  let busy = false;
  let session = 0; // 닫을 때마다 는다. 받는 중에 닫았다 다시 열면 앞 응답을 버린다 (PR #90 리뷰)
  const options = () => ({ ...pick, symbol: symbolNow() });

  const button = h(
    "button",
    {
      type: "button",
      class: "ghost",
      "aria-expanded": "false",
      "aria-controls": "csv-panel",
      "aria-haspopup": "dialog",
    },
    icon(DOWNLOAD_ICON),
    "CSV 내려받기",
  );
  const radio = (value) => h("input", { type: "radio", name: "csv-scope", value });
  const check = () => h("input", { type: "checkbox" });
  const inputs = {
    all: radio("all"),
    one: radio("one"),
    invest: check(),
    daily: check(),
    header: check(),
  };
  const texts = Object.fromEntries(Object.keys(inputs).map((key) => [key, h("span")]));
  const row = (key) => h("label", {}, inputs[key], texts[key]);
  const fileName = h("div", { class: "mono" });
  const error = h("p", { class: "bt-csv-error", role: "alert", hidden: true });
  const save = h("button", { type: "button", class: "primary bt-csv-save", text: "내려받기" });
  const close = h("button", { type: "button", class: "ghost", text: "닫기" });
  const panel = h(
    "div",
    { id: "csv-panel", class: "bt-csv", role: "dialog", "aria-label": "CSV 내려받기", hidden: true },
    h("div", { class: "bt-csv-title", "aria-hidden": "true", text: "CSV 내려받기" }),
    h("fieldset", {}, h("legend", { text: "종목" }), row("all"), row("one")),
    h(
      "fieldset",
      {},
      h("legend", { text: "더 넣을 것" }),
      row("invest"),
      row("daily"),
      row("header"),
    ),
    h("div", { class: "bt-csv-file" }, fileName, h("div", { text: BOM_NOTE })),
    error,
    h("div", { class: "bt-csv-actions" }, close, save),
  );
  const node = h("div", { class: "bt-csv-wrap" }, button, panel);

  const showError = (text) => {
    error.textContent = text ?? "";
    error.hidden = !text;
  };
  const refresh = () => {
    const choices = csvChoices(data, symbolNow());
    for (const key of Object.keys(texts)) texts[key].textContent = choices[key];
    inputs.all.checked = pick.scope === "all";
    inputs.one.checked = pick.scope === "one";
    for (const key of ["invest", "daily", "header"]) inputs[key].checked = pick[key];
    fileName.textContent = csvName(data, options());
  };
  const setBusy = (on) => {
    busy = on;
    save.textContent = on ? "받는 중…" : "내려받기";
    if (on) save.setAttribute("aria-disabled", "true");
    else save.removeAttribute("aria-disabled");
  };
  const outside = (event) => {
    if (!node.isConnected) document.removeEventListener("pointerdown", outside);
    else if (!node.contains(event.target)) setOpen(false);
  };
  function setOpen(next, { focus = false } = {}) {
    if (open === next) return;
    open = next;
    if (!open) session += 1;
    panel.hidden = !open;
    button.setAttribute("aria-expanded", String(open));
    if (open) {
      showError(null);
      refresh();
      document.addEventListener("pointerdown", outside);
      (pick.scope === "one" ? inputs.one : inputs.all).focus();
    } else {
      document.removeEventListener("pointerdown", outside);
      if (focus) button.focus();
    }
  }

  button.addEventListener("click", () => setOpen(!open, { focus: true }));
  close.addEventListener("click", () => setOpen(false, { focus: true }));
  node.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || !open) return;
    event.stopPropagation();
    setOpen(false, { focus: true });
  });
  // Tab으로 패널 밖에 나가면 닫는다. relatedTarget이 없으면(창 밖, 누름) 그대로 둔다
  node.addEventListener("focusout", (event) => {
    if (open && event.relatedTarget && !node.contains(event.relatedTarget)) setOpen(false);
  });
  for (const key of ["all", "one"]) {
    inputs[key].addEventListener("change", () => {
      pick.scope = key;
      refresh();
    });
  }
  for (const key of ["invest", "daily", "header"]) {
    inputs[key].addEventListener("change", () => {
      pick[key] = inputs[key].checked;
    });
  }
  save.addEventListener("click", async () => {
    if (busy) return;
    showError(null);
    const chosen = options();
    if (!chosen.daily) {
      saveFile(csvFile(data, chosen));
      setOpen(false, { focus: true });
      return;
    }
    const symbols = csvSymbols(data, chosen);
    const asked = session;
    setBusy(true);
    const reply = await loadDaily(symbols);
    setBusy(false);
    // 그사이 닫았거나(다시 열었어도) 새 결과로 바뀌었으면 버린다
    if (!open || session !== asked || !node.isConnected) return;
    const { daily, error: reason } = dailyOf(data, reply, symbols);
    if (reason) {
      showError(reason);
      return;
    }
    saveFile(csvFile(data, chosen, daily));
    setOpen(false, { focus: true });
  });

  return { node, refresh: () => open && refresh() };
}

// ---------- 평단가 변화 그래프 (F-16) ----------

/** 계단선: steps를 path 하나로 잇는다 (회차 자리에서 세로로 옮기고 판 오른쪽 끝까지). 좌표는 0~100. */
function stepPath(steps) {
  const x = (v) => Number((v * 100).toFixed(2));
  const parts = steps.map((s, i) =>
    i === 0 ? `M${x(s.left)} ${x(s.top)}` : `H${x(s.left)}V${x(s.top)}`,
  );
  return `${parts.join("")}H100`;
}

/**
 * 평단가가 어떻게 움직였나 상자 (F-16, 시안 v2 매수 내역, 틀은 전략 비교 그래프와 같다): 매수 가격 점(종목
 * 색), 누적 평단가 계단선(글자색), 지금 가격 가로 점선(이익 색), 분할일 세로 점선과 글. 점마다 툴팁.
 * 계단선만 viewBox SVG의 path 하나다 (매일 10년이면 회차가 2,500개라 선을 하나씩 만들지 않는다).
 */
function avgChartBox(result, slot) {
  const chart = avgCostChart(result);
  const color = `var(--c${slot + 1})`;
  const head = (legend) =>
    h(
      "div",
      { class: "box-head" },
      h("h3", { id: "bt-avg-h", text: AVG_CHART_TITLE }),
      legend,
    );
  if (!chart) {
    return h(
      "section",
      { class: "box bt-avg", "aria-labelledby": "bt-avg-h" },
      head(null),
      h(
        "div",
        { class: "box-body" },
        h("p", { class: "st-sw-text st-sw-empty", text: AVG_CHART_EMPTY }),
      ),
    );
  }
  const dot = h("span", { class: "bt-dot", "aria-hidden": "true" });
  dot.style.background = color;
  const marksOf = {
    price: dot,
    avg: swatch(0, 22, { color: "var(--text)", dash: "" }),
    now: swatch(0, 22, { color: "var(--pos)", dash: "5 3", cap: "butt" }),
  };
  const legend = h(
    "ul",
    { class: "legend bt-avg-legend", "aria-label": "범례" },
    ...chart.legend.map((item) =>
      h("li", {}, marksOf[item.key], h("span", { class: "lg-label", text: item.label })),
    ),
  );
  const steps = svgEl("svg", {
    class: "st-sw-svg bt-step",
    viewBox: "0 0 100 100",
    preserveAspectRatio: "none",
    "aria-hidden": "true",
  });
  if (chart.steps.length) {
    const d = stepPath(chart.steps);
    steps.append(svgEl("path", { d, "vector-effect": "non-scaling-stroke" }));
  }
  const marks = (svg) => {
    if (chart.now) {
      const y = ratioPct(chart.now.top);
      svg.append(svgEl("line", { class: "bt-now", x1: "0%", x2: "100%", y1: y, y2: y }));
    }
    for (const split of chart.splits) {
      const x = ratioPct(split.left);
      svg.append(svgEl("line", { class: "bt-split-line", x1: x, x2: x, y1: "0%", y2: "100%" }));
    }
    // 점 지름 8px (시안). 회차가 많으면(매일 매수) 띠로 뭉치지 않게 줄인다
    const r = chart.count > 400 ? 2 : chart.count > 120 ? 3 : 4;
    for (const p of chart.points) {
      const circle = svgEl("circle", {
        class: "bt-pt",
        cx: ratioPct(p.left),
        cy: ratioPct(p.top),
        r,
      });
      circle.style.fill = color;
      svg.append(withTitle(circle, p.title));
    }
  };
  const tags = chart.splits.map((split) =>
    h("span", {
      class: split.side === "left" ? "bt-split-tag flip" : "bt-split-tag",
      style: `left: ${ratioPct(split.left)}`,
      "aria-hidden": "true",
      text: split.label,
    }),
  );
  return h(
    "section",
    { class: "box bt-avg", "aria-labelledby": "bt-avg-h" },
    head(legend),
    h(
      "div",
      { class: "box-body" },
      ...plotFigure(chart, marks, { under: [steps], over: tags }),
      h("p", { class: "hint", text: AVG_CHART_NOTE }),
    ),
  );
}

// ---------- 표 ----------

/**
 * 매수 내역 한 줄. 사지 않은 회차는 산 수량 칸에 "쉼"을 적어 알아보게 한다 (#41). 투자 통화 평단가가
 * 없으면(매수 규칙, 결정 d39) "—"에 이유를 툴팁으로 단다. 두 열은 손익 색과 기호, 이 회차 지금은 굵게.
 */
function buyRow(no, row, result, params) {
  const rest = isRest(row);
  return h(
    "tr",
    {},
    h("td", { class: "left muted", text: String(no) }),
    ...BUY_COLUMNS.map((c) => {
      if (c.key === "qty" && rest) {
        return h("td", {}, h("span", { class: "rest-tag", text: REST_LABEL }));
      }
      const note = c.key === "avg_cost_invest" ? avgInvestNote(params, row.avg_cost_invest) : null;
      return h("td", {
        class: c.key === "date" ? "left" : null,
        title: note,
        text: buyCell(c.key, row, result, params),
      });
    }),
    ...RETURN_COLUMNS.map((c) => {
      const cell = returnCell(row[c.key]);
      const cls = [cell.tone, c.strong ? "bt-lot" : ""].filter(Boolean).join(" ");
      return h("td", { class: cls || null, text: cell.text });
    }),
  );
}

function splitRow(line) {
  return h(
    "tr",
    { class: "bt-split" },
    h("td", { colspan: String(COLS), class: "left", text: line.text }),
  );
}

function buysTable(data, result, out) {
  const invest = data.params.currency;
  // 매수 규칙(F-17) 결과라 투자 통화 평단가가 없는 행이 있으면 그 이유를 열 제목에 단다 (결정 d39)
  const avgWhy =
    result.buys.map((row) => avgInvestNote(data.params, row.avg_cost_invest)).find(Boolean) ?? null;
  const rows = out.total
    ? out.lines.map((line) =>
        line.kind === "split" ? splitRow(line) : buyRow(line.no, line.row, result, data.params),
      )
    : [h("tr", { class: "bt-empty" }, h("td", { colspan: String(COLS), text: NO_ROWS }))];
  return h(
    "table",
    { class: "tbl bt-tbl", "aria-label": `${result.symbol} 매수 내역` },
    h(
      "thead",
      {},
      h(
        "tr",
        {},
        h("th", { scope: "col", class: "left", text: "회차" }),
        ...BUY_COLUMNS.map((c) => {
          const why = c.key === "avg_cost_invest" ? avgWhy : null;
          return h(
            "th",
            { scope: "col", class: c.key === "date" ? "left" : null, title: why },
            c.title(invest),
            why ? h("span", { class: "sr", text: ` (${why})` }) : null,
          );
        }),
        ...RETURN_COLUMNS.map((c) => h("th", { scope: "col", text: c.title })),
      ),
    ),
    h("tbody", {}, ...rows),
  );
}

/** 쪽 번호 (nav, 지금 쪽은 aria-current). 한 쪽뿐이면 null. */
function pager(out, onPage) {
  if (out.pages <= 1) return null;
  return h(
    "nav",
    { class: "bt-pages", "aria-label": "쪽" },
    ...pageItems(out.page, out.pages).map((p) =>
      p === null
        ? h("span", { class: "bt-gap", "aria-hidden": "true", text: "…" })
        : h("button", {
            type: "button",
            class: p === out.page ? "bt-pg on" : "bt-pg",
            "aria-current": p === out.page ? "page" : null,
            "aria-label": `${p}쪽`,
            "data-focus": `buys-page:${p}`,
            text: String(p),
            onclick: () => onPage(p),
          }),
    ),
  );
}

// ---------- 요약 칸 ----------

function summaryList(result, params) {
  return h(
    "dl",
    { class: "bt-sum" },
    ...buysSummary(result, params).map((cell) =>
      h(
        "div",
        { class: "bt-sum-cell" },
        h("dt", { text: cell.label }),
        h(
          "dd",
          { class: "mono", title: cell.title },
          cell.text,
          cell.sub === null ? null : [" ", h("span", { class: "bt-sub", text: cell.sub })],
          cell.title ? h("span", { class: "sr", text: ` (${cell.title})` }) : null,
        ),
      ),
    ),
  );
}

// ---------- 탭 ----------

/**
 * 매수 내역 탭 패널의 내용. slotOf(종목 코드)는 색·선 모양 자리(0~7)다. loadDaily(종목들)는 보이는 결과의
 * 조건으로 날마다 평가금을 다시 받아 { status, json }(연결 실패면 null)을 주는 함수다 (app.js).
 */
export function buysSection(data, slotOf, loadDaily) {
  const symbols = data.results.map((r) => r.symbol);
  view = {
    symbol: symbols.includes(view.symbol) ? view.symbol : symbols[0],
    year: null,
    cheap: false,
    page: 1,
  };
  const resultOf = () => data.results.find((r) => r.symbol === view.symbol);

  // 뼈대는 한 번만 만든다. 상태 글(aria-live)은 다시 만들지 않고 글만 바꿔야 읽어 준다
  const seg = h("div", { class: "bt-seg" });
  const year = h("select", { id: "buys-year", class: "field" });
  const cheap = h("input", { type: "checkbox", id: "buys-cheap" });
  const lockNote = h("span", { class: "hint", text: "(지금 평단가가 없어 고를 수 없습니다)" });
  const status = h("p", { id: "buys-status", class: "bt-status", "aria-live": "polite" });
  const top = h("div", { class: "bt-top" });
  const avgWrap = h("div", { class: "bt-avg-wrap" });
  const csv = csvPanel(data, () => view.symbol, loadDaily);
  const rests = h("p", { class: "hint bt-rest" });
  const tableWrap = h("div", { class: "scroll bt-scroll" });
  const foot = h("div", { class: "bt-foot" });
  const box = h("section", { class: "box bt-box", "aria-label": "매수 내역 표" }, tableWrap, foot);

  const renderTable = () => {
    const result = resultOf();
    const out = buysPage(result, view);
    view = { ...view, year: out.year, cheap: out.cheap, page: out.page };
    year.value = out.year ?? "all";
    cheap.checked = out.cheap;
    status.textContent = out.status;
    tableWrap.replaceChildren(buysTable(data, result, out));
    const pages = pager(out, (p) => {
      view = nextView(view, { page: p });
      keepFocus(foot, renderTable);
    });
    foot.replaceChildren(
      ...[h("p", { class: "hint", text: columnsNote(data.params, result) }), pages].filter(Boolean),
    );
  };

  const renderSymbol = () => {
    const result = resultOf();
    seg.hidden = data.results.length <= 1; // 종목이 하나면 빈 자리도 flex 틈을 만들어 숨긴다
    seg.replaceChildren(
      ...(data.results.length > 1
        ? [
            segButtons(
              symbols.map((s) => ({ key: s, label: s, slot: slotOf(s) })),
              (o) => o.key === view.symbol,
              (o) => {
                view = nextView(view, { symbol: o.key });
                keepFocus(seg, () => {
                  renderSymbol();
                  renderTable();
                });
              },
              "매수 내역 종목",
            ),
          ]
        : []),
    );
    year.replaceChildren(
      h("option", { value: "all", text: "전체" }),
      ...buyYears(result.buys).map((y) => h("option", { value: y, text: y })),
    );
    const locked = cheapLocked(result);
    cheap.disabled = locked;
    lockNote.hidden = !locked; // disabled 체크는 Tab이 가지 않아 잠근 이유를 글로 보인다
    top.replaceChildren(summaryList(result, data.params));
    // 그래프는 종목만 따른다 (연도·싸게 산 회차 거르기는 쓰지 않는다, 시안)
    avgWrap.replaceChildren(avgChartBox(result, slotOf(view.symbol)));
    csv.refresh(); // 패널이 열려 있으면 "지금 보는 종목만" 글과 파일 이름을 맞춘다
    const note = restNote(data.params, result.buys); // "쉼: … · 60회 중 15회" (#41)
    rests.textContent = note ?? "";
    rests.hidden = !note;
  };

  year.addEventListener("change", () => {
    view = nextView(view, { year: year.value === "all" ? null : year.value });
    renderTable();
  });
  cheap.addEventListener("change", () => {
    view = nextView(view, { cheap: cheap.checked });
    renderTable();
  });

  renderSymbol();
  renderTable();
  return h(
    "div",
    { class: "bt" },
    h(
      "div",
      { class: "bt-head" },
      h("div", {}, h("h3", { text: "매수 내역" }), h("p", { class: "bt-intro", text: BUYS_INTRO })),
      csv.node,
    ),
    h(
      "div",
      { class: "bt-pick" },
      seg,
      h("label", { class: "bt-year", for: "buys-year" }, "연도", year),
      h("label", { class: "bt-check", for: "buys-cheap" }, cheap, CHEAP_LABEL, lockNote),
      status,
    ),
    top,
    avgWrap,
    rests,
    box,
  );
}
