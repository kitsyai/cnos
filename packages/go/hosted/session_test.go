package hosted

import (
	"context"
	"crypto/x509"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestDeploymentKey(t *testing.T) {
	for _, product := range []string{"Kaa", "CNOSC"} {
		t.Run(product, func(t *testing.T) {
			name := strings.ToLower(product)
			key := name + "_r1_617070." + strings.Repeat("a", 64)
			child := name + "_w1_617070." + strings.Repeat("b", 64)
			var exchanges, reads atomic.Int32
			var refuse, full atomic.Bool
			srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				if r.Method != "POST" || r.Header.Get("X-"+product+"-Workspace") != "platform" || r.Header.Get("X-"+product+"-Tenant-Account") != "acme" {
					t.Error("scope")
				}
				switch r.URL.Path {
				case "/v1/workload/token":
					exchanges.Add(1)
					if full.Load() {
						w.WriteHeader(429)
						return
					}
					if !strings.HasPrefix(r.Header.Get("Authorization"), "Bearer "+name+"_r1_") || r.Header.Get("Idempotency-Key") != "" {
						t.Error("exchange headers")
					}
					if refuse.Load() {
						w.WriteHeader(403)
						return
					}
					fmt.Fprintf(w, `{"token":%q,"expires_in":900}`, child)
				case "/data":
					reads.Add(1)
					if r.Header.Get("Authorization") != "Bearer "+child {
						t.Error("parent sent to data route")
					}
					if refuse.Load() {
						w.WriteHeader(403)
						return
					}
					fmt.Fprint(w, "{}")
				default:
					t.Error("route")
				}
			}))
			defer srv.Close()
			ca := x509.NewCertPool()
			ca.AddCert(srv.Certificate())
			e, err := bind(Binding{Origin: srv.URL, Tenant: "acme", Workspace: "platform", Roots: ca, Token: func(context.Context) (string, error) { return key, nil }}, product)
			if err != nil {
				t.Fatal(err)
			}
			read := func() error { _, err := e.post(context.Background(), "/data", "", nil); return err }
			var wg sync.WaitGroup
			for range 5 {
				wg.Add(1)
				go func() {
					defer wg.Done()
					if read() != nil {
						t.Error("read")
					}
				}()
			}
			wg.Wait()
			if exchanges.Load() != 1 || reads.Load() != 5 {
				t.Fatal("concurrent refresh")
			}
			e.session.refresh = time.Time{}
			if read() != nil || exchanges.Load() != 2 {
				t.Fatal("refresh")
			}
			key = name + "_r1_617070." + strings.Repeat("c", 64)
			if read() != nil || exchanges.Load() != 3 {
				t.Fatal("rotate")
			}
			refuse.Store(true)
			if read() != Denied || reads.Load() != 8 || exchanges.Load() != 3 {
				t.Fatal("retried denied data")
			}
			e.session.refresh = time.Time{}
			if read() != Denied || reads.Load() != 8 || exchanges.Load() != 4 {
				t.Fatal("fallback")
			}
			full.Store(true)
			if read() != QuotaExceeded || reads.Load() != 8 {
				t.Fatal("exchange capacity")
			}
		})
	}
}
