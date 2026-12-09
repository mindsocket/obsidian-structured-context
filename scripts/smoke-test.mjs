// Install the release assets into a throwaway vault and load the plugin outside Obsidian, so a bad
// bundle or a missing runtime file fails here rather than after a release. Run `npm run build` first.
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const vault = mkdtempSync(join(tmpdir(), "sctx-obsidian-smoke-"));
try {
	// Only what a GitHub release carries: main.js, manifest.json, styles.css.
	const pluginDir = join(vault, ".obsidian/plugins/structured-context");
	mkdirSync(pluginDir, { recursive: true });
	for (const [from, to] of [
		["dist/main.js", "main.js"],
		["dist/manifest.json", "manifest.json"],
		["dist/styles.css", "styles.css"],
	]) {
		assert.ok(existsSync(join(root, from)), `${from} missing; run npm run build first`);
		cpSync(join(root, from), join(pluginDir, to));
	}
	cpSync(join(root, "tests/smoke/vault/notes"), join(vault, "notes"), { recursive: true });

	// `obsidian` and CodeMirror are external to the bundle and supplied by the app. Resolve obsidian to the
	// stub, and CodeMirror from this repo's devDependencies.
	const Module = createRequire(import.meta.url)("node:module");
	const resolveFilename = Module._resolveFilename;
	Module._resolveFilename = function (request, ...rest) {
		if (request === "obsidian") return join(root, "tests/smoke/stubs/obsidian/index.js");
		if (request.startsWith("@codemirror/"))
			return resolveFilename.call(
				this,
				request,
				{ ...rest[0], paths: [join(root, "node_modules")] },
				...rest.slice(1),
			);
		return resolveFilename.call(this, request, ...rest);
	};

	const { FileSystemAdapter } = createRequire(import.meta.url)("obsidian");
	const manifest = JSON.parse(readFileSync(join(pluginDir, "manifest.json"), "utf8"));
	// Obsidian Sync Standard rejects files over 5 MiB.
	const MAX_BUNDLE_BYTES = 5 * 1024 * 1024;
	const WARN_BUNDLE_BYTES = 4.5 * 1024 * 1024;
	const bundleBytes = statSync(join(pluginDir, "main.js")).size;
	const bundleMb = (bundleBytes / (1024 * 1024)).toFixed(2);
	if (bundleBytes > WARN_BUNDLE_BYTES && bundleBytes <= MAX_BUNDLE_BYTES) {
		console.warn(`warning: dist/main.js is ${bundleMb} MiB (approaching 5 MiB Obsidian Sync Standard limit)`);
	}
	assert.ok(
		bundleBytes <= MAX_BUNDLE_BYTES,
		`dist/main.js is ${bundleMb} MiB, exceeding the 5 MiB Obsidian Sync Standard limit`,
	);

	// Obsidian community plugin review rejects runtime <script> creation, React's setImmediate path must be
	// stripped, and CLI-only renderers (miro, map-views) must stay out of the bundle.
	const bundle = readFileSync(join(pluginDir, "main.js"), "utf8");
	for (const [label, pattern] of [
		["createElement('script')", /\bcreateElement\s*\(\s*["']script["']\s*\)/],
		["React scheduler setImmediate", /\btypeof\s+setImmediate\b/],
		["MIRO_TOKEN", /\bMIRO_TOKEN\b/],
		["embedded HTML page", /<!doctype/i],
	]) {
		assert.equal(pattern.test(bundle), false, `dist/main.js must not contain ${label}`);
	}
	const PluginClass = createRequire(join(pluginDir, "main.js"))(join(pluginDir, "main.js"));
	const Plugin = PluginClass.default ?? PluginClass;

	const app = {
		vault: { adapter: new FileSystemAdapter(vault), on() {} },
		workspace: {
			on() {},
			onLayoutReady(cb) {
				cb();
			},
			getActiveFile: () => null,
			getActiveViewOfType: () => null,
			getLeaf: () => ({}),
		},
	};
	const load = async (savedData) => {
		const plugin = new Plugin(app, { ...manifest, dir: ".obsidian/plugins/structured-context" });
		plugin.savedData = savedData;
		await plugin.onload();
		return plugin;
	};
	const check = async (plugin, label) => {
		const results = {};
		for (const name of ["valid-goal", "invalid-type"]) {
			results[name] = await plugin.validator.validate(join(vault, "notes", `${name}.md`));
		}
		assert.ok(results["valid-goal"], `${label}: valid note was not found in the space`);
		assert.equal(
			results["valid-goal"].errorCount,
			0,
			`${label}: valid note failed: ${JSON.stringify(results["valid-goal"])}`,
		);
		assert.ok(results["invalid-type"]?.errorCount > 0, `${label}: invalid note passed validation`);
		plugin.onunload();
	};

	// A .sctx.json at the vault root, found by discovery
	writeFileSync(
		join(vault, ".sctx.json"),
		JSON.stringify({ spaces: [{ name: "smoke", path: "notes", schema: "strategy_general.json" }] }),
	);
	const discovered = await load({});
	assert.equal(discovered.resolvedConfig.file, join(vault, ".sctx.json"));
	await check(discovered, "vault .sctx.json");

	// The schemas offered when adding a space come from structured-context's listSchemas
	const offered = await discovered.availableSchemas();
	assert.ok(
		offered.some((l) => l.source === "core" && l.schema === "strategy_general.json" && !l.partial),
		"bundled schemas were not listed",
	);
	console.log(`smoke ok (main.js: ${bundleMb} MiB)`);
} finally {
	rmSync(vault, { recursive: true, force: true });
}
// React's scheduler opens a MessageChannel at load time once setImmediate is stripped; in Node that keeps the loop alive.
process.exit(0);
