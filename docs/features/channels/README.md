# The channel platform

How a chat platform becomes a channel in this repo: where the code lives, what contract it implements, what the Hub does with it, and what you have to touch to add the next one.

User-facing setup lives in [public-docs/hub/channels](../../../public-docs/hub/channels/index.md). Day-to-day operation lives in [../../guides/developer-guide/channels-operations.md](../../guides/developer-guide/channels-operations.md). This doc is for the person writing or porting a vertical.

## Three owners, and why

| Owner            | Owns                                                                                                                                |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| The **vertical** | Protocol facts: how this platform addresses a conversation, formats a message, chunks, mentions, uploads, and what its API refuses. |
| The **Hub**      | Credentials, accounts, routing, durable admission, the agent seam, operator surfaces.                                               |
| The **daemon**   | Agent lifecycle. A channel never talks to it directly.                                                                              |

Every boundary dispute resolves the same way: if the answer changes when the platform changes, it is the vertical's; if the answer changes when the deployment changes, it is the Hub's. That is why upstream OpenClaw's inbound pipeline — routing, pairing, media policy, dispatch, the reply closure — is _omitted_ from every port and re-entered through `fusion/`.

## Package layout

Ports keep upstream's tree so the next sync is a diff, not a re-read.

| Upstream root                                                                                           | Local root                                        | Package                           |
| ------------------------------------------------------------------------------------------------------- | ------------------------------------------------- | --------------------------------- |
| `extensions/<channel>/src/`                                                                             | `packages/channels/<channel>/src/`                | `@clisbot/channels-<channel>`     |
| `packages/markdown-core/src/`                                                                           | `packages/channels/markdown-core/src/`            | `@clisbot/channels-markdown-core` |
| `src/agents/tools/`, `src/channels/plugins/`, `src/infra/outbound/`, `src/plugin-sdk/` (selected files) | `packages/channels/core/src/<same relative path>` | `@clisbot/channels-core`          |

Relative paths and file names under a root stay identical to upstream. Only import specifiers are rewritten. Fusion-owned code — anything with no upstream counterpart — lives outside those roots, which in practice means `src/fusion/` and `packages/hub/**`.

Two packages have no upstream root at all: `packages/channels/shared` is the contract this repo invented, and both it and `core` are consumed by every vertical.

### Runtime package installation

In-repo verticals (`loadMode: "in-repo"`) resolve their workspace package from
the Hub's normal dependency tree. They do not copy code into an account
directory and do not create `install-<channel>.lock` files. A missing built
entry fails closed; the workspace package manifest and the repository lockfile
remain the source of truth.

