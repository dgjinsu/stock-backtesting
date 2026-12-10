"""계산 엔진: 매수일, 시뮬레이션, 날마다 평가, XIRR, 그래프용 날짜축, 데이터 점검.

표준 라이브러리만 쓰고 네트워크·파일·현재 시각을 읽지 않는다 (아키텍처 3절).
공식은 docs/2_계산규칙.md, 함수 모양은 docs/4_상세설계.md 3절을 따른다.
값은 반올림하지 않은 채로 돌려준다. 반올림은 응답을 만들 때 한 번 한다.
"""

import calendar
import math
from bisect import bisect_left, bisect_right
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass, replace
from datetime import date, timedelta
from functools import reduce
from itertools import accumulate, islice, pairwise, repeat
from operator import add
from typing import Literal

Freq = Literal["daily", "weekly", "monthly"]

# XIRR 이분법 구간: −99.99% ~ +10,000% (계산 규칙 5절)
_XIRR_LOW = -0.9999
_XIRR_HIGH = 100.0


class EngineError(ValueError):
    """데이터 때문에 계산할 수 없는 조건 (기간 안 매수일 없음, 환율 없음 등).

    메시지는 사용자에게 그대로 보여 줄 한국어다. 입력 계약 위반(금액 0 등)은 ValueError다.
    """


@dataclass(frozen=True, slots=True)
class Series:
    """한 종목의 날짜별 종가. 날짜는 거래소 현지 날짜, 오름차순, 중복 없음.

    exchange_tz는 거래소 시간대 이름(Yahoo exchangeTimezoneName, 예 "America/New_York")이고
    모르면 빈 문자열이다. 엔진은 두 종목의 값이 같은지만 본다 (계산 규칙 9-6, 결정 d29).
    """

    symbol: str
    currency: str
    dates: list[date]
    close: list[float]
    exchange_tz: str = ""

    def __post_init__(self) -> None:
        if len(self.dates) != len(self.close):
            raise ValueError(f"{self.symbol}: 날짜와 종가 개수가 다릅니다")


@dataclass(frozen=True, slots=True)
class Params:
    """백테스트 조건. amount는 투자 통화, fee는 비율(0.0025 = 0.25%).

    include_fx가 False면 평가 환율 자리에 그날까지의 평균 매수 환율을 쓴다 (계산 규칙 9-9, F-24).
    종목 통화와 투자 통화가 같으면(fx가 None이면) 보지 않는다.
    """

    start: date
    end: date
    freq: Freq
    anchor: int | None
    amount: float
    currency: str
    fractional: bool = True
    fee: float = 0.0
    include_fx: bool = True


@dataclass(frozen=True, slots=True)
class BuyRow:
    """매수 1회. 평단가는 이번 매수까지의 값이고, 아직 산 수량이 없으면 None.

    매수 규칙(simulate_with_rule)이면 쉰 날은 qty 0이고 avg_cost_invest는 None이다 (결정 d39).
    fx는 매수 환율이다 (환율 변동을 빼도 그대로).
    return_pct는 그날 수익률(그 매수일의 DailyRow.return_pct, 마지막 거래일이면 평가 환율로 다시 평가한 값),
    lot_return_pct는 이 회차 지금(%, 9-1)이고 qty가 0이면 None이다 (결정 d59). 환율 변동을 빼면
    그 회차의 매수 환율로 평가한 종목 통화 수익률이다 (9-9, 결정 d72).
    """

    date: date
    price: float
    fx: float
    qty: float
    cum_qty: float
    avg_cost_asset: float | None
    avg_cost_invest: float | None
    invested: float
    cash: float
    return_pct: float
    lot_return_pct: float | None


@dataclass(frozen=True, slots=True)
class DailyRow:
    """첫 매수일부터 거래일마다 평가한 값. value·invested는 투자 통화.

    fx는 그날 평가에 쓴 환율이다. 환율 변동을 빼면 그날까지의 평균 매수 환율이다 (9-9).
    """

    date: date
    price: float
    fx: float
    value: float
    invested: float
    return_pct: float
    avg_cost_asset: float | None


@dataclass(frozen=True, slots=True)
class Extreme:
    """최고·최저 값과 그날. value 단위는 쓰는 곳마다 다르다: best·worst는 %, peak_value는 금액."""

    date: date
    value: float


@dataclass(frozen=True, slots=True)
class Summary:
    """결과 지표 (계산 규칙 5절).

    simulate_with_rule 결과면 avg_cost_invest는 None(결정 d39), leftover_cash는 9-6에서 쓰지 않고 쌓인
    현금(종목 통화), invested는 A × 매수 횟수다.
    eval_fx는 평가에 쓴 환율이다: 끝날짜 환율(3절), 환율 변동을 빼면 평균 매수 환율(9-9, 결정 d74).
    """

    buys: int
    first_buy: date
    last_buy: date
    invested: float
    shares: float
    leftover_cash: float
    avg_cost_asset: float | None
    avg_cost_invest: float | None
    eval_date: date
    eval_price: float
    eval_fx: float
    value: float
    profit: float
    return_pct: float
    xirr_pct: float | None
    best: Extreme
    worst: Extreme
    peak_value: Extreme
    listed_after_start: bool

    @property
    def from_peak_pct(self) -> float:
        """지금 평가금이 평가금 최고점보다 몇 % 낮은지 (0 이하). 기능 명세 F-06."""
        return (self.value / self.peak_value.value - 1) * 100 if self.peak_value.value > 0 else 0.0


@dataclass(frozen=True, slots=True)
class SimResult:
    """종목 하나의 시뮬레이션 결과.

    fx_excluded는 환율 변동을 빼고 평가했는지다 (종목 통화가 투자 통화와 다르고 include_fx가 False, 9-9).
    analyze가 이 값을 보고 9-3·9-4를 고른다.
    """

    symbol: str
    currency: str
    summary: Summary
    buys: list[BuyRow]
    daily: list[DailyRow]
    fx_excluded: bool


@dataclass(frozen=True, slots=True)
class ChartSeries:
    """그래프 한 종목. 첫 매수 전 날짜는 None. drawdown은 그날 평가금 낙폭(%, 9-1, 0 이하)."""

    value: list[float | None]
    invested: list[float | None]
    return_pct: list[float | None]
    price: list[float | None]
    avg_cost: list[float | None]
    drawdown: list[float | None]


@dataclass(frozen=True, slots=True)
class Chart:
    """모든 종목이 같은 날짜축을 쓰는 그래프 데이터. total_days는 줄이기 전 날짜 수."""

    dates: list[date]
    series: dict[str, ChartSeries]
    total_days: int


# ---------- 매수일 (계산 규칙 2절) ----------


def _check_anchor(freq: Freq, anchor: int | None) -> int:
    if freq == "weekly":
        if anchor is None or not 0 <= anchor <= 4:
            raise ValueError("매주 매수의 기준 요일은 0(월)~4(금)이어야 합니다")
        return anchor
    if anchor is None or not 1 <= anchor <= 31:
        raise ValueError("매월 매수의 기준 날짜는 1~31이어야 합니다")
    return anchor


def buy_days(
    dates: Sequence[date], start: date, end: date, freq: Freq, anchor: int | None
) -> list[date]:
    """매수일. 거래일 전체로 기간마다 고른 뒤 [start, end] 안의 것만 남긴다 (계산 규칙 2절).

    매주는 그 주(월~일), 매월은 그 달에서 기준 이후 첫 거래일, 없으면 그 기간의 마지막 거래일.
    데이터가 아직 그 기간 끝까지 없으면(진행 중인 주·달) 기준 이후 거래일이 올 수 있으니 당겨 사지 않는다.
    """
    if freq == "daily":
        return [d for d in dates if start <= d <= end]
    target = _check_anchor(freq, anchor)
    groups: dict[tuple[int, int], list[date]] = {}
    for d in dates:
        key = d.isocalendar()[:2] if freq == "weekly" else (d.year, d.month)
        groups.setdefault(key, []).append(d)

    def position(d: date) -> int:
        return d.weekday() if freq == "weekly" else d.day

    def period_end(d: date) -> date:
        if freq == "weekly":
            return d + timedelta(days=6 - d.weekday())
        return date(d.year, d.month, calendar.monthrange(d.year, d.month)[1])

    picked: list[date] = []
    for days in groups.values():
        choice = next((d for d in days if position(d) >= target), None)
        if choice is None:
            if period_end(days[-1]) > dates[-1]:
                continue  # 진행 중인 기간
            choice = days[-1]
        if start <= choice <= end:
            picked.append(choice)
    return sorted(picked)


