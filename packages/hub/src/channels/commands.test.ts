// COMPAT(clisbot-control-plane): unit tests for the shared channel text
// commands (commands.ts) — the parser is channel-agnostic, so the cases cover
// the spellings BOTH channels must accept: bare verbs, slash-prefixed, and
// Telegram's @bot-mention gluing.

import assert from "node:assert/strict";
import { describe, expect, it } from "vitest";
import {
  CHANNEL_COMMANDS,
  parseChannelIdentityLinkCode,
  parseChannelTextCommand,
  textCommandHelpText,
} from "./commands.js";
import { parseApprovalCommand } from "./approvals/command.js";

describe("parseApprovalCommand", () => {
  it("parses the plain and slash forms with an explicit id", () => {
    assert.deepEqual(parseApprovalCommand("approve req-42"), {
      decision: "allow",
      requestId: "req-42",
    });
    assert.deepEqual(parseApprovalCommand("  deny req-42 "), {
      decision: "deny",
      requestId: "req-42",
    });
    assert.deepEqual(parseApprovalCommand("/approve req-42"), {
      decision: "allow",
      requestId: "req-42",
    });
    assert.deepEqual(parseApprovalCommand("/deny req-42."), {
      decision: "deny",
      requestId: "req-42",
    });
    assert.deepEqual(parseApprovalCommand("approve a.b_c-1"), {
      decision: "allow",
      requestId: "a.b_c-1",
    });
  });

  it("parses a bare verb as the 'latest' target", () => {
    assert.deepEqual(parseApprovalCommand("approve"), { decision: "allow" });
    assert.deepEqual(parseApprovalCommand("/deny"), { decision: "deny" });
    assert.deepEqual(parseApprovalCommand("/approve "), { decision: "allow" });
  });

  it("keeps the answer remainder verbatim for question prompts", () => {
    assert.deepEqual(parseApprovalCommand("/approve req-q Other my own text"), {
      decision: "allow",
      requestId: "req-q",
      answer: "Other my own text",
    });
    assert.deepEqual(parseApprovalCommand("approve req-q Biome"), {
      decision: "allow",
      requestId: "req-q",
      answer: "Biome",
    });
  });

  it("accepts the Slack backslash spelling", () => {
    assert.deepEqual(parseApprovalCommand("\\approve"), { decision: "allow" });
    assert.deepEqual(parseApprovalCommand("\\deny req-42"), {
      decision: "deny",
      requestId: "req-42",
    });
    assert.deepEqual(parseApprovalCommand("\\approve req-q Other my own text"), {
      decision: "allow",
      requestId: "req-q",
      answer: "Other my own text",
    });
  });

  it("tolerates a leading Telegram @bot mention (glued, spaced, punctuated)", () => {
    assert.deepEqual(parseApprovalCommand("@example01_bot /approve"), {
      decision: "allow",
    });
    assert.deepEqual(parseApprovalCommand("@example01_bot /approve req-1"), {
      decision: "allow",
      requestId: "req-1",
    });
    assert.deepEqual(parseApprovalCommand("@example01_bot/approve req-1"), {
      decision: "allow",
      requestId: "req-1",
    });
    assert.deepEqual(parseApprovalCommand("/approve@example01_bot req-1"), {
      decision: "allow",
      requestId: "req-1",
    });
    assert.deepEqual(parseApprovalCommand("@bot @bot deny"), { decision: "deny" });
    assert.deepEqual(parseApprovalCommand("@bot @bot /approve req-1"), {
      decision: "allow",
      requestId: "req-1",
    });
    assert.deepEqual(parseApprovalCommand("\\approve@example01_bot"), {
      decision: "allow",
    });
    assert.deepEqual(parseApprovalCommand("@bot /approve@example01_bot req-1"), {
      decision: "allow",
      requestId: "req-1",
    });
  });

  it("accepts a leading Slack <@U…> mention addressing the bot", () => {
    assert.deepEqual(parseApprovalCommand("<@U0000000003> /approve"), { decision: "allow" });
    assert.deepEqual(parseApprovalCommand("<@U0000000003> deny req-1"), {
      decision: "deny",
      requestId: "req-1",
    });
    assert.deepEqual(parseChannelTextCommand("<@U0000000003> /status"), { name: "status" });
  });

  it("accepts every approval address form used by Slack and Telegram", () => {
    for (const text of [
      "/approve",
      "/approve abc123 answer",
      "\\approve",
      "approve abc123",
      "<@U123> /approve",
    ]) {
      assert.equal(parseApprovalCommand(text)?.decision, "allow");
    }
    assert.deepEqual(parseApprovalCommand("/approve@botname abc123."), {
      decision: "allow",
      requestId: "abc123",
    });
    assert.deepEqual(parseApprovalCommand("@bot/approve abc123"), {
      decision: "allow",
      requestId: "abc123",
    });
    assert.deepEqual(parseApprovalCommand("@bot@bot /deny abc123."), {
      decision: "deny",
      requestId: "abc123",
    });
  });

  it("rejects anything that is not a command", () => {
    assert.equal(parseApprovalCommand("please approve"), null);
    assert.equal(parseApprovalCommand("approve !bad-id!"), null);
    assert.equal(parseApprovalCommand("maybe req-1"), null);
    assert.equal(parseApprovalCommand("hello @example01_bot"), null);
    assert.equal(parseApprovalCommand(""), null);
    assert.equal(parseApprovalCommand("deny me an extension"), null);
  });
});

