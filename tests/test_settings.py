"""서버 설정과 exe 실행 준비를 확인한다 (아키텍처 5절, 이슈 #81).

환경변수 읽기, 캐시·web 폴더 자리, 포트를 쓰고 있을 때 고르기, 브라우저 열기, claude 실행 파일 찾기를 본다.
네트워크와 실제 소켓은 쓰지 않는다. HTTP(_http_get)·포트(_bind)·서버 켜기·브라우저는 가짜로 바꾼다.
"""

import errno
import json
import logging
import os
import runpy
import socket
import sys
import threading
from collections.abc import Callable, Iterable
from dataclasses import dataclass
from pathlib import Path

import pytest
import uvicorn
from fastapi.testclient import TestClient

from src import main as main_module
from src.main import Settings
from tests.helpers import NPM_CLAUDE_EXE_PARTS

REPO = Path(__file__).resolve().parent.parent


def _freeze(monkeypatch: pytest.MonkeyPatch, bundle: Path) -> None:
    """PyInstaller onefile exe로 켠 것처럼 만든다. bundle은 묶음이 풀린 폴더(sys._MEIPASS)다."""
    monkeypatch.setattr(sys, "frozen", True, raising=False)
    monkeypatch.setattr(sys, "_MEIPASS", str(bundle), raising=False)


@pytest.fixture
def from_source(monkeypatch: pytest.MonkeyPatch) -> None:
    """소스 실행: sys.frozen이 없다."""
    monkeypatch.delattr(sys, "frozen", raising=False)


# ---------- 환경변수 읽기 ----------


def test_settings_without_env_uses_local_defaults() -> None:
    settings = Settings.from_env({})
    assert settings.host == "127.0.0.1"
    assert settings.port == 8010
    assert settings.data_dir is None
    assert settings.port_explicit is False
    assert settings.local_appdata is None


def test_settings_reads_host_port_and_data_dir_from_env() -> None:
    settings = Settings.from_env({"HOST": "0.0.0.0", "PORT": "9000", "DATA_DIR": "/tmp/prices"})
    assert settings.host == "0.0.0.0"
    assert settings.port == 9000
    assert settings.data_dir == Path("/tmp/prices")


@pytest.mark.parametrize(
    "port", ["abc", "0", "70000", "²"], ids=["not-number", "zero", "too-big", "superscript"]
)
def test_settings_with_bad_port_raises_value_error(port: str) -> None:
    with pytest.raises(ValueError, match="PORT"):
        Settings.from_env({"PORT": port})


@pytest.mark.parametrize("port", ["9000", "8010"], ids=["other-port", "same-as-default"])
def test_settings_with_port_env_marks_port_explicit(port: str) -> None:
    settings = Settings.from_env({"PORT": port})
    assert settings.port == int(port)
    assert settings.port_explicit is True


def test_settings_without_ask_env_uses_ask_defaults() -> None:
    """이슈 #117 완료 기준: 모델은 claude-opus-5-5, 하루 질문 수는 50회 (결정 d102).

    #125: 묻는 방법은 Claude Code가 기본이다 (결정 d107)."""
    for settings in (Settings.from_env({}), Settings()):
        assert settings.ask_model == "claude-opus-5-5"
        assert settings.ask_daily_limit == 50
        assert settings.ask_backend == "claude-code"


def test_settings_reads_ask_model_and_daily_limit_from_env() -> None:
    settings = Settings.from_env({"ASK_MODEL": "x", "ASK_DAILY_LIMIT": "5"})
    assert settings.ask_model == "x"
    assert settings.ask_daily_limit == 5


@pytest.mark.parametrize("limit", ["1", "1000"], ids=["one", "no-upper-bound"])
def test_settings_with_ask_daily_limit_one_or_more_reads_it(limit: str) -> None:
    assert Settings.from_env({"ASK_DAILY_LIMIT": limit}).ask_daily_limit == int(limit)


@pytest.mark.parametrize(
    "limit",
    ["0", "-1", "abc", "", "1.5", " 5", "²"],
    ids=[
        "zero",
        "negative",
        "not-number",
        "empty",
        "decimal-point",
        "leading-space",
        "superscript",
    ],
)
def test_settings_with_bad_ask_daily_limit_raises_value_error(limit: str) -> None:
    """PORT처럼 1 이상의 정수가 아니면 켜지 않는다 (결정 d104). 빈 글도 기본값으로 넘기지 않는다."""
    with pytest.raises(ValueError, match="ASK_DAILY_LIMIT"):
        Settings.from_env({"ASK_DAILY_LIMIT": limit})


@pytest.mark.parametrize(
    "model", ["x ", " x", "\tx\n"], ids=["trailing-space", "leading-space", "tab-and-newline"]
)
def test_settings_with_spaces_around_ask_model_strips_them(model: str) -> None:
    """Windows의 `set ASK_MODEL=x && …`는 끝 공백을 남긴다. 물을 때에야 모델 오류가 나지 않게 뺀다."""
    assert Settings.from_env({"ASK_MODEL": model}).ask_model == "x"


