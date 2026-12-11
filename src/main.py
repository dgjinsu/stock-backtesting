"""HTTP 진입점: 라우트, 입력 검사, market → engine 이어 붙이기, web/ 정적 파일 제공.

python -m src.main          # 서버 켜기 (HOST, PORT 환경변수). 포트를 쓰고 있으면 uvicorn이 오류로 끝낸다
python -m src.main --open   # 켜고 준비되면 브라우저 열기. 포트를 쓰고 있을 때는 아키텍처 5절
exe로 켜면 인자가 없어도 --open과 같다. --no-open이면 브라우저를 열지 않는다.
"""

import asyncio
import bisect
import contextlib
import http.client
import json
import logging
import mimetypes
import os
import socket
import sys
import tempfile
import threading
import time
import urllib.request
import webbrowser
from collections.abc import AsyncIterator, Callable, Iterator, Mapping, Sequence
from contextlib import AsyncExitStack, asynccontextmanager
from dataclasses import dataclass
from datetime import UTC, date, datetime, timedelta, timezone
from pathlib import Path
from typing import Final, Literal

import httpx
from fastapi import FastAPI, HTTPException, Query, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles

from src import ask, engine
from src.market import Market, MarketError, PriceHistory
from src.schemas import (
    FIELD_MESSAGES,
    MAX_QUESTION_CHARS,
    MAX_SYMBOLS,
    AnalysisOut,
    AskAllOut,
    AskConditionsOut,
    AskDatesOut,
    AskErrorResponse,
    AskFailureCode,
    AskNoticeOut,
    AskPanel,
    AskRequest,
    AskResponse,
    AskStatusResponse,
    AskUsageOut,
    AskYearsOut,
    BacktestRequest,
    BacktestResponse,
    BaseMissingOut,
    BuyOut,
    ChartOut,
    ChartSeriesOut,
    ChecksOut,
    Conditions,
    DailyOut,
    DayCheckOut,
    DrawdownOut,
    Extreme,
    FieldError,
    Peak,
    RangeCheckOut,
    ResultOut,
    SearchHitOut,
    StaleKind,
    StaleSourceOut,
    StrategiesOut,
    StrategyChartOut,
    StrategyChartSeriesOut,
    StrategyOut,
    StrategyRequest,
    StrategyResponse,
    StrategyResultOut,
    SummaryOut,
    SwitchRefOut,
    SymbolError,
    UnderwaterOut,
    YearOut,
)

APP_TITLE = "적립식 백테스트"  # /openapi.json의 info.title. 이미 켜진 이 앱을 알아볼 때도 쓴다
APP_DIR_NAME = "stock-backtesting"  # exe의 캐시 폴더 이름 (%LOCALAPPDATA% 아래)
DEFAULT_PORT = 8010
PORT_TRIES = 10  # 브라우저를 여는 실행이 해 보는 포트 수 (8010~8019)
KST = timezone(timedelta(hours=9))  # "오늘"은 한국 날짜로 본다
LOG_FORMAT: Final = (
    "%(asctime)s %(levelname)s %(name)s: %(message)s"  # exe 빌드 뒤 확인이 이 모양을 읽는다
)
DEFAULT_ASK_MODEL: Final = "claude-opus-5-5"  # 말로 묻기(F-25)의 Claude 모델. 환경변수 ASK_MODEL
DEFAULT_ASK_DAILY_LIMIT: Final = 50  # 말로 묻기 하루 질문 수(회). 환경변수 ASK_DAILY_LIMIT

_SOURCE_DIR = Path(__file__).resolve().parent.parent  # 소스로 켰을 때의 저장소 폴더

logger = logging.getLogger(__name__)


# ---------- 설정과 폴더 ----------


def _is_frozen() -> bool:
    """PyInstaller로 묶은 exe로 켰나."""
    return bool(getattr(sys, "frozen", False))


def bundle_dir() -> Path:
    """묶음 폴더. 소스 실행은 저장소 폴더, exe는 켤 때 풀리는 임시 폴더(`sys._MEIPASS`)다.

    web/처럼 읽기만 하는 파일을 여기서 찾는다. 임시 폴더는 exe를 끄면 지워지니 캐시는 두지 않는다.
    """
    unpacked = getattr(sys, "_MEIPASS", None)
    if _is_frozen() and unpacked is not None:
        return Path(unpacked)
    return _SOURCE_DIR


def resolve_data_dir(
    data_dir: Path | None,
    *,
    frozen: bool,
    root: Path,
    exe_dir: Path,
    local_appdata: Path | None,
    home: Callable[[], Path],
) -> Path:
    """캐시 폴더 (아키텍처 5절).

    DATA_DIR이 없으면 소스 실행은 root/data, exe는 %LOCALAPPDATA%/stock-backtesting이다.
    절대 경로는 그대로, 상대 경로는 소스 실행이면 root, exe면 exe_dir 기준이다.
    home은 exe이고 LOCALAPPDATA가 없을 때만 부른다.
    """
    if data_dir is not None:
        if data_dir.is_absolute():
            return data_dir
        return (exe_dir if frozen else root) / data_dir
    if not frozen:
        return root / "data"
    base = local_appdata if local_appdata is not None else home() / "AppData" / "Local"
    return base / APP_DIR_NAME


def _env_path(text: str | None) -> Path | None:
    """경로 환경변수. 없거나 빈 글이면 None."""
    return Path(text) if text else None


@dataclass(frozen=True, slots=True)
class Settings:
    """서버 설정. 기본값은 로컬 실행 기준이다 (아키텍처 5절)."""

    host: str = "127.0.0.1"
    port: int = DEFAULT_PORT
    data_dir: Path | None = None  # DATA_DIR. None이면 실행 방식에 따른 기본 자리
    port_explicit: bool = False  # PORT를 직접 줬나. 줬으면 다른 포트로 넘어가지 않는다
    local_appdata: Path | None = None  # LOCALAPPDATA. exe의 기본 캐시 자리
    ask_model: str = DEFAULT_ASK_MODEL  # 말로 묻기의 Claude 모델 ID. ASK_MODEL
    ask_daily_limit: int = DEFAULT_ASK_DAILY_LIMIT  # 말로 묻기 하루 질문 수, 1 이상
    ask_backend: ask.Backend = "claude-code"  # 말로 묻기 방법. ASK_BACKEND (결정 d107)

    @classmethod
    def from_env(cls, env: Mapping[str, str]) -> "Settings":
        """환경변수에서 설정을 읽는다.

        PORT가 1~65535 숫자가 아니거나 ASK_DAILY_LIMIT가 1 이상의 정수가 아니거나 ASK_BACKEND가
        claude-code·api가 아니면 ValueError. ASK_MODEL은 앞뒤 공백을 빼고, 빈 글이면 기본 모델이다.
        """
        port_text = env.get("PORT", str(DEFAULT_PORT))
        if not port_text.isdecimal() or not 0 < int(port_text) < 65536:
            raise ValueError(f"PORT는 1~65535 사이 숫자여야 합니다: {port_text!r}")
        limit_text = env.get("ASK_DAILY_LIMIT", str(DEFAULT_ASK_DAILY_LIMIT))
        if not limit_text.isdecimal() or int(limit_text) < 1:
            raise ValueError(f"ASK_DAILY_LIMIT는 1 이상의 정수여야 합니다: {limit_text!r}")
        backend = _ask_backend(env.get("ASK_BACKEND", ""))
        return cls(
            host=env.get("HOST", "127.0.0.1"),
            port=int(port_text),
            data_dir=_env_path(env.get("DATA_DIR")),
            port_explicit="PORT" in env,
            local_appdata=_env_path(env.get("LOCALAPPDATA")),
            ask_model=env.get("ASK_MODEL", "").strip() or DEFAULT_ASK_MODEL,
            ask_daily_limit=int(limit_text),
            ask_backend=backend,
        )

    def resolved_data_dir(self) -> Path:
        """캐시 폴더. 지금 실행 방식(소스·exe)을 보고 resolve_data_dir로 정한다."""
        return resolve_data_dir(
            self.data_dir,
            frozen=_is_frozen(),
            root=_SOURCE_DIR,
            exe_dir=Path(sys.executable).parent,
            local_appdata=self.local_appdata,
            home=Path.home,
        )


def _ask_backend(text: str) -> ask.Backend:
    """ASK_BACKEND. 앞뒤 공백을 빼고 빈 글이면 claude-code. 대소문자를 가린다. 그 밖은 ValueError."""
    value = text.strip()
    if value in ("", "claude-code"):
        return "claude-code"
    if value == "api":
        return "api"
    raise ValueError(f"ASK_BACKEND는 claude-code 또는 api여야 합니다: {text!r}")


