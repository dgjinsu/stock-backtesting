"""저장소 루트의 배치 파일(실행.bat, exe만들기.bat)을 확인한다 (이슈 #106).

배치 파일은 실행하지 않고 작업 트리의 바이트를 읽는다. 공통 검사는 두 파일에 다 건다: CRLF 줄 끝, BOM 없는 UTF-8,
1·2줄 머리, 첫 명령 전에 `chcp 65001 >nul`과 `cd /d "%~dp0"`. LF로 저장하면 로컬에서도 실패하는데 의도한 것이다
(cmd는 LF만 있는 배치 파일에서 goto 라벨을 잘못 찾는 경우가 있다). exe만들기.bat은 README "직접 빌드하기"와 같은
순서로 부르는지, 단계마다 실패하면 안내와 pause가 있는 라벨로 가는지, 탐색기로 exe를 골라 보여 주는지 본다.
실제 빌드는 느리고 빌드 venv가 있어야 해서 돌리지 않는다.
"""

import codecs
import re
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
README_PATH = ROOT / "README.md"

RUN_BAT = "실행.bat"
EXE_BAT = "exe만들기.bat"
# glob 대신 이름을 적는다. 파일이 없으면 0건으로 통과하지 않고 실패해야 한다
BAT_FILES = [RUN_BAT, EXE_BAT]
BAT_IDS = ["run-bat", "build-bat"]

CHCP_LINE = "chcp 65001 >nul"
CD_LINE = 'cd /d "%~dp0"'

# exe만들기.bat 단계 → 그 단계 명령 줄에만 있는 글 (echo·rem 줄은 빼고 찾는다)
STEP_NEEDLES = {
    "venv": "python -m venv .venv-build",
    "install": "-r requirements-build.txt",
    "build": r"scripts\build_exe.py",
    "explorer": "explorer /select,",
}
FAILING_STEPS = ["venv", "install", "build"]
BUILD_VENV_PYTHON = r'".venv-build\Scripts\python"'
IF_NO_BUILD_VENV = r'if not exist ".venv-build\Scripts\python.exe"'
EXPLORER_TARGET = r"%~dp0dist\stock-backtesting.exe"
GOTO_LABEL_RE = re.compile(r"\|\|\s*goto\s+:(\w+)\s*$")
GOTO_EOF_RE = re.compile(r"goto\s+:eof", re.IGNORECASE)
# `^(`·`^)`처럼 이스케이프하지 않은 괄호
UNESCAPED_PAREN_RE = re.compile(r"(?<!\^)[()]")


# ---------- 읽기 도우미 ----------


def _read_bytes(name: str) -> bytes:
    """저장소 루트의 파일 바이트. 없으면 수집 단계가 아니라 부른 테스트 안에서 실패한다."""
    path = ROOT / name
    assert path.exists(), f"저장소 루트에 {name}이(가) 없다"
    return path.read_bytes()


def _read_lines(name: str) -> list[str]:
    """UTF-8로 읽어 줄로 나눈다. 줄 끝 모양은 바이트 검사가 따로 본다."""
    return _read_bytes(name).decode("utf-8").splitlines()


def _is_comment(line: str) -> bool:
    stripped = line.strip()
    if stripped.startswith("::"):
        return True
    words = stripped.split(maxsplit=1)
    return bool(words) and words[0].lower() == "rem"


def _is_echo(line: str) -> bool:
    return line.strip().lower().startswith("echo ")


def _is_pause(line: str) -> bool:
    return line.strip().lower() == "pause"


def _is_goto_eof(line: str) -> bool:
    return GOTO_EOF_RE.fullmatch(line.strip()) is not None


def _is_label(line: str) -> bool:
    """`:라벨` 줄. `::` 주석은 라벨이 아니다."""
    stripped = line.strip()
    return stripped.startswith(":") and not stripped.startswith("::")


def _commands(lines: list[str]) -> list[str]:
    """실행되는 줄만. 빈 줄, `@echo off`, 주석(rem, ::)을 뺀다."""
    return [
        line.strip()
        for line in lines
        if line.strip() and line.strip().lower() != "@echo off" and not _is_comment(line)
    ]


def _step_index(lines: list[str], step: str) -> int:
    """단계 명령 줄의 번호(0부터). 안내 echo나 주석에 같은 글이 있어도 명령 줄 하나만 센다."""
    needle = STEP_NEEDLES[step]
    found = [
        i
        for i, line in enumerate(lines)
        if needle in line and not _is_echo(line) and not _is_comment(line)
    ]
    assert len(found) == 1, f"{step} 단계({needle!r})가 든 명령 줄이 하나여야 한다: {len(found)}개"
    return found[0]


def _step_label(lines: list[str], step: str) -> str:
    """단계 줄 끝 `|| goto :라벨`의 라벨 이름."""
    line = lines[_step_index(lines, step)].strip()
    match = GOTO_LABEL_RE.search(line)
    assert match is not None, f"{step} 줄이 `|| goto :라벨`로 끝나야 한다: {line!r}"
    return match.group(1)