@pytest.mark.parametrize("model", ["", "   "], ids=["empty", "spaces-only"])
def test_settings_with_empty_or_blank_ask_model_uses_default(model: str) -> None:
    assert Settings.from_env({"ASK_MODEL": model}).ask_model == "claude-opus-5-5"


# ASK_BACKEND (이슈 #125 완료 기준): 앞뒤 공백을 빼고 빈 글이면 기본값, 대소문자를 가리고, 자동 고르기는 없다
@pytest.mark.parametrize(
    "env",
    [{}, {"ASK_BACKEND": ""}, {"ASK_BACKEND": "  "}, {"ASK_BACKEND": "claude-code"}],
    ids=["unset", "empty", "spaces-only", "claude-code"],
)
def test_settings_without_or_blank_ask_backend_is_claude_code(env: dict[str, str]) -> None:
    assert Settings.from_env(env).ask_backend == "claude-code"


@pytest.mark.parametrize(
    "backend", ["api", " api ", "\tapi\n"], ids=["api", "spaces-around", "tab-and-newline"]
)
def test_settings_with_ask_backend_api_reads_api(backend: str) -> None:
    assert Settings.from_env({"ASK_BACKEND": backend}).ask_backend == "api"


@pytest.mark.parametrize(
    "backend",
    ["x", "API", "claude", "claude_code", "auto"],
    ids=["unknown", "upper-case", "claude", "underscore", "auto"],
)
def test_settings_with_bad_ask_backend_raises_value_error_with_given_value(backend: str) -> None:
    """ASK_DAILY_LIMIT처럼 맞지 않으면 서버가 켜지지 않는다. 어느 계정에서 사용량이 나가는지가 조용히
    바뀌지 않게 대소문자도 가리고 자동 고르기(auto)는 받지 않는다 (결정 d107). 오류 글에 받은 값이 있다."""
    with pytest.raises(ValueError, match="ASK_BACKEND") as caught:
        Settings.from_env({"ASK_BACKEND": backend})
    assert backend in str(caught.value)


def test_settings_with_empty_data_dir_env_is_same_as_unset() -> None:
    settings = Settings.from_env({"DATA_DIR": ""})
    assert settings.data_dir is None
    assert settings == Settings.from_env({})


def test_settings_with_local_appdata_env_reads_it_as_path(tmp_path: Path) -> None:
    settings = Settings.from_env({"LOCALAPPDATA": str(tmp_path)})
    assert settings.local_appdata == tmp_path


def test_settings_with_empty_local_appdata_env_reads_none() -> None:
    assert Settings.from_env({"LOCALAPPDATA": ""}).local_appdata is None


@pytest.mark.usefixtures("from_source")
def test_settings_resolved_data_dir_when_run_from_source_is_repo_data() -> None:
    assert Settings().resolved_data_dir() == REPO / "data"


