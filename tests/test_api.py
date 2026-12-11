"""HTTP 진입점(src/main.py)을 확인한다. Yahoo는 fixture를 물린 가짜로 바꿔 네트워크 없이 부른다."""

import asyncio
import dataclasses
import json
import logging
import math
import mimetypes
import os
import re
import subprocess
import sys
import time
from collections import Counter
from collections.abc import Callable, Iterator, Mapping, Sequence
from contextlib import contextmanager
from datetime import date
from pathlib import Path
from typing import Any, get_args

import httpx
import pytest
from fastapi.testclient import TestClient

from src import ask, engine, schemas
from src import main as main_module
from src.main import Settings, _to_series, app, create_app
from src.market import Market, PriceHistory
from tests.helpers import (
    CASE_IDS,
    CLAUDE_VERSION_STDOUT,
    COMPARE_OUTPUT,
    LATE_FX_FIRST_DAY,
    LATE_FX_NULL_ANCHORS,
    MONTH_END_CASES,
    NPM_CLAUDE_EXE_PARTS,
    FakeAsker,
    FakeYahoo,
    ask_output,
    ask_symbols,
    fake_claude_command,
    inverted_fx_payload,
    load_expected,
    load_series,
    payload_from,
    payload_until,
    payload_with_closes,
    sdk_message,
    yahoo_payload,
)

ROOT = Path(__file__).resolve().parents[1]
TODAY = date(2026, 11, 24)
EXAMPLE: dict[str, Any] = {
    "symbols": ["QQQ", "QLD"],
    "start": "2021-11-24",
    "end": "2026-11-24",
    "freq": "monthly",
    "anchor": 1,
    "amount": 2_000_000,
    "currency": "KRW",
    "fractional": True,
    "fee_pct": 0,
}


class Clock:
    def __init__(self) -> None:
        self.now = 1_795_500_000.0

    def __call__(self) -> float:
        return self.now


class Api:
    """테스트용 서버 하나: TestClient, 가짜 Yahoo, 시계, 가짜 Asker."""

    def __init__(
        self, client: TestClient, yahoo: FakeYahoo, clock: Clock, asker: FakeAsker
    ) -> None:
        self.client, self.yahoo, self.clock, self.asker = client, yahoo, clock, asker


@contextmanager
def _fake_market(data_dir: Path) -> Iterator[tuple[Market, FakeYahoo, Clock]]:
    """가짜 Yahoo를 물린 Market: 캐시는 data_dir, 시계는 고정. 나갈 때 httpx 클라이언트를 닫는다."""
    yahoo, clock = FakeYahoo(), Clock()
    client = httpx.AsyncClient(transport=httpx.MockTransport(yahoo))
    try:
        yield Market(data_dir, client, clock=clock), yahoo, clock
    finally:
        asyncio.run(client.aclose())


@contextmanager
def _serve(data_dir: Path, asker: FakeAsker | None = None) -> Iterator[Api]:
    """서버 하나를 띄운다: 캐시는 data_dir, Yahoo는 가짜, 시계는 고정, 오늘은 TODAY, 말로 묻기는 가짜.

    asker를 주지 않으면 FakeAsker()를 넣어 Claude SDK에 닿지 않는다 (이슈 #117 설계 메모 5절).
    api(테스트마다)와 9-8 응답 fixture(모듈에 하나)가 같이 쓴다. 모듈 범위 fixture에는 conftest의
    자격 증명 격리가 아직 걸려 있지 않아서 asker를 꼭 주입해야 한다."""
    fake = asker if asker is not None else FakeAsker()
    with _fake_market(data_dir) as (market, yahoo, clock):
        server = create_app(
            Settings(data_dir=data_dir), market=market, today=lambda: TODAY, asker=fake
        )
        with TestClient(server) as test_client:
            yield Api(test_client, yahoo, clock, fake)


@pytest.fixture
def api(tmp_path: Path) -> Iterator[Api]:
    """테스트마다 새 서버. 서버 상태(Yahoo 호출 수, 캐시, 시계)를 보거나 9-8 응답만으로는 안 되는 테스트가 쓴다."""
    with _serve(tmp_path) as server:
        yield server


def _post(client: TestClient, **changes: Any) -> httpx.Response:
    return client.post("/api/backtest", json={**EXAMPLE, **changes})


def _result(body: dict[str, Any], symbol: str) -> dict[str, Any]:
    return next(r for r in body["results"] if r["symbol"] == symbol)


# ---------- 정적 파일, 상태 ----------


def test_healthz_returns_ok() -> None:
    with TestClient(app) as client:
        response = client.get("/healthz")
    assert response.status_code == 200
    assert response.json() == {"status": "ok"}


def test_root_serves_web_index_html() -> None:
    with TestClient(app) as client:
        response = client.get("/")
    assert response.status_code == 200
    assert response.headers["content-type"].startswith("text/html")
    assert "적립식 백테스트" in response.text


def test_vendor_chartjs_serves_javascript_v4_5_1() -> None:
    with TestClient(app) as client:
        response = client.get("/vendor/chart.umd.min.js")
    assert response.status_code == 200
    # Windows는 레지스트리에 따라 application/javascript, Linux는 text/javascript다
    assert "javascript" in response.headers["content-type"]
    assert b"Chart.js v4.5.1" in response.content[:200]


@pytest.fixture
def js_registered_as_text_plain() -> Iterator[None]:
    """Windows 레지스트리가 .js를 text/plain으로 잡은 PC를 흉내 낸다 (#83 첫 댓글).

    mimetypes는 프로세스에 하나라 끝나면 파이썬 기본값으로 되돌려 다른 테스트에 새지 않게 한다."""
    mimetypes.add_type("text/plain", ".js")
    yield
    mimetypes.add_type("text/javascript", ".js")


@pytest.mark.usefixtures("js_registered_as_text_plain")
@pytest.mark.parametrize(
    "path", ["/app.js", "/vendor/chart.umd.min.js"], ids=["app-js", "vendor-chartjs"]
)
def test_static_js_with_text_plain_registry_serves_javascript(tmp_path: Path, path: str) -> None:
    """레지스트리를 흉내 낸 뒤 앱을 만든다. 앱을 만들 때 .js를 자바스크립트로 고정해야 한다."""
    with _serve(tmp_path) as server:
        response = server.client.get(path)
    assert response.status_code == 200
    assert "javascript" in response.headers["content-type"]


def test_unknown_api_path_returns_404() -> None:
    with TestClient(app) as client:
        assert client.get("/api/does-not-exist").status_code == 404


def test_openapi_docs_page_is_served() -> None:
    with TestClient(app) as client:
        assert client.get("/docs").status_code == 200


# ---------- GET /api/ask: 말로 묻기를 쓸 수 있나 (F-25, 이슈 #117·#125) ----------


@contextmanager
def _serve_finding_credentials(data_dir: Path) -> Iterator[TestClient]:
    """API 방법(ASK_BACKEND=api)이고 asker를 주지 않은 서버: 켤 때 앱이 환경에서 Claude API 자격 증명을 찾는다.

    이 PC의 자격 증명은 conftest가 가린다. Yahoo는 가짜라 Claude 쪽만 진짜 길을 탄다."""
    with _fake_market(data_dir) as (market, _, _):
        settings = Settings(data_dir=data_dir, ask_backend="api")
        server = create_app(settings, market=market, today=lambda: TODAY)
        with TestClient(server) as client:
            yield client


def test_ask_status_without_credentials_is_unavailable_and_other_routes_work(
    tmp_path: Path, outbound: list[str]
) -> None:
    """완료 기준(#117): 자격 증명이 없어도 서버가 켜지고 말로 묻기만 꺼진다."""
    with _serve_finding_credentials(tmp_path) as client:
        status = client.get("/api/ask")
        health = client.get("/healthz")
        invalid = client.post("/api/backtest", json={})
    assert status.status_code == 200
    assert status.json() == {"available": False, "max_chars": 300, "backend": "api"}
    assert health.status_code == 200
    assert health.json() == {"status": "ok"}
    assert invalid.status_code == 422
    assert outbound == []


def test_ask_status_with_bad_base_url_is_unavailable_and_other_routes_work(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, outbound: list[str]
) -> None:
    """F-25: 잘못된 ANTHROPIC_BASE_URL(SDK 생성자가 httpx2.InvalidURL)이어도 서버는 켜지고 말로 묻기만 꺼진다."""
    monkeypatch.setenv("ANTHROPIC_API_KEY", "test")
    monkeypatch.setenv("ANTHROPIC_BASE_URL", "http://[::1")
    with _serve_finding_credentials(tmp_path) as client:
        status = client.get("/api/ask")
        health = client.get("/healthz")
        invalid = client.post("/api/backtest", json={})
    assert status.status_code == 200
    assert status.json() == {"available": False, "max_chars": 300, "backend": "api"}
    assert health.status_code == 200
    assert invalid.status_code == 422
    assert outbound == []


def test_ask_status_with_only_fake_api_key_is_available_without_outbound_request(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, outbound: list[str]
) -> None:
    """완료 기준(#117): 가짜 키 하나만 있어도 "찾았다"이고, 맞는 키인지 묻는 요청은 보내지 않는다."""
    monkeypatch.setenv("ANTHROPIC_API_KEY", "test")
    with _serve_finding_credentials(tmp_path) as client:
        status = client.get("/api/ask")
    assert status.status_code == 200
    assert status.json() == {"available": True, "max_chars": 300, "backend": "api"}
    assert outbound == []


@pytest.mark.parametrize("available", [True, False], ids=["available", "unavailable"])
def test_ask_status_with_fake_asker_returns_its_availability(
    tmp_path: Path, available: bool
) -> None:
    with _serve(tmp_path, asker=FakeAsker(available=available)) as server:
        status = server.client.get("/api/ask")
    assert status.status_code == 200
    assert status.json() == {"available": available, "max_chars": 300, "backend": "claude-code"}


def test_ask_status_reads_fake_asker_on_every_request(api: Api) -> None:
    """main은 켤 때 값을 붙잡지 않고 요청마다 asker.available을 읽는다."""
    seen: list[bool] = []
    for available in (True, False, True):
        api.asker.available = available
        seen.append(api.client.get("/api/ask").json()["available"])
    assert seen == [True, False, True]


def test_ask_status_response_has_available_max_chars_and_backend_from_schemas(api: Api) -> None:
    body = api.client.get("/api/ask").json()
    assert sorted(body) == ["available", "backend", "max_chars"]
    assert body["max_chars"] == schemas.MAX_QUESTION_CHARS == 300
    assert api.yahoo.calls == []


def test_openapi_ask_status_returns_ask_status_response_model(api: Api) -> None:
    openapi = api.client.get("/openapi.json").json()
    response = openapi["paths"]["/api/ask"]["get"]["responses"]["200"]
    schema = response["content"]["application/json"]["schema"]
    assert schema == {"$ref": "#/components/schemas/AskStatusResponse"}
    fields = openapi["components"]["schemas"]["AskStatusResponse"]["properties"]
    assert sorted(fields) == ["available", "backend", "max_chars"]
    assert fields["available"]["type"] == "boolean"
    assert fields["max_chars"]["type"] == "integer"
    backend = fields["backend"]
    assert {"type": backend.get("type"), "enum": backend.get("enum")} == {
        "type": "string",
        "enum": ["claude-code", "api"],
    }


# ---------- GET /api/ask: Claude Code 방법의 찾기와 판정 (이슈 #125 설계 메모 "테스트를 둘 곳") ----------

# 판정 실패 (설계 메모 test_api 3): id → 가짜 계획. missing-exe는 없는 실행 파일을 넘긴다
PROBE_FAILURE_PLANS: dict[str, dict[str, Any]] = {
    "exit-1": {"stdout": CLAUDE_VERSION_STDOUT, "exit": 1},
    "missing-exe": {},
    "timeout": {"stdout": CLAUDE_VERSION_STDOUT, "sleep": 10},
}


@contextmanager
def _serve_with_claude(
    data_dir: Path, claude_command: Callable[[], Sequence[str] | None]
) -> Iterator[TestClient]:
    """기본 방법(Claude Code)이고 asker를 주지 않은 서버. 찾기만 claude_command로 바꾸고 판정은 진짜 길을 탄다.

    Yahoo는 가짜다. 켤 때 main이 작업 폴더를 만들고 connect_claude_code로 판정한다."""
    with _fake_market(data_dir) as (market, _, _):
        server = create_app(
            Settings(data_dir=data_dir),
            market=market,
            today=lambda: TODAY,
            claude_command=claude_command,
        )
        with TestClient(server) as client:
            yield client


def _fake_claude(tmp_path: Path, plan: Mapping[str, Any] | None = None) -> tuple[str, ...]:
    """tmp_path/fake에 판 번호를 내는 가짜 claude를 쓰고 그 명령을 돌려준다. plan은 계획을 덮어쓴다."""
    return fake_claude_command(tmp_path / "fake", {"stdout": CLAUDE_VERSION_STDOUT, **(plan or {})})


def _fake_records(tmp_path: Path) -> list[dict[str, Any]]:
    """가짜 claude가 남긴 기록 (띄운 차례와 상관없이 파일 이름 순)."""
    return [
        json.loads(path.read_text(encoding="utf-8"))
        for path in sorted((tmp_path / "fake" / "records").glob("*.json"))
    ]


def test_ask_status_claude_code_not_found_is_unavailable_and_other_routes_work(
    tmp_path: Path, claude_runs: list[str]
) -> None:
    """완료 기준: Claude Code 방법에서 찾지 못하면 말로 묻기만 꺼지고, 같은 앱의 다른 주소는 그대로다."""
    with _serve_with_claude(tmp_path, lambda: None) as client:
        status = client.get("/api/ask")
        health = client.get("/healthz")
        invalid = client.post("/api/backtest", json={})
    assert status.status_code == 200
    assert status.json() == {"available": False, "max_chars": 300, "backend": "claude-code"}
    assert health.status_code == 200
    assert health.json() == {"status": "ok"}
    assert invalid.status_code == 422
    assert claude_runs == []


def test_ask_status_claude_code_found_and_version_ok_is_available(tmp_path: Path) -> None:
    """완료 기준: 찾았고 `claude --version`이 0으로 끝나 판 번호를 내면 true다 (로그인은 보지 않는다, d108)."""
    command = _fake_claude(tmp_path)
    with _serve_with_claude(tmp_path, lambda: command) as client:
        status = client.get("/api/ask")
    assert status.status_code == 200
    assert status.json() == {"available": True, "max_chars": 300, "backend": "claude-code"}
    assert [record["argv"] for record in _fake_records(tmp_path)] == [["--version"]]


@pytest.mark.usefixtures("reap_fakes")
@pytest.mark.parametrize("case", list(PROBE_FAILURE_PLANS), ids=list(PROBE_FAILURE_PLANS))
def test_ask_status_claude_code_probe_failure_is_unavailable_and_server_runs(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, case: str
) -> None:
    """완료 기준: 판정이 실패하거나 시간 한도를 넘기면 false이고 서버는 켜져 있다.

    timeout은 시간 한도를 0.5초로 줄이고(main은 켤 때 ask.PROBE_TIMEOUT_S를 읽는다) 가짜가 10초 잔다."""
    if case == "timeout":
        monkeypatch.setattr(ask, "PROBE_TIMEOUT_S", 0.5)
    command = _fake_claude(tmp_path, PROBE_FAILURE_PLANS[case])
    if case == "missing-exe":
        command = (str(tmp_path / "nope.exe"),)
    started = time.monotonic()
    with _serve_with_claude(tmp_path, lambda: command) as client:
        status = client.get("/api/ask")
        health = client.get("/healthz")
    assert time.monotonic() - started < 5.0
    assert status.json() == {"available": False, "max_chars": 300, "backend": "claude-code"}
    assert health.status_code == 200


def test_claude_code_backend_workdir_exists_while_running_and_is_removed_on_stop(
    tmp_path: Path,
) -> None:
    """lifespan이 빈 작업 폴더를 만들어 판정을 그 안에서 하고, 서버를 끌 때 지운다 (설계 메모 데이터 흐름 4·11)."""
    command = _fake_claude(tmp_path)
    with _serve_with_claude(tmp_path, lambda: command) as client:
        assert client.get("/api/ask").json()["available"] is True
        records = _fake_records(tmp_path)
        assert len(records) == 1
        workdir = Path(records[0]["cwd"])
        assert workdir.is_dir()
        assert list(workdir.iterdir()) == []
        assert tmp_path not in workdir.parents  # 앱이 만든 임시 폴더다 (테스트 폴더가 아니다)
    assert not workdir.exists()


# ---------- 창 X로 닫을 때 작업 폴더 지우기 (#125 손 확인에서 찾음) ----------
# exe는 창을 X로 닫아 끈다. 그때 Windows는 CTRL_CLOSE_EVENT를 주고 몇 초 뒤 프로세스를 끝내서 lifespan
# 끄기가 돌지 않는다. 그래서 lifespan이 걸어 둔 콘솔 처리기가 빈 작업 폴더를 그 자리에서 지운다.

windows_only = pytest.mark.skipif(sys.platform != "win32", reason="Windows 콘솔 처리기다")


def test_console_close_event_removes_empty_workdir_and_passes_on(tmp_path: Path) -> None:
    """창 닫기 이벤트면 빈 폴더를 지우고, 다음 처리기로 넘긴다(False). 원래 끄는 동작은 그대로다."""
    folder = tmp_path / "work"
    folder.mkdir()
    assert main_module._on_console_event(folder, main_module.CTRL_CLOSE_EVENT) is False
    assert not folder.exists()


@pytest.mark.parametrize("event", [0, 1, 5, 6], ids=["ctrl-c", "ctrl-break", "logoff", "shutdown"])
def test_console_other_events_keep_workdir(tmp_path: Path, event: int) -> None:
    """Ctrl+C·Ctrl+Break는 lifespan 끄기가 돌아 거기서 지운다. 로그오프·시스템 종료 이벤트는 건드리지 않는다."""
    folder = tmp_path / "work"
    folder.mkdir()
    assert main_module._on_console_event(folder, event) is False
    assert folder.is_dir()


def test_console_close_keeps_non_empty_folder_and_ignores_missing_one(tmp_path: Path) -> None:
    """비어 있지 않은 폴더는 지우지 않고(rmdir만), 없는 폴더도 예외 없이 넘어간다 (처리기에서 예외를 내지 않는다)."""
    folder = tmp_path / "work"
    folder.mkdir()
    (folder / "keep.txt").write_text("x", encoding="utf-8")
    assert main_module._on_console_event(folder, main_module.CTRL_CLOSE_EVENT) is False
    assert (folder / "keep.txt").is_file()
    assert (
        main_module._on_console_event(tmp_path / "missing", main_module.CTRL_CLOSE_EVENT) is False
    )


class _FakeKernel32:
    """SetConsoleCtrlHandler 호출을 적는 가짜. result는 돌려줄 값이다."""

    def __init__(self, result: int = 1) -> None:
        self.calls: list[tuple[Any, bool]] = []
        self.result = result

    def SetConsoleCtrlHandler(self, handler: Any, add: bool) -> int:  # noqa: N802 (Windows API 이름)
        self.calls.append((handler, add))
        return self.result


