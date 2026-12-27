import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { buildServerArgs, createMlxServer, createSystemHost, type ServerEvent, type ServerHost, type ServerProcess } from "./server.js";

class FakeProc extends EventEmitter implements ServerProcess {
  stderr = new EventEmitter() as EventEmitter & { on(event: "data", l: (c: Buffer | string) => void): unknown };
  stdout = new EventEmitter() as EventEmitter & { on(event: "data", l: (c: Buffer | string) => void): unknown };
  killed: string | undefined;
  /** A fake that spawned has a pid; tests for a failed launch clear it. */
  pid?: number = 4242;
  /** Shared with makeHost so tests can assert the order of kills, exits, probes and spawns. */
  log?: string[];
  kill(signal?: NodeJS.Signals) {
    this.killed = signal;
    this.log?.push(`kill:${signal}`);
    // Real processes exit asynchronously after SIGTERM.
    setImmediate(() => {
      this.log?.push("exit");
      this.emit("exit", null);
    });
  }
  die(code: number) {
    this.emit("exit", code);
  }
}

/** Records every signal and exits only when told to (or when a chosen signal arrives). */
class ManualProc extends FakeProc {
  signals: string[] = [];
  constructor(private readonly exitsOn: readonly string[] = []) {
    super();
  }
  override kill(signal?: NodeJS.Signals) {
    this.signals.push(String(signal));
    if (signal !== undefined && this.exitsOn.includes(signal)) this.emit("exit", null);
  }
}

const tick = () => new Promise<void>((r) => setImmediate(r));

/**
 * `busy` is a settable sequence of port-probe answers (true = port in use); once it is
 * used up the port reads free. `log` records spawn and probe order for ordering assertions.
 */
function makeHost(overrides: Partial<ServerHost> = {}, busy: boolean[] = []) {
  const procs: FakeProc[] = [];
  const log: string[] = [];
  const probes: Array<{ host: string; port: number }> = [];
  const host: ServerHost = {
    spawn: () => {
      log.push("spawn");
      const p = new FakeProc();
      p.log = log;
      procs.push(p);
      return p;
    },
    fetch: async () => new Response("{}", { status: 200 }),
    sleep: () => new Promise((r) => setImmediate(r)),
    portInUse: async (probeHost, port) => {
      probes.push({ host: probeHost, port });
      const inUse = busy.shift() ?? false;
      log.push(inUse ? "probe:busy" : "probe:free");
      return inUse;
    },
    ...overrides,
  };
  return { host, procs, log, probes };
}

const opts = { baseUrl: "http://x/v1", healthPollMs: 0, warmupPollMs: 0 };

test("start emits lifecycle events in order and marks the server running", async () => {
  const { host } = makeHost();
  const server = createMlxServer({ ...opts, host });
  const events: string[] = [];
  await server.start("m", (e) => events.push(e.type));
  assert.deepEqual(events, ["launched", "loading", "warming", "ready"]);
  assert.equal(server.running, true);
});

test("stderr download progress becomes typed events", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const { host, procs } = makeHost({
    fetch: async (url) => {
      if (String(url).endsWith("/models")) await gate;
      return new Response("{}");
    },
  });
  const server = createMlxServer({ ...opts, host });
  const events: ServerEvent[] = [];
  const started = server.start("m", (e) => events.push(e));
  await tick(); // the pre-spawn port probe is awaited before the process exists
  procs[0].stderr.emit("data", Buffer.from("Fetching 4 files:  50%|███ | 2/4"));
  procs[0].stderr.emit("data", "Starting httpd");
  release();
  await started;
  assert.deepEqual(events.slice(1, 3), [{ type: "downloading", progress: 0.5, done: 2, total: 4 }, { type: "starting" }]);
});

test("restart does not let the replaced process clobber its successor", async () => {
  const { host, procs } = makeHost();
  const server = createMlxServer({ ...opts, host });
  await server.start("a");
  const events: string[] = [];
  await server.start("b", (e) => events.push(e.type));
  assert.equal(procs[0].killed, "SIGTERM");
  assert.equal(procs.length, 2);
  assert.equal(server.running, true, "old process exit must not null the new one");
  assert.ok(!events.includes("exited"));
});

test("a process dying during startup rejects with its stderr instead of waiting out the timeout", async () => {
  const { host, procs } = makeHost({
    fetch: async () => {
      throw new Error("refused");
    },
  });
  const server = createMlxServer({ ...opts, host });
  const events: string[] = [];
  const started = server.start("m", (e) => events.push(e.type));
  await tick();
  procs[0].stderr.emit("data", "ModuleNotFoundError: mlx");
  procs[0].die(1);
  await assert.rejects(started, /exited \(code 1\).*ModuleNotFoundError/s);
  assert.ok(events.includes("exited"));
  assert.equal(server.running, false);
});

