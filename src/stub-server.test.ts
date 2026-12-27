import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { freePort, spawnStub, waitForExit, waitForHttp } from "./testkit.js";

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Spawn the stub and guarantee it cannot outlive the test. */
function startStub(t: TestContext, options: Parameters<typeof spawnStub>[0]): ChildProcess {
  const child = spawnStub(options);
  t.after(() => {
    child.kill("SIGKILL");
  });
  return child;
}

/** Accumulate a stream into a string that can be inspected at any time. */
function capture(stream: NodeJS.ReadableStream | null): { text: () => string } {
  let buffer = "";
  stream?.on("data", (chunk: Buffer | string) => {
    buffer += chunk.toString();
  });
  return { text: () => buffer };
}

async function waitForText(read: () => string, needle: string, limitMs = 5000): Promise<void> {
  const deadline = Date.now() + limitMs;
  while (Date.now() < deadline) {
    if (read().includes(needle)) return;
    await sleep(25);
  }
  throw new Error(`never saw ${JSON.stringify(needle)} in ${JSON.stringify(read())}`);
}

function occupy(t: TestContext, port: number): Promise<Server> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    t.after(() => {
      server.close();
    });
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve(server));
  });
}

test(
  "stub in ok mode answers the models and chat endpoints on the port it was given",
  { timeout: 20_000 },
  async (t) => {
    const port = await freePort();
    startStub(t, { mode: "ok", port, model: "stub/model" });

    await waitForHttp(`http://127.0.0.1:${port}/v1/models`);

    const models = await fetch(`http://127.0.0.1:${port}/v1/models`);
    assert.equal(models.status, 200);
    const modelsBody = (await models.json()) as { data: Array<{ id: string }> };
    assert.equal(modelsBody.data[0]?.id, "stub/model");

    const chat = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "stub/model", messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(chat.status, 200);
    const chatBody = (await chat.json()) as { choices: unknown[] };
    assert.ok(Array.isArray(chatBody.choices) && chatBody.choices.length > 0);
  },
);

test(
  "stub in flood mode stalls before listening while stdout is unread and serves once it is drained",
  { timeout: 20_000 },
  async (t) => {
    const port = await freePort();
    const child = startStub(t, { mode: "flood", port });
    const url = `http://127.0.0.1:${port}/v1/models`;

    // Nobody reads stdout, so the stub is blocked inside its flood write.
    await sleep(1000);
    await assert.rejects(fetch(url, { signal: AbortSignal.timeout(300) }), "stub must not be listening yet");
    assert.equal(child.exitCode, null);

    // Draining the pipe releases the stub, which then continues as ok mode.
    child.stdout?.resume();
    await waitForHttp(url, { timeoutMs: 10_000 });
    const res = await fetch(url);
    assert.equal(res.status, 200);
  },
);

test("stub in exit-early mode reports a missing module and exits with code 3 without listening", { timeout: 20_000 }, async (t) => {
  const port = await freePort();
  const child = startStub(t, { mode: "exit-early", port });
  const stdout = capture(child.stdout);
  const stderr = capture(child.stderr);

  const { code } = await waitForExit(child);

  assert.equal(code, 3);
  // "exit" can fire before the pipes are fully read, so wait for the text.
  await waitForText(stdout.text, "stub: starting up");
  await waitForText(stderr.text, "ModuleNotFoundError");
  await assert.rejects(fetch(`http://127.0.0.1:${port}/v1/models`, { signal: AbortSignal.timeout(300) }));
});

test("stub in bind-hang mode prints the address-in-use error but keeps running", { timeout: 20_000 }, async (t) => {
  const port = await freePort();
  await occupy(t, port);
  const child = startStub(t, { mode: "bind-hang", port });
  const stderr = capture(child.stderr);

  await waitForText(stderr.text, "Address already in use");
  assert.match(stderr.text(), /Errno 48/);

  await sleep(500);
  assert.equal(child.exitCode, null);
  assert.equal(child.signalCode, null);
});

test("stub in warmup-400 mode serves models but rejects chat with a padded JSON error", { timeout: 20_000 }, async (t) => {
  const port = await freePort();
  startStub(t, { mode: "warmup-400", port, env: { STUB_ERROR_PAD: "200" } });
  const base = `http://127.0.0.1:${port}`;

  await waitForHttp(`${base}/v1/models`);
  const models = await fetch(`${base}/v1/models`);
  assert.equal(models.status, 200);

  const chat = await fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "stub/model", messages: [] }),
  });
  assert.equal(chat.status, 400);
  const body = (await chat.json()) as { error: string };
  assert.equal(typeof body.error, "string");
  assert.ok(body.error.startsWith("stub: unsupported request"));
  assert.equal(body.error.length, "stub: unsupported request".length + 200);
});

test("stub in hang mode accepts connections but never answers", { timeout: 20_000 }, async (t) => {
  const port = await freePort();
  const child = startStub(t, { mode: "hang", port });
  const stderr = capture(child.stderr);

  await waitForText(stderr.text, "Starting httpd");
  await assert.rejects(fetch(`http://127.0.0.1:${port}/v1/models`, { signal: AbortSignal.timeout(300) }));
  assert.equal(child.exitCode, null);
});

test("stub in ignore-term mode survives SIGTERM and only dies on SIGKILL", { timeout: 20_000 }, async (t) => {
  const port = await freePort();
  const child = startStub(t, { mode: "ignore-term", port });
  await waitForHttp(`http://127.0.0.1:${port}/v1/models`);

  child.kill("SIGTERM");
  await sleep(500);
  assert.equal(child.exitCode, null);
  assert.equal(child.signalCode, null);

  child.kill("SIGKILL");
  const { signal } = await waitForExit(child);
  assert.equal(signal, "SIGKILL");
});

