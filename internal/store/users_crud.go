package store

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgx/v5/pgconn"
)

// ErrUserExists — попытка создать юзера с уже занятым username.
var ErrUserExists = errors.New("пользователь с таким username уже существует")

// User — полная строка таблицы users (для CRUD/UI).
type User struct {
	Username     string     `json:"username"`
	Secret       string     `json:"secret"`
	ExpirationAt *time.Time `json:"expiration_at"`
	MaxTCPConns  *int       `json:"max_tcp_conns"`
	Enabled      bool       `json:"enabled"`
	CreatedAt    time.Time  `json:"created_at"`
}

// GenerateSecret — 16 случайных байт в hex (32 симв.) — формат MTProto-секрета telemt.
func GenerateSecret() (string, error) {
	b := make([]byte, 16)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return hex.EncodeToString(b), nil
}

// CreateUser добавляет юзера (только на master/primary). secret пустой → сгенерируется.
func (s *Store) CreateUser(ctx context.Context, username, secret string, exp *time.Time, maxConns *int) (User, error) {
	if username == "" {
		return User{}, fmt.Errorf("username обязателен")
	}
	if secret == "" {
		var err error
		if secret, err = GenerateSecret(); err != nil {
			return User{}, err
		}
	}
	var u User
	err := s.pool.QueryRow(ctx,
		`INSERT INTO users (username, secret, expiration_at, max_tcp_conns, enabled)
		 VALUES ($1, $2, $3, $4, true)
		 RETURNING username, secret, expiration_at, max_tcp_conns, enabled, created_at`,
		username, secret, exp, maxConns).
		Scan(&u.Username, &u.Secret, &u.ExpirationAt, &u.MaxTCPConns, &u.Enabled, &u.CreatedAt)
	if err != nil {
		// 23505 = unique_violation
		if pgErrCode(err) == "23505" {
			return User{}, ErrUserExists
		}
		return User{}, fmt.Errorf("create user: %w", err)
	}
	return u, nil
}

// DeleteUser удаляет юзера. Возвращает false, если такого не было.
func (s *Store) DeleteUser(ctx context.Context, username string) (bool, error) {
	tag, err := s.pool.Exec(ctx, `DELETE FROM users WHERE username = $1`, username)
	if err != nil {
		return false, fmt.Errorf("delete user: %w", err)
	}
	return tag.RowsAffected() == 1, nil
}

// SetExpiration выставляет срок (nil = снять срок). false, если юзера нет.
func (s *Store) SetExpiration(ctx context.Context, username string, exp *time.Time) (bool, error) {
	tag, err := s.pool.Exec(ctx,
		`UPDATE users SET expiration_at = $2, updated_at = now() WHERE username = $1`, username, exp)
	if err != nil {
		return false, fmt.Errorf("set expiration: %w", err)
	}
	return tag.RowsAffected() == 1, nil
}

// SetEnabled включает/выключает юзера. false, если юзера нет.
func (s *Store) SetEnabled(ctx context.Context, username string, enabled bool) (bool, error) {
	tag, err := s.pool.Exec(ctx,
		`UPDATE users SET enabled = $2, updated_at = now() WHERE username = $1`, username, enabled)
	if err != nil {
		return false, fmt.Errorf("set enabled: %w", err)
	}
	return tag.RowsAffected() == 1, nil
}

// UserStatusFilter - фильтр списка по состоянию пользователя. Состояния не
// пересекаются: выключенный - disabled при любом сроке, истёкший - включённый со
// сроком не позже сейчас, активный - включённый бессрочный или со сроком впереди.
type UserStatusFilter string

const (
	UserStatusAny      UserStatusFilter = ""
	UserStatusActive   UserStatusFilter = "active"
	UserStatusExpired  UserStatusFilter = "expired"
	UserStatusDisabled UserStatusFilter = "disabled"
)

// ErrBadUserFilter - неизвестный статус или сортировка в фильтре списка (ошибка клиента, 400).
var ErrBadUserFilter = errors.New("неверный фильтр списка пользователей")

// UserListFilter - необязательные условия списка пользователей.
// Q - подстрока логина без учёта регистра; Sort - поле (username, expiration_at,
// created_at), с "-" впереди - по убыванию; пусто - новые сверху.
type UserListFilter struct {
	Q      string
	Status UserStatusFilter
	Sort   string
}

