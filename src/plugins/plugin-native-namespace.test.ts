import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import {
  capturePluginNativeNamespace,
  finishPluginNativeNamespace,
  pluginNativeNamespaceIsCurrent,
} from "./plugin-native-namespace.js";
import type { PluginNativeNamespaceFact } from "./plugin-source-admission.types.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => vi.restoreAllMocks());

const originalBytes = Buffer.from("unchanged native companion\n");
const changedBytes = Buffer.from("different native companion\n");
const modifiedAt = new Date("2020-01-01T00:00:00Z");

it("retains a selected native package's declared sibling without capturing unrelated packages", () => {
  const root = dirs.make("plugin-native-sibling-");
  const modules = path.join(root, "node_modules");
  const addon = path.join(modules, "@example", "addon");
  const companion = path.join(modules, "@example", "companion");
  const unrelated = path.join(modules, "@example", "unrelated");
  for (const directory of [addon, companion, unrelated]) {
    fs.mkdirSync(directory, { recursive: true });
  }
  fs.writeFileSync(
    path.join(addon, "package.json"),
    JSON.stringify({
      name: "@example/addon",
      dependencies: { "@example/companion": "1.0.0" },
    }),
  );
  fs.writeFileSync(path.join(addon, "addon.node"), "native bytes");
  fs.writeFileSync(
    path.join(companion, "package.json"),
    JSON.stringify({ name: "@example/companion" }),
  );
  fs.writeFileSync(path.join(companion, "lib.so"), "companion bytes");
  fs.writeFileSync(
    path.join(unrelated, "package.json"),
    JSON.stringify({ name: "@example/unrelated" }),
  );
  fs.writeFileSync(path.join(unrelated, "secret.so"), "must not capture");
  const capturedRoot = path.join(root, "capture");
  fs.mkdirSync(capturedRoot);
  const { fact } = capturePluginNativeNamespace({
    sourceDirectory: modules,
    boundary: root,
    capturedRoot,
    managed: false,
    copyOnly: true,
    selectedPackage: "@example/addon",
  });
  finishPluginNativeNamespace(fact);
  expect(
    fs.readFileSync(
      path.join(capturedRoot, "content", "node_modules", "@example", "companion", "lib.so"),
      "utf8",
    ),
  ).toBe("companion bytes");
  expect(
    fs.existsSync(path.join(capturedRoot, "content", "node_modules", "@example", "unrelated")),
  ).toBe(false);
  expect(pluginNativeNamespaceIsCurrent(fact, root)).toBe(true);
  expect(() =>
    capturePluginNativeNamespace({
      sourceDirectory: modules,
      boundary: root,
      capturedRoot: path.join(root, "bad"),
      managed: false,
      copyOnly: true,
      selectedPackage: "../unrelated",
    }),
  ).toThrow(/Invalid native package selection/);
});

const installedSharpRoot = process.env.OPENCLAW_TEST_SHARP_ROOT;
it.skipIf(!installedSharpRoot)(
  "loads the installed Sharp 0.35.5/libvips 8.18.7 from a captured generation after source removal",
  () => {
    const root = dirs.make("plugin-native-sharp-");
    const modules = path.join(root, "source", "node_modules");
    const capturedRoot = path.join(root, "capture");
    fs.mkdirSync(modules, { recursive: true });
    fs.mkdirSync(capturedRoot);
    for (const name of [
      "sharp",
      "@img/sharp-linux-x64",
      "@img/sharp-libvips-linux-x64",
      "@img/colour",
      "detect-libc",
      "semver",
    ]) {
      fs.cpSync(path.join(installedSharpRoot!, name), path.join(modules, name), {
        recursive: true,
      });
    }
    const probe = (entry: string, decode: boolean) =>
      JSON.parse(
        execFileSync(
          process.execPath,
          [
            "-e",
            `
    const { createRequire } = require('node:module');
    const sharp = createRequire(process.argv[1])('sharp');
    (async () => {
      let result = { sharp: sharp.versions.sharp, vips: sharp.versions.vips };
      if (process.argv[2] === 'decode') {
        const jpeg = await sharp(Buffer.from('<svg width="2" height="2"><rect width="2" height="2" fill="red"/></svg>')).jpeg().toBuffer();
        const png = await sharp(jpeg).png().toBuffer();
        result = { ...result, ...(await sharp(png).metadata()) };
      }
      console.log(JSON.stringify(result));
    })().catch((error) => { console.error(error); process.exitCode = 1; });
  `,
            entry,
            decode ? "decode" : "load",
          ],
          { encoding: "utf8" },
        ),
      );
    expect(probe(path.join(root, "source", "entry.cjs"), false)).toMatchObject({
      sharp: "0.35.5",
      vips: "8.18.7",
    });
    const { fact } = capturePluginNativeNamespace({
      sourceDirectory: modules,
      boundary: path.dirname(modules),
      capturedRoot,
      managed: false,
      copyOnly: true,
      selectedPackage: "@img/sharp-linux-x64",
    });
    finishPluginNativeNamespace(fact);
    for (const name of ["sharp", "@img/colour", "detect-libc", "semver"]) {
      fs.cpSync(
        path.join(modules, name),
        path.join(capturedRoot, "content", "node_modules", name),
        { recursive: true },
      );
    }
    fs.renameSync(path.join(root, "source"), path.join(root, "source-unavailable"));
    expect(probe(path.join(capturedRoot, "content", "entry.cjs"), true)).toMatchObject({
      sharp: "0.35.5",
      vips: "8.18.7",
      format: "png",
      width: 2,
    });
  },
);

