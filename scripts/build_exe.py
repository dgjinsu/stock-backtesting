"""exe 빌드: PyInstaller onefile로 dist/stock-backtesting.exe를 만들고 켜 본다 (docs/5 로컬 배포 묶음).

    python -m venv .venv-build                # 개발 도구가 없는 빌드 전용 venv (README "직접 빌드하기")
    .venv-build/Scripts/python -m pip install -r requirements-build.txt
    .venv-build/Scripts/python scripts/build_exe.py               # 빌드, 고지 파일, 빌드 뒤 확인
    .venv-build/Scripts/python scripts/build_exe.py --skip-smoke  # 빌드 뒤 확인을 건너뛴다

Windows에서만 빌드한다. PyInstaller를 import하지 않고 `python -m PyInstaller`로 불러서, 빌드 도구가 없는
venv(CI check)에서도 ruff·mypy·테스트가 돈다. 빌드 뒤 확인은 127.0.0.1의 빈 포트와 임시 캐시 폴더로
exe를 켜고 Yahoo는 부르지 않는다.
"""

import ast
import importlib.util
import io
import json
import locale
import os
import platform
import re
import site
import socket
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from collections.abc import Callable, Iterable, Mapping, Sequence
from importlib import metadata
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parent.parent
EXE_NAME = "stock-backtesting"
NOTICES_NAME = "THIRD-PARTY-NOTICES.txt"
LICENSE_PREFIXES = ("LICENSE", "LICENCE", "COPYING", "NOTICE")
SMOKE_TIMEOUT_S = 90.0  # onefile은 켤 때 임시 폴더에 풀어서 처음 뜨는 데 몇 초 걸린다
# 빌드 뒤 확인에서 exe를 켜는 말로 묻기 방법과 차례 (① API 방법, ② 기본인 Claude Code 방법)
SMOKE_BACKENDS = ("api", "claude-code")

# 빌드 venv에 있으면 안 되는 개발 도구. httpx가 try 안에서 pygments를 불러서, 깔려 있으면 exe에 묶인다
DEV_TOOLS = ("pytest", "pygments", "mypy", "ruff")
_NO_PROXY = urllib.request.build_opener(urllib.request.ProxyHandler({}))

_REQUIREMENT_NAME = re.compile(r"^\s*([A-Za-z0-9][A-Za-z0-9._-]*)")
_EXTRA_MARKER = re.compile(r"\bextra\s*==")


# ---------- PyInstaller 인자 ----------


def pyinstaller_args(root: Path) -> list[str]:
    """`python -m PyInstaller` 뒤에 붙일 인자. 경로는 모두 절대 경로다 (spec 파일이 build/에 생긴다)."""
    return [
        "--onefile",
        "--console",  # 창을 닫으면 서버가 꺼지고, 주소·캐시 폴더·오류가 보인다
        "--name",
        EXE_NAME,
        "--paths",
        str(root),
        "--add-data",
        f"{root / 'web'}{os.pathsep}web",
        # uvicorn은 루프·프로토콜·lifespan 모듈을 문자열로 불러온다
        "--collect-submodules",
        "uvicorn",
        # pydantic hook이 넣는 mypy 플러그인은 실행에 쓰지 않는데, tomli 대체 경로로 빌드 venv의
        # setuptools·packaging을 끌고 와 고지 파일과 어긋난다 (PR #91 리뷰)
        "--exclude-module",
        "pydantic.mypy",
        "--exclude-module",
        "pydantic.v1.mypy",
        "--distpath",
        str(root / "dist"),
        "--workpath",
        str(root / "build"),
        "--specpath",
        str(root / "build"),
        "--noconfirm",
        "--clean",
        str(root / "scripts" / "exe_entry.py"),
    ]


# ---------- 라이선스 고지 ----------


def requirement_names(text: str) -> list[str]:
    """requirements.txt 글에서 배포판 이름만 (주석·빈 줄·`-r` 같은 옵션 줄은 뺀다)."""
    names: list[str] = []
    for raw in text.splitlines():
        line = raw.split("#", 1)[0].strip()
        if not line or line.startswith("-"):
            continue
        match = _REQUIREMENT_NAME.match(line)
        if match:
            names.append(match.group(1))
    return names