@windows_only
def test_remove_on_console_close_registers_then_unregisters_same_handler(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """들어갈 때 처리기를 걸고 나올 때 같은 처리기를 뗀다. 건 처리기를 창 닫기로 부르면 폴더가 지워진다."""
    fake = _FakeKernel32()
    monkeypatch.setattr(main_module, "_kernel32", lambda: fake)
    folder = tmp_path / "work"
    folder.mkdir()
    with main_module._remove_on_console_close(folder):
        assert [add for _, add in fake.calls] == [True]
        handler = fake.calls[0][0]
        assert not handler(0)  # Ctrl+C는 넘긴다
        assert folder.is_dir()
    assert [add for _, add in fake.calls] == [True, False]
    assert fake.calls[1][0] is handler
    assert not handler(main_module.CTRL_CLOSE_EVENT)
    assert not folder.exists()


@windows_only
def test_remove_on_console_close_without_console_does_nothing(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """처리기를 걸지 못하면(콘솔 없음 등) 그대로 지나가고 떼지도 않는다."""
    fake = _FakeKernel32(result=0)
    monkeypatch.setattr(main_module, "_kernel32", lambda: fake)
    with main_module._remove_on_console_close(tmp_path):
        pass
    assert [add for _, add in fake.calls] == [True]


def test_claude_code_backend_watches_console_close_for_its_workdir_only(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Claude Code 방법은 켜 있는 동안 작업 폴더를 창 닫기 처리기에 맡긴다. API 방법은 맡기지 않는다."""
    watched: list[tuple[str, Path]] = []

    @contextmanager
    def record(folder: Path) -> Iterator[None]:
        watched.append(("enter", folder))
        yield
        watched.append(("exit", folder))

    monkeypatch.setattr(main_module, "_remove_on_console_close", record)
    command = _fake_claude(tmp_path)
    with _serve_with_claude(tmp_path, lambda: command):
        workdir = Path(_fake_records(tmp_path)[0]["cwd"])
        assert watched == [("enter", workdir)]
    assert watched == [("enter", workdir), ("exit", workdir)]

    watched.clear()
    with _fake_market(tmp_path / "api") as (market, _, _):
        server = create_app(
            Settings(data_dir=tmp_path / "api", ask_backend="api"),
            market=market,
            today=lambda: TODAY,
        )
        with TestClient(server):
            pass
    assert watched == []


def test_ask_status_api_backend_with_fake_key_is_available_without_outbound(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, outbound: list[str], claude_runs: list[str]
) -> None:
    """완료 기준: ASK_BACKEND=api, ANTHROPIC_API_KEY=test면 켜지고 바깥 요청이 없다. claude는 찾지도 띄우지도 않는다."""
    monkeypatch.setenv("ANTHROPIC_API_KEY", "test")
    looked: list[str] = []

    def find() -> None:
        looked.append("find")

    with _fake_market(tmp_path) as (market, _, _):
        server = create_app(
            Settings(data_dir=tmp_path, ask_backend="api"),
            market=market,
            today=lambda: TODAY,
            claude_command=find,
        )
        with TestClient(server) as client:
            status = client.get("/api/ask")
    assert status.status_code == 200
    assert status.json() == {"available": True, "max_chars": 300, "backend": "api"}
    assert outbound == []
    assert looked == []
    assert claude_runs == []


def test_claude_code_backend_app_in_new_process_does_not_load_sdk(tmp_path: Path) -> None:
    """완료 기준: Claude Code 방법으로 켠 앱(새 프로세스)의 sys.modules에 anthropic이 없다.

    다른 테스트가 이미 SDK를 올렸을 수 있어 새 프로세스에서 본다. httpx2는 TestClient가 올려서 보지 않는다. 새 프로세스에는 conftest의 가드가 없어서
    claude_command로 찾기를 꼭 바꾼다 (진짜 claude를 띄우지 않게)."""
    code = (
        "import json, sys\n"
        "from pathlib import Path\n"
        "from fastapi.testclient import TestClient\n"
        "from src.main import Settings, create_app\n"
        "app = create_app(Settings(data_dir=Path(sys.argv[1])), claude_command=lambda: None)\n"
        "with TestClient(app) as client:\n"
        "    body = client.get('/api/ask').json()\n"
        "loaded = [m for m in ('anthropic',) if m in sys.modules]\n"
        "print(json.dumps({'body': body, 'loaded': loaded}))\n"
    )
    env = {name: value for name, value in os.environ.items() if name.upper() != "ASK_BACKEND"}
    done = subprocess.run(
        [sys.executable, "-c", code, str(tmp_path / "cache")],
        cwd=ROOT,
        env=env,
        capture_output=True,
        text=True,
        encoding="utf-8",
        check=False,
    )
    assert done.returncode == 0, done.stderr
    result = json.loads(done.stdout.strip().splitlines()[-1])
    assert result == {
        "body": {"available": False, "max_chars": 300, "backend": "claude-code"},
        "loaded": [],
    }


def _install_claude_on_path(folder: Path) -> tuple[Path, Path]:
    """folder에 이 OS의 claude 설치 꼴을 만든다. (찾기가 고를 실행 파일, 실행되면 생기는 표식 파일).

    Windows는 npm 꼴(claude.cmd와 그 옆 node_modules/…/bin/claude.exe 빈 파일)이고, POSIX는 실행되면
    표식 파일을 쓰는 실행 권한 있는 claude 스크립트다."""
    folder.mkdir()
    marker = folder / "ran.txt"
    if sys.platform == "win32":
        (folder / "claude.cmd").write_text(f'@echo off\necho ran> "{marker}"\n', encoding="utf-8")
        exe = folder.joinpath(*NPM_CLAUDE_EXE_PARTS)
        exe.parent.mkdir(parents=True)
        exe.write_bytes(b"")
        return exe, marker
    script = folder / "claude"
    script.write_text(f"#!/bin/sh\necho ran > '{marker}'\n", encoding="utf-8")
    script.chmod(0o755)
    return script, marker


def test_default_app_with_claude_on_path_never_runs_it(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    claude_runs: list[str],
    caplog: pytest.LogCaptureFixture,
) -> None:
    """양성 대조(완료 기준): 찾기를 바꾸지 않은 앱은 PATH에서 claude를 찾아 띄우려 하고, 가드가 그것을 막는다.

    진짜 claude가 PATH에 있는 PC에서도 테스트는 그것을 띄우지 않는다. 막힌 판정은 WARNING(PermissionError)이고
    말로 묻기만 꺼진다."""
    exe, marker = _install_claude_on_path(tmp_path / "bin")
    monkeypatch.setenv("PATH", str(tmp_path / "bin"))
    caplog.set_level(logging.INFO)
    with _fake_market(tmp_path) as (market, _, _):
        server = create_app(Settings(data_dir=tmp_path), market=market, today=lambda: TODAY)
        with TestClient(server) as client:
            status = client.get("/api/ask")
    assert claude_runs == [f"{exe} --version"]
    assert status.json() == {"available": False, "max_chars": 300, "backend": "claude-code"}
    warnings = [
        r.getMessage()
        for r in caplog.records
        if r.name == "src.ask" and r.levelno == logging.WARNING
    ]
    assert len(warnings) == 1
    assert "PermissionError" in warnings[0]
    assert not marker.exists()


@pytest.mark.parametrize("backend", ["claude-code", "api"], ids=["claude-code", "api"])
def test_ask_status_backend_follows_settings(tmp_path: Path, backend: str) -> None:
    """backend는 Settings.ask_backend 그대로다. asker를 넣어도 설정 값을 싣는다."""
    with _fake_market(tmp_path) as (market, _, _):
        server = create_app(
            Settings(data_dir=tmp_path, ask_backend=backend),
            market=market,
            today=lambda: TODAY,
            asker=FakeAsker(available=True),
        )
        with TestClient(server) as client:
            status = client.get("/api/ask")
    assert status.json() == {"available": True, "max_chars": 300, "backend": backend}


# ---------- POST /api/backtest ----------


def test_backtest_example_matches_expected_values(api: Api) -> None:
    client = api.client
    response = _post(client)
    assert response.status_code == 200
    body = response.json()
    assert body["errors"] == []
    assert [r["symbol"] for r in body["results"]] == ["QQQ", "QLD"]
    qld = _result(body, "QLD")
    summary = qld["summary"]
    assert qld["name"] == "ProShares Ultra QQQ"
    assert qld["currency"] == "USD"
    assert qld["data_through"] == "2026-11-23"
    assert qld["stale"] is False
    assert summary["buys"] == 60
    assert summary["first_buy"] == "2021-12-01"
    assert summary["avg_cost_asset"] == pytest.approx(37.97, abs=0.01)
    assert summary["avg_cost_invest"] == pytest.approx(51363, abs=1)
    assert summary["value"] == pytest.approx(225_824_590, abs=1)
    assert summary["profit"] == pytest.approx(105_824_590, abs=1)
    assert summary["return_pct"] == 88.19
    assert summary["xirr_pct"] == 25.75
    assert summary["eval_fx"] == 1344.16
    assert summary["best"] == {"date": "2026-06-02", "return_pct": pytest.approx(211.6, abs=0.05)}
    assert summary["from_peak_pct"] == pytest.approx(-34.1, abs=0.05)
    assert "2025-11-20 2:1 분할 반영" in qld["notes"]
    assert len(qld["buys"]) == 60
    assert qld["buys"][0]["date"] == "2021-12-01"


def test_backtest_chart_shares_one_date_axis(api: Api) -> None:
    client = api.client
    chart = _post(client, freq="daily", anchor=None, amount=100_000).json()["chart"]
    assert 0 < len(chart["dates"]) <= 1000
    assert chart["total_days"] > len(chart["dates"])  # 5년 매일(약 1,250일)은 줄여서 보낸다
    for symbol in ("QQQ", "QLD"):
        series = chart["series"][symbol]
        assert len(series["value"]) == len(chart["dates"])
        assert len(series["return_pct"]) == len(chart["dates"])


def test_backtest_usd_investment_needs_no_fx(api: Api) -> None:
    client, yahoo = api.client, api.yahoo
    body = _post(client, symbols=["QQQ"], amount=1500, currency="USD").json()
    summary = _result(body, "QQQ")["summary"]
    assert summary["value"] == pytest.approx(138_171, abs=1)
    assert summary["eval_fx"] == 1
    assert not any("USDKRW" in path for path in yahoo.calls)


def test_backtest_unknown_symbol_fails_alone(api: Api) -> None:
    client = api.client
    body = _post(client, symbols=["QLD", "XXXX"]).json()
    assert [r["symbol"] for r in body["results"]] == ["QLD"]
    assert body["errors"] == [{"symbol": "XXXX", "message": "'XXXX' 종목을 찾을 수 없습니다."}]
    assert list(body["chart"]["series"]) == ["QLD"]


def test_backtest_all_symbols_failing_returns_only_errors(
    api: Api,
) -> None:
    client = api.client
    response = _post(client, symbols=["XXXX"])
    assert response.status_code == 200
    body = response.json()
    assert body["results"] == []
    assert body["chart"]["dates"] == []
    assert body["chart"]["total_days"] == 0
    assert len(body["errors"]) == 1


@pytest.mark.parametrize(
    ("changes", "field", "words"),
    [
        ({"amount": 0}, "amount", "금액"),
        ({"symbols": [f"S{i}" for i in range(9)]}, "symbols", "1~8"),
        ({"symbols": []}, "symbols", "1~8"),
        ({"symbols": ["QQ Q"]}, "symbols", "종목 코드"),
        ({"symbols": ["QLD", "qld"]}, "symbols", "두 번"),
        ({"start": "2026-11-24"}, "start", "시작일"),
        ({"end": "2099-01-01"}, "end", "오늘"),
        ({"start": "2021/11/24"}, "start", "날짜"),
        ({"freq": "weekly", "anchor": 6}, "anchor", "요일"),
        ({"anchor": 0}, "anchor", "날짜"),
        ({"currency": "JPY"}, "currency", "통화"),
        ({"fee_pct": 11}, "fee_pct", "수수료"),
        # 이슈 #36: 매수 규칙 (F-17). 일시금은 전략 비교 전용이라 받지 않는다
        ({"rule": "lump_sum"}, "rule", "매수 규칙"),
        ({"rule": "abc"}, "rule", "매수 규칙"),
        ({"ma_days": 50}, "ma_days", "이평선"),
        ({"switch_ref": "QQ Q"}, "switch_ref", "종목 코드"),
        ({"switch_ref": 1}, "switch_ref", "문자열"),
    ],
    ids=[
        "amount-zero",
        "nine-symbols",
        "no-symbols",
        "bad-symbol",
        "duplicate-symbol",
        "start-not-before-end",
        "end-after-today",
        "bad-date",
        "weekly-anchor",
        "monthly-anchor",
        "currency",
        "fee",
        "rule-lump-sum",
        "rule-unknown",
        "ma-days-50",
        "switch-ref-format",
        "switch-ref-not-text",
    ],
)
def test_backtest_bad_input_returns_422_with_korean_message(
    api: Api, changes: dict[str, Any], field: str, words: str
) -> None:
    client, yahoo = api.client, api.yahoo
    response = _post(client, **changes)
    assert response.status_code == 422
    details = response.json()["detail"]
    assert any(d["field"] == field and words in d["message"] for d in details), details
    assert yahoo.calls == []


def test_backtest_weekly_without_anchor_defaults_to_monday(
    api: Api,
) -> None:
    client = api.client
    body = _post(client, symbols=["QLD"], freq="weekly", anchor=None, amount=500_000).json()
    assert _result(body, "QLD")["summary"]["first_buy"] == "2021-11-29"


# ---------- GET /api/search ----------


def test_search_returns_hits(api: Api) -> None:
    client, yahoo = api.client, api.yahoo
    yahoo.search_payload = {
        "quotes": [
            {
                "symbol": "QLD",
                "shortname": "ProShares Ultra QQQ",
                "exchDisp": "NYSEArca",
                "quoteType": "ETF",
            }
        ]
    }
    response = client.get("/api/search", params={"q": "qld"})
    assert response.status_code == 200
    assert response.json() == [
        {"symbol": "QLD", "name": "ProShares Ultra QQQ", "exchange": "NYSEArca", "type": "ETF"}
    ]


def test_search_korean_name_returns_empty_list(api: Api) -> None:
    """F-01: 한글 이름은 결과 없음 (화면이 "코드나 영문 이름으로 찾아 주세요"라고 안내한다)."""
    api.yahoo.search_status = 400
    response = api.client.get("/api/search", params={"q": "삼성전자"})
    assert response.status_code == 200
    assert response.json() == []


def test_search_failure_returns_503_with_message(api: Api) -> None:
    client, yahoo = api.client, api.yahoo
    yahoo.fail = True
    response = client.get("/api/search", params={"q": "qld"})
    assert response.status_code == 503
    assert "검색" in response.json()["detail"]


# ---------- 실패 경로와 경계 (리뷰 반영) ----------


def test_backtest_krw_stock_bought_in_usd_keeps_small_fx(api: Api) -> None:
    api.yahoo.extra["KRWUSD=X"] = inverted_fx_payload("USDKRW=X", "USD")
    body = _post(api.client, symbols=["005930.KS"], amount=1500, currency="USD").json()
    assert body["errors"] == []
    result = _result(body, "005930.KS")
    assert result["summary"]["eval_fx"] == pytest.approx(1 / 1344.16, rel=1e-5)
    assert all(row["fx"] > 0 for row in result["buys"])


def test_backtest_with_stale_cache_marks_result(api: Api) -> None:
    """Yahoo가 모두 실패하면 저장본으로 계산한다. stale_sources는 종목 주가(price)와 매수·평가 환율(fx) 두 줄이다
    (F-10, 이슈 #59). 기준일은 계산 규칙 7절: 평가 가격 2026-11-23 종가, 평가 환율 11-24 값.

    같은 USDKRW=X를 쓰는 QQQ에도 자기 줄이 있다 (하나로 합치는 일은 화면이 한다). price 줄의 기준일은 결과의
    data_through와 같다 (엔진의 기준일과 main의 기준일이 어긋나지 않는지)."""
    assert _post(api.client).status_code == 200
    api.clock.now += 7 * 3600
    api.yahoo.fail = True
    body = _post(api.client).json()
    qld = _result(body, "QLD")
    assert qld["stale"] is True
    assert qld["data_through"] == "2026-11-23"
    assert qld["stale_sources"] == [
        {"symbol": "QLD", "kind": "price", "data_through": "2026-11-23"},
        {"symbol": "USDKRW=X", "kind": "fx", "data_through": "2026-11-24"},
    ]
    qqq = _result(body, "QQQ")
    assert qqq["stale_sources"] == [
        {"symbol": "QQQ", "kind": "price", "data_through": "2026-11-23"},
        {"symbol": "USDKRW=X", "kind": "fx", "data_through": "2026-11-24"},
    ]
    for result in body["results"]:
        price = result["stale_sources"][0]
        assert price["data_through"] == result["data_through"], result["symbol"]


def test_backtest_stale_sources_sunday_end_date_back_to_friday(api: Api) -> None:
    """data_through는 그 코드의 끝날짜 당일 또는 그 이전 마지막 거래일이다 (계산 규칙 3절 평가 환율과 같은
    규칙). 끝날짜가 2026-11-22(일)이면 종목 주가와 USDKRW=X 모두 그 전 금요일 11-20이다. 저장본의 마지막 날
    (11-23, 11-24)을 그대로 적으면 이 테스트가 깨진다."""
    assert _post(api.client, symbols=["QLD"]).status_code == 200
    api.clock.now += 7 * 3600
    api.yahoo.fail = True
    body = _post(api.client, symbols=["QLD"], end="2026-11-22").json()
    assert body["errors"] == []
    qld = _result(body, "QLD")
    assert qld["data_through"] == "2026-11-20"
    assert qld["stale_sources"] == [
        {"symbol": "QLD", "kind": "price", "data_through": "2026-11-20"},
        {"symbol": "USDKRW=X", "kind": "fx", "data_through": "2026-11-20"},
    ]


def test_backtest_listed_after_start_reports_listing_date(api: Api) -> None:
    qld = _result(_post(api.client, start="2020-01-01").json(), "QLD")
    assert qld["listed_from"] == load_series("QLD").dates[0].isoformat()


def test_backtest_fx_failure_fails_only_that_symbol(api: Api) -> None:
    api.yahoo.missing.add("USDKRW=X")
    body = _post(api.client, symbols=["QLD", "005930.KS"]).json()
    assert [r["symbol"] for r in body["results"]] == ["005930.KS"]
    assert body["errors"] == [
        {"symbol": "QLD", "message": "USDKRW=X 환율을 받지 못해 계산하지 못했습니다."}
    ]


def test_backtest_without_buy_days_in_period_is_symbol_error(api: Api) -> None:
    body = _post(api.client, start="2026-11-03", end="2026-11-20").json()
    assert body["results"] == []
    assert all("매수일" in e["message"] for e in body["errors"])
    assert len(body["errors"]) == 2


def test_backtest_end_after_injected_today_is_rejected(api: Api) -> None:
    response = _post(api.client, end="2026-11-25")
    assert response.status_code == 422
    assert response.json()["detail"][0]["field"] == "end"


def test_backtest_reports_all_cross_field_errors_at_once(api: Api) -> None:
    response = _post(api.client, freq="weekly", anchor=6, start="2026-11-24")
    fields = {d["field"] for d in response.json()["detail"]}
    assert fields == {"anchor", "start"}


def test_backtest_non_text_symbol_has_own_message(api: Api) -> None:
    details = _post(api.client, symbols=[1]).json()["detail"]
    assert details[0]["field"] == "symbols"
    assert "문자열" in details[0]["message"]


def test_backtest_notes_split_after_end_too(api: Api) -> None:
    qld = _result(_post(api.client, end="2024-01-02").json(), "QLD")
    assert "2025-11-20 2:1 분할 반영" in qld["notes"]


def test_search_too_long_query_names_q_field(api: Api) -> None:
    response = api.client.get("/api/search", params={"q": "x" * 51})
    assert response.status_code == 422
    assert response.json()["detail"][0]["field"] == "q"


def test_backtest_shared_fx_pair_is_fetched_once_even_when_failing(api: Api) -> None:
    assert _post(api.client).status_code == 200
    api.clock.now += 7 * 3600
    api.yahoo.fail = True
    api.yahoo.calls.clear()
    _post(api.client)
    assert sum(1 for path in api.yahoo.calls if path.endswith("USDKRW=X")) == 1


def test_backtest_unexpected_error_is_not_hidden(api: Api, monkeypatch: pytest.MonkeyPatch) -> None:
    market = api.client.app.state.market  # type: ignore[attr-defined]
    original = market.get_series

    async def broken(symbol: str) -> Any:
        if symbol == "USDKRW=X":
            raise RuntimeError("코드 버그")
        return await original(symbol)

    monkeypatch.setattr(market, "get_series", broken)
    with pytest.raises(RuntimeError, match="코드 버그"):
        _post(api.client)


# ---------- 엔진 입력으로 바꾸기 (결정 d29) ----------


def _history(tmp_path: Path, symbol: str, *, stale: bool = False) -> PriceHistory:
    """가짜 Yahoo에서 받은 PriceHistory. stale이면 한 번 받아 저장한 뒤 7시간 지나 Yahoo가 실패한다."""
    yahoo, clock = FakeYahoo(), Clock()

    async def fetch() -> PriceHistory:
        async with httpx.AsyncClient(transport=httpx.MockTransport(yahoo)) as client:
            market = Market(tmp_path, client, clock=clock)
            history = await market.get_series(symbol)
            if stale:
                clock.now += 7 * 3600
                yahoo.fail = True
                history = await market.get_series(symbol)
            return history

    return asyncio.run(fetch())


@pytest.mark.parametrize(
    ("symbol", "tz"),
    [("QLD", "America/New_York"), ("005930.KS", "Asia/Seoul")],
    ids=["QLD", "005930.KS"],
)
def test_to_series_fake_yahoo_history_keeps_exchange_tz(
    tmp_path: Path, symbol: str, tz: str
) -> None:
    """레버리지 전환이 거래소를 비교하도록 main이 PriceHistory.exchange_tz를 엔진 Series로 넘긴다."""
    series = _to_series(_history(tmp_path, symbol))
    assert series.symbol == symbol
    assert series.exchange_tz == tz


def test_to_series_stale_cache_only_keeps_exchange_tz(tmp_path: Path) -> None:
    """Yahoo가 실패해 저장본만 쓸 때도 시간대가 남는다 (캐시 파일의 exchange_tz)."""
    history = _history(tmp_path, "QLD", stale=True)
    assert history.stale is True
    assert _to_series(history).exchange_tz == "America/New_York"


# ---------- POST /api/strategy (계산 규칙 9-6, 9-8) ----------

V2 = load_expected()["v2"]
# 9-8 기준값 조건: QLD, 매월 1일 200만원, 2021-11-25 ~ 2026-11-24, 원화, 수수료 0, 200일선, 기준 종목 QQQ.
# EXAMPLE(11-24부터)과 기간이 달라 따로 둔다
STRATEGY_EXAMPLE: dict[str, Any] = {
    "symbol": V2["symbol"],
    "start": V2["period"][0],
    "end": V2["period"][1],
    "freq": V2["freq"],
    "anchor": V2["anchor"],
    "amount": V2["amount"],
    "currency": V2["invest_currency"],
    "fractional": True,
    "fee_pct": 0,
    "ma_days": V2["ma_days"],
    "switch_ref": V2["switch_ref"],
}
# 계산 규칙 7절 허용 오차: 평단가 ±0.01, 금액 ±1원, 수익률 ±0.01%p. rule_days는 정확히 같다
STRATEGY_TOLERANCE = {
    "value": 1.0,
    "return_pct": 0.01,
    "xirr_pct": 0.01,
    "avg_cost_asset": 0.01,
    "worst_return_pct": 0.01,
    "leftover_cash_invest": 1.0,
}
OTHER_RULES = [rule for rule in V2["strategies"] if rule != "switch"]
# 이슈 #25 완료 기준: 매월 말일, 끝날짜 2026-10-31(토) → 2021-11-30 ~ 2026-10-30 60회.
# 끝날짜로 잘라 넘기면 10월이 진행 중인 달로 빠져 118,000,000원(59회)이다
MONTH_END_INVESTED = 120_000_000


def _v1_result(case_id: str, symbol: str) -> dict[str, Any]:
    """7절 기준값 사례 하나의 종목 결과. 사례는 CASE_IDS의 ASCII id로 찾는다."""
    case = next(c for c in load_expected()["cases"] if CASE_IDS[c["name"]] == case_id)
    result: dict[str, Any] = case["results"][symbol]
    return result


# 9-8: 매수일은 7절과 같고, 9-6: 일시금을 포함한 5개 전략 모두 같은 총액이다 (7절 QLD 매월 1일 200만원)
V2_INVESTED = _v1_result("monthly1-krw2m", "QLD")["invested"]
# 9-8 달러 양도세: QQQ 매월 $1,500의 평가금·투자금은 7절 "매월 1일 1,500달러" 줄과 같다
USD_QQQ = _v1_result("monthly1-usd1500", "QQQ")


def _strategy(client: TestClient, **changes: Any) -> dict[str, Any]:
    """POST /api/strategy를 부르고 200인지 본 뒤 본문을 돌려준다."""
    response = client.post("/api/strategy", json={**STRATEGY_EXAMPLE, **changes})
    assert response.status_code == 200, response.text
    body: dict[str, Any] = response.json()
    return body


def _assert_strategy(got: dict[str, Any] | None, want: dict[str, Any]) -> None:
    """전략 하나의 7개 값이 기준값과 허용 오차 안인지."""
    assert got is not None
    for field, tolerance in STRATEGY_TOLERANCE.items():
        assert got[field] == pytest.approx(want[field], abs=tolerance), field
    assert got["rule_days"] == want["rule_days"]


def _called(yahoo: FakeYahoo) -> Counter[str]:
    """가짜 Yahoo가 받은 차트 요청을 종목별로 센다."""
    return Counter(path.rsplit("/", 1)[-1] for path in yahoo.calls)


@pytest.fixture(scope="module")
def v2_strategy_raw(tmp_path_factory: pytest.TempPathFactory) -> bytes:
    """9-8 요청(STRATEGY_EXAMPLE)의 /api/strategy 응답 본문. 모듈에서 서버 하나로 한 번만 받는다 (이슈 #63).

    고칠 수 없는 bytes로 들고 있다. 서버 상태(Yahoo 호출 수, 캐시, 시계)를 보는 테스트는 api를 쓴다.
    9-8 응답만 읽는 새 테스트는 이 fixture(테스트마다 새 dict는 v2_strategy, /api/backtest는 v2_backtest)를 쓴다."""
    with _serve(tmp_path_factory.mktemp("v2-strategy")) as server:
        response = server.client.post("/api/strategy", json=STRATEGY_EXAMPLE)
    assert response.status_code == 200, response.text
    content: bytes = response.content
    return content


@pytest.fixture
def v2_strategy(v2_strategy_raw: bytes) -> dict[str, Any]:
    """9-8 /api/strategy 응답을 테스트마다 새 dict로 준다. 한 테스트가 고쳐도 다른 테스트에 번지지 않는다."""
    body: dict[str, Any] = json.loads(v2_strategy_raw)
    return body


# 기준값과 응답 모양


@pytest.mark.parametrize("rule", list(V2["strategies"]), ids=list(V2["strategies"]))
def test_strategy_reference_case_matches_v2_strategies(
    v2_strategy: dict[str, Any], rule: str
) -> None:
    """9-8 전략 표. 시작일로 자르지 않은 데이터를 넘겨야 맞는다: ma_dip·ma_hot 이평선은 2021-11-25 이전
    200거래일 종가를 쓴다 (9-6)."""
    body = v2_strategy
    assert body["errors"] == []
    got = body["result"]["strategies"][rule]
    _assert_strategy(got, V2["strategies"][rule])
    assert got["invested"] == pytest.approx(V2_INVESTED, abs=1)


def test_strategy_reference_case_keys_follow_v2_strategies_and_engine_rules(
    v2_strategy: dict[str, Any],
) -> None:
    """strategies 키와 순서는 expected.json v2.strategies와 engine.RULES와 같다. 안쪽 7개 이름 + invested."""
    strategies = v2_strategy["result"]["strategies"]
    assert list(strategies) == list(V2["strategies"])
    assert list(strategies) == list(engine.RULES)
    for rule, values in strategies.items():
        assert {*V2["strategies"][rule], "invested"} <= set(values), rule


def test_strategy_reference_case_result_describes_symbol(v2_strategy: dict[str, Any]) -> None:
    """종목 정보는 /api/backtest와 같다: 분할 안내(1절), 평가일 2026-11-23(7절), 저장본 아님, 상장일 앞섬."""
    result = v2_strategy["result"]
    assert result["symbol"] == "QLD"
    assert result["name"] == "ProShares Ultra QQQ"
    assert result["currency"] == "USD"
    assert "2025-11-20 2:1 분할 반영" in result["notes"]
    assert result["data_through"] == "2026-11-23"
    assert result["stale"] is False
    assert result["listed_from"] is None


def test_strategy_params_echo_uppercase_codes_and_filled_defaults(api: Api) -> None:
    """params는 요청 그대로다. 종목 코드는 대문자, ma_days·switch_ref는 기본값(F-15: 200일, QQQ)을 채운다."""
    body = {k: v for k, v in STRATEGY_EXAMPLE.items() if k not in ("ma_days", "switch_ref")}
    response = api.client.post("/api/strategy", json={**body, "symbol": " qld "})
    assert response.status_code == 200, response.text
    data = response.json()
    assert data["params"]["symbol"] == "QLD"
    assert data["params"]["ma_days"] == 200
    assert data["params"]["switch_ref"] == "QQQ"
    assert data["result"]["switch_ref"]["symbol"] == "QQQ"


def test_strategy_request_lowercase_switch_ref_is_uppercased() -> None:
    request = schemas.StrategyRequest.model_validate({**STRATEGY_EXAMPLE, "switch_ref": " qqq "})
    assert request.switch_ref == "QQQ"


@pytest.mark.parametrize("ma_days", [20, 60, 120, 200], ids=["ma20", "ma60", "ma120", "ma200"])
def test_strategy_request_allowed_ma_days_is_kept(ma_days: int) -> None:
    """F-15: 이평선은 20·60·120·200일 중 하나."""
    request = schemas.StrategyRequest.model_validate({**STRATEGY_EXAMPLE, "ma_days": ma_days})
    assert request.ma_days == ma_days


# 거래소 판정 (결정 d29)


def test_strategy_same_timezone_reference_uses_same_day_basis(v2_strategy: dict[str, Any]) -> None:
    """9-8: QLD와 QQQ는 둘 다 America/New_York이라 매수일 종가를 본다. 기준 종목의 기준일(data_through)은
    끝날짜 2026-11-24 당일 또는 그 이전 마지막 거래일 2026-11-23이다 (계산 규칙 7절, 이슈 #59)."""
    switch_ref = v2_strategy["result"]["switch_ref"]
    assert switch_ref == {
        "symbol": "QQQ",
        "basis": "same_day",
        "stale": False,
        "data_through": "2026-11-23",
    }


def test_strategy_cross_exchange_reference_matches_v2_and_uses_previous_day(api: Api) -> None:
    """9-8 다른 거래소 레버리지 전환: 005930.KS를 QQQ 200일선으로. 기준 종목은 환율 없이 받는다."""
    body = _strategy(api.client, symbol="005930.KS")
    assert body["errors"] == []
    result = body["result"]
    _assert_strategy(result["strategies"]["switch"], V2["switch_cross_exchange"])
    assert result["switch_ref"]["basis"] == "previous_day"
    assert _called(api.yahoo) == Counter({"005930.KS": 1, "QQQ": 1})


def test_strategy_reference_without_timezone_uses_previous_day_with_same_switch(
    api: Api,
) -> None:
    """9-6: 시간대를 모르면 다른 거래소로 본다. 9-8: 이 사례는 전날 종가로 봐도 판정이 갈리는 날이 없다."""
    payload = yahoo_payload("QQQ")
    del payload["chart"]["result"][0]["meta"]["exchangeTimezoneName"]
    api.yahoo.extra["QQQ"] = payload
    result = _strategy(api.client)["result"]
    assert result["switch_ref"]["basis"] == "previous_day"
    _assert_strategy(result["strategies"]["switch"], V2["strategies"]["switch"])


# 엔진에 넘기는 데이터와 조건


def test_strategy_month_end_until_saturday_keeps_october_buy_from_uncut_data(api: Api) -> None:
    """2절 진행 중인 달: 끝날짜 10-31(토)이어도 데이터가 그 뒤까지 있으면 10월은 끝난 달이라 10-30에 산다."""
    body = _strategy(api.client, anchor=31, end="2026-10-31")
    strategies = body["result"]["strategies"]
    assert list(strategies) == list(V2["strategies"])
    for rule, values in strategies.items():
        assert values["invested"] == pytest.approx(MONTH_END_INVESTED, abs=1), rule


def test_strategy_usd_qqq_none_matches_dollar_reference(api: Api) -> None:
    """9-8 달러 양도세 사례의 평가금 $138,171, 투자금 $90,000, 손익 $48,171."""
    body = _strategy(api.client, symbol="QQQ", amount=1500, currency="USD")
    assert body["errors"] == []
    none = body["result"]["strategies"]["none"]
    assert none["value"] == pytest.approx(USD_QQQ["value"], abs=1)
    assert none["invested"] == pytest.approx(USD_QQQ["invested"], abs=1)
    assert none["value"] - none["invested"] == pytest.approx(V2["dollar_tax"]["profit"], abs=1)


def test_strategy_usd_qqq_with_qqq_reference_fetches_qqq_once_without_fx(api: Api) -> None:
    """달러 종목을 달러로 사면 환율을 받지 않고, 기준 종목이 종목과 같으면 한 번만 받는다."""
    body = _strategy(api.client, symbol="QQQ", amount=1500, currency="USD")
    assert body["result"]["switch_ref"] == {
        "symbol": "QQQ",
        "basis": "same_day",
        "stale": False,
        "data_through": "2026-11-23",
    }
    assert _called(api.yahoo) == Counter({"QQQ": 1})


def test_strategy_whole_shares_flag_keeps_strategy_values(api: Api) -> None:
    """9-6, 결정 d28: 전략은 소수점 매수로 계산하므로 fractional=false여도 값이 같다."""
    fractional = _strategy(api.client)
    whole = _strategy(api.client, fractional=False)
    assert whole["params"]["fractional"] is False
    assert whole["result"]["strategies"] == fractional["result"]["strategies"]


def test_strategy_ma_days_reaches_engine(api: Api) -> None:
    """F-15: 고른 이평선 기간으로 계산한다. 공식은 다시 만들지 않고, 20일선 요청이 엔진을 ma_days=20으로
    부른 값과 같은지만 본다 (API와 엔진의 연결)."""
    body = _strategy(api.client, ma_days=20)
    params = engine.Params(
        start=date.fromisoformat(STRATEGY_EXAMPLE["start"]),
        end=date.fromisoformat(STRATEGY_EXAMPLE["end"]),
        freq=STRATEGY_EXAMPLE["freq"],
        anchor=STRATEGY_EXAMPLE["anchor"],
        amount=STRATEGY_EXAMPLE["amount"],
        currency=STRATEGY_EXAMPLE["currency"],
    )
    asset, fx, ref = load_series("QLD"), load_series("USDKRW=X"), load_series("QQQ")
    strategies = body["result"]["strategies"]
    for rule in engine.RULES:
        want = engine.simulate_rule(asset, fx, ref, params, rule, ma_days=20)
        assert strategies[rule]["rule_days"] == want.rule_days, rule
        assert strategies[rule]["value"] == pytest.approx(want.value, abs=1), rule
    # 200일선 기준값과 실제로 갈린다: 기본값 200으로 계산하면 이 테스트가 실패한다
    assert strategies["ma_dip"]["rule_days"] != V2["strategies"]["ma_dip"]["rule_days"]


def test_strategy_listed_after_start_reports_listing_date(api: Api) -> None:
    """listed_from은 main이 정한다: 첫 거래일이 시작일보다 늦으면 그 날짜다 (/api/backtest와 같은 뜻)."""
    result = _strategy(api.client, start="2020-01-01")["result"]
    assert result["listed_from"] == load_series("QLD").dates[0].isoformat()


# 입력 오류 (422, Yahoo를 부르지 않는다)


@pytest.mark.parametrize(
    ("changes", "field", "words"),
    [
        ({"ma_days": 50}, "ma_days", "이평선"),
        ({"switch_ref": "QQ Q"}, "switch_ref", "종목 코드"),
        ({"symbol": "QQ Q"}, "symbol", "종목 코드"),
        ({"anchor": 0}, "anchor", "1~31"),
        ({"start": "2026-11-24"}, "start", "시작일"),
        ({"end": "2026-11-25"}, "end", "오늘"),
        ({"amount": 0}, "amount", "금액"),
        ({"fee_pct": 11}, "fee_pct", "수수료"),
        ({"currency": "JPY"}, "currency", "통화"),
    ],
    ids=[
        "ma-days-50",
        "switch-ref-format",
        "symbol-format",
        "monthly-anchor-0",
        "start-not-before-end",
        "end-after-today",
        "amount-zero",
        "fee-11",
        "currency-jpy",
    ],
)
def test_strategy_bad_input_returns_422_with_korean_message_without_yahoo(
    api: Api, changes: dict[str, Any], field: str, words: str
) -> None:
    response = api.client.post("/api/strategy", json={**STRATEGY_EXAMPLE, **changes})
    assert response.status_code == 422, response.text
    details = response.json()["detail"]
    assert any(d["field"] == field and words in d["message"] for d in details), details
    assert api.yahoo.calls == []


@pytest.mark.parametrize("field", ["symbol", "switch_ref"], ids=["symbol", "switch-ref"])
def test_strategy_non_text_code_returns_422_with_own_message(api: Api, field: str) -> None:
    """FIELD_MESSAGES의 symbol·switch_ref 문구: 종목 코드는 문자열로 넣는다."""
    response = api.client.post("/api/strategy", json={**STRATEGY_EXAMPLE, field: 1})
    assert response.status_code == 422, response.text
    details = response.json()["detail"]
    assert any(d["field"] == field and "문자열" in d["message"] for d in details), details
    assert api.yahoo.calls == []


# 실패 경로


def test_strategy_unknown_symbol_returns_null_result_with_error(api: Api) -> None:
    body = _strategy(api.client, symbol="XXXX")
    assert body["result"] is None
    assert body["errors"] == [{"symbol": "XXXX", "message": "'XXXX' 종목을 찾을 수 없습니다."}]


def test_strategy_missing_fx_returns_null_result_with_fx_message(api: Api) -> None:
    api.yahoo.missing.add("USDKRW=X")
    body = _strategy(api.client)
    assert body["result"] is None
    assert body["errors"] == [
        {"symbol": "QLD", "message": "USDKRW=X 환율을 받지 못해 계산하지 못했습니다."}
    ]


def test_strategy_without_buy_days_in_period_returns_null_result(api: Api) -> None:
    """11-03 ~ 11-20에는 매월 1일 매수일(11-02)이 없다. 엔진의 EngineError를 종목 오류로 돌려준다."""
    body = _strategy(api.client, start="2026-11-03", end="2026-11-20")
    assert body["result"] is None
    assert [e["symbol"] for e in body["errors"]] == ["QLD"]
    assert "매수일" in body["errors"][0]["message"]


def test_strategy_unknown_reference_nulls_only_switch(api: Api) -> None:
    """결정 d31: 기준 종목을 못 받으면 레버리지 전환만 빠지고 나머지 4개는 그대로 돌려준다."""
    body = _strategy(api.client, switch_ref="XXXX")
    assert body["errors"] == [{"symbol": "XXXX", "message": "'XXXX' 종목을 찾을 수 없습니다."}]
    result = body["result"]
    assert result["switch_ref"] is None
    assert result["strategies"]["switch"] is None
    for rule in OTHER_RULES:
        _assert_strategy(result["strategies"][rule], V2["strategies"][rule])
        assert result["strategies"][rule]["invested"] == pytest.approx(V2_INVESTED, abs=1)


def test_strategy_symbol_and_reference_failing_lists_symbol_first(api: Api) -> None:
    """종목과 기준 종목이 모두 실패하면 result는 null이고 errors는 종목 줄이 먼저다 (설계 메모)."""
    body = _strategy(api.client, symbol="XXXX", switch_ref="YYYY")
    assert body["result"] is None
    assert body["errors"] == [
        {"symbol": "XXXX", "message": "'XXXX' 종목을 찾을 수 없습니다."},
        {"symbol": "YYYY", "message": "'YYYY' 종목을 찾을 수 없습니다."},
    ]


def test_strategy_stale_reference_only_marks_switch_ref(api: Api) -> None:
    """기준 종목만 저장본이면 switch_ref.stale만 True다. 종목·환율은 새로 받았으니 result.stale은 False.
    저장본이어도 기준일은 끝날짜 이전 마지막 거래일 2026-11-23이다 (이슈 #59)."""
    _strategy(api.client)
    api.clock.now += 7 * 3600
    api.yahoo.missing.add("QQQ")
    body = _strategy(api.client)
    assert body["errors"] == []
    result = body["result"]
    assert result["stale"] is False
    assert result["switch_ref"] == {
        "symbol": "QQQ",
        "basis": "same_day",
        "stale": True,
        "data_through": "2026-11-23",
    }
    _assert_strategy(result["strategies"]["switch"], V2["strategies"]["switch"])


def test_strategy_all_stale_cache_marks_result_and_reference(api: Api) -> None:
    """Yahoo가 모두 실패하면 저장본으로 계산하고 둘 다 stale로 알린다."""
    _strategy(api.client)
    api.clock.now += 7 * 3600
    api.yahoo.fail = True
    body = _strategy(api.client)
    assert body["errors"] == []
    result = body["result"]
    assert result["stale"] is True
    assert result["switch_ref"]["stale"] is True
    assert result["data_through"] == "2026-11-23"


def test_strategy_unexpected_reference_error_is_not_hidden(
    api: Api, monkeypatch: pytest.MonkeyPatch
) -> None:
    """기준 종목을 받다가 MarketError가 아닌 예외가 나면 숨기지 않는다 (코드 컨벤션 2절)."""
    market = api.client.app.state.market  # type: ignore[attr-defined]
    original = market.get_series

    async def broken(symbol: str) -> Any:
        if symbol == "QQQ":
            raise RuntimeError("코드 버그")
        return await original(symbol)

    monkeypatch.setattr(market, "get_series", broken)
    with pytest.raises(RuntimeError, match="코드 버그"):
        api.client.post("/api/strategy", json=STRATEGY_EXAMPLE)


# 호출 횟수와 동시 요청


def test_strategy_krw_qld_fetches_each_symbol_once_two_at_most(api: Api) -> None:
    """종목·환율·기준 종목을 한 번씩만 받고, Yahoo 동시 요청은 2개를 넘지 않는다."""
    body = _strategy(api.client)
    assert body["errors"] == []
    assert _called(api.yahoo) == Counter({"QLD": 1, "USDKRW=X": 1, "QQQ": 1})
    assert api.yahoo.max_in_flight <= 2


# ---------- POST /api/strategy 그래프와 바꿔 보기 (계산 규칙 9-7, 결정 d30) ----------

MAX_CHART_POINTS = 1000  # 기능 명세 F-07: 최대 약 1,000점
CHART_COLUMNS = ("value", "invested", "return_pct")
# 9-8: 매수일은 7절과 같다. 첫 매수일 2021-12-01이 전략 그래프의 첫 날이다
V2_FIRST_BUY = _v1_result("monthly1-krw2m", "QLD")["first_buy"]
# 7절 "월15일 수수료 0.25%" 사례. 9-8 기간(11-25부터)으로 불러도 첫 매수일이 2021-12-15라 매수일 60번이 같다
FEE_CASE = next(
    c for c in load_expected()["cases"] if CASE_IDS[c["name"]] == "monthly15-krw2m-fee0.25"
)
FEE_QLD = FEE_CASE["results"]["QLD"]
# 결정 d30: 7절 매일 사례 = 6단계 조건(4종목 5년 매일 10만원, 원화). 요청 하나가 2초 안
DAILY_CASE = next(c for c in load_expected()["cases"] if CASE_IDS[c["name"]] == "daily-krw100k")
SPEED_SYMBOLS = list(DAILY_CASE["results"])  # QQQ, QLD, TQQQ, SOXL
SPEED_LIMIT_S = 2.0  # 기능 명세 비기능 요구 "속도", 결정 d30


def _assert_anchor_sweep_matches_v2(got: dict[str, Any], null: tuple[str, ...] = ()) -> None:
    """9-8 매수일 바꿔 보기: 키 "1"~"28", "31" 순서가 같고 평단가는 ±0.01 안. null에 든 기준일만 null이다."""
    assert list(got) == list(V2["anchor_sweep"])
    for anchor, avg in V2["anchor_sweep"].items():
        if anchor in null:
            assert got[anchor] is None, anchor
        else:
            assert got[anchor] == pytest.approx(avg, abs=0.01), anchor


def _assert_start_sweep_matches_v2(got: dict[str, Any]) -> None:
    """9-8 시작 시점 바꿔 보기: 키 "YYYY-MM" 순서가 같고 수익률은 ±0.01%p 안."""
    assert list(got) == list(V2["start_sweep"])
    for month, ret in V2["start_sweep"].items():
        assert got[month] == pytest.approx(ret, abs=0.01), month


# 기준값과 응답 모양


def test_strategy_reference_case_anchor_sweep_matches_v2(v2_strategy: dict[str, Any]) -> None:
    """9-8 조건(매월 1일 요청)의 anchor_sweep. 예: 24일 37.5742, 15일 38.2687."""
    _assert_anchor_sweep_matches_v2(v2_strategy["result"]["anchor_sweep"])


def test_strategy_reference_case_start_sweep_matches_v2(v2_strategy: dict[str, Any]) -> None:
    """9-8 조건의 start_sweep: 2021-12 ~ 2026-05. 예: 2025-03 +0.82, 2025-04 −0.71."""
    _assert_start_sweep_matches_v2(v2_strategy["result"]["start_sweep"])


def test_strategy_reference_case_chart_covers_trading_days(v2_strategy: dict[str, Any]) -> None:
    """날짜축은 첫 매수일부터 data_through까지의 거래일(9-8 1,250일)이고, 1,000점 이하로 줄여 보낸다."""
    result = v2_strategy["result"]
    chart = result["chart"]
    assert chart["total_days"] == V2["metrics"]["trading_days"]
    assert len(chart["dates"]) <= MAX_CHART_POINTS
    assert chart["dates"][0] == V2_FIRST_BUY
    assert chart["dates"][-1] == result["data_through"]
    assert list(chart["series"]) == list(engine.RULES)
    for rule, series in chart["series"].items():
        for column in CHART_COLUMNS:
            assert len(series[column]) == len(chart["dates"]), (rule, column)


@pytest.mark.parametrize("rule", list(V2["strategies"]), ids=list(V2["strategies"]))
def test_strategy_reference_case_chart_end_and_worst_match_strategies(
    v2_strategy: dict[str, Any], rule: str
) -> None:
    """그래프 끝값은 요약 평가금(±1원), 최저 수익률은 요약 worst_return_pct(±0.01%p)와 같다.
    줄여도 최저 수익률 날짜가 남는다는 확인이다."""
    result = v2_strategy["result"]
    series, summary = result["chart"]["series"][rule], result["strategies"][rule]
    assert series["value"][-1] == pytest.approx(summary["value"], abs=1)
    assert min(series["return_pct"]) == pytest.approx(summary["worst_return_pct"], abs=0.01)


# 바꿔 보기에 넘기는 데이터와 조건


def test_strategy_month_end_until_saturday_anchor_sweep_uses_uncut_data(api: Api) -> None:
    """끝날짜 10-31(토)이어도 자르지 않은 데이터를 넘기면 10월은 끝난 달이라 말일 매수가 2021-11-30 ~
    2026-10-30 60번으로 9-8 기준값의 31일과 같다. 끝날짜로 잘라 넘기면 10-30 매수가 빠져 값이 달라진다."""
    body = _strategy(api.client, anchor=31, end="2026-10-31")
    assert body["errors"] == []
    sweep = body["result"]["anchor_sweep"]
    assert sweep["31"] == pytest.approx(V2["anchor_sweep"]["31"], abs=0.01)


def test_strategy_fee_reaches_both_sweeps(api: Api) -> None:
    """두 바꿔 보기는 요청의 수수료를 담은 같은 Params로 계산한다 (9-7 "2·4절 그대로").
    15일 평단가와 2021-12 시작 수익률이 7절 "월15일 수수료 0.25%" 사례와 같다."""
    # 이 테스트가 가려내는지: 수수료 없는 15일 값(9-8)과는 허용 오차보다 크게 다르다
    assert FEE_QLD["avg_cost_asset"] != pytest.approx(V2["anchor_sweep"]["15"], abs=0.01)
    body = _strategy(api.client, anchor=FEE_CASE["anchor"], fee_pct=FEE_CASE["fee"] * 100)
    assert body["errors"] == []
    result = body["result"]
    assert result["anchor_sweep"]["15"] == pytest.approx(FEE_QLD["avg_cost_asset"], abs=0.01)
    assert result["start_sweep"]["2021-12"] == pytest.approx(FEE_QLD["return_pct"], abs=0.01)


def test_strategy_whole_shares_reach_both_sweeps(api: Api) -> None:
    """두 바꿔 보기는 요청의 fractional도 따른다 (9-7 "2·4절 그대로"). QQQ 정수 주의 1일 평단가와 2021-12
    시작 수익률이 7절 "월1일 200만원 정수주" 사례와 같다. QLD는 두 방식 차이가 허용 오차 안이라 QQQ로 본다."""
    whole = _v1_result("monthly1-krw2m-whole-shares", "QQQ")
    fractional = _v1_result("monthly1-krw2m", "QQQ")
    # 이 테스트가 가려내는지: 소수점 매수 값과는 허용 오차보다 크게 다르다
    assert whole["avg_cost_asset"] != pytest.approx(fractional["avg_cost_asset"], abs=0.01)
    assert whole["return_pct"] != pytest.approx(fractional["return_pct"], abs=0.01)
    body = _strategy(api.client, symbol="QQQ", fractional=False)
    assert body["errors"] == []
    result = body["result"]
    assert result["anchor_sweep"]["1"] == pytest.approx(whole["avg_cost_asset"], abs=0.01)
    assert result["start_sweep"]["2021-12"] == pytest.approx(whole["return_pct"], abs=0.01)


def test_strategy_short_period_has_null_anchor_and_empty_start_sweep(api: Api) -> None:
    """9-7: 그 기준일로 매수일이 없으면 null(25일), 있으면 값(10일). 끝날짜 달의 6개월 전 달이 시작일보다
    앞이면 시작할 달이 없어 {}다. 키 29개는 null이어도 그대로 있다."""
    body = _strategy(api.client, start="2026-10-05", end="2026-10-20", anchor=10)
    assert body["errors"] == []
    result = body["result"]
    assert list(result["anchor_sweep"]) == list(V2["anchor_sweep"])
    assert result["anchor_sweep"]["25"] is None
    assert result["anchor_sweep"]["10"] is not None
    assert result["start_sweep"] == {}


# 실패 경로


def test_strategy_unknown_reference_chart_drops_switch_and_keeps_sweeps(api: Api) -> None:
    """결정 d31: 기준 종목을 못 받으면 chart.series에도 switch 키가 없다. 바꿔 보기는 기준 종목을 쓰지 않아
    v2 기준값 그대로다."""
    body = _strategy(api.client, switch_ref="XXXX")
    assert body["errors"] == [{"symbol": "XXXX", "message": "'XXXX' 종목을 찾을 수 없습니다."}]
    result = body["result"]
    assert list(result["chart"]["series"]) == OTHER_RULES
    assert result["chart"]["total_days"] == V2["metrics"]["trading_days"]
    _assert_anchor_sweep_matches_v2(result["anchor_sweep"])
    _assert_start_sweep_matches_v2(result["start_sweep"])


def test_strategy_anchor_buying_before_fx_data_is_null_and_keeps_result(api: Api) -> None:
    """결정 d56: 매수일 바꿔 보기의 한 기준일만 계산할 수 없으면 그 키만 null이고, 전략·시작 시점은 그대로다.

    PR #30 재현 조건: 환율이 2021-11-29부터 있으면 요청(매월 1일, 첫 매수 12-01)과 시작 시점은 계산되고, 매수일
    바꿔 보기의 25일(11-25 미국 휴장이라 11-26)과 26일은 2021-11-26에 사서 그날 환율이 없다."""
    api.yahoo.extra["USDKRW=X"] = payload_from("USDKRW=X", LATE_FX_FIRST_DAY)
    body = _strategy(api.client)
    assert body["errors"] == []
    result = body["result"]
    assert result is not None
    assert list(result["strategies"]) == list(V2["strategies"])
    for rule, want in V2["strategies"].items():
        _assert_strategy(result["strategies"][rule], want)
    _assert_anchor_sweep_matches_v2(result["anchor_sweep"], null=LATE_FX_NULL_ANCHORS)
    _assert_start_sweep_matches_v2(result["start_sweep"])


def test_strategy_request_buying_before_fx_data_returns_null_result_with_fx_message(
    api: Api,
) -> None:
    """요청 자체(전략 9-6)가 환율 없는 날에 사면 지금처럼 result는 null이고 종목 오류다. 위와 같은 환율로
    매월 26일 요청이면 첫 매수가 2021-11-26이라 전략 5개를 계산할 수 없다."""
    api.yahoo.extra["USDKRW=X"] = payload_from("USDKRW=X", LATE_FX_FIRST_DAY)
    body = _strategy(api.client, anchor=26)
    assert body["result"] is None
    assert [e["symbol"] for e in body["errors"]] == ["QLD"]
    assert "USDKRW=X 환율이 2021-11-26 이전에는 없습니다" in body["errors"][0]["message"]


# 로그와 속도


def test_strategy_logs_symbol_freq_and_elapsed(api: Api, caplog: pytest.LogCaptureFixture) -> None:
    """코드 컨벤션 2절: 로그에 종목, 주기, 걸린 시간을 남긴다."""
    with caplog.at_level(logging.INFO, logger="src.main"):
        _strategy(api.client)
    lines = [r.getMessage() for r in caplog.records if r.name == "src.main"]
    assert any(
        "QLD" in line and "monthly" in line and re.search(r"\d+\.\d+s", line) for line in lines
    ), lines


@pytest.mark.parametrize("symbol", SPEED_SYMBOLS, ids=SPEED_SYMBOLS)
def test_strategy_five_years_daily_from_saved_data_within_two_seconds(
    api: Api, symbol: str
) -> None:
    """결정 d30: 저장본으로 4종목 각각 POST /api/strategy 한 번(전략 5개, 그래프, 두 바꿔 보기)이 2초 안.

    첫 요청은 저장본을 채우고 첫 호출 준비를 떠맡으므로 재지 않는다. client.post 앞뒤만 잰다.
    """
    changes = {"symbol": symbol, "freq": "daily", "anchor": None, "amount": DAILY_CASE["amount"]}
    assert _strategy(api.client, **changes)["errors"] == []  # 저장본을 채운다. 재지 않는다
    calls = len(api.yahoo.calls)
    started = time.perf_counter()
    response = api.client.post("/api/strategy", json={**STRATEGY_EXAMPLE, **changes})
    elapsed = time.perf_counter() - started
    assert response.status_code == 200, response.text
    result = response.json()["result"]
    assert result is not None
    # 잰 응답이 F-15가 쓰는 값을 다 담았는지: 전략 5개만 재면 기준보다 가볍다
    assert {"strategies", "chart", "anchor_sweep", "start_sweep"} <= set(result), list(result)
    assert len(api.yahoo.calls) == calls  # 저장본만 썼다
    assert elapsed < SPEED_LIMIT_S, f"{symbol}: {elapsed:.2f}s"


# ---------- POST /api/backtest v2 지표 (계산 규칙 9-1 ~ 9-5, 9-8, 이슈 #35) ----------

# 9-8 기준값 조건에 양도세 어림(F-20)을 켠다: QLD, 매월 1일 200만원, 2021-11-25 ~ 2026-11-24, 원화
V2_BACKTEST: dict[str, Any] = {
    "symbols": [V2["symbol"]],
    "start": V2["period"][0],
    "end": V2["period"][1],
    "freq": V2["freq"],
    "anchor": V2["anchor"],
    "amount": V2["amount"],
    "currency": V2["invest_currency"],
    "fractional": True,
    "fee_pct": 0,
    "tax": True,
}
METRICS = V2["metrics"]
DOLLAR_TAX = V2["dollar_tax"]
# 9-8 달러 양도세: 같은 기간·기준일로 7절 "매월 1일 1,500달러" 사례의 금액·통화를 쓴다
USD_CASE = next(c for c in load_expected()["cases"] if CASE_IDS[c["name"]] == "monthly1-usd1500")
USD_REQUEST: dict[str, Any] = {
    "amount": USD_CASE["amount"],
    "currency": USD_CASE["invest_currency"],
}
# summary에 더하는 v2 필드 11개 (9-1·9-4·9-5). 이름은 expected.json v2.metrics와 같다
V2_SUMMARY_FIELDS = (
    "max_drawdown",
    "underwater_days",
    "trading_days",
    "underwater_pct",
    "longest_underwater",
    "last_underwater",
    "price_effect",
    "fx_effect",
    "avg_buy_fx",
    "tax",
    "profit_after_tax",
)
# analysis 묶음 (9-1·9-2·9-3). "매수 가격 목록"은 따로 두지 않고 buys[].price를 쓴다
V2_ANALYSIS_FIELDS = ("years", "months", "buys_below_eval_price", "buys_below_avg_cost")
TAX_FIELDS = ("tax", "profit_after_tax")
FX_FAILED = "USDKRW=X 환율을 받지 못해 계산하지 못했습니다."
V2_FROM_PEAK_PCT = -34.11  # 상세 설계 4절 응답 예: 9-8 조건의 평가금 최고점 대비
# 결정 d32: 9-8에서 끝날짜만 2026-10-31(토). 데이터를 10-30(금)에서 자르면 9월까지 58개다
_, D32_END, D32_CUT_LAST_MONTH, D32_CUT_COUNT = MONTH_END_CASES[
    "data-1030fri-end-1031sat-skips-oct"
]
LATE_FIRST_DAY = date(2023, 3, 1)  # 늦게 시작한 종목: payload_from으로 이날부터만 남긴다
BACKTEST_SPEED_LIMIT_S = 1.0  # 기능 명세 비기능 요구 "속도", 이슈 #35

# 데이터 점검 checks (F-22, 계산 규칙 8절, 이슈 #101). 9-8 응답과 속도 테스트, 아래 "데이터 점검" 절이 같이 쓴다.
# 8-5 기준값 표의 "응답 (1자리)" 열: fixture QLD를 QQQ × 2와 맞춘 교차 확인 8일 → (pct, expected_pct, diff_pp),
# 최근 날짜부터. 원래 값에서 바로 1자리로 줄인 값이다. 2022-09-13 차이 0.0479는 0.0이고, 2자리 0.05를 거치면
# 0.1이 된다 (#101 댓글)
QLD_CHECKS: dict[str, tuple[float, float, float]] = {
    "2026-11-23": (13.2, 14.0, 0.8),
    "2026-11-20": (-10.9, -11.3, 0.5),
    "2026-11-05": (-12.7, -13.0, 0.2),
    "2025-04-09": (23.5, 24.0, 0.5),
    "2025-04-04": (-12.2, -12.4, 0.2),
    "2025-04-03": (-10.7, -10.7, 0.0),
    "2022-11-10": (14.8, 14.8, 0.0),
    "2022-09-13": (-11.0, -11.0, 0.0),
}
CHECK_DAYS = list(QLD_CHECKS)  # 8-5 표 아래 글: TQQQ도 같은 8일이다
# 이슈 #101 완료 기준: TQQQ 2026-11-20 (8-5 표 아래 글 −15.9355 / −17.0175 / 1.0820을 1자리로), 배수 3
TQQQ_2026_11_20 = (-15.9, -17.0, 1.1)
# #101 댓글: 두 번 줄이면 갈리는 값. TQQQ 2022-09-13 QQQ × 3 −16.4510은 바로 줄이면 −16.5 (2자리 −16.45를 거치면
# −16.4), QQQ 2025-04-03 그날 등락 −5.3534는 −5.4 (−5.35를 거치면 −5.3, 계산 규칙 5절 응답 자리수 예)
TQQQ_2022_09_13_EXPECTED_PCT = -16.5
QQQ_2025_04_03_MOVE = -5.4
# 이슈 #101 완료 기준: 4종목 요청의 moves["2026-11-20"] (8-5 표 아래 글의 그날 등락을 1자리로). 종목 순서다
MOVES_2026_11_20 = {"QQQ": -5.7, "QLD": -10.9, "TQQQ": -15.9, "SOXL": -31.8}
QLD_BASE_MISSING = {"kind": "base_missing", "symbol": "QLD", "base": "QQQ", "through": None}
TQQQ_BASE_MISSING = {"kind": "base_missing", "symbol": "TQQQ", "base": "QQQ", "through": None}
SOXL_BASE_MISSING = {"kind": "base_missing", "symbol": "SOXL", "base": "SOXX", "through": None}
NO_CHECKS: dict[str, Any] = {"items": [], "moves": {}}
QQQ_NOT_FOUND = "'QQQ' 종목을 찾을 수 없습니다."
SHORT_QQQ_LAST_DAY = date(2026, 11, 20)  # 기초 ETF QQQ를 이날까지만 준다 (QLD 평가일은 11-23)
CHECKS_MAX_BYTES = 10_000  # 이슈 #101: 4종목 5년 매일 응답의 checks JSON은 10KB 안
# 상세 설계 4절: 그 응답 전체는 약 1.2MB다. 이슈 #101: checks를 더해도 거의 같다 (±5%로 본다)
SPEED_RESPONSE_BYTES = 1_200_000


def _backtest(client: TestClient, **changes: Any) -> dict[str, Any]:
    """9-8 조건(양도세 켬)으로 POST /api/backtest를 부르고 200인지 본 뒤 본문을 돌려준다."""
    response = client.post("/api/backtest", json={**V2_BACKTEST, **changes})
    assert response.status_code == 200, response.text
    body: dict[str, Any] = response.json()
    return body


def _check_keys(checks: dict[str, Any]) -> list[tuple[str, str, str]]:
    """순서를 보려고 checks.items를 (kind, symbol, 날짜)로 줄인다. 구간 항목은 끝 날짜, 못 맞춤은 기초 ETF 코드다."""
    keys: list[tuple[str, str, str]] = []
    for item in checks["items"]:
        if item["kind"] == "base_missing":
            keys.append((item["kind"], item["symbol"], item["base"]))
        elif item["kind"] in ("gap", "flat"):
            keys.append((item["kind"], item["symbol"], item["end"]))
        else:
            keys.append((item["kind"], item["symbol"], item["date"]))
    return keys


def _check_item(checks: dict[str, Any], kind: str, symbol: str, day: str) -> dict[str, Any]:
    """(kind, symbol, 날짜)가 같은 하루 항목 하나를 꺼낸다."""
    found = [
        item
        for item in checks["items"]
        if (item["kind"], item["symbol"], item.get("date")) == (kind, symbol, day)
    ]
    assert len(found) == 1, _check_keys(checks)
    item: dict[str, Any] = found[0]
    return item


def _cross_check(
    symbol: str, day: str, values: tuple[float, float, float], *, leverage: int
) -> dict[str, Any]:
    """응답의 교차 확인 한 줄 (이슈 #101 kind별 칸, 기초 ETF QQQ). values는 1자리 (pct, expected_pct, diff_pp)."""
    pct, expected_pct, diff_pp = values
    return {
        "kind": "cross_check",
        "symbol": symbol,
        "date": day,
        "pct": pct,
        "split": None,
        "base": "QQQ",
        "leverage": leverage,
        "expected_pct": expected_pct,
        "diff_pp": diff_pp,
    }


@pytest.fixture(scope="module")
def v2_backtest_raw(tmp_path_factory: pytest.TempPathFactory) -> tuple[bytes, Counter[str]]:
    """9-8 요청(V2_BACKTEST, 양도세 켬)의 /api/backtest 응답 본문과 그 요청의 Yahoo 호출 수. 모듈에서 서버 하나로
    한 번만 받는다 (이슈 #63).

    고칠 수 없는 bytes로 들고 있다. 그 밖의 서버 상태(캐시, 시계)를 보는 테스트는 api를 쓴다."""
    with _serve(tmp_path_factory.mktemp("v2-backtest")) as server:
        response = server.client.post("/api/backtest", json=V2_BACKTEST)
        calls = _called(server.yahoo)
    assert response.status_code == 200, response.text
    content: bytes = response.content
    return content, calls


@pytest.fixture
def v2_backtest(v2_backtest_raw: tuple[bytes, Counter[str]]) -> dict[str, Any]:
    """9-8 /api/backtest 응답을 테스트마다 새 dict로 준다. 한 테스트가 고쳐도 다른 테스트에 번지지 않는다."""
    body: dict[str, Any] = json.loads(v2_backtest_raw[0])
    return body


# 응답 모양과 9-8 기준값


def test_backtest_v2_reference_case_adds_v2_fields_named_like_v2_metrics(
    v2_backtest: dict[str, Any],
) -> None:
    """summary에 v2 필드 11개, 결과에 analysis 4개, 그래프에 drawdown을 더한다. 이름은 v2.metrics와 같다."""
    assert set(V2_SUMMARY_FIELDS) <= set(METRICS)
    assert set(V2_ANALYSIS_FIELDS) <= set(METRICS)
    body = v2_backtest
    assert body["errors"] == []
    assert body["params"]["tax"] is True
    qld = _result(body, "QLD")
    assert set(V2_SUMMARY_FIELDS) <= set(qld["summary"])
    assert set(qld["analysis"]) == set(V2_ANALYSIS_FIELDS)
    assert "drawdown" in body["chart"]["series"]["QLD"]


def test_backtest_v2_reference_case_summary_drawdown_and_underwater_match_v2_metrics(
    v2_backtest: dict[str, Any],
) -> None:
    """9-1, 9-8: 최대 낙폭 −42.2% (2026-11-20), 원금 아래 331일 / 1,250 거래일 (26.48%),
    가장 길게 253 거래일 (2022-03-30 ~ 2023-04-03 회복), 마지막으로 원금 아래 2023-05-04."""
    summary = _result(v2_backtest, "QLD")["summary"]
    want = METRICS["max_drawdown"]
    assert summary["max_drawdown"] == {
        "date": want["date"],
        "pct": pytest.approx(want["pct"], abs=0.01),
    }
    assert summary["underwater_days"] == METRICS["underwater_days"]
    assert summary["trading_days"] == METRICS["trading_days"]
    assert summary["underwater_pct"] == pytest.approx(METRICS["underwater_pct"], abs=0.01)
    assert summary["longest_underwater"] == METRICS["longest_underwater"]
    assert summary["last_underwater"] == METRICS["last_underwater"]


def test_backtest_v2_reference_case_summary_profit_split_and_tax_match_v2_metrics(
    v2_backtest: dict[str, Any],
) -> None:
    """9-4·9-5, 9-8: 주가 효과 +106,570,957원, 환율 효과 −746,367원, 평균 매수 환율 1,352.57원,
    양도세 22,731,410원, 세후 손익 83,093,180원 (금액 ±1원)."""
    summary = _result(v2_backtest, "QLD")["summary"]
    for field in ("price_effect", "fx_effect", "tax", "profit_after_tax"):
        assert summary[field] == pytest.approx(METRICS[field], abs=1), field
    assert summary["avg_buy_fx"] == pytest.approx(METRICS["avg_buy_fx"], abs=0.01)
    assert summary["profit"] == pytest.approx(METRICS["profit"], abs=1)


def test_backtest_v2_reference_case_analysis_years_match_v2_metrics(
    v2_backtest: dict[str, Any],
) -> None:
    """9-2, 9-8: 연도별 6개가 "YYYY" 오름차순이고 값이 v2.metrics.years와 같다 (2022: −35.72 / −60.64)."""
    years = _result(v2_backtest, "QLD")["analysis"]["years"]
    assert list(years) == list(METRICS["years"])
    for year, want in METRICS["years"].items():
        assert years[year]["return_pct"] == pytest.approx(want["return_pct"], abs=0.01), year
        if want["price_change_pct"] is None:
            assert years[year]["price_change_pct"] is None, year
        else:
            change = pytest.approx(want["price_change_pct"], abs=0.01)
            assert years[year]["price_change_pct"] == change, year


def test_backtest_v2_reference_case_analysis_months_match_v2_metrics(
    v2_backtest: dict[str, Any],
) -> None:
    """9-3, 9-8: 월 수익률(%)이 "YYYY-MM" 오름차순으로 59개, 오른 달 36개, 최고 2026-04 +30.35,
    최저 2022-12 −22.33. v2.metrics.months는 요약이라 응답에서 요약을 만들어 비교한다."""
    months = _result(v2_backtest, "QLD")["analysis"]["months"]
    want = METRICS["months"]
    assert list(months) == sorted(months)
    assert len(months) == want["count"]
    assert sum(1 for pct in months.values() if pct > 0) == want["up"]
    best, worst = max(months, key=months.__getitem__), min(months, key=months.__getitem__)
    assert (best, worst) == (want["best"]["month"], want["worst"]["month"])
    assert months[best] == pytest.approx(want["best"]["return_pct"], abs=0.01)
    assert months[worst] == pytest.approx(want["worst"]["return_pct"], abs=0.01)


def test_backtest_v2_reference_case_analysis_buy_counts_match_v2_metrics(
    v2_backtest: dict[str, Any],
) -> None:
    """9-1, 9-8: 매수 60번 중 지금 가격보다 싸게 산 51번, 평단가보다 싸게 산 24번.
    매수 가격 목록은 같은 응답의 buys[].price(줄이지 않은 60줄)다."""
    qld = _result(v2_backtest, "QLD")
    assert qld["analysis"]["buys_below_eval_price"] == METRICS["buys_below_eval_price"]
    assert qld["analysis"]["buys_below_avg_cost"] == METRICS["buys_below_avg_cost"]
    assert len(qld["buys"]) == METRICS["buys"]


# 엔진에 넘기는 데이터 (결정 d32)


def test_backtest_month_end_saturday_end_date_keeps_october_from_uncut_data(api: Api) -> None:
    """결정 d32, 9-3: 엔진에 끝날짜로 자르지 않은 전체 데이터를 넘긴다. 끝날짜 10-31(토)이어도 데이터가 그 뒤까지
    있어 10월은 끝난 달이다: 2021-12 ~ 2026-10 59개 (9-8 v2.metrics.months와 같은 수).

    끝날짜로 잘라 넘기면 데이터가 10-30(금)에서 끝나 10월이 빠진다 (MONTH_END_CASES
    "data-1030fri-end-1031sat-skips-oct": 2026-09·58개). 그러면 이 테스트가 깨진다.
    """
    body = _backtest(api.client, end=D32_END.isoformat())
    assert body["errors"] == []
    months = _result(body, "QLD")["analysis"]["months"]
    assert (list(months)[-1], len(months)) == ("2026-10", METRICS["months"]["count"])
    assert (list(months)[-1], len(months)) != (D32_CUT_LAST_MONTH, D32_CUT_COUNT)


# 양도세 어림 (F-20, 계산 규칙 9-5)


def test_backtest_dollar_investment_tax_matches_v2_dollar_tax_and_fetches_usdkrw_once(
    api: Api,
) -> None:
    """9-5, 9-8 달러 양도세 (결정 d25): QQQ 매월 1일 $1,500 달러 투자, 손익 $48,171, 양도세 $10,188,
    세후 손익 $37,982 (±1). 원화가 아닌 종목이 둘이어도 USDKRW=X는 한 번만 받는다."""
    body = _backtest(api.client, symbols=["QQQ", "QLD"], **USD_REQUEST)
    assert body["errors"] == []
    summary = _result(body, "QQQ")["summary"]
    assert summary["profit"] == pytest.approx(DOLLAR_TAX["profit"], abs=1)
    assert summary["tax"] == pytest.approx(DOLLAR_TAX["tax"], abs=1)
    assert summary["profit_after_tax"] == pytest.approx(DOLLAR_TAX["profit_after_tax"], abs=1)
    # 달러 종목을 달러로 샀다: 환율 효과 0, 평균 매수 환율 없음 (9-4, 결정 d25)
    assert summary["fx_effect"] == 0
    assert summary["avg_buy_fx"] is None
    assert _called(api.yahoo) == Counter({"QQQ": 1, "QLD": 1, "USDKRW=X": 1})


def test_backtest_dollar_investment_without_tax_has_null_tax_and_skips_usdkrw(api: Api) -> None:
    """F-20: tax가 꺼져 있으면 tax·profit_after_tax는 null이고, 달러 투자에 USDKRW=X를 부르지 않는다."""
    body = _backtest(api.client, symbols=["QQQ"], tax=False, **USD_REQUEST)
    assert body["errors"] == []
    summary = _result(body, "QQQ")["summary"]
    assert (summary["tax"], summary["profit_after_tax"]) == (None, None)
    assert "USDKRW=X" not in _called(api.yahoo)


def test_backtest_dollar_tax_without_usdkrw_fails_non_krw_symbols_only(api: Api) -> None:
    """결정 d40: 달러 투자 tax에서 USDKRW=X를 받지 못하면 원화가 아닌 종목은 그 종목 오류다 (환율 실패와 같은
    메시지). 한국 종목은 세금이 0이라 양도세 환율이 필요 없어 결과가 나온다. USDKRW=X는 한 번만 부른다."""
    api.yahoo.extra["KRWUSD=X"] = inverted_fx_payload("USDKRW=X", "USD")
    api.yahoo.missing.add("USDKRW=X")
    body = _backtest(api.client, symbols=["QQQ", "QLD", "005930.KS"], **USD_REQUEST)
    assert [r["symbol"] for r in body["results"]] == ["005930.KS"]
    assert body["errors"] == [
        {"symbol": "QQQ", "message": FX_FAILED},
        {"symbol": "QLD", "message": FX_FAILED},
    ]
    samsung = _result(body, "005930.KS")["summary"]
    assert samsung["tax"] == 0
    assert samsung["profit_after_tax"] == samsung["profit"]
    assert list(body["chart"]["series"]) == ["005930.KS"]
    assert _called(api.yahoo)["USDKRW=X"] == 1


def test_backtest_saved_usdkrw_for_tax_marks_stale_only_when_tax_is_on(api: Api) -> None:
    """stale의 "환율"에는 양도세용 USDKRW=X도 들어간다. 달러 종목을 달러로 사면 종목은 새로 받았어도 양도세
    환율이 저장본이면 stale이다. tax가 꺼져 있으면 USDKRW=X를 쓰지 않으니 stale이 아니다.

    이슈 #59: stale_sources는 양도세 환율(tax_fx) 한 줄이고 기준일은 끝날짜 2026-11-24의 값이다 (계산 규칙
    9-8 달러 양도세의 원/달러 환율). tax를 끄면 []다."""
    usd: dict[str, Any] = {"symbols": ["QQQ"], **USD_REQUEST}
    assert _backtest(api.client, **usd)["errors"] == []  # 종목과 USDKRW=X 저장본을 채운다
    api.clock.now += 7 * 3600
    api.yahoo.missing.add("USDKRW=X")
    taxed = _backtest(api.client, **usd)
    assert taxed["errors"] == []
    qqq = _result(taxed, "QQQ")
    assert qqq["stale"] is True
    assert qqq["stale_sources"] == [
        {"symbol": "USDKRW=X", "kind": "tax_fx", "data_through": "2026-11-24"}
    ]
    untaxed = _result(_backtest(api.client, **usd, tax=False), "QQQ")
    assert untaxed["stale"] is False
    assert untaxed["stale_sources"] == []


def test_backtest_korean_stock_with_tax_has_zero_tax(api: Api) -> None:
    """9-5: 한국 종목(005930.KS)을 원화로 사면 양도세 0, 세후 손익 = 손익. 통화가 같아 환율 효과 0,
    평균 매수 환율 null (9-4, 결정 d25). 환율은 받지 않는다."""
    body = _backtest(api.client, symbols=["005930.KS"])
    assert body["errors"] == []
    summary = _result(body, "005930.KS")["summary"]
    assert summary["tax"] == 0
    assert summary["profit_after_tax"] == summary["profit"]
    assert summary["fx_effect"] == 0
    assert summary["avg_buy_fx"] is None
    assert _called(api.yahoo) == Counter({"005930.KS": 1})


def test_backtest_krw_with_tax_fetches_each_symbol_and_usdkrw_once(api: Api) -> None:
    """원화 투자는 양도세에 환율을 따로 받지 않는다 (tax_fx 1). 변환 환율 USDKRW=X는 종목끼리 나눠 한 번,
    Yahoo 동시 요청은 2개 이하."""
    body = _backtest(api.client, symbols=["QQQ", "QLD"])
    assert body["errors"] == []
    assert _called(api.yahoo) == Counter({"QQQ": 1, "QLD": 1, "USDKRW=X": 1})
    assert api.yahoo.max_in_flight <= 2


def test_backtest_tax_flag_changes_only_tax_fields(api: Api) -> None:
    """F-20: tax는 summary의 tax·profit_after_tax만 바꾼다 (켜면 값, 끄면 null). 나머지 지표·분석·그래프·
    매수 내역은 같다."""
    on, off = _backtest(api.client), _backtest(api.client, tax=False)
    assert (on["params"]["tax"], off["params"]["tax"]) == (True, False)
    result_on, result_off = _result(on, "QLD"), _result(off, "QLD")
    summary_on, summary_off = result_on.pop("summary"), result_off.pop("summary")
    assert summary_on["tax"] == pytest.approx(METRICS["tax"], abs=1)
    assert summary_on["profit_after_tax"] == pytest.approx(METRICS["profit_after_tax"], abs=1)
    assert (summary_off["tax"], summary_off["profit_after_tax"]) == (None, None)

    def without_tax(summary: dict[str, Any]) -> dict[str, Any]:
        return {k: v for k, v in summary.items() if k not in TAX_FIELDS}

    assert without_tax(summary_on) == without_tax(summary_off)
    assert result_on == result_off
    assert on["chart"] == off["chart"]


def test_backtest_without_tax_field_defaults_to_false(api: Api) -> None:
    """tax를 빼면 false다: params에 false를 채우고 세금 두 필드는 null이다. 기존 요청(EXAMPLE)이 그대로 돈다."""
    response = _post(api.client)
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["params"]["tax"] is False
    for result in body["results"]:
        summary = result["summary"]
        assert (summary["tax"], summary["profit_after_tax"]) == (None, None), result["symbol"]


def test_backtest_non_boolean_tax_returns_422_with_korean_message(api: Api) -> None:
    """tax는 true 또는 false다. 아니면 422, 항목 tax에 한국어 메시지, Yahoo는 부르지 않는다."""
    response = _post(api.client, tax="maybe")
    assert response.status_code == 422, response.text
    details = response.json()["detail"]
    assert any(d["field"] == "tax" and "양도세" in d["message"] for d in details), details
    assert api.yahoo.calls == []


# 낙폭 그래프 (F-13, 계산 규칙 9-1)


def test_backtest_v2_reference_case_drawdown_series_bottoms_at_max_drawdown_and_ends_at_from_peak(
    v2_backtest: dict[str, Any],
) -> None:
    """chart.series.QLD.drawdown은 그날 평가금 낙폭(%)이다. 1,250일을 1,000점 이하로 줄여도 가장 낮은 점이
    summary.max_drawdown과 같은 날(2026-11-20)·같은 값(−42.2)이고, 마지막 값은 from_peak_pct(−34.11)다."""
    body = v2_backtest
    chart, summary = body["chart"], _result(body, "QLD")["summary"]
    assert chart["total_days"] == METRICS["trading_days"]
    assert len(chart["dates"]) <= MAX_CHART_POINTS
    drawdown = chart["series"]["QLD"]["drawdown"]
    assert len(drawdown) == len(chart["dates"])
    assert None not in drawdown  # 종목 하나라 날짜축이 첫 매수일부터다
    assert METRICS["max_drawdown"]["date"] in chart["dates"]
    lowest = min(drawdown)
    assert lowest == pytest.approx(METRICS["max_drawdown"]["pct"], abs=0.01)
    assert chart["dates"][drawdown.index(lowest)] == METRICS["max_drawdown"]["date"]
    assert lowest == summary["max_drawdown"]["pct"]
    assert drawdown[-1] == pytest.approx(V2_FROM_PEAK_PCT, abs=0.01)
    assert drawdown[-1] == summary["from_peak_pct"]


def test_backtest_late_symbol_drawdown_is_null_only_before_first_buy(api: Api) -> None:
    """chart.series 값은 그 종목 첫 매수 전 날짜에서 null이다 (상세 설계 4절). QQQ 데이터가 2023-03부터면
    QLD와 섞은 그래프에서 QQQ drawdown은 첫 매수일 전 날짜에서만 null이고 QLD에는 null이 없다."""
    api.yahoo.extra["QQQ"] = payload_from("QQQ", LATE_FIRST_DAY)
    body = _backtest(api.client, symbols=["QQQ", "QLD"])
    assert body["errors"] == []
    first_buy = _result(body, "QQQ")["summary"]["first_buy"]
    assert first_buy >= LATE_FIRST_DAY.isoformat()
    dates, series = body["chart"]["dates"], body["chart"]["series"]
    assert any(
        d < first_buy for d in dates
    )  # 이 테스트가 가려내는지: 첫 매수 전 날짜가 그래프에 있다
    assert len(series["QQQ"]["drawdown"]) == len(dates)
    assert [v is None for v in series["QQQ"]["drawdown"]] == [d < first_buy for d in dates]
    assert None not in series["QLD"]["drawdown"]


def test_backtest_late_symbol_first_year_has_null_price_change(api: Api) -> None:
    """9-2, 결정 d25: 전해 데이터가 없으면(2023-03부터 데이터) 그해 주가 등락은 null, 다음 해는 값이 있다."""
    api.yahoo.extra["QQQ"] = payload_from("QQQ", LATE_FIRST_DAY)
    years = _result(_backtest(api.client, symbols=["QQQ"]), "QQQ")["analysis"]["years"]
    first_year = str(LATE_FIRST_DAY.year)
    assert next(iter(years)) == first_year
    assert years[first_year]["price_change_pct"] is None
    assert years[str(LATE_FIRST_DAY.year + 1)]["price_change_pct"] is not None


# 속도


@pytest.mark.parametrize("rule", ["none", "switch"], ids=["none", "switch"])
def test_backtest_four_symbols_five_years_daily_with_tax_from_saved_data_within_one_second(
    api: Api, rule: str
) -> None:
    """비기능 "속도" (이슈 #35·#36·#101): 저장본으로 4종목 5년 매일 10만원, 원화, 양도세 켬 요청 하나가 1초 안.
    매수 규칙은 기본(none)과 레버리지 전환(switch, 기준 종목 QQQ) 둘 다 잰다.

    v2 지표·분석·낙폭 열과 데이터 점검(checks)을 다 담은 응답을 잰다. 첫 요청은 저장본을 채우고 첫 호출 준비를
    떠맡으므로 재지 않고, client.post 앞뒤만 잰다. fixture에 SOXX가 없어 재는 요청도 SOXL의 기초 ETF SOXX를 다시
    부르고 404를 받는다 (못 받은 코드는 저장본이 없다, 결정 d98 4). 그 밖에는 Yahoo를 부르지 않는다.
    """
    request = {
        **EXAMPLE,
        "symbols": SPEED_SYMBOLS,
        "freq": DAILY_CASE["freq"],
        "anchor": DAILY_CASE["anchor"],
        "amount": DAILY_CASE["amount"],
        "tax": True,
        "rule": rule,
    }
    first = api.client.post("/api/backtest", json=request)  # 저장본을 채운다. 재지 않는다
    assert first.status_code == 200, first.text
    assert first.json()["errors"] == []
    calls = len(api.yahoo.calls)
    started = time.perf_counter()
    response = api.client.post("/api/backtest", json=request)
    elapsed = time.perf_counter() - started
    assert response.status_code == 200, response.text
    body = response.json()
    assert [r["symbol"] for r in body["results"]] == SPEED_SYMBOLS
    # 잰 응답이 이슈 #35에서 더한 값을 다 담았는지: v1 응답만 재면 기준보다 가볍다
    for result in body["results"]:
        assert "analysis" in result, result["symbol"]
        assert result["summary"].get("tax") is not None, result["symbol"]
        assert result["daily"] is None, result[
            "symbol"
        ]  # include_daily를 보내지 않으면 꺼진 응답을 잰다
        if rule == "switch":  # 잰 응답이 레버리지 전환으로 계산한 것인지
            assert result["switch_ref"] is not None, result["symbol"]
    for symbol, series in body["chart"]["series"].items():
        assert "drawdown" in series, symbol
    # 잰 응답이 이슈 #101의 점검을 담았는지: SOXL은 기초 ETF SOXX를 못 받아 못 맞춤이 맨 앞이고, 그 뒤 QLD·TQQQ
    # 교차 확인 16개가 최근 날짜부터 종목 순서다 (8-4). 그날 등락은 4종목 모두 종목 순서다
    checks = body["checks"]
    assert checks["items"][0] == SOXL_BASE_MISSING
    assert _check_keys(checks)[1:] == [
        ("cross_check", symbol, day) for day in CHECK_DAYS for symbol in ("QLD", "TQQQ")
    ]
    assert list(checks["moves"]["2026-11-20"].items()) == list(MOVES_2026_11_20.items())
    checks_bytes = len(json.dumps(checks, ensure_ascii=False, separators=(",", ":")).encode())
    assert checks_bytes < CHECKS_MAX_BYTES, checks_bytes
    assert len(response.content) == pytest.approx(SPEED_RESPONSE_BYTES, rel=0.05)
    measured_calls = Counter(path.rsplit("/", 1)[-1] for path in api.yahoo.calls[calls:])
    assert measured_calls == Counter({"SOXX": 1})  # SOXX 한 번 말고는 저장본만 썼다
    assert elapsed < BACKTEST_SPEED_LIMIT_S, f"{elapsed:.2f}s"


# ---------- POST /api/backtest 매수 규칙 (F-17, 계산 규칙 9-6, 이슈 #36) ----------

# F-17 매수 규칙 4개: 9-8 전략 표에서 일시금(전략 비교 전용)을 뺀 것
BACKTEST_RULES = [rule for rule in V2["strategies"] if rule != "lump_sum"]
CHOSEN_RULES = [rule for rule in BACKTEST_RULES if rule != "none"]  # 9-6 규칙 매수로 계산한다
NON_SWITCH_RULES = [rule for rule in BACKTEST_RULES if rule != "switch"]  # 기준 종목을 받지 않는다
# 9-8 끝날짜는 7절과 같아 평가 환율도 같다 (1,344.16원). 남은 현금(원) 기준값을 종목 통화로 바꿀 때 쓴다
V2_EVAL_FX = _v1_result("monthly1-krw2m", "QLD")["eval_fx"]
# 기준 종목의 기준일(data_through, 이슈 #59): 9-8 끝날짜 2026-11-24 당일 또는 그 이전 마지막 거래일. 평가 가격이
# 2026-11-23 종가인 것과 같다 (계산 규칙 7절)
REF_THROUGH = "2026-11-23"
SAME_DAY_QQQ = {
    "symbol": V2["switch_ref"],
    "basis": "same_day",
    "stale": False,
    "data_through": REF_THROUGH,
}
PREVIOUS_DAY_QQQ = {
    "symbol": V2["switch_ref"],
    "basis": "previous_day",
    "stale": False,
    "data_through": REF_THROUGH,
}
REF_QQQ_FAILED = "기준 종목 QQQ를 받지 못해 계산하지 못했습니다."


def _rest_rows(result: dict[str, Any]) -> int:
    """레버리지 전환에서 쉰 매수일(qty 0) 줄 수."""
    return sum(1 for row in result["buys"] if row["qty"] == 0)


def _count_get_series(api: Api, monkeypatch: pytest.MonkeyPatch) -> Counter[str]:
    """market.get_series 호출을 종목별로 센다. 성공한 두 번째 호출은 저장본에서 나와 Yahoo 호출 수로는
    가려내지 못해서 래퍼로 센다 (설계 메모)."""
    market = api.client.app.state.market  # type: ignore[attr-defined]
    original = market.get_series
    counts: Counter[str] = Counter()

    async def counting(symbol: str) -> PriceHistory:
        counts[symbol] += 1
        history: PriceHistory = await original(symbol)
        return history

    monkeypatch.setattr(market, "get_series", counting)
    return counts


# 요청 모양 (schemas)


def test_backtest_rule_type_is_engine_rules_without_lump_sum() -> None:
    """F-17: 매수 규칙은 none·ma_dip·ma_hot·switch다. engine.RULES에서 lump_sum만 뺀 것과 같은 순서다."""
    assert get_args(schemas.BacktestRule) == tuple(r for r in engine.RULES if r != "lump_sum")
    assert list(get_args(schemas.BacktestRule)) == BACKTEST_RULES


def test_backtest_request_without_rule_fields_fills_none_200_qqq() -> None:
    """rule·ma_days·switch_ref를 빼면 기본값 none, 200, QQQ다 (F-15·F-17). 기존 요청이 그대로 돈다."""
    request = schemas.BacktestRequest.model_validate(V2_BACKTEST)
    assert (request.rule, request.ma_days, request.switch_ref) == ("none", 200, "QQQ")


def test_backtest_request_lowercase_switch_ref_is_uppercased() -> None:
    request = schemas.BacktestRequest.model_validate({**V2_BACKTEST, "switch_ref": " qqq "})
    assert request.switch_ref == "QQQ"


@pytest.mark.parametrize("ma_days", [20, 60, 120, 200], ids=["ma20", "ma60", "ma120", "ma200"])
def test_backtest_request_allowed_ma_days_is_kept(ma_days: int) -> None:
    """F-15: 이평선은 20·60·120·200일 중 하나. 화면은 200만 보내지만 API는 다 받는다 (결정 d43)."""
    request = schemas.BacktestRequest.model_validate({**V2_BACKTEST, "ma_days": ma_days})
    assert request.ma_days == ma_days


# 9-8 기준값


@pytest.mark.parametrize("rule", BACKTEST_RULES, ids=BACKTEST_RULES)
def test_backtest_rule_reference_case_summary_matches_v2_strategies(api: Api, rule: str) -> None:
    """9-8 조건에 rule을 주면 summary가 전략 표 그 줄과 같다 (금액 ±1원, % ±0.01%p, 평단가 ±0.01).

    남은 현금은 종목 통화(달러 2자리)로 온다. 원화 기준값을 평가 환율로 나눠 ±0.01달러로 본다. 달러 2자리에
    평가 환율을 곱해 원화로 비교하면 ma_dip이 약 4원 어긋난다 (설계 메모).
    """
    body = _backtest(api.client, rule=rule)
    assert body["errors"] == []
    assert body["params"]["rule"] == rule
    qld = _result(body, "QLD")
    summary, want = qld["summary"], V2["strategies"][rule]
    assert summary["value"] == pytest.approx(want["value"], abs=1)
    assert summary["return_pct"] == pytest.approx(want["return_pct"], abs=0.01)
    assert summary["xirr_pct"] == pytest.approx(want["xirr_pct"], abs=0.01)
    assert summary["avg_cost_asset"] == pytest.approx(want["avg_cost_asset"], abs=0.01)
    assert summary["worst"]["return_pct"] == pytest.approx(want["worst_return_pct"], abs=0.01)
    leftover_asset = want["leftover_cash_invest"] / V2_EVAL_FX
    assert summary["leftover_cash"] == pytest.approx(leftover_asset, abs=0.01)
    assert summary["invested"] == pytest.approx(V2_INVESTED, abs=1)
    assert summary["buys"] == len(qld["buys"]) == METRICS["buys"]


@pytest.mark.parametrize("rule", BACKTEST_RULES, ids=BACKTEST_RULES)
def test_backtest_rule_fx_effect_and_avg_buy_fx_match_v2_metrics(api: Api, rule: str) -> None:
    """9-4: 환율 효과 −746,367원, 평균 매수 환율 1,352.57원은 매수 방식과 상관없다. 주가 효과 + 환율 효과는
    그 규칙의 손익이다."""
    summary = _result(_backtest(api.client, rule=rule), "QLD")["summary"]
    # 이 테스트가 가려내는지: 그 규칙으로 계산한 결과다 (환율 효과만으로는 규칙을 무시해도 같다)
    assert summary["value"] == pytest.approx(V2["strategies"][rule]["value"], abs=1)
    assert summary["fx_effect"] == pytest.approx(METRICS["fx_effect"], abs=1)
    assert summary["avg_buy_fx"] == pytest.approx(METRICS["avg_buy_fx"], abs=0.01)
    assert summary["price_effect"] + summary["fx_effect"] == pytest.approx(summary["profit"], abs=1)


@pytest.mark.parametrize("rule", CHOSEN_RULES, ids=CHOSEN_RULES)
def test_backtest_rule_avg_cost_invest_is_null_in_summary_and_buys(api: Api, rule: str) -> None:
    """결정 d39: 규칙 매수 결과에는 평단가(투자 통화)가 없다. summary와 buys 모두 null."""
    qld = _result(_backtest(api.client, rule=rule), "QLD")
    assert qld["summary"]["avg_cost_invest"] is None
    assert [row["avg_cost_invest"] for row in qld["buys"]] == [None] * len(qld["buys"])


def test_backtest_switch_buys_keep_rest_days_with_zero_qty_and_same_day_reference(
    api: Api,
) -> None:
    """레버리지 전환: buys는 매수일마다 60줄이고 쉰 날 15줄은 qty 0 (v2.strategies.switch.rule_days).
    QLD와 QQQ는 둘 다 America/New_York이라 매수일 종가를 본다. 기준 종목은 환율 없이 한 번 받는다."""
    body = _backtest(api.client, rule="switch")
    assert body["errors"] == []
    qld = _result(body, "QLD")
    assert len(qld["buys"]) == METRICS["buys"]
    assert _rest_rows(qld) == V2["strategies"]["switch"]["rule_days"]
    assert qld["switch_ref"] == SAME_DAY_QQQ
    assert _called(api.yahoo) == Counter({"QLD": 1, "USDKRW=X": 1, "QQQ": 1})


def test_backtest_switch_cross_exchange_matches_v2_and_uses_previous_day(api: Api) -> None:
    """9-8 다른 거래소 레버리지 전환 (결정 d29): 005930.KS, 원화. 평가금 298,106,846원, +148.42%,
    XIRR 37.64%, 평단가 76,241.12원, 쉰 매수일 14줄, 기준 종목은 전날 종가로 본다."""
    body = _backtest(api.client, symbols=["005930.KS"], rule="switch")
    assert body["errors"] == []
    samsung = _result(body, "005930.KS")
    summary, want = samsung["summary"], V2["switch_cross_exchange"]
    assert summary["value"] == pytest.approx(want["value"], abs=1)
    assert summary["return_pct"] == pytest.approx(want["return_pct"], abs=0.01)
    assert summary["xirr_pct"] == pytest.approx(want["xirr_pct"], abs=0.01)
    assert summary["avg_cost_asset"] == pytest.approx(want["avg_cost_asset"], abs=0.01)
    assert summary["worst"]["return_pct"] == pytest.approx(want["worst_return_pct"], abs=0.01)
    assert summary["leftover_cash"] == pytest.approx(want["leftover_cash_invest"], abs=1)
    assert _rest_rows(samsung) == want["rule_days"]
    assert samsung["switch_ref"] == PREVIOUS_DAY_QQQ
    assert _called(api.yahoo) == Counter({"005930.KS": 1, "QQQ": 1})


# 요청 값이 엔진까지 가는지


def test_backtest_rule_none_response_equals_response_without_rule(api: Api) -> None:
    """rule을 빼면 none이다: 응답 전체가 같고, params에 기본값(none, 200, QQQ)을 채운다. none은 지금처럼
    simulate로 계산하므로 원화 평단가가 있고 switch_ref는 null이다."""
    without = _backtest(api.client, symbols=["QQQ", "QLD"])
    with_none = _backtest(api.client, symbols=["QQQ", "QLD"], rule="none")
    assert with_none == without
    params = with_none["params"]
    assert (params["rule"], params["ma_days"], params["switch_ref"]) == ("none", 200, "QQQ")
    for result in with_none["results"]:
        assert result["switch_ref"] is None, result["symbol"]
        assert result["summary"]["avg_cost_invest"] is not None, result["symbol"]


def test_backtest_ma_dip_whole_shares_flag_keeps_values(api: Api) -> None:
    """9-6, 결정 d28: 규칙 매수는 소수점 매수로 계산하므로 fractional=false여도 결과가 true일 때와 같다."""
    fractional = _backtest(api.client, rule="ma_dip")
    whole = _backtest(api.client, rule="ma_dip", fractional=False)
    assert whole["params"]["fractional"] is False
    summary = _result(whole, "QLD")["summary"]
    assert summary["value"] == pytest.approx(V2["strategies"]["ma_dip"]["value"], abs=1)
    assert whole["results"] == fractional["results"]
    assert whole["chart"] == fractional["chart"]


def test_backtest_ma_days_reaches_engine(api: Api) -> None:
    """F-15: 고른 이평선 기간으로 계산한다. 200일은 9-8 기준값, 20일은 엔진을 ma_days=20으로 부른 값과 같고
    (공식은 다시 만들지 않는다) 둘이 다르다."""
    short = _result(_backtest(api.client, rule="ma_dip", ma_days=20), "QLD")["summary"]
    long = _result(_backtest(api.client, rule="ma_dip", ma_days=200), "QLD")["summary"]
    assert long["value"] == pytest.approx(V2["strategies"]["ma_dip"]["value"], abs=1)
    params = engine.Params(
        start=date.fromisoformat(V2_BACKTEST["start"]),
        end=date.fromisoformat(V2_BACKTEST["end"]),
        freq=V2_BACKTEST["freq"],
        anchor=V2_BACKTEST["anchor"],
        amount=V2_BACKTEST["amount"],
        currency=V2_BACKTEST["currency"],
    )
    asset, fx = load_series("QLD"), load_series("USDKRW=X")
    want = engine.simulate_rule(asset, fx, None, params, "ma_dip", ma_days=20)
    assert short["value"] == pytest.approx(want.value, abs=1)
    assert short["value"] != pytest.approx(long["value"], abs=1)


@pytest.mark.parametrize("rule", NON_SWITCH_RULES, ids=NON_SWITCH_RULES)
def test_backtest_non_switch_rule_ignores_unknown_switch_ref(api: Api, rule: str) -> None:
    """기준 종목은 switch일 때만 받는다. 다른 규칙에 없는 switch_ref(ZZZZ)를 줘도 부르지 않고 오류도 없으며
    switch_ref는 null이다. QQQ는 QLD의 기초 ETF라 데이터 점검에 쓰려고 한 번 받는다 (결정 d98 4, 이슈 #101)."""
    body = _backtest(api.client, rule=rule, switch_ref="ZZZZ")
    assert body["errors"] == []
    qld = _result(body, "QLD")
    assert qld["switch_ref"] is None
    assert qld["summary"]["value"] == pytest.approx(V2["strategies"][rule]["value"], abs=1)
    assert _called(api.yahoo) == Counter({"QLD": 1, "USDKRW=X": 1, "QQQ": 1})


# 호출 횟수


@pytest.mark.parametrize(
    ("symbols", "want"),
    [
        (["QQQ", "QLD", "TQQQ"], Counter({"QQQ": 1, "QLD": 1, "TQQQ": 1, "USDKRW=X": 1})),
        (["QLD", "TQQQ"], Counter({"QLD": 1, "TQQQ": 1, "USDKRW=X": 1, "QQQ": 1})),
    ],
    ids=["reference-among-symbols", "reference-not-among-symbols"],
)
def test_backtest_switch_gets_reference_series_once(
    api: Api, monkeypatch: pytest.MonkeyPatch, symbols: list[str], want: Counter[str]
) -> None:
    """기준 종목은 요청 하나에 한 번만 받는다. 요청 종목과 같으면 그 데이터를 쓰고, 종목이 여럿이어도 한 번."""
    counts = _count_get_series(api, monkeypatch)
    body = _backtest(api.client, symbols=symbols, rule="switch", switch_ref="QQQ")
    assert body["errors"] == []
    assert counts == want
    assert [r["switch_ref"] for r in body["results"]] == [SAME_DAY_QQQ] * len(symbols)


# 실패 경로


@pytest.mark.parametrize(
    ("missing", "switch_ref", "message"),
    [
        ("QQQ", "QQQ", REF_QQQ_FAILED),
        (None, "ZZZZ", "기준 종목 ZZZZ를 받지 못해 계산하지 못했습니다."),
    ],
    ids=["qqq-not-found", "unknown-code"],
)
def test_backtest_switch_reference_failure_fails_each_symbol(
    api: Api, missing: str | None, switch_ref: str, message: str
) -> None:
    """기준 종목을 받지 못하면 200이고, 결과 전체가 그 규칙이라 종목마다 errors에 담는다 (환율 실패와 같은
    처리). results와 그래프는 비고, 기준 종목은 한 번만 부른다."""
    if missing is not None:
        api.yahoo.missing.add(missing)
    body = _backtest(api.client, symbols=["QLD", "TQQQ"], rule="switch", switch_ref=switch_ref)
    assert body["results"] == []
    assert body["errors"] == [
        {"symbol": "QLD", "message": message},
        {"symbol": "TQQQ", "message": message},
    ]
    assert body["chart"]["series"] == {}
    assert _called(api.yahoo)[switch_ref] == 1


def test_backtest_switch_failing_symbol_keeps_own_error_over_reference_error(api: Api) -> None:
    """종목과 기준 종목이 모두 실패하면 그 종목은 자기 오류 한 줄이다 (설계 메모 표)."""
    body = _backtest(api.client, symbols=["QLD", "XXXX"], rule="switch", switch_ref="ZZZZ")
    assert body["results"] == []
    assert body["errors"] == [
        {"symbol": "QLD", "message": "기준 종목 ZZZZ를 받지 못해 계산하지 못했습니다."},
        {"symbol": "XXXX", "message": "'XXXX' 종목을 찾을 수 없습니다."},
    ]


def test_backtest_switch_missing_reference_symbol_reports_own_and_reference_errors(
    api: Api,
) -> None:
    """기준 종목이 요청 종목이면서 없으면 그 종목은 자기 문구, 다른 종목은 기준 종목 문구다. 한 번만 부른다."""
    api.yahoo.missing.add("QQQ")
    body = _backtest(api.client, symbols=["QQQ", "QLD"], rule="switch")
    assert body["results"] == []
    assert body["errors"] == [
        {"symbol": "QQQ", "message": "'QQQ' 종목을 찾을 수 없습니다."},
        {"symbol": "QLD", "message": REF_QQQ_FAILED},
    ]
    assert _called(api.yahoo)["QQQ"] == 1


def test_backtest_switch_reference_symbol_fx_failure_keeps_other_symbol(api: Api) -> None:
    """기준 종목이 요청 종목이고 그 종목의 환율만 실패하면, 그 종목은 환율 문구이고 다른 종목은 받은 기준 종목
    데이터로 계산한다. 005930.KS는 9-8 다른 거래소 레버리지 전환 값이다."""
    api.yahoo.missing.add("USDKRW=X")
    body = _backtest(api.client, symbols=["QQQ", "005930.KS"], rule="switch")
    assert body["errors"] == [{"symbol": "QQQ", "message": FX_FAILED}]
    samsung = _result(body, "005930.KS")
    want = V2["switch_cross_exchange"]
    assert samsung["summary"]["value"] == pytest.approx(want["value"], abs=1)
    assert samsung["switch_ref"] == PREVIOUS_DAY_QQQ
    assert _called(api.yahoo)["QQQ"] == 1


def test_backtest_switch_stale_reference_only_marks_switch_ref(api: Api) -> None:
    """기준 종목만 저장본이면 switch_ref.stale만 true다. 종목·환율은 새로 받았으니 results[].stale은 false
    (/api/strategy와 같다). 값은 9-8 레버리지 전환 그대로다.

    이슈 #59: 기준 종목은 stale_sources에 넣지 않아 []이고, switch_ref에 기준일 2026-11-23이 있다."""
    assert _backtest(api.client, rule="switch")["errors"] == []  # 저장본을 채운다
    api.clock.now += 7 * 3600
    api.yahoo.missing.add("QQQ")
    body = _backtest(api.client, rule="switch")
    assert body["errors"] == []
    qld = _result(body, "QLD")
    assert qld["stale"] is False
    assert qld["stale_sources"] == []
    assert qld["switch_ref"] == {
        "symbol": "QQQ",
        "basis": "same_day",
        "stale": True,
        "data_through": "2026-11-23",
    }
    assert qld["summary"]["value"] == pytest.approx(V2["strategies"]["switch"]["value"], abs=1)


# ---------- 저장본 출처 stale_sources와 기준 종목 기준일 (F-10, F-17, 이슈 #59) ----------

# 새로 받으면 stale_sources가 비는 조건. 9-8 조건(양도세 켬)에 종목·통화·매수 규칙만 바꾼다
FRESH_CASES: dict[str, dict[str, Any]] = {
    "krw-qld-tax": {},  # 9-8 조건 그대로: 매수·평가 환율(fx)을 쓴다
    "krw-three-symbols": {"symbols": ["QQQ", "QLD", "005930.KS"]},  # 환율이 필요 없는 종목도 섞는다
    "usd-qqq-tax": {"symbols": ["QQQ"], **USD_REQUEST},  # 양도세 환율(tax_fx)을 쓴다
    "krw-qld-switch": {"rule": "switch"},  # 기준 종목을 쓴다
}


def _switch_ref_of(api: Api, endpoint: str, **changes: Any) -> dict[str, Any]:
    """9-8 조건을 레버리지 전환으로 /api/backtest 또는 /api/strategy에 보내 QLD의 switch_ref를 돌려준다."""
    if endpoint == "backtest":
        body = _backtest(api.client, rule="switch", **changes)
        assert body["errors"] == []
        backtest_ref: dict[str, Any] = _result(body, "QLD")["switch_ref"]
        return backtest_ref
    body = _strategy(api.client, **changes)
    assert body["errors"] == []
    strategy_ref: dict[str, Any] = body["result"]["switch_ref"]
    return strategy_ref


def test_stale_kind_is_price_fx_tax_fx_in_order() -> None:
    """stale_sources의 kind는 종목 주가, 매수·평가 환율, 양도세 환율이고 줄 순서도 이 순서다 (설계 메모)."""
    assert get_args(schemas.StaleKind) == ("price", "fx", "tax_fx")


@pytest.mark.parametrize("changes", list(FRESH_CASES.values()), ids=list(FRESH_CASES))
def test_backtest_fresh_data_has_empty_stale_sources(api: Api, changes: dict[str, Any]) -> None:
    """모두 새로 받으면 모든 결과의 stale_sources는 []이고 stale은 false다 (stale은 stale_sources가 비어 있지
    않은 것과 같다)."""
    body = _backtest(api.client, **changes)
    assert body["errors"] == []
    assert body["results"]
    for result in body["results"]:
        assert result["stale_sources"] == [], result["symbol"]
        assert result["stale"] is False, result["symbol"]


def test_backtest_krw_qld_with_saved_usdkrw_lists_only_fx_source(api: Api) -> None:
    """원화 투자 9-8 QLD에서 USDKRW=X만 저장본이면 stale_sources는 매수·평가 환율(fx) 한 줄이다. 종목은 새로
    받아 price 줄이 없고, 원화 투자라 양도세 환율(tax_fx)은 따로 없다. 기준일은 평가 환율 날 11-24 (7절)."""
    assert _backtest(api.client)["errors"] == []  # 종목과 USDKRW=X 저장본을 채운다
    api.clock.now += 7 * 3600
    api.yahoo.missing.add("USDKRW=X")
    body = _backtest(api.client)
    assert body["errors"] == []
    qld = _result(body, "QLD")
    assert qld["stale"] is True
    assert qld["stale_sources"] == [
        {"symbol": "USDKRW=X", "kind": "fx", "data_through": "2026-11-24"}
    ]


def test_backtest_usd_qqq_tax_all_saved_lists_price_before_tax_fx(api: Api) -> None:
    """줄 순서는 price, fx, tax_fx다. 달러로 QQQ를 사고 양도세를 켠 채 Yahoo가 모두 실패하면 종목 주가 다음에
    양도세 환율이 온다. 달러 종목을 달러로 사서 fx 줄은 없다."""
    usd: dict[str, Any] = {"symbols": ["QQQ"], **USD_REQUEST}
    assert _backtest(api.client, **usd)["errors"] == []
    api.clock.now += 7 * 3600
    api.yahoo.fail = True
    body = _backtest(api.client, **usd)
    assert body["errors"] == []
    qqq = _result(body, "QQQ")
    assert qqq["stale"] is True
    assert qqq["stale_sources"] == [
        {"symbol": "QQQ", "kind": "price", "data_through": "2026-11-23"},
        {"symbol": "USDKRW=X", "kind": "tax_fx", "data_through": "2026-11-24"},
    ]


def test_backtest_switch_stale_reference_among_symbols_lists_only_own_price(api: Api) -> None:
    """기준 종목은 stale_sources에 넣지 않는다 (switch_ref에 따로 있다). QQQ가 요청 종목이면서 기준 종목이고
    저장본이면 QQQ 결과에는 자기 주가(price) 한 줄만 있고 QLD 결과는 []다. switch_ref는 둘 다 저장본이다."""
    request: dict[str, Any] = {"symbols": ["QQQ", "QLD"], "rule": "switch"}
    assert _backtest(api.client, **request)["errors"] == []  # 저장본을 채운다
    api.clock.now += 7 * 3600
    api.yahoo.missing.add("QQQ")
    body = _backtest(api.client, **request)
    assert body["errors"] == []
    qqq, qld = _result(body, "QQQ"), _result(body, "QLD")
    assert qqq["stale_sources"] == [
        {"symbol": "QQQ", "kind": "price", "data_through": "2026-11-23"}
    ]
    assert qld["stale_sources"] == []
    assert (qqq["stale"], qld["stale"]) == (True, False)
    assert qqq["switch_ref"] == qld["switch_ref"] == {**SAME_DAY_QQQ, "stale": True}


@pytest.mark.parametrize(
    ("endpoint", "end", "want"),
    [
        ("backtest", V2["period"][1], REF_THROUGH),
        ("strategy", V2["period"][1], REF_THROUGH),
        ("backtest", "2024-12-31", "2024-12-31"),
        ("strategy", "2024-12-31", "2024-12-31"),
    ],
    ids=[
        "backtest-v2-end",
        "strategy-v2-end",
        "backtest-end-2024-12-31",
        "strategy-end-2024-12-31",
    ],
)
def test_switch_ref_data_through_is_last_trading_day_on_or_before_end(
    api: Api, endpoint: str, end: str, want: str
) -> None:
    """switch_ref.data_through는 기준 종목의 끝날짜 당일 또는 그 이전 마지막 거래일이다. 저장본 마지막 날
    (2026-11-23)을 그대로 적지 않는다. 같은 모델(SwitchRefOut)이라 두 API 모두에 붙는다 (이슈 #59 (라))."""
    ref = _switch_ref_of(api, endpoint, end=end)
    assert ref == {"symbol": "QQQ", "basis": "same_day", "stale": False, "data_through": want}


# ---------- 매수 내역 두 열, 산 매수만 세는 싸게 산 횟수, 날마다 평가금 (F-14·F-16, 이슈 #62) ----------

# 9-8 매수 내역 1·14·60회(buys[0]·[13]·[59])의 그날 수익률·이 회차 지금 (결정 d59). 날짜 키 순서가 회차 순서다
BUY_ROWS: dict[str, dict[str, float]] = V2["buy_rows"]
BUY_ROW_INDEXES = (0, 13, 59)
# 9-8 매수 규칙 결과의 산 횟수(qty > 0인 줄 수)와 싸게 산 횟수 (결정 d58)
RULE_BOUGHT: dict[str, dict[str, int]] = V2["rule_bought"]
# 상세 설계 4절 buys 예의 키
BUY_KEYS = {
    "date",
    "price",
    "fx",
    "qty",
    "cum_qty",
    "avg_cost_asset",
    "avg_cost_invest",
    "invested",
    "return_pct",
    "lot_return_pct",
}
# 상세 설계 4절 daily 모양 (결정 d60)
DAILY_KEYS = {"dates", "value", "invested", "return_pct"}
V2_DATA_THROUGH = "2026-11-23"  # 7절: 9-8 끝날짜 2026-11-24의 평가 가격은 2026-11-23 종가
# 7절 매일 10만원 사례의 주기·금액. 9-8 기간에 넣으면 마지막 거래일 2026-11-23이 매수일이다
DAILY_REQUEST: dict[str, Any] = {
    "freq": DAILY_CASE["freq"],
    "anchor": DAILY_CASE["anchor"],
    "amount": DAILY_CASE["amount"],
}


def _without_daily(body: dict[str, Any]) -> dict[str, Any]:
    """응답에서 params와 results[].daily를 뺀 나머지. include_daily가 다른 두 응답을 비교할 때 쓴다."""
    rest = {key: value for key, value in body.items() if key != "params"}
    rest["results"] = [
        {key: value for key, value in result.items() if key != "daily"}
        for result in body["results"]
    ]
    return rest


# 매수 내역 두 열 (9-1, 결정 d59)


def test_backtest_v2_reference_case_buys_return_and_lot_return_match_v2_buy_rows(
    v2_backtest: dict[str, Any],
) -> None:
    """9-8: buys[0] 2021-12-01 0.00 / 93.09, buys[13] 2023-01-03 −33.54 / 340.54, buys[59] 2026-11-02
    107.23 / −9.19 (±0.01%p). 줄 키는 상세 설계 4절 buys 예와 같고, 두 열은 소수 2자리 %다 (5절 끝)."""
    buys = _result(v2_backtest, "QLD")["buys"]
    assert len(buys) == METRICS["buys"]
    assert set(buys[0]) == BUY_KEYS
    assert [buys[k]["date"] for k in BUY_ROW_INDEXES] == list(BUY_ROWS)
    for k in BUY_ROW_INDEXES:
        row, want = buys[k], BUY_ROWS[buys[k]["date"]]
        assert row["return_pct"] == pytest.approx(want["return_pct"], abs=0.01), row["date"]
        assert row["lot_return_pct"] == pytest.approx(want["lot_return_pct"], abs=0.01), row["date"]
    for row in buys:
        assert row["return_pct"] == round(row["return_pct"], 2), row["date"]
        assert row["lot_return_pct"] == round(row["lot_return_pct"], 2), row["date"]


@pytest.mark.parametrize(
    ("changes", "last_day_buy"),
    [({}, False), ({"rule": "switch"}, False), (DAILY_REQUEST, True)],
    ids=["monthly", "monthly-switch", "daily-last-day-buy"],
)
def test_backtest_buys_return_pct_equals_chart_return_pct_on_buy_days(
    api: Api, changes: dict[str, Any], last_day_buy: bool
) -> None:
    """그날 수익률은 그 매수일의 수익률 추이 값이라 chart.dates에 있는 매수일은 chart.series.QLD.return_pct와
    같다 (상세 설계 4절). 레버리지 전환은 남은 현금이 들고, 매일 매수는 마지막 거래일이 매수일이라 평가 환율로
    다시 평가한 값(그래프 끝)과 같다."""
    body = _backtest(api.client, **changes)
    chart = body["chart"]
    on_chart = dict(zip(chart["dates"], chart["series"]["QLD"]["return_pct"], strict=True))
    buys = _result(body, "QLD")["buys"]
    shown = [row for row in buys if row["date"] in on_chart]
    assert shown
    for row in shown:
        assert row["return_pct"] == on_chart[row["date"]], row["date"]
    if last_day_buy:
        assert buys[-1]["date"] == chart["dates"][-1] == V2_DATA_THROUGH
        assert buys[-1]["return_pct"] == _result(body, "QLD")["summary"]["return_pct"]


def test_backtest_switch_rest_rows_have_null_lot_return_and_numeric_return_pct(api: Api) -> None:
    """레버리지 전환에서 산 수량 0인 15줄은 lot_return_pct가 null이고 return_pct(그날 수익률)는 숫자다.
    산 45줄은 lot_return_pct가 있다 (결정 d59, v2.rule_bought.switch)."""
    buys = _result(_backtest(api.client, rule="switch"), "QLD")["buys"]
    rests = [row for row in buys if row["qty"] == 0]
    assert len(rests) == V2["strategies"]["switch"]["rule_days"]
    for row in rests:
        assert row["lot_return_pct"] is None, row["date"]
        assert isinstance(row["return_pct"], float), row["date"]
    bought = [row for row in buys if row["qty"] > 0]
    assert len(bought) == RULE_BOUGHT["switch"]["bought"]
    assert all(row["lot_return_pct"] is not None for row in bought)


# 싸게 산 횟수 (9-1, 결정 d58)


@pytest.mark.parametrize("rule", list(RULE_BOUGHT), ids=list(RULE_BOUGHT))
def test_backtest_rule_buy_counts_skip_zero_qty_days_match_v2_rule_bought(
    api: Api, rule: str
) -> None:
    """9-8: 레버리지 전환은 쉰 15번을 빼고 산 45번 중 36번·12번, 이평선 아래 2배·위 절반은 쉰 날이 없어
    60번 중 51번·22번 그대로다 (과열 때 절반 51번·23번). 산 횟수는 qty가 0보다 큰 buys 줄 수다."""
    qld = _result(_backtest(api.client, rule=rule), "QLD")
    want = RULE_BOUGHT[rule]
    assert sum(1 for row in qld["buys"] if row["qty"] > 0) == want["bought"]
    assert qld["analysis"]["buys_below_eval_price"] == want["buys_below_eval_price"]
    assert qld["analysis"]["buys_below_avg_cost"] == want["buys_below_avg_cost"]


# 날마다 평가금 include_daily (결정 d60)


def test_backtest_request_without_include_daily_defaults_to_false() -> None:
    """include_daily를 빼면 false다. 기존 요청이 그대로 돈다."""
    request = schemas.BacktestRequest.model_validate(V2_BACKTEST)
    assert request.include_daily is False


@pytest.mark.parametrize("value", ["maybe", None], ids=["text", "null"])
def test_backtest_non_boolean_include_daily_returns_422_without_yahoo(api: Api, value: Any) -> None:
    """include_daily는 true 또는 false다. 아니면 422이고 항목은 include_daily, Yahoo는 부르지 않는다."""
    response = _post(api.client, include_daily=value)
    assert response.status_code == 422, response.text[:200]
    details = response.json()["detail"]
    assert any(d["field"] == "include_daily" for d in details), details
    assert api.yahoo.calls == []


def test_backtest_include_daily_true_returns_every_trading_day_from_first_buy_to_data_through(
    api: Api,
) -> None:
    """9-8, include_daily true: QLD daily.dates는 1,250개로 summary.trading_days·chart.total_days와 같고,
    첫날 2021-12-01(첫 매수일), 끝날 2026-11-23(data_through)이다. 마지막 value는 summary.value와 ±1원이다."""
    body = _backtest(api.client, include_daily=True)
    assert body["params"]["include_daily"] is True
    qld = _result(body, "QLD")
    daily, summary = qld["daily"], qld["summary"]
    assert set(daily) == DAILY_KEYS
    dates = daily["dates"]
    assert len(dates) == METRICS["trading_days"] == summary["trading_days"]
    assert len(dates) == body["chart"]["total_days"]
    assert (dates[0], dates[-1]) == (V2_FIRST_BUY, V2_DATA_THROUGH)
    assert dates[-1] == qld["data_through"]
    assert dates == sorted(set(dates))
    for column in ("value", "invested", "return_pct"):
        assert len(daily[column]) == len(dates), column
    assert daily["value"][-1] == pytest.approx(summary["value"], abs=1)
    assert daily["invested"][-1] == pytest.approx(summary["invested"], abs=1)
    assert daily["return_pct"][-1] == pytest.approx(summary["return_pct"], abs=0.01)
    # 화면 CSV(web/buysdata.js dailyOf)는 다시 받은 마지막 평가금이 화면 평가금과 같은지 ===로 본다
    # (PR #90 리뷰). 같은 자리수로 반올림해 보내므로 정확히 같아야 한다
    assert daily["value"][-1] == summary["value"]


@pytest.mark.parametrize("rule", ["none", "switch"], ids=["none", "switch"])
def test_backtest_include_daily_matches_chart_and_buys_with_chart_digits(
    api: Api, rule: str
) -> None:
    """daily는 줄이지 않은 날마다 값이다. 그래프에 남은 날은 chart.series.QLD와 같은 값이고, 매수일의
    return_pct는 buys[].return_pct와 같다. 자리수는 chart와 같다: 원화 금액은 정수, return_pct는 소수 2자리."""
    body = _backtest(api.client, include_daily=True, rule=rule)
    qld, chart = _result(body, "QLD"), body["chart"]
    daily, series = qld["daily"], chart["series"]["QLD"]
    index = {day: i for i, day in enumerate(daily["dates"])}
    assert set(chart["dates"]) <= set(index)
    for column in CHART_COLUMNS:
        assert [daily[column][index[day]] for day in chart["dates"]] == series[column], column
    for row in qld["buys"]:
        assert row["return_pct"] == daily["return_pct"][index[row["date"]]], row["date"]
    assert all(v == round(v) for v in daily["value"] + daily["invested"])
    assert all(v == round(v, 2) for v in daily["return_pct"])


@pytest.mark.parametrize("case", ["missing", "false"], ids=["missing", "false"])
def test_backtest_without_or_false_include_daily_has_null_daily_and_same_rest(
    api: Api, case: str
) -> None:
    """include_daily를 빼거나 false면 results[].daily는 null이고, daily와 params를 뺀 나머지 응답은 true일 때와
    같다. params에는 false를 채운다."""
    request: dict[str, Any] = {"symbols": ["QQQ", "QLD"]}
    on = _backtest(api.client, **request, include_daily=True)
    off_changes: dict[str, Any] = {} if case == "missing" else {"include_daily": False}
    off = _backtest(api.client, **request, **off_changes)
    assert off["params"]["include_daily"] is False
    assert on["params"] == {**off["params"], "include_daily": True}
    for result in off["results"]:
        assert result["daily"] is None, result["symbol"]
    for result in on["results"]:
        assert result["daily"] is not None, result["symbol"]
    assert _without_daily(on) == _without_daily(off)


def test_backtest_include_daily_late_symbol_starts_at_its_own_first_buy(api: Api) -> None:
    """daily 범위는 그 종목의 첫 매수일부터 data_through까지다. QQQ 데이터가 2023-03부터면 QQQ daily는 그 첫
    매수일부터라 함께 그린 그래프 날짜(chart.total_days)보다 짧고, QLD daily는 2021-12-01부터다. null은 없다."""
    api.yahoo.extra["QQQ"] = payload_from("QQQ", LATE_FIRST_DAY)
    body = _backtest(api.client, symbols=["QQQ", "QLD"], include_daily=True)
    assert body["errors"] == []
    for symbol in ("QQQ", "QLD"):
        result = _result(body, symbol)
        daily, summary = result["daily"], result["summary"]
        assert daily["dates"][0] == summary["first_buy"], symbol
        assert daily["dates"][-1] == result["data_through"], symbol
        assert len(daily["dates"]) == summary["trading_days"], symbol
        for column in ("value", "invested", "return_pct"):
            assert None not in daily[column], (symbol, column)
    qqq_daily = _result(body, "QQQ")["daily"]
    assert qqq_daily["dates"][0] >= LATE_FIRST_DAY.isoformat()
    assert len(qqq_daily["dates"]) < body["chart"]["total_days"]
    assert _result(body, "QLD")["daily"]["dates"][0] == V2_FIRST_BUY


def test_backtest_include_daily_unknown_symbol_fails_alone_and_others_keep_daily(api: Api) -> None:
    """없는 종목은 errors에만 있고, 받은 종목은 daily를 그대로 받는다."""
    body = _backtest(api.client, symbols=["QLD", "XXXX"], include_daily=True)
    assert [r["symbol"] for r in body["results"]] == ["QLD"]
    assert body["errors"] == [{"symbol": "XXXX", "message": "'XXXX' 종목을 찾을 수 없습니다."}]
    assert len(_result(body, "QLD")["daily"]["dates"]) == METRICS["trading_days"]


def test_backtest_include_daily_fx_failure_keeps_daily_of_symbol_without_fx(api: Api) -> None:
    """USDKRW=X를 받지 못하면 달러 종목(QLD)은 환율 오류이고, 원화로 사는 한국 종목(005930.KS)은 환율이 필요
    없어 daily까지 받는다. 기간은 9-8과 같아 첫 매수일은 2021-12-01이다."""
    api.yahoo.missing.add("USDKRW=X")
    body = _backtest(api.client, symbols=["QLD", "005930.KS"], include_daily=True)
    assert body["errors"] == [{"symbol": "QLD", "message": FX_FAILED}]
    samsung = _result(body, "005930.KS")
    daily, summary = samsung["daily"], samsung["summary"]
    assert daily["dates"][0] == summary["first_buy"]
    assert len(daily["dates"]) == summary["trading_days"]
    assert daily["value"][-1] == pytest.approx(summary["value"], abs=1)


def test_backtest_include_daily_from_saved_data_equals_fresh_daily(api: Api) -> None:
    """저장본만 있을 때(Yahoo 실패)도 daily를 싣고, 값은 새로 받았을 때와 같다. 결과는 stale이다."""
    fresh = _result(_backtest(api.client, include_daily=True), "QLD")  # 저장본을 채운다
    api.clock.now += 7 * 3600
    api.yahoo.fail = True
    saved = _result(_backtest(api.client, include_daily=True), "QLD")
    assert saved["stale"] is True
    assert saved["daily"] is not None
    assert saved["daily"] == fresh["daily"]


def test_backtest_first_buy_zero_return_is_not_negative_zero(api: Api) -> None:
    """첫 매수일의 그날 수익률은 계산 오차로 −1.1e-14가 될 수 있다. 응답은 −0.0이 아니라 0.0이다 (PR #72 리뷰).

    QLD를 2023-01-03 하루만 사서 그날 평가하면 buys와 daily의 첫 return_pct가 그 경우다."""
    body = _backtest(
        api.client, start="2023-01-02", end="2023-01-03", tax=False, include_daily=True
    )
    qld = _result(body, "QLD")
    first_buy, first_day = qld["buys"][0]["return_pct"], qld["daily"]["return_pct"][0]
    assert first_buy == first_day == 0.0
    assert math.copysign(1.0, first_buy) == math.copysign(1.0, first_day) == 1.0


# ---------- 환율 변동 제외 include_fx (F-24, 계산 규칙 9-9, 이슈 #74) ----------

# 9-9 기준값: 9-8 조건(QLD, 매월 1일 200만원, 원화)을 환율 변동 없이 계산한 값. 키는 v2와 같다
FX_OFF: dict[str, Any] = V2["fx_off"]
FX_OFF_METRICS: dict[str, Any] = FX_OFF["metrics"]
# 이슈 #74: FIELD_MESSAGES["include_fx"]
INCLUDE_FX_MESSAGE = "환율 변동 포함 여부는 true 또는 false입니다"
# 9-8 매수일은 7절 "매월 1일 200만원" QLD와 같다. 수량·평단가(종목·원화)는 끄더라도 이 값 그대로다
V2_QLD = _v1_result("monthly1-krw2m", "QLD")
# 종목 통화가 투자 통화와 같은 요청 (9-9: 끄더라도 켬과 같다). 9-8 조건(양도세 켬)에 종목·통화만 바꾼다
SAME_CURRENCY_REQUESTS: dict[str, dict[str, Any]] = {
    "usd-qqq": {"symbols": ["QQQ"], **USD_REQUEST},  # 7절 "월1일 1,500달러" (양도세 환율은 받는다)
    "krw-005930": {"symbols": ["005930.KS"]},  # 7절 "월1일 200만원 삼성전자"
}


# 요청 모양: 두 요청 공통 include_fx (결정 d74)


@pytest.mark.parametrize(
    ("model", "request_body"),
    [(schemas.BacktestRequest, V2_BACKTEST), (schemas.StrategyRequest, STRATEGY_EXAMPLE)],
    ids=["backtest", "strategy"],
)
def test_request_without_include_fx_defaults_to_true(
    model: type[schemas.Conditions], request_body: dict[str, Any]
) -> None:
    """include_fx를 빼면 true다 (환율 변동 포함). 두 요청이 같이 쓰는 조건(Conditions)이라 둘 다 같다."""
    assert "include_fx" in schemas.Conditions.model_fields
    request = model.model_validate(request_body)
    assert request.include_fx is True


@pytest.mark.parametrize(
    ("endpoint", "value"),
    [("backtest", "maybe"), ("backtest", None), ("strategy", "maybe"), ("strategy", None)],
    ids=["backtest-text", "backtest-null", "strategy-text", "strategy-null"],
)
def test_non_boolean_include_fx_returns_422_with_korean_message_without_yahoo(
    api: Api, endpoint: str, value: Any
) -> None:
    """include_fx는 true 또는 false다. 아니면 두 요청 모두 422, 항목 include_fx에 한국어 메시지이고 Yahoo는
    부르지 않는다."""
    body = V2_BACKTEST if endpoint == "backtest" else STRATEGY_EXAMPLE
    response = api.client.post(f"/api/{endpoint}", json={**body, "include_fx": value})
    assert response.status_code == 422, response.text[:200]
    details = response.json()["detail"]
    assert {"field": "include_fx", "message": INCLUDE_FX_MESSAGE} in details, details
    assert api.yahoo.calls == []


# 9-8 조건 include_fx false: 요청마다 모듈에서 한 번씩만 보내고(#63의 _serve) 테스트가 나눠 본다


@pytest.fixture(scope="module")
def fx_off_backtest_raw(tmp_path_factory: pytest.TempPathFactory) -> tuple[bytes, Counter[str]]:
    """9-8 조건 + 양도세 + include_daily, include_fx false의 /api/backtest 응답 본문과 Yahoo 호출 수.

    모듈에서 서버 하나로 한 번만 받는다. 고칠 수 없는 bytes로 들고 있다."""
    with _serve(tmp_path_factory.mktemp("fx-off-backtest")) as server:
        request = {**V2_BACKTEST, "include_fx": False, "include_daily": True}
        response = server.client.post("/api/backtest", json=request)
        calls = _called(server.yahoo)
    assert response.status_code == 200, response.text
    content: bytes = response.content
    return content, calls


@pytest.fixture
def fx_off_backtest(fx_off_backtest_raw: tuple[bytes, Counter[str]]) -> dict[str, Any]:
    """9-8 끔 /api/backtest 응답을 테스트마다 새 dict로 준다."""
    body: dict[str, Any] = json.loads(fx_off_backtest_raw[0])
    return body


@pytest.fixture(scope="module")
def fx_off_strategy_raw(tmp_path_factory: pytest.TempPathFactory) -> tuple[bytes, Counter[str]]:
    """같은 조건 include_fx false의 /api/strategy 응답 본문과 Yahoo 호출 수. 모듈에서 한 번만 받는다."""
    with _serve(tmp_path_factory.mktemp("fx-off-strategy")) as server:
        request = {**STRATEGY_EXAMPLE, "include_fx": False}
        response = server.client.post("/api/strategy", json=request)
        calls = _called(server.yahoo)
    assert response.status_code == 200, response.text
    content: bytes = response.content
    return content, calls


@pytest.fixture
def fx_off_strategy(fx_off_strategy_raw: tuple[bytes, Counter[str]]) -> dict[str, Any]:
    """9-8 끔 /api/strategy 응답을 테스트마다 새 dict로 준다."""
    body: dict[str, Any] = json.loads(fx_off_strategy_raw[0])
    return body


def test_backtest_fx_off_echoes_params_and_still_fetches_usdkrw_once(
    fx_off_backtest: dict[str, Any], fx_off_backtest_raw: tuple[bytes, Counter[str]]
) -> None:
    """끄더라도 USDKRW=X는 매수에 쓰니 한 번 받는다. params.include_fx는 보낸 false 그대로다. QLD의 기초 ETF
    QQQ도 데이터 점검에 쓰려고 한 번 받는다 (결정 d98 4, 이슈 #101)."""
    assert fx_off_backtest["errors"] == []
    assert fx_off_backtest["params"]["include_fx"] is False
    assert fx_off_backtest_raw[1] == Counter({"QLD": 1, "USDKRW=X": 1, "QQQ": 1})


def test_backtest_fx_off_summary_matches_v2_fx_off(fx_off_backtest: dict[str, Any]) -> None:
    """9-9, 이슈 #74 완료 기준: 평가금 227,237,947원, +89.36%, XIRR 26.01%, eval_fx = avg_buy_fx = 1,352.57원,
    최저 −42.48%. 최대 낙폭 −39.73% (2025-04-08), 원금 아래 344일 / 1,250, 가장 길게 338일, 마지막 2023-05-12.
    주가 효과 = 손익, 환율 효과 0 (−0 아님), 양도세 23,042,348원."""
    summary = _result(fx_off_backtest, "QLD")["summary"]
    m, none = FX_OFF_METRICS, FX_OFF["strategies"]["none"]
    # 5절 지표
    assert summary["value"] == pytest.approx(none["value"], abs=1)
    assert summary["profit"] == pytest.approx(m["profit"], abs=1)
    assert summary["return_pct"] == pytest.approx(none["return_pct"], abs=0.01)
    assert summary["xirr_pct"] == pytest.approx(none["xirr_pct"], abs=0.01)
    assert summary["worst"]["return_pct"] == pytest.approx(none["worst_return_pct"], abs=0.01)
    # 평가에 쓴 환율 = 평균 매수 환율 (결정 d74)
    assert summary["avg_buy_fx"] == pytest.approx(m["avg_buy_fx"], abs=0.01)
    assert summary["eval_fx"] == summary["avg_buy_fx"]
    # 9-1 흔들림
    assert summary["max_drawdown"] == {
        "date": m["max_drawdown"]["date"],
        "pct": pytest.approx(m["max_drawdown"]["pct"], abs=0.01),
    }
    assert summary["underwater_days"] == m["underwater_days"]
    assert summary["trading_days"] == m["trading_days"]
    assert summary["underwater_pct"] == pytest.approx(m["underwater_pct"], abs=0.01)
    assert summary["longest_underwater"] == m["longest_underwater"]
    assert summary["last_underwater"] == m["last_underwater"]
    # 9-4·9-5: 환율 효과는 0 (−0 아님), 주가 효과가 손익
    assert summary["fx_effect"] == 0
    assert math.copysign(1.0, summary["fx_effect"]) == 1.0
    for field in ("price_effect", "tax", "profit_after_tax"):
        assert summary[field] == pytest.approx(m[field], abs=1), field


def test_backtest_fx_off_years_and_months_match_v2_fx_off(fx_off_backtest: dict[str, Any]) -> None:
    """9-2는 끔의 수익률 추이를 따르고(2022년 −35.23%), 주가 등락은 그대로다. 9-3 월별은 월말 종가만으로 잰다
    (결정 d73): 최고 2026-04 +32.87%, 최저 2022-04 −26.03%, 59달 중 34달 오름."""
    analysis, m = _result(fx_off_backtest, "QLD")["analysis"], FX_OFF_METRICS
    years = analysis["years"]
    assert list(years) == list(m["years"])
    for year, want in m["years"].items():
        assert years[year]["return_pct"] == pytest.approx(want["return_pct"], abs=0.01), year
        if want["price_change_pct"] is None:
            assert years[year]["price_change_pct"] is None, year
        else:
            change = pytest.approx(want["price_change_pct"], abs=0.01)
            assert years[year]["price_change_pct"] == change, year
    months, want_months = analysis["months"], m["months"]
    assert list(months) == sorted(months)
    assert len(months) == want_months["count"]
    assert sum(1 for pct in months.values() if pct > 0) == want_months["up"]
    best, worst = max(months, key=months.__getitem__), min(months, key=months.__getitem__)
    assert (best, worst) == (want_months["best"]["month"], want_months["worst"]["month"])
    assert months[best] == pytest.approx(want_months["best"]["return_pct"], abs=0.01)
    assert months[worst] == pytest.approx(want_months["worst"]["return_pct"], abs=0.01)


def test_backtest_fx_off_keeps_buy_time_values_and_matches_buy_rows(
    fx_off_backtest: dict[str, Any],
) -> None:
    """평단가(종목·원화)·수량·싸게 산 횟수는 매수 때 정해져 켬과 같다. 매수 내역 1·14·60회는 0.00/+69.92,
    −33.56/+316.27, +111.46/−10.45 (이 회차 지금은 그 회차 매수 환율로 평가한 종목 통화 수익률, 결정 d72)."""
    qld = _result(fx_off_backtest, "QLD")
    summary, analysis = qld["summary"], qld["analysis"]
    assert summary["buys"] == METRICS["buys"]
    assert summary["shares"] == pytest.approx(V2_QLD["shares"], abs=1e-4)
    assert summary["avg_cost_asset"] == pytest.approx(V2_QLD["avg_cost_asset"], abs=0.01)
    assert summary["avg_cost_invest"] == pytest.approx(V2_QLD["avg_cost_invest"], abs=1)
    assert analysis["buys_below_eval_price"] == METRICS["buys_below_eval_price"]
    assert analysis["buys_below_avg_cost"] == METRICS["buys_below_avg_cost"]
    buys, want_rows = qld["buys"], FX_OFF["buy_rows"]
    assert len(buys) == METRICS["buys"]
    assert [buys[k]["date"] for k in BUY_ROW_INDEXES] == list(want_rows)
    for k in BUY_ROW_INDEXES:
        row, want = buys[k], want_rows[buys[k]["date"]]
        assert row["return_pct"] == pytest.approx(want["return_pct"], abs=0.01), row["date"]
        assert row["lot_return_pct"] == pytest.approx(want["lot_return_pct"], abs=0.01), row["date"]


def test_backtest_fx_off_daily_and_drawdown_chart_follow_fx_off(
    fx_off_backtest: dict[str, Any],
) -> None:
    """날마다 평가금과 낙폭 그래프도 끔의 평가를 따른다: 마지막 daily.value는 평가금과 ±1원, 낙폭 그래프의 가장
    낮은 점은 max_drawdown이다."""
    qld = _result(fx_off_backtest, "QLD")
    summary = qld["summary"]
    assert qld["daily"]["value"][-1] == pytest.approx(summary["value"], abs=1)
    chart = fx_off_backtest["chart"]
    drawdown = chart["series"]["QLD"]["drawdown"]
    lowest = min(drawdown)
    assert lowest == summary["max_drawdown"]["pct"]
    assert chart["dates"][drawdown.index(lowest)] == summary["max_drawdown"]["date"]


def test_strategy_fx_off_echoes_params_and_fetches_each_code_once(
    fx_off_strategy: dict[str, Any], fx_off_strategy_raw: tuple[bytes, Counter[str]]
) -> None:
    """같은 조건 /api/strategy include_fx false. 종목·환율·기준 종목은 한 번씩 받는다."""
    assert fx_off_strategy["errors"] == []
    assert fx_off_strategy["params"]["include_fx"] is False
    assert fx_off_strategy_raw[1] == Counter({"QLD": 1, "USDKRW=X": 1, "QQQ": 1})


@pytest.mark.parametrize("rule", list(FX_OFF["strategies"]), ids=list(FX_OFF["strategies"]))
def test_strategy_fx_off_reference_case_matches_v2_fx_off(
    fx_off_strategy: dict[str, Any], rule: str
) -> None:
    """9-9, 이슈 #74 완료 기준: 전략 5개가 v2.fx_off.strategies와 같다 (기본 적립 227,237,947원, 이평선 아래
    2배·위 절반 210,501,927원, 과열 때 절반 218,554,778원, 레버리지 전환 232,842,307원, 일시금 203,903,604원).
    평단가와 rule_days는 켬과 같고, 그래프 끝값도 끔의 평가금이다."""
    result = fx_off_strategy["result"]
    assert list(result["strategies"]) == list(FX_OFF["strategies"])
    got, on = result["strategies"][rule], V2["strategies"][rule]
    _assert_strategy(got, FX_OFF["strategies"][rule])
    assert got["invested"] == pytest.approx(V2_INVESTED, abs=1)
    assert got["avg_cost_asset"] == pytest.approx(on["avg_cost_asset"], abs=0.01)
    assert got["rule_days"] == on["rule_days"]
    assert result["chart"]["series"][rule]["value"][-1] == pytest.approx(got["value"], abs=1)


def test_strategy_fx_off_sweeps_and_lump_sum_match_v2_fx_off(
    fx_off_strategy: dict[str, Any],
) -> None:
    """일시금 수익률은 1회차 이 회차 지금(+69.92%)과 같다. anchor_sweep 29개는 평단가라 v2.anchor_sweep 그대로,
    start_sweep은 v2.fx_off.start_sweep (2025-04 +5.30, 켬은 −0.71)."""
    result = fx_off_strategy["result"]
    first_lot = FX_OFF["buy_rows"][V2_FIRST_BUY]["lot_return_pct"]
    assert result["strategies"]["lump_sum"]["return_pct"] == pytest.approx(first_lot, abs=0.01)
    _assert_anchor_sweep_matches_v2(result["anchor_sweep"])
    starts = result["start_sweep"]
    assert list(starts) == list(FX_OFF["start_sweep"])
    for month, ret in FX_OFF["start_sweep"].items():
        assert starts[month] == pytest.approx(ret, abs=0.01), month


# 같은 통화면 켬과 같다 (9-9)


@pytest.mark.parametrize(
    "changes", list(SAME_CURRENCY_REQUESTS.values()), ids=list(SAME_CURRENCY_REQUESTS)
)
def test_backtest_same_currency_include_fx_false_equals_default_except_params(
    api: Api, changes: dict[str, Any]
) -> None:
    """종목 통화가 투자 통화와 같으면 include_fx false 응답이 params만 빼고 기본(true) 응답과 같다 (daily 포함).
    include_fx를 뺀 요청의 params에는 true를 채운다."""
    on = _backtest(api.client, **changes, include_daily=True)
    off = _backtest(api.client, **changes, include_daily=True, include_fx=False)
    assert on["errors"] == off["errors"] == []
    assert on["params"]["include_fx"] is True
    assert off["params"] == {**on["params"], "include_fx": False}
    rest_on = {key: value for key, value in on.items() if key != "params"}
    rest_off = {key: value for key, value in off.items() if key != "params"}
    assert rest_off == rest_on


def test_strategy_same_currency_include_fx_false_equals_default_except_params(api: Api) -> None:
    """달러로 QQQ를 사면(7절 "월1일 1,500달러") /api/strategy도 include_fx false 응답이 params만 빼고 기본(true)
    응답과 같다. include_fx를 뺀 요청의 params에는 true를 채운다."""
    request: dict[str, Any] = {"symbol": "QQQ", **USD_REQUEST}
    on = _strategy(api.client, **request)
    off = _strategy(api.client, **request, include_fx=False)
    assert on["errors"] == off["errors"] == []
    assert on["params"]["include_fx"] is True
    assert off["params"] == {**on["params"], "include_fx": False}
    assert off["result"] == on["result"]


# 환율 받기와 저장본 (F-10), 실패 경로


def test_backtest_fx_off_with_saved_usdkrw_lists_same_fx_source_as_fx_on(api: Api) -> None:
    """끄더라도 USDKRW=X는 매수에 쓰니 받는다 (한 번). 저장본이면 stale_sources의 fx 줄이 켬과 같다 (기준일은
    평가 환율 날 2026-11-24). 저장본으로도 끔의 평가(eval_fx = avg_buy_fx)로 계산한다. QLD의 기초 ETF QQQ도
    한 번 받는다 (결정 d98 4, 이슈 #101)."""
    fresh = _backtest(api.client, include_fx=False)  # 종목과 USDKRW=X 저장본을 채운다
    assert fresh["errors"] == []
    assert fresh["params"]["include_fx"] is False
    assert _called(api.yahoo) == Counter({"QLD": 1, "USDKRW=X": 1, "QQQ": 1})
    assert _result(fresh, "QLD")["stale_sources"] == []
    api.clock.now += 7 * 3600
    api.yahoo.missing.add("USDKRW=X")
    off = _result(_backtest(api.client, include_fx=False), "QLD")
    on = _result(_backtest(api.client), "QLD")
    assert off["stale"] is on["stale"] is True
    assert off["stale_sources"] == on["stale_sources"]
    assert off["stale_sources"] == [
        {"symbol": "USDKRW=X", "kind": "fx", "data_through": "2026-11-24"}
    ]
    assert off["summary"]["eval_fx"] == off["summary"]["avg_buy_fx"]
    assert off["summary"]["value"] == pytest.approx(FX_OFF["strategies"]["none"]["value"], abs=1)


def test_backtest_fx_off_without_usdkrw_fails_dollar_symbol_only(api: Api) -> None:
    """끄더라도 매수에 환율을 쓴다. USDKRW=X를 받지 못하면 달러 종목(QLD)은 환율 오류이고, 원화로 사는 한국
    종목(005930.KS)은 결과가 나온다."""
    api.yahoo.missing.add("USDKRW=X")
    body = _backtest(api.client, symbols=["QLD", "005930.KS"], include_fx=False)
    assert body["params"]["include_fx"] is False
    assert body["errors"] == [{"symbol": "QLD", "message": FX_FAILED}]
    assert [r["symbol"] for r in body["results"]] == ["005930.KS"]


def test_backtest_fx_off_unknown_symbol_fails_alone(api: Api) -> None:
    """없는 종목은 errors에만 있고, 받은 QLD는 끔으로 계산한다 (평가금 227,237,947원)."""
    body = _backtest(api.client, symbols=["QLD", "XXXX"], include_fx=False)
    assert body["params"]["include_fx"] is False
    assert body["errors"] == [{"symbol": "XXXX", "message": "'XXXX' 종목을 찾을 수 없습니다."}]
    summary = _result(body, "QLD")["summary"]
    assert summary["value"] == pytest.approx(FX_OFF["strategies"]["none"]["value"], abs=1)


def test_strategy_fx_off_without_buy_days_in_period_returns_null_result(api: Api) -> None:
    """끄더라도 기간 안에 매수일이 없으면(11-03 ~ 11-20) result는 null이고 종목 오류다."""
    body = _strategy(api.client, start="2026-11-03", end="2026-11-20", include_fx=False)
    assert body["params"]["include_fx"] is False
    assert body["result"] is None
    assert [e["symbol"] for e in body["errors"]] == ["QLD"]
    assert "매수일" in body["errors"][0]["message"]


# ---------- POST /api/backtest 데이터 점검 checks (F-22, 계산 규칙 8절, 이슈 #101) ----------

# 상수(QLD_CHECKS 등)와 도우미(_check_keys 등)는 위 "POST /api/backtest v2 지표" 절에 있다. 속도 테스트도 같이 쓴다.

# 합성 005930.KS (짝 표 밖, 이슈 #101 kind별 칸): 2026-08-04는 앞 거래일 종가의 절반(2:1 분할), 08-05는 다시 그
# 종가(1:2 병합), 2026-09-07 ~ 09-15 평일 7일을 비우고(빈 구간 09-04 ~ 09-16), 2026-10-12 ~ 10-19 6거래일을 같은
# 값으로 둔다. fixture 005930.KS에는 원래 분할·빈 구간·같은 값이 없다 (8-5 표 아래 글)
SYNTHETIC_BEFORE_SPLIT = date(2026, 8, 3)
SYNTHETIC_SPLIT, SYNTHETIC_MERGE = date(2026, 8, 4), date(2026, 8, 5)
SYNTHETIC_GAP_DAYS = [date(2026, 9, d) for d in (7, 8, 9, 10, 11, 14, 15)]
SYNTHETIC_FLAT_DAYS = [date(2026, 10, d) for d in (12, 13, 14, 15, 16, 19)]
SYNTHETIC_FLAT_PRICE = 234_567.891234  # 응답 price는 종목 통화 가격과 같은 4자리: 234567.8912
NO_BASE_VALUES = {"base": None, "leverage": None, "expected_pct": None, "diff_pp": None}


def _qld_cross_checks(days: list[str]) -> list[dict[str, Any]]:
    """그 날짜들의 QLD 교차 확인 줄 (8-5 표 "응답 (1자리)" 열), 주어진 순서대로."""
    return [_cross_check("QLD", day, QLD_CHECKS[day], leverage=2) for day in days]


def _korean_stock_with_split_gap_flat() -> dict[str, Any]:
    """분할(2:1)·병합(1:2)·빈 구간·같은 값을 하나씩 넣은 005930.KS Yahoo 응답 (위 SYNTHETIC_* 상수)."""
    series = load_series("005930.KS")
    before = series.close[series.dates.index(SYNTHETIC_BEFORE_SPLIT)]
    closes: dict[date, float | None] = {SYNTHETIC_SPLIT: before / 2, SYNTHETIC_MERGE: before}
    closes |= dict.fromkeys(SYNTHETIC_GAP_DAYS, None)
    closes |= dict.fromkeys(SYNTHETIC_FLAT_DAYS, SYNTHETIC_FLAT_PRICE)
    return payload_with_closes("005930.KS", closes)


# 9-8 조건 QLD 응답 (모듈 fixture v2_backtest, 한 번만 계산)


def test_backtest_v2_reference_case_puts_checks_between_chart_and_errors(
    v2_backtest: dict[str, Any],
) -> None:
    """응답 맨 위 칸 checks는 chart와 errors 사이이고 {items, moves}다. 결과는 QLD 하나이고, 기초 ETF QQQ는
    계산에 쓰지 않아 stale_sources는 []다 (이슈 #101)."""
    body = v2_backtest
    assert list(body) == ["params", "results", "chart", "checks", "errors"]
    assert list(body["checks"]) == ["items", "moves"]
    assert body["errors"] == []
    assert [r["symbol"] for r in body["results"]] == ["QLD"]
    assert _result(body, "QLD")["stale_sources"] == []


def test_backtest_v2_reference_case_fetches_base_etf_qqq_once(
    v2_backtest_raw: tuple[bytes, Counter[str]],
) -> None:
    """결정 d98 4: 요청에 없는 기초 ETF(QLD → QQQ)는 따로 한 번 받는다. USDKRW=X는 QLD가 쓰는 한 번뿐이다."""
    assert v2_backtest_raw[1] == Counter({"QLD": 1, "USDKRW=X": 1, "QQQ": 1})


def test_backtest_v2_reference_case_checks_are_eight_qld_cross_checks_newest_first(
    v2_backtest: dict[str, Any],
) -> None:
    """8-5: 의심 항목 없이 교차 확인 8개뿐이고, 순서는 엔진(#100)과 같은 최근 날짜부터다."""
    assert _check_keys(v2_backtest["checks"]) == [("cross_check", "QLD", day) for day in CHECK_DAYS]


@pytest.mark.parametrize("day", CHECK_DAYS, ids=CHECK_DAYS)
def test_backtest_v2_reference_case_cross_check_row_rounds_once_to_section8_digits(
    v2_backtest: dict[str, Any], day: str
) -> None:
    """8-5 표 "응답 (1자리)" 열: pct·expected_pct·diff_pp는 원래 값에서 바로 소수 1자리로 줄인다 (결정 d98 8).
    2022-09-13 diff_pp는 0.0이다 (0.0479를 2자리 0.05로 먼저 줄이면 0.1, #101 댓글). split은 null, 기초 ETF QQQ,
    배수 2."""
    item = _check_item(v2_backtest["checks"], "cross_check", "QLD", day)
    assert item == _cross_check("QLD", day, QLD_CHECKS[day], leverage=2)


def test_backtest_v2_reference_case_2026_11_20_row_and_moves_match_issue(
    v2_backtest: dict[str, Any],
) -> None:
    """이슈 #101 완료 기준의 2026-11-20 줄 그대로. moves 키는 교차 확인 날짜("YYYY-MM-DD")이고 최근 날짜부터,
    2026-11-20은 QLD 하나다."""
    checks = v2_backtest["checks"]
    assert _check_item(checks, "cross_check", "QLD", "2026-11-20") == {
        "kind": "cross_check",
        "symbol": "QLD",
        "date": "2026-11-20",
        "pct": -10.9,
        "split": None,
        "base": "QQQ",
        "leverage": 2,
        "expected_pct": -11.3,
        "diff_pp": 0.5,
    }
    assert list(checks["moves"]) == CHECK_DAYS
    assert checks["moves"]["2026-11-20"] == {"QLD": -10.9}


def test_backtest_fx_off_reference_case_checks_equal_fx_on(
    fx_off_backtest: dict[str, Any], v2_backtest: dict[str, Any]
) -> None:
    """include_fx false여도 점검은 같다 (받은 주가만 본다, 이슈 #101). 두 9-8 응답은 모듈 fixture에서 한 번씩 받는다."""
    assert fx_off_backtest["checks"] == v2_backtest["checks"]


# 기초 ETF 받기 (결정 d98 4)


def test_backtest_qqq_and_qld_uses_requested_qqq_as_base_and_moves_list_both_in_order(
    api: Api, monkeypatch: pytest.MonkeyPatch
) -> None:
    """기초 ETF가 요청에 있으면 그 데이터를 쓰고 더 부르지 않는다. 교차 확인은 짝 표 종목 QLD뿐이고, moves 안쪽은
    결과의 두 종목이 종목 순서다. QQQ 2025-04-03 −5.3534는 바로 줄여 −5.4다 (5절 응답 자리수, #101 댓글)."""
    counts = _count_get_series(api, monkeypatch)
    body = _backtest(api.client, symbols=["QQQ", "QLD"])
    assert body["errors"] == []
    want = Counter({"QQQ": 1, "QLD": 1, "USDKRW=X": 1})
    assert _called(api.yahoo) == want
    assert counts == want
    checks = body["checks"]
    assert _check_keys(checks) == [("cross_check", "QLD", day) for day in CHECK_DAYS]
    assert list(checks["moves"]["2026-11-20"].items()) == [("QQQ", -5.7), ("QLD", -10.9)]
    assert checks["moves"]["2025-04-03"]["QQQ"] == QQQ_2025_04_03_MOVE


def test_backtest_qld_and_tqqq_fetch_base_qqq_once_and_list_same_day_qld_first(
    api: Api, monkeypatch: pytest.MonkeyPatch
) -> None:
    """같은 기초 ETF(QQQ)를 쓰는 짝 표 종목이 둘이어도 한 번만 받는다. 교차 확인은 16개이고 같은 날짜는 종목 순서
    (QLD 다음 TQQQ)다 (8-4). TQQQ는 배수 3이고 2026-11-20은 −15.9 / −17.0 / 1.1, 2022-09-13 QQQ × 3 −16.4510은
    바로 줄여 −16.5다 (#101 댓글)."""
    counts = _count_get_series(api, monkeypatch)
    body = _backtest(api.client, symbols=["QLD", "TQQQ"])
    assert body["errors"] == []
    want = Counter({"QLD": 1, "TQQQ": 1, "USDKRW=X": 1, "QQQ": 1})
    assert counts == want
    assert _called(api.yahoo) == want
    checks = body["checks"]
    assert _check_keys(checks) == [
        ("cross_check", symbol, day) for day in CHECK_DAYS for symbol in ("QLD", "TQQQ")
    ]
    tqqq = _check_item(checks, "cross_check", "TQQQ", "2026-11-20")
    assert tqqq == _cross_check("TQQQ", "2026-11-20", TQQQ_2026_11_20, leverage=3)
    tqqq_old = _check_item(checks, "cross_check", "TQQQ", "2022-09-13")
    assert tqqq_old["expected_pct"] == TQQQ_2022_09_13_EXPECTED_PCT


def test_backtest_tqqq_then_qld_lists_tqqq_first_in_items_and_moves(api: Api) -> None:
    """점검에는 results 순서로 넘긴다 (이슈 #101): 요청이 TQQQ, QLD 순이면 같은 날짜는 TQQQ가 먼저이고 moves
    안쪽도 TQQQ가 먼저다. 이름 순이나 짝 표 순서가 아니다."""
    body = _backtest(api.client, symbols=["TQQQ", "QLD"])
    assert body["errors"] == []
    checks = body["checks"]
    assert _check_keys(checks) == [
        ("cross_check", symbol, day) for day in CHECK_DAYS for symbol in ("TQQQ", "QLD")
    ]
    assert list(checks["moves"]["2026-11-20"].items()) == [
        ("TQQQ", MOVES_2026_11_20["TQQQ"]),
        ("QLD", MOVES_2026_11_20["QLD"]),
    ]


@pytest.mark.parametrize(
    "changes",
    [{"rule": "switch", "switch_ref": "QQQ"}, {"rule": "ma_dip"}, {"tax": False}],
    ids=["switch-qqq", "ma-dip", "tax-off"],
)
def test_backtest_rule_or_tax_keeps_checks_and_fetches_qqq_once(
    api: Api, v2_backtest: dict[str, Any], changes: dict[str, Any]
) -> None:
    """점검은 rule·tax와 상관없이 9-8(none)과 같다 (이슈 #101). 레버리지 전환의 기준 종목 QQQ와 기초 ETF QQQ는
    한 번만 부른다."""
    body = _backtest(api.client, **changes)
    assert body["errors"] == []
    assert body["checks"] == v2_backtest["checks"]
    assert _called(api.yahoo) == Counter({"QLD": 1, "USDKRW=X": 1, "QQQ": 1})


def test_backtest_korean_stock_only_has_empty_checks_and_fetches_only_itself(api: Api) -> None:
    """005930.KS는 짝 표 밖이라 기초 ETF를 받지 않고, fixture에는 분할·빈 구간·같은 값이 없다 (8-5)."""
    body = _backtest(api.client, symbols=["005930.KS"])
    assert body["errors"] == []
    assert body["checks"] == NO_CHECKS
    assert _called(api.yahoo) == Counter({"005930.KS": 1})


# 기초 ETF를 못 받거나 짧을 때 (8-3, 결정 d98 4)


@pytest.mark.parametrize(
    ("symbols", "errors"),
    [(["QLD"], []), (["QQQ", "QLD"], [{"symbol": "QQQ", "message": QQQ_NOT_FOUND}])],
    ids=["qld-only", "qqq-and-qld"],
)
def test_backtest_base_etf_not_found_keeps_qld_result_and_reports_base_missing(
    api: Api, v2_backtest: dict[str, Any], symbols: list[str], errors: list[dict[str, str]]
) -> None:
    """기초 ETF QQQ가 없어도(404) 계산은 그대로 한다. 기초 ETF로만 받은 것은 errors에 넣지 않고(요청 종목이면 지금
    문구로 그 종목 줄 하나), 점검은 못 맞춤 한 줄(through null)과 빈 moves다. QLD 결과는 9-8 그대로다."""
    api.yahoo.missing.add("QQQ")
    body = _backtest(api.client, symbols=symbols)
    assert body["errors"] == errors
    assert body["results"] == v2_backtest["results"]
    assert body["checks"] == {"items": [QLD_BASE_MISSING], "moves": {}}
    assert _called(api.yahoo)["QQQ"] == 1


def test_backtest_base_etf_not_found_for_two_pairs_fetches_it_once_and_lists_each_pair(
    api: Api,
) -> None:
    """같은 기초 ETF는 못 받아도 한 번만 부른다 (못 받은 코드는 저장본이 없어 다시 부르면 Yahoo 호출이 는다).
    못 맞춤은 짝 표 종목마다 한 줄씩 종목 순서다 (8-4). 두 종목 모두 계산한다."""
    api.yahoo.missing.add("QQQ")
    body = _backtest(api.client, symbols=["QLD", "TQQQ"])
    assert body["errors"] == []
    assert [r["symbol"] for r in body["results"]] == ["QLD", "TQQQ"]
    assert body["checks"] == {"items": [QLD_BASE_MISSING, TQQQ_BASE_MISSING], "moves": {}}
    assert _called(api.yahoo)["QQQ"] == 1


def test_backtest_base_etf_ending_before_eval_day_lists_through_first_then_seven_cross_checks(
    api: Api,
) -> None:
    """8-3: 기초 ETF QQQ가 QLD 평가일(2026-11-23)보다 먼저(2026-11-20) 끝나면 못 맞춤이 맨 앞이고 through는 그
    마지막 날이다. 2026-11-23은 맞춰 볼 수 없어 교차 확인은 나머지 7개이고 값은 8-5 표 그대로다."""
    api.yahoo.extra["QQQ"] = payload_until("QQQ", SHORT_QQQ_LAST_DAY)
    body = _backtest(api.client)
    assert body["errors"] == []
    checks = body["checks"]
    through = SHORT_QQQ_LAST_DAY.isoformat()
    days = [day for day in CHECK_DAYS if day <= through]
    assert len(days) == 7
    assert checks["items"] == [{**QLD_BASE_MISSING, "through": through}, *_qld_cross_checks(days)]
    assert list(checks["moves"]) == days


def test_backtest_unexpected_base_etf_error_is_not_hidden(
    api: Api, monkeypatch: pytest.MonkeyPatch
) -> None:
    """기초 ETF를 받다가 MarketError가 아닌 예외가 나면 숨기지 않는다 (기준 종목과 같다, 코드 컨벤션 2절)."""
    market = api.client.app.state.market  # type: ignore[attr-defined]
    original = market.get_series

    async def broken(symbol: str) -> Any:
        if symbol == "QQQ":
            raise RuntimeError("코드 버그")
        return await original(symbol)

    monkeypatch.setattr(market, "get_series", broken)
    with pytest.raises(RuntimeError, match="코드 버그"):
        _backtest(api.client)


def test_backtest_base_etf_not_found_is_logged_at_info(
    api: Api, caplog: pytest.LogCaptureFixture
) -> None:
    """기초 ETF를 못 받으면 errors에 넣지 않고 logging.info로 남긴다 (이슈 #101)."""
    api.yahoo.missing.add("QQQ")
    with caplog.at_level(logging.INFO, logger="src.main"):
        body = _backtest(api.client)
    assert body["errors"] == []
    lines = [
        r.getMessage() for r in caplog.records if r.name == "src.main" and r.levelno == logging.INFO
    ]
    assert any("QQQ" in line for line in lines), lines


# 저장본 (F-10, 결정 d98 4)


def test_backtest_all_saved_after_six_hours_keeps_checks_and_leaves_qqq_out_of_stale_sources(
    api: Api, v2_backtest: dict[str, Any]
) -> None:
    """6시간이 지나 Yahoo가 실패해 QLD·QQQ·USDKRW=X가 모두 저장본이어도 점검은 새로 받았을 때와 같다 (8-1: 저장본도
    그대로 점검한다). 기초 ETF는 계산에 쓰지 않으니 QLD stale_sources에 QQQ 줄이 없다."""
    fresh = _backtest(api.client)  # QLD·USDKRW=X·QQQ 저장본을 채운다
    api.clock.now += 7 * 3600
    api.yahoo.fail = True
    saved = _backtest(api.client)
    assert saved["errors"] == []
    assert saved["checks"] == fresh["checks"] == v2_backtest["checks"]
    qld = _result(saved, "QLD")
    assert qld["stale"] is True
    assert qld["stale_sources"] == [
        {"symbol": "QLD", "kind": "price", "data_through": "2026-11-23"},
        {"symbol": "USDKRW=X", "kind": "fx", "data_through": "2026-11-24"},
    ]


def test_backtest_saved_base_etf_only_keeps_result_fresh_and_checks_unchanged(
    api: Api, v2_backtest: dict[str, Any]
) -> None:
    """기초 ETF만 저장본이면(6시간 뒤 QQQ만 Yahoo에 없음) 결과는 새로 받은 것이다: stale false, stale_sources [],
    switch_ref null. 점검은 저장본 QQQ로 그대로 한다 (이슈 #101)."""
    assert _backtest(api.client)["errors"] == []  # 저장본을 채운다
    api.clock.now += 7 * 3600
    api.yahoo.missing.add("QQQ")
    body = _backtest(api.client)
    assert body["errors"] == []
    qld = _result(body, "QLD")
    assert (qld["stale"], qld["stale_sources"], qld["switch_ref"]) == (False, [], None)
    assert body["checks"] == v2_backtest["checks"]


# 점검 대상은 결과에 나온 종목뿐이다 (8-1)


@pytest.mark.parametrize(
    ("changes", "fx_not_found", "fx_first_day"),
    [
        ({"start": "2026-11-03", "end": "2026-11-20"}, False, None),
        ({}, True, None),
        ({"anchor": 26}, False, LATE_FX_FIRST_DAY),
    ],
    ids=["no-buy-days", "fx-not-found", "fx-missing-on-first-buy"],
)
def test_backtest_qld_not_calculated_is_not_checked(
    api: Api, changes: dict[str, Any], fx_not_found: bool, fx_first_day: date | None
) -> None:
    """QLD를 계산하지 못하면 점검하지 않아 checks가 비어 있다: 기간 안 매수일 없음(11-03 ~ 11-20, 교차 확인 날짜
    11-05·11-20이 들어 있다), 환율을 못 받음, 첫 매수일(2021-11-26)에 환율이 없음 (결정 d56 조건, 매월 26일)."""
    if fx_not_found:
        api.yahoo.missing.add("USDKRW=X")
    if fx_first_day is not None:
        api.yahoo.extra["USDKRW=X"] = payload_from("USDKRW=X", fx_first_day)
    body = _backtest(api.client, **changes)
    assert body["results"] == []
    assert [e["symbol"] for e in body["errors"]] == ["QLD"]
    assert body["checks"] == NO_CHECKS


def test_backtest_unknown_symbol_is_not_checked_and_qld_checks_stay(
    api: Api, v2_backtest: dict[str, Any]
) -> None:
    """없는 종목은 errors에만 있고 점검하지 않는다. 받은 QLD의 점검은 9-8과 같다."""
    body = _backtest(api.client, symbols=["QLD", "XXXX"])
    assert body["errors"] == [{"symbol": "XXXX", "message": "'XXXX' 종목을 찾을 수 없습니다."}]
    assert body["checks"] == v2_backtest["checks"]


# kind별 칸과 자리수 (이슈 #101 응답 모양)


def test_backtest_korean_stock_split_gap_and_flat_rows_have_kind_fields(api: Api) -> None:
    """split·mismatch·cross_check 줄은 symbol·date·pct·split·base·leverage·expected_pct·diff_pp이고, 짝 표 밖
    종목의 분할은 기초 ETF 넷이 null이다 ("2:1" 분할, "1:2" 병합). gap·flat 줄은 symbol·start·end·days·price이고
    price는 flat만(종목 통화 가격과 같은 4자리), gap은 null이다. 순서는 끝 날짜로 잰 최근 날짜부터이고 (8-4),
    교차 확인이 없으니 moves는 {}다."""
    api.yahoo.extra["005930.KS"] = _korean_stock_with_split_gap_flat()
    body = _backtest(api.client, symbols=["005930.KS"])
    assert body["errors"] == []
    assert body["checks"] == {
        "items": [
            {
                "kind": "flat",
                "symbol": "005930.KS",
                "start": "2026-10-12",
                "end": "2026-10-19",
                "days": 6,
                "price": 234567.8912,
            },
            {
                "kind": "gap",
                "symbol": "005930.KS",
                "start": "2026-09-04",
                "end": "2026-09-16",
                "days": 7,
                "price": None,
            },
            {
                "kind": "split",
                "symbol": "005930.KS",
                "date": "2026-08-05",
                "pct": 100.0,
                "split": "1:2",
                **NO_BASE_VALUES,
            },
            {
                "kind": "split",
                "symbol": "005930.KS",
                "date": "2026-08-04",
                "pct": -50.0,
                "split": "2:1",
                **NO_BASE_VALUES,
            },
        ],
        "moves": {},
    }


def test_backtest_moves_tiny_drop_rounds_to_positive_zero(api: Api) -> None:
    """점검 값은 round(x, 1) + 0.0이다 (이슈 #101): 005930.KS 2026-11-20을 앞 거래일보다 0.01% 낮게 바꾸면 그날
    등락이 1자리로 −0.0이 되는데 응답은 0.0이다. 그날은 QLD 교차 확인 날이라 moves에 두 종목이 종목 순서로 든다."""
    day = date(2026, 11, 20)
    series = load_series("005930.KS")
    before = series.close[series.dates.index(day) - 1]
    api.yahoo.extra["005930.KS"] = payload_with_closes("005930.KS", {day: before * 0.9999})
    body = _backtest(api.client, symbols=["QLD", "005930.KS"])
    assert body["errors"] == []
    moves = body["checks"]["moves"][day.isoformat()]
    assert list(moves.items()) == [("QLD", -10.9), ("005930.KS", 0.0)]
    assert math.copysign(1.0, moves["005930.KS"]) == 1.0


def test_openapi_backtest_response_shows_checks_models_split_by_kind(api: Api) -> None:
    """/docs가 읽는 스키마에 checks 모양이 있다 (이슈 #101): BacktestResponse의 chart와 errors 사이 checks(ChecksOut
    {items, moves}). items는 kind로 가르는 DayCheckOut·RangeCheckOut·BaseMissingOut이고, 칸은 이슈의 kind별 칸과
    같다. StrategyResponse에는 없다."""
    components = api.client.get("/openapi.json").json()["components"]["schemas"]
    backtest = components["BacktestResponse"]
    assert list(backtest["properties"]) == ["params", "results", "chart", "checks", "errors"]
    assert "checks" in backtest["required"]
    assert "checks" not in components["StrategyResponse"]["properties"]
    checks = components["ChecksOut"]
    assert list(checks["properties"]) == ["items", "moves"]
    discriminator = checks["properties"]["items"]["items"]["discriminator"]
    assert discriminator["propertyName"] == "kind"
    assert {kind: ref.rsplit("/", 1)[-1] for kind, ref in discriminator["mapping"].items()} == {
        "split": "DayCheckOut",
        "mismatch": "DayCheckOut",
        "cross_check": "DayCheckOut",
        "gap": "RangeCheckOut",
        "flat": "RangeCheckOut",
        "base_missing": "BaseMissingOut",
    }
    day_fields = {"symbol", "date", "pct", "split", "base", "leverage", "expected_pct", "diff_pp"}
    assert set(components["DayCheckOut"]["properties"]) == {"kind", *day_fields}
    assert set(components["RangeCheckOut"]["properties"]) == {
        "kind",
        "symbol",
        "start",
        "end",
        "days",
        "price",
    }
    assert set(components["BaseMissingOut"]["properties"]) == {"kind", "symbol", "base", "through"}


def test_check_kind_types_are_engine_kinds() -> None:
    """schemas는 engine을 import하지 않아 kind 값을 따로 둔다 (설계 메모 #101). 엔진의 DayKind·RangeKind와 같은
    값·순서인지 본다."""
    assert get_args(schemas.DayCheckKind) == get_args(engine.DayKind)
    assert get_args(schemas.RangeCheckKind) == get_args(engine.RangeKind)


# /api/strategy는 점검하지 않는다 (이슈 #101 범위 밖)


def test_strategy_response_has_no_checks_and_skips_base_etf(api: Api) -> None:
    """/api/strategy에는 checks가 없고 Yahoo 호출 수는 지금과 같다. SOXL은 기초 ETF SOXX가 기준 종목 QQQ와 달라
    기초 ETF를 받으면 호출이 는다."""
    body = _strategy(api.client, symbol="SOXL")
    assert "checks" not in body
    assert "checks" not in body["result"]
    assert "checks" not in schemas.StrategyResponse.model_fields
    assert _called(api.yahoo) == Counter({"SOXL": 1, "USDKRW=X": 1, "QQQ": 1})


# ---------- POST /api/ask: 말로 묻기 (F-25, 이슈 #119) ----------
# 기준은 이슈 #119 본문의 완료 기준과 설계 메모(문구 표, 응답 모양, 하루 한도 세는 때, 로그 한 줄)다.
# asker는 결과·오류를 정해 둔 FakeAsker, Yahoo 검색은 FakeYahoo.search_payload(검색어와 상관없이 같은 답)다.
# 실제 Claude·Yahoo는 부르지 않는다. 서버는 asker를 넣어 켜서 Claude Code 찾기·판정을 타지 않는다.

ASK_TODAY = date(2026, 12, 10)  # 이슈 완료 기준의 오늘 (한국 날짜)
ASK_NEXT_DAY = date(2026, 12, 11)
COMPARE_QUESTION = "QQQ와 QLD를 최근 2년 비교해 줘"  # 완료 기준 첫 줄의 질문
MARK = "ASKMARK-7f3a"  # 질문 글이 남으면 안 되는 곳(로그, 422 본문, Yahoo 검색어)에서 찾는 표식
YEARS_2: dict[str, Any] = {"kind": "years", "years": 2, "start": None, "end": None}  # 모델 출력 꼴
# 조건 패널의 처음 값: /api/backtest 요청 칸에서 ma_days·switch_ref·include_daily를 뺀 12칸
ASK_PANEL: dict[str, Any] = {
    "symbols": ["QQQ", "QLD"],
    "start": "2021-12-11",
    "end": "2026-12-10",
    "freq": "monthly",
    "anchor": 1,
    "amount": 2_000_000,
    "currency": "KRW",
    "fractional": True,
    "fee_pct": 0,
    "tax": False,
    "rule": "none",
    "include_fx": True,
}
# 위 패널을 main이 칸마다 옮긴 값 (asker가 받는 지금 조건)
ASK_PANEL_CONDITIONS = ask.PanelConditions(
    symbols=("QQQ", "QLD"),
    start=date(2021, 12, 11),
    end=date(2026, 12, 10),
    freq="monthly",
    anchor=1,
    amount=2_000_000,
    currency="KRW",
    fractional=True,
    fee_pct=0,
    tax=False,
    rule="none",
    include_fx=True,
)
COMPARE_ANSWER = ask.parse_output(COMPARE_OUTPUT, question=COMPARE_QUESTION)
# 이 순서대로 모두 확인되는 아홉 종목 (완료 기준: 확인된 종목 9개)
NINE_CODES = ("QQQ", "QLD", "TQQQ", "SOXL", "SPY", "VOO", "SCHD", "IVV", "DIA")
BACKENDS = ["claude-code", "api"]

# 문구: 이슈 #119 본문 "안내 문구"·"실패 문구"와 설계 메모 "문구" 표 글자 그대로 (claude-code의 no_key·auth는
# 2026-12-11 사용자 답으로 고친 것)
ASK_NOTICES = {
    "advice": "종목 추천과 전망은 답하지 않습니다. 과거에 이렇게 샀다면 어땠는지만 계산합니다.",
    "ignored": "조건 패널에 없는 내용은 반영하지 않았습니다.",
    "off_topic": "적립식 백테스트 조건을 묻는 질문이 아니어서 계산하지 않았습니다.",
    "not_understood": (
        "질문에서 조건을 찾지 못했습니다. 종목·기간·주기·금액을 넣어 다시 물어봐 주세요."
    ),
    "refused": "Claude가 이 질문에는 답하지 않았습니다. 질문을 바꿔 다시 물어봐 주세요.",
}
NO_KEY_MESSAGES = {
    "api": 'Claude API 키가 없어 말로 묻기를 쓸 수 없습니다. 준비 방법은 README의 "말로 묻기 준비"에 있습니다.',
    "claude-code": (
        "이 PC에서 Claude Code를 찾지 못했거나 실행하지 못해 말로 묻기를 쓸 수 없습니다. "
        '설치한 뒤 서버를 다시 켜 주세요. 준비 방법은 README의 "말로 묻기 준비"에 있습니다.'
    ),
}
TIMEOUT_MESSAGE = "30초 안에 답을 받지 못했습니다. 잠시 뒤 다시 물어봐 주세요."
# AskError kind → (HTTP 상태, 방법 → message)
ASK_FAILURES: dict[str, tuple[int, dict[str, str]]] = {
    "timeout": (504, {"api": TIMEOUT_MESSAGE, "claude-code": TIMEOUT_MESSAGE}),
    "auth": (
        502,
        {
            "api": "Claude API 키가 받아들여지지 않았습니다. 키를 확인해 주세요.",
            "claude-code": (
                "Claude Code에 로그인돼 있지 않거나 로그인이 받아들여지지 않았습니다. "
                "터미널에서 claude를 켜 로그인한 뒤 다시 물어봐 주세요."
            ),
        },
    ),
    "busy": (
        503,
        {
            "api": "Claude API가 지금 요청을 받지 못합니다. 잠시 뒤 다시 물어봐 주세요.",
            "claude-code": (
                "Claude 사용량 한도에 닿았거나 Claude가 지금 요청을 받지 못합니다. "
                "잠시 뒤 다시 물어봐 주세요."
            ),
        },
    ),
    "upstream": (
        502,
        {
            "api": "Claude API를 부르지 못했습니다. 잠시 뒤 다시 물어봐 주세요.",
            "claude-code": "Claude Code를 부르지 못했습니다. 잠시 뒤 다시 물어봐 주세요.",
        },
    ),
}
FAILURE_CASES = [(kind, backend) for kind in ASK_FAILURES for backend in BACKENDS]
LOOKUP_MESSAGE = "종목을 확인하지 못했습니다. 잠시 뒤 다시 물어봐 주세요."
QUESTION_MESSAGE = "질문은 1~300자로 넣어 주세요"  # 422 field question
QUESTION_CHARS_MESSAGE = "질문에 쓸 수 없는 글자가 있습니다"  # 422 field question (UTF-8로 못 바꿈)
PANEL_MESSAGE = (
    "조건 패널 값을 읽지 못했습니다. 새로고침한 뒤 다시 물어봐 주세요"  # 422 field conditions
)


class Today:
    """바꿀 수 있는 오늘(한국 날짜). 처음은 ASK_TODAY이고 부른 수를 센다."""

    def __init__(self) -> None:
        self.day = ASK_TODAY
        self.count = 0

    def __call__(self) -> date:
        self.count += 1
        return self.day


@dataclasses.dataclass
class AskApi:
    """말로 묻기 테스트용 서버 하나: TestClient, 가짜 Yahoo, 가짜 Asker, 오늘, 캐시 폴더."""

    client: TestClient
    yahoo: FakeYahoo
    asker: FakeAsker
    today: Today
    data_dir: Path


@contextmanager
def _serve_ask(
    tmp_path: Path,
    *,
    backend: str = "claude-code",
    limit: int = 50,
    asker: FakeAsker | None = None,
    raise_server_exceptions: bool = True,
) -> Iterator[AskApi]:
    """asker를 넣은 서버 (찾기·판정을 타지 않는다). 방법(ASK_BACKEND)과 하루 한도는 Settings로 준다.
    raise_server_exceptions가 False면 서버 오류를 500 응답으로 받는다."""
    fake = asker if asker is not None else FakeAsker()
    today = Today()
    data_dir = tmp_path / "data"
    with _fake_market(data_dir) as (market, yahoo, _):
        settings = Settings(data_dir=data_dir, ask_backend=backend, ask_daily_limit=limit)  # type: ignore[arg-type]
        server = create_app(settings, market=market, today=today, asker=fake)
        with TestClient(server, raise_server_exceptions=raise_server_exceptions) as client:
            yield AskApi(client, yahoo, fake, today, data_dir)


@pytest.fixture
def ask_api(tmp_path: Path) -> Iterator[AskApi]:
    """기본 방법(claude-code), 하루 한도 50인 서버. asker 결과와 검색 답은 테스트가 정한다."""
    with _serve_ask(tmp_path) as server:
        yield server


def _quotes(*codes: str, quote_type: str = "ETF") -> dict[str, Any]:
    """Yahoo 검색 응답: 코드마다 한 줄."""
    return {
        "quotes": [
            {"symbol": code, "shortname": code, "exchDisp": "NYSEArca", "quoteType": quote_type}
            for code in codes
        ]
    }


def _ask(client: TestClient, question: str, **panel_changes: Any) -> httpx.Response:
    """처음 패널 값(ASK_PANEL)을 panel_changes로 고쳐 POST /api/ask에 본문으로 보낸다."""
    body = {"question": question, "conditions": {**ASK_PANEL, **panel_changes}}
    return client.post("/api/ask", json=body)


def _answer(question: str, **output: Any) -> ask.AskResult:
    """FakeAsker가 돌려줄 결과: 모델 출력(ask_output)을 ask.parse_output으로 바꾼 것."""
    return ask.parse_output(ask_output(**output), question=question)


def _main_lines(caplog: pytest.LogCaptureFixture) -> list[logging.LogRecord]:
    return [record for record in caplog.records if record.name == "src.main"]


# 완료 기준


def test_ask_compare_question_fills_symbols_and_period_only_with_usage_one(
    ask_api: AskApi,
) -> None:
    """완료 기준 1: 응답 전체가 정확히 이 모양이다 (질문에 없던 칸은 키가 없다). asker는 앞뒤 공백을 뺀 질문,
    칸마다 옮긴 지금 조건, 오늘(2026-12-10)을 받는다. 종목 확인은 검색 두 번이고 질문 글은 되돌려 주지 않는다."""
    ask_api.asker.result = COMPARE_ANSWER
    ask_api.yahoo.search_payload = _quotes("QQQ", "QLD")
    response = _ask(ask_api.client, f"  {COMPARE_QUESTION} \n")
    assert response.status_code == 200
    assert response.json() == {
        "outcome": "filled",
        "conditions": {"symbols": ["QQQ", "QLD"], "period": {"kind": "years", "years": 2}},
        "notices": [],
        "usage": {"used": 1, "limit": 50},
    }
    assert ask_api.asker.calls == [(COMPARE_QUESTION, ASK_PANEL_CONDITIONS, ASK_TODAY)]
    assert ask_api.yahoo.calls == ["/v1/finance/search"] * 2
    assert COMPARE_QUESTION not in response.text


def test_ask_api_backend_with_fake_sdk_transport_fills_compare_question(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, outbound: list[str], claude_runs: list[str]
) -> None:
    """이슈 #118: ASK_BACKEND=api이고 asker를 넣지 않은 서버다. 켤 때 ask.connect가 진짜 SDK 클라이언트를 만들고
    (가짜 키), 첫 질문이 그 클라이언트로 가짜 Claude API에 한 번 가서 완료 기준 1과 같은 200 filled가 된다.

    SDK의 전송만 httpx2.MockTransport로 바꿔 끼워 바깥 요청은 없다 (이슈 #118 설계 메모 "테스트를 둘 곳")."""
    import anthropic
    import httpx2

    sent: list[httpx2.Request] = []

    async def claude_api(request: httpx2.Request) -> httpx2.Response:
        sent.append(request)
        text_block = {"type": "text", "text": json.dumps(COMPARE_OUTPUT)}
        return httpx2.Response(200, json=sdk_message([text_block]))

    real = anthropic.AsyncAnthropic

    def with_fake_transport(**kwargs: Any) -> anthropic.AsyncAnthropic:
        transport = httpx2.MockTransport(claude_api)
        return real(**kwargs, http_client=anthropic.DefaultAsyncHttpxClient(transport=transport))

    monkeypatch.setattr(anthropic, "AsyncAnthropic", with_fake_transport)
    monkeypatch.setenv("ANTHROPIC_API_KEY", "test")
    data_dir = tmp_path / "data"
    settings = Settings(data_dir=data_dir, ask_backend="api", ask_daily_limit=50)
    with _fake_market(data_dir) as (market, yahoo, _):
        yahoo.search_payload = _quotes("QQQ", "QLD")
        server = create_app(settings, market=market, today=Today())
        with TestClient(server) as client:
            status = client.get("/api/ask")
            response = _ask(client, COMPARE_QUESTION)
    assert status.json() == {"available": True, "max_chars": 300, "backend": "api"}
    assert response.status_code == 200
    assert response.json() == {
        "outcome": "filled",
        "conditions": {"symbols": ["QQQ", "QLD"], "period": {"kind": "years", "years": 2}},
        "notices": [],
        "usage": {"used": 1, "limit": 50},
    }
    assert [(request.method, request.url.path) for request in sent] == [("POST", "/v1/messages")]
    body = json.loads(sent[0].content)
    assert body["model"] == settings.ask_model
    prompt = json.loads(body["messages"][0]["content"])
    assert (prompt["question"], prompt["today"]) == (COMPARE_QUESTION, "2026-12-10")
    assert yahoo.calls == ["/v1/finance/search"] * 2
    assert outbound == []
    assert claude_runs == []


def test_ask_unknown_symbol_is_left_out_with_not_found_notice(ask_api: AskApi) -> None:
    """완료 기준 2: QQQ는 검색에 있고 AAA는 없다 → QQQ만 채우고 not_found(일부) 안내."""
    question = "QQQ와 AAA를 최근 2년 비교해 줘"
    ask_api.asker.result = _answer(question, symbols=ask_symbols("QQQ", "AAA"), period=YEARS_2)
    ask_api.yahoo.search_payload = _quotes("QQQ")
    response = _ask(ask_api.client, question)
    assert response.status_code == 200
    assert response.json() == {
        "outcome": "filled",
        "conditions": {"symbols": ["QQQ"], "period": {"kind": "years", "years": 2}},
        "notices": [
            {
                "kind": "not_found",
                "message": "찾지 못한 종목: AAA. 코드나 영문 이름으로 다시 물어봐 주세요.",
            }
        ],
        "usage": {"used": 1, "limit": 50},
    }


def test_ask_no_symbol_confirmed_returns_none_with_empty_conditions(ask_api: AskApi) -> None:
    """완료 기준 3: 종목을 모두 못 찾으면 기간이 있어도 none이고 conditions는 {}다 (다른 종목으로 계산되지 않게)."""
    question = "AAA와 BBB를 최근 2년 비교해 줘"
    ask_api.asker.result = _answer(question, symbols=ask_symbols("AAA", "BBB"), period=YEARS_2)
    ask_api.yahoo.search_payload = _quotes("QQQ")
    response = _ask(ask_api.client, question)
    assert response.status_code == 200
    assert response.json() == {
        "outcome": "none",
        "conditions": {},
        "notices": [
            {
                "kind": "not_found",
                "message": (
                    "찾지 못한 종목: AAA, BBB. 종목을 하나도 확인하지 못해 계산하지 않았습니다. "
                    "코드나 영문 이름으로 다시 물어봐 주세요."
                ),
            }
        ],
        "usage": {"used": 1, "limit": 50},
    }


@pytest.mark.parametrize(
    ("codes", "dropped"),
    [(NINE_CODES, "DIA"), ((*NINE_CODES, "QQQM"), "DIA, QQQM")],
    ids=["nine", "ten"],
)
def test_ask_nine_confirmed_symbols_fill_first_eight_with_too_many_notice(
    ask_api: AskApi, codes: tuple[str, ...], dropped: str
) -> None:
    """완료 기준 4: 확인된 종목이 8개를 넘으면 질문 순서로 앞의 8개만 채우고, 넣지 않은 코드를 too_many로 알린다."""
    question = " ".join(codes) + " 최근 2년"
    ask_api.asker.result = _answer(question, symbols=ask_symbols(*codes), period=YEARS_2)
    ask_api.yahoo.search_payload = _quotes(*codes)
    response = _ask(ask_api.client, question)
    assert response.status_code == 200
    body = response.json()
    assert body["outcome"] == "filled"
    assert body["conditions"] == {
        "symbols": list(codes[:8]),
        "period": {"kind": "years", "years": 2},
    }
    assert body["notices"] == [
        {
            "kind": "too_many",
            "message": f"종목은 8개까지라 앞의 8개만 넣었습니다. 넣지 않은 종목: {dropped}.",
        }
    ]


def test_ask_advice_with_two_symbols_is_filled_with_advice_notice(ask_api: AskApi) -> None:
    """완료 기준 5: 추천을 묻는 표시 + 종목 둘 → filled이고 advice 안내가 있다."""
    question = "QQQ와 QLD 중 뭘 사야 해?"
    ask_api.asker.result = _answer(question, symbols=ask_symbols("QQQ", "QLD"), asks_advice=True)
    ask_api.yahoo.search_payload = _quotes("QQQ", "QLD")
    response = _ask(ask_api.client, question)
    assert response.status_code == 200
    assert response.json() == {
        "outcome": "filled",
        "conditions": {"symbols": ["QQQ", "QLD"]},
        "notices": [{"kind": "advice", "message": ASK_NOTICES["advice"]}],
        "usage": {"used": 1, "limit": 50},
    }


def test_ask_off_topic_returns_none_with_off_topic_notice_without_search(ask_api: AskApi) -> None:
    """완료 기준 5: 앱과 무관 표시면 조건 칸이 있어도 none이고 off_topic 안내다. 종목 확인(Yahoo)도 하지 않는다."""
    question = "QQQ 최근 2년 말고 오늘 날씨 알려 줘"
    ask_api.asker.result = _answer(
        question, symbols=ask_symbols("QQQ"), period=YEARS_2, off_topic=True
    )
    ask_api.yahoo.search_payload = _quotes("QQQ")
    response = _ask(ask_api.client, question)
    assert response.status_code == 200
    assert response.json() == {
        "outcome": "none",
        "conditions": {},
        "notices": [{"kind": "off_topic", "message": ASK_NOTICES["off_topic"]}],
        "usage": {"used": 1, "limit": 50},
    }
    assert ask_api.yahoo.calls == []


def test_ask_daily_limit_two_third_request_is_429_and_next_day_starts_at_one(
    tmp_path: Path,
) -> None:
    """완료 기준 6: 한도 2로 만든 앱의 셋째 요청은 429 limit이고 asker를 부르지 않는다. 오늘이 2026-12-11로
    바뀌면 다시 200이고 used는 1부터다 (그날 날짜를 asker에도 넘긴다)."""
    asker = FakeAsker(result=COMPARE_ANSWER)
    with _serve_ask(tmp_path, limit=2, asker=asker) as server:
        server.yahoo.search_payload = _quotes("QQQ", "QLD")
        first = _ask(server.client, COMPARE_QUESTION)
        second = _ask(server.client, COMPARE_QUESTION)
        third = _ask(server.client, COMPARE_QUESTION)
        calls_by_third = len(asker.calls)
        server.today.day = ASK_NEXT_DAY
        next_day = _ask(server.client, COMPARE_QUESTION)
    assert [first.status_code, second.status_code] == [200, 200]
    assert [first.json()["usage"], second.json()["usage"]] == [
        {"used": 1, "limit": 2},
        {"used": 2, "limit": 2},
    ]
    assert third.status_code == 429
    assert third.json() == {
        "detail": {
            "code": "limit",
            "message": (
                "오늘 질문 한도 2회를 다 썼습니다. 한국 시각 자정이 지나면 다시 쓸 수 있습니다."
            ),
        }
    }
    assert calls_by_third == 2
    assert next_day.status_code == 200
    assert next_day.json()["usage"] == {"used": 1, "limit": 2}
    assert asker.calls[-1][2] == ASK_NEXT_DAY


@pytest.mark.parametrize("backend", BACKENDS, ids=BACKENDS)
def test_ask_unavailable_asker_returns_503_no_key_by_backend_without_call_or_count(
    tmp_path: Path, backend: str
) -> None:
    """완료 기준 7: available false면 503 no_key이고 방법마다 문구가 다르다. asker도 Yahoo도 부르지 않고 한도도
    쓰지 않는다: 그 뒤 available true인 첫 요청의 used가 1이다."""
    asker = FakeAsker(available=False, result=COMPARE_ANSWER)
    with _serve_ask(tmp_path, backend=backend, asker=asker) as server:
        server.yahoo.search_payload = _quotes("QQQ", "QLD")
        refused = _ask(server.client, COMPARE_QUESTION)
        calls_while_off = list(asker.calls)
        yahoo_while_off = list(server.yahoo.calls)
        asker.available = True
        allowed = _ask(server.client, COMPARE_QUESTION)
    assert refused.status_code == 503
    assert refused.json() == {"detail": {"code": "no_key", "message": NO_KEY_MESSAGES[backend]}}
    assert calls_while_off == []
    assert yahoo_while_off == []
    assert allowed.status_code == 200
    assert allowed.json()["usage"] == {"used": 1, "limit": 50}


NO_QUESTION = object()  # 본문에 question 키를 넣지 않는다
# id → (question 값, 422 message). 짝 없는 서로게이트는 JSON 이스케이프(\ud800)로 실려 서버에서 그대로 살아난다
BAD_QUESTIONS: dict[str, tuple[object, str]] = {
    "301-chars": ("가" * 301, QUESTION_MESSAGE),
    "spaces-only": (" \t\n　 ", QUESTION_MESSAGE),
    "empty": ("", QUESTION_MESSAGE),
    "missing": (NO_QUESTION, QUESTION_MESSAGE),
    "null": (None, QUESTION_MESSAGE),
    "number": (123, QUESTION_MESSAGE),
    "lone-surrogate": ("QQQ \ud800 최근 2년", QUESTION_CHARS_MESSAGE),
}


@pytest.mark.parametrize(
    ("question", "message"), list(BAD_QUESTIONS.values()), ids=list(BAD_QUESTIONS)
)
def test_ask_bad_question_returns_422_question_without_call(
    ask_api: AskApi, question: object, message: str
) -> None:
    """완료 기준 8: 질문이 앞뒤 공백을 뺀 1~300자가 아니거나 글이 아니거나 UTF-8로 바꿀 수 없으면 422
    field question이다. asker·Yahoo를 부르지 않고 한도도 쓰지 않는다 (다음 요청의 used가 1)."""
    ask_api.asker.result = COMPARE_ANSWER
    ask_api.yahoo.search_payload = _quotes("QQQ", "QLD")
    body: dict[str, Any] = {"conditions": ASK_PANEL}
    if question is not NO_QUESTION:
        body["question"] = question
    response = ask_api.client.post(
        "/api/ask", content=json.dumps(body), headers={"content-type": "application/json"}
    )
    assert response.status_code == 422
    assert response.json() == {"detail": [{"field": "question", "message": message}]}
    assert ask_api.asker.calls == []
    assert ask_api.yahoo.calls == []
    assert _ask(ask_api.client, COMPARE_QUESTION).json()["usage"] == {"used": 1, "limit": 50}


@pytest.mark.parametrize("text", ["가" * 300, "\U0001f600" * 300], ids=["hangul-300", "emoji-300"])
def test_ask_question_of_300_chars_with_spaces_is_accepted(ask_api: AskApi, text: str) -> None:
    """경계: 앞뒤 공백을 빼면 300자(코드 포인트)인 질문은 받고, asker에는 공백을 뺀 글이 간다."""
    ask_api.asker.result = COMPARE_ANSWER
    ask_api.yahoo.search_payload = _quotes("QQQ", "QLD")
    response = _ask(ask_api.client, f"  {text}\n ")
    assert response.status_code == 200
    assert [call[0] for call in ask_api.asker.calls] == [text]


# id → (패널 고칠 것, asker가 받을 지금 조건에서 ASK_PANEL_CONDITIONS와 다른 칸)
FAILING_PANELS: dict[str, tuple[dict[str, Any], dict[str, Any]]] = {
    "empty-and-out-of-range": (
        {"symbols": [], "start": "", "amount": None, "fee_pct": 99, "anchor": 40},
        {"symbols": (), "start": None, "amount": None, "fee_pct": 99, "anchor": 40},
    ),
    "reversed-future-dates-negative-amount": (
        {
            "start": "2027-01-01",
            "end": "",
            "freq": "weekly",
            "anchor": 9,
            "amount": -5,
            "fee_pct": None,
        },
        {
            "start": date(2027, 1, 1),
            "end": None,
            "freq": "weekly",
            "anchor": 9,
            "amount": -5,
            "fee_pct": None,
        },
    ),
}


@pytest.mark.parametrize(
    ("changes", "expected"), list(FAILING_PANELS.values()), ids=list(FAILING_PANELS)
)
def test_ask_panel_failing_checks_is_accepted(
    ask_api: AskApi, changes: dict[str, Any], expected: dict[str, Any]
) -> None:
    """완료 기준 8: 조건 패널이 검사에 걸린 상태(종목 0개, 빈 날짜, 금액 없음, 범위 밖 기준일·수수료)여도 200이다.
    요청은 형만 보고, 빈 날짜("")는 None으로 asker에 넘긴다."""
    ask_api.asker.result = COMPARE_ANSWER
    ask_api.yahoo.search_payload = _quotes("QQQ", "QLD")
    response = _ask(ask_api.client, COMPARE_QUESTION, **changes)
    assert response.status_code == 200
    assert response.json()["outcome"] == "filled"
    assert ask_api.asker.calls[0][1] == dataclasses.replace(ASK_PANEL_CONDITIONS, **expected)


def test_ask_panel_with_backtest_only_fields_drops_them(ask_api: AskApi) -> None:
    """패널에 /api/backtest에만 있는 칸(ma_days·switch_ref·include_daily)이 와도 보지 않고 버린다."""
    ask_api.asker.result = COMPARE_ANSWER
    ask_api.yahoo.search_payload = _quotes("QQQ", "QLD")
    response = _ask(
        ask_api.client, COMPARE_QUESTION, ma_days=50, switch_ref="QQ Q", include_daily="yes"
    )
    assert response.status_code == 200
    assert ask_api.asker.calls[0][1] == ASK_PANEL_CONDITIONS


_PANEL_WITHOUT_CURRENCY = {name: value for name, value in ASK_PANEL.items() if name != "currency"}
# id → 본문의 conditions 값. None이면 conditions 키를 넣지 않는다
MALFORMED_PANELS: dict[str, dict[str, Any] | None] = {
    "nine-symbols": {**ASK_PANEL, "symbols": [f"S{i}" for i in range(9)]},
    "code-21-chars": {**ASK_PANEL, "symbols": ["A" * 21]},
    "symbol-not-text": {**ASK_PANEL, "symbols": [1]},
    "impossible-date": {**ASK_PANEL, "start": "2026-02-31"},
    "slash-date": {**ASK_PANEL, "end": "2026/12/10"},
    "unknown-freq": {**ASK_PANEL, "freq": "yearly"},
    "unknown-currency": {**ASK_PANEL, "currency": "JPY"},
    "unknown-rule": {**ASK_PANEL, "rule": "lump_sum"},
    "amount-text": {**ASK_PANEL, "amount": "many"},
    "missing-currency": _PANEL_WITHOUT_CURRENCY,
    "no-conditions": None,
    # 칸이 여럿 틀려도 422는 한 줄이다 (같은 field·message 줄을 되풀이하지 않는다)
    "two-fields-wrong": {**ASK_PANEL, "freq": "yearly", "currency": "JPY"},
    "three-symbols-not-text": {**ASK_PANEL, "symbols": [1, 2, 3]},
}


@pytest.mark.parametrize("conditions", list(MALFORMED_PANELS.values()), ids=list(MALFORMED_PANELS))
def test_ask_malformed_panel_returns_422_conditions_without_call(
    ask_api: AskApi, conditions: dict[str, Any] | None
) -> None:
    """설계 메모 "새로 정함 3": 종목 8개·코드 20자를 넘거나 형이 틀리면(화면 버그) 422 field conditions다.
    asker를 부르지 않고 한도도 쓰지 않는다."""
    ask_api.asker.result = COMPARE_ANSWER
    ask_api.yahoo.search_payload = _quotes("QQQ", "QLD")
    body: dict[str, Any] = {"question": COMPARE_QUESTION}
    if conditions is not None:
        body["conditions"] = conditions
    response = ask_api.client.post("/api/ask", json=body)
    assert response.status_code == 422
    assert response.json() == {"detail": [{"field": "conditions", "message": PANEL_MESSAGE}]}
    assert ask_api.asker.calls == []
    assert _ask(ask_api.client, COMPARE_QUESTION).json()["usage"] == {"used": 1, "limit": 50}


@pytest.mark.parametrize(
    ("kind", "backend"), FAILURE_CASES, ids=[f"{kind}-{backend}" for kind, backend in FAILURE_CASES]
)
def test_ask_failure_kind_maps_to_status_and_backend_message(
    tmp_path: Path, kind: str, backend: str
) -> None:
    """완료 기준 9: asker의 AskError timeout·auth·busy·upstream → 504·502·503·502이고 message는 방법별 문구다
    (auth·busy·upstream은 AskError 메시지가 아니라 main의 표). 부른 뒤라 실패도 세어 다음 요청의 used가 2다."""
    asker = FakeAsker(error=ask.AskError(kind))  # type: ignore[arg-type]
    with _serve_ask(tmp_path, backend=backend, asker=asker) as server:
        server.yahoo.search_payload = _quotes("QQQ", "QLD")
        failed = _ask(server.client, COMPARE_QUESTION)
        asker.error, asker.result = None, COMPARE_ANSWER
        after = _ask(server.client, COMPARE_QUESTION)
    status, messages = ASK_FAILURES[kind]
    assert failed.status_code == status
    assert failed.json() == {"detail": {"code": kind, "message": messages[backend]}}
    assert len(asker.calls) == 2
    assert after.status_code == 200
    assert after.json()["usage"] == {"used": 2, "limit": 50}
    assert server.yahoo.calls == ["/v1/finance/search"] * 2  # 실패한 요청은 종목을 확인하지 않는다


def test_ask_search_failure_returns_503_lookup_and_counts(ask_api: AskApi) -> None:
    """완료 기준 10: 종목 검색이 실패하면(FakeYahoo.fail) 503 lookup이다. asker를 부른 뒤라 센다."""
    ask_api.asker.result = COMPARE_ANSWER
    ask_api.yahoo.fail = True
    failed = _ask(ask_api.client, COMPARE_QUESTION)
    ask_api.yahoo.fail = False
    ask_api.yahoo.search_payload = _quotes("QQQ", "QLD")
    after = _ask(ask_api.client, COMPARE_QUESTION)
    assert failed.status_code == 503
    assert failed.json() == {"detail": {"code": "lookup", "message": LOOKUP_MESSAGE}}
    assert after.status_code == 200
    assert after.json()["usage"] == {"used": 2, "limit": 50}


def test_ask_one_search_failure_returns_lookup_and_stops_other_searches(ask_api: AskApi) -> None:
    """검색 하나만 실패해도 503 lookup이고 남은 검색은 끝까지 가지 않는다 (늦게 답할 QLD 검색을 끈다)."""
    ask_api.asker.result = COMPARE_ANSWER
    ask_api.yahoo.search_payload = _quotes("QQQ", "QLD")
    ask_api.yahoo.fail_queries = {"QQQ"}
    ask_api.yahoo.search_delays = {"QLD": 5.0}
    started = time.monotonic()
    response = _ask(ask_api.client, COMPARE_QUESTION)
    elapsed = time.monotonic() - started
    assert response.status_code == 503
    assert response.json() == {"detail": {"code": "lookup", "message": LOOKUP_MESSAGE}}
    assert sorted(ask_api.yahoo.queries) == ["QLD", "QQQ"]  # 둘 다 보냈고
    assert ask_api.yahoo.search_answered == ["QQQ"]  # QLD는 답을 받기 전에 껐다
    assert ask_api.yahoo.in_flight == 0
    assert elapsed < 4


def test_ask_asker_bug_is_500_counted_and_logged_as_error(
    tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    """asker가 AskError가 아닌 예외를 내면(코드 버그) 숨기지 않아 500이다. 부른 뒤라 세고, src.main 한 줄의
    결과 자리는 error다. 질문 글은 로그에 없다."""
    asker = FakeAsker(error=RuntimeError("버그"))
    with _serve_ask(tmp_path, asker=asker, raise_server_exceptions=False) as server:
        server.yahoo.search_payload = _quotes("QQQ", "QLD")
        caplog.set_level(logging.INFO)
        caplog.clear()
        failed = _ask(server.client, COMPARE_QUESTION)
        lines = _main_lines(caplog)
        text = caplog.text
        asker.error, asker.result = None, COMPARE_ANSWER
        after = _ask(server.client, COMPARE_QUESTION)
    assert failed.status_code == 500
    assert len(lines) == 1, [line.getMessage() for line in lines]
    pattern = rf"ask claude-code: {len(COMPARE_QUESTION)}자, error, 확인한 종목 0개, \d+\.\d\ds"
    assert re.fullmatch(pattern, lines[0].getMessage()), lines[0].getMessage()
    assert COMPARE_QUESTION not in text
    assert after.status_code == 200
    assert after.json()["usage"] == {"used": 2, "limit": 50}


def test_ask_touches_only_yahoo_search_and_writes_no_files(
    tmp_path: Path, outbound: list[str]
) -> None:
    """완료 기준 11: 요청 뒤 Yahoo 호출은 /v1/finance/search뿐이고(차트 없음) 캐시 폴더와 tmp_path에 새 파일이 없다."""
    with _serve_ask(tmp_path, asker=FakeAsker(result=COMPARE_ANSWER)) as server:
        server.yahoo.search_payload = _quotes("QQQ", "QLD")
        before = sorted(tmp_path.rglob("*"))
        response = _ask(server.client, COMPARE_QUESTION)
        after = sorted(tmp_path.rglob("*"))
    assert response.status_code == 200
    assert server.yahoo.calls
    assert set(server.yahoo.calls) == {"/v1/finance/search"}
    assert after == before
    assert not server.data_dir.exists()
    assert outbound == []


MARK_QUESTION = f"QQQ와 {MARK} 종목을 최근 2년 비교해 줘"


@pytest.mark.parametrize("backend", BACKENDS, ids=BACKENDS)
def test_ask_logs_one_main_line_without_question_text(
    tmp_path: Path, caplog: pytest.LogCaptureFixture, backend: str
) -> None:
    """완료 기준 12: 로그(모든 로거, INFO)에 질문 글이 없다. 질문과 코드 없는 후보의 asked에 표식을 넣는다.
    src.main 줄은 하나이고 꼴은 "ask <방법>: <글자 수>자, <결과>, 확인한 종목 <수>개, <초>s"다 (설계 메모)."""
    answer = _answer(
        MARK_QUESTION,
        symbols=[{"code": "QQQ", "asked": "QQQ"}, {"code": None, "asked": f"{MARK} 종목"}],
        period=YEARS_2,
    )
    assert answer.conditions.symbols is not None
    assert (
        MARK in answer.conditions.symbols[1].asked
    )  # 표식이 후보에 살아 있어야 이 확인이 뜻이 있다
    with _serve_ask(tmp_path, backend=backend, asker=FakeAsker(result=answer)) as server:
        server.yahoo.search_payload = _quotes("QQQ")
        caplog.set_level(logging.INFO)
        caplog.clear()
        response = _ask(server.client, MARK_QUESTION)
        lines = _main_lines(caplog)
        text = caplog.text
    assert response.status_code == 200
    body = response.json()
    assert body["conditions"]["symbols"] == ["QQQ"]
    assert body["notices"] == [
        {
            "kind": "not_found",
            "message": f"찾지 못한 종목: {MARK} 종목. 코드나 영문 이름으로 다시 물어봐 주세요.",
        }
    ]
    assert MARK not in text
    assert len(lines) == 1, [line.getMessage() for line in lines]
    assert lines[0].levelno == logging.INFO
    pattern = rf"ask {backend}: {len(MARK_QUESTION)}자, filled, 확인한 종목 1개, \d+\.\d\ds"
    assert re.fullmatch(pattern, lines[0].getMessage()), lines[0].getMessage()


LOG_OUTCOMES = ["filled", "none", "no_key", "limit", "timeout", "lookup"]


@pytest.mark.parametrize("outcome", LOG_OUTCOMES, ids=LOG_OUTCOMES)
def test_ask_logs_one_main_line_per_outcome_and_warns_only_for_lookup(
    tmp_path: Path, caplog: pytest.LogCaptureFixture, outcome: str
) -> None:
    """설계 메모 "로그": 422가 아니면 어느 길로 끝나든 src.main 한 줄이고 결과 자리에 filled·none·실패 code가
    들어간다. lookup만 WARNING이고 나머지는 INFO다 (timeout 등은 src.ask가 이미 경고한다)."""
    asker = FakeAsker(result=COMPARE_ANSWER)
    with _serve_ask(tmp_path, limit=1 if outcome == "limit" else 50, asker=asker) as server:
        server.yahoo.search_payload = _quotes("QQQ", "QLD")
        if outcome == "none":
            asker.result = _answer(COMPARE_QUESTION, off_topic=True)
        elif outcome == "no_key":
            asker.available = False
        elif outcome == "limit":
            assert _ask(server.client, COMPARE_QUESTION).status_code == 200  # 한도 1을 다 쓴다
        elif outcome == "timeout":
            asker.error = ask.AskError("timeout")
        elif outcome == "lookup":
            server.yahoo.fail = True
        caplog.set_level(logging.INFO)
        caplog.clear()
        _ask(server.client, COMPARE_QUESTION)
        lines = _main_lines(caplog)
        text = caplog.text
    assert len(lines) == 1, [line.getMessage() for line in lines]
    message = lines[0].getMessage()
    pattern = (
        rf"ask claude-code: {len(COMPARE_QUESTION)}자, {outcome}, 확인한 종목 \d+개, \d+\.\d\ds"
    )
    assert re.fullmatch(pattern, message), message
    assert lines[0].levelno == (logging.WARNING if outcome == "lookup" else logging.INFO)
    assert COMPARE_QUESTION not in text


# 더 볼 것 (설계 메모 "테스트를 둘 곳" 14~27)


@pytest.mark.parametrize("kind", ["not_understood", "refused"], ids=["not-understood", "refused"])
def test_ask_not_understood_and_refused_return_200_none_with_ask_error_text(
    ask_api: AskApi, kind: str
) -> None:
    """알아듣지 못함·거절은 실패가 아니라 200 none이고 안내는 그 kind 하나(str(AskError))다. 부른 뒤라 센다."""
    ask_api.asker.error = ask.AskError(kind)  # type: ignore[arg-type]
    response = _ask(ask_api.client, COMPARE_QUESTION)
    assert response.status_code == 200
    assert response.json() == {
        "outcome": "none",
        "conditions": {},
        "notices": [{"kind": kind, "message": ASK_NOTICES[kind]}],
        "usage": {"used": 1, "limit": 50},
    }
    assert ask_api.yahoo.calls == []


def test_ask_empty_result_from_asker_is_none_with_not_understood_notice(ask_api: AskApi) -> None:
    """안전망: 가짜 asker가 약속을 어겨 조건도 표시도 없는 결과를 내도 none의 notices는 비지 않는다."""
    ask_api.asker.result = ask.AskResult(conditions=ask.AskConditions())
    response = _ask(ask_api.client, COMPARE_QUESTION)
    assert response.status_code == 200
    assert response.json() == {
        "outcome": "none",
        "conditions": {},
        "notices": [{"kind": "not_understood", "message": ASK_NOTICES["not_understood"]}],
        "usage": {"used": 1, "limit": 50},
    }


def test_ask_first_search_hit_with_other_code_is_not_filled(ask_api: AskApi) -> None:
    """검색 첫 결과가 QQQ여도 후보 QQQM으로 바꿔 넣지 않는다 (코드가 똑같을 때만 채운다)."""
    question = "QQQM과 QLD를 최근 2년 비교해 줘"
    ask_api.asker.result = _answer(question, symbols=ask_symbols("QQQM", "QLD"), period=YEARS_2)
    ask_api.yahoo.search_payload = _quotes("QQQ", "QLD")
    response = _ask(ask_api.client, question)
    assert response.status_code == 200
    body = response.json()
    assert body["outcome"] == "filled"
    assert body["conditions"] == {"symbols": ["QLD"], "period": {"kind": "years", "years": 2}}
    assert body["notices"] == [
        {
            "kind": "not_found",
            "message": "찾지 못한 종목: QQQM. 코드나 영문 이름으로 다시 물어봐 주세요.",
        }
    ]


def test_ask_search_match_ignores_case(ask_api: AskApi) -> None:
    """검색 결과 "005930.ks"와 후보 005930.KS는 대소문자만 달라 같은 종목이다. 채우는 것은 후보 코드다."""
    question = "005930.KS 최근 2년"
    ask_api.asker.result = _answer(question, symbols=ask_symbols("005930.KS"), period=YEARS_2)
    ask_api.yahoo.search_payload = _quotes("005930.ks", quote_type="EQUITY")
    response = _ask(ask_api.client, question)
    assert response.status_code == 200
    body = response.json()
    assert body["conditions"] == {"symbols": ["005930.KS"], "period": {"kind": "years", "years": 2}}
    assert body["notices"] == []


def test_ask_candidate_without_code_is_not_searched_and_reported_by_asked_text(
    ask_api: AskApi,
) -> None:
    """코드가 없는 후보(모델이 코드를 모름)는 찾지 않고 못 찾음이다. 안내에는 사용자가 친 글(asked)이 들어간다."""
    question = "삼성전자를 최근 2년 샀다면?"
    ask_api.asker.result = _answer(
        question, symbols=[{"code": None, "asked": "삼성전자"}], period=YEARS_2
    )
    ask_api.yahoo.search_payload = _quotes("005930.KS", quote_type="EQUITY")
    response = _ask(ask_api.client, question)
    assert response.status_code == 200
    assert response.json() == {
        "outcome": "none",
        "conditions": {},
        "notices": [
            {
                "kind": "not_found",
                "message": (
                    "찾지 못한 종목: 삼성전자. 종목을 하나도 확인하지 못해 계산하지 않았습니다. "
                    "코드나 영문 이름으로 다시 물어봐 주세요."
                ),
            }
        ],
        "usage": {"used": 1, "limit": 50},
    }
    assert ask_api.yahoo.queries == []
    assert ask_api.yahoo.calls == []


def test_ask_searches_yahoo_with_codes_only(ask_api: AskApi) -> None:
    """Yahoo 검색어는 후보의 코드뿐이다. 질문 조각(asked)은 보내지 않고, 응답에도 질문 글이 없다."""
    question = f"{MARK} QQQ와 QLD를 최근 2년"
    answer = _answer(
        question,
        symbols=[{"code": "QQQ", "asked": f"{MARK} QQQ"}, {"code": "QLD", "asked": "QLD"}],
        period=YEARS_2,
    )
    assert answer.conditions.symbols is not None
    assert MARK in answer.conditions.symbols[0].asked
    ask_api.asker.result = answer
    ask_api.yahoo.search_payload = _quotes("QQQ", "QLD")
    response = _ask(ask_api.client, question)
    assert response.status_code == 200
    assert sorted(ask_api.yahoo.queries) == ["QLD", "QQQ"]
    assert MARK not in response.text


def test_ask_search_rejecting_query_counts_as_not_found_not_lookup(ask_api: AskApi) -> None:
    """Yahoo가 검색어를 받지 않으면(400 Invalid Search Query) market은 결과 없음이라 lookup이 아니라 못 찾음이다."""
    ask_api.asker.result = COMPARE_ANSWER
    ask_api.yahoo.search_status = 400
    response = _ask(ask_api.client, COMPARE_QUESTION)
    assert response.status_code == 200
    assert response.json()["outcome"] == "none"
    assert response.json()["notices"] == [
        {
            "kind": "not_found",
            "message": (
                "찾지 못한 종목: QQQ, QLD. 종목을 하나도 확인하지 못해 계산하지 않았습니다. "
                "코드나 영문 이름으로 다시 물어봐 주세요."
            ),
        }
    ]


# id → (모델 출력의 표시, 안내 kind 순서)
FLAG_ONLY: dict[str, tuple[dict[str, bool], list[str]]] = {
    "advice": ({"asks_advice": True}, ["advice"]),
    "ignored": ({"unsupported": True}, ["ignored"]),
    "advice-and-ignored": ({"asks_advice": True, "unsupported": True}, ["advice", "ignored"]),
}


@pytest.mark.parametrize(("flags", "kinds"), list(FLAG_ONLY.values()), ids=list(FLAG_ONLY))
def test_ask_flags_only_result_returns_none_with_flag_notices(
    ask_api: AskApi, flags: dict[str, bool], kinds: list[str]
) -> None:
    """채울 칸 없이 표시만 있으면 none이고 conditions는 {}, 안내는 advice → ignored 순이다. 검색하지 않는다."""
    ask_api.asker.result = _answer("뭘 사야 오를까?", **flags)
    response = _ask(ask_api.client, "뭘 사야 오를까?")
    assert response.status_code == 200
    assert response.json() == {
        "outcome": "none",
        "conditions": {},
        "notices": [{"kind": kind, "message": ASK_NOTICES[kind]} for kind in kinds],
        "usage": {"used": 1, "limit": 50},
    }
    assert ask_api.yahoo.calls == []


def test_ask_notices_come_in_not_found_too_many_advice_ignored_order(ask_api: AskApi) -> None:
    """filled의 안내 순서는 not_found → too_many → advice → ignored다 (설계 메모 outcome과 notices 표)."""
    codes = (NINE_CODES[0], "AAA", *NINE_CODES[1:])
    question = " ".join(codes) + " 뭐가 오를까"
    ask_api.asker.result = _answer(
        question,
        symbols=ask_symbols(*codes),
        asks_advice=True,
        unsupported=True,
    )
    ask_api.yahoo.search_payload = _quotes(*NINE_CODES)
    response = _ask(ask_api.client, question)
    assert response.status_code == 200
    body = response.json()
    assert body["outcome"] == "filled"
    assert body["conditions"] == {"symbols": list(NINE_CODES[:8])}
    assert body["notices"] == [
        {
            "kind": "not_found",
            "message": "찾지 못한 종목: AAA. 코드나 영문 이름으로 다시 물어봐 주세요.",
        },
        {
            "kind": "too_many",
            "message": "종목은 8개까지라 앞의 8개만 넣었습니다. 넣지 않은 종목: DIA.",
        },
        {"kind": "advice", "message": ASK_NOTICES["advice"]},
        {"kind": "ignored", "message": ASK_NOTICES["ignored"]},
    ]


def test_ask_no_symbol_confirmed_keeps_advice_and_ignored_after_not_found(ask_api: AskApi) -> None:
    """하나도 확인하지 못한 none에도 advice·ignored 안내는 not_found 뒤에 붙는다."""
    question = "AAA를 살까? 배당 재투자도"
    ask_api.asker.result = _answer(
        question, symbols=ask_symbols("AAA"), asks_advice=True, unsupported=True
    )
    ask_api.yahoo.search_payload = _quotes("QQQ")
    response = _ask(ask_api.client, question)
    assert response.status_code == 200
    assert response.json() == {
        "outcome": "none",
        "conditions": {},
        "notices": [
            {
                "kind": "not_found",
                "message": (
                    "찾지 못한 종목: AAA. 종목을 하나도 확인하지 못해 계산하지 않았습니다. "
                    "코드나 영문 이름으로 다시 물어봐 주세요."
                ),
            },
            {"kind": "advice", "message": ASK_NOTICES["advice"]},
            {"kind": "ignored", "message": ASK_NOTICES["ignored"]},
        ],
        "usage": {"used": 1, "limit": 50},
    }


# id → (모델 출력의 period, 응답 conditions.period)
PERIOD_SHAPES: dict[str, tuple[dict[str, Any], dict[str, Any]]] = {
    "years": (
        {"kind": "years", "years": 3, "start": None, "end": None},
        {"kind": "years", "years": 3},
    ),
    "all": ({"kind": "all", "years": None, "start": None, "end": None}, {"kind": "all"}),
    "dates-open-end": (
        {"kind": "dates", "years": None, "start": "2022-01-01", "end": None},
        {"kind": "dates", "start": "2022-01-01", "end": None},
    ),
    "dates": (
        {"kind": "dates", "years": None, "start": "2022-01-01", "end": "2023-12-31"},
        {"kind": "dates", "start": "2022-01-01", "end": "2023-12-31"},
    ),
}


@pytest.mark.parametrize(("period", "want"), list(PERIOD_SHAPES.values()), ids=list(PERIOD_SHAPES))
def test_ask_period_shapes_follow_kind(
    ask_api: AskApi, period: dict[str, Any], want: dict[str, Any]
) -> None:
    """기간은 kind가 쓰는 칸만 나간다. dates의 end는 null이어도 키가 남는다 (화면이 오늘로 둔다)."""
    ask_api.asker.result = _answer("기간만 바꿔 줘", period=period)
    response = _ask(ask_api.client, "기간만 바꿔 줘")
    assert response.status_code == 200
    body = response.json()
    assert body["outcome"] == "filled"
    assert body["conditions"] == {"period": want}
    assert body["notices"] == []
    assert ask_api.yahoo.calls == []


# id → 모델 출력에서 종목·기간 말고 채울 칸 (응답 conditions에 그대로 키로 나간다)
PANEL_FIELD_ANSWERS: dict[str, dict[str, Any]] = {
    "truthy": {
        "freq": "weekly",
        "anchor": 4,
        "amount": 100_000,
        "currency": "KRW",
        "rule": "ma_dip",
        "fractional": True,
        "fee_pct": 0.25,
        "tax": True,
        "include_fx": True,
    },
    "falsy": {
        "freq": "monthly",
        "anchor": 31,
        "amount": 1500,
        "currency": "USD",
        "rule": "none",
        "fractional": False,
        "fee_pct": 0,
        "tax": False,
        "include_fx": False,
    },
}


@pytest.mark.parametrize(
    "fields", list(PANEL_FIELD_ANSWERS.values()), ids=list(PANEL_FIELD_ANSWERS)
)
def test_ask_answer_panel_fields_are_returned_as_keys_even_when_falsy(
    ask_api: AskApi, fields: dict[str, Any]
) -> None:
    """질문에 있던 칸은 값이 false·0·"none"이어도 키로 나간다 (None만 질문에 없던 것이다)."""
    ask_api.asker.result = _answer("조건만 바꿔 줘", **fields)
    response = _ask(ask_api.client, "조건만 바꿔 줘")
    assert response.status_code == 200
    body = response.json()
    assert body["outcome"] == "filled"
    assert body["conditions"] == fields
    assert ask_api.yahoo.calls == []


def test_ask_422_body_does_not_echo_question(
    ask_api: AskApi, caplog: pytest.LogCaptureFixture
) -> None:
    """422 본문과 로그에 질문 글이 없다. 422는 main 로그 줄도 남기지 않는다 (설계 메모 데이터 흐름 2·12)."""
    caplog.set_level(logging.INFO)
    caplog.clear()
    response = _ask(ask_api.client, MARK * 30)  # 360자
    assert response.status_code == 422
    assert response.json() == {"detail": [{"field": "question", "message": QUESTION_MESSAGE}]}
    assert MARK not in response.text
    assert MARK not in caplog.text
    assert _main_lines(caplog) == []


def test_ask_calls_today_once_per_request(ask_api: AskApi) -> None:
    """오늘은 요청마다 한 번만 읽어 한도와 asker에 같이 쓴다 (자정에 둘이 갈리지 않게)."""
    ask_api.asker.result = COMPARE_ANSWER
    ask_api.yahoo.search_payload = _quotes("QQQ", "QLD")
    before = ask_api.today.count
    response = _ask(ask_api.client, COMPARE_QUESTION)
    assert response.status_code == 200
    assert ask_api.today.count - before == 1


def test_ask_panel_fields_match_panel_conditions() -> None:
    """요청 conditions의 칸은 ask.PanelConditions의 칸과 같다 (schemas는 ask를 import하지 않는다)."""
    panel_fields = {field.name for field in dataclasses.fields(ask.PanelConditions)}
    assert set(schemas.AskPanel.model_fields) == panel_fields
    assert set(ASK_PANEL) == panel_fields


def test_ask_literal_codes_cover_ask_error_kinds() -> None:
    """200 안내 kind와 실패 code의 값. AskErrorKind의 둘은 안내, 넷은 실패 쪽에 같은 글자로 있다."""
    outcomes = set(get_args(schemas.AskOutcome))
    notices = set(get_args(schemas.AskNoticeKind))
    failures = set(get_args(schemas.AskFailureCode))
    error_kinds = set(get_args(ask.AskErrorKind))
    assert outcomes == {"filled", "none"}
    assert notices == {
        "off_topic",
        "not_understood",
        "refused",
        "not_found",
        "too_many",
        "advice",
        "ignored",
    }
    assert failures == {"no_key", "limit", "timeout", "auth", "busy", "upstream", "lookup"}
    assert notices & error_kinds == {"not_understood", "refused"}
    assert failures & error_kinds == {"timeout", "auth", "busy", "upstream"}
    assert (notices | failures) >= error_kinds


def test_ask_failure_messages_cover_both_backends() -> None:
    """방법마다 다른 문구 넷(no_key·auth·busy·upstream)이 두 방법 모두에 있고 이슈의 문구와 같다."""
    table = main_module._ASK_FAILURE_MESSAGES
    assert set(table) == set(get_args(ask.Backend))
    expected = {
        backend: {
            "no_key": NO_KEY_MESSAGES[backend],
            **{kind: ASK_FAILURES[kind][1][backend] for kind in ("auth", "busy", "upstream")},
        }
        for backend in BACKENDS
    }
    assert {backend: dict(messages) for backend, messages in table.items()} == expected


def test_openapi_ask_post_takes_body_only_and_returns_ask_response(ask_api: AskApi) -> None:
    """질문은 본문으로만 받는다 (쿼리 인자 없음). 200은 AskResponse, 429·502·503·504는 AskErrorResponse다."""
    openapi = ask_api.client.get("/openapi.json").json()
    operations = openapi["paths"]["/api/ask"]
    assert "get" in operations
    post = operations["post"]
    assert "parameters" not in post
    body_schema = post["requestBody"]["content"]["application/json"]["schema"]
    assert body_schema == {"$ref": "#/components/schemas/AskRequest"}
    responses = post["responses"]
    assert responses["200"]["content"]["application/json"]["schema"] == {
        "$ref": "#/components/schemas/AskResponse"
    }
    for status in ("429", "502", "503", "504"):
        schema = responses[status]["content"]["application/json"]["schema"]
        assert schema == {"$ref": "#/components/schemas/AskErrorResponse"}, status
    components = openapi["components"]["schemas"]
    assert list(components["AskRequest"]["properties"]) == ["question", "conditions"]
    assert list(components["AskResponse"]["properties"]) == [
        "outcome",
        "conditions",
        "notices",
        "usage",
    ]


def test_get_ask_does_not_use_daily_limit(tmp_path: Path) -> None:
    """GET /api/ask는 한도를 쓰지 않는다: 여러 번 부른 뒤 한도 1인 앱의 첫 POST가 200이고 used는 1이다."""
    with _serve_ask(tmp_path, limit=1, asker=FakeAsker(result=COMPARE_ANSWER)) as server:
        server.yahoo.search_payload = _quotes("QQQ", "QLD")
        statuses = [server.client.get("/api/ask").status_code for _ in range(3)]
        response = _ask(server.client, COMPARE_QUESTION)
    assert statuses == [200, 200, 200]
    assert response.status_code == 200
    assert response.json()["usage"] == {"used": 1, "limit": 1}