# ---------- XIRR ----------


def xirr(flows: Sequence[tuple[date, float]]) -> float | None:
    """현금흐름의 연 내부수익률(소수). 연 365일 기준 (계산 규칙 5절).

    뉴턴법으로 풀고, 수렴하지 않으면 −99.99% ~ +10,000% 이분법. 해가 없으면 None.
    """
    if len(flows) < 2:
        return None
    first = min(d for d, _ in flows)
    years = [(d - first).days / 365 for d, _ in flows]
    amounts = [a for _, a in flows]
    if not (any(a < 0 for a in amounts) and any(a > 0 for a in amounts)):
        return None

    def npv(rate: float) -> float:
        return sum(a / math.pow(1 + rate, t) for a, t in zip(amounts, years, strict=True))

    def slope(rate: float) -> float:
        return sum(-t * a / math.pow(1 + rate, t + 1) for a, t in zip(amounts, years, strict=True))

    rate = 0.1
    for _ in range(50):
        try:
            value, d_value = npv(rate), slope(rate)
        except (OverflowError, ZeroDivisionError):
            break
        if d_value == 0 or not math.isfinite(value):
            break
        step = value / d_value
        rate -= step
        if not math.isfinite(rate) or rate <= _XIRR_LOW:
            break
        if abs(step) < 1e-12:
            if _XIRR_LOW < rate < _XIRR_HIGH:
                return rate
            break  # 구간 밖의 해는 받지 않는다. 이분법이 None을 낸다

    low, high = _XIRR_LOW, _XIRR_HIGH
    f_low = npv(low)
    if f_low * npv(high) > 0:
        return None
    for _ in range(200):
        mid = (low + high) / 2
        f_mid = npv(mid)
        if f_low * f_mid <= 0:
            high = mid
        else:
            low, f_low = mid, f_mid
    return (low + high) / 2


# ---------- 시뮬레이션 (계산 규칙 3~5절) ----------


def _asof_index(dates: Sequence[date], day: date) -> int:
    """day 당일 또는 그 이전 마지막 위치. 없으면 -1."""
    return bisect_right(dates, day) - 1


def rate_on(fx: Series | None, day: date) -> float:
    """환율. 계산 규칙 3절: day 당일 또는 그 이전 마지막 종가.

    fx가 None이면(종목 통화와 투자 통화가 같으면) 1이다. day 이전 값이 없으면 EngineError.
    9-5 양도세 환율(USDKRW=X)도 같은 규칙이라 main이 이 함수로 찾는다.
    """
    if fx is None:
        return 1.0
    i = _asof_index(fx.dates, day)
    if i < 0:
        raise EngineError(f"{fx.symbol} 환율이 {day.isoformat()} 이전에는 없습니다")
    return fx.close[i]


def _check_params(p: Params) -> None:
    if p.start >= p.end:
        raise EngineError("시작일은 끝날짜보다 앞이어야 합니다")
    if not p.amount > 0:
        raise ValueError("금액은 0보다 커야 합니다")
    if not 0 <= p.fee < 1:
        raise ValueError("수수료율은 0 이상 1 미만이어야 합니다")


def _check_fx_pair(asset: Series, fx: Series | None, p: Params) -> None:
    """종목 통화가 투자 통화와 다르면 환율이 있어야 하고, 같으면 없어야 한다 (계약 위반이라 ValueError)."""
    if (fx is None) != (asset.currency == p.currency):
        raise ValueError(
            f"{asset.symbol}: 종목 통화 {asset.currency}와 투자 통화 {p.currency}에 맞는 환율이 필요합니다"
        )


def _lot_return_pct(
    qty: float, price: float, fx_rate: float, eval_price_invest: float, fee: float
) -> float | None:
    """이 회차 지금 (9-1, 결정 d59): (1 − f) × 평가 가격 × 평가 환율 ÷ (매수 가격 × 매수 환율) − 1 (%).

    eval_price_invest는 평가 가격 × 평가 환율(한 주의 투자 통화 평가 값)이다. 그날 산 몫의 원가가
    매수 가격 × 매수 환율 ÷ (1 − f)라서 소수점·정수 주·매수 규칙 모두 같은 식이다. 산 수량이 0이면 None.
    환율 변동을 빼면 평가 환율 자리에 그 회차의 매수 환율을 넘긴다 (9-9, 결정 d72).
    """
    return ((1 - fee) * eval_price_invest / (price * fx_rate) - 1) * 100 if qty > 0 else None


def _value_fx(market_fx: float, invested: float, dollar_cost: float, fx_excluded: bool) -> float:
    """평가에 쓰는 환율. 보통은 market_fx(3절), fx_excluded면 그때까지 투자금 ÷ 달러 원가 (9-9).

    달러 원가는 넣은 돈을 매수일 환율로 바꾼 종목 통화 금액의 합 Σ(A ÷ r)이다 (9-4, 결정 d26). 첫 평가일이
    늘 첫 매수일이라 0으로 나누는 일은 없다.
    """
    return invested / dollar_cost if fx_excluded else market_fx


def _revalue_last_day(
    buys: list[BuyRow], daily: list[DailyRow], fx_rate: float, value: float, invested: float
) -> None:
    """마지막 거래일을 평가 환율로 다시 평가한다 (5절 끝). 그날 산 줄의 그날 수익률도 같이 바꾼다 (9-1)."""
    daily[-1] = replace(daily[-1], fx=fx_rate, value=value, return_pct=(value / invested - 1) * 100)
    if buys and buys[-1].date == daily[-1].date:
        buys[-1] = replace(buys[-1], return_pct=daily[-1].return_pct)