// userSortColumns - белый список полей сортировки: в SQL попадает только отсюда.
var userSortColumns = map[string]string{
	"username":      "username",
	"expiration_at": "expiration_at",
	"created_at":    "created_at",
}

// userOrderBy строит ORDER BY по полю сортировки; неизвестное поле - ErrBadUserFilter.
// Логин - вторичный ключ, чтобы порядок страниц был устойчивым. Бессрочные
// (expiration_at NULL) по умолчанию PostgreSQL: в конце по возрастанию, в начале по убыванию.
func userOrderBy(sort string) (string, error) {
	if sort == "" {
		return "created_at DESC, username", nil
	}
	dir := "ASC"
	field := sort
	if strings.HasPrefix(sort, "-") {
		dir, field = "DESC", sort[1:]
	}
	col, ok := userSortColumns[field]
	if !ok {
		return "", fmt.Errorf("%w: sort - одно из username, expiration_at, created_at (с «-» - по убыванию), получено %q", ErrBadUserFilter, sort)
	}
	if col == "username" {
		return "username " + dir, nil
	}
	return col + " " + dir + ", username", nil
}

// Validate проверяет статус и сортировку (до похода в базу).
func (f UserListFilter) Validate() error {
	switch f.Status {
	case UserStatusAny, UserStatusActive, UserStatusExpired, UserStatusDisabled:
	default:
		return fmt.Errorf("%w: status - одно из active, expired, disabled, получено %q", ErrBadUserFilter, f.Status)
	}
	_, err := userOrderBy(f.Sort)
	return err
}

// escapeLike экранирует спецсимволы LIKE (\, %, _): поиск идёт по буквальной подстроке.
func escapeLike(s string) string {
	return strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`).Replace(s)
}

// userWhere собирает WHERE по фильтру; значения - только через параметры.
func userWhere(f UserListFilter) (string, []any) {
	var conds []string
	var args []any
	if q := strings.TrimSpace(f.Q); q != "" {
		args = append(args, escapeLike(q))
		conds = append(conds, fmt.Sprintf(`username ILIKE '%%' || $%d::text || '%%' ESCAPE '\'`, len(args)))
	}
	switch f.Status {
	case UserStatusActive:
		conds = append(conds, `enabled AND (expiration_at IS NULL OR expiration_at > now())`)
	case UserStatusExpired:
		conds = append(conds, `enabled AND expiration_at <= now()`)
	case UserStatusDisabled:
		conds = append(conds, `NOT enabled`)
	}
	if len(conds) == 0 {
		return "", args
	}
	return " WHERE " + strings.Join(conds, " AND "), args
}

// ListUsersPage возвращает страницу юзеров по фильтру + общее число с учётом
// фильтра (для UI-пагинатора). limit зажимается в [1,100], offset >= 0
// (правила проекта по list-эндпоинтам). Неверный фильтр - ErrBadUserFilter.
func (s *Store) ListUsersPage(ctx context.Context, f UserListFilter, limit, offset int) ([]User, int, error) {
	if err := f.Validate(); err != nil {
		return nil, 0, err
	}
	if limit <= 0 || limit > 100 {
		limit = 20
	}
	if offset < 0 {
		offset = 0
	}
	order, _ := userOrderBy(f.Sort)
	where, args := userWhere(f)
	var total int
	if err := s.pool.QueryRow(ctx, `SELECT count(*) FROM users`+where, args...).Scan(&total); err != nil {
		return nil, 0, fmt.Errorf("count users: %w", err)
	}
	n := len(args)
	args = append(args, limit, offset)
	rows, err := s.pool.Query(ctx,
		fmt.Sprintf(`SELECT username, secret, expiration_at, max_tcp_conns, enabled, created_at
		   FROM users%s ORDER BY %s LIMIT $%d OFFSET $%d`, where, order, n+1, n+2), args...)
	if err != nil {
		return nil, 0, fmt.Errorf("list users: %w", err)
	}
	defer rows.Close()
	out := make([]User, 0, limit)
	for rows.Next() {
		var u User
		if err := rows.Scan(&u.Username, &u.Secret, &u.ExpirationAt, &u.MaxTCPConns, &u.Enabled, &u.CreatedAt); err != nil {
			return nil, 0, fmt.Errorf("scan user: %w", err)
		}
		out = append(out, u)
	}
	return out, total, rows.Err()
}

// pgErrCode достаёт SQLSTATE из ошибки pgx/pgconn (или "").
func pgErrCode(err error) string {
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) {
		return pgErr.Code
	}
	return ""
}
