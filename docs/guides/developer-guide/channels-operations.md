# Channel operations

Running, debugging, and live-testing the channel plane. The platform itself is [../../features/channels/README.md](../../features/channels/README.md); user-facing setup is [public-docs/hub/channels](../../../public-docs/hub/channels/index.md).

## The dev-home live loop

Live channel work runs against one fixed home, reused across runs so offsets, bindings, approval state, and agent threads stay inspectable. **Never `~/.clisbot`** (a real daemon owns it and port 6767) and never this checkout's `.dev/clisbot-home`.

| Thing    | Value                                                        |
| -------- | ------------------------------------------------------------ |
| Home     | `~/.clisbot-dev` (`CLISBOT_HOME`)                            |
| Hub data | `~/.clisbot-dev/hub` (`CLISBOT_HUB_DATA_DIR`)                |
| Hub      | `127.0.0.1:6868`                                             |
| Daemon   | `127.0.0.1:6867` — the loop never stops it                   |
| Log      | `~/.clisbot-dev/hub.log`                                     |
| Binary   | `node packages/cli/bin/clisbot`, never a built `dist/cli.js` |

`scripts/e2e-dev.sh` is the only entry point. Anything it does not do, do by hand and then teach it:

```sh
scripts/e2e-dev.sh build      # hub stop --force, then npm run build:hub
scripts/e2e-dev.sh restart    # stop, source the password, start detached
scripts/e2e-dev.sh foreground # same, but attached and tee'd into hub.log
scripts/e2e-dev.sh status     # clisbot channels status
scripts/e2e-dev.sh logs -f
scripts/e2e-dev.sh stop
scripts/e2e-dev.sh migrate-layout # one time: stopped root-level PGlite → hub/
```

The nested Hub directory is an ownership boundary, not a second machine home. Daemon state and
local Hub discovery remain directly under `~/.clisbot-dev`; PGlite's `PG_VERSION`, `base/`,
`global/`, `pg_*`, PostgreSQL config, and Channel runtime stay under `hub/`. The migration command
refuses to run while the Hub lock owner is alive and moves only an explicit allowlist of Hub-owned
entries. Existing unmigrated homes remain readable through the legacy-layout detector.

`build` stops the Hub first on purpose: the Vite build is OOM-killed (exit 137) on an 8 GB box with the Hub resident.

**The Hub's daemon link needs no password.** The dev home's daemon pairing is persisted (`~/.clisbot-dev/hub-relationship.json`, `state: "active"`), so a Hub started with no `CLISBOT_PASSWORD` in its environment connects — `channel daemon connected`, verified 2026-09-07 on a Hub started straight from `~/.clisbot-dev/start-hub.sh`, which exports neither the password nor a password file.

`CLISBOT_PASSWORD` is still the **daemon WS subprotocol** credential a _trusted client_ opens `/ws` with: `scripts/live-trusted-client.mjs` and the revision writer's provider-catalog check read it from the environment. `scripts/e2e-dev.sh` sources `~/.clisbot-dev/.daemon-password` (`CLISBOT_PASSWORD=<value>`, mode 0600) when that file exists and warns when it does not; on this box it no longer exists, so export the variable for those two drivers or expect them to fail to authenticate. Nothing about the channel plane depends on it.

**Start the Hub with `~/.clisbot-dev/start-hub.sh`, not `scripts/e2e-dev.sh restart`.** The script's `clisbot hub start` path looks for the credential master key as a sibling of the home directory, which is not where it lives (`~/.clisbot-dev-secrets/hub-credential-master-key`); `start-hub.sh` exports `CLISBOT_HUB_CREDENTIAL_MASTER_KEY_FILE` and runs `packages/hub/bin/clisbot-hub.js` directly. The cost is that the local Hub record is not refreshed: `~/.clisbot-dev/hub-local.json` keeps the PID of whichever Hub `clisbot hub start` last launched, so `clisbot channels status` (and `scripts/e2e-dev.sh status`) refuses with "records PID N, but that process is not running". Read account startup from `hub.log` instead — `telegram account started`, `slack socket mode connected`, `channel daemon connected` — until the record is rewritten by a `hub start`.

