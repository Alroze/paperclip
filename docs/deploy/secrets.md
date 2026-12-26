---
title: Secrets Management
summary: Master key, encryption, and strict mode
---

Paperclip encrypts secrets at rest using a local master key. Agent environment variables that contain sensitive values (API keys, tokens) are stored as encrypted secret references.

## Custody Boundaries

Paperclip protects secret values up to the moment they are handed to an agent
or workload:

- Storage: values are encrypted at rest by the active provider. The local
  provider keeps them encrypted with a key that never leaves the host.
- Transport: values are decrypted server-side and injected into the agent
  process environment, SSH command env, sandbox driver, or HTTP request
  immediately before the call. Paperclip does not return decrypted values to
  the web app.
- Audit: each resolution records a non-sensitive event (secret id, version,
  provider id, consumer, outcome) without the value or provider credentials.

Once a value reaches the consuming process, Paperclip can no longer guarantee
secrecy. The agent (or sandbox, or remote host) can read the value, write it to
its own logs or transcript, or pass it to downstream tools. Treat any secret
you bind to an agent as exposed to that agent. Limit blast radius with bindings
(only bind what each agent needs), short-lived provider credentials where the
provider supports them, and rotation when an agent transcript or downstream
system might have captured a value.

Paperclip masks the resolved value of each secret-bound environment variable in
the run output that it stores: the run log, the run excerpts, and the run
transcript events. This applies to local and native runs. The mask is
`***REDACTED***`. Paperclip masks only exact text: the full value, the value
without outer whitespace, its JSON-escaped form, and each line of a multi-line
value. Paperclip does not mask a value or line that has fewer than 8
characters. This mask prevents accidental leaks. It is not a security boundary:
an agent can change a value (for example, encode it in base64) before it prints
it.

## Using Secrets In Runs

Creating a company secret does not automatically create an environment variable.
You use a secret by binding it into an agent, project, environment, or plugin
configuration field that supports secret references.

For agent and project environment variables:

1. Create or link the secret in `Company Settings > Secrets`.
2. Open the agent's `Environment variables` field, or the project's `Env`
   field.
3. Add the environment variable key the process expects, such as `GH_TOKEN` or
   `OPENAI_API_KEY`.
4. Set the row source to `Secret`, select the stored secret, and choose either
   `latest` or a pinned version.

At runtime, Paperclip resolves the selected secret server-side and injects the
resolved value under the env key from the binding row. The stored secret name
can be human-readable; the binding key is what the agent process receives.

Project env applies to every issue run in that project. When a project env key
matches an agent env key, the project value wins before Paperclip injects its
own `PAPERCLIP_*` runtime variables.

