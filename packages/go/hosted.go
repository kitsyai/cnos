package cnos

import (
	"context"
	"strings"

	"github.com/kitsyai/cnos/packages/go/hosted"
)

// HostedOptions binds a closed set of keys to trusted service clients.
// OnAccess receives the attempt identity before a Kaa read for private
// reconciliation. It must be concurrency safe and must not log the ID.
type HostedOptions struct {
	Keys     []string
	Config   *hosted.ConfigClient
	Vaults   map[string]*hosted.VaultClient
	OnAccess func(accessID string)
}

type hostedRuntime struct {
	selection hosted.ConfigRequest
	config    *hosted.ConfigClient
	vaults    map[string]*hosted.VaultClient
	onAccess  func(string)
}

func isHosted(o Options) bool {
	return o.Hosted != nil || strings.HasPrefix(strings.ToLower(strings.TrimSpace(o.Root)), "cnos:")
}

// LoadHosted verifies the whole selection without hydrating any secrets.
// It ignores ambient configuration and stores no returned values or refs.
func LoadHosted(ctx context.Context, o Options) (*Runtime, error) {
	if o.Hosted == nil || o.Hosted.Config == nil {
		return nil, hosted.Denied
	}
	if o.ProjectionPath != "" || len(o.ProjectionData) > 0 || len(o.SecretVaultProviders) > 0 || len(o.VarSourceProviders) > 0 {
		return nil, hosted.InvalidRequest
	}
	s, err := hosted.Selection(o.Root, o.Workspace, o.Profile, o.Hosted.Keys)
	if err != nil {
		return nil, err
	}
	h := &hostedRuntime{selection: s, config: o.Hosted.Config, vaults: map[string]*hosted.VaultClient{}, onAccess: o.Hosted.OnAccess}
	for alias, v := range o.Hosted.Vaults {
		h.vaults[alias] = v
	}
	result, err := h.config.ReadConfig(ctx, s)
	if err != nil {
		return nil, err
	}
	for _, d := range result.SecretRefs {
		if err := h.vaults[d.Vault].CheckBinding(s.Tenant, s.Workspace, d); err != nil {
			return nil, err
		}
	}
	return &Runtime{hosted: h}, nil
}

// ReadContext supports cancellation during hosted config and vault reads.
// Local synchronous reads only check cancellation before starting.
func (r *Runtime) ReadContext(ctx context.Context, key string) (any, bool, error) {
	if ctx.Err() != nil {
		return nil, false, hosted.Cancelled
	}
	if r.hosted == nil {
		return r.Read(key)
	}
	return r.hosted.read(ctx, key)
}

func (h *hostedRuntime) read(ctx context.Context, key string) (any, bool, error) {
	s := h.selection
	selected := false
	for _, k := range s.Keys {
		if k == key {
			selected = true
			break
		}
	}
	if !selected {
		return nil, false, hosted.Denied
	}
	s.Keys = []string{key}
	result, err := h.config.ReadConfig(ctx, s)
	if err != nil {
		return nil, false, err
	}
	if value, ok := result.Values[key]; ok {
		return value, true, nil
	}
	d := result.SecretRefs[key]
	vault := h.vaults[d.Vault]
	if err := vault.CheckBinding(s.Tenant, s.Workspace, d); err != nil {
		return nil, false, err
	}
	provider := kaaProvider{d.Vault, vault, h.onAccess}
	value, err := provider.get(ctx, d.Ref)
	if err != nil {
		return nil, false, err
	}
	return value, true, nil
}
