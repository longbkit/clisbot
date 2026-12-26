// The tool-path channel-reply MCP endpoint (E4): `POST /mcp/channel` with the
// Agent's capability as `Authorization: Bearer` (`channels/channel-reply-endpoint.ts`).
import { createFileRoute } from "@tanstack/react-router";
import { getApplication } from "../../../server/runtime.js";
import { channelReplyBearerToken } from "../../../channels/channel-reply-endpoint.js";

export const Route = createFileRoute("/mcp/channel/")({
  server: {
    handlers: {
      POST: async ({ request }) =>
        (await getApplication()).operations.handleChannelReplyMcp(
          request,
          channelReplyBearerToken(request),
          "header",
        ),
    },
  },
});
