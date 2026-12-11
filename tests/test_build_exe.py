"""exe 빌드 스크립트(scripts/build_exe.py)와 exe 진입 파일(scripts/exe_entry.py)을 확인한다 (이슈 #83, #117).

PyInstaller 없이 돈다. 빌드 인자 목록, 묶을 배포판 모으기, 고지 글, 빌드 뒤 확인의 content-type 판정과
환경·주소 확인(묻는 방법 둘, #125), 진입 파일이 종료 코드를 돌려주고 대화형 창에서만 기다리는지를 본다. 두 스크립트는 패키지가
아니라 파일에서 불러온다.
"""

import importlib.metadata
import importlib.util
import json
import logging
import os
import re
import sys
from collections.abc import Callable, Mapping, Sequence
from pathlib import Path
from types import ModuleType

import pytest

ROOT = Path(__file__).resolve().parent.parent
BUILD_EXE_PATH = ROOT / "scripts" / "build_exe.py"
EXE_ENTRY_PATH = ROOT / "scripts" / "exe_entry.py"
# requirements.txt에 적힌 순서 그대로다 (이슈 #117에서 anthropic이 더해졌다)
RUNTIME_REQUIREMENTS = ["anthropic", "fastapi", "httpx", "uvicorn"]


def _load(name: str, path: Path) -> ModuleType:
    spec = importlib.util.spec_from_file_location(name, path)
    assert spec is not None
    assert spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


@pytest.fixture(scope="module")
def build_exe() -> ModuleType:
    """scripts/build_exe.py. 파일이 없으면 이 fixture를 쓰는 테스트가 각각 실패한다."""
    return _load("build_exe_script", BUILD_EXE_PATH)


@pytest.fixture(scope="module")
def exe_entry() -> ModuleType:
    """scripts/exe_entry.py. 불러오기만 해서는 서버가 켜지지 않아야 한다."""
    return _load("exe_entry_script", EXE_ENTRY_PATH)


def _norm(name: str) -> str:
    """배포판 이름 비교용: 대소문자와 -, _, . 차이를 지운다 (pydantic_core == pydantic-core)."""
    return re.sub(r"[-_.]+", "-", name).lower()


# ---------- 빌드 스크립트: 불러오기 ----------


def test_build_exe_load_without_pyinstaller_does_not_import_it(build_exe: ModuleType) -> None:
    """빌드 도구가 없는 CI에서도 불러와져야 한다. PyInstaller는 `python -m PyInstaller`로만 부른다."""
    assert "PyInstaller" not in sys.modules


def test_exe_name_is_stock_backtesting(build_exe: ModuleType) -> None:
    assert build_exe.EXE_NAME == "stock-backtesting"


# ---------- 빌드 스크립트: PyInstaller 인자 ----------


@pytest.fixture
def build_args(build_exe: ModuleType, tmp_path: Path) -> list[str]:
    """tmp_path를 저장소 자리로 넘긴 인자 목록. 파일이 있는지는 보지 않으니 빈 폴더여도 된다."""
    args = build_exe.pyinstaller_args(tmp_path)
    assert isinstance(args, list)
    assert all(isinstance(arg, str) for arg in args)
    return args


def _values_after(args: list[str], option: str) -> list[str]:
    """option 바로 다음 원소들. 같은 옵션이 여러 번 나와도 다 모은다."""
    return [args[i + 1] for i, arg in enumerate(args[:-1]) if arg == option]


def test_pyinstaller_args_without_python_command_starts_after_module(
    build_args: list[str],
) -> None:
    """`[sys.executable, "-m", "PyInstaller"]`는 부르는 쪽이 붙인다."""
    assert sys.executable not in build_args
    assert "PyInstaller" not in build_args


def test_pyinstaller_args_entry_is_exe_entry_script(build_args: list[str], tmp_path: Path) -> None:
    assert str(tmp_path / "scripts" / "exe_entry.py") in build_args


@pytest.mark.parametrize(
    "flag",
    ["--onefile", "--console", "--noconfirm", "--clean"],
    ids=["onefile", "console", "noconfirm", "clean"],
)
def test_pyinstaller_args_has_flag(build_args: list[str], flag: str) -> None:
    assert flag in build_args


