// Package hosted implements the dedicated config/cnos/v1 and vault/secret/v1
// clients. Each operation makes one direct request with fresh credentials.
package hosted

import (
	"context"
	"crypto/rand"
	"crypto/x509"
	"encoding/hex"
	"regexp"
	"strings"
)

const (
	ConfigContract = "config/cnos/v1"
	SecretContract = "vault/secret/v1"
)

// Error is a fixed, selector-free public failure code.
type Error string

func (e Error) Error() string { return string(e) }

const (
	InvalidRequest      Error = "invalid_request"
	Denied              Error = "denied"
	NotFound            Error = "not_found"
	Conflict            Error = "conflict"
	IdempotencyConflict Error = "idempotency_conflict"
	Uncertain           Error = "external_effect_uncertain"
	QuotaExceeded       Error = "quota_exceeded"
	IntegrityFailure    Error = "integrity_failure"
	Unsupported         Error = "unsupported"
	Cancelled           Error = "cancelled"
	Unavailable         Error = "unavailable"
)

// Binding is trusted deployment input. Token returns the raw bearer, without
// the scheme, and can rotate independently of the client. Nil roots use the OS.
type Binding struct {
	Origin, Tenant, Workspace string
	Token                     func(context.Context) (string, error)
	Roots                     *x509.CertPool
	AllowLoopbackHTTP         bool
}

// ConfigRequest names a complete pinned selection.
type ConfigRequest struct {
	Contract           string   `json:"contract"`
	Tenant             string   `json:"tenant_account"`
	Workspace          string   `json:"workspace"`
	Repository         string   `json:"repository"`
	Revision           string   `json:"revision"`
	AuthoringWorkspace string   `json:"authoring_workspace"`
	Profile            string   `json:"profile"`
	Keys               []string `json:"keys"`
}

// Descriptor contains an opaque locator and no credential.
type Descriptor struct {
	Provider string `json:"provider"`
	Vault    string `json:"vault"`
	Ref      string `json:"ref"`
}

// ConfigResult uses qualified keys. Integers are int64 and null is present.
type ConfigResult struct {
	Contract   string                `json:"contract"`
	Revision   string                `json:"revision"`
	Values     map[string]any        `json:"values"`
	SecretRefs map[string]Descriptor `json:"secret_refs"`
}

// SecretRequest identifies one intentional access. Preserve AccessID for
// explicit retries of this operation, including after a lost response.
type SecretRequest struct {
	Contract  string     `json:"contract"`
	Tenant    string     `json:"tenant_account"`
	Workspace string     `json:"workspace"`
	AccessID  string     `json:"access_id"`
	Secret    Descriptor `json:"secret"`
}

// Reference contains the exact raw Kaa v1 components.
type Reference struct{ Tenant, Workspace, Container, Version string }

var (
	id       = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$`)
	name     = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$`)
	opaque   = regexp.MustCompile(`^[0-9a-f]{32}$`)
	revision = regexp.MustCompile(`^sha256:[0-9a-f]{64}$`)
	key      = regexp.MustCompile(`^(value|secret)(\.[a-zA-Z0-9_-]+)+$`)
)

func validID(s string) bool {
	switch strings.ToLower(s) {
	case "default", "reserved", "system", "root", "admin", "public", "global", "none", "null", "undefined", "unknown", "anonymous", "all", "host", "nil", "00000000-0000-0000-0000-000000000000":
		return false
	}
	return id.MatchString(s)
}

// ParseReference never invokes a URL parser or normalizes a selector.
func ParseReference(raw string) (Reference, error) {
	const prefix = "kaa://v1/"
	if len(raw) > 428 || !strings.HasPrefix(raw, prefix) {
		return Reference{}, InvalidRequest
	}
	p := strings.Split(raw[len(prefix):], "/")
	if len(p) != 4 || !validID(p[0]) || !validID(p[1]) || !validID(p[2]) || !opaque.MatchString(p[3]) {
		return Reference{}, InvalidRequest
	}
	return Reference{p[0], p[1], p[2], p[3]}, nil
}

// NewAccessID returns a fresh identity for one intentional read.
func NewAccessID() (string, error) {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", Unavailable
	}
	return hex.EncodeToString(b[:]), nil
}

// Selection parses the Go SDK's pinned cnos://v1 selector. No component
// of this URI chooses an origin or a credential.
func Selection(root, workspace, profile string, keys []string) (ConfigRequest, error) {
	const prefix = "cnos://v1/"
	if !strings.HasPrefix(root, prefix) || len(root) > 512 {
		return ConfigRequest{}, InvalidRequest
	}
	target, rev, _ := strings.Cut(root[len(prefix):], "@")
	parts := strings.Split(target, "/")
	if len(parts) != 3 {
		return ConfigRequest{}, InvalidRequest
	}
	s := ConfigRequest{ConfigContract, parts[0], parts[1], parts[2], rev, workspace, profile, append([]string(nil), keys...)}
	if !s.valid() {
		return ConfigRequest{}, InvalidRequest
	}
	return s, nil
}

func (s ConfigRequest) valid() bool {
	if s.Contract != ConfigContract || !validID(s.Tenant) || !validID(s.Workspace) || !validID(s.Repository) || !revision.MatchString(s.Revision) || !name.MatchString(s.AuthoringWorkspace) || !name.MatchString(s.Profile) || len(s.Keys) < 1 || len(s.Keys) > 64 {
		return false
	}
	seen := map[string]bool{}
	for _, k := range s.Keys {
		if seen[k] || len(k) > 256 || !key.MatchString(k) {
			return false
		}
		seen[k] = true
	}
	return true
}
