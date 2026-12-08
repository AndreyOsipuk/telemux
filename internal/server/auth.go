package server

import (
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"
)

// auth — простая сессионная авторизация веб-панели (admin login → cookie).
// Если пароль не задан — auth ВЫКЛЮЧЕН (открытый режим за фаерволом, как было).
// Машинные эндпоинты (/api/cluster/*, /join/*) имеют свою Bearer/token-авторизацию
// и не требуют сессии. Статика SPA публична; защищены человеческие /api/*.
type auth struct {
	user, pass string
	enabled    bool
	ttl        time.Duration
	now        func() time.Time // подменяется в тестах
	log        *slog.Logger

	mu       sync.Mutex
	sessions map[string]time.Time      // token → истечение
	failures map[string]*loginFailures // адрес клиента → неудачные входы
}

// loginFailures - неудачные входы с одного адреса в текущем окне.
type loginFailures struct {
	count        int
	windowStart  time.Time
	blockedUntil time.Time
}

const (
	sessionCookie = "telemux_session"

	// Перебор пароля: после loginMaxFailures неудач за loginWindow с одного
	// адреса вход с него закрыт на loginWindow (429), даже с верным паролем.
	loginMaxFailures = 5
	loginWindow      = 15 * time.Minute
	// maxLoginBody - предел тела POST /api/login.
	maxLoginBody = 4 << 10
	// maxFailureEntries - после этого числа адресов просроченные записи чистятся.
	maxFailureEntries = 1024
)

func newAuth(user, pass string) *auth {
	a := &auth{
		user: user, pass: pass, enabled: pass != "", ttl: 24 * time.Hour,
		now: time.Now, log: slog.Default(),
		sessions: map[string]time.Time{}, failures: map[string]*loginFailures{},
	}
	if user == "" {
		a.user = "admin"
	}
	return a
}

// clientIP - адрес клиента из соединения. X-Forwarded-For не доверяем: его
// подделывает кто угодно и обходит лимит. За локальным прокси все клиенты
// делят один адрес - лимит становится общим, это безопасная сторона.
func clientIP(r *http.Request) string {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return r.RemoteAddr
	}
	return host
}

// blockedFor - сколько ещё закрыт вход с адреса (0 - открыт). Вызывать под a.mu.
func (a *auth) blockedFor(ip string, now time.Time) time.Duration {
	f := a.failures[ip]
	if f == nil || !now.Before(f.blockedUntil) {
		return 0
	}
	return f.blockedUntil.Sub(now)
}

// recordFailure учитывает неудачный вход. Вызывать под a.mu.
func (a *auth) recordFailure(ip string, now time.Time) {
	if len(a.failures) >= maxFailureEntries {
		for k, f := range a.failures {
			if now.Sub(f.windowStart) > loginWindow && !now.Before(f.blockedUntil) {
				delete(a.failures, k)
			}
		}
	}
	f := a.failures[ip]
	if f == nil || now.Sub(f.windowStart) > loginWindow {
		f = &loginFailures{windowStart: now}
		a.failures[ip] = f
	}
	f.count++
	if f.count >= loginMaxFailures {
		f.blockedUntil = now.Add(loginWindow)
		a.log.Warn("вход в панель закрыт: перебор пароля", "ip", ip, "failures", f.count, "until", f.blockedUntil)
	}
}

// pruneSessions удаляет просроченные сессии. Вызывать под a.mu.
func (a *auth) pruneSessions(now time.Time) {
	for tok, exp := range a.sessions {
		if now.After(exp) {
			delete(a.sessions, tok)
		}
	}
}

// requestIsHTTPS - запрос пришёл по TLS напрямую или через HTTPS-прокси.
func requestIsHTTPS(r *http.Request) bool {
	if r.TLS != nil {
		return true
	}
	proto, _, _ := strings.Cut(r.Header.Get("X-Forwarded-Proto"), ",")
	return strings.EqualFold(strings.TrimSpace(proto), "https")
}

