"""계산 엔진(src/engine.py)을 기준값과 계산 규칙으로 확인한다. 네트워크 없이 fixture만 쓴다."""

import ast
import math
import re
import sys
from bisect import bisect_left, bisect_right
from collections.abc import Callable, Collection, Sequence
from dataclasses import replace
from datetime import date, timedelta
from pathlib import Path
from typing import Any, NamedTuple

import pytest

from src import engine
from src.engine import (
    Analysis,
    EngineError,
    Params,
    Series,
    StrategyResult,
    analyze,
    anchor_sweep,
    build_chart,
    buy_days,
    simulate,
    simulate_rule,
    start_sweep,
    xirr,
)
from tests.helpers import (
    CASE_IDS,
    LATE_FX_FIRST_DAY,
    LATE_FX_NULL_ANCHORS,
    MONTH_END_CASES,
    load_expected,
    load_series,
)

EXPECTED = load_expected()
START = date.fromisoformat(EXPECTED["period"][0])
END = date.fromisoformat(EXPECTED["period"][1])

# 계산 규칙 7절 허용 오차: 평단가 ±0.01, 수량 ±0.0001, 금액 ±1원, 수익률 ±0.01%p
TOLERANCE = {
    "invested": 1.0,
    "shares": 1e-4,
    "leftover_cash_asset": 0.01,
    "avg_cost_asset": 0.01,
    "avg_cost_invest": 0.01,
    "eval_price": 1e-4,
    "eval_fx": 1e-4,
    "value": 1.0,
    "return_pct": 0.01,
    "xirr_pct": 0.01,
}

CASES = [(case, symbol) for case in EXPECTED["cases"] for symbol in case["results"]]


def _params(case: dict[str, Any], **changes: Any) -> Params:
    values: dict[str, Any] = {
        "start": START,
        "end": END,
        "freq": case["freq"],
        "anchor": case["anchor"],
        "amount": float(case["amount"]),
        "currency": case["invest_currency"],
        "fractional": case["fractional"],
        "fee": case["fee"],
    }
    values.update(changes)
    return Params(**values)


def _run(symbol: str, params: Params) -> Any:
    asset = load_series(symbol)
    fx = (
        None
        if asset.currency == params.currency
        else load_series(f"{asset.currency}{params.currency}=X")
    )
    return simulate(asset, fx, params)


def _weekdays(first: date, last: date, holidays: frozenset[date] = frozenset()) -> list[date]:
    days = []
    day = first
    while day <= last:
        if day.weekday() < 5 and day not in holidays:
            days.append(day)
        day += timedelta(days=1)
    return days


# ---------- 기준값 ----------


@pytest.mark.parametrize(
    ("case", "symbol"), CASES, ids=[f"{CASE_IDS[c['name']]}-{s}" for c, s in CASES]
)
def test_simulate_matches_expected_json(case: dict[str, Any], symbol: str) -> None:
    expected = case["results"][symbol]
    summary = _run(symbol, _params(case)).summary
    assert summary.buys == expected["buys"]
    assert summary.first_buy.isoformat() == expected["first_buy"]
    assert summary.last_buy.isoformat() == expected["last_buy"]
    actual = {
        "invested": summary.invested,
        "shares": summary.shares,
        "leftover_cash_asset": summary.leftover_cash,
        "avg_cost_asset": summary.avg_cost_asset,
        "avg_cost_invest": summary.avg_cost_invest,
        "eval_price": summary.eval_price,
        "eval_fx": summary.eval_fx,
        "value": summary.value,
        "return_pct": summary.return_pct,
        "xirr_pct": summary.xirr_pct,
    }
    for field, tolerance in TOLERANCE.items():
        assert actual[field] == pytest.approx(expected[field], abs=tolerance), field


def test_simulate_qld_monthly_daily_rows_cover_first_buy_to_last_trading_day() -> None:
    result = _run("QLD", _params(EXPECTED["cases"][0]))
    assert result.daily[0].date == result.summary.first_buy
    assert result.daily[-1].date == date(2026, 11, 23)
    assert result.daily[-1].invested == pytest.approx(120_000_000)
    assert len(result.buys) == 60
    assert result.buys[-1].cum_qty == pytest.approx(result.summary.shares)


def test_simulate_qld_monthly_extremes_match_design_example() -> None:
    """상세 설계 4절 응답 예시의 최고·최저 수익률과 평가금 최고점."""
    summary = _run("QLD", _params(EXPECTED["cases"][0])).summary
    assert summary.best.date == date(2026, 6, 2)
    assert summary.best.value == pytest.approx(211.6, abs=0.05)
    assert summary.worst.date == date(2022, 6, 16)
    assert summary.worst.value == pytest.approx(-39.4, abs=0.05)
    assert summary.peak_value.date == date(2026, 6, 2)
    assert summary.peak_value.value == pytest.approx(342_707_723, abs=1)


def test_simulate_last_daily_row_matches_summary_value() -> None:
    result = _run("QLD", _params(EXPECTED["cases"][0]))
    assert result.daily[-1].value == pytest.approx(result.summary.value)
    assert result.daily[-1].fx == pytest.approx(result.summary.eval_fx)


def test_simulate_few_days_period_has_no_xirr() -> None:
    """며칠짜리 기간은 연환산 해가 +10,000%를 넘어 계산 불가다 (계산 규칙 5절)."""
    params = _params(EXPECTED["cases"][4], start=date(2025, 11, 21), end=date(2025, 11, 24))
    assert _run("QLD", params).summary.xirr_pct is None


def test_simulate_same_currency_uses_fx_one() -> None:
    case = next(c for c in EXPECTED["cases"] if c["invest_currency"] == "USD")
    result = _run("QQQ", _params(case))
    assert result.summary.eval_fx == 1.0
    assert all(row.fx == 1.0 for row in result.buys)


def test_simulate_without_buy_days_in_period_raises_engine_error() -> None:
    case = EXPECTED["cases"][0]
    params = _params(case, start=date(2030, 1, 1), end=date(2030, 2, 1))
    with pytest.raises(EngineError, match="매수일"):
        _run("QLD", params)


def test_simulate_listed_after_start_is_flagged() -> None:
    days = _weekdays(date(2024, 1, 2), date(2024, 6, 28))
    asset = Series("NEW", "KRW", days, [100.0] * len(days))
    params = Params(date(2023, 1, 1), date(2024, 6, 28), "monthly", 1, 1_000_000.0, "KRW")
    summary = simulate(asset, None, params).summary
    assert summary.listed_after_start is True
    assert summary.first_buy == date(2024, 1, 2)


def test_simulate_listed_before_start_is_not_flagged() -> None:
    assert _run("QLD", _params(EXPECTED["cases"][0])).summary.listed_after_start is False


def test_simulate_fx_starting_after_first_buy_raises_engine_error() -> None:
    days = _weekdays(date(2024, 1, 1), date(2024, 3, 29), frozenset({date(2024, 1, 1)}))
    asset = Series("US", "USD", days, [10.0] * len(days))
    fx_days = [d for d in days if d >= date(2024, 2, 1)]
    fx = Series("USDKRW=X", "KRW", fx_days, [1300.0] * len(fx_days))
    params = Params(date(2024, 1, 1), date(2024, 3, 29), "monthly", 1, 100_000.0, "KRW")
    with pytest.raises(EngineError, match="환율"):
        simulate(asset, fx, params)


@pytest.mark.parametrize(
    "with_fx", [True, False], ids=["fx-for-same-currency", "no-fx-for-other-currency"]
)
def test_simulate_rejects_fx_mismatching_currencies(with_fx: bool) -> None:
    days = _weekdays(date(2024, 1, 1), date(2024, 3, 29))
    currency = "KRW" if with_fx else "USD"
    asset = Series("X", currency, days, [10.0] * len(days))
    fx = Series("USDKRW=X", "KRW", days, [1300.0] * len(days)) if with_fx else None
    params = Params(date(2024, 1, 1), date(2024, 3, 29), "monthly", 1, 100_000.0, "KRW")
    with pytest.raises(ValueError, match="환율"):
        simulate(asset, fx, params)


def test_simulate_rejects_non_positive_amount() -> None:
    days = _weekdays(date(2024, 1, 2), date(2024, 3, 29))
    asset = Series("X", "KRW", days, [100.0] * len(days))
    with pytest.raises(ValueError, match="금액"):
        simulate(
            asset, None, Params(date(2024, 1, 1), date(2024, 3, 29), "daily", None, 0.0, "KRW")
        )


def test_simulate_whole_shares_keeps_cash_until_one_share_is_affordable() -> None:
    days = _weekdays(date(2024, 1, 1), date(2024, 3, 29), frozenset({date(2024, 1, 1)}))
    asset = Series("BIG", "KRW", days, [250.0] * len(days))
    params = Params(
        date(2024, 1, 1), date(2024, 3, 29), "monthly", 1, 100.0, "KRW", fractional=False
    )
    result = simulate(asset, None, params)
    assert [row.qty for row in result.buys] == [0, 0, 1]
    assert result.buys[0].avg_cost_asset is None
    assert result.summary.leftover_cash == pytest.approx(50.0)
    assert result.summary.value == pytest.approx(300.0)


# ---------- 매수일 (계산 규칙 2절) ----------


def test_buy_days_monthly_start_mid_month_skips_that_month() -> None:
    days = _weekdays(date(2024, 1, 1), date(2024, 3, 31), frozenset({date(2024, 1, 1)}))
    assert buy_days(days, date(2024, 1, 15), date(2024, 3, 31), "monthly", 1) == [
        date(2024, 2, 1),
        date(2024, 3, 1),
    ]


def test_buy_days_monthly_31_in_30_day_month_uses_last_trading_day() -> None:
    days = _weekdays(date(2024, 4, 1), date(2024, 5, 31))
    assert buy_days(days, date(2024, 4, 1), date(2024, 5, 31), "monthly", 31) == [
        date(2024, 4, 30),
        date(2024, 5, 31),
    ]


def test_buy_days_monthly_anchor_after_last_trading_day_stays_in_month() -> None:
    # 2024-08-31은 토요일. 다음 거래일(9/3)은 다음 달이라 8월 마지막 거래일(8/30)에 산다
    days = _weekdays(date(2024, 8, 1), date(2024, 9, 30), frozenset({date(2024, 9, 2)}))
    assert buy_days(days, date(2024, 8, 1), date(2024, 9, 30), "monthly", 31) == [
        date(2024, 8, 30),
        date(2024, 9, 30),
    ]


def test_buy_days_weekly_friday_holiday_uses_last_trading_day_of_week() -> None:
    days = _weekdays(date(2024, 3, 25), date(2024, 4, 5), frozenset({date(2024, 3, 29)}))
    assert buy_days(days, date(2024, 3, 25), date(2024, 4, 5), "weekly", 4) == [
        date(2024, 3, 28),
        date(2024, 4, 5),
    ]


def test_buy_days_weekly_monday_holiday_uses_next_trading_day() -> None:
    days = _weekdays(date(2024, 5, 27), date(2024, 5, 31), frozenset({date(2024, 5, 27)}))
    assert buy_days(days, date(2024, 5, 27), date(2024, 5, 31), "weekly", 0) == [date(2024, 5, 28)]


def test_buy_days_monthly_unfinished_month_does_not_buy_early() -> None:
    # 데이터가 2/23(금)에 끝났다. 2월 25일 이후 거래일은 아직 안 왔으니 2월에는 사지 않는다
    days = _weekdays(date(2024, 1, 1), date(2024, 2, 23), frozenset({date(2024, 1, 1)}))
    assert buy_days(days, date(2024, 1, 1), date(2024, 2, 24), "monthly", 25) == [date(2024, 1, 25)]


def test_buy_days_weekly_unfinished_week_does_not_buy_early() -> None:
    days = _weekdays(date(2024, 3, 18), date(2024, 3, 25))  # 3/25(월)에서 끝
    assert buy_days(days, date(2024, 3, 18), date(2024, 3, 26), "weekly", 4) == [date(2024, 3, 22)]


def test_buy_days_daily_returns_every_trading_day_in_period() -> None:
    days = _weekdays(date(2024, 1, 1), date(2024, 1, 31))
    assert buy_days(days, date(2024, 1, 10), date(2024, 1, 12), "daily", None) == [
        date(2024, 1, 10),
        date(2024, 1, 11),
        date(2024, 1, 12),
    ]


@pytest.mark.parametrize(
    ("freq", "anchor"),
    [("monthly", 0), ("monthly", 32), ("monthly", None), ("weekly", 5), ("weekly", -1)],
    ids=["monthly-0", "monthly-32", "monthly-none", "weekly-5", "weekly-negative"],
)
def test_buy_days_rejects_anchor_out_of_range(freq: str, anchor: int | None) -> None:
    days = _weekdays(date(2024, 1, 1), date(2024, 1, 31))
    with pytest.raises(ValueError, match="기준"):
        buy_days(days, date(2024, 1, 1), date(2024, 1, 31), freq, anchor)  # type: ignore[arg-type]


# ---------- XIRR ----------


def test_xirr_ten_percent_after_one_year() -> None:
    flows = [(date(2023, 1, 1), -100.0), (date(2024, 1, 1), 110.0)]
    rate = xirr(flows)
    assert rate is not None
    assert rate == pytest.approx(0.10, abs=1e-9)


def test_xirr_above_ten_thousand_percent_returns_none() -> None:
    assert xirr([(date(2024, 1, 1), -100.0), (date(2024, 1, 2), 105.0)]) is None


def test_xirr_without_sign_change_returns_none() -> None:
    assert xirr([(date(2023, 1, 1), -100.0), (date(2024, 1, 1), -10.0)]) is None


def test_xirr_total_loss_returns_none() -> None:
    assert xirr([(date(2023, 1, 1), -100.0), (date(2024, 1, 1), 0.0)]) is None


def test_xirr_falls_back_to_bisection_when_newton_jumps_out() -> None:
    # 뉴턴법 첫 걸음이 −99.99% 아래로 튀어 이분법으로 푼다. 값은 이분법 결과를 적어 둔 것
    rate = xirr([(date(2014, 1, 1), -100.0), (date(2024, 1, 1), 1.0)])
    assert rate is not None
    assert rate == pytest.approx(-0.368883508, abs=1e-6)


# ---------- 그래프 날짜축 ----------


def test_build_chart_merges_dates_and_fills_missing_days() -> None:
    a_days = [date(2024, 1, 2), date(2024, 1, 3), date(2024, 1, 4)]
    b_days = [date(2024, 1, 3), date(2024, 1, 5)]
    params = Params(date(2024, 1, 1), date(2024, 1, 5), "daily", None, 100.0, "KRW")
    a = simulate(Series("A", "KRW", a_days, [10.0, 11.0, 12.0]), None, params)
    b = simulate(Series("B", "KRW", b_days, [20.0, 25.0]), None, params)
    chart = build_chart({"A": a, "B": b})
    assert chart.dates == [date(2024, 1, d) for d in (2, 3, 4, 5)]
    assert chart.series["B"].price == [None, 20.0, 20.0, 25.0]
    assert chart.series["A"].price == [10.0, 11.0, 12.0, 12.0]
    assert chart.series["A"].invested[-1] == pytest.approx(300.0)
    assert chart.total_days == 4


def test_build_chart_downsampling_keeps_first_last_and_extremes() -> None:
    result = _run("QLD", _params(EXPECTED["cases"][4]))  # 매일 매수, 거래일 1,254개
    chart = build_chart({"QLD": result}, max_points=100)
    assert len(chart.dates) <= 100
    assert chart.total_days == len(result.daily)
    for must in (
        result.daily[0].date,
        result.daily[-1].date,
        result.summary.best.date,
        result.summary.worst.date,
    ):
        assert must in chart.dates


# ---------- v2 분석: 계산 규칙 9-1 ~ 9-5 ----------

V2 = EXPECTED["v2"]
CASE_IDS_LIST = [CASE_IDS[case["name"]] for case in EXPECTED["cases"]]


def _v2_params(**changes: Any) -> Params:
    start, end = (date.fromisoformat(d) for d in V2["period"])
    params = Params(start, end, "monthly", V2["anchor"], float(V2["amount"]), V2["invest_currency"])
    return replace(params, **changes)


def _analyze(symbol: str, params: Params) -> Analysis:
    asset = load_series(symbol)
    fx = (
        None
        if asset.currency == params.currency
        else load_series(f"{asset.currency}{params.currency}=X")
    )
    return analyze(simulate(asset, fx, params), asset, fx, params.end, tax_fx=1.0)


def test_analyze_drawdown_and_underwater_match_v2_reference() -> None:
    a, m = _analyze("QLD", _v2_params()), V2["metrics"]
    assert a.max_drawdown is not None
    assert a.max_drawdown.date == date.fromisoformat(m["max_drawdown"]["date"])
    assert a.max_drawdown.value == pytest.approx(m["max_drawdown"]["pct"], abs=0.01)
    assert (a.underwater_days, a.trading_days) == (m["underwater_days"], m["trading_days"])
    assert a.underwater_pct == pytest.approx(m["underwater_pct"], abs=0.01)
    assert a.longest_underwater is not None
    longest = m["longest_underwater"]
    assert a.longest_underwater.days == longest["days"]
    assert a.longest_underwater.start.isoformat() == longest["start"]
    assert a.longest_underwater.recovered is not None
    assert a.longest_underwater.recovered.isoformat() == longest["recovered"]
    assert a.last_underwater == date.fromisoformat(m["last_underwater"])
    assert a.buys_below_eval_price == m["buys_below_eval_price"]
    assert a.buys_below_avg_cost == m["buys_below_avg_cost"]


def test_analyze_years_and_months_match_v2_reference() -> None:
    a, m = _analyze("QLD", _v2_params()), V2["metrics"]
    years = {str(y.year): y for y in a.years}
    assert list(years) == list(m["years"])
    for year, want in m["years"].items():
        assert years[year].return_pct == pytest.approx(want["return_pct"], abs=0.01)
        if want["price_change_pct"] is None:
            assert years[year].price_change_pct is None
        else:
            assert years[year].price_change_pct == pytest.approx(want["price_change_pct"], abs=0.01)
    assert len(a.months) == m["months"]["count"]
    assert sum(1 for x in a.months if x.return_pct > 0) == m["months"]["up"]
    best = max(a.months, key=lambda x: x.return_pct)
    worst = min(a.months, key=lambda x: x.return_pct)
    assert (best.month, worst.month) == (
        m["months"]["best"]["month"],
        m["months"]["worst"]["month"],
    )
    assert best.return_pct == pytest.approx(m["months"]["best"]["return_pct"], abs=0.01)
    assert worst.return_pct == pytest.approx(m["months"]["worst"]["return_pct"], abs=0.01)


def test_analyze_profit_split_and_tax_match_v2_reference() -> None:
    a, m = _analyze("QLD", _v2_params()), V2["metrics"]
    assert a.price_effect == pytest.approx(m["price_effect"], abs=1)
    assert a.fx_effect == pytest.approx(m["fx_effect"], abs=1)
    assert a.price_effect + a.fx_effect == pytest.approx(m["profit"], abs=1)
    assert a.avg_buy_fx == pytest.approx(m["avg_buy_fx"], abs=0.01)
    assert a.tax == pytest.approx(m["tax"], abs=1)
    assert a.profit_after_tax == pytest.approx(m["profit_after_tax"], abs=1)


def test_analyze_korean_stock_has_no_fx_effect_and_no_tax() -> None:
    a = _analyze("005930.KS", _v2_params())
    assert a.fx_effect == 0
    assert a.avg_buy_fx is None
    assert a.tax == 0
    assert a.price_effect == pytest.approx(a.profit_after_tax, abs=1e-6)


def test_analyze_dollar_investment_tax_uses_given_won_rate() -> None:
    """9-5: 달러 투자면 손익을 원화로 바꿔 세금을 계산하고 다시 달러로. 손익 $10,000, 1달러 1,000원이면
    (1,000만원 − 250만원) × 22% = 165만원 = $1,650."""
    dates = [date(2024, 1, 1), date(2024, 1, 2)]
    asset = Series(
        "USX", "USD", dates, [100.0, 1100.0]
    )  # 10주 + 1000/1100주 → 평가 12,000, 투자 2,000
    params = Params(dates[0], dates[1], "daily", None, 1000.0, "USD")
    result = simulate(asset, None, params)
    assert result.summary.profit == pytest.approx(10_000)
    a = analyze(result, asset, None, params.end, tax_fx=1000.0)
    assert a.tax == pytest.approx(1650.0)
    assert a.profit_after_tax == pytest.approx(8350.0)
    assert a.fx_effect == 0


@pytest.mark.parametrize("tax_fx", [0.0, -1.0, float("inf")], ids=["zero", "negative", "inf"])
def test_analyze_non_positive_tax_fx_raises_value_error(tax_fx: float) -> None:
    asset = _rising()
    params = Params(date(2024, 1, 1), date(2024, 1, 10), "daily", None, 1000.0, "KRW")
    with pytest.raises(ValueError, match="tax_fx"):
        analyze(simulate(asset, None, params), asset, None, params.end, tax_fx=tax_fx)


def test_analyze_whole_shares_fx_effect_is_same_across_symbols() -> None:
    """9-4 셋째 줄: 같은 날 같은 원화를 바꾸면 환율 효과는 종목이 달라도 같다 (정수 주의 남은 현금 포함).
    소수점 매수의 환율 효과(−746,367원)·평균 매수 환율(1,352.57원)과 같다."""
    m = V2["metrics"]
    for symbol in ("QQQ", "QLD", "SOXL"):
        a = _analyze(symbol, _v2_params(fractional=False))
        assert a.fx_effect == pytest.approx(m["fx_effect"], abs=1)
        assert a.avg_buy_fx == pytest.approx(m["avg_buy_fx"], abs=0.01)


def test_analyze_asset_history_longer_than_fx_history_skips_days_without_fx() -> None:
    """종목 이력이 환율 이력보다 길어도 월별 수익률을 계산한다 (첫 매수 달의 지난달부터만 본다)."""
    asset, fx = load_series("QLD"), load_series("USDKRW=X")
    short_fx = Series(fx.symbol, fx.currency, fx.dates[60:], fx.close[60:])
    params = _v2_params()
    a = analyze(simulate(asset, short_fx, params), asset, short_fx, params.end, tax_fx=1.0)
    assert len(a.months) == V2["metrics"]["months"]["count"]


def test_analyze_first_month_without_trades_in_previous_month_spans_two_months() -> None:
    """9-3: 첫 매수 달 바로 전 달에 거래가 없으면(거래정지) 그 앞 월말과 비교해 첫 달이 빠지지 않는다."""
    asset, fx = load_series("QLD"), load_series("USDKRW=X")
    keep = [i for i, d in enumerate(asset.dates) if (d.year, d.month) != (2023, 3)]
    halted = Series(
        "QLD", asset.currency, [asset.dates[i] for i in keep], [asset.close[i] for i in keep]
    )
    params = _v2_params(start=date(2023, 4, 1))
    a = analyze(simulate(halted, fx, params), halted, fx, params.end, tax_fx=1.0)
    assert a.months[0].month == "2023-04"
    assert len(a.months) == 43  # 2023-04 ~ 2026-10


