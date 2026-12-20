package varrpc

import (
	"context"
	"encoding/json"
	"net"
	"os"
	"sync/atomic"
	"testing"

	cnos "github.com/kitsyai/cnos/packages/go"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/metadata"
	"google.golang.org/grpc/status"
)

type b3ObservedProvider struct {
	*Provider
	received *atomic.Int32
}

func (p *b3ObservedProvider) Subscribe(ctx context.Context, scopes []cnos.VarScope, callback func(cnos.VarBatchResult)) (func(), error) {
	return p.Provider.Subscribe(ctx, scopes, func(batch cnos.VarBatchResult) { callback(batch); p.received.Add(1) })
}

type b3Step struct {
	frames     []*SnapshotBatch
	disconnect bool
}
type b3FrameServer struct {
	initial, recovery []*SnapshotBatch
	steps             chan b3Step
	subscriptions     atomic.Int32
}

func (s *b3FrameServer) Pull(context.Context, *PullRequest) (*SnapshotBatch, error) {
	return nil, status.Error(codes.Unavailable, "synthetic pull unavailable")
}
func (s *b3FrameServer) Subscribe(r *SubscribeRequest, stream VarServiceSubscribeServer) error {
	md, _ := metadata.FromIncomingContext(stream.Context())
	token := md.Get("authorization")
	if len(token) != 1 || token[0] != "Bearer synthetic-b3" || len(r.Scopes) != 1 || r.Scopes[0] != "policy" {
		return status.Error(codes.PermissionDenied, "synthetic admission")
	}
	frames := s.initial
	if s.subscriptions.Add(1) > 1 {
		frames = s.recovery
	}
	for _, f := range frames {
		if e := stream.Send(f); e != nil {
			return e
		}
	}
	for {
		select {
		case step := <-s.steps:
			if step.disconnect {
				return status.Error(codes.Unavailable, "synthetic reconnect")
			}
			for _, f := range step.frames {
				if e := stream.Send(f); e != nil {
					return e
				}
			}
		case <-stream.Context().Done():
			return stream.Context().Err()
		}
	}
}
func TestB3PostgresFramesRuntime(t *testing.T) {
	path := os.Getenv("CNOS_B3_FRAME_FIXTURE")
	if path == "" {
		t.Skip("B3 acceptance requires actual PG16 frame fixture")
	}
	raw, e := os.ReadFile(path)
	if e != nil {
		t.Fatal(e)
	}
	var fixture struct{ Live, Snapshot [][]byte }
	if e = json.Unmarshal(raw, &fixture); e != nil {
		t.Fatal(e)
	}
	decode := func(frames [][]byte) []*SnapshotBatch {
		out := []*SnapshotBatch{}
		for _, f := range frames {
			v := new(SnapshotBatch)
			if e := v.Unmarshal(f); e != nil {
				t.Fatal(e)
			}
			out = append(out, v)
		}
		return out
	}
	live, snapshot := decode(fixture.Live), decode(fixture.Snapshot)
	if len(live) != 4 || len(snapshot) != 2 {
		t.Fatal("missing PG frames")
	}
	listener, e := net.Listen("tcp", "127.0.0.1:0")
	if e != nil {
		t.Fatal(e)
	}
	server := grpc.NewServer(grpc.ForceServerCodec(Codec()))
	service := &b3FrameServer{initial: live[:1], recovery: snapshot, steps: make(chan b3Step, 1)}
	RegisterVarServiceServer(server, service)
	go server.Serve(listener)
	t.Cleanup(server.Stop)
	projection := cnos.ServerProjection{Version: 1, ResolvedAt: "2026-09-22T00:00:00Z", Workspace: "api", Profile: "local", ConfigHash: "fixture", Values: map[string]any{"value.policy.child": "fallback"}, Derived: map[string]cnos.DerivedFormula{}, SecretRefs: map[string]cnos.SecretReference{}, PublicKeys: []string{}, RuntimeNamespaces: []string{}, Meta: cnos.ProjectionMeta{Workspace: "api", Profile: "local", CnosVersion: "1.18.0"}, VarSources: map[string]cnos.VarSourceDef{"fixture": {Transport: "rpc", URL: listener.Addr().String()}}, Vars: map[string]cnos.VarGroupDef{"policy": {Source: "fixture", Mode: "prefetch"}}, Schema: map[string]cnos.VarKeyRule{"var.policy.child": {}}}
	payload, _ := json.Marshal(projection)
	var received atomic.Int32
	factory := func(def cnos.VarSourceDef, _ cnos.VarProviderContext) (cnos.VarSourceProvider, error) {
		def.Auth = map[string]string{"bearer": "secret.synthetic"}
		provider, e := New(def, cnos.VarProviderContext{ResolveSecret: func(string) (string, error) { return "synthetic-b3", nil }})
		if e != nil {
			return nil, e
		}
		return &b3ObservedProvider{provider, &received}, nil
	}
	runtime, e := cnos.LoadProjection(payload, cnos.Options{SecretHome: t.TempDir(), Environment: map[string]string{}, VarSourceProviders: []cnos.VarSourceProviderFactory{{Transport: "rpc", Create: factory}}})
	if e != nil {
		t.Fatal(e)
	}
	defer runtime.Close()
	if e = runtime.StartVars(context.Background()); e != nil {
		t.Fatal(e)
	}
	enabled := func() bool {
		v, ok, _ := runtime.Var("policy.child")
		doc, yes := v.(map[string]any)
		return ok && yes && doc["enabled"] == true
	}
	waitFor(t, "initial PG frame", enabled)
	service.steps <- b3Step{frames: live[1:3]}
	waitFor(t, "cascading fallback", func() bool { v, _, _ := runtime.Var("policy.child"); return v == "fallback" })
	service.steps <- b3Step{frames: live[3:]}
	waitFor(t, "child revival", enabled)
	service.steps <- b3Step{disconnect: true}
	waitFor(t, "snapshot reconnect", func() bool { return service.subscriptions.Load() >= 2 && received.Load() >= 6 && enabled() })
	v, _, _ := runtime.Var("policy.child")
	doc := v.(map[string]any)
	if doc["unicode"] != "こんにちは" || doc["empty"] != "" || doc["null"] != nil {
		t.Fatal("value precision/loss")
	}
}
