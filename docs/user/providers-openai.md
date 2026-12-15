# OpenAI API

Egress Code includes an opt-in native **OpenAI API** provider for direct pay-per-use calls to
OpenAI's Responses API. It is separate from **Codex**: Egress Code never falls back from Codex into
direct OpenAI API billing, and never falls back from OpenAI API into a Codex subscription.

## Enable and add an account

Open **Settings → Providers** on web or desktop and choose **Add provider → OpenAI API**.

- **Explicit opt-in.** New OpenAI API instances start disabled until you turn on **Enable OpenAI API**.
- **Optional organization and project scope.** Set **Organization ID** (`org-...`) and
  **Project ID** (`proj_...`) to bind verification, model discovery, and requests to a specific
  OpenAI organization or project.
- **Add or replace an API key.** Open the instance's **Account** section to add a key. On web and
  desktop, the key is entered in an uncontrolled password field that clears synchronously on submit,
  cancel, Escape, target switch, or unmount, and is never stored in browser storage, drafts, or
  settings patches. On iPhone, key entry uses iOS's native secure prompt (`secure-text`) with an
  empty initial value.
- **Protected transport.** Sending an API key to a remote server requires HTTPS/TLS, SSH, or EC
  Connect relay. Local loopback connections are always allowed.
- **Server-side storage.** Keys are verified against OpenAI before saving and are stored per
  instance on the destination server (Egress Code does not claim encryption at rest). Replacing a
  key stops running OpenAI sessions immediately; if verification of the new key fails, the previous
  saved key remains intact.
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
**OpenAI API budget & limits** in **Settings → Providers** (web, desktop, and iPhone).

- **`$0` default blocks generation.** Every server starts with a `$0.00` monthly spend limit.
  Direct OpenAI API generation stays blocked until an authorized user with `providers:manage`
  raises the monthly limit above `$0`.
- **Shared per-server ledger (cross-server scope).** One local budget and spend ledger applies to
  all OpenAI API instances on that server, regardless of organization or project. Separate Egress
  Code servers maintain independent local ledgers and do not synchronize spend across servers.
- **Local estimates only.** Spend totals are local estimates derived from model pricing and
  reported token counts. Egress Code does not query OpenAI's billing API, cannot guarantee an
  available balance, cannot isolate a free credit grant from purchased credits, and cannot track API
  usage outside this server. Local totals can differ from your OpenAI invoice.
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
- **No balance or grant isolation in Egress Code.** Egress Code has no guaranteed OpenAI balance
  check, and its local spend cap cannot isolate the free credit grant from purchased credits or
  account for API usage outside this server.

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
