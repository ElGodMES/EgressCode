# Gemini API

Egress Code includes an opt-in native **Gemini API** provider for direct pay-per-use calls to
Google Cloud Vertex AI through the fixed `global` endpoint. It is separate from **Antigravity** and
**OpenAI API**: Egress Code never falls back from another provider into direct Gemini API billing,
never shares budget caps with OpenAI API, and never falls back from Gemini API into Antigravity or
OpenAI.

## Authentication modes

Gemini API supports two Google Cloud Vertex AI authentication modes per instance:

### 1. Google Cloud API key (Vertex AI express mode — default for new accounts)

Use an eligible Google Cloud API key for Vertex AI express mode with **no Google Cloud project ID
and no Google Cloud CLI required**.

- See Google's official guide:
  [Start with API keys (Vertex AI)](https://docs.cloud.google.com/gemini/platform/models/start/api-keys).
- Keys are verified before saving and stored encrypted on the destination server host (never kept in
  settings files, browser storage, drafts, or logs).
- Only eligible Google Cloud Vertex AI API keys are supported (not AI Studio keys). Egress Code does
  not verify or guarantee whether any Google Cloud credits, free-tier offers, or Developer Program
  benefits cover your usage.

### 2. Google Cloud ADC (Vertex AI project — default for existing accounts)

Use server-side Google Application Default Credentials (ADC) tied to a specific Google Cloud project:

1. **Create or select a Google Cloud project with billing linked.** Link a Google Cloud billing
   account to the project. If you have eligible Google Developer Program benefits or Google Cloud
   Free Program features, see
   [Google Developer Program benefits](https://developers.google.com/profile/help/benefits) and
   [Google Cloud Free features](https://docs.cloud.google.com/free/docs/free-cloud-features) for
   Google's current eligibility rules, terms, and exclusions. Egress Code does not verify or
   guarantee whether any credit or grant covers your usage.
2. **Enable the Vertex AI API.** Enable `aiplatform.googleapis.com` on that Google Cloud project.
3. **Grant IAM access.** Ensure the Google account or service principal used on the server has
   Vertex AI inference permissions on the project (for example, `roles/aiplatform.user`).
4. **Automatic Google Cloud CLI setup and host sign-in.** When you explicitly enable, add, or switch
   into an enabled **Google Cloud ADC** Gemini instance, the destination server automatically ensures
   the Google Cloud CLI (`gcloud`) is available (reusing a local `gcloud` on `PATH` or installing a
   managed copy for Egress Code). Settings displays download/install progress, retry, cancel, and
   managed CLI removal controls, along with the exact host-quoted login command to run on that
   server (for example `gcloud auth application-default login` for a local CLI, or the quoted path
   to Egress Code's managed executable).

Existing saved Gemini API instances without an `authMode` continue to default to **Google Cloud ADC**
and can switch to **Google Cloud API key** mode at any time from Gemini API settings.

## Set up Gemini API in Egress Code

### Web and desktop

1. Open **Settings → Providers & tools** and select the destination environment.
2. Choose **Add provider → Gemini API**.
3. In the **Config** step, choose **Authentication mode**:
   - **Google Cloud API key (Vertex AI express)** (selected by default): no project ID or CLI is
     required. Select **Continue to API key**, paste your Google Cloud API key into the masked
     field, and select **Verify and save**.
   - **Google Cloud ADC (Vertex AI project)**: enter your **Google Cloud project ID** (6–30
     lowercase letters, digits, or hyphens, starting with a letter and not ending with a hyphen),
     enable the instance, watch the automatic Google Cloud CLI setup in **Setup**, run the shown
     host login command on that server, and select **Test access**.
4. In existing Gemini API settings, you can switch between **Google Cloud API key** and **Google
   Cloud ADC**, add/replace/remove your API key, clear the project ID, manage the Google Cloud CLI
   installation, or run **Test access**.
5. Open **Gemini API budget & limits**, set a monthly USD spend limit above `$0`, review the UTC
   billing reset day, concurrency, and max output tokens, and select **Save budget**.

### Mobile (iPhone)

1. Open **Settings → Providers** and select the destination environment.
2. Tap **Add Gemini API account**, choose **Google Cloud API key** (default) or **Google Cloud ADC**,
   and tap **Save**.
   - In **Google Cloud API key** mode, paste your key into the masked input and tap **Verify and
     save**.
   - In **Google Cloud ADC** mode, enter a **Google Cloud project ID**, turn on **Enable Gemini
     API**, follow the Google Cloud CLI status and exact host login command on the account card, and
     tap **Test access**.
3. On an existing Gemini API card, toggle the enable switch, add/replace/remove a Google Cloud API
   key, manage Google Cloud CLI setup (retry, cancel, or remove managed CLI), tap **Edit settings**
   to switch modes or update the project ID, or tap **Test access**.
4. Under **Gemini API budget & limits**, set your monthly USD spend limit, UTC reset day, max
   concurrent requests, and max output tokens, then tap **Save budget**.

## Verified models and text-only scope

When verification succeeds, Egress Code exposes only supported, priced first-party global Vertex AI
text models that pass the non-billable `countTokens` probe:

- **Google Cloud API key (Vertex AI express mode):**
  - `gemini-3-flash-preview` (**Gemini 3 Flash Preview**)
  - `gemini-3.1-pro-preview` (**Gemini 3.1 Pro Preview**)
- **Google Cloud ADC (Vertex AI project mode):**
  - `gemini-3.1-flash-lite` (**Gemini 3.1 Flash-Lite**)
  - `gemini-3.5-flash` (**Gemini 3.5 Flash**)

Direct Gemini API turns run in **text-only, first-party scope**:

- Only the fixed `global` Vertex AI endpoint is used.
- Non-text modalities and provider-hosted tools are rejected before sending.
- Egress Code executes its own workspace tools under the thread's permission mode.
- Gemini API is not used for automatic application text generation (such as thread titles, commit
  messages, PR text, branch names, or review guides).

## Independent local USD budget, reservations, and holds

Gemini API requests are governed by a server-wide `geminiApiBudget` configured under **Gemini API
budget & limits**, completely independent from `openaiApiBudget`.

- **`$0` default blocks generation.** Every server starts with a `$0.00` monthly USD limit. Direct
  Gemini API generation remains blocked until an authorized user with `providers:manage` raises the
  monthly limit above `$0`. New budgets default to 1 concurrent request and 4,096 max output tokens.
- **Local USD estimate only.** Egress Code estimates USD spend locally from token counts (including
  thinking tokens billed at output rates) and global Vertex AI rates. This local cap is
  **independent of your Google Cloud billing currency** and can differ from your Google Cloud
  invoice.
- **No credit or billing enforcement.** Egress Code cannot read your Google Cloud billing account,
  payment methods, currency conversion, or Developer Program or free-tier credit balances, and
  cannot stop Google Cloud from billing a linked payment method if credits expire or do not apply.
  Configure budgets and alerts directly in Google Cloud Billing as well.
- **Reservations and unresolved holds.** Before each request, Egress Code reserves an upper bound
  for input tokens plus **Max output tokens** in a durable server ledger. Completed turns settle to
  actual reported usage (including thinking tokens), and unsent requests release their reservation.
  If a request fails or is interrupted with uncertain spend, or during startup recovery of orphan
  reservations, the reservation stays counted as an **unresolved hold** until settlement or UTC
  period reset.

## Troubleshooting

- **API key rejected or unreadable:** Confirm you are using an eligible Google Cloud API key for
  Vertex AI express mode, check key restrictions and billing, or remove and re-add the key in Gemini
  API settings.
- **Missing or expired ADC:** Run the exact Google Cloud login command shown in Gemini API settings
  on the destination server host, then select **Test access**.
- **Google Cloud CLI installation failed:** Use **Retry installation** in Gemini API settings (ADC
  mode), or install `gcloud` directly on the destination server host.
- **Vertex AI API disabled (`aiplatform.googleapis.com`):** Enable Vertex AI API and billing in
  Google Cloud Console, then select **Test access**.
- **Permission denied (`403`):** Grant the server's Google Cloud credentials or API key Vertex AI
  access, then select **Test access**.
- **No verified models (`404`):** Confirm the configured project or API key has access to the
  supported global Vertex AI models.
- **Budget cap reached (`$0` or monthly limit):** Raise the monthly USD limit in **Gemini API budget
  & limits** (requires `providers:manage`).
