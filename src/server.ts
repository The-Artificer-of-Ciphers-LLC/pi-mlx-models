import { spawn } from "node:child_process";
import { DEFAULT_HOST, DEFAULT_PORT, HF_HOME, VENV_PYTHON, deriveBaseUrl } from "./config.js";
import { clipDiagnostic } from "./diagnostic.js";
import { engineOf, type ServerEngineId } from "./engine.js";
import { probePort, waitForPortFree } from "./port.js";

export type ServerEvent =
  | { type: "launched" }
  | { type: "starting" }
  | { type: "downloading"; done?: number; total?: number; progress?: number }
  | { type: "loading" }
  | { type: "warming" }
  | { type: "ready" }
  /** The current server process died on its own (not via stop() or a restart). */
  | { type: "exited"; code?: number | null; signal?: NodeJS.Signals | null; detail?: string };

export interface ServerProcess {
  stdout?: { on(event: "data", listener: (chunk: Buffer | string) => void): unknown } | null;
  stderr?: { on(event: "data", listener: (chunk: Buffer | string) => void): unknown } | null;
  on(event: "exit", listener: (code: number | null, signal?: NodeJS.Signals | null) => void): unknown;
  /** Fires after `exit` once stdio is fully read; the death diagnostics wait for it. */
  on(event: "close", listener: (code: number | null) => void): unknown;
  /**
   * ENOENT, EACCES and similar launch failures arrive only here (no `exit` follows), and an
   * unhandled `error` event is an uncaught exception in the host. Also fired for a failed kill.
   */
  on(event: "error", listener: (error: Error) => void): unknown;
  /** Undefined when the process could not be spawned. */
  readonly pid?: number;
  kill(signal?: NodeJS.Signals): unknown;
}

/** Where the server listens. Single-sourced from createMlxServer so the spawn and the probes agree. */
export interface ServerAddress {
  host: string;
  port: number;
}

/**
 * Everything one launch needs beyond the model: where it listens, the URL clients use, and the extra
 * server flags. Travels with the launch so nothing downstream reads a construction-time constant.
 */
export interface LaunchSpec {
  address: ServerAddress;
  baseUrl: string;
  /** Extra argv elements appended after the Phase 1 argv; each valued flag is one `--flag=value` element. */
  extraArgs: readonly string[];
  /** Optional adapter path sent in the warm-up chat completion body. */
  warmupAdapters?: string;
  /** Server engine (`"v1"` or `"v2"`). Defaults to `"v1"`. */
  engine?: ServerEngineId;
  /** Extra environment variables merged into the spawned server process environment. */
  extraEnv?: Readonly<Record<string, string>>;
}

/** The machine-facing seam: real child/fetch/timers in production, fakes in tests. */
export interface ServerHost {
  spawn(
    model: string,
    address: ServerAddress,
    extraArgs?: readonly string[],
    launchOptions?: { engine?: ServerEngineId; extraEnv?: Readonly<Record<string, string>> },
  ): ServerProcess;
  fetch: typeof fetch;
  sleep(ms: number): Promise<void>;
  /** True when something already holds host:port (a connect or an exclusive bind says so). */
  portInUse(host: string, port: number): Promise<boolean>;
}

export interface MlxServer {
  readonly running: boolean;
  /**
   * Start (or restart) the server on `model` and resolve once it answers a completion. Rejects if the process dies first.
   * `launch` carries this launch's address, base URL and extra flags; without it the construction-time address is used.
   */
  start(model: string, onEvent?: (event: ServerEvent) => void, launch?: LaunchSpec): Promise<void>;
  /** Stop the server. Resolves (never rejects) once the child has exited; SIGKILL follows SIGTERM after `killWaitMs`. */
  stop(options?: { killWaitMs?: number }): Promise<void>;
}

export interface SystemHostOptions {
  /** Executable to spawn. Defaults to the venv python. */
  command?: string;
  /** argv for the command. Defaults to the module-form `python -m mlx_lm.server` launch. */
  buildArgs?: (model: string, address: ServerAddress, extraArgs: readonly string[]) => string[];
  /** Extra environment, merged last so it wins over the defaults. */
  env?: NodeJS.ProcessEnv;
  /** Working directory of the child. Defaults to pi's own, i.e. unchanged. */
  cwd?: string;
}

