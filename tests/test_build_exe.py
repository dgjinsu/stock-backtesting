"""exe 빌드 스크립트(scripts/build_exe.py)와 exe 진입 파일(scripts/exe_entry.py)을 확인한다 (이슈 #83).

PyInstaller 없이 돈다. 빌드 인자 목록, 묶을 배포판 모으기, 고지 글, 빌드 뒤 확인의 content-type 판정,
진입 파일이 종료 코드를 돌려주고 대화형 창에서만 기다리는지를 본다. 두 스크립트는 패키지가 아니라 파일에서 불러온다.
"""

import importlib.metadata
import importlib.util
import os
import re
import sys
from collections.abc import Callable, Sequence
from pathlib import Path
from types import ModuleType

import pytest

ROOT = Path(__file__).resolve().parent.parent
BUILD_EXE_PATH = ROOT / "scripts" / "build_exe.py"
EXE_ENTRY_PATH = ROOT / "scripts" / "exe_entry.py"
RUNTIME_REQUIREMENTS = ["fastapi", "httpx", "uvicorn"]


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


def test_requirement_names_repo_requirements_lists_three_runtime_libraries(
    build_exe: ModuleType,
) -> None:
    """실행 라이브러리는 requirements.txt의 셋뿐이다 (아키텍처 2절)."""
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
    """완료 기준: fastapi·starlette·pydantic·uvicorn·httpx와 Python 라이선스 글이 있다."""
    names = ["fastapi", "starlette", "pydantic", "uvicorn", "httpx"]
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
    required = ["fastapi", "httpx", "uvicorn"]
    assert build_exe.runtime_not_seen(set(), {}, required) == required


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