describe("parseChannelIdentityLinkCode", () => {
  it("reads the code from every addressing form the other commands accept", () => {
    for (const text of [
      "/link ABCDE-23456",
      "\\link ABCDE-23456",
      "@example01_bot /link ABCDE-23456",
      "/link@example01_bot ABCDE-23456",
      "<@U0BOT> /link ABCDE-23456",
      "/clisbot link ABCDE-23456",
    ]) {
      assert.equal(parseChannelIdentityLinkCode(text), "ABCDE-23456", text);
    }
  });
  it("ignores prose and a bare verb", () => {
    assert.equal(parseChannelIdentityLinkCode("please /link ABCDE-23456"), null);
    assert.equal(parseChannelIdentityLinkCode("/link"), null);
    assert.equal(parseChannelIdentityLinkCode("/link two words"), null);
    assert.equal(parseChannelIdentityLinkCode("link ABCDE-23456"), null);
  });

  it("reads /link without a usable code as the guide, and prose as prose", () => {
    expect(parseChannelTextCommand("/link")).toEqual({ name: "link" });
    expect(parseChannelTextCommand("/link two words")).toEqual({
      name: "link",
      value: "two words",
    });
    expect(parseChannelTextCommand("link")).toBeNull();
    expect(parseChannelTextCommand("link the PR to the issue")).toBeNull();
  });
});