# Windows에서 한 폴더 안에서 보는 차례. .cmd·.bat는 npm 설치의 감싸개라 그 옆 진짜 exe로 바꾼다
_WINDOWS_CLAUDE_NAMES: Final = ("claude.exe", "claude.cmd", "claude.bat")


def _path_entries(env: Mapping[str, str]) -> list[str]:
    """env의 PATH 칸. Windows는 이름의 대소문자를 가리지 않는다 (Path 등)."""
    if sys.platform == "win32":
        text = next((value for name, value in env.items() if name.upper() == "PATH"), "")
    else:
        text = env.get("PATH", "")
    return text.split(os.pathsep)


def find_claude(env: Mapping[str, str]) -> Path | None:
    """이 PC의 claude 실행 파일. 띄우지 않는다. 상세 설계 7절 "Claude Code 찾기와 판정".

    env의 PATH를 앞에서부터 본다. 칸의 앞뒤 공백과 큰따옴표는 빼고, 비었거나 절대 경로가 아닌 칸(".")은
    건너뛴다. 현재 폴더는 보지 않는다 (shutil.which는 Windows에서 현재 폴더를 먼저 본다). Windows는
    폴더마다 claude.exe → claude.cmd → claude.bat 순이고, 처음 찾은 파일로 정한다. .cmd·.bat이면 그
    폴더의 ask.NPM_CLAUDE_EXE가 파일일 때 그것이고, 없으면 INFO 한 줄과 None이다 (뒤 폴더는 보지
    않는다). 그 밖 OS는 실행 권한이 있는 claude 파일이다.
    """
    for entry in _path_entries(env):
        text = entry.strip().strip('"').strip()
        if not text:
            continue
        folder = Path(text)
        if not folder.is_absolute():
            continue
        if sys.platform == "win32":
            decided, found = _windows_claude_in(folder)
            if decided:
                return found
        else:
            candidate = folder / "claude"
            if os.path.isfile(candidate) and os.access(candidate, os.X_OK):
                return candidate
    return None


def _windows_claude_in(folder: Path) -> tuple[bool, Path | None]:
    """한 폴더에서 claude.exe → claude.cmd → claude.bat 순으로 본다. (정했나, 찾은 exe)를 돌려준다.

    처음 찾은 파일로 정한다: .exe면 그것이고, .cmd·.bat이면 옆의 ask.NPM_CLAUDE_EXE가 파일일 때 그것,
    없으면 INFO 한 줄과 None이다 (경로는 남기지 않는다). 셋 다 없으면 (False, None)이라 다음 폴더를 본다.
    파일은 os.path.isfile로 본다. 닿지 않는 네트워크 폴더처럼 OSError가 나도 False다 (Python 3.12의
    Path.is_file은 그런 OSError를 올려 서버가 켜지지 않는다. find_claude의 POSIX 가지도 같다).
    """
    for name in _WINDOWS_CLAUDE_NAMES:
        candidate = folder / name
        if not os.path.isfile(candidate):
            continue
        if candidate.suffix.lower() == ".exe":
            return True, candidate
        exe = folder.joinpath(*ask.NPM_CLAUDE_EXE)
        if os.path.isfile(exe):
            return True, exe
        logger.info(
            "%s는 찾았지만 그 옆에 claude.exe가 없어 쓰지 않습니다 (README의 말로 묻기 준비)",
            name,
        )
        return True, None
    return False, None


def _claude_command() -> tuple[str] | None:
    """create_app의 기본 찾기: find_claude(os.environ)를 명령 꼴로."""
    found = find_claude(os.environ)
    return None if found is None else (str(found),)


CTRL_CLOSE_EVENT: Final = 2  # Windows 콘솔 창을 닫을 때 오는 이벤트 (wincon.h)


def _on_console_event(folder: Path, event: int) -> bool:
    """콘솔 처리기의 몸통. 창 닫기 이벤트면 빈 작업 폴더를 지운다. 늘 False(다음 처리기로 넘김)다.

    비어 있지 않거나 다른 프로세스가 현재 폴더로 쓰고 있으면 지우지 못하고 그대로 둔다 (예외를 내지 않는다).
    Ctrl+C·Ctrl+Break는 lifespan 끄기가 돌아 거기서 지우니 건드리지 않는다.
    """
    if event == CTRL_CLOSE_EVENT:
        with contextlib.suppress(OSError):
            folder.rmdir()
    return False


if sys.platform == "win32":
    import ctypes
    from ctypes import wintypes

    _ConsoleHandler = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.DWORD)

    def _kernel32() -> ctypes.WinDLL:
        return ctypes.WinDLL("kernel32", use_last_error=True)

    @contextlib.contextmanager
    def _remove_on_console_close(folder: Path) -> Iterator[None]:
        """켜 있는 동안 콘솔 처리기를 걸어, 창을 X로 닫으면 빈 작업 폴더를 그 자리에서 지운다.

        exe는 창을 닫아 끈다. 그때 Windows는 CTRL_CLOSE_EVENT를 주고 몇 초 안에 프로세스를 끝내서
        lifespan 끄기(TemporaryDirectory 지우기)가 돌지 않는다. 처리기는 False를 돌려 원래 동작(끄기)은
        그대로다. 걸지 못하면(콘솔 없음 등) 아무것도 하지 않는다.
        """
        handler = _ConsoleHandler(lambda event: _on_console_event(folder, event))
        kernel32 = _kernel32()
        if not kernel32.SetConsoleCtrlHandler(handler, True):
            yield
            return
        try:
            yield
        finally:
            kernel32.SetConsoleCtrlHandler(handler, False)

else:

    @contextlib.contextmanager
    def _remove_on_console_close(folder: Path) -> Iterator[None]:
        """Windows 밖에서는 아무것도 하지 않는다 (터미널을 닫아 끄는 경우는 다루지 않는다)."""
        yield


class InputError(Exception):
    """항목끼리 맞지 않는 입력. 422로 돌려준다."""

    def __init__(self, errors: list[FieldError]) -> None:
        super().__init__(errors)
        self.errors = errors


def today_kst() -> date:
    """한국 날짜로 오늘."""
    return datetime.now(UTC).astimezone(KST).date()


# ---------- 입력 검사 ----------


def _anchor_for(request: Conditions) -> int | None:
    """주기에 맞는 매수 기준일. 비어 있으면 매주 월요일, 매월 1일 (범위는 _check_request가 본다)."""
    if request.freq == "daily":
        return None
    if request.anchor is not None:
        return request.anchor
    return 0 if request.freq == "weekly" else 1


def _check_request(request: Conditions, today: date) -> list[FieldError]:
    """항목끼리 맞춰 보는 검사. 틀린 것을 모두 모아 돌려준다."""
    errors: list[FieldError] = []
    anchor = _anchor_for(request)
    if request.freq == "weekly" and anchor is not None and not 0 <= anchor <= 4:
        errors.append(
            FieldError(field="anchor", message="매주 매수 요일은 0(월)~4(금) 중 하나입니다")
        )
    if request.freq == "monthly" and anchor is not None and not 1 <= anchor <= 31:
        errors.append(FieldError(field="anchor", message="매월 매수 날짜는 1~31 중 하나입니다"))
    if request.start >= request.end:
        errors.append(FieldError(field="start", message="시작일은 끝날짜보다 앞이어야 합니다"))
    if request.end > today:
        errors.append(
            FieldError(
                field="end", message=f"끝날짜는 오늘({today.isoformat()})보다 늦을 수 없습니다"
            )
        )
    return errors


def _to_params(request: Conditions, today: date) -> engine.Params:
    """항목끼리 맞춰 보고(틀리면 InputError) 엔진 조건을 만든다. 두 요청이 같이 쓴다."""
    problems = _check_request(request, today)
    if problems:
        raise InputError(problems)
    return engine.Params(
        start=request.start,
        end=request.end,
        freq=request.freq,
        anchor=_anchor_for(request),
        amount=request.amount,
        currency=request.currency,
        fractional=request.fractional,
        fee=request.fee_pct / 100,
        include_fx=request.include_fx,
    )


def _validation_errors(exc: RequestValidationError) -> list[FieldError]:
    """검사 오류를 항목별 줄로. 같은 field·message 줄은 한 번만 싣는다 (POST /api/ask의 conditions처럼
    칸 여럿을 한 줄로 묶는 자리에서 되풀이되지 않게)."""
    details: list[FieldError] = []
    for error in exc.errors():
        location = [part for part in error.get("loc", ()) if part not in ("body", "query", "path")]
        field = str(location[0]) if location else "body"
        if error.get("type") == "value_error":
            message = str(error.get("ctx", {}).get("error", "입력값이 올바르지 않습니다"))
        elif field == "symbols" and len(location) > 1:
            message = "종목 코드는 문자열로 넣어 주세요"
        else:
            message = FIELD_MESSAGES.get(field, "요청 형식이 올바르지 않습니다")
        detail = FieldError(field=field, message=message)
        if detail not in details:
            details.append(detail)
    return details