def _label_block(lines: list[str], label: str) -> list[str]:
    """`:라벨` 다음 줄부터 다음 `goto :eof` 앞(없으면 파일 끝)까지.

    그 전에 다른 `:라벨` 줄을 만나면 다음 안내로 흘러 들어가는 것이라 그 자리에서 실패한다.
    """
    starts = [i for i, line in enumerate(lines) if line.strip().lower() == f":{label}".lower()]
    assert len(starts) == 1, f"`:{label}` 라벨 줄이 하나여야 한다: {len(starts)}개"
    block: list[str] = []
    for line in lines[starts[0] + 1 :]:
        if _is_goto_eof(line):
            break
        assert not _is_label(line), (
            f"`:{label}` 블록이 `goto :eof` 없이 {line.strip()}로 흘러 들어간다"
        )
        block.append(line.strip())
    return block


# ---------- 공통: 실행.bat, exe만들기.bat ----------


@pytest.mark.parametrize("name", BAT_FILES, ids=BAT_IDS)
def test_bat_file_bytes_all_line_endings_are_crlf(name: str) -> None:
    data = _read_bytes(name)
    assert data.endswith(b"\r\n"), "마지막 줄도 CRLF로 끝나야 한다"
    body = data.removesuffix(b"\r\n").split(b"\r\n")
    bad = [no for no, line in enumerate(body, start=1) if b"\r" in line or b"\n" in line]
    assert bad == [], f"짝 없는 CR이나 LF가 있는 줄: {bad}"


@pytest.mark.parametrize("name", BAT_FILES, ids=BAT_IDS)
def test_bat_file_bytes_without_bom_decode_as_utf8(name: str) -> None:
    data = _read_bytes(name)
    assert not data.startswith(codecs.BOM_UTF8), "첫 3바이트가 BOM(EF BB BF)이면 안 된다"
    data.decode("utf-8")


@pytest.mark.parametrize("name", BAT_FILES, ids=BAT_IDS)
def test_bat_file_first_two_lines_are_echo_off_and_rem(name: str) -> None:
    lines = _read_lines(name)
    assert len(lines) >= 2
    assert lines[0] == "@echo off"
    assert lines[1].startswith("rem ")


@pytest.mark.parametrize("name", BAT_FILES, ids=BAT_IDS)
def test_bat_file_before_first_command_sets_codepage_and_script_dir(name: str) -> None:
    """한글 안내가 깨지지 않고, 탐색기에서 더블클릭해도 저장소 루트 기준으로 돈다."""
    commands = _commands(_read_lines(name))
    assert set(commands[:2]) == {CHCP_LINE, CD_LINE}, f"처음 두 명령: {commands[:2]}"


@pytest.mark.parametrize("name", BAT_FILES, ids=BAT_IDS)
def test_bat_file_paren_block_inner_lines_have_no_unescaped_parens(name: str) -> None:
    """`if … (` 블록 안 글의 괄호는 블록을 닫아 버려, 조건이 거짓이어도 배치 전체가 그 자리에서 멈춘다."""
    lines = _read_lines(name)
    block_start: int | None = None
    bad: list[tuple[int, str]] = []
    for no, line in enumerate(lines, start=1):
        stripped = line.strip()
        if block_start is None:
            if stripped.endswith("(") and not _is_comment(line) and not _is_echo(line):
                block_start = no
        elif stripped == ")":
            block_start = None
        elif UNESCAPED_PAREN_RE.search(stripped):
            bad.append((no, stripped))
    assert block_start is None, f"{block_start}줄에서 연 블록을 닫는 `)` 줄이 없다"
    assert bad == [], f"블록 안에 `^`로 이스케이프하지 않은 괄호가 있는 줄: {bad}"


# ---------- exe만들기.bat: 순서와 부르는 파이썬 ----------


def test_exe_bat_steps_appear_in_venv_install_build_explorer_order() -> None:
    """README "직접 빌드하기"의 명령 순서와 같고, 다 되면 탐색기로 보여 준다."""
    lines = _read_lines(EXE_BAT)
    order = [_step_index(lines, step) for step in ["venv", "install", "build", "explorer"]]
    assert order == sorted(order), f"단계 줄 번호(venv, install, build, explorer): {order}"


def test_exe_bat_venv_step_is_inside_if_not_exist_block() -> None:
    """빌드 venv는 없을 때만 만든다."""
    lines = _read_lines(EXE_BAT)
    starts = [i for i, line in enumerate(lines) if line.strip().startswith(IF_NO_BUILD_VENV)]
    assert len(starts) == 1, f"`{IF_NO_BUILD_VENV}` 줄이 하나여야 한다: {len(starts)}개"
    start = starts[0]
    assert lines[start].rstrip().endswith("("), "if 줄이 `(`로 블록을 열어야 한다"
    end = next((i for i in range(start + 1, len(lines)) if lines[i].strip() == ")"), None)
    assert end is not None, "if 블록을 닫는 `)` 줄이 없다"
    assert start < _step_index(lines, "venv") < end


