package gcpkms

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"hash/crc32"
	"io"
	"net/http"
	"os"
	"strings"
	"testing"

	"github.com/kitsyai/cnos/packages/go/keyprovider"
)

type harness struct {
	*keyprovider.Provider
	tokenFile string
	transport http.RoundTripper
}

func bind(ref string, a []byte) ([]byte, error) { return append([]byte(ref+":"), a...), nil }
func connect(active, old, path string) (*harness, error) {
	h := &harness{tokenFile: path}
	f := Factory()
	f.Open = func(b keyprovider.Binding) (keyprovider.Driver, error) {
		d, err := open(b)
		if err != nil {
			return nil, err
		}
		d.(*driver).transport = round(func(r *http.Request) (*http.Response, error) { return h.transport.RoundTrip(r) })
		return d, nil
	}
	reg, err := keyprovider.NewRegistry(f)
	if err != nil {
		return nil, err
	}
	h.Provider, err = reg.Open(keyprovider.Binding{Provider: Adapter, ActiveVersion: active, HistoricalVersions: []string{old}, CredentialFile: path, Context: bind})
	return h, err
}

const parent = "projects/sample/locations/global/keyRings/r/cryptoKeys/k"
const active = parent + "/cryptoKeyVersions/2"
const old = parent + "/cryptoKeyVersions/1"

type round func(*http.Request) (*http.Response, error)

func (f round) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func reply(code int, s string) (*http.Response, error) {
	return &http.Response{StatusCode: code, Body: io.NopCloser(strings.NewReader(s))}, nil
}

func fixture(t *testing.T) *harness {
	t.Helper()
	path := t.TempDir() + "/token"
	if err := os.WriteFile(path, []byte("first\n"), 0600); err != nil {
		t.Fatal(err)
	}
	k, err := connect(active, old, path)
	if err != nil {
		t.Fatal(err)
	}
	return k
}

func checksum(data []byte) string {
	return decimal(crc32.Checksum(data, crc32.MakeTable(crc32.Castagnoli)))
}

func TestProviderProtocol(t *testing.T) {
	k := fixture(t)
	ctx := context.Background()
	calls := 0
	var key []byte
	wrapped := []byte("wrapped")
	k.transport = round(func(r *http.Request) (*http.Response, error) {
		calls++
		if r.Method != "POST" {
			t.Fatal("method")
		}
		if _, ok := r.Context().Deadline(); !ok {
			t.Fatal("deadline")
		}
		var in struct {
			Plaintext, Ciphertext, AdditionalAuthenticatedData                   []byte
			PlaintextCrc32c, CiphertextCrc32c, AdditionalAuthenticatedDataCrc32c string
		}
		if err := json.NewDecoder(r.Body).Decode(&in); err != nil {
			t.Fatal(err)
		}
		ref := active
		if calls == 3 {
			ref = old
		}
		a, _ := bind(ref, []byte("probe"))
		if !bytes.Equal(a, in.AdditionalAuthenticatedData) || in.AdditionalAuthenticatedDataCrc32c != checksum(a) {
			t.Fatal("AAD")
		}
		var out map[string]any
		if calls == 1 {
			if r.URL.String() != endpoint+active+":encrypt" || r.Header.Get("Authorization") != "Bearer first" || len(in.Plaintext) != 32 || checksum(in.Plaintext) != in.PlaintextCrc32c {
				t.Fatal("wrap")
			}
			key = in.Plaintext
			if err := os.WriteFile(k.tokenFile, []byte("second"), 0600); err != nil {
				t.Fatal(err)
			}
			out = map[string]any{"name": active, "verifiedPlaintextCrc32c": true, "verifiedAdditionalAuthenticatedDataCrc32c": true, "ciphertext": wrapped, "ciphertextCrc32c": checksum(wrapped)}
		} else {
			if r.URL.String() != endpoint+parent+":decrypt" || r.Header.Get("Authorization") != "Bearer second" || !bytes.Equal(in.Ciphertext, wrapped) || checksum(wrapped) != in.CiphertextCrc32c {
				t.Fatal("unwrap")
			}
			out = map[string]any{"plaintext": key, "plaintextCrc32c": checksum(key)}
		}
		b, _ := json.Marshal(out)
		return reply(200, string(b))
	})
	data := bytes.Repeat([]byte{1}, 32)
	w, v, err := k.Wrap(ctx, data, []byte("probe"))
	if err != nil || v != active {
		t.Fatal("wrap")
	}
	got, err := k.Unwrap(ctx, w, v, []byte("probe"))
	if err != nil || !bytes.Equal(got, data) || calls != 2 {
		t.Fatal("read")
	}
	if _, err := k.Unwrap(ctx, wrapped, old, []byte("probe")); err != nil || calls != 3 {
		t.Fatal("historical read")
	}
}

