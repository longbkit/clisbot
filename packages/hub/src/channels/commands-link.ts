// How a person links their own chat account to their Hub account for the first
// time, written for the channel they are asking from. `/link` without a code
// answers with this guide, and `/help` opens with it for a sender who is not
// linked yet.
//
// The spelling differs per channel because some clients keep a message that
// starts with `/` for their own commands and never deliver it to the bot:
//   - Slack refuses an unregistered `/link` and owns `/me`, so a DM takes the
//     backslash form and a channel takes a leading mention;
//   - Discord and Google Chat own the slash menu; Discord always registers
//     `/clisbot`, Google Chat only when its operator did;
//   - Zalo matches a mention by display name, which may hold spaces the shared
//     parser cannot strip, so linking there stays in the direct chat.

import {
  CHANNEL_IDENTITY_REALM_SCOPE,
  type IdentityChannel,
} from "../access/channel-identity-realm.js";
import { CHANNEL_CATALOG } from "./catalog.js";
import type { InboundMessage } from "./plane/types.js";

const EXAMPLE_CODE = "ABCDE-23456";

/** Channels where linking is described for the direct chat only. */
const DIRECT_ONLY: ReadonlySet<string> = new Set(["zalo", "zalouser"]);

export function channelLabel(channel: string): string {
  return CHANNEL_CATALOG.find(({ id }) => id === channel)?.label ?? channel;
}

/** A command as it has to be typed to reach the bot from this channel. */
export function commandAsTyped(channel: string, command: string, direct: boolean): string {
  if (channel === "discord") return `@bot /${command}`;
  if (direct) return `${channel === "slack" || channel === "googlechat" ? "\\" : "/"}${command}`;
  if (channel === "telegram") {
    const [verb, ...rest] = command.split(" ");
    return [`/${verb}@bot`, ...rest].join(" ");
  }
  return `@bot /${command}`;
}

/** `commandAsTyped` for the conversation a message came from. */
export function commandHere(
  message: Pick<InboundMessage, "channel" | "conversation">,
  command: string,
): string {
  if (DIRECT_ONLY.has(message.channel) && message.conversation.kind !== "dm") {
    return `\`/${command}\` in a direct message`;
  }
  return `\`${commandAsTyped(message.channel, command, message.conversation.kind === "dm")}\``;
}

const DIRECT_NOTE: Readonly<Record<string, string>> = {
  slack: " (with a backslash: Slack keeps messages that start with `/` for itself)",
};

function sendLines(channel: string): string[] {
  const command = `link ${EXAMPLE_CODE}`;
  const direct = `\`${commandAsTyped(channel, command, true)}\``;
  const group = `\`${commandAsTyped(channel, command, false)}\``;
  if (channel === "discord") {
    return [
      `   - Anywhere the bot is: run \`/clisbot\` and type \`${command}\` in its \`command\` box`,
      `   - Or as a message: ${group}`,
    ];
  }
  if (DIRECT_ONLY.has(channel)) {
    return [`   - In a direct chat with the bot, not in a group: ${direct}`];
  }
  return [
    `   - Direct message (keeps the code private): ${direct}${DIRECT_NOTE[channel] ?? ""}`,
    `   - Group or channel: ${group}, with this bot's name instead of \`@bot\``,
  ];
}

function reachLine(channel: string): string {
  const label = channelLabel(channel);
  const scope = CHANNEL_IDENTITY_REALM_SCOPE[channel as IdentityChannel];
  if (scope === "tenant") return `One link covers every bot in this ${label} workspace.`;
  if (scope === "channel") return `One link covers every ${label} bot of your organization.`;
  return `A link covers this bot only; link other ${label} bots separately.`;
}

/** The first-link walkthrough for one channel. */
export function identityLinkGuideText(channel: string): string {
  const label = channelLabel(channel);
  const typed = (command: string) => `\`${commandAsTyped(channel, command, true)}\``;
  return [
    `**Link your ${label} account**`,
    `Linking tells the bot which Hub account you are. ${reachLine(channel)}`,
    "You need a Hub account in this bot's organization. If you have none, ask your Hub admin to invite you.",
    "1. In the Clisbot app, sign in to the Hub and open **Settings → Account → Chat accounts → Manage**.",
    `2. Under **Where you chat**, choose the entry for this ${label} bot, then press **Create link code**. You get a command with your own code, like \`/link ${EXAMPLE_CODE}\`.`,
    `3. Within 10 minutes, send that code from your own ${label} account:`,
    ...sendLines(channel),
    `4. The bot answers "Identity linked". To check later, send ${typed("me")} in a direct message: it names your Hub account.`,
    "",
    "**If it does not work**",
    "- No answer: in a group the message must name this bot and hold nothing but the command. Try a direct message.",
    "- Code invalid or expired: a code works once, for 10 minutes, and a newer code replaces it. Create a new one and check that you chose this bot in step 2.",
    `- Already linked to another Hub account: unlink it from that Hub account first, on the same app page.`,
    `- Linked, but the bot still refuses you: linking gives no access by itself. Send your Hub admin what ${typed("me")} and ${typed("status")} answer.`,
  ].join("\n");
}

/** `/link` with no code, or with something that is not one. */
export function linkCommandText(channel: string, value: string | undefined): string {
  const guide = identityLinkGuideText(channel);
  return value === undefined
    ? guide
    : `That is not a link code. A code looks like \`${EXAMPLE_CODE}\`.\n\n${guide}`;
}

/** The refusal of a sender no Rule admits; it has to lead to the guide above. */
export function notAdmittedText(message: Pick<InboundMessage, "channel" | "conversation">): string {
  return `You can't use this bot here yet. If your account is not linked, send ${commandHere(message, "link")} for the steps. If it is, ask an admin for access; ${commandHere(message, "me")} shows what you have.`;
}
