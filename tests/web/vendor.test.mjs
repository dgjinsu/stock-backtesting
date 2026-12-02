// web/vendor/chart.umd.min.js (Chart.js 4.5.1을 같은 서버에서 준다, 이슈 #82)와
// web/index.html의 chartjs 스크립트 태그. node --test로 돈다.
// vendor 파일은 테스트 안에서 읽는다. 없으면 파일 전체가 아니라 그 테스트만 ENOENT로 떨어진다.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const HTML = readFileSync(new URL("../../web/index.html", import.meta.url), "utf8");
const VENDOR_URL = new URL("../../web/vendor/chart.umd.min.js", import.meta.url);

const VENDOR_SRC = "vendor/chart.umd.min.js";
const CDN_HOST = "cdnjs.cloudflare.com";
const BANNER = "Chart.js v4.5.1";

/** vendor 파일 바이트. 브라우저 SRI처럼 바이트 그대로 해시하려고 인코딩 없이 읽는다. */
function vendorBytes() {
  return readFileSync(VENDOR_URL);
}

/** 여는 태그의 속성: 이름(소문자) → 값. 이름만 있는 속성(async)은 "". */
function attributes(tag) {
  const inner = tag.replace(/^<script\b/i, "").replace(/\/?>$/, "");
  const pattern = /([^\s"'=<>/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  const found = new Map();
  for (const [, name, double, single, bare] of inner.matchAll(pattern)) {
    found.set(name.toLowerCase(), double ?? single ?? bare ?? "");
  }
  return found;
}

/**
 * index.html에서 id="chartjs"인 <script> 여는 태그의 속성. 없거나 여럿이면 실패.
 * 글꼴 <link … crossorigin />처럼 다른 태그의 속성과 섞이지 않게 이 태그 하나만 본다.
 */
function chartAttributes() {
  // 속성값 안의 >에서 끊기지 않게 따옴표 안은 통째로 넘긴다
  const tags = HTML.match(/<script\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi) ?? [];
  const found = tags.map(attributes).filter((attrs) => attrs.get("id") === "chartjs");
  assert.equal(found.length, 1, 'index.html에 id="chartjs"인 <script>는 하나여야 한다');
  return found[0];
}

// ---------- vendor 파일 ----------

test("vendor/chart.umd.min.js: SHA-512(base64)가 chartjs 스크립트의 integrity와 같다", () => {
  const digest = createHash("sha512").update(vendorBytes()).digest("base64");
  assert.equal(
    `sha512-${digest}`,
    chartAttributes().get("integrity"),
    "vendor 파일의 해시가 index.html의 integrity와 다르다 (내용이나 줄 끝이 바뀌었다)",
  );
});

test("vendor/chart.umd.min.js: 파일 머리에 Chart.js v4.5.1이 있다", () => {
  const head = vendorBytes().subarray(0, 200).toString("utf8");
  assert.ok(head.includes(BANNER), `파일 머리에 "${BANNER}"이 없다: ${JSON.stringify(head)}`);
});

// ---------- index.html의 chartjs 스크립트 태그 ----------

test("index.html: chartjs 스크립트의 src는 vendor/chart.umd.min.js다", () => {
  assert.equal(chartAttributes().get("src"), VENDOR_SRC);
});

test("index.html: 주석까지 어디에도 cdnjs.cloudflare.com이 없다", () => {
  const left = HTML.split("\n")
    .map((line, i) => `${i + 1}: ${line.trim()}`)
    .filter((line) => line.toLowerCase().includes(CDN_HOST));
  assert.deepEqual(left, [], `index.html에 ${CDN_HOST}이 남아 있다`);
});

test("index.html: chartjs 스크립트는 async·integrity·onload·onerror를 두고 CORS 속성은 뺐다", () => {
  const attrs = chartAttributes();
  for (const name of ["async", "integrity", "onload", "onerror"]) {
    assert.ok(attrs.has(name), `chartjs 스크립트에 ${name} 속성이 있어야 한다`);
  }
  // SHA-512는 64바이트라 base64로 86자 + "=="다
  assert.match(attrs.get("integrity"), /^sha512-[A-Za-z0-9+/]{86}==$/);
  // 못 불러온 것을 linechart.js가 script.dataset.failed로 알아본다
  for (const name of ["onload", "onerror"]) {
    assert.match(attrs.get(name), /dataset\.failed/, `${name}이 dataset.failed를 켜야 한다`);
  }
  // 같은 서버에서 받으므로 cdnjs 때 쓰던 두 속성은 뺀다
  const left = ["crossorigin", "referrerpolicy"].filter((name) => attrs.has(name));
  assert.deepEqual(left, [], "chartjs 스크립트에 남아 있으면 안 되는 속성");
});
