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

        def unauthorized(req, timeout=None, context=None):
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

        # 13. model list comes from /provider, connected providers only
        payload = {
            "all": [
                {"id": "connected-a", "name": "A",
                 "models": {"m1": {"name": "Model 1"}}},
                {"id": "connected-b", "name": "B",
                 "models": {"m2": {"name": "Model 2"}}},
                {"id": "not-connected", "name": "C",
                 "models": {"m3": {"name": "Model 3"}}},
            ],
            "connected": ["connected-a", "connected-b"],
        }
        llm._http, _ = fake_http({"/provider": payload})
        listed = llm.list_models("opencode")
        ids = [m["id"] for m in listed["models"]]
        check(ids == ["connected-a/m1", "connected-b/m2"],
              "only connected providers are listed")
        check("connected-a, connected-b" in listed["note"],
              "note names the connected providers")

        # 14. unreachable server falls back to curated ids with a hint
        llm._http, _ = fake_http({"/provider": OSError("refused")})
        listed = llm.list_models("opencode")
        check([m["id"] for m in listed["models"]] ==
              [m["id"] for m in llm.OPENCODE_FALLBACK],
              "unreachable server shows the curated fallback")
        check("opencode serve" in listed["note"], "fallback note explains fix")

        # 15. OpenCode API call: endpoint, bearer header, model prefix
        api = {"provider": "zen", "api_key": "zk-123"}
        real_section = llm._opencode_api_section
        real_env = llm._env
        llm._env = (lambda name, default="": ""
                    if name == "OPENCODE_API_KEY" else real_env(name, default))
        llm._opencode_api_section = lambda overrides=None: dict(api)
        sent = {}

        def hosted_http(url, body=None, method=None, timeout=10.0,
                        opencode=False, headers_extra=None):
            sent.update(url=url, body=body, headers=headers_extra or {})
            return {"choices": [{"message": {"content": "OK"}}]}

        llm._http = hosted_http
        check(llm._call_opencode_api("hi", "sys", "opencode/big-pickle") == "OK",
              "opencode_api call returns the reply text")
        check(sent["url"] == "https://opencode.ai/zen/v1/chat/completions",
              "opencode_api call hits the Zen endpoint")
        check(sent["headers"].get("authorization") == "Bearer zk-123",
              "opencode_api key sent as bearer")
        check(str(sent["headers"].get("x-opencode-session", "")).startswith("sworn-"),
              "hosted call sends a stable session id")
        check(sent["body"]["model"] == "big-pickle",
              "provider prefix stripped from the model")
        check(sent["body"]["messages"][0] == {"role": "system",
                                              "content": "sys"},
              "system prompt carried as a system message")

        # 16. Go provider switches the base URL
        api["provider"] = "go"
        llm._call_opencode_api("hi", "", "deepseek-v4.1-flash")
        check(sent["url"] == "https://opencode.ai/zen/go/v1/chat/completions",
              "Go provider hits the Go endpoint")
        api["provider"] = "zen"

        # 17. a rejected key is a clear LLMError
        def reject(*args, **kwargs):
            raise llm.LLMHTTPError(401, "no")

        llm._http = reject
        try:
            llm._call_opencode_api("hi", "", "big-pickle")
            check(False, "401 must raise")
        except llm.LLMError as e:
            check("rejected" in str(e).lower(),
                  "401 says the key was rejected")

        # 18. opencode_api model list comes from the public /models
        llm._http = lambda *args, **kwargs: {"data": [
            {"id": "big-pickle", "name": "Big Pickle"},
            {"id": "glm-5.1", "name": ""}]}
        listed = llm.list_models("opencode_api")
        check([m["id"] for m in listed["models"]] == ["big-pickle", "glm-5.1"],
              "opencode_api model list maps ids")
        check("2 models" in listed["note"], "opencode_api note counts models")

        # 19. key presence drives the opencode_api state
        check(llm.opencode_api_state() == "ok",
              "opencode_api state ok with a key")
        api["api_key"] = ""
        check(llm.opencode_api_state() == "unauthorized",
              "opencode_api state unauthorized without a key")
        api["api_key"] = "zk-123"
        check("opencode_api_state" in llm.describe(),
              "describe exposes the opencode_api state")

        # 20. the two OpenCode backends stay separate
        check("opencode" in llm.settings.BACKENDS and
              "opencode_api" in llm.settings.BACKENDS,
              "both OpenCode backends are selectable")
        check(llm.settings.SECRETS["opencode_api"] == ("api_key",),
              "opencode_api key is write-only")
        llm._http = reject
        llm._OC_CACHE = None
        check(llm._opencode_available() is False,
              "a Zen/Go key does not make the local server look reachable")

        # 21. verification probes a model the provider actually lists
        api["provider"] = "go"
        seen = {}

        def go_http(url, body=None, method=None, timeout=10.0,
                    opencode=False, headers_extra=None):
            if url.endswith("/models"):
                return {"data": [{"id": "go-model-1"}, {"id": "go-model-2"}]}
            seen.update(body=body)
            raise llm.LLMHTTPError(401, "no")

        llm._http = go_http
        llm.opencode_api_check({"provider": "go", "api_key": "zk-123"})
        check(seen["body"]["model"] == "go-model-1",
              "go verification uses a Go catalog model")
        check(llm._opencode_api_default({"provider": "go"}) ==
              "deepseek-v4.1-flash" and
              llm._opencode_api_default({"provider": "zen"}) == "big-pickle",
              "default model follows the provider")
        api["provider"] = "zen"

        # 22. TLS context is a real verifying context
        import ssl

        real_truststore = llm._TRUSTSTORE
        ctx = llm._tls_context()
        check(isinstance(ctx, ssl.SSLContext),
              "TLS context is a real SSLContext")

        # 23. without truststore, a fallback context is still built
        llm._TRUSTSTORE = None
        llm._TLS_CONTEXT = None
        fallback = llm._tls_context()
        check(isinstance(fallback, ssl.SSLContext),
              "missing truststore falls back to a default context")
        llm._TRUSTSTORE = real_truststore
        llm._TLS_CONTEXT = None

        # 24. a certificate failure explains itself instead of leaking
        def cert_fail(req, timeout=None, context=None):
            raise urllib.error.URLError(
                ssl.SSLCertVerificationError(1, "certificate verify failed"))

        urllib.request.urlopen = cert_fail
        try:
            original("https://opencode.ai/zen/go/v1/models", timeout=3.0)
            check(False, "a cert failure must raise")
        except llm.LLMError as e:
            check("truststore" in str(e) and "SSL_CERT_FILE" in str(e),
                  "cert failure names the truststore fix")
        finally:
            urllib.request.urlopen = real_urlopen

        # 25. a plan-blocked key is forbidden, not "rejected"
        def forbidden(*args, **kwargs):
            raise llm.LLMHTTPError(
                403, 'HTTP 403 from https://opencode.ai/zen/go/v1/chat/completions: '
                     '{"type":"error","error":{"type":"EntitlementError",'
                     '"message":"OpenCode Go subscription required."}}')

        llm._http = forbidden
        llm._opencode_api_section = lambda overrides=None: dict(api)
        blocked = llm.opencode_api_check({"provider": "go", "api_key": "zk-123"})
        check(blocked["state"] == "forbidden" and
              "subscription required" in blocked["detail"],
              "403 explains that the plan does not cover the key")

        llm._opencode_api_section = real_section
        llm._env = real_env
    finally:
        llm._http = original
    print(f"All OpenCode auth checks passed ({checks} checks).")


main()
