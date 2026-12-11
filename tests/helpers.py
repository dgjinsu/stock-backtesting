"""테스트 공통 도우미: 기준값, fixture 읽기, 사례 id, 가짜 Yahoo, 말로 묻기의 모델 출력과 가짜 Asker,
가짜 Claude API 응답과 가짜 전송 SDK 클라이언트, 가짜 claude 실행 파일과 남은 가짜 끄기."""

import asyncio
import contextlib
import csv
import json
import os
import signal
import subprocess
import sys
from collections.abc import Callable, Mapping
from datetime import UTC, date, datetime, timedelta
from functools import cache
from pathlib import Path
from typing import TYPE_CHECKING, Any

import httpx

from src.engine import Series

if TYPE_CHECKING:
    import anthropic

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

    부른 경로와 동시에 처리 중인 요청 수를 센다. 검색 요청은 검색어(q)도 queries에 적는다 (fail이어도).
    fail이면 500, fixture가 없거나 missing에 넣은 종목은 404, chart_override가 있으면 차트 요청에 그
    JSON을 200으로 돌려준다. extra에 넣은 종목은 fixture 대신 그 JSON으로 답한다. 검색은 검색어와
    상관없이 search_payload 하나로 답한다. 검색어별로 fail_queries에 넣으면 500, search_delays에 넣으면
    그 초만큼 늦게 답한다. 답을 돌려준(끊기지 않은) 검색어는 search_answered에 적는다.
    """

    def __init__(self) -> None:
        self.calls: list[str] = []
        self.queries: list[str] = []
        self.in_flight = 0
        self.max_in_flight = 0
        self.fail = False
        self.missing: set[str] = set()
        self.chart_override: Any = None
        self.extra: dict[str, Any] = {}
        self.search_payload: Any = {"quotes": []}
        self.search_status = 200  # Yahoo는 한글 같은 검색어에 400을 준다
        self.search_error = "Invalid Search Query"  # 200이 아닐 때 본문의 description
        self.fail_queries: set[str] = set()
        self.search_delays: dict[str, float] = {}
        self.search_answered: list[str] = []

    async def __call__(self, request: httpx.Request) -> httpx.Response:
        self.calls.append(request.url.path)
        searching = request.url.path.startswith("/v1/finance/search")
        query = request.url.params.get("q", "") if searching else ""
        if searching:
            self.queries.append(query)
        self.in_flight += 1
        self.max_in_flight = max(self.max_in_flight, self.in_flight)
        try:
            await asyncio.sleep(0.01 + self.search_delays.get(query, 0.0))
            if searching:
                self.search_answered.append(query)
            if self.fail or query in self.fail_queries:
                return httpx.Response(500, json={"error": "down"})
            if searching:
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
    """가짜 Asker (src.ask.Asker 모양): create_app(asker=...)에 넣어 SDK 없이 말로 묻기 상태와 답을 정한다.

    available을 바꾸면 다음 요청에 바로 보인다 (main은 요청마다 읽는다). ask는 받은 것을 calls에
    (질문, 지금 조건, 오늘)로 먼저 적고, error가 있으면 그것을 던지고, 아니면 result를 돌려준다 (#119).
    helpers는 수집 때 읽히므로 src.ask를 import하지 않는다: result(ask.AskResult)와 error(ask.AskError)는
    테스트가 만들어 넣는다."""

    def __init__(
        self, *, available: bool = True, result: Any = None, error: BaseException | None = None
    ) -> None:
        self.available = available
        self.result = result
        self.error = error
        self.calls: list[tuple[str, Any, date]] = []

    async def ask(self, question: str, current: Any, today: date) -> Any:
        self.calls.append((question, current, today))
        if self.error is not None:
            raise self.error
        if self.result is None:
            raise AssertionError("FakeAsker: result나 error를 정하지 않고 불렀다")
        return self.result


# ---------- 가짜 Claude API (Claude API로 묻기, 이슈 #118 설계 메모 8번) ----------
# SDK(anthropic·httpx2)는 fake_sdk_client 안에서만 늦게 불러온다. helpers는 수집 때 읽히고 다른 테스트 파일도
# import하므로, SDK를 쓰지 않는 테스트를 모을 때 SDK를 올리지 않게 한다. src.ask도 import하지 않는다


def sdk_message(content: list[dict[str, Any]], stop_reason: str = "end_turn") -> dict[str, Any]:
    """SDK가 (Beta)Message로 읽는 응답 본문. 실제 꼴의 칸(id·type·role·model·content·stop_reason·
    stop_sequence·usage)을 다 둔다."""
    return {
        "id": "msg_test",
        "type": "message",
        "role": "assistant",
        "model": "claude-opus-5-5",
        "content": content,
        "stop_reason": stop_reason,
        "stop_sequence": None,
        "usage": {"input_tokens": 1, "output_tokens": 1},
    }


def sdk_error(status: int, error_type: str, *, error_code: str | None = None) -> dict[str, Any]:
    """Claude API 오류 응답 본문 {"type": "error", "error": {"type", "message"[, "details"]}}.

    error_code가 있으면 error.details.error_code에 둔다 (사용 한도 429의 enforced_spend_limit_reached 같은 것)."""
    error: dict[str, Any] = {"type": error_type, "message": f"가짜 오류 {status}"}
    if error_code is not None:
        error["details"] = {"error_code": error_code}
    return {"type": "error", "error": error}


def fake_sdk_client(
    handler: Callable[..., Any], *, api_key: str | None = "test", max_retries: int = 0
) -> "anthropic.AsyncAnthropic":
    """가짜 전송(httpx2.MockTransport(handler))을 끼운 진짜 AsyncAnthropic. 바깥으로 나가지 않는다.

    api_key가 None이면 SDK가 스스로 자격 증명을 찾는다 (conftest가 이 PC의 것을 가려서 보통은 못 찾는다).
    max_retries는 SDK 재시도 수이고, 기본 0이라 백오프 없이 빨리 돈다."""
    import anthropic
    import httpx2

    transport = httpx2.MockTransport(handler)
    return anthropic.AsyncAnthropic(
        api_key=api_key,
        max_retries=max_retries,
        http_client=anthropic.DefaultAsyncHttpxClient(transport=transport),
    )


# ---------- 가짜 claude (Claude Code로 묻기·판정, 이슈 #124·#125) ----------

# npm 설치의 claude.cmd가 있는 폴더에서 진짜 실행 파일까지 (이슈 #124·#125 설계 메모). find_claude 사례와
# "PATH에 claude가 있어도 띄우지 않음" 사례가 이 꼴로 설치를 흉내 낸다. ask.NPM_CLAUDE_EXE와 같은지는
# test_ask.py가 본다 (helpers는 src.ask를 import하지 않는다)
NPM_CLAUDE_EXE_PARTS = ("node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe")
# `claude --version`의 표준 출력 (#125 설계 메모 "확인한 것", 2.1.333). 판정 사례의 가짜 계획에 쓴다
CLAUDE_VERSION_STDOUT = "2.1.333 (Claude Code)\n"

# 가짜 claude. fake_claude_command가 폴더에 fake_claude.py로 쓰고 (sys.executable, "-I", 스크립트, 계획 파일)로
# 부른다. 받은 것을 작업 폴더 밖(계획 파일 옆 records/<pid>.json)에 먼저 적고, 계획대로 손자를 띄우고 잔 뒤
# 표준 출력·오류를 쓰고 끝난다. 여럿이 동시에 돌 수 있어 기록 이름에 pid를 넣는다. running이 참이면 자는
# 동안 running/<pid>를 두고, 그때 돌고 있던 가짜 수를 counts/<pid>.txt에 적는다
FAKE_CLAUDE = '''\
"""가짜 claude (tests/helpers.py). 인자: 계획 파일, 그 뒤는 ask가 넘긴 옵션."""

import json
import os
import subprocess
import sys
import time
from pathlib import Path

plan_path = Path(sys.argv[1])
plan = json.loads(plan_path.read_text(encoding="utf-8"))
home = plan_path.parent
raw = sys.stdin.buffer.read()
try:
    stdin, stdin_is_utf8 = raw.decode("utf-8"), True
except UnicodeDecodeError:
    stdin, stdin_is_utf8 = raw.decode("utf-8", "backslashreplace"), False
grandchild = None
if plan["grandchild"]:
    grandchild = subprocess.Popen(
        [sys.executable, "-I", "-c", "import time; time.sleep(60)"],
        stdin=subprocess.DEVNULL,
        stdout=None if plan["grandchild_stdout"] else subprocess.DEVNULL,  # None: 표준 출력을 물려받는다
        stderr=subprocess.DEVNULL,
    ).pid
shown = set(plan["env_values"])  # 값을 적는 이름. 개발 PC의 환경 값이 임시 폴더에 남지 않게 고른다
record = {
    "argv": sys.argv[2:],
    "stdin": stdin,
    "stdin_is_utf8": stdin_is_utf8,
    "cwd": os.getcwd(),
    "env_names": sorted(os.environ),
    "env": {name: value for name, value in os.environ.items() if name.upper() in shown},
    "pid": os.getpid(),
    "grandchild": grandchild,
}
records = home / "records"
records.mkdir(exist_ok=True)
temp = records / f"{os.getpid()}.tmp"
temp.write_text(json.dumps(record), encoding="utf-8")
os.replace(temp, records / f"{os.getpid()}.json")
running = home / "running" / str(os.getpid())
if plan["running"]:
    running.parent.mkdir(exist_ok=True)
    running.touch()
    seen = len(os.listdir(running.parent))
    (home / "counts").mkdir(exist_ok=True)
    (home / "counts" / f"{os.getpid()}.txt").write_text(str(seen), encoding="utf-8")
time.sleep(plan["sleep"])
if plan["running"]:
    running.unlink()
sys.stdout.buffer.write(plan["stdout"].encode("utf-8"))
sys.stdout.buffer.flush()
sys.stderr.buffer.write(plan["stderr"].encode("utf-8"))
sys.stderr.buffer.flush()
sys.exit(plan["exit"])
'''
ZERO_ID = "00000000-0000-0000-0000-000000000000"  # 가짜 출력의 session_id·uuid
# result 한 줄의 성공 꼴 칸 (#124 설계 메모 4번)
SUCCESS_FIELDS: dict[str, Any] = {
    "subtype": "success",
    "is_error": False,
    "api_error_status": None,
    "stop_reason": "end_turn",
    "num_turns": 1,
    "result": "",
}
# 완료 기준의 구조화 출력: QQQ·QLD, 최근 2년, 나머지 null
COMPARE_OUTPUT = ask_output(
    symbols=ask_symbols("QQQ", "QLD"),
    period={"kind": "years", "years": 2, "start": None, "end": None},
)


def claude_result(**fields: Any) -> str:
    """`claude -p --output-format json`이 끝날 때 쓰는 result 한 줄 (줄바꿈으로 끝난다)."""
    line = {"type": "result", **fields, "session_id": ZERO_ID, "uuid": ZERO_ID}
    return json.dumps(line, ensure_ascii=False) + "\n"


# 계획 파일의 기본값: 바로 COMPARE_OUTPUT 성공 한 줄을 내고 종료 코드 0
FAKE_PLAN: dict[str, Any] = {
    "stdout": claude_result(**SUCCESS_FIELDS, structured_output=COMPARE_OUTPUT),
    "stderr": "",
    "exit": 0,
    "sleep": 0,
    "grandchild": False,
    "grandchild_stdout": False,  # 손자가 가짜의 표준 출력을 물려받는다
    "running": False,
    "env_values": [],  # 기록에 값을 적는 환경 이름 (대문자)
}


def fake_claude_command(folder: Path, plan: Mapping[str, Any] | None = None) -> tuple[str, ...]:
    """folder에 가짜 claude(FAKE_CLAUDE)와 계획 파일을 쓰고, 그것을 띄울 명령의 앞부분을 돌려준다.

    plan은 FAKE_PLAN을 덮어쓴다. 가짜의 기록은 folder/"records"에 쌓인다. conftest의 reap_fakes는
    tmp_path/"fake"를 보므로 테스트는 folder를 그 자리로 준다."""
    folder.mkdir(parents=True, exist_ok=True)
    script = folder / "fake_claude.py"
    script.write_text(FAKE_CLAUDE, encoding="utf-8")
    plan_path = folder / "plan.json"
    plan_text = json.dumps({**FAKE_PLAN, **(plan or {})}, ensure_ascii=False)
    plan_path.write_text(plan_text, encoding="utf-8")
    return (sys.executable, "-I", str(script), str(plan_path))


def windows_image(pid: int) -> str | None:
    """Windows tasklist에서 pid의 실행 파일 이름. 돌고 있지 않으면 None."""
    done = subprocess.run(
        ["tasklist", "/FI", f"PID eq {pid}", "/FO", "CSV", "/NH"],
        capture_output=True,
        check=False,
    )
    for row in csv.reader(done.stdout.decode("ascii", "replace").splitlines()):
        if len(row) > 1 and row[1] == str(pid):
            return row[0]
    return None


def kill_leftover(pid: int) -> None:
    """남은 가짜·손자 하나를 끈다. Windows는 pid가 다른 프로그램에 다시 쓰였을 수 있어 python만 끈다."""
    if sys.platform == "win32":
        image = windows_image(pid)
        if image is not None and image.lower().startswith("python"):
            command = ["taskkill", "/PID", str(pid), "/T", "/F"]
            subprocess.run(command, capture_output=True, check=False)
        return
    with contextlib.suppress(OSError):
        os.kill(pid, signal.SIGKILL)
