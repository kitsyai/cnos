package hosted

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync/atomic"
	"testing"
)

const (
	version = "0123456789abcdef0123456789abcdef"
	rev     = "sha256:" + version + version
	ref     = "kaa://v1/acme/platform/app.db/" + version
	root    = "cnos://v1/acme/platform/example@" + rev
)

func TestReferenceVectors(t *testing.T) {
	var cases struct {
		Valid []struct {
			Ref                           string
			Tenant                        string `json:"tenant_account"`
			Workspace, Container, Version string
		}
		Invalid []string
	}
	b, err := os.ReadFile("testdata/secret-reference-v1.json")
	if err != nil || json.Unmarshal(b, &cases) != nil || len(cases.Valid) == 0 || len(cases.Invalid) == 0 {
		t.Fatal("missing vectors")
	}
	for _, v := range cases.Valid {
		r, err := ParseReference(v.Ref)
		if err != nil || r != (Reference{v.Tenant, v.Workspace, v.Container, v.Version}) {
			t.Fatal("valid reference refused")
		}
	}
	for i, v := range cases.Invalid {
		if _, err := ParseReference(v); err != InvalidRequest {
			t.Fatalf("invalid vector %d", i)
		}
	}
}

func binding(origin, product string) Binding {
	return Binding{Origin: origin, Tenant: "acme", Workspace: "platform", AllowLoopbackHTTP: true, Token: func(context.Context) (string, error) { return product + "_w1_fixture", nil }}
}
func secret() SecretRequest {
	return SecretRequest{SecretContract, "acme", "platform", version, Descriptor{"kaa", "db", ref}}
}
func TestVaultWire(t *testing.T) {
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		if r.Method != "POST" || r.URL.Path != "/v1/containers/app.db/versions/"+version+"/access" || r.Header.Get("Idempotency-Key") != version || r.Header.Get("X-Kaa-Tenant-Account") != "acme" || r.Header.Get("X-Kaa-Workspace") != "platform" || r.Header.Get("Authorization") != "Bearer kaa_w1_fixture" || r.ContentLength != 0 {
			t.Error("wrong access request")
		}
		w.Header().Set("Content-Type", "application/json")
		fmt.Fprint(w, `{"payload_base64":"Zml4dHVyZQ=="}`)
	}))
	defer server.Close()
	v, _ := NewVault("db", binding(server.URL, "kaa"))
	req, _ := json.Marshal(secret())
	if string(v.ReadJSON(context.Background(), req)) != `{"contract":"vault/secret/v1","payload_base64":"Zml4dHVyZQ=="}` {
		t.Fatal("secret wire")
	}
	for _, bad := range []string{
		strings.Replace(string(req), "vault/secret/v1", "vault/secret/v2", 1),
		strings.Replace(string(req), "{", `{"contract":"vault/secret/v1",`, 1),
		strings.Replace(string(req), `"vault":`, `"vault":"db","vault":`, 1),
		strings.Replace(string(req), "app.db", "app%2edb", 1),
		string(req) + "{}", string(req) + strings.Repeat(" ", 16384),
	} {
		if string(v.ReadJSON(context.Background(), []byte(bad))) != string(failure(SecretContract, InvalidRequest)) {
			t.Fatal("bad request")
		}
	}
	for _, change := range []func(*SecretRequest){
		func(s *SecretRequest) { s.Workspace = "other" },
		func(s *SecretRequest) { s.Secret.Vault = "other" },
		func(s *SecretRequest) { s.Secret.Ref = strings.Replace(ref, "acme", "other", 1) },
	} {
		s := secret()
		change(&s)
		if _, err := v.ReadSecret(context.Background(), s); err != Denied {
			t.Fatal("binding mismatch")
		}
	}
	if calls.Load() != 1 {
		t.Fatal("dispatched invalid request")
	}
}

