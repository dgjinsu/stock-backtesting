"""테스트 공통 도우미: 기준값, fixture 읽기, 사례 id, 가짜 Yahoo, 말로 묻기의 모델 출력과 가짜 Asker."""

import asyncio
import json
import sys
from collections.abc import Callable, Mapping
from datetime import UTC, date, datetime, timedelta
from functools import cache
from pathlib import Path
from typing import Any

import httpx

from src.engine import Series

FIXTURES = Path(__file__).resolve().parent / "fixtures"
YAHOO = FIXTURES / "yahoo"
# Claude SDK가 로그인 프로필을 찾는 자리의 바탕 환경변수: Windows는 %APPDATA%\Anthropic,
# 그 밖은 ~/.config/anthropic (이슈 #117 설계 메모 5절). conftest의 격리와 test_ask의 프로필 사례가 쓴다
PROFILE_HOME_ENV = "APPDATA" if sys.platform == "win32" else "HOME"

# expected.json 사례 이름 → 테스트 이름에 쓸 ASCII id. 사례를 더하면 여기에도 더한다
CASE_IDS = {
    "월1일_200만원_5년": "monthly1-krw2m",
    "월1일_200만원_5년_정수주": "monthly1-krw2m-whole-shares",
    "월15일_200만원_5년_수수료0.25%": "monthly15-krw2m-fee0.25",
    "매주월요일_50만원_5년": "weekly-mon-krw500k",
    "매일_10만원_5년": "daily-krw100k",
    "월1일_1500달러_5년": "monthly1-usd1500",
    "월1일_200만원_5년_삼성전자": "monthly1-krw2m-005930",
}

# 9-3 끝난 달 (결정 d24, v2 사례 QLD 매월 1일, 첫 달 2021-12): 사례 id →
# (QLD를 이 날까지 자름, None이면 그대로 / 끝날짜 / 마지막 달 / 달 수). 엔진과 참고 스크립트가 같이 쓴다
MONTH_END_CASES: dict[str, tuple[date | None, date, str, int]] = {
    "data-0929-end-0930-skips-sep": (date(2026, 9, 29), date(2026, 9, 30), "2026-08", 57),
    "data-full-end-0930-keeps-sep": (None, date(2026, 9, 30), "2026-09", 58),
    "end-0615-skips-jun": (None, date(2026, 6, 15), "2026-05", 54),
    "data-1030fri-end-1031sat-skips-oct": (date(2026, 10, 30), date(2026, 10, 31), "2026-09", 58),
}

# 결정 d56 (이슈 #63, PR #30 재현 조건): 9-8 조건에서 USDKRW=X를 이 날부터만 남기면 요청(첫 매수 2021-12-01)과
# 시작 시점 바꿔 보기는 계산되고, 매수일 바꿔 보기의 25·26일만 2021-11-26에 사서 그날 환율이 없다 (11-25는 미국
# 휴장일). 기준일은 expected.json v2.anchor_sweep 키 모양. 엔진과 API 테스트가 같이 쓴다
LATE_FX_FIRST_DAY = date(2021, 11, 29)
LATE_FX_NULL_ANCHORS = ("25", "26")


@cache
def load_expected() -> dict[str, Any]:
    """기준값 expected.json."""
    data: dict[str, Any] = json.loads((FIXTURES / "expected.json").read_text(encoding="utf-8"))
    return data


@cache
def load_series(symbol: str) -> Series:
    """저장한 Yahoo 응답을 엔진 입력으로 바꾼다. 날짜 규칙은 계산 규칙 1절.

    market.py가 생기기 전까지 엔진 테스트가 쓰는 최소 파서다 (reference_calc.load와 같은 규칙).
    """
    raw = json.loads((YAHOO / f"{symbol}.json").read_text(encoding="utf-8"))
    result = raw["chart"]["result"][0]
    offset = result["meta"].get("gmtoffset", 0)
    dates: list[date] = []
    close: list[float] = []
    for ts, price in zip(
        result["timestamp"], result["indicators"]["quote"][0]["close"], strict=True
    ):
        if price is None:
            continue
        day = (datetime.fromtimestamp(ts, UTC) + timedelta(seconds=offset + 3 * 3600)).date()
        if dates and dates[-1] == day:
            close[-1] = price
            continue
        dates.append(day)
        close.append(price)
    return Series(
        symbol=symbol,
        currency=result["meta"]["currency"],
        dates=dates,
        close=close,
        exchange_tz=str(result["meta"].get("exchangeTimezoneName") or ""),  # market.py와 같은 규칙
    )


