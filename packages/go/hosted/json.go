package hosted

import (
	"context"
	"encoding/json"
)

// ReadJSON accepts only config/cnos/v1 requests and returns a closed success
// or failure object. The caller must dispatch by contract before invocation.
func (c *ConfigClient) ReadJSON(ctx context.Context, raw []byte) []byte {
	if len(raw) > 16<<10 {
		return failure(ConfigContract, InvalidRequest)
	}
	f, ok := object(raw)
	var keys []string
	if !ok || len(f) != 8 || json.Unmarshal(f["keys"], &keys) != nil {
		return failure(ConfigContract, InvalidRequest)
	}
	s := ConfigRequest{Contract: str(f["contract"]), Tenant: str(f["tenant_account"]), Workspace: str(f["workspace"]), Repository: str(f["repository"]), Revision: str(f["revision"]), AuthoringWorkspace: str(f["authoring_workspace"]), Profile: str(f["profile"]), Keys: keys}
	result, err := c.ReadConfig(ctx, s)
	if err != nil {
		return failure(ConfigContract, err)
	}
	out, err := json.Marshal(result)
	if err != nil || len(out) > 1<<20 {
		return failure(ConfigContract, IntegrityFailure)
	}
	return out
}

// ReadJSON translates a vault/secret/v1 request to a Kaa access. Returned
// success bytes contain secret material. Do not log or persist them.
func (c *VaultClient) ReadJSON(ctx context.Context, raw []byte) []byte {
	if len(raw) > 16<<10 {
		return failure(SecretContract, InvalidRequest)
	}
	f, ok := object(raw)
	d, valid := descriptor(f["secret"])
	if !ok || len(f) != 5 || !valid {
		return failure(SecretContract, InvalidRequest)
	}
	s := SecretRequest{Contract: str(f["contract"]), Tenant: str(f["tenant_account"]), Workspace: str(f["workspace"]), AccessID: str(f["access_id"]), Secret: d}
	payload, err := c.ReadSecret(ctx, s)
	if err != nil {
		return failure(SecretContract, err)
	}
	defer clear(payload)
	out, _ := json.Marshal(struct {
		Contract string `json:"contract"`
		Payload  []byte `json:"payload_base64"`
	}{SecretContract, payload})
	return out
}

func failure(contract string, err error) []byte {
	code, ok := err.(Error)
	if !ok {
		code = Unavailable
	}
	out, _ := json.Marshal(struct {
		Contract string `json:"contract"`
		Error    Error  `json:"error"`
	}{contract, code})
	return out
}
