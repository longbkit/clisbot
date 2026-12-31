// COMPAT(clisbot-control-plane): the channel-side COMMAND layer shared by
// every channel — one parser, both channels. What OpenClaw gets right,
// applied here: ONE shared command-spec + parser, with per-channel ingress
// adapters only for what the channel cannot normalize for us.
//
//   * Slack: teams can also register NATIVE slash commands in the app
//     manifest (Socket Mode delivers `slash_commands` events). Because
//     `/approve` and `/deny` are reserved by the approval commands below,
//     the native manifest command is a single alias whose first word picks
//     the sub-command (`/clisbot status`, bare `/clisbot` = help). Any free
//     name the team registered works; the Slack vertical's start-account
//     reads `transport.slashCommand` and rewrites the native event to the
//     plain-text form before the plane sees it, so both spellings ride
//     this same parser. Slack ALSO accepts the backslash spelling
//     (`\approve`, `\status`): a team that already owns `/approve` for a
//     native command — or whose client blocks unregistered `/…` sends —
//     gets the same commands with zero conflict.
//   * Telegram: bots have no slash-command API for group control — commands
//     are plain text. A leading @bot mention (glued, spaced, or doubled) is
//     stripped before matching, so `@example01_bot /status`,
//     `@example01_bot/status`, `@bot@bot /stop`, and bare `/status` all
//     work. The Bot API's autocomplete form — a verb glued to the bot
//     username (`/approve@example01_bot`, `/status@example01_bot`) — is
//     normalized the same way: the `@…` rides the VERB, never the answer.
//
// The commands are IN-CONVERSATION controls (they act on the bound agent
// session), not app-level registrations — that is what makes them shareable
// across channels with zero per-channel setup.
//
// APPROVAL COMMANDS — `approve` / `deny` answer an open tool-permission
// prompt (the card's typed fallback, plus a friendlier "latest" target):
//   approve [<id>] [<answer…>]      deny [<id>]
// A bare verb answers the agent's NEWEST open prompt; an explicit id names a
// specific open prompt. Every prefix spelling (`verb`, `/verb`, `\verb`) and
// the `@bot` mention forms are accepted on both channels.

import { parseFollowUpArguments } from "./commands-follow-up-arguments.js";
import type { InboundMessage } from "./plane/types.js";

/** A parsed approval command. `requestId` absent = "latest open prompt".
 * `answer` carries the question answer (option label or "Other <free
 * text>") — question prompts only; tool-permission prompts ignore it. */
export interface ApprovalCommand {
  decision: "allow" | "deny";
  requestId?: string;
  answer?: string;
}

/**
 * Metadata owns parsing, discovery, route applicability and Access gating.
 * `access` is who may run the command:
 *   - `public`: anyone, even a sender the Route does not admit (`/help`, `/me`,
 *     `/status`, `/link`). `/me` and `/status` answer each caller with what their
 *     standing allows (`commands-caller.ts`);
 *   - `chat`: anyone the Route admits — the command stays inside the Route's
 *     configuration, which its publisher was authorized to delegate;
 *   - a privilege: a personal Access grant, for commands that change or reach
 *     beyond that configuration.
 * (docs/audits/2026-09-18-channel-chat-authority-and-limits.md)
 */