# ---------- 반올림 (응답을 만들 때 한 번) ----------


def _money(value: float, currency: str) -> float:
    return round(value, 0 if currency == "KRW" else 2)


def _maybe(value: float | None, digits: int) -> float | None:
    return None if value is None else round(value, digits)


def _maybe_money(value: float | None, currency: str) -> float | None:
    return None if value is None else _money(value, currency)


def _pct(value: float) -> float:
    """% 값을 소수 2자리로. 첫 매수일처럼 −1e-14 같은 값이 −0.0으로 나가지 않게 0.0으로 맞춘다."""
    return round(value, 2) + 0.0


def _fx(value: float) -> float:
    """환율은 유효숫자 6자리. KRWUSD=X(약 0.000744)처럼 작은 환율도 0이 되지 않는다."""
    return float(f"{value:.6g}")


def _summary_out(
    s: engine.Summary, a: engine.Analysis, invest: str, asset: str, *, tax: bool
) -> SummaryOut:
    deepest, longest = a.max_drawdown, a.longest_underwater
    return SummaryOut(
        buys=s.buys,
        first_buy=s.first_buy,
        last_buy=s.last_buy,
        invested=_money(s.invested, invest),
        shares=round(s.shares, 4),
        leftover_cash=_money(s.leftover_cash, asset),
        avg_cost_asset=_maybe(s.avg_cost_asset, 4),
        avg_cost_invest=_maybe_money(s.avg_cost_invest, invest),
        eval_date=s.eval_date,
        eval_price=round(s.eval_price, 4),
        eval_fx=_fx(s.eval_fx),
        value=_money(s.value, invest),
        profit=_money(s.profit, invest),
        return_pct=round(s.return_pct, 2),
        xirr_pct=_maybe(s.xirr_pct, 2),
        best=Extreme(date=s.best.date, return_pct=round(s.best.value, 2)),
        worst=Extreme(date=s.worst.date, return_pct=round(s.worst.value, 2)),
        peak_value=Peak(date=s.peak_value.date, value=_money(s.peak_value.value, invest)),
        from_peak_pct=round(s.from_peak_pct, 2),
        max_drawdown=None
        if deepest is None
        else DrawdownOut(date=deepest.date, pct=round(deepest.value, 2)),
        underwater_days=a.underwater_days,
        trading_days=a.trading_days,
        underwater_pct=round(a.underwater_pct, 2),
        longest_underwater=None
        if longest is None
        else UnderwaterOut(days=longest.days, start=longest.start, recovered=longest.recovered),
        last_underwater=a.last_underwater,
        price_effect=_money(a.price_effect, invest),
        fx_effect=_money(a.fx_effect, invest),
        avg_buy_fx=None if a.avg_buy_fx is None else _fx(a.avg_buy_fx),
        tax=_money(a.tax, invest) if tax else None,
        profit_after_tax=_money(a.profit_after_tax, invest) if tax else None,
    )


def _analysis_out(a: engine.Analysis) -> AnalysisOut:
    """9-1·9-2·9-3 분석을 응답 자리수로 반올림한다. 엔진이 오름차순으로 주므로 그 순서대로 넣는다."""
    return AnalysisOut(
        years={
            str(y.year): YearOut(
                return_pct=round(y.return_pct, 2), price_change_pct=_maybe(y.price_change_pct, 2)
            )
            for y in a.years
        },
        months={m.month: round(m.return_pct, 2) for m in a.months},
        buys_below_eval_price=a.buys_below_eval_price,
        buys_below_avg_cost=a.buys_below_avg_cost,
    )


def _split_notes(history: PriceHistory, start: date) -> list[str]:
    """시작일 뒤의 분할 안내. 끝날짜 뒤의 분할도 가격·수량에 반영돼 있어 같이 적는다."""
    return [f"{day.isoformat()} {ratio} 분할 반영" for day, ratio in history.splits if day >= start]


def _date_on_or_before(dates: Sequence[date], day: date) -> date | None:
    """day 당일 또는 그 이전 마지막 날짜. 없으면 None. dates는 오름차순이다."""
    i = bisect.bisect_right(dates, day)
    return dates[i - 1] if i else None


def _stale_sources(
    history: PriceHistory,
    fx_history: PriceHistory | None,
    won_history: PriceHistory | None,
    end: date,
) -> list[StaleSourceOut]:
    """그 종목 계산에 저장본으로 쓴 코드들 (F-10). price, fx, tax_fx 순이고 안 쓰거나 새로 받은 것은 뺀다.

    기준일은 끝날짜 당일 또는 그 이전 마지막 거래일이다. 계산이 끝났다면 엔진이 그 날을 이미 찾았으니
    없으면 코드 버그다.
    """
    sources: list[StaleSourceOut] = []
    used: tuple[tuple[PriceHistory | None, StaleKind], ...] = (
        (history, "price"),
        (fx_history, "fx"),
        (won_history, "tax_fx"),
    )
    for h, kind in used:
        if h is None or not h.stale:
            continue
        through = _date_on_or_before(h.dates, end)
        if through is None:
            raise RuntimeError(f"{h.symbol}: 끝날짜 {end} 이전 날짜가 없는데 계산이 끝났다")
        sources.append(StaleSourceOut(symbol=h.symbol, kind=kind, data_through=through))
    return sources


def _result_out(
    history: PriceHistory,
    sim: engine.SimResult,
    analysis: engine.Analysis,
    params: engine.Params,
    stale_sources: list[StaleSourceOut],
    switch_ref: SwitchRefOut | None,
    *,
    tax: bool,
    include_daily: bool,
) -> ResultOut:
    invest, asset = params.currency, history.currency
    return ResultOut(
        symbol=history.symbol,
        name=history.name,
        currency=asset,
        notes=_split_notes(history, params.start),
        data_through=sim.summary.eval_date,
        stale=bool(stale_sources),
        stale_sources=stale_sources,
        listed_from=history.dates[0] if sim.summary.listed_after_start else None,
        switch_ref=switch_ref,
        summary=_summary_out(sim.summary, analysis, invest, asset, tax=tax),
        analysis=_analysis_out(analysis),
        buys=[
            BuyOut(
                date=b.date,
                price=round(b.price, 4),
                fx=_fx(b.fx),
                qty=round(b.qty, 4),
                cum_qty=round(b.cum_qty, 4),
                avg_cost_asset=_maybe(b.avg_cost_asset, 4),
                avg_cost_invest=_maybe_money(b.avg_cost_invest, invest),
                invested=_money(b.invested, invest),
                return_pct=_pct(b.return_pct),
                lot_return_pct=None if b.lot_return_pct is None else _pct(b.lot_return_pct),
            )
            for b in sim.buys
        ],
        daily=_daily_out(sim.daily, invest) if include_daily else None,
    )


def _daily_out(rows: Sequence[engine.DailyRow], invest: str) -> DailyOut:
    """줄이지 않은 날마다 평가를 그래프와 같은 자리수로 반올림한다 (결정 d60, 계산 규칙 5절 끝)."""
    return DailyOut(
        dates=[row.date for row in rows],
        value=[_money(row.value, invest) for row in rows],
        invested=[_money(row.invested, invest) for row in rows],
        return_pct=[_pct(row.return_pct) for row in rows],
    )


def _chart_out(chart: engine.Chart, invest: str) -> ChartOut:
    def money(values: list[float | None]) -> list[float | None]:
        return [_maybe_money(v, invest) for v in values]

    def digits(values: list[float | None], n: int) -> list[float | None]:
        return [_maybe(v, n) for v in values]

    return ChartOut(
        dates=chart.dates,
        series={
            symbol: ChartSeriesOut(
                value=money(s.value),
                invested=money(s.invested),
                return_pct=digits(s.return_pct, 2),
                price=digits(s.price, 4),
                avg_cost=digits(s.avg_cost, 4),
                drawdown=digits(s.drawdown, 2),
            )
            for symbol, s in chart.series.items()
        },
        total_days=chart.total_days,
    )


def _strategy_out(result: engine.StrategyResult, invest: str) -> StrategyOut:
    """전략 하나를 응답 자리수로 반올림한다 (계산 규칙 5절 끝)."""
    return StrategyOut(
        value=_money(result.value, invest),
        invested=_money(result.invested, invest),
        return_pct=round(result.return_pct, 2),
        xirr_pct=_maybe(result.xirr_pct, 2),
        avg_cost_asset=_maybe(result.avg_cost_asset, 4),
        worst_return_pct=round(result.worst_return_pct, 2),
        leftover_cash_invest=_money(result.leftover_cash_invest, invest),
        rule_days=result.rule_days,
    )


