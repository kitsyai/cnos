package hosted

import (
	"context"
	"encoding/json"
	"maps"
	"slices"
	"strings"
	"sync"
	"time"
)

// FlagDecision contains only the result for the authenticated workload.
type FlagDecision struct {
	Key        string `json:"key"`
	Enabled    bool   `json:"enabled"`
	Generation int64  `json:"generation"`
}

// ChannelSelection follows channels/<environment> with exact value grants.
type ChannelSelection struct {
	Repository         string   `json:"repository"`
	AuthoringWorkspace string   `json:"authoring_workspace"`
	Profile            string   `json:"profile"`
	Keys               []string `json:"keys"`
}

// AgentOptions describes one logical workload and environment.
// Keys selects flag IDs. Config selects non-sensitive value keys.
type AgentOptions struct {
	WorkloadID  string
	Environment string
	Keys        []string
	Config      *ChannelSelection
}

// ChannelSnapshot is a validated projection of a single channel revision.
type ChannelSnapshot struct {
	Repository, AuthoringWorkspace, Profile, Revision string
	ChannelGeneration                                 int64
	Values                                            map[string]any
}

// Snapshot is caller-owned and expires even when the agent stops.
type Snapshot struct {
	WorkloadID, Environment string
	Generation              int64
	ExpiresAt               time.Time
	Flags                   []FlagDecision
	Config                  *ChannelSnapshot
}

type pullRequest struct {
	Environment string            `json:"environment"`
	Keys        []string          `json:"keys"`
	Config      *ChannelSelection `json:"config,omitempty"`
	Receipt     string            `json:"receipt,omitempty"`
}

func validFlags(env string, keys []string) bool {
	if !validID(env) || len(keys) > 64 {
		return false
	}
	seen := map[string]bool{}
	for _, k := range keys {
		if !validID(k) || seen[k] {
			return false
		}
		seen[k] = true
	}
	return true
}

func (o AgentOptions) valid() bool {
	if !validID(o.WorkloadID) || !validFlags(o.Environment, o.Keys) {
		return false
	}
	if o.Config == nil {
		return len(o.Keys) > 0
	}
	c := o.Config
	if !validID(c.Repository) || strings.Contains(o.Environment, ":") || !name.MatchString(c.AuthoringWorkspace) || !name.MatchString(c.Profile) || len(c.Keys) < 1 || len(c.Keys)+len(o.Keys) > 64 {
		return false
	}
	seen := map[string]bool{}
	for _, k := range c.Keys {
		if seen[k] || len(k) > 256 || !key.MatchString(k) || !strings.HasPrefix(k, "value.") {
			return false
		}
		seen[k] = true
	}
	return true
}

// EvaluateFlags performs one fresh evaluation of all granted keys in order.
func (c *ConfigClient) EvaluateFlags(ctx context.Context, environment string, keys []string) ([]FlagDecision, error) {
	if c == nil {
		return nil, Denied
	}
	if len(keys) == 0 || !validFlags(environment, keys) {
		return nil, InvalidRequest
	}
	req := pullRequest{Environment: environment, Keys: slices.Clone(keys)}
	body, _ := json.Marshal(req)
	raw, err := c.e.post(ctx, "/v1/flags/evaluate", "", body)
	if err != nil {
		return nil, err
	}
	flags, ok := decisions(raw, req.Keys)
	if !ok {
		return nil, IntegrityFailure
	}
	if ctx.Err() != nil {
		return nil, Cancelled
	}
	return flags, nil
}

// Flag evaluates one flag. Only a nil error indicates a valid decision.
func (c *ConfigClient) Flag(ctx context.Context, environment, key string) (bool, error) {
	flags, err := c.EvaluateFlags(ctx, environment, []string{key})
	if err != nil {
		return false, err
	}
	return flags[0].Enabled, nil
}