// WR-02 (round 2): spawn reports ENOENT/EACCES only through 'error'; there is no 'exit' afterwards.
test("a spawn error rejects the start with a launch message instead of polling for the health timeout", async () => {
  // A start that ignored the error would poll forever; fail the poll loop after a few rounds instead.
  let errored = false;
  let pollsAfterError = 0;
  const procs: FakeProc[] = [];
  const { host } = makeHost({
    fetch: async () => new Response("{}", { status: 503 }),
    spawn: () => {
      const p = new FakeProc();
      p.pid = undefined; // a launch failure leaves no pid
      procs.push(p);
      return p;
    },
    sleep: () => {
      if (errored && (pollsAfterError += 1) > 20) return Promise.reject(new Error("kept polling after the spawn error"));
      return new Promise((r) => setImmediate(r));
    },
  });
  const server = createMlxServer({ ...opts, host });
  const events: string[] = [];
  const started = server.start("m", (e) => events.push(e.type));
  await tick();
  errored = true;
  procs[0].emit("error", new Error("spawn /nope ENOENT"));

  await assert.rejects(started, /Could not launch the MLX server: spawn \/nope ENOENT/);

  assert.equal(server.running, false);
  assert.ok(!events.includes("exited"), "a rejected start does not also report an exit");
});

// IN-01 (round 3): a process that never spawned has no pid; claiming it launched would show "Server process started".
test("a process that never spawned is not reported as launched before its launch failure", async () => {
  const procs: FakeProc[] = [];
  const { host } = makeHost({
    fetch: async () => new Response("{}", { status: 503 }),
    spawn: () => {
      const p = new FakeProc();
      p.pid = undefined;
      procs.push(p);
      return p;
    },
  });
  const server = createMlxServer({ ...opts, host });
  const events: string[] = [];
  const started = server.start("m", (e) => events.push(e.type));
  await tick();
  procs[0].emit("error", new Error("spawn /nope ENOENT"));

  await assert.rejects(started, /Could not launch the MLX server/);
  assert.deepEqual(events, []);
});

test("a process that spawned is reported as launched", async () => {
  const { host } = makeHost({
    spawn: () => Object.assign(new FakeProc(), { pid: 4242 }),
  });
  const server = createMlxServer({ ...opts, host });
  const events: string[] = [];
  await server.start("m", (e) => events.push(e.type));
  assert.equal(events[0], "launched");
});

test("an error on a process that did start (for example a failed kill) is handled but does not mark it dead", async () => {
  const { host, procs } = makeHost();
  const server = createMlxServer({ ...opts, host });
  const started = server.start("m");
  await tick();
  procs[0].pid = 4242;
  procs[0].emit("error", new Error("kill EPERM"));
  await started;

  assert.equal(server.running, true);
});

test("stop during startup cancels the pending start without an exited event", async () => {
  const { host } = makeHost({
    fetch: async () => {
      throw new Error("refused");
    },
  });
  const server = createMlxServer({ ...opts, host });
  const events: string[] = [];
  const started = server.start("m", (e) => events.push(e.type));
  await new Promise((r) => setImmediate(r));
  server.stop();
  await assert.rejects(started, /cancelled/);
  assert.ok(!events.includes("exited"));
  assert.equal(server.running, false);
});

test("stop sends SIGTERM and resolves only after the process has exited", async () => {
  const proc = new ManualProc();
  const { host } = makeHost({
    spawn: () => proc,
    // The kill-wait window never elapses, so only the exit event can settle stop().
    sleep: () => new Promise<void>(() => {}),
  });
  const server = createMlxServer({ ...opts, host });
  await server.start("m");

  let settled = false;
  const stopping = server.stop().then(() => {
    settled = true;
  });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(proc.signals, ["SIGTERM"]);
  assert.equal(settled, false, "stop() must stay pending until the child's exit event");
  assert.equal(server.running, false, "running reflects the stop request immediately");

  proc.die(0);
  await stopping;
  assert.equal(settled, true);
  assert.deepEqual(proc.signals, ["SIGTERM"]);
});

test("stop escalates to SIGKILL when SIGTERM is ignored", async () => {
  const proc = new ManualProc(["SIGKILL"]);
  const { host } = makeHost({ spawn: () => proc });
  const server = createMlxServer({ ...opts, host });
  await server.start("m");

  await server.stop();

  assert.deepEqual(proc.signals, ["SIGTERM", "SIGKILL"]);
  assert.equal(server.running, false);
});

test("stop resolves only after the port has been released", async () => {
  const busy: boolean[] = [];
  const { host, log } = makeHost({}, busy);
  const server = createMlxServer({ ...opts, host });
  await server.start("m");
  log.length = 0;
  busy.push(true, true, true);

  await server.stop();

  assert.deepEqual(log, ["kill:SIGTERM", "exit", "probe:busy", "probe:busy", "probe:busy", "probe:free"]);
});