def _strategy_chart_out(chart: engine.StrategyChart, invest: str) -> StrategyChartOut:
    """전략 그래프를 응답 자리수로 반올림한다 (계산 규칙 5절 끝)."""
    return StrategyChartOut(
        dates=chart.dates,
        series={
            rule: StrategyChartSeriesOut(
                value=[_money(v, invest) for v in s.value],
                invested=[_money(v, invest) for v in s.invested],
                return_pct=[round(v, 2) for v in s.return_pct],
            )
            for rule, s in chart.series.items()
        },
        total_days=chart.total_days,
    )


def _check_pct(value: float) -> float:
    """데이터 점검 값(%·%p)은 원래 값에서 바로 소수 1자리로 (계산 규칙 5절). −0.0은 0.0으로 맞춘다.

    2자리 _pct를 거치면 두 번 반올림이 된다 (예: QLD 2022-09-13 diff_pp 0.0479가 0.1).
    """
    return round(value, 1) + 0.0


def _check_item_out(item: engine.CheckItem) -> DayCheckOut | RangeCheckOut | BaseMissingOut:
    """점검 항목 하나를 응답 모양으로. 엔진 BaseMissing에는 kind가 없어 여기서 붙인다."""
    if isinstance(item, engine.BaseMissing):
        return BaseMissingOut(
            kind="base_missing", symbol=item.symbol, base=item.base, through=item.through
        )
    if isinstance(item, engine.RangeCheck):
        return RangeCheckOut(
            kind=item.kind,
            symbol=item.symbol,
            start=item.start,
            end=item.end,
            days=item.days,
            price=_maybe(item.price, 4),
        )
    return DayCheckOut(
        kind=item.kind,
        symbol=item.symbol,
        date=item.date,
        pct=_check_pct(item.pct),
        split=item.split,
        base=item.base,
        leverage=item.leverage,
        expected_pct=None if item.expected_pct is None else _check_pct(item.expected_pct),
        diff_pp=None if item.diff_pp is None else _check_pct(item.diff_pp),
    )


def _checks_out(check: engine.DataCheck) -> ChecksOut:
    """데이터 점검 (계산 규칙 8절). 항목과 moves 순서는 엔진 그대로 넣고 다시 정렬하지 않는다."""
    return ChecksOut(
        items=[_check_item_out(item) for item in check.items],
        moves={
            day.isoformat(): {symbol: _check_pct(pct) for symbol, pct in row.items()}
            for day, row in check.moves.items()
        },
    )


# ---------- 계산하기 ----------


def _to_series(history: PriceHistory) -> engine.Series:
    return engine.Series(
        history.symbol,
        history.currency,
        history.dates,
        history.close,
        exchange_tz=history.exchange_tz,
    )


class FxError(MarketError):
    """종목은 받았지만 그 종목의 환율을 받지 못했다."""


def _series_task(
    market: Market, code: str, tasks: dict[str, "asyncio.Task[PriceHistory]"]
) -> "asyncio.Task[PriceHistory]":
    """코드 하나를 받는 작업. 요청 하나에서 같은 코드(종목·환율·기준 종목·기초 ETF)는 작업 하나를
    나눠 기다린다.

    실패해도 한 번만 부른다.
    """
    if code not in tasks:
        tasks[code] = asyncio.create_task(market.get_series(code))
    return tasks[code]


async def _fetch(
    market: Market,
    symbol: str,
    currency: str,
    tasks: dict[str, "asyncio.Task[PriceHistory]"],
) -> tuple[PriceHistory, PriceHistory | None]:
    """종목 하나와 (필요하면) 그 종목의 환율을 이어서 받는다. 종목끼리는 겹쳐서 받는다."""
    history = await asyncio.shield(_series_task(market, symbol, tasks))
    if history.currency == currency:
        return history, None
    return history, await _fetch_fx(market, f"{history.currency}{currency}=X", tasks)


async def _fetch_fx(
    market: Market, pair: str, tasks: dict[str, "asyncio.Task[PriceHistory]"]
) -> PriceHistory:
    """환율 하나. 받지 못하면 FxError ("{pair} 환율을 받지 못해 계산하지 못했습니다.")."""
    try:
        return await asyncio.shield(_series_task(market, pair, tasks))
    except MarketError as error:
        raise FxError(f"{pair} 환율을 받지 못해 계산하지 못했습니다.") from error


async def _fetch_with_tax_fx(
    market: Market,
    symbol: str,
    request: BacktestRequest,
    tasks: dict[str, "asyncio.Task[PriceHistory]"],
) -> tuple[PriceHistory, PriceHistory | None, PriceHistory | None]:
    """_fetch에 더해, 9-5 양도세에 원화 환율이 필요한 종목이면 {투자통화}KRW=X도 받는다.

    필요한 때: tax가 켜졌고, 투자 통화가 원화가 아니고, 종목 통화도 원화가 아니다 (한국 종목은 세금 0).
    tasks를 _fetch와 같이 써서 요청 하나에 한 번만 받는다. 받지 못하면 FxError (결정 d40).
    """
    history, fx_history = await _fetch(market, symbol, request.currency, tasks)
    if not request.tax or request.currency == "KRW" or history.currency == "KRW":
        return history, fx_history, None
    won = await _fetch_fx(market, f"{request.currency}KRW=X", tasks)
    return history, fx_history, won


def _switch_ref_out(
    code: str, asset: engine.Series, ref: engine.Series, stale: bool, *, end: date
) -> SwitchRefOut:
    """레버리지 전환의 기준 종목. basis는 engine.same_exchange로만 정한다 (결정 d29). 두 API가 같이 쓴다.

    data_through는 기준 종목의 끝날짜 당일 또는 그 이전 마지막 거래일이다 (결정 d45).
    """
    return SwitchRefOut(
        symbol=code,
        basis="same_day" if engine.same_exchange(asset, ref) else "previous_day",
        stale=stale,
        data_through=_date_on_or_before(ref.dates, end),
    )


def _base_codes(symbols: Sequence[str]) -> list[str]:
    """요청 종목 가운데 짝 표(계산 규칙 8-2)에 있는 것의 기초 ETF 코드. 처음 나온 순서로 한 번씩."""
    codes = (engine.LEVERAGED_PAIRS[s][0] for s in symbols if s in engine.LEVERAGED_PAIRS)
    return list(dict.fromkeys(codes))


async def _await_bases(
    base_tasks: Mapping[str, "asyncio.Task[PriceHistory]"],
) -> dict[str, engine.Series]:
    """받은 기초 ETF만 모은다 (데이터 점검, 결정 d98).

    MarketError면 빼고 계산은 그대로 한다 (엔진이 base_missing으로 알린다). 그 밖의 예외는 기준 종목처럼
    숨기지 않는다. 저장본이어도 stale에 넣지 않는다: 계산에 쓰지 않는다.
    """
    bases: dict[str, engine.Series] = {}
    for code, task in base_tasks.items():
        try:
            history = await asyncio.shield(task)
        except MarketError as error:
            logger.info(
                "기초 ETF %s를 받지 못해 데이터 점검에서 맞춰 보지 못합니다: %s", code, error
            )
            continue
        bases[code] = _to_series(history)
    return bases


