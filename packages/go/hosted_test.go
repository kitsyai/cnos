package cnos

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/kitsyai/cnos/packages/go/hosted"
)

func TestHostedGoRuntime(t *testing.T) {
	ref := "kaa://v1/acme/platform/db/" + strings.Repeat("a", 32)
	rev := "sha256:" + strings.Repeat("b", 64)
	var revoked atomic.Bool
	var accesses atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if revoked.Load() {
			w.WriteHeader(403)
			return
		}
		if r.URL.Path == "/v1/config/read" {
			var req hosted.ConfigRequest
			if json.NewDecoder(r.Body).Decode(&req) != nil {
				t.Error("request")
			}
			out := hosted.ConfigResult{Contract: hosted.ConfigContract, Revision: rev, Values: map[string]any{}, SecretRefs: map[string]hosted.Descriptor{}}
			for _, k := range req.Keys {
				if k == "value.a" {
					out.Values[k] = nil
				} else {
					out.SecretRefs[k] = hosted.Descriptor{Provider: "kaa", Vault: "fixture", Ref: ref}
				}
			}
			json.NewEncoder(w).Encode(out)
			return
		}
		accesses.Add(1)
		fmt.Fprint(w, `{"payload_base64":"Zml4dHVyZQ=="}`)
	}))
	defer server.Close()
	bind := func(product string) hosted.Binding {
		return hosted.Binding{Origin: server.URL, AllowLoopbackHTTP: true, Tenant: "acme", Workspace: "platform", Token: func(context.Context) (string, error) { return product + "_w1_fixture", nil }}
	}
	cfg, _ := hosted.NewConfig(bind("cnosc"))
	vault, _ := hosted.NewVault("fixture", bind("kaa"))
	vaults := map[string]*hosted.VaultClient{"fixture": vault}
	options := Options{Root: "cnos://v1/acme/platform/demo@" + rev, Workspace: "api", Profile: "prod", Hosted: &HostedOptions{Config: cfg, Keys: []string{"value.a", "secret.x"}, Vaults: vaults}}
	t.Setenv(ProjectionEnvVar, "untrusted")
	runtime, err := Load(options)
	if err != nil {
		t.Fatal(err)
	}
	if value, ok, err := runtime.Value("a"); err != nil || value != nil || !ok {
		t.Fatal("present null")
	}
	if _, err := runtime.Require("value.other"); err != hosted.Denied {
		t.Fatal("outside selection")
	}
	if _, err := runtime.Format("${secret.x}"); err != hosted.Unsupported {
		t.Fatal("format")
	}
	if _, err := runtime.ToServerProjection(); err != hosted.Unsupported {
		t.Fatal("projection")
	}
	if env, err := runtime.ToPublicEnv(); err != nil || len(env) != 0 {
		t.Fatal("public output")
	}
	if accesses.Load() != 0 {
		t.Fatal("eager access")
	}
	for i := 0; i < 2; i++ {
		if s, err := runtime.Require("secret.x"); err != nil || s != "fixture" {
			t.Fatal("read")
		}
	}
	if accesses.Load() != 2 {
		t.Fatal("secret cached")
	}
	p := remoteProviderProjection(nil)
	p.Vaults = nil
	p.SecretRefs = map[string]SecretReference{"x": {Provider: "kaa", Vault: "fixture", Ref: ref}}
	local := mustLoadProjectionRuntime(t, p, Options{Environment: map[string]string{}, SecretHome: t.TempDir(), SecretVaultProviders: []SecretVaultProviderFactory{KaaVaultProvider(vaults, nil)}})
	if err := local.warmSecrets(); err != nil || accesses.Load() != 2 {
		t.Fatal("implicit unwrap")
	}
	if _, err := local.Inspect("secret.x"); err != hosted.Unsupported {
		t.Fatal("inspect")
	}
	if _, err := local.Require("secret.x"); err != nil || accesses.Load() != 3 {
		t.Fatal("provider read")
	}
	revoked.Store(true)
	for _, r := range []*Runtime{runtime, local} {
		if value, ok, err := r.Secret("x"); value != nil || ok || err != hosted.Denied {
			t.Fatal("stale secret")
		}
	}
	if _, err := Load(Options{Root: options.Root}); err != hosted.Denied {
		t.Fatal("unbound root")
	}
}

func TestKaaCannotFeedPublicFormula(t *testing.T) {
	p := remoteProviderProjection(nil)
	p.Vaults = nil
	p.SecretRefs = map[string]SecretReference{"x": {Provider: "kaa", Vault: "fixture", Ref: "kaa://v1/acme/platform/db/" + strings.Repeat("a", 32)}}
	p.Derived = map[string]DerivedFormula{"value.hidden": {Expr: "${secret.x}", Deps: []string{"secret.x"}}}
	p.PublicKeys = []string{"value.hidden"}
	for _, namespaces := range [][]string{nil, {"secret"}} {
		p.RuntimeNamespaces = namespaces
		data, err := json.Marshal(p)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := LoadProjection(data, Options{Environment: map[string]string{}, SecretHome: t.TempDir()}); err != hosted.Unsupported {
			t.Fatal("public secret formula accepted")
		}
	}
}

func TestLocalKaaDescriptorRequiresExactFields(t *testing.T) {
	raw := "kaa://v1/acme/platform/db/" + strings.Repeat("a", 32)
	vaults := map[string]vaultDefinition{"fixture": {Provider: "kaa"}, "default": {Provider: "kaa"}}
	for _, d := range []SecretReference{
		{Provider: "kaa", Vault: "fixture", Ref: raw + "\n"},
		{Provider: "kaa", Vault: "fixture ", Ref: raw},
		{Provider: " kaa", Vault: "fixture", Ref: raw},
		{Provider: "kaa", Ref: raw},
		{Vault: "fixture", Ref: raw},
		{Ref: raw},
	} {
		doc := map[string]any{"provider": d.Provider, "ref": d.Ref, "vault": d.Vault}
		if d.Provider == "" {
			delete(doc, "provider")
		}
		if d.Vault == "" {
			delete(doc, "vault")
		}
		if _, err := runtimeEntryFromGraph(GraphResolvedEntry{Namespace: "secret", Value: doc}, vaults); err != hosted.InvalidRequest {
			t.Fatal("graph accepted malformed descriptor")
		}
		if _, err := toRuntimeEntry("secret.x", &resolvedConfigEntry{Namespace: "secret", Value: doc}, vaults); err != hosted.InvalidRequest {
			t.Fatal("authoring accepted malformed descriptor")
		}
		p := remoteProviderProjection(nil)
		p.Vaults = vaults
		p.SecretRefs = map[string]SecretReference{"x": d}
		data, err := json.Marshal(p)
		if err != nil {
			t.Fatal(err)
		}
		factory := SecretVaultProviderFactory{Provider: "kaa", Create: func(string, VaultDefinition) (SecretVaultProvider, error) {
			t.Fatal("unexpected provider call")
			return nil, nil
		}}
		if _, err := LoadProjection(data, Options{SecretHome: t.TempDir(), SecretVaultProviders: []SecretVaultProviderFactory{factory}}); err != hosted.InvalidRequest {
			t.Fatal("projection accepted malformed descriptor", err)
		}
	}
}
