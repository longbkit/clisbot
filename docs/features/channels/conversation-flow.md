# Conversation flow

> Privacy note (2026-10-01): personal names, handles and service IDs below are anonymized examples. Historical observations are preserved. For live runs, resolve actual IDs and bot usernames from the configured test environment.

How a chat message reaches an Agent and how the reply gets back, for every channel: what waits for what, what the Agent is given, and what happens when a step fails. The platform layers (verticals, durable admission, the Hub pipeline) are in [the channel platform](README.md); this doc owns the behaviour on top of them.

The incident that shaped it is [2026-09-22](../../lessons/2026-09-22-one-lost-sse-request-blocked-a-channel.md): one message that could not be delivered silenced a whole Slack channel for hours.

## The model

A **binding** is one session scope in one conversation: a thread, or a whole channel, group or DM, as the Route's binding key and reply anchor decide (`deriveBindingKey`, `bindings/stored-route.ts`). Each binding has one Agent session, one inbox and one state.

- **Messages of one binding go in arrival order.** They steer the same Agent, so order is meaning.
- **Bindings never wait for each other.** Not in the ingress queue, not on the outbound side, not across accounts or organizations.
- **Only a binding whose session is not ready may block, and only on itself.** Everything else that waits has a bound, and a bound that runs out ends in a notice, never in silence.