@pytest.mark.parametrize(
    ("option", "value_for"),
    [
        ("--name", lambda root: "stock-backtesting"),
        ("--paths", lambda root: str(root)),
        ("--add-data", lambda root: f"{root / 'web'}{os.pathsep}web"),
        ("--collect-submodules", lambda root: "uvicorn"),
        ("--distpath", lambda root: str(root / "dist")),
        ("--workpath", lambda root: str(root / "build")),
        ("--specpath", lambda root: str(root / "build")),
        ("--exclude-module", lambda root: "pydantic.mypy"),
    ],
    ids=[
        "name-stock-backtesting",
        "paths-repo",
        "add-data-web-as-web",
        "collect-submodules-uvicorn",
        "distpath-dist",
        "workpath-build",
        "specpath-build",
        "exclude-pydantic-mypy",
    ],
)
def test_pyinstaller_args_option_is_followed_by_value(
    build_args: list[str], tmp_path: Path, option: str, value_for: Callable[[Path], str]
) -> None:
    assert value_for(tmp_path) in _values_after(build_args, option)


@pytest.mark.parametrize(
    "flag", ["--windowed", "--noconsole", "-w"], ids=["windowed", "noconsole", "w"]
)
def test_pyinstaller_args_has_no_windowed_flag(build_args: list[str], flag: str) -> None:
    """창 없는 실행은 범위 밖이다. 콘솔 창을 닫으면 서버가 꺼져야 한다."""
    assert flag not in build_args


# ---------- 빌드 스크립트: 묶을 배포판 ----------


def test_requirement_names_skips_comments_blank_and_include_lines(build_exe: ModuleType) -> None:
    text = "# 주석\nfastapi==0.165.0\n\nhttpx==0.28.1  # 뒤 주석\n-r other.txt\n"
    assert build_exe.requirement_names(text) == ["fastapi", "httpx"]


def test_requirement_names_repo_requirements_lists_four_runtime_libraries(
    build_exe: ModuleType,
) -> None:
    """실행 라이브러리는 requirements.txt의 넷(anthropic·fastapi·httpx·uvicorn)뿐이다 (아키텍처 2절)."""
    text = (ROOT / "requirements.txt").read_text(encoding="utf-8")
    assert build_exe.requirement_names(text) == RUNTIME_REQUIREMENTS


@pytest.fixture(scope="module")
def runtime_dists(build_exe: ModuleType) -> list[str]:
    """개발 venv에 실제로 깔린 것으로 실행 라이브러리의 의존 배포판을 모은다."""
    return build_exe.runtime_distributions(RUNTIME_REQUIREMENTS)


@pytest.mark.parametrize(
    "name",
    [
        "fastapi",
        "starlette",
        "pydantic",
        "pydantic_core",
        "uvicorn",
        "httpx",
        "httpcore",
        "h11",
        "anyio",
        "idna",
        "certifi",
        "anthropic",
        "httpx2",
        "httpcore2",
        "jiter",
        "docstring-parser",
        "sniffio",
        "truststore",
    ],
    ids=[
        "fastapi",
        "starlette",
        "pydantic",
        "pydantic-core",
        "uvicorn",
        "httpx",
        "httpcore",
        "h11",
        "anyio",
        "idna",
        "certifi",
        "anthropic",
        "httpx2",
        "httpcore2",
        "jiter",
        "docstring-parser",
        "sniffio",
        "truststore",
    ],
)
def test_runtime_distributions_from_requirements_includes_dependency(
    runtime_dists: list[str], name: str
) -> None:
    assert _norm(name) in {_norm(dist) for dist in runtime_dists}


@pytest.mark.parametrize("name", ["pytest", "mypy", "ruff"], ids=["pytest", "mypy", "ruff"])
def test_runtime_distributions_from_requirements_excludes_dev_tool(
    runtime_dists: list[str], name: str
) -> None:
    assert _norm(name) not in {_norm(dist) for dist in runtime_dists}


def test_runtime_distributions_extra_requirement_is_not_followed(runtime_dists: list[str]) -> None:
    """Pygments는 pytest가 깔아 두고, 실행 쪽에서는 httpx[cli] extra로만 닿는다."""
    assert importlib.metadata.version("Pygments")
    assert _norm("Pygments") not in {_norm(dist) for dist in runtime_dists}


def test_runtime_distributions_result_is_unique_and_sorted_ignoring_case(
    runtime_dists: list[str],
) -> None:
    assert len({_norm(dist) for dist in runtime_dists}) == len(runtime_dists)
    assert runtime_dists == sorted(runtime_dists, key=str.lower)