def simulate(asset: Series, fx: Series | None, p: Params) -> SimResult:
    """종목 하나에 매번 p.amount씩 산 결과. fx는 종목 통화 → 투자 통화 환율 (같으면 None).

    p.include_fx가 False이고 fx가 있으면 날마다·끝날 평가에 그때까지의 평균 매수 환율을 쓴다 (9-9).
    """
    _check_params(p)
    _check_fx_pair(asset, fx, p)
    picked = buy_days(asset.dates, p.start, p.end, p.freq, p.anchor)
    if not picked:
        raise EngineError(f"{asset.symbol}: 기간 안에 매수일이 없습니다")
    buy_set = set(picked)
    fx_excluded = fx is not None and not p.include_fx

    shares = cash = cost_asset = cost_invest = invested = dollar_cost = 0.0
    buys: list[BuyRow] = []
    daily: list[DailyRow] = []
    flows: list[tuple[date, float]] = []

    eval_index = _asof_index(asset.dates, p.end)
    eval_price = asset.close[eval_index]
    end_fx = rate_on(fx, p.end)  # 3절 평가 환율 (끝날짜)
    for i in range(_asof_index(asset.dates, picked[0]), eval_index + 1):
        day, price = asset.dates[i], asset.close[i]
        fx_rate = rate_on(fx, day)
        bought: float | None = None  # 매수일이면 산 수량
        if day in buy_set:
            invested += p.amount
            # 9-4 달러 원가. 정수 주는 남은 현금 몫까지 든다 (결정 d26)
            dollar_cost += p.amount / fx_rate
            flows.append((day, -p.amount))
            net = p.amount * (1 - p.fee) / fx_rate  # 수수료를 뺀 종목 통화 금액
            if p.fractional:
                bought = net / price
                cost_asset += p.amount / fx_rate
                cost_invest += p.amount
            else:
                cash += net
                bought = float(math.floor(cash / price + 1e-9))
                cash -= bought * price
                cost_asset += bought * price / (1 - p.fee)
                cost_invest += bought * price / (1 - p.fee) * fx_rate
            shares += bought
        value_fx = _value_fx(fx_rate, invested, dollar_cost, fx_excluded)
        value = (shares * price + cash) * value_fx
        return_pct = (value / invested - 1) * 100
        avg_cost_asset = cost_asset / shares if shares > 0 else None
        if bought is not None:
            # 환율 변동을 빼면 그 회차의 매수 환율로 평가한다 (결정 d72)
            lot_fx = fx_rate if fx_excluded else end_fx
            buys.append(
                BuyRow(
                    date=day,
                    price=price,
                    fx=fx_rate,
                    qty=bought,
                    cum_qty=shares,
                    avg_cost_asset=avg_cost_asset,
                    avg_cost_invest=cost_invest / shares if shares > 0 else None,
                    invested=invested,
                    cash=cash,
                    return_pct=return_pct,
                    lot_return_pct=_lot_return_pct(
                        bought, price, fx_rate, eval_price * lot_fx, p.fee
                    ),
                )
            )
        daily.append(
            DailyRow(
                date=day,
                price=price,
                fx=value_fx,
                value=value,
                invested=invested,
                return_pct=return_pct,
                avg_cost_asset=avg_cost_asset,
            )
        )

    eval_fx = _value_fx(end_fx, invested, dollar_cost, fx_excluded)
    value = (shares * eval_price + cash) * eval_fx
    flows.append((p.end, value))
    annual_rate = xirr(flows)
    # 마지막 거래일은 요약과 같은 평가 환율(끝날 기준)로 다시 평가해 그래프 끝과 요약을 맞춘다
    _revalue_last_day(buys, daily, eval_fx, value, invested)

    best = max(daily, key=lambda r: r.return_pct)
    worst = min(daily, key=lambda r: r.return_pct)
    peak = max(daily, key=lambda r: r.value)
    summary = Summary(
        buys=len(picked),
        first_buy=picked[0],
        last_buy=picked[-1],
        invested=invested,
        shares=shares,
        leftover_cash=cash,
        avg_cost_asset=cost_asset / shares if shares > 0 else None,
        avg_cost_invest=cost_invest / shares if shares > 0 else None,
        eval_date=asset.dates[eval_index],
        eval_price=eval_price,
        eval_fx=eval_fx,
        value=value,
        profit=value - invested,
        return_pct=(value / invested - 1) * 100,
        xirr_pct=None if annual_rate is None else annual_rate * 100,
        best=Extreme(best.date, best.return_pct),
        worst=Extreme(worst.date, worst.return_pct),
        peak_value=Extreme(peak.date, peak.value),
        listed_after_start=asset.dates[0] > p.start,
    )
    return SimResult(asset.symbol, asset.currency, summary, buys, daily, fx_excluded)


# ---------- 그래프 날짜축 (계산 규칙 6절, 상세 설계 3절) ----------


def _pick_indices(count: int, max_points: int, must: set[int]) -> list[int]:
    """일정 간격 위치에 꼭 남길 위치를 더한다. 합쳐도 max_points를 넘지 않게 간격 수를 줄인다."""
    if count <= max_points:
        return list(range(count))
    room = max(max_points - len(must), 2)
    even = {round(k * (count - 1) / (room - 1)) for k in range(room)}
    return sorted(even | must)


def _drawdown_pct(rows: Sequence[DailyRow]) -> list[float]:
    """9-1 평가금 낙폭(%). 그날 평가금 ÷ 첫 행부터 그날까지 평가금 최댓값 − 1. rows와 같은 순서, 0 이하."""
    out: list[float] = []
    peak = 0.0
    for row in rows:
        peak = max(peak, row.value)
        out.append((row.value / peak - 1) * 100 if peak > 0 else 0.0)
    return out


def _max_drawdown(rows: Sequence[DailyRow], drawdown_pct: Sequence[float]) -> Extreme | None:
    """가장 깊은 낙폭과 그날. 같은 값이면 앞의 날. 0 아래로 내려간 적이 없으면 None (결정 d25)."""
    if not drawdown_pct:
        return None
    i = min(range(len(drawdown_pct)), key=drawdown_pct.__getitem__)
    return Extreme(rows[i].date, drawdown_pct[i]) if drawdown_pct[i] < 0 else None


def build_chart(results: Mapping[str, SimResult], max_points: int = 1000) -> Chart:
    """모든 종목 거래일을 합친 날짜축. 거래가 없는 날은 직전 값, 첫 매수 전은 None.

    max_points보다 길면 일정 간격으로 줄이되 첫날, 마지막 날, 종목마다 최고·최저 수익률 날짜와
    평가금 최대 낙폭 날짜는 남긴다.
    """
    all_dates = sorted({row.date for result in results.values() for row in result.daily})
    position = {d: i for i, d in enumerate(all_dates)}
    full: dict[str, ChartSeries] = {}
    must = {0, len(all_dates) - 1} if all_dates else set()
    for symbol, result in results.items():
        columns: dict[str, list[float | None]] = {
            "value": [None] * len(all_dates),
            "invested": [None] * len(all_dates),
            "return_pct": [None] * len(all_dates),
            "price": [None] * len(all_dates),
            "avg_cost": [None] * len(all_dates),
            "drawdown": [None] * len(all_dates),
        }
        drawdowns = _drawdown_pct(result.daily)
        rows = iter(enumerate(result.daily))
        current = next(rows, None)
        last: tuple[int, DailyRow] | None = None
        for i, d in enumerate(all_dates):
            while current is not None and current[1].date <= d:
                last, current = current, next(rows, None)
            if last is None:
                continue
            j, row = last
            columns["value"][i] = row.value
            columns["invested"][i] = row.invested
            columns["return_pct"][i] = row.return_pct
            columns["price"][i] = row.price
            columns["avg_cost"][i] = row.avg_cost_asset
            columns["drawdown"][i] = drawdowns[j]
        full[symbol] = ChartSeries(**columns)
        must |= {position[result.summary.best.date], position[result.summary.worst.date]}
        deepest = _max_drawdown(result.daily, drawdowns)
        if deepest is not None:
            must.add(position[deepest.date])

    keep = _pick_indices(len(all_dates), max_points, must)
    return Chart(
        dates=[all_dates[i] for i in keep],
        series={
            symbol: ChartSeries(
                value=[s.value[i] for i in keep],
                invested=[s.invested[i] for i in keep],
                return_pct=[s.return_pct[i] for i in keep],
                price=[s.price[i] for i in keep],
                avg_cost=[s.avg_cost[i] for i in keep],
                drawdown=[s.drawdown[i] for i in keep],
            )
            for symbol, s in full.items()
        },
        total_days=len(all_dates),
    )


# ---------- v2 분석 (계산 규칙 9-1 ~ 9-5) ----------

TAX_FREE_KRW = 2_500_000.0  # 양도세 기본 공제 (9-5절)
TAX_RATE = 0.22


@dataclass(frozen=True, slots=True)
class Underwater:
    """원금 아래가 이어진 구간. recovered는 다시 원금 위로 올라온 날 (끝날까지 못 올라왔으면 None)."""

    days: int
    start: date
    recovered: date | None


@dataclass(frozen=True, slots=True)
class YearResult:
    """연도별 (9-2절). price_change_pct는 전해 데이터가 없으면 None."""

    year: int
    return_pct: float
    price_change_pct: float | None


@dataclass(frozen=True, slots=True)
class MonthResult:
    """월 수익률 (9-3절). month는 "YYYY-MM", 투자 통화 기준의 종목 자체 수익률.

    환율 변동을 빼면(9-9) 종목 통화 기준이다.
    """

    month: str
    return_pct: float