class FakeYahoo:
    """저장한 fixture로 답하는 가짜 Yahoo (httpx.MockTransport의 handler).

    부른 경로와 동시에 처리 중인 요청 수를 센다. fail이면 500, fixture가 없거나 missing에
    넣은 종목은 404, chart_override가 있으면 차트 요청에 그 JSON을 200으로 돌려준다.
    extra에 넣은 종목은 fixture 대신 그 JSON으로 답한다.
    """

    def __init__(self) -> None:
        self.calls: list[str] = []
        self.in_flight = 0
        self.max_in_flight = 0
        self.fail = False
        self.missing: set[str] = set()
        self.chart_override: Any = None
        self.extra: dict[str, Any] = {}
        self.search_payload: Any = {"quotes": []}
        self.search_status = 200  # Yahoo는 한글 같은 검색어에 400을 준다
        self.search_error = "Invalid Search Query"  # 200이 아닐 때 본문의 description

    async def __call__(self, request: httpx.Request) -> httpx.Response:
        self.calls.append(request.url.path)
        self.in_flight += 1
        self.max_in_flight = max(self.max_in_flight, self.in_flight)
        try:
            await asyncio.sleep(0.01)
            if self.fail:
                return httpx.Response(500, json={"error": "down"})
            if request.url.path.startswith("/v1/finance/search"):
                if self.search_status != 200:
                    error = {"code": "Bad Request", "description": self.search_error}
                    body = {"finance": {"result": None, "error": error}}
                    return httpx.Response(self.search_status, json=body)
                return httpx.Response(200, json=self.search_payload)
            if self.chart_override is not None:
                return httpx.Response(200, json=self.chart_override)
            symbol = request.url.path.rsplit("/", 1)[-1]
            if symbol in self.extra:
                return httpx.Response(200, json=self.extra[symbol])
            fixture = YAHOO / f"{symbol}.json"
            if symbol in self.missing or not fixture.exists():
                return httpx.Response(
                    404, json={"chart": {"result": None, "error": {"code": "Not Found"}}}
                )
            return httpx.Response(200, content=fixture.read_bytes())
        finally:
            self.in_flight -= 1


def yahoo_payload(symbol: str) -> dict[str, Any]:
    """저장한 Yahoo 응답 JSON의 새 사본. 고쳐서 FakeYahoo.extra에 넣어도 fixture 파일은 그대로다."""
    raw: dict[str, Any] = json.loads((YAHOO / f"{symbol}.json").read_text(encoding="utf-8"))
    return raw


def _row_days(result: dict[str, Any]) -> list[date]:
    """응답 행마다 1절 날짜 규칙(gmtoffset에 3시간을 더함)으로 정한 날짜. market.py와 같은 규칙이다."""
    offset = result["meta"].get("gmtoffset", 0)
    return [
        (datetime.fromtimestamp(ts, UTC) + timedelta(seconds=offset + 3 * 3600)).date()
        for ts in result["timestamp"]
    ]


def _payload_keeping(symbol: str, keep_day: Callable[[date], bool]) -> dict[str, Any]:
    """저장한 응답에서 날짜(1절 날짜 규칙)가 keep_day를 만족하는 행만 남긴 사본."""
    raw = yahoo_payload(symbol)
    result = raw["chart"]["result"][0]
    keep = [i for i, day in enumerate(_row_days(result)) if keep_day(day)]
    result["timestamp"] = [result["timestamp"][i] for i in keep]
    for blocks in result["indicators"].values():
        for block in blocks:
            for name, values in block.items():
                block[name] = [values[i] for i in keep]
    return raw