def test_runtime_distributions_not_installed_name_is_skipped(build_exe: ModuleType) -> None:
    dists = build_exe.runtime_distributions(["fastapi", "no-such-dist-for-test"])
    names = {_norm(dist) for dist in dists}
    assert "fastapi" in names
    assert _norm("no-such-dist-for-test") not in names


# ---------- 빌드 스크립트: 고지 파일 ----------


@pytest.fixture(scope="module")
def notices(build_exe: ModuleType) -> str:
    return build_exe.notices_text(
        ["fastapi"],
        python_license="PSF LICENSE TEXT",
        extra=[("Chart.js 4.5.1", "MIT CHART TEXT")],
    )


@pytest.mark.parametrize(
    "part",
    [
        "fastapi",
        importlib.metadata.version("fastapi"),
        "Permission is hereby granted",
        "PSF LICENSE TEXT",
        "Chart.js 4.5.1",
        "MIT CHART TEXT",
    ],
    ids=[
        "dist-name",
        "dist-version",
        "dist-license-file-text",
        "python-license",
        "extra-title",
        "extra-text",
    ],
)
def test_notices_text_fastapi_with_python_and_chartjs_includes_part(
    notices: str, part: str
) -> None:
    """라이선스 글은 배포판의 LICENSE 파일 내용이다 (fastapi는 MIT 본문)."""
    assert part in notices


def test_notices_text_runtime_libraries_in_completion_criteria_are_all_listed(
    build_exe: ModuleType,
) -> None:
    """완료 기준: fastapi·starlette·pydantic·uvicorn·httpx·anthropic과 Python 라이선스 글이 있다."""
    names = ["fastapi", "starlette", "pydantic", "uvicorn", "httpx", "anthropic"]
    text = build_exe.notices_text(names, python_license="PSF LICENSE TEXT", extra=[])
    assert [name for name in names if name not in text] == []
    assert "PSF LICENSE TEXT" in text


# ---------- 빌드 스크립트: 빌드 뒤 확인 ----------


@pytest.mark.parametrize(
    ("value", "expected"),
    [
        ("text/javascript; charset=utf-8", True),
        ("application/javascript", True),
        ("text/plain; charset=utf-8", False),
        ("", False),
    ],
    ids=["text-javascript-charset", "application-javascript", "text-plain", "empty"],
)
def test_content_type_is_javascript_value_decides(
    build_exe: ModuleType, value: str, expected: bool
) -> None:
    """`<script type="module">`는 자바스크립트 content-type이 아니면 거부된다 (#83 첫 댓글)."""
    assert build_exe.content_type_is_javascript(value) is expected


# 빌드 뒤 확인이 exe에 물을 주소와 정상 답 (상태, content-type, 본문). _fetch를 바꿔 끼워 서버 없이 본다
GOOD_ROUTES: dict[str, tuple[int, str, bytes]] = {
    "/healthz": (200, "application/json", b'{"status":"ok"}'),
    "/": (200, "text/html; charset=utf-8", "<title>적립식 백테스트</title>".encode()),
    "/app.js": (200, "text/javascript; charset=utf-8", b""),
    "/vendor/chart.umd.min.js": (200, "text/javascript; charset=utf-8", b""),
    "/openapi.json": (200, "application/json", '{"info": {"title": "적립식 백테스트"}}'.encode()),
    "/api/backtest": (422, "application/json", b'{"detail": []}'),
}
BASE = "http://127.0.0.1:8999"
# 빌드 뒤 확인을 켜는 방법과 차례 (#125 설계 메모: ① ASK_BACKEND=api, ② 기본 방법 + 시스템 폴더만 있는 PATH)
BACKENDS = ["api", "claude-code"]


def _ask_answer(backend: str) -> tuple[int, str, bytes]:
    """확인용 환경의 exe가 GET /api/ask에 주는 정상 답: 그 방법이고 꺼져 있다 (#125)."""
    body = {"available": False, "max_chars": 300, "backend": backend}
    return 200, "application/json", json.dumps(body, separators=(",", ":")).encode()


class FakeExe:
    """build_exe._fetch 대신. routes로 답하고 부른 경로를 적는다. routes에 없는 경로는 응답 없음(None)."""

    def __init__(self, routes: Mapping[str, tuple[int, str, bytes]]) -> None:
        self.routes = dict(routes)
        self.paths: list[str] = []

    def __call__(self, url: str, *, body: bytes | None = None) -> tuple[int, str, bytes] | None:
        path = url.removeprefix(BASE)
        self.paths.append(path)
        return self.routes.get(path)


