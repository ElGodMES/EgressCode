# OpenAI API

Egress Code includes an opt-in native **OpenAI API** provider for direct pay-per-use calls to
OpenAI's Responses API. It is separate from **Codex**: Egress Code never falls back from Codex into
direct OpenAI API billing, and never falls back from OpenAI API into a Codex subscription.

## Enable and add an account

Open **Settings → Providers & tools** on web or desktop and choose **Add provider → OpenAI API**.

- **Explicit opt-in.** New OpenAI API instances start disabled until you turn on **Enable OpenAI API**.
- **Optional organization and project scope.** Set **Organization ID** (`org-...`) and
  **Project ID** (`proj_...`) to bind verification, model discovery, and requests to a specific
  OpenAI organization or project.
- **Add or replace an API key.** Open the instance's **Setup** section to add a key. On web and
  desktop, the key is entered in an uncontrolled password field that clears synchronously on submit,
  cancel, Escape, target switch, or unmount, and is never stored in browser storage, drafts, or
  settings patches. On iPhone, key entry uses iOS's native secure prompt (`secure-text`) with an
  empty initial value.
- **Protected transport.** Sending an API key to a remote server requires HTTPS/TLS, SSH, or EC
  Connect relay. Local loopback connections are always allowed.
- **Server-side storage.** The destination server verifies the key and encrypts each record with
  AES-256-GCM. The encryption key stays in the server user's OS keyring. Existing plaintext
  records migrate when first read. If the keyring is unavailable, configure
  [headless key storage](#headless-server-key-storage) before saving a key. Replacing a key
  stops running OpenAI sessions immediately. The previous key remains intact if verification fails.
- **Test and remove.** Use **Test connection** to re-verify and refresh models in a single probe.
  Use **Remove key** whenever a key is saved, including when verification fails or a saved key is
  rejected or unreadable.

## Models and reasoning defaults

Egress Code exposes only documented, priced Responses API models that also appear in your project's
live `/v1/models` list and are not past their announced shutdown date.

- **GPT-5.4** and **GPT-5.4 Mini** default to `none` reasoning effort, matching OpenAI's API model
  documentation (`https://developers.openai.com/api/docs/models/gpt-5.4` and
  `https://developers.openai.com/api/docs/models/gpt-5.4-mini`). You can explicitly select `none`,
  `low`, `medium`, `high`, or `xhigh` in the model picker or team configuration.
- Other supported GPT-5.5 and GPT-6 models keep their documented defaults.

## Local spend limit, reservations, and holds

OpenAI API requests are governed by a server-wide local budget configured under
**OpenAI API budget & limits** on web, desktop, and iPhone.

- **`$0` default blocks generation.** Every server starts with a `$0.00` monthly spend limit.
  Direct OpenAI API generation stays blocked until an authorized user with `providers:manage`
  raises the monthly limit above `$0`. Start with one concurrent request and 4,096 maximum
  output tokens, the defaults for a new budget.
- **Budget scope.** All OpenAI API instances on the same server share a budget. Servers can
  also [share a coordinator](#share-a-budget-across-servers). In this case both limits apply.
- **Spending alerts.** The budget view shows the highest threshold reached at 50%, 75% and
  90% of committed spend, including reservations and holds. Amounts are estimates from token
  counts and model pricing. OpenAI's invoice may differ.
- **Reservations and unresolved holds.** Before sending a request, Egress Code reserves an upper
  bound based on input tokens and **Max output tokens**. When a turn finishes, the reservation
  settles to the estimated cost; requests that fail before sending release their reservation. If a
  request fails or is interrupted with uncertain spend before final usage is confirmed, its
  reservation becomes an **unresolved hold** that stays counted toward the local cap until final
  usage settles or the UTC billing period expires. Unresolved holds do not release automatically on
  recovery: on server startup, orphan recovery converts in-flight reservations from a prior process
  into unresolved holds and can extend their expiry through the current UTC billing period. Over-cap
  settled totals remain visible honestly.
- **UTC reset and concurrency.** The billing period resets on your configured **Billing reset day
  (UTC)** (1–31, clamped to the last day of shorter months). **Max concurrent requests** limits
  simultaneous in-flight OpenAI API requests on that server.

## Linked ChatGPT API credits

Direct OpenAI API calls bill your OpenAI API organization rather than a ChatGPT or Codex
subscription directly. To draw from a promotional ChatGPT API credit grant instead of paying out of
pocket first, follow OpenAI's official guide,
[Using ChatGPT API credits](https://developers.openai.com/api/docs/guides/chatgpt-api-credits):

- **Link an eligible subscription and use a project key.** Link your eligible ChatGPT subscription
  to your OpenAI API organization and configure Egress Code with a **project API key** belonging to
  that linked organization.
- **Free grant first, then purchased credits.** Eligible direct Responses API usage draws from the
  free promotional credit grant before purchased API credits. When the free grant is exhausted or
  does not apply, requests can continue spending purchased API credits on the linked organization.
- **Codex API-key traffic is excluded.** Traffic sent via Codex with an API key does not draw from
  the ChatGPT API credits grant.

### Protect a promotional grant

**OpenAI chooses which credits to charge.** Egress Code cannot verify the payment methods on your
account or tell OpenAI to reject charges to paid credits. Use a dedicated organization with no
purchased credits, paid billing or automatic recharge. Leave the monthly limit at $0 if you cannot
confirm that setup and need to avoid any paid use.

1. Check [Billing → Credit grants](https://platform.openai.com/settings/organization/billing/credit-grants).
   Note the organization, remaining promotional balance and earliest expiration in UTC.
2. Set that exact **Organization ID** on the provider. Under **OpenAI API budget & limits**, keep
   **Promotional credits only** on. The form selects this protection for a new $0 budget.
3. Enter the same organization ID, remaining USD and expiration in `YYYY-MM-DD HH:mm` UTC.
   Confirm the balance and billing setup, choose your monthly limit and select **Save budget**.
4. Confirm a fresh balance at least every 24 hours. Change the amount to match the dashboard
   before confirming. Saving other settings leaves the observation time unchanged. To stop
   tracking, turn off protection and save. This permits paid use up to the configured limits.

The estimate subtracts pending requests, unresolved holds and new charges from the confirmed
balance. A monthly reset never renews a grant. Missing, expired, stale, depleted or mismatched
grants block protected requests. Spending outside these servers and changes at OpenAI can make
the estimate inaccurate. Disable auto recharge, set project and API key hard limits and add
alerts at 50%, 75% and 90% in [OpenAI's spend controls](https://developers.openai.com/api/docs/guides/spend-limits).
OpenAI warns that enforcement can lag.

### Connect a balance feed

An operator with a trusted billing data source can set `ECCODE_OPENAI_GRANT_FILE` to an absolute
path, restart the server and have that source atomically replace the file with a JSON record.
The following example uses integer millionths of USD and Unix timestamps in milliseconds.

```json
{
  "organizationId": "org-example",
  "balanceMicroUsd": 25000000,
  "asOfMs": 1797336000000,
  "expiresAtMs": 1798761600000,
  "noPaidBilling": true
}
```

Replace the example with real observations. Set `noPaidBilling` only when the source has
confirmed the organization has no paid funding or automatic recharge. Enable protection in
Settings. The server reads the feed before reserving and refreshes open budget displays
every 30 seconds. A feed older than 15 minutes, missing or malformed blocks protected requests.
It takes precedence over manual entries. Egress Code does not fetch the dashboard automatically.

### Share a budget across servers

Choose one trusted Egress Code server as coordinator. Store a private JSON file outside the
workspace on each server, set `ECCODE_OPENAI_BUDGET_FILE` to its absolute path and restart.
Generate a separate random 32-byte token as 64 lowercase hexadecimal characters. Use the same
token on trusted servers in the group. Keep this credential separate from OpenAI keys.

On the coordinator, use `{"role":"coordinator","token":"<shared token>"}`.
On each member, use a distinct stable member ID and the coordinator's HTTPS origin.

```json
{
  "role": "member",
  "origin": "https://budget.example.com",
  "memberId": "workstation",
  "token": "<shared token>"
}
```

Use the same Egress Code release throughout the group. Only loopback accepts HTTP.
Allow the member to reach `POST /api/openai/shared-budget`. The coordinator receives a hashed
request identifier, organization, model, token counts and accounting outcome. Prompts and
OpenAI keys stay on the sending server. All token holders can reserve and settle shared spend.
Restrict file access to trusted server users.

Set the combined cap on the coordinator and an individual cap on each member. Enable grant
protection on the coordinator for the whole group. A member with its own protection requires
the coordinator to protect the same organization. Both servers reserve funds before generation.
Unreachable or misconfigured coordinators block new member requests. If a member fails to
report completion within 15 minutes, the coordinator frees the concurrency slot and keeps
the maximum cost on hold. A later usage report reconciles the hold. Members refresh shared
totals every 30 seconds and on local activity.
Previous independent spending is not imported. Use the current remaining balance when enrolling.
To disconnect, stop requests, set the member's cap to $0, remove its configuration variable
and restart. Rotate the group token when a server leaves.

### Headless server key storage

If an OS keyring is unavailable, mount a private file containing 32 random bytes encoded as
64 hexadecimal characters and set `ECCODE_OPENAI_KEY_FILE` to its absolute path before starting
the server. Keep the file outside server state, backups and workspaces, and restrict access to
the server user. Use a different secret from the shared budget token. Switching key sources or
losing the encryption key requires removing the saved credential and entering the API key again.
Old backups can contain unencrypted records. Rotate the OpenAI key if those backups are exposed.

## Explicit selection for projects, teams, and bots

To prevent unintentional API billing:

- **No automatic bot selection.** Bot and automated thread creation never automatically chooses a
  native OpenAI API account.
- **Strict validation for unusable defaults.** If a project, team role, or bot targets an OpenAI
  API account or model that is disabled, hidden, missing credentials, or unavailable (including
  missing provider registries without a deliberate default), Egress Code rejects the launch with
  `invalid_command` before sending any request.
- Configure an explicit provider instance and model on your project default or agent team, and
  verify the instance's organization/project billing scope before enabling automated runs.