Separately from env bindings, the **server itself** consumes a company secret
named `GITHUB_TOKEN`, `GH_TOKEN`, or `PAPERCLIP_GITHUB_TOKEN` (by name, no
binding needed) to authenticate server-side git operations — cloning private
GitHub repos for repo-only project workspaces and refreshing worktree base
refs. See
[Execution workspaces](../guides/board-operator/execution-workspaces-and-runtime-services.md#private-repositories-and-repo-only-project-workspaces).

## User-Specific Secrets

User-specific secrets let a shared agent or project declare a slot such as
`github_api_token`, then resolve the value owned by the run's responsible user
at dispatch time. The environment binding stores only the definition key:

```json
{
  "env": {
    "GITHUB_TOKEN": {
      "type": "user_secret_ref",
      "key": "github_api_token",
      "required": true,
      "allowMissingOverride": false
    }
  }
}
```

Paperclip stores the feature as value-free metadata plus the user's own secret
value record:

- `user_secret_definitions`: company-level metadata for the reusable slot.
- `user_secret_declarations`: target/config-path declarations for
  `user_secret_ref` bindings, including required/optional policy.
- `company_secrets` rows with `scope = "user"`, `owner_user_id`, and
  `user_secret_definition_id`: the current user's actual value record.
- `company_secret_versions`: encrypted or provider-backed version metadata for
  the value record.

Organization administrators manage definitions and coverage. Individual users manage
their own values. Administrative coverage views must stay metadata-only: they can
show missing, configured, inactive, provider, and vault status, but not
plaintext values, raw external refs, provider credentials, or provider error
payloads.

Required user-secret refs fail closed when the responsible user is missing,
the definition is missing, or the responsible user has no active value.
Optional refs may omit the env var. They must not inject blank credentials or
fall back to another user's value.

### Vault Placement

User-scoped values can use the same provider families as company secrets:

- `local_encrypted`: the default local path. It is appropriate for local
  trusted installs and small self-hosted deployments. The same master key
  protects both company and user-scoped values.
- `aws_secrets_manager`: the hosted/provider-vault path. Use it when the
  deployment already relies on AWS Secrets Manager, KMS, CloudTrail, and
  infrastructure IAM for custody.
- Dedicated provider vaults: optional. Use a dedicated vault only when you need
  a separate AWS account, Region, KMS key, prefix, retention posture, or
  import boundary for user-owned values. Do not create one vault per user by
  default; prefer one vault per environment or compliance boundary.

A user-secret definition can carry provider and vault defaults. A user's value
may also carry provider/vault metadata when the implementation path supports
overrides. In both cases, provider vault config contains non-secret routing
metadata only. Provider credentials still come from deployment infrastructure
identity, not from Paperclip secrets.

### External Reference Naming

External vault references are secret-adjacent metadata. Treat paths, ARNs,
versions, aliases, and tags as operationally sensitive even though they are not
plaintext secret values.

Recommended external ref shape for operator-owned AWS paths:

```text
paperclip-ext/{environment}/{company-id}/user-secrets/{definition-key}/{opaque-owner-id}
```

Guidance:

- Use the user-secret definition key for the credential type, such as
  `github_api_token`.
- Use an opaque stable user id or one-way mapped subject id for the owner
  segment. Avoid emails, personal names, customer names, OAuth scopes, or
  ticket identifiers in provider paths.
- Keep provider metadata value-free. Safe metadata examples are provider id,
  vault id, Region, KMS key id or alias, tag counts, and fingerprint hashes.
  Do not store raw AWS descriptions, full tag maps, token scopes, provider
  error bodies, or anything copied from the secret value.
- Keep Paperclip-managed AWS values under the Paperclip managed namespace.
  External refs under that namespace are blocked by guardrails; use the
  Paperclip-managed flow when Paperclip should create and rotate the value.

### IAM Caveats

Paperclip enforces company scoping, responsible-user derivation, declaration
policy, current-user value APIs, redaction, and access-event metadata. It does
not replace the IAM policy of an external vault.

For AWS Secrets Manager, the Paperclip runtime role needs `GetSecretValue` and
any required KMS decrypt permission for every user-scoped value it may resolve.
If you link user-specific external refs outside the Paperclip managed prefix,
scope those permissions to the approved external prefixes and KMS keys. AWS
tag/name filters help operators search, but they are not a reliable permission
boundary for resolution.

If stronger provider-side isolation is required, split user-secret workloads by
provider vault, AWS account, Region, prefix, or runtime role before linking the
refs. Paperclip can prevent an agent from choosing another credential owner,
but a runtime role with broad external vault read permissions can still read
what IAM allows if another code path is introduced outside Paperclip.

## Default Provider: `local_encrypted`

Secrets are encrypted with a local master key stored at:

```
~/.paperclip/instances/default/secrets/master.key
```

This key is auto-created during onboarding. The key never leaves your machine.
Paperclip best-effort enforces `0600` permissions when it creates or loads the
key file. `paperclipai doctor` and the provider health API warn when the file is
readable by group or other users.

Back up the key file together with database backups. A database backup without
the key cannot decrypt local secrets, and a key backup without the database
metadata is not enough to restore named secret versions.

## Configuration

### CLI Setup

Onboarding writes default secrets config:

```sh
pnpm paperclipai onboard
```

Update secrets settings:

```sh
pnpm paperclipai configure --section secrets
```

Validate secrets config:

```sh
pnpm paperclipai doctor
npx paperclipai secrets doctor --company-id <company-id>
```

### Environment Overrides

| Variable | Description |
|----------|-------------|
| `PAPERCLIP_SECRETS_MASTER_KEY` | 32-byte key as base64, hex, or raw string |
| `PAPERCLIP_SECRETS_MASTER_KEY_FILE` | Custom key file path |
| `PAPERCLIP_SECRETS_STRICT_MODE` | Set to `true` to enforce secret refs |

## Strict Mode

When strict mode is enabled, sensitive env keys (matching `*_API_KEY`, `*_TOKEN`, `*_SECRET`) must use secret references instead of inline plain values.

```sh
PAPERCLIP_SECRETS_STRICT_MODE=true
```

Recommended for any deployment beyond local trusted.

Authenticated deployments default strict mode on unless explicitly overridden by
configuration or `PAPERCLIP_SECRETS_STRICT_MODE=false`.

## External References

Provider-owned secrets can be linked without copying values into Paperclip by
using `managedMode: "external_reference"` plus a provider `externalRef`.
Paperclip stores metadata and a non-sensitive fingerprint, never the value.
Runtime resolution remains server-side and binding-enforced.

The built-in AWS, GCP, and Vault provider IDs currently accept external
reference metadata, but runtime resolution requires provider configuration in the
deployment. Their provider health check reports this as a warning until
configured.

For hosted Paperclip Cloud on AWS, see the AWS Secrets Manager operational
contract — required env vars, IAM/KMS scoping, naming and tag conventions, and
backup/rotation/incident runbooks — in `doc/SECRETS-AWS-PROVIDER.md`.

## Provider Vaults

A *provider vault* is a named, company-scoped configuration that points secret
material at one of the supported provider backends. Each company can configure
multiple vaults, including more than one vault per provider family, and pick a
default vault per family for new secret operations. Existing secrets created
before any vault was configured continue to resolve through the deployment-level
default provider — no migration is required.

### Where to configure

Open `Organization Settings → Secrets` in the web app and switch to the
`Provider vaults` tab. From there you can:

- Create a vault for any supported provider family.
- Edit the non-secret config of an existing vault.
- Set one ready vault per provider family as the company default.
- Disable a vault (a soft delete that keeps audit history).
- Run a health check against a vault and read the latest result inline.

The same operations are exposed under
`/api/companies/{companyId}/secret-provider-configs` for automation. See the
[secrets API reference](/api/secrets#provider-vaults) for the full route table.

### Custody Of Provider Credentials

Provider vaults intentionally store only **non-sensitive** configuration:
region, project id, namespace, prefix, KMS key id, mount path, address, and
similar routing metadata. The API, UI, and activity log never accept, return,
or display provider credential values. Submitting fields with names like
`accessKeyId`, `secretAccessKey`, `token`, `password`, `serviceAccountJson`,
`privateKey`, `keyFile`, `unsealKey`, or any common credential alias is rejected
at validation time.

That keeps the bootstrap rule from the AWS provider applicable to every
provider family: **provider credentials live in deployment infrastructure
identity, not in Paperclip company secrets**. Allowed credential sources are
workload identity attached to the Paperclip server (instance profile, IRSA, ECS
task role), `AWS_PROFILE` / SSO / shared config for local runs, an orchestrator
secret store that boots the server, or short-lived shell credentials for local
development. Do not paste long-lived API keys into the vault config.

### Vault Status

Each vault carries a status that drives what the runtime can do with it:

| Status        | Meaning                                                                                       |
|---------------|-----------------------------------------------------------------------------------------------|
| `ready`       | Selectable for create/rotate/resolve. Eligible to be the default.                             |
| `warning`     | Saved config exists but health needs attention (for example missing AWS env). Still selectable. |
| `coming_soon` | Visible and editable as draft metadata, but locked out of all runtime operations.            |
| `disabled`    | Soft-deleted. Hidden from the secret create/rotate flow.                                      |

`gcp_secret_manager` and `vault` are pinned to `coming_soon` until their
runtime modules ship. The settings UI lets you save draft configuration for
those providers (and surfaces them on the vault list), but secret create,
rotate, and resolve calls that target a coming-soon vault fail with a clear
runtime-locked error.

### Default Vault Behavior

A company can mark **one** ready (or warning) vault per provider family as the
default. The secret create and rotate dialogs preselect the default vault for
the chosen provider so operators don't have to remember which vault to pick.
Coming-soon and disabled vaults cannot be marked default; attempting to do so
returns a validation error. Setting a new default automatically clears the
previous default for that provider.

If a secret is created without any `providerConfigId` (no vaults exist yet, or
the operator clears the selector), runtime resolution falls back to the
deployment-level provider configuration — the same path existing installs use.
This keeps secrets created before any provider vault was configured working
without migration. Picking the default in the UI is an explicit selection, not
a runtime fallback: the create call still sends an explicit `providerConfigId`.

### Multiple Vaults Per Provider

Multiple vaults from the same provider family are first-class. Common patterns:

- Two AWS vaults pointing at different regions or KMS keys for environment
  separation.
- A staging Vault address alongside a production address.
- A dedicated GCP project for a single product line while the rest of the
  company uses another.

Each vault has its own display name, status, default flag, and health record.
Operators choose the vault explicitly when creating or rotating a secret; the
default vault is preselected to avoid accidental routing to the wrong account.

### Per-Vault Health Checks

`POST /api/secret-provider-configs/{id}/health` runs a provider-specific health
probe and stores the result on the vault row. The settings UI exposes the same
action and renders the result inline. Health responses include a status,
operator-facing message, and structured guidance (such as missing env var
names, expected credential sources, and backup reminders). They never include
provider credentials or secret values. Coming-soon vaults always return a
`runtime_locked` health code and never call into provider modules.

### Provider-Specific Notes

**Local encrypted vaults** wrap the existing `local_encrypted` provider. The
master key path and rotation guidance described above still applies. A local
vault config is mostly bookkeeping plus an explicit acknowledgement that the
key file is backed up alongside the database.

**AWS Secrets Manager vaults** read the per-vault `region`, `namespace`,
`secretNamePrefix`, `kmsKeyId`, `ownerTag`, and `environmentTag` to route
managed writes and external-reference reads. The vault config supplements (and
can override) the deployment-level `PAPERCLIP_SECRETS_AWS_*` env. Bootstrap
credentials still come from the AWS SDK default credential chain — see
`doc/SECRETS-AWS-PROVIDER.md` for the full IAM and KMS contract.

**GCP Secret Manager** and **HashiCorp Vault** vaults are coming soon. You can
save draft `projectId`, `location`, `namespace`, `address`, and `mountPath`
metadata so the company is ready to flip them on when the provider modules
ship. Vault `address` values must be origin-only `http(s)://host[:port]` URLs;
addresses with embedded credentials, paths, query strings, or fragments are
rejected.

### Remote Import From AWS Vaults

AWS provider vaults can import existing AWS Secrets Manager entries as
Paperclip `external_reference` secrets. This is a metadata-only link: Paperclip
stores the AWS ARN/path, a fingerprint/version reference, and binding metadata.
It does not read, copy, store, log, or display the remote plaintext secret
value during preview or import.

Operator flow in the web app:

1. Open `Company Settings -> Secrets`.
2. Confirm at least one AWS provider vault is `ready` or `warning`.
3. In the `Secrets` tab, choose `Import from vault`.
4. Select an AWS vault, search the remote inventory, and load more pages as
   needed.
5. Check the rows to import, review/edit the Paperclip name and key, then
   submit.
6. Review the result summary for created, skipped, and failed rows.

The preview list is intentionally paged and search-first. AWS accounts can have
large per-Region inventories, and `ListSecrets` returns opaque `NextToken`
cursors. Do not expect Paperclip to crawl a whole account in the background;
load pages deliberately and retry throttled requests with backoff.

Remote import exposes AWS secret metadata visible to the Paperclip runtime
role, including names/ARNs and safe derived fields such as dates, whether a
description or KMS key exists, and tag count. Treat names, ARNs, tags, and
search text as operational metadata that may be sensitive. The API and activity
log must not store raw descriptions, tags, plaintext values, provider
credentials, or raw AWS error blobs.

Required AWS posture:

- Preview needs optional `secretsmanager:ListSecrets` permission on
  `Resource: "*"`. AWS does not support constraining `ListSecrets` to
  individual secret ARNs or tags as an IAM boundary.
- Preview/import must not call `secretsmanager:GetSecretValue`,
  `secretsmanager:BatchGetSecretValue`, or KMS decrypt.
- Runtime resolution of an imported reference still needs
  `secretsmanager:GetSecretValue` on the selected external ARN/path and KMS
  decrypt when that secret uses a customer-managed key.
- Keep managed create/rotate/delete permissions scoped to the Paperclip
  deployment prefix. Do not broaden managed write/delete permissions just
  because import inventory is enabled.

Safe scoping comes from deployment posture rather than AWS list filtering:
dedicated Paperclip runtime roles per environment/account, AWS vaults pointed at
the intended account and Region, import-enabled roles only where inventory
exposure is acceptable, and user-only access to the import routes. Tags and
name filters are search aids, not a permission model.

If import preview fails:

- `AccessDenied` or `not authorized`: the runtime role is missing
  `secretsmanager:ListSecrets`; add the optional inventory statement only if
  remote import should be enabled for that vault.
- Throttling: retry after a short delay and narrow the search before loading
  more pages.
- Invalid cursor: refresh the preview; AWS `NextToken` values are opaque and
  can expire or become stale.
- Runtime resolution failure after import: verify `GetSecretValue` and KMS
  decrypt scope for the selected external secret. Being visible in inventory is
  not proof that the runtime role can read the value.

### Bitwarden Secrets Manager Vaults

`bitwarden_secrets_manager` stores Paperclip secrets in Bitwarden Secrets Manager
and can also link secrets that already exist there. Linked secrets keep only the
Bitwarden secret UUID in Paperclip and are read live at execution time; values
are never copied into Paperclip.

Create a vault of this type under **Secrets > Vaults > Add vault** with:

| Setting | Required | Notes |
| ------- | -------- | ----- |
| Organization ID | yes | UUID of the Bitwarden organization. Secrets from other organizations are refused at resolve time. |
| Region | no | `US` (default) or `EU`. Selects `api.bitwarden.com`/`identity.bitwarden.com` or the `.eu` hosts. |
| Project ID | no | UUID of the Bitwarden project that Paperclip-created secrets go into. Without it the vault is link-only and creating a Paperclip-managed secret in it is refused. |

The machine-account **access token** is bootstrap credential material and is
never stored in vault config or `company_secrets` (vault config rejects it). Give
it to the Paperclip server runtime instead:

| Env var | Purpose |
| ------- | ------- |
| `PAPERCLIP_SECRETS_BITWARDEN_ACCESS_TOKEN` | Machine-account access token. |
| `PAPERCLIP_SECRETS_BITWARDEN_ACCESS_TOKEN_FILE` | Path to a file containing the token (used when the variable above is unset). |
| `PAPERCLIP_SECRETS_BITWARDEN_ORGANIZATION_ID` | Deployment-level organization ID, used when no provider vault is selected (for example `PAPERCLIP_SECRETS_PROVIDER=bitwarden_secrets_manager`). |
| `PAPERCLIP_SECRETS_BITWARDEN_REGION` | Deployment-level region, `US` or `EU`. |
| `PAPERCLIP_SECRETS_BITWARDEN_PROJECT_ID` | Deployment-level project for Paperclip-created secrets. |
| `PAPERCLIP_SECRETS_BITWARDEN_DEPLOYMENT_ID` | Scope segment used in managed secret keys when no vault is selected (default `default`). |

Grant the machine account read access to the projects whose secrets Paperclip
should link. The server loads the native `@bitwarden/sdk-napi` module lazily the
first time a Bitwarden vault is used, so instances that do not use Bitwarden
never load it. If the module or its platform package is missing, the vault's
health check reports that clearly instead of failing at startup.

**Importing existing secrets.** Use **Import secrets from it** on the vault, the
same flow as AWS. Paperclip lists the organization's secrets by key name with
their project name (search filters by key) and you tick the ones to link; no
UUIDs are typed. Listing never returns values: the SDK reports only ids and keys
for the list, and to show project names Paperclip looks up placement for the
visible page only and discards the response bodies server-side.

**Writing.** The machine account needs read access to linked secrets and write
access to the configured project. Writes it cannot perform fail with an
"access denied, needs write access to the project" error.

| Action | Paperclip-managed (created by Paperclip) | Linked (existing secret) |
| ------ | ---------------------------------------- | ------------------------ |
| Create | Creates `paperclip/<vault id>/<company id>/<secret key>` in the project, with an ownership note (`paperclip:managed-by=paperclip` plus deployment, company and secret key). | Link by UUID or import; nothing is written. |
| Replace value | Updates the same Bitwarden secret in place, only if its note matches this deployment/company/key. | Updates the Bitwarden secret value, keeping its key, note and project. |
| Archive | Leaves the Bitwarden secret in place (Bitwarden has no versions or soft delete). | Leaves it untouched. |
| Delete | Deletes the Bitwarden secret, after re-checking the ownership note. | Never deletes the Bitwarden secret; only the Paperclip reference goes away. |

Bitwarden has no version history, so replaced values cannot be rolled back from
Paperclip, and archiving a linked secret does not restore its previous value
(AWS does). Secrets carrying the Paperclip ownership note are shown in import
lists but cannot be linked as external references.

### Setting Up Bitwarden For Paperclip

The vault form shows these steps as collapsible "How to set this up in Bitwarden" panels, and the vault row shows which prerequisite is failing after a health check.

1. Secrets Manager must be enabled for the organization (it is a separate subscription from the password manager). Note the region: US is bitwarden.com, EU is bitwarden.eu, and the vault's region must match. See https://bitwarden.com/help/secrets-manager-overview/.
2. Find the organization ID: in Secrets Manager, copy the UUID after `/organizations/` in the address bar, or take it from the organization settings.
3. Optional, for write support: create a project for Paperclip-managed secrets (https://bitwarden.com/help/projects/) and set its ID as `projectId` on the vault. Without it the vault is link-only: Paperclip can link and read existing secrets but cannot create or change any.
4. Create a machine account (Secrets Manager, Machine accounts, New; https://bitwarden.com/help/machine-accounts/). Grant it "Can read" on projects you only link and "Can read, write" on the Paperclip project.
5. Create an access token on the machine account (https://bitwarden.com/help/access-tokens/). Bitwarden shows it once; note the expiry and replace the token before it lapses.
6. Put the token on the server, never in the UI. Paste it into `cat` so it stays out of shell history:

```
umask 077
mkdir -p ~/.paperclip
cat > ~/.paperclip/bitwarden-token
# paste the access token, press Enter, then Ctrl-D
```

For an install made with `paperclipai service install` (a systemd user unit named `paperclipai`; `%h` is the service user's home, adjust if your instance home differs):

```
systemctl --user edit paperclipai

[Service]
Environment=PAPERCLIP_SECRETS_BITWARDEN_ACCESS_TOKEN_FILE=%h/.paperclip/bitwarden-token
```

Then run `paperclipai service restart` (or restart the service in your own process manager with the variable set) and use "Check connection". Failing prerequisites are reported as: no access token on the server, SDK not available on this platform, organization or token rejected (check organization ID, region, token expiry), and machine account lacking write access to the project.

Keep in sync lists the vault on the chosen interval and links new secrets. It archives only secrets that sync created, and only after they are missing from two consecutive complete listings; a failed or partial listing archives nothing. It never deletes secrets in Paperclip or Bitwarden.

### Keeping A Vault In Sync

AWS and Bitwarden vaults have a **Keep in sync** setting (off by default; existing
vaults are unchanged). When on, the server reconciles the vault with Paperclip
using the same listing and import rules as **Import secrets from it**. The
check interval is a per-vault setting (`sync.intervalMinutes`, whole minutes from
5 to 1440, default 5). The background job wakes on a fixed five-minute grid and
runs a vault only when it is due (last attempt plus its interval), so a vault is
checked at the first grid tick at or after it becomes due. **Sync now** in the
vault menu runs the same code immediately; it is refused while a sync of that
vault is running and rate limited to one run per 30 seconds per vault:

- A secret in the vault that Paperclip does not know yet is linked as an
  external-reference secret, named after the remote secret. Values are never
  copied; they keep resolving live.
- A name or key that already exists in Paperclip is skipped and counted as a
  conflict; existing secrets are never overwritten or renamed.
- Secrets created by Paperclip in that vault, and secrets already linked, are
  never imported again.
- If a remote secret is renamed, the Paperclip secret's name follows only when
  sync created it and nobody renamed it in Paperclip since.
- A synced secret that disappears from the vault is archived only after it is
  missing from two consecutive complete listings. A failed or incomplete listing
  never archives anything. Sync never deletes, and it never touches secrets you
  linked by hand.

The vault row shows the last run time, counts of linked, renamed, archived and
skipped secrets, and the last error. The work is scheduled on the shared work
scheduler: with no sync-enabled vault nothing runs. A sync-enabled vault polls
the external service, so the instance reports local work and will not idle-sleep
while one is configured.

### Backup And Restore

Each provider family has a different backup story:

- `local_encrypted`: back up the local master key file and the Paperclip
  database together. Either alone is not enough to restore the encrypted
  values, and the vault row only records the path and acknowledgement, not the
  key bytes. This includes user-scoped values: the database holds
  `user_secret_definitions`, `user_secret_declarations`,
  `company_secrets.scope = "user"` rows, version metadata, and owner ids; the
  key file is required to decrypt their local material.
- `aws_secrets_manager`: back up Paperclip's database for vault metadata
  (vault id, region, prefix, KMS key id, default flag, bindings, version
  pointers, user-secret definitions/declarations, owner ids, and access-event
  metadata). The actual secret values live in AWS Secrets Manager under the
  configured prefix or operator-owned external refs; restore by pointing the
  same Paperclip company at the same AWS namespace and confirming the runtime
  role still has `GetSecretValue` plus KMS decrypt for both managed and linked
  user-scoped values. The full restore checklist lives in
  `doc/SECRETS-AWS-PROVIDER.md`.
- `gcp_secret_manager` and `vault`: while these are coming soon, only the
  draft vault config exists in Paperclip. Database backups capture it. There
  is nothing to restore on the provider side until runtime support lands.

### AWS Provider Bootstrap Boundary

The AWS Secrets Manager provider cannot bootstrap itself from Paperclip
`company_secrets`. Its initial AWS access must be present before the server can
create or resolve AWS-backed company secrets, regardless of whether you use the
deployment-level default or a per-company vault.

For Paperclip Cloud, provision the server runtime IAM role/workload identity,
KMS key, deployment prefix, and non-secret `PAPERCLIP_SECRETS_AWS_*` environment
configuration before enabling AWS-backed secrets in the web app. For
self-hosted and local runs, use the AWS SDK default credential chain: instance
profile, ECS task role, EKS IRSA/OIDC web identity, AWS SSO/shared config via
`AWS_PROFILE`, or short-lived shell credentials for local development.

Do not store AWS root credentials or long-lived IAM user access keys in
Paperclip secrets. Bootstrap material belongs in infrastructure IAM/workload
identity, the process environment, an AWS profile, or the orchestrator secret
store.

## Moving Secrets Between Vaults

A board user can move Paperclip-managed secrets from one vault to another, for example from the built-in `local_encrypted` vault to a Bitwarden or AWS vault, or back. Use **Move to vault...** on a secret, or **Move secrets to a vault** in the Secrets page menu to move several at once. Through the API:

```
POST /api/companies/:companyId/secrets/move-to-vault
{ "secretIds": ["..."], "targetProvider": "bitwarden_secrets_manager",
  "targetProviderConfigId": "<vault id>", "sourceCleanup": "keep" }
```

The CLI equivalent is `paperclipai secrets move <secretId...> --provider <provider> --vault-id <id> --cleanup keep|delete`.

What stays the same: the secret id, key, name, description, and every binding that points at it (agent environment, projects, plugin secret references, connection credentials, user-secret declarations). Nothing that references the secret needs editing.

What changes: the value is read in server memory, written to the destination through the provider's normal create path (a Bitwarden vault applies its ownership note and needs a `projectId`; AWS applies its tags), and then the secret switches provider, vault and external reference in one database transaction. The switch is guarded by the secret's latest version, so a concurrent rotation aborts the move. If the switch fails after the destination copy exists, that copy is deleted again and the secret is left untouched.

| Source | Eligible | Destination copy | Old copy |
| --- | --- | --- | --- |
| `local_encrypted` managed | yes | created | encrypted material of old versions is destroyed |
| AWS managed | yes | created | kept by default, deleted with `sourceCleanup: "delete"` |
| Bitwarden managed | yes | created | kept by default, deleted with `sourceCleanup: "delete"` |
| Linked (external reference) | no, refused | none | not touched |

Destinations are any active vault of a provider that can store Paperclip-managed values, plus the built-in vault. A Bitwarden vault without a `projectId` is link-only and is refused. Moving a secret into the vault it already lives in is skipped.

Version history does not carry across providers. Earlier version rows stay as metadata (marked destroyed, with no value), and the destination holds a single new current version. A secret with a binding pinned to a specific version is skipped, because that version no longer exists after the move.

A request accepts up to 100 secrets. Each is processed independently and reported as `moved`, `skipped` or `failed` with a safe reason. A failure to delete the old remote copy does not undo the move; it is returned as a warning and logged. Each result is recorded in the activity log without any value. A secret moved into a vault with sync enabled is managed by Paperclip, so the sync does not import it again.

## Migrating Inline Secrets

If you have existing agents with inline API keys in their config, migrate them to encrypted secret refs:

```sh
npx paperclipai secrets migrate-inline-env --company-id <company-id>
npx paperclipai secrets migrate-inline-env --company-id <company-id> --apply

# low-level script for direct database maintenance
pnpm secrets:migrate-inline-env         # dry run
pnpm secrets:migrate-inline-env --apply # apply migration
```

Use the CLI command for normal operations because it goes through the Paperclip
API, creates or rotates secret records, and updates agent env bindings with
audit logging.

## Portable Declarations

Company exports include only environment declarations. They do not include
secret IDs, provider references, encrypted material, or plaintext values.

```sh
npx paperclipai secrets declarations --company-id <company-id> --kind secret
```

Before importing a package into another instance, use those declarations to
create local values or link hosted provider references in the target deployment.
For hosted providers such as AWS Secrets Manager, the hosted provider remains
the value custodian; Paperclip stores metadata and provider version references,
not provider credentials or plaintext secret values.

## Secret References in Agent Config

Agent environment variables use secret references:

```json
{
  "env": {
    "ANTHROPIC_API_KEY": {
      "type": "secret_ref",
      "secretId": "8f884973-c29b-44e4-8ea3-6413437f8081",
      "version": "latest"
    }
  }
}
```

The server resolves and decrypts these at runtime, injecting the real value into the agent process environment.