def _check_routes_with(
    build_exe: ModuleType,
    monkeypatch: pytest.MonkeyPatch,
    backend: str = "api",
    api_ask: tuple[int, str, bytes] | None = None,
) -> tuple[list[str], FakeExe]:
    """GOOD_ROUTES와 그 방법의 정상 /api/ask로 답하는 가짜 exe에 빌드 뒤 확인(_check_routes(base, backend))을
    돌린다. api_ask를 주면 GET /api/ask 답만 바꾼다."""
    routes = {**GOOD_ROUTES, "/api/ask": _ask_answer(backend) if api_ask is None else api_ask}
    fake = FakeExe(routes)
    monkeypatch.setattr(build_exe, "_fetch", fake)
    problems: list[str] = build_exe._check_routes(BASE, backend)
    return problems, fake


@pytest.mark.parametrize("backend", BACKENDS, ids=BACKENDS)
def test_check_routes_exe_without_credentials_passes_and_asks_api_ask(
    build_exe: ModuleType, monkeypatch: pytest.MonkeyPatch, backend: str
) -> None:
    """이슈 #117·#125: 확인용 환경에는 자격 증명도 claude도 없으니 exe의 GET /api/ask는 200, available false이고
    backend는 켠 방법이다."""
    problems, fake = _check_routes_with(build_exe, monkeypatch, backend)
    assert problems == []
    assert "/api/ask" in fake.paths


def test_check_routes_api_ask_reads_json_not_text(
    build_exe: ModuleType, monkeypatch: pytest.MonkeyPatch
) -> None:
    """띄어쓰기나 칸 순서가 달라도 같은 답이다 (글자 견주기를 쓰지 않는다)."""
    body = json.dumps({"backend": "api", "max_chars": 300, "available": False}, indent=2).encode()
    problems, _ = _check_routes_with(
        build_exe, monkeypatch, "api", api_ask=(200, "application/json", body)
    )
    assert problems == []


@pytest.mark.parametrize(
    "answer",
    [
        (200, "application/json", b'{"available": true, "max_chars": 300, "backend": "api"}'),
        (200, "application/json", b'{"available": false, "max_chars": 200, "backend": "api"}'),
        (200, "application/json", b'{"max_chars": 300, "backend": "api"}'),
        (200, "application/json", b'{"available": false, "max_chars": 300}'),
        (
            200,
            "application/json",
            b'{"available": false, "max_chars": 300, "backend": "claude-code"}',
        ),
        (200, "text/html", b"<html></html>"),
        (404, "application/json", b'{"detail": "Not Found"}'),
        (500, "text/plain", b"Internal Server Error"),
    ],
    ids=[
        "available-true",
        "other-max-chars",
        "no-available",
        "no-backend",
        "other-backend",
        "not-json",
        "not-found",
        "error-500",
    ],
)
def test_check_routes_wrong_api_ask_answer_reports_api_ask_problem(
    build_exe: ModuleType, monkeypatch: pytest.MonkeyPatch, answer: tuple[int, str, bytes]
) -> None:
    """① API 방법으로 켠 exe의 답으로 본다. 다른 방법 이름이나 backend 없음도 /api/ask 문제다."""
    problems, _ = _check_routes_with(build_exe, monkeypatch, "api", api_ask=answer)
    assert [p for p in problems if "/api/ask" in p] != [], problems


def test_check_routes_claude_code_exe_answering_api_backend_reports_api_ask_problem(
    build_exe: ModuleType, monkeypatch: pytest.MonkeyPatch
) -> None:
    """② 기본 방법으로 켰는데 backend가 api면 ASK_BACKEND를 빼지 못한 것이다."""
    problems, _ = _check_routes_with(
        build_exe, monkeypatch, "claude-code", api_ask=_ask_answer("api")
    )
    assert [p for p in problems if "/api/ask" in p] != [], problems


def test_smoke_backends_are_api_then_claude_code(build_exe: ModuleType) -> None:
    """빌드 뒤 확인은 exe를 두 번 켠다: ① ASK_BACKEND=api, ② 기본 방법 (#125 설계 메모)."""
    assert build_exe.SMOKE_BACKENDS == ("api", "claude-code")