func TestAccessOutcomes(t *testing.T) {
	for _, tc := range []struct {
		status int
		body   string
		want   Error
	}{
		{400, `{"error":"explicit_context_required"}`, InvalidRequest}, {401, "", Denied}, {403, "", Denied}, {404, `{"error":"not_found"}`, NotFound},
		{409, `{"error":"conflict"}`, Conflict}, {409, `{"error":"idempotency_conflict"}`, IdempotencyConflict}, {409, `{"error":"external_effect_uncertain"}`, Uncertain},
		{429, `{"error":"quota_exceeded"}`, QuotaExceeded}, {503, `{"error":"unavailable"}`, Unavailable}, {502, "unexpected", Uncertain}, {307, "", Uncertain},
		{200, `{"payload_base64":"Zg==","extra":1}`, IntegrityFailure},
		{200, `{"payload_base64":"Zh=="}`, IntegrityFailure},
		{200, `{"payload_base64":"Zg==\n"}`, IntegrityFailure},
		{200, `{"payload_base64":"Zg==","payload_base64":"Zg=="}`, IntegrityFailure},
		{200, `{"payload_base64":""}`, IntegrityFailure},
		{200, `{"payload_base64":"` + base64.StdEncoding.EncodeToString(make([]byte, 65537)) + `"}`, IntegrityFailure},
		{200, `{"payload_base64":"/w=="}`, Unsupported},
		{0, "", Uncertain},
	} {
		var calls atomic.Int32
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			calls.Add(1)
			if tc.status == 0 {
				conn, _, _ := w.(http.Hijacker).Hijack()
				conn.Close()
				return
			}
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set("Location", "/unexpected")
			w.WriteHeader(tc.status)
			fmt.Fprint(w, tc.body)
		}))
		c, _ := NewVault("db", binding(server.URL, "kaa"))
		got, err := c.ReadText(context.Background(), secret())
		server.Close()
		if err != tc.want || got != "" || calls.Load() != 1 {
			t.Fatalf("status %d got %v calls %d", tc.status, err, calls.Load())
		}
	}
}

func TestCancellation(t *testing.T) {
	for _, secretRead := range []bool{false, true} {
		ctx, cancel := context.WithCancel(context.Background())
		calls := atomic.Int32{}
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { calls.Add(1); cancel() }))
		cfg, _ := NewConfig(binding(server.URL, "cnosc"))
		v, _ := NewVault("db", binding(server.URL, "kaa"))
		s, _ := Selection(root, "api", "prod", []string{"value.x"})
		if secretRead {
			if _, err := v.ReadSecret(ctx, secret()); err != Uncertain {
				t.Fatal(err)
			}
		} else if _, err := cfg.ReadConfig(ctx, s); err != Cancelled {
			t.Fatal(err)
		}
		if _, err := v.ReadSecret(ctx, secret()); err != Cancelled {
			t.Fatal("before dispatch")
		}
		server.Close()
		cancel()
		if calls.Load() != 1 {
			t.Fatal("retry")
		}
	}
}

func TestOriginAndCredentialIsolation(t *testing.T) {
	for _, origin := range []string{"http://example.com", "https://a@example.com", "https://example.com/path", "https://example.com#fragment", "https://example.com?x=y", "http://localhost"} {
		if _, err := NewConfig(binding(origin, "cnosc")); err == nil {
			t.Fatal("unsafe origin")
		}
	}
	b := binding("http://127.0.0.1", "kaa")
	b.AllowLoopbackHTTP = false
	if _, err := NewVault("db", b); err != Denied {
		t.Fatal("http not explicitly enabled")
	}
	b.AllowLoopbackHTTP = true
	c, _ := NewConfig(b)
	s, _ := Selection(root, "api", "prod", []string{"value.x"})
	if _, err := c.ReadConfig(context.Background(), s); err != Denied {
		t.Fatal("foreign token")
	}
	b.Token = func(context.Context) (string, error) { return "", errors.New("private detail") }
	v, _ := NewVault("db", b)
	if _, err := v.ReadSecret(context.Background(), secret()); err != Unavailable {
		t.Fatal("unsafe callback error")
	}
}
