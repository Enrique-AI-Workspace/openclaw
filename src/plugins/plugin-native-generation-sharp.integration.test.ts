import fs from "node:fs";
import path from "node:path";
import { createJiti } from "jiti";
import { expect, it } from "vitest";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { callFixtureGatewayMethod } from "./loader-fixture-builders.test-support.js";
import { loadOpenClawPlugins } from "./loader.js";
import { capturePluginGenerationArtifact } from "./plugin-generation-artifact.js";
import { createPluginNativeAdmission } from "./plugin-native-admission.js";
import { disposePluginRegistryInstances } from "./runtime.js";

const sharpModules = process.env.OPENCLAW_TEST_SHARP_ROOT;

it("does not widen native admission to an undeclared external node_modules root", async () => {
  await withOpenClawTestState({ label: "native-outside-boundary" }, async (state) => {
    const pluginRoot = state.path("plugin");
    const addonRoot = path.join(state.path("outside"), "node_modules", "addon");
    const source = path.join(addonRoot, "lib", "addon.node");
    fs.mkdirSync(pluginRoot, { recursive: true });
    fs.mkdirSync(path.dirname(source), { recursive: true });
    fs.writeFileSync(path.join(addonRoot, "package.json"), JSON.stringify({ name: "addon" }));
    fs.writeFileSync(source, "native bytes");
    const admission = createPluginNativeAdmission(pluginRoot, pluginRoot);
    expect(() =>
      admission.materialize(
        source,
        pluginRoot,
        path.join(pluginRoot, "addon.node"),
        fs.statSync(source, { bigint: true }),
      ),
    ).toThrow(/leaves its package/);
  });
});

it.skipIf(!sharpModules)("loads a synthetic Sharp plugin from a captured generation", async () => {
  await withOpenClawTestState({ label: "native-sharp-generation" }, async (state) => {
    const root = state.path("synthetic-plugin");
    const modules = path.join(root, "node_modules");
    const id = "native-sharp-fixture";
    fs.mkdirSync(root, { recursive: true });
    fs.cpSync(sharpModules!, modules, { recursive: true });
    fs.writeFileSync(
      path.join(root, "package.json"),
      JSON.stringify({
        name: "openclaw-native-sharp-fixture",
        version: "1.0.0",
        type: "module",
        openclaw: { extensions: ["./index.mjs"] },
        dependencies: { sharp: "0.35.5" },
      }),
    );
    fs.writeFileSync(
      path.join(root, "openclaw.plugin.json"),
      JSON.stringify({
        id,
        configSchema: { type: "object", properties: {}, additionalProperties: false },
      }),
    );
    fs.writeFileSync(
      path.join(root, "index.mjs"),
      `import sharp from 'sharp';
       export default { id: '${id}', register(api) {
         api.registerGatewayMethod('native-sharp-fixture.roundtrip', async ({ respond }) => {
           const jpeg = await sharp(Buffer.from('<svg width="2" height="2"><rect width="2" height="2" fill="red"/></svg>')).jpeg().toBuffer();
           const png = await sharp(jpeg).png().toBuffer();
           const metadata = await sharp(png).metadata();
           respond(true, { format: metadata.format, width: metadata.width, vips: sharp.versions.vips });
         });
       } };`,
    );
    const registry = loadOpenClawPlugins({
      config: {
        plugins: {
          allow: [id],
          load: { paths: [root] },
          entries: { [id]: { enabled: true } },
          slots: { memory: "none" },
        },
      },
      onlyPluginIds: [id],
      activate: false,
      runtimeSideEffects: true,
      throwOnLoadError: true,
      cache: false,
    });
    try {
      expect(registry.plugins).toContainEqual(expect.objectContaining({ id, status: "loaded" }));
      const handler = registry.gatewayHandlers["native-sharp-fixture.roundtrip"];
      expect(handler).toBeTypeOf("function");
      if (!handler) {
        throw new Error("missing native-sharp-fixture.roundtrip gateway handler");
      }
      fs.renameSync(root, state.path("source-unavailable"));
      const respond = await callFixtureGatewayMethod(handler, "native-sharp-fixture.roundtrip");
      expect(respond.mock.calls[0]?.slice(0, 2)).toEqual([
        true,
        { format: "png", width: 2, vips: "8.18.7" },
      ]);
    } finally {
      await disposePluginRegistryInstances(registry);
    }
  });
});

it("preserves a synthetic non-native plugin's declared dependency capture", async () => {
  await withOpenClawTestState({ label: "native-js-nonregression" }, async (state) => {
    const root = state.path("js-plugin");
    const dependency = path.join(root, "node_modules", "fixture-dependency");
    fs.mkdirSync(dependency, { recursive: true });
    fs.writeFileSync(
      path.join(root, "package.json"),
      JSON.stringify({ name: "js-fixture", dependencies: { "fixture-dependency": "1.0.0" } }),
    );
    fs.writeFileSync(
      path.join(dependency, "package.json"),
      JSON.stringify({ name: "fixture-dependency", version: "1.0.0", main: "index.cjs" }),
    );
    fs.writeFileSync(path.join(dependency, "index.cjs"), "module.exports = { value: 7 };\n");
    fs.writeFileSync(
      path.join(root, "index.cjs"),
      "module.exports = require('fixture-dependency');\n",
    );
    const entry = path.join(root, "index.cjs");
    const artifact = capturePluginGenerationArtifact(root, entry);
    try {
      const capturedEntry = artifact.resolve(entry);
      expect(fs.readFileSync(capturedEntry, "utf8")).toContain("fixture-dependency");
      fs.renameSync(root, state.path("js-source-unavailable"));
      const load = createJiti(artifact.rootDir, {
        fsCache: false,
        moduleCache: false,
        tryNative: false,
      });
      expect((load(capturedEntry) as { value: number }).value).toBe(7);
    } finally {
      await artifact.disposeAsync();
    }
  });
});