Every in-repo vertical and contract package is a `dependencies` entry of
`@clisbot/hub`. Packaged Hubs (npm, Docker, the desktop's `app.asar`) install
only `dependencies`, so a vertical left in `devDependencies` works in the repo
and is missing from the release; that shipped twice. The loader finds packages
with `require.resolve` from the Hub (`channels/install/in-repo-packages.ts`),
never from its own file location, because the compiled and bundled Hub sit at
different depths. Three checks hold this: `in-repo-packages.test.ts` compares the pins with the
Hub's `dependencies`; the desktop `afterPack` refuses an `app.asar` without each
pinned entry and plugin; and `clisbot-hub-smoke.mjs` loads every in-repo channel
through the real loader, in the Docker image and, from the desktop's `afterSign`
on a macOS build for the host's architecture, inside `app.asar`.
The Hub compiles and typechecks against the channel packages' built output, so
they build first: `npm run build:channels` (run by `build:hub` and the CI
typecheck) and the Docker pack both take their build order from
`scripts/channel-packages.mjs`, which reads the pins, so neither needs an edit.

Published or bundled supply (when enabled for a channel) is installed once per
Hub under the managed project rooted at `CLISBOT_HOME/plugins/channels/`:

```text
CLISBOT_HOME/plugins/channels/
├── package.json
├── package-lock.json
└── node_modules/
    ├── openclaw/
    └── @openclaw/<channel>/
```

The package manager lockfile records package versions and integrity. Account
configuration and runtime state remain in the account's scoped
`CLISBOT_HOME/channels/<organizationId>/<channel>/<accountId>/` dir; package
code is never duplicated per account.

**Never run the formatter over a ported file.** The local oxfmt reflows constructs upstream's does not, which breaks byte fidelity and fails the sync check. `.oxfmtrc.json` carries the ignore list; add a file there when the check reports a whitespace-only mismatch.

## The shared contract

`packages/channels/shared/src` is the whole type surface a vertical implements. Four things matter.

**`ChannelPlugin`** (`packages/channels/shared/src/plugin.ts:62`) is the drive surface: `gateway.startAccount`, `outbound.sendText`/`sendMedia`, `messageActions`, `directory`. It has an **open key set** on purpose. `agentTools`, `actions`, and `setup` ride there untyped, and the Hub reads them structurally (`packages/hub/src/channels/channel-agent-tools.ts:58`, `packages/hub/src/channels/supervisor/qr-login.ts:35`). Adding a slot to the typed part of `ChannelPlugin` forces every vertical to know about a feature only one of them has; the open key set is how one channel ships a QR wizard without the other six growing a field.

**`HostRuntime`** (`packages/channels/shared/src/host.ts:186`) is what the Hub injects: `onInboundReply`, keyed state stores, logging, and the optional `inboundLedger` and `inboundQueue`. `packages/hub/src/channels/loader/host.ts:173` declares a structurally identical copy. That duplication is deliberate — a vertical importing Hub code would make the Hub a dependency of its own plugins, so the two files are kept in step by the contract tests rather than by a shared import.

**`InboundQueueSink`** (`host.ts:141`) is the durable seam. `fail` takes a disposition of `retry`, `dead-letter`, or `release` (`host.ts:175`); `release` returns the row unattempted and does **not** spend retry budget, which is what makes back-pressure different from failure.

**`ChannelInboundEvent`** (`packages/channels/shared/src/monitor.ts:127`) is the normalized event an L2 transport emits. `kind` (`monitor.ts:34`) is one of `message`, `command`, `callback`, `edit`, `delete`, `reaction`, `member`, `channel`, `pin`, `topic`, `poll_answer`, `interactive`; absent means `message`. `facts` (`monitor.ts:113`) carries exactly one typed member per kind, so a reaction event is not a message with a weird body. The Hub's routing policy is keyed on `kind` (`packages/hub/src/channels/plane/inbound-kinds.ts:95`), and that is what stops a topic-rename event reaching an always-reply agent as plain text.

`kind` and `facts` cross the wire flattened, as `EventKind` and one `EventFacts` key (`monitor.ts:198`), because the ctxPayload the ported host code reads is flat.

## Durable admission

**Nothing acknowledges the platform before the event is durably stored.** This is the invariant the whole reliability story rests on, and each transport family expresses it differently:

| Family      | Channels                                                   | What "before the ACK" means                                                                                                                                                                                                                                                                                                                                                                                |
| ----------- | ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Socket**  | Slack Socket Mode, Feishu long connection, Discord gateway | The socket ACK is sent after `enqueue` returns. A gateway `RESUME` redelivery is dropped by message-id dedupe, not replayed.                                                                                                                                                                                                                                                                               |
| **Poll**    | Telegram, Zalo, Google Chat Pub/Sub                        | The update watermark advances only after admission. Zalo has no watermark at all — the loop admits, retries in place, and drops loudly rather than asking for the next update on a failed store. Google Chat's Pub/Sub ack is its watermark: a message is acked after admission and released for redelivery when admission throws.                                                                         |
| **Webhook** | Google Chat, Zalo, Telegram, Feishu, Slack Events API      | The `200` is written after admission. A failed store answers `503`/`500` so the platform redelivers; a malformed envelope answers `400` so it does not. Signature verification runs _before_ the body is read past a pre-auth size cap.                                                                                                                                                                    |
| **Push**    | Zalo Personal, WhatsApp                                    | There is no ack and no cursor: zca-js and Baileys acknowledge the platform before the handler runs, and nothing is redelivered. Admission is retried a bounded number of times and then dropped with an error-level line — the only family where a lost message is possible, stated rather than hidden. WhatsApp sends its read receipt only after admission, so a dropped message is never shown as read. |

A transport that cannot express the invariant does not ship. If you find yourself acknowledging first "because the provider window is short", the exception has to be written down: Slack slash and interactive callbacks are ACK-first because Slack closes the response window in three seconds, and that is the only one.

## The Hub side, in order

One inbound message walks this path. Each row is the file to open.

| Stage               | File                                                               | What it decides                                                                                                                        |
| ------------------- | ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------- |
| Catalog             | `packages/hub/src/channels/catalog.ts:85`                          | Metadata only: label, auth kind, transports, credentials, claimed capabilities, extra tools.                                           |
| Supported names     | `catalog.ts:512`                                                   | `SUPPORTED_CHANNEL_NAMES` — every channel union, zod enum, `Record` key and DB check constraint derives from this tuple.               |
| Pins                | `packages/hub/channel-pins.json`, `channels/install/pins.ts:141`   | Which supply serves the channel: `published`, `bundled`, or `in-repo`.                                                                 |
| Loader              | `channels/loader/load-channel.ts:213`                              | Imports the entry, calls `setChannelRuntime`, produces the plugin.                                                                     |
| Config enums/schema | `channels/config/enums.ts:14`, `config/schema.ts`                  | What an operator may author on an account and a Route.                                                                                 |
| Compile             | `channels/config/compile.ts:173`, `compile-support.ts:195`         | Authored YAML → `ChannelControlPlane`. `DRIVABLE_TRANSPORT_MODES` is where a mode the Hub cannot receive on is refused.                |
| Defaults fold       | `channels/config/inheritance.ts`                                   | `defaults:` layers (org < account < route) → the one effective block a route carries, plus the approval-rule merge.                    |
| Account carriers    | `channels/supervisor/account-carriers.ts:162`                      | The per-account credential projection handed to `startAccount`. See below.                                                             |
| Connections         | `db/channel-connections.ts:29`, `credentials/credential-cipher.ts` | One table per channel; AES-256-GCM envelope bound by AAD to its scope.                                                                 |
| Supervisor          | `channels/supervisor/index.ts:607`                                 | Starts, stops, reconciles accounts; owns transport state.                                                                              |
| Host transport      | `channels/daemon/enrolled-client.ts`, `daemons/registry.ts`        | Reaches the Route's Host over the connection that Host holds to the Hub. See below.                                                    |
| Ingress queue       | `db/channels.ts:571`, `channels/ingress/drain.ts:347`              | Durable rows, claim lease, fencing, per-lane exclusion, retry, dead-letter.                                                            |
| Plane routing       | `channels/execution.ts:201`, `plane/inbound-kinds.ts:95`           | Route match, access, mention policy, and the per-`kind` disposition.                                                                   |
| Rules               | `channels/config/audience.ts`, `channels/rule-trigger.ts`          | A Route's ways in: Where, Who and the trigger conditions per Rule; the app edits them in `settings/channel-route-audience-fields.tsx`. |
| Session workspace   | `channels/workspace-organization.ts:71`                            | Which workspace a created session lands in (`workspace.organize`). See [workspace organization](../workspace-organization/README.md).  |
| Message tool        | `channels/channel-reply.ts:92`, `channel-message-tool.ts:128`      | The MCP `message` tool and the per-channel action catalog.                                                                             |
| Outbound media      | `channels/media/outbound-stager.ts:183`                            | A send's `media`/`attachments`/`buffer` → one staged local file per attachment. See below.                                             |
| Inbound media       | `channels/daemon/inbound-files.ts`                                 | A received file, downloaded on the Hub, written to the Agent's Host before the prompt goes out. See below.                             |
| Channel agent tools | `channels/channel-agent-tools.ts:70`                               | Mounts `plugin.agentTools` on the reply MCP server, authorized per call.                                                               |
| Streaming producer  | `channels/streaming/producer.ts:88`                                | Turns the turn's accumulating text into an edit-in-place draft.                                                                        |

### Reaching a Host

A Host is private: no public address, and nothing dials into it. The daemon opens one socket to the Hub at enrollment and keeps it alive itself, which is why automations have always run over it. The channel plane does the same — `daemons/registry.ts` hands out that socket as a plain daemon session (`DaemonSessionChannel`), and `channels/daemon/enrolled-client.ts` speaks the ordinary session RPCs over it. Both transports share one wire in `channels/daemon/session-protocol.ts`.

Nothing pings to find out whether a Host is there. The Hub is the server for that socket, so a Host that is away fails the call at once with `host_not_connected`, and reconnect stays with the daemon's own retry loop. The app reads the same fact: `presence` on the Hub's `daemons` resource is what both the Hosts screen and a Route row show.

Dialing the daemon back (`channels/daemon/ws-client.ts`) is kept for the two cases that ask for it: an explicit daemon target (`CLISBOT_HUB_CHANNEL_DAEMON_URL`, or a dev/self-host that wants it), and an account whose Host this Hub cannot resolve. It is not a fallback — a private Host reached that way has to cross the public relay, and a relay socket can go dead with the Hub none the wiser.

### What a carrier is

`startAccount` gets two views of the same account (`account-carriers.ts:24`): a **flat** `ctx.account` and a **nested** `cfg.channels.<ch>.accounts.<id>`. Upstream code reads one or the other depending on which module it came from, so both are built, from the same source, every time. Connection credentials always beat authored config — an operator cannot override a stored token from a config file.

This is also the seam that once broke every non-token channel at a stroke: an earlier version forwarded only `botToken`/`appToken`, which silently disabled Feishu, Google Chat, and Zalo starts. Build the carrier for the fields the vertical actually reads, and add a case to `account-carriers.test.ts`.

### Inbound files

A vertical downloads a message's files into the account's downloads dir on the
Hub (`mediaDownloadDir`) and folds an `[Attached files]` manifest into the text,
one line per file ending in `→ <path>`. That path is on the Hub. The Hub and the
Host share a filesystem only when both run on one machine; a cowork Hub and its
sandbox Hosts are separate pods, and an Agent given the Hub path cannot read the
file.

So before any prompt goes out, the Host client (`channels/daemon/client.ts`
`sendAgentMessage`) writes each listed file to the Host with
`channel.file.write.request` (512 KiB base64 chunks, in order) and rewrites its
line to the Host's copy, `<CLISBOT_HOME>/uploads/channel/<fileId>/<name>`. The
partial file is `uploads/channel/<fileId>.part`, not `<name>.part`: a name may
already use all 255 bytes. The Host writes one file's chunks one at a time, so a
retry that starts over cannot interleave with an attempt still writing.
`fileId` hashes the Agent, the Hub path, the size and the mtime, so a retried
prompt names the same Host path and the daemon's receipt sees the same request.
A file that cannot go says why on its line instead of a path: no longer on the
Hub, over `CHANNEL_FILE_WRITE_MAX_BYTES` (100 MB, `@clisbot/protocol/channel-files`),
a Host without `server_info.features.channelFileWrite` (asked to update), or a
Host that answered the write with `rpc_error` (no `hub.execute`, a full disk),
whose reason is quoted. A refusal does not fail the prompt; a write lost to a
timeout or a dropped Host does, and the delivery is retried.
Only lines naming a file inside the account's own downloads dir, symlinks
resolved, are touched: a sender can type a manifest line, and the Hub never
reads anything else for it. The RPC needs `hub.execute`, and the Host writes
only under its own uploads dir.

### The reply capability

A tool-path Agent reaches the `message` tool at `POST <Hub>/mcp/channel` with its
capability as `Authorization: Bearer <token>` (`channels/channel-reply-endpoint.ts`).
The token can post into its conversation and attach Host files until it expires
(7 days, sliding while used), so it never goes in a URL: proxies and edge access
logs keep paths, and an access-log index readable without auth held about 836
`/mcp/channel/<token>` URLs in a week (2026-12-01). Every provider passes the
`mcpServers` entry's `headers` on, Hosts from 2.2.2 included. The Host reads the
token from the same header to check a Host-file send (`server/hub/channel-file.ts`).

`/mcp/channel/<token>` still answers for a capability issued before this change,
because its Agent was created with that URL (`header_only = false` on the row).
Such a capability no longer slides, so the last one expires one TTL after the
upgrade; a header-issued token presented in a path is refused like a wrong one.
`CLISBOT_HUB_CHANNEL_MCP_PATH_TOKENS=off` refuses every path token at once: legacy
sessions then lose the tool until their next session, and a hybrid Route still
posts their answers as text. The path route goes after 2027-01-31
(`COMPAT(channelMcpPathToken)`).

| Hub \ Host  | Host before this change                                                         | Host with it |
| ----------- | ------------------------------------------------------------------------------- | ------------ |
| Hub before  | path tokens, as before                                                          | works        |
| Hub with it | tool and replies work; a Host-file attachment is refused until the Host updates | works        |

Update the Hosts first, then the Hub.

### Outbound files

One tool sends text and files: `message` `send` with upstream's `media`,
`attachments[]`, `buffer`, `caption` and `asVoice`. There is no separate file
tool — the earlier `send_file` is deleted, not aliased.

Local paths belong to the Agent's **Host**, not to the Hub. The Hub resolves
its server-owned reply capability to the account's Host and bound Agent, then
reads the file through `channel.file.read.request` on the existing Host socket.
The Host verifies the capability hash against that Agent's `channel_reply` MCP
configuration before reading. File access uses the Host user running the Agent;
there is no separate Project-root restriction. Absolute paths outside the
Project (including provider-generated images) and readable symlinks work.

Reads are bounded to 512 KiB chunks, with the channel's upload cap and a file
version checked by the Host. The Hub stages those chunks into its own temporary
file for the native upload and removes it after success or failure. It never
tries the Agent's path against its own filesystem. The existing channel-plane
enable switch owns this path; with the plane off no reply tool is installed.
`server_info.features.channelFileRead` gates the RPC once at the Host client:
an older Host gets an explicit update-required error, with no local fallback.
The request/response are additive and existing clients keep their wire shapes.

A remote `http(s)` source still goes through `channels-shared`'s guarded read:
public hosts only, no redirects, and the channel's outbound cap enforced on
`Content-Length` and again on the bytes. Inline `buffer` data retains its existing
Hub-side staging path.

Two things about the staging seam are not visible from either side alone:

- **Core stages `buffer` itself.** `message-action-params.ts` decodes inline
  bytes through the same media host adapter the Hub backs, then rewrites the
  send to the staged _path_. So the stager is handed a file it just created,
  under the staging root, and has to recognize its own output so it does not
  ask the Host to read a Hub staging path.
- **A stager is per call, not per process.** It is installed in an
  `AsyncLocalStorage` scope next to the outbound sender, because one Hub serves
  many organizations and each call stages in its own temporary directory with its own
  channel cap.

Text is never parsed into uploads. An Agent whose own app renders images still
writes `![Chart](file:///…/chart.png)` from habit, and a channel shows that as raw
Markdown no one can open. So channel-bound text (the streamed draft, the relayed
final answer and its retries, the `tool`-path fallback, and a `send`'s
`message`/`text`/`caption`) goes through one rewrite,
`packages/hub/src/channels/media/local-embeds.ts`:

- an embed or `file:` link of a file the `message` tool posted this turn is
  dropped; an answer that was only that embed posts nothing more;
- any other image of a `file:` URL or absolute path, or `file:` link, becomes `[Image not attached: chart.png]`
  (`[file not attached: …]` for links), so the answer around it survives and no
  one is told an image was sent; an embed cut off before its `)` counts too;
- `http(s)` and relative images, plain paths written as text, fenced and indented
  code, inline code and quoted lines stay as written;
- a draft holds back an embed still being streamed, so a split URL never shows.

The tool-path prompt tells the Agent to attach generated images and never to link
local files. A file counts as posted only once its ledger row is confirmed: a
`send` that fails part-way still names the files it posted (a `media` delivery
that neither answers nor reports progress), and a retry of the same key resumes
after them. Code spans follow CommonMark: matching backtick runs, across lines.

One `send` becomes several platform messages: the body, then one per attachment,
each with its own delivery-ledger row under one `eventTurnId`. A failure part
way through reports `sentBeforeError` with the per-message receipts, so the
agent can tell "nothing posted" from "the text posted, the file did not".

### Why the queue exists at all

Upstream's `ingress-queue.ts` / `ingress-drain.ts` are not portable: they are written against a single-process SQLite file with `pid@boot-id` claim ownership and `blockedLaneKeys` computed in memory. The Hub serializes lanes inside the claim statement instead (`db/channels.ts`). The retry policy is ported verbatim into `@clisbot/channels-core`; the Hub supplies its non-retryable classes and sets `deadLetterMinAgeMs: 0`. The eight-attempt ceiling therefore frees a failed lane after about two minutes of backoff, plus dispatch time. The ceiling is also checked before dispatch, so recovered claims cannot bypass it. Upstream's default requires both eight attempts and 24 hours, which allowed hundreds of duplicate status replies in the 2026-09-27 incident. Back-pressure uses its separate release budget (50 releases) and does not spend failed attempts. Both paths stop dispatching at ten minutes from admission or explicit operator resubmission; resubmission keeps the original FIFO position. Retry and deferral wake times are capped at that expiry. These are Hub-owned defaults in `ingress/budget.ts`, not changes to the upstream retry policy.

The queue owns durable admission and completion. The inbound ledger is an audit: the drain records it before dispatch, including queued events with a missing audit row. A consume-mark failure after successful dispatch is logged and does not replay the command or block the lane. This does not make an external post and queue completion atomic; a process crash between them still needs the operation's own idempotency protection. Do not move audit recording back behind transport admission: waking the drain before that second write allows the missing-ledger state found in the same incident. The precise original crash or failed write that produced those rows was not established.

One dispatch has a five-minute deadline, shortened to the remaining event age. This bounds admission/session creation/prompt handoff, not the Agent turn that runs after handoff. Deadline expiry or account cancellation ends the row as `dispatch-outcome-unknown`, frees its lane, and never schedules an automatic replay. The attempt signal follows asynchronous continuations to the daemon RPC and outbound-post boundaries; a queued post retains its own submitting attempt, not the attempt of the worker draining its outbound lane. Messages with this outcome are excluded from automatic context replay, even without `sent_in`, and the notice asks the sender to check the session before resending. An already-issued RPC or platform write cannot be recalled, and a hard process crash still has the non-atomic completion gap described above. Graceful `stop()` continues to await settling workers, bounded by the dispatch deadline.

One consequence worth knowing before you read the drain: a Fusion claim consumes its attempt at claim time, so the stored count is shifted back by one before upstream's policy sees it (`ingress/drain.ts`).

### Starting a session without losing the message

A first message costs a session create, and a create is the slowest call on the path: the daemon spawns a provider process and waits for it. These rules follow from that, and they hold together:

- **A message is completed only when it was handled.** A create or first prompt that fails throws, so the drain retries the row. Returning `ignored` there completed the row and the sender heard nothing.
- **The pending marker is given up on a known outcome or a timeout, never on a guess.** A call refused before it was written (`HostNotReachedError`) releases the marker at once. A create that was issued and did not confirm keeps it, because the daemon may hold the Agent; the retried message finds that Agent by its execution-id label, binds the reply capability the create issued (`bindTurn`), and delivers the prompt. An Agent still `initializing` retains its pending marker without binding or sending, even past the TTL; orphan recovery leaves it pending too. Only readiness permits recovery to bind it. After `PENDING_MARKER_TTL_MS` with no Agent the marker is released and the thread starts over (`bindings/pending-marker.ts`, `bindings/session-start.ts`).
- **A create never waits while holding a worker.** A Host runs `MAX_CONCURRENT_CREATES_PER_HOST` creates at once (`daemon/create-gate.ts`). Past that, `startSession` returns `deferred` before it records a marker, and the row goes back to the queue. The drain runs more workers per account than the gate has slots, so follow-ups and commands keep moving while a Host is busy starting sessions. The release budget (50) and ten-minute event age bound how long a message waits for a slot.
- **A slow create is visible.** While it runs, the typing surface is extended every 20 s (it has no agent yet, so the TTL sweep would drop it) and the sender is told once.
- **A message is one request.** The daemon keys every prompt by the message and keeps a receipt, so a replay has to ask for exactly what the first attempt asked. The prompt that opens a session and its retry — which finds the session bound and arrives as a follow-up — go through one `deliverPrompt` (`bindings/index.ts`) and both steer. A first prompt that interrupted and a retry that steered was refused as `agent_request_key_conflict` on every attempt.
- **A Steer names the running turn on a Host with the input queue.** That Host (`hostInputQueue`, from 2.1.4) refuses a Steer that names no turn while one runs, so a mid-turn follow-up or `/steer` that named none was refused until the turn ended or the drain gave up. The Hub reads the running turn from the Host and sends it as `expectedTurnId`, and does not send while that turn has no id yet. The receipt fingerprint includes the turn, so the turn is recorded in the Hub database before the send (`channel_steer_targets`, first writer wins) and every attempt of the message names it — after a lost answer, a Hub restart or on another process. The record outlives success for that replay. Each attempt counts itself before it sends, and the record is dropped only once every attempt that began is known not to have reached the agent (the Host never saw it, or refused the Steer first); one attempt with an unknown outcome keeps the turn. It is pruned with the ingress rows (`daemon/steer-target.ts`). A Steer the Host still refuses is queued behind the running turn ([conversation flow](conversation-flow.md)). A Host before 2.2.2 keeps a refused attempt's receipt, so there the queued send is refused again and dead-letters; only updating the Host closes that.
- **A receipt refusal is final.** `agent_request_key_conflict` and `agent_request_outcome_unknown` become `AgentRequestRefusedError` (`daemon/agent-request-refusal.ts`), which the drain dead-letters at once instead of retrying for a day with its lane blocked. `outcome_unknown` is not resent under a new key: the Agent may already have the message.
- **A dead-letter is told.** Whatever ended the row — a refusal, the retry ceiling, the release budget — the sender gets one line in the conversation the message came from. For an uncertain dispatch outcome, it asks them to check the session before resending (`onDeadLettered` in `bindings/conversation-flow.ts`).

What waits for what once a message is admitted (lane = binding), what the Agent is given, and how replies are ordered and retried is [conversation flow](conversation-flow.md). Two queue facts stay here: a row keeps the lane it was admitted with, so rows admitted under an older lane rule cannot deadlock newer ones; and arrival order is `(created_at, id)` with a random id, so two rows of one lane stamped in the same instant have no defined order.

## The `fusion/*` pattern

Every vertical has a `src/fusion/` directory, and the split inside a package is the same everywhere:

- **Outside `fusion/`** — the port. Upstream's file names, upstream's code, only specifiers rewritten. Do not rename, reorganize, or "clean up" these files; every edit is paid for again at the next sync.
- **Inside `fusion/`** — Fusion-owned replacement code at the exact boundary where upstream depended on an OpenClaw host that does not exist here.

The recurring members, and what each replaces:

| File                                                                                  | Replaces                                                     |
| ------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| `account-config.ts`                                                                   | Upstream's config-file account resolution → the Hub carrier. |
| `inbound-adapter.ts`                                                                  | Upstream's monitor normalization → `ChannelInboundEvent`.    |
| `admission.ts`                                                                        | Upstream's dispatch → the durable queue.                     |
| `polling-session.ts` / `webhook-session.ts` / `ws-session.ts` / `listener-session.ts` | Upstream's `monitor.ts` transport loop.                      |
| `runtime.ts`, `runtime-api.ts`, `runtime-env.ts`                                      | Upstream's global runtime closure → `HostRuntime`.           |
| `tools.ts`                                                                            | Upstream's plugin-SDK tool registration → the Hub registrar. |
| `ssrf-fetch.ts`, `proxy-fetch.ts`, `secret-file.ts`                                   | Upstream's pinned dispatcher stack → an explicit guard.      |

A boundary that is not on this list is a signal: either the vertical is doing something the Hub should own, or the Hub is missing a capability the vertical genuinely needs. Widen the seam; do not narrow the native behaviour to fit an old interface.

## The deviation ledger

Every package carries `upstream-sync.json`: `{ upstreamRepo, baselineCommit, roots[], files[], omitted[], deviations[] }`.

- A `files[]` entry is `{ local, status, upstream?, deviation?[] }` with status `verbatim | adapted | reimplemented | fusion-owned`.
- `fusion-owned` must carry **no** upstream path. `adapted` and `reimplemented` must cite at least one deviation id.
- A `deviations[]` entry is `{ id, file?, reason, tests?[] }` with ids shaped `D-<CH>-NNN`.
- `omitted[]` names an upstream file deliberately not ported, with a reason.

`npm run channels:sync:check` (`scripts/channel-upstream-sync.mjs:274`) enforces all of it: every local production file has an entry, every `verbatim` file byte-matches `git show <baseline>:<upstream>` after normalizing away only the `// upstream:` header line, module specifiers, and trailing whitespace, every deviation id is unique and referenced, and unmapped upstream files warn (fail under `--strict`).

Prose descriptions of deviations do not count. The ledger is the record, `DEVIATIONS.md` in the two oldest packages is history, and the reason field is where the "why" goes.

At every sync, walk the ledger: an entry upstream has since fixed gets deleted and the local deviation reverted; an entry upstream will not fix keeps its row with an updated status. That walk is the mechanism that keeps "we deviate when we must" from turning into permanent unexplained drift. The procedure lives in [upstream-sync-and-contribution.md](../../guides/developer-guide/upstream-sync-and-contribution.md#openclaw-channel-source-manifests).

## Adding a channel

Ordered, and each step names the file. Derived from how Zalo and Feishu were wired; each vertical's own `HUB-WIRING.md` is the handoff document its author wrote for this step, and it is the first thing to read.

**In the vertical package:**

1. Port the upstream extension into `packages/channels/<channel>/src/`, keeping paths and file names. Depend on the same third-party SDKs at upstream's versions.
2. Write `src/fusion/` for each boundary: account config, inbound adapter, admission, transport session, runtime shim.
3. Publish `ChannelPlugin` from `src/plugin.ts` and a `createChannelEntry` default export from `src/entry.ts`.
4. Fill `upstream-sync.json` and get `npm run channels:sync:check` to PASS.
5. Write `HUB-WIRING.md`: catalog shape, transports and required config, the pin, config keys, carrier field names, connection credentials, tool entry points, and what you did **not** wire.

**In the Hub:**

6. `packages/hub/src/channels/catalog.ts` — the entry, and its name in `SUPPORTED_CHANNEL_NAMES`. Claim a capability only when a test on the production path proves it.
7. `packages/hub/channel-pins.json` — `loadMode: "in-repo"`, `inRepoPackage`, `entry`, `plugin.{specifier,exportName}`; and the package in `packages/hub/package.json` `dependencies` (not `devDependencies`), then refresh the lockfile.
8. `channels/loader/vertical-contract.native.ts:67` — add to `LATER_IN_REPO_CHANNELS`.
9. `channels/config/compile-support.ts` — a transport schema, the one drivable mode, and the account's drive-path config keys.
10. `channels/config/schema.ts` — only if the account needs new authored leaves.
11. `db/schema.ts` + a drizzle migration — the per-channel connection table. Check constraints regenerate from the catalog tuple.
12. `db/channel-connections.ts` and `db/types.ts` — register the table and its credential field names.
13. `channels/connections/<channel>.ts` — probe then configure, with a differential test pinning the probe to the vertical's own `probe.ts`. **Probe before storing**, so a wrong credential fails at setup rather than at the first message.
14. `channels/supervisor/account-carriers.ts` — the builder, both views.
15. `channels/http/operations.ts` and `management-api/index.ts` — the configure input schema and the default transport.
16. `channels/channel-message-tool.ts:128` — the advertised message actions.
17. `channels/streaming/driver.ts:35` — the channel's draft limits.
18. `channels/plane/inbound-kinds.ts` — only if the vertical emits a `kind` the table does not cover.
19. `packages/cli/src/commands/channels/secret-file.ts` — the credential file shape, if it is a new one.
20. Tests: `catalog.test.ts`, `config/compile.test.ts`, `supervisor/account-carriers.test.ts`, `connections/<channel>.test.ts`, and a live-boot case that drives the real built `startAccount`.

`channel-agent-tools.ts` needs no edit. The Hub reads `plugin.agentTools` off the loaded vertical; Hub production code never imports a channel package, which is why Feishu's tools reach the agent without a Hub-side import despite what its `HUB-WIRING.md` §7 originally proposed.

## Access policy

A Route is where messages go; its **Rules** (stored as `audience:`) are the ways
in. Each Rule says where (DMs or which group chats), who, and when: whether it
needs a mention, whether an unmentioned follow-up continues, and an optional
`contains` text filter. A message gets in when any Rule matches
([Routes and Rules](../../audits/2026-10-05-routes-and-rules.md), amending the
[audience rules decision](../../audits/2026-09-19-route-audience-rules.md)). The
Rules are the Route's conversation selector too: a Route applies to a
conversation when the union of its Rules' Where covers it
(`CompiledRoute.where`) and, for a new conversation, a covering Rule's
`contains` matches (`routeApplies`, `rule-trigger.ts`).

- **The trigger is per Rule, resolved twice.** Before the sender is known, the
  conversation's trigger is the loosest of the Rules covering it
  (`conversationTrigger`): if any lets a plain message in, the Hub reads the
  sender. After, it is the loosest of the Rules that admitted this sender
  (`senderTrigger`), so "Owners without a mention, everyone else with one" in
  the same room holds. A Rule that authors no leaf inherits it from the
  `defaults:` layers (organization < account); the Route itself no longer
  carries `requireMention`, `followUp` or `contains`, and the schema refuses
  them there. What follows describes the gate as built;
  operator-facing behaviour is documented once, in
  [`public-docs/hub/channels/index.md`](../../../public-docs/hub/channels/index.md).

- **Where is decided on the conversation, Who on the sender.** `config/audience.ts`
  owns both. DM is a Where like any other, so a rule covering group chats never
  admits a DM. `groups: public|private` matches only when the vertical reports
  the room's visibility on the event itself (`InboundConversationDetail.visibility`).
  Slack does, from `channel_type` (`channel` public, `group`/`mpim` private);
  Telegram does, from the chat object (a group with an @username is public, any
  other group private). No other event states it, so there a public/private
  filter matches nothing. A vertical that reports it claims the `visibility`
  catalog capability; the Route editor reads that claim to offer the filter and
  to warn when a rule uses it on a channel without it.
  Threads and topics belong to their room; a thread or topic id under
  `conversations` narrows to it. A thread without a binding of its own joins its
  room's session and Route, unless a Route names its id: then Route selection
  decides, so a forum topic with its own Route never inherits the group's
  session (`bindingForInbound`, `execution.ts`). A Route that names only the
  thread keeps one session per thread even under `binding.key: channel`
  (`deriveBindingKey`).
- **Who resolves per message.** `resolveChannelSender` (`policy/sender-facts.ts`)
  maps the sender through Channel identities to a Member, their organization role
  and Teams; `admin` includes Owners, `member` is every linked Member. The resolver
  runs only when a covering rule needs it — `anyone` and `identities` decide
  without a read. Unlinked senders are `null`, which only those two can admit.
- **Routes are ordered and fall through by sender** (`selectRouteForSender`).
  A Route that covers the conversation but admits nobody is skipped for the next
  — this is what allows tiers (Owner on a strong Agent first, Anyone in public
  rooms on a limited one after it). There is no catch-all: when no Route admits,
  the first applicable one is returned so the refusal is worded against it.
- **One answer to "which Route owns this".** A bound thread and a running
  Workflow's output both resolve through `recordedRoute`
  (`bindings/stored-route.ts`): among the Routes whose Where still covers the
  conversation, the recorded fingerprint, then the recorded position, then the
  first. Matching on the conversation alone would hand a tier-2 thread to
  Route 1 and cancel a tier-2 Workflow's output.
- **Only the rules shape loads.** A stored `match`, one-value `audience` or
  account `fallback` fails validation; the one-time script in
  `channels/one-time/` converted the stored data
  ([operations](../../guides/developer-guide/channels-operations.md#the-one-time-route-migration)).

`mayUseChannelRoute` (`policy/gate.ts`) is the one implementation both
`execution.ts` and the bindings engine call. Ways in, in order: a Rule;
then the Advanced paths below, unchanged. `channel.use` is no longer read
anywhere: the one-time script folded stored grants into rules, and
`authorizeChannelPrivilege` answers only Project privileges.

The **sender gate** is upstream's. `resolveDmGroupAccessWithLists` is ported
verbatim into `@clisbot/channels-core/security/dm-policy-shared`, and
`policy/access.ts` supplies only the three things upstream reads from its own
config and its own SQLite store: the folded `access:` block, the operator-approved
pairing list, and whether the conversation is a group. Nothing about `dmPolicy`,
`groupPolicy`, `allowFrom` or `groupAllowFrom` is re-derived here, so an upstream
change to the matrix arrives as a sync, not as a rewrite.

The **role gate** is the Hub's, because upstream has no role vocabulary — it has
an allowlist and a command-owner check. `policy/roles.ts` is a projection of the
privilege model in `channels/policy.ts`, not a second RBAC: an `approval.*`
holder is an `admin`, a linked identity with `bot.interact` is a `member`, and
the bound session's initiator is its `owner`.

Three shapes are worth knowing:

- **`access:` absent means the gate does not run.** Upstream's own defaults
  (`dmPolicy: pairing`, `groupPolicy: allowlist`) are fail-closed, and adopting
  them as an org floor would have silently denied every conversation on every
  already-deployed revision. So the compiler omits the key unless a layer
  authored a leaf — the same trick `sync.streaming` uses — and a revision
  written before the knob existed admits exactly what it always did.
- **An access-gate `allow` is itself a grant.** `mayUseChannelRoute`
  (`policy/gate.ts`) is the one implementation both `execution.ts` and the
  bindings engine call, and a sender the `access:` block admits passes it even
  with no Hub identity. Without that, pairing would be theatre: an
  operator-approved stranger has no linked identity and no role, so approval
  has to be the grant.
- **A bound conversation answers two routing questions, and only two.** Which
  route owns this conversation now, and does its target still match the bound
  session. The first is `storedRouteOwner` (`bindings/stored-route.ts`): among the
  Routes whose Where covers the conversation the binding recorded (its level, its
  room, its reported visibility), the one the binding recorded — by content hash
  while unchanged, by position after an edit — else the first that covers it. The
  sender is never consulted and the message text never is, so a bound
  conversation does not fall through: two people in one thread reach one Route
  and one session, and a `contains` keyword can never capture a bound
  conversation. The second compares the stored `target` with the route's: same
  target keeps the session, a different one releases the binding and mints a
  session at the new target, no route at all leaves the conversation unserved
  and silent. A Route's default Agent controls (`agentControls:`) are not part of
  the target, so changing them keeps every session, and a revision that changes
  nothing else is adopted without restarting accounts
  ([Route defaults](../slash-commands/README.md#route-defaults)). A conversation
  routed to a Workflow retires its bound session too — a Workflow mints no
  binding, so a session left behind would post beside the run. Retiring is
  gated exactly like starting: an inbound the route would not admit changes
  nothing. Authority is not part of this: Rules, `access:`,
  `bot.interact`, command privileges and approval all re-evaluate against the
  route as it is now, on every message, so tightening a policy takes effect on
  live conversations instead of stranding them.

- **The `/agent` and `/model` choice is conversation-scoped, not
  binding-scoped.** It cannot live on `thread_bindings`: a choice is made before
  the first turn as often as after one, and `/new` deletes that row.
  `channel_conversation_selections` outlives every session in the conversation
  and is read in `bindings/session-create.ts` at the one place a session is minted.
  Switching ends the running session because a Clisbot agent's model is fixed at
  create time — there is no set-model RPC, and pretending otherwise would report
  a model the agent is not running.

## Limits

Operator-facing behaviour is in [the public guide](../../../public-docs/hub/channels/index.md#limits);
the decisions are [2026-09-18](../../audits/2026-09-18-channel-chat-authority-and-limits.md)
and [2026-10-05, per Rule](../../audits/2026-10-05-routes-and-rules.md#limits).
Two places enforce them, and each has a reason to be where it is:

- **Inbound** is `plane/execution-limiter.ts`, reached through `admitExecution`
  in `execution.ts` for every admitted message and for the commands that start
  or steer a run outside the message path (`LIMITED_COMMANDS`). A refusal that clears with time carries `retryAfterMs`, so the
  durable ingress holds the message instead of completing it. That is how "wait,
  never drop" works for inbound. Leases hold the run slot in every scope
  (Bot, Conversation, Route, and the Rule that let the sender in, `limitRule`)
  until the run ends; the shortest `maxRuntimeSeconds`
  of those scopes arms the cancel timer.
- **Outbound** is `plane/outbound-pacer.ts`, wrapped around the account's
  `sendText`/`sendMedia` in the supervisor, not inside the plane. The tool-path
  MCP reply posts through `handle.post` and never passes the plane, so pacing
  anywhere higher would miss it. The pacer learns which Route serves a
  conversation from the plane's routing (`noteOutboundRoute`), because a post
  carries only the conversation id. The same wrapper puts the 30 s write
  deadline on every post, limited or not, which is why it also runs when no
  limit is set.

Both read their scopes from `plane/limit-scopes.ts`, so the two count the same
Bot, Conversation and Route; only inbound has a sender, so only it counts a Rule. Counters are in memory, per Hub process. A restart
starts every window empty and drops outbound sends still waiting. Replacing a
configuration cancels only the runs a stranger started (`cancelOnReplace`: the
run's Rule lets anyone in).

The database pool is the other shared limit. It holds 30 connections by
default (`CLISBOT_HUB_DATABASE_POOL_SIZE`, alias `CLISBOT_HUB_DATABASE_POOL_SIZE`;
`pg`'s own default of 10 is fewer than one busy account's drain workers). Each
account's drain runs at most half the pool, capped at 12 workers
(`accountDrainConcurrency` in `ingress/drain.ts`). There is no Hub-wide cap on
dispatches: a dispatch spends most of its time waiting on the daemon (a session
create, a prompt) and holds a connection only for its short queries, so a cap
on whole dispatches let two accounts stuck in slow creates block every other
account. Connection waits queue in arrival order in the `pg` pool itself. The
relay's ledger writes are retried briefly and logged as errors when they still
fail. PGlite has one in-process connection and keeps the 12.

## What is still open

Claimed nowhere else, so it belongs here rather than in a stale audit: secret redaction, callback authority, and SSRF limits are partial; delivery receipts and a diagnostics command have no operator surface. The goal ledger `docs/audits/2026-09-07-openclaw-channel-port-goal.md` tracks them slice by slice and is the current source of truth for what is done.
