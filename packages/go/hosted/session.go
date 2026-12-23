package hosted

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"strings"
	"time"
)

// One cache per binding. Never cache a config result, a secret payload, or
// the deployment key itself. A different key forces a new session immediately.
type sessionCache struct {
	gate    chan struct{}
	source  [32]byte
	token   string
	refresh time.Time
}

func (e endpoint) sessionToken(ctx context.Context, key string) (string, error) {
	prefix := strings.ToLower(e.product)
	identity, secret, ok := strings.Cut(strings.TrimPrefix(key, prefix+"_r1_"), ".")
	if !ok || len(identity) > 256 || len(secret) != 64 || !opaque.MatchString(secret[:32]) || !opaque.MatchString(secret[32:]) {
		return "", Denied
	}
	id, err := hex.DecodeString(identity)
	if err != nil || !validID(string(id)) {
		return "", Denied
	}
	cache := e.session
	select {
	case cache.gate <- struct{}{}:
		defer func() { <-cache.gate }()
	case <-ctx.Done():
		return "", Cancelled
	}
	stamp := sha256.Sum256([]byte(key))
	start := time.Now()
	if cache.source == stamp && start.Before(cache.refresh) {
		return cache.token, nil
	}
	cache.token = ""
	cache.refresh = time.Time{}
	raw, err := e.send(ctx, "/v1/workload/token", "", []byte("{}"), key)
	if err != nil {
		return "", err
	}
	defer clear(raw)
	fields, valid := object(raw)
	if !valid || len(fields) != 2 || string(fields["expires_in"]) != "900" {
		return "", IntegrityFailure
	}
	child := str(fields["token"])
	suffix, ok := strings.CutPrefix(child, prefix+"_w1_"+identity+".")
	if !ok || len(suffix) != 64 || !opaque.MatchString(suffix[:32]) || !opaque.MatchString(suffix[32:]) {
		return "", IntegrityFailure
	}
	cache.source = stamp
	cache.token = child
	cache.refresh = start.Add(14 * time.Minute)
	return child, nil
}
