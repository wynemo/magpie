# Mistral Vibe over ACP (#7727)

This opt-in OpenCode provider plugin runs Mistral's **official `vibe-acp`
executable**. It does not send inference requests to Mistral's REST API or
add `metadata.call_source`. [Mistral's billing policy](https://docs.mistral.ai/admin/billing-usage/subscriptions) assigns usage through its own
harness (including ACP) to Vibe's allowance; direct Magpie API calls spend
the separate API allowance from 2026-12-01.

The bridge is tested with an offline ACP fixture and a real signed-in Vibe
3.1.5 harness on macOS. Model discovery, short completions and a client tool
call/result round trip through the running gateway succeeded.
GLM-5.3-Flash and DeepSeek V4.1 Flash also read a real screenshot both inline
and after a client read result replayed in Pi's Chat Completions format.
Before/after billing readings have **not** been verified.

## Setup

1. Install [Mistral Vibe](https://docs.mistral.ai/vibe/code/use-vibe-in-other-ides)
   with its official instructions. `vibe-acp` must be on the gateway process's
   PATH. Alternatively set `VIBE_ACP_COMMAND` to its absolute executable path
   before starting Magpie. This is an executable path, not a shell command.
2. Install the plugin from this checkout (substitute your checkout path):

   ```sh
   magpie plugin add /absolute/path/to/magpie/contrib/vibe-acp/index.js
   ```

3. On Providers, sign in to **Mistral Vibe (ACP)** with the Vibe API key from
   your Mistral account. This is separate from the direct Mistral provider.
   Keep the checkout in place while the local plugin is installed.
4. Select one of the models the harness advertises. No model-list request
   generates an inference turn. Keep `models.json` beside the plugin entry.

The plugin reads the budget, subscription and key kind from Mistral's billing
and whoami APIs. A Vibe key's Vibe budget limits the ACP provider; its API
budget is informational. For a Studio key the API budget limits it instead.
The existing direct Mistral provider always routes by its API budget and
shows the Vibe budget as informational. Zero API allowance on Free is
exhausted; a missing budget is unknown.

`models.json` explicitly registers additional Mistral-hosted models in the
private harness configuration. The included GLM-5.3-Flash
(`zai-glm-5-3-flash`) and DeepSeek V4.1 Flash (`deepseek-v4-1-flash-1017`)
were listed by Mistral's authenticated model API, then advertised by the
configured official harness and verified with real completions through the
gateway. They remain harness requests; there is no direct-inference fallback.
Edit this file to add or remove configured models. An organization's model
policy and Mistral's request permissions still apply.

## Behavior and boundaries

- Chat Completions responses can be streamed or whole, with text, reasoning
  and token counts reported by ACP. Magpie translates its other supported
  conversation protocols to this provider's Chat Completions interface.
- Each completed turn starts an isolated harness session with the supplied
  conversation as context. The harness retains its own instructions and
  policies; this does not offer identical system-role or sampling semantics
  to a raw model API. `max_tokens` is passed to ACP's config option.
  `reasoning_effort` (or `reasoning.effort`) is passed to ACP's thinking
  option, with `none` mapped to `off`. Omitted effort defaults to `off`,
  including for explicitly configured additional models.
- Official Vibe 3.1.5 omits `mcpCapabilities` from its ACP handshake despite
  supporting HTTP MCP. The adapter permits that exact known version and
  identity; an explicit `http: false` is still refused.
- Sessions with client tools select Vibe's `auto-approve` policy in both
  private config and ACP's `mode` option, the ACP equivalent of `--yolo`.
  Pi still owns execution and its own approvals. Tools receive explicit
  `client_<name>_<index>` MCP aliases, with a name mapping in the prompt,
  so names such as `read_file` and `bash` resolve to client tools rather
  than Vibe's disabled same-named native builtins. If the model nevertheless
  requests native `bash`, read, write or single-edit operations, ACP's declared
  tool intent is mapped to the corresponding client function and schema.
  The harness is cancelled at handoff; it never executes that native operation.
  Unsupported operations and replace-all edits without client support stay
  unavailable.
- Client function tools are served to Vibe over token-authenticated loopback
  HTTP MCP. Calls return as `tool_calls`; client results continue the same
  conversation. At each client tool boundary the harness is cancelled and
  removed; only a thirty-minute continuation ticket remains. Returned results
  start a fresh harness with the complete transcript. This avoids Vibe 3.1.5's
  separate sixty-second programmatic execution budget, which applies even
  when the MCP timeout is increased. Parallel calls discovered before handoff
  are batched; remaining calls can be requested on later steps. Return every
  outstanding tool result once and preserve the history.
  JSON object member order is ignored when matching the transcript and tool
  definitions, since gateway protocol conversion can reorder those fields.
  Pi's equivalent text strings/text blocks and reserialized function arguments
  also match. Its separate user message carrying tool-result images continues
  the same ticket; it does not start a new turn or leave the old ticket behind.
- Native file and terminal tools are excluded with an explicit tool
  allowlist. A private temporary `VIBE_HOME`, home and empty working folder
  prevent reading or editing the user's normal Vibe/project configuration.
  ACP file, terminal and permission requests are refused. Client tools run
  on the requesting client's side, under that client's permissions.
- Images require inline base64 data URLs; remote URLs are refused. Automatic
  or disabled tool choice is supported; forced tool choice is refused.
  Models configured with `images` in `models.json` advertise that capability
  to clients, so vision models can receive attachments and image tool results.
  After updating an existing installation, refresh the provider's models and
  reconnect the client to regenerate its model configuration. Models whose
  image support is unspecified remain unknown.
- A prompt that produces no reply text, thinking text or client tool call
  for two minutes fails explicitly and its harness is stopped. This deadline
  resets on output. No harness remains running during client execution;
  the separate thirty-minute continuation deadline still applies.
- Cancellation terminates the harness process tree and removes its private
  files. A tool turn expires after thirty minutes without results. An expired
  turn, changed history, unavailable executable or refused model is an
  explicit error, with no direct API fallback.
- Sessions waiting for tool results are in memory: restarting the plugin host
  loses them. Retry from before the outstanding tool call. Transcript replay
  after each tool step adds model context processing and startup overhead;
  durable ACP session restoration is not included.
- The subprocess and MCP tests run on macOS. Windows process-tree cleanup and
  Linux behavior require real-platform validation.

## Verification

```sh
node --test contrib/vibe-acp/bridge.test.js
go test -tags nogui ./internal/provider ./internal/gateway -run TestMistral
```

The Node fixture starts a real subprocess, exercises JSON-RPC and HTTP MCP,
and checks model discovery, stream/whole replies, repeated tool continuations,
account and transcript isolation, cancellation, errors and cleanup. It never
contacts Mistral or reads live credentials. These checks cannot verify billing.