export const CHANNEL_COMMANDS = [
  {
    name: "project",
    aliases: [],
    args: true,
    access: "chat",
    directOnly: true,
    usage: "/project [list|search <text>|<id-or-name>|clear] [--page N]",
    description: "show the current Project; list, search or select the next Project",
  },
  {
    name: "workspace",
    aliases: [],
    args: true,
    access: "chat",
    directOnly: true,
    usage:
      "/workspace [list [--worktree]|search <text>|show <id>|<id>|clear|new [base] [--branch name] [--name title]|new --local]",
    description: "show the current Workspace; list, search, select or create the next Workspace",
  },
  {
    name: "branch",
    aliases: [],
    args: true,
    access: "chat",
    directOnly: true,
    usage: "/branch [list|search <text>|fetch [remote]] [--page N]",
    description: "show current branch; discover branches or fetch a configured remote",
  },
  {
    name: "worktree",
    aliases: [],
    args: true,
    access: "chat",
    directOnly: true,
    usage: "/worktree [list|search <text>|show <path-or-workspace-id>] [--page N]",
    description: "inspect Git worktrees, status and latest commit",
  },
  {
    name: "status",
    aliases: ["state"],
    args: false,
    access: "public",
    directOnly: false,
    usage: "/status",
    description: "this chat's ids, whether you can talk here, and the session",
  },
  {
    name: "stop",
    aliases: ["cancel"],
    args: false,
    access: "chat",
    directOnly: false,
    usage: "/stop",
    description: "stop the turn or active automation runs",
  },
  {
    name: "followup",
    aliases: [],
    args: true,
    access: "chat",
    directOnly: false,
    usage:
      "/followup [status|auto|mention-only|pause|resume] · /followup route [auto [minutes]|mention-only]",
    description: "whether messages need a mention: here, or on the whole route (channel.manage)",
  },
  {
    name: "new",
    aliases: ["reset"],
    args: true,
    access: "chat",
    directOnly: true,
    usage: "/new [message]",
    description: "start fresh in this conversation",
  },
  {
    name: "help",
    aliases: [],
    args: false,
    access: "public",
    directOnly: false,
    usage: "/help",
    description: "this list",
  },
  {
    name: "me",
    aliases: [],
    args: false,
    access: "public",
    directOnly: false,
    usage: "/me",
    description: "your channel id, and your access here",
  },
  {
    name: "link",
    aliases: [],
    args: true,
    access: "public",
    directOnly: false,
    usage: "/link [code]",
    description: "link your chat account to your Hub account; without a code, the steps",
  },
  {
    name: "cowork",
    aliases: ["open", "app"],
    args: false,
    access: "agent.interact",
    directOnly: false,
    usage: "/cowork",
    description: "open this session in Clisbot",
  },
  {
    name: "resume",
    aliases: [],
    args: true,
    access: "agent.create",
    directOnly: true,
    usage: "/resume <id>",
    description: "continue an existing session here",
  },
  {
    name: "steer",
    aliases: [],
    args: true,
    access: "chat",
    directOnly: true,
    usage: "/steer <message>",
    description: "send into the running turn",
  },
  {
    name: "queue",
    aliases: [],
    args: true,
    access: "chat",
    directOnly: true,
    usage: "/queue <message>",
    description: "send after the current turn ends",
  },
  {
    name: "agent",
    aliases: [],
    args: true,
    access: "agent.interact",
    directOnly: true,
    usage: "/agent [list|search <text>|name]",
    description: "show current configuration; list or apply an agent profile",
  },
  {
    name: "provider",
    aliases: [],
    args: true,
    access: "agent.interact",
    directOnly: true,
    usage: "/provider [list|search <text>|id]",
    description: "show current provider; list, search or switch provider",
  },
  {
    name: "model",
    aliases: [],
    args: true,
    access: "agent.interact",
    directOnly: true,
    usage: "/model [list|search <text>|id]",
    description: "show current model; list, search or set this provider's model",
  },
  {
    name: "effort",
    aliases: ["thinking"],
    args: true,
    access: "agent.interact",
    directOnly: true,
    usage: "/effort [list|search <text>|id]",
    description: "show current effort; list or set this model's thinking option",
  },
  {
    name: "permission",
    aliases: ["mode"],
    args: true,
    access: "agent.interact",
    directOnly: true,
    usage: "/permission [list|search <text>|mode]",
    description: "list or set the provider's mode",
  },
  {
    name: "skill",
    aliases: [],
    args: true,
    access: "chat",
    directOnly: true,
    usage: "/skill [list|search <text>|name]",
    description: "find or invoke an agent skill",
  },
  {
    name: "command",
    aliases: [],
    args: true,
    access: "chat",
    directOnly: true,
    usage: "/command [list|search <text>|name|add <name> <prompt>|remove <name>]",
    description: "find, invoke or manage account commands",
  },
  {
    name: "fork",
    aliases: [],
    args: true,
    access: "chat",
    directOnly: true,
    usage: "/fork [message]",
    description: "copy context and continue here",
  },
  {
    name: "side",
    aliases: [],
    args: true,
    access: "chat",
    directOnly: true,
    usage: "/side <message>",
    description: "one-off question with this context",
  },
  {
    name: "quick",
    aliases: [],
    args: true,
    access: "chat",
    directOnly: true,
    usage: "/quick <message>",
    description: "one-off question in a fresh session",
  },
  {
    name: "routedefault",
    aliases: [],
    args: false,
    access: "chat",
    directOnly: true,
    usage: "/routedefault",
    description: "show the route serving this conversation and its default",
  },
  {
    name: "promoteroutedefault",
    aliases: [],
    args: true,
    access: "channel.manage",
    directOnly: true,
    usage: "/promoteroutedefault [undo]",
    description: "make this conversation's agent the route default",
  },
] as const;