describe("parseChannelTextCommand", () => {
  it("parses the shared verbs, with or without a leading slash", () => {
    assert.deepEqual(parseChannelTextCommand("/status"), { name: "status" });
    assert.deepEqual(parseChannelTextCommand("status"), { name: "status" });
    assert.deepEqual(parseChannelTextCommand("/STOP"), { name: "stop" });
    assert.deepEqual(parseChannelTextCommand("/new"), { name: "new" });
    assert.deepEqual(parseChannelTextCommand("/help"), { name: "help" });
  });

  it("accepts the alias verbs", () => {
    assert.deepEqual(parseChannelTextCommand("/state"), { name: "status" });
    assert.deepEqual(parseChannelTextCommand("/cancel"), { name: "stop" });
    assert.deepEqual(parseChannelTextCommand("/reset"), { name: "new" });
  });

  it("tolerates a leading @bot mention, glued or spaced", () => {
    assert.deepEqual(parseChannelTextCommand("@example01_bot /status"), { name: "status" });
    assert.deepEqual(parseChannelTextCommand("@example01_bot/status"), { name: "status" });
    assert.deepEqual(parseChannelTextCommand("/stop@example01_bot"), { name: "stop" });
    assert.deepEqual(parseChannelTextCommand("@bot @bot /help"), { name: "help" });
  });

  it("accepts the Slack backslash spelling", () => {
    assert.deepEqual(parseChannelTextCommand("\\status"), { name: "status" });
    assert.deepEqual(parseChannelTextCommand("\\STOP"), { name: "stop" });
    assert.deepEqual(parseChannelTextCommand("\\help"), { name: "help" });
  });

  it("rejects unknown verbs and ordinary prose", () => {
    expect(parseChannelTextCommand("/frobnicate")).toBeNull();
    expect(parseChannelTextCommand("the status of my order")).toBeNull();
    expect(parseChannelTextCommand("hello @example01_bot")).toBeNull();
    expect(parseChannelTextCommand("")).toBeNull();
  });

  it("carries an argument for /agent and /model only", () => {
    assert.deepEqual(parseChannelTextCommand("/model gpt-5.6-luna"), {
      name: "model",
      value: "gpt-5.6-luna",
    });
    assert.deepEqual(parseChannelTextCommand("@example01_bot /agent reviewer"), {
      name: "agent",
      value: "reviewer",
    });
    assert.deepEqual(parseChannelTextCommand("\\model  claude sonnet "), {
      name: "model",
      value: "claude sonnet",
    });
    assert.deepEqual(parseChannelTextCommand("/model"), { name: "model" });
  });

  it("keeps a no-argument verb whole-message, so prose stays prose", () => {
    expect(parseChannelTextCommand("stop doing that")).toBeNull();
    expect(parseChannelTextCommand("/new session please")).toEqual({
      name: "new",
      value: "session please",
    });
    expect(parseChannelTextCommand("help me with this")).toBeNull();
  });
});

describe("extended platform registry", () => {
  it("normalizes umbrella commands, aliases and Discord addressing", () => {
    expect(parseChannelTextCommand("/clisbot model list")).toEqual({
      name: "model",
      value: "list",
    });
    expect(parseChannelTextCommand("/clisbot")).toEqual({ name: "help" });
    expect(parseChannelTextCommand("<@!123456789> /thinking high")).toEqual({
      name: "effort",
      value: "high",
    });
    expect(parseChannelTextCommand("/mode@bot plan")).toEqual({
      name: "permission",
      value: "plan",
    });
    expect(parseApprovalCommand("/clisbot APPROVE req-1")).toEqual({
      decision: "allow",
      requestId: "req-1",
    });
  });
  it("preserves multiline prompts and unknown agent commands", () => {
    expect(parseChannelTextCommand("/queue first\nsecond")).toEqual({
      name: "queue",
      value: "first\nsecond",
    });
    expect(parseChannelTextCommand("please /queue this")).toBeNull();
    expect(parseChannelTextCommand("/agent-skill foo")).toBeNull();
    expect(parseChannelTextCommand("/status extra")).toBeNull();
  });
});

it("keeps every registered alias and addressing form in the shared vocabulary", () => {
  for (const command of CHANNEL_COMMANDS) {
    for (const name of [command.name, ...command.aliases]) {
      for (const text of [
        // "link" is an everyday word: a command only with its prefix.
        ...(name === "link" ? [] : [name]),
        `/${name}`,
        `\\${name}`,
        `@bot/${name}`,
        `/${name}@bot`,
        `/clisbot ${name}`,
      ]) {
        expect(parseChannelTextCommand(text)).toEqual({ name: command.name });
      }
    }
    expect(textCommandHelpText()).toContain(command.usage);
  }
  expect(parseChannelTextCommand("@all /status")).toBeNull();
  expect(parseChannelTextCommand("@everyone /status")).toBeNull();
});

it("puts the first-link guide above the command list only when it is given one", () => {
  expect(textCommandHelpText("agent", "GUIDE")).toBe(`GUIDE\n\n${textCommandHelpText("agent")}`);
  expect(textCommandHelpText("workflow")).toContain("/link [code]");
});
