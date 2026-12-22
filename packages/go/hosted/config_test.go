package hosted

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
)

func TestConfigBoundary(t *testing.T) {
	const response = `{"contract":"config/cnos/v1","revision":"` + rev + `","values":{"value.a":null,"value.b":9007199254740991},"secret_refs":{"secret.x":{"provider":"kaa","vault":"db","ref":"` + ref + `"}}}`
	s, _ := Selection(root, "api", "prod", []string{"value.a", "value.b", "secret.x"})
	raw, _ := json.Marshal(s)
	var reply atomic.Value
	reply.Store(response)
	var count atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		count.Add(1)
		if r.URL.Path != "/v1/config/read" || r.Method != "POST" || r.Header.Get("X-CNOSC-Workspace") != "platform" || r.Header.Get("Authorization") != "Bearer cnosc_w1_fixture" {
			t.Error("bad request")
		}
		w.Header().Set("Content-Type", "application/json")
		fmt.Fprint(w, reply.Load().(string))
	}))
	defer server.Close()
	c, _ := NewConfig(binding(server.URL, "cnosc"))
	ctx := context.Background()
	if string(c.ReadJSON(ctx, raw)) != response {
		t.Fatal("neutral round trip")
	}
	for _, bad := range []string{
		strings.Replace(string(raw), `"profile"`, `"Profile"`, 1),
		strings.Replace(string(raw), `"keys"`, `"keys":[],"keys"`, 1),
		strings.Replace(string(raw), "value.a", "value.b", 1),
		strings.Replace(string(raw), "value.a", "public.a", 1),
		strings.Replace(string(raw), "prod", `\ud800`, 1),
		string(raw) + string([]byte{0xff}),
	} {
		if string(c.ReadJSON(ctx, []byte(bad))) != string(failure(ConfigContract, InvalidRequest)) {
			t.Fatal("request shape")
		}
	}
	if count.Load() != 1 {
		t.Fatal("bad input dispatched")
	}
	for _, bad := range []string{
		response + "{}", strings.Replace(response, rev, "other", 1),
		strings.Replace(response, "secret.x", "secret.y", 1),
		strings.Replace(response, "value.a", "value.b", 1),
		strings.Replace(response, "null", `null,"value.hidden":true`, 1),
		strings.Replace(response, "null", `null,"value.\u0061":true`, 1),
		strings.Replace(response, `"provider"`, `"auth":{},"provider"`, 1),
		strings.Replace(response, "app.db", "app%2edb", 1),
		strings.Replace(response, "null", `"\udc00"`, 1),
		strings.Replace(response, "null", "[]", 1),
		strings.Replace(response, "null", "0.1", 1),
		strings.Replace(response, "null", "9007199254740992", 1),
		strings.Replace(response, "null", `"`+strings.Repeat("a", 1<<20)+`"`, 1),
	} {
		reply.Store(bad)
		out, err := c.ReadConfig(ctx, s)
		if err != IntegrityFailure || out.Values != nil || out.SecretRefs != nil {
			t.Fatal("unsafe config response")
		}
	}
	reply.Store(strings.Replace(response, "null", `"\ud83d\udc4d"`, 1))
	if got, err := c.ReadConfig(ctx, s); err != nil || got.Values["value.a"] != "👍" {
		t.Fatal("valid surrogate pair")
	}
}

func TestPinnedSelection(t *testing.T) {
	for _, selector := range []string{
		"cnos://example.org/acme/platform/example@" + rev,
		strings.Replace(root, "example", "..", 1),
		strings.Replace(root, "platform", "GLOBAL", 1),
		strings.Replace(root, rev, "main", 1),
		root + "?origin=elsewhere", root + "#tag", root + "/", root + "\n",
	} {
		if _, err := Selection(selector, "api", "prod", []string{"value.x"}); err != InvalidRequest {
			t.Fatal("noncanonical selector")
		}
	}
}