export type ChannelCommandName = (typeof CHANNEL_COMMANDS)[number]["name"];
export type ChannelTextCommand = {
  [Name in ChannelCommandName]: { name: Name; value?: string };
}[ChannelCommandName];

export function channelCommandSpec(name: ChannelCommandName) {
  return CHANNEL_COMMANDS.find((command) => command.name === name)!;
}

const PRIVILEGE_NEEDS: Readonly<Record<string, string>> = {
  "agent.interact": "Project access",
  "agent.create": "Project access",
  "approval.config": "permission to manage this Connection's commands",
  "channel.manage": "permission to manage this Connection",
};

/**
 * What a sender without the privilege is told: what it takes in plain words,
 * the privilege name for whoever grants it, and where to look next.
 */
export function commandRefusalText(commandLabel: string, privilege: string): string {
  const needs = PRIVILEGE_NEEDS[privilege] ?? "more access";
  return `${commandLabel} needs ${needs} (${privilege}). Ask an admin, or send /me to see your access.`;
}

/** Answered for anyone, before the Route's gates: `/help`, `/me`, `/status`, `/link`. */
export function isPublicChannelCommand(command: Pick<ChannelTextCommand, "name">): boolean {
  return channelCommandSpec(command.name).access === "public";
}

export function channelCommandAccess(command: ChannelTextCommand) {
  if (command.name === "command" && /^(add|remove)(?:\s|$)/iu.test(command.value ?? "")) {
    return "approval.config" as const;
  }
  if (command.name === "followup") {
    const action = parseFollowUpArguments(command.value);
    if (action?.scope === "route" && action.action === "set") return "channel.manage" as const;
  }
  return channelCommandSpec(command.name).access;
}

const COMMAND_ALIASES = new Map<string, ChannelCommandName>(
  CHANNEL_COMMANDS.flatMap((command) =>
    [command.name, ...command.aliases].map((name): [string, ChannelCommandName] => [
      name,
      command.name,
    ]),
  ),
);

export function isReservedChannelCommand(name: string): boolean {
  return COMMAND_ALIASES.has(name.toLowerCase()) || /^(approve|deny|clisbot)$/iu.test(name);
}

const COMMAND_VERB_SOURCE = [...COMMAND_ALIASES.keys(), "approve", "deny", "clisbot"].join("|");

/**
 * Normalize the mention/gluing forms a channel client can prepend or attach
 * to a command verb:
 *
 *   * A leading Telegram-style @bot mention — `@username` (3–32 word chars:
 *     real usernames are `[a-zA-Z0-9_]{5,32}`; the floor is lowered to 3 so
 *     short test handles like `@bot` normalize too) followed by
 *     punctuation/slashes/whitespace, up to twice (doubled mentions happen
 *     when a user re-addresses the bot). The
 *     `@` is required, so a plain word at the start of an ordinary sentence
 *     is never swallowed, and only a LEADING mention before a KNOWN verb is
 *     stripped — "hello @someone" and prose stay untouched.
 *   * The Telegram autocomplete suffix — a `@username` glued directly to the
 *     verb (`/approve@example01_bot`). Stripping it keeps the rest of the
 *     line (the id, the answer) exactly where the parser expects it.
 *
 * The prefix itself (`/`, `\`, or none) is left for the verb regexes to
 * match — this function only removes mentions.
 */