def _normalize(name: str) -> str:
    return re.sub(r"[-_.]+", "-", name).lower()


def runtime_distributions(names: Sequence[str]) -> list[str]:
    """names에서 시작해 설치된 의존 배포판을 따라가 모은 이름 (exe에 묶이는 라이브러리).

    extra 표시가 붙은 요구는 따라가지 않고, 설치되지 않은 것(다른 플랫폼·파이썬 판 전용)은 건너뛴다.
    """
    found: dict[str, str] = {}
    todo = list(names)
    while todo:
        name = todo.pop()
        key = _normalize(name)
        if key in found:
            continue
        try:
            dist = metadata.distribution(name)
        except metadata.PackageNotFoundError:
            continue
        found[key] = dist.metadata["Name"]
        for requirement in dist.requires or []:
            spec, _, marker = requirement.partition(";")
            if _EXTRA_MARKER.search(marker):
                continue
            match = _REQUIREMENT_NAME.match(spec)
            if match:
                todo.append(match.group(1))
    return sorted(found.values(), key=str.lower)


def _license_files(dist: metadata.Distribution) -> list[tuple[str, str]]:
    """배포판 메타데이터 폴더(*.dist-info, 그 안 licenses/)의 라이선스 파일 (이름, 글)."""
    texts: list[tuple[str, str]] = []
    for file in dist.files or []:
        if not file.parts or not file.parts[0].endswith(".dist-info"):
            continue
        if not file.name.upper().startswith(LICENSE_PREFIXES):
            continue
        path = Path(str(file.locate()))
        if path.is_file():
            texts.append((file.name, path.read_text(encoding="utf-8", errors="replace").strip()))
    return texts


def _license_field(dist: metadata.Distribution) -> str:
    for field in ("License-Expression", "License"):
        values: list[str] = dist.metadata.get_all(field) or []
        if values and values[0].strip():
            return values[0].strip()
    return "(라이선스 글을 찾지 못했습니다)"


def _section(title: str, body: str) -> str:
    line = "=" * 78
    return f"{line}\n{title}\n{line}\n\n{body.strip()}\n"


def notices_text(
    dists: Sequence[str], *, python_license: str, extra: Sequence[tuple[str, str]]
) -> str:
    """exe에 묶인 제3자 소프트웨어의 라이선스 고지 (dist/THIRD-PARTY-NOTICES.txt)."""
    parts = [
        f"{EXE_NAME}.exe에 함께 묶인 제3자 소프트웨어의 라이선스 고지입니다.\n"
        "Third-party software bundled in this executable and their licenses.\n",
        _section(f"Python {platform.python_version()}", python_license),
    ]
    for name in dists:
        dist = metadata.distribution(name)
        files = _license_files(dist)
        if files:
            body = "\n\n".join(f"--- {file_name} ---\n\n{text}" for file_name, text in files)
        else:
            body = f"License: {_license_field(dist)}"
        parts.append(_section(f"{dist.metadata['Name']} {dist.version}", body))
    parts.extend(_section(title, text) for title, text in extra)
    return "\n".join(parts)


def _python_license() -> str:
    path = Path(sys.base_prefix) / "LICENSE.txt"
    if path.is_file():
        return path.read_text(encoding="utf-8", errors="replace")
    return "Python Software Foundation License. https://docs.python.org/3/license.html"


def _extra_notices(root: Path) -> list[tuple[str, str]]:
    extra: list[tuple[str, str]] = []
    chart = root / "web" / "vendor" / "LICENSE-chartjs.md"
    if chart.is_file():
        extra.append(("Chart.js 4.5.1 (web/vendor)", chart.read_text(encoding="utf-8")))
    try:
        pyinstaller = metadata.distribution("pyinstaller")
    except metadata.PackageNotFoundError:
        return extra
    body = "\n\n".join(text for _, text in _license_files(pyinstaller))
    title = f"PyInstaller {pyinstaller.version} (부트로더, GPL 2.0의 bootloader exception으로 배포)"
    extra.append((title, body or _license_field(pyinstaller)))
    return extra