@dataclass(frozen=True, slots=True)
class Analysis:
    """v2 지표 (9-1 ~ 9-5절). 금액은 투자 통화, 비율은 %."""

    max_drawdown: Extreme | None  # value는 평가금 낙폭 %, 낙폭이 없으면 None
    underwater_days: int
    trading_days: int
    underwater_pct: float
    longest_underwater: Underwater | None
    last_underwater: date | None
    buys_below_eval_price: int
    buys_below_avg_cost: int
    years: list[YearResult]
    months: list[MonthResult]
    price_effect: float
    fx_effect: float
    avg_buy_fx: float | None  # 투자 통화와 종목 통화가 같으면 None
    tax: float
    profit_after_tax: float


def _is_underwater(row: DailyRow) -> bool:
    """평가금 < 투자금 (9-1절). 부동소수점 오차만큼의 차이는 같다고 본다."""
    return row.value < row.invested * (1 - 1e-12)


def _longest_run(rows: Sequence[DailyRow], flags: Sequence[bool]) -> Underwater | None:
    """flags가 이어진 가장 긴 구간. 같은 길이면 앞의 것 (결정 d25)."""
    best: Underwater | None = None
    i = 0
    while i < len(rows):
        if not flags[i]:
            i += 1
            continue
        j = i
        while j < len(rows) and flags[j]:
            j += 1
        if best is None or j - i > best.days:
            best = Underwater(j - i, rows[i].date, rows[j].date if j < len(rows) else None)
        i = j
    return best


def _months(asset: Series, fx: Series | None, first_buy: date, end: date) -> list[MonthResult]:
    """9-3절: 월말 값 = 그 달 마지막 거래일 종가 × 그날 환율. 첫 매수 달부터 끝난 달까지.

    fx가 None이면(같은 통화, 또는 환율 변동 제외 9-9) 월말 값은 종가 그대로다.

    끝난 달은 말일이 끝날짜 이하이고 종목 데이터도 그 말일까지 있는 달이다. 2절 매수일의 진행 중인 달과
    같은 판정이다 (결정 d24). asset은 끝날짜로 자르기 전 전체 데이터이고, 환율 데이터의 끝은 보지 않는다.
    첫 매수 달 전의 마지막 거래일부터만 본다 (종목 이력이 환율 이력보다 길 수 있다). 그 앞 달에
    거래가 없었으면 그보다 앞의 월말과 비교한다 (두 달치 변화). 환율이 없는 날은 건너뛴다.
    """
    before = _asof_index(asset.dates, first_buy.replace(day=1) - timedelta(days=1))
    from_day = asset.dates[max(before, 0)]
    month_end: dict[tuple[int, int], float] = {}
    for day, close in zip(asset.dates, asset.close, strict=True):
        if from_day <= day <= end and (fx is None or _asof_index(fx.dates, day) >= 0):
            month_end[(day.year, day.month)] = close * rate_on(fx, day)
    # 말일 ≤ 끝날짜 그리고 말일 ≤ 데이터 마지막 날  ⇔  말일 ≤ cutoff.
    # cutoff가 말일이 아니면 그 달은 진행 중이다
    cutoff = min(end, asset.dates[-1])
    last = (cutoff.year, cutoff.month)
    if (cutoff + timedelta(days=1)).month == cutoff.month:
        last = (cutoff.year, cutoff.month - 1) if cutoff.month > 1 else (cutoff.year - 1, 12)
    keys = sorted(month_end)
    return [
        MonthResult(f"{b[0]}-{b[1]:02d}", (month_end[b] / month_end[a] - 1) * 100)
        for a, b in pairwise(keys)
        if (first_buy.year, first_buy.month) <= b <= last
    ]


def _years(result: SimResult, asset: Series, end: date) -> list[YearResult]:
    """9-2절: 그해 마지막 거래일의 수익률 추이 값, 주가 등락은 전해 마지막 종가 대비."""
    year_end: dict[int, float] = {}
    for day, close in zip(asset.dates, asset.close, strict=True):
        if day <= end:
            year_end[day.year] = close
    last_row: dict[int, DailyRow] = {row.date.year: row for row in result.daily}
    out = []
    for year in sorted(last_row):
        before = year_end.get(year - 1)
        change = (year_end[year] / before - 1) * 100 if before else None
        out.append(YearResult(year, last_row[year].return_pct, change))
    return out


def analyze(
    result: SimResult, asset: Series, fx: Series | None, end: date, *, tax_fx: float
) -> Analysis:
    """v2 지표. 계산 규칙 9-1 ~ 9-5절.

    result는 simulate(asset, fx, params) 또는 simulate_with_rule(...)의 결과이고 end는 params.end다.
    asset은 끝날짜로 자르지 않은 전체 데이터다. 9-3 끝난 달은 2절 매수일처럼 데이터 마지막 날을 본다 (결정 d24).
    tax_fx는 투자 통화 1단위의 원화 값이다 (원화 투자면 1, 달러 투자면 끝날짜 당일 또는 그 이전 마지막
    USDKRW=X 종가, 9-5절).
    엔진은 투자 통화를 모르므로 기본값을 두지 않는다. 0 이하면 ValueError.
    양도세는 원화로 계산해 투자 통화로 돌려준다. 종목 통화가 원화(한국 종목)면 0이다.
    result.fx_excluded(환율 변동 제외, 9-9)면 9-3 월별은 월말 종가만으로 재고(결정 d73) 9-4 환율 효과는 0이다.
    """
    if not (tax_fx > 0 and math.isfinite(tax_fx)):
        raise ValueError(f"tax_fx는 0보다 큰 유한한 값이어야 합니다: {tax_fx}")
    rows, s = result.daily, result.summary
    # 9-1 흔들림
    drawdown = _max_drawdown(rows, _drawdown_pct(rows))
    flags = [_is_underwater(row) for row in rows]
    under = [row.date for row, flag in zip(rows, flags, strict=True) if flag]
    # 9-4 수익 분해. 달러 원가 = 넣은 돈을 매수일 환율로 바꾼 종목 통화 금액의 합 (결정 d26).
    # 소수점 매수면 매수원가(종목)와 같고, 정수 주의 남은 현금도 같은 날 같은 환율로 바꾼 돈이라 포함한다.
    amount = s.invested / s.buys
    dollar_cost = sum(amount / b.fx for b in result.buys)
    asset_value = s.shares * s.eval_price + s.leftover_cash
    # 투자 통화와 종목 통화가 같거나 환율 변동을 뺐으면(9-9) 환율 효과 0, 손익이 모두 주가 효과다
    if fx is None or result.fx_excluded:
        price_effect, fx_effect = s.profit, 0.0
    else:
        price_effect = (asset_value - dollar_cost) * s.eval_fx
        fx_effect = dollar_cost * s.eval_fx - s.invested
    # 9-5 양도세
    taxable = result.currency != "KRW"
    tax = max(0.0, s.profit * tax_fx - TAX_FREE_KRW) * TAX_RATE / tax_fx if taxable else 0.0
    return Analysis(
        max_drawdown=drawdown,
        underwater_days=len(under),
        trading_days=len(rows),
        underwater_pct=len(under) / len(rows) * 100,
        longest_underwater=_longest_run(rows, flags),
        last_underwater=under[-1] if under else None,
        # 9-1 싸게 산 횟수: 산 수량이 0인 매수일(쉰 날, 정수 주로 못 산 날)은 세지 않는다 (결정 d58)
        buys_below_eval_price=sum(1 for b in result.buys if b.qty > 0 and b.price < s.eval_price),
        buys_below_avg_cost=sum(
            1
            for b in result.buys
            if b.qty > 0 and s.avg_cost_asset is not None and b.price < s.avg_cost_asset
        ),
        years=_years(result, asset, end),
        # 환율 변동을 뺐으면 월말 종가만으로 잰 종목 통화 월 수익률 (9-9, 결정 d73)
        months=_months(asset, None if result.fx_excluded else fx, s.first_buy, end),
        price_effect=price_effect,
        fx_effect=fx_effect,
        avg_buy_fx=s.invested / dollar_cost if fx is not None else None,
        tax=tax,
        profit_after_tax=s.profit - tax,
    )


