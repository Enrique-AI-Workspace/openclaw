import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { capturePluginNativeNamespace } from "./plugin-native-namespace.js";

const temporaryRoots: string[] = [];

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function createFixture(dependencies: Record<string, string> = { left: "1.0.0", right: "1.0.0" }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-native-shared-"));
  temporaryRoots.push(root);
  const modules = path.join(root, "node_modules");
  const capturedRoot = path.join(root, "capture");
  fs.mkdirSync(capturedRoot);

  function writePackage(name: string, packageDependencies: Record<string, string> = {}) {
    const directory = path.join(modules, name);
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(
      path.join(directory, "package.json"),
      JSON.stringify({ name, version: "1.0.0", dependencies: packageDependencies }),
    );
    fs.writeFileSync(path.join(directory, "LICENSE"), "Synthetic fixture only\n");
    return directory;
  }

  const addon = writePackage("@fixture/addon", dependencies);
  writePackage("left", { "safe-buffer": "1.0.0" });
  writePackage("right", { "safe-buffer": "1.0.0" });
  writePackage("safe-buffer");

  const capture = (copyOnly: boolean, selectedPackage = "@fixture/addon") =>
    capturePluginNativeNamespace({
      sourceDirectory: modules,
      boundary: modules,
      capturedRoot,
      managed: true,
      copyOnly,
      selectedPackage,
      managedRoots: [root],
    });

  return { root, modules, capturedRoot, addon, writePackage, capture };
}

describe("native namespaces with a shared hoisted dependency", () => {
  it.each([false, true])("preserves canonical directories with copyOnly=%s", (copyOnly) => {
    const fixture = createFixture();
    const { fact } = fixture.capture(copyOnly);
    const shared = path.join(fixture.capturedRoot, "content", "node_modules", "safe-buffer");
    expect(fs.lstatSync(shared).isDirectory()).toBe(true);
    expect(fs.lstatSync(shared).isSymbolicLink()).toBe(false);
    expect(fs.readFileSync(path.join(shared, "LICENSE"), "utf8")).toBe("Synthetic fixture only\n");
    expect(fact.members["safe-buffer/LICENSE"]).toBeDefined();
  });

  it("is independent of declared dependency ordering", () => {
    const fixture = createFixture({ right: "1.0.0", left: "1.0.0" });
    expect(() => fixture.capture(false)).not.toThrow();
  });

  it("handles three consumers of the same hoisted package", () => {
    const fixture = createFixture({ left: "1.0.0", right: "1.0.0", third: "1.0.0" });
    fixture.writePackage("third", { "safe-buffer": "1.0.0" });
    expect(() => fixture.capture(false)).not.toThrow();
  });

  it("retains a distinct alias within the selected package", () => {
    const fixture = createFixture();
    const real = path.join(fixture.addon, "a-directory");
    fs.mkdirSync(real);
    fs.writeFileSync(path.join(real, "fixture.txt"), "internal alias\n");
    fs.symlinkSync("a-directory", path.join(fixture.addon, "z-alias"), "junction");
    fixture.capture(true);
    const captured = path.join(fixture.capturedRoot, "content", "node_modules", "@fixture", "addon");
    expect(fs.lstatSync(path.join(captured, "z-alias")).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(path.join(captured, "z-alias", "fixture.txt"), "utf8")).toBe("internal alias\n");
  });

  it("still rejects a directory symlink cycle", () => {
    const fixture = createFixture();
    fs.symlinkSync(".", path.join(fixture.addon, "loop"), "junction");
    expect(() => fixture.capture(true)).toThrow(/directory cycle/);
  });

  it("still rejects a file symlink escaping its package", () => {
    const fixture = createFixture();
    const external = path.join(fixture.root, "outside.txt");
    fs.writeFileSync(external, "outside\n");
    fs.symlinkSync(external, path.join(fixture.addon, "escape.txt"), "file");
    expect(() => fixture.capture(true)).toThrow(/leaves its package/);
  });

  it("still rejects traversal in package selection", () => {
    const fixture = createFixture();
    expect(() => fixture.capture(true, "../outside")).toThrow(/Invalid native package selection/);
  });

  it("keeps sibling native companion paths within the captured namespace", () => {
    const fixture = createFixture({
      "@fixture/companion": "1.0.0", left: "1.0.0", right: "1.0.0",
    });
    const companion = fixture.writePackage("@fixture/companion");
    fs.mkdirSync(path.join(companion, "lib"));
    fs.writeFileSync(path.join(companion, "lib", "fixture.so"), "Synthetic non-executable library\n");
    fixture.capture(true);
    const addon = path.join(fixture.capturedRoot, "content", "node_modules", "@fixture", "addon");
    expect(fs.readFileSync(path.resolve(addon, "../companion/lib/fixture.so"), "utf8")).toBe(
      "Synthetic non-executable library\n",
    );
  });
});
