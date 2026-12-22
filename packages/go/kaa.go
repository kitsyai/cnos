package cnos

import (
	"context"
	"strings"

	"github.com/kitsyai/cnos/packages/go/hosted"
)

// KaaVaultProvider registers live, single-reference reads for trusted local
// server projections. HostedOptions wires the same provider automatically.
// Credentials are supplied exclusively by the preconfigured VaultClients.
func KaaVaultProvider(vaults map[string]*hosted.VaultClient, onAccess func(string)) SecretVaultProviderFactory {
	bindings := make(map[string]*hosted.VaultClient, len(vaults))
	for alias, v := range vaults {
		bindings[alias] = v
	}
	return SecretVaultProviderFactory{Provider: "kaa", Create: func(alias string, definition VaultDefinition) (SecretVaultProvider, error) {
		if bindings[alias] == nil {
			return nil, hosted.Denied
		}
		if definition.Provider != "kaa" || len(definition.Fallback) != 0 || len(definition.Mapping) != 0 || definition.Auth.Token != nil || definition.Auth.Passphrase != nil || len(definition.Auth.Config) > 0 {
			return nil, hosted.Unsupported
		}
		return kaaProvider{alias, bindings[alias], onAccess}, nil
	}}
}

type kaaProvider struct {
	alias    string
	client   *hosted.VaultClient
	onAccess func(string)
}

func (p kaaProvider) Authenticate(auth VaultAuthConfig) error {
	if auth.Token != "" || auth.Passphrase != "" || len(auth.Config) > 0 {
		return hosted.Unsupported
	}
	return nil
}

func (p kaaProvider) get(ctx context.Context, ref string) (any, error) {
	value, err := p.client.ResolveText(ctx, hosted.Descriptor{Provider: "kaa", Vault: p.alias, Ref: ref}, p.onAccess)
	if err != nil {
		return nil, err
	}
	return value, nil
}

func (p kaaProvider) Get(ref string) (any, error) { return p.get(context.Background(), ref) }

func (p kaaProvider) BatchGet(refs []string) (map[string]any, error) {
	if len(refs) != 1 {
		return nil, hosted.Unsupported
	}
	value, err := p.Get(refs[0])
	if err != nil {
		return nil, err
	}
	return map[string]any{refs[0]: value}, nil
}

func (r *Runtime) isKaa(ref SecretReference) bool {
	return ref.Provider == "kaa" || r.vaults[ref.Vault].Provider == "kaa"
}

func (r *Runtime) readKaa(ref SecretReference) (any, bool, error) {
	factory, ok := r.secretFactories["kaa"]
	if !ok || ref.EnvVar != "" {
		return nil, false, hosted.Denied
	}
	provider, err := factory.Create(ref.Vault, vaultDefinitionForProvider(r.secretVaultDefinition(ref)))
	if err != nil {
		return nil, false, err
	}
	if provider == nil {
		return nil, false, hosted.Denied
	}
	if err := provider.Authenticate(VaultAuthConfig{}); err != nil {
		return nil, false, err
	}
	value, err := provider.Get(ref.Ref)
	return value, err == nil, err
}

// Detect implicit Kaa selection before legacy providers trim or infer fields.
func validateKaaDescriptor(ref SecretReference, vaults map[string]vaultDefinition) error {
	alias := strings.TrimSpace(ref.Vault)
	if alias == "" {
		alias = "default"
	}
	if strings.TrimSpace(ref.Provider) != "kaa" && vaults[alias].Provider != "kaa" {
		return nil
	}
	d := hosted.Descriptor{Provider: ref.Provider, Vault: ref.Vault, Ref: ref.Ref}
	if ref.EnvVar != "" || !d.Valid() {
		return hosted.InvalidRequest
	}
	return nil
}