it("rejects a declared native dependency that escapes the package boundary", () => {
  const root = dirs.make("plugin-native-escape-");
  const modules = path.join(root, "node_modules");
  const addon = path.join(modules, "addon");
  const outside = dirs.make("plugin-native-unadmitted-");
  fs.mkdirSync(addon, { recursive: true });
  fs.writeFileSync(path.join(addon, "package.json"), JSON.stringify({ name: "addon" }));
  fs.writeFileSync(path.join(outside, "secret.so"), "unadmitted");
  fs.symlinkSync(path.join(outside, "secret.so"), path.join(addon, "secret.so"));
  const capturedRoot = path.join(root, "capture");
  fs.mkdirSync(capturedRoot);
  expect(() =>
    capturePluginNativeNamespace({
      sourceDirectory: modules,
      boundary: root,
      capturedRoot,
      managed: false,
      copyOnly: true,
      selectedPackage: "addon",
    }),
  ).toThrow(/leaves its package/);
});

it.each([
  { recapture: false, swap: false },
  { recapture: true, swap: false },
  { recapture: false, swap: true },
  { recapture: true, swap: true },
])(
  "verifies copy-like links (recapture: $recapture, source swap: $swap)",
  ({ recapture, swap }) => {
    const root = dirs.make("plugin-copying-link-");
    const sourceDirectory = path.join(root, "source");
    fs.mkdirSync(sourceDirectory);
    const source = path.join(sourceDirectory, "addon.node");
    fs.writeFileSync(source, originalBytes);
    const capture = (name: string, previous?: PluginNativeNamespaceFact) => {
      const capturedRoot = path.join(root, name);
      fs.mkdirSync(capturedRoot);
      const result = capturePluginNativeNamespace({
        sourceDirectory,
        boundary: sourceDirectory,
        capturedRoot,
        managed: true,
        copyOnly: false,
        previous,
      });
      finishPluginNativeNamespace(result.fact);
      return result;
    };
    const previous = recapture ? capture("previous").fact : undefined;
    const link = vi.spyOn(fs, "linkSync").mockImplementation((from, to) => {
      fs.copyFileSync(from, to);
      if (swap) {
        fs.renameSync(from, `${String(from)}.original`);
        fs.writeFileSync(from, changedBytes);
      }
    });
    if (swap) {
      expect(() => capture("next", previous)).toThrow(/Native plugin .*changed/);
    } else {
      const { fact, changed } = capture("next", previous);
      const captured = path.join(fact.capturedRoot, "content", "addon.node");
      expect(fs.readFileSync(captured)).toEqual(originalBytes);
      expect(fs.readFileSync(captured)).toEqual(fs.readFileSync(source));
      expect(fs.statSync(captured).ino).not.toBe(fs.statSync(source).ino);
      expect(changed.size).toBe(0);
      expect(pluginNativeNamespaceIsCurrent(fact, sourceDirectory)).toBe(true);
    }
    expect(link).toHaveBeenCalled();
  },
);

