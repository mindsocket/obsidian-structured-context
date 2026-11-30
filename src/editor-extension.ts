import { RangeSetBuilder, StateEffect, StateField, type Text } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, WidgetType } from "@codemirror/view";
import type { FileValidationResult, ValidationIssue } from "structured-context/types";

export type Severity = ValidationIssue["severity"];

const SEVERITY_ORDER: Severity[] = ["error", "warning", "info"];
const GLYPH: Record<Severity, string> = { error: "✖", warning: "⚠", info: "ⓘ" };

/** A validation result to show in the editor. */
export interface ShownResult {
	result: FileValidationResult;
	/** Obsidian's Properties widget is drawn in place of the frontmatter lines, so there are none to highlight. */
	propertiesWidget?: boolean;
}

export const setValidationResult = StateEffect.define<ShownResult | null>();

export interface PlannedIssue {
	severity: Severity;
	message: string;
}

/** What to draw for a validation result: issues tied to a frontmatter line, and the rest. */
export interface DecorationPlan {
	/** Frontmatter lines (1-indexed) with issues, errors first. */
	lines: Array<{ line: number; issues: PlannedIssue[] }>;
	/** Issues not tied to a property, shown in a panel after the frontmatter. */
	panel: PlannedIssue[];
	/** 1-indexed line the panel follows, or 0 for the top of the document. */
	panelAfterLine: number;
}

class InlineIssueWidget extends WidgetType {
	constructor(readonly issue: PlannedIssue) {
		super();
	}

	toDOM(): HTMLElement {
		return createSpan({
			cls: `sctx-inline-issue sctx-${this.issue.severity}`,
			attr: { "aria-label": this.issue.message },
			text: ` ${GLYPH[this.issue.severity]} ${this.issue.message}`,
		});
	}

	eq(other: InlineIssueWidget): boolean {
		return this.issue.severity === other.issue.severity && this.issue.message === other.issue.message;
	}

	ignoreEvent(): boolean {
		return false;
	}
}

class IssuePanelWidget extends WidgetType {
	constructor(readonly issues: PlannedIssue[]) {
		super();
	}

	toDOM(): HTMLElement {
		const div = createDiv({ cls: `sctx-issue-panel sctx-${worst(this.issues)}` });
		for (const issue of this.issues) {
			const item = div.createDiv({ cls: `sctx-issue-item sctx-${issue.severity}` });
			item.createSpan({ cls: "sctx-glyph", text: GLYPH[issue.severity] });
			item.append(` ${issue.message}`);
		}
		return div;
	}

	eq(other: IssuePanelWidget): boolean {
		return JSON.stringify(this.issues) === JSON.stringify(other.issues);
	}

	ignoreEvent(): boolean {
		return false;
	}
}

function worst(issues: PlannedIssue[]): Severity {
	return SEVERITY_ORDER.find((sev) => issues.some((i) => i.severity === sev)) ?? "info";
}

function bySeverity(a: PlannedIssue, b: PlannedIssue): number {
	return SEVERITY_ORDER.indexOf(a.severity) - SEVERITY_ORDER.indexOf(b.severity);
}

const MAX_FRONTMATTER_LINES = 200;

/** 1-indexed closing `---` line of the frontmatter block, or null if there is no closed frontmatter. */
function findFrontmatterEndLine(doc: Text): number | null {
	if (doc.lines < 3) return null;
	if (doc.line(1).text.trim() !== "---") return null;

	for (let i = 2; i <= Math.min(doc.lines, MAX_FRONTMATTER_LINES); i++) {
		if (doc.line(i).text.trim() === "---") return i;
	}
	return null;
}

export function planDecorations(doc: Text, result: FileValidationResult, propertiesWidget = false): DecorationPlan {
	const fmEndLine = findFrontmatterEndLine(doc);
	const byLine = new Map<number, PlannedIssue[]>();
	const panel: PlannedIssue[] = [];

	for (const { severity, message, location } of result.issues) {
		const issue = { severity, message };
		const line = location?.line;
		const inHiddenFrontmatter = propertiesWidget && fmEndLine !== null && line !== undefined && line <= fmEndLine;
		const lineNum = line !== undefined && line >= 1 && line <= doc.lines && !inHiddenFrontmatter ? line : undefined;
		if (lineNum === undefined) {
			panel.push(issue);
		} else {
			byLine.set(lineNum, [...(byLine.get(lineNum) ?? []), issue]);
		}
	}

	return {
		lines: [...byLine.entries()]
			.sort(([a], [b]) => a - b)
			.map(([line, issues]) => ({ line, issues: issues.sort(bySeverity) })),
		panel: panel.sort(bySeverity),
		panelAfterLine: fmEndLine ?? 0,
	};
}

function buildDecorations(doc: Text, { result, propertiesWidget }: ShownResult): DecorationSet {
	const plan = planDecorations(doc, result, propertiesWidget);
	const builder = new RangeSetBuilder<Decoration>();

	// RangeSetBuilder requires ranges in non-decreasing `from` order, which the plan's line order gives
	for (const { line: lineNum, issues } of plan.lines) {
		const line = doc.line(lineNum);
		builder.add(line.from, line.from, Decoration.line({ class: `sctx-issue-line sctx-${worst(issues)}` }));
		for (const issue of issues) {
			// side:1 = after existing content
			builder.add(line.to, line.to, Decoration.widget({ widget: new InlineIssueWidget(issue), side: 1 }));
		}
	}

	if (plan.panel.length > 0) {
		const insertPos = plan.panelAfterLine > 0 ? doc.line(plan.panelAfterLine).to : 0;
		builder.add(
			insertPos,
			insertPos,
			Decoration.widget({ widget: new IssuePanelWidget(plan.panel), side: 1, block: true }),
		);
	}

	return builder.finish();
}

export const validationField = StateField.define<DecorationSet>({
	create: () => Decoration.none,
	update(decorations, tr) {
		decorations = decorations.map(tr.changes);
		for (const effect of tr.effects) {
			if (effect.is(setValidationResult)) {
				decorations = effect.value ? buildDecorations(tr.state.doc, effect.value) : Decoration.none;
			}
		}
		return decorations;
	},
	provide: (field) => EditorView.decorations.from(field),
});