func TestRefuseBeforeDispatch(t *testing.T) {
	k := fixture(t)
	k.transport = round(func(*http.Request) (*http.Response, error) { t.Fatal("unexpected dispatch"); return nil, nil })
	ctx := context.Background()
	for _, ref := range []string{active, old + "?x", strings.Replace(old, "/k/", "/other/", 1)} {
		if _, err := connect(active, ref, k.tokenFile); err == nil {
			t.Fatal("bad history")
		}
	}
	if _, err := k.Unwrap(ctx, []byte("x"), old+"0", []byte("ctx")); err == nil {
		t.Fatal("unknown key")
	}
	cancelled, cancel := context.WithCancel(ctx)
	cancel()
	if _, _, err := k.Wrap(cancelled, make([]byte, 32), []byte("ctx")); err != keyprovider.ErrRefused {
		t.Fatal("cancel")
	}
	os.Chmod(k.tokenFile, 0644)
	if _, _, err := k.Wrap(ctx, make([]byte, 32), []byte("ctx")); err != keyprovider.ErrRefused {
		t.Fatal("unsafe token")
	}
}

func TestProviderFailures(t *testing.T) {
	k := fixture(t)
	ctx := context.Background()
	for _, tc := range []struct {
		code int
		body string
		want error
	}{
		{0, "", keyprovider.ErrUncertain}, {307, "", keyprovider.ErrUncertain}, {403, "private", keyprovider.ErrRefused}, {503, "private", keyprovider.ErrUncertain}, {200, "{", keyprovider.ErrUncertain}, {200, strings.Repeat("x", limit+1), keyprovider.ErrUncertain},
		{200, `{"plaintext":"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=","plaintextCrc32c":"1"}`, keyprovider.ErrUncertain},
	} {
		calls := 0
		k.transport = round(func(*http.Request) (*http.Response, error) {
			calls++
			if tc.code == 0 {
				return nil, errors.New("private")
			}
			return reply(tc.code, tc.body)
		})
		b, err := k.Unwrap(ctx, []byte("wrapped"), active, []byte("ctx"))
		if err != tc.want || b != nil || calls != 1 {
			t.Fatal("failure classification", tc.code)
		}
	}
	for _, field := range []string{"name", "verifiedPlaintextCrc32c", "verifiedAdditionalAuthenticatedDataCrc32c", "ciphertextCrc32c", "ciphertext"} {
		out := map[string]any{"name": active, "verifiedPlaintextCrc32c": true, "verifiedAdditionalAuthenticatedDataCrc32c": true, "ciphertext": []byte("wrapped"), "ciphertextCrc32c": checksum([]byte("wrapped"))}
		delete(out, field)
		raw, _ := json.Marshal(out)
		k.transport = round(func(*http.Request) (*http.Response, error) { return reply(200, string(raw)) })
		if b, _, err := k.Wrap(ctx, make([]byte, 32), []byte("ctx")); err != keyprovider.ErrUncertain || b != nil {
			t.Fatal(field)
		}
	}
}