@pytest.mark.parametrize("step", ["install", "build"], ids=["install", "build"])
def test_exe_bat_step_after_venv_calls_build_venv_python(step: str) -> None:
    """개발용 .venv나 PATH의 python이 아니라 빌드 전용 venv의 파이썬으로 부른다."""
    lines = _read_lines(EXE_BAT)
    line = lines[_step_index(lines, step)].strip()
    assert line.startswith(BUILD_VENV_PYTHON + " "), line
    if step == "install":
        assert "-m pip install" in line, line


def test_exe_bat_whole_file_has_no_skip_smoke() -> None:
    """빌드 뒤 확인(exe를 켜 보기)까지 한다."""
    lines = _read_lines(EXE_BAT)
    assert [line for line in lines if "--skip-smoke" in line] == []


# ---------- exe만들기.bat: 실패하면 라벨로 ----------


@pytest.mark.parametrize("step", FAILING_STEPS, ids=FAILING_STEPS)
def test_exe_bat_step_line_ends_with_goto_label(step: str) -> None:
    lines = _read_lines(EXE_BAT)
    line = lines[_step_index(lines, step)].strip()
    assert GOTO_LABEL_RE.search(line) is not None, f"`|| goto :라벨`로 끝나야 한다: {line!r}"


def test_exe_bat_step_failure_labels_are_distinct() -> None:
    """venv·설치·빌드 실패를 서로 다른 안내로 알린다."""
    lines = _read_lines(EXE_BAT)
    labels = [_step_label(lines, step) for step in FAILING_STEPS]
    assert len(set(labels)) == len(labels), f"라벨: {labels}"


@pytest.mark.parametrize("step", FAILING_STEPS, ids=FAILING_STEPS)
def test_exe_bat_each_step_failure_goes_to_label_with_pause(step: str) -> None:
    """실패하면 까닭을 창에 남기고 키를 누를 때까지 기다린다."""
    lines = _read_lines(EXE_BAT)
    label = _step_label(lines, step)
    block = _label_block(lines, label)
    assert any(_is_echo(line) for line in block), f"`:{label}` 블록에 echo가 없다: {block}"
    assert any(_is_pause(line) for line in block), f"`:{label}` 블록에 pause가 없다: {block}"


@pytest.mark.parametrize(
    ("step", "keyword"),
    [("venv", "Python"), ("install", "인터넷"), ("build", "stock-backtesting.exe")],
    ids=["venv-python", "install-internet", "build-running-exe"],
)
def test_exe_bat_failure_label_message_mentions_cause(step: str, keyword: str) -> None:
    """파이썬 설치, 인터넷 연결, 켜 둔 exe 닫기를 안내한다."""
    lines = _read_lines(EXE_BAT)
    label = _step_label(lines, step)
    messages = [line for line in _label_block(lines, label) if _is_echo(line)]
    assert any(keyword in line for line in messages), f"`:{label}` 안내 글: {messages}"


# ---------- exe만들기.bat: 탐색기로 보여 주기 ----------


def test_exe_bat_explorer_step_selects_absolute_exe_path_without_or() -> None:
    """이미 떠 있는 탐색기도 찾도록 %~dp0 절대 경로. explorer는 성공해도 1을 돌려주니 `||`를 달지 않는다."""
    lines = _read_lines(EXE_BAT)
    line = lines[_step_index(lines, "explorer")].strip()
    assert re.search(r'/select,"?' + re.escape(EXPLORER_TARGET), line), line
    assert "||" not in line, line


def test_exe_bat_after_explorer_pauses_before_goto_eof() -> None:
    """성공해도 창은 키를 누를 때까지 남고, 실패 라벨로 흘러 들어가지 않는다."""
    lines = _read_lines(EXE_BAT)
    start = _step_index(lines, "explorer")
    end = next((i for i in range(start + 1, len(lines)) if _is_goto_eof(lines[i])), None)
    assert end is not None, "explorer 뒤에 `goto :eof`가 없다"
    tail = lines[start + 1 : end]
    assert not any(_is_label(line) for line in tail), f"성공 뒤 실패 라벨로 흘러 들어간다: {tail}"
    assert any(_is_pause(line) for line in tail), lines[start:end]


# ---------- README ----------


def test_readme_direct_build_section_mentions_exe_bat() -> None:
    lines = README_PATH.read_text(encoding="utf-8").splitlines()
    heading = "### 직접 빌드하기"
    assert heading in lines, f"README에 `{heading}` 절이 없다"
    start = lines.index(heading)
    end = next((i for i in range(start + 1, len(lines)) if lines[i].startswith("## ")), len(lines))
    section = "\n".join(lines[start:end])
    assert EXE_BAT in section, f"README `{heading}` 절에 {EXE_BAT} 안내가 없다"