test("start refuses an occupied port when there was no previous server, naming the port and PI_MLX_MODELS_PORT, and never spawns", async () => {
  const { host, procs, probes } = makeHost({}, [true]);
  const server = createMlxServer({ ...opts, host, address: { host: "127.0.0.1", port: 54321 } });

  await assert.rejects(server.start("m"), (err: Error) => {
    assert.match(err.message, /54321/);
    assert.match(err.message, /PI_MLX_MODELS_PORT/);
    assert.match(err.message, /--port on \/mlx-start/, "the per-launch option is offered first");
    assert.match(err.message, /lsof -nP -iTCP:54321 -sTCP:LISTEN/);
    assert.doesNotMatch(err.message, /still in use/);
    return true;
  });

  assert.equal(procs.length, 0, "spawn must never be reached");
  assert.deepEqual(probes, [{ host: "127.0.0.1", port: 54321 }]);
  assert.equal(server.running, false);
});

test("start on a running server spawns only after SIGTERM, exit and a free port, in that order", async () => {
  const busy: boolean[] = [];
  const { host, procs, log } = makeHost({}, busy);
  const server = createMlxServer({ ...opts, host });
  await server.start("a");
  log.length = 0;
  busy.push(true, true);

  await server.start("b");

  assert.deepEqual(log, ["kill:SIGTERM", "exit", "probe:busy", "probe:busy", "probe:free", "probe:free", "spawn"]);
  assert.equal(procs.length, 2);
  assert.equal(server.running, true);
});

test("start on a running server whose port stays busy rejects with 'still in use' and spawns no second process", async () => {
  let occupied = false;
  const { host, procs } = makeHost({ portInUse: async () => occupied });
  const server = createMlxServer({ ...opts, host });
  await server.start("a");
  occupied = true;

  await assert.rejects(server.start("b"), (err: Error) => {
    assert.match(err.message, /still in use/);
    assert.match(err.message, /PI_MLX_MODELS_PORT/);
    assert.match(err.message, /--port on \/mlx-start/, "the per-launch option is offered first");
    return true;
  });

  assert.equal(procs.length, 1, "no second process may be spawned");
  assert.equal(server.running, false);
});

test("a /v1/models response from an old listener cannot make a process that already died look ready", async () => {
  const { host, procs } = makeHost({
    // The response arrives fine, but the process we spawned died before it did.
    fetch: async () => {
      procs[0].stderr.emit("data", "ModuleNotFoundError: mlx");
      procs[0].die(1);
      return new Response("{}", { status: 200 });
    },
  });
  const server = createMlxServer({ ...opts, host });
  const events: string[] = [];

  await assert.rejects(server.start("m", (e) => events.push(e.type)), /exited \(code 1\).*ModuleNotFoundError/s);

  assert.deepEqual(events, ["launched", "exited"], "no loading, warming or ready event after a dead process answered");
  assert.equal(server.running, false);
});

test("a warm-up response that arrives after the process died never reports ready", async () => {
  const { host, procs } = makeHost({
    fetch: async (url) => {
      if (String(url).endsWith("/chat/completions")) {
        procs[0].stderr.emit("data", "ModuleNotFoundError: mlx");
        procs[0].die(1);
      }
      return new Response("{}", { status: 200 });
    },
  });
  const server = createMlxServer({ ...opts, host });
  const events: string[] = [];

  await assert.rejects(server.start("m", (e) => events.push(e.type)), /exited \(code 1\).*ModuleNotFoundError/s);

  assert.ok(!events.includes("ready"), "ready must not be emitted");
  assert.equal(server.running, false);
});

/** Run a start whose server only ever refuses connections, feeding it `chunks` on stderr. */
async function startWithBindFailure(chunks: string[]) {
  const { host, procs } = makeHost({
    fetch: async () => {
      throw new Error("refused");
    },
  });
  const server = createMlxServer({ ...opts, host, address: { host: "127.0.0.1", port: 54321 } });
  const events: string[] = [];
  let failure: Error | undefined;
  let settled = false;
  const started = server.start("m", (e) => events.push(e.type)).then(
    () => {
      settled = true;
    },
    (error: Error) => {
      settled = true;
      failure = error;
    },
  );
  await tick();
  for (const chunk of chunks) procs[0].stderr.emit("data", chunk);
  // Give a correct implementation a few event-loop turns to fail the start on its own, then cancel
  // whatever is still pending so a regression ends the test instead of polling for the health window.
  for (let turn = 0; turn < 5; turn += 1) await tick();
  const failedOnItsOwn = settled;
  await server.stop();
  await started;
  return { server, events, proc: procs[0], failedOnItsOwn, failure };
}

function assertBindFailureMessage(err: Error) {
  assert.match(err.message, /54321/);
  assert.match(err.message, /PI_MLX_MODELS_PORT/);
  assert.match(err.message, /--port on \/mlx-start/, "the per-launch option is offered first");
  assert.doesNotMatch(err.message, /Errno|Address already in use/, "the message must not embed raw stderr text");
  return true;
}

