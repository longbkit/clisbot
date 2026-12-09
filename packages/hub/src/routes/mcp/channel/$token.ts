// COMPAT(channelMcpPathToken): the legacy tool-path channel-reply MCP route,
// `/mcp/channel/<capability>`. It serves only a capability issued before the
// token moved to the `Authorization` header (its Agent was created with this
// URL), and nothing when `CLISBOT_HUB_CHANNEL_MCP_PATH_TOKENS=off`
// (`channels/channel-reply-endpoint.ts`). Remove after 2027-01-31.
import { createFileRoute } from "@tanstack/react-router";
import { getApplication } from "../../../server/runtime.js";

export const Route = createFileRoute("/mcp/channel/$token")({
  server: {
    handlers: {
      POST: async ({ request }) =>
        (await getApplication()).operations.handleChannelReplyMcp(
          request,
          tokenFrom(request),
          "path",
        ),
    },
  },
});

function tokenFrom(request: Request): string {
  // The capability is base64url (no `/`, no percent-escaping needed), so the
  // raw pathname segment is the token.
  return new URL(request.url).pathname.split("/")[3] ?? "";
}