def test_analyze_year_without_previous_year_data_has_no_price_change() -> None:
    """9-2: 전해 데이터가 없으면(그해 상장) 주가 등락은 None."""
    asset = load_series("QLD")
    cut = next(i for i, d in enumerate(asset.dates) if d >= date(2022, 6, 15))
    late = Series("LATE", asset.currency, asset.dates[cut:], asset.close[cut:])
    params = Params(date(2022, 1, 1), date(2023, 12, 31), "monthly", 1, 1000.0, "USD")
    a = analyze(simulate(late, None, params), late, None, params.end, tax_fx=1300.0)
    years = {y.year: y for y in a.years}
    assert years[2022].price_change_pct is None
    assert years[2023].price_change_pct is not None


def _rising(days: int = 70) -> Series:
    dates = [date(2024, 1, 1) + timedelta(days=i) for i in range(days)]
    return Series("UP", "KRW", dates, [100.0 + i for i in range(days)])


def test_analyze_rising_prices_have_no_drawdown_or_underwater_days() -> None:
    """결정 d25: 낙폭이 없으면 None, 원금 아래였던 날이 없으면 0일·None."""
    asset = _rising()
    params = Params(date(2024, 1, 1), date(2024, 3, 10), "daily", None, 1000.0, "KRW")
    a = analyze(simulate(asset, None, params), asset, None, params.end, tax_fx=1.0)
    assert a.max_drawdown is None
    assert a.underwater_days == 0
    assert a.longest_underwater is None
    assert a.last_underwater is None


def test_analyze_period_without_ended_month_has_no_months() -> None:
    """결정 d25: 끝난 달이 없으면 월별은 빈 목록 (끝날짜 3-9는 3월 말일이 아니다)."""
    asset = _rising()
    params = Params(date(2024, 3, 1), date(2024, 3, 9), "daily", None, 1000.0, "KRW")
    a = analyze(simulate(asset, None, params), asset, None, params.end, tax_fx=1.0)
    assert a.months == []


def test_analyze_longest_underwater_tie_keeps_the_first() -> None:
    """결정 d25: 가장 긴 원금 아래 구간이 같은 길이로 둘이면 앞의 것."""
    prices = [100.0, 90.0, 90.0, 200.0, 90.0, 40.0, 300.0]
    dates = [date(2024, 1, 1) + timedelta(days=i) for i in range(len(prices))]
    asset = Series("ZIG", "KRW", dates, prices)
    params = Params(dates[0], dates[-1], "daily", None, 100.0, "KRW")
    a = analyze(simulate(asset, None, params), asset, None, params.end, tax_fx=1.0)
    assert a.longest_underwater is not None
    assert (a.longest_underwater.days, a.longest_underwater.start) == (2, dates[1])
    assert a.longest_underwater.recovered == dates[3]


# ---------- v2 전략과 바꿔 보기: 계산 규칙 9-6, 9-7 ----------

RULES = ["none", "ma_dip", "ma_hot", "switch", "lump_sum"]


def _strategy(rule: str, **changes: Any) -> StrategyResult:
    """9-8 조건(QLD, 기준 종목 QQQ, 200일선)의 전략 하나. changes로 Params 항목을 바꾼다."""
    asset, fx, ref = load_series("QLD"), load_series("USDKRW=X"), load_series(V2["switch_ref"])
    return simulate_rule(asset, fx, ref, _v2_params(**changes), rule, ma_days=V2["ma_days"])


@pytest.mark.parametrize("rule", RULES)
def test_simulate_rule_matches_v2_reference(rule: str) -> None:
    got, want = _strategy(rule), V2["strategies"][rule]
    assert got.value == pytest.approx(want["value"], abs=1)
    assert got.return_pct == pytest.approx(want["return_pct"], abs=0.01)
    assert got.xirr_pct == pytest.approx(want["xirr_pct"], abs=0.01)
    assert got.avg_cost_asset == pytest.approx(want["avg_cost_asset"], abs=0.01)
    assert got.worst_return_pct == pytest.approx(want["worst_return_pct"], abs=0.01)
    assert got.leftover_cash_invest == pytest.approx(want["leftover_cash_invest"], abs=1)
    assert got.rule_days == want["rule_days"]


def test_simulate_rule_none_equals_simulate() -> None:
    """기본 적립 전략은 simulate와 같은 평가금과 날마다 값을 낸다."""
    asset, fx = load_series("QLD"), load_series("USDKRW=X")
    basic = simulate(asset, fx, _v2_params())
    got = _strategy("none")
    assert got.value == pytest.approx(basic.summary.value, abs=1e-6)
    assert [r.date for r in got.daily] == [r.date for r in basic.daily]
    assert got.daily[-1].value == pytest.approx(basic.daily[-1].value, abs=1e-6)


def test_simulate_rule_moving_average_short_history_uses_multiplier_one() -> None:
    """9-6: 상장 후 n거래일이 안 되면 배수 1 (기본 적립과 같다)."""
    asset, fx = load_series("QLD"), load_series("USDKRW=X")
    young = Series("YOUNG", asset.currency, asset.dates[-150:], asset.close[-150:])
    params = _v2_params(start=young.dates[0])
    dip = simulate_rule(young, fx, None, params, "ma_dip", ma_days=200)
    basic = simulate(young, fx, params)
    assert dip.rule_days == 0
    assert dip.value == pytest.approx(basic.summary.value, abs=1e-6)


def test_simulate_rule_switch_without_reference_raises_value_error() -> None:
    asset, fx = load_series("QLD"), load_series("USDKRW=X")
    with pytest.raises(ValueError, match="기준 종목"):
        simulate_rule(asset, fx, None, _v2_params(), "switch", ma_days=200)


def test_anchor_sweep_matches_v2_reference() -> None:
    asset, fx = load_series("QLD"), load_series("USDKRW=X")
    got = anchor_sweep(asset, fx, _v2_params())
    assert list(got) == [int(a) for a in V2["anchor_sweep"]]
    for anchor, avg in V2["anchor_sweep"].items():
        assert got[int(anchor)] == pytest.approx(avg, abs=0.01)


def test_start_sweep_matches_v2_reference() -> None:
    asset, fx = load_series("QLD"), load_series("USDKRW=X")
    got = start_sweep(asset, fx, _v2_params())
    assert list(got) == list(V2["start_sweep"])
    for month, ret in V2["start_sweep"].items():
        assert got[month] == pytest.approx(ret, abs=0.01)


@pytest.mark.parametrize("case", EXPECTED["cases"][2:6], ids=CASE_IDS_LIST[2:6])
def test_simulate_rule_none_matches_v1_cases_with_fee_and_other_frequencies(
    case: dict[str, Any],
) -> None:
    """기본 적립 전략은 v1 기준값(수수료 0.25%, 매주, 매일, 달러 투자)과 같다 (9-6 공식의 f, 주기)."""
    params = _params(case)
    for symbol, want in case["results"].items():
        asset = load_series(symbol)
        fx = (
            None
            if asset.currency == params.currency
            else load_series(f"{asset.currency}{params.currency}=X")
        )
        got = simulate_rule(asset, fx, None, params, "none")
        assert got.value == pytest.approx(want["value"], abs=1)
        assert got.return_pct == pytest.approx(want["return_pct"], abs=0.01)
        assert got.avg_cost_asset == pytest.approx(want["avg_cost_asset"], abs=0.01)


def test_simulate_rule_unknown_rule_raises_value_error() -> None:
    asset, fx = load_series("QLD"), load_series("USDKRW=X")
    with pytest.raises(ValueError, match="알 수 없는 전략"):
        simulate_rule(asset, fx, None, _v2_params(), "dca_x", ma_days=200)  # type: ignore[arg-type]


@pytest.mark.parametrize("ma_days", [0, -5], ids=["zero", "negative"])
def test_simulate_rule_non_positive_ma_days_raises_value_error(ma_days: int) -> None:
    asset, fx = load_series("QLD"), load_series("USDKRW=X")
    with pytest.raises(ValueError, match="이평선 기간"):
        simulate_rule(asset, fx, None, _v2_params(), "ma_dip", ma_days=ma_days)


def test_simulate_rule_missing_fx_raises_value_error() -> None:
    asset = load_series("QLD")
    with pytest.raises(ValueError, match="환율"):
        simulate_rule(asset, None, None, _v2_params(), "none")


def test_start_sweep_skips_months_before_listing() -> None:
    """9-7: 상장 달보다 앞선 달은 빼고 상장 달은 남긴다."""
    asset, fx = load_series("QLD"), load_series("USDKRW=X")
    cut = next(i for i, d in enumerate(asset.dates) if d >= date(2023, 3, 1))
    late = Series("LATE", asset.currency, asset.dates[cut:], asset.close[cut:])
    got = start_sweep(late, fx, _v2_params(start=date(2022, 1, 1)))
    assert min(got) == "2023-03"


def test_start_sweep_missing_fx_raises_engine_error() -> None:
    """환율이 모자라면 조용히 건너뛰지 않고 오류를 올린다."""
    asset, fx = load_series("QLD"), load_series("USDKRW=X")
    cut = next(i for i, d in enumerate(fx.dates) if d >= date(2024, 1, 1))
    short_fx = Series(fx.symbol, fx.currency, fx.dates[cut:], fx.close[cut:])
    with pytest.raises(EngineError, match="환율"):
        start_sweep(asset, short_fx, _v2_params())


def test_anchor_sweep_anchor_without_buy_day_is_none() -> None:
    """기간이 짧아 그 기준일로는 매수일이 없으면 None (다른 기준일은 계산한다)."""
    asset, fx = load_series("QLD"), load_series("USDKRW=X")
    got = anchor_sweep(asset, fx, _v2_params(start=date(2026, 10, 5), end=date(2026, 10, 20)))
    assert got[10] is not None
    assert got[25] is None


def test_anchor_sweep_anchor_buying_before_fx_data_is_none_and_others_match_v2() -> None:
    """9-7, 결정 d56: 그 기준일로 사는 날의 환율이 없으면 그 기준일만 None이고 나머지는 계산한다.

    9-8 조건에서 환율이 2021-11-29부터면 25일(11-25 미국 휴장이라 11-26)과 26일은 2021-11-26에 사서 그날
    환율이 없다. 나머지 27개 기준일은 그날 환율이 그대로라 v2.anchor_sweep과 ±0.01 안이다.
    """
    asset, fx = load_series("QLD"), load_series("USDKRW=X")
    k = bisect_left(fx.dates, LATE_FX_FIRST_DAY)
    late_fx = replace(fx, dates=fx.dates[k:], close=fx.close[k:])
    got = anchor_sweep(asset, late_fx, _v2_params())
    assert list(got) == [int(a) for a in V2["anchor_sweep"]]
    rest = {a: avg for a, avg in V2["anchor_sweep"].items() if a not in LATE_FX_NULL_ANCHORS}
    assert len(rest) == 27
    for anchor in LATE_FX_NULL_ANCHORS:
        assert got[int(anchor)] is None, anchor
    for anchor, avg in rest.items():
        assert got[int(anchor)] == pytest.approx(avg, abs=0.01), anchor


@pytest.mark.parametrize(
    ("start", "end"),
    [
        (date.fromisoformat(V2["period"][0]), date.fromisoformat(V2["period"][0])),
        (date.fromisoformat(V2["period"][1]), date.fromisoformat(V2["period"][0])),
    ],
    ids=["start-equals-end", "start-after-end"],
)
def test_anchor_sweep_start_not_before_end_raises_engine_error(start: date, end: date) -> None:
    """설계 메모 (이슈 #63): 기준일과 상관없는 오류는 None 29개로 숨기지 않고 EngineError로 올린다."""
    asset, fx = load_series("QLD"), load_series("USDKRW=X")
    with pytest.raises(EngineError, match="시작일"):
        anchor_sweep(asset, fx, _v2_params(start=start, end=end))


def test_anchor_sweep_missing_fx_for_other_currency_raises_value_error() -> None:
    """설계 메모 (이슈 #63): 호출 계약 위반(ValueError)은 None으로 바꾸지 않는다. EngineError는 ValueError의
    하위 클래스라 except ValueError로 잡으면 이 테스트가 깨진다."""
    with pytest.raises(ValueError, match="환율") as excinfo:
        anchor_sweep(load_series("QLD"), None, _v2_params())
    assert not isinstance(excinfo.value, EngineError)


# 전략 그래프 (상세 설계 3절, 기능 명세 F-07·F-15)

MAX_CHART_POINTS = 1000  # 기능 명세 F-07: 최대 약 1,000점
# 7절 매일 사례(10만원)의 주기·금액으로 9-8 기간을 매일 산다: 거래일이 1,000일을 넘는다
DAILY_CASE = next(c for c in EXPECTED["cases"] if CASE_IDS[c["name"]] == "daily-krw100k")
DAILY_CHANGES: dict[str, Any] = {
    "freq": DAILY_CASE["freq"],
    "anchor": DAILY_CASE["anchor"],
    "amount": float(DAILY_CASE["amount"]),
}


def _must_keep_dates(results: list[StrategyResult]) -> set[date]:
    """줄여도 남아야 하는 날: 첫날, 마지막 날, 전략마다 최고·최저 수익률 날 (같은 값이면 앞의 날)."""
    days = {results[0].daily[0].date, results[0].daily[-1].date}
    for result in results:
        returns = [row.return_pct for row in result.daily]
        days.add(result.daily[returns.index(max(returns))].date)
        days.add(result.daily[returns.index(min(returns))].date)
    return days


def test_build_strategy_chart_daily_five_years_keeps_first_last_and_rule_extremes() -> None:
    """F-07·F-15: 5년 매일은 1,000점 이하로 줄이되 꼭 남길 날은 남기고, 남긴 날의 값은 그날 daily 값이다."""
    results = [_strategy(rule, **DAILY_CHANGES) for rule in RULES]
    chart = engine.build_strategy_chart(results)
    assert chart.total_days == len(results[0].daily)
    assert chart.total_days > MAX_CHART_POINTS
    assert len(chart.dates) <= MAX_CHART_POINTS
    assert _must_keep_dates(results) <= set(chart.dates)
    assert list(chart.series) == RULES
    for result in results:
        series = chart.series[result.rule]
        assert len(series.value) == len(series.invested) == len(chart.dates), result.rule
        assert len(series.return_pct) == len(chart.dates), result.rule
        # 같은 float라 정확히 같다: 마지막 행은 평가 환율로 다시 평가한 값, 최저 수익률 날은 남긴다
        assert series.value[-1] == result.value, result.rule
        assert min(series.return_pct) == result.worst_return_pct, result.rule
        row_on = {row.date: row for row in result.daily}
        assert series.value == [row_on[d].value for d in chart.dates], result.rule
        assert series.invested == [row_on[d].invested for d in chart.dates], result.rule
        assert series.return_pct == [row_on[d].return_pct for d in chart.dates], result.rule


def test_build_strategy_chart_up_to_max_points_keeps_every_day() -> None:
    """9-8 조건을 1년(2025-11-25 ~ 2026-11-24) 매월로 줄이면 거래일이 1,000일 이하라 줄이지 않는다."""
    results = [_strategy(rule, start=date(2025, 11, 25)) for rule in RULES]
    chart = engine.build_strategy_chart(results)
    days = [row.date for row in results[0].daily]
    assert len(days) <= MAX_CHART_POINTS
    assert chart.dates == days
    assert chart.total_days == len(days)
    assert list(chart.series) == RULES
    for result in results:
        series = chart.series[result.rule]
        assert series.value == [row.value for row in result.daily], result.rule
        assert series.invested == [row.invested for row in result.daily], result.rule
        assert series.return_pct == [row.return_pct for row in result.daily], result.rule


def test_build_strategy_chart_different_date_axes_raise_value_error() -> None:
    """다섯 전략은 같은 asset·fx·Params로 불러 날짜축이 같다. 다르면 호출 계약 위반이다."""
    none, dip = _strategy("none"), _strategy("ma_dip")
    with pytest.raises(ValueError, match="날짜"):
        engine.build_strategy_chart([none, replace(dip, daily=dip.daily[1:])])


def test_build_strategy_chart_same_rule_twice_raises_value_error() -> None:
    """같은 rule이 두 번이면 series 키가 겹친다. 호출 계약 위반이다."""
    none = _strategy("none")
    with pytest.raises(ValueError, match="두 번"):
        engine.build_strategy_chart([none, none])


# ---------- 이슈 #111: 시작 시점 바꿔 보기 빠른 경로 (9-7, 결정 d33) ----------

# start_sweep 입력: 종목, 환율(종목 통화와 투자 통화가 같으면 None), 조건
SweepInput = tuple[Series, Series | None, Params]
# 옛 경로가 내는 오류: (예외 클래스, pytest.raises의 match에 넘길 메시지 정규식)
SweepError = tuple[type[ValueError], str]
# 달러 투자: 9-8 달러 양도세 사례와 같은 매월 $1,500
USD_1500: dict[str, Any] = {"amount": 1500.0, "currency": "USD"}
# 끝날짜 달의 6개월 전 달(2026-04)이 시작일보다 앞이라 시작 달이 하나도 없는 기간
SWEEP_SHORT_PERIOD: dict[str, Any] = {"start": date(2026, 10, 5), "end": date(2026, 10, 20)}


