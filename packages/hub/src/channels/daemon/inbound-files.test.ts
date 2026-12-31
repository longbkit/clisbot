import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, it } from "vitest";
import { CHANNEL_FILE_WRITE_MAX_BYTES } from "@clisbot/protocol/channel-files";
import {
  HOST_TOO_OLD,
  HostRefusedFileError,
  NOT_ON_HUB,
  OVER_PROMPT_TOTAL,
  PROMPT_FILES_MAX_BYTES,
  stageInboundFiles,
  type InboundFileHost,
} from "./inbound-files.js";

let root: string;
let downloads: string;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "hub-inbound-stage-"));
  downloads = join(root, "slack", "work", "downloads");
  await mkdir(downloads, { recursive: true });
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

/** A Host on another machine: it keeps what it is sent and names its own path. */
function remoteHost(canWrite = true) {
  const files = new Map<string, Buffer>();
  const writes: { fileId: string; offset: number }[] = [];
  const host: InboundFileHost = {
    canWrite,
    write: async (chunk) => {
      writes.push({ fileId: chunk.fileId, offset: chunk.offset });
      const path = `/host/uploads/channel/${chunk.fileId}/${chunk.fileName}`;
      const bytes = Buffer.concat([
        chunk.offset === 0 ? Buffer.alloc(0) : files.get(path)!,
        Buffer.from(chunk.data, "base64"),
      ]);
      files.set(path, bytes);
      const done = bytes.length === chunk.size;
      return { receivedBytes: bytes.length, path: done ? path : null };
    },
  };
  return { host, files, writes };
}

const line = (n: number, name: string, bytes: number, path: string) =>
  `${n}. ${name} (document, ${bytes} bytes) → ${path}`;