/**
 * The module-form launch argv: the Phase 1 argv unchanged, then `extraArgs`. A launch that sets nothing
 * therefore has the exact argv it had before layered configuration existed.
 */
export function buildServerArgs(
  model: string,
  address: ServerAddress,
  extraArgs: readonly string[] = [],
  engine: ServerEngineId = "v1",
): string[] {
  return engineOf(engine).buildArgs(model, address, extraArgs);
}

function sanitizeServerEnv(base: NodeJS.ProcessEnv, overrides?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...base,
    PYTHONSAFEPATH: "1",
    PYTHONNOUSERSITE: "1",
    PYTHONUNBUFFERED: "1",
    HF_HOME,
    HF_HUB_DISABLE_TELEMETRY: "1",
  };
  delete env.PYTHONPATH;
  delete env.PYTHONHOME;
  return overrides ? { ...env, ...overrides } : env;
}

/** Kill a child's process group on POSIX when possible, falling back to direct signal delivery. */
export function killProcess(proc: ServerProcess, signal: NodeJS.Signals): void {
  if (process.platform !== "win32" && proc.pid !== undefined) {
    try {
      process.kill(-proc.pid, signal);
      return;
    } catch {
      // Fall back to proc.kill for fake ServerProcess instances or non-detached children.
    }
  }
  proc.kill(signal);
}

/** The real child/fetch/timer host. Tests point `command`/`buildArgs` at a stub process. */
export function createSystemHost(options: SystemHostOptions = {}): ServerHost {
  const command = options.command ?? VENV_PYTHON;
  return {
    spawn: (model, address, extraArgs = [], launchOptions) => {
      const args = options.buildArgs
        ? options.buildArgs(model, address, extraArgs)
        : engineOf(launchOptions?.engine).buildArgs(model, address, extraArgs);
      const envOverrides =
        launchOptions?.extraEnv || options.env ? { ...launchOptions?.extraEnv, ...options.env } : undefined;
      return spawn(command, args, {
        // PYTHONSAFEPATH keeps the working directory off sys.path, so a cloned project directory cannot
        // shadow mlx_lm with its own module (Python before 3.11 ignores the variable).
        env: sanitizeServerEnv(process.env, envOverrides),
        stdio: ["ignore", "pipe", "pipe"],
        detached: process.platform !== "win32",
        ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
      });
    },
    fetch: (input, init) => fetch(input, init),
    // Unref'd so a losing kill-wait race cannot hold pi open for the rest of its window.
    sleep: (ms) =>
      new Promise((r) => {
        setTimeout(r, ms).unref?.();
      }),
    portInUse: probePort,
  };
}

const systemHost = createSystemHost();

/** The ways to pick another port, nearest first: this launch, then the files, then the environment. */
const PORT_ADVICE = "set a different port with --port on /mlx-start, server.port in config.json, or PI_MLX_MODELS_PORT";
const PORT_ADVICE_SENTENCE = `S${PORT_ADVICE.slice(1)}`;

