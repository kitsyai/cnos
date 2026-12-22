// Package keyprovider binds explicitly registered key-wrapping drivers.
// It is independent of CNOS secret retrieval, tenant selection and authorization.
package keyprovider

import (
	"context"
	"errors"
	"strings"
	"time"
)

// ErrRefused means no operation occurred. ErrUncertain means an operation
// may have occurred. Never retry an uncertain operation automatically.
var (
	ErrRefused   = errors.New("key operation refused")
	ErrUncertain = errors.New("key operation outcome unknown")
)

// Binding is a trusted snapshot. CredentialFile is a path, never a token.
// Context must bind the exact immutable version to the caller's associated
// data using its durable envelope format, including for historical reads.
type Binding struct {
	Provider, ActiveVersion, CredentialFile string
	HistoricalVersions                      []string
	Context                                 func(version string, associatedData []byte) ([]byte, error)
}

// Driver operates on 32-byte data keys, never application payloads. It must
// authenticate the supplied context, honor cancellation and use the pinned
// version for writes. Drivers transfer ownership of returned buffers and
// must not retain their inputs. Only definite non-effects may return ErrRefused.
type Driver interface {
	Wrap(ctx context.Context, key, boundContext []byte) ([]byte, error)
	Unwrap(ctx context.Context, wrapped []byte, version string, boundContext []byte) ([]byte, error)
}

// Factory constructs an isolated driver without any provider discovery.
type Factory struct {
	Name string
	Open func(Binding) (Driver, error)
}

// Registry is immutable after construction. There is no default provider.
type Registry struct{ factories map[string]Factory }

// NewRegistry rejects empty, incomplete and duplicate registrations.
func NewRegistry(factories ...Factory) (*Registry, error) {
	r := &Registry{factories: make(map[string]Factory)}
	if len(factories) == 0 {
		return nil, ErrRefused
	}
	for _, f := range factories {
		if !valid(f.Name) || f.Open == nil || r.factories[f.Name].Open != nil {
			return nil, ErrRefused
		}
		r.factories[f.Name] = f
	}
	return r, nil
}

func valid(s string) bool {
	return len(s) > 0 && len(s) <= 512 && !strings.ContainsAny(s, " \x00\t\r\n")
}

// Provider is an immutable, version-bound handle. The caller controls its
// lifetime and must authorize each operation independently.
type Provider struct {
	driver   Driver
	active   string
	versions map[string]bool
	bind     func(string, []byte) ([]byte, error)
}

// Open validates the selected driver and version set before constructing it.
func (r *Registry) Open(b Binding) (*Provider, error) {
	if r == nil || b.Context == nil || !valid(b.ActiveVersion) || len(b.HistoricalVersions) > 127 {
		return nil, ErrRefused
	}
	f, ok := r.factories[b.Provider]
	if !ok {
		return nil, ErrRefused
	}
	versions := map[string]bool{b.ActiveVersion: true}
	b.HistoricalVersions = append([]string(nil), b.HistoricalVersions...)
	for _, v := range b.HistoricalVersions {
		if !valid(v) || versions[v] {
			return nil, ErrRefused
		}
		versions[v] = true
	}
	d, err := f.Open(b)
	if err != nil || d == nil {
		return nil, ErrRefused
	}
	return &Provider{driver: d, active: b.ActiveVersion, versions: versions, bind: b.Context}, nil
}

// Wrap performs one operation and returns the pinned version only on success.
func (p *Provider) Wrap(ctx context.Context, key, aad []byte) ([]byte, string, error) {
	if p == nil || len(key) != 32 {
		return nil, "", ErrRefused
	}
	out, err := p.run(ctx, key, p.active, aad, true)
	if err != nil {
		return nil, "", err
	}
	return out, p.active, nil
}

// Unwrap accepts only the active or explicitly allowed historical versions.
// The caller is responsible for clearing the successful plaintext output.
func (p *Provider) Unwrap(ctx context.Context, wrapped []byte, version string, aad []byte) ([]byte, error) {
	if len(wrapped) == 0 || len(wrapped) > 65536 {
		return nil, ErrRefused
	}
	return p.run(ctx, wrapped, version, aad, false)
}

func (p *Provider) run(ctx context.Context, input []byte, version string, aad []byte, encrypt bool) ([]byte, error) {
	if p == nil || ctx.Err() != nil || !p.versions[version] || len(aad) == 0 || len(aad) > 16384 {
		return nil, ErrRefused
	}
	bound, err := p.bind(version, aad)
	if err != nil || len(bound) == 0 || len(bound) > 32768 || ctx.Err() != nil {
		return nil, ErrRefused
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	data := append([]byte(nil), input...)
	defer clear(data)
	var out []byte
	if encrypt {
		out, err = p.driver.Wrap(ctx, data, bound)
	} else {
		out, err = p.driver.Unwrap(ctx, data, version, bound)
	}
	defer clear(out)
	if ctx.Err() != nil {
		return nil, ErrUncertain
	}
	if err == ErrRefused {
		return nil, ErrRefused
	}
	if err != nil || len(out) == 0 || len(out) > 65536 || (!encrypt && len(out) != 32) {
		return nil, ErrUncertain
	}
	return append([]byte(nil), out...), nil
}
