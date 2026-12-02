import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

const [packageRoot, sharpModules] = process.argv.slice(2);
assert.ok(packageRoot && sharpModules, "expected extracted package and Sharp fixture paths");
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-native-proof-"));
process.env.OPENCLAW_STATE_DIR = path.join(scratch, "state");
process.env.OPENCLAW_CONFIG_PATH = path.join(scratch, "config.json");
const pluginRoot = path.join(scratch, "plugin");
const pluginId = "native-sharp-fixture";
fs.mkdirSync(pluginRoot, { recursive: true });
fs.cpSync(sharpModules, path.join(pluginRoot, "node_modules"), { recursive: true });
fs.writeFileSync(
  path.join(pluginRoot, "package.json"),
  JSON.stringify({
    name: "openclaw-native-sharp-fixture",
    version: "1.0.0",
    type: "module",
    openclaw: { extensions: ["./index.mjs"] },
    dependencies: {
      sharp: "0.35.5",
      "native-fixture-left": "1.0.0",
      "native-fixture-right": "1.0.0",
    },
  }),
);
fs.writeFileSync(
  path.join(pluginRoot, "openclaw.plugin.json"),
  JSON.stringify({
    id: pluginId,
    configSchema: { type: "object", properties: {}, additionalProperties: false },
  }),
);
fs.writeFileSync(path.join(pluginRoot, "internal.mjs"), "export const internal = 7;\n");
fs.mkdirSync(path.join(pluginRoot, "nested"));
fs.writeFileSync(
  path.join(pluginRoot, "nested", "inside.mjs"),
  "import { internal } from '../internal.mjs'; export { internal };\n",
);

// A real native Sharp package reaches the same hoisted dependency twice. The
// original capture replaced that dependency's canonical directory with a self-link.
// Only these synthetic copies are changed; the installed runtime and fixture
// source are untouched. No dependency download or synthetic native binary is used.
const fixtureModules = path.join(pluginRoot, "node_modules");
for (const name of ["native-fixture-left", "native-fixture-right", "native-fixture-shared"]) {
  const directory = path.join(fixtureModules, name);
  assert.ok(!fs.existsSync(directory), "synthetic dependency must not replace an existing package");
  fs.mkdirSync(directory);
  fs.writeFileSync(
    path.join(directory, "package.json"),
    JSON.stringify({
      name,
      version: "1.0.0",
      type: "commonjs",
      main: "index.cjs",
      dependencies: name === "native-fixture-shared" ? {} : { "native-fixture-shared": "1.0.0" },
    }),
  );
  fs.writeFileSync(path.join(directory, "LICENSE"), "Synthetic native capture regression fixture\n");
  fs.writeFileSync(
    path.join(directory, "index.cjs"),
    name === "native-fixture-shared"
      ? "module.exports = { marker: 'synthetic-shared-dependency' };\n"
      : "module.exports = require('native-fixture-shared');\n",
  );
}
const nativeSharpManifest = path.join(fixtureModules, "@img", "sharp-linux-x64", "package.json");
assert.ok(fs.lstatSync(nativeSharpManifest).isFile(), "expected the real Linux x64 native Sharp package");
assert.ok(
  fs.realpathSync(nativeSharpManifest).startsWith(fs.realpathSync(pluginRoot) + path.sep),
  "the modified native manifest must belong to the synthetic plugin copy",
);
const originalNativeManifest = path.join(sharpModules, "@img", "sharp-linux-x64", "package.json");
const copiedNativeStat = fs.statSync(nativeSharpManifest, { bigint: true });
const originalNativeStat = fs.statSync(originalNativeManifest, { bigint: true });
assert.ok(
  copiedNativeStat.dev !== originalNativeStat.dev || copiedNativeStat.ino !== originalNativeStat.ino,
  "the native manifest copy must not share its inode with the original fixture",
);
const nativeSharpPackage = JSON.parse(fs.readFileSync(nativeSharpManifest, "utf8"));
assert.equal(nativeSharpPackage.name, "@img/sharp-linux-x64");
assert.equal(nativeSharpPackage.version, "0.35.5");
for (const name of ["native-fixture-left", "native-fixture-right"]) {
  assert.ok(
    !Object.hasOwn(nativeSharpPackage.dependencies ?? {}, name),
    "synthetic dependency must not replace a declared native dependency",
  );
}
nativeSharpPackage.dependencies = {
  ...nativeSharpPackage.dependencies,
  "native-fixture-left": "1.0.0",
  "native-fixture-right": "1.0.0",
};
fs.writeFileSync(nativeSharpManifest, JSON.stringify(nativeSharpPackage));