async def run_backtest(market: Market, request: BacktestRequest, today: date) -> BacktestResponse:
    """종목과 환율을 받고(동시에), 종목마다 계산하고, 그래프 날짜축을 맞춘다 (아키텍처 1절).

    엔진에는 끝날짜로 자르지 않은 전체 데이터를 넘긴다 (결정 d32). tax가 켜진 달러 투자면
    양도세용 USDKRW=X를 요청 하나에 한 번 받는다 (9-5). 매수 규칙(F-17)이 none이 아니면 9-6 같은
    예산 규칙으로 계산하고, switch면 기준 종목을 환율 없이 한 번 받는다. 기준 종목을 받지 못하면 모든
    종목이 그 규칙으로 계산할 수 없으니 종목마다 오류다. 짝 표 종목이 있으면 데이터 점검(F-22)용 기초
    ETF도 환율 없이 한 번 받고, 결과에 든 종목을 점검한다 (결정 d98).
    """
    params = _to_params(request, today)
    tasks: dict[str, asyncio.Task[PriceHistory]] = {}
    # 기준 종목이 요청 종목이면 그 종목의 _fetch가 같은 작업을 기다린다 (따로 부르지 않는다)
    ref_task = _series_task(market, request.switch_ref, tasks) if request.rule == "switch" else None
    # 데이터 점검의 기초 ETF도 같은 tasks로 받아, 요청 종목·기준 종목과 같으면 한 번만 부른다
    base_tasks = {code: _series_task(market, code, tasks) for code in _base_codes(request.symbols)}
    fetched = await asyncio.gather(
        *(_fetch_with_tax_fx(market, s, request, tasks) for s in request.symbols),
        return_exceptions=True,
    )
    ref: engine.Series | None = None
    ref_stale = False
    ref_error: str | None = None
    if ref_task is not None:
        try:
            ref_history = await asyncio.shield(ref_task)
        except MarketError:
            ref_error = f"기준 종목 {request.switch_ref}를 받지 못해 계산하지 못했습니다."
        else:
            ref, ref_stale = _to_series(ref_history), ref_history.stale
    bases = await _await_bases(base_tasks)

    results: list[ResultOut] = []
    errors: list[SymbolError] = []
    simulated: dict[str, engine.SimResult] = {}
    checked: list[engine.Series] = []  # 데이터 점검 대상: 결과에 든 종목, results 순서
    for symbol, outcome in zip(request.symbols, fetched, strict=True):
        if isinstance(outcome, MarketError):  # FxError 포함: 그 종목만 실패
            errors.append(SymbolError(symbol=symbol, message=str(outcome)))
            continue
        if isinstance(outcome, BaseException):
            raise outcome
        if ref_error is not None:
            errors.append(SymbolError(symbol=symbol, message=ref_error))
            continue
        history, fx_history, won_history = outcome
        asset = _to_series(history)
        fx = None if fx_history is None else _to_series(fx_history)
        won = None if won_history is None else _to_series(won_history)
        try:
            if request.rule == "none":
                sim = engine.simulate(asset, fx, params)
            else:  # 9-6 소수점 매수로 계산하고 fractional은 보지 않는다
                sim = engine.simulate_with_rule(
                    asset, fx, ref, params, request.rule, request.ma_days
                )
            # 양도세 환율이 필요 없으면(원화 투자, tax 꺼짐, 한국 종목) 세금이 0이거나 응답에서 버리는 값이라 1
            tax_fx = engine.rate_on(won, params.end)
            analysis = engine.analyze(sim, asset, fx, params.end, tax_fx=tax_fx)
        except engine.EngineError as error:  # 데이터 때문에 계산할 수 없음: 기간 안 매수일 없음 등
            errors.append(SymbolError(symbol=symbol, message=str(error)))
            continue
        simulated[symbol] = sim
        checked.append(asset)
        stale_sources = _stale_sources(history, fx_history, won_history, params.end)
        switch_ref = (
            None
            if ref is None
            else _switch_ref_out(request.switch_ref, asset, ref, ref_stale, end=params.end)
        )
        results.append(
            _result_out(
                history,
                sim,
                analysis,
                params,
                stale_sources,
                switch_ref,
                tax=request.tax,
                include_daily=request.include_daily,
            )
        )

    return BacktestResponse(
        params=request,
        results=results,
        chart=_chart_out(engine.build_chart(simulated), request.currency),
        checks=_checks_out(engine.check_data(checked, bases, params.start, params.end)),
        errors=errors,
    )


async def _fetch_ref(market: Market, request: StrategyRequest) -> PriceHistory | None:
    """레버리지 전환의 기준 종목. 기준 종목 자신의 종가와 이평선만 보니 환율 없이 받는다.

    종목과 같으면 부르지 않고 None을 돌려준다 (종목의 것을 쓴다).
    """
    if request.switch_ref == request.symbol:
        return None
    return await market.get_series(request.switch_ref)


async def run_strategy(market: Market, request: StrategyRequest, today: date) -> StrategyResponse:
    """종목(+환율)과 기준 종목을 겹쳐 받고 같은 예산 전략 5개를 계산한다 (계산 규칙 9-6).

    전략별 평가금 그래프와 매수일·시작 시점 바꿔 보기(9-7)도 같이 만든다. 엔진에는 시작일·끝날짜로
    자르지 않은 전체 데이터를 넘긴다. 이평선은 시작일 이전 주가를 쓰고(9-6), 진행 중인 달은 데이터 마지막
    날을 보고 판정한다(2절). 기준 종목만 실패하면 레버리지 전환만 빼고 돌려준다 (결정 d31). 전략이나
    시작 시점 바꿔 보기에서 EngineError가 나면 result는 null이고 종목 오류다. 매수일 바꿔 보기는 계산할 수
    없는 기준일만 null이다 (결정 d56).
    """
    params = _to_params(request, today)
    fetched, ref_fetched = await asyncio.gather(
        _fetch(market, request.symbol, request.currency, {}),
        _fetch_ref(market, request),
        return_exceptions=True,
    )
    for outcome in (fetched, ref_fetched):
        if isinstance(outcome, BaseException) and not isinstance(outcome, MarketError):
            raise outcome  # 코드 버그는 숨기지 않는다

    errors: list[SymbolError] = []
    ref_errors: list[SymbolError] = []
    if isinstance(ref_fetched, BaseException):  # MarketError: 기준 종목만 실패
        ref_errors.append(SymbolError(symbol=request.switch_ref, message=str(ref_fetched)))
    if isinstance(fetched, BaseException):  # MarketError (FxError 포함): 종목 실패
        errors.append(SymbolError(symbol=request.symbol, message=str(fetched)))
        return StrategyResponse(params=request, result=None, errors=errors + ref_errors)

    history, fx_history = fetched
    asset = _to_series(history)
    fx = None if fx_history is None else _to_series(fx_history)
    ref: engine.Series | None
    if isinstance(ref_fetched, BaseException):
        ref, ref_stale = None, False
    elif ref_fetched is None:  # 기준 종목이 종목과 같다
        ref, ref_stale = asset, history.stale
    else:
        ref, ref_stale = _to_series(ref_fetched), ref_fetched.stale

    try:
        sims = {
            rule: engine.simulate_rule(asset, fx, ref, params, rule, request.ma_days)
            for rule in engine.RULES
            if rule != "switch" or ref is not None
        }
        # 바꿔 보기(9-7)는 요청의 조건(주기·수수료·소수점 매수) 그대로, 기준 종목 없이 계산한다
        starts = engine.start_sweep(asset, fx, params)
    except engine.EngineError as error:  # 기간 안 매수일 없음 등
        errors.append(SymbolError(symbol=request.symbol, message=str(error)))
        return StrategyResponse(params=request, result=None, errors=errors + ref_errors)
    # 그 기준일로 계산할 수 없으면(그날 환율 없음 등) 그 기준일만 None이다 (결정 d56). try 밖이라
    # EngineError를 내면 500이지만, 기준일과 상관없는 오류는 위 전략 계산이 먼저 내서 여기까지 오지 않는다
    anchors = engine.anchor_sweep(asset, fx, params)
    chart = engine.build_strategy_chart(list(sims.values()))

    invest = request.currency
    switch = sims.get("switch")
    result = StrategyResultOut(
        symbol=history.symbol,
        name=history.name,
        currency=history.currency,
        notes=_split_notes(history, params.start),
        data_through=sims["none"].daily[-1].date,
        stale=history.stale or (fx_history is not None and fx_history.stale),
        listed_from=history.dates[0] if history.dates[0] > params.start else None,
        switch_ref=None
        if ref is None
        else _switch_ref_out(request.switch_ref, asset, ref, ref_stale, end=params.end),
        strategies=StrategiesOut(
            none=_strategy_out(sims["none"], invest),
            ma_dip=_strategy_out(sims["ma_dip"], invest),
            ma_hot=_strategy_out(sims["ma_hot"], invest),
            switch=None if switch is None else _strategy_out(switch, invest),
            lump_sum=_strategy_out(sims["lump_sum"], invest),
        ),
        chart=_strategy_chart_out(chart, invest),
        anchor_sweep={str(day): _maybe(avg, 4) for day, avg in anchors.items()},
        start_sweep={month: round(pct, 2) for month, pct in starts.items()},
    )
    return StrategyResponse(params=request, result=result, errors=ref_errors)


# ---------- 말로 묻기 (F-25, 상세 설계 4절 POST /api/ask) ----------

