package store

import (
	"errors"
	"testing"
)

func TestUserOrderBy(t *testing.T) {
	for _, c := range []struct{ sort, want string }{
		{"", "created_at DESC, username"},
		{"username", "username ASC"},
		{"-username", "username DESC"},
		{"expiration_at", "expiration_at ASC, username"},
		{"-created_at", "created_at DESC, username"},
	} {
		got, err := userOrderBy(c.sort)
		if err != nil || got != c.want {
			t.Fatalf("%q: ждали %q, получили %q, %v", c.sort, c.want, got, err)
		}
	}
	for _, bad := range []string{"secret", "-", "--username", "username desc", "created_at;DROP TABLE users"} {
		if _, err := userOrderBy(bad); !errors.Is(err, ErrBadUserFilter) {
			t.Fatalf("%q: ждали ErrBadUserFilter, получили %v", bad, err)
		}
	}
}

func TestUserListFilterValidate(t *testing.T) {
	for _, st := range []UserStatusFilter{UserStatusAny, UserStatusActive, UserStatusExpired, UserStatusDisabled} {
		if err := (UserListFilter{Status: st}).Validate(); err != nil {
			t.Fatalf("%q: %v", st, err)
		}
	}
	if err := (UserListFilter{Status: "free"}).Validate(); !errors.Is(err, ErrBadUserFilter) {
		t.Fatalf("неизвестный статус: ждали ErrBadUserFilter, получили %v", err)
	}
}

func TestEscapeLike(t *testing.T) {
	for in, want := range map[string]string{
		"free_":  `free\_`,
		"50%":    `50\%`,
		`a\b`:    `a\\b`,
		"обычно": "обычно",
	} {
		if got := escapeLike(in); got != want {
			t.Fatalf("%q: ждали %q, получили %q", in, want, got)
		}
	}
}

func TestUserWhere(t *testing.T) {
	where, args := userWhere(UserListFilter{Q: "  ", Status: UserStatusAny})
	if where != "" || len(args) != 0 {
		t.Fatalf("пустой фильтр: ждали без WHERE, получили %q %v", where, args)
	}
	where, args = userWhere(UserListFilter{Q: "fr_ee", Status: UserStatusDisabled})
	if len(args) != 1 || args[0] != `fr\_ee` {
		t.Fatalf("параметр поиска: %v", args)
	}
	want := ` WHERE username ILIKE '%' || $1::text || '%' ESCAPE '\' AND NOT enabled`
	if where != want {
		t.Fatalf("WHERE:\n ждали %s\n получили %s", want, where)
	}
}