const MENTION_BEFORE_COMMAND = new RegExp(
  `^(?:[\\s/\\\\.,!@]*@\\w{3,32})+\\s*(?=(?:[/\\\\]+\\s*)?(?:${COMMAND_VERB_SOURCE})\\b)`,
  "iu",
);

/** A `@username` glued directly to a known verb (Telegram's
 * `/command@botname` autocomplete form) — the slash/backslash prefix, when
 * present, is part of the glued token. */
const MENTION_AFTER_VERB = new RegExp(`^[/\\\\]?(${COMMAND_VERB_SOURCE})@\\w{3,32}`, "iu");

/** A Slack native user/bot mention token (`<@U…>`, `<@!B…>`) — Slack's
 * equivalent of Telegram's `@botname` addressing. Rewritten to the `@handle`
 * form so the mention regexes below match it unchanged. */
const SLACK_MENTION_TOKEN = /<@!?[A-Z0-9][A-Z0-9]{2,31}>/giu;

function stripMentions(text: string, dynamic = false): string {
  if (/^\s*@(all|everyone|here)\b/iu.test(text)) return text;
  const before = dynamic
    ? new RegExp(
        MENTION_BEFORE_COMMAND.source.replace(COMMAND_VERB_SOURCE, "[a-z][a-z0-9_-]*"),
        "iu",
      )
    : MENTION_BEFORE_COMMAND;
  const after = dynamic
    ? new RegExp(MENTION_AFTER_VERB.source.replace(COMMAND_VERB_SOURCE, "[a-z][a-z0-9_-]*"), "iu")
    : MENTION_AFTER_VERB;
  // Slack first: `<@U8Z…> /approve` is how a Slack user addresses the bot.
  let normalized = text.replace(
    SLACK_MENTION_TOKEN,
    (token) => `@${token.slice(2, -1).replace(/^!/, "")}`,
  );
  // Up to two leading mentions ("@bot @bot /approve" is the realistic max).
  for (let i = 0; i < 2; i += 1) {
    const match = before.exec(normalized);
    if (match === null) break;
    normalized = normalized.slice(match[0].length);
  }
  // The glued verb suffix: `/approve@bot` → `/approve` (prefix kept).
  const trimmedStart = normalized.trimStart();
  const lead = normalized.length - trimmedStart.length;
  const suffix = after.exec(trimmedStart);
  if (suffix !== null) {
    // Drop the glued `@username` (everything from the `@` to the match end),
    // keeping the prefix + verb — the autocomplete form; a spaced "@bot"
    // after a verb is prose and never matches here.
    const at = suffix[0].indexOf("@");
    normalized = normalized.slice(0, lead + at) + normalized.slice(lead + suffix[0].length);
  }
  return normalized;
}

/**
 * Parse an approval command out of one inbound message; null for any other
 * text. The remainder after the id (or after a bare verb) is the question's
 * free-text answer, so option labels with spaces survive. Trailing
 * punctuation Telegram clients sometimes append (`.`, `!`) is trimmed off
 * the id.
 */
export function parseApprovalCommand(text: string): ApprovalCommand | null {
  const normalized = normalizeChannelCommandText(text);
  const match =
    /^\s*(?:[/\\]+)?(approve|deny)\b(?:\s+([A-Za-z0-9][A-Za-z0-9._-]*))?(?:\s+(.*))?$/is.exec(
      normalized,
    );
  if (match === null) return null;
  const decision = match[1]?.toLowerCase() === "approve" ? "allow" : "deny";
  let requestId = match[2] !== undefined ? match[2].replace(/[.,!]+$/u, "") : undefined;
  if (requestId === "") requestId = undefined;
  const answer = (match[3] ?? "").trim();
  // The second token must be id-shaped or answer-shaped (starts with a word
  // character): "approve !bad-id!" is junk, not a free-text answer to a
  // prompt nobody named, and stays inert.
  if (match[2] === undefined && answer !== "" && !/^\w/u.test(answer)) return null;
  if (
    requestId !== undefined &&
    answer !== "" &&
    /^(?:a|an|me|my|that|the|this)$/iu.test(requestId)
  )
    return null;
  return {
    decision,
    ...(requestId !== undefined ? { requestId } : {}),
    ...(answer !== "" ? { answer } : {}),
  };
}