def _noticed_distributions(root: Path) -> list[str]:
    """고지에 넣는 배포판: requirements.txt의 실행 라이브러리와 그 의존성."""
    names = requirement_names((root / "requirements.txt").read_text(encoding="utf-8"))
    return runtime_distributions(names)


def write_notices(root: Path, dist_dir: Path) -> Path:
    """requirements.txt의 실행 라이브러리와 그 의존성, Python, Chart.js, PyInstaller 고지를 쓴다."""
    text = notices_text(
        _noticed_distributions(root),
        python_license=_python_license(),
        extra=_extra_notices(root),
    )
    path = dist_dir / NOTICES_NAME
    path.write_text(text, encoding="utf-8", newline="\r\n")  # 메모장에서 열기 좋게
    return path


# ---------- 묶인 배포판과 고지 맞추기 ----------


def bundled_top_names(toc_text: str, site_dirs: Sequence[str]) -> set[str]:
    """PyInstaller의 PYZ-00.toc에서 site-packages에서 온 모듈의 맨 위 이름 (폴더나 .py 이름).

    toc는 `(pyz 경로, [(모듈, 파일 경로, 종류), ...])` 꼴의 파이썬 글이다. 표준 라이브러리는 뺀다.
    """
    parsed: Any = ast.literal_eval(toc_text)
    roots = [os.path.normcase(os.path.normpath(d)) for d in site_dirs]
    names: set[str] = set()
    for entry in parsed[1]:
        path = entry[1]
        if not isinstance(path, str):
            continue
        normalized = os.path.normcase(os.path.normpath(path))
        for root, original in zip(roots, site_dirs, strict=True):
            if normalized.startswith(root + os.sep):
                relative = os.path.relpath(os.path.normpath(path), os.path.normpath(original))
                top = relative.split(os.sep, 1)[0]
                names.add(top.removesuffix(".py"))
                break
    return names


def unnoticed_distributions(
    names: Iterable[str], owners: Mapping[str, Sequence[str]], noticed: Sequence[str]
) -> list[str]:
    """묶였는데 고지에 없는 배포판. owners는 맨 위 이름 → 배포판(`packages_distributions()`)."""
    noticed_keys = {_normalize(name) for name in noticed}
    missing: set[str] = set()
    for name in names:
        for dist in owners.get(name, [name]):
            if _normalize(dist) not in noticed_keys:
                missing.add(dist)
    return sorted(missing, key=str.lower)


def runtime_not_seen(
    names: Iterable[str], owners: Mapping[str, Sequence[str]], required: Sequence[str]
) -> list[str]:
    """실행 라이브러리(required) 중 묶인 모듈에서 찾지 못한 것 (required 순서).

    비어 있어야 고지 확인이 실제로 돈 것이다. toc 꼴이 바뀌거나 경로가 맞지 않아
    아무것도 찾지 못했을 때 "빠진 것 없음"으로 통과하지 않게 막는다.
    """
    seen = {_normalize(dist) for name in names for dist in owners.get(name, [name])}
    return [name for name in required if _normalize(name) not in seen]


def check_notices_cover_bundle(root: Path) -> tuple[list[str], list[str]]:
    """(찾지 못한 실행 라이브러리, 묶였는데 고지에 없는 배포판). 둘 다 비어 있어야 한다."""
    toc = root / "build" / EXE_NAME / "PYZ-00.toc"
    site_dirs = [d for d in site.getsitepackages() if Path(d).name == "site-packages"]
    names = bundled_top_names(toc.read_text(encoding="utf-8"), site_dirs)
    owners = metadata.packages_distributions()
    required = requirement_names((root / "requirements.txt").read_text(encoding="utf-8"))
    noticed = [*_noticed_distributions(root), "pyinstaller"]
    return runtime_not_seen(names, owners, required), unnoticed_distributions(
        names, owners, noticed
    )