**Never `source` the repo `.env` for a Hub process.** `SLACK_APP_TOKEN` without `SLACK_TRANSPORT=socket` throws at boot. The `.env` is for test drivers, not for the Hub.

### Managed-access `external` mode

The channel plane admits against a daemon in managed-access `external` mode by minting an
`accessTicket` per account (owner membership → unrestricted lease); see
[2026-09-10 channel-vs-app-admission](../../audits/2026-09-10-channel-vs-app-admission.md). To exercise it:

- **The daemon is `external` by default** (`COMPAT(clisbot-managed-access-default)` in
  `packages/server/src/server/config.ts`) and asks for tickets once it has a Hub relationship
  (`packages/server/src/server/managed-access/hub-membership.ts`). An enrolled dev home needs
  no flag: an unticketed client is closed with `4401 Managed access ticket required` (the check
  the channel client's minted ticket passes). An explicit `daemon.managedAccess.mode` in
  `config.json` wins, so check a home you expect to be managed for a leftover `"off"`.
- **To test in `off`** you need an admitted path: either a ticketed client
  (`set_daemon_config` `{ config: { managedAccess: { mode: "off" } } }`, hot-applied and
  persisted), or — since the daemon listens only on TCP (no unix-socket `local_ipc` exempt
  leg) — set `daemon.managedAccess.mode: "off"` in `config.json` and relaunch the daemon.
  Remove the key again afterwards to return to the default.
- **Boot ordering caveat.** To avoid it, bring the Hub up with the daemon in `off`, let it settle
  (`channel daemon connected` for every account, daemon↔Hub relationship established), **then**
  flip to `external` — the
  accounts reconnect and admit with fresh tickets. A _cold Hub boot while the daemon is already
  `external`_ races the relationship that consumes tickets; `startAccount`'s 15 s connect gate
  can expire first and tear the account down with no retry. Lease refresh and socket reconnect
  are otherwise automatic. Shorten the lease with `CLISBOT_HUB_MANAGED_ACCESS_LEASE_DURATION=1m`
  (min `1m`) to watch a refresh without a 1-hour wait.

### Writing a config revision

Live channel configuration lives in the Hub DB's active revision, not on disk. The old `.hub-revision-write.mjs` and `.hub-revision-write12.mjs` were machine-specific live-test scripts, removed from the tracked tree on 2026-10-01. Their [historical source](https://github.com/longbkit/clisbot/tree/c02242b142d4b7ad1af91f5a18c0cbd1196b3c8d) remains available for reference; review it against current APIs before reuse. Put scenario-specific copies under `.debug/scratch/<task>/`. A maintained replacement belongs under `scripts/` with explicit configuration instead of machine-specific defaults.

The invariant is **STOP < WRITE < START** — the writer opens the PGlite data directory directly, so the Hub must be down or the data-dir lock is held.

What the template does, and why each step is worth keeping when you fork it:

1. Derives from a captured baseline JSON, never from the drifting active revision. Chaining off "whatever is live" is how a scenario silently inherits a previous run's edits.
2. Pre-compiles the bundle and the channel control plane before writing. A revision that fails to compile after activation takes the plane down.
3. Validates every Route's agent target against the daemon's live provider catalog over a plain trusted `/ws` session. "The binary is installed" is not the same as "the provider is enabled on that daemon".
4. Inserts and activates in one pass; any failure aborts without writing.
5. Rewrites `policy.yml` only through an explicit transform, so grants survive by construction rather than by remembering.

It takes a scenario argument so several non-conflicting scenarios share one stop/write/start cycle, which is about 90 seconds each.

### Asserting a live run

One script per surface, each ending in a single `VERDICT` line:

| Surface             | Script                                                                                         |
| ------------------- | ---------------------------------------------------------------------------------------------- |
| Slack               | `scripts/slack-live-assert.mjs post --text … [--thread-ts] [--expect]` / `check --since HH:MM` |
| Telegram            | `scripts/tg-live-assert.mjs` — same verbs plus `--drain`                                       |
| Clisbot permissions | `scripts/live-trusted-client.mjs list \| answer \| watch`                                      |

Telegram's asserter combines the driver bot's `getUpdates` stream with the Hub's content-free `relay post completed` line, because Telegram does not reliably deliver bot-authored group messages to another bot.

**Match on content, order, and time — never on ids across observers.** A simulated or bot-side observer gets its own id sequence; comparing one observer's message id to another's produces confident nonsense.

The driver and the bot under test are always different accounts. A direct `sendText` from the account under test is an outbound smoke test and is not evidence of anything else.

### The stop rule

> If three consecutive live restarts each surface one new seam bug and no message has crossed the channel, stop restarting and write the integration test instead. Serial discovery does not converge.

The test to write is a real-both-sides boot test asserting every account reaches `started`. This rule has fired and paid: the fast tier it forced found a production bug (a hello watchdog left armed on the success path) that the live loop had been reading as flake.

Two companions:

- Probe the LLM layer cheap-to-expensive **before** burning a revision cycle: `command -v`, then read-only provider RPCs on a trusted `/ws`, then one minimal agent turn. Only then stop, write, and start.
- Gate re-drives on code change. A scenario that passed and whose code path did not change is not re-driven just because the plane restarted.

## Turning the channel plane off

`CLISBOT_HUB_CHANNELS_ENABLED=0` on the Hub process is the operator kill switch (`0`, `false`, `no` and `off` all disable; anything else, including absent, leaves it on). It is read at process entry and resolved to the internal `CLISBOT_HUB_CHANNELS_ENABLED` name the fork code uses.

Off means the plane never exists, not that it is idle: no supervisor is composed, no account starts, no vertical is loaded, no channel agent tool is registered, no reply MCP endpoint is mounted, and the retention sweep never arms. The channel catalog, the activity page and all four queue verbs answer `404 channels_disabled` — `404` rather than `403`, because the resource does not exist on this Hub.

Two resources are not gated yet and still answer with the plane off: `channel-configuration` (read, validate, deploy, revision list) and the per-account `conversations`, `test-preview`, `retry` and `test` operations. Deploying a revision on a flag-off Hub therefore succeeds and reconciles nothing; the accounts start when the flag comes back on. Tracked as open on slice 26 of the goal ledger.

## Turning inbound file writes off

`CLISBOT_HUB_CHANNEL_INBOUND_FILES_ENABLED=0` on the Hub stops it writing a message's downloaded files to the Agent's Host ([Inbound files](../../features/channels/README.md#inbound-files)); the same `0`/`false`/`no`/`off` values disable it. Use it when Host writes misbehave: the Hub path goes back into the prompt unchanged, as before the Host write existed, which an Agent can read only when the Hub and its Host share a filesystem. It is read when an account connects to its Host, so restart the Hub pod after changing it; no new image is needed.

Nothing is destroyed. Connections, thread bindings, delivery-ledger rows, queue rows and the active configuration revision all sit untouched, and turning the flag back on resumes from them. The switch is a boot-time decision — restart the Hub after changing it.

## Queue operations

All four verbs are organization-scoped on the management API under `/api/management/v1/organizations/{orgId}/`, behind the `manageChannels` capability — owner and admin hold it by default. It is separate from `manageResources` because a channel account is a live credential to an outside workspace and its backlog holds message content: an organization can grant Project and daemon administration without granting the channel plane. Writing or deleting a channel bot Connection (`POST`/`DELETE /connections` with an `accountId`) is on the same capability, for the same reason; every other Connection stays on `manageResources`.

| Verb     | Route                           | Notes                                                                                                                                                                                                                                                                                                                                           |
| -------- | ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| status   | `GET channel-ingress`           | Depth per account plus an organization total.                                                                                                                                                                                                                                                                                                   |
| list     | `GET channel-ingress/events`    | `channel`, `accountId` (rejected without `channel`), `status`, `limit` 1–200, `offset`.                                                                                                                                                                                                                                                         |
| resubmit | `POST channel-ingress/resubmit` | Body `{ ids: [...] }`, 1–200 rows.                                                                                                                                                                                                                                                                                                              |
| prune    | `POST channel-ingress/prune`    | Body `{ completedOlderThanMs?, deadLetteredOlderThanMs? }`; absent falls back to the retention TTL. `completedOlderThanMs` is refused under an hour: a completed row is the replay guard for its provider event. Runs the sweep's batches for at most 20 s and answers `{ deleted, caughtUp }`; `caughtUp: false` leaves the rest to the sweep. |

The app renders all four under **Channels → Operations**.

**Payloads never leave the queue.** A listed row carries ids, status, attempts, lane key, external ids, timestamps, and the last error — no message body. Do not add one; the queue is not an inspection surface for user content.

Per-account depth is also merged into `channel-accounts/status`, because the queue outlives a transport: a stopped account still reports its backlog.

### What the statuses mean

`pending → claimed → completed`, or `failed` (retry scheduled), or `dead_letter`.

Resubmitting a dead-lettered row restarts its retry budget and its retention age, not its place in the lane: `created_at` is arrival order, so a recovered event is answered before the messages that arrived while it sat in the dead letter.

A row dead-letters after eight failed attempts (upstream's 24-hour minimum age is off in the Hub drain), or once it is older than the 10-minute event budget (`CHANNEL_INGRESS_MAX_AGE_MS`), whichever comes first.

A **deferral** is not a failure. Route concurrency and rate ceilings release the row unattempted, due again after a backoff, without spending retry budget. So does a fault of the Hub's own database during dispatch (a query deadline, a canceled statement, a dropped connection, `isTransientDatabaseFault` in `db/errors.ts`): the row comes back after 30 s and only the event budget ends it. Counted as attempts, eight slow queries dead-lettered user messages while the queue table was too large to read in time.

Because a release gives the attempt back, the retry ceiling can never end a row the plane keeps deferring — so releases have their own budget: 50 releases, or 24 hours since admission, and the row dead-letters with `failed_reason: release-budget-exhausted` and a `channel inbound event released past its budget` error line. Back-pressure that never clears is a stuck lane, and the operator has to be able to see it and resubmit.

Some failures skip retry entirely and dead-letter on the first attempt: an unparseable payload, a missing agent or workflow target, an invalid account configuration, and channels being disabled. Retrying those changes nothing.

### Retention

One sweep per supervisor, hourly, across every organization with queued rows. Completed and dead-lettered rows are kept 30 days. The sweep deletes in batches of 2 000 rows, one statement each, for at most 60 s; with expired rows left it comes back after a minute instead of an hour, and logs `channel ingress queue pruned` with `deleted` and `caughtUp` per organization. A single unbounded DELETE per status used to hit the 3 s query deadline once a few hundred thousand rows had expired, so retention failed every hour and the table grew without bound. A sweep fault does not kill the timer; the next tick retries.

The sweep also deletes `pending` and `failed` rows admitted (or resubmitted) more than 30 days ago. The release budget already ends anything a drain can still claim, so what is left at that age is a row no drain reaches: an account deleted with a backlog behind it, or a lane whose head was lost. A `claimed` row is never swept — lease recovery owns it.

Upstream also caps completed and failed rows per queue by count (20 000); the Hub does not. A completed row is also the event-id replay guard and part of a binding's inbox (kept context, the rows a replayed prompt re-reads), both documented for 30 days, and a count cap would cut that to hours on a busy account. With the sweep keeping up, the table holds 30 days of traffic (`channels/ingress/retention.ts`).

Three indexes on the table are built at start with `CREATE INDEX CONCURRENTLY` on a connection of their own, not in a migration (`db/channel-ingress-indexes.ts`): the migrator runs in one transaction on the pool's 3 s deadline, and a plain build on a million-row table would block writes and fail every boot. They serve the held-binding scan, the thread-snapshot check and the sweep's batches; until a build finishes those queries are slow, and `channel ingress index built` / `channel ingress index build failed; retried at the next start` say how it went. A failed build leaves nothing in the way: an invalid index is dropped and rebuilt on the next start.

### Resubmitting

`resubmit` resets a dead-lettered row to pending with `attempts: 0`, a fresh `availableAt`, and a `resubmittedAt` stamp. The budget genuinely restarts — the retention sweep and the dead-letter minimum age both read `resubmittedAt` when it is set — while `createdAt` keeps the row's arrival order, which is what its lane is answered in. Rows that are not dead-lettered are left alone and do not appear in the result.

## Service-account files

Google Chat's credential is the service-account JSON document. The FILE form stores only a path, which the Hub reads with its own privileges — so the path must resolve inside an allowlisted secrets directory: `CLISBOT_HUB_CHANNEL_SECRETS_DIR` (colon-separated, `CLISBOT_HUB_CHANNEL_SECRETS_DIR` aliases onto it), defaulting to `/run/secrets`. Symlinks are resolved before the check, so a link planted inside the mount cannot point out of it.

Every refusal — outside the allowlist, absent, a directory, over 64 KiB, unreadable — is the same sentence. That is deliberate: distinct messages would turn a management-API call into a filesystem oracle. If a mount that should work is refused, check the allowlist and the file mode; the Hub will not tell you which one it was.

## `needs-login` and QR relink

`needs-login` is a transport state, reachable only by a channel whose catalog entry declares `auth: qr` (today, Zalo Personal). It is set when the account's own start fails with a not-linked or not-authenticated detail, and it is **terminal for reconcile** — restarting just re-runs the same failed session probe.

Clearing it takes two steps:

1. Complete the QR login: `POST channel-accounts/{channel}/{accountId}/qr/start` (or `/relink` for a dead session), then `POST .../qr/poll` until it reports `linked`. A `linked` answer means the session is already durable: the vertical writes it through the synchronous keyed store, and the Hub awaits that store's encrypted backing before it answers. Every verb is a POST, `poll` included, because polling advances the vertical's state machine. `profile` comes from the Hub's own account carrier — a request never names one, and responses are rebuilt field by field so session bytes cannot travel back out.
2. Restart the account: `POST channel-accounts/{channel}/{accountId}/retry`, or deploy a new configuration revision. Reconciling the _same_ revision will not clear it.

`logout` clears the stored session and leaves a revocation marker; `cancel` only abandons a pending code and refuses to touch a healthy session.

A first start landing in `needs-login` is the designed path for a QR channel, not an error. Treat relink as routine: personal-account sessions die for ordinary reasons.

## The credential master key

Channel credentials and encrypted channel state are sealed with AES-256-GCM under one key, supplied as `CLISBOT_HUB_CREDENTIAL_MASTER_KEY` (base64 of exactly 32 bytes) or `CLISBOT_HUB_CREDENTIAL_MASTER_KEY_FILE` (an absolute path, outside the Hub data directory). The Clisbot-prefixed names alias onto these. Exactly one must be set or the Hub fails closed at startup.

A local `clisbot hub start` reads a mode-0600 key file that sits as a sibling of the home — for `~/.clisbot-dev`, that is `~/.clisbot-dev-hub-credential-master-key` — and hands the child the **path**, never the key material, so the key never appears in the process table or in a log that dumps the environment. If that file is missing the start fails; `clisbot hub start --init-master-key` mints one, and is the first run only. A missing key is never regenerated silently: a fresh key next to a populated database means every stored credential is unreadable with no error anywhere. Explicit environment always wins, and hosted Hubs do not auto-provision.

The envelope's AAD binds each row to its scope (`<channel>-connection:<org>:<connectionId>`, `channel-state:<channel>:<org>:<account>:<namespace>`), so a row lifted into another organization or account fails authentication instead of decrypting into someone else's account. The AAD also carries a prefix and the envelope version (`<prefix>:credential:<version>:<owner>`). The prefix is part of the stored format, not branding: `version: 1` (owner without the organization, before 2026-09-07) and `version: 2` were sealed under `paseo-hub`, `version: 3` under `clisbot-hub`. Never change the prefix without a new envelope version: the 2026-09-29 rebrand did, and every existing Hub stopped at boot with `credential envelope authentication failed`.

On every start the Hub re-seals each row below `version: 3` before anything reads a credential (`packages/hub/src/credentials/credential-reseal.ts`). It logs `credential envelopes re-sealed …` when there was anything to do, and a warning for each row or table it could not re-seal. A row that failed only on the write keeps reading under its old version; a row that does not decrypt fails the same way when its store reads it. A re-sealed row also moves to the current key, but rows already at `version: 3` are untouched, so the sweep does not replace step 4 of a rotation. The sweep is one-way: see [Upgrades](../../../public-docs/hub/self-hosting/index.md#upgrades) for what that means for a rollback.

### Rotation

Reads try the current key, then the retired one; writes always use the current key. So rotation is a rolling re-seal, not an outage:

1. Back up the database **and** the current key file. Either alone is useless.
2. Write the new key (base64 of exactly 32 bytes) to a new file outside the Hub data directory, mode 0600.
3. Restart the Hub with `CLISBOT_HUB_CREDENTIAL_MASTER_KEY_FILE` pointing at the new key and `CLISBOT_HUB_CREDENTIAL_MASTER_KEY_PREVIOUS_FILE` at the old one. Every stored credential still reads; every write from now on seals under the new key.
4. Rewrite each row once. A Connection is re-sealed by reconfiguring it (`clisbot channels add <channel> --account <id> --secret-file <path>`, or the app's Add-connection form); channel state secrets re-seal on their own next write. Track this per account — nothing sweeps for you.
5. Drop `CLISBOT_HUB_CREDENTIAL_MASTER_KEY_PREVIOUS_FILE` and restart. Any row nobody rewrote stops decrypting at this point, which is why step 4 is a checklist and not a hope.

Give the keys distinct ids (`CLISBOT_HUB_CREDENTIAL_KEY_ID`, `CLISBOT_HUB_CREDENTIAL_KEY_ID_PREVIOUS`) when you want the envelope to say which key sealed it; with neither set both keys carry the default id and are tried in order. If you name the current key, name the retired one too — a read only tries keys whose id matches the envelope, so the Hub refuses to start with a named current key and no `CLISBOT_HUB_CREDENTIAL_KEY_ID_PREVIOUS` instead of silently never trying the retired material.

If the old key is lost before step 4 finishes there is no recovery for the rows still under it: those accounts must be re-credentialed by hand, and every QR channel re-linked, which lands it in `needs-login`.

## Reading `hub.log`

`<home>/hub.log`, holding both stdout and stderr of the detached Hub. `--foreground` inherits stdio instead, which is why the foreground helper tees.

`OPENCLAW_LOG_LEVEL=debug` additionally lights up the verticals' native drop gates — in OpenClaw's own file log, a different file.

What to grep for, by question:

**Did the account start?** There is no success line. `started` is observed through `clisbot channels status`, not the log. Failure says `channel account start failed`; a QR channel says `channel account needs a QR login`.

**Is the transport alive?** `channel daemon connected` / `channel daemon disconnected`. An account that rides its Host's own connection says so once at start: `channel drives its Host over the Host's own connection`, with the Host's slug. From then on the Host's state is the Hub's own — the app shows it as `Hub connected` on Settings → Hosts and as `Host <slug>` on the Route that runs there. A call made while that Host is away fails immediately with `host_not_connected` rather than waiting out an RPC timeout; the fix is on the Host (start Clisbot there, check `clisbot hub status`), not on the Hub.

**Did the message get in?** One line per inbound decision, all carrying `dispatched`:

- `channel inbound bound a conversation` — new session
- `channel inbound steered an existing session`
- `channel inbound answered an approval command`
- `channel inbound ignored` (warn) — carries the reason: route miss, kill switch, mention policy, permissions

**Is the queue healthy?** `channel inbound queue drained`, `channel inbound drain failed; retry scheduled`, `channel inbound event deferred by the plane` (routine back-pressure), `channel inbound claim abandoned; another worker owns it`, and `channel inbound event dead-lettered` (error). Retention says `channel ingress queue pruned`.

**Did the reply go out?** `relay post started` then `relay post completed` with `externalMessageId`. A failure is `relay post failed; the ledger row stays recoverable`, and the transport-level warnings are `channel post failed`, `channel media post failed`, `channel in-place update failed`.

**Can a `tool`-path session still reply?** `channel reply capability unknown` (with `verb`) means an Agent dialed a capability the Hub does not hold, and the Agent sees `unknown, expired, or revoked channel reply capability`. The daemon keeps the MCP URL a session was created with, so that session can never post again. The next admitted message in its conversation replaces it: `bound session lost its channel reply capability; starting a new one`. Capabilities survive a Hub restart, an account restart, a new revision and a disable; only removing the account from the configuration or 7 idle days end them.

**Did streaming work?** `channel streaming draft failed`, `channel streaming finalize failed`, `channel streaming draft reached the channel text cap`, `channel streaming progress failed`.

A silent `hub.log` around an inbound message that never got an answer means the event did not reach the plane at all — check the transport and the queue depth before reading anything else.

## The one-time Route migration

Audience rules replaced `match`, the one-value `audience`, `channel.use` grants
and the account catch-all
([decision](../../audits/2026-09-19-route-audience-rules.md#migration-one-time-then-deleted)).
The Hub reads only the rules shape, so a Hub with older data must run
`packages/hub/src/channels/one-time/migrate-channel-routes-once.ts` once before
it starts on this code. Stop the Hub first: an embedded database has one owner.

```bash
cd packages/hub
node --import tsx src/channels/one-time/migrate-channel-routes-once.ts --data-dir <hub data dir>  # dry run
node --import tsx src/channels/one-time/migrate-channel-routes-once.ts --data-dir <hub data dir> --apply
# or DATABASE_URL=postgres://… instead of --data-dir
```

The dry run prints, per organization, how many catch-alls become a last Route,
how many grants fold and how many old revisions go, plus the current
`leftovers`. Read its `review` list before `--apply`: an id-less thread/topic
Route now covers its whole room, a file the removed start-time job rewrote may
carry grant rules wider than the Route (fix them in the Route editor), and
`channel.use` grants that granted nothing are retired unfolded. `--apply` dumps every row it may touch to
`/tmp/channel-routes-once-<ms>.json` first, rewrites the active revision in
place, deletes the other revisions, repoints stored `"fallback"` positions
(bindings, Workflow runs, reply capabilities, activity) at the new last Route,
and retires every `channel.use`. Each organization runs in one transaction that
re-counts its leftovers before committing and rolls back if any is not zero;
the script then exits 1. The Hub fails to load an old-shape account file, so run it before the
first start, not after.

Delete the `one-time/` folder once it has run on every Hub that holds data.

## Following upstream

`npm run channels:sync:check` verifies every package against its manifest; `npm run channels:sync:report` lists what moved upstream since the pinned baseline. The upstream checkout comes from `$OPENCLAW_UPSTREAM_DIR`, defaulting to `~/projects/openclaw-private`, and is read through `git` at explicit commits, so the checkout may sit on any branch.

The full procedure — when to bump a baseline, how to walk the deviation ledger, and the gate a sync has to pass — is [upstream-sync-and-contribution.md](upstream-sync-and-contribution.md#openclaw-channel-source-manifests).

## Full gate

`scripts/channel-goal-gate.sh` runs the whole channel-platform gate sequentially (builds, Hub/CLI typecheck, manifest + fixture + format checks, the targeted vitest set, native loader/contract tests) and writes one log per step to `$GATE_OUT` (default `/tmp/channel-goal-gate`). Run it before a live wave and before any commit that touches `packages/channels` or the Hub channel plane.
