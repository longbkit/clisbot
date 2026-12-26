import assert from "node:assert/strict";
import { describe, it } from "vitest";
import {
  channelReplyBearerToken,
  channelReplyMcpServer,
  channelReplyPathTokensAccepted,
} from "./channel-reply-endpoint.js";

const TOKEN = "AbC_def-123";

describe("the channel reply MCP endpoint", () => {
  it("hands the Agent a URL without the token and the token as a Bearer header", () => {
    const server = channelReplyMcpServer("https://work.example.test/", TOKEN);
    assert.deepEqual(server, {
      type: "http",
      url: "https://work.example.test/mcp/channel",
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    assert.equal(server.url.includes(TOKEN), false);
  });

  it("reads the capability from Authorization: Bearer only", () => {
    const request = (authorization?: string) =>
      new Request("https://hub.test/mcp/channel", {
        method: "POST",
        ...(authorization === undefined ? {} : { headers: { authorization } }),
      });
    assert.equal(channelReplyBearerToken(request(`Bearer ${TOKEN}`)), TOKEN);
    assert.equal(channelReplyBearerToken(request(`bearer   ${TOKEN} `)), TOKEN);
    assert.equal(channelReplyBearerToken(request(`Basic ${TOKEN}`)), "");
    assert.equal(channelReplyBearerToken(request()), "");
  });

  it("accepts legacy path tokens unless the operator turns them off", () => {
    assert.equal(channelReplyPathTokensAccepted({}), true);
    assert.equal(
      channelReplyPathTokensAccepted({ CLISBOT_HUB_CHANNEL_MCP_PATH_TOKENS: "OFF" }),
      false,
    );
  });
});