export function createMlxServer(
  options: {
    host?: ServerHost;
    address?: ServerAddress;
    baseUrl?: string;
    healthTimeoutMs?: number;
    warmupTimeoutMs?: number;
    /** Per-request bound for each /models poll, so a listener that never answers cannot stall the loop. */
    healthRequestTimeoutMs?: number;
    /** Per-request bound for the warm-up completion request (covers its body read). */
    warmupRequestTimeoutMs?: number;
    healthPollMs?: number;
    warmupPollMs?: number;
    killWaitMs?: number;
    /** How long stop() waits for the port to refuse connections once the child has exited. */
    portReleaseTimeoutMs?: number;
    portPollMs?: number;
  } = {},
): MlxServer {
  const host = options.host ?? systemHost;
  // Only the fallback for a start() without a LaunchSpec; every running process carries its own address and base URL.
  const defaultAddress = options.address ?? { host: DEFAULT_HOST, port: DEFAULT_PORT };
  const defaultBaseUrl = options.baseUrl ?? deriveBaseUrl(defaultAddress.host, defaultAddress.port);
  const healthTimeoutMs = options.healthTimeoutMs ?? 600_000;
  const warmupTimeoutMs = options.warmupTimeoutMs ?? 1_800_000;
  const healthRequestTimeoutMs = options.healthRequestTimeoutMs ?? 10_000;
  const warmupRequestTimeoutMs = options.warmupRequestTimeoutMs ?? 120_000;
  const healthPollMs = options.healthPollMs ?? 1200;
  const warmupPollMs = options.warmupPollMs ?? 1500;
  const killWaitMs = options.killWaitMs ?? 5000;
  const portReleaseTimeoutMs = options.portReleaseTimeoutMs ?? 10_000;
  const portPollMs = options.portPollMs ?? 200;

  type Current = {
    proc: ServerProcess;
    /** Where this process was launched to listen; stop, probes and messages use this, never a shared constant. */
    address: ServerAddress;
    /** The URL the health and warm-up requests of this process go to. */
    baseUrl: string;
    ready: boolean;
    exited: boolean;
    exitCode: number | null;
    exitSignal: NodeJS.Signals | null;
    stderrTail: string;
    /** Rolling tail of the child's stdout. Drained so the pipe never fills; only surfaced in diagnostics. */
    stdoutTail: string;
    onExit: Promise<void>;
    /** Resolves on `close`, when the child's stdio has been fully read (`exit` can fire first). */
    onClose: Promise<void>;
    abort: AbortController;
    cleanupParentExit: () => void;
    /** Set when stderr reported an address-in-use bind failure; the process is then being terminated. */
    fatal?: string;
  };
  let current: Current | null = null;

  /**
   * mlx_lm.server stays alive after it fails to bind (the OSError ends the main thread but a
   * non-daemon worker thread keeps the interpreter running), so liveness alone cannot catch a
   * bind conflict. The message is matched against the rolling stderr tail so a split line is caught.
   */
  const BIND_FAILURE = /Address already in use|Errno (?:48|98)\b/;

  /** The child died on its own; the message is built after the stdio drain so it carries the final output. */
  class ProcessDied extends Error {}

  const describeDeath = (c: Current) => {
    const stderr = clipDiagnostic(c.stderrTail, 400);
    const stdout = clipDiagnostic(c.stdoutTail, 200);
    const why = c.exitCode !== null ? `code ${c.exitCode}` : c.exitSignal !== null ? `signal ${c.exitSignal}` : "code unknown";
    return `MLX server exited (${why})${stderr ? `: ${stderr}` : ""}${stdout ? ` | stdout: ${stdout}` : ""}`;
  };

  /** Throws when `c` failed to bind, died, or was replaced/stopped while a start was waiting on it. */
  const assertAlive = (c: Current) => {
    if (c.fatal) throw new Error(c.fatal);
    if (c.exited) throw new ProcessDied(describeDeath(c));
    if (current !== c) throw new Error("MLX server start was cancelled");
  };

  const parseStderr = (text: string, emit: (event: ServerEvent) => void) => {
    const fetchMatch = text.match(/Fetching\s+(\d+)\s+files?:\s+(\d+)%.*?(\d+)\/(\d+)/);
    if (fetchMatch) {
      emit({ type: "downloading", progress: Number(fetchMatch[2]) / 100, done: Number(fetchMatch[3]), total: Number(fetchMatch[4]) });
    } else if (text.includes("Fetching") || text.includes("Downloading")) {
      emit({ type: "downloading" });
    } else if (text.toLowerCase().includes("starting") || text.includes("httpd")) {
      emit({ type: "starting" });
    }
  };

  /** Bounded drain on 2xx responses so undici does not RST sockets on Python http.server. */
  const drainResponse = async (res: Response, maxBytes = 8192): Promise<void> => {
    if (!res.body) return;
    const reader = res.body.getReader();
    let read = 0;
    try {
      while (read < maxBytes) {
        const { done, value } = await reader.read();
        if (done) break;
        read += value.byteLength;
      }
      if (read >= maxBytes) await reader.cancel().catch(() => {});
    } catch {
      // ignore drain errors
    } finally {
      reader.releaseLock();
    }
  };

  /** Bounded error body read (up to 8 KiB) before clipping for diagnostics. */
  const readErrorBody = async (res: Response, maxBytes = 8192): Promise<string> => {
    if (!res.body) return res.text().catch(() => "");
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (total < maxBytes) {
        const { done, value } = await reader.read();
        if (done) break;
        const remaining = maxBytes - total;
        if (value.byteLength > remaining) {
          chunks.push(value.subarray(0, remaining));
          total += remaining;
          await reader.cancel().catch(() => {});
          break;
        }
        chunks.push(value);
        total += value.byteLength;
      }
    } catch {
      // return what we have so far
    } finally {
      reader.releaseLock();
    }
    return Buffer.concat(chunks, total).toString("utf8");
  };

  const sleepAbortable = async (ms: number, signal: AbortSignal): Promise<void> => {
    if (signal.aborted) return;
    let onAbort!: () => void;
    const aborted = new Promise<void>((resolve) => {
      onAbort = () => resolve();
      signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      await Promise.race([host.sleep(ms), aborted]);
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  };

  const raceWithTimeout = async (promise: Promise<void>, ms: number): Promise<void> => {
    if (options.host) {
      await Promise.race([promise, host.sleep(ms)]);
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        promise,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, ms);
          timer.unref?.();
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };

  async function waitForServer(c: Current) {
    const start = Date.now();
    while (Date.now() - start < healthTimeoutMs) {
      assertAlive(c);
      let ok = false;
      try {
        const signal = AbortSignal.any([c.abort.signal, AbortSignal.timeout(healthRequestTimeoutMs)]);
        const res = await host.fetch(`${c.baseUrl}/models`, { signal });
        ok = res.ok;
        await drainResponse(res);
      } catch {
        // retry
      }
      // A response only counts while the process we spawned is still alive: an old listener
      // on the port can keep answering after the new process died (D-06).
      assertAlive(c);
      if (ok) return;
      await sleepAbortable(healthPollMs, c.abort.signal);
    }
    assertAlive(c);
    throw new Error("Local MLX server did not become healthy in time");
  }

  async function waitForInferenceReady(c: Current, model: string, warmupAdapters?: string) {
    const start = Date.now();
    const payload: Record<string, unknown> = {
      model,
      messages: [{ role: "user", content: "Reply with: ok" }],
      max_tokens: 2,
      stream: false,
      temperature: 0,
    };
    if (warmupAdapters !== undefined) payload.adapters = warmupAdapters;
    const bodyJson = JSON.stringify(payload);

    while (Date.now() - start < warmupTimeoutMs) {
      assertAlive(c);
      let res: Response | undefined;
      try {
        const signal = AbortSignal.any([c.abort.signal, AbortSignal.timeout(warmupRequestTimeoutMs)]);
        res = await host.fetch(`${c.baseUrl}/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: bodyJson,
          signal,
        });
      } catch {
        // Network error, refused connection or timeout: still loading/downloading, poll again.
      }
      assertAlive(c); // same rule as the health check: never ready on a dead process's say-so
      if (res) {
        if (res.ok) {
          await drainResponse(res);
          assertAlive(c);
          return;
        }
        if (res.status === 503) {
          await drainResponse(res);
          assertAlive(c);
          await sleepAbortable(warmupPollMs, c.abort.signal);
          continue;
        }
        // Any other HTTP error is the server's final answer about this request (D-11): show it, do not retry.
        const body = await readErrorBody(res);
        const detail = clipDiagnostic(body, 400, "start");
        throw new Error(`Warm-up request failed (HTTP ${res.status})${detail ? `: ${detail}` : ""}`);
      }
      await sleepAbortable(warmupPollMs, c.abort.signal);
    }
    assertAlive(c);
    throw new Error("Model did not become inference-ready in time");
  }

  /** Wait up to `waitMs` for a SIGTERMed child to exit; if it does not, SIGKILL it and wait once more. */
  const awaitExit = async (c: Current, waitMs = killWaitMs): Promise<void> => {
    await raceWithTimeout(c.onExit, waitMs);
    if (c.exited) return;
    killProcess(c.proc, "SIGKILL");
    await raceWithTimeout(c.onExit, waitMs);
  };

  /**
   * SIGTERM, then SIGKILL after `waitMs`, each followed by a bounded wait for the exit
   * event; once the child is gone, a bounded wait for the port to refuse connections. Never rejects.
   */
  const terminate = async (c: Current, waitMs = killWaitMs): Promise<void> => {
    c.abort.abort();
    if (!c.exited) {
      killProcess(c.proc, "SIGTERM");
      await awaitExit(c, waitMs);
    }
    c.cleanupParentExit();
    // A child that survived SIGKILL still holds the port; there is nothing more to wait for.
    if (!c.exited) return;
    await waitForPortFree({
      host: c.address.host,
      port: c.address.port,
      probe: host.portInUse,
      sleep: host.sleep,
      timeoutMs: portReleaseTimeoutMs,
      pollMs: portPollMs,
    });
  };

  /** Bumped by every stop(), so a start still waiting on a probe can tell it was cancelled. */
  let generation = 0;

  /** The in-flight stop, so a start (or a second stop) issued mid-stop waits for the same process to be gone. */
  let pendingStop: Promise<void> | null = null;

  const stop = (stopOptions?: { killWaitMs?: number }): Promise<void> => {
    const c = current;
    // Clear synchronously: a start that is still waiting on `c` must see "cancelled" right away.
    current = null;
    generation += 1;
    if (!c) return pendingStop ?? Promise.resolve();
    const stopping: Promise<void> = terminate(c, stopOptions?.killWaitMs ?? killWaitMs).finally(() => {
      if (pendingStop === stopping) pendingStop = null;
    });
    pendingStop = stopping;
    return stopping;
  };

  return {
    get running() {
      return current != null && !current.exited;
    },
    stop,
    async start(model, onEvent, launch) {
      const emit = onEvent ?? (() => {});
      const address = launch?.address ?? defaultAddress;
      const baseUrl = launch?.baseUrl ?? defaultBaseUrl;
      const extraArgs = launch?.extraArgs ?? [];

      // Never spawn while the old process might still hold the port (D-05).
      const hadPrevious = current !== null || pendingStop !== null;
      const stopped = stop();
      // Captured before waiting on the teardown, so a stop() issued meanwhile cancels this start.
      const myGeneration = generation;
      if (hadPrevious) {
        await stopped;
        if (generation !== myGeneration) throw new Error("MLX server start was cancelled");
      }

      // Ownership check (D-04): refuse an occupied port before anything is spawned.
      const inUse = await host.portInUse(address.host, address.port);
      if (generation !== myGeneration) throw new Error("MLX server start was cancelled");
      if (inUse) {
        throw new Error(
          hadPrevious
            ? `Port ${address.port} is still in use after stopping the previous MLX server. Retry in a moment, or ${PORT_ADVICE}.`
            : `Port ${address.port} on ${address.host} is already in use by another process. ${PORT_ADVICE_SENTENCE}, or find what holds it with: lsof -nP -iTCP:${address.port} -sTCP:LISTEN`,
        );
      }

      const spawnOptions = {
        ...(launch?.engine ? { engine: launch.engine } : {}),
        ...(launch?.extraEnv ? { extraEnv: launch.extraEnv } : {}),
      };
      const proc =
        Object.keys(spawnOptions).length > 0
          ? host.spawn(model, address, extraArgs, spawnOptions)
          : host.spawn(model, address, extraArgs);
      let resolveExit!: () => void;
      let resolveClose!: () => void;
      const onParentExit = () => {
        if (c.exited) return;
        try {
          killProcess(proc, "SIGKILL");
        } catch {
          // Best-effort cleanup on abnormal parent exit.
        }
      };
      if (proc.pid !== undefined) process.once("exit", onParentExit);
      const c: Current = {
        proc,
        address,
        baseUrl,
        ready: false,
        exited: false,
        exitCode: null,
        exitSignal: null,
        stderrTail: "",
        stdoutTail: "",
        onExit: new Promise<void>((r) => (resolveExit = r)),
        onClose: new Promise<void>((r) => (resolveClose = r)),
        abort: new AbortController(),
        cleanupParentExit: () => process.off("exit", onParentExit),
      };
      current = c;

      // Always drain stdout: a child that fills an unread pipe blocks forever (REL-01). Only a
      // bounded tail is kept, never parsed and never forwarded.
      proc.stdout?.on("data", (chunk) => {
        c.stdoutTail = (c.stdoutTail + chunk.toString()).slice(-800);
      });

      proc.stderr?.on("data", (chunk) => {
        const text = chunk.toString();
        c.stderrTail = (c.stderrTail + text).slice(-800);
        if (!c.ready && current === c) {
          if (!c.fatal && BIND_FAILURE.test(c.stderrTail)) {
            // The message deliberately omits the raw stderr text.
            c.fatal = `Port ${address.port} on ${address.host} is already in use, so the MLX server could not bind it. ${PORT_ADVICE_SENTENCE}.`;
            c.abort.abort();
            killProcess(c.proc, "SIGTERM");
          }
          parseStderr(text, emit);
        }
      });
      proc.on("exit", (code, signal = null) => {
        c.exited = true;
        c.exitCode = code;
        c.exitSignal = signal ?? null;
        c.abort.abort();
        c.cleanupParentExit();
        resolveExit();
        // A replaced or stopped process must not clobber its successor.
        if (current === c) {
          current = null;
          if (!c.fatal) {
            if (c.ready) {
              void raceWithTimeout(c.onClose, 500).then(() => {
                emit({ type: "exited", code, signal: c.exitSignal, detail: describeDeath(c) });
              });
            } else {
              emit({ type: "exited", code, signal: c.exitSignal, detail: describeDeath(c) });
            }
          }
        }
      });

      proc.on("close", () => resolveClose());

      proc.on("error", (error) => {
        // An error on a process that did start (a failed kill) leaves it alive; teardown still escalates to SIGKILL.
        if (proc.pid !== undefined) return;
        // Nothing was launched, so no `exit` will follow: record why and release everything waiting on one.
        c.fatal ??= `Could not launch the MLX server: ${clipDiagnostic(error.message, 400)}`;
        c.exited = true;
        c.abort.abort();
        c.cleanupParentExit();
        resolveExit();
        resolveClose();
      });

      // A process that could not be spawned has no pid: its failure arrives through `error` and the wait
      // below reports it against the launch step, so it must not first be announced as started.
      if (proc.pid !== undefined) emit({ type: "launched" });
      try {
        await waitForServer(c);
        emit({ type: "loading" });
        emit({ type: "warming" });
        await waitForInferenceReady(c, model, launch?.warmupAdapters);
        c.ready = true;
        emit({ type: "ready" });
      } catch (error) {
        if (error instanceof ProcessDied) {
          // `exit` can precede the last stdout/stderr chunks; wait for `close` (bounded) before describing the death.
          await raceWithTimeout(c.onClose, killWaitMs);
          throw new Error(describeDeath(c));
        }
        // A bind failure leaves the real server alive; make sure it is gone (and has said so) before reporting.
        if (c.fatal) {
          if (!c.exited) await awaitExit(c);
          c.cleanupParentExit();
          if (current === c) current = null;
        } else if (current === c) {
          // Any other failure (fatal warm-up status, health or warm-up timeout) must not leave the
          // child this start spawned running. When `current !== c`, a stop() or a newer start already
          // owns the teardown and must not be interfered with.
          await stop();
        }
        throw error;
      }
    },
  };
}