# ---------- 빌드 뒤 확인: exe에 줄 환경 (이슈 #117) ----------

SMOKE_OVERRIDES = {"HOST": "127.0.0.1", "PORT": "8999", "DATA_DIR": "D", "TEMP": "T", "TMP": "T"}


@pytest.fixture
def smoke_base() -> dict[str, str]:
    """이 PC의 환경 흉내: 자격 증명 변수(대소문자 섞임), 진짜 APPDATA, 꼭 남아야 하는 변수."""
    return {
        "ANTHROPIC_API_KEY": "sk-ant-FAKE-key",
        "anthropic_auth_token": "FAKE-token",
        "Anthropic_Profile": "work",
        "ANTHROPIC_BASE_URL": "https://gateway.example",
        "APPDATA": "C:/Users/someone/AppData/Roaming",
        "PATH": "C:/Windows/system32",
        "SYSTEMROOT": "C:/Windows",
        "NOT_ANTHROPIC_SETTING": "keep",
        "HOST": "0.0.0.0",
    }


ASK_LOG_CASES = [
    (
        "2026-12-11 08:00:00,000 INFO src.ask: 말로 묻기를 끕니다: Claude API 자격 증명을 찾지 못했습니다\n",
        True,
    ),
    (
        "x INFO uvicorn.error: Started\nx INFO src.ask: ????\n",
        True,
    ),  # 콘솔 인코딩이 달라 한국어가 깨져도
    ("x WARNING src.ask: ???? (InvalidURL: Invalid port)\n", False),
    ("x INFO src.ask: a\nx WARNING src.ask: b\n", False),
    ("x INFO uvicorn.error: Started\n", False),
    ("", False),
]


ASK_LOG_IDS = [
    "info-not-found",
    "info-garbled-text",
    "warning-only",
    "info-and-warning",
    "no-src-ask-line",
    "empty",
]


@pytest.mark.parametrize(("output", "ok"), ASK_LOG_CASES, ids=ASK_LOG_IDS)
def test_check_ask_log_needs_one_info_line_from_src_ask_and_no_warning(
    build_exe: ModuleType, output: str, ok: bool
) -> None:
    """connect는 클라이언트를 못 만들어도 서버를 켠다. exe 안에서 만들었는지는 로그 줄로 본다."""
    problems = build_exe.check_ask_log(output)
    if ok:
        assert problems == []
    else:
        assert len(problems) == 1
        assert "src.ask" in problems[0]
        assert "SDK" not in problems[0]  # 두 방법에서 같이 쓴다 (PR #128 리뷰 참고 1)


def test_check_ask_log_reads_src_ask_lines_in_server_log_format(build_exe: ModuleType) -> None:
    """check_ask_log가 찾는 줄은 main.LOG_FORMAT으로 남긴 src.ask 줄이다. 형식이 바뀌면 여기서 먼저 깨진다."""
    from src.main import LOG_FORMAT

    formatter = logging.Formatter(LOG_FORMAT)

    def line(level: int, message: str) -> str:
        return (
            formatter.format(logging.LogRecord("src.ask", level, __file__, 1, message, None, None))
            + "\n"
        )

    found = line(logging.INFO, "말로 묻기를 끕니다: Claude API 자격 증명을 찾지 못했습니다")
    failed = line(
        logging.WARNING, "말로 묻기를 끕니다: Claude API 클라이언트를 만들지 못했습니다 (X: y)"
    )
    assert build_exe.check_ask_log(found) == []
    assert len(build_exe.check_ask_log(failed)) == 1


@pytest.mark.parametrize("backend", BACKENDS, ids=BACKENDS)
def test_smoke_env_drops_every_anthropic_variable_ignoring_case(
    build_exe: ModuleType, smoke_base: dict[str, str], tmp_path: Path, backend: str
) -> None:
    """완료 기준(#125): 두 확인 환경 모두 ANTHROPIC_ 변수가 없다."""
    env = build_exe.smoke_env(smoke_base, SMOKE_OVERRIDES, tmp_path, backend=backend)
    assert [name for name in env if name.upper().startswith("ANTHROPIC_")] == []