# 실패 code → HTTP 상태
_ASK_STATUS: Final[Mapping[AskFailureCode, int]] = {
    "no_key": 503,
    "limit": 429,
    "timeout": 504,
    "auth": 502,
    "busy": 503,
    "upstream": 502,
    "lookup": 503,
}
_README_HINT: Final = '준비 방법은 README의 "말로 묻기 준비"에 있습니다.'
# 방법마다 다른 실패 문구. timeout·not_understood·refused는 ask.AskError의 글을 그대로 쓴다
_ASK_FAILURE_MESSAGES: Final[
    Mapping[ask.Backend, Mapping[Literal["no_key", "auth", "busy", "upstream"], str]]
] = {
    "api": {
        "no_key": f"Claude API 키가 없어 말로 묻기를 쓸 수 없습니다. {_README_HINT}",
        "auth": "Claude API 키가 받아들여지지 않았습니다. 키를 확인해 주세요.",
        "busy": "Claude API가 지금 요청을 받지 못합니다. 잠시 뒤 다시 물어봐 주세요.",
        "upstream": "Claude API를 부르지 못했습니다. 잠시 뒤 다시 물어봐 주세요.",
    },
    "claude-code": {
        # 찾기와 판정은 켤 때 한 번이라 다시 켜야 하고, 로그인은 물을 때마다 claude가 읽는다 (결정 d108)
        "no_key": (
            "이 PC에서 Claude Code를 찾지 못했거나 실행하지 못해 말로 묻기를 쓸 수 없습니다. "
            f"설치한 뒤 서버를 다시 켜 주세요. {_README_HINT}"
        ),
        "auth": (
            "Claude Code에 로그인돼 있지 않거나 로그인이 받아들여지지 않았습니다. "
            "터미널에서 claude를 켜 로그인한 뒤 다시 물어봐 주세요."
        ),
        "busy": (
            "Claude 사용량 한도에 닿았거나 Claude가 지금 요청을 받지 못합니다. "
            "잠시 뒤 다시 물어봐 주세요."
        ),
        "upstream": "Claude Code를 부르지 못했습니다. 잠시 뒤 다시 물어봐 주세요.",
    },
}
_ASK_LOOKUP_MESSAGE: Final = "종목을 확인하지 못했습니다. 잠시 뒤 다시 물어봐 주세요."
_ASK_NOTICE_MESSAGES: Final[Mapping[Literal["advice", "ignored", "off_topic"], str]] = {
    "advice": "종목 추천과 전망은 답하지 않습니다. 과거에 이렇게 샀다면 어땠는지만 계산합니다.",
    "ignored": "조건 패널에 없는 내용은 반영하지 않았습니다.",
    "off_topic": "적립식 백테스트 조건을 묻는 질문이 아니어서 계산하지 않았습니다.",
}
_NOT_FOUND_RETRY: Final = "코드나 영문 이름으로 다시 물어봐 주세요."


class _AskFailedError(Exception):
    """POST /api/ask를 200이 아닌 실패로 끝낸다. 라우트가 로그 한 줄을 남기고 HTTPException으로 바꾼다."""

    def __init__(self, code: AskFailureCode, message: str) -> None:
        super().__init__(message)
        self.code: Final[AskFailureCode] = code
        self.message: Final = message


@dataclass(frozen=True, slots=True)
class _Confirmed:
    """종목 확인 결과."""

    symbols: tuple[str, ...]  # 채울 코드, MAX_SYMBOLS개까지, 후보 순서
    dropped: tuple[str, ...]  # 확인됐지만 MAX_SYMBOLS개를 넘어 넣지 않은 코드
    not_found: tuple[str, ...]  # 찾지 못한 후보의 asked (사용자가 친 글)

    @property
    def count(self) -> int:
        """확인한 종목 수 (넣지 않은 것 포함)."""
        return len(self.symbols) + len(self.dropped)


def _panel(panel: AskPanel) -> ask.PanelConditions:
    """요청의 조건 패널 값을 칸마다 옮긴다. 값은 검사하지 않는다."""
    return ask.PanelConditions(
        symbols=tuple(panel.symbols),
        start=panel.start,
        end=panel.end,
        freq=panel.freq,
        anchor=panel.anchor,
        amount=panel.amount,
        currency=panel.currency,
        fractional=panel.fractional,
        fee_pct=panel.fee_pct,
        tax=panel.tax,
        rule=panel.rule,
        include_fx=panel.include_fx,
    )


async def _confirm_symbols(market: Market, candidates: Sequence[ask.AskSymbol]) -> _Confirmed:
    """후보마다 market.search(코드)로 찾는다. 결과에 코드가 똑같은(대소문자 무시) 종목이 있을 때만 확인이다.

    검색어는 후보의 코드뿐이다 (질문 조각 asked는 보내지 않는다). 코드가 없는 후보는 찾지 않고 못 찾음이다.
    같은 코드는 한 번만 찾고, 검색 첫 결과로 바꿔 넣지 않는다. 겹쳐 부르고(동시 수는 market이 정한다),
    하나라도 MarketError면 남은 검색을 끄고 MarketError 하나를 올린다."""
    codes = list(dict.fromkeys(c.code for c in candidates if c.code is not None))
    found: set[str] = set()

    async def check(code: str) -> None:
        hits = await market.search(code)
        if any(hit.symbol.upper() == code.upper() for hit in hits):
            found.add(code)

    try:
        async with asyncio.TaskGroup() as group:
            for code in codes:
                group.create_task(check(code))
    except* MarketError as errors:
        raise MarketError(_ASK_LOOKUP_MESSAGE) from errors
    symbols: list[str] = []
    not_found: list[str] = []
    for candidate in candidates:
        if candidate.code is not None and candidate.code in found:
            if candidate.code not in symbols:
                symbols.append(candidate.code)
        else:
            not_found.append(candidate.asked)
    return _Confirmed(
        symbols=tuple(symbols[:MAX_SYMBOLS]),
        dropped=tuple(symbols[MAX_SYMBOLS:]),
        not_found=tuple(not_found),
    )


def _period_out(period: ask.AskPeriod) -> AskYearsOut | AskAllOut | AskDatesOut:
    """기간은 kind가 쓰는 칸만 싣는다. dates의 end는 None이어도 싣는다 (화면이 오늘로 둔다)."""
    match period:
        case ask.AskPeriod(kind="years", years=int() as years):
            return AskYearsOut(kind="years", years=years)
        case ask.AskPeriod(kind="all"):
            return AskAllOut(kind="all")
        case ask.AskPeriod(kind="dates", start=date() as start):
            return AskDatesOut(kind="dates", start=start, end=period.end)
    raise ValueError(f"기간 모양이 맞지 않습니다: {period.kind}")


def _filled_fields(conditions: ask.AskConditions) -> dict[str, object]:
    """종목 말고 채울 칸. None이 아닌 칸만 담는다 (false·0·"none"도 질문에 있던 값이다)."""
    fields: dict[str, object] = {}
    if conditions.period is not None:
        fields["period"] = _period_out(conditions.period)
    for name in (
        "freq",
        "anchor",
        "amount",
        "currency",
        "rule",
        "fractional",
        "fee_pct",
        "tax",
        "include_fx",
    ):
        value = getattr(conditions, name)
        if value is not None:
            fields[name] = value
    return fields


def _none_answer(notices: list[AskNoticeOut], usage: AskUsageOut) -> AskResponse:
    """계산할 조건이 없는 200. notices가 비면 알아듣지 못함 안내를 넣는다 (화면이 늘 무언가 보이게)."""
    if not notices:
        notices = [AskNoticeOut(kind="not_understood", message=str(ask.AskError("not_understood")))]
    return AskResponse(outcome="none", conditions=AskConditionsOut(), notices=notices, usage=usage)


def _ask_answer(
    result: ask.AskResult, confirmed: _Confirmed | None, usage: AskUsageOut
) -> AskResponse:
    """조건 결과와 종목 확인으로 200 응답을 만든다. 안내는 not_found → too_many → advice → ignored 순이다.

    종목 후보가 있었는데 하나도 확인하지 못하면 다른 칸이 있어도 none이다 (다른 종목으로 계산되지 않게).
    채울 칸이 없으면 none이다. off_topic은 라우트가 먼저 거른다."""
    notices: list[AskNoticeOut] = []
    fields: dict[str, object] = {}
    if confirmed is not None:
        if confirmed.not_found:
            names = ", ".join(confirmed.not_found)
            none_found = (
                "" if confirmed.symbols else "종목을 하나도 확인하지 못해 계산하지 않았습니다. "
            )
            notices.append(
                AskNoticeOut(
                    kind="not_found",
                    message=f"찾지 못한 종목: {names}. {none_found}{_NOT_FOUND_RETRY}",
                )
            )
        if confirmed.dropped:
            notices.append(
                AskNoticeOut(
                    kind="too_many",
                    message=(
                        f"종목은 {MAX_SYMBOLS}개까지라 앞의 {MAX_SYMBOLS}개만 넣었습니다. "
                        f"넣지 않은 종목: {', '.join(confirmed.dropped)}."
                    ),
                )
            )
        if confirmed.symbols:
            fields["symbols"] = list(confirmed.symbols)
    if result.asks_advice:
        notices.append(AskNoticeOut(kind="advice", message=_ASK_NOTICE_MESSAGES["advice"]))
    if result.ignored:
        notices.append(AskNoticeOut(kind="ignored", message=_ASK_NOTICE_MESSAGES["ignored"]))
    if confirmed is not None and not confirmed.symbols:
        return _none_answer(notices, usage)
    fields.update(_filled_fields(result.conditions))
    if not fields:
        return _none_answer(notices, usage)
    return AskResponse(
        outcome="filled",
        conditions=AskConditionsOut.model_validate(fields),
        notices=notices,
        usage=usage,
    )


