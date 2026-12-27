import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ConfigScope,
  type ConfigTree,
  confirmationFor,
  convertInput,
  createProfile,
  defaultProfileOf,
  deleteModelEntry,
  deleteProfile,
  editConfig,
  editableKeys,
  getAt,
  isPlausibleModelKey,
  modelEntrySummary,
  modelKeys,
  profileNames,
  renderConfig,
  segmentsFor,
  setAt,
  setDefaultProfile,
  unsetAt,
  validateModelKey,
  validateProfileName,
} from "./configedit.js";
import { MODEL_PRESETS, resolveModel } from "./presets.js";
import { MAX_FILE_BYTES, PROFILE_NAME_SHORT_RULE, SETTINGS, type SettingDef, buildLaunch, prepareSettings, readLayerFile, toLaunchSpec } from "./settings.js";

/** A fresh directory under the system temp directory, removed when the test ends. */
function tempDir(t: { after(fn: () => void): void }): string {
  const dir = mkdtempSync(join(tmpdir(), "pi-mlx-configedit-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const pretty = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;

/** The effective settings of a real file, through the same reader and validation a launch uses. */
function resolved(path: string) {
  const file = readLayerFile(path);
  return prepareSettings({ global: file, env: {} });
}

test("editConfig creates: with no file the first edit writes the key and creates the directory", (t) => {
  const dir = tempDir(t);
  const path = join(dir, "data", "config.json");
  const outcome = editConfig(path, (draft) => setAt(draft, ["server", "port"], 8081));
  assert.deepEqual(outcome, { ok: true, created: true, changed: true });
  assert.equal(readFileSync(path, "utf8"), pretty({ server: { port: 8081 } }));
  const result = resolved(path);
  assert.equal(result.ok, true);
  if (result.ok) assert.equal(result.prepared.address.port, 8081);
});

test("editConfig keeps the rest: the other keys and the order of the keys stay as they were", (t) => {
  const dir = tempDir(t);
  const path = join(dir, "config.json");
  writeFileSync(path, pretty({ server: { port: 8080, logLevel: "INFO" }, defaultModel: "qwen3_4b" }));
  const outcome = editConfig(path, (draft) => setAt(draft, ["server", "port"], 8081));
  assert.deepEqual(outcome, { ok: true, created: false, changed: true });
  assert.equal(readFileSync(path, "utf8"), pretty({ server: { port: 8081, logLevel: "INFO" }, defaultModel: "qwen3_4b" }));
});

test("editConfig refuses an invalid result with the problem line a hand edit shows, and writes nothing", (t) => {
  const dir = tempDir(t);
  const path = join(dir, "config.json");
  const before = pretty({ server: { port: 8080 } });
  writeFileSync(path, before);
  const outcome = editConfig(path, (draft) => setAt(draft, ["server", "port"], 70000));
  assert.equal(outcome.ok, false);
  if (outcome.ok) return;
  assert.equal(outcome.kind, "invalid");
  assert.match(outcome.message, /server\.port \(global config\.json\)/);
  assert.match(outcome.message, /may already have been in the file/);
  assert.equal(readFileSync(path, "utf8"), before);
});

test("editConfig refuses an unreadable file: it names the file, says it was not changed and leaves it as it was", (t) => {
  const dir = tempDir(t);
  const path = join(dir, "config.json");
  const before = "{ this is not json";
  writeFileSync(path, before);
  const outcome = editConfig(path, (draft) => setAt(draft, ["server", "port"], 8081));
  assert.equal(outcome.ok, false);
  if (outcome.ok) return;
  assert.equal(outcome.kind, "unreadable");
  assert.ok(outcome.message.includes(path), outcome.message);
  assert.match(outcome.message, /it was not changed/);
  assert.equal(readFileSync(path, "utf8"), before);
});

test("editConfig no change: a value the file already holds writes nothing, whatever the file's formatting", (t) => {
  const dir = tempDir(t);
  const path = join(dir, "config.json");
  const before = '{\n    "server": {\n        "port": 8080\n    }\n}';
  writeFileSync(path, before);
  const inode = statSync(path).ino;
  const outcome = editConfig(path, (draft) => setAt(draft, ["server", "port"], 8080));
  assert.deepEqual(outcome, { ok: true, created: false, changed: false });
  assert.equal(readFileSync(path, "utf8"), before);
  assert.equal(statSync(path).ino, inode);
});

test("editConfig no change: removing a key from a file that does not exist creates no file", (t) => {
  const dir = tempDir(t);
  const path = join(dir, "data", "config.json");
  const outcome = editConfig(path, (draft) => unsetAt(draft, ["server", "port"]));
  assert.deepEqual(outcome, { ok: true, created: false, changed: false });
  assert.throws(() => statSync(join(dir, "data")), /ENOENT/);
});

test("editConfig removes a key: unsetAt through an edit leaves the other keys", (t) => {
  const dir = tempDir(t);
  const path = join(dir, "config.json");
  writeFileSync(path, pretty({ server: { port: 8080, logLevel: "INFO" } }));
  const outcome = editConfig(path, (draft) => unsetAt(draft, ["server", "port"]));
  assert.deepEqual(outcome, { ok: true, created: false, changed: true });
  assert.equal(readFileSync(path, "utf8"), pretty({ server: { logLevel: "INFO" } }));
});

test("setAt does not change its input and shares no object with it", () => {
  const input: ConfigTree = { server: { port: 8080 }, list: [1, 2] };
  const snapshot = JSON.stringify(input);
  const out = setAt(input, ["server", "port"], 9);
  assert.equal(JSON.stringify(input), snapshot);
  assert.equal(JSON.stringify(out), JSON.stringify({ server: { port: 9 }, list: [1, 2] }));
  assert.notEqual(out.server, input.server);
  assert.notEqual(out.list, input.list);
  const added = setAt({}, ["a", "b", "c"], true);
  assert.equal(JSON.stringify(added), '{"a":{"b":{"c":true}}}');
});

test("unsetAt of a missing path is a no-op that still returns a copy", () => {
  const input: ConfigTree = { server: { port: 8080 } };
  const out = unsetAt(input, ["server", "logLevel"]);
  assert.equal(JSON.stringify(out), JSON.stringify(input));
  assert.notEqual(out, input);
  assert.equal(JSON.stringify(unsetAt(input, ["nope", "deeper"])), JSON.stringify(input));
  assert.equal(JSON.stringify(unsetAt(input, ["server", "port", "x"])), JSON.stringify(input));
});

test("getAt returns undefined for a missing path and never reads a prototype property", () => {
  const tree: ConfigTree = { server: { port: 8080 }, scalar: 5 };
  assert.equal(getAt(tree, ["server", "port"]), 8080);
  assert.equal(getAt(tree, ["server", "host"]), undefined);
  assert.equal(getAt(tree, ["scalar", "x"]), undefined);
  assert.equal(getAt(tree, ["toString"]), undefined);
  assert.equal(getAt(tree, ["server", "constructor"]), undefined);
  assert.equal(getAt(tree, ["__proto__"]), undefined);
  assert.equal(getAt({}, ["a", "b"]), undefined);
});

/** The table row for a dotted path; a missing row fails the test loudly. */
function rowOf(path: string): SettingDef {
  const row = SETTINGS.find((candidate) => candidate.path === path);
  assert.ok(row, `no SETTINGS row ${path}`);
  return row;
}

/** Spelled out here, not imported, so changing the sentence is a deliberate edit of both places. */
const SAFE_CHOICE_NOTE = "Yes allows this. No or Esc cancels. Check which option is highlighted before pressing Enter.";

const SCOPES: readonly ConfigScope[] = ["global", "modelBlock", "modelEntry", "profile"];
const LIMITS = "model.limits.";

const pathsOf = (scope: ConfigScope): string[] => editableKeys(scope).map((key) => key.path);

test("editableKeys global: exactly the rows that are not per-model, taken from the table", () => {
  assert.deepEqual(
    pathsOf("global"),
    SETTINGS.filter((row) => row.perModel !== true).map((row) => row.path),
  );
  for (const wanted of ["server.port", "server.host", "baseUrl", "defaultModel", "mlxLm.pipIndex", "provider.listAllModels", "autoStart"]) {
    assert.ok(pathsOf("global").includes(wanted), wanted);
  }
  assert.equal(pathsOf("global").some((path) => path.startsWith("model.")), false);
});

test("editableKeys model scopes: modelBlock, modelEntry, and profile all include every per-model row including limits", () => {
  const perModel = SETTINGS.filter((row) => row.perModel === true);
  assert.deepEqual(pathsOf("modelBlock"), perModel.map((row) => row.path));
  assert.deepEqual(pathsOf("modelEntry"), perModel.map((row) => row.path));
  assert.deepEqual(pathsOf("profile"), perModel.map((row) => row.path));
  assert.deepEqual(
    pathsOf("profile").filter((path) => path.startsWith(LIMITS)),
    ["model.limits.contextWindow", "model.limits.maxTokens", "model.limits.reasoning", "model.limits.input"],
  );
  assert.equal(pathsOf("modelBlock").includes("model.limits.contextWindow"), true);
  assert.equal(pathsOf("modelEntry").includes("model.limits.contextWindow"), true);
  assert.equal(pathsOf("profile").includes("model.limits.contextWindow"), true);
  assert.equal(pathsOf("profile").includes("server.port"), false);
});

test("editableKeys covers the table: every row is in some scope and no scope lists a row twice", () => {
  const offered = new Set(SCOPES.flatMap(pathsOf));
  for (const row of SETTINGS) assert.ok(offered.has(row.path), `${row.path} is not editable anywhere`);
  for (const scope of SCOPES) {
    const paths = pathsOf(scope);
    assert.equal(new Set(paths).size, paths.length, scope);
  }
});

test("editableKeys labels: the row path where the file has it, the name inside the entry or profile otherwise", () => {
  const label = (scope: ConfigScope, path: string) => editableKeys(scope).find((key) => key.path === path)?.label;
  assert.equal(label("global", "server.port"), "server.port");
  assert.equal(label("modelBlock", "model.sampling.temperature"), "model.sampling.temperature");
  assert.equal(label("modelEntry", "model.sampling.temperature"), "sampling.temperature");
  assert.equal(label("profile", "model.limits.contextWindow"), "limits.contextWindow");
});

/** A text each kind of row accepts somewhere in the table; the first one a row takes is its sample. */
const SAMPLES = ["5", "64", "0.5", "true", "INFO", "v2", "latest", "localhost", "http://localhost:8080/v1", "https://pypi.org/simple", '{"a":1}', "text,image", "a,b", "###", "/tmp/example.json", "org/model"];

test("editableKeys offers only keys the file reader accepts: a sample value for every key of every scope passes the whole-file validation", (t) => {
  const dir = tempDir(t);
  for (const scope of SCOPES) {
    for (const key of editableKeys(scope)) {
      const value = SAMPLES.map((text) => convertInput(key.row, text)).find((result) => result.ok);
      assert.ok(value?.ok, `no sample text for ${key.path}; add one to SAMPLES`);
      const path = join(dir, `${scope}-${key.path}.json`);
      const segments = segmentsFor(scope, key.row, { model: "org/model", profile: "fast" });
      const outcome = editConfig(path, (draft) => setAt(draft, segments, value.value));
      assert.deepEqual(outcome, { ok: true, created: true, changed: true }, `${scope} ${key.path}: ${JSON.stringify(outcome)}`);
    }
  }
});

test("segmentsFor: where each scope writes a row", () => {
  const target = { model: "org/model", profile: "fast" };
  const temperature = rowOf("model.sampling.temperature");
  assert.deepEqual(segmentsFor("modelBlock", temperature), ["model", "sampling", "temperature"]);
  assert.deepEqual(segmentsFor("modelEntry", temperature, target), ["models", "org/model", "sampling", "temperature"]);
  assert.deepEqual(segmentsFor("profile", temperature, target), ["models", "org/model", "profiles", "fast", "sampling", "temperature"]);
  assert.deepEqual(segmentsFor("profile", rowOf("model.limits.contextWindow"), target), ["models", "org/model", "profiles", "fast", "limits", "contextWindow"]);
  assert.deepEqual(segmentsFor("global", rowOf("server.port")), ["server", "port"]);
  assert.deepEqual(segmentsFor("global", rowOf("autoStart")), ["autoStart"]);
  assert.deepEqual(segmentsFor("modelEntry", rowOf("model.adapterPath"), target), ["models", "org/model", "adapterPath"]);
  assert.deepEqual(segmentsFor("modelBlock", rowOf("model.adapterPath")), ["model", "adapterPath"]);
});

/** A tree with one model entry that holds options, two profiles and a default profile. */
const entryTree = (): ConfigTree => ({
  server: { port: 8080 },
  models: {
    "org/a": { adapterPath: "/x", defaultProfile: "fast", profiles: { fast: { sampling: { temperature: 0.2 } }, slow: {} } },
    "org/b": { profiles: { fast: {} } },
  },
});

test("createProfile: adds an empty profile and leaves the input, the other keys and an existing profile alone", () => {
  const tree = entryTree();
  const before = JSON.stringify(tree);
  const made = createProfile(tree, "org/a", "new");
  assert.equal(JSON.stringify(tree), before);
  assert.deepEqual(plain(getAt(made, ["models", "org/a", "profiles", "new"])), {});
  assert.deepEqual(profileNames(made, "org/a"), ["fast", "new", "slow"]);
  assert.deepEqual(plain(getAt(made, ["models", "org/a", "profiles", "fast"])), { sampling: { temperature: 0.2 } });
  assert.deepEqual(plain(getAt(createProfile(tree, "org/new", "p"), ["models", "org/new", "profiles", "p"])), {});
});

test("deleteProfile: removes the profile, and clears defaultProfile only when it named that profile", () => {
  const tree = entryTree();
  const gone = deleteProfile(tree, "org/a", "fast");
  assert.deepEqual(profileNames(gone, "org/a"), ["slow"]);
  assert.equal(defaultProfileOf(gone, "org/a"), undefined);
  assert.equal(getAt(gone, ["models", "org/a", "adapterPath"]), "/x");
  const other = deleteProfile(tree, "org/a", "slow");
  assert.deepEqual(profileNames(other, "org/a"), ["fast"]);
  assert.equal(defaultProfileOf(other, "org/a"), "fast");
  assert.deepEqual(profileNames(gone, "org/b"), ["fast"]);
  assert.equal(JSON.stringify(deleteProfile(tree, "org/a", "missing")), JSON.stringify(tree));
});

test("setDefaultProfile: sets the name, or clears it with undefined", () => {
  const tree = entryTree();
  assert.equal(defaultProfileOf(setDefaultProfile(tree, "org/a", "slow"), "org/a"), "slow");
  assert.equal(defaultProfileOf(setDefaultProfile(tree, "org/a", undefined), "org/a"), undefined);
  assert.equal(defaultProfileOf(tree, "org/b"), undefined);
});

test("deleteModelEntry: removes one entry and nothing else", () => {
  const tree = entryTree();
  const gone = deleteModelEntry(tree, "org/a");
  assert.deepEqual(modelKeys(gone), ["org/b"]);
  assert.deepEqual(getAt(gone, ["server", "port"]), 8080);
  assert.deepEqual(modelKeys(tree), ["org/a", "org/b"]);
});

/** The converted value of a text the row accepts. */
function converted(path: string, text: string): unknown {
  const result = convertInput(rowOf(path), text);
  assert.ok(result.ok, `${path} ${JSON.stringify(text)}: ${result.ok ? "" : result.message}`);
  return result.value;
}

const rejected = (path: string, text: string): string => {
  const result = convertInput(rowOf(path), text);
  assert.equal(result.ok, false, `${path} ${JSON.stringify(text)} should be refused`);
  return result.ok ? "" : result.message;
};

test("convertInput integer and number: plain digits and plain numbers only", () => {
  assert.equal(converted("server.port", "8081"), 8081);
  assert.equal(converted("server.port", " 12 "), 12);
  assert.equal(converted("model.sampling.seed", "-7"), -7);
  rejected("server.port", "8081.5");
  rejected("server.port", "abc");
  rejected("server.port", "");
  assert.equal(converted("model.sampling.temperature", "0.7"), 0.7);
  assert.equal(converted("model.sampling.temperature", ".5"), 0.5);
  rejected("model.sampling.temperature", "NaN");
  rejected("model.sampling.temperature", "0x10");
  rejected("model.sampling.temperature", "");
});

test("convertInput bool, string, path and enum: exact booleans, trimmed non-empty text", () => {
  assert.equal(converted("server.trustRemoteCode", "true"), true);
  assert.equal(converted("server.trustRemoteCode", " false "), false);
  rejected("server.trustRemoteCode", "yes");
  rejected("server.trustRemoteCode", "True");
  assert.equal(converted("defaultModel", "  org/model  "), "org/model");
  assert.equal(converted("model.adapterPath", " /tmp/adapter "), "/tmp/adapter");
  assert.equal(converted("server.logLevel", "DEBUG"), "DEBUG");
  rejected("defaultModel", "   ");
  rejected("server.logLevel", "loud");
});

test("convertInput list: comma entries or a JSON array, and a single string for stop sequences", () => {
  assert.deepEqual(converted("server.allowedOrigins", "http://a,http://b"), ["http://a", "http://b"]);
  assert.deepEqual(converted("server.allowedOrigins", " http://a , http://b "), ["http://a", "http://b"]);
  assert.deepEqual(converted("server.allowedOrigins", '["http://a"]'), ["http://a"]);
  rejected("server.allowedOrigins", "http://a,,http://b");
  rejected("server.allowedOrigins", "http://a,");
  rejected("server.allowedOrigins", "[not json");
  assert.equal(converted("model.sampling.stop", "###"), "###");
  assert.deepEqual(converted("model.sampling.stop", '["a","b"]'), ["a", "b"]);
  assert.deepEqual(converted("model.limits.input", "text,image"), ["text", "image"]);
  rejected("model.limits.input", "image");
});

test("convertInput jsonObject: a JSON object converts, anything else is refused", () => {
  assert.deepEqual(converted("model.chatTemplateArgs", '{"enable_thinking":false}'), { enable_thinking: false });
  rejected("model.chatTemplateArgs", "[1]");
  rejected("model.chatTemplateArgs", "{broken");
  rejected("model.chatTemplateArgs", "5");
  rejected("model.chatTemplateArgs", '{"__proto__":{"x":1}}');
});

test("convertInput failure: the message is built from the row path and its expected text, and echoes nothing typed", () => {
  const port = rowOf("server.port");
  const message = rejected("server.port", "70000");
  assert.equal(message, `server.port must be ${port.expected}`);
  assert.equal(rejected("model.sampling.topP", "2"), `model.sampling.topP must be ${rowOf("model.sampling.topP").expected}`);
  const typed = rejected("server.port", "\u001b[31msecret-token");
  assert.equal(typed.includes("secret-token"), false);
  assert.equal(typed.includes("\u001b"), false);
});

test("confirmationFor: the settings that run code, open the network, choose an install source or start a model are marked", () => {
  const marked: Array<[string, unknown]> = [
    ["server.trustRemoteCode", true],
    ["server.host", "0.0.0.0"],
    ["server.host", "192.168.1.5"],
    ["server.allowedOrigins", ["http://example.com"]],
    ["baseUrl", "http://10.0.0.5:8080/v1"],
    ["baseUrl", "not a url"],
    ["mlxLm.pipIndex", "https://pypi.example.org/simple"],
    ["autoStart", true],
  ];
  for (const [path, value] of marked) {
    const confirmation = confirmationFor(rowOf(path), value);
    assert.ok(confirmation, `${path} ${JSON.stringify(value)}`);
    assert.ok(confirmation.title.length > 0);
    assert.ok(confirmation.message.endsWith(SAFE_CHOICE_NOTE), confirmation.message);
    assert.ok(confirmation.message.includes("No or Esc cancels"));
  }
  const unmarked: Array<[string, unknown]> = [
    ["server.trustRemoteCode", false],
    ["server.host", "127.0.0.1"],
    ["server.host", "localhost"],
    ["server.host", "[::1]"],
    ["baseUrl", "http://127.0.0.1:8080/v1"],
    ["baseUrl", "http://[::1]:8080/v1"],
    ["autoStart", false],
    ["server.port", 8081],
    ["defaultModel", "org/model"],
  ];
  for (const [path, value] of unmarked) assert.equal(confirmationFor(rowOf(path), value), undefined, `${path} ${JSON.stringify(value)}`);
  assert.equal(confirmationFor(rowOf("server.allowedOrigins"), undefined), undefined);
});

test("confirmationFor hides the credentials of a pip index and cleans and clips what it shows", () => {
  const credentials = confirmationFor(rowOf("mlxLm.pipIndex"), "https://alice:hunter2@pypi.example.org/simple");
  assert.ok(credentials);
  assert.equal(credentials.message.includes("hunter2"), false);
  assert.equal(credentials.message.includes("alice"), false);
  assert.ok(credentials.message.includes("***"));
  const hostile = confirmationFor(rowOf("server.host"), `10.0.0.5\u001b[2J${"x".repeat(1000)}`);
  assert.ok(hostile);
  assert.equal(hostile.message.includes("\u001b"), false);
  assert.ok(hostile.message.length < 700, String(hostile.message.length));
});

test("modelKeys and profileNames: sorted own keys, empty for a missing or non-object value", () => {
  const tree: ConfigTree = { models: { "b/model": { profiles: { zeta: {}, alpha: {} } }, "a/model": {}, "c/model": { profiles: 5 } } };
  assert.deepEqual(modelKeys(tree), ["a/model", "b/model", "c/model"]);
  assert.deepEqual(profileNames(tree, "b/model"), ["alpha", "zeta"]);
  assert.deepEqual(profileNames(tree, "a/model"), []);
  assert.deepEqual(profileNames(tree, "c/model"), []);
  assert.deepEqual(profileNames(tree, "missing"), []);
  assert.deepEqual(profileNames(tree, "toString"), []);
  assert.deepEqual(modelKeys({}), []);
  assert.deepEqual(modelKeys({ models: [1, 2] }), []);
  assert.deepEqual(modelKeys({ models: "x" }), []);
});

test("validateModelKey: one line, not empty, at most 4096 characters, no control characters, no leading dash", () => {
  assert.deepEqual(validateModelKey("  org/model  "), { ok: true, value: "org/model" });
  assert.deepEqual(validateModelKey("__proto__"), { ok: true, value: "__proto__" });
  for (const bad of ["", "   ", "a".repeat(4097), "a\nb", "a\u001bb", "a\u0085b", "-flag", "  --flag"]) {
    const result = validateModelKey(bad);
    assert.equal(result.ok, false, JSON.stringify(bad));
  }
  assert.equal(validateModelKey("a".repeat(4096)).ok, true);
});

test("validateProfileName follows the profile rule and quotes it when it refuses", () => {
  assert.deepEqual(validateProfileName(" fast-1.b_c "), { ok: true, value: "fast-1.b_c" });
  for (const bad of ["", "-x", "a b", "a/b", "x".repeat(65), "a\nb"]) {
    const result = validateProfileName(bad);
    assert.equal(result.ok, false, JSON.stringify(bad));
    if (!result.ok) assert.ok(result.message.includes(PROFILE_NAME_SHORT_RULE), result.message);
  }
  assert.equal(validateProfileName("x".repeat(64)).ok, true);
});

for (const hostile of ["__proto__", "constructor", "toString"]) {
  test(`prototype safety: a model key ${hostile} is a plain key that is written, read back and pollutes nothing`, (t) => {
    const before = Object.keys(Object.prototype);
    const dir = tempDir(t);
    const path = join(dir, "config.json");
    const sampling = ["models", hostile, "profiles", "fast", "sampling", "temperature"];
    const draftText = JSON.stringify(setAt({}, sampling, 0.5));
    assert.ok(draftText.includes(`"${hostile}"`), draftText);
    const outcome = editConfig(path, (draft) => setAt(setAt(draft, sampling, 0.5), ["models", hostile, "defaultProfile"], "fast"));
    assert.deepEqual(outcome, { ok: true, created: true, changed: true });
    assert.ok(readFileSync(path, "utf8").includes(`"${hostile}"`));
    const result = resolved(path);
    assert.equal(result.ok, true);
    if (result.ok) {
      const entry = result.prepared.modelSettings.layers[0].models.get(hostile);
      assert.ok(entry, "the model entry is present");
      assert.equal(entry.defaultProfile, "fast");
      assert.equal(entry.profiles.get("fast")?.get("model.sampling.temperature"), 0.5);
    }
    assert.deepEqual(modelKeys(readLayerFileData(path)), [hostile]);
    assert.deepEqual(profileNames(readLayerFileData(path), hostile), ["fast"]);
    assert.equal(({} as Record<string, unknown>).temperature, undefined);
    assert.equal((Object.prototype as Record<string, unknown>).polluted, undefined);
    assert.equal(Object.getPrototypeOf(setAt({}, sampling, 1).models), null);
    assert.deepEqual(Object.keys(Object.prototype), before);
  });
}

/** The data of a file that is known to be readable. */
function readLayerFileData(path: string): ConfigTree {
  const file = readLayerFile(path);
  assert.equal(file.state, "ok");
  return file.state === "ok" ? file.data : {};
}

const POSIX_MODES = process.platform === "win32" ? "file modes and links are not enforced on win32" : false;

test("editConfig never overwrites what it cannot read: six unreadable shapes come back unreadable and stay as they were", (t) => {
  const dir = tempDir(t);
  const shapes: Array<[string, string]> = [
    ["empty", ""],
    ["spaces", "   \n  "],
    ["not json", "{ nope"],
    ["array", "[1, 2]"],
    ["over the cap", `{"defaultModel": "${"x".repeat(MAX_FILE_BYTES)}"}`],
  ];
  for (const [name, text] of shapes) {
    const path = join(dir, `${name}.json`);
    writeFileSync(path, text);
    const outcome = editConfig(path, (draft) => setAt(draft, ["server", "port"], 8081));
    assert.equal(outcome.ok, false, name);
    if (!outcome.ok) {
      assert.equal(outcome.kind, "unreadable", name);
      assert.ok(outcome.message.includes(path), name);
    }
    assert.equal(readFileSync(path, "utf8"), text, name);
  }
  const directory = join(dir, "a-directory.json");
  mkdirSync(directory);
  const outcome = editConfig(directory, (draft) => setAt(draft, ["server", "port"], 8081));
  assert.equal(outcome.ok === false && outcome.kind, "unreadable");
  assert.equal(statSync(directory).isDirectory(), true);
});

test("editConfig too deeply nested: a file nested past the stack comes back unreadable and stays as it was, never a thrown error", (t) => {
  const dir = tempDir(t);
  const path = join(dir, "config.json");
  const depth = 100000;
  const text = `{"x":${"[".repeat(depth)}${"]".repeat(depth)}}`;
  writeFileSync(path, text);
  const outcome = editConfig(path, (draft) => setAt(draft, ["server", "port"], 8081));
  assert.equal(outcome.ok, false);
  if (!outcome.ok) {
    assert.equal(outcome.kind, "unreadable");
    assert.ok(outcome.message.includes(path));
    assert.match(outcome.message, /nested too deeply/);
    assert.match(outcome.message, /not changed/);
  }
  assert.equal(readFileSync(path, "utf8"), text);
});

/** A valid file made of one long model key, so its size is set by the key's length. */
function paddedTree(size: number): ConfigTree {
  const overhead = Buffer.byteLength(pretty({ models: { "": {} } }));
  return { models: { [ "k".repeat(size - overhead) ]: {} } };
}

test("editConfig too large: a result over 256 KiB is refused before writing, and a result exactly at the cap is written", (t) => {
  const dir = tempDir(t);
  const path = join(dir, "config.json");
  const base = paddedTree(MAX_FILE_BYTES - 3000);
  writeFileSync(path, pretty(base));
  const sizeWith = (k: number) => Buffer.byteLength(pretty(setAt(base, ["defaultModel"], "x".repeat(k))));
  const exact = MAX_FILE_BYTES - sizeWith(1) + 1;
  assert.equal(sizeWith(exact), MAX_FILE_BYTES);

  const over = editConfig(path, (draft) => setAt(draft, ["defaultModel"], "x".repeat(exact + 1)));
  assert.equal(over.ok, false);
  if (!over.ok) {
    assert.equal(over.kind, "too-large");
    assert.match(over.message, /256 KiB/);
  }
  assert.equal(readFileSync(path, "utf8"), pretty(base));

  const at = editConfig(path, (draft) => setAt(draft, ["defaultModel"], "x".repeat(exact)));
  assert.deepEqual(at, { ok: true, created: false, changed: true });
  assert.equal(statSync(path).size, MAX_FILE_BYTES);
  assert.equal(readLayerFile(path).state, "ok");
});

test("editConfig too large is judged in bytes: text under the cap in characters but over it in bytes is refused", (t) => {
  const dir = tempDir(t);
  const path = join(dir, "config.json");
  const base = paddedTree(MAX_FILE_BYTES - 3000);
  writeFileSync(path, pretty(base));
  const outcome = editConfig(path, (draft) => setAt(draft, ["defaultModel"], "\u00e9".repeat(2000)));
  assert.equal(outcome.ok === false && outcome.kind, "too-large");
  assert.equal(readFileSync(path, "utf8"), pretty(base));
});

test("editConfig keeps a link: the file behind a symlinked config changes and the link stays a link", { skip: POSIX_MODES }, (t) => {
  const dir = tempDir(t);
  mkdirSync(join(dir, "real"));
  const real = join(dir, "real", "config.json");
  const link = join(dir, "config.json");
  writeFileSync(real, pretty({ server: { port: 8080 } }));
  symlinkSync(real, link);
  const outcome = editConfig(link, (draft) => setAt(draft, ["server", "port"], 8081));
  assert.deepEqual(outcome, { ok: true, created: false, changed: true });
  assert.equal(lstatSync(link).isSymbolicLink(), true);
  assert.equal(readFileSync(real, "utf8"), pretty({ server: { port: 8081 } }));
});

test("editConfig keeps the mode of an existing file and creates a new one private", { skip: POSIX_MODES }, (t) => {
  const dir = tempDir(t);
  const existing = join(dir, "existing.json");
  writeFileSync(existing, pretty({ server: { port: 8080 } }));
  chmodSync(existing, 0o640);
  assert.equal(editConfig(existing, (draft) => setAt(draft, ["server", "port"], 8081)).ok, true);
  assert.equal(statSync(existing).mode & 0o777, 0o640);
  const created = join(dir, "created.json");
  assert.equal(editConfig(created, (draft) => setAt(draft, ["server", "port"], 8081)).ok, true);
  assert.equal(statSync(created).mode & 0o777, 0o600);
});

test("editConfig write failure: a directory that cannot be created is write-failed with a fixed phrase and an error code", (t) => {
  const dir = tempDir(t);
  const blocker = join(dir, "blocker");
  writeFileSync(blocker, "a regular file where a directory is needed");
  const path = join(blocker, "config.json");
  const outcome = editConfig(path, (draft) => setAt(draft, ["server", "port"], 8081));
  assert.equal(outcome.ok, false);
  if (outcome.ok) return;
  assert.equal(outcome.kind, "write-failed");
  assert.ok(outcome.message.includes(path), outcome.message);
  assert.match(outcome.message, /^the config file .* could not be written \([A-Z]+\); it was not changed\.$/);
  assert.equal(readFileSync(blocker, "utf8"), "a regular file where a directory is needed");
});

test("editConfig validates the whole draft: an unknown key already in the file refuses an edit of another key", (t) => {
  const dir = tempDir(t);
  const path = join(dir, "config.json");
  const before = pretty({ bogus: 1, server: { port: 8080 } });
  writeFileSync(path, before);
  const outcome = editConfig(path, (draft) => setAt(draft, ["server", "port"], 8081));
  assert.equal(outcome.ok, false);
  if (!outcome.ok) {
    assert.equal(outcome.kind, "invalid");
    assert.match(outcome.message, /bogus \(global config\.json\): unknown key/);
  }
  assert.equal(readFileSync(path, "utf8"), before);
});

test("renderConfig absent: says the file does not exist yet and that the first edit creates it", () => {
  const text = renderConfig({ state: "absent" }, "/home/user/.pi/agent/pi-mlx-models/config.json");
  assert.match(text, /does not exist yet/);
  assert.match(text, /first edit creates it/);
  assert.ok(text.includes("/home/user/.pi/agent/pi-mlx-models/config.json"));
});

test("renderConfig ok: lists the keys that are set, the models with their profiles, and the problems", () => {
  const data: ConfigTree = {
    server: { port: 8081, logLevel: "INFO" },
    defaultModel: "org/model",
    model: { sampling: { temperature: 0.7 } },
    models: { "org/model": { defaultProfile: "fast", profiles: { zeta: {}, fast: {} } } },
    bogus: true,
  };
  const text = renderConfig({ state: "ok", data }, "/cfg/config.json");
  assert.match(text, /server\.port: 8081/);
  assert.match(text, /server\.logLevel: "INFO"/);
  assert.match(text, /defaultModel: "org\/model"/);
  assert.match(text, /model\.sampling\.temperature: 0.7/);
  assert.match(text, /"org\/model".*defaultProfile "fast".*fast, zeta/);
  assert.match(text, /bogus \(global config\.json\): unknown key/);
  assert.equal(text.includes("server.host"), false);
});

test("renderConfig ok with no problem says so", () => {
  const text = renderConfig({ state: "ok", data: { server: { port: 8081 } } }, "/cfg/config.json");
  assert.match(text, /no problems/i);
});

test("renderConfig hides the credentials of a pip index, cleans an escape sequence and clips a long string", () => {
  const data: ConfigTree = {
    mlxLm: { pipIndex: "https://alice:hunter2@pypi.example.org/simple" },
    defaultModel: `org/\u001b[31mred${"y".repeat(500)}`,
  };
  const text = renderConfig({ state: "ok", data }, "/cfg/config.json");
  assert.equal(text.includes("hunter2"), false, text);
  assert.equal(text.includes("alice"), false, text);
  assert.equal(text.includes("\u001b"), false);
  assert.equal(text.includes("y".repeat(250)), false);
  assert.ok(text.includes("***"));
});

test("renderConfig caps 30 models at 20 lines and counts the rest", () => {
  const models: Record<string, unknown> = {};
  for (let index = 0; index < 30; index += 1) models[`org/model-${String(index).padStart(2, "0")}`] = {};
  const text = renderConfig({ state: "ok", data: { models } }, "/cfg/config.json");
  const lines = text.split("\n").filter((line) => line.includes("org/model-"));
  assert.equal(lines.length, 20);
  assert.match(text, /and 10 more/);
});

test("renderConfig unusable: says the file cannot be used, gives the reason and that /mlx-config will not change it", () => {
  const text = renderConfig({ state: "unusable", reason: "is not valid JSON (Unexpected token)" }, "/cfg/config.json");
  assert.match(text, /cannot be used/);
  assert.ok(text.includes("is not valid JSON (Unexpected token)"));
  assert.match(text, /\/mlx-config will not change it/);
  assert.equal(existsSync("/cfg"), false);
});

test("isPlausibleModelKey: a preset key and an id with a slash (a path has one) are plausible; a bare name or a profile name is not, though a start given exactly that name still uses it", () => {
  for (const preset of MODEL_PRESETS) assert.equal(isPlausibleModelKey(preset.key), true, preset.key);
  for (const key of ["org/name", "mlx-community/Qwen3-4B-Instruct-2507-4bit", "/abs/path/model", "./rel/model", "../up/model"]) {
    assert.equal(isPlausibleModelKey(key), true, key);
  }
  for (const key of ["careful", "qwen3.4b", "fast", "gpt2", "Qwen3_4B", "__proto__", "toString"]) {
    assert.equal(isPlausibleModelKey(key), false, key);
  }
});

test("isPlausibleModelKey WR-01: a bare id such as gpt2 is classified as unlikely, yet a start of exactly that id applies its entry", (t) => {
  const dir = tempDir(t);
  const path = join(dir, "config.json");
  writeFileSync(path, pretty({ models: { gpt2: { numDraftTokens: 4 } } }));
  const result = resolved(path);
  assert.ok(result.ok, JSON.stringify(result));
  const where = { home: dir, cwd: dir };

  const exact = resolveModel("gpt2", "qwen3_4b");
  assert.equal(exact.error, undefined);
  assert.equal(exact.modelId, "gpt2");
  assert.equal(exact.preset, undefined);
  const applied = buildLaunch(result.prepared, { modelId: "gpt2" }, where);
  assert.ok(applied.ok, JSON.stringify(applied));
  assert.ok(toLaunchSpec(applied.launch).extraArgs.includes("--num-draft-tokens=4"), JSON.stringify(toLaunchSpec(applied.launch).extraArgs));

  const other = buildLaunch(result.prepared, { modelId: "org/other" }, where);
  assert.ok(other.ok, JSON.stringify(other));
  assert.equal(toLaunchSpec(other.launch).extraArgs.includes("--num-draft-tokens=4"), false);

  assert.equal(isPlausibleModelKey("gpt2"), false);
});

test("isPlausibleModelKey IN-02: every absolute or relative path contains a slash, so the plausibility check needs no local-path test", () => {
  for (const key of ["/", "./", "../", "/a", "./a", "../a", "~/a", "/abs/path/model", "./rel/model", "../up/model"]) {
    assert.equal(isPlausibleModelKey(key), true, key);
  }
  for (const key of [".", "..", "", "gpt2"]) {
    assert.equal(isPlausibleModelKey(key), false, JSON.stringify(key));
  }
});

test("configedit IN-03: the settings layer accepts any text as a models key, so only the menu can tell a stray key from a usable one", (t) => {
  const dir = tempDir(t);
  for (const key of ["gpt2", "careful", "__proto__", "toString", "has space", "a@b"]) {
    const path = join(dir, `config-${Buffer.from(key).toString("hex")}.json`);
    writeFileSync(path, `{"models": {${JSON.stringify(key)}: {}}}`);
    const result = resolved(path);
    assert.ok(result.ok, `${key}: ${JSON.stringify(result)}`);
    assert.equal(validateModelKey(key).ok, true, key);
    assert.equal(typeof isPlausibleModelKey(key), "boolean", key);
  }
});

test("modelEntrySummary IN-04: the sorted profile names, option keys and default profile of one entry; anything else is the empty summary, and notAnObject tells a value that is not an object from one that holds nothing", () => {
  const tree: ConfigTree = {
    models: { m: { numDraftTokens: 2, sampling: { temperature: 0.2 }, defaultProfile: "fast", profiles: { slow: {}, fast: {} } }, shell: { profiles: {} }, five: 5, none: null, list: [1, 2] },
  };
  assert.deepEqual(modelEntrySummary(tree, "m"), { profiles: ["fast", "slow"], options: ["numDraftTokens", "sampling"], defaultProfile: "fast", notAnObject: false });
  const empty = { profiles: [], options: [], defaultProfile: undefined, notAnObject: false };
  assert.deepEqual(modelEntrySummary(tree, "shell"), empty);
  for (const key of ["missing", "toString", "__proto__"]) assert.deepEqual(modelEntrySummary(tree, key), empty, key);
  for (const key of ["five", "none", "list"]) assert.deepEqual(modelEntrySummary(tree, key), { ...empty, notAnObject: true }, key);
});

// The editing core builds objects without a prototype; JSON turns them into plain objects for the comparison.
const plain = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

test("unsetAt keeps an emptied container: removing the last key of a profile leaves the profile, and the input is not changed", () => {
  const flat: ConfigTree = { a: { b: 1 } };
  assert.deepEqual(plain(unsetAt(flat, ["a", "b"])), { a: {} });
  assert.deepEqual(flat, { a: { b: 1 } });
  const tree: ConfigTree = { models: { m: { profiles: { p: {} } } } };
  assert.deepEqual(plain(unsetAt(tree, ["models", "m", "profiles", "p"])), { models: { m: { profiles: {} } } });
  assert.deepEqual(tree, { models: { m: { profiles: { p: {} } } } });
});

test("createProfile preserves an existing profile object without wiping it", () => {
  const tree = entryTree();
  const same = createProfile(tree, "org/a", "fast");
  assert.deepEqual(plain(getAt(same, ["models", "org/a", "profiles", "fast"])), { sampling: { temperature: 0.2 } });
});

test("convertInput preserves whitespace and bracketed non-JSON stop strings, and normalizes baseUrl and limits.input", () => {
  assert.equal(converted("model.sampling.stop", "\n"), "\n");
  assert.equal(converted("model.sampling.stop", "User: "), "User: ");
  assert.equal(converted("model.sampling.stop", "[/INST]"), "[/INST]");
  assert.equal(converted("model.sampling.stop", "[DONE]"), "[DONE]");
  assert.equal(converted("model.sampling.stop", "[1, 2]"), "[1, 2]");
  assert.equal(converted("baseUrl", "http://localhost:8080/v1/"), "http://localhost:8080/v1");
  assert.deepEqual(converted("model.limits.input", "text, image, text"), ["text", "image"]);
  assert.deepEqual(converted("server.allowedOrigins", "https://a.test, https://b.test"), ["https://a.test", "https://b.test"]);
});

test("editConfig allows fixing one problem in an already-invalid file when errors strictly decrease without new errors", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-mlx-edit-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "config.json");
  writeFileSync(path, JSON.stringify({ server: { kvBits: 7, kvGroupSize: 16 } }));

  const fixedOne = editConfig(path, (draft) => setAt(draft, ["server", "kvBits"], 4));
  assert.deepEqual(fixedOne, { ok: true, created: false, changed: true });

  const introducedNew = editConfig(path, (draft) => setAt(draft, ["server", "port"], 99999));
  assert.equal(introducedNew.ok, false);
});

test("renderConfig reports dangling models[id].defaultProfile references", () => {
  const text = renderConfig(
    { state: "ok", data: { models: { qwen3_4b: { defaultProfile: "missing", profiles: { fast: {} } } } } },
    "/tmp/config.json",
  );
  assert.ok(text.includes("Problems"), text);
  assert.ok(text.includes('models["qwen3_4b"].defaultProfile'), text);
  assert.ok(text.includes("missing"), text);
});
