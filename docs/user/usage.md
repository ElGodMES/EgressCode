# Usage and limits

Open **Usage** from the sidebar or the command palette, or press `mod+u` on web and
desktop when the terminal is not focused. Customize `usage.open` in
**Settings → Keybindings**.

On mobile, choose **Usage** in the workspace navigation.

## Check usage for one thread

On web and desktop, open **Thread details** in a saved chat. On mobile, open **Thread settings**
from the chat composer. **Thread usage** shows recorded input and output tokens and a combined
total when both are known.

Totals include the selected thread and all levels of local subagents launched through Egress Code,
including archived subagent threads. Open a subagent's thread to see only its own usage and that
of its subagents. Forks, subagents managed by the provider, tasks on other environments, and deleted
subagent threads and their descendants are not included.

**Turn time** adds up the time spent in recorded provider turns, excluding idle time between turns.
It measures cumulative agent time, not wall-clock time. Two overlapping 30-second turns contribute
60 seconds. Token counts and timing can cover different numbers of turns. When either total is
partial, the card shows how many of the included turns contributed to it.
**Not recorded** means the data is missing, not zero.

On web and desktop, hover or focus **Total tokens** for cached input (included in input),
reasoning (included in output), and other tokens reported by the provider. On mobile, **Thread
usage** lists cached input and reasoning subsets separately without double-counting them in the
combined total. The provider's other-token count is listed separately from the input and output
totals, which already include local delegated subagents' recorded input and output.

**Cost** includes cache charges. It uses the provider's reported amount when available. For USD,
an exact custom model price takes priority, and model rates fill in missing prices.
**Cached tokens** shows how many input tokens were read from cache. These tokens already count
toward **Input**. **Cache savings** estimates the discount for those reads compared with paying
full input rates. The discount is already reflected in the estimated cost.

An **≈** marks an estimate. Thread totals use the recorded model and speed, with base context
rates because a turn can combine many API requests. These figures can differ from the
request-level **Usage** page or your bill. A fraction such as **(3/5)** means three of the five
turns with token counts contributed to that amount. **Unavailable** means there is no usable
price or cache data, or the cost spans multiple currencies.

