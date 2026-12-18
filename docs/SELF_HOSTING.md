# Self-hosting Core7 Send

Core7 Send deploys as two Cloudflare Workers sharing one D1 database, paired with an Amazon SES bootstrap stack in one AWS account and region (`us-east-1` by default):

- **Delivery Worker (`core7send`)**: serves `/v1/*`, `/admin/*`, and `/ingress/ses`, runs the minute cron for dispatch/maintenance, and invokes the private provisioner over a `PROVISIONER` service binding.
- **Private Provisioning Worker (`core7send-provisioner`)**: has no `workers.dev` URL, preview URL, custom route, or cron trigger. Holds non-sending AWS management credentials and seals tenant Cloudflare DNS tokens at rest.

## Prerequisites

1. Node.js 24 (`>=24.21.0 <25`) and pnpm 12 (`mise install` installs the pinned versions from `.mise.toml`).
2. A Cloudflare account with Workers and D1 enabled (Workers Paid is recommended for cron/AI/database capacity; Workers AI is optional for the [content screen](CONTENT_SCREEN.md)).
3. An AWS account with Amazon SES production access in your target region (default `us-east-1`), plus AWS CLI v2 (`core7send-admin` or an admin profile for the initial CloudFormation stack).

## Rules for secrets

- Generate secrets locally and upload them via stdin or a private `0600` file (`shred -u` afterward). Never commit secrets or paste them into command arguments.
- Keep `ADMIN_TOKEN`, `INGRESS_KEY`, `WEBHOOK_SECRET_KEY`, and `DNS_SECRET_KEY` in a password manager.
- Never give `core7send` management credentials (`ProvisionerUser`), and never give `core7send-provisioner` sending credentials (`SenderUser`).

## 1. Create configuration overlays & D1 database