for (const [label, chunks] of [
  ["Errno 48", ["Traceback (most recent call last):\nOSError: [Errno 48] Address already in use\n"]],
  ["Errno 98", ["OSError: [Errno 98] Address already in use\n"]],
  ["a line split across two chunks", ["OSError: [Errno 48] Address alre", "ady in use\n"]],
] as const) {
  test(`a stderr bind failure (${label}) terminates the child and fails the start with the port message`, async () => {
    const { server, events, proc, failedOnItsOwn, failure } = await startWithBindFailure([...chunks]);

    assert.ok(failedOnItsOwn, "the start must fail on the bind error without waiting for the health window");
    assert.ok(failure, "the start must reject");
    assertBindFailureMessage(failure);
    assert.equal(proc.killed, "SIGTERM");
    assert.equal(server.running, false);
    assert.equal(events.filter((e) => e === "exited").length, 0, "exited is suppressed when c.fatal triggered the kill");
  });
}

test("stop during the pre-spawn port probe cancels the pending start without spawning", async () => {
  let answer!: (inUse: boolean) => void;
  const { host, procs } = makeHost({ portInUse: () => new Promise<boolean>((r) => (answer = r)) });
  const server = createMlxServer({ ...opts, host });

  const started = server.start("m");
  await tick();
  await server.stop();
  answer(false);

  await assert.rejects(started, /cancelled/);
  assert.equal(procs.length, 0);
});

test("stdout output is tailed into the death message after the stderr tail", async () => {
  const { host, procs } = makeHost({
    fetch: async () => {
      throw new Error("refused");
    },
  });
  const server = createMlxServer({ ...opts, host });
  const started = server.start("m");
  await tick();
  procs[0].stdout.emit("data", Buffer.from("loading weights...\n"));
  procs[0].stderr.emit("data", "ModuleNotFoundError: mlx");
  procs[0].die(2);

  await assert.rejects(started, /exited \(code 2\): ModuleNotFoundError: mlx \| stdout: loading weights\.\.\./);
});

test("the stdout tail in a death message is bounded to its last 200 characters", async () => {
  const { host, procs } = makeHost({
    fetch: async () => {
      throw new Error("refused");
    },
  });
  const server = createMlxServer({ ...opts, host });
  const started = server.start("m");
  await tick();
  procs[0].stdout.emit("data", `${"a".repeat(1000)}END`);
  procs[0].die(1);

  await assert.rejects(started, (err: Error) => {
    const tail = err.message.split(" | stdout: ")[1];
    assert.ok(tail, `message should carry a stdout tail: ${err.message}`);
    assert.equal(tail.length, 200);
    assert.ok(tail.endsWith("END"));
    return true;
  });
});

test("diagnostic text has control characters removed", async () => {
  const { host, procs } = makeHost({
    fetch: async () => {
      throw new Error("refused");
    },
  });
  const server = createMlxServer({ ...opts, host });
  const started = server.start("m");
  await tick();
  procs[0].stderr.emit("data", "\u001b[31mred\u001b[0m\tTab\nnext\u007fline\u0000");
  procs[0].stdout.emit("data", "out\u001b]0;title\u0007put");
  procs[0].die(1);

  await assert.rejects(started, (err: Error) => {
    assert.doesNotMatch(err.message, /[\u0000-\u0008\u000b-\u001f\u007f]/, "no C0 control character or DEL may reach the message");
    assert.match(err.message, /red/);
    assert.ok(err.message.includes("\t") && err.message.includes("\n"), "newline and tab survive");
    return true;
  });
});

/** A host whose /models answers 200 and whose completion endpoint is scripted per call (exhausted script = 200). */
function scriptedWarmup(script: Array<Response | Error>) {
  const requests: string[] = [];
  const { host, procs } = makeHost({
    fetch: async (url) => {
      const target = String(url);
      requests.push(target);
      if (target.endsWith("/models")) return new Response("{}", { status: 200 });
      const next = script.shift() ?? new Response("{}", { status: 200 });
      if (next instanceof Error) throw next;
      return next;
    },
  });
  return { host, procs, completionCalls: () => requests.filter((r) => r.endsWith("/chat/completions")).length };
}

for (const status of [400, 404, 500]) {
  test(`a warm-up answered with HTTP ${status} fails the start at once, showing the server's message`, async () => {
    const { host, completionCalls } = scriptedWarmup([new Response('{"error":"bad model"}', { status })]);
    const server = createMlxServer({ ...opts, host });
    const events: string[] = [];

    await assert.rejects(server.start("m", (e) => events.push(e.type)), (err: Error) => {
      assert.match(err.message, new RegExp(`Warm-up request failed \\(HTTP ${status}\\): .*bad model`));
      return true;
    });

    assert.equal(completionCalls(), 1, "a 4xx/5xx warm-up must not be retried");
    assert.ok(!events.includes("ready"));
  });
}

