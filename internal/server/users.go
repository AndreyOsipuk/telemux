package server

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/AndreyOsipuk/telemux/internal/store"
)

// UserAdmin — управление юзерами (реализует store.Store). Запись — только на master.
type UserAdmin interface {
	CreateUser(ctx context.Context, username, secret string, exp *time.Time, maxConns *int) (store.User, error)
	DeleteUser(ctx context.Context, username string) (bool, error)
	SetExpiration(ctx context.Context, username string, exp *time.Time) (bool, error)
	SetEnabled(ctx context.Context, username string, enabled bool) (bool, error)
	ListUsersPage(ctx context.Context, f store.UserListFilter, limit, offset int) ([]store.User, int, error)
	ReconcileUsers(ctx context.Context, rows []store.ImportRow, force bool) (store.ReconcileResult, error)
}

// requireMaster: write-операции разрешены только мастеру (PG primary + кворум +
// Patroni-лидер, см. ADR 0002). На не-мастере - 409 not_master с подсказкой
// мастера, а не глухой 500 из read-only БД.
func (s *Server) requireMaster(w http.ResponseWriter, r *http.Request) bool {
	st, err := s.currentRole(r.Context())
	if err != nil {
		writeErr(w, http.StatusServiceUnavailable, err, s.deps.Log)
		return false
	}
	if !st.IsMaster() {
		s.writeNotMaster(w, st)
		return false
	}
	return true
}

// maxUserBody - предел тела создания/продления пользователя.
const maxUserBody = 16 << 10

// listedUser - пользователь в списке панели, без секрета.
type listedUser struct {
	Username     string     `json:"username"`
	ExpirationAt *time.Time `json:"expiration_at"`
	MaxTCPConns  *int       `json:"max_tcp_conns"`
	Enabled      bool       `json:"enabled"`
	CreatedAt    time.Time  `json:"created_at"`
}