test("stub with an unknown mode exits with code 2 and names the mode on stderr", { timeout: 20_000 }, async (t) => {
  const port = await freePort();
  const child = startStub(t, { mode: "no-such-mode", port });
  const stderr = capture(child.stderr);

  const { code } = await waitForExit(child);

  assert.equal(code, 2);
  await waitForText(stderr.text, "no-such-mode");
});

test("stub with STUB_REQUEST_FILE records each POST body with its URL as one JSON line", { timeout: 20_000 }, async (t) => {
  const port = await freePort();
  const dir = mkdtempSync(join(tmpdir(), "pi-mlx-stub-"));
  const file = join(dir, "requests.jsonl");
  startStub(t, { mode: "ok", port, env: { STUB_REQUEST_FILE: file } });
  const base = `http://127.0.0.1:${port}`;
  await waitForHttp(`${base}/v1/models`);
  const sent = { model: "stub/model", messages: [{ role: "user", content: "hi" }], temperature: 0.2 };

  const chat = await fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(sent),
  });

  assert.equal(chat.status, 200);
  const lines = readFileSync(file, "utf8").split("\n").filter((line) => line !== "");
  assert.equal(lines.length, 1);
  assert.deepEqual(JSON.parse(lines[0]), { url: "/v1/chat/completions", body: sent });
});

test("stub with STUB_REQUEST_FILE empty writes no file and answers as before", { timeout: 20_000 }, async (t) => {
  const port = await freePort();
  const dir = mkdtempSync(join(tmpdir(), "pi-mlx-stub-"));
  startStub(t, { mode: "ok", port, env: { STUB_REQUEST_FILE: "" } });
  const base = `http://127.0.0.1:${port}`;
  await waitForHttp(`${base}/v1/models`);

  const chat = await fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "stub/model", messages: [] }),
  });

  assert.equal(chat.status, 200);
  const body = (await chat.json()) as { object: string; choices: unknown[] };
  assert.equal(body.object, "chat.completion");
  assert.equal(body.choices.length, 1);
  assert.deepEqual(readdirSync(dir), [], "an empty STUB_REQUEST_FILE means recording is off and nothing is written");
});

test("stub ok mode answers GET /health with 200 and zombie mode answers 503", { timeout: 20_000 }, async (t) => {
  const okPort = await freePort();
  startStub(t, { mode: "ok", port: okPort });
  await waitForHttp(`http://127.0.0.1:${okPort}/v1/models`);
  const okHealth = await fetch(`http://127.0.0.1:${okPort}/health`);
  assert.equal(okHealth.status, 200);
  await okHealth.body?.cancel();

  const zombiePort = await freePort();
  startStub(t, { mode: "zombie", port: zombiePort });
  await waitForHttp(`http://127.0.0.1:${zombiePort}/v1/models`);
  const zombieHealth = await fetch(`http://127.0.0.1:${zombiePort}/health`);
  assert.equal(zombieHealth.status, 503);
  await zombieHealth.body?.cancel();
});

test("stub warmup-503-then-ok mode returns 503 for STUB_503_COUNT requests then 200", { timeout: 20_000 }, async (t) => {
  const port = await freePort();
  startStub(t, { mode: "warmup-503-then-ok", port, env: { STUB_503_COUNT: "2" } });
  const base = `http://127.0.0.1:${port}`;
  await waitForHttp(`${base}/v1/models`);

  const post = () =>
    fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "stub/model", messages: [] }),
    });

  const r1 = await post();
  assert.equal(r1.status, 503);
  await r1.body?.cancel();
  const r2 = await post();
  assert.equal(r2.status, 503);
  await r2.body?.cancel();
  const r3 = await post();
  assert.equal(r3.status, 200);
  await r3.body?.cancel();
});

test("stub post-ready-stderr mode serves 200 and emits stderr after completion", { timeout: 20_000 }, async (t) => {
  const port = await freePort();
  const proc = startStub(t, { mode: "post-ready-stderr", port });
  let stderr = "";
  proc.stderr?.on("data", (d) => {
    stderr += d.toString();
  });
  const base = `http://127.0.0.1:${port}`;
  await waitForHttp(`${base}/v1/models`);
  const res = await fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "stub/model", messages: [] }),
  });
  assert.equal(res.status, 200);
  await res.body?.cancel();
  await new Promise((r) => setTimeout(r, 100));
  assert.match(stderr, /Address already in use/);
});

test("stub stalled mode answers /v1/models 200, /health 503 stalled, and /v1/chat/completions 503", { timeout: 20_000 }, async (t) => {
  const port = await freePort();
  startStub(t, { mode: "stalled", port });
  const base = `http://127.0.0.1:${port}`;
  await waitForHttp(`${base}/v1/models`);

  const health = await fetch(`${base}/health`);
  assert.equal(health.status, 503);
  assert.deepEqual(await health.json(), { status: "stalled" });

  const chat = await fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "stub/model", messages: [] }),
  });
  assert.equal(chat.status, 503);
  assert.deepEqual(await chat.json(), { error: "engine stalled" });
});

test("stub with STUB_ENV_FILE records MLX_ENABLE_INT8_QMM", { timeout: 20_000 }, async (t) => {
  const port = await freePort();
  const dir = mkdtempSync(join(tmpdir(), "pi-mlx-stub-env-"));
  const file = join(dir, "env.json");
  startStub(t, { mode: "ok", port, env: { STUB_ENV_FILE: file, MLX_ENABLE_INT8_QMM: "1" } });
  await waitForHttp(`http://127.0.0.1:${port}/v1/models`);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { MLX_ENABLE_INT8_QMM: "1" });
});
