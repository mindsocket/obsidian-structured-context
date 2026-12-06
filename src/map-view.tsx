import { dirname, isAbsolute, join, relative } from "node:path";
import { FileSystemAdapter, ItemView, Notice, type ViewStateResult, type WorkspaceLeaf } from "obsidian";
import { useEffect, useMemo, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
	assembleSpaceGraph,
	buildSpaceGraph,
	type Config,
	createSpaceContext,
	type ReadSpaceResult,
	readSpace,
	resolveFilterViewParameters,
	type SpaceContext,
	type SpaceGraph,
	type SpaceNode,
	type ValidationResult,
	validateSpace,
} from "structured-context/api";
import {
	annotationsFrom,
	type FilterParameterSpec,
	type FilterParameterValues,
	FilterViewControls,
	type FilterViewMode,
	MapView,
	MapViewControls,
	type MapViewDefinition,
	mapViewsForSchema,
	type ParameterValues,
	selectionFilter,
	viewValidationLevel,
} from "structured-context-map-views";
import { loadMapViewDefinitions } from "structured-context-map-views/node";
import type { ResolvedConfig } from "./config-source";

export const MAP_VIEW_TYPE = "structured-context-map-view";

/** What the pane shows, kept in Obsidian's view state so it survives reloads with the workspace. */
type PaneState = {
	space?: string;
	mapView?: string;
	/** Map view parameter values per map view id. */
	values?: Record<string, ParameterValues>;
	/** Filter view parameter values per map view id. */
	filterValues?: Record<string, FilterParameterValues>;
	/** Filter view presentation mode per map view id. */
	filterMode?: Record<string, FilterViewMode>;
	/** Chosen filter view name per map view id (`null` overrides a definition default to none). */
	filterView?: Record<string, string | null>;
};

/** Obsidian pane hosting map views for a space chosen from the structured-context config. */
export class MapViewPane extends ItemView {
	private root: Root | null = null;
	private state: PaneState = {};
	// Cached across renders (refreshed on open and space changes): the host reloads the space whenever the config object changes.
	private resolved: ResolvedConfig | null = null;
	/** Incremented when notes in the active space change, triggering a reload in place. */
	private revision = 0;
	private reloadTimer: number | null = null;

	constructor(
		leaf: WorkspaceLeaf,
		private readonly getConfig: () => ResolvedConfig,
		private readonly getDebounceMs: () => number = () => 500,
	) {
		super(leaf);
	}

	getViewType() {
		return MAP_VIEW_TYPE;
	}

	getDisplayText() {
		return "Map view";
	}

	getIcon() {
		return "network";
	}

	async onOpen() {
		this.contentEl.addClass("sctx-map-view");
		this.resolved = this.getConfig();
		this.root = createRoot(this.contentEl);
		this.renderHost();
	}

	getState(): Record<string, unknown> {
		return { ...super.getState(), ...this.state };
	}

	async setState(state: unknown, result: ViewStateResult) {
		this.state = toPaneState(state);
		this.renderHost();
		await super.setState(state, result);
	}

	/** Schedule an in-place reload when any note in the currently displayed space changes. */
	notifySpacesChanged(spaces: ReadonlySet<string>) {
		if (!this.state.space || !spaces.has(this.state.space)) return;
		if (this.reloadTimer) window.clearTimeout(this.reloadTimer);
		this.reloadTimer = window.setTimeout(() => {
			this.reloadTimer = null;
			this.resolved = this.getConfig();
			this.revision++;
			this.renderHost();
		}, this.getDebounceMs());
	}

	private renderHost() {
		if (!this.resolved) return;
		this.root?.render(
			<MapViewHost
				resolved={this.resolved}
				state={this.state}
				revision={this.revision}
				onStateChange={(state) => {
					this.state = state;
					this.renderHost();
					this.app.workspace.requestSaveLayout();
				}}
				onOpenSource={(path) => this.openSource(path)}
			/>,
		);
	}

	async onClose() {
		if (this.reloadTimer) window.clearTimeout(this.reloadTimer);
		this.reloadTimer = null;
		this.root?.unmount();
		this.root = null;
	}

