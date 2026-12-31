import type { Command } from "commander";

const LINK_HELP = `
Link your own chat account (first time):
  Linking tells the bots which Hub account you are. It gives no access by itself.
  1. In the Clisbot app, sign in to the Hub, then open
     Settings > Account > Chat accounts > Manage.
  2. Under "Where you chat", choose the bot or workspace, then press "Create link code".
     The code works once, for 10 minutes; a newer code replaces it.
  3. Send the code to the bot from your own chat account:
       Slack            direct message: \\link CODE     channel: @bot /link CODE
       Telegram         direct message: /link CODE     group: /link@bot CODE
       Discord          /clisbot, then "link CODE" in its command box; or @bot /link CODE
       Google Chat      direct message: \\link CODE     space: @bot /link CODE
       Feishu/WhatsApp  direct message: /link CODE     group: @bot /link CODE
       Zalo             direct message only: /link CODE
  4. The bot answers "Identity linked".
  In the chat, send /link without a code for the same steps and common problems
  (\\link in a Slack or Google Chat direct message).
`;

/** How a person links their chat account, under the help of the commands that connect bots. */
export function addLinkHelp(command: Command): Command {
  return command.addHelpText("after", LINK_HELP);
}
