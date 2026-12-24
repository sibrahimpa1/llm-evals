import copy

import pytest

from evalkit import stakes
from evalkit import workbench as wb
from evalkit.platform.auth import Forbidden
from evalkit.platform.store import Store
from evalkit.service import USERS
from evalkit.workspace import Workspace

LIVE = "v11-large"


@pytest.fixture(scope="module")
def b():
    return wb.load_bench()


def total(s, price):
    return s["cost"] + price * (1 - s["pass"])


def test_break_even_is_where_both_cost_the_same(b):
    imp = stakes.impact(b, LIVE, "v3-small", b["traffic"])
    at = imp["break_even"]
    assert imp["kind"] == "trade" and at["lo"] < at["at"]
    assert stakes.monthly(imp, 40000, at["at"])["net"] == pytest.approx(0, abs=1e-6)
    assert stakes.monthly(imp, 40000, at["at"] / 2)["net"] > 0 > stakes.monthly(imp, 40000, at["at"] * 2)["net"]
    assert at["hi"] is None  # the range still allows no extra wrong answers at all


def test_swapping_the_two_turns_the_sign_and_keeps_the_break_even(b):
    one, two = stakes.impact(b, LIVE, "v11-small", b["traffic"]), stakes.impact(b, "v11-small", LIVE, b["traffic"])
    assert two["saving"] == pytest.approx(-one["saving"]) and two["extra"] == pytest.approx(-one["extra"])
    assert two["break_even"] == pytest.approx(one["break_even"])


def test_the_same_variant_and_a_plain_win_have_no_break_even(b):
    assert stakes.impact(b, LIVE, LIVE, b["traffic"])["kind"] == "same"
    cheap = copy.deepcopy(b)
    cheap["variants"].append({**cheap["variants"][0], "id": "sale", "price": [0.1, 0.1]})
    cheap["runs"]["sale"], cheap["guards"]["sale"] = cheap["runs"][LIVE], cheap["guards"][LIVE]
    win = stakes.impact(cheap, LIVE, "sale", b["traffic"])
    assert win["kind"] == "gain" and win["break_even"]["at"] is None


def test_every_step_is_the_cheapest_split_at_its_price(b):
    steps = stakes.cheapest(b, b["traffic"], 2600)
    assert steps[0]["from"] == 0 and [s["from"] for s in steps] == sorted(s["from"] for s in steps) and len(steps) > 2
    front = wb.routing(b, b["traffic"], 0, 2600)["frontier"]
    for price in (0, .001, .01, .05, .1, .2, 1, 4, 100):
        assert total(stakes.pick(steps, price), price) == pytest.approx(min(total(f, price) for f in front))
    assert all(s["p95"] <= 1600 for s in stakes.cheapest(b, b["traffic"], 1600))
    assert stakes.cheapest(b, b["traffic"], 100) == [] and stakes.pick([], 4) is None


def test_the_price_is_a_decision_with_an_owner():
    ws = Workspace(Store(), USERS)
    with pytest.raises(Forbidden):
        ws.apply("theo", "stakes.set", {"volume": 1000, "wrong_cost": 1})
    ws.apply("maya", "stakes.set", {"volume": 1000, "wrong_cost": 0.01})
    got = ws.impact("v3-small")
    assert got["volume"] == 1000 and got["monthly"]["net"] > 0
    old = {k: v for k, v in ws.state().items() if k != "stakes"}  # saved before this existed
    ws.s.put("workspace", "state", old)
    assert ws.state()["stakes"] == stakes.DEFAULT_STAKES and ws.impact("v3-small")["monthly"]["net"] < 0


def test_command_line(capsys):
    assert wb.main(["worth", "v3-small"]) == 1
    assert "breaks even at  $0.068" in capsys.readouterr().out
    assert wb.main(["worth", "v3-small", "--wrong-cost", "0.01", "--json"]) == 0
    assert wb.main(["worth", "nope"]) == 2