	/** Open a node's source file in a new tab, if it lives inside this vault. */
	private openSource(absolutePath: string) {
		const adapter = this.app.vault.adapter;
		const vaultPath =
			adapter instanceof FileSystemAdapter ? relative(adapter.getBasePath(), absolutePath) : undefined;
		if (vaultPath === undefined || vaultPath.startsWith("..") || isAbsolute(vaultPath)) {
			new Notice(`Not in this vault: ${absolutePath}`);
			return;
		}
		// A new tab, so the map view stays open.
		void this.app.workspace.openLinkText(vaultPath, "", "tab");
	}
}

/** Keep only well-formed fields of saved view state. */
function toPaneState(state: unknown): PaneState {
	if (typeof state !== "object" || state === null) return {};
	const { space, mapView, values, filterValues, filterMode, filterView } = state as Record<string, unknown>;
	return {
		...(typeof space === "string" && { space }),
		...(typeof mapView === "string" && { mapView }),
		...(typeof values === "object" && values !== null && { values: values as PaneState["values"] }),
		...(parseSavedFilterValues(filterValues) && { filterValues: parseSavedFilterValues(filterValues) }),
		...(parseSavedFilterMode(filterMode) && { filterMode: parseSavedFilterMode(filterMode) }),
		...(parseSavedFilterView(filterView) && { filterView: parseSavedFilterView(filterView) }),
	};
}

function parseSavedFilterView(raw: unknown): PaneState["filterView"] | undefined {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
	const result: Record<string, string | null> = {};
	for (const [viewId, name] of Object.entries(raw as Record<string, unknown>)) {
		if (typeof name === "string" || name === null) result[viewId] = name;
	}
	return result;
}

function parseSavedFilterValues(raw: unknown): PaneState["filterValues"] | undefined {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
	const result: Record<string, FilterParameterValues> = {};
	for (const [viewId, viewParams] of Object.entries(raw as Record<string, unknown>)) {
		if (typeof viewParams !== "object" || viewParams === null || Array.isArray(viewParams)) continue;
		const clean: Record<string, string[]> = {};
		for (const [paramName, list] of Object.entries(viewParams as Record<string, unknown>)) {
			if (Array.isArray(list)) clean[paramName] = list.filter((item): item is string => typeof item === "string");
		}
		result[viewId] = clean;
	}
	return result;
}

function parseSavedFilterMode(raw: unknown): PaneState["filterMode"] | undefined {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
	const result: Record<string, FilterViewMode> = {};
	for (const [viewId, mode] of Object.entries(raw as Record<string, unknown>)) {
		if (mode === "filter" || mode === "highlight") result[viewId] = mode;
	}
	return result;
}

/** Load map view definitions for the resolved config, collecting load errors. */
function loadMapViews({ config, file }: ResolvedConfig): { definitions: MapViewDefinition[]; errors: string[] } {
	const errors: string[] = [];
	const definitions = loadMapViewDefinitions(config, {
		...(file && { configDir: dirname(file) }),
		onError: (e) => errors.push(e.message),
	});
	return { definitions, errors };
}

type LoadedSpace = {
	context: SpaceContext;
	readResult: ReadSpaceResult;
	schemaId: string | undefined;
	graph: SpaceGraph;
};

type DerivedView = {
	graph: SpaceGraph;
	highlighted?: ReadonlySet<SpaceNode["id"]>;
	filterParameters?: FilterParameterSpec[];
};

/** Read a space once and assemble its unfiltered graph so selections and validation reuse the read. */
async function loadFullSpace(spaceName: string, config: Config): Promise<LoadedSpace> {
	const context = createSpaceContext(spaceName, config);
	const readResult = await readSpace(context);
	const graph = await assembleSpaceGraph(context, { readResult });
	return { context, readResult, schemaId: context.schema.$id, graph };
}