describe("an inbound attachment staged for the Agent's Host", () => {
  it("names the Host copy of every file, and both files arrive whole", async () => {
    const a = join(downloads, "1-1-a.csv");
    const b = join(downloads, "1-2-b $& name.csv");
    await writeFile(a, "x,y\n");
    await writeFile(b, "1,2,3\n");
    const { host, files } = remoteHost();
    const text = `sender: [Attached files]\n${line(1, "a.csv", 4, a)}\n${line(2, "b $& name.csv", 6, b)}`;
    const staged = await stageInboundFiles(text, {
      agentId: "agent",
      downloadsDir: downloads,
      host,
    });
    const [first, second] = [...files.keys()];
    assert.equal(
      staged,
      `sender: [Attached files]\n${line(1, "a.csv", 4, first!)}\n${line(2, "b $& name.csv", 6, second!)}`,
    );
    assert.equal(files.get(first!)?.toString(), "x,y\n");
    assert.equal(files.get(second!)?.toString(), "1,2,3\n");
  });

  it("leaves a typed line that names a file outside the account's downloads, and reads nothing", async () => {
    const secret = join(root, "secret.txt");
    await writeFile(secret, "do not send");
    const linked = join(downloads, "link.txt");
    await symlink(secret, linked);
    const { host, writes } = remoteHost();
    const text = [
      line(1, "passwd", 10, "/etc/passwd"),
      line(2, "up", 10, `${downloads}/../../secret.txt`),
      line(3, "link", 10, linked),
    ].join("\n");
    const staged = await stageInboundFiles(text, {
      agentId: "agent",
      downloadsDir: downloads,
      host,
    });
    assert.equal(staged, text);
    assert.deepEqual(writes, []);
  });

  it("says a file is gone rather than naming a Hub path that no longer exists", async () => {
    const gone = join(downloads, "9-1-gone.csv");
    const { host } = remoteHost();
    const staged = await stageInboundFiles(line(1, "gone.csv", 3, gone), {
      agentId: "agent",
      downloadsDir: downloads,
      host,
    });
    assert.equal(staged, `1. gone.csv (document, 3 bytes) — ${NOT_ON_HUB}`);
  });

  it("names the size limit for a file too large to send, and sends none of it", async () => {
    const big = join(downloads, "2-1-big.bin");
    await writeFile(big, "");
    await truncate(big, CHANNEL_FILE_WRITE_MAX_BYTES + 1);
    const { host, writes } = remoteHost();
    const staged = await stageInboundFiles(line(1, "big.bin", 1, big), {
      agentId: "agent",
      downloadsDir: downloads,
      host,
    });
    assert.match(staged, /— not sent: larger than the 100 MB limit for files sent to the agent$/);
    assert.equal(staged.includes(big), false);
    assert.deepEqual(writes, []);
  });

  it("asks for a Host update when the Host cannot receive files", async () => {
    const file = join(downloads, "3-1-old.csv");
    await writeFile(file, "a\n");
    const { host } = remoteHost(false);
    const staged = await stageInboundFiles(line(1, "old.csv", 2, file), {
      agentId: "agent",
      downloadsDir: downloads,
      host,
    });
    assert.equal(staged, `1. old.csv (document, 2 bytes) — ${HOST_TOO_OLD}`);
  });

  it("sends an empty file as one write", async () => {
    const empty = join(downloads, "4-1-empty.txt");
    await writeFile(empty, "");
    const { host, files, writes } = remoteHost();
    const staged = await stageInboundFiles(line(1, "empty.txt", 0, empty), {
      agentId: "agent",
      downloadsDir: downloads,
      host,
    });
    const [hostPath] = [...files.keys()];
    assert.equal(staged, line(1, "empty.txt", 0, hostPath!));
    assert.equal(writes.length, 1);
  });

  it("names a different Host copy for each Agent the same file goes to", async () => {
    const file = join(downloads, "5-1-shared.csv");
    await writeFile(file, "s\n");
    const { host } = remoteHost();
    const text = line(1, "shared.csv", 2, file);
    const one = await stageInboundFiles(text, { agentId: "one", downloadsDir: downloads, host });
    const again = await stageInboundFiles(text, { agentId: "one", downloadsDir: downloads, host });
    const two = await stageInboundFiles(text, { agentId: "two", downloadsDir: downloads, host });
    assert.equal(one, again, "a retry is the same request");
    assert.notEqual(one, two);
  });

  it("says why the Host refused a file and still sends the rest of the prompt", async () => {
    const refused = join(downloads, "6-1-refused.csv");
    const kept = join(downloads, "6-2-kept.csv");
    await writeFile(refused, "r\n");
    await writeFile(kept, "k\n");
    const { host, files } = remoteHost();
    const write = host.write;
    host.write = async (chunk) => {
      if (chunk.fileName.endsWith("refused.csv"))
        throw new HostRefusedFileError("ENOSPC: no space left on device\nat write");
      return write(chunk);
    };
    const text = `${line(1, "refused.csv", 2, refused)}\n${line(2, "kept.csv", 2, kept)}`;
    const staged = await stageInboundFiles(text, {
      agentId: "agent",
      downloadsDir: downloads,
      host,
    });
    const [keptPath] = [...files.keys()];
    assert.equal(
      staged,
      "1. refused.csv (document, 2 bytes) — not sent: the machine that runs this agent could not save it (ENOSPC: no space left on device)\n" +
        line(2, "kept.csv", 2, keptPath!),
    );
  });

  it("fails the delivery when the Host is lost mid-file, so it is retried", async () => {
    const file = join(downloads, "7-1-lost.csv");
    await writeFile(file, "l\n");
    const { host } = remoteHost();
    host.write = async () => {
      throw new Error("RPC channel.file.write.request timed out after 30000ms");
    };
    await assert.rejects(
      stageInboundFiles(line(1, "lost.csv", 2, file), {
        agentId: "agent",
        downloadsDir: downloads,
        host,
      }),
      /timed out/,
    );
  });

  it("sends no more than the per-prompt total, skipping the same files on a retry", async () => {
    const mb = 1024 * 1024;
    const sizes = [60 * mb, 50 * mb, 30 * mb];
    const files = await Promise.all(
      sizes.map(async (size, i) => {
        const file = join(downloads, `8-${i + 1}-big-${i + 1}.bin`);
        await writeFile(file, "");
        await truncate(file, size);
        return file;
      }),
    );
    // Counts bytes instead of keeping them: 90 MB is too much to hold in a test.
    const received = new Map<string, number>();
    const host: InboundFileHost = {
      canWrite: true,
      write: async (chunk) => {
        const bytes = chunk.offset + Buffer.from(chunk.data, "base64").length;
        received.set(chunk.fileId, bytes);
        return {
          receivedBytes: bytes,
          path: bytes === chunk.size ? `/host/${chunk.fileId}` : null,
        };
      },
    };
    const text = files
      .map((file, i) => line(i + 1, `big-${i + 1}.bin`, sizes[i]!, file))
      .join("\n");
    const options = { agentId: "agent", downloadsDir: downloads, host };
    const staged = await stageInboundFiles(text, options);
    const lines = staged.split("\n");
    assert.match(lines[0]!, /→ \/host\//);
    assert.equal(lines[1], `2. big-2.bin (document, ${sizes[1]} bytes) — ${OVER_PROMPT_TOTAL}`);
    assert.match(lines[2]!, /→ \/host\//);
    assert.deepEqual([...received.values()], [sizes[0], sizes[2]]);
    assert.ok(sizes[0]! + sizes[2]! <= PROMPT_FILES_MAX_BYTES);
    assert.equal(await stageInboundFiles(text, options), staged, "a retry is the same request");
  });
});