fs.writeFileSync(
  path.join(pluginRoot, "index.mjs"),
  `import sharp from 'sharp';
import left from 'native-fixture-left';
import right from 'native-fixture-right';
import { internal } from './nested/inside.mjs';
export default { id: '${pluginId}', register(api) {
  api.registerGatewayMethod('native-sharp-fixture.roundtrip', async ({ respond }) => {
    const jpeg = await sharp(Buffer.from('<svg width="2" height="2"><rect width="2" height="2" fill="red"/></svg>')).jpeg().toBuffer();
    const png = await sharp(jpeg).png().toBuffer();
    const metadata = await sharp(png).metadata();
    const shared = left.marker === 'synthetic-shared-dependency' && right.marker === left.marker;
    respond(true, { format: metadata.format, width: metadata.width, vips: sharp.versions.vips, internal, shared });
  });
}};`,
);
const pluginSharpEntry = createRequire(path.join(pluginRoot, "index.mjs")).resolve("sharp");
assert.ok(
  pluginSharpEntry.startsWith(path.join(pluginRoot, "node_modules", "sharp") + path.sep),
  "Sharp must resolve from the captured plugin's own dependencies",
);
const loaderUrl = pathToFileURL(path.join(packageRoot, "dist", "plugins", "loader.js")).href;
const { loadOpenClawPlugins } = await import(loaderUrl);
const registry = loadOpenClawPlugins({
  config: {
    plugins: {
      allow: [pluginId],
      load: { paths: [pluginRoot] },
      entries: { [pluginId]: { enabled: true } },
      slots: { memory: "none" },
    },
  },
  onlyPluginIds: [pluginId],
  activate: false,
  runtimeSideEffects: true,
  throwOnLoadError: true,
  cache: false,
});
assert.ok(registry.plugins.some((plugin) => plugin.id === pluginId && plugin.status === "loaded"));
const handler = registry.gatewayHandlers["native-sharp-fixture.roundtrip"];
assert.equal(typeof handler, "function", "synthetic RPC must register");
fs.renameSync(pluginRoot, path.join(scratch, "source-unavailable"));
const response = await new Promise((resolve, reject) => {
  Promise.resolve(
    handler({
      req: { type: "req", id: "synthetic", method: "native-sharp-fixture.roundtrip" },
      params: {},
      client: null,
      isWebchatConnect: () => false,
      respond(ok, payload, error) {
        if (ok) resolve(payload);
        else reject(new Error(error?.message ?? "synthetic handler failed"));
      },
      context: {},
    }),
  ).catch(reject);
});
assert.deepEqual(response, { format: "png", width: 2, vips: "8.18.7", internal: 7, shared: true });