func (a *auth) newToken() string {
	b := make([]byte, 32)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

// valid — есть ли действующая сессия в запросе.
func (a *auth) valid(r *http.Request) bool {
	c, err := r.Cookie(sessionCookie)
	if err != nil {
		return false
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	exp, ok := a.sessions[c.Value]
	if !ok {
		return false
	}
	if a.now().After(exp) {
		delete(a.sessions, c.Value)
		return false
	}
	return true
}

// isPublic — пути, не требующие сессии.
func (a *auth) isPublic(path string) bool {
	switch {
	case path == "/healthz",
		path == "/api/login", path == "/api/me",
		path == "/api/openapi.json",
		path == "/api/leader",                    // supervisor бота / reverse-proxy вебхуков
		strings.HasPrefix(path, "/api/cluster/"), // Bearer cluster-secret
		path == "/api/v1/users",                  // Bearer бота или сессия - проверяет обработчик
		strings.HasPrefix(path, "/api/v1/users/"),
		strings.HasPrefix(path, "/api/v1/revisions/"),
		path == "/api/v1/targets", // добавление машины: Bearer бота или сессия
		strings.HasPrefix(path, "/api/v1/targets/"),
		path == "/api/v1/machines",
		strings.HasPrefix(path, "/api/v1/machines/"),
		path == "/api/v1/connections" || path == "/api/v1/connections/summary" || path == "/api/v1/connections/by-user",
		path == "/api/v1/overview",
		path == "/api/v1/log-errors",
		path == "/api/v1/usage",
		path == "/api/v1/pairs",
		path == "/api/v1/drift",
		path == "/api/v1/certs",
		path == "/api/v1/events",  // лента тревог (ADR 0007): Bearer бота или сессия
		path == "/api/v1/servers", // серверы (ADR 0005): Bearer бота или сессия
		strings.HasPrefix(path, "/api/v1/servers/"),
		// Версии продуктов (ADR 0008): Bearer бота или сессия.
		path == "/api/v1/stack", path == "/api/v1/stack/check",
		strings.HasPrefix(path, "/join/"): // одноразовый token
		return true
	case !strings.HasPrefix(path, "/api/"): // статика SPA (/, /assets/*)
		return true
	}
	return false
}

// safeMethod - метод не меняет состояние (CSRF-проверка не нужна).
func safeMethod(m string) bool {
	return m == http.MethodGet || m == http.MethodHead || m == http.MethodOptions
}

// hostKey приводит host[:port] к сравнимому виду: нижний регистр, без
// порта по умолчанию для схемы.
func hostKey(host, scheme string) string {
	host = strings.ToLower(strings.TrimSpace(host))
	if (scheme == "https" && strings.HasSuffix(host, ":443")) || (scheme == "http" && strings.HasSuffix(host, ":80")) {
		host = host[:strings.LastIndexByte(host, ':')]
	}
	return host
}

// sameOrigin - Origin запроса указывает на саму панель (Host или, за обратным
// прокси, X-Forwarded-Host). Нет Origin - не браузерный запрос (бот, агенты,
// curl), его защищает своя авторизация.
func sameOrigin(r *http.Request) bool {
	origin := r.Header.Get("Origin")
	if origin == "" {
		return true
	}
	u, err := url.Parse(origin)
	if err != nil || u.Host == "" {
		return false // в том числе "null" (sandbox-iframe, file://)
	}
	got := hostKey(u.Host, u.Scheme)
	if got == hostKey(r.Host, u.Scheme) {
		return true
	}
	fwd, _, _ := strings.Cut(r.Header.Get("X-Forwarded-Host"), ",")
	return fwd != "" && got == hostKey(fwd, u.Scheme)
}

// securityHeaders - заголовки против MIME-sniffing, встраивания во фрейм
// (clickjacking) и утечки адреса панели в Referer.
func securityHeaders(h http.Header) {
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("X-Frame-Options", "DENY")
	h.Set("Referrer-Policy", "no-referrer")
}

// wrap — middleware: заголовки безопасности, CSRF-проверка Origin для
// изменяющих запросов, защита человеческих /api/*; остальное пропускает.
func (a *auth) wrap(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		securityHeaders(w.Header())
		if !safeMethod(r.Method) && !sameOrigin(r) {
			a.log.Warn("отклонён запрос с чужого Origin", "method", r.Method, "path", r.URL.Path, "origin", r.Header.Get("Origin"), "ip", clientIP(r))
			writeJSONError(w, http.StatusForbidden, "запрос с чужого сайта отклонён")
			return
		}
		if !a.enabled || a.isPublic(r.URL.Path) || a.valid(r) {
			next.ServeHTTP(w, r)
			return
		}
		writeJSONError(w, http.StatusUnauthorized, "unauthorized")
	})
}