test("a warm-up error body is clipped to 400 characters from the start", async () => {
  const { host } = scriptedWarmup([new Response(`${"x".repeat(2000)}TAIL`, { status: 400 })]);
  const server = createMlxServer({ ...opts, host });

  await assert.rejects(server.start("m"), (err: Error) => {
    const body = /^Warm-up request failed \(HTTP 400\): ([\s\S]*)$/.exec(err.message)?.[1];
    assert.ok(body, `message should carry a body: ${err.message}`);
    assert.equal(body.length, 400);
    assert.ok(!body.includes("TAIL"));
    return true;
  });
});

test("a warm-up error body has control characters removed", async () => {
  const { host } = scriptedWarmup([new Response("\u001b[31mbad\u001b[0m\u0007 model\u007f", { status: 400 })]);
  const server = createMlxServer({ ...opts, host });

  await assert.rejects(server.start("m"), (err: Error) => {
    assert.doesNotMatch(err.message, /[\u0000-\u0008\u000b-\u001f\u007f]/);
    assert.match(err.message, /bad/);
    return true;
  });
});

test("an empty or unreadable warm-up error body leaves the status without a colon part", async () => {
  const broken = new Response(
    new ReadableStream({
      start(controller) {
        controller.error(new Error("socket hang up"));
      },
    }),
    { status: 502 },
  );
  for (const response of [new Response("", { status: 500 }), broken]) {
    const { host } = scriptedWarmup([response]);
    const server = createMlxServer({ ...opts, host });
    await assert.rejects(server.start("m"), /Warm-up request failed \(HTTP \d{3}\)$/);
  }
});

test("a warm-up that fails on the network twice is retried and then reaches ready", async () => {
  const { host, completionCalls } = scriptedWarmup([new Error("refused"), new Error("timed out")]);
  const server = createMlxServer({ ...opts, host });
  const events: string[] = [];

  await server.start("m", (e) => events.push(e.type));

  assert.equal(completionCalls(), 3);
  assert.ok(events.includes("ready"));
});

test("a non-ok /v1/models response is retried, not fatal", async () => {
  let modelCalls = 0;
  const { host } = makeHost({
    fetch: async (url) => {
      if (String(url).endsWith("/models")) {
        modelCalls += 1;
        return new Response("loading", { status: modelCalls < 3 ? 503 : 200 });
      }
      return new Response("{}", { status: 200 });
    },
  });
  const server = createMlxServer({ ...opts, host });

  await server.start("m");

  assert.equal(modelCalls, 3);
  assert.equal(server.running, true);
});

test("every request carries its own AbortSignal, distinct for health and warm-up", async () => {
  const signals: Array<{ kind: "health" | "warmup"; signal: AbortSignal | null | undefined }> = [];
  const { host } = makeHost({
    fetch: async (url, init) => {
      signals.push({ kind: String(url).endsWith("/models") ? "health" : "warmup", signal: init?.signal });
      return new Response("{}", { status: 200 });
    },
  });
  const server = createMlxServer({ ...opts, host });

  await server.start("m");

  const health = signals.find((s) => s.kind === "health")?.signal;
  const warmup = signals.find((s) => s.kind === "warmup")?.signal;
  assert.ok(health instanceof AbortSignal, "the health request needs an AbortSignal");
  assert.ok(warmup instanceof AbortSignal, "the warm-up request needs an AbortSignal");
  assert.notEqual(health, warmup, "health and warm-up use separate signals");
  assert.equal(health.aborted, false);
  assert.equal(warmup.aborted, false);
});

/**
 * Poll waits advance the mocked clock so a health or warm-up window elapses without real waiting;
 * once the child has been signalled the wait is an ordinary tick, so its exit settles first.
 */
async function pollSleep(t: { mock: { timers: { tick(ms: number): void } } }, proc: () => FakeProc | undefined) {
  if (proc()?.killed === undefined) t.mock.timers.tick(60_000);
  else await tick();
}

// CR-01: a start that fails after spawning must not leave its own child behind.
for (const status of [400, 500]) {
  test(`a warm-up answered with HTTP ${status} stops the child it spawned and leaves the server not running`, async () => {
    const { host, procs } = scriptedWarmup([new Response("{}", { status })]);
    const server = createMlxServer({ ...opts, host });
    const events: string[] = [];

    await assert.rejects(server.start("m", (e) => events.push(e.type)), /Warm-up request failed/);

    assert.equal(procs.length, 1);
    assert.equal(procs[0].killed, "SIGTERM", "the failed start must terminate its own child");
    assert.equal(server.running, false);
    assert.ok(!events.includes("ready"));
  });
}

test("a health timeout stops the child it spawned and leaves the server not running", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const { host, procs } = makeHost({
    fetch: async () => {
      throw new Error("refused");
    },
    sleep: () => pollSleep(t, () => procs[0]),
  });
  const server = createMlxServer({ ...opts, host });

  await assert.rejects(server.start("m"), /did not become healthy in time/);

  assert.equal(procs[0].killed, "SIGTERM");
  assert.equal(server.running, false);
});