@pytest.mark.parametrize("backend", BACKENDS, ids=BACKENDS)
def test_smoke_env_points_appdata_to_empty_folder(
    build_exe: ModuleType, smoke_base: dict[str, str], tmp_path: Path, backend: str
) -> None:
    """exe가 이 PC의 로그인 프로필(%APPDATA%/Anthropic)을 찾지 못하게 한다. 두 확인 환경 모두 그렇다."""
    env = build_exe.smoke_env(smoke_base, SMOKE_OVERRIDES, tmp_path, backend=backend)
    assert env["APPDATA"] == str(tmp_path)


@pytest.mark.parametrize("backend", BACKENDS, ids=BACKENDS)
def test_smoke_env_without_appdata_in_base_still_sets_it(
    build_exe: ModuleType, tmp_path: Path, backend: str
) -> None:
    """APPDATA가 없으면 SDK가 USERPROFILE 아래 진짜 프로필을 보므로 늘 넣는다."""
    env = build_exe.smoke_env({"PATH": "p"}, SMOKE_OVERRIDES, tmp_path, backend=backend)
    assert env["APPDATA"] == str(tmp_path)


@pytest.mark.parametrize("backend", BACKENDS, ids=BACKENDS)
def test_smoke_env_overrides_win_and_other_variables_stay(
    build_exe: ModuleType, smoke_base: dict[str, str], tmp_path: Path, backend: str
) -> None:
    env = build_exe.smoke_env(smoke_base, SMOKE_OVERRIDES, tmp_path, backend=backend)
    assert {name: env[name] for name in SMOKE_OVERRIDES} == SMOKE_OVERRIDES
    assert env["SYSTEMROOT"] == "C:/Windows"
    assert env["NOT_ANTHROPIC_SETTING"] == "keep"


@pytest.mark.parametrize("backend", BACKENDS, ids=BACKENDS)
def test_smoke_env_leaves_base_unchanged(
    build_exe: ModuleType, smoke_base: dict[str, str], tmp_path: Path, backend: str
) -> None:
    before = dict(smoke_base)
    build_exe.smoke_env(smoke_base, SMOKE_OVERRIDES, tmp_path, backend=backend)
    assert smoke_base == before


def test_smoke_env_api_sets_ask_backend_api_and_keeps_path(
    build_exe: ModuleType, smoke_base: dict[str, str], tmp_path: Path
) -> None:
    """완료 기준 ①: ASK_BACKEND=api가 있다. PATH는 그대로다 (SDK 길만 본다)."""
    base = {**smoke_base, "ask_backend": "claude-code"}
    env = build_exe.smoke_env(base, SMOKE_OVERRIDES, tmp_path, backend="api")
    assert {name: value for name, value in env.items() if name.upper() == "ASK_BACKEND"} == {
        "ASK_BACKEND": "api"
    }
    assert env["PATH"] == "C:/Windows/system32"


@pytest.mark.parametrize(
    ("system_root", "path"),
    [
        ({"SystemRoot": r"D:\Win"}, r"D:\Win\System32;D:\Win"),
        ({}, r"C:\Windows\System32;C:\Windows"),
    ],
    ids=["system-root-from-base", "no-system-root"],
)
def test_smoke_env_claude_code_has_no_ask_backend_and_system_folders_only_path(
    build_exe: ModuleType, tmp_path: Path, system_root: dict[str, str], path: str
) -> None:
    """완료 기준 ②: ASK_BACKEND가 없고(base에 소문자 ask_backend=api가 있어도) PATH가 시스템 폴더뿐이다.

    base의 PATH 이름이 Path여도 PATH는 하나만 남는다 (claude가 있는 사용자 폴더를 보지 않게)."""
    base = {
        **system_root,
        "ANTHROPIC_API_KEY": "sk-ant-FAKE-key",
        "ask_backend": "api",
        "Path": r"C:\Users\someone\AppData\Roaming\npm;C:\Windows\system32",
    }
    env = build_exe.smoke_env(base, SMOKE_OVERRIDES, tmp_path, backend="claude-code")
    assert [name for name in env if name.upper() == "ASK_BACKEND"] == []
    assert [value for name, value in env.items() if name.upper() == "PATH"] == [path]


def test_smoke_env_without_backend_raises_type_error(
    build_exe: ModuleType, smoke_base: dict[str, str], tmp_path: Path
) -> None:
    """backend는 키워드 전용이고 기본값이 없다 (설계 메모). 빠뜨리면 어느 방법을 보는지 모르게 된다."""
    with pytest.raises(TypeError):
        build_exe.smoke_env(smoke_base, SMOKE_OVERRIDES, tmp_path)