// writeJSONError - {"error": msg} с кодом статуса (ответы auth-слоя).
func writeJSONError(w http.ResponseWriter, status int, msg string) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]string{"error": msg})
}

func (a *auth) routes(mux *http.ServeMux) {
	// Состояние авторизации — публично (SPA решает, показывать ли логин).
	mux.HandleFunc("GET /api/me", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, map[string]bool{"auth_enabled": a.enabled, "authed": !a.enabled || a.valid(r)})
	})
	mux.HandleFunc("POST /api/login", func(w http.ResponseWriter, r *http.Request) {
		ip, now := clientIP(r), a.now()
		a.mu.Lock()
		wait := a.blockedFor(ip, now)
		a.mu.Unlock()
		if wait > 0 {
			w.Header().Set("Retry-After", strconv.Itoa(int(wait.Seconds())+1))
			writeJSONError(w, http.StatusTooManyRequests, "слишком много неудачных попыток входа, повторите позже")
			return
		}
		var body struct{ Username, Password string }
		if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxLoginBody)).Decode(&body); err != nil {
			var tooLarge *http.MaxBytesError
			if errors.As(err, &tooLarge) {
				writeJSONError(w, http.StatusRequestEntityTooLarge, "слишком большое тело запроса")
				return
			}
			writeJSONError(w, http.StatusBadRequest, "нужен JSON {username, password}")
			return
		}
		uOK := subtle.ConstantTimeCompare([]byte(body.Username), []byte(a.user)) == 1
		pOK := subtle.ConstantTimeCompare([]byte(body.Password), []byte(a.pass)) == 1
		if !a.enabled || !uOK || !pOK {
			if a.enabled {
				a.mu.Lock()
				a.recordFailure(ip, now)
				a.mu.Unlock()
			}
			writeJSONError(w, http.StatusUnauthorized, "неверный логин или пароль")
			return
		}
		tok := a.newToken()
		a.mu.Lock()
		delete(a.failures, ip)
		a.pruneSessions(now)
		a.sessions[tok] = now.Add(a.ttl)
		a.mu.Unlock()
		http.SetCookie(w, &http.Cookie{
			Name: sessionCookie, Value: tok, Path: "/", HttpOnly: true, Secure: requestIsHTTPS(r),
			SameSite: http.SameSiteLaxMode, MaxAge: int(a.ttl.Seconds()),
		})
		writeJSON(w, map[string]bool{"ok": true})
	})
	mux.HandleFunc("POST /api/logout", func(w http.ResponseWriter, r *http.Request) {
		if c, err := r.Cookie(sessionCookie); err == nil {
			a.mu.Lock()
			delete(a.sessions, c.Value)
			a.mu.Unlock()
		}
		http.SetCookie(w, &http.Cookie{
			Name: sessionCookie, Value: "", Path: "/", MaxAge: -1, HttpOnly: true,
			Secure: requestIsHTTPS(r), SameSite: http.SameSiteLaxMode,
		})
		writeJSON(w, map[string]bool{"ok": true})
	})
}
