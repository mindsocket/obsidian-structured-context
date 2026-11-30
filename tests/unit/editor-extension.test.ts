import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { EditorState, Text } from "@codemirror/state";
import type { FileValidationResult, NodeId, ValidationIssue } from "structured-context/types";
import { planDecorations, setValidationResult, validationField } from "../../src/editor-extension";

type Issue = Omit<ValidationIssue, "key">;

const issue = (message: string, extra: Partial<Issue> = {}): Issue => ({
	kind: "schema",
	message,
	severity: "error",
	nodeId: "n.md" as NodeId,
	...extra,
});

/** A result with these issues, each keyed as structured-context keys it */
function result(byKey: Record<string, Issue> = {}): FileValidationResult {
	const issues = Object.entries(byKey).map(([key, i]) => ({ ...i, key }) as ValidationIssue);
	const errorCount = issues.filter((i) => i.severity === "error").length;
	return {
		file: "/vault/n.md",
		label: "n.md",
		space: "s",
		issues,
		errorCount,
		warningCount: issues.length - errorCount,
		inSpace: true,
	};
}

const DOC = Text.of(["---", "type: goal", "status: nope", "title: T", "---", "", "Body"]);

describe("planDecorations", () => {
	it("places an issue with location.line on that line regardless of kind", () => {
		const plan = planDecorations(
			DOC,
			result({
				"schema:/status:enum:active": issue("status: must be one of active", {
					location: { field: "status", sourceKey: "status", line: 3 },
				}),
				"broken-link:parent:Missing": issue("Link target not found", {
					kind: "broken-link",
					location: { field: "parent", sourceKey: "parent", line: 4 },
				}),
			}),
		);
		assert.deepEqual(plan.lines, [
			{ line: 3, issues: [{ severity: "error", message: "status: must be one of active" }] },
			{ line: 4, issues: [{ severity: "error", message: "Link target not found" }] },
		]);
		assert.deepEqual(plan.panel, []);
	});

	it("puts issues without a location.line in the panel after the frontmatter", () => {
		const plan = planDecorations(
			DOC,
			result({
				"rule:my-rule": issue("rule failed", { kind: "rule" }),
				"schema:/missing:required": issue("missing is required", { location: { field: "missing" } }),
			}),
		);
		assert.equal(plan.panelAfterLine, 5);
		assert.deepEqual(plan.lines, []);
		assert.deepEqual(plan.panel, [
			{ severity: "error", message: "rule failed" },
			{ severity: "error", message: "missing is required" },
		]);
	});

	it("puts an issue whose location.line is outside the document in the panel", () => {
		const plan = planDecorations(
			DOC,
			result({ "schema:/status:enum": issue("stale line", { location: { field: "status", line: 99 } }) }),
		);
		assert.equal(plan.lines.length, 0);
		assert.equal(plan.panel.length, 1);
	});

	it("shows warnings and info as distinct severities", () => {
		const plan = planDecorations(
			DOC,
			result({
				"rule:warn": issue("warned", { kind: "rule", severity: "warning" }),
				"rule:info": issue("fyi", { kind: "rule", severity: "info" }),
			}),
		);
		assert.deepEqual(
			plan.panel.map((p) => p.severity),
			["warning", "info"],
		);
	});

	it("lists errors before warnings before info, on a line and in the panel", () => {
		const statusLoc = { location: { field: "status", sourceKey: "status", line: 3 } };
		const plan = planDecorations(
			DOC,
			result({
				"rule:i": issue("info", { kind: "rule", severity: "info" }),
				"schema:/status:c": issue("line info", { severity: "info", ...statusLoc }),
				"rule:w": issue("warn", { kind: "rule", severity: "warning" }),
				"schema:/status:b": issue("line warn", { severity: "warning", ...statusLoc }),
				"schema:/status:a": issue("err", statusLoc),
				"rule:e": issue("rule err", { kind: "rule" }),
			}),
		);
		assert.deepEqual(
			plan.lines[0]?.issues.map((i) => i.severity),
			["error", "warning", "info"],
		);
		assert.deepEqual(
			plan.panel.map((i) => i.severity),
			["error", "warning", "info"],
		);
	});

	it("puts unlocated issues in the panel at the top when there is no frontmatter", () => {
		const plan = planDecorations(
			Text.of(["No frontmatter", "here"]),
			result({ "rule:x": issue("x", { kind: "rule" }) }),
		);
		assert.equal(plan.lines.length, 0);
		assert.equal(plan.panelAfterLine, 0);
		assert.equal(plan.panel.length, 1);
	});

	it("puts frontmatter-line issues in the panel when the Properties widget hides frontmatter", () => {
		const plan = planDecorations(
			DOC,
			result({
				"schema:/status:enum": issue("status: bad", { location: { field: "status", line: 3 } }),
			}),
			true,
		);
		assert.equal(plan.lines.length, 0);
		assert.deepEqual(
			plan.panel.map((i) => i.message),
			["status: bad"],
		);
	});

	it("sets panelAfterLine to 0 for an unterminated frontmatter block", () => {
		const plan = planDecorations(
			Text.of(["---", "status: x", "no end"]),
			result({ "rule:x": issue("x", { kind: "rule" }) }),
		);
		assert.equal(plan.panelAfterLine, 0);
		assert.equal(plan.panel.length, 1);
	});

	it("plans nothing for a clean result", () => {
		assert.deepEqual(planDecorations(DOC, result()), { lines: [], panel: [], panelAfterLine: 5 });
	});
});

