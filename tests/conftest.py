"""테스트 공통 준비: Claude API 자격 증명 가리기(모든 테스트), 이름이 claude인 프로그램 띄우기 막기(모든
테스트, claude_runs), 바깥 요청 막기(outbound), 남은 가짜 claude 끄기(reap_fakes).

자격 증명이 있는 PC에서 돌려도 SDK가 이 PC의 키나 로그인 프로필을 찾지 못하게 한다 (이슈 #117 설계 메모
5절). 진짜 claude가 PATH에 있는 PC에서도 테스트가 그것을 띄우지 못하게 한다 (이슈 #125 설계 메모).
실제로 부르는 확인(@pytest.mark.live)은 가리지도 막지도 않는다.
"""

import json
import os
import socket
import subprocess
from collections.abc import Iterator, Sequence
from pathlib import Path, PureWindowsPath
from typing import Any, NoReturn

import pytest

from tests.helpers import PROFILE_HOME_ENV, kill_leftover

REFUSED = "테스트에서는 바깥으로 나가지 않는다"
CLAUDE_REFUSED = "테스트에서는 claude를 띄우지 않는다"


def hide_claude_credentials(monkeypatch: pytest.MonkeyPatch, empty_dir: Path) -> None:
    """이름이 ANTHROPIC_로 시작하는 환경변수를 모두 지우고, 로그인 프로필을 찾는 곳을 빈 폴더로 돌린다.

    Windows는 환경변수 이름의 대소문자를 가리지 않아 upper()로 본다. 목록이 아니라 접두사로 지운다 (SDK를
    올릴 때마다 목록이 낡는다). Windows의 APPDATA는 지우지 않고 바꾼다: 없으면 SDK가 USERPROFILE 아래의
    진짜 프로필을 본다.
    """
    for name in list(os.environ):
        if name.upper().startswith("ANTHROPIC_"):
            monkeypatch.delenv(name)
    monkeypatch.setenv(PROFILE_HOME_ENV, str(empty_dir))


@pytest.fixture(scope="session")
def empty_claude_home(tmp_path_factory: pytest.TempPathFactory) -> Path:
    """로그인 프로필이 없는 빈 폴더. 모든 테스트가 같이 쓰니 안에 파일을 만들지 않는다."""
    return tmp_path_factory.mktemp("no-claude-profile")


@pytest.fixture(autouse=True)
def _no_claude_credentials(
    request: pytest.FixtureRequest, monkeypatch: pytest.MonkeyPatch, empty_claude_home: Path
) -> None:
    """모든 테스트에서 Claude API 자격 증명을 가린다. live 표시 테스트는 건너뛴다.

    함수 범위라 module·session 범위 fixture보다 늦게 걸린다. 범위가 넓은 fixture가 앱을 켜면 asker를
    주입해야 한다 (test_api.py의 _serve가 그렇게 한다).
    """
    if request.node.get_closest_marker("live") is not None:
        return
    hide_claude_credentials(monkeypatch, empty_claude_home)


@pytest.fixture
def outbound(monkeypatch: pytest.MonkeyPatch) -> list[str]:
    """바깥으로 나가려던 요청을 적고 막는다. 돌려준 목록이 비어 있어야 나간 요청이 없는 것이다.

    httpx2 전송 층(SDK가 쓰는 것)의 요청은 "POST api.anthropic.com/v1/messages" 꼴로 적고 ConnectError를,
    httpx2를 거치지 않는 이름 찾기(socket.getaddrinfo)는 "getaddrinfo <host>"로 적고 OSError를 낸다.
    TestClient와 httpx.MockTransport는 둘 다 거치지 않아 같이 쓸 수 있다. httpx2는 여기서 늦게 불러,
    이 fixture를 쓰지 않는 테스트를 모을 때 SDK 쪽을 올리지 않는다.
    """
    import httpx2

    seen: list[str] = []

    def refuse(request: httpx2.Request) -> NoReturn:
        seen.append(f"{request.method} {request.url.host}{request.url.path}")
        raise httpx2.ConnectError(REFUSED, request=request)

    async def refuse_async(self: object, request: httpx2.Request) -> httpx2.Response:
        refuse(request)

    def refuse_sync(self: object, request: httpx2.Request) -> httpx2.Response:
        refuse(request)

    def refuse_lookup(host: object, *args: object, **kwargs: object) -> NoReturn:
        seen.append(f"getaddrinfo {host}")
        raise OSError(REFUSED)

    monkeypatch.setattr(httpx2.AsyncHTTPTransport, "handle_async_request", refuse_async)
    monkeypatch.setattr(httpx2.HTTPTransport, "handle_request", refuse_sync)
    monkeypatch.setattr(socket, "getaddrinfo", refuse_lookup)
    return seen