func (s *Server) routesUsers() {
	// Список с пагинацией: {data, paging:{total,limit,offset}}; total - с учётом фильтра.
	// Необязательные q (подстрока логина без учёта регистра), status
	// (active|expired|disabled), sort (username|expiration_at|created_at, «-» - по убыванию).
	// Неизвестные status/sort - 400 bad_user_filter.
	s.mux.HandleFunc("GET /api/users", func(w http.ResponseWriter, r *http.Request) {
		limit, offset, err := parsePaging(r)
		if err != nil {
			writeErr(w, http.StatusBadRequest, err, s.deps.Log)
			return
		}
		f, err := parseUserFilter(r)
		if err != nil {
			writeErr(w, http.StatusBadRequest, codedErr("bad_user_filter", err), s.deps.Log)
			return
		}
		users, total, err := s.deps.Users.ListUsersPage(r.Context(), f, limit, offset)
		if err != nil {
			if errors.Is(err, store.ErrBadUserFilter) {
				writeErr(w, http.StatusBadRequest, codedErr("bad_user_filter", err), s.deps.Log)
				return
			}
			s.writeStoreErr(w, err)
			return
		}
		// Секрет - это доступ к прокси: в список панели его не отдаём.
		list := make([]listedUser, len(users))
		for i, u := range users {
			list[i] = listedUser{Username: u.Username, ExpirationAt: u.ExpirationAt, MaxTCPConns: u.MaxTCPConns, Enabled: u.Enabled, CreatedAt: u.CreatedAt}
		}
		writeJSON(w, map[string]any{
			"data":   list,
			"paging": map[string]int{"total": total, "limit": limit, "offset": offset},
		})
	})

	// Создать юзера (master-only). secret генерится, если не задан.
	s.mux.HandleFunc("POST /api/users", func(w http.ResponseWriter, r *http.Request) {
		if !s.requireMaster(w, r) {
			return
		}
		var body struct {
			Username     string     `json:"username"`
			Secret       string     `json:"secret"`
			ExpirationAt *time.Time `json:"expiration_at"`
			MaxTCPConns  *int       `json:"max_tcp_conns"`
		}
		if !s.decodeBody(w, r, maxUserBody, &body, "пользователя ({username, ...})") {
			return
		}
		if body.Username == "" {
			writeErr(w, http.StatusBadRequest, fmt.Errorf("нужен JSON с непустым username"), s.deps.Log)
			return
		}
		u, err := s.deps.Users.CreateUser(r.Context(), body.Username, body.Secret, body.ExpirationAt, body.MaxTCPConns)
		if err != nil {
			if errors.Is(err, store.ErrUserExists) {
				writeErr(w, http.StatusConflict, err, s.deps.Log)
				return
			}
			s.writeStoreErr(w, err)
			return
		}
		s.markDirty() // немедленная синхра на ноды
		writeJSONStatus(w, http.StatusCreated, u)
	})

	// Удалить юзера (master-only).
	s.mux.HandleFunc("DELETE /api/users/{username}", func(w http.ResponseWriter, r *http.Request) {
		if !s.requireMaster(w, r) {
			return
		}
		ok, err := s.deps.Users.DeleteUser(r.Context(), r.PathValue("username"))
		if err != nil {
			s.writeStoreErr(w, err)
			return
		}
		if !ok {
			writeErr(w, http.StatusNotFound, fmt.Errorf("нет такого юзера"), s.deps.Log)
			return
		}
		s.markDirty()
		writeJSON(w, map[string]any{"ok": true})
	})

	// Продлить/снять срок (master-only). {expiration_at: "..."} | null.
	s.mux.HandleFunc("POST /api/users/{username}/renew", func(w http.ResponseWriter, r *http.Request) {
		if !s.requireMaster(w, r) {
			return
		}
		var body struct {
			ExpirationAt *time.Time `json:"expiration_at"`
		}
		if !s.decodeBody(w, r, maxUserBody, &body, "{expiration_at}") {
			return
		}
		ok, err := s.deps.Users.SetExpiration(r.Context(), r.PathValue("username"), body.ExpirationAt)
		if err != nil {
			s.writeStoreErr(w, err)
			return
		}
		if !ok {
			writeErr(w, http.StatusNotFound, fmt.Errorf("нет такого юзера"), s.deps.Log)
			return
		}
		s.markDirty()
		writeJSON(w, map[string]any{"ok": true})
	})

	// Вкл/выкл (master-only).
	for _, p := range []struct {
		path    string
		enabled bool
	}{{"enable", true}, {"disable", false}} {
		enabled := p.enabled
		s.mux.HandleFunc("POST /api/users/{username}/"+p.path, func(w http.ResponseWriter, r *http.Request) {
			if !s.requireMaster(w, r) {
				return
			}
			ok, err := s.deps.Users.SetEnabled(r.Context(), r.PathValue("username"), enabled)
			if err != nil {
				s.writeStoreErr(w, err)
				return
			}
			if !ok {
				writeErr(w, http.StatusNotFound, fmt.Errorf("нет такого юзера"), s.deps.Log)
				return
			}
			s.markDirty()
			writeJSON(w, map[string]any{"ok": true})
		})
	}
}

// maxUserQueryLen - предел длины поиска по логину: длиннее логинов не бывает.
const maxUserQueryLen = 100

// parseUserFilter читает q/status/sort списка пользователей и проверяет их до похода в базу.
func parseUserFilter(r *http.Request) (store.UserListFilter, error) {
	q := r.URL.Query()
	f := store.UserListFilter{
		Q:      strings.TrimSpace(q.Get("q")),
		Status: store.UserStatusFilter(q.Get("status")),
		Sort:   q.Get("sort"),
	}
	if len([]rune(f.Q)) > maxUserQueryLen {
		return f, fmt.Errorf("q - не длиннее %d символов", maxUserQueryLen)
	}
	return f, f.Validate()
}

// Пагинация списков: limit 1..100 (по умолчанию 20, больше 100 - зажимается
// до 100), offset >= 0. Мусор и отрицательные значения - ошибка клиента.
const (
	defaultPageLimit = 20
	maxPageLimit     = 100
)

func parsePaging(r *http.Request) (limit, offset int, err error) {
	limit, offset = defaultPageLimit, 0
	q := r.URL.Query()
	if v := q.Get("limit"); v != "" {
		n, convErr := strconv.Atoi(v)
		if convErr != nil || n < 1 {
			return 0, 0, fmt.Errorf("limit - целое от 1 до %d", maxPageLimit)
		}
		limit = min(n, maxPageLimit)
	}
	if v := q.Get("offset"); v != "" {
		n, convErr := strconv.Atoi(v)
		if convErr != nil || n < 0 {
			return 0, 0, fmt.Errorf("offset - целое не меньше 0")
		}
		offset = n
	}
	return limit, offset, nil
}
