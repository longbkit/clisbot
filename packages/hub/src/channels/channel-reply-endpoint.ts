// Where an Agent reaches the channel-reply MCP endpoint and how it presents
// its capability. The token is a bearer credential that can post into the
// conversation and attach Host files for seven days. It travels in an
// `Authorization: Bearer` header, never in the URL: a URL path lands in every
// proxy and edge access log on the way (an access-log index readable without
// auth held ~836 such tokens in a week).
//
// COMPAT(channelMcpPathToken): `/mcp/channel/<token>` stays accepted for a
// capability issued before this change (its Agent was created with that URL),
// unless `CLISBOT_HUB_CHANNEL_MCP_PATH_TOKENS=off`. Such a capability no longer
// slides, so the last one expires one TTL (7 days) after the upgrade. Remove the
// path route after 2027-01-31.

/** The endpoint. The capability is in the `Authorization` header. */
export const CHANNEL_REPLY_MCP_PATH = "/mcp/channel";

/** How a request presented its token. */
export type ChannelReplyTokenSource = "header" | "path";

/** The `mcpServers` entry an Agent is created with. */
export interface ChannelReplyMcpServer {
  type: "http";
  url: string;
  headers: { Authorization: string };
}

export function channelReplyMcpServer(publicBaseUrl: string, token: string): ChannelReplyMcpServer {
  return {
    type: "http",
    url: `${publicBaseUrl.replace(/\/$/u, "")}${CHANNEL_REPLY_MCP_PATH}`,
    headers: { Authorization: `Bearer ${token}` },
  };
}

/** The capability a request carries in `Authorization: Bearer`, or "". */
export function channelReplyBearerToken(request: Request): string {
  const match = /^Bearer\s+(\S+)\s*$/iu.exec(request.headers.get("authorization") ?? "");
  return match?.[1] ?? "";
}

/** `CLISBOT_HUB_CHANNEL_MCP_PATH_TOKENS=off` refuses every token in a URL path. */
export function channelReplyPathTokensAccepted(env: NodeJS.ProcessEnv = process.env): boolean {
  return env["CLISBOT_HUB_CHANNEL_MCP_PATH_TOKENS"]?.trim().toLowerCase() !== "off";
}
