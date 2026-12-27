/**
 * Deep seam for the two MLX server engines: v1 (`mlx_lm.server`) and v2 (`mlx_lm.server_v2`).
 * Concentrates module names, pip install extras, `--help` probe arguments, adapter forwarding,
 * hardware environment toggles, and missing-engine guidance in one place.
 */

export type ServerEngineId = "v1" | "v2";

export const SERVER_ENGINES: readonly ServerEngineId[] = ["v1", "v2"];
export const DEFAULT_SERVER_ENGINE: ServerEngineId = "v1";

export interface EngineAddress {
  host: string;
  port: number;
}

export interface ServerEngineSpec {
  readonly id: ServerEngineId;
  readonly pythonModule: "mlx_lm.server" | "mlx_lm.server_v2";
  readonly helpArgs: readonly string[];
  readonly forwardsRequestAdapters: boolean;
  pipSpec(version: string, floor: string): string;
  buildArgs(model: string, address: EngineAddress, extraArgs?: readonly string[]): string[];
  buildExtraEnv(options?: { int8Qmm?: boolean }): Record<string, string>;
  readonly missingGuidance: string;
}

const buildExtraEnv = (options?: { int8Qmm?: boolean }): Record<string, string> =>
  options?.int8Qmm === true ? { MLX_ENABLE_INT8_QMM: "1" } : {};

const V1_SPEC: ServerEngineSpec = {
  id: "v1",
  pythonModule: "mlx_lm.server",
  helpArgs: ["-m", "mlx_lm.server", "--help"],
  forwardsRequestAdapters: true,
  pipSpec: (version, floor) => (version === "latest" ? floor : `mlx-lm==${version}`),
  buildArgs: (model, address, extraArgs = []) => [
    "-m",
    "mlx_lm.server",
    "--model",
    model,
    "--host",
    address.host,
    "--port",
    String(address.port),
    ...extraArgs,
  ],
  buildExtraEnv,
  missingGuidance: "mlx_lm.server is not available in the virtual environment; run /mlx-init.",
};

const V2_SPEC: ServerEngineSpec = {
  id: "v2",
  pythonModule: "mlx_lm.server_v2",
  helpArgs: ["-m", "mlx_lm.server_v2", "--help"],
  forwardsRequestAdapters: false,
  pipSpec: (version, floor) =>
    version === "latest" ? floor.replace(/^mlx-lm/, "mlx-lm[server]") : `mlx-lm[server]==${version}`,
  buildArgs: (model, address, extraArgs = []) => [
    "-m",
    "mlx_lm.server_v2",
    "--model",
    model,
    "--host",
    address.host,
    "--port",
    String(address.port),
    ...extraArgs,
  ],
  buildExtraEnv,
  missingGuidance:
    'mlx_lm.server_v2 is not available in the installed mlx-lm. Upgrade to an mlx-lm release with server_v2 and run /mlx-init (which installs mlx-lm[server]), or set server.engine to "v1".',
};

const ENGINES: Record<ServerEngineId, ServerEngineSpec> = {
  v1: V1_SPEC,
  v2: V2_SPEC,
};

/** Resolve the server engine adapter for `id`, defaulting to v1 (`mlx_lm.server`). */
export function engineOf(id: ServerEngineId = DEFAULT_SERVER_ENGINE): ServerEngineSpec {
  return ENGINES[id];
}