# ---------- claude 띄우기 막기 (이슈 #125 설계 메모 "테스트에서 진짜 claude가 돌지 않게") ----------


def is_claude(program: str) -> bool:
    """claude, claude.exe, CLAUDE.CMD 같은 이름인가 (폴더·대소문자 무시). PureWindowsPath(program).stem으로 본다.

    PureWindowsPath는 /와 \\를 모두 폴더 구분으로 읽어서 POSIX 경로도 같은 식으로 본다."""
    return PureWindowsPath(program).stem.casefold() == "claude"


def _text(value: object) -> str:
    """Popen 인자 하나를 글로. 경로·bytes는 os.fsdecode, 그 밖은 str."""
    if isinstance(value, str | bytes | os.PathLike):
        return os.fsdecode(value)
    return str(value)


def _first_word(command: str) -> str:
    """글 하나로 준 명령의 맨 앞 낱말. 큰따옴표로 감쌌으면 그 안이다."""
    command = command.lstrip()
    if command.startswith('"'):
        return command[1:].split('"', 1)[0]
    return command.split(maxsplit=1)[0] if command else ""


def _launch(args: object) -> tuple[str, str]:
    """Popen의 args에서 (띄울 프로그램, 적을 글). 목록이면 첫 칸과 칸을 띄어 이은 글이다."""
    if isinstance(args, str | bytes | os.PathLike):
        command = _text(args)
        return _first_word(command), command
    if isinstance(args, Sequence):
        parts = [_text(arg) for arg in args]
        return (parts[0] if parts else ""), " ".join(parts)
    return "", _text(args)


@pytest.fixture(autouse=True)
def claude_runs(request: pytest.FixtureRequest, monkeypatch: pytest.MonkeyPatch) -> list[str]:
    """이름이 claude인 프로그램을 띄우려 하면 "<프로그램> <인자…>"로 적고 PermissionError를 낸다. live 표시는 막지 않는다.

    subprocess.Popen.__init__ 한 곳을 감싼다. asyncio 하위 프로세스도 Popen을 거친다 (Windows·POSIX).
    args의 첫 칸과 executable= 둘 다 본다. 막을 때는 원래 __init__ 전에 self._child_created = False를 두어
    Popen.__del__이 속성 없음 경고를 내지 않게 한다. 기록을 보려는 테스트는 이 이름으로 받는다."""
    seen: list[str] = []
    if request.node.get_closest_marker("live") is not None:
        return seen
    original = subprocess.Popen.__init__

    def guarded(self: subprocess.Popen[Any], args: Any, *rest: Any, **kwargs: Any) -> None:
        program, line = _launch(args)
        # Popen(args, bufsize, executable, ...): executable은 셋째 위치 인자이거나 키워드다
        executable = kwargs.get("executable", rest[1] if len(rest) > 1 else None)
        programs = [program] if executable is None else [program, _text(executable)]
        if any(is_claude(name) for name in programs):
            seen.append(line)
            self._child_created = False
            raise PermissionError(CLAUDE_REFUSED)
        original(self, args, *rest, **kwargs)

    monkeypatch.setattr(subprocess.Popen, "__init__", guarded)
    return seen


@pytest.fixture
def reap_fakes(tmp_path: Path) -> Iterator[None]:
    """테스트가 끝나면(실패해도) tmp_path/fake의 가짜 claude가 기록한 자식·손자 가운데 남은 것을 끈다.

    트리를 끄지 못하는 구현에서도 잠자는 가짜가 다음 테스트까지 남지 않게 한다 (test_ask·test_api)."""
    yield
    for path in tmp_path.glob("fake/records/*.json"):
        try:
            record = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        for pid in (record.get("grandchild"), record.get("pid")):
            if isinstance(pid, int):
                kill_leftover(pid)
