"""말로 묻기 (F-25): 질문을 조건으로 바꾼다. 상세 설계 7절.

AI는 질문을 조건으로 바꾸기만 하고 숫자는 엔진이 계산한다. 이 모듈에는 모델 출력 모양(구조화 출력
스키마), 모델 출력 → 조건 변환, 하루 한도, Claude API SDK 클라이언트(connect)가 있다. 다른 src 모듈을
import하지 않고, 맨 위에서는 표준 라이브러리만 불러온다. SDK(anthropic)는 connect 안에서만 불러온다.
파일과 오늘 날짜도 읽지 않는다 (자격 증명은 SDK가 읽고, 오늘 날짜는 부르는 쪽이 넘긴다).
"""

import logging
import math
import re
from collections.abc import Iterator
from dataclasses import dataclass, field, fields
from datetime import date
from typing import TYPE_CHECKING, Final, Literal, Protocol, get_args

if TYPE_CHECKING:
    import anthropic

Freq = Literal["daily", "weekly", "monthly"]
Currency = Literal["KRW", "USD"]
Rule = Literal["none", "ma_dip", "ma_hot", "switch"]  # schemas.BacktestRule과 같은 값
PeriodKind = Literal["years", "all", "dates"]
AskErrorKind = Literal["not_understood"]

MAX_CANDIDATES: Final = 16  # 종목 후보 수. 후보 하나가 Yahoo 검색 한 번이다
MAX_YEARS: Final = 100  # "최근 N년"의 N
# 종목 코드 형식. schemas·market과 같은 글이다 (다른 src 모듈을 import하지 않아 따로 둔다)
SYMBOL_PATTERN: Final = re.compile(r"^[A-Za-z0-9.\-=^]{1,20}$")
_DATE_PATTERN: Final = re.compile(r"^\d{4}-\d{2}-\d{2}$", re.ASCII)
logger = logging.getLogger(__name__)
_MESSAGES: Final[dict[AskErrorKind, str]] = {
    "not_understood": (
        "질문에서 조건을 찾지 못했습니다. 종목·기간·주기·금액을 넣어 다시 물어봐 주세요."
    ),
}


# ---------- 모델 출력 모양 ----------


def _nullable(schema: dict[str, object]) -> dict[str, object]:
    """질문에 없으면 null로 내는 칸. 널 허용은 이 꼴 하나만 쓴다."""
    return {"anyOf": [schema, {"type": "null"}]}


def _one_of(values: tuple[str, ...]) -> dict[str, object]:
    return {"type": "string", "enum": list(values)}


_DATE: Final[dict[str, object]] = {"type": "string", "format": "date"}
_FLAGS: Final = ("asks_advice", "off_topic", "unsupported")
_PROPERTIES: Final[dict[str, object]] = {
    "symbols": _nullable(
        {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "code": _nullable({"type": "string"}),
                    "asked": {"type": "string"},
                },
                "required": ["code", "asked"],
                "additionalProperties": False,
            },
        }
    ),
    "period": _nullable(
        {
            "type": "object",
            "properties": {
                "kind": _one_of(get_args(PeriodKind)),
                "years": _nullable({"type": "integer"}),
                "start": _nullable(_DATE),
                "end": _nullable(_DATE),
            },
            "required": ["kind", "years", "start", "end"],
            "additionalProperties": False,
        }
    ),
    "freq": _nullable(_one_of(get_args(Freq))),
    "anchor": _nullable({"type": "integer"}),
    "amount": _nullable({"type": "number"}),
    "currency": _nullable(_one_of(get_args(Currency))),
    "rule": _nullable(_one_of(get_args(Rule))),
    "fractional": _nullable({"type": "boolean"}),
    "fee_pct": _nullable({"type": "number"}),
    "tax": _nullable({"type": "boolean"}),
    "include_fx": _nullable({"type": "boolean"}),
    **{flag: {"type": "boolean"} for flag in _FLAGS},
}
# 구조화 출력에 주는 JSON 스키마. 모든 칸이 required이고 object마다 additionalProperties가 false다.
# 숫자 범위와 글 길이는 스키마에 적을 수 없어 parse_output이 본다
OUTPUT_SCHEMA: Final[dict[str, object]] = {
    "type": "object",
    "properties": _PROPERTIES,
    "required": list(_PROPERTIES),
    "additionalProperties": False,
}


# ---------- 조건과 오류 ----------


class AskError(Exception):
    """질문을 조건으로 바꾸지 못했다. kind로 종류를 가르고, 메시지는 사용자에게 보여 줄 한국어다."""

    def __init__(self, kind: AskErrorKind, message: str | None = None) -> None:
        super().__init__(message if message is not None else _MESSAGES[kind])
        self.kind: Final[AskErrorKind] = kind


