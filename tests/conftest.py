"""테스트 공통 준비: Claude API 자격 증명 가리기(모든 테스트)와 바깥 요청 막기(outbound).

자격 증명이 있는 PC에서 돌려도 SDK가 이 PC의 키나 로그인 프로필을 찾지 못하게 한다 (이슈 #117 설계 메모
5절). 실제로 부르는 확인(@pytest.mark.live)은 가리지 않는다.
"""

import os
import socket
from pathlib import Path
from typing import NoReturn

import pytest

from tests.helpers import PROFILE_HOME_ENV

REFUSED = "테스트에서는 바깥으로 나가지 않는다"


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
