"""Offline checks for the OpenCode login/auth probe; no server needed."""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from server import llm

checks = 0


def check(cond, msg):
    global checks
    assert cond, msg
    checks += 1


def fake_http(routes):
    """routes: url-substring -> callable(action) or exception instance."""
    calls = []

    def _fake(url, body=None, method=None, timeout=10.0, opencode=False,
              headers_extra=None):
        calls.append({"url": url, "headers": headers_extra or {}})
        for needle, action in routes.items():
            if needle in url:
                if isinstance(action, Exception):
                    raise action
                return action
        return {}

    return _fake, calls


def main():
    original = llm._http
    try:
        # 1. open server answers everything -> ok, url normalised
        llm._http, calls = fake_http({})
        st = llm.opencode_check({"server_url": "http://127.0.0.1:4096/"})
        check(st["ok"] and st["state"] == "ok", "open server is ok")
        check(st["url"] == "http://127.0.0.1:4096", "url normalised")
        check(all("127.0.0.1:4096" in c["url"] for c in calls),
              "override url is used for every probe")

        # 2. bearer override reaches the wire as a header
        llm._http, calls = fake_http({})
        llm.opencode_check({"server_url": "http://x:1", "api_key": "sekret"})
        check(calls[0]["headers"].get("authorization") == "Bearer sekret",
              "api key sent as bearer")

        # 3. basic auth override reaches the wire as a header
        llm._http, calls = fake_http({})
        llm.opencode_check({"server_url": "http://x:1",
                            "username": "u", "password": "p"})
        check(calls[0]["headers"].get("authorization", "").startswith("Basic "),
              "username/password sent as basic auth")

        # 4. health rejects credentials -> unauthorized
        llm._http, _ = fake_http({"health": llm.LLMHTTPError(401, "no")})
        st = llm.opencode_check({"server_url": "http://x:1"})
        check(st["state"] == "unauthorized" and not st["ok"],
              "401 on health is unauthorized")

        # 5. transport failure -> unreachable
        llm._http, _ = fake_http({"health": OSError("connection refused")})
        st = llm.opencode_check({"server_url": "http://x:1"})
        check(st["state"] == "unreachable", "refused connection is unreachable")

        # 6. healthy but session route rejects credentials -> unauthorized
        llm._http, _ = fake_http({"session": llm.LLMHTTPError(403, "denied")})
        st = llm.opencode_check({"server_url": "http://x:1"})
        check(st["state"] == "unauthorized", "403 on session route is unauthorized")

        # 7. healthy, session route missing -> still a successful login
        llm._http, _ = fake_http({"session": llm.LLMHTTPError(404, "nope")})
        st = llm.opencode_check({"server_url": "http://x:1"})
        check(st["ok"], "missing auth route does not fail login")

        # 8. health 500 -> error, not unauthorized
        llm._http, _ = fake_http({"health": llm.LLMHTTPError(500, "boom")})
        st = llm.opencode_check({"server_url": "http://x:1"})
        check(st["state"] == "error" and not st["ok"], "500 is an error")

        # 9. cached state is exposed through describe() without raising
        llm._http, _ = fake_http({"health": llm.LLMHTTPError(401, "no")})
        llm.refresh_opencode()
        check(llm.opencode_state() == "unauthorized", "state is cached")
        check(llm.describe().get("opencode_state") == "unauthorized",
              "describe exposes opencode_state")

        # 10. refresh clears the cache
        llm._http, _ = fake_http({})
        llm.refresh_opencode()
        check(llm.opencode_state() == "ok", "refresh re-probes the server")

        # 11. LLMHTTPError keeps the status code and stays an LLMError
        err = llm.LLMHTTPError(401, "x")
        check(isinstance(err, llm.LLMError) and err.code == 401,
              "LLMHTTPError keeps the code")

        # 12. a real HTTP 401 from urllib surfaces as LLMHTTPError(401)
        import io
        import urllib.error
        import urllib.request

        real_urlopen = urllib.request.urlopen

        def unauthorized(req, timeout=None):
            raise urllib.error.HTTPError(
                req.full_url, 401, "Unauthorized", {}, io.BytesIO(b"no"))

        urllib.request.urlopen = unauthorized
        try:
            original("http://example.invalid/x", timeout=3.0)
            check(False, "401 should raise LLMHTTPError")
        except llm.LLMHTTPError as e:
            check(e.code == 401, "status code preserved from urllib")
        finally:
            urllib.request.urlopen = real_urlopen
    finally:
        llm._http = original
    print(f"All OpenCode auth checks passed ({checks} checks).")


main()