def test_settings_resolved_data_dir_when_frozen_uses_local_appdata(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    _freeze(monkeypatch, tmp_path / "bundle")
    settings = Settings.from_env({"LOCALAPPDATA": str(tmp_path / "localappdata")})
    assert settings.resolved_data_dir() == tmp_path / "localappdata" / "stock-backtesting"


def test_settings_resolved_data_dir_when_frozen_and_relative_is_under_exe_folder(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    # 묶음이 풀린 임시 폴더(_MEIPASS)가 아니라 exe가 놓인 폴더 기준이다. 임시 폴더는 끄면 지워진다
    _freeze(monkeypatch, tmp_path / "bundle")
    monkeypatch.setattr(sys, "executable", str(tmp_path / "app" / "stock-backtesting.exe"))
    settings = Settings.from_env({"DATA_DIR": "data"})
    assert settings.resolved_data_dir() == tmp_path / "app" / "data"


# ---------- 캐시 폴더 ----------


@dataclass(frozen=True)
class _Places:
    """캐시 폴더 시험에 쓰는 자리들. 모두 tmp_path 아래다."""

    root: Path  # 저장소 폴더 (소스 실행)
    exe_dir: Path  # exe가 놓인 폴더
    local_appdata: Path  # LOCALAPPDATA
    home: Path  # 사용자 홈
    absolute: Path  # DATA_DIR에 준 절대 경로


@pytest.fixture
def places(tmp_path: Path) -> _Places:
    return _Places(
        root=tmp_path / "repo",
        exe_dir=tmp_path / "app",
        local_appdata=tmp_path / "localappdata",
        home=tmp_path / "home",
        absolute=tmp_path / "elsewhere" / "prices",
    )


@pytest.mark.parametrize(
    ("frozen", "data_dir", "has_local_appdata", "expected"),
    [
        (False, lambda p: None, False, lambda p: p.root / "data"),
        (False, lambda p: None, True, lambda p: p.root / "data"),
        (False, lambda p: Path("cache"), False, lambda p: p.root / "cache"),
        (False, lambda p: p.absolute, False, lambda p: p.absolute),
        (True, lambda p: None, True, lambda p: p.local_appdata / "stock-backtesting"),
        (True, lambda p: p.absolute, True, lambda p: p.absolute),
        (True, lambda p: Path("data"), True, lambda p: p.exe_dir / "data"),
    ],
    ids=[
        "source-unset",
        "source-unset-with-localappdata",
        "source-relative",
        "source-absolute",
        "exe-unset-with-localappdata",
        "exe-absolute",
        "exe-relative",
    ],
)
def test_resolve_data_dir_by_run_kind_picks_cache_folder_without_calling_home(
    places: _Places,
    frozen: bool,
    data_dir: Callable[[_Places], Path | None],
    has_local_appdata: bool,
    expected: Callable[[_Places], Path],
) -> None:
    def home() -> Path:
        raise AssertionError("소스 실행이거나 LOCALAPPDATA가 있으면 home을 부르지 않는다")

    resolved = main_module.resolve_data_dir(
        data_dir(places),
        frozen=frozen,
        root=places.root,
        exe_dir=places.exe_dir,
        local_appdata=places.local_appdata if has_local_appdata else None,
        home=home,
    )
    assert resolved == expected(places)


def test_resolve_data_dir_when_frozen_without_local_appdata_uses_home_appdata_local(
    places: _Places,
) -> None:
    resolved = main_module.resolve_data_dir(
        None,
        frozen=True,
        root=places.root,
        exe_dir=places.exe_dir,
        local_appdata=None,
        home=lambda: places.home,
    )
    assert resolved == places.home / "AppData" / "Local" / "stock-backtesting"


# ---------- 묶음 폴더와 web ----------


@pytest.mark.usefixtures("from_source")
def test_bundle_dir_when_run_from_source_is_repo_folder_with_web_index() -> None:
    assert main_module._is_frozen() is False
    assert main_module.bundle_dir() == REPO
    assert (main_module.bundle_dir() / "web" / "index.html").is_file()


def test_bundle_dir_when_frozen_is_meipass_folder(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    _freeze(monkeypatch, tmp_path)
    assert main_module._is_frozen() is True
    assert main_module.bundle_dir() == tmp_path


def test_create_app_when_frozen_serves_web_from_bundle_folder(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    _freeze(monkeypatch, tmp_path)
    (tmp_path / "web").mkdir()
    (tmp_path / "web" / "index.html").write_text(
        "<!doctype html><title>묶음에서 온 화면</title>", encoding="utf-8"
    )
    # with 없이 쓰면 lifespan이 돌지 않아 캐시 폴더와 httpx를 건드리지 않는다
    response = TestClient(main_module.create_app(Settings(data_dir=tmp_path))).get("/")
    assert response.status_code == 200
    assert "묶음에서 온 화면" in response.text


# ---------- 포트 고르기 ----------


class _Ports:
    """가짜 포트들. other는 다른 프로그램이 쓰는 포트, ours는 이 앱이 켜진 포트, 나머지는 비어 있다."""

    def __init__(self, *, other: Iterable[int] = (), ours: Iterable[int] = ()) -> None:
        self.other, self.ours = set(other), set(ours)
        self.tried: list[int] = []  # try_bind를 부른 포트 (순서대로)
        self.asked: list[int] = []  # is_ours를 부른 포트 (순서대로)

    def try_bind(self, port: int) -> str | None:
        self.tried.append(port)
        return None if port in self.other | self.ours else f"sock-{port}"

    def is_ours(self, port: int) -> bool:
        self.asked.append(port)
        return port in self.ours


@pytest.mark.parametrize(
    ("other", "port"),
    [((), 8010), ((8010,), 8011), ((8010, 8011, 8012, 8013), 8014)],
    ids=["8010-free", "8010-other-program", "8010-to-8013-other-program"],
)
def test_choose_port_with_free_port_in_range_serves_on_first_free_port(
    other: tuple[int, ...], port: int
) -> None:
    ports = _Ports(other=other)
    choice = main_module.choose_port(
        8010, explicit=False, try_bind=ports.try_bind, is_ours=ports.is_ours
    )
    assert choice == main_module.Serve(port, f"sock-{port}")
    assert ports.tried == [*other, port]
    # 잡은 포트에는 이 앱인지 묻지 않는다
    assert ports.asked == list(other)


@pytest.mark.parametrize(
    ("preferred", "explicit", "other", "ours", "tried"),
    [
        (8010, False, (), 8010, [8010]),
        (9000, True, (), 9000, [9000]),
        (8010, False, (8010,), 8011, [8010, 8011]),
    ],
    ids=["8010-this-app", "explicit-port-this-app", "8010-other-program-8011-this-app"],
)
def test_choose_port_meeting_this_app_returns_already_running_and_stops(
    preferred: int, explicit: bool, other: tuple[int, ...], ours: int, tried: list[int]
) -> None:
    ports = _Ports(other=other, ours=[ours])
    choice = main_module.choose_port(
        preferred, explicit=explicit, try_bind=ports.try_bind, is_ours=ports.is_ours
    )
    assert choice == main_module.AlreadyRunning(ours)
    assert ports.tried == tried


@pytest.mark.parametrize(
    ("preferred", "explicit", "taken"),
    [(8010, False, tuple(range(8010, 8020))), (9000, True, (9000,))],
    ids=["8010-to-8019-other-program", "explicit-port-other-program"],
)
def test_choose_port_without_usable_port_returns_port_busy_with_tried_ports(
    preferred: int, explicit: bool, taken: tuple[int, ...]
) -> None:
    # 8020과 9001은 비어 있지만 거기까지 가지 않는다
    ports = _Ports(other=taken)
    choice = main_module.choose_port(
        preferred, explicit=explicit, try_bind=ports.try_bind, is_ours=ports.is_ours
    )
    assert choice == main_module.PortBusy(ports=taken)
    assert ports.tried == list(taken)


def test_choose_port_with_explicit_free_port_serves_on_it() -> None:
    ports = _Ports()
    choice = main_module.choose_port(
        9000, explicit=True, try_bind=ports.try_bind, is_ours=ports.is_ours
    )
    assert choice == main_module.Serve(9000, "sock-9000")


def test_choose_port_with_tries_three_gives_up_after_three_ports() -> None:
    ports = _Ports(other=(8010, 8011, 8012))
    choice = main_module.choose_port(
        8010, explicit=False, try_bind=ports.try_bind, is_ours=ports.is_ours, tries=3
    )
    assert choice == main_module.PortBusy(ports=(8010, 8011, 8012))
    assert ports.tried == [8010, 8011, 8012]


# ---------- 브라우저를 열지, 어느 주소로 ----------


@pytest.mark.parametrize(
    ("argv", "frozen", "expected"),
    [
        ([], False, False),
        (["--open"], False, True),
        ([], True, True),
        (["--no-open"], True, False),
        (["--open", "--no-open"], False, False),
    ],
    ids=["source-no-args", "source-open", "exe-no-args", "exe-no-open", "open-and-no-open"],
)
def test_wants_browser_by_args_and_run_kind_decides_to_open(
    argv: list[str], frozen: bool, expected: bool
) -> None:
    assert main_module.wants_browser(argv, frozen=frozen) is expected


@pytest.mark.parametrize(
    ("host", "port", "url"),
    [
        ("0.0.0.0", 8010, "http://127.0.0.1:8010/"),
        ("::", 8010, "http://[::1]:8010/"),
        ("::1", 8011, "http://[::1]:8011/"),
        ("127.0.0.1", 8011, "http://127.0.0.1:8011/"),
        ("localhost", 9000, "http://localhost:9000/"),
    ],
    ids=["any-ipv4", "any-ipv6", "ipv6-loopback", "ipv4-loopback", "hostname"],
)
def test_local_url_by_host_gives_address_browser_can_open(host: str, port: int, url: str) -> None:
    assert main_module._local_url(host, port) == url


# ---------- HTTP로 물어보기: 서버가 떴는지, 켜져 있는 것이 이 앱인지 ----------


def _refuse_connection(*args: object, **kwargs: object) -> socket.socket:
    raise ConnectionRefusedError("테스트에서는 실제 연결을 하지 않는다")


def _fake_http_get(monkeypatch: pytest.MonkeyPatch, body: bytes | None) -> list[tuple[str, float]]:
    """_http_get이 늘 body로 답하게 바꾼다 (None은 답 없음). 부른 (주소, 타임아웃)이 쌓이는 목록을 돌려준다.

    가짜를 거치지 않고 HTTP를 부르는 코드가 있어도 실제 연결은 하지 못하게 socket.create_connection도 막는다.
    """
    asked: list[tuple[str, float]] = []

    def http_get(url: str, timeout_s: float) -> bytes | None:
        asked.append((url, timeout_s))
        return body

    monkeypatch.setattr(socket, "create_connection", _refuse_connection)
    monkeypatch.setattr(main_module, "_http_get", http_get)
    return asked


def _our_openapi() -> bytes:
    """이 앱의 /openapi.json에서 알아보는 데 쓰는 부분만 남긴 본문."""
    return json.dumps({"info": {"title": main_module.APP_TITLE}}, ensure_ascii=False).encode()


OTHER_OPENAPI = b'{"openapi": "3.1.0", "info": {"title": "FastAPI", "version": "0.1.0"}}'


def test_open_browser_when_ready_opens_once_after_healthz_answers(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    opened: list[str] = []
    asked = _fake_http_get(monkeypatch, b'{"status":"ok"}')
    monkeypatch.setattr(main_module.webbrowser, "open", opened.append)
    main_module._open_browser_when_ready("http://127.0.0.1:8010/", timeout_s=1)
    assert asked == [("http://127.0.0.1:8010/healthz", 1.0)]
    assert opened == ["http://127.0.0.1:8010/"]


def test_open_browser_when_ready_gives_up_after_timeout(monkeypatch: pytest.MonkeyPatch) -> None:
    opened: list[str] = []
    asked = _fake_http_get(monkeypatch, None)
    monkeypatch.setattr(main_module.webbrowser, "open", opened.append)
    monkeypatch.setattr(main_module.time, "sleep", lambda seconds: None)
    main_module._open_browser_when_ready("http://127.0.0.1:8010/", timeout_s=0.05)
    assert asked
    assert opened == []


def test_is_our_openapi_with_app_title_returns_true() -> None:
    assert main_module._is_our_openapi(_our_openapi()) is True


def test_is_our_openapi_with_openapi_json_of_this_app_returns_true() -> None:
    # 제목이 실제 앱과 묶여 있는지 본다: 앱이 내놓는 /openapi.json을 그대로 넣는다
    body = TestClient(main_module.app).get("/openapi.json").content
    assert main_module._is_our_openapi(body) is True


@pytest.mark.parametrize(
    "body",
    [
        OTHER_OPENAPI,
        b"<!DOCTYPE HTML><title>Directory listing for /</title>",
        b'{"info": {"title": ',
        b"\xff\xfe\x00",
        b"",
        b"[]",
        b"null",
        b'{"paths": {}}',
        '{"info": "적립식 백테스트"}'.encode(),
        b'{"info": {"version": "0.1.0"}}',
    ],
    ids=[
        "other-title",
        "html",
        "broken-json",
        "not-utf8",
        "empty",
        "json-list",
        "json-null",
        "no-info",
        "info-not-object",
        "info-without-title",
    ],
)
def test_is_our_openapi_with_body_of_other_program_returns_false(body: bytes) -> None:
    assert main_module._is_our_openapi(body) is False


def test_is_this_app_with_our_openapi_asks_openapi_json_and_returns_true(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    asked = _fake_http_get(monkeypatch, _our_openapi())
    assert main_module._is_this_app("http://127.0.0.1:8010/") is True
    assert asked == [("http://127.0.0.1:8010/openapi.json", 1.0)]


@pytest.mark.parametrize("body", [None, OTHER_OPENAPI], ids=["no-answer", "other-program"])
def test_is_this_app_without_our_openapi_returns_false(
    monkeypatch: pytest.MonkeyPatch, body: bytes | None
) -> None:
    _fake_http_get(monkeypatch, body)
    assert main_module._is_this_app("http://127.0.0.1:8010/") is False


# ---------- main: 켜기 ----------


class _Machine:
    """main이 건드리는 바깥(포트, 이 앱 확인, 서버 켜기, 브라우저)을 가짜로 바꾸고 부른 것을 적어 둔다.

    other는 다른 프로그램이 쓰는 포트, ours는 이 앱이 이미 켜진 포트, 나머지는 비어 있다.
    """

    def __init__(
        self, monkeypatch: pytest.MonkeyPatch, *, other: Iterable[int], ours: Iterable[int]
    ) -> None:
        self.other, self.ours = set(other), set(ours)
        self.serve_code = 0  # 가짜 _serve가 돌려줄 종료 코드
        self.bound: list[tuple[str, int]] = []  # _bind(host, port)
        self.asked: list[str] = []  # _is_this_app(url)
        self.served: list[tuple[object, str, int]] = []  # _serve(app, sock, host, port)의 뒤 셋
        self.plain_runs: list[tuple[str, int]] = []  # uvicorn.run(app, host=, port=)
        self.opened: list[str] = []  # webbrowser.open(url): 바로 열기
        self.waited: list[str] = []  # _open_browser_when_ready(url): 서버가 뜨면 열기
        monkeypatch.setattr(main_module, "_bind", self._bind)
        monkeypatch.setattr(main_module, "_is_this_app", self._is_this_app)
        monkeypatch.setattr(main_module, "_http_get", self._http_get)
        monkeypatch.setattr(main_module, "_serve", self._serve)
        monkeypatch.setattr(main_module, "_open_browser_when_ready", self._open_when_ready)
        monkeypatch.setattr(main_module.webbrowser, "open", self._open)
        monkeypatch.setattr(uvicorn, "run", self._plain_run)

    def _bind(self, host: str, port: int) -> str | None:
        self.bound.append((host, port))
        return None if port in self.other | self.ours else f"sock-{port}"

    def _is_this_app(self, url: str) -> bool:
        self.asked.append(url)
        return url in {f"http://127.0.0.1:{port}/" for port in self.ours}

    def _http_get(self, url: str, timeout_s: float) -> bytes | None:
        raise AssertionError(f"테스트에서 실제 HTTP를 부르면 안 된다: {url}")

    def _serve(self, app: object, sock: object, host: str, port: int) -> int:
        self.served.append((sock, host, port))
        return self.serve_code

    def _plain_run(
        self, app: object, *, host: str = "127.0.0.1", port: int = 8000, **options: object
    ) -> None:
        self.plain_runs.append((host, port))

    def _open(self, url: str) -> bool:
        self.opened.append(url)
        return True

    def _open_when_ready(self, url: str, timeout_s: float = 30.0) -> None:
        self.waited.append(url)

    def main(self, argv: list[str]) -> int:
        """main을 돌리고, 그 사이 생긴 스레드(브라우저 열기)가 끝나기를 기다린 뒤 종료 코드를 돌려준다."""
        before = set(threading.enumerate())
        code = main_module.main(argv)
        for thread in set(threading.enumerate()) - before:
            thread.join(timeout=5)
        return code


@pytest.fixture
def boot(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, from_source: None
) -> Callable[..., _Machine]:
    """main을 네트워크 없이 돌릴 준비. boot(other=..., ours=...)로 포트 상태를 정해 _Machine을 받는다.

    소스 실행이고 HOST·PORT는 없고 DATA_DIR은 tmp_path/"cache"다. 바꾸려면 테스트에서 monkeypatch로 바꾼다.
    """
    monkeypatch.delenv("HOST", raising=False)
    monkeypatch.delenv("PORT", raising=False)
    monkeypatch.setenv("DATA_DIR", str(tmp_path / "cache"))

    def make(*, other: Iterable[int] = (), ours: Iterable[int] = ()) -> _Machine:
        return _Machine(monkeypatch, other=other, ours=ours)

    return make


def _log_text(caplog: pytest.LogCaptureFixture) -> str:
    return "\n".join(record.getMessage() for record in caplog.records)


@pytest.mark.parametrize(
    ("env", "host", "port"),
    [({}, "127.0.0.1", 8010), ({"HOST": "0.0.0.0", "PORT": "9000"}, "0.0.0.0", 9000)],
    ids=["defaults", "deploy-host-and-port"],
)
def test_main_without_open_runs_uvicorn_on_that_port_without_binding_first(
    boot: Callable[..., _Machine],
    monkeypatch: pytest.MonkeyPatch,
    env: dict[str, str],
    host: str,
    port: int,
) -> None:
    for name, value in env.items():
        monkeypatch.setenv(name, value)
    # 다른 프로그램이 그 포트를 쓰고 있어도 넘어가지 않는다 (지금처럼 uvicorn에 맡긴다)
    machine = boot(other={port})
    code = machine.main([])
    assert code == 0
    assert machine.plain_runs == [(host, port)]
    assert machine.bound == []
    assert machine.asked == []
    assert machine.served == []
    assert machine.opened == []
    assert machine.waited == []


def test_main_with_open_and_free_port_serves_on_bound_socket_and_opens_browser(
    boot: Callable[..., _Machine], caplog: pytest.LogCaptureFixture
) -> None:
    machine = boot()
    with caplog.at_level(logging.INFO, logger="src.main"):
        code = machine.main(["--open"])
    assert code == 0
    assert machine.bound == [("127.0.0.1", 8010)]
    assert machine.asked == []
    assert machine.served == [("sock-8010", "127.0.0.1", 8010)]
    assert machine.plain_runs == []
    assert machine.waited == ["http://127.0.0.1:8010/"]
    assert machine.opened == []
    assert "다른 프로그램이 써서" not in _log_text(caplog)


def test_main_with_open_returns_exit_code_of_serve(boot: Callable[..., _Machine]) -> None:
    machine = boot()
    machine.serve_code = 3
    assert machine.main(["--open"]) == 3


def test_main_with_open_when_app_already_running_only_opens_browser(
    boot: Callable[..., _Machine],
) -> None:
    machine = boot(ours={8010})
    code = machine.main(["--open"])
    assert code == 0
    assert machine.opened == ["http://127.0.0.1:8010/"]
    assert machine.waited == []
    assert machine.bound == [("127.0.0.1", 8010)]
    assert machine.plain_runs == []
    assert machine.served == []


def test_main_with_open_when_other_program_has_port_serves_on_next_port_and_logs(
    boot: Callable[..., _Machine], caplog: pytest.LogCaptureFixture, tmp_path: Path
) -> None:
    machine = boot(other={8010})
    with caplog.at_level(logging.INFO, logger="src.main"):
        code = machine.main(["--open"])
    assert code == 0
    assert machine.served == [("sock-8011", "127.0.0.1", 8011)]
    assert machine.plain_runs == []
    assert machine.waited == ["http://127.0.0.1:8011/"]
    assert machine.opened == []
    logged = _log_text(caplog)
    assert "8010 포트를 다른 프로그램이 써서 8011로 켭니다" in logged
    assert str(tmp_path / "cache") in logged
    assert "이 창을 닫으면 서버도 꺼집니다" in logged


@pytest.mark.parametrize(
    ("env", "taken"),
    [({"PORT": "9000"}, [9000]), ({}, list(range(8010, 8020)))],
    ids=["explicit-port-taken", "8010-to-8019-taken"],
)
def test_main_with_open_when_no_port_usable_returns_1_without_server_or_browser(
    boot: Callable[..., _Machine],
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
    env: dict[str, str],
    taken: list[int],
) -> None:
    for name, value in env.items():
        monkeypatch.setenv(name, value)
    # 9001과 8020은 비어 있지만 거기까지 가지 않는다
    machine = boot(other=taken)
    with caplog.at_level(logging.INFO, logger="src.main"):
        code = machine.main(["--open"])
    assert code == 1
    assert [port for _, port in machine.bound] == taken
    assert machine.opened == []
    assert machine.waited == []
    assert machine.plain_runs == []
    assert machine.served == []
    assert any(record.levelno >= logging.ERROR for record in caplog.records)


def test_main_when_frozen_without_args_opens_browser_and_caches_under_local_appdata(
    boot: Callable[..., _Machine],
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
    tmp_path: Path,
) -> None:
    # exe를 더블클릭하면 인자가 없다. 그래도 브라우저를 열고, 캐시는 묶음이 풀린 임시 폴더가 아닌 곳에 둔다
    bundle = tmp_path / "bundle"
    (bundle / "web").mkdir(parents=True)
    (bundle / "web" / "index.html").write_text("<!doctype html>", encoding="utf-8")
    _freeze(monkeypatch, bundle)
    monkeypatch.delenv("DATA_DIR")
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path / "localappdata"))
    machine = boot()
    with caplog.at_level(logging.INFO, logger="src.main"):
        code = machine.main([])
    assert code == 0
    assert machine.served == [("sock-8010", "127.0.0.1", 8010)]
    assert machine.waited == ["http://127.0.0.1:8010/"]
    assert str(tmp_path / "localappdata" / "stock-backtesting") in _log_text(caplog)


def test_main_module_run_as_script_exits_with_code_main_returns(
    boot: Callable[..., _Machine], monkeypatch: pytest.MonkeyPatch
) -> None:
    # main이 돌려준 종료 코드가 프로세스 밖으로 나가야 한다 (`python -m src.main`).
    # 브라우저를 열지 않는 실행이라 가짜 uvicorn.run만 불리고 포트는 건드리지 않는다
    machine = boot()
    monkeypatch.setattr(sys, "argv", ["src.main"])
    with pytest.raises(SystemExit) as exited:
        runpy.run_path(str(REPO / "src" / "main.py"), run_name="__main__")
    assert exited.value.code == 0
    assert machine.plain_runs == [("127.0.0.1", 8010)]


# ---------- 실제 소켓 (루프백만): 포트 잡기, 잡은 소켓으로 켜기 ----------


def test_bind_on_port_already_listening_returns_none() -> None:
    # Windows에서 SO_REUSEADDR를 켜면 쓰고 있는 포트에도 잡혀 버린다. 그러지 않는지 본다
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as other:
        other.bind(("127.0.0.1", 0))
        other.listen()
        port = other.getsockname()[1]
        assert main_module._bind("127.0.0.1", port) is None


def test_serve_on_bound_socket_answers_and_returns_0_when_stopped(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    servers: list[uvicorn.Server] = []

    class RecordedServer(uvicorn.Server):
        def __init__(self, config: uvicorn.Config) -> None:
            super().__init__(config)
            servers.append(self)

    monkeypatch.setattr(uvicorn, "Server", RecordedServer)
    sock = main_module._bind("127.0.0.1", 0)
    assert sock is not None
    port = sock.getsockname()[1]
    # 기본 방법(Claude Code)이 이 PC의 PATH를 보지 않게 찾기를 바꾼다 (PC마다 길이 달라지지 않게, #125)
    app = main_module.create_app(Settings(data_dir=tmp_path), claude_command=lambda: None)
    codes: list[int] = []
    thread = threading.Thread(
        target=lambda: codes.append(main_module._serve(app, sock, "127.0.0.1", port))
    )
    thread.start()
    try:
        # 바로 listen한 소켓이라 서버가 뜨기 전에 보낸 요청도 줄을 서다 답을 받는다
        body = main_module._http_get(f"http://127.0.0.1:{port}/healthz", 10.0)
        assert body is not None
        assert json.loads(body) == {"status": "ok"}
        assert main_module._is_this_app(f"http://127.0.0.1:{port}/") is True
    finally:
        for _ in range(100):
            if servers:
                break
            threading.Event().wait(0.05)
        servers[0].should_exit = True
        thread.join(timeout=10)
    assert codes == [0]


# ---------- claude 실행 파일 찾기: find_claude (이슈 #125 설계 메모 "테스트를 둘 곳") ----------

windows_only = pytest.mark.skipif(sys.platform != "win32", reason="Windows의 찾기 규칙이다")
posix_only = pytest.mark.skipif(sys.platform == "win32", reason="POSIX의 찾기 규칙이다")
# 이 OS에서 찾기가 고르는 실행 파일 이름 (Windows는 claude.exe, 그 밖은 실행 권한 있는 claude)
CLAUDE_FILE = "claude.exe" if sys.platform == "win32" else "claude"
# .cmd 옆 exe가 없을 때 main이 남기는 INFO (설계 메모. 경로는 남기지 않는다)
NO_EXE_BESIDE_CMD = (
    "claude.cmd는 찾았지만 그 옆에 claude.exe가 없어 쓰지 않습니다 (README의 말로 묻기 준비)"
)


def _place(folder: Path, name: str, *, executable: bool = True) -> Path:
    """folder에 name 파일(빈 글)을 만든다. POSIX는 executable이면 실행 권한을 준다."""
    folder.mkdir(parents=True, exist_ok=True)
    path = folder / name
    path.write_text("", encoding="utf-8")
    if sys.platform != "win32":
        path.chmod(0o755 if executable else 0o644)
    return path


def _path_env(*entries: object) -> dict[str, str]:
    """PATH만 있는 환경. 칸은 os.pathsep으로 잇는다."""
    return {"PATH": os.pathsep.join(str(entry) for entry in entries)}


def _main_records(caplog: pytest.LogCaptureFixture) -> list[logging.LogRecord]:
    return [record for record in caplog.records if record.name == "src.main"]


@windows_only
def test_find_claude_on_windows_skips_empty_folder_and_takes_later_claude_exe(
    tmp_path: Path,
) -> None:
    first, later = tmp_path / "first", tmp_path / "later"
    first.mkdir()
    exe = _place(later, "claude.exe")
    assert main_module.find_claude(_path_env(first, later)) == exe


@windows_only
def test_find_claude_on_windows_npm_cmd_becomes_bin_claude_exe_beside_it(
    tmp_path: Path, claude_runs: list[str]
) -> None:
    """npm 설치 꼴: claude.cmd 옆 node_modules/@anthropic-ai/claude-code/bin/claude.exe. 아무것도 띄우지 않는다."""
    npm = tmp_path / "npm"
    _place(npm, "claude.cmd")
    exe = npm.joinpath(*NPM_CLAUDE_EXE_PARTS)
    _place(exe.parent, exe.name)
    assert main_module.find_claude(_path_env(npm)) == exe
    assert claude_runs == []


@windows_only
@pytest.mark.parametrize("name", ["claude.cmd", "claude.bat"], ids=["cmd", "bat"])
def test_find_claude_on_windows_batch_without_exe_beside_is_none_with_info_without_path(
    tmp_path: Path, caplog: pytest.LogCaptureFixture, name: str
) -> None:
    """처음 찾은 것이 .cmd·.bat인데 옆에 exe가 없으면 뒤 폴더에 claude.exe가 있어도 None이다 (#124 결정).

    INFO 한 줄을 남기고, 거기에 경로는 없다."""
    npm, later = tmp_path / "npm", tmp_path / "later"
    _place(npm, name)
    _place(later, "claude.exe")
    caplog.set_level(logging.DEBUG)
    assert main_module.find_claude(_path_env(npm, later)) is None
    logged = _main_records(caplog)
    assert [record.levelno for record in logged] == [logging.INFO]
    assert "claude.exe가 없어 쓰지 않습니다" in logged[0].getMessage()
    assert str(tmp_path) not in caplog.text


@windows_only
def test_find_claude_on_windows_cmd_without_exe_logs_designed_info_line(
    tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    _place(tmp_path / "npm", "claude.cmd")
    caplog.set_level(logging.DEBUG)
    assert main_module.find_claude(_path_env(tmp_path / "npm")) is None
    assert [record.getMessage() for record in _main_records(caplog)] == [NO_EXE_BESIDE_CMD]


@windows_only
def test_find_claude_on_windows_exe_and_cmd_in_one_folder_takes_exe(tmp_path: Path) -> None:
    folder = tmp_path / "both"
    _place(folder, "claude.cmd")
    exe = _place(folder, "claude.exe")
    assert main_module.find_claude(_path_env(folder)) == exe


@windows_only
def test_find_claude_on_windows_folder_named_claude_exe_is_skipped(tmp_path: Path) -> None:
    first, later = tmp_path / "first", tmp_path / "later"
    (first / "claude.exe").mkdir(parents=True)
    exe = _place(later, "claude.exe")
    assert main_module.find_claude(_path_env(first, later)) == exe


@posix_only
def test_find_claude_on_posix_takes_executable_claude(tmp_path: Path) -> None:
    claude = _place(tmp_path / "bin", "claude")
    assert main_module.find_claude(_path_env(tmp_path / "bin")) == claude


@posix_only
def test_find_claude_on_posix_skips_claude_without_execute_permission(tmp_path: Path) -> None:
    first, later = tmp_path / "first", tmp_path / "later"
    _place(first, "claude", executable=False)
    claude = _place(later, "claude")
    assert main_module.find_claude(_path_env(first, later)) == claude
    assert main_module.find_claude(_path_env(first)) is None


def test_find_claude_does_not_look_in_current_or_relative_folders(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """현재 폴더(exe가 있는 내려받기 폴더 등)와 PATH의 상대 경로 칸은 보지 않는다 (설계 메모 위험 7)."""
    _place(tmp_path, CLAUDE_FILE)
    _place(tmp_path / "bin", CLAUDE_FILE)
    monkeypatch.chdir(tmp_path)
    assert main_module.find_claude(_path_env(".", "", "bin")) is None


def test_find_claude_entry_in_double_quotes_is_found(tmp_path: Path) -> None:
    claude = _place(tmp_path / "bin", CLAUDE_FILE)
    assert main_module.find_claude({"PATH": f'"{tmp_path / "bin"}"'}) == claude


def test_find_claude_without_path_is_none() -> None:
    assert main_module.find_claude({}) is None


def test_find_claude_skips_folder_whose_files_cannot_be_read(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """닿지 않는 네트워크 폴더·권한 없는 폴더처럼 파일을 볼 때 OSError가 나는 칸은 건너뛰고 뒤 칸에서 찾는다.

    찾기에서 예외가 나면 서버가 켜지지 않는다. Python 3.12의 Path.is_file은 이런 OSError를 올린다
    (PR #128 리뷰 권장 1). 그래서 CI 3.12에서 잡힌다."""
    broken, later = tmp_path / "broken", tmp_path / "later"
    broken.mkdir()
    claude = _place(later, CLAUDE_FILE)
    real_stat = os.stat

    def stat(path: object, *args: object, **kwargs: object) -> os.stat_result:
        if str(broken) in str(path):
            raise OSError(errno.EINVAL, "닿지 않는 폴더")
        return real_stat(path, *args, **kwargs)  # type: ignore[arg-type]

    monkeypatch.setattr(os, "stat", stat)
    assert main_module.find_claude(_path_env(broken, later)) == claude