@pytest.mark.parametrize("backend", ["", "API", "claude", "x"])
def test_smoke_env_with_unknown_backend_raises_value_error(
    build_exe: ModuleType, smoke_base: dict[str, str], tmp_path: Path, backend: str
) -> None:
    """모르는 방법 이름이면 조용히 ② 환경으로 돌지 않고 ValueError다 (PR #128 리뷰 참고 2)."""
    with pytest.raises(ValueError, match="backend"):
        build_exe.smoke_env(smoke_base, SMOKE_OVERRIDES, tmp_path, backend=backend)


def test_pyinstaller_args_excludes_both_pydantic_mypy_plugins(build_exe: ModuleType) -> None:
    """pydantic의 mypy 플러그인은 tomli 대체 경로로 setuptools·packaging을 끌고 온다 (PR #91 2차 리뷰)."""
    args = build_exe.pyinstaller_args(Path("repo"))
    excluded = [args[i + 1] for i, arg in enumerate(args) if arg == "--exclude-module"]
    assert {"pydantic.mypy", "pydantic.v1.mypy"} <= set(excluded)


# ---------- 묶인 배포판과 고지 맞추기 (PR #91 2차 리뷰) ----------

SITE = os.path.join("C:" + os.sep, "venv", "Lib", "site-packages")
STDLIB = os.path.join("C:" + os.sep, "Python313", "Lib")
TOC = repr(
    (
        os.path.join("C:" + os.sep, "build", "PYZ-00.pyz"),
        [
            ("__future__", os.path.join(STDLIB, "__future__.py"), "PYMODULE"),
            ("fastapi", os.path.join(SITE, "fastapi", "__init__.py"), "PYMODULE"),
            ("fastapi.routing", os.path.join(SITE, "fastapi", "routing.py"), "PYMODULE"),
            ("typing_extensions", os.path.join(SITE, "typing_extensions.py"), "PYMODULE"),
            ("_distutils_hack", os.path.join(SITE, "_distutils_hack", "__init__.py"), "PYMODULE"),
            ("pyimod02_importers", os.path.join(SITE, "PyInstaller", "loader", "x.py"), "PYMODULE"),
            ("frozen", None, "PYMODULE"),
        ],
    )
)


def test_bundled_top_names_keeps_only_site_packages_entries(build_exe: ModuleType) -> None:
    """표준 라이브러리는 Python 고지가 맡으니 빼고, site-packages 바로 아래 이름만 모은다."""
    assert build_exe.bundled_top_names(TOC, [SITE]) == {
        "fastapi",
        "typing_extensions",
        "_distutils_hack",
        "PyInstaller",
    }


def test_unnoticed_distributions_reports_bundled_but_missing_from_notices(
    build_exe: ModuleType,
) -> None:
    owners = {
        "fastapi": ["fastapi"],
        "typing_extensions": ["typing_extensions"],
        "_distutils_hack": ["setuptools"],
        "PyInstaller": ["pyinstaller"],
    }
    names = {"fastapi", "typing_extensions", "_distutils_hack", "PyInstaller"}
    noticed = ["fastapi", "typing-extensions", "pyinstaller"]
    assert build_exe.unnoticed_distributions(names, owners, noticed) == ["setuptools"]


def test_unnoticed_distributions_unknown_top_name_counts_as_its_own_distribution(
    build_exe: ModuleType,
) -> None:
    assert build_exe.unnoticed_distributions({"mystery"}, {}, ["fastapi"]) == ["mystery"]


# ---------- 빌드 venv 점검 (PR #91 리뷰 권장 1) ----------


def test_dev_tools_found_lists_installed_dev_tools_only(build_exe: ModuleType) -> None:
    """개발 도구가 깔린 venv로 빌드하면 httpx가 try 안에서 부르는 pygments 같은 것이 exe에 묶인다."""
    installed = {"pytest", "pygments"}
    assert build_exe.dev_tools_found(lambda name: name in installed) == ["pytest", "pygments"]


def test_dev_tools_found_clean_build_venv_is_empty(build_exe: ModuleType) -> None:
    assert build_exe.dev_tools_found(lambda name: False) == []


# ---------- 진입 파일 ----------


class FakeStart:
    """src.main.main 대신. 받은 argv를 적어 두고, 정한 값을 돌려주거나 예외를 낸다."""

    def __init__(self, outcome: int | BaseException) -> None:
        self.outcome = outcome
        self.calls: list[list[str]] = []

    def __call__(self, argv: Sequence[str]) -> int:
        self.calls.append(list(argv))
        if isinstance(self.outcome, BaseException):
            raise self.outcome
        return self.outcome


