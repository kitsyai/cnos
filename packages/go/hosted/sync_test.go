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
	"time"
)

func optionsForTest() AgentOptions {
	return AgentOptions{WorkloadID: "app", Environment: "blue", Keys: []string{"fast"}, Config: &ChannelSelection{"shop", "api", "prod", []string{"value.port", "value.empty"}}}
}

const goodFlags = `[{"key":"fast","enabled":false,"generation":2}]`
const delivery = `"workload_id":"app","environment":"blue","generation":3,"flags":` + goodFlags + `,"config":{"repository":"shop","authoring_workspace":"api","profile":"prod","channel_generation":4,"revision":"` + rev + `","values":{"value.port":9443,"value.empty":null}}`

func TestSync(t *testing.T) {
	var denied, malformed, conflict atomic.Bool
	var acks atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "POST" || r.Header.Get("Authorization") != "Bearer cnosc_w1_fixture" || r.Header.Get("X-CNOSC-Workspace") != "platform" {
			t.Error("binding")
		}
		w.Header().Set("Content-Type", "application/json")
		if denied.Load() {
			w.WriteHeader(403)
			return
		}
		var q pullRequest
		if json.NewDecoder(r.Body).Decode(&q) != nil || q.Environment != "blue" || len(q.Keys) != 1 || q.Keys[0] != "fast" {
			t.Error("selection")
		}
		switch r.URL.Path {
		case "/v1/flags/evaluate":
			fmt.Fprint(w, goodFlags)
		case "/v1/agents/pull":
			if q.Config == nil || q.Config.Keys[0] != "value.port" {
				t.Error("configuration")
			}
			body := `{"receipt":"` + version + `",` + delivery + `}`
			if malformed.Load() {
				body = strings.Replace(body, "value.port", "secret.db", 1)
			}
			fmt.Fprint(w, body)
		case "/v1/agents/ack":
			if q.Receipt != version || q.Config == nil {
				t.Error("ack")
			}
			acks.Add(1)
			if conflict.Load() {
				w.WriteHeader(409)
				fmt.Fprint(w, `{"error":"conflict"}`)
				return
			}
			fmt.Fprint(w, `{"acknowledged":true}`)
		default:
			t.Error("unexpected request")
		}
	}))
	defer server.Close()
	c, _ := NewConfig(binding(server.URL, "cnosc"))
	ctx := context.Background()
	if got, err := c.Flag(ctx, "blue", "fast"); got || err != nil {
		t.Fatal(got, err)
	}
	o := optionsForTest()
	a, err := c.NewAgent(o)
	if err != nil {
		t.Fatal(err)
	}
	o.Config.Keys[0] = "secret.db"
	o.Keys[0] = "other"
	s, err := a.Sync(ctx)
	if err != nil || s.Config.Values["value.port"] != int64(9443) || acks.Load() != 1 {
		t.Fatal(err)
	}
	s.Config.Values["value.port"] = false
	s.Flags[0].Enabled = true
	if copy, err := a.Current(); err != nil || copy.Flags[0].Enabled || copy.Config.Values["value.port"] != int64(9443) {
		t.Fatal("mutable snapshot")
	}
	malformed.Store(true)
	if _, err := a.Sync(ctx); err != IntegrityFailure || acks.Load() != 1 {
		t.Fatal(err)
	}
	if _, err := a.Current(); err != Unavailable {
		t.Fatal(err)
	}
	malformed.Store(false)
	conflict.Store(true)
	if _, err := a.Sync(ctx); err != Conflict {
		t.Fatal(err)
	}
	conflict.Store(false)
	stop, cancel := context.WithCancel(ctx)
	defer cancel()
	if err := a.Run(stop, func(err error) {
		if _, err := a.Sync(ctx); err != Conflict {
			t.Error("manual sync during Run", err)
		}
		if err := a.Run(ctx, nil); err != Conflict {
			t.Error("second Run", err)
		}
		cancel()
		if err != nil {
			t.Error(err)
		}
	}); err != Cancelled {
		t.Fatal(err)
	}
	if _, err := a.Current(); err != Unavailable {
		t.Fatal("not cleared")
	}
	denied.Store(true)
	if _, err := a.Sync(ctx); err != Denied {
		t.Fatal(err)
	}
	if _, err := c.EvaluateFlags(ctx, "blue", []string{"fast", "fast"}); err != InvalidRequest {
		t.Fatal(err)
	}
	if _, err := c.NewAgent(o); err != InvalidRequest {
		t.Fatal(err)
	}
}

func TestNativeSnapshot(t *testing.T) {
	o := optionsForTest()
	build := func(expiry time.Time) string {
		return `{"format":"cnosc/sync/v1","tenant_account":"acme","workspace":"platform","expires_at":"` + expiry.UTC().Format(time.RFC3339Nano) + `",` + delivery + `}`
	}
	raw := build(time.Now().Add(30 * time.Second))
	parse := func(s string) error { _, err := ParseSnapshot([]byte(s), "acme", "platform", o); return err }
	if err := parse(raw); err != nil {
		t.Fatal(err)
	}
	for _, item := range [][2]string{{"blue", "red"}, {"platform", "another"}, {"shop", "other"}, {"9443", "1.5"}, {"9443", "1e0"}, {"9443", `2,"value.port":3`}, {`"enabled":false,`, ""}, {"value.port", "secret.password"}, {"false", "null"}} {
		if parse(strings.Replace(raw, item[0], item[1], 1)) == nil {
			t.Fatal("malformed snapshot accepted")
		}
	}
	if parse(build(time.Now())) != Unavailable || parse(build(time.Now().Add(2*time.Minute))) != IntegrityFailure {
		t.Fatal("lease")
	}
}

func TestNativeSingleSelection(t *testing.T) {
	o := optionsForTest()
	base := `{"tenant_account":"acme","workspace":"platform","expires_at":"` + time.Now().Add(30*time.Second).UTC().Format(time.RFC3339Nano) + `",`
	flags := base + `"format":"cnosc/flags/v1","workload_id":"app","environment":"blue","generation":1,"flags":` + goodFlags + `}`
	only := base + `"format":"cnosc/sync/v1",` + strings.Replace(delivery, goodFlags, "[]", 1) + `}`
	o.Keys = nil
	if s, err := ParseSnapshot([]byte(only), "acme", "platform", o); err != nil || len(s.Flags) != 0 || s.Config.Values["value.port"] != int64(9443) {
		t.Fatal(err)
	}
	o.Keys = []string{"fast"}
	o.Config = nil
	if s, err := ParseSnapshot([]byte(flags), "acme", "platform", o); err != nil || s.Config != nil || len(s.Flags) != 1 {
		t.Fatal(err)
	}
}

func TestCancelDuringSync(t *testing.T) {
	entered := make(chan struct{})
	b := binding("http://127.0.0.1:18081", "cnosc")
	b.Token = func(ctx context.Context) (string, error) {
		close(entered)
		<-ctx.Done()
		return "", ctx.Err()
	}
	c, err := NewConfig(b)
	if err != nil {
		t.Fatal(err)
	}
	a, err := c.NewAgent(optionsForTest())
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	done := make(chan error, 1)
	go func() { _, err := a.Sync(ctx); done <- err }()
	select {
	case <-entered:
	case <-ctx.Done():
		t.Fatal("no request")
	}
	if err := a.Run(ctx, nil); err != Conflict {
		t.Fatal(err)
	}
	cancel()
	if err := <-done; err != Cancelled {
		t.Fatal(err)
	}
	if _, err := a.Current(); err != Unavailable {
		t.Fatal(err)
	}
}
