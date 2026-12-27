import test from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_SERVER_ENGINE, SERVER_ENGINES, engineOf } from "./engine.js";

test("engineOf defaults to v1 (mlx_lm.server)", () => {
  assert.equal(DEFAULT_SERVER_ENGINE, "v1");
  assert.deepEqual(SERVER_ENGINES, ["v1", "v2"]);
  const spec = engineOf();
  assert.equal(spec.id, "v1");
  assert.equal(spec.pythonModule, "mlx_lm.server");
  assert.deepEqual(spec.helpArgs, ["-m", "mlx_lm.server", "--help"]);
  assert.equal(spec.forwardsRequestAdapters, true);
  assert.deepEqual(
    spec.buildArgs("org/model", { host: "127.0.0.1", port: 8080 }, ["--temp=0.5"]),
    ["-m", "mlx_lm.server", "--model", "org/model", "--host", "127.0.0.1", "--port", "8080", "--temp=0.5"],
  );
  assert.equal(spec.pipSpec("latest", "mlx-lm>=0.24.0"), "mlx-lm>=0.24.0");
  assert.equal(spec.pipSpec("0.32.2", "mlx-lm>=0.24.0"), "mlx-lm==0.32.2");
  assert.match(spec.missingGuidance, /\/mlx-init/);
});

test("engineOf('v2') configures mlx_lm.server_v2, mlx-lm[server], and disables request adapter forwarding", () => {
  const spec = engineOf("v2");
  assert.equal(spec.id, "v2");
  assert.equal(spec.pythonModule, "mlx_lm.server_v2");
  assert.deepEqual(spec.helpArgs, ["-m", "mlx_lm.server_v2", "--help"]);
  assert.equal(spec.forwardsRequestAdapters, false);
  assert.deepEqual(
    spec.buildArgs("org/model", { host: "127.0.0.1", port: 8080 }, ["--cache-limit=1073741824"]),
    ["-m", "mlx_lm.server_v2", "--model", "org/model", "--host", "127.0.0.1", "--port", "8080", "--cache-limit=1073741824"],
  );
  assert.equal(spec.pipSpec("latest", "mlx-lm>=0.24.0"), "mlx-lm[server]>=0.24.0");
  assert.equal(spec.pipSpec("0.33.0", "mlx-lm>=0.24.0"), "mlx-lm[server]==0.33.0");
  assert.match(spec.missingGuidance, /mlx-lm\[server\]/);
  assert.match(spec.missingGuidance, /server\.engine/);
});

test("buildExtraEnv sets MLX_ENABLE_INT8_QMM=1 only when int8Qmm is true", () => {
  assert.deepEqual(engineOf("v1").buildExtraEnv(), {});
  assert.deepEqual(engineOf("v1").buildExtraEnv({ int8Qmm: false }), {});
  assert.deepEqual(engineOf("v1").buildExtraEnv({ int8Qmm: true }), { MLX_ENABLE_INT8_QMM: "1" });
  assert.deepEqual(engineOf("v2").buildExtraEnv({ int8Qmm: true }), { MLX_ENABLE_INT8_QMM: "1" });
});