/**
 * Parse `/link <code>` — the identity-link challenge a Hub account shows in
 * Settings — out of one inbound message; null for any other text. The code is
 * returned as typed; the challenge store normalizes and verifies it. Every
 * addressing form the other commands accept reaches it (`@bot /link`,
 * `/link@bot`, `<@U…> /link`, `\link`, `/clisbot link`).
 */
export function parseChannelIdentityLinkCode(text: string): string | null {
  const match = /^\s*[/\\]link\s+([A-Za-z0-9_-]+)\s*$/iu.exec(normalizeChannelCommandText(text));
  return match?.[1] ?? null;
}

/**
 * Parse a shared session text command out of one inbound message; null for
 * any other text. The slash is optional (bare `status` in a bound
 * conversation is a command too) and the backslash spelling is accepted (the
 * Slack conflict-free form); only a whole-message match, never a mid-sentence
 * word.
 */
export function parseChannelTextCommand(text: string): ChannelTextCommand | null {
  const normalized = normalizeChannelCommandText(text);
  const match = /^\s*[/\\]?\s*([a-z]+)(?:\s+([\s\S]*\S))?\s*$/i.exec(normalized);
  if (match === null || match[1] === undefined) return null;
  const name = COMMAND_ALIASES.get(match[1].toLowerCase());
  if (name === undefined) return null;
  // "link" is an everyday word, so it is a command only with its prefix. The
  // caller has already taken a well-formed code (`parseChannelIdentityLinkCode`);
  // anything else after `/link` is a mistyped one and must not reach an agent.
  if (name === "link" && !/^\s*[/\\]/u.test(normalized)) return null;
  // The closed alias registry has already validated this discriminant.
  const argument = match[2]?.trim();
  if (argument === undefined || argument === "") return { name } as ChannelTextCommand;
  // An argument on a no-argument verb is prose ("stop doing that"), not a
  // command; only `/agent` and `/model` carry one.
  if (!channelCommandSpec(name).args) return null;
  if (name === "followup" && parseFollowUpArguments(argument) === null) return null;
  return { name, value: argument } as ChannelTextCommand;
}

/**
 * The help text is generated from the same registry as parsing and gating. A
 * sender who is not linked yet gets the first-link guide above the list.
 */
export function textCommandHelpText(routeKind?: "agent" | "workflow", linkGuide?: string): string {
  return [
    ...(linkGuide === undefined ? [] : [linkGuide, ""]),
    "Commands:",
    ...CHANNEL_COMMANDS.filter((command) => routeKind !== "workflow" || !command.directOnly).map(
      (command) => `- \`${command.usage}\` — ${command.description}`,
    ),
    "Approvals: `/approve [id] [answer]` or `/deny [id]` answers an open prompt.",
    "In a group, name the bot with the command (`@bot /status`, or `/status@bot` on Telegram); a command that names no bot is ignored.",
    "Slack: use the backslash form (\\status) if / collides with a native command.",
  ].join("\n");
}

/** Normalize addressing and the single native umbrella before either parser. */
export function normalizeChannelCommandText(text: string, dynamic = false): string {
  const normalized = stripMentions(text, dynamic);
  return normalized.replace(/^\s*[/\\]clisbot(?:\s+|$)/iu, "/").replace(/^\/\s*$/u, "/help");
}

/**
 * Outside a DM every bot in the room can receive a command, so only the bot it
 * names answers. A native slash command reaches one app, and its vertical
 * reports it as a mention. Typed approval answers are exempt: they resolve a
 * prompt this bot posted and stay silent when it has none.
 */
export function commandAddressesThisBot(
  message: Pick<InboundMessage, "conversation" | "mentionedBot">,
): boolean {
  return message.conversation.kind === "dm" || message.mentionedBot;
}