async def _answer_question(
    request: AskRequest,
    *,
    asker: ask.Asker,
    limit: ask.DailyLimit,
    market: Market,
    backend: ask.Backend,
    today: Callable[[], date],
) -> tuple[AskResponse, int]:
    """쓸 수 있나 → 하루 한도 → asker → 종목 확인 → 응답. (응답, 확인한 종목 수)를 돌려주고
    200이 아니면 _AskFailedError를 던진다.

    한도는 asker를 부르기 바로 앞에서 센다: 쓸 수 없음·한도 초과는 세지 않고, 그 뒤는 어떻게 끝나든 센다.
    오늘은 한 번만 읽어 한도와 asker에 같이 쓴다 (자정에 둘이 갈리지 않게)."""
    if not asker.available:
        raise _AskFailedError("no_key", _ASK_FAILURE_MESSAGES[backend]["no_key"])
    day = today()
    if not limit.take(day):
        raise _AskFailedError(
            "limit",
            f"오늘 질문 한도 {limit.limit}회를 다 썼습니다. "
            "한국 시각 자정이 지나면 다시 쓸 수 있습니다.",
        )
    usage = AskUsageOut(used=limit.used(day), limit=limit.limit)
    try:
        result = await asker.ask(request.question, _panel(request.conditions), day)
    except ask.AskError as error:
        match error.kind:
            case "not_understood" | "refused" as kind:
                return _none_answer([AskNoticeOut(kind=kind, message=str(error))], usage), 0
            case "timeout":
                raise _AskFailedError("timeout", str(error)) from None
            case kind:
                raise _AskFailedError(kind, _ASK_FAILURE_MESSAGES[backend][kind]) from None
    if result.off_topic:  # 조건 칸이 있어도 계산하지 않으니 종목도 확인하지 않는다
        notice = AskNoticeOut(kind="off_topic", message=_ASK_NOTICE_MESSAGES["off_topic"])
        return _none_answer([notice], usage), 0
    candidates = result.conditions.symbols
    confirmed: _Confirmed | None = None
    if candidates:
        try:
            confirmed = await _confirm_symbols(market, candidates)
        except MarketError:
            raise _AskFailedError("lookup", _ASK_LOOKUP_MESSAGE) from None
    return _ask_answer(result, confirmed, usage), 0 if confirmed is None else confirmed.count


# ---------- 앱 ----------


def create_app(
    settings: Settings | None = None,
    market: Market | None = None,
    today: Callable[[], date] = today_kst,
    asker: ask.Asker | None = None,
    claude_command: Callable[[], Sequence[str] | None] | None = None,
) -> FastAPI:
    """API 라우트를 먼저 두고, 남은 경로는 web/ 정적 파일로 넘긴다.

    테스트는 market, today, asker를 넣는다. 넣지 않은 market·asker는 켤 때(lifespan) 만들고 끌 때 닫는다.
    asker는 settings.ask_backend로 고른다: api는 ask.connect, claude-code는 작업 폴더를 만들고
    claude_command()로 찾은 명령을 ask.connect_claude_code로 판정한다. claude_command를 넣지 않으면
    PATH에서 찾는다 (켤 때 부른다). asker를 넣으면 방법·찾기를 보지 않는다.
    말로 묻기 하루 한도(settings.ask_daily_limit)도 켤 때 만든다. 서버를 다시 켜면 0부터다.
    """
    settings = settings or Settings.from_env(os.environ)

    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncIterator[None]:
        async with AsyncExitStack() as stack:  # 만든 것을 거꾸로 닫는다
            if market is not None:
                app.state.market = market
            else:
                client = await stack.enter_async_context(httpx.AsyncClient())
                app.state.market = Market(settings.resolved_data_dir(), client)
            if asker is not None:
                app.state.asker = asker
            elif settings.ask_backend == "api":
                own = ask.connect(settings.ask_model)  # 요청은 보내지 않는다
                stack.push_async_callback(own.aclose)
                app.state.asker = own
            else:
                # 끌 때 지운다. Windows에서 끄지 못한 자손이 쥐고 있어도 끄기가 실패하지 않게 한다
                workdir = stack.enter_context(
                    tempfile.TemporaryDirectory(
                        prefix="stock-backtesting-ask-", ignore_cleanup_errors=True
                    )
                )
                # 창 X로 닫으면 lifespan 끄기가 돌지 않으니 그때는 콘솔 처리기가 지운다 (Windows)
                stack.enter_context(_remove_on_console_close(Path(workdir)))
                command = (claude_command or _claude_command)()
                app.state.asker = await ask.connect_claude_code(
                    command,
                    settings.ask_model,
                    Path(workdir),
                    env=os.environ,
                    timeout_s=ask.PROBE_TIMEOUT_S,
                )
            app.state.ask_limit = ask.DailyLimit(settings.ask_daily_limit)
            yield

    app = FastAPI(title=APP_TITLE, version="0.1.0", lifespan=lifespan)

    @app.exception_handler(RequestValidationError)
    async def on_invalid_request(request: Request, exc: RequestValidationError) -> JSONResponse:
        details = [d.model_dump() for d in _validation_errors(exc)]
        return JSONResponse(status_code=422, content={"detail": details})

    @app.exception_handler(InputError)
    async def on_input_error(request: Request, exc: InputError) -> JSONResponse:
        return JSONResponse(
            status_code=422, content={"detail": [e.model_dump() for e in exc.errors]}
        )

    @app.get("/healthz")
    def healthz() -> dict[str, str]:
        return {"status": "ok"}

    @app.post("/api/backtest")
    async def backtest(request: BacktestRequest) -> BacktestResponse:
        started = time.monotonic()
        response = await run_backtest(app.state.market, request, today())
        logger.info(
            "backtest %s %s: %d개 결과, %d개 실패, %.2fs",
            ",".join(request.symbols),
            request.freq,
            len(response.results),
            len(response.errors),
            time.monotonic() - started,
        )
        return response

    @app.post("/api/strategy")
    async def strategy(request: StrategyRequest) -> StrategyResponse:
        started = time.monotonic()
        response = await run_strategy(app.state.market, request, today())
        result = response.result
        done = 0 if result is None else sum(s is not None for _, s in result.strategies)
        logger.info(
            "strategy %s %s: %d개 전략, %d개 실패, %.2fs",
            request.symbol,
            request.freq,
            done,
            len(response.errors),
            time.monotonic() - started,
        )
        return response

    @app.get("/api/ask")
    async def ask_status() -> AskStatusResponse:
        # 요청마다 읽는다. 쓸 수 있는지는 켤 때 방법별로 한 번 판정했다 (상세 설계 4·7절)
        return AskStatusResponse(
            available=app.state.asker.available,
            max_chars=MAX_QUESTION_CHARS,
            backend=settings.ask_backend,
        )

    @app.post(
        "/api/ask",
        response_model_exclude_unset=True,  # 조건은 채울 칸만 키로 나간다
        responses={status: {"model": AskErrorResponse} for status in (429, 502, 503, 504)},
    )
    async def ask_question(request: AskRequest) -> AskResponse:
        # 질문은 본문으로만 받는다. 로그에는 방법·글자 수·결과·확인한 종목 수·시간만 적는다 (질문 글은 없다)
        started = time.monotonic()
        outcome: str = "error"
        confirmed = 0
        try:
            response, confirmed = await _answer_question(
                request,
                asker=app.state.asker,
                limit=app.state.ask_limit,
                market=app.state.market,
                backend=settings.ask_backend,
                today=today,
            )
            outcome = response.outcome
            return response
        except _AskFailedError as failure:
            outcome = failure.code
            detail = {"code": failure.code, "message": failure.message}
            raise HTTPException(status_code=_ASK_STATUS[failure.code], detail=detail) from None
        finally:
            # timeout·auth·busy·upstream은 src.ask가 이미 경고했다. 종목 확인 실패만 여기서 경고한다
            logger.log(
                logging.WARNING if outcome == "lookup" else logging.INFO,
                "ask %s: %d자, %s, 확인한 종목 %d개, %.2fs",
                settings.ask_backend,
                len(request.question),
                outcome,
                confirmed,
                time.monotonic() - started,
            )

    @app.get("/api/search")
    async def search(q: str = Query("", max_length=50)) -> list[SearchHitOut]:
        try:
            hits = await app.state.market.search(q)
        except MarketError as error:
            raise HTTPException(status_code=503, detail=str(error)) from error
        return [
            SearchHitOut(symbol=h.symbol, name=h.name, exchange=h.exchange, type=h.type)
            for h in hits
        ]

    # StaticFiles는 content-type을 mimetypes로 정한다. Windows는 레지스트리 값이 기본값을 덮어서
    # .js가 text/plain인 PC에서는 <script type="module">이 거부된다. 그래서 고정한다 (#83)
    mimetypes.add_type("text/javascript", ".js")
    app.mount("/", StaticFiles(directory=bundle_dir() / "web", html=True), name="web")
    return app