def _start_sweep_by_simulate(asset: Series, fx: Series | None, p: Params) -> dict[str, float]:
    """#111 전 start_sweep(옛 경로). 시작 달마다 buy_days로 거르고 simulate를 처음부터 다시 돌린다.

    그때 engine.py의 본문을 그대로 옮긴 비교 기준이다. 공식을 새로 짜지 않고 expected.json으로 고정된
    simulate의 summary.return_pct를 부르므로 코드 컨벤션 2절 "테스트 안에서 기준 공식을 다시 구현하지
    않는다"와 부딪히지 않는다. 오류와 빈 결과({})도 buy_days·simulate가 내는 그대로다.
    """
    listed = asset.dates[0].year * 12 + asset.dates[0].month - 1
    first_index = max(p.start.year * 12 + p.start.month - 1, listed)
    last = p.end.year * 12 + p.end.month - 1 - 6
    out: dict[str, float] = {}
    for index in range(first_index, last + 1):
        first = date(index // 12, index % 12 + 1, 1)
        if first < p.start or not buy_days(asset.dates, first, p.end, p.freq, p.anchor):
            continue
        out[f"{first:%Y-%m}"] = simulate(asset, fx, replace(p, start=first)).summary.return_pct
    return out


def _sweep_input(asset: Series, fx: Series | None, **changes: Any) -> SweepInput:
    """종목·환율과, 9-8 조건(매월 1일 200만원, 원화, 소수점, 수수료 0)에서 changes만 바꾼 조건."""
    return asset, fx, _v2_params(**changes)


def _v2_input(**changes: Any) -> SweepInput:
    """9-8 조건(QLD·USDKRW=X)에서 changes만 바꾼 start_sweep 입력."""
    return _sweep_input(load_series("QLD"), load_series("USDKRW=X"), **changes)


def _without_fx_input(**changes: Any) -> SweepInput:
    """원화 투자 QLD에 환율을 주지 않는다 (통화·환율 짝이 틀림)."""
    return _sweep_input(load_series("QLD"), None, **changes)


def _ended_input(**changes: Any) -> SweepInput:
    """QLD 데이터가 2021-10-29에 끝나 9-8 기간의 어느 시작 달부터도 매수일이 없다."""
    return _sweep_input(
        _cut(load_series("QLD"), date(2021, 10, 29)), load_series("USDKRW=X"), **changes
    )


def _late_fx_input(**changes: Any) -> SweepInput:
    """끝날짜 2024-06-30, 환율은 2025-01-01부터라 끝날짜 환율도 첫 매수일(2021-12-01) 환율도 없다."""
    late_fx = _since(load_series("USDKRW=X"), date(2025, 1, 1))
    return _sweep_input(load_series("QLD"), late_fx, end=date(2024, 6, 30), **changes)


def _since(series: Series, first_day: date) -> Series:
    """first_day부터만 남긴다 (아래 _cut의 앞쪽 짝). 늦게 상장한 종목, 늦게 시작하는 환율을 만든다."""
    k = bisect_left(series.dates, first_day)
    return replace(series, dates=series.dates[k:], close=series.close[k:])


def _without_month(series: Series, year: int, month: int) -> Series:
    """그 달의 거래일을 모두 뺀다 (거래가 없는 달)."""
    keep = [i for i, d in enumerate(series.dates) if (d.year, d.month) != (year, month)]
    return replace(
        series, dates=[series.dates[i] for i in keep], close=[series.close[i] for i in keep]
    )


def _every_other_day(series: Series) -> Series:
    """이틀에 하루만 남긴다. 환율 날짜가 종목 날짜와 어긋나 매수일 환율을 그 이전 날에서 찾는다."""
    return replace(series, dates=series.dates[::2], close=series.close[::2])


def _inverted(fx: Series, symbol: str, currency: str) -> Series:
    """환율을 뒤집는다 (1 ÷ 종가). USDKRW=X에서 원화 종목을 달러로 살 때의 KRWUSD=X를 만든다.

    tests.helpers.inverted_fx_payload가 Yahoo 응답에 하는 일을 Series에 바로 한다.
    """
    return replace(fx, symbol=symbol, currency=currency, close=[1 / v for v in fx.close])


def _cash_just_below_one_share_input() -> SweepInput:
    """정수 주에서 남은 현금 ÷ 가격이 1 바로 아래인 날이 있는 합성 입력 (4절 floor(현금 ÷ p + 1e-9)).

    0.1달러를 8번 차례로 더하면 0.7999999999999999라서 0.8달러짜리 한 주는 + 1e-9가 있어야만 산다.
    fixture 가격에는 이런 날이 없다. 2020-09부터 값이 10달러로 올라, 2020-01에 시작하면 그 한 주를
    샀는지가 평가금을 바꾼다.
    """
    days = _weekdays(date(2020, 1, 1), date(2021, 12, 31))
    close = [0.8 if day < date(2020, 9, 1) else 10.0 for day in days]
    params = Params(
        date(2020, 1, 1), date(2021, 12, 31), "monthly", 1, 0.1, "USD", fractional=False
    )
    return Series("SYN", "USD", days, close), None, params


class _SweepShape(NamedTuple):
    """이슈 #111(완료 기준, 시작 달 고르기)에 적힌 결과 모양. 적히지 않은 것(None, False)은 보지 않는다."""

    count: int | None = None  # 키 수
    first: str | None = None  # 첫 키
    last: str | None = None  # 마지막 키
    same: tuple[str, str] | None = None  # 앞 달 키가 있고 값이 뒤 달과 ==로 같다
    sum_not_product: bool = False  # 0.0에서 A를 n번 더한 값이 A × n과 다른 매수 횟수 n이 있다


def _sum_not_product(amount: float, counts: Collection[int]) -> list[int]:
    """counts 가운데, 0.0에서 amount를 n번 차례로 더한 값이 amount × n과 다른 n.

    simulate는 투자금을 이렇게 앞에서부터 하나씩 더한다. sum()은 3.12부터 보정 합산이라 쓰지 않는다.
    """
    total = 0.0
    differs: list[int] = []
    for n in range(1, max(counts) + 1):
        total += amount
        if n in counts and total != amount * n:
            differs.append(n)
    return differs


def _assert_sweep_shape(
    got: dict[str, float], shape: _SweepShape, asset: Series, p: Params
) -> None:
    """옛 경로 결과가 이슈 #111에 적힌 모양인지 본다. 사례가 뜻한 조건을 만들었는지 확인하는 것이다."""
    keys = list(got)
    if shape.count is not None:
        assert len(keys) == shape.count, keys
    if shape.first is not None:
        assert keys[0] == shape.first
    if shape.last is not None:
        assert keys[-1] == shape.last
    if shape.same is not None:
        month, next_month = shape.same
        assert month in got
        assert got[month] == got[next_month]
    if shape.sum_not_product:
        # 시작 달마다의 매수 횟수 n. A × n이 차례로 더한 값과 다른 n이 있어야 투자금을 A × n으로 줄인
        # 구현이 이 사례에서 다른 비트를 낸다
        buys = {
            len(buy_days(asset.dates, date.fromisoformat(f"{key}-01"), p.end, p.freq, p.anchor))
            for key in keys
        }
        assert _sum_not_product(p.amount, buys), f"매수 횟수 {sorted(buys)}"


# 이슈 #111 "같음" 조건: 사례 id → (입력 만들기, 이슈에 적힌 결과 모양). 9-8 조건에서 하나씩 바꾼다.
# 수수료 0이면 A × (1 − f) ÷ r이 A ÷ r과 비트까지 같아서, 정수 주의 현금과 9-9 달러 원가에 수수료를
# 잘못 넣거나 빼는 것은 수수료가 있는 정수 주·환율 변동 제외 사례만 가른다 (이슈 목록 밖에 더한 두 사례)
SWEEP_SAME_CASES: dict[str, tuple[Callable[[], SweepInput], _SweepShape]] = {
    # 9-8 조건 그대로. 시작일 11-25가 달 중간이라 첫 키는 2021-12다
    "v2-reference": (_v2_input, _SweepShape(count=54, first="2021-12", last="2026-05")),
    # 주기
    "monthly-15": (lambda: _v2_input(anchor=15), _SweepShape()),
    "monthly-30": (lambda: _v2_input(anchor=30), _SweepShape()),
    "monthly-31": (lambda: _v2_input(anchor=31), _SweepShape()),
    "weekly-mon": (lambda: _v2_input(freq="weekly", anchor=0), _SweepShape()),
    "weekly-fri": (lambda: _v2_input(freq="weekly", anchor=4), _SweepShape()),
    "daily": (lambda: _v2_input(**DAILY_CHANGES), _SweepShape()),
    # 정수 주, 수수료
    "whole-shares-monthly": (lambda: _v2_input(fractional=False), _SweepShape()),
    "whole-shares-daily": (lambda: _v2_input(**DAILY_CHANGES, fractional=False), _SweepShape()),
    "fee-0.25pct": (lambda: _v2_input(fee=0.0025), _SweepShape()),
    "whole-shares-fee-0.25pct": (lambda: _v2_input(fractional=False, fee=0.0025), _SweepShape()),
    # 정수 주에서 현금 ÷ 가격이 1 바로 아래인 날 (+ 1e-9를 빼면 다른 값. 합성, 이슈 목록 밖에 더한 사례)
    "whole-shares-cash-just-below-one-share": (
        _cash_just_below_one_share_input,
        _SweepShape(count=18, first="2020-01", last="2021-06"),
    ),
    # 환율 변동 제외 (9-9)
    "fx-off": (lambda: _v2_input(include_fx=False), _SweepShape()),
    "fx-off-whole-shares": (lambda: _v2_input(include_fx=False, fractional=False), _SweepShape()),
    "fx-off-fee-0.25pct": (lambda: _v2_input(include_fx=False, fee=0.0025), _SweepShape()),
    "fx-off-same-currency-qqq-usd": (
        lambda: _sweep_input(load_series("QQQ"), None, **USD_1500, include_fx=False),
        _SweepShape(),
    ),
    # 통화
    "usd-invest-qqq": (lambda: _sweep_input(load_series("QQQ"), None, **USD_1500), _SweepShape()),
    "krw-invest-005930": (lambda: _sweep_input(load_series("005930.KS"), None), _SweepShape()),
    "usd-invest-005930-krwusd": (
        lambda: _sweep_input(
            load_series("005930.KS"),
            _inverted(load_series("USDKRW=X"), "KRWUSD=X", "USD"),
            **USD_1500,
        ),
        _SweepShape(),
    ),
    # 소수 금액: 차례로 더한 투자금이 A × n과 다른 매수 횟수가 있다
    "amount-123456.78": (lambda: _v2_input(amount=123_456.78), _SweepShape(sum_not_product=True)),
    # 기간. 시작일이 1일이면 그 달이 첫 키다 (1일이 시작일보다 앞선 달만 뺀다. 이슈 목록 밖에 더한 경계)
    "start-2022-01-01-first-of-month": (
        lambda: _v2_input(start=date(2022, 1, 1)),
        _SweepShape(first="2022-01"),
    ),
    "daily-start-2022-03-15": (
        lambda: _v2_input(**DAILY_CHANGES, start=date(2022, 3, 15)),
        _SweepShape(count=50, first="2022-04"),
    ),
    "end-2024-06-30-mid-data": (lambda: _v2_input(end=date(2024, 6, 30)), _SweepShape(count=25)),
    "end-2026-12-31-after-data": (
        lambda: _v2_input(end=date(2026, 12, 31)),
        _SweepShape(last="2026-06"),
    ),
    # 종목 데이터: 늦은 상장, 거래가 없는 달, 일찍 끝남(2026-04·05는 그 달부터 매수일이 없어 빠진다)
    "qld-listed-2023-03": (
        lambda: _sweep_input(
            _since(load_series("QLD"), date(2023, 3, 1)),
            load_series("USDKRW=X"),
            start=date(2022, 1, 1),
        ),
        _SweepShape(first="2023-03"),
    ),
    "qld-without-2023-06": (
        lambda: _sweep_input(_without_month(load_series("QLD"), 2023, 6), load_series("USDKRW=X")),
        _SweepShape(same=("2023-06", "2023-07")),
    ),
    "qld-until-2026-03-31": (
        lambda: _sweep_input(_cut(load_series("QLD"), date(2026, 3, 31)), load_series("USDKRW=X")),
        _SweepShape(count=52, last="2026-03"),
    ),
    # 환율 날짜가 종목과 다름
    "fx-every-other-day": (
        lambda: _sweep_input(load_series("QLD"), _every_other_day(load_series("USDKRW=X"))),
        _SweepShape(),
    ),
    # 요청의 첫 매수일 2021-11-26에는 환율이 없지만 첫 시작 달 12월부터는 있어 오류 없이 계산한다
    "daily-fx-from-2021-11-29": (
        lambda: _sweep_input(
            load_series("QLD"),
            _since(load_series("USDKRW=X"), LATE_FX_FIRST_DAY),
            **DAILY_CHANGES,
        ),
        _SweepShape(count=54),
    ),
    # 시작 달이 없어 둘 다 {}
    "short-period-2026-10-05-to-10-20": (
        lambda: _v2_input(**SWEEP_SHORT_PERIOD),
        _SweepShape(count=0),
    ),
}


def _whole_sentence(sentence: str) -> str:
    """pytest.raises의 match에 넘길 정규식. 메시지가 이 문장 그대로여야 맞는다."""
    return f"^{re.escape(sentence)}$"


# 옛 경로가 내는 ValueError. 문장은 buy_days(기준일), _check_params(금액·수수료), simulate(짝)에 있다
ANCHOR_MONTHLY_ERROR: SweepError = (ValueError, "매월 매수의 기준 날짜")
ANCHOR_WEEKLY_ERROR: SweepError = (ValueError, "매주 매수의 기준 요일")
AMOUNT_ERROR: SweepError = (ValueError, "금액은 0보다")
FEE_ERROR: SweepError = (ValueError, "수수료율은")
PAIR_ERROR: SweepError = (ValueError, "에 맞는 환율이 필요합니다")

# 이슈 #111 오류·빈 결과 사례: 사례 id → (입력 만들기, 옛 경로 결과). 결과가 None이면 오류 없이 {}다.
# 옛 경로는 아래 차례로 보므로 앞 단계의 결과가 뒤 단계의 잘못을 가린다 (id의 "before")
SWEEP_BAD_INPUT_CASES: dict[str, tuple[Callable[[], SweepInput], SweepError | None]] = {
    # 1. 시작 달이 하나도 없으면(끝날짜 달의 6개월 전 달이 시작일보다 앞, 시작일 ≥ 끝날짜)
    #    금액·기준일·환율이 틀려도 오류 없이 {}
    "no-start-month-short-period-anchor-0-amount-0": (
        lambda: _v2_input(**SWEEP_SHORT_PERIOD, anchor=0, amount=0.0),
        None,
    ),
    "no-start-month-short-period-fee-1-without-fx": (
        lambda: _without_fx_input(**SWEEP_SHORT_PERIOD, fee=1.0),
        None,
    ),
    "no-start-month-start-equals-end": (lambda: _v2_input(start=date(2026, 11, 24)), None),
    # 2. 시작 달이 있으면 먼저 기준일 ValueError (범위 밖이거나 None). 그 달부터 매수일이 없어도 난다
    "anchor-0": (lambda: _v2_input(anchor=0), ANCHOR_MONTHLY_ERROR),
    "weekly-anchor-none": (lambda: _v2_input(freq="weekly", anchor=None), ANCHOR_WEEKLY_ERROR),
    "anchor-0-before-amount-0": (lambda: _v2_input(anchor=0, amount=0.0), ANCHOR_MONTHLY_ERROR),
    "anchor-0-before-no-buy-days": (lambda: _ended_input(anchor=0), ANCHOR_MONTHLY_ERROR),
    # 3. 첫 시작 달부터 매수일이 없으면 금액이 0이어도 {}
    "no-buy-days-before-amount-0": (lambda: _ended_input(amount=0.0), None),
    # 4. 매수일이 있으면 금액 → 수수료 → 통화·환율 짝(EngineError가 아닌 ValueError)
    #    → 끝날짜 환율 EngineError → 첫 시작 달의 첫 매수일 환율 EngineError
    "amount-0": (lambda: _v2_input(amount=0.0), AMOUNT_ERROR),
    "amount-0-before-fee-1": (lambda: _v2_input(amount=0.0, fee=1.0), AMOUNT_ERROR),
    "fee-1": (lambda: _v2_input(fee=1.0), FEE_ERROR),
    "fee-1-before-pair-without-fx": (lambda: _without_fx_input(fee=1.0), FEE_ERROR),
    "pair-krw-invest-without-fx": (_without_fx_input, PAIR_ERROR),
    "pair-usd-invest-with-fx": (lambda: _v2_input(**USD_1500), PAIR_ERROR),
    "pair-before-end-fx": (lambda: _late_fx_input(**USD_1500), PAIR_ERROR),
    "end-fx-2024-06-30-before-first-buy-fx": (
        _late_fx_input,
        (EngineError, _whole_sentence("USDKRW=X 환율이 2024-06-30 이전에는 없습니다")),
    ),
    "amount-0-before-end-fx": (lambda: _late_fx_input(amount=0.0), AMOUNT_ERROR),
    "first-buy-fx-2021-12-01": (
        lambda: _sweep_input(load_series("QLD"), _since(load_series("USDKRW=X"), date(2024, 1, 1))),
        (EngineError, _whole_sentence("USDKRW=X 환율이 2021-12-01 이전에는 없습니다")),
    ),
}


@pytest.mark.parametrize("case", list(SWEEP_SAME_CASES), ids=list(SWEEP_SAME_CASES))
def test_start_sweep_any_condition_equals_simulate_per_month(case: str) -> None:
    """이슈 #111: 새 start_sweep이 옛 경로(시작 달마다 simulate)와 비트 단위까지 같다.

    float를 ==로, 키 순서까지 본다. 이슈에 적힌 결과 모양(키 수, 첫·마지막 키 등)은 옛 경로로 먼저 본다.
    """
    make, shape = SWEEP_SAME_CASES[case]
    asset, fx, p = make()
    old = _start_sweep_by_simulate(asset, fx, p)
    _assert_sweep_shape(old, shape, asset, p)
    assert list(start_sweep(asset, fx, p).items()) == list(old.items())


@pytest.mark.parametrize("case", list(SWEEP_BAD_INPUT_CASES), ids=list(SWEEP_BAD_INPUT_CASES))
def test_start_sweep_bad_input_raises_same_error_as_simulate_per_month(case: str) -> None:
    """이슈 #111: 잘못된 입력이면 옛 경로와 같은 단계에서 같은 클래스·같은 문장의 오류를 내거나 둘 다 {}다.

    EngineError는 ValueError의 하위 클래스라 pytest.raises만으로는 둘을 가르지 못해 type(...) is로 본다.
    """
    make, want = SWEEP_BAD_INPUT_CASES[case]
    asset, fx, p = make()
    if want is None:
        assert _start_sweep_by_simulate(asset, fx, p) == {}
        assert start_sweep(asset, fx, p) == {}
        return
    error_class, message = want
    with pytest.raises(error_class, match=message) as old:
        _start_sweep_by_simulate(asset, fx, p)
    assert type(old.value) is error_class
    with pytest.raises(ValueError, match=re.escape(str(old.value))) as new:
        start_sweep(asset, fx, p)
    assert type(new.value) is type(old.value)
    assert str(new.value) == str(old.value)


def _counting(calls: dict[str, int], name: str, func: Callable[..., Any]) -> Callable[..., Any]:
    """부를 때마다 calls[name]을 하나 올리고 func를 불러 값을 그대로 돌려주는 래퍼."""

    def counted(*args: Any, **kwargs: Any) -> Any:
        calls[name] += 1
        return func(*args, **kwargs)

    return counted


def test_start_sweep_reference_case_does_not_simulate_each_month(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """이슈 #111 구조: 9-8 조건에서 simulate·xirr를 부르지 않고 매수일은 buy_days 한 번 이하로 고른다.

    #111 전에는 시작 달 54개마다 simulate(그 안에서 xirr, buy_days)를 다시 돌리고 거를 때도 buy_days를
    불러 54·54·108번이었다. 세는 래퍼는 원래 함수의 값을 그대로 돌려주므로 결과는 바뀌지 않는다.
    """
    calls = {"simulate": 0, "xirr": 0, "buy_days": 0}
    for name in calls:
        monkeypatch.setattr(engine, name, _counting(calls, name, getattr(engine, name)))
    got = start_sweep(load_series("QLD"), load_series("USDKRW=X"), _v2_params())
    message = f"아직 시작 달마다 다시 계산한다. 호출 수 {calls}"
    assert calls["simulate"] == 0, message
    assert calls["xirr"] == 0, message
    assert calls["buy_days"] <= 1, message
    assert len(got) == len(V2["start_sweep"]) == 54


# ---------- 결정 d24·d25·d29: 끝난 달, 달러 양도세, 다른 거래소 기준 종목 ----------


def _cut(series: Series, last_day: date) -> Series:
    """last_day까지만 남긴다. replace로 잘라 시간대 같은 다른 필드는 그대로 둔다."""
    k = bisect_right(series.dates, last_day)
    return replace(series, dates=series.dates[:k], close=series.close[:k])


@pytest.mark.parametrize(
    ("cut", "end", "last_month", "count"),
    list(MONTH_END_CASES.values()),
    ids=list(MONTH_END_CASES),
)
def test_analyze_months_month_is_ended_only_when_end_and_data_reach_month_end(
    cut: date | None, end: date, last_month: str, count: int
) -> None:
    """9-3, 결정 d24: 그 달 말일 ≤ 끝날짜이고 데이터 마지막 날 ≥ 그 달 말일이어야 끝난 달이다.

    데이터 9-29·끝날짜 9-30이면 9월 월말 값이 9-29 종가라 9월은 빠진다. 2절 진행 중인 달과 같은 판정이라
    말일이 토요일(10-31)이고 데이터가 금요일(10-30)까지여도 10월은 빠진다.
    """
    asset, fx = load_series("QLD"), load_series("USDKRW=X")
    if cut is not None:
        asset = _cut(asset, cut)
        assert asset.dates[-1] == cut
    params = _v2_params(end=end)
    a = analyze(simulate(asset, fx, params), asset, fx, end, tax_fx=1.0)
    assert (a.months[0].month, a.months[-1].month, len(a.months)) == ("2021-12", last_month, count)


def test_analyze_dollar_investment_tax_matches_v2_reference() -> None:
    """9-5, 결정 d25: QQQ 매월 1일 $1,500 달러 투자, 9-8 기간. tax_fx는 끝날짜 당일 또는 그 이전 마지막
    USDKRW=X 종가다. 평가금·투자금은 7절 "매월 1일 1,500달러" 줄, tax_fx는 7절 평가 환율과 같다."""
    want = V2["dollar_tax"]
    usd_case = next(c for c in EXPECTED["cases"] if c["invest_currency"] == "USD")
    usd_qqq = usd_case["results"]["QQQ"]
    krw_eval_fx = EXPECTED["cases"][0]["results"]["QLD"]["eval_fx"]
    asset, won = load_series("QQQ"), load_series("USDKRW=X")
    params = _v2_params(amount=1500.0, currency="USD")
    tax_fx = won.close[bisect_right(won.dates, params.end) - 1]
    result = simulate(asset, None, params)
    a = analyze(result, asset, None, params.end, tax_fx=tax_fx)
    assert result.summary.value == pytest.approx(usd_qqq["value"], abs=1)
    assert result.summary.invested == pytest.approx(usd_qqq["invested"], abs=1)
    assert tax_fx == pytest.approx(krw_eval_fx, abs=1e-4)
    assert tax_fx == pytest.approx(want["tax_fx"], abs=0.01)
    assert result.summary.profit == pytest.approx(want["profit"], abs=1)
    assert a.tax == pytest.approx(want["tax"], abs=1)
    assert a.profit_after_tax == pytest.approx(want["profit_after_tax"], abs=1)


def _switch_cross_exchange() -> StrategyResult:
    """005930.KS(서울)를 QQQ(뉴욕) 200일선으로 레버리지 전환. 9-8 기간, 매월 1일 200만원, 원화."""
    asset, ref = load_series("005930.KS"), load_series(V2["switch_ref"])
    return simulate_rule(asset, None, ref, _v2_params(), "switch", ma_days=V2["ma_days"])


def test_simulate_rule_switch_cross_exchange_matches_v2_reference() -> None:
    """9-6, 결정 d29: 거래소 시간대가 다르면 기준 종목 종가·이평선을 매수일보다 앞선 마지막 거래일로 본다.
    그날 종가를 쓰는 규칙이면 299,148,879원 / 쉰 매수일 15번이 나와 기준값과 다르다."""
    want = V2["switch_cross_exchange"]
    got = _switch_cross_exchange()
    assert got.value == pytest.approx(want["value"], abs=1)
    assert got.return_pct == pytest.approx(want["return_pct"], abs=0.01)
    assert got.xirr_pct == pytest.approx(want["xirr_pct"], abs=0.01)
    assert got.avg_cost_asset == pytest.approx(want["avg_cost_asset"], abs=0.01)
    assert got.worst_return_pct == pytest.approx(want["worst_return_pct"], abs=0.01)
    assert got.leftover_cash_invest == pytest.approx(want["leftover_cash_invest"], abs=1)
    assert got.rule_days == want["rule_days"]


def test_simulate_rule_switch_cross_exchange_buys_2022_02_03_on_previous_reference_close() -> None:
    """결정 d29에서 갈리는 날: 005930.KS 2022-02-03 매수일에 QQQ 2-03 종가(353.55 < 200일선 366.27)는
    한국 장이 끝난 뒤에 나온다. 2-02 종가(368.49 > 366.19)로 보고 그날 산다 (평단가가 바뀐다)."""
    rows = _switch_cross_exchange().daily
    i = next(i for i, row in enumerate(rows) if row.date == date(2022, 2, 3))
    assert rows[i - 1].date == date(2022, 1, 28)  # 설 연휴 앞 마지막 거래일
    assert rows[i - 1].avg_cost_asset is not None
    assert rows[i].avg_cost_asset != pytest.approx(rows[i - 1].avg_cost_asset, abs=1e-9)


SYNTH_DAYS = [date(2024, 1, 1) + timedelta(days=i) for i in range(5)]
# 기준 종목 종가가 매수일(마지막 날)에만 3일 이평선 위: 전날 9 < 11, 매수일 13 > 11.33
SPIKE_ON_BUY_DAY = [12.0, 12.0, 12.0, 9.0, 13.0]


def _switch_last_day(
    asset_tz: str, ref_tz: str, ref_days: list[date], ref_close: list[float]
) -> StrategyResult:
    """SYNTH_DAYS 마지막 날 한 번만 $1,000을 넣는 레버리지 전환 (3일 이평선). 사는 종목 가격은 늘 $100."""
    asset = Series("BUY", "USD", SYNTH_DAYS, [100.0] * len(SYNTH_DAYS), exchange_tz=asset_tz)
    ref = Series("REF", "USD", ref_days, ref_close, exchange_tz=ref_tz)
    last = SYNTH_DAYS[-1]
    params = Params(last, last + timedelta(days=1), "daily", None, 1000.0, "USD")
    return simulate_rule(asset, None, ref, params, "switch", ma_days=3)


def test_simulate_rule_switch_same_exchange_tz_uses_buy_day_reference_close() -> None:
    """9-6, 결정 d29: 두 종목 시간대가 같으면 매수일 기준 종목 종가(13 > 이평선 11.33)를 보고 그날 산다."""
    got = _switch_last_day("America/New_York", "America/New_York", SYNTH_DAYS, SPIKE_ON_BUY_DAY)
    assert got.rule_days == 0
    assert got.avg_cost_asset == pytest.approx(100.0, abs=0.01)
    assert got.leftover_cash_invest == pytest.approx(0.0, abs=1)


@pytest.mark.parametrize(
    ("asset_tz", "ref_tz"),
    [
        ("Asia/Seoul", "America/New_York"),
        ("America/New_York", "Asia/Seoul"),
        ("", "America/New_York"),
        ("Asia/Seoul", ""),
        ("", ""),
    ],
    ids=["kr-asset-us-ref", "us-asset-kr-ref", "asset-tz-empty", "ref-tz-empty", "both-tz-empty"],
)
def test_simulate_rule_switch_other_or_unknown_exchange_tz_uses_previous_reference_close(
    asset_tz: str, ref_tz: str
) -> None:
    """결정 d29: 시간대가 다르거나(방향 상관없이) 하나라도·둘 다 비면 매수일보다 앞선 마지막 거래일로 본다.
    전날 종가 9 < 이평선 11이라 그날은 쉬고 (쉰 매수일 1번), 산 돈은 0이다."""
    got = _switch_last_day(asset_tz, ref_tz, SYNTH_DAYS, SPIKE_ON_BUY_DAY)
    assert got.rule_days == 1
    assert got.avg_cost_asset is None  # 산 수량 0
    assert got.leftover_cash_invest == pytest.approx(1000.0, abs=1)


def test_simulate_rule_switch_other_exchange_short_reference_before_buy_day_uses_multiplier_one() -> (
    None
):
    """9-6: 매수일보다 앞선 마지막 거래일까지 기준 종목이 n거래일이 안 되면 배수 1로 산다.
    기준 종목은 1-03부터 3거래일 (12, 13, 9). 매수일 그날로 보면 9 < 11.33이라 쉬게 된다."""
    got = _switch_last_day("Asia/Seoul", "America/New_York", SYNTH_DAYS[2:], [12.0, 13.0, 9.0])
    assert got.rule_days == 0
    assert got.avg_cost_asset == pytest.approx(100.0, abs=0.01)
    assert got.leftover_cash_invest == pytest.approx(0.0, abs=1)


def test_series_without_exchange_tz_defaults_to_empty() -> None:
    """시간대 없이 만든 Series는 ""(모름)다. 기존 Series(symbol, currency, dates, close) 호출이 그대로 돈다."""
    series = Series("X", "KRW", [date(2024, 1, 2)], [100.0])
    assert series.exchange_tz == ""


@pytest.mark.parametrize(
    ("a_tz", "b_tz", "same"),
    [
        ("America/New_York", "America/New_York", True),
        ("Asia/Seoul", "America/New_York", False),
        ("", "America/New_York", False),
        ("", "", False),
    ],
    ids=["same-tz", "other-tz", "one-empty", "both-empty"],
)
def test_same_exchange_true_only_when_both_tz_known_and_equal(
    a_tz: str, b_tz: str, same: bool
) -> None:
    """9-6, 결정 d29: 시간대가 둘 다 비어 있지 않고 같을 때만 같은 거래소다. 하나라도 모르면 다른 거래소.
    simulate_rule과 /api/strategy의 basis가 같이 쓰는 판정이라 순서를 바꿔도 같은 값이어야 한다."""
    a = Series("A", "USD", [date(2024, 1, 2)], [100.0], exchange_tz=a_tz)
    b = Series("B", "USD", [date(2024, 1, 2)], [100.0], exchange_tz=b_tz)
    assert engine.same_exchange(a, b) is same
    assert engine.same_exchange(b, a) is same


@pytest.mark.parametrize(
    ("symbol", "tz"),
    [("QLD", "America/New_York"), ("QQQ", "America/New_York"), ("005930.KS", "Asia/Seoul")],
    ids=["QLD", "QQQ", "005930.KS"],
)
def test_load_series_reads_exchange_tz_from_fixture_meta(symbol: str, tz: str) -> None:
    """helpers.load_series가 meta.exchangeTimezoneName을 읽는다. 빠지면 QLD·QQQ가 다른 거래소로 판정된다.
    v2.strategies.switch는 QLD 매수일 중 그날·전날 판정이 갈리는 날이 없어 값으로는 못 잡으니 여기서 본다."""
    assert load_series(symbol).exchange_tz == tz


# ---------- 이슈 #35: 공개 환율 함수, 낙폭 그래프, 결정 d35 ----------

# 목·금·월. 토요일(1-06)과 일요일에는 환율이 없다
RATE_DAYS = [date(2024, 1, 4), date(2024, 1, 5), date(2024, 1, 8)]
RATE_FX = Series("USDKRW=X", "KRW", RATE_DAYS, [1300.0, 1310.0, 1320.0])


@pytest.mark.parametrize(
    ("fx", "day", "want"),
    [
        (RATE_FX, date(2024, 1, 5), 1310.0),
        (RATE_FX, date(2024, 1, 6), 1310.0),
        (load_series("USDKRW=X"), date.fromisoformat(V2["period"][1]), V2["dollar_tax"]["tax_fx"]),
        (None, date(2024, 1, 6), 1.0),
    ],
    ids=["same-day", "saturday-uses-friday", "dollar-tax-end", "same-currency-is-one"],
)
def test_rate_on_day_returns_close_on_or_before_day(
    fx: Series | None, day: date, want: float
) -> None:
    """계산 규칙 3절: day 당일 또는 그 이전 마지막 종가. 통화가 같으면(fx None) 1이다.
    9-5 양도세 환율도 같은 규칙이라 main이 이 함수로 찾는다: 9-8 끝날짜 2026-11-24의 USDKRW=X는 1,344.16원."""
    assert engine.rate_on(fx, day) == pytest.approx(want, abs=0.01)


def test_rate_on_before_first_rate_raises_engine_error() -> None:
    """3절: day 이전 환율이 없으면 계산할 수 없다. simulate의 "환율 없는 날"과 같은 EngineError다."""
    with pytest.raises(EngineError, match="USDKRW=X 환율이 2024-01-03 이전에는 없습니다"):
        engine.rate_on(RATE_FX, date(2024, 1, 3))


def test_build_chart_drawdown_is_none_before_first_buy_and_ends_at_from_peak() -> None:
    """9-1 평가금 낙폭 열. B는 1-03에 처음 사고 1-05에 값이 크게 떨어진 뒤, 1-08에는 거래가 없다.

    첫 매수 전(1-02)은 None, 거래가 없는 날은 직전 값, 마지막 값은 요약의 최고점 대비(from_peak_pct)와 같은
    float다. 가장 낮은 점은 analyze의 평가금 최대 낙폭과 같은 날·같은 값이다 (같은 공식을 나눠 쓴다).
    """
    a_days = [date(2024, 1, d) for d in (2, 3, 4, 5, 8)]
    b_days = [date(2024, 1, d) for d in (3, 4, 5)]
    params = Params(date(2024, 1, 1), date(2024, 1, 8), "daily", None, 100.0, "KRW")
    b_asset = Series("B", "KRW", b_days, [10.0, 20.0, 1.0])
    a = simulate(Series("A", "KRW", a_days, [10.0, 11.0, 12.0, 13.0, 14.0]), None, params)
    b = simulate(b_asset, None, params)
    chart = build_chart({"A": a, "B": b})
    assert chart.dates == a_days
    drawdown = chart.series["B"].drawdown
    assert len(drawdown) == len(chart.dates)
    assert drawdown[0] is None
    assert None not in drawdown[1:]
    assert drawdown[-1] == drawdown[-2]  # 1-08: B는 거래가 없어 1-05 값
    assert drawdown[-1] == b.summary.from_peak_pct
    worst = analyze(b, b_asset, None, params.end, tax_fx=1.0).max_drawdown
    assert worst is not None
    assert min(v for v in drawdown if v is not None) == worst.value
    assert chart.dates[drawdown.index(worst.value)] == worst.date
    assert chart.series["A"].drawdown[-1] == a.summary.from_peak_pct


@pytest.mark.parametrize("max_points", [100, MAX_CHART_POINTS], ids=["100-points", "1000-points"])
def test_build_chart_downsampling_keeps_max_drawdown_date(max_points: int) -> None:
    """줄여도 종목마다 평가금 최대 낙폭 날짜를 남긴다. 9-8 QLD(1,250 거래일)의 2026-11-20 −42.2%.

    그날은 첫날·마지막 날·최고·최저 수익률 날이 아니라 따로 남겨야 한다. 1,000점은 지금 일정 간격으로도
    우연히 남고, 100점이면 빠진다. 그래프의 가장 낮은 점은 analyze 값과 정확히 같다.
    """
    asset, fx = load_series("QLD"), load_series("USDKRW=X")
    params = _v2_params()
    result = simulate(asset, fx, params)
    worst = analyze(result, asset, fx, params.end, tax_fx=1.0).max_drawdown
    assert worst is not None
    assert worst.date.isoformat() == V2["metrics"]["max_drawdown"]["date"]
    assert len(result.daily) == V2["metrics"]["trading_days"]
    s = result.summary
    # 이 테스트가 가려내는지: 다른 규칙으로 이미 남기는 날이 아니다
    assert worst.date not in {
        result.daily[0].date,
        result.daily[-1].date,
        s.best.date,
        s.worst.date,
    }
    chart = build_chart({"QLD": result}, max_points=max_points)
    assert len(chart.dates) <= max_points
    assert worst.date in chart.dates
    drawdown = chart.series["QLD"].drawdown
    assert len(drawdown) == len(chart.dates)
    assert drawdown[chart.dates.index(worst.date)] == worst.value
    assert min(v for v in drawdown if v is not None) == worst.value


def test_anchor_sweep_whole_shares_without_one_share_is_none() -> None:
    """9-7, 결정 d35: 정수 주만 살 때 한 주도 사지 못하면 보유 수량이 0이라 평단가가 없어 None이다.

    _rising()은 100원부터 하루 1원씩 오른다. 매월 1일 50원씩 세 번(1-01, 2-01, 3-01) 넣어도 150원이라
    3-01 종가 160원짜리 한 주를 사지 못한다. 같은 조건을 소수점 매수로 하면 값이 있다.
    """
    asset = _rising()
    params = Params(
        date(2024, 1, 1), date(2024, 3, 10), "monthly", 1, 50.0, "KRW", fractional=False
    )
    assert anchor_sweep(asset, None, params)[1] is None
    assert anchor_sweep(asset, None, replace(params, fractional=True))[1] is not None


# ---------- 이슈 #36: 매수 규칙을 SimResult로 (F-17, 계산 규칙 9-6) ----------

# F-17 매수 규칙 4개: 9-8 전략 표에서 일시금(전략 비교 전용)을 뺀 것
BACKTEST_RULES = [rule for rule in V2["strategies"] if rule != "lump_sum"]
# 9-8: 매수일은 7절 "매월 1일 200만원" QLD와 같다 (60번, 2021-12-01 ~ 2026-11-02, 투자금 1억 2천만원)
V1_MONTHLY = next(c for c in EXPECTED["cases"] if CASE_IDS[c["name"]] == "monthly1-krw2m")
V1_QLD = V1_MONTHLY["results"]["QLD"]
# 7절 허용 오차에서 평단가(투자 통화)를 뺀 것. 규칙 매수에는 원화 평단가가 없다 (결정 d39)
RULE_SUMMARY_TOLERANCE = {k: v for k, v in TOLERANCE.items() if k != "avg_cost_invest"}


def _with_rule(rule: str, **changes: Any) -> engine.SimResult:
    """9-8 조건(QLD, 기준 종목 QQQ, 200일선)을 매수 규칙 하나로. changes로 Params 항목을 바꾼다."""
    asset, fx, ref = load_series("QLD"), load_series("USDKRW=X"), load_series(V2["switch_ref"])
    params = _v2_params(**changes)
    return engine.simulate_with_rule(asset, fx, ref, params, rule, ma_days=V2["ma_days"])


def _summary_numbers(s: engine.Summary) -> dict[str, float | None]:
    """RULE_SUMMARY_TOLERANCE 키로 요약 숫자를 모은다."""
    return {
        "invested": s.invested,
        "shares": s.shares,
        "leftover_cash_asset": s.leftover_cash,
        "avg_cost_asset": s.avg_cost_asset,
        "eval_price": s.eval_price,
        "eval_fx": s.eval_fx,
        "value": s.value,
        "return_pct": s.return_pct,
        "xirr_pct": s.xirr_pct,
    }


def _assert_rule_summary(s: engine.Summary, want: dict[str, Any]) -> None:
    """9-8 전략 표 한 줄과 7절 허용 오차로 비교한다. 남은 현금은 leftover_cash × eval_fx(투자 통화)로 본다."""
    assert s.value == pytest.approx(want["value"], abs=1)
    assert s.return_pct == pytest.approx(want["return_pct"], abs=0.01)
    assert s.xirr_pct == pytest.approx(want["xirr_pct"], abs=0.01)
    assert s.avg_cost_asset == pytest.approx(want["avg_cost_asset"], abs=0.01)
    assert s.worst.value == pytest.approx(want["worst_return_pct"], abs=0.01)
    assert s.leftover_cash * s.eval_fx == pytest.approx(want["leftover_cash_invest"], abs=1)


@pytest.mark.parametrize("rule", BACKTEST_RULES, ids=BACKTEST_RULES)
def test_simulate_with_rule_reference_case_matches_v2_strategies(rule: str) -> None:
    """9-8 전략 표: 규칙마다 summary가 v2.strategies와 같고, 매수 60번·투자금은 기본 적립과 같다 (9-6)."""
    s = _with_rule(rule).summary
    _assert_rule_summary(s, V2["strategies"][rule])
    assert s.buys == V2["metrics"]["buys"]
    assert (s.first_buy.isoformat(), s.last_buy.isoformat()) == (
        V1_QLD["first_buy"],
        V1_QLD["last_buy"],
    )
    assert s.invested == pytest.approx(V1_QLD["invested"], abs=1)


@pytest.mark.parametrize("rule", BACKTEST_RULES, ids=BACKTEST_RULES)
def test_simulate_with_rule_summary_and_daily_equal_simulate_rule(rule: str) -> None:
    """두 함수는 같은 계산 루프를 쓴다 (설계 메모 _run_rule). simulate_rule의 7개 값과 daily가 그대로 같다."""
    sim, strategy = _with_rule(rule), _strategy(rule)
    s = sim.summary
    assert s.value == strategy.value
    assert s.invested == strategy.invested
    assert s.return_pct == strategy.return_pct
    assert s.xirr_pct == strategy.xirr_pct
    assert s.avg_cost_asset == strategy.avg_cost_asset
    assert s.worst.value == strategy.worst_return_pct
    assert s.leftover_cash * s.eval_fx == strategy.leftover_cash_invest
    assert sim.daily == strategy.daily


def test_simulate_with_rule_none_matches_simulate() -> None:
    """rule none은 기본 적립이라 simulate(소수점 매수)와 같다: 매수 60줄, 평단가 $37.9743, 평가금 225,824,590원.
    다른 것은 원화 평단가뿐이다 (결정 d39)."""
    asset, fx = load_series("QLD"), load_series("USDKRW=X")
    basic, got = simulate(asset, fx, _v2_params()), _with_rule("none")
    s, b = got.summary, basic.summary
    assert len(got.buys) == len(basic.buys) == V2["metrics"]["buys"]
    assert (s.buys, s.first_buy, s.last_buy, s.eval_date) == (
        b.buys,
        b.first_buy,
        b.last_buy,
        b.eval_date,
    )
    assert s.listed_after_start is b.listed_after_start is False
    want = _summary_numbers(b)
    for field, value in _summary_numbers(s).items():
        assert value == pytest.approx(want[field], abs=RULE_SUMMARY_TOLERANCE[field]), field
    for got_x, want_x, tolerance in (
        (s.best, b.best, 0.01),
        (s.worst, b.worst, 0.01),
        (s.peak_value, b.peak_value, 1.0),
    ):
        assert got_x.date == want_x.date
        assert got_x.value == pytest.approx(want_x.value, abs=tolerance)
    for row, want_row in zip(got.buys, basic.buys, strict=True):
        assert (row.date, row.price, row.fx) == (want_row.date, want_row.price, want_row.fx)
        assert row.qty == pytest.approx(want_row.qty, abs=1e-4), row.date
        assert row.cum_qty == pytest.approx(want_row.cum_qty, abs=1e-4), row.date
        assert row.avg_cost_asset == pytest.approx(want_row.avg_cost_asset, abs=0.01), row.date
        assert row.invested == pytest.approx(want_row.invested, abs=1), row.date
        assert row.cash == pytest.approx(want_row.cash, abs=0.01), row.date


@pytest.mark.parametrize("rule", BACKTEST_RULES, ids=BACKTEST_RULES)
def test_simulate_with_rule_buys_one_row_per_buy_day_ending_at_summary(rule: str) -> None:
    """buys는 매수일(돈을 넣은 날)마다 한 줄이다. 날짜·가격·환율·누적 투자금은 기본 적립(simulate)과 같고,
    마지막 줄의 누적 수량·평단가·남은 현금이 summary와 맞는다. analyze가 9-4 달러 원가를 이 줄로 센다."""
    asset, fx = load_series("QLD"), load_series("USDKRW=X")
    basic = simulate(asset, fx, _v2_params())
    got = _with_rule(rule)
    s = got.summary
    assert len(got.buys) == s.buys == V2["metrics"]["buys"]
    assert [(r.date, r.price, r.fx) for r in got.buys] == [
        (r.date, r.price, r.fx) for r in basic.buys
    ]
    assert [r.invested for r in got.buys] == pytest.approx([r.invested for r in basic.buys], abs=1)
    assert sum(r.qty for r in got.buys) == pytest.approx(s.shares, abs=1e-4)
    last = got.buys[-1]
    assert last.cum_qty == pytest.approx(s.shares, abs=1e-4)
    assert last.avg_cost_asset == pytest.approx(s.avg_cost_asset, abs=0.01)
    assert last.invested == pytest.approx(s.invested, abs=1)
    assert last.cash == pytest.approx(s.leftover_cash, abs=0.01)


def test_simulate_with_rule_switch_rest_days_are_zero_qty_rows() -> None:
    """레버리지 전환에서 쉰 매수일도 줄이 있고 qty는 0이다 (정수 주 모드와 같다). 9-8: 15줄
    (v2.strategies.switch.rule_days). 쉰 날은 보유 수량이 그대로이고 넣은 돈이 현금으로 쌓인다."""
    buys = _with_rule("switch").buys
    rests = [i for i, row in enumerate(buys) if row.qty == 0]
    assert len(rests) == V2["strategies"]["switch"]["rule_days"]
    for i in rests:
        if i == 0:
            continue
        assert buys[i].cum_qty == buys[i - 1].cum_qty, buys[i].date
        assert buys[i].cash > buys[i - 1].cash, buys[i].date


@pytest.mark.parametrize("rule", BACKTEST_RULES, ids=BACKTEST_RULES)
def test_simulate_with_rule_avg_cost_invest_is_none(rule: str) -> None:
    """결정 d39: 규칙 매수에는 평단가(투자 통화)가 없다. summary와 buys 모두 None."""
    got = _with_rule(rule)
    assert got.summary.avg_cost_invest is None
    assert [row.avg_cost_invest for row in got.buys] == [None] * len(got.buys)


@pytest.mark.parametrize("rule", BACKTEST_RULES, ids=BACKTEST_RULES)
def test_simulate_with_rule_whole_shares_flag_is_ignored(rule: str) -> None:
    """9-6, 결정 d28: 규칙 매수는 소수점 매수로 계산하고 p.fractional은 보지 않는다."""
    assert _with_rule(rule, fractional=False) == _with_rule(rule)


def test_simulate_with_rule_switch_cross_exchange_matches_v2_reference() -> None:
    """9-8 다른 거래소 레버리지 전환 (결정 d29): 005930.KS를 QQQ 200일선으로, 원화. 평가금 298,106,846원,
    +148.42%, XIRR 37.64%, 평단가 76,241.12원. 쉰 매수일 14줄은 qty 0이다."""
    want = V2["switch_cross_exchange"]
    asset, ref = load_series("005930.KS"), load_series(V2["switch_ref"])
    got = engine.simulate_with_rule(asset, None, ref, _v2_params(), "switch", ma_days=V2["ma_days"])
    _assert_rule_summary(got.summary, want)
    assert len(got.buys) == got.summary.buys
    assert sum(1 for row in got.buys if row.qty == 0) == want["rule_days"]


@pytest.mark.parametrize("rule", BACKTEST_RULES, ids=BACKTEST_RULES)
def test_analyze_rule_result_fx_effect_matches_v2_metrics(rule: str) -> None:
    """9-4: 환율 효과(−746,367원)와 평균 매수 환율(1,352.57원)은 매수 방식과 상관없다. 쉰 날도 넣은 돈은
    그날 환율로 바꿨으니 buys 줄로 센다. 주가 효과 + 환율 효과 = 그 규칙의 손익."""
    asset, fx = load_series("QLD"), load_series("USDKRW=X")
    params = _v2_params()
    sim = _with_rule(rule)
    a = analyze(sim, asset, fx, params.end, tax_fx=1.0)
    assert a.fx_effect == pytest.approx(V2["metrics"]["fx_effect"], abs=1)
    assert a.avg_buy_fx == pytest.approx(V2["metrics"]["avg_buy_fx"], abs=0.01)
    assert a.price_effect + a.fx_effect == pytest.approx(sim.summary.profit, abs=1)


def test_simulate_with_rule_lump_sum_raises_value_error() -> None:
    """F-17에 일시금은 없다 (전략 비교 전용). 호출 계약 위반이라 데이터 오류(EngineError)가 아니다."""
    with pytest.raises(ValueError) as excinfo:  # noqa: PT011 - 메시지는 설계에 없다
        _with_rule("lump_sum")
    assert not isinstance(excinfo.value, EngineError)


def test_simulate_with_rule_unknown_rule_raises_value_error() -> None:
    """검사 순서와 메시지는 simulate_rule 그대로다 (설계 메모 _run_rule)."""
    with pytest.raises(ValueError, match="알 수 없는 전략"):
        _with_rule("dca_x")


def test_simulate_with_rule_switch_without_reference_raises_value_error() -> None:
    asset, fx = load_series("QLD"), load_series("USDKRW=X")
    with pytest.raises(ValueError, match="기준 종목"):
        engine.simulate_with_rule(asset, fx, None, _v2_params(), "switch", ma_days=V2["ma_days"])


def test_simulate_with_rule_without_buy_days_in_period_raises_engine_error() -> None:
    with pytest.raises(EngineError, match="매수일"):
        _with_rule("ma_dip", start=date(2030, 1, 1), end=date(2030, 2, 1))


def test_simulate_with_rule_fx_starting_after_first_buy_raises_engine_error() -> None:
    """환율이 2024년부터만 있으면 첫 매수일(2021-12-01)에 환율이 없다 (3절)."""
    asset, fx = load_series("QLD"), load_series("USDKRW=X")
    cut = next(i for i, d in enumerate(fx.dates) if d >= date(2024, 1, 1))
    short_fx = Series(fx.symbol, fx.currency, fx.dates[cut:], fx.close[cut:])
    with pytest.raises(EngineError, match="환율"):
        engine.simulate_with_rule(asset, short_fx, None, _v2_params(), "ma_dip", ma_days=200)


def test_simulate_with_rule_listed_after_start_is_flagged() -> None:
    """종목 데이터가 시작일보다 늦게 시작하면 listed_after_start다 (simulate와 같은 뜻, main의 listed_from)."""
    got = _with_rule("ma_dip", start=date(2020, 1, 1))
    assert got.summary.listed_after_start is True
    assert got.summary.first_buy >= load_series("QLD").dates[0]


# ---------- 이슈 #62: 매수 내역 두 열, 산 매수만 세는 싸게 산 횟수 (F-14·F-16, 9-1, 결정 d58·d59) ----------

# 9-8 매수 내역 1·14·60회(buys[0]·[13]·[59])의 그날 수익률·이 회차 지금. 날짜 키 순서가 회차 순서다
BUY_ROWS: dict[str, dict[str, float]] = V2["buy_rows"]
BUY_ROW_INDEXES = (0, 13, 59)
# 9-8 매수 규칙 결과의 산 횟수(qty > 0인 매수일 수)와 싸게 산 횟수
RULE_BOUGHT: dict[str, dict[str, int]] = V2["rule_bought"]
# 7절 "월15일 수수료 0.25%" 사례의 수수료 (비율 0.0025)
FEE: float = next(c for c in EXPECTED["cases"] if CASE_IDS[c["name"]] == "monthly15-krw2m-fee0.25")[
    "fee"
]
# 7절 매일 10만원 사례의 주기·금액. 9-8 기간에 넣으면 마지막 거래일 2026-11-23이 매수일이다
DAILY_BUY: dict[str, Any] = {
    "freq": DAILY_CASE["freq"],
    "anchor": DAILY_CASE["anchor"],
    "amount": float(DAILY_CASE["amount"]),
}


def _basic(**changes: Any) -> engine.SimResult:
    """9-8 조건(QLD, 원화)을 기본 적립(simulate)으로. changes로 Params 항목을 바꾼다."""
    result: engine.SimResult = _run("QLD", _v2_params(**changes))
    return result


# 9-8 조건을 매수 방식마다 계산한다. 이 회차 지금이 매수 방식과 상관없이 같은 식인지 볼 때 쓴다
BUY_METHODS: dict[str, Callable[..., engine.SimResult]] = {
    "fractional": _basic,
    "whole-shares": lambda **changes: _basic(fractional=False, **changes),
    "ma-dip": lambda **changes: _with_rule("ma_dip", **changes),
    "ma-hot": lambda **changes: _with_rule("ma_hot", **changes),
    "switch": lambda **changes: _with_rule("switch", **changes),
}
# 그날 수익률이 같은 날 daily 값인지 볼 결과. 남은 현금(정수 주·매수 규칙)과 쉰 날, 마지막 거래일 매수를 넣는다
RETURN_PCT_CASES: dict[str, Callable[[], engine.SimResult]] = {
    "monthly-fractional": _basic,
    "monthly-fee0.25": lambda: _basic(fee=FEE),
    "monthly-switch": lambda: _with_rule("switch"),
    "daily-fractional": lambda: _basic(**DAILY_BUY),
    "daily-whole-shares": lambda: _basic(fractional=False, **DAILY_BUY),
    "daily-ma-dip": lambda: _with_rule("ma_dip", **DAILY_BUY),
}
LAST_DAY_BUY_CASES = [case for case in RETURN_PCT_CASES if case.startswith("daily-")]

# 정수 주만 매월 1일 100원, 1~2월 150원·3~6월 400원 (손으로 셀 수 있는 사례). 1월 2일(현금 100원)과
# 3~5월(150·250·350원)은 한 주 값이 모자라 사지 않는다. 2월 1일 150원·6월 3일 400원에 한 주씩 사서
# 평단가 275원, 평가 가격 400원이다. 1월 2일은 둘보다 싸지만 사지 않은 날이다
STEP_DAYS = _weekdays(date(2024, 1, 1), date(2024, 6, 28), frozenset({date(2024, 1, 1)}))
STEP = Series("STEP", "KRW", STEP_DAYS, [150.0 if d.month <= 2 else 400.0 for d in STEP_DAYS])
STEP_PARAMS = Params(
    date(2024, 1, 1), date(2024, 6, 28), "monthly", 1, 100.0, "KRW", fractional=False
)


# 9-8 기준값


@pytest.mark.parametrize(
    "method", ["simulate", "with-rule-none"], ids=["simulate", "with-rule-none"]
)
def test_buy_rows_reference_case_return_and_lot_return_match_v2_buy_rows(method: str) -> None:
    """9-8 매수 내역 두 열 (결정 d59): 1회 2021-12-01 0.00% / +93.09%, 14회 2023-01-03 −33.54% / +340.54%,
    60회 2026-11-02 +107.23% / −9.19% (±0.01%p). 기본 적립은 simulate와 simulate_with_rule(none)이 같다."""
    result = _basic() if method == "simulate" else _with_rule("none")
    assert [result.buys[k].date.isoformat() for k in BUY_ROW_INDEXES] == list(BUY_ROWS)
    for k in BUY_ROW_INDEXES:
        row = result.buys[k]
        want = BUY_ROWS[row.date.isoformat()]
        assert row.return_pct == pytest.approx(want["return_pct"], abs=0.01), row.date
        assert row.lot_return_pct == pytest.approx(want["lot_return_pct"], abs=0.01), row.date


# 그날 수익률 (9-1, 5절)


@pytest.mark.parametrize("case", list(RETURN_PCT_CASES), ids=list(RETURN_PCT_CASES))
def test_buy_rows_return_pct_equals_daily_return_pct_on_buy_day(case: str) -> None:
    """9-1 그날 수익률 = 그 매수일의 수익률 추이 값 (5절, 결정 d59). 새 공식이 아니라 같은 날 daily 값이라
    정수 주·매수 규칙의 남은 현금도 들어가고, 쉰 날(qty 0)에도 값이 있다."""
    result = RETURN_PCT_CASES[case]()
    daily = {row.date: row.return_pct for row in result.daily}
    for row in result.buys:
        assert row.return_pct == pytest.approx(daily[row.date], abs=1e-6), row.date


@pytest.mark.parametrize("case", LAST_DAY_BUY_CASES, ids=LAST_DAY_BUY_CASES)
def test_buy_rows_last_trading_day_buy_return_pct_is_revalued_at_eval_fx(case: str) -> None:
    """매일 매수면 마지막 거래일 2026-11-23이 매수일이다. 그날 수익률은 평가 환율(끝날짜 11-24 기준)로 다시
    평가한 값이라 daily 마지막 값·summary.return_pct와 같다 (5절 끝). 그날 환율로 평가하면 약 0.02%p 다르다."""
    result = RETURN_PCT_CASES[case]()
    last = result.buys[-1]
    assert last.date == result.daily[-1].date == result.summary.eval_date
    # 이 테스트가 가려내는지: 마지막 매수일의 환율과 평가 환율이 다르다
    assert engine.rate_on(load_series("USDKRW=X"), last.date) != result.summary.eval_fx
    assert last.return_pct == pytest.approx(result.daily[-1].return_pct, abs=1e-6)
    assert last.return_pct == pytest.approx(result.summary.return_pct, abs=1e-6)


# 이 회차 지금 (9-1)


@pytest.mark.parametrize("method", list(BUY_METHODS), ids=list(BUY_METHODS))
def test_buy_rows_lot_return_with_fee_is_one_minus_fee_times_without_fee(method: str) -> None:
    """9-1 이 회차 지금 (결정 d59): 그날 산 몫의 원가가 매수 가격 × 매수 환율 ÷ (1 − f)라서, 수수료 0.25%면
    같은 회차의 (1 + 이 회차 지금)이 수수료 0일 때의 (1 − 0.0025)배다. 정수 주·매수 규칙도 같은 식이다.
    두 결과에서 모두 산 회차만 비교한다."""
    run = BUY_METHODS[method]
    base, with_fee = run(), run(fee=FEE)
    assert [row.date for row in base.buys] == [row.date for row in with_fee.buys]
    pairs = [
        (b, f) for b, f in zip(base.buys, with_fee.buys, strict=True) if b.qty > 0 and f.qty > 0
    ]
    assert pairs
    for b, f in pairs:
        assert b.lot_return_pct is not None, b.date
        assert f.lot_return_pct is not None, b.date
        want = (1 + b.lot_return_pct / 100) * (1 - FEE)
        assert 1 + f.lot_return_pct / 100 == pytest.approx(want, rel=1e-12), b.date


@pytest.mark.parametrize(
    "method",
    [m for m in BUY_METHODS if m != "fractional"],
    ids=[m for m in BUY_METHODS if m != "fractional"],
)
def test_buy_rows_lot_return_on_bought_day_is_same_across_buy_methods(method: str) -> None:
    """이 회차 지금은 그날 가격·환율, 평가 가격·환율, 수수료로만 정해진다 (9-1). 정수 주·매수 규칙에서 산
    회차는 같은 날 기본 적립(소수점) 회차와 값이 같다. 앞서 모은 현금으로 산 몫도 그 매수일의 환율로 본다."""
    basic = {row.date: row.lot_return_pct for row in _basic().buys}
    bought = [row for row in BUY_METHODS[method]().buys if row.qty > 0]
    assert bought
    for row in bought:
        assert row.lot_return_pct == pytest.approx(basic[row.date], abs=1e-6), row.date


def test_buy_rows_switch_rest_days_have_no_lot_return() -> None:
    """레버리지 전환에서 쉰 15줄(qty 0)은 이 회차 지금이 None이고 산 45줄은 값이 있다 (9-1, 결정 d59).
    쉰 줄의 그날 수익률은 값이 있다 (위 daily 테스트의 monthly-switch)."""
    buys = _with_rule("switch").buys
    assert [row.lot_return_pct is None for row in buys] == [row.qty == 0 for row in buys]
    assert sum(1 for row in buys if row.qty == 0) == V2["strategies"]["switch"]["rule_days"]
    bought = sum(1 for row in buys if row.lot_return_pct is not None)
    assert bought == RULE_BOUGHT["switch"]["bought"]


def test_buy_rows_whole_shares_unaffordable_days_have_no_lot_return() -> None:
    """정수 주만 매일 10만원이면 QLD 한 주 값이 모자라 사지 않은 날(qty 0)이 있다. 그날은 이 회차 지금이
    None이고, 산 날은 값이 있다."""
    buys = _basic(fractional=False, **DAILY_BUY).buys
    assert any(row.qty == 0 for row in buys)  # 이 테스트가 가려내는지: 못 산 날이 있다
    assert [row.lot_return_pct is None for row in buys] == [row.qty == 0 for row in buys]


def test_buy_rows_whole_shares_step_prices_lot_return_only_on_bought_days() -> None:
    """손으로 센 사례 (STEP): 못 산 1월·3~5월은 None, 2월 1일(150원에 사서 지금 400원)은 +166.67%, 6월 3일
    (400원에 사서 지금 400원)은 0%다. 수수료 0이라 (1 − f)는 1이다."""
    buys = simulate(STEP, None, STEP_PARAMS).buys
    assert [row.qty for row in buys] == [0, 1, 0, 0, 0, 1]
    assert [row.lot_return_pct for row in buys] == [
        None,
        pytest.approx(166.67, abs=0.01),
        None,
        None,
        None,
        pytest.approx(0.0, abs=0.01),
    ]


# 싸게 산 횟수 (9-1, 결정 d58)


def test_analyze_whole_shares_zero_qty_days_are_not_counted_as_cheap_buys() -> None:
    """9-1: 산 수량이 0인 매수일은 싸게 산 횟수에 세지 않는다. STEP의 1월 2일(150원)은 평가 가격 400원과
    평단가 275원보다 싸지만 사지 않았으니 빠지고, 2월 1일 한 번만 센다 (산 2번 중 1번·1번)."""
    result = simulate(STEP, None, STEP_PARAMS)
    assert (result.summary.avg_cost_asset, result.summary.eval_price) == (275.0, 400.0)
    a = analyze(result, STEP, None, STEP_PARAMS.end, tax_fx=1.0)
    assert (a.buys_below_eval_price, a.buys_below_avg_cost) == (1, 1)


@pytest.mark.parametrize("rule", list(RULE_BOUGHT), ids=list(RULE_BOUGHT))
def test_analyze_rule_result_buy_counts_skip_zero_qty_days_match_v2_rule_bought(rule: str) -> None:
    """9-8 (결정 d58): 이평선 아래 2배·위 절반은 60번 중 51번·22번, 과열 때 절반은 51번·23번, 레버리지 전환은
    쉰 15번을 빼고 산 45번 중 36번·12번이다. 산 횟수는 qty가 0보다 큰 buys 줄 수다."""
    asset, fx = load_series("QLD"), load_series("USDKRW=X")
    sim = _with_rule(rule)
    a = analyze(sim, asset, fx, _v2_params().end, tax_fx=1.0)
    want = RULE_BOUGHT[rule]
    assert sum(1 for row in sim.buys if row.qty > 0) == want["bought"]
    assert (a.buys_below_eval_price, a.buys_below_avg_cost) == (
        want["buys_below_eval_price"],
        want["buys_below_avg_cost"],
    )


def test_analyze_rule_none_buy_counts_stay_v2_metrics() -> None:
    """기본 적립은 쉰 날이 없어 simulate_with_rule(none)도 v2.metrics 그대로 60번 중 51번·24번이다."""
    asset, fx = load_series("QLD"), load_series("USDKRW=X")
    a = analyze(_with_rule("none"), asset, fx, _v2_params().end, tax_fx=1.0)
    m = V2["metrics"]
    assert (a.buys_below_eval_price, a.buys_below_avg_cost) == (
        m["buys_below_eval_price"],
        m["buys_below_avg_cost"],
    )


# ---------- 이슈 #74: 환율 변동 제외 (F-24, 9-9) ----------

# 9-9 기준값: 9-8 조건(QLD, 매월 1일 200만원, 원화)을 환율 변동 없이 계산한 값. 키는 v2와 같다
FX_OFF: dict[str, Any] = V2["fx_off"]
FX_OFF_METRICS: dict[str, Any] = FX_OFF["metrics"]
# 9-8 달러 양도세의 원/달러 환율. 같은 통화(달러로 QQQ) 사례의 양도세 환율로 쓴다
DOLLAR_TAX_FX: float = V2["dollar_tax"]["tax_fx"]
# 9-9: 종목 통화가 투자 통화와 같으면 켬과 같다. 사례 id → (7절 사례 id, 종목, 양도세 환율)
SAME_CURRENCY_CASES: dict[str, tuple[str, str, float]] = {
    "monthly1-usd1500-QQQ": ("monthly1-usd1500", "QQQ", DOLLAR_TAX_FX),
    "monthly1-krw2m-005930": ("monthly1-krw2m-005930", "005930.KS", 1.0),
}
# 같은 통화 사례를 계산하는 방법들. 받는 것: 종목, 조건, 양도세 환율. 기준 종목은 9-8과 같은 QQQ 200일선
SAME_CURRENCY_RUNS: dict[str, Callable[[Series, Params, float], object]] = {
    "simulate": lambda asset, p, tax_fx: simulate(asset, None, p),
    "with-rule-ma-dip": lambda asset, p, tax_fx: engine.simulate_with_rule(
        asset, None, load_series(V2["switch_ref"]), p, "ma_dip", ma_days=V2["ma_days"]
    ),
    "with-rule-switch": lambda asset, p, tax_fx: engine.simulate_with_rule(
        asset, None, load_series(V2["switch_ref"]), p, "switch", ma_days=V2["ma_days"]
    ),
    "rule-lump-sum": lambda asset, p, tax_fx: simulate_rule(asset, None, None, p, "lump_sum"),
    "analyze": lambda asset, p, tax_fx: analyze(
        simulate(asset, None, p), asset, None, p.end, tax_fx=tax_fx
    ),
}
# fx_excluded 값 (설계 메모: fx가 있고 include_fx가 꺼졌을 때만 True). 사례 id → (계산, 기대값)
FX_EXCLUDED_CASES: dict[str, tuple[Callable[[], engine.SimResult], bool]] = {
    "qld-krw-fx-on": (_basic, False),
    "qld-krw-fx-off": (lambda: _basic(include_fx=False), True),
    "qld-krw-fx-off-whole-shares": (lambda: _basic(fractional=False, include_fx=False), True),
    "qld-krw-fx-off-ma-dip": (lambda: _with_rule("ma_dip", include_fx=False), True),
    "qqq-usd-fx-off": (
        lambda: _run("QQQ", _v2_params(amount=1500.0, currency="USD", include_fx=False)),
        False,
    ),
    "005930-krw-fx-off": (lambda: _run("005930.KS", _v2_params(include_fx=False)), False),
}
# 매수 규칙이 끝날에 남긴 현금이 있는 사례: 사례 id → (규칙, Params 바꿀 것). 레버리지 전환은 2022년에
# 쉬어서 끝날짜를 2022-12-30으로 당기면 현금이 남는다 (9-8 끝날짜에는 0)
LEFTOVER_CASES: dict[str, tuple[str, dict[str, Any]]] = {
    "ma-dip": ("ma_dip", {}),
    "ma-hot": ("ma_hot", {}),
    "switch-end-2022-12-30": ("switch", {"end": date(2022, 12, 30)}),
}


def _fx_off_analysis() -> Analysis:
    """9-8 조건을 환율 변동 없이 simulate하고 analyze한다 (원화 투자라 tax_fx 1)."""
    return _analyze("QLD", _v2_params(include_fx=False))


def _qld_run(method: str, fx: Series, **changes: Any) -> engine.SimResult:
    """9-8 조건 QLD를 주어진 환율로 계산한다. method는 fractional(simulate) 또는 매수 규칙 이름."""
    asset, ref = load_series("QLD"), load_series(V2["switch_ref"])
    params = _v2_params(**changes)
    if method == "fractional":
        return simulate(asset, fx, params)
    return engine.simulate_with_rule(asset, fx, ref, params, method, ma_days=V2["ma_days"])


def _bought_at(row: engine.BuyRow) -> tuple[Any, ...]:
    """매수 때 정해지는 매수 내역 값 (9-9: 환율 변동을 빼도 바뀌지 않는다)."""
    return (
        row.date,
        row.price,
        row.fx,
        row.qty,
        row.cum_qty,
        row.avg_cost_asset,
        row.avg_cost_invest,
        row.invested,
        row.cash,
    )


def _fixed_summary(s: engine.Summary) -> tuple[Any, ...]:
    """매수 때 정해지는 요약 값: 매수 횟수, 투자금, 수량, 남은 현금(종목 통화), 평단가 둘, 평가 가격."""
    return (
        s.buys,
        s.first_buy,
        s.last_buy,
        s.invested,
        s.shares,
        s.leftover_cash,
        s.avg_cost_asset,
        s.avg_cost_invest,
        s.eval_date,
        s.eval_price,
        s.listed_after_start,
    )


# 입력과 결과 모양


def test_params_include_fx_defaults_to_true() -> None:
    """F-24: 환율 변동 포함이 기본이다. 기존 호출은 그대로 3절 평가 환율로 계산한다."""
    assert _v2_params().include_fx is True


@pytest.mark.parametrize("case", list(FX_EXCLUDED_CASES), ids=list(FX_EXCLUDED_CASES))
def test_sim_result_fx_excluded_true_only_when_fx_off_and_currencies_differ(case: str) -> None:
    """SimResult.fx_excluded = 환율이 있고(fx가 None이 아님) include_fx가 꺼졌다. 같은 통화면 끄더라도 False다."""
    run, want = FX_EXCLUDED_CASES[case]
    assert run().fx_excluded is want


def test_sim_result_without_fx_excluded_raises_type_error() -> None:
    """설계 메모: fx_excluded는 기본값이 없다. 결과가 자기 평가 방식을 늘 들고 가 analyze와 어긋나지 않는다."""
    s = _basic().summary
    with pytest.raises(TypeError, match="fx_excluded"):
        engine.SimResult("QLD", "USD", s, [], [])


# 9-9 기준값 (expected.json v2.fx_off)


@pytest.mark.parametrize(
    "method", ["simulate", "with-rule-none"], ids=["simulate", "with-rule-none"]
)
def test_simulate_fx_off_reference_case_summary_matches_v2_fx_off_none(method: str) -> None:
    """9-9: 평가금 227,237,947원, +89.36%, XIRR 26.01%, 최저 −42.48%, 평단가 $37.9743. 평가에 쓴 환율은
    평균 매수 환율 1,352.57원이다 (결정 d74). simulate와 simulate_with_rule(none)이 같다."""
    if method == "simulate":
        result = _basic(include_fx=False)
    else:
        result = _with_rule("none", include_fx=False)
    s = result.summary
    _assert_rule_summary(s, FX_OFF["strategies"]["none"])
    assert s.eval_fx == pytest.approx(FX_OFF_METRICS["avg_buy_fx"], abs=0.01)
    assert s.profit == pytest.approx(FX_OFF_METRICS["profit"], abs=1)
    assert s.buys == FX_OFF_METRICS["buys"]


def test_analyze_fx_off_drawdown_and_underwater_match_v2_fx_off_metrics() -> None:
    """9-9 → 9-1: 최대 낙폭 −39.73% (2025-04-08), 원금 아래 344일 / 1,250 거래일, 가장 길게 338 거래일
    (2022-01-05 ~ 2023-05-11 회복), 마지막으로 원금 아래 2023-05-12. 싸게 산 횟수는 켬과 같다."""
    a, m = _fx_off_analysis(), FX_OFF_METRICS
    assert a.max_drawdown is not None
    assert a.max_drawdown.date == date.fromisoformat(m["max_drawdown"]["date"])
    assert a.max_drawdown.value == pytest.approx(m["max_drawdown"]["pct"], abs=0.01)
    assert (a.underwater_days, a.trading_days) == (m["underwater_days"], m["trading_days"])
    assert a.underwater_pct == pytest.approx(m["underwater_pct"], abs=0.01)
    assert a.longest_underwater is not None
    longest = m["longest_underwater"]
    assert a.longest_underwater.days == longest["days"]
    assert a.longest_underwater.start.isoformat() == longest["start"]
    assert a.longest_underwater.recovered is not None
    assert a.longest_underwater.recovered.isoformat() == longest["recovered"]
    assert a.last_underwater == date.fromisoformat(m["last_underwater"])
    assert a.buys_below_eval_price == m["buys_below_eval_price"]
    assert a.buys_below_avg_cost == m["buys_below_avg_cost"]


def test_analyze_fx_off_years_and_months_match_v2_fx_off_metrics() -> None:
    """9-9 → 9-2·9-3: 2022년 누적 −35.23% (주가 등락 −60.64%는 그대로), 월 최고 2026-04 +32.87%,
    최저 2022-04 −26.03%, 59달 중 34달 오름. 월별은 월말 종가만으로 잰다 (결정 d73)."""
    a, m = _fx_off_analysis(), FX_OFF_METRICS
    years = {str(y.year): y for y in a.years}
    assert list(years) == list(m["years"])
    for year, want in m["years"].items():
        assert years[year].return_pct == pytest.approx(want["return_pct"], abs=0.01), year
        if want["price_change_pct"] is None:
            assert years[year].price_change_pct is None, year
        else:
            change = pytest.approx(want["price_change_pct"], abs=0.01)
            assert years[year].price_change_pct == change, year
    assert len(a.months) == m["months"]["count"]
    assert sum(1 for x in a.months if x.return_pct > 0) == m["months"]["up"]
    best = max(a.months, key=lambda x: x.return_pct)
    worst = min(a.months, key=lambda x: x.return_pct)
    assert (best.month, worst.month) == (
        m["months"]["best"]["month"],
        m["months"]["worst"]["month"],
    )
    assert best.return_pct == pytest.approx(m["months"]["best"]["return_pct"], abs=0.01)
    assert worst.return_pct == pytest.approx(m["months"]["worst"]["return_pct"], abs=0.01)


def test_analyze_fx_off_profit_split_and_tax_match_v2_fx_off_metrics() -> None:
    """9-9 → 9-4·9-5: 주가 효과 107,237,947원 = 손익, 환율 효과 0, 평균 매수 환율 1,352.57원은 그대로,
    양도세 23,042,348원, 세후 손익 84,195,599원."""
    a, m = _fx_off_analysis(), FX_OFF_METRICS
    assert a.price_effect == pytest.approx(m["price_effect"], abs=1)
    assert a.fx_effect == pytest.approx(m["fx_effect"], abs=1)
    assert a.avg_buy_fx == pytest.approx(m["avg_buy_fx"], abs=0.01)
    assert a.tax == pytest.approx(m["tax"], abs=1)
    assert a.profit_after_tax == pytest.approx(m["profit_after_tax"], abs=1)


@pytest.mark.parametrize("rule", RULES, ids=RULES)
def test_simulate_rule_fx_off_matches_v2_fx_off_strategies(rule: str) -> None:
    """9-9 전략 (200일선, 기준 종목 QQQ): 남은 현금도 평균 매수 환율로 평가한다. 평단가·rule_days는 켬과 같다."""
    got, want = _strategy(rule, include_fx=False), FX_OFF["strategies"][rule]
    assert got.value == pytest.approx(want["value"], abs=1)
    assert got.return_pct == pytest.approx(want["return_pct"], abs=0.01)
    assert got.xirr_pct == pytest.approx(want["xirr_pct"], abs=0.01)
    assert got.avg_cost_asset == pytest.approx(want["avg_cost_asset"], abs=0.01)
    assert got.worst_return_pct == pytest.approx(want["worst_return_pct"], abs=0.01)
    assert got.leftover_cash_invest == pytest.approx(want["leftover_cash_invest"], abs=1)
    assert got.rule_days == want["rule_days"]


@pytest.mark.parametrize("rule", BACKTEST_RULES, ids=BACKTEST_RULES)
def test_simulate_with_rule_fx_off_matches_v2_fx_off_strategies(rule: str) -> None:
    """매수 규칙(F-17)도 같은 루프라 9-9 전략 줄과 같다. 남은 현금은 leftover_cash × eval_fx로 본다."""
    _assert_rule_summary(_with_rule(rule, include_fx=False).summary, FX_OFF["strategies"][rule])


@pytest.mark.parametrize(
    "method", ["simulate", "with-rule-none"], ids=["simulate", "with-rule-none"]
)
def test_buy_rows_fx_off_reference_case_match_v2_fx_off_buy_rows(method: str) -> None:
    """9-9: 1회 2021-12-01 0.00 / +69.92, 14회 2023-01-03 −33.56 / +316.27, 60회 2026-11-02 +111.46 / −10.45.
    그날 수익률은 끔의 수익률 추이, 이 회차 지금은 종목 통화 수익률이다 (결정 d72)."""
    if method == "simulate":
        result = _basic(include_fx=False)
    else:
        result = _with_rule("none", include_fx=False)
    want_rows: dict[str, dict[str, float]] = FX_OFF["buy_rows"]
    assert [result.buys[k].date.isoformat() for k in BUY_ROW_INDEXES] == list(want_rows)
    for k in BUY_ROW_INDEXES:
        row = result.buys[k]
        want = want_rows[row.date.isoformat()]
        assert row.return_pct == pytest.approx(want["return_pct"], abs=0.01), row.date
        assert row.lot_return_pct == pytest.approx(want["lot_return_pct"], abs=0.01), row.date


def test_start_sweep_fx_off_matches_v2_fx_off_start_sweep() -> None:
    """9-9 → 9-7: 시작 시점 바꿔 보기도 끔으로 계산한다. 2025-04 시작은 +5.30% (켬은 −0.71%)."""
    asset, fx = load_series("QLD"), load_series("USDKRW=X")
    got = start_sweep(asset, fx, _v2_params(include_fx=False))
    assert list(got) == list(FX_OFF["start_sweep"])
    for month, ret in FX_OFF["start_sweep"].items():
        assert got[month] == pytest.approx(ret, abs=0.01), month


def test_anchor_sweep_fx_off_equals_v2_anchor_sweep() -> None:
    """9-9: 매수일 바꿔 보기는 평단가(종목 통화)라 끄더라도 켬의 v2.anchor_sweep과 같다."""
    asset, fx = load_series("QLD"), load_series("USDKRW=X")
    got = anchor_sweep(asset, fx, _v2_params(include_fx=False))
    assert list(got) == [int(a) for a in V2["anchor_sweep"]]
    for anchor, avg in V2["anchor_sweep"].items():
        assert got[int(anchor)] == pytest.approx(avg, abs=0.01), anchor


def test_simulate_fx_off_whole_shares_matches_v2_fx_off_integer() -> None:
    """9-9 정수 주만: 평가금 227,255,019원 (+89.38%), XIRR 26.02%, 남은 현금 $35.0968도 평균 매수 환율로
    평가한다. eval_fx는 남은 현금까지 든 달러 원가로 낸 평균 매수 환율이다 (9-4, 결정 d26)."""
    want = FX_OFF["integer"]
    s = _basic(fractional=False, include_fx=False).summary
    assert s.buys == want["buys"]
    assert (s.first_buy.isoformat(), s.last_buy.isoformat()) == (
        want["first_buy"],
        want["last_buy"],
    )
    actual = {
        "invested": s.invested,
        "shares": s.shares,
        "leftover_cash_asset": s.leftover_cash,
        "avg_cost_asset": s.avg_cost_asset,
        "avg_cost_invest": s.avg_cost_invest,
        "eval_price": s.eval_price,
        "eval_fx": s.eval_fx,
        "value": s.value,
        "return_pct": s.return_pct,
        "xirr_pct": s.xirr_pct,
    }
    for field, tolerance in TOLERANCE.items():
        assert actual[field] == pytest.approx(want[field], abs=tolerance), field


# 같은 통화면 켬과 같다 (9-9)


@pytest.mark.parametrize("run", list(SAME_CURRENCY_RUNS), ids=list(SAME_CURRENCY_RUNS))
@pytest.mark.parametrize("case", list(SAME_CURRENCY_CASES), ids=list(SAME_CURRENCY_CASES))
def test_engine_same_currency_fx_off_result_equals_fx_on(case: str, run: str) -> None:
    """9-9: 종목 통화가 투자 통화와 같으면(fx None) include_fx를 보지 않는다. 7절 "월1일 1,500달러" QQQ와
    "월1일 200만원 삼성전자"의 simulate·simulate_with_rule·simulate_rule·analyze 결과가 ==로 같다."""
    case_id, symbol, tax_fx = SAME_CURRENCY_CASES[case]
    params = _params(next(c for c in EXPECTED["cases"] if CASE_IDS[c["name"]] == case_id))
    asset = load_series(symbol)
    on = SAME_CURRENCY_RUNS[run](asset, params, tax_fx)
    off = SAME_CURRENCY_RUNS[run](asset, replace(params, include_fx=False), tax_fx)
    assert off == on


# 매수 때 정해지는 값은 그대로 (9-9)


@pytest.mark.parametrize("method", list(BUY_METHODS), ids=list(BUY_METHODS))
def test_simulate_fx_off_keeps_buy_rows_fx_quantities_and_avg_costs_of_fx_on(method: str) -> None:
    """9-9: 매수는 그대로 매수일 환율로 한다. buys[].fx(매수 환율), 수량, 평단가(종목·투자 통화), 투자금,
    남은 현금(종목 통화), 평가 가격은 켬과 같다. 바뀌는 것은 평가뿐이다 (결정 d74)."""
    run = BUY_METHODS[method]
    on, off = run(), run(include_fx=False)
    assert [_bought_at(row) for row in off.buys] == [_bought_at(row) for row in on.buys]
    assert _fixed_summary(off.summary) == _fixed_summary(on.summary)
    assert [row.date for row in off.daily] == [row.date for row in on.daily]
    assert [row.invested for row in off.daily] == [row.invested for row in on.daily]


@pytest.mark.parametrize("fee", [0.0, FEE], ids=["fee0", "fee0.25"])
def test_simulate_fx_off_fractional_avg_cost_asset_times_eval_fx_equals_avg_cost_invest(
    fee: float,
) -> None:
    """9-9: 소수점 매수면 평단가(종목) × 평가에 쓴 환율 = 평단가(투자 통화)다. 둘 다 달러 원가·투자금을 같은
    수량으로 나눈 값이라 수수료가 있어도 같다 (반올림 전)."""
    s = _basic(fee=fee, include_fx=False).summary
    assert s.avg_cost_asset is not None
    assert s.avg_cost_invest is not None
    assert s.avg_cost_asset * s.eval_fx == pytest.approx(s.avg_cost_invest, rel=1e-12)


# 평가에 쓴 환율 = 그날까지의 평균 매수 환율 (9-9, 결정 d74)


@pytest.mark.parametrize("method", list(BUY_METHODS), ids=list(BUY_METHODS))
def test_simulate_fx_off_eval_fx_equals_fx_on_avg_buy_fx(method: str) -> None:
    """끔의 eval_fx는 켬 analyze의 평균 매수 환율(9-4, 1,352.57원)이다. 매수 방식과 상관없다 (결정 d26).
    끔 analyze의 avg_buy_fx도 그대로다 (buys[].fx로 다시 센다)."""
    asset, fx = load_series("QLD"), load_series("USDKRW=X")
    end = _v2_params().end
    run = BUY_METHODS[method]
    on, off = run(), run(include_fx=False)
    a_on = analyze(on, asset, fx, end, tax_fx=1.0)
    a_off = analyze(off, asset, fx, end, tax_fx=1.0)
    assert a_on.avg_buy_fx is not None
    assert off.summary.eval_fx == pytest.approx(a_on.avg_buy_fx, rel=1e-12)
    assert off.summary.eval_fx == pytest.approx(FX_OFF_METRICS["avg_buy_fx"], abs=0.01)
    assert a_off.avg_buy_fx == a_on.avg_buy_fx


@pytest.mark.parametrize("method", list(BUY_METHODS), ids=list(BUY_METHODS))
def test_simulate_fx_off_return_is_dollar_value_over_dollar_cost(method: str) -> None:
    """9-9: 끔 수익률 = 달러 평가금 ÷ 달러 원가 − 1 = (보유 수량 × 평가 가격 + 남은 현금) ÷ Σ(A ÷ r) − 1.
    켬 analyze의 9-4 값으로 쓰면 주가 효과 ÷ (투자금 + 환율 효과)다 (둘 다 평가 환율을 곱한 값)."""
    asset, fx = load_series("QLD"), load_series("USDKRW=X")
    run = BUY_METHODS[method]
    on, off = run(), run(include_fx=False)
    a_on = analyze(on, asset, fx, _v2_params().end, tax_fx=1.0)
    want = a_on.price_effect / (on.summary.invested + a_on.fx_effect) * 100
    assert off.summary.return_pct == pytest.approx(want, rel=1e-9)


@pytest.mark.parametrize("method", list(BUY_METHODS), ids=list(BUY_METHODS))
def test_simulate_fx_off_daily_ends_at_summary_and_buy_rows_follow_daily(method: str) -> None:
    """매일 10만원(마지막 거래일도 매수일). 끔이어도 마지막 daily는 요약과 같다: fx = eval_fx, value = 평가금
    (5절 끝). 그날 수익률(buys[].return_pct)은 끔의 같은 날 daily 값이다 (9-1)."""
    result = BUY_METHODS[method](include_fx=False, **DAILY_BUY)
    s, last = result.summary, result.daily[-1]
    assert last.fx == s.eval_fx
    assert last.value == s.value
    assert last.return_pct == pytest.approx(s.return_pct, abs=1e-9)
    daily = {row.date: row.return_pct for row in result.daily}
    for row in result.buys:
        assert row.return_pct == pytest.approx(daily[row.date], abs=1e-6), row.date
    assert result.buys[-1].date == last.date


def test_simulate_fx_off_daily_fx_changes_only_on_buy_days() -> None:
    """9-9: 그날의 평가 환율은 그날까지 투자금 ÷ 그날까지 달러 원가라 매수일에만 바뀐다 (DailyRow.fx, 결정 d74).
    켬은 그날 환율이라 매수일이 아닌 날에도 바뀐다."""
    on, off = _basic(), _basic(include_fx=False)
    buy_dates = {row.date for row in off.buys}

    def changed(rows: list[engine.DailyRow]) -> set[date]:
        return {rows[i].date for i in range(1, len(rows)) if rows[i].fx != rows[i - 1].fx}

    assert changed(on.daily) - buy_dates  # 이 테스트가 가려내는지: 켬은 매수일이 아닌 날에도 바뀐다
    assert changed(off.daily)
    assert changed(off.daily) <= buy_dates


# 이 회차 지금 (예외 ①, 결정 d72)


@pytest.mark.parametrize("method", list(BUY_METHODS), ids=list(BUY_METHODS))
def test_buy_rows_fx_off_lot_return_with_fee_is_one_minus_fee_times_without_fee(
    method: str,
) -> None:
    """끔: 이 회차 지금 = (1 − f) × 평가 가격 ÷ 매수 가격 − 1. 수수료 0.25%면 같은 회차의 (1 + 이 회차 지금)이
    수수료 0일 때의 (1 − 0.0025)배다. 두 결과에서 모두 산 회차만 비교한다."""
    run = BUY_METHODS[method]
    base, with_fee = run(include_fx=False), run(fee=FEE, include_fx=False)
    assert [row.date for row in base.buys] == [row.date for row in with_fee.buys]
    pairs = [
        (b, f) for b, f in zip(base.buys, with_fee.buys, strict=True) if b.qty > 0 and f.qty > 0
    ]
    assert pairs
    for b, f in pairs:
        assert b.lot_return_pct is not None, b.date
        assert f.lot_return_pct is not None, b.date
        want = (1 + b.lot_return_pct / 100) * (1 - FEE)
        assert 1 + f.lot_return_pct / 100 == pytest.approx(want, rel=1e-12), b.date


@pytest.mark.parametrize("method", ["fractional", "switch"], ids=["fractional", "switch"])
def test_buy_rows_fx_off_lot_return_equals_fx_on_lot_return_under_flat_fx(method: str) -> None:
    """결정 d72: 끔의 이 회차 지금은 그 회차의 매수 환율로 평가해 환율이 빠진 종목 통화 수익률이다. 그래서
    실제 환율로 끈 값이 환율이 내내 같은(환율 변동이 없는) 켬 값과 같다. 수수료 0.25%, 쉰 날은 둘 다 None."""
    fx = load_series("USDKRW=X")
    flat = replace(fx, close=[fx.close[-1]] * len(fx.close))
    off = _qld_run(method, fx, fee=FEE, include_fx=False)
    flat_on = _qld_run(method, flat, fee=FEE)
    on = _qld_run(method, fx, fee=FEE)
    want = [
        None if row.lot_return_pct is None else pytest.approx(row.lot_return_pct, abs=1e-9)
        for row in flat_on.buys
    ]
    assert [row.lot_return_pct for row in off.buys] == want
    # 이 테스트가 가려내는지: 켬(실제 환율)의 1회차는 매수 환율과 끝날 환율이 달라 값이 다르다
    assert on.buys[0].lot_return_pct != pytest.approx(off.buys[0].lot_return_pct, abs=0.01)


@pytest.mark.parametrize(
    "method", ["switch", "whole-shares-daily"], ids=["switch", "whole-shares-daily"]
)
def test_buy_rows_fx_off_zero_qty_rows_have_no_lot_return(method: str) -> None:
    """끔이어도 산 수량이 0인 매수일(레버리지 전환에서 쉰 날, 정수 주만에서 한 주 값이 모자란 날)은 이 회차
    지금이 None이고 산 날은 값이 있다 (9-1, 결정 d59)."""
    if method == "switch":
        buys = _with_rule("switch", include_fx=False).buys
    else:
        buys = _basic(fractional=False, include_fx=False, **DAILY_BUY).buys
    assert any(row.qty == 0 for row in buys)  # 이 테스트가 가려내는지: 사지 않은 날이 있다
    assert [row.lot_return_pct is None for row in buys] == [row.qty == 0 for row in buys]


@pytest.mark.parametrize("fee", [0.0, FEE], ids=["fee0", "fee0.25"])
def test_simulate_rule_fx_off_lump_sum_return_equals_first_buy_lot_return(fee: float) -> None:
    """9-9: 일시금은 첫날 A × 매수 횟수를 한 번에 사서 평균 매수 환율이 그날 환율이다. 그래서 수익률이 기본 적립
    1회차의 이 회차 지금과 같다 (9-8 조건 +69.92%)."""
    lump = _strategy("lump_sum", fee=fee, include_fx=False)
    first = _basic(fee=fee, include_fx=False).buys[0]
    assert first.lot_return_pct is not None
    assert lump.return_pct == pytest.approx(first.lot_return_pct, abs=1e-9)


# 남은 현금 (9-9 → 9-6)


@pytest.mark.parametrize("case", list(LEFTOVER_CASES), ids=list(LEFTOVER_CASES))
def test_simulate_rule_fx_off_leftover_cash_invest_is_cash_times_avg_buy_fx(case: str) -> None:
    """9-9: 매수 규칙의 남은 현금도 평균 매수 환율로 평가한다. leftover_cash_invest = 남은 현금(종목 통화) ×
    끝날 평균 매수 환율(켬 analyze의 avg_buy_fx)."""
    rule, changes = LEFTOVER_CASES[case]
    asset, fx = load_series("QLD"), load_series("USDKRW=X")
    sim = _with_rule(rule, include_fx=False, **changes)
    strategy = _strategy(rule, include_fx=False, **changes)
    a_on = analyze(_with_rule(rule, **changes), asset, fx, _v2_params(**changes).end, tax_fx=1.0)
    s = sim.summary
    assert s.leftover_cash > 0  # 이 테스트가 가려내는지: 남은 현금이 있다
    assert strategy.leftover_cash_invest == s.leftover_cash * s.eval_fx
    assert s.eval_fx == pytest.approx(a_on.avg_buy_fx, rel=1e-12)


# analyze (9-4 환율 효과 0, 예외 ② 월별, 결정 d73)


@pytest.mark.parametrize(
    "method", ["fractional", "whole-shares", "ma-dip"], ids=["fractional", "whole-shares", "ma-dip"]
)
def test_analyze_fx_off_profit_is_all_price_effect_with_positive_zero_fx_effect(
    method: str,
) -> None:
    """9-9 → 9-4: 끔이면 (주가 효과, 환율 효과) = (손익, 0.0)이다. 환율 효과는 −0.0이 아니라 0.0이다
    (응답에 −0으로 나가지 않게)."""
    asset, fx = load_series("QLD"), load_series("USDKRW=X")
    sim = BUY_METHODS[method](include_fx=False)
    a = analyze(sim, asset, fx, _v2_params().end, tax_fx=1.0)
    assert a.price_effect == sim.summary.profit
    assert a.fx_effect == 0.0
    assert math.copysign(1.0, a.fx_effect) == 1.0


def test_analyze_fx_off_months_equal_asset_currency_months_of_dollar_investment() -> None:
    """예외 ② (결정 d73): 끔의 월별은 월말 종가만으로 잰 종목 통화 월 수익률이다. 같은 기간에 QLD를 달러로 산
    결과(환율 없음)의 월별과 같다."""
    off = _fx_off_analysis().months
    usd = _analyze("QLD", _v2_params(amount=1500.0, currency="USD")).months
    assert off == usd


def test_analyze_fx_off_months_include_first_buy_month_when_fx_starts_that_month() -> None:
    """9-3 끝: 환율 데이터가 첫 매수 달에 시작하면 켬은 지난달 월말 값(종가 × 환율)이 없어 그 달이 빠진다.
    끔은 환율을 곱하지 않고 환율 없는 날도 건너뛰지 않으니 첫 매수 달(2023-03)이 든다."""
    asset, fx = load_series("QLD"), load_series("USDKRW=X")
    params = _v2_params(start=date(2023, 3, 1))
    first_buy = buy_days(asset.dates, params.start, params.end, params.freq, params.anchor)[0]
    k = bisect_right(fx.dates, first_buy) - 1
    late_fx = replace(fx, dates=fx.dates[k:], close=fx.close[k:])
    month = f"{first_buy:%Y-%m}"
    assert f"{late_fx.dates[0]:%Y-%m}" == month  # 환율이 첫 매수 달에 시작한다
    on = analyze(simulate(asset, late_fx, params), asset, late_fx, params.end, tax_fx=1.0)
    off_params = replace(params, include_fx=False)
    off = analyze(simulate(asset, late_fx, off_params), asset, late_fx, params.end, tax_fx=1.0)
    assert on.months[0].month != month
    assert off.months[0].month == month
    assert [m.month for m in off.months[1:]] == [m.month for m in on.months]


# 실패 경로: 끄더라도 매수에는 환율을 쓴다


def _simulate_or_ma_dip(method: str, asset: Series, fx: Series, params: Params) -> engine.SimResult:
    """method가 simulate면 기본 적립, 아니면 이평선 아래 2배·위 절반 매수 규칙(200일선)으로 계산한다."""
    if method == "simulate":
        return simulate(asset, fx, params)
    return engine.simulate_with_rule(asset, fx, None, params, "ma_dip", ma_days=200)


@pytest.mark.parametrize(
    "method", ["simulate", "with-rule-ma-dip"], ids=["simulate", "with-rule-ma-dip"]
)
def test_simulate_fx_off_fx_starting_after_first_buy_raises_engine_error(method: str) -> None:
    """끔이어도 매수는 매수일 환율로 한다. 환율이 2024년부터만 있으면 첫 매수일(2021-12-01)에 환율이 없다 (3절)."""
    asset, fx = load_series("QLD"), load_series("USDKRW=X")
    cut = next(i for i, d in enumerate(fx.dates) if d >= date(2024, 1, 1))
    short_fx = replace(fx, dates=fx.dates[cut:], close=fx.close[cut:])
    params = _v2_params(include_fx=False)
    with pytest.raises(EngineError, match="환율"):
        _simulate_or_ma_dip(method, asset, short_fx, params)


@pytest.mark.parametrize(
    "method", ["simulate", "with-rule-ma-dip"], ids=["simulate", "with-rule-ma-dip"]
)
def test_simulate_fx_off_without_buy_days_in_period_raises_engine_error(method: str) -> None:
    """끔이어도 기간 안에 매수일이 없으면 EngineError다 (켬과 같은 메시지)."""
    asset, fx = load_series("QLD"), load_series("USDKRW=X")
    params = _v2_params(start=date(2030, 1, 1), end=date(2030, 2, 1), include_fx=False)
    with pytest.raises(EngineError, match="매수일"):
        _simulate_or_ma_dip(method, asset, fx, params)


# ---------- 이슈 #100: 데이터 점검 (F-22, 계산 규칙 8절, 결정 d98) ----------

# 8-2 짝 표 19줄: 종목 → (기초 ETF, 배수). 인버스는 배수가 음수다
PAIR_TABLE: dict[str, tuple[str, int]] = {
    "QLD": ("QQQ", 2),
    "TQQQ": ("QQQ", 3),
    "PSQ": ("QQQ", -1),
    "QID": ("QQQ", -2),
    "SQQQ": ("QQQ", -3),
    "SSO": ("SPY", 2),
    "UPRO": ("SPY", 3),
    "SPXL": ("SPY", 3),
    "SH": ("SPY", -1),
    "SDS": ("SPY", -2),
    "SPXU": ("SPY", -3),
    "SPXS": ("SPY", -3),
    "SOXL": ("SOXX", 3),
    "SOXS": ("SOXX", -3),
    "TECL": ("XLK", 3),
    "TECS": ("XLK", -3),
    "122630.KS": ("069500.KS", 2),
    "114800.KS": ("069500.KS", -1),
    "252670.KS": ("069500.KS", -2),
}
# 8-5 기준값 표의 기간 (9-8과 같다)
CHECK_START, CHECK_END = date(2021, 11, 25), date(2026, 11, 24)
# 8-5 기준값 표 (fixture QLD, QQQ × 2): 날짜 → (QLD 등락 %, QQQ × 2 %, 차이 %p). 반올림 전 값, 최근 날짜부터
QLD_CROSS_CHECKS: dict[date, tuple[float, float, float]] = {
    date(2026, 11, 23): (13.2084, 13.9962, 0.7878),
    date(2026, 11, 20): (-10.8616, -11.3450, 0.4834),
    date(2026, 11, 5): (-12.7279, -12.9778, 0.2499),
    date(2025, 4, 9): (23.4929, 24.0062, 0.5132),
    date(2025, 4, 4): (-12.2127, -12.4218, 0.2091),
    date(2025, 4, 3): (-10.6889, -10.7067, 0.0178),
    date(2022, 11, 10): (14.7766, 14.7577, 0.0189),
    date(2022, 9, 13): (-11.0153, -10.9674, 0.0479),
}
CROSS_CHECK_DAYS = list(QLD_CROSS_CHECKS)
# 8-5 표 아래 글: TQQQ 2026-11-20 (등락 %, QQQ × 3 %, 차이 %p)과 가장 큰 차이 (날짜, %p)
TQQQ_2026_11_20 = (-15.9355, -17.0175, 1.0820)
TQQQ_MAX_DIFF = (date(2026, 11, 23), 1.8196)
# 8-5 표 아래 글: fixture 다섯 종목을 이 순서로 같이 넣었을 때 2026-11-20 그날 등락 (자기 앞 거래일 기준 %)
FIVE_SYMBOLS = ("QQQ", "QLD", "TQQQ", "SOXL", "005930.KS")
MOVES_2026_11_20 = {
    "QQQ": -5.6725,
    "QLD": -10.8616,
    "TQQQ": -15.9355,
    "SOXL": -31.8322,
    "005930.KS": -7.0086,
}
# 점검 값(%, %p)의 허용 오차 (이슈 #100 완료 기준: 원래 값 ±0.0001)
CHECK_TOL = 1e-4

# 합성 시리즈. 구간을 보지 않는 사례는 넓은 기간으로 점검한다
WIDE_START, WIDE_END = date(2000, 1, 1), date(2030, 12, 31)
SYN_MON = date(2026, 3, 2)  # 월요일
SYN_DAYS = _weekdays(SYN_MON, date(2026, 3, 31))  # [0] 3-02(월) … [4] 3-06(금), [5] 3-09(월) …


def _synthetic(
    symbol: str,
    closes: Sequence[float],
    first: date = SYN_MON,
    skip: Collection[date] = frozenset(),
) -> Series:
    """종가 목록을 first부터 이어지는 평일(skip은 뺀다)에 하나씩 붙인 합성 시리즈 (통화 USD)."""
    days: list[date] = []
    day = first
    while len(days) < len(closes):
        if day.weekday() < 5 and day not in skip:
            days.append(day)
        day += timedelta(days=1)
    return Series(symbol, "USD", days, [float(c) for c in closes])


def _pct_closes(pcts: Sequence[float], first: float = 100.0) -> list[float]:
    """첫 종가 first 뒤에 하루 등락(%)을 차례로 이어 붙인 종가 목록. 합성 입력을 등락으로 적으려고 쓴다."""
    closes = [first]
    for pct in pcts:
        closes.append(closes[-1] * (1 + pct / 100))
    return closes


def _check(
    assets: Sequence[Series],
    bases: Sequence[Series] = (),
    start: date = WIDE_START,
    end: date = WIDE_END,
) -> "engine.DataCheck":
    """check_data를 부른다. bases는 코드 → Series로 바꿔 넘긴다."""
    return engine.check_data(list(assets), {b.symbol: b for b in bases}, start, end)


def _fixture_check(
    symbols: Sequence[str],
    start: date = CHECK_START,
    end: date = CHECK_END,
    qqq: Series | None = None,
) -> "engine.DataCheck":
    """fixture 종목을 기초 ETF QQQ만 받은 채로 점검한다. qqq를 주면 fixture QQQ 대신 그것을 넘긴다."""
    base = load_series("QQQ") if qqq is None else qqq
    return engine.check_data([load_series(s) for s in symbols], {"QQQ": base}, start, end)


def _approx(value: float) -> Any:
    return pytest.approx(value, abs=CHECK_TOL)


def _day_check(
    kind: str,
    symbol: str,
    day: date,
    pct: float,
    *,
    split: str | None = None,
    base: str | None = None,
    leverage: int | None = None,
    expected_pct: float | None = None,
    diff_pp: float | None = None,
) -> Any:
    """기대하는 DayCheck. %·%p 값은 ±0.0001로 비교한다."""
    return engine.DayCheck(
        kind=kind,
        symbol=symbol,
        date=day,
        pct=_approx(pct),
        split=split,
        base=base,
        leverage=leverage,
        expected_pct=None if expected_pct is None else _approx(expected_pct),
        diff_pp=None if diff_pp is None else _approx(diff_pp),
    )


def _key(item: Any) -> tuple[str, str, object]:
    """순서를 보려고 항목을 (종류, 종목, 날짜)로 줄인다. 구간 항목은 끝 날짜, 못 맞춤은 (base_missing, 종목, 기초 ETF)."""
    if isinstance(item, engine.BaseMissing):
        return ("base_missing", item.symbol, item.base)
    if isinstance(item, engine.RangeCheck):
        return (item.kind, item.symbol, item.end)
    return (item.kind, item.symbol, item.date)


def _one(result: Any, kind: str, symbol: str, day: date) -> Any:
    """(종류, 종목, 날짜)가 같은 항목 하나를 꺼낸다."""
    found = [item for item in result.items if _key(item) == (kind, symbol, day)]
    assert len(found) == 1, [_key(item) for item in result.items]
    return found[0]


# 짝 표와 엔진 경계


def test_leveraged_pairs_match_section8_pair_table() -> None:
    """8-2 짝 표 19줄 (결정 d98). main이 받을 기초 ETF를 고를 때도 이 상수를 본다."""
    assert dict(engine.LEVERAGED_PAIRS) == PAIR_TABLE


def test_engine_imports_only_standard_library() -> None:
    """docs/8 2절 모듈 경계: engine은 표준 라이브러리만 import한다 (이슈 #100은 bisect_left 하나만 더한다)."""
    tree = ast.parse(Path(str(engine.__file__)).read_text(encoding="utf-8"))
    modules: set[str] = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            modules |= {alias.name.split(".")[0] for alias in node.names}
        elif isinstance(node, ast.ImportFrom):
            modules.add("." if node.level else (node.module or "").split(".")[0])
    assert modules <= sys.stdlib_module_names, sorted(modules - sys.stdlib_module_names)


# fixture: 8-5 기준값


@pytest.mark.parametrize(
    "start", [CHECK_START, date(1970, 1, 2)], ids=["start-2021-11-25", "start-1970-01-02"]
)
def test_check_data_qld_fixture_lists_eight_cross_checks_newest_first(start: date) -> None:
    """8-5: QLD를 QQQ와 맞춰 보면 의심 항목 없이 교차 확인 8개뿐이고 최근 날짜부터다. 시작일을 1970-01-02로
    당겨도(fixture 2020-12-31 ~ 2026-11-23 전체) 같은 8개다."""
    result = _fixture_check(["QLD"], start=start)
    assert [_key(item) for item in result.items] == [
        ("cross_check", "QLD", day) for day in CROSS_CHECK_DAYS
    ]


@pytest.mark.parametrize("day", CROSS_CHECK_DAYS, ids=[day.isoformat() for day in CROSS_CHECK_DAYS])
def test_check_data_qld_fixture_cross_check_values_match_section8_table(day: date) -> None:
    """8-5 기준값 표: 그날 QLD 등락, QQQ × 2, 차이 %p (반올림 전 값, ±0.0001). 기초 ETF QQQ, 배수 2, 분할 표기 없음."""
    pct, expected_pct, diff_pp = QLD_CROSS_CHECKS[day]
    item = _one(_fixture_check(["QLD"]), "cross_check", "QLD", day)
    assert item == _day_check(
        "cross_check",
        "QLD",
        day,
        pct,
        base="QQQ",
        leverage=2,
        expected_pct=expected_pct,
        diff_pp=diff_pp,
    )


def test_check_data_tqqq_fixture_same_eight_days_are_cross_checks_without_mismatch() -> None:
    """8-5 표 아래 글: TQQQ도 같은 8일이 교차 확인이고 어긋남은 없다. 가장 큰 차이는 2026-11-23의 1.8196%p다."""
    result = _fixture_check(["TQQQ"])
    assert [_key(item) for item in result.items] == [
        ("cross_check", "TQQQ", day) for day in CROSS_CHECK_DAYS
    ]
    max_day, max_diff = TQQQ_MAX_DIFF
    assert _one(result, "cross_check", "TQQQ", max_day).diff_pp == _approx(max_diff)
    assert max(item.diff_pp for item in result.items) == _approx(max_diff)


def test_check_data_tqqq_fixture_2026_11_20_matches_triple_qqq() -> None:
    """8-5 표 아래 글: TQQQ 2026-11-20은 −15.9355 / QQQ × 3 −17.0175 / 차이 1.0820%p다."""
    pct, expected_pct, diff_pp = TQQQ_2026_11_20
    day = date(2026, 11, 20)
    item = _one(_fixture_check(["TQQQ"]), "cross_check", "TQQQ", day)
    assert item == _day_check(
        "cross_check",
        "TQQQ",
        day,
        pct,
        base="QQQ",
        leverage=3,
        expected_pct=expected_pct,
        diff_pp=diff_pp,
    )


def test_check_data_five_fixtures_moves_on_2026_11_20_follow_asset_order() -> None:
    """8-4: 교차 확인이 있는 날마다 그날 거래한 대상 종목 모두의 자기 등락을 종목 순서로 담는다. 기초 ETF이기도 한
    QQQ와 짝 표 밖 005930.KS, 못 맞춤 SOXL도 든다."""
    moves = _fixture_check(FIVE_SYMBOLS).moves[date(2026, 11, 20)]
    assert list(moves.items()) == [
        (symbol, _approx(pct)) for symbol, pct in MOVES_2026_11_20.items()
    ]


def test_check_data_five_fixtures_moves_keys_are_cross_check_days_newest_first() -> None:
    """설계 메모: moves 키는 교차 확인이 있는 날짜이고 최근 날짜부터다 (QLD·TQQQ 모두 같은 8일)."""
    assert list(_fixture_check(FIVE_SYMBOLS).moves) == CROSS_CHECK_DAYS


def test_check_data_five_fixtures_soxl_without_soxx_is_single_base_missing() -> None:
    """8-3: SOXL의 기초 ETF SOXX를 받지 못했으면(bases에 없음) 못 맞춤 한 줄이고 through는 없다. 분할·빈 구간·같은
    값은 그대로 보지만 fixture SOXL에는 없다."""
    items = _fixture_check(FIVE_SYMBOLS).items
    assert [item for item in items if item.symbol == "SOXL"] == [
        engine.BaseMissing(symbol="SOXL", base="SOXX", through=None)
    ]


def test_check_data_five_fixtures_cross_checks_are_qld_and_tqqq_sixteen() -> None:
    """교차 확인은 QLD·TQQQ 16개다. 의심이 없으니 못 맞춤(SOXL)이 먼저고, 교차 확인은 최근 날짜부터, 같은 날은 종목
    순서(QLD → TQQQ)다. 짝 표 밖 QQQ·005930.KS에는 큰 등락을 걸지 않는다."""
    keys = [_key(item) for item in _fixture_check(FIVE_SYMBOLS).items]
    assert keys == [("base_missing", "SOXL", "SOXX")] + [
        ("cross_check", symbol, day) for day in CROSS_CHECK_DAYS for symbol in ("QLD", "TQQQ")
    ]


@pytest.mark.parametrize("symbol", FIVE_SYMBOLS, ids=FIVE_SYMBOLS)
def test_check_data_fixture_full_range_has_no_split_gap_or_flat(symbol: str) -> None:
    """8-5 표 아래 글: fixture 전체 구간에 분할 의심·빈 구간·같은 값이 없다 (같은 값은 QLD 최대 2일, 삼성 4일)."""
    result = _fixture_check([symbol], start=date(1970, 1, 2))
    kinds = [_key(item)[0] for item in result.items]
    assert [kind for kind in kinds if kind in {"split", "gap", "flat"}] == []


def test_check_data_samsung_chuseok_five_weekday_gap_is_not_reported() -> None:
    """8-5 표 아래 글: 005930.KS 2025 추석은 2025-10-02 다음 거래일이 2025-10-10이라 사이 평일이 5일이다.
    빈 구간은 평일 6일부터라 뜨지 않는다."""
    samsung = load_series("005930.KS")
    k = samsung.dates.index(date(2025, 10, 2))
    assert samsung.dates[k + 1] == date(2025, 10, 10)  # fixture 확인
    result = engine.check_data([samsung], {}, date(2025, 9, 1), date(2025, 10, 31))
    assert result.items == []


# fixture: 기초 ETF 데이터가 모자랄 때 (8-3)


def _qqq_through(last: date) -> Series:
    """fixture QQQ를 last까지로 자른 새 Series (오래된 저장본). load_series 목록은 그대로 둔다."""
    qqq = load_series("QQQ")
    k = bisect_right(qqq.dates, last)
    return replace(qqq, dates=qqq.dates[:k], close=qqq.close[:k])


def test_check_data_base_ending_before_eval_day_reports_base_missing_through_its_last_day() -> None:
    """8-3: 기초 ETF가 점검 구간 끝(QLD 평가일 2026-11-23)보다 먼저 끝나면 못 맞춤이고 through는 기초 ETF 마지막
    날이다. 2026-11-23은 맞춰 볼 수 없어 교차 확인이 7개다. 못 맞춤이 교차 확인보다 앞이다."""
    result = _fixture_check(["QLD"], qqq=_qqq_through(date(2026, 11, 20)))
    assert result.items[0] == engine.BaseMissing(
        symbol="QLD", base="QQQ", through=date(2026, 11, 20)
    )
    assert [_key(item) for item in result.items[1:]] == [
        ("cross_check", "QLD", day) for day in CROSS_CHECK_DAYS if day != date(2026, 11, 23)
    ]


def test_check_data_base_ending_on_eval_day_is_not_base_missing() -> None:
    """끝날짜를 2026-11-20으로 당기면 QLD 평가일과 기초 ETF 마지막 날이 같아 못 맞춤이 아니다. 끝날짜 뒤
    2026-11-23은 보지 않는다 (8-1)."""
    end = date(2026, 11, 20)
    result = _fixture_check(["QLD"], end=end, qqq=_qqq_through(end))
    assert [_key(item) for item in result.items] == [
        ("cross_check", "QLD", day) for day in CROSS_CHECK_DAYS if day <= end
    ]


def test_check_data_base_starting_late_is_not_reported_and_earlier_days_are_not_matched() -> None:
    """8-3: 앞쪽이 늦게 시작하는 기초 ETF는 알리지 않는다 (짝 표의 기초 ETF는 모두 짝보다 먼저 상장했다). QQQ가
    2023년부터만 있으면 그 앞 교차 확인(2022-11-10, 2022-09-13)만 빠진다."""
    qqq = load_series("QQQ")
    k = bisect_left(qqq.dates, date(2023, 1, 1))
    late = replace(qqq, dates=qqq.dates[k:], close=qqq.close[k:])
    result = _fixture_check(["QLD"], qqq=late)
    assert [_key(item) for item in result.items] == [
        ("cross_check", "QLD", day) for day in CROSS_CHECK_DAYS if day.year >= 2023
    ]


# 합성: 분할 의심 (8-3)

# id → (앞 거래일 100 다음 종가, 분할 표기 또는 None, 자기 등락 %)
SPLIT_CASES: dict[str, tuple[float, str | None, float]] = {
    "ratio-0.501-2to1": (50.1, "2:1", -49.9),
    "ratio-0.474-none": (47.4, None, -52.6),
    "ratio-10.4-1to10": (1040.0, "1:10", 940.0),
    "ratio-0.05-20to1": (5.0, "20:1", -95.0),
    "ratio-2.0-1to2": (200.0, "1:2", 100.0),
    # 두 k에 걸린다: 10.48은 10과 4.8%, 11과 4.7% / 0.0512는 1/19와 2.7%, 1/20과 2.4% 차이
    "ratio-10.48-nearest-1to11": (1048.0, "1:11", 948.0),
    "ratio-0.0512-nearest-20to1": (5.12, "20:1", -94.88),
}


@pytest.mark.parametrize("case", list(SPLIT_CASES), ids=list(SPLIT_CASES))
def test_check_data_split_ratio_near_k_is_split_with_nearest_label(case: str) -> None:
    """8-3 분할 의심: 오늘 ÷ 앞 거래일 종가가 1/k 또는 k(k = 2~20)와 ±5%(비율 기준) 안이면 걸린다. 1/k 쪽은 "k:1",
    k 쪽은 "1:k"이고 여러 k에 걸리면 차이가 가장 작은 k다 (작은 k부터 처음 걸린 것이 아니다). 0.474는 1/2과 5.2%
    차이라 아니다. 짝 표 밖 종목에도 건다."""
    close, label, pct = SPLIT_CASES[case]
    result = _check([_synthetic("AAPL", [100.0, close])])
    want = [] if label is None else [_day_check("split", "AAPL", SYN_DAYS[1], pct, split=label)]
    assert result.items == want


def test_check_data_inverse_pair_matching_base_is_not_split() -> None:
    """8-3 분할 빼기: SQQQ −49.5%(비율 0.505)는 분할 후보지만 QQQ +16.5% × −3과 3%p 안에서 맞으니 분할이 아니다.
    |−49.5| ≥ 15라 교차 확인이다."""
    sqqq = _synthetic("SQQQ", _pct_closes([-49.5]))
    qqq = _synthetic("QQQ", _pct_closes([16.5]))
    assert _check([sqqq], [qqq]).items == [
        _day_check(
            "cross_check",
            "SQQQ",
            SYN_DAYS[1],
            -49.5,
            base="QQQ",
            leverage=-3,
            expected_pct=-49.5,
            diff_pp=0.0,
        )
    ]


def test_check_data_inverse_pair_without_base_is_split_and_base_missing() -> None:
    """8-3: 같은 SQQQ인데 기초 ETF를 못 받았으면 맞춰 볼 수 없어 분할 "2:1"이고 못 맞춤(through 없음)도 생긴다.
    의심이 먼저다."""
    sqqq = _synthetic("SQQQ", _pct_closes([-49.5]))
    assert _check([sqqq]).items == [
        _day_check("split", "SQQQ", SYN_DAYS[1], -49.5, split="2:1"),
        engine.BaseMissing(symbol="SQQQ", base="QQQ", through=None),
    ]


def test_check_data_paired_split_off_base_is_one_split_item_with_base_values() -> None:
    """8-3: 한 종목·날짜에는 의심 항목 하나다. QLD −50%가 QQQ +0.5% × 2와 51%p 어긋나도 분할이 어긋남보다 먼저라
    split 하나만 두고, 맞춰 본 값(기초 ETF, 배수, 기대 등락, 차이)을 같이 싣는다."""
    qld = _synthetic("QLD", _pct_closes([-50.0]))
    qqq = _synthetic("QQQ", _pct_closes([0.5]))
    assert _check([qld], [qqq]).items == [
        _day_check(
            "split",
            "QLD",
            SYN_DAYS[1],
            -50.0,
            split="2:1",
            base="QQQ",
            leverage=2,
            expected_pct=1.0,
            diff_pp=51.0,
        )
    ]


def test_check_data_split_pct_uses_own_previous_day_and_base_values_use_intersection() -> None:
    """8-1: split의 pct는 자기 등락(104 → 52, −50%)이고 함께 적는 기초 ETF 값은 맞춘 등락이다. QQQ가 쉰 다음 날
    QLD는 교집합 앞 날 100 → 52(−48%)로 QQQ +1% × 2와 50%p 어긋난다 (diff_pp ≠ |pct − expected_pct|)."""
    qld = _synthetic("QLD", [100.0, 100.0, 104.0, 52.0])
    qqq = _synthetic("QQQ", [100.0, 100.0, 101.0], skip={SYN_DAYS[2]})
    assert _check([qld], [qqq]).items == [
        _day_check(
            "split",
            "QLD",
            SYN_DAYS[3],
            -50.0,
            split="2:1",
            base="QQQ",
            leverage=2,
            expected_pct=2.0,
            diff_pp=50.0,
        )
    ]


# 합성: 어긋남 (8-3)

# id → (QLD %, QQQ %, 기대 등락 = QQQ × 2, 차이 %p 또는 None이면 항목 없음)
MISMATCH_CASES: dict[str, tuple[float, float, float, float | None]] = {
    "qld+1.0-qqq+2.6-diff4.2": (1.0, 2.6, 5.2, 4.2),
    "qld+4.99-qqq+1.0-diff2.99-none": (4.99, 1.0, 2.0, None),
    "qld+5.01-qqq+1.0-diff3.01": (5.01, 1.0, 2.0, 3.01),
    "qld-0.99-qqq+1.0-diff2.99-none": (-0.99, 1.0, 2.0, None),
    "qld-1.01-qqq+1.0-diff3.01": (-1.01, 1.0, 2.0, 3.01),
}


@pytest.mark.parametrize("case", list(MISMATCH_CASES), ids=list(MISMATCH_CASES))
def test_check_data_paired_day_off_base_by_more_than_3pp_is_mismatch(case: str) -> None:
    """8-3 어긋남: 짝 표 종목은 크기와 상관없이 모든 날 기초 ETF × 배수와 맞춰 본다. 차이가 3%p를 넘으면 어긋남이다
    (QLD +1.0%·QQQ +2.6%는 4.2%p). 경계는 2.99%p 없음, 3.01%p 어긋남으로 비켜 둔다."""
    qld_pct, qqq_pct, expected_pct, diff_pp = MISMATCH_CASES[case]
    qld = _synthetic("QLD", _pct_closes([qld_pct]))
    qqq = _synthetic("QQQ", _pct_closes([qqq_pct]))
    want = (
        []
        if diff_pp is None
        else [
            _day_check(
                "mismatch",
                "QLD",
                SYN_DAYS[1],
                qld_pct,
                base="QQQ",
                leverage=2,
                expected_pct=expected_pct,
                diff_pp=diff_pp,
            )
        ]
    )
    assert _check([qld], [qqq]).items == want


# 합성: 큰 등락과 교차 확인 (8-3)

# id → (종목, 종목 %, QQQ %, 교차 확인인가). 교차 확인 사례는 종목 % = QQQ % × 배수라 차이가 0이다
BIG_MOVE_CASES: dict[str, tuple[str, float, float, bool]] = {
    "qld+10.01-cross-check": ("QLD", 10.01, 5.005, True),
    "qld-10.01-cross-check": ("QLD", -10.01, -5.005, True),
    "qld+9.99-none": ("QLD", 9.99, 4.995, False),
    "qld-9.99-none": ("QLD", -9.99, -4.995, False),
    "sqqq+15.03-cross-check": ("SQQQ", 15.03, -5.01, True),
    "sqqq+14.97-none": ("SQQQ", 14.97, -4.99, False),
    "unpaired-aapl-20-none": ("AAPL", -20.0, -10.0, False),
}


@pytest.mark.parametrize("case", list(BIG_MOVE_CASES), ids=list(BIG_MOVE_CASES))
def test_check_data_big_move_from_abs_leverage_times_5pct_is_cross_check(case: str) -> None:
    """8-3 교차 확인: 짝 표 종목의 맞춘 등락이 |배수| × 5% 이상(QLD ±10%, SQQQ ±15%, 오른 날도)이고 기초 ETF × 배수와
    3%p 안이면 교차 확인이다. 경계는 10.01/9.99로 비켜 둔다. 짝 표 밖 종목은 −20%여도 아무 항목이 없다."""
    symbol, pct, qqq_pct, cross_check = BIG_MOVE_CASES[case]
    asset = _synthetic(symbol, _pct_closes([pct]))
    qqq = _synthetic("QQQ", _pct_closes([qqq_pct]))
    want = (
        [
            _day_check(
                "cross_check",
                symbol,
                SYN_DAYS[1],
                pct,
                base="QQQ",
                leverage=PAIR_TABLE[symbol][1],
                expected_pct=pct,
                diff_pp=0.0,
            )
        ]
        if cross_check
        else []
    )
    assert _check([asset], [qqq]).items == want


# 합성: 빈 구간과 같은 값 (8-3)

GAP_FRIDAY = date(2026, 1, 2)  # 이 금요일 다음 거래일을 바꿔 빈 구간을 만든다


def _gap_series(after: date) -> Series:
    """2025-12-29(월)부터 평일마다 종가가 1씩 오르는 합성 시리즈 (1월 1일은 쉰다). 2026-01-02(금) 다음 거래일이
    after다."""
    skip = {date(2026, 1, 1), *_weekdays(date(2026, 1, 5), after - timedelta(days=1))}
    return _synthetic("AAPL", [100.0 + i for i in range(8)], first=date(2025, 12, 29), skip=skip)


@pytest.mark.parametrize(
    ("after", "days"),
    [(date(2026, 1, 12), None), (date(2026, 1, 13), 6)],
    ids=["fri-0102-to-mon-0112-5-weekdays-none", "fri-0102-to-tue-0113-6-weekdays-gap"],
)
def test_check_data_gap_from_six_empty_weekdays_is_reported(after: date, days: int | None) -> None:
    """8-3 빈 구간: 이어진 두 거래일 사이에 평일(월~금)이 5일 넘게 비면 걸린다. start·end는 빈 구간 앞·뒤 거래일,
    days는 사이 빈 평일 수(양 끝 뺌)다. 2026-01-02(금) → 01-12(월)은 평일 5일이라 아니다."""
    result = _check([_gap_series(after)])
    want = (
        []
        if days is None
        else [engine.RangeCheck(kind="gap", symbol="AAPL", start=GAP_FRIDAY, end=after, days=days)]
    )
    assert result.items == want


@pytest.mark.parametrize(
    ("start", "end", "reported"),
    [
        (date(2026, 1, 7), WIDE_END, True),
        (date(2026, 1, 13), WIDE_END, True),
        (date(2026, 1, 14), WIDE_END, False),
        (WIDE_START, date(2026, 1, 13), True),
        (WIDE_START, date(2026, 1, 12), False),
    ],
    ids=[
        "start-inside-gap-keeps-it",
        "start-on-next-trading-day-keeps-it",
        "start-after-next-trading-day-drops-it",
        "end-on-next-trading-day-keeps-it",
        "end-inside-gap-drops-it",
    ],
)
def test_check_data_gap_counts_when_next_trading_day_is_in_window(
    start: date, end: date, reported: bool
) -> None:
    """8-3·설계 메모: 빈 구간은 뒤 거래일(2026-01-13)이 [시작일, 평가일] 안이면 넣고, 앞 거래일(2026-01-02)은 시작일
    앞이어도 그대로 start다. 끝날짜가 빈 구간 안이면 평가일이 앞 거래일이라 넣지 않는다."""
    after = date(2026, 1, 13)
    result = _check([_gap_series(after)], start=start, end=end)
    gap = engine.RangeCheck(kind="gap", symbol="AAPL", start=GAP_FRIDAY, end=after, days=6)
    assert result.items == ([gap] if reported else [])


@pytest.mark.parametrize("run", [5, 6, 7], ids=["5-days-none", "6-days-flat", "7-days-flat"])
def test_check_data_flat_from_six_equal_closes_is_reported(run: int) -> None:
    """8-3 같은 값: 종가가 ==로 같은 날이 6거래일 이상 이어지면 걸린다. start·end는 첫·마지막 거래일, days는 거래일
    수(양 끝 포함), price는 그 종가(종목 통화)다. 5거래일은 아니다."""
    closes = [100.0, 101.0, *[102.5] * run, 103.0]
    result = _check([_synthetic("AAPL", closes)])
    flat = engine.RangeCheck(
        kind="flat",
        symbol="AAPL",
        start=SYN_DAYS[2],
        end=SYN_DAYS[1 + run],
        days=run,
        price=_approx(102.5),
    )
    assert result.items == ([] if run < 6 else [flat])


@pytest.mark.parametrize(
    ("run", "start", "end", "want"),
    [
        (6, SYN_DAYS[2], WIDE_END, (SYN_DAYS[2], SYN_DAYS[7], 6)),
        (6, SYN_DAYS[3], WIDE_END, None),
        (6, WIDE_START, SYN_DAYS[6], None),
        (7, SYN_DAYS[3], WIDE_END, (SYN_DAYS[3], SYN_DAYS[8], 6)),
    ],
    ids=[
        "run6-start-on-first-day-flat",
        "run6-start-on-second-day-none",
        "run6-end-on-fifth-day-none",
        "run7-start-on-second-day-flat-from-start",
    ],
)
def test_check_data_flat_counts_only_trading_days_inside_window(
    run: int, start: date, end: date, want: tuple[date, date, int] | None
) -> None:
    """8-3·설계 메모: 같은 값은 [시작일, 평가일] 안의 거래일만 센다. 시작일이나 끝날짜가 가로지르면 잘려서, 6일이
    5일로 줄면 빠지고 7일이 6일로 줄면 시작일부터 6일로 뜬다."""
    closes = [100.0, 101.0, *[102.5] * run, 103.0]
    result = _check([_synthetic("AAPL", closes)], start=start, end=end)
    if want is None:
        assert result.items == []
    else:
        first, last, days = want
        assert result.items == [
            engine.RangeCheck(
                kind="flat",
                symbol="AAPL",
                start=first,
                end=last,
                days=days,
                price=_approx(102.5),
            )
        ]


# 합성: 점검 구간 (8-1)

# QQQ·QLD 하루 등락 (SYN_DAYS[1] ~ [6]). 큰 등락은 [2] +12%, [5] −12%, [6] +14%이고 모든 날 QLD = QQQ × 2다
WINDOW_QQQ = [0.5, 6.0, 0.5, 0.2, -6.0, 7.0]
WINDOW_QLD = [1.0, 12.0, 1.0, 0.4, -12.0, 14.0]
WINDOW_BIG = {SYN_DAYS[2]: 12.0, SYN_DAYS[5]: -12.0, SYN_DAYS[6]: 14.0}


@pytest.mark.parametrize(
    ("start", "end", "days"),
    [
        (SYN_DAYS[0], SYN_DAYS[6], [SYN_DAYS[6], SYN_DAYS[5], SYN_DAYS[2]]),
        (SYN_DAYS[3], SYN_DAYS[6], [SYN_DAYS[6], SYN_DAYS[5]]),
        (SYN_DAYS[5], SYN_DAYS[6], [SYN_DAYS[6], SYN_DAYS[5]]),
        (date(2026, 3, 7), SYN_DAYS[6], [SYN_DAYS[6], SYN_DAYS[5]]),
        (SYN_DAYS[0], SYN_DAYS[5], [SYN_DAYS[5], SYN_DAYS[2]]),
        (SYN_DAYS[0], date(2026, 3, 8), [SYN_DAYS[2]]),
    ],
    ids=[
        "whole-window",
        "start-day-after-big-day-drops-it",
        "start-on-big-day-uses-close-before-start",
        "start-on-saturday-keeps-monday-vs-friday-close",
        "end-before-big-day-drops-it",
        "end-on-sunday-drops-days-after",
    ],
)
def test_check_data_window_keeps_first_day_move_and_drops_days_outside(
    start: date, end: date, days: list[date]
) -> None:
    """8-1: 구간은 시작일 ~ 평가일(끝날짜 당일 또는 그 이전 마지막 거래일)이다. 시작일 전날의 큰 등락은 빠지고, 시작일
    뒤 첫 거래일의 큰 등락은 시작일 앞 종가로 잡히며(3-09 월 −12%는 3-06 금 종가 기준), 끝날짜 뒤 날은 보지 않는다."""
    qld = _synthetic("QLD", _pct_closes(WINDOW_QLD))
    qqq = _synthetic("QQQ", _pct_closes(WINDOW_QQQ))
    result = _check([qld], [qqq], start=start, end=end)
    assert [_key(item) for item in result.items] == [("cross_check", "QLD", day) for day in days]
    assert [item.pct for item in result.items] == [_approx(WINDOW_BIG[day]) for day in days]


# 합성: 교집합 (8-1)


@pytest.mark.parametrize(
    ("qld", "qqq"),
    [
        (
            _synthetic("QLD", [100.0, 101.0, 105.0, 107.1]),
            _synthetic("QQQ", [100.0, 100.0, 103.0], skip={SYN_DAYS[2]}),
        ),
        (
            _synthetic("QLD", [100.0, 101.0, 107.1], skip={SYN_DAYS[2]}),
            _synthetic("QQQ", [100.0, 100.0, 101.5, 103.0]),
        ),
    ],
    ids=["base-skips-a-day", "asset-skips-a-day"],
)
def test_check_data_one_side_skipped_day_compares_two_day_moves_without_mismatch(
    qld: Series, qqq: Series
) -> None:
    """8-1 맞춘 등락: 두 종목 날짜의 교집합에서 잰다. 한쪽만 하루 쉰 다음 날(3-05)은 두 종목 모두 3-03부터의
    이틀치(QLD +6.04%, QQQ +3% × 2)로 맞춰 봐서 어긋남이 아니다. 쉰 쪽 앞 날을 섞으면 3%p 넘게 어긋난다."""
    assert _check([qld], [qqq]).items == []


def test_check_data_cross_check_pct_uses_intersection_while_moves_use_own_previous_day() -> None:
    """8-1: 교차 확인의 pct는 맞춘 등락(QQQ가 쉰 3-04를 건너뛴 이틀치 100 → 112, +12%), moves는 자기 등락
    (104 → 112, +7.6923%)이다. 둘은 한쪽만 쉰 다음 날에만 다르다."""
    qld = _synthetic("QLD", [100.0, 100.0, 104.0, 112.0])
    qqq = _synthetic("QQQ", [100.0, 100.0, 106.0], skip={SYN_DAYS[2]})
    result = _check([qld], [qqq])
    assert result.items == [
        _day_check(
            "cross_check",
            "QLD",
            SYN_DAYS[3],
            12.0,
            base="QQQ",
            leverage=2,
            expected_pct=12.0,
            diff_pp=0.0,
        )
    ]
    assert result.moves == {SYN_DAYS[3]: {"QLD": _approx(7.6923)}}


# 합성: 순서와 그날 등락 (8-4)

# 종목 순서는 일부러 이름순이 아니다. QQQ만 받고 SOXX는 받지 않았다 (SYN_DAYS[1] ~ [7] 하루 등락 %)
ORDER_QQQ = [0.1, 0.2, 2.6, 0.3, 6.0, 0.4, 5.5]
ORDER_PCTS: dict[str, list[float]] = {
    "TQQQ": [0.3, 0.6, 1.0, 0.9, 18.0, 1.2, 16.5],  # [3] 어긋남, [5]·[7] 교차 확인
    "QLD": [0.2, 0.4, 1.0, 0.6, 12.0, 0.8, 11.0],  # [3] 어긋남, [5]·[7] 교차 확인
    "SOXL": [0.3, 0.3, 0.3, 0.3, 0.3, -50.0, 0.3],  # 못 맞춤, [6] 분할
    "AAPL": [0.3, 0.3, -50.0, 0.3, 0.3, 0.3],  # [3] 분할, [7]에는 쉰다
}


def _order_inputs() -> tuple[list[Series], list[Series]]:
    """순서 사례의 (대상 종목 목록, 기초 ETF 목록). 부를 때마다 새 Series다."""
    assets = [_synthetic(symbol, _pct_closes(pcts)) for symbol, pcts in ORDER_PCTS.items()]
    return assets, [_synthetic("QQQ", _pct_closes(ORDER_QQQ))]


def test_check_data_items_order_suspects_then_base_missing_then_cross_checks() -> None:
    """8-4: 의심(분할·어긋남·빈 구간·같은 값)을 최근 날짜부터, 그다음 못 맞춤(종목 순서), 마지막에 교차 확인(최근
    날짜부터)이다. 같은 날짜는 이름순이 아니라 넣은 종목 순서다."""
    assets, bases = _order_inputs()
    d = SYN_DAYS
    assert [_key(item) for item in _check(assets, bases).items] == [
        ("split", "SOXL", d[6]),
        ("mismatch", "TQQQ", d[3]),
        ("mismatch", "QLD", d[3]),
        ("split", "AAPL", d[3]),
        ("base_missing", "SOXL", "SOXX"),
        ("cross_check", "TQQQ", d[7]),
        ("cross_check", "QLD", d[7]),
        ("cross_check", "TQQQ", d[5]),
        ("cross_check", "QLD", d[5]),
    ]


def test_check_data_base_missing_rows_follow_asset_order_with_empty_or_absent_base() -> None:
    """8-3·8-4: 못 맞춤끼리는 이름순이 아니라 넣은 종목 순서다. 빈 기초 ETF Series(SOXX)와 아예 넘기지 않은 기초
    ETF(XLK)는 둘 다 through가 None이다. 그날 맞춰 볼 수 없으니 큰 등락도 교차 확인이 되지 않는다."""
    calm = [0.3, -0.2, 20.0, 0.1]
    assets = [_synthetic(symbol, _pct_closes(calm)) for symbol in ("TECL", "SOXL", "SQQQ")]
    empty_soxx = Series("SOXX", "USD", [], [])
    result = engine.check_data(assets, {"SOXX": empty_soxx}, WIDE_START, WIDE_END)
    assert result.items == [
        engine.BaseMissing("TECL", "XLK", None),
        engine.BaseMissing("SOXL", "SOXX", None),
        engine.BaseMissing("SQQQ", "QQQ", None),
    ]
    assert result.moves == {}


def test_check_data_moves_cover_cross_check_days_with_traded_assets_in_asset_order() -> None:
    """8-4: 교차 확인이 있는 날(최근 날짜부터)마다 그날 거래한 대상 종목 모두를 종목 순서로 담는다. 못 맞춤 종목
    (SOXL)도 들고, 그날 쉰 종목(3-11의 AAPL)은 빠진다."""
    assets, bases = _order_inputs()
    moves = _check(assets, bases).moves
    assert list(moves) == [SYN_DAYS[7], SYN_DAYS[5]]
    assert list(moves[SYN_DAYS[7]].items()) == [
        ("TQQQ", _approx(16.5)),
        ("QLD", _approx(11.0)),
        ("SOXL", _approx(0.3)),
    ]
    assert list(moves[SYN_DAYS[5]].items()) == [
        ("TQQQ", _approx(18.0)),
        ("QLD", _approx(12.0)),
        ("SOXL", _approx(0.3)),
        ("AAPL", _approx(0.3)),
    ]


# 같은 종목·날짜 2026-03-17: 2026-03-06(금) 다음 거래일이라 사이 평일이 6일(3-09 ~ 3-16)이다
SAME_DAY = date(2026, 3, 17)
SAME_DAY_FIRST = date(2026, 2, 27)
SAME_DAY_SKIP = frozenset(_weekdays(date(2026, 3, 9), date(2026, 3, 16)))
# id → (대상 종목, 기초 ETF, 그날 항목 종류 순서)
SAME_DAY_CASES: dict[str, tuple[list[Series], list[Series], list[str]]] = {
    "split-before-gap": (
        [
            _synthetic(
                "AAPL",
                [100.0, 101.0, 102.0, 103.0, 104.0, 105.0, 52.5, 53.0],
                SAME_DAY_FIRST,
                SAME_DAY_SKIP,
            )
        ],
        [],
        ["split", "gap"],
    ),
    "mismatch-before-gap": (
        [
            _synthetic(
                "QLD",
                _pct_closes([0.2, 0.4, 0.6, 0.8, 1.0, 1.0, 0.4]),
                SAME_DAY_FIRST,
                SAME_DAY_SKIP,
            )
        ],
        [
            _synthetic(
                "QQQ",
                _pct_closes([0.1, 0.2, 0.3, 0.4, 0.5, 2.6, 0.2]),
                SAME_DAY_FIRST,
                SAME_DAY_SKIP,
            )
        ],
        ["mismatch", "gap"],
    ),
    "gap-before-flat": (
        [_synthetic("AAPL", [100.0, *[102.5] * 6, 103.0], SAME_DAY_FIRST, SAME_DAY_SKIP)],
        [],
        ["gap", "flat"],
    ),
}


@pytest.mark.parametrize("case", list(SAME_DAY_CASES), ids=list(SAME_DAY_CASES))
def test_check_data_same_symbol_and_day_orders_split_mismatch_gap_flat(case: str) -> None:
    """8-4: 같은 종목·날짜는 분할·어긋남·빈 구간·같은 값 순이다 (구간 항목은 끝 날짜로 잰다). 빈 구간 뒤 첫 거래일에
    분할이나 어긋남이 있거나, 같은 값 6거래일이 빈 구간 뒤 첫 거래일에 끝나는 경우다."""
    assets, bases, kinds = SAME_DAY_CASES[case]
    symbol = assets[0].symbol
    assert [_key(item) for item in _check(assets, bases).items] == [
        (kind, symbol, SAME_DAY) for kind in kinds
    ]


# 실패 경로와 입력


def test_check_data_same_symbol_twice_raises_value_error() -> None:
    """설계 메모: 같은 종목 코드가 두 번 들어오면 입력 계약 위반이라 ValueError다 (메시지에 그 코드가 든다).
    main에서는 schemas가 먼저 막는다."""
    qld = load_series("QLD")
    with pytest.raises(ValueError, match="QLD"):
        engine.check_data([qld, qld], {"QQQ": load_series("QQQ")}, CHECK_START, CHECK_END)


def test_check_data_keeps_input_series_unchanged() -> None:
    """docs/8 2절·설계 메모: 입력 목록을 바꾸지 않는다 (Series는 frozen이어도 dates·close 목록은 바꿀 수 있다)."""
    assets, bases = _order_inputs()
    base_map = {b.symbol: b for b in bases}
    before = [(s.symbol, list(s.dates), list(s.close)) for s in [*assets, *bases]]
    engine.check_data(assets, base_map, WIDE_START, WIDE_END)
    assert [(s.symbol, s.dates, s.close) for s in [*assets, *bases]] == before
    assert [s.symbol for s in assets] == list(ORDER_PCTS)
    assert list(base_map) == ["QQQ"]


@pytest.mark.parametrize(
    ("start", "end"),
    [(date(2027, 1, 1), date(2027, 12, 31)), (date(2019, 1, 1), date(2020, 6, 30))],
    ids=["window-after-last-day", "window-before-first-day"],
)
def test_check_data_window_without_trading_days_has_no_items(start: date, end: date) -> None:
    """구간 안에 거래일이 없으면 그 종목은 건너뛴다 (설계 메모 hi < lo). 항목도 moves도 없다."""
    result = _fixture_check(["QLD", "TQQQ"], start=start, end=end)
    assert result.items == []
    assert result.moves == {}


def test_check_data_without_assets_is_empty() -> None:
    """8-1: 점검할 종목이 없으면(모두 계산하지 못했으면) 빈 결과다. 기초 ETF 자체는 점검하지 않는다."""
    result = engine.check_data([], {"QQQ": load_series("QQQ")}, CHECK_START, CHECK_END)
    assert result.items == []
    assert result.moves == {}