class FakeWait:
    """input 대신. 받은 안내 글을 적어 둔다."""

    def __init__(self) -> None:
        self.prompts: list[str] = []

    def __call__(self, prompt: str) -> str:
        self.prompts.append(prompt)
        return ""


@pytest.mark.parametrize(
    ("outcome", "interactive", "want_code", "want_waits"),
    [
        (SystemExit(1), False, 1, 0),
        (SystemExit(1), True, 1, 1),
        (0, True, 0, 0),
        (SystemExit(3), True, 3, 1),
        (SystemExit(None), True, 0, 0),
        (SystemExit("오류"), True, 1, 1),
        (ValueError("PORT"), True, 1, 1),
        (1, True, 1, 1),
    ],
    ids=[
        "system-exit-1-non-interactive",
        "system-exit-1-interactive",
        "return-0-interactive",
        "uvicorn-bind-failed-system-exit-3",
        "system-exit-none",
        "system-exit-text",
        "bad-port-value-error-on-import",
        "no-free-port-return-1",
    ],
)
def test_run_start_outcome_returns_code_and_waits_only_if_failed_interactive(
    exe_entry: ModuleType,
    outcome: int | BaseException,
    interactive: bool,
    want_code: int,
    want_waits: int,
) -> None:
    wait = FakeWait()
    code = exe_entry.run([], interactive=interactive, wait=wait, start=FakeStart(outcome))
    assert code == want_code
    assert len(wait.prompts) == want_waits


def test_run_failed_interactive_wait_prompt_says_enter_closes_window(
    exe_entry: ModuleType,
) -> None:
    wait = FakeWait()
    exe_entry.run([], interactive=True, wait=wait, start=FakeStart(SystemExit(1)))
    assert len(wait.prompts) == 1
    assert "Enter를 누르면 창을 닫습니다" in wait.prompts[0]


@pytest.mark.parametrize(
    ("outcome", "code_text"),
    [
        (SystemExit(1), "1"),
        (SystemExit(3), "3"),
        (ValueError("PORT"), "1"),
        (1, "1"),
    ],
    ids=["system-exit-1", "system-exit-3", "value-error", "return-1"],
)
def test_run_nonzero_exit_writes_code_to_stderr(
    exe_entry: ModuleType,
    capsys: pytest.CaptureFixture[str],
    outcome: int | BaseException,
    code_text: str,
) -> None:
    exe_entry.run([], interactive=False, wait=FakeWait(), start=FakeStart(outcome))
    assert code_text in capsys.readouterr().err


def test_run_argv_is_passed_to_start_unchanged(exe_entry: ModuleType) -> None:
    """빌드 뒤 확인은 exe를 `--no-open`으로 켠다. 진입 파일은 인자를 건드리지 않는다."""
    start = FakeStart(0)
    assert exe_entry.run(["--no-open"], interactive=False, wait=FakeWait(), start=start) == 0
    assert start.calls == [["--no-open"]]


def test_runtime_not_seen_stdlib_only_toc_reports_every_runtime_requirement(
    build_exe: ModuleType,
) -> None:
    """toc에서 site-packages 모듈을 하나도 못 찾으면 확인이 돌지 않은 것이다 (통과로 치지 않는다)."""
    assert build_exe.runtime_not_seen(set(), {}, RUNTIME_REQUIREMENTS) == RUNTIME_REQUIREMENTS


def test_runtime_not_seen_maps_top_names_to_distributions(build_exe: ModuleType) -> None:
    owners = {"fastapi": ["fastapi"], "starlette": ["starlette"], "httpx": ["httpx"]}
    names = {"fastapi", "starlette", "httpx"}
    assert build_exe.runtime_not_seen(names, owners, ["fastapi", "httpx", "uvicorn"]) == ["uvicorn"]


def test_runtime_not_seen_all_found_is_empty_and_ignores_name_spelling(
    build_exe: ModuleType,
) -> None:
    owners = {"typing_extensions": ["typing_extensions"], "uvicorn": ["uvicorn"]}
    names = {"typing_extensions", "uvicorn"}
    assert build_exe.runtime_not_seen(names, owners, ["Typing-Extensions", "uvicorn"]) == []