async function deriveView(
	space: LoadedSpace,
	regionFilter: string | undefined,
	filterViewName: string | undefined,
	filterValues: FilterParameterValues | undefined,
	filterMode: FilterViewMode,
): Promise<DerivedView> {
	let filterParameters: FilterParameterSpec[] | undefined;
	let filterIds: Set<SpaceNode["id"]> | undefined;
	let skipHighlight = false;

	if (filterViewName) {
		filterParameters = resolveFilterViewParameters(space.context, filterViewName, space.graph);
		const filterParams: Record<string, string[]> = {};
		for (const [key, vals] of Object.entries(filterValues ?? {})) {
			if (vals.length > 0) filterParams[key] = [...vals];
		}
		const hasSelectedParams = filterParameters.some((param) => (filterParams[param.name]?.length ?? 0) > 0);
		// Highlighting everything before a parameter is chosen adds noise; wait until one is set.
		skipHighlight = filterMode === "highlight" && filterParameters.length > 0 && !hasSelectedParams;
		if (!skipHighlight) {
			const filterGraph = await assembleSpaceGraph(space.context, {
				filter: filterViewName,
				filterParams,
				readResult: space.readResult,
			});
			filterIds = new Set(filterGraph.nodes.keys());
		}
	}

	const regionGraph = regionFilter
		? await assembleSpaceGraph(space.context, { filter: regionFilter, readResult: space.readResult })
		: space.graph;

	if (filterIds && filterMode === "filter") {
		const intersected = [...regionGraph.nodes.values()].filter((node) => filterIds.has(node.id));
		return {
			graph: buildSpaceGraph(intersected, regionGraph.hierarchy),
			filterParameters,
		};
	}

	return {
		graph: regionGraph,
		...(filterIds && filterMode === "highlight" && !skipHighlight ? { highlighted: filterIds } : {}),
		filterParameters,
	};
}

