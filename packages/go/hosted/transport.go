package hosted

import (
	"bytes"
	"context"
	"crypto/tls"
	"io"
	"mime"
	"net"
	"net/http"
	"net/http/httptrace"
	"net/url"
	"strings"
	"sync/atomic"
	"time"
)

type endpoint struct {
	binding Binding
	product string
	session *sessionCache
}

func bind(b Binding, product string) (endpoint, error) {
	u, err := url.Parse(b.Origin)
	if err != nil || u.Hostname() == "" || b.Origin != u.Scheme+"://"+u.Host || u.User != nil || !validID(b.Tenant) || !validID(b.Workspace) {
		return endpoint{}, InvalidRequest
	}
	if u.Scheme != "https" && !(b.AllowLoopbackHTTP && u.Scheme == "http" && net.ParseIP(u.Hostname()).IsLoopback()) {
		return endpoint{}, Denied
	}
	if b.Token == nil {
		return endpoint{}, Denied
	}
	if b.Roots != nil {
		b.Roots = b.Roots.Clone()
	}
	return endpoint{b, product, &sessionCache{gate: make(chan struct{}, 1)}}, nil
}

// A reused connection can cause net/http to retry a POST bearing an
// Idempotency-Key. Use one fresh HTTP/1 transport per intentional operation.
func (e endpoint) post(ctx context.Context, path, access string, body []byte) ([]byte, error) {

	if ctx.Err() != nil {
		return nil, Cancelled
	}
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	b := e.binding
	token, err := b.Token(ctx)
	if ctx.Err() != nil {
		return nil, Cancelled
	}
	if err != nil {
		return nil, Unavailable
	}
	if strings.HasPrefix(token, strings.ToLower(e.product)+"_r1_") {
		token, err = e.sessionToken(ctx, token)
		if err != nil {
			return nil, err
		}
	}
	if !strings.HasPrefix(token, strings.ToLower(e.product)+"_w1_") || strings.ContainsAny(token, " \t\r\n") {
		return nil, Denied
	}
	return e.send(ctx, path, access, body, token)
}

func (e endpoint) send(ctx context.Context, path, access string, body []byte, token string) ([]byte, error) {
	secret := access != ""
	b := e.binding
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, b.Origin+path, bytes.NewReader(body))
	if err != nil {
		return nil, InvalidRequest
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("X-"+e.product+"-Tenant-Account", b.Tenant)
	req.Header.Set("X-"+e.product+"-Workspace", b.Workspace)
	if secret {
		req.Header.Set("Idempotency-Key", access)
	} else {
		req.Header.Set("Content-Type", "application/json")
	}
	tr := &http.Transport{
		DisableCompression:     true,
		DisableKeepAlives:      true,
		TLSClientConfig:        &tls.Config{MinVersion: tls.VersionTLS12, RootCAs: b.Roots},
		MaxResponseHeaderBytes: 32 << 10,
	}
	if ctx.Err() != nil {
		return nil, Cancelled
	}
	// RoundTrip never follows redirects. This transport has no proxy or cookie jar.
	// A failed dial or TLS handshake cannot have reached the application.
	var connected atomic.Bool
	trace := &httptrace.ClientTrace{GotConn: func(httptrace.GotConnInfo) { connected.Store(true) }}
	req = req.WithContext(httptrace.WithClientTrace(ctx, trace))
	res, err := tr.RoundTrip(req)
	if err != nil {
		return nil, interrupted(ctx, secret && connected.Load())
	}
	defer res.Body.Close()
	if path == "/v1/workload/token" && res.StatusCode == http.StatusTooManyRequests {
		return nil, QuotaExceeded
	}
	if res.StatusCode == 401 || res.StatusCode == 403 {
		return nil, Denied
	}
	raw, err := io.ReadAll(io.LimitReader(res.Body, (1<<20)+1))
	if err != nil || ctx.Err() != nil {
		clear(raw)
		return nil, interrupted(ctx, secret)
	}
	media, _, parseErr := mime.ParseMediaType(res.Header.Get("Content-Type"))
	valid := len(raw) <= 1<<20 && media == "application/json" && parseErr == nil && len(res.Header.Values("Content-Type")) == 1 && res.Header.Get("Content-Encoding") == ""
	if res.StatusCode == 200 {
		if !valid {
			clear(raw)
			return nil, IntegrityFailure
		}
		return raw, nil
	}
	defer clear(raw)
	if valid {
		fields, ok := object(raw)
		if ok && (((secret || path == "/v1/flags/evaluate" || strings.HasPrefix(path, "/v1/agents/")) && len(fields) == 1) || (path == "/v1/config/read" && len(fields) == 2 && str(fields["contract"]) == ConfigContract)) {
			code := Error(str(fields["error"]))
			switch res.StatusCode {
			case 400:
				if code == InvalidRequest || code == "explicit_context_required" {
					return nil, InvalidRequest
				}
			case 404:
				if code == NotFound {
					return nil, code
				}
			case 409:
				if code == Conflict || secret && (code == Uncertain || code == IdempotencyConflict) {
					return nil, code
				}
			case 422:
				if code == Unsupported {
					return nil, code
				}
			case 429:
				if code == QuotaExceeded {
					return nil, code
				}
			case 503:
				if code == Unavailable || code == IntegrityFailure {
					return nil, code
				}
			}
		}
	}
	return nil, interrupted(ctx, secret)
}

func interrupted(ctx context.Context, secret bool) error {
	if secret {
		return Uncertain
	}
	if ctx.Err() != nil {
		return Cancelled
	}
	return Unavailable
}
