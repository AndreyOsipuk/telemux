package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// loginReq - POST /api/login с заданного адреса клиента.
func loginReq(s *Server, remote, pass string, hdr map[string]string) *httptest.ResponseRecorder {
	rec := httptest.NewRecorder()
	req := httptest.NewRequest("POST", "/api/login", strings.NewReader(`{"username":"admin","password":"`+pass+`"}`))
	req.RemoteAddr = remote
	for k, v := range hdr {
		req.Header.Set(k, v)
	}
	s.Handler().ServeHTTP(rec, req)
	return rec
}

// fakeClock - управляемое время для лимита попыток и сессий.
type fakeClock struct{ t time.Time }

func (c *fakeClock) now() time.Time      { return c.t }
func (c *fakeClock) add(d time.Duration) { c.t = c.t.Add(d) }
func withClock(s *Server) *fakeClock {
	c := &fakeClock{t: time.Unix(1_700_000_000, 0)}
	s.auth.now = c.now
	return c
}
func sessionCount(s *Server) int {
	s.auth.mu.Lock()
	defer s.auth.mu.Unlock()
	return len(s.auth.sessions)
}
func cookieOf(rec *httptest.ResponseRecorder) *http.Cookie {
	for _, c := range rec.Result().Cookies() {
		if c.Name == sessionCookie {
			return c
		}
	}
	return nil
}

// Перебор пароля: после серии неудач с одного адреса вход блокируется на окно,
// даже с верным паролем; другой адрес не страдает; по окончании окна - снова можно.
func TestLogin_ThrottlesBruteForce(t *testing.T) {
	s := authedServer("secret")
	clk := withClock(s)
	const ip = "203.0.113.7:5555"
	for i := 0; i < loginMaxFailures; i++ {
		if rec := loginReq(s, ip, "wrong", nil); rec.Code != http.StatusUnauthorized {
			t.Fatalf("попытка %d: ждали 401, получили %d", i+1, rec.Code)
		}
	}
	rec := loginReq(s, ip, "secret", nil)
	if rec.Code != http.StatusTooManyRequests {
		t.Fatalf("после %d неудач вход должен блокироваться (429), получили %d", loginMaxFailures, rec.Code)
	}
	if rec.Header().Get("Retry-After") == "" {
		t.Fatal("429 без Retry-After")
	}
	if cookieOf(rec) != nil {
		t.Fatal("заблокированный вход не должен выдавать сессию")
	}
	if rec := loginReq(s, "198.51.100.9:1", "secret", nil); rec.Code != http.StatusOK {
		t.Fatalf("другой адрес не должен блокироваться, получили %d", rec.Code)
	}
	clk.add(loginWindow + time.Second)
	if rec := loginReq(s, ip, "secret", nil); rec.Code != http.StatusOK {
		t.Fatalf("после окна вход снова разрешён, получили %d", rec.Code)
	}
}

// Удачный вход сбрасывает счётчик неудач этого адреса.
func TestLogin_SuccessResetsFailures(t *testing.T) {
	s := authedServer("secret")
	withClock(s)
	const ip = "203.0.113.8:1"
	for i := 0; i < loginMaxFailures-1; i++ {
		loginReq(s, ip, "wrong", nil)
	}
	if rec := loginReq(s, ip, "secret", nil); rec.Code != http.StatusOK {
		t.Fatalf("вход до лимита: %d", rec.Code)
	}
	for i := 0; i < loginMaxFailures-1; i++ {
		if rec := loginReq(s, ip, "wrong", nil); rec.Code != http.StatusUnauthorized {
			t.Fatalf("после удачного входа счётчик должен обнулиться, попытка %d: %d", i+1, rec.Code)
		}
	}
}

// Тело логина: огромное - 413, мусор - 400 (а не молчаливый 401).
func TestLogin_BodyLimits(t *testing.T) {
	s := authedServer("secret")
	big := `{"username":"admin","password":"` + strings.Repeat("x", 1<<20) + `"}`
	if rec := do(s, "POST", "/api/login", "", big); rec.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("огромное тело логина: ждали 413, получили %d", rec.Code)
	}
	if rec := do(s, "POST", "/api/login", "", "{мусор"); rec.Code != http.StatusBadRequest {
		t.Fatalf("мусор в логине: ждали 400, получили %d", rec.Code)
	}
}

// Cookie сессии получает Secure, когда панель открыта по HTTPS (напрямую или за прокси).
func TestLogin_SecureCookie(t *testing.T) {
	s := authedServer("secret")
	if c := cookieOf(loginReq(s, "192.0.2.1:1", "secret", nil)); c == nil || c.Secure {
		t.Fatalf("по HTTP cookie без Secure (иначе браузер её не вернёт): %+v", c)
	}
	if c := cookieOf(loginReq(s, "192.0.2.1:1", "secret", map[string]string{"X-Forwarded-Proto": "https"})); c == nil || !c.Secure {
		t.Fatalf("за HTTPS-прокси cookie должна быть Secure: %+v", c)
	}
	rec := httptest.NewRecorder()
	req := httptest.NewRequest("POST", "https://panel.example/api/login", strings.NewReader(`{"username":"admin","password":"secret"}`))
	s.Handler().ServeHTTP(rec, req)
	if c := cookieOf(rec); c == nil || !c.Secure {
		t.Fatalf("прямой TLS - cookie Secure: %+v", c)
	}
}