@dataclass(frozen=True, slots=True)
class AskSymbol:
    """질문에 나온 종목 후보. 실제로 있는 종목인지는 아직 확인하지 않았다.

    code는 다듬은 Yahoo 코드(대문자)이고, 모델이 모르거나 형식이 틀리면 None이다.
    asked는 질문에 적힌 글이고, 쓸 수 없으면 code와 같다. 질문 글의 조각이라 repr에 넣지 않는다.
    """

    code: str | None
    asked: str = field(repr=False)


@dataclass(frozen=True, slots=True)
class AskPeriod:
    """기간. years는 kind가 years일 때만(1~100), start·end는 dates일 때만 있다.

    dates의 end가 None이면 화면이 오늘로 둔다. "최근 N년"을 날짜로 바꾸는 일도 화면이 한다.
    """

    kind: PeriodKind
    years: int | None = None
    start: date | None = None
    end: date | None = None


@dataclass(frozen=True, slots=True)
class AskConditions:
    """질문에서 읽은 조건. 칸마다 None이면 질문에 없던 것이고 조건 패널 값을 그대로 둔다.

    anchor는 매주 0(월)~4(금), 매월 1~31(31 = 말일)이고 freq와 같이 있을 때만 있다.
    amount는 투자 통화 금액(0보다 큼), fee_pct는 %(0~10)다.
    rule의 "none"은 기본 규칙이라는 뜻이고 None(질문에 없음)과 다르다.
    """

    symbols: tuple[AskSymbol, ...] | None = None
    period: AskPeriod | None = None
    freq: Freq | None = None
    anchor: int | None = None
    amount: float | None = None
    currency: Currency | None = None
    rule: Rule | None = None
    fractional: bool | None = None
    fee_pct: float | None = None
    tax: bool | None = None
    include_fx: bool | None = None

    @property
    def is_empty(self) -> bool:
        """채운 칸이 하나도 없다."""
        return all(getattr(self, item.name) is None for item in fields(self))


@dataclass(frozen=True, slots=True)
class AskResult:
    """변환 결과. 조건 칸이나 표시 가운데 하나는 늘 있다.

    asks_advice는 추천·전망을 물었다, off_topic은 앱과 무관한 질문이다,
    ignored는 반영하지 않은 내용이 있다는 표시다.
    """

    conditions: AskConditions
    asks_advice: bool = False
    off_topic: bool = False
    ignored: bool = False


# ---------- 모델 출력 → 조건 ----------


class _Dropped:
    """버린 값이 있었는지 적어 둔다. parse_output 한 번에 하나."""

    __slots__ = ("any",)

    def __init__(self) -> None:
        self.any = False

    def mark(self) -> None:
        self.any = True


def _squash(text: str) -> str:
    """공백을 빼고 대소문자를 없앤 글. asked가 질문 글 안에 있는지, 두 asked가 같은지 볼 때 쓴다."""
    return "".join(text.split()).casefold()


def _int(value: object, low: int, high: int, dropped: _Dropped) -> int | None:
    if value is None:
        return None
    if isinstance(value, bool) or not isinstance(value, int) or not low <= value <= high:
        dropped.mark()
        return None
    return value


def _number(
    value: object, dropped: _Dropped, *, low: float, high: float, low_open: bool
) -> float | None:
    if value is None:
        return None
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        dropped.mark()
        return None
    try:
        number = float(value)
    except OverflowError:  # float로 바꿀 수 없는 큰 정수. json.loads는 그대로 읽는다
        dropped.mark()
        return None
    above = number > low if low_open else number >= low
    if not (math.isfinite(number) and above and number <= high):
        dropped.mark()
        return None
    return number


def _bool(value: object, dropped: _Dropped) -> bool | None:
    if value is None or isinstance(value, bool):
        return value
    dropped.mark()
    return None


def _freq(value: object, dropped: _Dropped) -> Freq | None:
    if value == "daily":
        return "daily"
    if value == "weekly":
        return "weekly"
    if value == "monthly":
        return "monthly"
    if value is not None:
        dropped.mark()
    return None


def _currency(value: object, dropped: _Dropped) -> Currency | None:
    if value == "KRW":
        return "KRW"
    if value == "USD":
        return "USD"
    if value is not None:
        dropped.mark()
    return None


def _rule(value: object, dropped: _Dropped) -> Rule | None:
    if value == "none":
        return "none"
    if value == "ma_dip":
        return "ma_dip"
    if value == "ma_hot":
        return "ma_hot"
    if value == "switch":
        return "switch"
    if value is not None:
        dropped.mark()
    return None