describe("validationField", () => {
	const rangesOf = (state: EditorState) => {
		const out: Array<{ from: number; block: boolean; cls?: string }> = [];
		const cursor = state.field(validationField).iter();
		while (cursor.value) {
			const spec = cursor.value.spec as { block?: boolean; class?: string };
			out.push({ from: cursor.from, block: !!spec.block, cls: spec.class });
			cursor.next();
		}
		return out;
	};
	const start = () => EditorState.create({ doc: DOC, extensions: [validationField] });
	const statusLoc = { location: { field: "status", sourceKey: "status", line: 3 } };

	it("starts empty", () => {
		assert.deepEqual(rangesOf(start()), []);
	});

	it("adds a line highlight, an inline widget per issue and a block panel, in document order", () => {
		const state = start().update({
			effects: setValidationResult.of({
				result: result({
					"schema:/status:a": issue("err", statusLoc),
					"rule:r": issue("rule", { kind: "rule" }),
					"schema:/status:b": issue("warn", { severity: "warning", ...statusLoc }),
				}),
			}),
		}).state;
		const ranges = rangesOf(state);
		assert.equal(ranges.filter((r) => r.cls === "sctx-issue-line sctx-error").length, 1);
		assert.equal(ranges.filter((r) => !r.block && r.cls === undefined).length, 2);
		assert.equal(ranges.filter((r) => r.block).length, 1);
		assert.deepEqual(
			ranges.map((r) => r.from),
			[...ranges.map((r) => r.from)].sort((a, b) => a - b),
		);
	});

	it("clears when the result is null", () => {
		const withIssues = start().update({
			effects: setValidationResult.of({ result: result({ "rule:r": issue("rule", { kind: "rule" }) }) }),
		}).state;
		assert.equal(rangesOf(withIssues).length, 1);
		assert.deepEqual(rangesOf(withIssues.update({ effects: setValidationResult.of(null) }).state), []);
	});

	it("tints a line by its worst severity", () => {
		const state = start().update({
			effects: setValidationResult.of({
				result: result({ "schema:/status:b": issue("warn", { severity: "warning", ...statusLoc }) }),
			}),
		}).state;
		assert.ok(rangesOf(state).some((r) => r.cls === "sctx-issue-line sctx-warning"));
	});
});
