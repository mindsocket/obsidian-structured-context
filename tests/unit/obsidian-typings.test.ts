import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

const ROOT = process.cwd();

function compareSemver(a: string, b: string): number {
	const pa = a.split(".").map(Number);
	const pb = b.split(".").map(Number);
	for (let i = 0; i < 3; i++) {
		const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
		if (diff !== 0) return diff;
	}
	return 0;
}

/** Named symbols imported from `"obsidian"` across `src/`. */
function collectObsidianImports(): Set<string> {
	const srcDir = join(ROOT, "src");
	const imports = new Set<string>();
	const importBlock = /import\s+(?:type\s+)?\{([^}]+)\}\s+from\s+["']obsidian["']/g;
	for (const entry of readdirSync(srcDir, { recursive: true })) {
		const file = String(entry);
		if (!file.endsWith(".ts") && !file.endsWith(".tsx")) continue;
		const content = readFileSync(join(srcDir, file), "utf8");
		for (const match of content.matchAll(importBlock)) {
			for (const part of (match[1] ?? "").split(",")) {
				const cleaned = part
					.replace(/^\s*type\s+/, "")
					.split(/\s+as\s+/)[0]
					?.trim();
				if (cleaned) imports.add(cleaned);
			}
		}
	}
	return imports;
}

/** Exported top-level declarations in `node_modules/obsidian/obsidian.d.ts` mapped to their earliest `@since` version. */
function parseObsidianTypings(): Map<string, string | undefined> {
	const source = readFileSync(join(ROOT, "node_modules/obsidian/obsidian.d.ts"), "utf8");
	const symbols = new Map<string, string | undefined>();
	const declRe =
		/(?:\/\*\*((?:(?!\*\/)[\s\S])*)\*\/\s*)?^export\s+(?:declare\s+)?(?:abstract\s+)?(?:class|interface|type|function|enum|const|let|var)\s+(\w+)/gm;
	for (const match of source.matchAll(declRe)) {
		const doc = match[1] ?? "";
		const name = match[2];
		if (!name) continue;
		const since = /@since\s+(\d+\.\d+\.\d+)/.exec(doc)?.[1];
		const prev = symbols.get(name);
		if (!symbols.has(name) || (since && prev && compareSemver(since, prev) < 0)) {
			symbols.set(name, since);
		}
	}
	return symbols;
}

describe("obsidian.d.ts typings guard", () => {
	it("every obsidian symbol imported in src/ exists in obsidian.d.ts and satisfies manifest.minAppVersion", () => {
		const manifest = JSON.parse(readFileSync(join(ROOT, "manifest.json"), "utf8")) as { minAppVersion: string };
		const imported = collectObsidianImports();
		const typings = parseObsidianTypings();

		assert.ok(imported.size > 0, "expected at least one obsidian import in src/");

		for (const symbol of imported) {
			assert.ok(
				typings.has(symbol),
				`src/ imports "${symbol}" from "obsidian", which is missing from obsidian.d.ts`,
			);
			const since = typings.get(symbol);
			if (since) {
				assert.ok(
					compareSemver(since, manifest.minAppVersion) <= 0,
					`"${symbol}" requires Obsidian ${since} (@since ${since}), newer than manifest.minAppVersion (${manifest.minAppVersion})`,
				);
			}
		}
	});
});