# ---------- 빌드 venv 점검 ----------


def dev_tools_found(is_installed: Callable[[str], bool]) -> list[str]:
    """빌드하는 venv에 깔린 개발 도구 (DEV_TOOLS 순서). 비어 있어야 한다. 빌드 뒤 고지 확인이 한 번 더 본다."""
    return [name for name in DEV_TOOLS if is_installed(name)]


def _is_installed(module: str) -> bool:
    return importlib.util.find_spec(module) is not None


# ---------- 빌드 뒤 확인 ----------


def content_type_is_javascript(value: str) -> bool:
    """content-type이 자바스크립트인가 (`<script type="module">`이 받아들이는가)."""
    return "javascript" in value.split(";", 1)[0].strip().lower()


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        port: int = sock.getsockname()[1]
        return port


def _fetch(url: str, *, body: bytes | None = None) -> tuple[int, str, bytes] | None:
    """(상태, content-type, 본문). 연결이 안 되면 None."""
    headers = {"Content-Type": "application/json"} if body is not None else {}
    request = urllib.request.Request(url, data=body, headers=headers)
    try:
        # Windows 프록시 설정이 127.0.0.1에도 걸리는 PC가 있다 (src/main.py _http_get과 같은 까닭)
        with _NO_PROXY.open(request, timeout=5) as response:
            return response.status, response.headers.get("Content-Type", ""), response.read()
    except urllib.error.HTTPError as error:
        return error.code, error.headers.get("Content-Type", ""), error.read()
    except (urllib.error.URLError, OSError):
        return None


def _wait_ready(base: str, process: subprocess.Popen[bytes], timeout_s: float) -> bool:
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        if process.poll() is not None:
            return False
        result = _fetch(f"{base}/healthz")
        if result is not None and result[0] == 200:
            return True
        time.sleep(0.5)
    return False


def _check_routes(base: str, backend: str) -> list[str]:
    problems: list[str] = []

    def expect(path: str, status: int, *, body: bytes | None = None) -> tuple[str, bytes]:
        result = _fetch(f"{base}{path}", body=body)
        if result is None:
            problems.append(f"{path}: 응답 없음")
            return "", b""
        if result[0] != status:
            problems.append(f"{path}: 상태 {result[0]} (기대 {status})")
        return result[1], result[2]

    expect("/healthz", 200)
    _, page = expect("/", 200)
    if "적립식 백테스트" not in page.decode("utf-8", errors="replace"):
        problems.append("/: '적립식 백테스트'가 없음")
    for path in ("/app.js", "/vendor/chart.umd.min.js"):
        content_type, _ = expect(path, 200)
        if not content_type_is_javascript(content_type):
            problems.append(f"{path}: content-type {content_type!r}가 자바스크립트가 아님")
    _, openapi = expect("/openapi.json", 200)
    try:
        title = json.loads(openapi).get("info", {}).get("title")
    except ValueError:
        title = None
    if title != "적립식 백테스트":
        problems.append(f"/openapi.json: info.title {title!r}")
    expect("/api/backtest", 422, body=b"{}")
    _, ask_body = expect("/api/ask", 200)
    try:
        ask = json.loads(ask_body)
    except ValueError:
        ask = None
    # 확인용 환경에는 자격 증명도 claude도 없다 (smoke_env). 판정까지 갔는지는 check_ask_log가 본다
    if (
        not isinstance(ask, dict)
        or ask.get("available") is not False
        or ask.get("max_chars") != 300
        or ask.get("backend") != backend
    ):
        problems.append(
            f"/api/ask: {ask!r} (기대 available false, max_chars 300, backend {backend})"
        )
    return problems


