package keyprovider

import (
	"bytes"
	"context"
	"errors"
	"testing"
)

type stub struct {
	calls        int
	last, output []byte
	fail         error
}

func (d *stub) Wrap(_ context.Context, k, a []byte) ([]byte, error) {
	d.calls++
	d.last = k
	d.output = bytes.Clone(a)
	return d.output, d.fail
}
func (d *stub) Unwrap(ctx context.Context, k []byte, v string, a []byte) ([]byte, error) {
	return d.Wrap(ctx, k, a)
}
func TestBinding(t *testing.T) {
	ctx := context.Background()
	d := &stub{}
	f := Factory{"mock", func(Binding) (Driver, error) { return d, nil }}
	for _, fs := range [][]Factory{nil, {f, f}, {{Name: "bad"}}, {{" ", f.Open}}} {
		if _, err := NewRegistry(fs...); err != ErrRefused {
			t.Fatal("registration")
		}
	}
	r, err := NewRegistry(f)
	if err != nil {
		t.Fatal(err)
	}
	b := Binding{Provider: "mock", ActiveVersion: "v2", HistoricalVersions: []string{"v1"}, Context: func(v string, a []byte) ([]byte, error) { return append([]byte(v), a...), nil }}
	p, err := r.Open(b)
	if err != nil {
		t.Fatal(err)
	}
	b.HistoricalVersions[0] = "v3"
	b.ActiveVersion = "v3"
	if _, err = r.Open(b); err != ErrRefused {
		t.Fatal("duplicate")
	}
	b.Provider = "missing"
	b.HistoricalVersions = nil
	if _, err = r.Open(b); err != ErrRefused {
		t.Fatal("fallback")
	}
	key := bytes.Repeat([]byte{1}, 32)
	aad := bytes.Repeat([]byte{2}, 30)
	if _, err = p.Unwrap(ctx, key, "v3", aad); err != ErrRefused || d.calls != 0 {
		t.Fatal("mutated binding")
	}
	got, v, err := p.Wrap(ctx, key, aad)
	if err != nil || v != "v2" || string(got[:2]) != "v2" || key[0] != 1 || !bytes.Equal(d.last, make([]byte, 32)) || !bytes.Equal(d.output, make([]byte, 32)) {
		t.Fatal("ownership")
	}
	got, err = p.Unwrap(ctx, key, "v1", aad)
	if err != nil || string(got[:2]) != "v1" {
		t.Fatal("historical binding")
	}
	d.fail = errors.New("sensitive")
	if got, v, err = p.Wrap(ctx, key, aad); got != nil || v != "" || err != ErrUncertain || d.calls != 3 {
		t.Fatal("failure disclosure or retry")
	}
}
