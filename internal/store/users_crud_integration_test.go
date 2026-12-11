//go:build integration

package store

import (
	"context"
	"errors"
	"testing"
	"time"
)

func TestIntegration_UserCRUD(t *testing.T) {
	st := setup(t) // Open + миграция + TRUNCATE users
	defer st.Close()
	ctx := context.Background()

	// create (secret сгенерится)
	u, err := st.CreateUser(ctx, "sub_crud", "", nil, intp(8))
	if err != nil {
		t.Fatal(err)
	}
	if len(u.Secret) != 32 || u.Username != "sub_crud" || !u.Enabled {
		t.Fatalf("create вернул кривого юзера: %+v", u)
	}
	// дубль → ErrUserExists
	if _, err := st.CreateUser(ctx, "sub_crud", "", nil, nil); !errors.Is(err, ErrUserExists) {
		t.Fatalf("дубль должен дать ErrUserExists, получили %v", err)
	}

	// в desired (enabled) попадает
	des, _ := st.ListDesired(ctx)
	if len(des) != 1 {
		t.Fatalf("desired ждали 1, получили %d", len(des))
	}

	// disable → из desired исчезает
	if ok, _ := st.SetEnabled(ctx, "sub_crud", false); !ok {
		t.Fatal("SetEnabled")
	}
	if des, _ := st.ListDesired(ctx); len(des) != 0 {
		t.Fatal("disabled не должен быть в desired")
	}

	// renew (срок)
	exp := time.Date(2027, 1, 1, 0, 0, 0, 0, time.UTC)
	if ok, _ := st.SetExpiration(ctx, "sub_crud", &exp); !ok {
		t.Fatal("SetExpiration")
	}

	// list page
	list, total, err := st.ListUsersPage(ctx, UserListFilter{}, 20, 0)
	if err != nil || total != 1 || len(list) != 1 || list[0].ExpirationAt == nil {
		t.Fatalf("ListUsersPage: total=%d len=%d err=%v", total, len(list), err)
	}

	// delete
	if ok, _ := st.DeleteUser(ctx, "sub_crud"); !ok {
		t.Fatal("delete")
	}
	if _, total, _ := st.ListUsersPage(ctx, UserListFilter{}, 20, 0); total != 0 {
		t.Fatal("после delete total=0")
	}
}

// Поиск, фильтр по статусу и сортировка: total - с учётом фильтра, спецсимволы
// LIKE в поиске - буквальные, неверный фильтр - ErrBadUserFilter.
func TestIntegration_UserListFilter(t *testing.T) {
	st := setup(t)
	defer st.Close()
	ctx := context.Background()
	past := time.Now().Add(-48 * time.Hour)
	future := time.Now().Add(48 * time.Hour)
	far := time.Now().Add(480 * time.Hour)
	for _, u := range []struct {
		name string
		exp  *time.Time
		on   bool
	}{
		{"free_1", nil, true},      // активный бессрочный
		{"FREE_0", &future, true},  // активный со сроком
		{"freeX3", &past, true},    // истёкший
		{"paid_1", &far, false},    // выключен (срок не важен)
		{"paid_2", &past, false},   // выключен и истёк - всё равно disabled
		{"50%_off", &future, true}, // спецсимвол % в логине
	} {
		if _, err := st.CreateUser(ctx, u.name, "", u.exp, nil); err != nil {
			t.Fatal(err)
		}
		if !u.on {
			if _, err := st.SetEnabled(ctx, u.name, false); err != nil {
				t.Fatal(err)
			}
		}
	}
	names := func(f UserListFilter, limit, offset int) ([]string, int) {
		t.Helper()
		list, total, err := st.ListUsersPage(ctx, f, limit, offset)
		if err != nil {
			t.Fatalf("%+v: %v", f, err)
		}
		out := make([]string, 0, len(list))
		for _, u := range list {
			out = append(out, u.Username)
		}
		return out, total
	}
	eq := func(name string, got []string, total int, want []string, wantTotal int) {
		t.Helper()
		if total != wantTotal || len(got) != len(want) {
			t.Fatalf("%s: ждали %v (total %d), получили %v (total %d)", name, want, wantTotal, got, total)
		}
		for i := range want {
			if got[i] != want[i] {
				t.Fatalf("%s: ждали %v, получили %v", name, want, got)
			}
		}
	}

	got, total := names(UserListFilter{Q: "free_", Sort: "username"}, 20, 0)
	eq("free_ буквально, без учёта регистра", got, total, []string{"FREE_0", "free_1"}, 2)
	got, total = names(UserListFilter{Q: "%"}, 20, 0)
	eq("% буквально", got, total, []string{"50%_off"}, 1)
	got, total = names(UserListFilter{Status: UserStatusActive, Sort: "username"}, 20, 0)
	eq("active", got, total, []string{"50%_off", "FREE_0", "free_1"}, 3)
	got, total = names(UserListFilter{Status: UserStatusExpired}, 20, 0)
	eq("expired", got, total, []string{"freeX3"}, 1)
	got, total = names(UserListFilter{Status: UserStatusDisabled, Sort: "-username"}, 20, 0)
	eq("disabled", got, total, []string{"paid_2", "paid_1"}, 2)
	got, total = names(UserListFilter{Q: "free", Status: UserStatusActive, Sort: "-username"}, 1, 1)
	eq("страница с фильтром, total - всех подходящих", got, total, []string{"FREE_0"}, 2)
	// Срок по возрастанию: истёкшие раньше, бессрочный - в конце.
	got, total = names(UserListFilter{Sort: "expiration_at"}, 20, 0)
	if total != 6 || got[len(got)-1] != "free_1" || got[0] != "freeX3" && got[0] != "paid_2" {
		t.Fatalf("сортировка по сроку: %v", got)
	}
	got, _ = names(UserListFilter{Sort: "-expiration_at"}, 20, 0)
	if got[0] != "free_1" {
		t.Fatalf("по убыванию срока бессрочный первым: %v", got)
	}
	if _, _, err := st.ListUsersPage(ctx, UserListFilter{Sort: "secret"}, 20, 0); !errors.Is(err, ErrBadUserFilter) {
		t.Fatalf("неверная сортировка: ждали ErrBadUserFilter, получили %v", err)
	}
	if _, _, err := st.ListUsersPage(ctx, UserListFilter{Status: "gone"}, 20, 0); !errors.Is(err, ErrBadUserFilter) {
		t.Fatalf("неверный статус: ждали ErrBadUserFilter, получили %v", err)
	}
}

func intp(i int) *int { return &i }