def smoke_env(
    base: Mapping[str, str],
    overrides: Mapping[str, str],
    empty_appdata: Path,
    *,
    backend: str,
) -> dict[str, str]:
    """빌드 뒤 확인에서 exe에 줄 환경. base는 바꾸지 않는다. backend는 SMOKE_BACKENDS의 하나다.

    빌드하는 PC의 Claude API 자격 증명을 보지 않게, 이름이 ANTHROPIC_로 시작하는 것과 ASK_BACKEND를
    (대소문자 무시) 모두 빼고 APPDATA(로그인 프로필을 찾는 곳)를 empty_appdata로 돌린다.
    api는 ASK_BACKEND=api를 넣는다. claude-code는 ASK_BACKEND 없이(기본 방법) 켜고, 빌드하는 PC의
    claude를 찾지 않게 PATH를 Windows 시스템 폴더 둘로만 둔다. 그 뒤 overrides를 덮는다.
    모르는 방법 이름이면 ValueError다 (조용히 기본 방법으로 돌지 않게).
    """
    if backend not in SMOKE_BACKENDS:
        raise ValueError(
            f"backend는 {', '.join(SMOKE_BACKENDS)} 가운데 하나여야 합니다: {backend!r}"
        )
    env = {
        name: value
        for name, value in base.items()
        if not name.upper().startswith("ANTHROPIC_")
        and name.upper() not in {"APPDATA", "ASK_BACKEND"}
    }
    env["APPDATA"] = str(empty_appdata)
    if backend == "api":
        env["ASK_BACKEND"] = "api"
    else:
        root = next((v for k, v in base.items() if k.upper() == "SYSTEMROOT"), "") or "C:\\Windows"
        env = {name: value for name, value in env.items() if name.upper() != "PATH"}
        env["PATH"] = f"{root}\\System32;{root}"  # 글로 잇는다 (CI의 Linux에서도 같은 값)
    env.update(overrides)
    return env


def check_ask_log(output: str) -> list[str]:
    """exe 출력에 말로 묻기 판정 줄이 INFO로 있는지 본다. 문제 목록을 돌려준다.

    API 방법의 connect는 클라이언트를 만들지 못해도 서버를 켜고 WARNING 한 줄만 남긴다 (F-25). 그래서
    /api/ask의 available false만으로는 exe 안에서 SDK가 도는지 모른다. 만들었으면 src.ask가 INFO 한 줄을
    남긴다. Claude Code 방법은 PATH에 claude가 없어 "찾지 못했습니다" INFO 한 줄이다 (띄우기 실패면
    WARNING). 수준과 로거 이름은 ASCII라 콘솔 인코딩이 달라도 찾을 수 있다.
    """
    if "INFO src.ask: " in output and "WARNING src.ask: " not in output:
        return []
    return ["exe 출력: 말로 묻기 판정 src.ask INFO 줄이 없거나 WARNING이 있음"]


def smoke_check(exe: Path, timeout_s: float = SMOKE_TIMEOUT_S) -> list[str]:
    """exe를 SMOKE_BACKENDS의 방법마다 한 번씩 켜서 주소들을 확인한다. 문제 목록을 돌려준다.

    문제 앞에는 "[방법] "을 붙인다. 한 번 켜는 일은 _smoke_once가 한다.
    """
    problems: list[str] = []
    for backend in SMOKE_BACKENDS:
        problems += [f"[{backend}] {problem}" for problem in _smoke_once(exe, timeout_s, backend)]
    return problems


