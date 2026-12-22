// Standalone Linux acceptance driver. Only the SDK imports appear in the app.
package main

import (
	"bytes"
	"context"
	"crypto/x509"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"

	cnos "github.com/kitsyai/cnos/packages/go"
	"github.com/kitsyai/cnos/packages/go/hosted"
)

type endpoint struct {
	Origin, Token, Selector string
	Cert                    []byte
}
type inputs struct{ Config, Vault endpoint }

func check(ok bool, label string) {
	if !ok {
		panic(label)
	}
}
func (e *endpoint) binding() hosted.Binding {
	cert, err := x509.ParseCertificate(e.Cert)
	check(err == nil, "fixture certificate")
	roots := x509.NewCertPool()
	roots.AddCert(cert)
	return hosted.Binding{Origin: e.Origin, Tenant: "tenant-a", Workspace: "workspace-a", Roots: roots, Token: func(context.Context) (string, error) { return e.Token, nil }}
}

// Run as a separate application process on each launch. No administrative
// or storage credentials enter this process.
func application() {
	var in inputs
	decoder := json.NewDecoder(os.Stdin)
	check(decoder.Decode(&in) == nil, "application inputs")
	cfg, err := hosted.NewConfig(in.Config.binding())
	check(err == nil, "config binding")
	vault, err := hosted.NewVault("fixture", in.Vault.binding())
	check(err == nil, "vault binding")
	keys := []string{"value.server.port", "secret.app.token"}
	ctx := context.Background()
	request, err := hosted.Selection(in.Config.Selector, "api", "prod", keys)
	check(err == nil, "pinned selection")
	result, err := cfg.ReadConfig(ctx, request)
	check(err == nil && result.SecretRefs[keys[1]].Ref == in.Vault.Selector, "descriptor handoff")
	request.Keys = append(request.Keys, "value.app.host")
	rejected, err := cfg.ReadConfig(ctx, request)
	check(err == hosted.Denied && rejected.Values == nil && rejected.SecretRefs == nil, "mixed selection")
	var attempt string
	options := cnos.Options{Root: in.Config.Selector, Workspace: "api", Profile: "prod", Hosted: &cnos.HostedOptions{
		Config: cfg, Keys: keys, Vaults: map[string]*hosted.VaultClient{"fixture": vault}, OnAccess: func(id string) { attempt = id },
	}}
	runtime, err := cnos.Load(options)
	check(err == nil && attempt == "", "initialize without hydration")
	value, err := runtime.Require(keys[0])
	check(err == nil && value == int64(9443), "runtime value")
	read := func() {
		value, ok, err := runtime.Secret("app.token")
		check(err == nil && ok && value == "composition-secret-plaintext-canary", "runtime secret")
	}
	read()
	first := attempt
	check(first != "", "access identity")
	replay, err := vault.ReadSecret(ctx, hosted.SecretRequest{Contract: hosted.SecretContract, Tenant: "tenant-a", Workspace: "workspace-a", AccessID: first, Secret: result.SecretRefs[keys[1]]})
	check(err == hosted.Conflict && replay == nil, "completed access replay")
	fmt.Println("ready")
	var token string
	if decoder.Decode(&token) == io.EOF {
		return
	}
	check(token != "", "rotated credential")
	old := in.Vault.Token
	in.Vault.Token = token
	read()
	check(first != attempt, "fresh access")
	fmt.Println("overlap")
	var signal string
	check(decoder.Decode(&signal) == nil && signal == "ok", "revoke signal")
	in.Vault.Token = old
	v, ok, err := runtime.Secret("app.token")
	check(err == hosted.Denied && !ok && v == nil, "revoked token")
	in.Vault.Token = token
	read()
	fmt.Println("rotated")
	check(decoder.Decode(&signal) == nil && signal == "ok", "disable signal")
	v, ok, err = runtime.Value("server.port")
	check(err == hosted.Denied && !ok && v == nil, "disabled config")
	before := attempt
	v, ok, err = runtime.Secret("app.token")
	check(err == hosted.Denied && !ok && v == nil && before == attempt, "disabled descriptor")
	fmt.Println("disabled")
}

type fixture struct {
	*exec.Cmd
	input  io.WriteCloser
	output *json.Decoder
	pipe   *os.File
	endpoint
}

func start(bin, dir, ref string) *fixture {
	r, w, err := os.Pipe()
	check(err == nil, "pipe")
	cmd := exec.Command(bin, "-test.run", "^TestGoHostedFixture$", "-test.timeout", "3m")
	cmd.Dir = dir
	cmd.ExtraFiles = []*os.File{w}
	cmd.Env = append(os.Environ(), "FIXTURE_REFERENCE="+ref)
	cmd.Stdout = os.Stderr
	cmd.Stderr = os.Stderr
	input, err := cmd.StdinPipe()
	check(err == nil, "stdin")
	check(cmd.Start() == nil, "fixture start")
	w.Close()
	return &fixture{Cmd: cmd, input: input, pipe: r, output: json.NewDecoder(r)}
}
func (f *fixture) ready() {
	check(f.output.Decode(&f.endpoint) == nil && f.Token != "", "fixture readiness")
}
func (f *fixture) change(action string) string {
	_, err := fmt.Fprintln(f.input, action)
	var result string
	check(err == nil && f.output.Decode(&result) == nil, "fixture change")
	return result
}
func (f *fixture) close() {
	f.input.Close()
	err := f.Wait()
	f.pipe.Close()
	check(err == nil, "fixture shutdown")
}

func main() {
	if len(os.Args) == 1 {
		application()
		return
	}
	tmp, base := os.Args[1], os.Args[2]
	kaa := start(filepath.Join(tmp, "kaa"), filepath.Join(base, "kaa/internal/postgres"), "")
	defer kaa.close()
	kaa.ready()
	config := start(filepath.Join(tmp, "cnosc"), filepath.Join(base, "cnosc/postgres"), kaa.Selector)
	defer config.close()
	config.ready()
	initial, _ := json.Marshal(inputs{config.endpoint, kaa.endpoint})
	defer clear(initial)
	launch := func() *exec.Cmd {
		cmd := exec.Command(os.Args[0])
		cmd.Env = []string{}
		cmd.Stderr = os.Stderr
		cmd.Dir = tmp
		return cmd
	}
	probe := launch()
	probe.Stdin = bytes.NewReader(initial)
	output, err := probe.Output()
	check(err == nil && string(output) == "ready\n", "initial process")
	fmt.Println("PASS TLS selection, descriptor handoff, runtime value and secret, replay refusal")
	app := launch()
	in, err := app.StdinPipe()
	check(err == nil, "app input")
	defer in.Close()
	out, err := app.StdoutPipe()
	check(err == nil, "app output")
	check(app.Start() == nil, "restart")
	send := func(value any, want string) {
		check(json.NewEncoder(in).Encode(value) == nil, "app send")
		var got string
		_, err := fmt.Fscanln(out, &got)
		check(err == nil && got == want, "app phase "+want)
	}
	send(json.RawMessage(initial), "ready")
	send(kaa.change("rotate"), "overlap")
	send(kaa.change("revoke"), "rotated")
	send(config.change("disable"), "disabled")
	in.Close()
	check(app.Wait() == nil, "app shutdown")
	fmt.Println("PASS fresh application process, rotation overlap, old-token refusal, live config disablement")
}