# ---------- v2 전략 (계산 규칙 9-6) ----------

Rule = Literal["none", "ma_dip", "ma_hot", "switch", "lump_sum"]
RULES: tuple[Rule, ...] = ("none", "ma_dip", "ma_hot", "switch", "lump_sum")
RULE_MULTIPLIER: dict[str, tuple[float, float]] = {
    "ma_dip": (2.0, 0.5),  # 종가 < 이평선이면 2, 아니면 0.5
    "ma_hot": (0.5, 1.0),  # 종가 > 이평선 × 1.2면 0.5, 아니면 1
}


@dataclass(frozen=True, slots=True)
class StrategyResult:
    """같은 예산 전략 하나의 결과 (9-6절). 금액은 투자 통화, daily는 그래프용 날마다 평가."""

    rule: Rule
    value: float
    invested: float
    return_pct: float
    xirr_pct: float | None
    avg_cost_asset: float | None
    worst_return_pct: float
    leftover_cash_invest: float
    rule_days: int  # 규칙이 걸린 매수일 수 (이평선 아래·과열·쉰 날)
    daily: list[DailyRow]


def _moving_average(series: Series, day: date, n: int) -> float | None:
    """day까지(그날 포함) n거래일 종가 평균. 시작일 이전 주가도 쓴다. 모자라면 None."""
    i = bisect_right(series.dates, day)
    return sum(series.close[i - n : i]) / n if i >= n else None


def same_exchange(a: Series, b: Series) -> bool:
    """두 종목이 같은 거래소인지. exchange_tz가 둘 다 비어 있지 않고 같을 때만 True (9-6절, 결정 d29)."""
    return a.exchange_tz != "" and a.exchange_tz == b.exchange_tz


def simulate_rule(
    asset: Series, fx: Series | None, ref: Series | None, p: Params, rule: Rule, ma_days: int = 200
) -> StrategyResult:
    """같은 예산 전략. 계산 규칙 9-6절.

    매수일마다 넣는 돈(A)은 기본 적립과 같고, 살 돈만 규칙대로 정한다. 넣고 안 쓴 돈은 현금(종목 통화)으로
    쌓였다가 다음 매수일에 쓰인다. 소수점 매수로 계산한다 (9-6 공식). 일시금은 첫 매수일에 A × 매수 횟수.
    ref는 레버리지 전환의 기준 종목(종가와 이평선을 본다). 두 종목의 exchange_tz가 같으면 매수일의 종가·
    이평선을, 다르거나 하나라도 비어 있으면 매수일보다 앞선 마지막 거래일 기준을 본다 (결정 d29). 같은 날짜의
    기준 종목 종가가 사는 종목 장이 끝난 뒤에 나올 수 있어서다. simulate_with_rule과 같은 계산 루프를 쓴다.
    """
    sim, rule_days = _run_rule(asset, fx, ref, p, rule, ma_days)
    s = sim.summary
    return StrategyResult(
        rule=rule,
        value=s.value,
        invested=s.invested,
        return_pct=s.return_pct,
        xirr_pct=s.xirr_pct,
        avg_cost_asset=s.avg_cost_asset,
        worst_return_pct=s.worst.value,
        leftover_cash_invest=s.leftover_cash * s.eval_fx,
        rule_days=rule_days,
        daily=sim.daily,
    )


def simulate_with_rule(
    asset: Series, fx: Series | None, ref: Series | None, p: Params, rule: Rule, ma_days: int = 200
) -> SimResult:
    """매수 규칙(F-17)으로 산 결과를 simulate와 같은 모양으로 돌려준다. 계산 규칙 9-6절.

    rule은 none·ma_dip·ma_hot·switch이고, lump_sum(전략 비교 전용)이면 ValueError다. 소수점 매수로 계산하고
    p.fractional은 보지 않는다. buys는 매수일마다 한 줄이고, 레버리지 전환에서 쉰 날은 qty 0이다.
    cash는 남은 현금(종목 통화), avg_cost_invest는 None이다 (결정 d39). ref는 switch에서만 쓴다.
    p.include_fx(환율 변동 제외, 9-9)는 simulate와 같다. 남은 현금도 평가금과 같은 환율로 평가한다.
    """
    if rule == "lump_sum":
        raise ValueError("일시금은 매수 규칙으로 쓸 수 없습니다 (전략 비교 전용)")
    return _run_rule(asset, fx, ref, p, rule, ma_days)[0]


def _run_rule(
    asset: Series, fx: Series | None, ref: Series | None, p: Params, rule: Rule, ma_days: int
) -> tuple[SimResult, int]:
    """9-6 계산 루프 하나. simulate_rule·simulate_with_rule이 같이 부른다. int는 rule_days."""
    _check_params(p)
    if rule not in RULES:
        raise ValueError(f"알 수 없는 전략입니다: {rule}")
    if ma_days < 1:
        raise ValueError(f"이평선 기간은 1 이상이어야 합니다: {ma_days}")
    if rule == "switch" and ref is None:
        raise ValueError("레버리지 전환에는 기준 종목이 필요합니다")
    _check_fx_pair(asset, fx, p)
    picked = buy_days(asset.dates, p.start, p.end, p.freq, p.anchor)
    if not picked:
        raise EngineError(f"{asset.symbol}: 기간 안에 매수일이 없습니다")
    buy_set = set(picked)
    on_buy_day = ref is not None and same_exchange(asset, ref)  # 모르면 다른 거래소로 본다
    fx_excluded = fx is not None and not p.include_fx  # 9-9
    keep = 1 - p.fee
    shares = cash = cost = invested = dollar_cost = 0.0
    rule_days = 0
    flows: list[tuple[date, float]] = []
    buys: list[BuyRow] = []
    daily: list[DailyRow] = []
    eval_index = _asof_index(asset.dates, p.end)
    eval_price = asset.close[eval_index]
    end_fx = rate_on(fx, p.end)  # 3절 평가 환율 (끝날짜)
    for i in range(_asof_index(asset.dates, picked[0]), eval_index + 1):
        day, price = asset.dates[i], asset.close[i]
        fx_rate = rate_on(fx, day)
        bought: float | None = None  # 매수일이면 산 수량
        if day in buy_set:
            if rule == "lump_sum":
                put = p.amount * len(picked) if day == picked[0] else 0.0
                spend = put * keep / fx_rate
            else:
                put = p.amount
                unit = put * keep / fx_rate
                cash += unit
                spend = min(cash, unit)  # 기본 적립, 이평선이 모자라면 배수 1
                if rule in RULE_MULTIPLIER:
                    avg = _moving_average(asset, day, ma_days)
                    if avg is not None:
                        hit = price < avg if rule == "ma_dip" else price > avg * 1.2
                        rule_days += hit
                        spend = min(cash, RULE_MULTIPLIER[rule][0 if hit else 1] * unit)
                elif rule == "switch" and ref is not None:
                    # 날짜에 시각이 없으니 "전날 당일 또는 그 이전" = 매수일보다 앞선 마지막 거래일
                    ref_day = day if on_buy_day else day - timedelta(days=1)
                    avg = _moving_average(ref, ref_day, ma_days)
                    if avg is not None:
                        on = ref.close[_asof_index(ref.dates, ref_day)] > avg
                        rule_days += not on
                        spend = cash if on else 0.0
                cash -= spend
            if put:
                invested += put
                dollar_cost += put / fx_rate  # 9-4 달러 원가 (일시금은 첫날 A × 매수 횟수)
                flows.append((day, -put))
            bought = spend / price
            shares += bought
            cost += spend / keep
        value_fx = _value_fx(fx_rate, invested, dollar_cost, fx_excluded)
        value = (shares * price + cash) * value_fx
        return_pct = (value / invested - 1) * 100
        avg_cost_asset = cost / shares if shares > 0 else None
        if bought is not None:
            # 환율 변동을 빼면 그 회차의 매수 환율로 평가한다 (결정 d72)
            lot_fx = fx_rate if fx_excluded else end_fx
            buys.append(
                BuyRow(
                    date=day,
                    price=price,
                    fx=fx_rate,
                    qty=bought,
                    cum_qty=shares,
                    avg_cost_asset=avg_cost_asset,
                    avg_cost_invest=None,  # 같은 예산 규칙은 넣은 돈과 쓴 돈이 달라 정하지 않는다 (결정 d39)
                    invested=invested,
                    cash=cash,
                    return_pct=return_pct,
                    lot_return_pct=_lot_return_pct(
                        bought, price, fx_rate, eval_price * lot_fx, p.fee
                    ),
                )
            )
        daily.append(
            DailyRow(
                date=day,
                price=price,
                fx=value_fx,
                value=value,
                invested=invested,
                return_pct=return_pct,
                avg_cost_asset=avg_cost_asset,
            )
        )
    # 환율 변동을 빼면 끝날까지 넣은 돈(invested, A × 매수 횟수와 같다) ÷ 달러 원가로 평가한다 (9-9)
    eval_fx = _value_fx(end_fx, invested, dollar_cost, fx_excluded)
    value = (shares * eval_price + cash) * eval_fx
    total = p.amount * len(picked)
    flows.append((p.end, value))
    annual_rate = xirr(flows)
    # 마지막 거래일은 평가 환율로 다시 평가한다 (5절 끝, simulate와 같다)
    _revalue_last_day(buys, daily, eval_fx, value, total)
    best = max(daily, key=lambda r: r.return_pct)
    worst = min(daily, key=lambda r: r.return_pct)
    peak = max(daily, key=lambda r: r.value)
    summary = Summary(
        buys=len(picked),
        first_buy=picked[0],
        last_buy=picked[-1],
        invested=total,
        shares=shares,
        leftover_cash=cash,
        avg_cost_asset=cost / shares if shares > 0 else None,
        avg_cost_invest=None,  # 결정 d39
        eval_date=asset.dates[eval_index],
        eval_price=eval_price,
        eval_fx=eval_fx,
        value=value,
        profit=value - total,
        return_pct=(value / total - 1) * 100,
        xirr_pct=None if annual_rate is None else annual_rate * 100,
        best=Extreme(best.date, best.return_pct),
        worst=Extreme(worst.date, worst.return_pct),
        peak_value=Extreme(peak.date, peak.value),
        listed_after_start=asset.dates[0] > p.start,
    )
    result = SimResult(
        symbol=asset.symbol,
        currency=asset.currency,
        summary=summary,
        buys=buys,
        daily=daily,
        fx_excluded=fx_excluded,
    )
    return result, rule_days