function MapViewHost({
	resolved,
	state,
	revision,
	onStateChange,
	onOpenSource,
}: {
	resolved: ResolvedConfig;
	state: PaneState;
	revision: number;
	onStateChange: (state: PaneState) => void;
	onOpenSource: (absolutePath: string) => void;
}) {
	const { config } = resolved;
	const spaceName = state.space ?? "";
	const [data, setData] = useState<{ space: string; value: LoadedSpace }>();
	const [derived, setDerived] = useState<{ scope: string; key: string; value: DerivedView }>();
	const { definitions, definitionErrors } = useMemo(() => {
		try {
			const { definitions, errors } = loadMapViews(resolved);
			return { definitions, definitionErrors: errors };
		} catch (e) {
			return { definitions: [], definitionErrors: [e instanceof Error ? e.message : String(e)] };
		}
	}, [resolved]);
	const [spaceError, setSpaceError] = useState<string>();
	const [derivationError, setDerivationError] = useState<string>();

	useEffect(() => {
		void revision;
		setSpaceError(undefined);
		if (!spaceName) {
			setData(undefined);
			return;
		}
		// Keep previous data while reloading the same space in place; clear when switching spaces.
		setData((prev) => (prev?.space === spaceName ? prev : undefined));
		let current = true;
		loadFullSpace(spaceName, config).then(
			(value) => current && setData({ space: spaceName, value }),
			(e) => current && setSpaceError(e instanceof Error ? e.message : String(e)),
		);
		return () => {
			current = false;
		};
	}, [config, spaceName, revision]);

	const spaceData = data?.space === spaceName ? data.value : undefined;
	const available = mapViewsForSchema(definitions, spaceData?.schemaId);
	const definition = available.find((d) => d.id === state.mapView) ?? available[0];
	const values = definition ? state.values?.[definition.id] : undefined;
	const regionFilter = definition ? selectionFilter(definition, values) : undefined;
	const availableFilterViews = useMemo(
		() => (spaceData ? Object.keys(spaceData.context.views).sort((a, b) => a.localeCompare(b)) : []),
		[spaceData],
	);
	const savedFilterView = definition ? state.filterView?.[definition.id] : undefined;
	const requestedFilterViewName =
		savedFilterView === undefined ? definition?.filterView?.name : (savedFilterView ?? undefined);
	const missingFilterViewName =
		spaceData && requestedFilterViewName && !availableFilterViews.includes(requestedFilterViewName)
			? requestedFilterViewName
			: undefined;
	const activeFilterViewName =
		spaceData && requestedFilterViewName && !missingFilterViewName ? requestedFilterViewName : undefined;
	const filterValues = definition ? state.filterValues?.[definition.id] : undefined;
	const effectiveFilterMode: FilterViewMode =
		(definition ? state.filterMode?.[definition.id] : undefined) ?? definition?.filterView?.mode ?? "filter";

	const needsDerivation = Boolean(regionFilter || activeFilterViewName);
	// Same space, map view, and filter view: keep the previous graph mounted while parameter/mode changes or note edits refresh.
	const mapScope = `${spaceName}\0${definition?.id ?? ""}\0${activeFilterViewName ?? ""}`;
	const selectionKey = useMemo(
		() =>
			JSON.stringify([
				spaceName,
				regionFilter ?? null,
				activeFilterViewName ?? null,
				effectiveFilterMode,
				filterValues ?? null,
			]),
		[spaceName, regionFilter, activeFilterViewName, effectiveFilterMode, filterValues],
	);

	// Keep the last loaded filter parameter list across reloads so ticking a checkbox doesn't unmount the open dropdown.
	// Only cache a result matching the current selection key so switching filter views never stamps view A's params onto view B.
	const filterParamsScope = activeFilterViewName ? `${spaceName}\0${activeFilterViewName}` : undefined;
	const [cachedFilterParams, setCachedFilterParams] = useState<{
		scope: string;
		parameters: FilterParameterSpec[];
	}>();
	useEffect(() => {
		if (derivationError) {
			setCachedFilterParams(undefined);
		} else if (filterParamsScope && derived?.key === selectionKey && derived.value.filterParameters) {
			setCachedFilterParams({ scope: filterParamsScope, parameters: derived.value.filterParameters });
		}
	}, [filterParamsScope, derived, selectionKey, derivationError]);
	const filterParameters =
		filterParamsScope && cachedFilterParams?.scope === filterParamsScope ? cachedFilterParams.parameters : [];

	useEffect(() => {
		if (!spaceData || !needsDerivation) {
			setDerived(undefined);
			setDerivationError(undefined);
			return;
		}
		setDerivationError(undefined);
		setDerived((prev) => (prev?.scope === mapScope ? prev : undefined));
		let current = true;
		deriveView(spaceData, regionFilter, activeFilterViewName, filterValues, effectiveFilterMode).then(
			(value) => current && setDerived({ scope: mapScope, key: selectionKey, value }),
			(e) => {
				if (!current) return;
				setDerived(undefined);
				setDerivationError(e instanceof Error ? e.message : String(e));
			},
		);
		return () => {
			current = false;
		};
	}, [
		spaceData,
		needsDerivation,
		mapScope,
		regionFilter,
		activeFilterViewName,
		filterValues,
		effectiveFilterMode,
		selectionKey,
	]);

	// Unfiltered data stands in only for map views without a selection or filter view, never for a pending one.
	const shown: DerivedView | undefined = needsDerivation
		? derived?.scope === mapScope
			? derived.value
			: undefined
		: spaceData
			? { graph: spaceData.graph }
			: undefined;

	// No judge is passed, so only expression rules run (AI-judged rules cost money). Validation runs only when the view asks to show it, against the whole space, and attaches to the full graph.
	const validationLevel = definition ? viewValidationLevel(definition, values) : "off";
	const [validation, setValidation] = useState<{ space: string; result: ValidationResult }>();
	useEffect(() => {
		if (!spaceData || validationLevel === "off") {
			setValidation(undefined);
			return;
		}
		setValidation((prev) => (prev?.space === spaceName ? prev : undefined));
		let current = true;
		validateSpace(spaceData.context, { readResult: spaceData.readResult }).then(
			(result) => current && setValidation({ space: spaceName, result }),
			(e) => current && setSpaceError(e instanceof Error ? e.message : String(e)),
		);
		return () => {
			current = false;
		};
	}, [spaceData, spaceName, validationLevel]);
	const error = spaceError ?? derivationError;
	const { annotations, unattached } = useMemo(
		() =>
			spaceData && validation?.space === spaceName
				? annotationsFrom(validation.result, spaceData.graph)
				: { annotations: undefined, unattached: [] },
		[spaceData, validation, spaceName],
	);

	const setValue = (name: string, value: unknown) => {
		if (!definition) return;
		onStateChange({
			...state,
			values: { ...state.values, [definition.id]: { ...values, [name]: value } },
		});
	};

	const setFilterValue = (name: string, next: string[]) => {
		if (!definition) return;
		onStateChange({
			...state,
			filterValues: { ...state.filterValues, [definition.id]: { ...filterValues, [name]: next } },
		});
	};

	const setFilterMode = (mode: FilterViewMode) => {
		if (!definition) return;
		onStateChange({
			...state,
			filterMode: { ...state.filterMode, [definition.id]: mode },
		});
	};

	const setFilterView = (name: string | undefined) => {
		if (!definition) return;
		onStateChange({
			...state,
			filterView: { ...state.filterView, [definition.id]: name ?? null },
			filterValues: { ...state.filterValues, [definition.id]: {} },
		});
	};

	const spacePath = config.spaces.find((s) => s.name === spaceName)?.path;
	const openNode = (node: SpaceNode) => {
		const file = node.source?.file;
		if (spacePath && file) onOpenSource(join(spacePath, file));
	};

	const showFilterControls = Boolean(requestedFilterViewName || availableFilterViews.length > 0);
	const hasControls = Boolean(definition && (definition.parameters.length > 0 || showFilterControls));

	return (
		<div className="sctx-map-view-host">
			<div className="sctx-map-view-toolbar">
				<select
					className="dropdown"
					value={spaceName}
					onChange={(e) =>
						onStateChange({
							...state,
							space: e.target.value,
							mapView: undefined,
							filterValues: undefined,
							filterMode: undefined,
							filterView: undefined,
						})
					}
					aria-label="Space"
				>
					<option value="">Choose a space…</option>
					{config.spaces.map((s) => (
						<option key={s.name} value={s.name}>
							{s.name}
						</option>
					))}
				</select>
				{available.length > 0 && (
					<select
						className="dropdown"
						value={definition?.id}
						onChange={(e) => onStateChange({ ...state, mapView: e.target.value })}
						aria-label="Map view"
					>
						{available.map((d) => (
							<option key={d.id} value={d.id}>
								{d.title}
							</option>
						))}
					</select>
				)}
			</div>
			{definition && hasControls && (
				<div className="sctx-map-view-parameters">
					<MapViewControls definition={definition} values={values ?? {}} onChange={setValue} />
					{showFilterControls && (
						<FilterViewControls
							parameters={filterParameters}
							values={filterValues ?? {}}
							mode={effectiveFilterMode}
							onChange={setFilterValue}
							onModeChange={setFilterMode}
							availableViews={availableFilterViews}
							viewName={requestedFilterViewName}
							onViewChange={setFilterView}
						/>
					)}
				</div>
			)}
			{missingFilterViewName && (
				<p className="sctx-map-view-notice">
					Filter view "{missingFilterViewName}" is not defined in this space or its schema.
				</p>
			)}
			{definitionErrors.map((msg) => (
				<p key={msg} className="sctx-map-view-error">
					{msg}
				</p>
			))}
			{error && <p className="sctx-map-view-error">{error}</p>}
			{spaceData && !definition && <p>No map view applies to this space's schema.</p>}
			{unattached.length > 0 && (
				<details className="sctx-map-view-unattached">
					<summary>
						{unattached.length} validation {unattached.length === 1 ? "result isn't" : "results aren't"} on
						a node
					</summary>
					<ul>
						{unattached.map((u, i) => {
							const file = u.location?.file;
							return (
								// biome-ignore lint/suspicious/noArrayIndexKey: a static list with no stable id
								<li key={i}>
									{u.severity} · {u.source}: {u.message}
									{file && spacePath && (
										<>
											{" "}
											<button
												type="button"
												className="sctx-map-view-link"
												onClick={() => onOpenSource(join(spacePath, file))}
											>
												{file}
											</button>
										</>
									)}
								</li>
							);
						})}
					</ul>
				</details>
			)}
			<div className="sctx-map-view-body">
				{shown && definition && (
					<MapView
						definition={definition}
						graph={shown.graph}
						values={values}
						annotations={annotations}
						highlighted={shown.highlighted}
						onNodeSelect={openNode}
					/>
				)}
			</div>
		</div>
	);
}
