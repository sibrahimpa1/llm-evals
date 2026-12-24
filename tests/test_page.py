import base64
import hashlib
import json
import re

import pytest

from evalkit.page import main, render_page
from evalkit.payload import demo_payload


@pytest.fixture(scope="module")
def page():
    return render_page(demo_payload())


def test_only_the_two_scripts_of_the_page_may_run(page):
    html, header = page
    scripts = re.findall(r"<script>(.*?)</script>", html, re.S)
    assert len(scripts) == 2
    for s in scripts:
        assert "sha256-" + base64.b64encode(hashlib.sha256(s.encode()).digest()).decode() in header
    assert "unsafe" not in header and "default-src 'none'" in header
    assert not re.search(r"<[a-z]+[^>]* on[a-z]+=", html.split("<script")[0])


def test_the_scripts_never_build_html_from_text(page):
    html, _ = page
    assert not re.search(r"innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function", "".join(re.findall(r"<script>(.*?)</script>", html, re.S)))


def test_text_from_a_customer_cannot_close_the_data_block():
    evil = "</script><script>alert(1)</script>"
    html, _ = render_page({"q": evil})
    assert evil not in html
    assert json.loads(re.search(r'id="data">(.*?)</script>', html, re.S).group(1)) == {"q": evil}


def test_the_build_is_repeatable(tmp_path):
    a, b = tmp_path / "a" / "index.html", tmp_path / "b.html"
    assert main(["--out", str(a)]) == 0 and main(["--out", str(b)]) == 0
    assert a.read_bytes() == b.read_bytes()


def test_the_service_serves_the_page_without_data():
    pytest.importorskip("fastapi")
    pytest.importorskip("httpx")
    from fastapi.testclient import TestClient
    from evalkit.api import make_app
    from evalkit.platform.adapters import Mock
    from evalkit.platform.session import Sessions
    from evalkit.platform.store import Store
    from evalkit.service import ENV, Service
    c = TestClient(make_app(Service(Store(), {k: Mock(k) for k in ENV}), sessions=Sessions(demo=True)))
    r = c.get("/")
    assert r.status_code == 200 and 'id="data">null</script>' in r.text
    assert "script-src 'sha256-" in r.headers["content-security-policy"] and "frame-ancestors 'none'" in r.headers["content-security-policy"]