def _smoke_once(exe: Path, timeout_s: float, backend: str) -> list[str]:
    """exe를 --no-open, 빈 포트, 임시 캐시 폴더, 그 방법의 환경(smoke_env)으로 켜서 주소들을 확인한다.

    강제로 끄면 onefile이 푼 _MEI 폴더가 남으니, TEMP·TMP도 임시 폴더로 줘서 끝나고 같이 지운다.
    """
    port = _free_port()
    base = f"http://127.0.0.1:{port}"
    with (
        tempfile.TemporaryDirectory(prefix="sb-smoke-", ignore_cleanup_errors=True) as work,
        tempfile.TemporaryFile() as log,
    ):
        data_dir, unpack_dir = Path(work) / "data", Path(work) / "tmp"
        appdata_dir = Path(work) / "appdata"
        unpack_dir.mkdir()
        appdata_dir.mkdir()
        overrides = {
            "HOST": "127.0.0.1",
            "PORT": str(port),
            "DATA_DIR": str(data_dir),
            "TEMP": str(unpack_dir),
            "TMP": str(unpack_dir),
        }
        env = smoke_env(os.environ, overrides, appdata_dir, backend=backend)
        process = subprocess.Popen(
            [str(exe), "--no-open"],
            env=env,
            stdin=subprocess.DEVNULL,
            stdout=log,
            stderr=subprocess.STDOUT,
        )
        try:
            ready = _wait_ready(base, process, timeout_s)
            if ready:
                problems = _check_routes(base, backend)
            else:
                problems = [
                    f"{timeout_s:.0f}초 안에 /healthz가 답하지 않음 (종료 코드 {process.poll()})"
                ]
        finally:
            # onefile은 풀어 주는 부모와 서버인 자식, 두 프로세스다. 같이 끈다
            subprocess.run(
                ["taskkill", "/PID", str(process.pid), "/T", "/F"],
                capture_output=True,
                check=False,
            )
            process.wait(timeout=15)
        log.seek(0)
        output = log.read().decode(locale.getpreferredencoding(False), errors="replace")
        if ready:
            problems += check_ask_log(output)
        if problems:
            print(f"---- exe 출력 ({backend}) ----", output, "------------------", sep="\n")
    return problems


# ---------- 실행 ----------


def main(argv: Sequence[str]) -> int:
    if isinstance(sys.stdout, io.TextIOWrapper):
        sys.stdout.reconfigure(encoding="utf-8")
    if os.name != "nt":  # sys.platform으로 쓰면 mypy가 Linux에서 아래를 닿지 않는 코드로 본다
        print("exe 빌드는 Windows에서만 합니다.")
        return 1
    found = dev_tools_found(_is_installed)
    if found:
        print(
            f"이 venv에는 개발 도구({', '.join(found)})가 깔려 있습니다. 그대로 빌드하면 고지 파일에 없는 "
            "라이브러리가 exe에 묶일 수 있습니다. 빌드 전용 venv(.venv-build)에서 빌드하세요 (README)."
        )
        return 1
    if importlib.util.find_spec("PyInstaller") is None:
        print(
            "PyInstaller가 없습니다. 빌드 전용 venv에 깔아 주세요: python -m venv .venv-build 뒤 "
            r".venv-build\Scripts\python -m pip install -r requirements-build.txt"
        )
        return 1

    command = [sys.executable, "-m", "PyInstaller", *pyinstaller_args(ROOT)]
    print("== 빌드:", " ".join(["python", *command[1:]]), flush=True)
    if subprocess.run(command, cwd=ROOT, check=False).returncode != 0:
        print("== 빌드: 실패")
        return 1

    dist_dir = ROOT / "dist"
    exe = dist_dir / f"{EXE_NAME}.exe"
    notices = write_notices(ROOT, dist_dir)
    size_mb = exe.stat().st_size / 1024 / 1024
    print(f"== 빌드: 통과\n   exe: {exe} ({size_mb:.1f} MB)\n   고지: {notices}")
    not_seen, unnoticed = check_notices_cover_bundle(ROOT)
    if not_seen:
        print(
            "== 고지 확인: 실패. PYZ-00.toc에서 실행 라이브러리를 찾지 못함: "
            f"{', '.join(not_seen)} (toc 꼴이나 site-packages 경로가 달라 확인이 돌지 않았다)"
        )
        return 1
    if unnoticed:
        print(f"== 고지 확인: 실패. exe에 묶였는데 고지에 없는 배포판: {', '.join(unnoticed)}")
        return 1
    print("== 고지 확인: 통과 (묶인 배포판이 모두 고지에 있음)")

    if "--skip-smoke" in argv:
        print("== 빌드 뒤 확인: 건너뜀")
        return 0
    print("== 빌드 뒤 확인: exe를 켜서 주소를 불러 봅니다", flush=True)
    problems = smoke_check(exe)
    for problem in problems:
        print(f"   - {problem}")
    print(f"== 빌드 뒤 확인: {'실패' if problems else '통과'}")
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