Copy both production templates to gitignored local files (or keep them in a separate private config overlay repo; see [Upgrading without a fork](#upgrading-without-a-fork-private-config-overlay)):

```sh
cp wrangler.example.jsonc wrangler.local.jsonc
cp wrangler.provisioner.example.jsonc wrangler.provisioner.local.jsonc
```

Create the shared D1 database:

```sh
pnpm exec wrangler d1 create core7send
```

Fill in both `wrangler.local.jsonc` and `wrangler.provisioner.local.jsonc`:

- `account_id`: your Cloudflare account ID
- `d1_databases[0].database_id`: the created D1 database ID
- `vars.AWS_ACCOUNT_ID`: your 12-digit AWS account ID (`aws sts get-caller-identity --query Account --output text`)
- In `wrangler.local.jsonc`: set `routes` to your custom domain (or remove `routes` and set `"workers_dev": true`)

Apply D1 migrations and generate initial secrets in a private `077` directory:

```sh
umask 077
export CORE7SEND_SETUP_DIR=$(mktemp -d)

pnpm exec wrangler d1 migrations apply core7send --config wrangler.local.jsonc --remote

printf 'ADMIN_TOKEN=%s\nINGRESS_KEY=%s\nWEBHOOK_SECRET_KEY=%s\n' \
  "$(openssl rand -hex 32)" "$(openssl rand -hex 32)" "$(openssl rand -base64 32)" \
  > "$CORE7SEND_SETUP_DIR/worker.env"
```

| Secret               | Purpose                                                                       |
| -------------------- | ----------------------------------------------------------------------------- |
| `ADMIN_TOKEN`        | Authorizes `/admin/*` requests from `c7send` or a trusted backend controller. |
| `INGRESS_KEY`        | Authorizes SES events posted by AWS EventBridge to `/ingress/ses`.            |
| `WEBHOOK_SECRET_KEY` | AES-GCM key (32 random bytes, base64) sealing site webhook secrets in D1.     |

## 2. Deploy the AWS bootstrap stack

`infra/aws/bootstrap.yaml` creates, in one AWS account and region:

| Resource                                       | Purpose                                                                                                                                                                                          |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Configuration set `core7send`                  | Optional TLS, delivery time limit (`MaxDeliverySeconds`, default 6h), reputation metrics; no suppression options so per-tenant scope applies.                                                    |
| Event destination                              | Publishes `SEND`, `REJECT`, `BOUNCE`, `COMPLAINT`, `DELIVERY`, and `DELIVERY_DELAY` events to EventBridge.                                                                                       |
| EventBridge rules, connection, API destination | Posts email events and SES tenant status/reputation events to `https://<worker-host>/ingress/ses` with `x-core7send-ingress-key`.                                                                |
| SQS dead-letter queue                          | Captures EventBridge delivery failures for the Worker's minute drain.                                                                                                                            |
| `SenderUser`                                   | Send-only IAM user restricted to `ses:SendEmail` when `ses:TenantName` matches `ten_*` or `AdoptedTenantNames`, plus identity/tenant reads and DLQ drain.                                        |
| `ProvisionerUser` & `ProvisionerPolicy`        | Management IAM user (for the private provisioner) and managed policy (for the operator `c7send` role). No `SendEmail` or IAM grants; deletes only `managed-by: core7send` unverified identities. |

Deploy the stack with a private parameter file so `IngressKey` never appears in shell arguments:

```sh
export CORE7SEND_URL="https://send.example.com"  # your Worker URL

python3 - <<'PY'
import json, os, pathlib
d = pathlib.Path(os.environ['CORE7SEND_SETUP_DIR'])
values = dict(l.split('=', 1) for l in (d / 'worker.env').read_text().splitlines() if '=' in l)
params = [
    {'ParameterKey': 'IngressUrl', 'ParameterValue': os.environ['CORE7SEND_URL'].rstrip('/') + '/ingress/ses'},
    {'ParameterKey': 'IngressKey', 'ParameterValue': values['INGRESS_KEY']},
]
out = d / 'bootstrap-parameters.json'
with os.fdopen(os.open(out, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), 'w') as f:
    json.dump(params, f)
PY

aws cloudformation deploy \
  --region us-east-1 \
  --stack-name core7send \
  --template-file infra/aws/bootstrap.yaml \
  --capabilities CAPABILITY_IAM \
  --parameter-overrides file://"$CORE7SEND_SETUP_DIR/bootstrap-parameters.json"

aws cloudformation describe-stacks --region us-east-1 \
  --stack-name core7send --query 'Stacks[0].Outputs' --output table
```

Copy `DeadLetterQueueUrl` from the outputs into `vars.SES_EVENTS_DLQ_URL` in `wrangler.local.jsonc`.

**Adopted SES tenants:** `AdoptedTenantNames` (empty by default) takes up to 15 comma-separated exact SES tenant names (`[A-Za-z0-9_-]{1,64}`) so `SenderUser` can send as adopted existing SES tenants as well as `ten_*` tenants without exceeding IAM's 2,048-character inline policy limit.

## 3. Create IAM access keys and deploy both Workers

Create separate access keys for `ProvisionerUser` (provisioning Worker) and `SenderUser` (delivery Worker). Always deploy the private provisioning Worker first so the `PROVISIONER` service binding resolves cleanly.

```sh
PROVISIONER_USER=$(aws cloudformation describe-stacks --region us-east-1 --stack-name core7send \
  --query "Stacks[0].Outputs[?OutputKey=='ProvisionerUserName'].OutputValue" --output text)
SENDER_USER=$(aws cloudformation describe-stacks --region us-east-1 --stack-name core7send \
  --query "Stacks[0].Outputs[?OutputKey=='SenderUserName'].OutputValue" --output text)

aws iam create-access-key --user-name "$PROVISIONER_USER" \
  --query 'AccessKey.[AccessKeyId,SecretAccessKey]' --output text > "$CORE7SEND_SETUP_DIR/provisioner.key"
aws iam create-access-key --user-name "$SENDER_USER" \
  --query 'AccessKey.[AccessKeyId,SecretAccessKey]' --output text > "$CORE7SEND_SETUP_DIR/sender.key"

# Provisioner secrets
cat > "$CORE7SEND_SETUP_DIR/provisioner-secrets.json" <<EOF
{
  "AWS_ACCESS_KEY_ID": "$(cut -f1 "$CORE7SEND_SETUP_DIR/provisioner.key")",
  "AWS_SECRET_ACCESS_KEY": "$(cut -f2 "$CORE7SEND_SETUP_DIR/provisioner.key")",
  "DNS_SECRET_KEY": "$(openssl rand -base64 32)"
}
EOF

# Deploy private provisioner first (or upload secrets before deploying)
pnpm exec wrangler deploy --config wrangler.provisioner.local.jsonc \
  --dry-run --outdir build/provisioner-dry-run
pnpm exec wrangler secret bulk --config wrangler.provisioner.local.jsonc \
  < "$CORE7SEND_SETUP_DIR/provisioner-secrets.json"
pnpm exec wrangler deploy --config wrangler.provisioner.local.jsonc

# Upload sender keys and deploy public delivery Worker
printf '\nAWS_ACCESS_KEY_ID=%s\nAWS_SECRET_ACCESS_KEY=%s\n' \
  "$(cut -f1 "$CORE7SEND_SETUP_DIR/sender.key")" \
  "$(cut -f2 "$CORE7SEND_SETUP_DIR/sender.key")" >> "$CORE7SEND_SETUP_DIR/worker.env"

pnpm exec wrangler deploy --config wrangler.local.jsonc --dry-run --outdir build/delivery-dry-run
pnpm exec wrangler deploy --config wrangler.local.jsonc --secrets-file "$CORE7SEND_SETUP_DIR/worker.env"
```

Verify readiness at `/health` (`200 {"ok":true,"delivery_mode":"ses"}`). Preserve `DNS_SECRET_KEY` in your password manager (losing it prevents decrypting sealed Cloudflare DNS connections). Shred temporary files when finished:

```sh
shred -u "$CORE7SEND_SETUP_DIR"/* && rmdir "$CORE7SEND_SETUP_DIR"
```

## 4. Configure an assumed role for the `c7send` CLI

Run `c7send` as an assumed role (`c7send-provisioner`) holding only `ProvisionerPolicy`, never as an administrator profile:

```sh
SOURCE_ROLE_NAME=$(aws sts get-caller-identity --query Arn --output text | cut -d/ -f2)
SOURCE_ROLE_ARN=$(aws iam get-role --role-name "$SOURCE_ROLE_NAME" --query Role.Arn --output text)
POLICY_ARN=$(aws cloudformation describe-stacks --region us-east-1 \
  --stack-name core7send --query "Stacks[0].Outputs[?OutputKey=='ProvisionerPolicyArn'].OutputValue" --output text)

# Create trust policy allowing only SOURCE_ROLE_ARN for sts:AssumeRole, attach POLICY_ARN,
# and configure an AWS CLI profile `c7send-provisioner` pointing at it.
```

Export temporary role credentials in your shell before running `c7send`:

```sh
eval "$(aws configure export-credentials --profile c7send-provisioner --format env)"
export CORE7SEND_URL="https://send.example.com"
export CORE7SEND_ADMIN_TOKEN="<ADMIN_TOKEN>"
export CLOUDFLARE_API_TOKEN="<optional zone DNS edit token>"

pnpm c7send doctor --quick
```

## 5. Create your first tenant, project, domain, and token

```sh
pnpm c7send tenant create "Example Org"                   # New SES tenant: None policy -> Standard in 7 days
pnpm c7send project create "Main site" --tenant <ten_id> --daily-limit 1000
pnpm c7send domain add mail.example.com --project <prj_id>         # Dry run: shows DNS plan
pnpm c7send domain add mail.example.com --project <prj_id> --yes   # Applies DNS (or prints manual records)
pnpm c7send token create --project <prj_id> --label "production" \
  --scopes messages:send,messages:read --domains mail.example.com
pnpm c7send token create --project <prj_id> --label "preview" --test
```

To configure status webhooks (HTTPS on public port 443; signing secret shown once):

```sh
pnpm c7send project webhook <prj_id> https://example.com/hooks/core7send
```

For automated backend onboarding without terminal steps per tenant, see [Backend onboarding](ONBOARDING.md).

## Optional: Cloudflare Access on `/admin`

`/v1/*` and `/ingress/ses` are never placed behind Access. To require a Cloudflare Access login or service token on `/admin/*` in addition to `ADMIN_TOKEN`:

1. Create a self-hosted Access application for `<your-host>/admin` allowing your operator email and a **Service Auth** policy for the CLI's service token.
2. Set `ACCESS_TEAM_DOMAIN` (`<team>.cloudflareaccess.com`), `ACCESS_AUD`, and `ACCESS_ALLOWED` (comma-separated emails and service token client IDs) in `wrangler.local.jsonc`, then redeploy.
3. Export `CORE7SEND_ACCESS_CLIENT_ID` and `CORE7SEND_ACCESS_CLIENT_SECRET` when running `c7send`.

Setting only a subset of those three variables refuses all `/admin/*` requests (`503 admin_access_misconfigured`).

## Optional: Content screen, Workers AI, and alert mail

`wrangler.example.jsonc` includes `"ai": { "binding": "AI" }`. Nothing calls Workers AI while every project's `content_screen` is `off`. To mail volume and content-screen alerts (`volume_surge`, `daily_limit_near`, `visitor_mail_surge`, `screen_paused`, `spam_surge`, `screen_errors`):

1. Issue a live `messages:send` token for your operator project/domain and upload it as `ALERT_EMAIL_TOKEN`.
2. Set `ALERT_EMAIL_TO` and `ALERT_EMAIL_FROM` in `wrangler.local.jsonc` and redeploy.

See [Content screen and volume alerts](CONTENT_SCREEN.md).

## Local development (capture mode)

The top-level `wrangler.jsonc` and `wrangler.provisioner.jsonc` always run in `DELIVERY_MODE=capture` and never send real email or require AWS credentials:

```sh
printf 'ADMIN_TOKEN=%s\nINGRESS_KEY=%s\nWEBHOOK_SECRET_KEY=%s\n' \
  "$(openssl rand -hex 16)" "$(openssl rand -hex 16)" "$(openssl rand -base64 32)" > .dev.vars
pnpm db:migrate:local
pnpm dev
```

Point `CORE7SEND_URL=http://127.0.0.1:8787` and `CORE7SEND_ADMIN_TOKEN` at the local Worker. `POST /admin/run-scheduled` runs the minute maintenance/dispatch tick on demand.

## Key rotation

- **AWS keys:** Create a replacement access key on `SenderUser` or `ProvisionerUser`, update secrets on the Worker, verify operations (`doctor --quick` or an onboarding read), then disable and delete the old key.
- **`WEBHOOK_SECRET_KEY` / `DNS_SECRET_KEY`:** Set the previous key in `WEBHOOK_SECRET_KEY_PREVIOUS` (on `core7send`) or `DNS_SECRET_KEY_PREVIOUS` (on `core7send-provisioner`), upload the new key as the primary secret, let the minute task reseal stored rows, then delete `*_PREVIOUS` once all rows use the new key ID.

## Upgrading without a fork (private config overlay)

Keep production configuration in a separate private repository instead of forking `core7send`:

1. Store `VERSION` (pinned release tag), `wrangler.jsonc`, and `wrangler.provisioner.jsonc` in your ops repo.
2. Check out the tagged release of `core7send`, copy your configs over the root templates, and run `pnpm install --frozen-lockfile`.
3. Apply remote D1 migrations first, deploy `core7send-provisioner`, and then deploy `core7send`:

```sh
pnpm exec wrangler d1 migrations apply core7send --remote
pnpm exec wrangler deploy --config wrangler.provisioner.jsonc
pnpm exec wrangler deploy
```

> **Note on D1 migrations:** Keep all files in `migrations/` intact (`0001`–`0006`, `0008`–`0009`). Migration `0008` rebuilds `messages` to admit the `held` state; take a D1 Time Travel bookmark before applying migrations to a production database.

## Day-to-day operations

| Task                    | Command                                                                                                        |
| ----------------------- | -------------------------------------------------------------------------------------------------------------- |
| Health at a glance      | `pnpm c7send doctor --quick`, `pnpm c7send overview`                                                           |
| Open alerts             | `pnpm c7send alerts`, `pnpm c7send alerts resolve <id>`                                                        |
| Held mail               | `pnpm c7send messages list --state held`, `messages release <id>`, `project screen-resume <id>`                |
| Tenants & SES status    | `pnpm c7send tenant list`, `pnpm c7send tenant show <id>`                                                      |
| Pause / resume a tenant | `pnpm c7send tenant pause <id>`, `pnpm c7send tenant resume <id> [--reinstate]`                                |
| Recent or captured mail | `pnpm c7send messages list --project <id>`, `pnpm c7send messages captured --project <id>`                     |
| Uncertain mail recovery | Inspect recipient/SES first, then `pnpm c7send messages requeue <id> --confirm-possible-duplicate`             |
| Suppressions            | `pnpm c7send suppressions list --tenant <id>`, `pnpm c7send suppressions export --tenant <id> --out file.json` |
