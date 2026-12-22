// Package gcpkms wraps data keys under a single Google Cloud KMS CryptoKey.
package gcpkms

import (
	"bytes"
	"context"
	"hash/crc32"

	"crypto/tls"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"

	"github.com/kitsyai/cnos/packages/go/keyprovider"
)

const Adapter = "gcp-kms-v1"
const endpoint = "https://cloudkms.googleapis.com/v1/"
const limit = 128 << 10

var resource = regexp.MustCompile(`^(projects/[a-z0-9-]+/locations/[a-z0-9-]+/keyRings/[A-Za-z0-9_-]+/cryptoKeys/[A-Za-z0-9_-]+)/cryptoKeyVersions/[1-9][0-9]*$`)
var bearer = regexp.MustCompile(`^[A-Za-z0-9._~+/-]+=*$`)

type driver struct {
	active, parent, tokenFile string
	transport                 http.RoundTripper
}

// Factory registers the fixed HTTPS endpoint and rotating token file driver.
func Factory() keyprovider.Factory { return keyprovider.Factory{Name: Adapter, Open: open} }
func open(b keyprovider.Binding) (keyprovider.Driver, error) {
	m := resource.FindStringSubmatch(b.ActiveVersion)
	if m == nil || !filepath.IsAbs(b.CredentialFile) {
		return nil, keyprovider.ErrRefused
	}
	for _, ref := range b.HistoricalVersions {
		parts := resource.FindStringSubmatch(ref)
		if parts == nil || parts[1] != m[1] {
			return nil, keyprovider.ErrRefused
		}
	}
	return &driver{active: b.ActiveVersion, parent: m[1], tokenFile: b.CredentialFile,
		transport: &http.Transport{DisableKeepAlives: true, DisableCompression: true, MaxResponseHeaderBytes: 16384, TLSClientConfig: &tls.Config{MinVersion: tls.VersionTLS12}}}, nil
}
func crc(b []byte) uint32     { return crc32.Checksum(b, crc32.MakeTable(crc32.Castagnoli)) }
func decimal(n uint32) string { return strconv.FormatUint(uint64(n), 10) }

type response struct {
	Name                                                               string
	Plaintext, Ciphertext                                              []byte
	PlaintextCrc32c, CiphertextCrc32c                                  string
	VerifiedPlaintextCrc32c, VerifiedAdditionalAuthenticatedDataCrc32c bool
}

func (k *driver) token() (string, error) {
	f, err := os.Open(k.tokenFile)
	if err != nil {
		return "", keyprovider.ErrRefused
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || !info.Mode().IsRegular() || info.Mode().Perm()&0077 != 0 {
		return "", keyprovider.ErrRefused
	}
	data, err := io.ReadAll(io.LimitReader(f, 8193))
	defer clear(data)
	s := strings.TrimSuffix(string(data), "\n")
	if err != nil || len(data) > 8192 || !bearer.MatchString(s) {
		return "", keyprovider.ErrRefused
	}
	return s, nil
}

// One fresh connection per attempt. No redirects, proxy discovery or retries.
// After dispatch only explicit provider refusals establish a non-effect.
func (k *driver) call(ctx context.Context, path, field string, data, a []byte, dataCRC, aCRC uint32) (response, error) {
	var result response
	if ctx.Err() != nil {
		return result, keyprovider.ErrRefused
	}
	token, err := k.token()
	if err != nil {
		return result, err
	}
	body, err := json.Marshal(map[string]any{field: data, field + "Crc32c": decimal(dataCRC), "additionalAuthenticatedData": a, "additionalAuthenticatedDataCrc32c": decimal(aCRC)})
	if err != nil {
		return result, keyprovider.ErrRefused
	}
	// RoundTrip may finish reading the request asynchronously.

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint+path, bytes.NewReader(body))
	if err != nil {
		return result, keyprovider.ErrRefused
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json")
	res, err := k.transport.RoundTrip(req)
	if err != nil {
		return result, keyprovider.ErrUncertain
	}
	defer res.Body.Close()
	switch res.StatusCode {
	case 400, 401, 403, 404, 429:
		return result, keyprovider.ErrRefused
	case 200:
	default:
		return result, keyprovider.ErrUncertain
	}
	raw, err := io.ReadAll(io.LimitReader(res.Body, limit+1))
	defer clear(raw)
	if err != nil || len(raw) > limit || json.Unmarshal(raw, &result) != nil || ctx.Err() != nil {
		clear(result.Plaintext)
		return response{}, keyprovider.ErrUncertain
	}
	return result, nil
}

func (d *driver) Wrap(ctx context.Context, key, a []byte) ([]byte, error) {
	r, err := d.call(ctx, d.active+":encrypt", "plaintext", key, a, crc(key), crc(a))
	clear(r.Plaintext)
	if err != nil {
		return nil, err
	}
	if r.Name != d.active || !r.VerifiedPlaintextCrc32c || !r.VerifiedAdditionalAuthenticatedDataCrc32c || len(r.Ciphertext) == 0 || decimal(crc(r.Ciphertext)) != r.CiphertextCrc32c {
		return nil, keyprovider.ErrUncertain
	}
	return r.Ciphertext, nil
}
func (d *driver) Unwrap(ctx context.Context, ciphertext []byte, _ string, a []byte) ([]byte, error) {
	r, err := d.call(ctx, d.parent+":decrypt", "ciphertext", ciphertext, a, crc(ciphertext), crc(a))
	if err != nil {
		return nil, err
	}
	if len(r.Plaintext) != 32 || decimal(crc(r.Plaintext)) != r.PlaintextCrc32c {
		clear(r.Plaintext)
		return nil, keyprovider.ErrUncertain
	}
	return r.Plaintext, nil
}
