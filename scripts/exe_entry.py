"""exe 진입 파일. `scripts/build_exe.py`가 PyInstaller로 이 파일을 묶는다.

`src.main.main`을 부르고, 켜지 못하면(0이 아닌 종료나 예외) 까닭을 보인다. 더블클릭으로 켠 창은
끝나면 바로 닫혀 글을 읽을 수 없으니, 대화형 창일 때만 Enter를 기다린다.
`src.main`을 import할 때 앱을 만들어서(잘못된 PORT, 묶음에 web/ 없음) import부터 감싼다.
"""

import contextlib
import sys
import traceback
from collections.abc import Callable, Sequence

WAIT_PROMPT = "Enter를 누르면 창을 닫습니다"


def _start_server(argv: Sequence[str]) -> int:
    from src.main import main  # import 때 나는 예외도 run이 받도록 여기서 불러온다

    return main(argv)


def _exit_code(code: object) -> int:
    """SystemExit.code를 종료 코드로. None은 0, 정수가 아니면 1."""
    if code is None:
        return 0
    if isinstance(code, int):
        return code
    return 1


def run(
    argv: Sequence[str],
    *,
    interactive: bool,
    wait: Callable[[str], object] = input,
    start: Callable[[Sequence[str]], int] | None = None,
) -> int:
    """서버를 켜고 종료 코드를 돌려준다. 0이 아니면 안내를 쓰고, 대화형이면 wait를 한 번 부른다."""
    start = start or _start_server
    try:
        code = start(argv)
    except SystemExit as exc:  # uvicorn은 시작·bind에 실패하면 SystemExit(3)을 낸다
        code = _exit_code(exc.code)
    except Exception:
        traceback.print_exc()
        code = 1
    if code != 0:
        print(
            f"\n서버를 켜지 못했습니다 (종료 코드 {code}). 위의 글을 확인해 주세요.",
            file=sys.stderr,
            flush=True,
        )
        if interactive:
            with contextlib.suppress(EOFError, KeyboardInterrupt):  # 입력이 닫혔거나 Ctrl+C
                wait(WAIT_PROMPT)
    return code


if sys.platform == "win32":

    def _is_console(fd: int) -> bool:
        """Windows에서는 NUL도 isatty()가 True라서, 진짜 콘솔인지 GetConsoleMode로 본다."""
        import ctypes
        import msvcrt

        mode = ctypes.c_uint32()
        handle = msvcrt.get_osfhandle(fd)
        return bool(ctypes.windll.kernel32.GetConsoleMode(handle, ctypes.byref(mode)))

else:

    def _is_console(fd: int) -> bool:
        return True


def is_interactive() -> bool:
    """사람이 보는 창에서 켰나. 빌드 뒤 확인처럼 입력을 막고(NUL) 켜면 False다."""
    if sys.stdin is None or not sys.stdin.isatty():
        return False
    return _is_console(sys.stdin.fileno())


if __name__ == "__main__":
    sys.exit(run(sys.argv[1:], interactive=is_interactive()))
