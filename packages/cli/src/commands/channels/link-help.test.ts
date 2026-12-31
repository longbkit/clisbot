import { expect, it } from "vitest";
import { createBotCommand } from "../bot/index.js";
import { createChannelsCommand } from "./index.js";

it.each([
  ["channels", createChannelsCommand],
  ["bot", createBotCommand],
])("explains the first chat-account link in `clisbot %s --help`", (_name, create) => {
  let help = "";
  create()
    .configureOutput({ writeOut: (text) => (help += text) })
    .outputHelp();
  expect(help).toContain("Settings > Account > Chat accounts > Manage");
  expect(help).toMatch(/Slack +direct message: \\link CODE +channel: @bot \/link CODE/u);
  expect(help).toMatch(/Telegram +direct message: \/link CODE +group: \/link@bot CODE/u);
});
