package hosted

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"strings"
	"unicode/utf8"
)

// ConfigClient reads only authorized selections from a single CNOSC binding.
type ConfigClient struct{ e endpoint }

// NewConfig creates a CNOSC client without contacting the service.
func NewConfig(b Binding) (*ConfigClient, error) {
	e, err := bind(b, "CNOSC")
	if err != nil {
		return nil, err
	}
	return &ConfigClient{e}, nil
}

// ReadConfig rejects the entire response if any key, identity or shape differs.
func (c *ConfigClient) ReadConfig(ctx context.Context, s ConfigRequest) (ConfigResult, error) {
	var empty ConfigResult
	if !s.valid() {
		return empty, InvalidRequest
	}
	if c == nil || c.e.binding.Tenant != s.Tenant || c.e.binding.Workspace != s.Workspace {
		return empty, Denied
	}
	body, err := json.Marshal(s)
	if err != nil || len(body) > 16<<10 {
		return empty, InvalidRequest
	}
	raw, err := c.e.post(ctx, "/v1/config/read", "", body)
	if err != nil {
		return empty, err
	}
	fields, ok := object(raw)
	if !ok || len(fields) != 4 || str(fields["contract"]) != ConfigContract || str(fields["revision"]) != s.Revision {
		return empty, IntegrityFailure
	}
	values, vOK := object(fields["values"])
	refs, rOK := object(fields["secret_refs"])
	if !vOK || !rOK || len(values)+len(refs) != len(s.Keys) {
		return empty, IntegrityFailure
	}
	out := ConfigResult{ConfigContract, s.Revision, map[string]any{}, map[string]Descriptor{}}
	for _, k := range s.Keys {
		if strings.HasPrefix(k, "value.") {
			value, ok := scalar(values[k])
			if !ok {
				return empty, IntegrityFailure
			}
			out.Values[k] = value
		} else {
			d, ok := descriptor(refs[k])
			if !ok {
				return empty, IntegrityFailure
			}
			out.SecretRefs[k] = d
		}
	}
	if ctx.Err() != nil {
		return empty, Cancelled
	}
	return out, nil
}

// VaultClient is a Kaa provider for exactly one trusted vault alias.
type VaultClient struct {
	e     endpoint
	alias string
}

// NewVault binds a vault alias to its Kaa origin and workload scope.
func NewVault(alias string, b Binding) (*VaultClient, error) {
	if !name.MatchString(alias) {
		return nil, InvalidRequest
	}
	e, err := bind(b, "Kaa")
	if err != nil {
		return nil, err
	}
	return &VaultClient{e, alias}, nil
}

// ReadSecret returns caller-owned bytes. Clear them after use. No automatic
// replay is attempted even if the connection fails or the result is uncertain.
func (c *VaultClient) ReadSecret(ctx context.Context, s SecretRequest) ([]byte, error) {
	if s.Contract != SecretContract || !opaque.MatchString(s.AccessID) {
		return nil, InvalidRequest
	}
	if err := c.CheckBinding(s.Tenant, s.Workspace, s.Secret); err != nil {
		return nil, err
	}
	ref, _ := ParseReference(s.Secret.Ref)
	path := "/v1/containers/" + ref.Container + "/versions/" + ref.Version + "/access"
	raw, err := c.e.post(ctx, path, s.AccessID, nil)
	if err != nil {
		return nil, err
	}
	defer clear(raw)
	fields, ok := object(raw)
	if !ok || len(fields) != 1 {
		return nil, IntegrityFailure
	}
	defer clear(fields["payload_base64"])
	encoded := str(fields["payload_base64"])
	if len(encoded) == 0 || len(encoded) > base64.StdEncoding.EncodedLen(65536) || strings.ContainsAny(encoded, "\r\n") {
		return nil, IntegrityFailure
	}
	payload, err := base64.StdEncoding.Strict().DecodeString(encoded)
	if err != nil || len(payload) == 0 || len(payload) > 65536 || base64.StdEncoding.EncodeToString(payload) != encoded {
		clear(payload)
		return nil, IntegrityFailure
	}
	if ctx.Err() != nil {
		clear(payload)
		return nil, Uncertain
	}
	return payload, nil
}

// ReadText is the UTF-8 boundary used by the Go runtime.
func (c *VaultClient) ReadText(ctx context.Context, s SecretRequest) (string, error) {
	b, err := c.ReadSecret(ctx, s)
	if err != nil {
		return "", err
	}
	defer clear(b)
	if !utf8.Valid(b) {
		return "", Unsupported
	}
	return string(b), nil
}

// CheckBinding verifies scope and alias locally without claiming an access.
// Only the Kaa service can authorize the read.
func (c *VaultClient) CheckBinding(tenant, workspace string, d Descriptor) error {
	ref, err := ParseReference(d.Ref)
	if err != nil || !validID(tenant) || !validID(workspace) || d.Provider != "kaa" || !name.MatchString(d.Vault) {
		return InvalidRequest
	}
	if c == nil || c.alias != d.Vault || c.e.binding.Tenant != tenant || c.e.binding.Workspace != workspace || ref.Tenant != tenant || ref.Workspace != workspace {
		return Denied
	}
	return nil
}

// ResolveText performs one intentional access through this trusted binding.
// The optional callback receives the new access identity before dispatch.
func (c *VaultClient) ResolveText(ctx context.Context, d Descriptor, onAccess func(string)) (string, error) {
	if c == nil {
		return "", Denied
	}
	b := c.e.binding
	if err := c.CheckBinding(b.Tenant, b.Workspace, d); err != nil {
		return "", err
	}
	if ctx.Err() != nil {
		return "", Cancelled
	}
	id, err := NewAccessID()
	if err != nil {
		return "", err
	}
	if onAccess != nil {
		onAccess(id)
	}
	return c.ReadText(ctx, SecretRequest{Contract: SecretContract, Tenant: b.Tenant, Workspace: b.Workspace, Secret: d, AccessID: id})
}