const escapeId = "native-sharp-external-fixture";
const escapeRoot = path.join(scratch, "escape-plugin");
fs.mkdirSync(escapeRoot, { recursive: true });
fs.writeFileSync(
  path.join(escapeRoot, "package.json"),
  JSON.stringify({
    name: escapeId,
    version: "1.0.0",
    type: "module",
    openclaw: { extensions: ["./index.mjs"] },
    dependencies: { sharp: "0.35.5" },
  }),
);
fs.writeFileSync(
  path.join(escapeRoot, "openclaw.plugin.json"),
  JSON.stringify({
    id: escapeId,
    configSchema: { type: "object", properties: {}, additionalProperties: false },
  }),
);
const externalSharpEntry = createRequire(path.join(sharpModules, "sharp", "package.json")).resolve("sharp");
assert.ok(
  externalSharpEntry.startsWith(path.join(sharpModules, "sharp") + path.sep),
  "external Sharp must resolve outside the plugin package",
);
const externalSharp = pathToFileURL(externalSharpEntry).href;
fs.writeFileSync(
  path.join(escapeRoot, "index.mjs"),
  `import sharp from ${JSON.stringify(externalSharp)};
export default { id: '${escapeId}', register(api) {
  api.registerGatewayMethod('native-sharp-external-fixture.escape', () => sharp.versions.vips);
}};`,
);
let escapeRejected = false;
let escapeFailure = "";
try {
  const escaped = loadOpenClawPlugins({
    config: {
      plugins: {
        allow: [escapeId],
        load: { paths: [escapeRoot] },
        entries: { [escapeId]: { enabled: true } },
        slots: { memory: "none" },
      },
    },
    onlyPluginIds: [escapeId],
    activate: false,
    runtimeSideEffects: true,
    throwOnLoadError: true,
    cache: false,
  });
  const record = escaped.plugins.find((plugin) => plugin.id === escapeId);
  escapeRejected =
    record?.status !== "loaded" && !escaped.gatewayHandlers["native-sharp-external-fixture.escape"];
  escapeFailure = String(record?.error ?? "");
} catch (error) {
  escapeRejected = true;
  escapeFailure = String(error);
}
assert.ok(escapeRejected, "external node_modules import must not register a handler");
assert.match(escapeFailure, /outside|leaves|escape|undeclared|not allowed|boundary/i);

const traversalId = "native-sharp-traversal-fixture";
const traversalRoot = path.join(scratch, "traversal-plugin");
fs.mkdirSync(traversalRoot, { recursive: true });
const outside = path.join(scratch, "outside.mjs");
fs.writeFileSync(outside, "export default 1;\n");
assert.equal(fs.realpathSync(path.resolve(traversalRoot, "../outside.mjs")), fs.realpathSync(outside));
assert.notEqual(fs.realpathSync(traversalRoot), fs.realpathSync(scratch));
fs.writeFileSync(
  path.join(traversalRoot, "package.json"),
  JSON.stringify({
    name: traversalId,
    version: "1.0.0",
    type: "module",
    openclaw: { extensions: ["./index.mjs"] },
  }),
);
fs.writeFileSync(
  path.join(traversalRoot, "openclaw.plugin.json"),
  JSON.stringify({
    id: traversalId,
    configSchema: { type: "object", properties: {}, additionalProperties: false },
  }),
);
fs.writeFileSync(
  path.join(traversalRoot, "index.mjs"),
  `import value from '../outside.mjs';
export default { id: '${traversalId}', register(api) {
  api.registerGatewayMethod('native-sharp-traversal-fixture.escape', () => value);
}};`,
);
let traversalRejected = false;
let traversalFailure = "";
try {
  const escaped = loadOpenClawPlugins({
    config: {
      plugins: {
        allow: [traversalId],
        load: { paths: [traversalRoot] },
        entries: { [traversalId]: { enabled: true } },
        slots: { memory: "none" },
      },
    },
    onlyPluginIds: [traversalId],
    activate: false,
    runtimeSideEffects: true,
    throwOnLoadError: true,
    cache: false,
  });
  const record = escaped.plugins.find((plugin) => plugin.id === traversalId);
  traversalRejected =
    record?.status !== "loaded" && !escaped.gatewayHandlers["native-sharp-traversal-fixture.escape"];
  traversalFailure = String(record?.error ?? "");
} catch (error) {
  traversalRejected = true;
  traversalFailure = String(error);
}
assert.ok(traversalRejected, "package-relative traversal must not register a handler");
assert.match(traversalFailure, /outside|leaves|escape|undeclared|not allowed|boundary/i);
console.log("Extracted compiled loader: synthetic RPC and internal ../ relative import passed; real native Sharp dependency closure with a shared hoisted dependency passed; shared fixture imports survived source removal; Sharp JPEG-to-PNG round-trip passed with libvips 8.18.7; source checkout unavailable; external node_modules and package-escaping relative imports rejected.");
