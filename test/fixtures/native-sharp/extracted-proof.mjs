import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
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
    dependencies: { sharp: "0.35.5" },
  }),
);
fs.writeFileSync(
  path.join(pluginRoot, "openclaw.plugin.json"),
  JSON.stringify({
    id: pluginId,
    configSchema: { type: "object", properties: {}, additionalProperties: false },
  }),
);
fs.writeFileSync(
  path.join(pluginRoot, "index.mjs"),
  `import sharp from 'sharp';
export default { id: '${pluginId}', register(api) {
  api.registerGatewayMethod('native-sharp-fixture.roundtrip', async ({ respond }) => {
    const jpeg = await sharp(Buffer.from('<svg width="2" height="2"><rect width="2" height="2" fill="red"/></svg>')).jpeg().toBuffer();
    const png = await sharp(jpeg).png().toBuffer();
    const metadata = await sharp(png).metadata();
    respond(true, { format: metadata.format, width: metadata.width, vips: sharp.versions.vips });
  });
}};`,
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
assert.deepEqual(response, { format: "png", width: 2, vips: "8.18.7" });
console.log("Extracted compiled loader: synthetic RPC registered and Sharp JPEG-to-PNG round-trip passed with libvips 8.18.7; plugin source unavailable.");