function namespaceFixture(phase: "fresh-copy" | "dormant-finish" | "recapture") {
  const root = dirs.make("plugin-native-namespace-");
  const sourceDirectory = path.join(root, "source");
  fs.mkdirSync(sourceDirectory);
  const sourceFile = path.join(sourceDirectory, "LICENSE.md");
  fs.writeFileSync(sourceFile, originalBytes);
  // An exactly representable mtime lets the rewrite control restore it without rounding drift.
  fs.utimesSync(sourceFile, modifiedAt, modifiedAt);
  const fixture = {
    sourceDirectory,
    sourceFile,
    capturedFile: (name: string) => path.join(root, name, "content", "LICENSE.md"),
    capture(name: string, previous?: PluginNativeNamespaceFact) {
      const capturedRoot = path.join(root, name);
      fs.mkdirSync(capturedRoot);
      return capturePluginNativeNamespace({
        sourceDirectory,
        boundary: sourceDirectory,
        capturedRoot,
        managed: false,
        copyOnly: true,
        previous,
      }).fact;
    },
  };
  const previous = phase === "fresh-copy" ? undefined : fixture.capture("first");
  if (phase === "recapture") {
    finishPluginNativeNamespace(previous!);
  }
  const name = phase === "recapture" ? "second" : "first";
  return {
    ...fixture,
    previousFile: fixture.capturedFile("first"),
    capturedFile: fixture.capturedFile(name),
    observedFile: phase === "fresh-copy" ? sourceFile : fixture.capturedFile(name),
    finish() {
      const fact = phase === "dormant-finish" ? previous! : fixture.capture(name, previous);
      finishPluginNativeNamespace(fact);
      return fact;
    },
  };
}

// Model an Endpoint-DLP stamp only after a real descriptor read, not before admission.
// Identify the inode rather than the pathname so the stimulus also follows retained links.
function changeOnRead(filename: string, change: "ctime" | "mtime" | "bytes") {
  const { readSync, statSync } = fs;
  let changed: fs.BigIntStats | undefined;
  vi.spyOn(fs, "readSync").mockImplementation((...args) => {
    const length = Reflect.apply(readSync, fs, args);
    const named = statSync(filename, { bigint: true, throwIfNoEntry: false });
    const opened = fs.fstatSync(args[0], { bigint: true });
    if (
      !changed &&
      named?.dev === opened.dev &&
      named?.ino === opened.ino &&
      // The byte rewrite must follow the copy read, not the four-byte native-magic probe.
      length >= (change === "bytes" ? originalBytes.length : 1)
    ) {
      changed = opened;
      if (change === "bytes") {
        fs.writeFileSync(filename, changedBytes);
        fs.utimesSync(filename, modifiedAt, modifiedAt);
      }
    }
    return length;
  });
  vi.spyOn(fs, "statSync").mockImplementation((file, options) => {
    if (typeof options !== "object" || !options?.bigint) {
      return statSync(file, options);
    }
    const stat =
      options.throwIfNoEntry === false
        ? statSync(file, { bigint: true, throwIfNoEntry: false })
        : statSync(file, { bigint: true });
    if (changed && stat?.dev === changed.dev && stat?.ino === changed.ino) {
      stat.ctimeNs += 1_000_000_000n;
      if (change === "mtime") {
        stat.mtimeNs += 1_000_000_000n;
      }
    }
    return stat;
  });
  return () => changed !== undefined;
}

it.each([
  { phase: "fresh-copy", change: "ctime" },
  { phase: "dormant-finish", change: "ctime" },
  { phase: "recapture", change: "ctime" },
  { phase: "fresh-copy", change: "bytes" },
  { phase: "recapture", change: "previous-bytes" },
  { phase: "fresh-copy", change: "mtime" },
  { phase: "dormant-finish", change: "mtime" },
  { phase: "recapture", change: "mtime" },
] as const)("admits only unchanged bytes during $phase ($change, #179923)", ({ phase, change }) => {
  const fixture = namespaceFixture(phase);
  let observed: (() => boolean) | undefined;
  if (change === "previous-bytes") {
    // A completed receipt must not bless edited retained bytes.
    fs.writeFileSync(fixture.previousFile, changedBytes);
  } else {
    observed = changeOnRead(fixture.observedFile, change);
  }
  if (change === "ctime") {
    const fact = fixture.finish();
    expect(fs.readFileSync(fixture.capturedFile)).toEqual(originalBytes);
    expect(fact.members["LICENSE.md"]).toMatchObject({
      sizeBytes: originalBytes.length,
      contentHash: createHash("sha256").update(originalBytes).digest("hex"),
    });
    // Accepted metadata must be recorded, or the next reuse invalidates itself.
    expect(pluginNativeNamespaceIsCurrent(fact, fixture.sourceDirectory)).toBe(true);
  } else {
    expect(() => fixture.finish()).toThrow(/Native plugin (?:directory|companion) changed/);
  }
  if (observed) {
    expect(observed()).toBe(true);
  }
  if (change === "bytes") {
    // The copy retained the old read despite the same-size/mtime source rewrite.
    expect(fs.readFileSync(fixture.capturedFile)).toEqual(originalBytes);
    expect(fs.readFileSync(fixture.sourceFile)).toEqual(changedBytes);
    expect(fs.statSync(fixture.sourceFile, { bigint: true })).toMatchObject({
      size: BigInt(originalBytes.length),
      mtimeNs: BigInt(modifiedAt.getTime()) * 1_000_000n,
    });
  }
});