test("a warm-up timeout stops the child it spawned and leaves the server not running", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const { host, procs } = makeHost({
    fetch: async (url) => {
      if (String(url).endsWith("/models")) return new Response("{}", { status: 200 });
      throw new Error("still loading");
    },
    sleep: () => pollSleep(t, () => procs[0]),
  });
  const server = createMlxServer({ ...opts, host });

  await assert.rejects(server.start("m"), /did not become inference-ready in time/);

  assert.equal(procs[0].killed, "SIGTERM");
  assert.equal(server.running, false);
});

test("a start cancelled by a newer start does not stop the newer start's child", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const { host, procs } = makeHost({
    fetch: async (url) => {
      if (String(url).endsWith("/models") && procs.length === 1) await gate;
      return new Response("{}", { status: 200 });
    },
  });
  const server = createMlxServer({ ...opts, host });

  const first = server.start("a");
  await tick();
  const second = server.start("b");
  await tick();
  release();

  await assert.rejects(first);
  await second;

  assert.equal(procs.length, 2);
  assert.equal(procs[1].killed, undefined, "the newer start's child must stay alive");
  assert.equal(server.running, true);
});

// WR-02: a stop() issued while a restart is tearing down the previous server must cancel the restart.
test("stop during the previous server's teardown cancels the pending restart without spawning", async () => {
  const proc = new ManualProc();
  let spawns = 0;
  const { host } = makeHost({
    spawn: () => {
      spawns += 1;
      return proc;
    },
    // The kill-wait window never elapses, so only the exit event settles the teardown.
    sleep: () => new Promise<void>(() => {}),
  });
  const server = createMlxServer({ ...opts, host });
  await server.start("a");

  const restarting = server.start("b");
  await tick();
  assert.deepEqual(proc.signals, ["SIGTERM"], "premise: the restart is tearing down the old server");
  const stopping = server.stop();
  proc.die(0);

  await assert.rejects(restarting, /cancelled/);
  await stopping;
  assert.equal(spawns, 1, "the cancelled restart must not spawn a second process");
  assert.equal(server.running, false);
});

// WR-03: `exit` can fire before the child's stdio is fully read, so the death message waits for `close`.
test("a death message includes stderr that arrives after the exit event but before close", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const { host, procs } = makeHost({
    fetch: async () => {
      await gate;
      throw new Error("refused");
    },
    // The bounded drain wait never elapses, so only `close` can end it.
    sleep: () => new Promise<void>(() => {}),
  });
  const server = createMlxServer({ ...opts, host });
  const started = server.start("m");
  await tick();

  procs[0].emit("exit", 1);
  release();
  await tick();
  procs[0].stderr.emit("data", "ModuleNotFoundError: mlx");
  procs[0].emit("close", 1);

  await assert.rejects(started, /exited \(code 1\).*ModuleNotFoundError/s);
  assert.equal(server.running, false);
});

test("a death message does not wait forever when close never arrives", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const { host, procs } = makeHost({
    fetch: async () => {
      await gate;
      throw new Error("refused");
    },
  });
  const server = createMlxServer({ ...opts, host });
  const started = server.start("m");
  await tick();

  procs[0].stderr.emit("data", "ModuleNotFoundError: mlx");
  procs[0].emit("exit", 1);
  release();

  await assert.rejects(started, /exited \(code 1\).*ModuleNotFoundError/s);
});

// WR-06: C1 controls (U+0080-U+009F, including CSI U+009B) are interpreted by some terminals.
test("diagnostic text has C1 control characters removed", async () => {
  const { host, procs } = makeHost({
    fetch: async () => {
      throw new Error("refused");
    },
  });
  const server = createMlxServer({ ...opts, host });
  const started = server.start("m");
  await tick();
  procs[0].stderr.emit("data", "red\u009b31mtext\u0085more");
  procs[0].stdout.emit("data", "out\u009dput");
  procs[0].die(1);

  await assert.rejects(started, (err: Error) => {
    assert.doesNotMatch(err.message, /[\u0080-\u009f]/, "no C1 control character may reach the message");
    assert.match(err.message, /red/);
    return true;
  });
});

// IN-02: the real host's sleep must not keep the process alive after the awaited child has exited.
test("the system host's sleep timer does not keep the process alive", async () => {
  const realSetTimeout = globalThis.setTimeout;
  let seen: { hasRef(): boolean } | undefined;
  globalThis.setTimeout = ((handler: () => void, ms?: number) => {
    const timer = realSetTimeout(handler, ms);
    seen = timer;
    return timer;
  }) as typeof setTimeout;
  try {
    const sleeping = createSystemHost().sleep(1);
    assert.ok(seen, "premise: sleep scheduled a timer");
    assert.equal(seen.hasRef(), false);
    // Not awaited: the timer is unref'd by design, so on Node 22 the event loop may drain before it fires.
    void sleeping;
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
});

// IN-03: poll responses whose body is never read keep the socket until GC.
test("health and warm-up poll responses have their bodies released", async () => {
  let released = 0;
  let responses = 0;
  const tracked = (status: number) => {
    responses += 1;
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array([123, 125]));
        controller.close();
        released += 1;
      },
      cancel() {
        released += 1;
      },
    });
    return new Response(body, { status });
  };
  let modelCalls = 0;
  const { host } = makeHost({
    fetch: async (url) => {
      if (String(url).endsWith("/models")) {
        modelCalls += 1;
        return tracked(modelCalls < 3 ? 503 : 200);
      }
      return tracked(200);
    },
  });
  const server = createMlxServer({ ...opts, host });

  await server.start("m");

  assert.equal(responses, 4, "three health polls and one warm-up");
  assert.equal(released, responses, "every poll response body must be cancelled or read");
});