@dataclass(frozen=True, slots=True)
class StrategyChartSeries:
    """전략 그래프 하나. value·invested는 투자 통화, return_pct는 %. 날짜축이 같아 빈 값이 없다."""

    value: list[float]
    invested: list[float]
    return_pct: list[float]


@dataclass(frozen=True, slots=True)
class StrategyChart:
    """전략 그래프. dates는 전략의 daily 날짜, total_days는 줄이기 전 날짜 수."""

    dates: list[date]
    series: dict[Rule, StrategyChartSeries]  # 받은 순서
    total_days: int


def build_strategy_chart(
    results: Sequence[StrategyResult], max_points: int = 1000
) -> StrategyChart:
    """전략별 평가금 추이를 그래프용으로 줄인다 (기능 명세 F-07·F-15, 상세 설계 3절).

    같은 asset·fx·Params로 계산한 전략은 daily 날짜가 모두 같아서, build_chart처럼 날짜를 합치거나
    직전 값으로 채우지 않는다. max_points보다 길면 일정 간격으로 줄이되 첫날, 마지막 날, 전략마다
    최고·최저 수익률 날짜(같은 값이면 앞의 날)는 남긴다. 날짜축이 다르거나 같은 전략이 두 번이면 ValueError.
    """
    if not results:
        return StrategyChart(dates=[], series={}, total_days=0)
    rules = [result.rule for result in results]
    if len(set(rules)) != len(rules):
        raise ValueError(f"같은 전략이 두 번 들어 있습니다: {rules}")
    dates = [row.date for row in results[0].daily]
    must = {0, len(dates) - 1}
    for result in results:
        if [row.date for row in result.daily] != dates:
            raise ValueError(f"{result.rule}: 전략마다 날짜축이 같아야 합니다")
        returns = [row.return_pct for row in result.daily]
        must |= {returns.index(max(returns)), returns.index(min(returns))}
    keep = _pick_indices(len(dates), max_points, must)
    return StrategyChart(
        dates=[dates[i] for i in keep],
        series={
            result.rule: StrategyChartSeries(
                value=[result.daily[i].value for i in keep],
                invested=[result.daily[i].invested for i in keep],
                return_pct=[result.daily[i].return_pct for i in keep],
            )
            for result in results
        },
        total_days=len(dates),
    )


# ---------- v2 바꿔 보기 (계산 규칙 9-7) ----------


def anchor_sweep(asset: Series, fx: Series | None, p: Params) -> dict[int, float | None]:
    """매월 기준일을 1~28일과 말일(31)로 바꿨을 때의 평단가(종목 통화). 9-7절.

    주기와 상관없이 매월로 계산한다. 그 기준일로 계산할 수 없으면 그 기준일만 None이다 (결정 d56):
    기간 안에 매수일이 없을 때, 그 기준일로 사는 날 당일이나 그 이전 환율이 없을 때(환율 데이터가 더 늦게
    시작). 정수 주만 살 때 한 주도 사지 못하면 보유 수량이 0이라 평단가가 없어 None이다 (결정 d35).
    시작일이 끝날짜보다 앞서지 않으면 기준일과 상관없는 오류라 그대로 올린다.
    """
    _check_params(p)  # 기준일과 상관없는 오류를 None 29개로 숨기지 않는다
    out: dict[int, float | None] = {}
    for anchor in [*range(1, 29), 31]:
        # 그 기준일로는 매수일이 없거나 그날 환율이 없으면 None. ValueError(계약 위반)는 올린다
        try:
            sim = simulate(asset, fx, replace(p, freq="monthly", anchor=anchor))
        except EngineError:
            out[anchor] = None
            continue
        out[anchor] = sim.summary.avg_cost_asset
    return out


def _sum_in_order(values: Iterable[float]) -> float:
    """0.0에서 앞부터 하나씩 더한 합. simulate의 `합 += 값`과 같은 순서라 비트까지 같다.

    sum()은 Python 3.12부터 float를 보정 합산해서 값이 달라질 수 있어 쓰지 않는다.
    """
    return reduce(add, values, 0.0)


def _whole_shares(nets: Iterable[float], closes: Iterable[float]) -> tuple[float, float]:
    """정수 주로 차례로 산 뒤의 (보유 수량, 남은 현금). simulate의 정수 주 계산과 같은 식·같은 순서다 (4절).

    nets는 매수일마다 수수료를 뺀 종목 통화 금액, closes는 그날 종가다.
    """
    shares = cash = 0.0
    for net, price in zip(nets, closes, strict=True):
        cash += net
        bought = float(math.floor(cash / price + 1e-9))
        cash -= bought * price
        shares += bought
    return shares, cash