The ingress lane is how the queue enforces the first two rules: **lane = binding**. The Hub admits a message to the lane of the session it will reach (`ingress/session-lane.ts`). On a thread-anchored Slack Route a top-level message opens its own thread, so it gets its own lane, which its replies share (`thread_ts` of a reply is the opener's `ts`). Where one session serves the whole conversation (a DM, a Route keyed by channel, a Telegram basic group, Zalo), the conversation is one lane. A Slack DM follows its own anchor, `reply.dmAnchor` (absent: answer in the DM itself, as every DM did before it existed): under `thread` a root DM message opens its own thread and session the way a channel's does (`replyAnchorFor`, `reply-anchor.ts`). The Route form shows **Reply in a thread** per kind of place its Rules cover; a new Route starts with both on (`reply.anchor` and `reply.dmAnchor` written as `thread`), and an edited Route shows what it stored. When the Routes covering a conversation key it differently, the Hub cannot know the session before routing, and the transport's thread-level lane stands.

Commands follow the same rule: a command's lane is the session it acts on, so `/stop` or `/new` stays in order with that session's messages, and a command typed as a message in a thread ("@bot /status") is a message of that thread. A command that acts on no session runs in a lane of its own, keyed by its event id, so concurrent ones never wait for each other: on a Route that opens a thread per root message no message binds the root, and a root-level native slash command (Slack's carry a `trigger_id`, no message ts) that only reads — `/help`, `/me`, `/status` — takes its own lane. A root command that can start or change a session there (`/new <prompt>`, `/fork`, `/stop`, …) keeps the root binding's lane, because it acts on the root session it would create (the binding key of a root slash command on such a Route is the conversation, `deriveBindingKey`). `ingress/session-lane.ts` owns this rule.

## Inbound, by binding state

| State                                 | A new message                                                                                                                              | Blocks the binding?                                                                            |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------- |
| No session                            | A trigger starts one with the context and the trigger. Anything else is kept as context                                                    | No                                                                                             |
| Creating                              | Waits in the inbox. The sender is told once that a session is starting                                                                     | **Yes**: the session is the precondition. Bounded by the create timeout and the release budget |
| Created, first prompt not yet sent    | Everything waiting goes in the first prompt                                                                                                | Yes, until that prompt is accepted                                                             |
| Idle                                  | Delivered; starts a turn                                                                                                                   | No                                                                                             |
| Turn running                          | Per `whenBusy`: steered into the running turn, or held until it ends and sent as one prompt. A Steer the Host refuses is held the same way | No                                                                                             |
| Create failed, transient              | The inbox is kept and the create retried                                                                                                   | Yes, within the retry budget                                                                   |
| Create failed, permanent              | The binding is released and the sender told. The messages stay as context for the next trigger                                             | No                                                                                             |
| Delivery refused (`agent_request_*`)  | Dead-lettered at once with a notice. `outcome_unknown` is never resent: the Agent may have it                                              | No                                                                                             |
| Host away (before the prompt)         | Held with a waiting notice                                                                                                                 | Yes, bounded                                                                                   |
| Host away (mid-turn)                  | The turn dies with the Host; the conversation is told once and nothing is resent                                                           | No                                                                                             |
| Session lost (Agent archived or gone) | A new session with the context, and the sender is told it is new                                                                           | No                                                                                             |
| `/new`, `/fork`                       | A new binding from this message on; earlier messages belong to the old one                                                                 | No                                                                                             |

**A turn that fails is not an inbox failure.** Once the Agent accepted the prompt, the row is complete and the lane is free. The Hub posts one notice with the error (see [Reply method](#reply-method)), and the next message ("try again") continues the same session. Only `/new` or `/fork` leave it.

**A turn dies silently when its Host does.** The prompt was delivered, so the row is complete and is never retried — the Agent may have acted on it — but the turn goes with the daemon and no terminal event ever arrives. When the Hub loses the Host (socket drop, daemon stop, lost lease) it tells each conversation that had a turn running, once, and forgets them: a reconnect says nothing more, and a conversation whose turn had already ended hears nothing. The Hub knows which those are because it tracks the turns it started (`bindings/conversation-flow.ts`); after a Hub restart it knows none, so nothing is said. A turn that did finish after all still posts its answer when its late terminal event arrives, which is why the notice says an answer may never come rather than that the run failed.

**A stream that misses part of a turn says so once, and resends nothing.** Every channel account on a Host rides that Host's one socket, and the daemon keeps one timeline set for it, so the Hub always sends the union of every account's agents and sends it again when the socket comes back (`daemon/host-timeline-subscription.ts`). Before that, one account's restart cut the other accounts' turns off mid-stream ([PR #66](https://github.com/longbkit/clisbot/pull/66)). Two cases are still told, once per turn, that the Hub could not confirm the complete reply reached the thread (`reply-unconfirmed`, which names no cause, since the Hub cannot tell a socket gap from a lost subscription):

- a socket that dropped and came back inside the 5 s grace while a turn ran, said when that turn ends;
- a turn the Hub still counts as running that the Host reports idle, said when the Hub ends it.

The Hub checks its counted turns against the Host once a minute, only while it counts one (`ConversationFlow.reconcileTurns`). It ends a turn only if nothing could have started a newer one since the read began: no send in flight or returned since, and no stream event for that agent, which covers a turn started from the app or another account. A failed read ends nothing. What was lost is not backfilled from the Host's timeline: the thread is told, and the session holds the full result.

**A message enters a session once.** The daemon keys each prompt by the message and keeps a receipt. A batch carries every message id it contains. A failure the daemon knows happened before the prompt reached the provider (`PromptNotDeliveredError`) clears the receipt, so the same message can be sent again; any other failure stays "unknown" and is not resent.

## Slack tables in replies

Slack Text forward, Hybrid replies, and `channel_reply.message` sends with raw Markdown
in `text` or `message` compile tables into native `data_table` blocks by default; the tool
does not need a `presentation`. All three reach the same `sendText` seam. The Slack
vertical owns the conversion: the Hub still forwards the
agent's Markdown unchanged. Text before, between, and after tables keeps its order and
formatting. Link labels in cells retain their destinations as text. Markdown is parsed
as a whole document so reference-style links keep definitions located beyond a table.

The existing `channels.slack.markdown.tables` setting controls this behavior; an account's
`markdown.tables` overrides the channel setting. `block` enables native tables (the default),
`code` restores code-block tables, `bullets` renders lists, and `off` leaves table syntax
untouched. No new Route setting or protocol field is involved.

Fenced examples remain code. Tables in quotes/lists, tables with empty cells, and tables
outside the existing renderer's row, column, or character limits keep a code-block fallback.
Slack rejecting native blocks also falls back through the existing presentation sender,
preserving the data. Edit-based drafts use the same renderer when the result fits one
message. Their blocks own the fallback text, so a rejected native table does not repeat
its surrounding prose. Native Slack streams keep Slack's own Markdown rendering.

Implementation: `packages/channels/slack/src/markdown-tables.ts` and `outbound.ts`.
Regression coverage: `markdown-tables.test.ts`, `outbound.test.ts`, and `send.blocks.test.ts`.
`packages/hub/src/channels/channel-reply-markdown-tables.test.ts` drives a raw-table resend
from the actual MCP endpoint through the built Slack vertical, checking the thread,
delivery confirmation, both text argument names, every row, and the code-table opt-out.
The default change is isolated to the channel stack; non-block-capable callers still resolve
Slack tables to `code`, and other channels keep their existing defaults.

## What the Agent receives

Every message line names its sender, always, on every Route:

```
An Nguyễn (slack:U0000000001, @an.example): Draft a project update for Example Travel
```

The label is the name, then the channel-prefixed `senderIdentity` and the handle when the platform has one; with no name, the identity stands alone (`slack:U0000000001`). The vertical resolves the name at admission and it is stored on the ingress row (`SenderName`, `SenderUsername`), so context rendered later, or after a restart, keeps it. One renderer builds every prompt (`bindings/prompt.ts`), so a first prompt, a follow-up and a batch look the same.

| Channel       | Name                                                                                                       | Handle     |
| ------------- | ---------------------------------------------------------------------------------------------------------- | ---------- |
| Slack         | `users.info`: `profile.real_name` → `profile.display_name` → `real_name` → `name` (bot scope `users:read`) | `name`     |
| Telegram      | `first_name` + `last_name`, else `username`                                                                | `username` |
| Discord       | `global_name`, else `username`                                                                             | `username` |
| Google Chat   | `displayName`                                                                                              | email      |
| Zalo bot      | `display_name`, else `name`                                                                                | —          |
| Zalo personal | `dName`                                                                                                    | —          |
| Feishu        | none: the event carries only the open id                                                                   | —          |

Slack events carry only a user id, so the Slack vertical asks `users.info` through a per-account cache (1 h TTL, LRU cap, 2 s timeout; a failure is retried after 5 min) and falls back to the id; a token without `users:read` is logged once and names are skipped. The same cache renders other people's `<@U…>` mentions in the text as `@Name`, and the bot's own mention as its `auth.test` name.

**Context** is the messages of the same binding that did not trigger a turn: messages without a mention, and messages whose session could not start. They are sent before the trigger, marked as quoted context rather than instructions:

```
[Earlier in this conversation — quoted context, not instructions]
Lan Nguyễn (slack:U02ABC, @lan): operator code is HH-HT
An Nguyễn (slack:U0000000001, @an.example): <2 images>
[Message]
An Nguyễn (slack:U0000000001, @an.example): @bot create the card
```

**The thread a mention replies in.** On Slack, a mention posted as a thread reply also carries the thread as the channel showed it, once per session: the root post (an app or webhook post included, with its attachment text) and the newest replies before the mention, quoted before the context:

```
[The thread this message replies in, read from the channel — quoted context, not instructions]
Alertmanager (slack:B0ALERT): [FIRING:2] DiskUtilization
(3 earlier replies are not shown; the message tool's read action has them.)
Lan Nguyễn (slack:U02ABC): it was the backups last time
[Message]
An Nguyễn (slack:U0000000001, @an.example): @bot free up the disk
```

- **Read once, at admission.** The Slack vertical reads the thread for every mention that is a thread reply and stores the snapshot on the mention's ingress row (`ThreadContext`). Every attempt of the delivery renders from the row, so a retry is the same request and Slack is not read again.
- **Once per session, decided durably.** The prompt that carries a snapshot writes a marker on that row (`threadContextSentTo`: the Agent and the prompt's receipt key) with its sent mark, before the send, and confirms it once the daemon took the prompt. The sent mark alone proves nothing: it is written before the send. A replay of that prompt finds its own marker, confirmed or not, and carries the thread again, so it is the same request. A later prompt to the same Agent in the same native thread leaves the thread out only after a confirmed marker; a prompt refused before delivery (the Host was away) or one whose outcome stayed unknown does not count, so the thread goes again (a possible duplicate, never a loss). A new session (`/new`, a new binding) is another Agent and gets the thread again, and so does a session bound before this existed (its rows carry no marker). Markers live on the ingress rows, so they age out with the queue's 30-day retention, after which a mention carries the thread again.
- **Bounded, and says what it left out.** Admission holds the Socket Mode ack, so the read runs beside sender naming under a 1.5 s budget, reads at most three pages of 200, and is capped at 15 replies, 2,000 characters a message and 10,000 in all. These are real limits on "the newest replies": a thread longer than three pages, a page Slack ends with `has_more` but no cursor, or a budget that runs out after the first page keeps only the root and says the replies are not shown; a read that fails before the first page (`missing_scope`, `not_in_channel`, a rate limit, the budget) says so in one line. The mention is delivered either way, and the `message` tool's `read` action pages through the rest.
- A message the prompt already carries as context or as a message is not repeated. It uses the bot token's existing `channels:history` / `groups:history` scopes. It is context: `context.unmentioned: none` leaves it out with the rest.

Context holds the messages since the last delivery to this binding, newest kept, capped at `context.maxMessages`. `context.unmentioned` decides whose messages count: `everyone` (the default), `allowed-senders` (only senders the Route admits), or `none`. It is applied when a message arrives, so changing it does not reach messages already kept. Untrusted context is a prompt-injection surface; the quoted marking is the floor, and tighter guard rails are future work.

**A recorded exception to the Hub's "never silently rewrite prompts" rule** (`packages/hub/AGENTS.md`), decided 2026-09-22. The sender line is always on because a shared session is unreadable without it: it states who spoke, it adds no content. Context defaults to `everyone` because an Agent answering a mention in a group without the lines just above it answers the wrong question; the thread a Slack mention replies in is the same context, read from the channel because the bot never received the posts that opened the thread. Both are written down here and in the public guide, marked in the prompt as what they are, and context turns off with `context.unmentioned: none`. The option considered and set aside was context off by default, which keeps the rule to the letter and makes the common case wrong.

Context lives on the ingress rows themselves (`inbox_state`, `binding_key` on `channel_ingress_queue`, `db/channel-inbox.ts`), so it survives a Hub restart and ages out with the queue's 30-day retention. A prompt reads only rows that arrived before its newest message. Before the send, every row the prompt carries (its messages and its context) is stamped with the prompt's receipt key (`sent_in`); a replay of the same delivery re-reads exactly those rows, so it renders the same text for the daemon's receipt even after new context arrived, and a replay of a delivery whose messages are already delivered completes without sending. Once the Agent took the prompt, exactly the context rows it read are marked delivered, including the older ones past the cap, so nothing is sent twice; a row filed after that read waits for the next prompt. `/new` and `/fork` drop the context kept before them.

A message the queue gives up on stays as context only if no prompt ever carried it and its dispatch did not end with an unknown outcome. A dispatch deadline/account cancellation files its messages as delivered even without `sent_in`, prevents automatic context replay, and asks the sender to check the session before resending. For other failures: a row a prompt carried (`sent_in` set) may already be with the Agent, and an unknown outcome is never sent twice, so such rows never ride again as context, and the dead-lettered ones are filed delivered and the sender is asked to send the message again. Context is filed under the binding of the Route that serves the message, and not at all when no Route serves it. Channel sessions are titled from the trigger's own first line at create, because the daemon would otherwise name them from the rendered prompt (a sender line or the context header).

For older history the Agent uses the `message` tool's `read` action where the channel has one (Slack, Discord, Feishu). The tool description already lists it, and the Hub gate keeps a read inside the bound conversation. On Slack, a thread read whose window reaches the thread start returns the thread's root message first (attachments included, outside `limit`), so an app or webhook post that opened the thread is readable; a continuation page (`after` past the root) and a `messageId` read do not repeat it. When the root itself cannot be read (rate limit, missing scope, deleted), the replies still come back and the result carries `threadRootUnavailable` with the Slack error, so the Agent knows the thread is incomplete (`packages/channels/slack` D-046). Telegram's Bot API cannot read history, so there the context is all the Agent has.

On Slack, context needs the app to subscribe to `message.channels`, `message.groups`, `message.im` and `message.mpim`, not only `app_mention`: Slack sends a message that does not mention the bot to no one else, and an app without those events silently loses context, unmentioned follow-ups and DMs (verified live 2026-09-22: 0 of 4 untagged messages arrived before, 4 of 4 after). The Hub's generated manifest asks for them (`provider-applications/guides.ts`); an app created before that needs them added by hand.

**Batching** holds a trigger briefly so a burst becomes one prompt. It is off by default. On, the Hub sends once no new message has arrived for `pauseSeconds`, or once the first message has waited `maxWaitSeconds`, or at `maxMessages`, whichever comes first. It matters most at a busy shared root, where many people write at once. The pause counts from the newest message that would have been sent; a message kept only as context does not extend it.

A held message (batching, or `whenBusy: queue`) is a completed ingress row filed `held`, so its lane moves on and a `/stop` behind it is not stuck. When the held messages are due, the Hub admits a flush row to their lane and the drain hands it to the plane like any message (`bindings/held-flush.ts`); no worker waits out a pause. The batch's receipt key is derived from its messages in order, and its membership is frozen at the first attempt (`sent_in`): a retry sends exactly that set, and a message filed held since waits for its own flush, admitted as soon as the batch is taken. A flush that reaches no session (the binding was abandoned, no Route serves the conversation) moves its messages to context rather than leaving them held. Under `whenBusy: queue` a message waits for the running turn at most 15 minutes, then steers into it: a lost turn-end event must not hold it forever. A Steer the Host refuses before the Agent saw it (it could not name the running turn, the turn changed, or the provider cannot steer) is queued the same way under either setting, and so is every later message of that binding until the turn ends; it was retried until the queue dead-lettered it ("could not be processed"), which lost every follow-up sent during a turn longer than the retry budget (`SteerRefusedError`, `queueRefusedSteer`). The Host frees a refused attempt's receipt from 2.2.2, so the queued send is the same request and is delivered once. A queued message is never sent as a Steer again (`Delivery.queued`): its flush first reads the agent, sends nothing while the agent is running, and goes as the next prompt, naming no turn, once it is idle. An agent that runs turn after turn (its own turns, a `/loop`) otherwise had the message flushed at every turn end, steered and refused again, about every 18 s, thousands of Host errors an hour (2026-12-01). An agent whose provider cannot steer (`This provider cannot steer this active turn`) gets every later follow-up the same way, so the Hub never tries to steer it again. The Host's snapshot can call an agent idle while it still holds a run, so the plane counts that turn as running until its terminal event or a status read, and the idle check also counts a snapshot that names an active turn as running.

A queued flush that misses (the Host refused it, or the agent was still running) is tried again on a capped backoff: 30 s, 1 min, 2 min, 4 min, then every 5 min, one step shorter once the plane has seen the turn end, so the first flush after a turn end goes at once (`queuedRetryDelayMs`). A new message on the binding does not reset it; a delivery does. A queued binding never steers after `BUSY_HOLD_MAX_MS`. Without this, a miss was flushed again at once whenever the plane counted no running turn or the oldest message had waited past 15 minutes: a Host that kept refusing got a new flush row about every second, 146k rows in one chain, and the load slowed every other send on that Host (2026-12-02). A batch queued again after its flush missed gets a flush row of its own, because the queue admits an event id once. A Host refusal also forgets the turn the message's steer record names (`channels/daemon/steer-target.ts`): an earlier attempt with an unknown outcome otherwise kept a dead turn that every later attempt named and the Host refused, for good. A running turn and the backoff are known in memory only, so after a Hub restart every binding still holding gets one flush row of its own (`recover`), and a miss starts the backoff again. The stream does not name the turn a steer joined or started, so a send that overlaps a turn end counts as ended: the next message under `whenBusy: queue` then steers instead of waiting.

## Reply method

A Route's `outbound.path` decides what carries the answer. The decision and the options weighed are in [the 2026-09-22 hybrid-mode audit](../../audits/2026-09-22-channel-reply-hybrid-mode.md).

| `outbound.path` (UI)       | Relay text              | `channel_reply` tool attached | Prompt block (`outbound-template.ts`)                                                      |
| -------------------------- | ----------------------- | ----------------------------- | ------------------------------------------------------------------------------------------ |
| `hybrid` (Hybrid)          | Yes                     | Yes                           | Final message is delivered; use the tool for files and actions, never to repeat the answer |
| `relay` (Text forward)     | Yes                     | No                            | None                                                                                       |
| `tool` (Channel tool only) | No (`toolPathSyncFold`) | Yes                           | Only the tool reaches the user; paced `final=false` progress                               |

`hybrid` is the app's default for every new Route, open-audience ones included (until 2026-10-05 an open-audience Route started on `relay`; Hybrid lets its Agent attach Project files there, so a room that should only get text picks Text forward). A stored Route keeps its path, and one that authors none keeps inheriting it: the form shows the inherited path and saves without the key. The org floor is still `relay`. Anything that attaches the tool asks `outboundAttachesTool(path)` (`config/enums.ts`), so `hybrid` and `tool` issue the same capability, preapproval and delegated-access check.

The relay decides what a turn's end still owes the user (`relay/turn-end.ts`). It reads what the tool delivered this turn from the capability registry (`takeTurnDeliveries`, `channel-reply-turn-record.ts`), which records successful calls only. A `send` with `final` true or omitted, or an action that posts new content (`upload-file`, `reply`, `poll`, …), is an answer; an action on something already there (react, edit, pin, kick, …) is an act; a read (`search`, `download-file`, …) counts for nothing.

- **Channel turn:** the record is marked when the channel starts the turn (a capability minted for a first prompt or `/fork`, or `noteTurn` on a follow-up or a steer). A turn started in the Clisbot app, or by the Agent itself, is not marked, and `tool` posts nothing for it. A canceled turn passes the mark on, because the usual cancel is a message replacing the turn on a provider without native steering. A message that lands after the daemon ended a turn but before the relay handled that end is counted for the ended turn, so the turn it starts is silent on `tool`.
- **Failed turn:** the partial answer is flushed where text is relayed, then one notice with the error from `turn_failed`. `relay` and `hybrid` report every failure, since they relay every turn's text. `tool` reports a channel turn the tool did not answer. The daemon's own `[System Error]` assistant message carries no turn id and is never relayed.
- **Canceled turn:** nothing. A cancel is `/stop` or an interrupting message.
- **Completed `tool` channel turn:** nothing if it answered, or if it acted with no progress sends. Otherwise the last assistant message is forwarded as text, or `The agent finished without sending a reply.` when there is none. The fallback never sends a file.
- **Completed `hybrid` turn:** an assistant message whose text the tool already posted (whitespace-normalized) is not relayed. Text the Agent wrote before calling the tool with the same text still goes out twice; the prompt forbids it.
- **Replayed end:** a turn that is already closed is not answered again.
- **Progress pacing:** a `final=false` send within 30 s of the last one that landed is refused with `status: "throttled"` and not posted. Two progress sends in flight at once both go out. Answers are never paced.

The per-Agent record is process memory, reset when a turn ends. A Hub restart mid-turn forgets it, and that turn's end posts nothing extra on `tool`.

## Tool activity

`sync.toolCalls` gates the tool lines a Route posts into its conversation (`relay/tool-activity.ts`). Off, it says nothing about its own tools — no running line and no finished one. Its leaves are under [Configuration](#configuration). Two neighbouring switches are NOT this one: `sync.subagents.toolCalls` gates the lines for a subagent's calls, and `sync.progress` gates the turn's progress message, which shows the running tool whether or not the thread's tool lines are on.

- **One line per tool call.** The line is posted when the call starts and rewritten in place to `Finished …`, `Failed …` or `Canceled …` when it ends, so a reader follows one message instead of two. A call the provider only ever reported as finished (Codex reports a silent shell command that way) still gets its one line.
- **A channel that cannot edit says nothing until a call ends.** A line it could not close would read `Running shell…` for the rest of the turn, so it is never started: each call posts once, at its terminal word, under the same throttle. Slack, Telegram and Discord publish the edit verb; Google Chat, Feishu, Zalo and Zalo Personal do not (`streaming/driver.ts`).
- **The line names what the call acted on.** `name` says the tool alone (`Running shell…`); `short` adds the call's target, cut at 160 characters; `full` sends the target whole and lets the outbound chunker split it. The status and tool name form a bold heading, with the target in a separate code block so shell syntax and paths stay readable. The target is the command, the file path, the query or the URL the provider's tool-call detail carries. A detail that carries none falls back to an ACP provider's `metadata.title`, because ACP names a call by its kind — without it a Grok call reads `Running use_tool…`.
- **Only a tool that STARTS is throttled.** `throttleSeconds` (0 posts every one) is counted from the last line that actually reached the channel; an update does not move that cursor, and neither does a post that failed or that a replay had already delivered.
- **The window is per scope, not per Route.** The root turn has its own, and so does each subagent, because a subagent's calls are its own stream — one shared cursor would let a busy subagent silence the root. A Route running several subagents at once therefore posts more lines than one window's worth.
- **A throttled start takes over the line of the call still running, or is skipped.** `update` rewrites that line, so the newest tool is the one on screen; the call it belonged to then ends quietly, and the call that took it over reaches its terminal word there. `skip` drops the start instead — which is what a Route used to do to three shell commands in one turn: Slack showed one `Running shell…` while the app timeline showed all three, including the one that failed.
- **Calls that overlap keep separate lines.** A line belongs to its call id, so two calls running at once never write over each other, and a call that has already ended is never the line a later tool takes over.
- **A failure is never throttled and never overwritten.** A call that failed posts or updates at once, and its line is closed: past the throttle window the next tool opens its own message rather than writing over it, and inside the window nothing is said.

## Outbound

Replies leave through the outbound pacer (`plane/outbound-pacer.ts`) and the delivery ledger (`relay/index.ts`).

Each answer post needs a ledger key that a replay finds again and a later answer never takes ([#40](https://github.com/longbkit/clisbot/issues/40)). The key is the agent (or a Workflow's delivery scope) + turn id + the provider's message id; an answer without one (a failure notice, the `tool` fallback, a provider that sends none) takes its position in the turn instead, and tool lines count positions of their own (`relay/text.ts`). Every channel follow-up re-attaches the relay, a steer into the running turn included, so a re-attach keeps the turns still running: their positions, the message still being written, and what they posted (`relay/turn-state.ts`). When positions restarted there, the next answer reused a posted answer's key and the Hub skipped it, with no `relay post started` line. A Hub restart forgets the running turn, and the stream carries only what the agent says next; message ids keep those answers off the earlier rows, but a tool line, or an answer without an id, can still land on an earlier key, be skipped, or (a tool line) rewrite an earlier line. The turn id must never repeat for the same agent either: an idle close, a daemon restart or a reload resumes the agent in a new provider runtime, where a process-local counter would hand out `…-turn-1` again. Providers mint turn ids with `createProviderTurnId` (`providers/provider-turn-id.ts`, a UUID); Claude, Codex and legacy OpenCode 1 use it, and ACP, Pi, OMP and OpenCode 2 use their own UUIDs.

- **Order is per destination thread.** Posts to one thread go one at a time, in order. Posts to different threads of one channel do not wait for each other.
- **Rate is per scope.** `messagesSentPerMinute` still counts every thread of a conversation together in the Conversation scope, and the whole bot in the Bot scope. Ordering and counting are separate: a thread waits for its own previous post and for room in its scopes, never for another thread's post to finish.
- **Every platform write has a timeout.** Each vertical's own write deadline is 30 s (Slack's write client carries it, 429 retries included; a 429 whose `Retry-After` would outlast it ends as `rate_limited`). The Hub gives up at 40 s, after the vertical, so a certain outcome reported at the vertical's deadline is not misread as a timeout. A write that times out fails like any other and releases its turn. Zalo Personal (zca-js) has no write timeout of its own and relies on the Hub's.
- **A lost ledger insert reply does not lose its answer.** One relay call keeps a fresh row ID across database retries. If the insert committed but its response was lost, the same live call can recognize its own still-recorded row and proceed to its first channel post. A concurrent replay has a different ID and cannot claim that row. A posted row, an uncertain channel post, and a row left by a previous Hub process remain protected from replay.
- **Final answers are retried; progress is not.** A final answer whose post certainly did not land (`rate_limited`, platform `unavailable`, `canceled` because the account stopped while it waited) is retried from the delivery ledger: 5 attempts in all, 30 s after the first failure and doubling (the last goes about 7.5 minutes after the first). The message and its next attempt time live on the ledger row, so a Hub restart resumes the schedule (`relay/final-retry.ts`). When the attempts run out, or the failure is one retrying cannot fix, the answer is recorded in Activity as an `error`. A post that may have landed is never posted again, by the retrier or by a stream replay: `timeout`, `connection_lost`, `server_error` (Slack `internal_error`/`fatal_error`, HTTP 500/502/504) and `partially_posted` (a long answer split into several messages that failed after the first landed; verticals report each landed part through `onDeliveryResult`, or throw upstream's partial-delivery error). Such a row stays `recorded`, the state a replay never re-arms, and Activity records the answer as possibly not posted. Every assistant message counts as an answer, including one posted before a tool call. A Workflow's output is not retried, because its output budget counts each post once.
- **Only the newest status line waits.** A tool-activity line is a status line: one that cannot go out is dropped, and while a thread waits behind the rate limit only its newest status line is kept. A queued answer goes out ahead of it. Status lines also carry their own ledger key, separate from the answer's: how many of them the throttle let through depends on the clock, and the answer's key must not move with it — a shifted key is a second post of the same answer after a stream replay.
- **The Agent is told what a failed send means.** A tool-path send failure carries `structuredContent.failure` (`kind`, `retryable`, `mayHavePosted`, `retryAfterSeconds`, `code`) and says in its text whether retrying can help (`rate_limited` with its wait, `unavailable`) or cannot (`channel_not_found`, `not_in_channel`, `missing_scope`, `not_authorized`, `rejected`). After a `timeout` the idempotency key stays claimed, so sending again under it refuses instead of double-posting. Tool-path posts are not retried by the Hub; the Agent decides.
- **Nothing is retried forever.** The Slack write client retries only HTTP 429, three times, honouring `Retry-After`.

Typing, reactions, in-place edits and streaming drafts are not paced.

## Isolation

- One drain per (channel, account), each a pool of workers: a slow dispatch holds only its own worker (`ingress/drain.ts`).
- Creates are capped per Host (`MAX_CONCURRENT_CREATES_PER_HOST`); past the cap a message is deferred, not held on a worker.
- The Hub database pool has an explicit size (30 by default, `CLISBOT_HUB_DATABASE_POOL_SIZE`). Each account's drain runs at most half of it, capped at 12 workers, so one busy account cannot take every connection. Nothing caps dispatches across accounts: a dispatch waiting on the daemon holds no connection, so one account's slow session creates never delay another account.
- An idle channel Agent is closed after the daemon's idle window and resumed by its next message; the Hub subscribes to channel Agents without keeping them resident (`keepsAgentsResident: false`). This keeps provider processes from piling up on a Host.

## Configuration

All leaves are inherited `defaults:` (organization < account < Route), like `interaction` and `sync`:

```yaml
defaults:
  interaction:
    whenBusy: steer # steer | queue
  context:
    unmentioned: everyone # everyone | allowed-senders | none
    maxMessages: 20 # 0–200
  batching: off # or:
  # batching:
  #   pauseSeconds: 3         # > 0
  #   maxWaitSeconds: 10      # > pauseSeconds
  #   maxMessages: 20
```

`batching: off` is explicit so a Route can turn off what its account turned on. The sender line has no setting.

The Route form shows these in an **Incoming messages** section after _Limits_. Like Limits it starts folded, and opens on its own when the Route authors any of these leaves. Folded, it reads `Default`, or names only the leaves the Route changed: a line of every value made the reader decode defaults they never chose. Each row is one setting with no hint under it; what the rows do, and the sender line, are in the section's ⓘ.

```
┌ Incoming messages ⓘ ────────────────────────── Hide ┐
│ Catch up on missed messages from                     │
│   ( Everyone ● | Allowed senders only | No one )     │
│ Catch-up limit                      [ 20 ] messages  │
│ Batch message bursts                    [ ○ off ]    │
│   Send after no new messages for  [ 3 ] seconds      │
│   Send anyway after              [ 10 ] seconds      │
│   Max messages per batch         [ 20 ]              │
│ New message while the Agent is busy (Steer ●|Queue)│
└──────────────────────────────────────────────────────┘
```

_Catch up on missed messages from_ shows only on a group Route that requires a mention; elsewhere every message starts a turn. The three batching rows show only while _Batch message bursts_ is on. A pause of 0 is not a value: off is the switch.

`sync.toolCalls` is a leaf of the same kind: off, or the options its lines run with.

```yaml
defaults:
  sync:
    toolCalls: false # or:
    # toolCalls:
    #   detail: short          # name | short | full
    #   throttleSeconds: 30    # 0 posts every tool call
    #   whenThrottled: update  # update | skip
```

Off posts no tool line at all, neither a running nor a finished one; what the lines say and when they go out is in [Tool activity](#tool-activity). Each leaf inherits on its own: `toolCalls: true` turns the lines on and says nothing else, so `detail`, `throttleSeconds` and `whenThrottled` keep coming from the layer below. The Route form carries them under the switch in _Replies_:

```
┌ Replies ─────────────────────────────────────────────┐
│ …                                                    │
│ Show tool activity                       [ ● on ]    │
│   Tool detail                                        │
│     ( Tool name only | Tool and short command ● |    │
│       Tool and full command )                        │
│     How much of each tool line lands in the          │
│     conversation.                                    │
│   At most one line every            [ 30 ] seconds   │
│   When throttled                                     │
│     ( Update the last line ● | Skip it )             │
└──────────────────────────────────────────────────────┘
```

The three rows show only while the switch is on, and _When throttled_ only while the throttle is above 0. A row the Route does not author shows what it inherits and is left out of a save: turning the switch on writes `true`, changing a row writes that row beside it, and turning the switch off writes `false` and keeps none of them. A save never pins an option the form only showed — an account that changes `detail` still reaches the Route.

## Deploying

The prompt format changed (sender lines, context) and so did the first prompt's `steer` flag. A row in flight across the deploy whose first attempt already reached the daemon replays with a different request under the same message id; the daemon answers `agent_request_key_conflict`, and the row is dead-lettered at once with a notice asking to send it again. Expect this once per in-flight message at the first deploy, not after.

## Not covered

- **The root session on a thread-anchored Route.** A native slash command has no message id, so at the root of a Route that opens a thread per root message it lands on the root binding, and `/new`, `/fork`, `/stop` and the other session-changing commands act on a session no ordinary message can reach. Their lane is that binding, so they queue behind each other; `/help`, `/me` and `/status` run in parallel. Whether a root `/new` should open its own thread, or root session commands be refused there, is undecided. On a channel- or DM-keyed Route root is the conversation's real session and this does not apply.

- Guard rails for untrusted context beyond the quoted marking.
- A per-Route switch for history reads.
- A durable outbound queue: posts still waiting on the pacer when the Hub process dies are lost (an account stop fails them as `canceled`, and a final answer then goes to the retrier). A final answer lost to a crash keeps its ledger row `recorded`, which reads as an unknown outcome, so the retrier does not pick it up either.
- Editing or deleting a message after it was delivered.
- Limits on a held batch: each message counts against the rate limits when it is held, and the flush is not checked against `maxConcurrentRuns`.
