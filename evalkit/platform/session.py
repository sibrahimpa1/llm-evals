"""Who is calling. Three ways in, checked in this order:

- `Authorization: Bearer <token>` for scripts and CI. Only the SHA-256 of each token is kept.
- a signed session cookie for the browser, set by exchanging a token once (HttpOnly, SameSite=Strict).
  Writes made with the cookie also need the X-Plumbline header, which another site can't send.
- `X-User` in demo mode only, so the public demo and the tests can switch people without tokens.

Without tokens and without demo mode the service refuses to start."""
import hashlib
import hmac
import secrets
import threading
import time

COOKIE = "plumbline_session"
MIN_TOKEN = 24


class AuthError(Exception):
    pass


class TooMany(Exception):
    pass


def parse_tokens(raw, users):
    """'maya=<token>,theo=<token>' from the environment, checked before anything listens."""
    out = {}
    for part in filter(None, (p.strip() for p in (raw or "").split(","))):
        user, _, token = part.partition("=")
        if user not in users:
            raise ValueError(f"PLUMBLINE_TOKENS names an unknown user {user!r}")
        if len(token) < MIN_TOKEN:
            raise ValueError(f"the token for {user!r} is shorter than {MIN_TOKEN} characters")
        out[_digest(token)] = user
    return out


def _digest(token):
    return hashlib.sha256(token.encode()).hexdigest()


class Sessions:
    def __init__(self, tokens=None, demo=False, key=None, ttl=12 * 3600, clock=time.time, max_failures=10):
        if not tokens and not demo:
            raise ValueError("set PLUMBLINE_TOKENS, or PLUMBLINE_DEMO=1 for a local demo")
        self.tokens, self.demo, self.ttl, self.clock = tokens or {}, demo, ttl, clock
        self.key = (key or secrets.token_hex(32)).encode()
        self.max_failures, self._failures, self._lock = max_failures, {}, threading.Lock()

    def user_for_token(self, token):
        want, found = _digest(token or ""), None
        for digest, user in self.tokens.items():  # every entry is compared, so timing says nothing
            if hmac.compare_digest(digest, want):
                found = user
        return found

    def _sign(self, body):
        return hmac.new(self.key, body.encode(), hashlib.sha256).hexdigest()

    def login(self, token, client):
        with self._lock:
            now = self.clock()
            recent = [t for t in self._failures.get(client, []) if t > now - 60]
            if len(recent) >= self.max_failures:
                raise TooMany("Too many attempts. Wait a minute.")
            user = self.user_for_token(token)
            if user is None:
                if len(self._failures) > 5000:
                    self._failures.clear()
                self._failures[client] = recent + [now]
                raise AuthError("That token is not valid.")
            self._failures.pop(client, None)
        body = f"{user}.{int(now + self.ttl)}"
        return user, f"{body}.{self._sign(body)}"

    def user_for_cookie(self, cookie):
        body, _, sig = (cookie or "").rpartition(".")
        if not body or not hmac.compare_digest(self._sign(body).encode(), sig.encode()):
            return None
        user, _, until = body.rpartition(".")
        return user if until.isdigit() and int(until) > self.clock() else None

    def identify(self, headers, cookies, write):
        auth = headers.get("authorization", "")
        if auth:
            user = self.user_for_token(auth[7:]) if auth[:7].lower() == "bearer " else None
            if user is None:
                raise AuthError("That token is not valid.")
            return user
        if cookies.get(COOKIE):
            user = self.user_for_cookie(cookies[COOKIE])
            if user is None:
                raise AuthError("Your session has ended. Sign in again.")
            if write and headers.get("x-plumbline") != "1":
                raise AuthError("This request did not come from the app.")
            return user
        if self.demo and headers.get("x-user"):
            return headers["x-user"]
        raise AuthError("Sign in first.")