For direct **OpenAI API** and **Gemini API** threads, **Thread details** also shows that provider's
independent server-wide local monthly USD budget (settled estimate, active reservations, unresolved
holds, remaining amount, concurrency, and UTC reset). For OpenAI API, when configured, it also
includes the shared budget and a promotional grant estimate. Local budgets are estimates only and
can differ from provider invoices or Google Cloud billing currency.
See [OpenAI API](./providers-openai.md#local-spend-limit-reservations-and-holds), OpenAI's
[ChatGPT API credits guide](https://developers.openai.com/api/docs/guides/chatgpt-api-credits), and
[Gemini API](./providers-gemini.md#independent-local-usd-budget-reservations-and-holds).

## Understand your usage

**Usage** combines Codex, Claude Code, Grok Build, OpenAI API, OpenCode, Antigravity, Pi, Muse Code, Cursor,
and Devin CLI history from your connected environments. It shows token use, cache savings, model
breakdowns, and estimated API-equivalent cost, split by token type and by speed. These estimates can
differ from your subscription bill, Devin Cloud charges, OpenAI API invoices, and remaining plan allowance. A `$0`
estimate does not mean all usage was free. **Premium** is what Fast and Ultrafast requests cost
above standard rates. **Other** appears when the total cost that cannot be split by token type
reaches `$0.005`. On web and desktop, select a model under **Breakdown** to see its trend, cache hit
rate, and cost per million tokens. Mobile shows a read-only **By model** list instead.

Cost estimates follow a fixed priority. An exact custom model price comes first, then a
provider-reported USD amount including `$0`, then an automatic LiteLLM catalog estimate. A
provider-reported USD amount still counts in estimated cost even when no catalog rate exists for
that model. A record is unpriced only when all three sources are absent. Cost totals and cost-per-million-token figures apply to
priced records only, while unpriced records still count in token totals and stay out of estimated
cost. When unpriced usage is present, web and desktop report the percentage of excluded records on
the Cost overview and per-model unpriced tokens in a model's details, while mobile shows the overall
unpriced percentage under **Totals**. Some models, including SWE models on Devin, may have no public
catalog rate, and whether specific models or Ultrafast requests are included or billed separately
depends on your plan.

For a rate-based estimate, each token category is priced separately and added together. Using
hypothetical example rates of `$2` per million uncached input tokens, `$0.20` per million cache read
tokens, `$2.50` per million cache write tokens, and `$10` per million output tokens, a turn with
500,000 uncached input tokens, 1,000,000 cache read tokens, 200,000 cache write tokens, and 100,000
output tokens estimates at `$2.70` (`$1.00 + $0.20 + $0.50 + $1.00`).

When looking up automatic LiteLLM catalog rates, Egress Code matches exact model IDs and conservative
verified provider-prefix aliases (such as `google/` or `google-gemini/` to `gemini/`, `google-vertex/`
or `vertex-ai/` to `vertex_ai/`, `amazon-bedrock/` or `aws-bedrock/` to `bedrock/`, `azure-openai/`
to `azure/`, `azure-ai/` to `azure_ai/`, `x-ai/` to `xai/`, and `opencode-go/` to `opencode_go/`).
It does not guess regional pricing tiers or match arbitrary resellers when a catalog entry is absent.

When splitting a provider-reported USD total across token categories, Egress Code weights the split
using the model's rates when a rate applies and falls back to token-count weighting when no catalog
rate applies (or when the list-rate total is zero). Reported USD amounts on zero-token records remain
unsplit and contribute to **Other** once unsplit cost reaches `$0.005`.

Estimated costs depend on the details each provider records. When history omits cache-write duration
or service tier, estimates can differ from actual charges, and Devin history uses standard model
rates when estimating costs. Execution budgets in
[Usage Saver and execution budgets](adaptive-execution-and-usage-saver.md#usage-saver-and-execution-budgets)
can use different fallback rates than **Usage**, and custom model prices here do not control budget
enforcement.

Totals depend on the history available on each server. Grok turns without a saved completed-turn
record are missing from the totals.
Text generation (thread titles, commit messages, PR text, branch names and review guides) is not in
the totals for Codex or Claude Code 2.0.63 and newer, because those runs save no session history.

The server keeps scanned usage history for 92 days by default. Claude Code deletes its own
transcripts after 30 days, so for older Claude usage this history is the only record left. To keep
it longer, set `usageHistoryRetentionDays` in `<EC home>/userdata/settings.json` to a number of days
such as `365`, or to `"unlimited"`. Usage views still show at most 90 days. Lowering the value
prunes older history on the next refresh, and raising it again does not bring pruned history back.
While `settings.json` cannot be read, nothing is pruned.

OpenCode reads its SQLite database and older JSON history. Antigravity reads local conversation
databases, including EC-managed profiles. Set `OPENCODE_DATA_DIR` or `ANTIGRAVITY_DATA_DIR` on the
server to read a different data directory; comma-separated paths read multiple directories.

Cursor reads account usage from Cursor's API for the account you signed in with in Egress Code or set as
`CURSOR_API_KEY`. This includes headless Egress Code sessions and desktop usage across machines; the same
account counts once across connected environments. Egress Code does not estimate missing tokens from
conversation text.

Usage includes each configured account's history, including disabled accounts. Custom homes follow
the account's home setting or its `CODEX_HOME`, `CLAUDE_CONFIG_DIR`, or `GROK_HOME` environment
variable. Pi reads `~/.pi/agent/sessions`, or the `sessions` directory under
`PI_CODING_AGENT_DIR`. Set `PI_CODING_AGENT_SESSION_DIR` to read a different session directory.
To include sessions saved through `--session-dir` or Pi's `sessionDir` setting, set this environment
variable to the same directory. Pi includes recorded tool and summary costs under `Tools/summaries`.
Muse Code reads native session history, including child sessions, from the home reported by the
configured Muse CLI. Its environment settings, including `XDG_DATA_HOME`, apply. Models without
known prices still contribute tokens and appear as unpriced; set custom prices to estimate their cost.
Use absolute paths or `~/` paths in the account's environment settings; relative environment paths
depend on each project's working directory and cannot be reliably discovered by Usage. Accounts
sharing a history directory count once.

Devin CLI counts locally recorded sessions on connected servers and does not retrieve an
account-wide history of Devin Cloud work. For each session, Usage reads Devin CLI's local
`cli/sessions.db` database first, then usable saved ATIF transcripts under `cli/transcripts` for
other sessions, then remaining saved Egress Code turn usage for sessions neither native source
covers. Across scanned directories on a server, duplicate copies of matching native requests and
sessions are deduplicated before date-window filtering. Usage checks each configured Devin
instance's home and environment alongside the server's default Devin location. On Windows, the
default history root is `%APPDATA%\devin` (or `AppData\Roaming\devin` under `USERPROFILE` or
`HOME`). On macOS and Linux, Usage checks `$XDG_DATA_HOME/devin` (defaulting to
`~/.local/share/devin`) alongside the legacy `~/.config/devin` directory. Setting
`DEVIN_CONFIG_DIR` on a configured instance switches that instance to `<DEVIN_CONFIG_DIR>/cli`,
while the server's own default scan can still run unless `DEVIN_CONFIG_DIR` is also set for the
server. That variable applies to usage history only and does not change where **Limits** reads Devin
CLI login credentials. Multiple accounts on the same server sharing a history directory count once.
Across connected environments, Egress Code deduplicates only sources it recognizes as the same
directory, so shared storage with different source identities or separate copies can count twice.

The server saves its first hostname in `<EC home>/usage-host-id`, so a recreated container keeps
its usage identity when EC home is persisted. Set `ECCODE_HOST_ID` to choose the identity
explicitly.

When your app and server support different providers, usage totals may cover only the providers
your app understands. Update the app to include newly supported providers.

On web and desktop, use the environment dropdown to filter costs, tokens, and limits, and use
**All providers** to toggle individual providers. To show only Devin when all providers are
selected, open **All providers**, clear the **All providers** checkbox, then select **Devin**. All
environments are selected by default. The environment dropdown shows which environments are still
scanning, results appear as each one responds, and figures still updating are dimmed. Cursor shows
its last saved totals first, then updates them when Cursor's API responds.

If recent work is missing, totals look unexpected, or a new model shows no cost, check the
selected environments, provider selection, date range, and CLI history directory. On web and
desktop, choose **Refresh usage** on **Cost** or **Tokens** to rescan session history and update
model pricing, or **Refresh limits** on **Limits** to re-check quota readings. On mobile, pull down
on the selected tab to refresh, subject to diagnostics read access on **Cost** and **Tokens**. To
compare local Devin CLI token totals directly, run `/session-stats` (or `/stats`) in Devin CLI,
which includes resumed session activity. Devin CLI's `/usage` command reports credits and ACUs
rather than local token totals. Native Devin database rows require a generation model and transcript
entries require a model name on the step or its agent, so entries missing one are skipped. The
actual served model recorded by Devin can differ from the model you requested. Requested-model
fallback applies only to eligible saved Egress Code turns from sessions not covered by native
sources when a concrete requested model is available. A saved turn remains unpriced only when it has
neither a valid provider-reported USD amount (including `$0`) nor an applicable custom or catalog
rate.

## Set custom model prices

On web or desktop, open the environment dropdown on **Usage**, then choose **Model prices** to add,
edit, or reset a model's estimated price. **Apply to** starts with your current Usage filter;
choose all environments or select individual destinations. Enter the exact model ID and USD
rates per million input and output tokens. You can enter any model ID, including models
without public pricing. When a model on **Usage** has no known price, select it under
**Breakdown** and choose **Set price** to open this table with that model added.

Cache read and cache write rates are optional and use the input rate when left blank. Leaving cache
read blank when cached reads are cheaper on your plan can overstate estimated cost, so check your
actual rates and plan eligibility before setting an override, and enter `0` for tokens that are
free. Saved custom prices match the exact model ID, override both provider-reported USD amounts
(including `$0`) and automatic LiteLLM estimates across that environment's history, and are shared
with clients connected to it. When environments have different prices, cells show **Mixed**. Edit
rates directly in the table, then choose **Save changes** to apply all edited rows. Untouched cells
keep each environment's rate. Select one environment to inspect its prices. **Reset to automatic**
marks a model's override for removal when you save, and you can undo it before saving.

To count one model as another, such as a preview model under its released name, enter the target
model ID under **Map to**. Mapping runs before pricing, so the mapped model no longer appears on
**Usage** and its tokens move to the target model. Pricing then checks any exact custom override on
the target model first, then any provider-reported USD amount, and then the target model's automatic
catalog rate. `usageModelFilter` still matches original model IDs before mapping. Clear **Map to**
or reset the row to show the model on its own again.

Each destination reports whether the change saved. Offline or unavailable environments are
marked **Not saved**. Reconnect them and choose **Retry failed saves** to finish the same change
without writing again to environments that already saved. Changes are not queued after you close
the dialog.

## Show only some models

To count only some models, or to leave some out, add `usageModelFilter` to the server's
`settings.json` in its `userdata` directory, such as `~/.ec/userdata/settings.json`:

```json
{
  "usageModelFilter": {
    "include": [{ "provider": "claude", "model": "orbit-1" }, { "model": "orbit-2" }],
    "exclude": [{ "model": "drift-9" }]
  }
}
```

`include` keeps only the listed models and `exclude` leaves the listed models out. `provider` is
one of `claude`, `codex`, `cursor`, `grok`, `opencode`, `antigravity`, `pi`, `muse`, or `devin`.
Omit `provider` to match a model ID from any provider. Use the original model ID that Usage shows
without **Map to**, such as a provider-prefixed ID for Pi. Filters apply before **Map to**, so a
model you leave out is not counted under its mapped name. Usage applies each environment's own
filter. Remove the setting to show every model again.

If the setting is invalid, Usage ignores it and shows every model, and the next save of any other
setting removes it from `settings.json`.

## Track subscription limits

**Usage → Limits** pools every subscription account it can see per provider, so with several Codex
or Claude accounts across your enabled environments and hubs you read one number per window rather than a
list. Each window card shows how much of the pool is left and a bar with one segment per account,
kept in the same column across windows. Accounts are ordered by their next 5-hour refill, soonest
first. For an account with no weekly quota left, this is when its session becomes usable again.
The first available window is used when no account reports a 5-hour limit. A gap means the
account does not report that window. When the provider reports reset times, the card also says
when the next reset lands and how much it hands back. The hatched
part of a segment is what that reset restores. Tap a segment or account row for the account's plan,
where it is signed in, and its reset time. On web, you can hover too. Codex and Claude accounts
with banked reset credits show a ticket count and the **Use reset** action in the account details.
Claude resets are not available when the server runs on macOS, where Claude keeps its login in the
Keychain. On narrow screens, numbered rows below
the bar show each account's quota, countdown, and credits. Tap a row to open its details.

The same account signed in on more than one environment, or reported by a hub as well, counts once.
Filter with the environment dropdown to see what a single machine has.

When a Claude or Codex account has no overall weekly quota left, its pooled session contribution
shows 0% left. The next refill depends on both reset times: an exhausted session must also reset,
and a partly spent session may only regain its unused portion when the week resets. Missing or
stale reset times have no refill estimate; refresh Limits for a new reading. Claude's
model-specific weekly allowances keep their reported values.

Opening Limits checks the selected connected environments automatically. Each client waits at
least five minutes between automatic checks of an environment, including after a failed check.
If a window still looks stale, choose **Refresh limits** on web and desktop, or pull down on
**Limits** on mobile, to re-check every provider and hub.

When Egress Code supports its built-in `/usage-limits` command for the active provider and
environment, select it from the composer menu or type it alone without attachments or other content.
It shows the cached **Usage → Limits** reading above the composer without running the agent,
refreshing limits, or invoking provider CLI commands such as Devin CLI's `/usage` or
`/session-stats`. The panel closes when you dismiss it or send your next message. On mobile, the
built-in menu item is hidden in a new draft, though you can still type `/usage-limits` when it is
supported. A provider can offer its own command with the same name, so sending `/usage-limits` when
built-in support is unavailable, or with attachments or other content, can reach the agent. If you
are unsure, open **Usage → Limits** directly.

To keep them in view on web and desktop, turn on **Usage limits** in **Settings → Appearance → Thread details**, or right-click the thread details card.
The bottom of the thread details card then shows how much is left in each limit window of the
current provider account. Some windows, such as a weekly Opus limit, count only one model. Hover a
row to see when it resets and your pace. Turn on **Context window** to also show the thread's
context use against the model's limit. A tick on the bar marks where the provider compacts
automatically, when it reports that point.

OpenCode Go reports its session, weekly, and monthly allowance when OpenCode runs locally in
the environment. Egress Code cannot report limits for external OpenCode servers because their credentials
belong to the remote server. Limits need an OpenCode Go API key, or an OpenCode Console connected
in OpenCode with an API key. A Console browser sign-in alone does not report them. You can also add
your Go API key as `OPENCODE_API_KEY` in the OpenCode instance's **Environment variables**, then
refresh provider status. Cursor reports
its monthly allowance, including separate Auto and API usage, for `CURSOR_AUTH_TOKEN` when it is set,
otherwise for the account you signed in with in Egress Code or set as `CURSOR_API_KEY`.
Sign-in and API keys report limits only with Cursor's default API endpoint. If you configure a custom
Cursor endpoint, use an explicit `CURSOR_AUTH_TOKEN` for limits.

Grok reports the remaining subscription allowance and reset time for its current billing period
after signing in with `grok login`. Explicit `XAI_API_KEY` connections and custom authentication
or endpoint configurations do not report subscription limits.

Muse Code reports its session and weekly windows and its tier once the Muse CLI has run in a thread.
Until then it shows no limits. Readings are not kept across a server restart.

Devin reports remaining daily and weekly plan allowances and reset times when available for the
configured Devin CLI account on the server. Egress Code checks `WINDSURF_API_KEY` first and falls
back to Devin CLI's credentials file (`%APPDATA%\devin\credentials.toml` on Windows, or
`$XDG_DATA_HOME/devin/credentials.toml` defaulting to `~/.local/share/devin/credentials.toml` on
macOS and Linux) when that variable is not set. `DEVIN_CONFIG_DIR` does not change where **Limits**
looks for this login. Some plans report only a weekly allowance. If the plan or custom quota host is
unsupported, or CLI credentials are invalid or missing, plan quota may appear as unavailable or be
absent. If a refresh fails temporarily for the same account, Egress Code can keep showing
that account's previous valid reading until a later refresh succeeds, fails authentication, or
switches accounts. Check the configured CLI login on the server and choose **Refresh limits** on web
and desktop, or pull down on **Limits** on mobile, if readings are missing or stale. An unavailable
or unknown reading means Egress Code could not read
the allowance and does not mean your quota is exhausted. Operational rate-limit stops reported
during runs are tracked independently from plan allowance and can apply to specific models or the
whole Devin instance until they reset. Reaching a paid plan limit alone does not necessarily block
models that remain included under your plan.

API-key accounts may not report subscription limits. This also applies to Claude connections
using a proxy through `ANTHROPIC_AUTH_TOKEN`.

## Connect a CLIProxyAPI hub

To see pooled accounts, open **Settings → Providers → Usage providers → Add hub**. Choose the
environment that will connect to the hub and enter its URL and management key.

The hub's Codex, Claude, xAI (shown as Grok) and Antigravity accounts appear under **Usage → Limits**;
accounts for other providers are not read. Codex accounts show banked reset credits; select an
account and choose **Use reset** to redeem one. No hub plugin is required.

This connection supplies usage information; configure
the provider separately to send agent requests through the hub. Remove the hub from the same
settings section when you no longer need it.

## Subscription usage widget

Add **Subscription usage** from your iOS or Android widget gallery to see remaining Codex and
Claude quotas. Tap it to open **Usage → Limits**; on Android this works while Egress Code is running in
the background, otherwise open the app from the launcher. On iOS, use **Edit Widget** to choose
Session, Weekly, or both for each provider. Reopen Egress Code to refresh expired readings.

## Keyboard shortcuts

On web and desktop, open Usage from the command palette. While on Usage,
press `C`, `T`, or `L` for Cost, Tokens, or Limits while not typing in a field.
Use `Ctrl+Shift+1/2/3/4` (`Cmd+Shift+1/2/3/4` on macOS) for the past
24 hours, 7 days, 30 days, or 90 days. Period shortcuts do nothing on Limits.
Press `Escape` to return to the previous page. Customize these shortcuts in
**Settings → Keybindings**.