// Golden: a launch that sets nothing has the Phase 1 argv, byte for byte.
test("buildServerArgs without extras is the Phase 1 argv", () => {
  assert.deepEqual(buildServerArgs("m", { host: "127.0.0.1", port: 8080 }), [
    "-m",
    "mlx_lm.server",
    "--model",
    "m",
    "--host",
    "127.0.0.1",
    "--port",
    "8080",
  ]);
});

test("buildServerArgs appends extras last and changes nothing before them", () => {
  const plain = buildServerArgs("m", { host: "127.0.0.1", port: 8080 });
  const extended = buildServerArgs("m", { host: "127.0.0.1", port: 8080 }, ["--log-level=DEBUG"]);
  assert.deepEqual(extended, [...plain, "--log-level=DEBUG"]);
});

test("after ready, stderr bind-failure text and download lines are ignored", async () => {
  const events: ServerEvent[] = [];
  const { host, procs } = makeHost();
  const server = createMlxServer({ ...opts, host });
  await server.start("m", (e) => events.push(e));

  const proc = procs[0];
  proc.stderr.emit("data", "Fetching 1 files: 10% 1/10\n");
  proc.stderr.emit("data", "OSError: [Errno 48] Address already in use\n");
  await tick();

  assert.equal(proc.killed, undefined, "must not kill after ready");
  assert.equal(server.running, true);
  assert.ok(!events.some((e) => e.type === "downloading"), "must not emit downloading after ready");
});

test("unexpected exit after ready emits code, signal and detail including signal name", async () => {
  const events: ServerEvent[] = [];
  const { host, procs } = makeHost();
  const server = createMlxServer({ ...opts, host });
  await server.start("m", (e) => events.push(e));

  const proc = procs[0];
  proc.stderr.emit("data", "worker segfaulted\n");
  proc.emit("exit", null, "SIGSEGV");
  proc.emit("close", null);
  await tick();

  const exited = events.find((e): e is Extract<ServerEvent, { type: "exited" }> => e.type === "exited");
  assert.ok(exited, "exited event must be emitted");
  assert.equal(exited.code, null);
  assert.equal(exited.signal, "SIGSEGV");
  assert.match(exited.detail ?? "", /signal SIGSEGV/);
  assert.match(exited.detail ?? "", /worker segfaulted/);
});

test("warm-up treats HTTP 503 as retryable and includes warmupAdapters when provided", async () => {
  const bodies: Array<Record<string, unknown>> = [];
  let warmupCalls = 0;
  const { host } = makeHost({
    fetch: async (url, init) => {
      if (String(url).endsWith("/models")) return new Response("{}", { status: 200 });
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      warmupCalls += 1;
      return new Response(warmupCalls < 3 ? "loading" : "ok", { status: warmupCalls < 3 ? 503 : 200 });
    },
  });
  const server = createMlxServer({ ...opts, host });
  await server.start("m", undefined, {
    address: { host: "127.0.0.1", port: 54321 },
    baseUrl: "http://127.0.0.1:54321/v1",
    extraArgs: [],
    warmupAdapters: "/path/to/adapters",
  });
  assert.equal(warmupCalls, 3);
  assert.equal(bodies[0].adapters, "/path/to/adapters");
});

test("defaultBaseUrl derives from options.address when options.baseUrl is omitted", async () => {
  const seenUrls: string[] = [];
  const { host } = makeHost({
    fetch: async (url) => {
      seenUrls.push(String(url));
      return new Response("{}", { status: 200 });
    },
  });
  const server = createMlxServer({ healthPollMs: 0, warmupPollMs: 0, address: { host: "0.0.0.0", port: 9123 }, host });
  await server.start("m");
  assert.ok(seenUrls.some((u) => u.startsWith("http://127.0.0.1:9123/v1/")));
});

test("stop accepts a custom killWaitMs option", async () => {
  const sleeps: number[] = [];
  const { host } = makeHost({
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });
  const server = createMlxServer({ ...opts, host, killWaitMs: 5000 });
  await server.start("m");
  await server.stop({ killWaitMs: 1234 });
  assert.ok(sleeps.includes(1234), `expected 1234 in ${JSON.stringify(sleeps)}`);
});

