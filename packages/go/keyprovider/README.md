# Key providers for Go

Use a key provider to wrap a 32-byte data key. Use a CNOS vault to read
a secret value. Access to a vault does not confer KMS capabilities.

Register trusted drivers explicitly with `keyprovider.NewRegistry(gcpkms.Factory())`.
Call `Open` on that registry with a trusted binding per key and policy generation.
Supply a deterministic Context function that unambiguously binds the immutable
version and application AAD. The application must include the authorized tenant
and object identity in that AAD, enforce grants, manage leases and audit outcomes.
Do not construct bindings from workload requests. No global current tenant exists.

Google Cloud KMS uses one symmetric CryptoKey per binding. Supply the full active
cryptoKeyVersions resource, optional historical versions of that same key, and an
absolute path to an owner-only rotating OAuth access token file. Writes target
the active version. Persist the returned version with the wrapped bytes.
Reads accept only listed versions. Clear data keys after use. Each call makes
at most one attempt with a five-second deadline. Reconcile ErrUncertain before
further action. No fallback to environment secrets or another key is attempted.

Protocol tests use simulated responses. Live KMS qualification is pending.
