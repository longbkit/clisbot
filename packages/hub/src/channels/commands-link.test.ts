import { describe, expect, it } from "vitest";
import { CHANNEL_CATALOG } from "./catalog.js";
import {
  commandAsTyped,
  identityLinkGuideText,
  linkCommandText,
  notAdmittedText,
} from "./commands-link.js";
import { parseChannelIdentityLinkCode, parseChannelTextCommand } from "./commands.js";
import type { InboundMessage } from "./plane/types.js";

const CODE = "ABCDE-23456";
const DM: InboundMessage["conversation"] = {
  kind: "dm",
  id: "D1",
  rootConversationId: "D1",
  threadId: null,
};
const GROUP: InboundMessage["conversation"] = { ...DM, kind: "group" };

describe("the first-link guide", () => {
  it.each(CHANNEL_CATALOG.map(({ id, label }) => [id, label] as const))(
    "walks a new person through linking on %s",
    (channel, label) => {
      const guide = identityLinkGuideText(channel);
      expect(guide).toContain(`Link your ${label} account`);
      expect(guide).toContain("Settings → Account → Chat accounts → Manage");
      expect(guide).toContain("Create link code");
      expect(guide).toContain("Within 10 minutes");
      expect(guide).toContain("Identity linked");
      expect(guide).toContain("linking gives no access by itself");
    },
  );

  it.each(CHANNEL_CATALOG.map(({ id }) => id))(
    "teaches a spelling of /link the parser accepts on %s",
    (channel) => {
      for (const direct of [true, false]) {
        const typed = commandAsTyped(channel, `link ${CODE}`, direct);
        expect(parseChannelIdentityLinkCode(typed), typed).toBe(CODE);
        const me = commandAsTyped(channel, "me", direct);
        expect(parseChannelTextCommand(me), me).toEqual({ name: "me" });
      }
    },
  );

  it("never tells a Slack user to start a message with a slash", () => {
    const guide = identityLinkGuideText("slack");
    expect(guide).toContain(`\`\\link ${CODE}\``);
    expect(guide).toContain(`\`@bot /link ${CODE}\``);
    expect(guide).toContain("`\\me`");
    expect(guide).toContain("every bot in this Slack workspace");
  });

  it("gives Telegram the direct and the group spelling", () => {
    const guide = identityLinkGuideText("telegram");
    expect(guide).toContain(`\`/link ${CODE}\``);
    expect(guide).toContain(`\`/link@bot ${CODE}\``);
    expect(guide).toContain("every Telegram bot of your organization");
  });

  it("says where a channel differs", () => {
    expect(identityLinkGuideText("discord")).toContain("run `/clisbot`");
    expect(identityLinkGuideText("zalo")).toContain("not in a group");
    expect(identityLinkGuideText("feishu")).toContain("A link covers this bot only");
  });
});

it("says so when the text after /link is not a code", () => {
  expect(linkCommandText("telegram", undefined)).toBe(identityLinkGuideText("telegram"));
  expect(linkCommandText("telegram", "<ABCDE 23456>")).toMatch(/^That is not a link code\./u);
});

it("points a refused sender at the guide in the form their chat accepts", () => {
  expect(notAdmittedText({ channel: "slack", conversation: DM })).toContain("send `\\link`");
  expect(notAdmittedText({ channel: "slack", conversation: GROUP })).toContain("send `@bot /link`");
  expect(notAdmittedText({ channel: "telegram", conversation: GROUP })).toContain(
    "send `/link@bot`",
  );
  expect(notAdmittedText({ channel: "zalo", conversation: GROUP })).toContain(
    "`/link` in a direct message",
  );
});
