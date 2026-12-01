# WA engine diagnostics + version watchdog (admin endpoints) + session QR regression
import os
import re
import time
import uuid
import concurrent.futures as cf
import pytest
import requests

BASE_URL = os.environ.get("REACT_APP_BACKEND_URL").rstrip("/")
VER_RE = re.compile(r"^2\.3000\.\d+$")


def _login(email, pw):
    s = requests.Session()
    r = s.post(f"{BASE_URL}/api/auth/login", json={"email": email, "password": pw}, timeout=20)
    if r.status_code != 200:
        return None
    return s


@pytest.fixture(scope="module")
def admin():
    s = _login("admin@wa.9x.design", "admin123")
    if not s:
        pytest.skip("admin login failed")
    return s


@pytest.fixture(scope="module")
def customer():
    s = _login("customer@wa9x.com", "customer123")
    if s:
        return s
    email = f"test_{uuid.uuid4().hex[:8]}@example.com"
    r = requests.post(f"{BASE_URL}/api/auth/register",
                      json={"email": email, "password": "TestPass123!", "name": "TEST_cust"}, timeout=20)
    s = _login(email, "TestPass123!")
    if not s:
        pytest.skip(f"no customer account: {r.status_code} {r.text[:200]}")
    return s


# Diag endpoint shape
def test_diag_shape(admin):
    r = admin.get(f"{BASE_URL}/api/admin/wa-service/diag", timeout=40)
    assert r.status_code == 200, r.text
    d = r.json()
    for k in ["node", "baileys", "wa_web_version", "wa_web_version_source", "reachability",
              "process", "version_watchdog", "sessions_total", "sessions_connected", "sessions"]:
        assert k in d, k
    assert VER_RE.match(d["wa_web_version"]), d["wa_web_version"]
    assert d["wa_web_version_source"] in ("wa-web", "github", "cache", "fallback")
    for p in ("github", "whatsapp", "whatsapp_sw"):
        for f in ("ok", "status", "ms"):
            assert f in d["reachability"][p], (p, f)
    for f in ("pid", "uptime_s", "rss_mb", "node_processes"):
        assert f in d["process"]
    assert d["process"]["node_processes"] == 1, d["process"]
    for f in ("enabled", "interval_ms", "last_check_at", "next_check_at", "live_version",
              "last_action", "upgraded_total"):
        assert f in d["version_watchdog"], f
    assert isinstance(d["sessions"], list)
    assert d["sessions_total"] == len(d["sessions"])
    print("diag:", d["wa_web_version"], d["wa_web_version_source"], d["reachability"], d["process"])


# Manual version-check
def test_version_check(admin):
    r = admin.post(f"{BASE_URL}/api/admin/wa-service/version-check", timeout=130)
    assert r.status_code == 200, r.text
    d = r.json()
    assert VER_RE.match(d["live_version"] or ""), d
    assert d["last_action"].startswith("manual:"), d
    assert d["last_error"] is None, d
    assert d["last_check_at"] and d["next_check_at"]


# Concurrent double-trigger is safe
def test_version_check_twice_concurrent(admin):
    def call():
        return admin.post(f"{BASE_URL}/api/admin/wa-service/version-check", timeout=130)
    with cf.ThreadPoolExecutor(2) as ex:
        rs = list(ex.map(lambda _: call(), range(2)))
    for r in rs:
        assert r.status_code == 200, r.text
        assert "live_version" in r.json()
    # Follow-up diag reflects watchdog state
    d = admin.get(f"{BASE_URL}/api/admin/wa-service/diag", timeout=40).json()
    assert d["version_watchdog"]["running"] is False
    assert d["version_watchdog"]["last_action"].startswith("manual:")


# Auth guard
@pytest.mark.parametrize("method,path", [("get", "/api/admin/wa-service/diag"),
                                         ("post", "/api/admin/wa-service/version-check")])
def test_unauth(method, path):
    r = getattr(requests, method)(f"{BASE_URL}{path}", timeout=20)
    assert r.status_code in (401, 403), r.status_code


@pytest.mark.parametrize("method,path", [("get", "/api/admin/wa-service/diag"),
                                         ("post", "/api/admin/wa-service/version-check")])
def test_non_admin(customer, method, path):
    r = getattr(customer, method)(f"{BASE_URL}{path}", timeout=20)
    assert r.status_code in (401, 403), r.status_code


# Regression: new session reaches QR
def test_session_reaches_qr(admin):
    r = admin.post(f"{BASE_URL}/api/sessions", json={"name": "TEST_diag_qr"}, timeout=30)
    assert r.status_code in (200, 201), r.text
    sid = r.json().get("id") or r.json().get("session_id")
    assert sid
    try:
        status, qr = None, None
        deadline = time.time() + 25
        while time.time() < deadline:
            s = admin.get(f"{BASE_URL}/api/sessions/{sid}/status", timeout=20)
            if s.status_code == 200:
                j = s.json()
                status = j.get("status")
                qr = j.get("qr") or j.get("qr_data_url") or j.get("qrDataUrl")
                if status == "qr" and qr:
                    break
            time.sleep(1.5)
        print("final status", status, "qr?", bool(qr), "elapsed", round(25 - (deadline - time.time()), 1))
        assert status == "qr" and qr and str(qr).startswith("data:image"), (status, str(qr)[:40])
    finally:
        admin.delete(f"{BASE_URL}/api/sessions/{sid}", timeout=30)