// Просроченные сессии не копятся в памяти: чистятся при новом входе.
func TestAuth_PrunesExpiredSessions(t *testing.T) {
	s := authedServer("secret")
	clk := withClock(s)
	for i := 0; i < 3; i++ {
		loginReq(s, "192.0.2.2:1", "secret", nil)
	}
	clk.add(s.auth.ttl + time.Minute)
	loginReq(s, "192.0.2.2:1", "secret", nil)
	if n := sessionCount(s); n != 1 {
		t.Fatalf("после истечения ttl должна остаться одна свежая сессия, а их %d", n)
	}
}

// Список пользователей в панели не отдаёт секреты (ими можно подключиться к прокси).
func TestUsers_ListHidesSecret(t *testing.T) {
	s := New(Deps{Store: fakeStore{}, Users: newFakeUsers(2), Node: &fakeNode{}})
	rec := do(s, "GET", "/api/users", "", "")
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /api/users: %d", rec.Code)
	}
	var out struct {
		Data []map[string]any `json:"data"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil || len(out.Data) != 2 {
		t.Fatalf("ответ: %v %s", err, rec.Body.String())
	}
	for _, u := range out.Data {
		if _, ok := u["secret"]; ok {
			t.Fatalf("секрет утёк в список: %v", u)
		}
	}
}

// Ручки без лимита тела: огромный JSON - 413, а не чтение в память без конца.
func TestBodyLimits_UsersAndCluster(t *testing.T) {
	huge := `{"username":"` + strings.Repeat("a", 2<<20) + `"}`
	su, _ := usersServer(false)
	if rec := do(su, "POST", "/api/users", "", huge); rec.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("POST /api/users огромное тело: %d", rec.Code)
	}
	if rec := do(su, "POST", "/api/users/u1/renew", "", huge); rec.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("POST renew огромное тело: %d", rec.Code)
	}
	sc, _ := clusterServer("sek")
	if rec := do(sc, "POST", "/api/cluster/heartbeat", "sek", `{"code":"`+strings.Repeat("a", 2<<20)+`"}`); rec.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("heartbeat огромное тело: %d", rec.Code)
	}
}

// HTTP-сервер панели: таймаут заголовков и простоя есть (Slowloris), а таймаутов
// чтения/записи всего запроса нет - иначе оборвётся long-poll агентов /v1/desired.
func TestPanelServer_Timeouts(t *testing.T) {
	srv := newPanelServer(":0", http.NotFoundHandler())
	if srv.ReadHeaderTimeout <= 0 || srv.IdleTimeout <= 0 || srv.MaxHeaderBytes <= 0 {
		t.Fatalf("нужны ReadHeaderTimeout/IdleTimeout/MaxHeaderBytes: %+v", srv)
	}
	if srv.ReadTimeout != 0 || srv.WriteTimeout != 0 {
		t.Fatalf("ReadTimeout/WriteTimeout оборвут long-poll: read=%v write=%v", srv.ReadTimeout, srv.WriteTimeout)
	}
}

// Заголовки безопасности на страницах и API панели.
func TestSecurityHeaders(t *testing.T) {
	s := authedServer("secret")
	for _, p := range []string{"/", "/api/me"} {
		rec := do(s, "GET", p, "", "")
		h := rec.Header()
		if h.Get("X-Content-Type-Options") != "nosniff" || h.Get("X-Frame-Options") != "DENY" || h.Get("Referrer-Policy") == "" {
			t.Fatalf("%s без заголовков безопасности: %v", p, h)
		}
	}
}

// CSRF: изменяющий запрос с чужого Origin отклоняется, свой Origin и запрос без
// Origin (бот, агенты, curl) проходят.
func TestCSRF_ForeignOriginRejected(t *testing.T) {
	s, _ := usersServer(false)
	send := func(origin string) int {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest("POST", "http://panel.local:8080/api/users", strings.NewReader(`{"username":"x`+origin+`"}`))
		if origin != "" {
			req.Header.Set("Origin", origin)
		}
		s.Handler().ServeHTTP(rec, req)
		return rec.Code
	}
	if c := send("https://evil.example"); c != http.StatusForbidden {
		t.Fatalf("чужой Origin: ждали 403, получили %d", c)
	}
	if c := send("null"); c != http.StatusForbidden {
		t.Fatalf("Origin null: ждали 403, получили %d", c)
	}
	if c := send("http://panel.local:8080"); c != http.StatusCreated {
		t.Fatalf("свой Origin: ждали 201, получили %d", c)
	}
	if c := send(""); c != http.StatusCreated {
		t.Fatalf("без Origin: ждали 201, получили %d", c)
	}
	// GET с чужим Origin не трогаем (безопасный метод).
	rec := httptest.NewRecorder()
	req := httptest.NewRequest("GET", "http://panel.local:8080/api/users", nil)
	req.Header.Set("Origin", "https://evil.example")
	s.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET с чужим Origin: %d", rec.Code)
	}
}

// За обратным прокси свой Origin совпадает с X-Forwarded-Host, а не с Host.
func TestCSRF_ForwardedHost(t *testing.T) {
	s, _ := usersServer(false)
	rec := httptest.NewRecorder()
	req := httptest.NewRequest("POST", "http://127.0.0.1:8080/api/users", strings.NewReader(`{"username":"fw"}`))
	req.Header.Set("Origin", "https://panel.example")
	req.Header.Set("X-Forwarded-Host", "panel.example")
	s.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusCreated {
		t.Fatalf("свой Origin за прокси: ждали 201, получили %d", rec.Code)
	}
}

// Heartbeat к мастеру не может висеть вечно: у клиента есть таймаут.
func TestClusterClient_HasTimeout(t *testing.T) {
	s, _ := clusterServer("sek")
	if s.clusterHTTP == nil || s.clusterHTTP.Timeout <= 0 {
		t.Fatal("клиент heartbeat без таймаута повесит sync-loop реплики")
	}
}