def _anchor(value: object, freq: Freq | None, dropped: _Dropped) -> int | None:
    """기준일. freq와 같이 올 때만 받는다 (범위를 freq가 정한다). 매일이면 조용히 버린다."""
    if value is None or freq == "daily":
        return None
    if freq is None:
        dropped.mark()
        return None
    low, high = (0, 4) if freq == "weekly" else (1, 31)
    return _int(value, low, high, dropped)


def _day(value: object) -> date | None:
    """YYYY-MM-DD 꼴이고 달력에 있는 날짜만."""
    if not isinstance(value, str) or not _DATE_PATTERN.fullmatch(value):
        return None
    try:
        return date.fromisoformat(value)
    except ValueError:
        return None


def _period(value: object, dropped: _Dropped) -> AskPeriod | None:
    """기간. kind가 정하는 칸만 읽고, 안의 값 하나가 틀리면 기간 전체를 버린다."""
    if value is None:
        return None
    if not isinstance(value, dict):
        dropped.mark()
        return None
    kind = value.get("kind")
    if kind == "all":
        return AskPeriod(kind="all")
    if kind == "years":
        years = _int(value.get("years"), 1, MAX_YEARS, dropped)
        if years is None:
            dropped.mark()
            return None
        return AskPeriod(kind="years", years=years)
    if kind == "dates":
        start = _day(value.get("start"))
        end_raw = value.get("end")
        end = _day(end_raw)
        if start is None or (end_raw is not None and end is None):
            dropped.mark()
            return None
        return AskPeriod(kind="dates", start=start, end=end)
    dropped.mark()
    return None


def _candidates(items: list[object], question: str, dropped: _Dropped) -> Iterator[AskSymbol]:
    """종목 항목을 하나씩 다듬는다. asked는 질문 글 안에 있는 글만 받고, 아니면 code로 대신한다."""
    asked_in = _squash(question)
    for item in items:
        if not isinstance(item, dict):
            dropped.mark()
            continue
        raw_code, raw_asked = item.get("code"), item.get("asked")
        code = raw_code.strip().upper() if isinstance(raw_code, str) else None
        if code is not None and not SYMBOL_PATTERN.fullmatch(code):
            code = None
        asked = raw_asked.strip() if isinstance(raw_asked, str) else ""
        if not asked or _squash(asked) not in asked_in:
            asked = code or ""
        if not asked:
            dropped.mark()
            continue
        yield AskSymbol(code=code, asked=asked)


def _symbols(value: object, question: str, dropped: _Dropped) -> tuple[AskSymbol, ...] | None:
    """종목 후보. 중복은 앞의 것만 남기고, MAX_CANDIDATES개를 넘으면 버린다."""
    if value is None:
        return None
    if not isinstance(value, list):
        dropped.mark()
        return None
    seen: set[str] = set()
    kept: list[AskSymbol] = []
    for symbol in _candidates(value, question, dropped):
        # 코드가 없는 후보는 asked로 견준다 (질문 글과 대조할 때처럼 공백을 빼고 대소문자 무시).
        # 코드에는 공백이 없으니, 열쇠를 공백으로 시작하게 해서 코드와 겹치지 않게 한다
        key = symbol.code if symbol.code is not None else f" {_squash(symbol.asked)}"
        if key in seen:
            continue
        seen.add(key)
        if len(kept) == MAX_CANDIDATES:
            dropped.mark()
            continue
        kept.append(symbol)
    return tuple(kept) or None


def parse_output(raw: object, *, question: str) -> AskResult:
    """모델 출력(JSON을 읽은 값)을 조건으로 바꾼다. 상세 설계 7절.

    어긋난 값은 그 칸만 버리고 ignored를 켠다. 조건 칸이 모두 비고 표시도 없으면
    AskError(kind="not_understood")다. 그 밖의 예외는 내지 않는다.
    """
    if not isinstance(raw, dict):
        raise AskError("not_understood")
    dropped = _Dropped()
    freq = _freq(raw.get("freq"), dropped)
    conditions = AskConditions(
        symbols=_symbols(raw.get("symbols"), question, dropped),
        period=_period(raw.get("period"), dropped),
        freq=freq,
        anchor=_anchor(raw.get("anchor"), freq, dropped),
        amount=_number(raw.get("amount"), dropped, low=0, high=math.inf, low_open=True),
        currency=_currency(raw.get("currency"), dropped),
        rule=_rule(raw.get("rule"), dropped),
        fractional=_bool(raw.get("fractional"), dropped),
        fee_pct=_number(raw.get("fee_pct"), dropped, low=0, high=10, low_open=False),
        tax=_bool(raw.get("tax"), dropped),
        include_fx=_bool(raw.get("include_fx"), dropped),
    )
    result = AskResult(
        conditions=conditions,
        asks_advice=raw.get("asks_advice") is True,
        off_topic=raw.get("off_topic") is True,
        ignored=raw.get("unsupported") is True or dropped.any,
    )
    if conditions.is_empty and not (result.asks_advice or result.off_topic or result.ignored):
        raise AskError("not_understood")
    return result