app = create_app()


# ---------- 켜기: 포트 고르기, 브라우저 열기 ----------


@dataclass(frozen=True, slots=True)
class Serve[S]:
    """이 포트로 켠다. sock은 포트를 확인하면서 잡아 둔 소켓이다."""

    port: int
    sock: S


@dataclass(frozen=True, slots=True)
class AlreadyRunning:
    """이 앱이 이 포트에 이미 켜져 있다. 하나 더 켜지 않고 브라우저만 연다."""

    port: int


@dataclass(frozen=True, slots=True)
class PortBusy:
    """해 본 포트를 모두 다른 프로그램이 쓰고 있다."""

    ports: tuple[int, ...]


def choose_port[S](
    preferred: int,
    *,
    explicit: bool,
    try_bind: Callable[[int], S | None],
    is_ours: Callable[[int], bool],
    tries: int = PORT_TRIES,
) -> Serve[S] | AlreadyRunning | PortBusy:
    """브라우저를 여는 실행이 쓸 포트를 정한다 (아키텍처 5절).

    포트마다 먼저 잡아 보고, 못 잡으면 거기 켜진 것이 이 앱인지 묻는다.
    PORT를 직접 줬으면(explicit) 그 포트만, 아니면 preferred부터 tries개를 차례로 본다.
    """
    last = preferred if explicit else min(preferred + tries - 1, 65535)
    ports = tuple(range(preferred, last + 1))
    for port in ports:
        sock = try_bind(port)
        if sock is not None:
            return Serve(port=port, sock=sock)
        if is_ours(port):
            return AlreadyRunning(port=port)
    return PortBusy(ports=ports)


def wants_browser(argv: Sequence[str], *, frozen: bool) -> bool:
    """브라우저를 여는 실행인가. `--open`이 있거나 exe면 열고, `--no-open`이 있으면 열지 않는다."""
    return "--no-open" not in argv and ("--open" in argv or frozen)


def _local_url(host: str, port: int) -> str:
    """이 PC의 브라우저로 열 주소. 모든 주소로 듣는 HOST(0.0.0.0, ::)는 루프백으로 바꾼다."""
    host = {"0.0.0.0": "127.0.0.1", "::": "::1"}.get(host, host)
    return f"http://[{host}]:{port}/" if ":" in host else f"http://{host}:{port}/"


def _bind(host: str, port: int) -> socket.socket | None:
    """포트를 잡고 바로 듣기 시작한 소켓. 못 잡으면 None.

    Windows에서는 SO_REUSEADDR를 켜지 않는다. 켜면 같은 옵션을 켠 다른 프로그램의 포트에도 잡혀 버린다.
    바로 listen하는 것은, 그사이 두 번째로 켠 실행이 이 앱인지 물을 때 거절 대신 줄을 서게 하려는 것이다.
    """
    family = socket.AF_INET6 if ":" in host else socket.AF_INET
    sock = socket.socket(family, socket.SOCK_STREAM)
    try:
        if sys.platform != "win32":
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        sock.bind((host, port))
        sock.listen()
    except OSError as error:
        sock.close()
        logger.info("%d 포트를 잡지 못했습니다: %s", port, error)
        return None
    return sock


def _http_get(url: str, timeout_s: float) -> bytes | None:
    """이 PC의 서버에 GET을 보내 본문을 받는다. 답이 없거나 오류면 None.

    프록시는 거치지 않는다 (Windows 프록시 설정이 127.0.0.1에도 걸리는 PC가 있다).
    HTTP가 아닌 프로그램이 답하면 http.client.HTTPException이 나서 그것도 잡는다.
    """
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        with opener.open(url, timeout=timeout_s) as response:
            body: bytes = response.read()
    except (OSError, http.client.HTTPException):
        return None
    return body


def _is_our_openapi(body: bytes) -> bool:
    """/openapi.json 본문의 info.title이 이 앱의 제목인가."""
    try:
        document: object = json.loads(body.decode("utf-8"))
    except ValueError:  # UTF-8이 아님, JSON이 아님
        return False
    info = document.get("info") if isinstance(document, dict) else None
    return isinstance(info, dict) and info.get("title") == APP_TITLE


def _is_this_app(url: str) -> bool:
    """그 주소에 켜진 서버가 이 앱인가."""
    body = _http_get(f"{url}openapi.json", 1.0)
    return body is not None and _is_our_openapi(body)


def _open_browser_when_ready(url: str, timeout_s: float = 30.0) -> None:
    """서버가 /healthz에 답하면 브라우저를 연다. 시간 안에 안 뜨면 그냥 끝낸다."""
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        if _http_get(f"{url}healthz", 1.0) is not None:
            webbrowser.open(url)
            return
        time.sleep(0.3)
    logger.warning("서버가 %s초 안에 뜨지 않아 브라우저를 열지 않았습니다", timeout_s)


def _serve(app: FastAPI, sock: socket.socket, host: str, port: int) -> int:
    """잡아 둔 소켓으로 서버를 켠다. 끄면 종료 코드를 돌려준다 (0: 정상, 3: 켜지 못함).

    uvicorn은 시작(lifespan)에 실패하면 돌려주지 않고 SystemExit(3)을 낸다. exe 진입 파일(#83)은 그것도 받는다.
    """
    import uvicorn

    server = uvicorn.Server(uvicorn.Config(app, host=host, port=port))
    with contextlib.suppress(KeyboardInterrupt):  # Ctrl+C로 끈 것. uvicorn.run도 이렇게 끝낸다
        server.run(sockets=[sock])
    return 0 if server.started else 3


def main(argv: Sequence[str]) -> int:
    """서버를 켜고 종료 코드를 돌려준다.

    브라우저를 여는 실행(`--open`, exe)은 포트를 먼저 고른다. 이 앱이 이미 켜져 있으면 브라우저만 열고 0,
    쓸 포트가 없으면 1이다. 브라우저를 열지 않는 실행은 정한 포트로 uvicorn을 켠다.
    """
    import uvicorn

    logging.basicConfig(level=logging.INFO, format=LOG_FORMAT)
    settings = Settings.from_env(os.environ)
    if not wants_browser(argv, frozen=_is_frozen()):
        uvicorn.run(create_app(settings), host=settings.host, port=settings.port)
        return 0

    host = settings.host
    choice = choose_port(
        settings.port,
        explicit=settings.port_explicit,
        try_bind=lambda port: _bind(host, port),
        is_ours=lambda port: _is_this_app(_local_url(host, port)),
    )
    if isinstance(choice, AlreadyRunning):
        url = _local_url(host, choice.port)
        logger.info("이 앱이 이미 %s 에 켜져 있어 브라우저만 엽니다", url)
        webbrowser.open(url)
        return 0
    if isinstance(choice, PortBusy):
        if settings.port_explicit:
            logger.error(
                "PORT로 준 %d 포트를 다른 프로그램이 쓰고 있습니다. "
                "그 프로그램을 끄거나 PORT를 바꿔 주세요",
                settings.port,
            )
        else:
            logger.error(
                "%d~%d 포트를 모두 다른 프로그램이 쓰고 있습니다. "
                "그 프로그램을 끄거나 PORT 환경변수로 다른 포트를 주세요",
                choice.ports[0],
                choice.ports[-1],
            )
        return 1

    url = _local_url(host, choice.port)
    if choice.port != settings.port:
        logger.info("%d 포트를 다른 프로그램이 써서 %d로 켭니다", settings.port, choice.port)
    logger.info("주소: %s", url)
    logger.info("캐시 폴더: %s", settings.resolved_data_dir())
    logger.info("이 창을 닫으면 서버도 꺼집니다")
    threading.Thread(target=_open_browser_when_ready, args=(url,), daemon=True).start()
    return _serve(create_app(settings), choice.sock, host, choice.port)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
