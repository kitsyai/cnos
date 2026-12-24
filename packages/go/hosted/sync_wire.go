package hosted

import (
	"encoding/json"
	"time"
)

func generation(raw json.RawMessage) int64 {
	n, ok := scalar(raw)
	if !ok {
		return 0
	}
	i, _ := n.(int64)
	return i
}

func decisions(raw []byte, keys []string) ([]FlagDecision, bool) {
	var rows []json.RawMessage
	if json.Unmarshal(raw, &rows) != nil || rows == nil || len(rows) != len(keys) {
		return nil, false
	}
	out := make([]FlagDecision, len(keys))
	for i, row := range rows {
		f, ok := object(row)
		enabled := string(f["enabled"])
		gen := generation(f["generation"])
		if !ok || len(f) != 3 || str(f["key"]) != keys[i] || gen <= 0 || (enabled != "true" && enabled != "false") {
			return nil, false
		}
		out[i] = FlagDecision{keys[i], enabled == "true", gen}
	}
	return out, true
}

func parseDelivery(f map[string]json.RawMessage, o AgentOptions) (Snapshot, error) {
	flags, ok := decisions(f["flags"], o.Keys)
	gen := generation(f["generation"])
	if !ok || gen <= 0 || str(f["workload_id"]) != o.WorkloadID || str(f["environment"]) != o.Environment {
		return Snapshot{}, IntegrityFailure
	}
	s := Snapshot{WorkloadID: o.WorkloadID, Environment: o.Environment, Generation: gen, Flags: flags}
	if o.Config == nil {
		if len(f) != 4 {
			return Snapshot{}, IntegrityFailure
		}
		return s, nil
	}
	c := o.Config
	cfg, ok := object(f["config"])
	if len(f) != 5 || !ok || len(cfg) != 6 || str(cfg["repository"]) != c.Repository || str(cfg["authoring_workspace"]) != c.AuthoringWorkspace || str(cfg["profile"]) != c.Profile || !revision.MatchString(str(cfg["revision"])) || generation(cfg["channel_generation"]) <= 0 {
		return Snapshot{}, IntegrityFailure
	}
	values, ok := object(cfg["values"])
	if !ok || len(values) != len(c.Keys) {
		return Snapshot{}, IntegrityFailure
	}
	s.Config = &ChannelSnapshot{c.Repository, c.AuthoringWorkspace, c.Profile, str(cfg["revision"]), generation(cfg["channel_generation"]), map[string]any{}}
	for _, k := range c.Keys {
		v, ok := scalar(values[k])
		if !ok {
			return Snapshot{}, IntegrityFailure
		}
		s.Config.Values[k] = v
	}
	return s, nil
}

// ParseSnapshot checks private native agent bytes against the expected scope,
// selection and one-minute lease. Read only from a trusted private directory.
func ParseSnapshot(raw []byte, tenant, workspace string, o AgentOptions) (Snapshot, error) {
	if !o.valid() || !validID(tenant) || !validID(workspace) {
		return Snapshot{}, InvalidRequest
	}
	if len(raw) > 1<<20 {
		return Snapshot{}, IntegrityFailure
	}
	f, ok := object(raw)
	format := "cnosc/flags/v1"
	if o.Config != nil {
		format = "cnosc/sync/v1"
	}
	if !ok || str(f["format"]) != format {
		return Snapshot{}, IntegrityFailure
	}
	if str(f["tenant_account"]) != tenant || str(f["workspace"]) != workspace {
		return Snapshot{}, Denied
	}
	expiry, err := time.Parse(time.RFC3339Nano, str(f["expires_at"]))
	now := time.Now()
	if err != nil || expiry.After(now.Add(time.Minute)) {
		return Snapshot{}, IntegrityFailure
	}
	if !expiry.After(now) {
		return Snapshot{}, Unavailable
	}
	for _, k := range []string{"format", "tenant_account", "workspace", "expires_at"} {
		delete(f, k)
	}
	s, err := parseDelivery(f, o)
	if err != nil {
		return Snapshot{}, err
	}
	s.ExpiresAt = expiry
	return s, nil
}