# ---------- 하루 한도 ----------


class DailyLimit:
    """하루 호출 한도. 센 값은 이 객체(메모리)에만 있고 날짜가 바뀌면 0부터다.

    take 안에 await가 없어 확인과 세기가 한 번에 끝난다. 부르는 쪽은 take를 먼저 하고
    그다음에 Claude를 부른다 (실패해도 센다).
    """

    __slots__ = ("_day", "_limit", "_used")

    def __init__(self, limit: int) -> None:
        if limit < 1:
            raise ValueError(f"하루 한도는 1 이상이어야 합니다: {limit}")
        self._limit = limit
        self._day: date | None = None
        self._used = 0

    @property
    def limit(self) -> int:
        """하루 한도 (회)."""
        return self._limit

    def used(self, today: date) -> int:
        """today에 쓴 횟수. 센 날짜가 today가 아니면 0이다. 상태를 바꾸지 않는다."""
        return self._used if self._day == today else 0

    def take(self, today: date) -> bool:
        """남았으면 하나 쓰고 True, 다 썼으면 세지 않고 False."""
        if self._day != today:
            self._day, self._used = today, 0
        if self._used >= self._limit:
            return False
        self._used += 1
        return True


# ---------- Claude API ----------


class Asker(Protocol):
    """말로 묻기를 맡는 것. main이 아는 모양은 이것뿐이라 테스트는 가짜를 넣는다 (#118에서 ask를 더한다)."""

    @property
    def available(self) -> bool:
        """Claude API 자격 증명을 찾았나. 받아들여지는 자격 증명인지는 물어보기 전에는 모른다."""
        ...


class ClaudeAsker:
    """Claude API로 묻는 Asker. SDK 클라이언트를 만들지 않고 받는다 (만드는 것은 connect).

    client가 None이면 클라이언트를 만들지 못해 꺼진 상태다.
    """

    __slots__ = ("_client", "_model")

    def __init__(self, client: "anthropic.AsyncAnthropic | None", model: str) -> None:
        self._client = client
        self._model = model

    @property
    def available(self) -> bool:
        """SDK가 자격 증명을 찾았나. 요청을 보내지 않는다.

        세 속성은 이 식에서만 None과 견준다. 값을 담거나 비교하거나 로그에 남기지 않는다 (코드 컨벤션 2절).
        """
        client = self._client
        if client is None:
            return False
        return (
            client.api_key is not None
            or client.auth_token is not None
            or client.credentials is not None
        )

    async def aclose(self) -> None:
        """SDK 클라이언트를 닫는다. 클라이언트가 없으면 아무것도 하지 않는다."""
        if self._client is not None:
            await self._client.close()


def connect(model: str) -> ClaudeAsker:
    """SDK 기본 방식으로 자격 증명을 찾아 ClaudeAsker를 만든다. 요청은 보내지 않는다. 상세 설계 7절.

    자격 증명이 없거나 SDK 설정이 깨져 생성자가 실패하면(없는 프로필은 AnthropicError, 잘못된
    ANTHROPIC_BASE_URL은 httpx2.InvalidURL) 예외 없이 available이 False인 것을 돌려준다. 말로 묻기 때문에
    서버가 켜지지 못하는 일은 없게 한다 (기능 명세 F-25). SDK가 없거나 일부가 빠진 것(ImportError)만 올린다.
    """
    import anthropic  # 여기서만 불러온다. 1초 넘게 걸려서 import src.ask 때는 부르지 않는다

    try:
        client = anthropic.AsyncAnthropic()
    except ImportError:
        raise  # exe에 SDK 일부가 빠진 것. 빌드 뒤 확인이 서버가 켜지지 않는 것으로 잡게 한다
    except Exception as error:  # 형을 다 셀 수 없다. 어떤 설정 오류든 말로 묻기만 끈다
        logger.warning(
            "말로 묻기를 끕니다: Claude API 클라이언트를 만들지 못했습니다 (%s: %s)",
            type(error).__name__,
            error,
        )
        return ClaudeAsker(None, model)
    asker = ClaudeAsker(client, model)
    if asker.available:
        logger.info("말로 묻기: Claude API 자격 증명을 찾았습니다 (모델 %s)", model)
    else:
        logger.info("말로 묻기를 끕니다: Claude API 자격 증명을 찾지 못했습니다")
    return asker