def payload_from(symbol: str, first_day: date) -> dict[str, Any]:
    """저장한 응답에서 first_day(1절 날짜 규칙) 이전 행을 뺀 사본. 데이터가 늦게 시작하는 경우를 만든다."""
    return _payload_keeping(symbol, lambda day: day >= first_day)


def payload_until(symbol: str, last_day: date) -> dict[str, Any]:
    """저장한 응답에서 last_day(1절 날짜 규칙) 뒤 행을 뺀 사본 (payload_from의 끝 쪽 짝).

    데이터가 일찍 끝나는 경우(오래된 저장본, 기초 ETF가 종목보다 먼저 끝남)를 만든다."""
    return _payload_keeping(symbol, lambda day: day <= last_day)


def payload_with_closes(symbol: str, closes: Mapping[date, float | None]) -> dict[str, Any]:
    """저장한 응답에서 closes에 든 날짜(1절 날짜 규칙)의 종가만 바꾼 사본. 합성 점검 항목을 만들 때 쓴다.

    None이면 그날 행의 종가를 비워 market.py가 건너뛴다 (거래가 없는 날이 된다). 같은 날 행이 둘이면 둘 다
    바꾼다. 응답에 없는 날짜를 주면 KeyError."""
    raw = yahoo_payload(symbol)
    result = raw["chart"]["result"][0]
    rows: dict[date, list[int]] = {}
    for i, day in enumerate(_row_days(result)):
        rows.setdefault(day, []).append(i)
    close = result["indicators"]["quote"][0]["close"]
    for day, value in closes.items():
        for i in rows[day]:
            close[i] = value
    return raw


def inverted_fx_payload(source: str, target: str) -> dict[str, Any]:
    """저장한 환율 응답의 값을 뒤집어 반대 방향 환율 응답을 만든다 (예: USDKRW=X → KRWUSD=X)."""
    raw = yahoo_payload(source)
    result = raw["chart"]["result"][0]
    result["meta"]["currency"] = target
    for key, block in (("quote", "close"), ("adjclose", "adjclose")):
        values = result["indicators"][key][0][block]
        result["indicators"][key][0][block] = [None if v is None else 1 / v for v in values]
    return raw


def ask_output(**over: Any) -> dict[str, Any]:
    """말로 묻기(F-25)의 모델 출력 dict 하나 (상세 설계 7절 "모델 출력 모양").

    조건 칸 11개는 모두 None(질문에 없음), 표시 셋은 False이고 over로 덮어쓴다. parametrize가 수집 때
    쓰고 다른 테스트 파일도 helpers를 import하므로 src.ask를 import하지 않는다. 키가 스키마와 같은지는
    test_ask.py가 본다."""
    output: dict[str, Any] = {
        "symbols": None,
        "period": None,
        "freq": None,
        "anchor": None,
        "amount": None,
        "currency": None,
        "rule": None,
        "fractional": None,
        "fee_pct": None,
        "tax": None,
        "include_fx": None,
        "asks_advice": False,
        "off_topic": False,
        "unsupported": False,
    }
    output.update(over)
    return output


def ask_symbols(*codes: str) -> list[dict[str, str]]:
    """모델 출력의 symbols 값: 코드마다 asked가 code와 같은 항목 하나."""
    return [{"code": code, "asked": code} for code in codes]


class FakeAsker:
    """가짜 Asker (src.ask.Asker 모양): create_app(asker=...)에 넣어 SDK 없이 말로 묻기 상태를 정한다.

    available을 바꾸면 다음 요청에 바로 보인다 (main은 요청마다 읽는다). helpers는 수집 때 읽히므로
    src.ask를 import하지 않는다. #119에서 ask와 호출 기록을 더한다."""

    def __init__(self, *, available: bool = True) -> None:
        self.available = available