// Agent runs in process. Use one per workload/environment, including sidecars.
type Agent struct {
	client  *ConfigClient
	options AgentOptions
	cycle   sync.Mutex
	mu      sync.RWMutex
	current Snapshot
}

// NewAgent freezes the selection without contacting CNOSC.
func (c *ConfigClient) NewAgent(o AgentOptions) (*Agent, error) {
	if c == nil {
		return nil, Denied
	}
	if !o.valid() {
		return nil, InvalidRequest
	}
	o.Keys = append([]string{}, o.Keys...)
	if o.Config != nil {
		v := *o.Config
		v.Keys = slices.Clone(v.Keys)
		o.Config = &v
	}
	return &Agent{client: c, options: o}, nil
}

func (a *Agent) store(s Snapshot) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.current = s
}

// Current returns a fresh copy. Failed cycles and expired snapshots fail closed.
func (a *Agent) Current() (Snapshot, error) {
	a.mu.RLock()
	defer a.mu.RUnlock()
	s := a.current
	if !time.Now().Before(s.ExpiresAt) {
		return Snapshot{}, Unavailable
	}
	s.Flags = slices.Clone(s.Flags)
	if s.Config != nil {
		cfg := *s.Config
		cfg.Values = maps.Clone(cfg.Values)
		s.Config = &cfg
	}
	return s, nil
}

// Sync validates an entire delivery before acknowledging it. Failed cycles
// invalidate the local cache. Contending callers never overlap requests.
func (a *Agent) Sync(ctx context.Context) (Snapshot, error) {
	if !a.cycle.TryLock() {
		return Snapshot{}, Conflict
	}
	defer a.cycle.Unlock()
	return a.syncOnce(ctx)
}

func (a *Agent) syncOnce(ctx context.Context) (Snapshot, error) {
	start := time.Now()
	ctx, cancel := context.WithDeadline(ctx, start.Add(30*time.Second))
	defer cancel()
	s, err := a.fetch(ctx, start)
	if err != nil {
		a.store(Snapshot{})
		return Snapshot{}, err
	}
	a.store(s)
	return a.Current()
}

func (a *Agent) fetch(ctx context.Context, start time.Time) (Snapshot, error) {
	o := a.options
	req := pullRequest{Environment: o.Environment, Keys: o.Keys, Config: o.Config}
	body, _ := json.Marshal(req)
	raw, err := a.client.e.post(ctx, "/v1/agents/pull", "", body)
	if err != nil {
		return Snapshot{}, err
	}
	fields, ok := object(raw)
	if !ok || !opaque.MatchString(str(fields["receipt"])) {
		return Snapshot{}, IntegrityFailure
	}
	req.Receipt = str(fields["receipt"])
	delete(fields, "receipt")
	s, err := parseDelivery(fields, o)
	if err != nil {
		return Snapshot{}, err
	}
	s.ExpiresAt = start.Add(time.Minute)
	body, _ = json.Marshal(req)
	ack, err := a.client.e.post(ctx, "/v1/agents/ack", "", body)
	if err != nil {
		return Snapshot{}, err
	}
	f, ok := object(ack)
	if !ok || len(f) != 1 || string(f["acknowledged"]) != "true" {
		return Snapshot{}, IntegrityFailure
	}
	if ctx.Err() != nil {
		return Snapshot{}, Cancelled
	}
	return s, nil
}

// Run polls immediately and ten seconds after each attempt. The optional
// callback receives nil on success. Cancel the context to stop and clear.
func (a *Agent) Run(ctx context.Context, notify func(error)) error {
	if !a.cycle.TryLock() {
		return Conflict
	}
	defer a.cycle.Unlock()
	defer a.store(Snapshot{})
	for ctx.Err() == nil {
		_, err := a.syncOnce(ctx)
		if ctx.Err() != nil {
			break
		}
		if notify != nil {
			notify(err)
		}
		select {
		case <-ctx.Done():
			return Cancelled
		case <-time.After(10 * time.Second):
		}
	}
	return Cancelled
}