def start_sweep(asset: Series, fx: Series | None, p: Params) -> dict[str, float]:
    """시작일을 각 달 1일로 바꿔 끝날짜까지 계산한 수익률. 끝날짜가 든 달의 6개월 전 달까지. 9-7절.

    상장 달보다 앞선 달은 뺀다 (상장 달은 남긴다). 그 달부터 매수일이 없으면 뺀다. 그 밖의 오류(환율 없음 등)는
    그대로 올린다. 매수일은 전체 거래일로 고른 뒤 기간으로 거르므로 각 달의 매수일은 같은 p의 매수일 중
    일부다. 그래서 같은 p로 요청이 계산되면 환율 없음은 나지 않는다.

    값은 달마다 simulate(asset, fx, replace(p, start=그 달 1일)).summary.return_pct와 비트까지 같지만, 달마다
    simulate를 다시 돌리지 않는다 (결정 d33). 뒤 달의 매수일은 첫 달 매수일의 뒷부분이라, 매수일마다의 환율·
    종가·수수료를 뺀 금액·산 수량은 한 번만 구한다. 달마다 그 달 첫 매수일부터 simulate와 같은 식을 같은
    순서(0.0에서 앞부터)로 더한다. 투자금은 A를 차례로 더한 값이라 매수 횟수로 정해진다. XIRR·날마다 행은
    수익률에 쓰지 않아 만들지 않는다. 오류는 첫 달을 simulate할 때와 같은 순서로 낸다. 뒤 달의 매수일과
    평가일은 첫 달 것 안에 있어 새 오류가 나지 않는다.
    """
    listed = asset.dates[0].year * 12 + asset.dates[0].month - 1
    first_index = max(p.start.year * 12 + p.start.month - 1, listed)
    last = p.end.year * 12 + p.end.month - 1 - 6
    firsts = [date(index // 12, index % 12 + 1, 1) for index in range(first_index, last + 1)]
    firsts = [first for first in firsts if first >= p.start]
    if not firsts:
        return {}
    picked = buy_days(asset.dates, firsts[0], p.end, p.freq, p.anchor)
    if not picked:
        return {}
    # 첫 달 simulate의 검사 순서: 금액·수수료, 통화·환율 짝, 끝날짜 환율, 첫 매수일 환율
    _check_params(replace(p, start=firsts[0]))
    _check_fx_pair(asset, fx, p)
    end_fx = rate_on(fx, p.end)
    rates = [rate_on(fx, day) for day in picked]
    closes = [asset.close[bisect_left(asset.dates, day)] for day in picked]
    eval_price = asset.close[_asof_index(asset.dates, p.end)]
    fx_excluded = fx is not None and not p.include_fx  # 9-9
    nets = [p.amount * (1 - p.fee) / rate for rate in rates]  # 수수료를 뺀 종목 통화 금액
    bought = [net / price for net, price in zip(nets, closes, strict=True)]  # 소수점 매수일 때만
    costs = [p.amount / rate for rate in rates]  # 9-4 달러 원가 (9-9 평가 환율에만 쓴다)
    invested_after = list(accumulate(repeat(p.amount, len(picked)), initial=0.0))  # n번 산 뒤
    out: dict[str, float] = {}
    for first in firsts:
        k = bisect_left(picked, first)  # 그 달 첫 매수일
        if k == len(picked):
            continue  # 그 달부터 매수일이 없다
        if p.fractional:
            shares, cash = _sum_in_order(islice(bought, k, None)), 0.0
        else:
            shares, cash = _whole_shares(islice(nets, k, None), islice(closes, k, None))
        invested = invested_after[len(picked) - k]
        dollar_cost = _sum_in_order(islice(costs, k, None)) if fx_excluded else 0.0
        value = (shares * eval_price + cash) * _value_fx(end_fx, invested, dollar_cost, fx_excluded)
        out[f"{first:%Y-%m}"] = (value / invested - 1) * 100
    return out


# ---------- v2 데이터 점검 (계산 규칙 8절) ----------

# 레버리지·인버스 짝 표 (8-2): 종목 → (기초 ETF, 배수). 인버스는 배수가 음수다
LEVERAGED_PAIRS: Mapping[str, tuple[str, int]] = {
    # QQQ
    "QLD": ("QQQ", 2),
    "TQQQ": ("QQQ", 3),
    "PSQ": ("QQQ", -1),
    "QID": ("QQQ", -2),
    "SQQQ": ("QQQ", -3),
    # SPY
    "SSO": ("SPY", 2),
    "UPRO": ("SPY", 3),
    "SPXL": ("SPY", 3),
    "SH": ("SPY", -1),
    "SDS": ("SPY", -2),
    "SPXU": ("SPY", -3),
    "SPXS": ("SPY", -3),
    # SOXX
    "SOXL": ("SOXX", 3),
    "SOXS": ("SOXX", -3),
    # XLK
    "TECL": ("XLK", 3),
    "TECS": ("XLK", -3),
    # 069500.KS (KODEX 200)
    "122630.KS": ("069500.KS", 2),
    "114800.KS": ("069500.KS", -1),
    "252670.KS": ("069500.KS", -2),
}

_BIG_MOVE_PCT = 5.0  # 큰 등락: |배수| × 5% 이상
_MATCH_PP = 3.0  # 기초 ETF × 배수와 이 %p 이하로 다르면 맞는다
_SPLIT_TOLERANCE = 0.05  # |비율 ÷ 목표 − 1| ≤ 0.05
_SPLIT_RATIOS = range(2, 21)  # k = 2~20
_GAP_WEEKDAYS = 5  # 평일이 이보다 많이 비면 빈 구간
_FLAT_DAYS = 6  # 같은 종가가 이 거래일 이상 이어지면 같은 값

DayKind = Literal["split", "mismatch", "cross_check"]
RangeKind = Literal["gap", "flat"]

# 같은 종목·날짜에서 정렬 순서 (8-4)
_KIND_RANK: Mapping[str, int] = {"split": 0, "mismatch": 1, "gap": 2, "flat": 3, "cross_check": 4}


@dataclass(frozen=True, slots=True)
class DayCheck:
    """하루 항목 (8-3). pct는 하루 등락(%)이다.

    split은 자기 앞 거래일 기준, mismatch·cross_check는 기초 ETF와의 교집합 앞 날 기준이다 (8-1).
    base·leverage·expected_pct·diff_pp는 기초 ETF와 맞춰 봤을 때만 있다. diff_pp는 0 이상이다.
    """

    kind: DayKind
    symbol: str
    date: date
    pct: float
    split: str | None = None
    base: str | None = None
    leverage: int | None = None
    expected_pct: float | None = None
    diff_pp: float | None = None


@dataclass(frozen=True, slots=True)
class RangeCheck:
    """구간 항목 (8-3).

    gap: start·end는 빈 구간 앞 거래일과 뒤 거래일, days는 그사이 빈 평일 수(양 끝 뺌).
    flat: start·end는 같은 값의 첫·마지막 거래일, days는 거래일 수(양 끝 포함), price는 그 종가.
    """

    kind: RangeKind
    symbol: str
    start: date
    end: date
    days: int
    price: float | None = None


@dataclass(frozen=True, slots=True)
class BaseMissing:
    """짝 표 종목을 기초 ETF와 맞춰 보지 못함 (8-3).

    through는 기초 ETF의 마지막 날(구간 끝보다 먼저 끝남)이고, 아예 받지 못했으면 None이다.
    """

    symbol: str
    base: str
    through: date | None


CheckItem = DayCheck | RangeCheck | BaseMissing


@dataclass(frozen=True, slots=True)
class DataCheck:
    """데이터 점검 결과 (계산 규칙 8절).

    items는 8-4 순서다. moves는 교차 확인이 있는 날짜마다 그날 거래한 대상 종목의 자기 등락(%)이고,
    키는 최근 날짜부터, 안쪽은 assets 순서로 넣는다. 값은 반올림하지 않는다.
    """

    items: list[CheckItem]
    moves: dict[date, dict[str, float]]


def _window(series: Series, start: date, end: date) -> tuple[int, int]:
    """점검 구간 [lo, hi]의 위치 (8-1). hi는 평가에 쓴 마지막 거래일(simulate와 같은 _asof_index)."""
    return bisect_left(series.dates, start), _asof_index(series.dates, end)


def _change_pct(today: float, before: float) -> float:
    return (today / before - 1) * 100


def _split_label(ratio: float) -> str | None:
    """하루 가격 비율이 분할(1/k → "k:1")이나 병합(k → "1:k") 비율과 ±5% 안이면 그 표기 (8-3).

    여러 k에 걸리면 차이가 가장 작은 k, 같으면 작은 k다 (k ≥ 10부터 이웃 창이 겹친다).
    """
    if ratio <= 0:
        return None
    best: tuple[float, str] | None = None
    for k in _SPLIT_RATIOS:
        for target, label in ((1 / k, f"{k}:1"), (float(k), f"1:{k}")):
            err = abs(ratio / target - 1)
            if err <= _SPLIT_TOLERANCE and (best is None or err < best[0]):
                best = (err, label)
    return None if best is None else best[1]


def _paired_moves(
    asset: Series, base: Series, base_index: Mapping[date, int], lo: int, hi: int
) -> dict[date, tuple[float, float]]:
    """맞춘 등락 (8-1): 두 종목 모두 있는 날만 이어 놓고 교집합의 앞 날 기준 (종목 %, 기초 ETF %).

    구간 [lo, hi] 안의 날만 담는다. 앞 교집합 날은 시작일 앞이어도 쓴다.
    """
    out: dict[date, tuple[float, float]] = {}
    prev: tuple[float, float] | None = None
    for i in range(hi + 1):
        j = base_index.get(asset.dates[i])
        if j is None:
            continue
        cur = (asset.close[i], base.close[j])
        if prev is not None and i >= lo and prev[0] > 0 and prev[1] > 0:
            out[asset.dates[i]] = (_change_pct(cur[0], prev[0]), _change_pct(cur[1], prev[1]))
        prev = cur
    return out


def _day_item(
    symbol: str,
    day: date,
    own_pct: float,
    split: str | None,
    pair: tuple[str, int] | None,
    matched: tuple[float, float] | None,
) -> DayCheck | None:
    """한 종목·한 날짜의 항목 하나 (8-3). 분할이 어긋남보다 먼저이고, 기초 ETF와 맞으면 분할에서 뺀다."""
    if pair is not None and matched is not None:
        code, leverage = pair
        pct, base_pct = matched
        expected = leverage * base_pct
        diff = abs(pct - expected)
        if diff <= _MATCH_PP:
            if abs(pct) >= abs(leverage) * _BIG_MOVE_PCT:
                return DayCheck(
                    "cross_check", symbol, day, pct, None, code, leverage, expected, diff
                )
            return None
        if split is not None:
            return DayCheck("split", symbol, day, own_pct, split, code, leverage, expected, diff)
        return DayCheck("mismatch", symbol, day, pct, None, code, leverage, expected, diff)
    if split is not None:
        return DayCheck("split", symbol, day, own_pct, split)
    return None


def _weekdays_between(a: date, b: date) -> int:
    """a와 b 사이(양 끝 뺌)의 월~금 수."""
    count = 0
    day = a + timedelta(days=1)
    while day < b:
        if day.weekday() < 5:
            count += 1
        day += timedelta(days=1)
    return count


def _gaps(series: Series, lo: int, hi: int) -> list[RangeCheck]:
    """빈 구간 (8-3): 이어진 두 거래일 사이에 평일이 5일 넘게 빔. 뒤 거래일이 구간 안이면 넣는다."""
    out: list[RangeCheck] = []
    for i in range(max(lo, 1), hi + 1):
        before, after = series.dates[i - 1], series.dates[i]
        empty = _weekdays_between(before, after)
        if empty > _GAP_WEEKDAYS:
            out.append(RangeCheck("gap", series.symbol, before, after, empty))
    return out


def _flats(series: Series, lo: int, hi: int) -> list[RangeCheck]:
    """같은 값 (8-3): 구간 안에서 종가가 ==로 같은 날이 6거래일 이상 이어짐."""
    out: list[RangeCheck] = []
    run_start = lo
    for i in range(lo + 1, hi + 2):
        if i <= hi and series.close[i] == series.close[run_start]:
            continue
        length = i - run_start
        if length >= _FLAT_DAYS:
            out.append(
                RangeCheck(
                    "flat",
                    series.symbol,
                    series.dates[run_start],
                    series.dates[i - 1],
                    length,
                    series.close[run_start],
                )
            )
        run_start = i
    return out


def _base_missing(
    symbol: str, code: str, base: Series | None, last_day: date
) -> BaseMissing | None:
    """기초 ETF가 없거나 구간 끝보다 먼저 끝나면 맞춰 보지 못함 (8-3)."""
    if base is None or not base.dates:
        return BaseMissing(symbol, code, None)
    if base.dates[-1] < last_day:
        return BaseMissing(symbol, code, base.dates[-1])
    return None


def _sort_key(item: CheckItem, rank: Mapping[str, int]) -> tuple[int, int, int, int]:
    """8-4 순서: 의심 → 맞춰 보지 못함 → 교차 확인. 최근 날짜부터, 같은 날짜는 종목 순서."""
    if isinstance(item, BaseMissing):
        return (1, 0, rank[item.symbol], 0)
    day = item.date if isinstance(item, DayCheck) else item.end
    group = 2 if item.kind == "cross_check" else 0
    return (group, -day.toordinal(), rank[item.symbol], _KIND_RANK[item.kind])


def check_data(
    assets: Sequence[Series], bases: Mapping[str, Series], start: date, end: date
) -> DataCheck:
    """받은 주가 점검. 계산 규칙 8절 (F-22).

    assets는 계산한 요청 종목(결과 순서, 자르지 않은 전체)이고, bases는 받은 기초 ETF(코드 → 자르지 않은
    Series)다. 요청 종목이 기초 ETF면 같은 Series를 넣는다. 구간은 start ~ 그 종목 평가에 쓴 마지막
    거래일(end 당일 또는 그 이전)이다. 같은 symbol이 두 번이면 ValueError. 입력은 바꾸지 않는다.
    """
    symbols = [asset.symbol for asset in assets]
    dup = next((s for i, s in enumerate(symbols) if s in symbols[:i]), None)
    if dup is not None:
        raise ValueError(f"같은 종목이 두 번 들어왔습니다: {dup}")
    rank = {symbol: i for i, symbol in enumerate(symbols)}
    base_indexes: dict[str, dict[date, int]] = {}
    windows: dict[str, tuple[int, int]] = {}
    items: list[CheckItem] = []

    for asset in assets:
        lo, hi = _window(asset, start, end)
        if hi < lo:
            continue
        windows[asset.symbol] = (lo, hi)
        pair = LEVERAGED_PAIRS.get(asset.symbol)
        paired: dict[date, tuple[float, float]] = {}
        if pair is not None:
            code = pair[0]
            base = bases.get(code)
            missing = _base_missing(asset.symbol, code, base, asset.dates[hi])
            if missing is not None:
                items.append(missing)
            if base is not None and base.dates:
                if code not in base_indexes:
                    base_indexes[code] = {day: j for j, day in enumerate(base.dates)}
                paired = _paired_moves(asset, base, base_indexes[code], lo, hi)
        for i in range(max(lo, 1), hi + 1):
            before = asset.close[i - 1]
            if before <= 0:
                continue
            day = asset.dates[i]
            ratio = asset.close[i] / before
            item = _day_item(
                asset.symbol, day, (ratio - 1) * 100, _split_label(ratio), pair, paired.get(day)
            )
            if item is not None:
                items.append(item)
        items.extend(_gaps(asset, lo, hi))
        items.extend(_flats(asset, lo, hi))

    items.sort(key=lambda item: _sort_key(item, rank))

    cross_days = sorted(
        {item.date for item in items if isinstance(item, DayCheck) and item.kind == "cross_check"},
        reverse=True,
    )
    moves: dict[date, dict[str, float]] = {}
    for day in cross_days:
        row: dict[str, float] = {}
        for asset in assets:
            if asset.symbol not in windows:
                continue
            lo, hi = windows[asset.symbol]
            i = bisect_left(asset.dates, day)
            if max(lo, 1) <= i <= hi and asset.dates[i] == day and asset.close[i - 1] > 0:
                row[asset.symbol] = _change_pct(asset.close[i], asset.close[i - 1])
        moves[day] = row
    return DataCheck(items, moves)