test("createSystemHost sanitizes PYTHONPATH/PYTHONHOME and sets PYTHONUNBUFFERED/PYTHONNOUSERSITE", () => {
  const prev = { PYTHONPATH: process.env.PYTHONPATH, PYTHONHOME: process.env.PYTHONHOME };
  process.env.PYTHONPATH = "/evil";
  process.env.PYTHONHOME = "/evil-home";
  try {
    const sys = createSystemHost({
      command: process.execPath,
      buildArgs: () => [
        "-e",
        "process.stdout.write(JSON.stringify({ pp: process.env.PYTHONPATH ?? null, ph: process.env.PYTHONHOME ?? null, tc: process.env.TRANSFORMERS_CACHE ?? null, nu: process.env.PYTHONNOUSERSITE, ub: process.env.PYTHONUNBUFFERED }))",
      ],
    });
    const proc = sys.spawn("m", { host: "127.0.0.1", port: 8080 });
    return new Promise<void>((resolve, reject) => {
      let out = "";
      proc.stdout?.on("data", (d) => (out += d.toString()));
      proc.on("error", reject);
      proc.on("close", () => {
        const env = JSON.parse(out);
        assert.deepEqual(env, { pp: null, ph: null, tc: null, nu: "1", ub: "1" });
        resolve();
      });
    });
  } finally {
    if (prev.PYTHONPATH === undefined) delete process.env.PYTHONPATH;
    else process.env.PYTHONPATH = prev.PYTHONPATH;
    if (prev.PYTHONHOME === undefined) delete process.env.PYTHONHOME;
    else process.env.PYTHONHOME = prev.PYTHONHOME;
  }
});

test("buildServerArgs with engine v2 uses mlx_lm.server_v2", () => {
  assert.deepEqual(buildServerArgs("m", { host: "127.0.0.1", port: 8080 }, ["--kv-bits=4"], "v2"), [
    "-m",
    "mlx_lm.server_v2",
    "--model",
    "m",
    "--host",
    "127.0.0.1",
    "--port",
    "8080",
    "--kv-bits=4",
  ]);
});

test("createMlxServer.start passes 3 args to host.spawn by default and 4th arg only when engine or extraEnv is set", async () => {
  const spawnCalls: unknown[][] = [];
  const base = makeHost();
  const host: ServerHost = {
    ...base.host,
    spawn: (...args) => {
      spawnCalls.push(args);
      return base.host.spawn(args[0], args[1], args[2]);
    },
  };
  const server = createMlxServer({ ...opts, host });

  await server.start("m", undefined, {
    address: { host: "127.0.0.1", port: 8080 },
    baseUrl: "http://127.0.0.1:8080/v1",
    extraArgs: ["--flag"],
  });
  assert.equal(spawnCalls[0].length, 3);

  await server.start("m", undefined, {
    address: { host: "127.0.0.1", port: 8080 },
    baseUrl: "http://127.0.0.1:8080/v1",
    extraArgs: ["--flag"],
    engine: "v2",
    extraEnv: { MLX_ENABLE_INT8_QMM: "1" },
  });
  assert.equal(spawnCalls[1].length, 4);
  assert.deepEqual(spawnCalls[1][3], {
    engine: "v2",
    extraEnv: { MLX_ENABLE_INT8_QMM: "1" },
  });
});

test("createSystemHost uses launchOptions.engine when buildArgs is omitted and merges launchOptions.extraEnv", async () => {
  const sys = createSystemHost({
    command: process.execPath,
    env: { TEST_HOST_OVERRIDE: "from-options" },
    buildArgs: () => [
      "-e",
      "process.stdout.write(JSON.stringify({ qmm: process.env.MLX_ENABLE_INT8_QMM ?? null, ov: process.env.TEST_HOST_OVERRIDE ?? null }))",
    ],
  });
  const proc = sys.spawn("m", { host: "127.0.0.1", port: 8080 }, [], {
    engine: "v2",
    extraEnv: { MLX_ENABLE_INT8_QMM: "1", TEST_HOST_OVERRIDE: "from-launch" },
  });
  await new Promise<void>((resolve, reject) => {
    let out = "";
    proc.stdout?.on("data", (d) => (out += d.toString()));
    proc.on("error", reject);
    proc.on("close", () => {
      assert.deepEqual(JSON.parse(out), { qmm: "1", ov: "from-options" });
      resolve();
    });
  });

  // When buildArgs is not overridden, launchOptions.engine selects mlx_lm.server_v2 (verify via missing binary argv or script).
  const defaultSys = createSystemHost({ command: "/no/such/python-for-test" });
  const badProc = defaultSys.spawn("m", { host: "127.0.0.1", port: 8080 }, [], { engine: "v2" }) as { spawnargs?: string[] };
  assert.deepEqual(badProc.spawnargs?.slice(1), ["-m", "mlx_lm.server_v2", "--model", "m", "--host", "127.0.0.1", "--port", "8080"]);
  (badProc as unknown as ServerProcess).on("error", () => {});
});
