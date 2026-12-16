# Gemini API

Egress Code includes an opt-in native **Gemini API** provider for direct pay-per-use calls to
Google Cloud Vertex AI through the fixed `global` endpoint. It is separate from **Antigravity** and
**OpenAI API**: Egress Code never falls back from another provider into direct Gemini API billing,
never shares budget caps with OpenAI API, and never falls back from Gemini API into Antigravity or
OpenAI.

## Google Cloud prerequisites

Prepare a Google Cloud project on the destination server before enabling Gemini API in Egress Code:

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
4. **Configure server-side Application Default Credentials (ADC).** On the machine running the
   destination Egress Code server, run:

   ```bash
   gcloud auth application-default login
   ```

   Egress Code reads ADC directly on the destination server host. No Google Cloud credentials or
   API keys are entered in the browser or mobile app.

## Set up Gemini API in Egress Code

### Web and desktop

1. Open **Settings → Providers & tools** and select the destination environment.
2. Choose **Add provider → Gemini API**.
3. Follow the wizard. New Gemini API instances start disabled by default unless you explicitly turn
   on **Enable Gemini API** in the **Config** step.
4. Under **Runtime**, enter your **Google Cloud project ID** (6–30 lowercase letters, digits, or
   hyphens, starting with a letter and not ending with a hyphen). Leaving it blank or choosing
   **Clear project** in **Setup** clears the saved project ID.
5. Enable the instance and select **Test access** in **Setup** to verify server-side ADC against the
   fixed `global` Vertex AI endpoint and refresh verified models.
6. Open **Gemini API budget & limits**, set a monthly USD spend limit above `$0`, review the UTC
   billing reset day, concurrency, and max output tokens, and select **Save budget**.

### Mobile (iPhone)

1. Open **Settings → Providers** and select the destination environment.
2. Tap **Add Gemini API account**, enter an optional display name and **Google Cloud project ID**,
   choose whether to turn on **Enable Gemini API** (off by default), and tap **Save**.
3. On an existing Gemini API card, toggle the enable switch, tap **Edit project** to update or
   **Clear project** to remove the saved project ID, or tap **Test access** to re-verify server ADC
   and refresh verified models.
4. Under **Gemini API budget & limits**, set your monthly USD spend limit, UTC reset day, max
   concurrent requests, and max output tokens, then tap **Save budget**.

## Verified models and text-only scope

When verification succeeds, Egress Code exposes only supported, priced first-party global Vertex AI
standard text models that pass the project's non-billable `countTokens` probe:

- `gemini-3.1-flash-lite` (**Gemini 3.1 Flash-Lite**)
- `gemini-3.5-flash` (**Gemini 3.5 Flash**)

Direct Gemini API turns run in **text-only, first-party scope**:

- Only the fixed `global` Vertex AI standard tier is used.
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
  thinking tokens billed at output rates) and global Vertex AI standard rates. This local cap is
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
  period expiry. Over-cap settled totals remain visible honestly.
- **UTC reset and concurrency.** The billing period resets on **Billing reset day (UTC)** (1–31,
  clamped to the last day of shorter months). **Max concurrent requests** (1–32) caps simultaneous
  in-flight Gemini API turns on that server.

## Explicit selection for projects, teams, and bots

To prevent unintentional API billing:

- **No automatic selection or fallback.** Egress Code never automatically selects a Gemini API
  account for new threads, bots, scheduled tasks, or fallback routing.
- **Explicit choice required.** Choose a Gemini API instance and verified model explicitly in the
  model picker, project default, or agent team configuration. If the configured Gemini API instance
  or model is disabled, unverified, hidden, or unavailable, launches fail before sending any
  request.

## Disable, clear, or remove

You can reverse Gemini API setup at any time without deleting thread history:

1. **Stop new spend immediately:** Set **Monthly spend limit (USD)** to `0` and save, or switch off
   the Gemini API instance.
2. **Clear the project ID:** Use **Clear project** (or save a blank **Google Cloud project ID**).
3. **Remove the instance:** Delete or remove the Gemini API instance from provider settings.
4. **Revoke host credentials (optional):** On the destination server host, run
   `gcloud auth application-default revoke` if you no longer want ADC stored on that machine.
