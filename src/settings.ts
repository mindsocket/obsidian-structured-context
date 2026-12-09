import { isAbsolute, relative } from "node:path";
import {
	AbstractInputSuggest,
	type App,
	Modal,
	Notice,
	PluginSettingTab,
	Setting,
	type SettingDefinitionItem,
	type TextComponent,
	TFolder,
} from "obsidian";
import type { SpaceSetting } from "./config-source";
import type StructuredContextPlugin from "./main";
import { addSpaceTarget, addSpaceToConfig, vaultConfigPath } from "./vault-config";

export interface PluginSettings {
	debounceMs: number;
}

export const DEFAULT_SETTINGS: PluginSettings = {
	debounceMs: 1500,
};

function validateDebounce(value: number): string | undefined {
	return Number.isInteger(value) ? undefined : "Enter a whole number of milliseconds";
}

class VaultFolderSuggest extends AbstractInputSuggest<TFolder> {
	getSuggestions(query: string): TFolder[] {
		const lq = query.toLowerCase();
		return this.app.vault
			.getAllLoadedFiles()
			.filter((f): f is TFolder => f instanceof TFolder && f.path.toLowerCase().includes(lq))
			.slice(0, 50);
	}

	renderSuggestion(folder: TFolder, el: HTMLElement): void {
		el.setText(folder.path);
	}

	selectSuggestion(folder: TFolder, _evt: MouseEvent | KeyboardEvent): void {
		this.setValue(folder.path);
		this.close();
	}
}

/** A schema choice: a bundled or plugin schema by name, or a .json file in the vault by vault-relative path. */
interface SchemaOption {
	value: string;
	detail: string;
}

class SchemaSuggest extends AbstractInputSuggest<SchemaOption> {
	constructor(
		app: App,
		inputEl: HTMLInputElement,
		private readonly named: SchemaOption[],
	) {
		super(app, inputEl);
	}

	getSuggestions(query: string): SchemaOption[] {
		const lq = query.toLowerCase();
		const files = this.app.vault
			.getFiles()
			.filter((f) => f.extension === "json")
			.map((f) => ({ value: f.path, detail: "vault" }));
		return [...this.named, ...files]
			.filter((o) => o.value.toLowerCase().includes(lq) || o.detail.toLowerCase().includes(lq))
			.slice(0, 50);
	}

	renderSuggestion(option: SchemaOption, el: HTMLElement): void {
		el.setText(option.value);
		el.createEl("small", { text: ` ${option.detail}`, cls: "setting-item-description" });
	}

	selectSuggestion(option: SchemaOption, _evt: MouseEvent | KeyboardEvent): void {
		this.setValue(option.value);
		this.close();
	}
}

class AddSpaceModal extends Modal {
	private readonly onSubmit: (space: SpaceSetting, useVaultConfig: boolean) => void;
	private nameInput!: TextComponent;
	private pathInput!: TextComponent;
	private schemaInput!: TextComponent;

	/**
	 * `target` is the config file the space is saved to. When that is an existing config elsewhere,
	 * `canUseVaultConfig` offers a new .sctx/config.json in the vault instead.
	 */
	constructor(
		app: App,
		private readonly schemas: SchemaOption[],
		private readonly target: string,
		private readonly canUseVaultConfig: boolean,
		onSubmit: (space: SpaceSetting, useVaultConfig: boolean) => void,
	) {
		super(app);
		this.onSubmit = onSubmit;
	}

	onOpen(): void {
		const { contentEl } = this;
		contentEl.createEl("h3", { text: "Add space" });

		new Setting(contentEl)
			.setName("Name")
			.setDesc("Lowercase letters, numbers, hyphens and underscores")
			.addText((text) => {
				this.nameInput = text;
			});

		new Setting(contentEl)
			.setName("Path")
			.setDesc("Vault-relative path to the space directory")
			.addText((text) => {
				this.pathInput = text;
				new VaultFolderSuggest(this.app, text.inputEl);
			});

		new Setting(contentEl)
			.setName("Schema")
			.setDesc("A bundled or plugin schema, or a JSON file in your vault. Default: strategy_general.json")
			.addText((text) => {
				this.schemaInput = text;
				new SchemaSuggest(this.app, text.inputEl, this.schemas);
			});

		contentEl.createEl("p", { text: `Saves to ${this.target}`, cls: "setting-item-description" });

		const buttons = new Setting(contentEl).addButton((btn) =>
			btn
				.setButtonText("Save")
				.setCta()
				.onClick(() => this.submit(false)),
		);
		if (this.canUseVaultConfig) {
			buttons.addButton((btn) =>
				btn.setButtonText("Save to new vault-level config").onClick(() => this.submit(true)),
			);
		}
		buttons.addButton((btn) => btn.setButtonText("Cancel").onClick(() => this.close()));
	}

	private submit(useVaultConfig: boolean): void {
		// Read the inputs directly: choosing a suggestion sets the value without firing change events.
		const name = this.nameInput.getValue().trim();
		const path = this.pathInput.getValue().trim();
		const schema = this.schemaInput.getValue().trim();
		if (!/^[a-z0-9_-]+$/.test(name)) {
			new Notice("Space name must only contain lowercase letters, numbers, hyphens, and underscores.");
			return;
		}
		if (!path) {
			new Notice("Path is required.");
			return;
		}
		this.onSubmit({ name, path, ...(schema ? { schema } : {}) }, useVaultConfig);
		this.close();
	}

	onClose(): void {
		this.contentEl.empty();
	}
}

export class StructuredContextSettingTab extends PluginSettingTab {
	plugin: StructuredContextPlugin;

	constructor(app: App, plugin: StructuredContextPlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	getSettingDefinitions(): SettingDefinitionItem[] {
		// The config file can change outside Obsidian; show it as it is now
		this.plugin.refreshConfig();
		const { config, error, file } = this.plugin.resolvedConfig;
		const base = this.plugin.vaultBasePath();
		return [
			{
				name: "Config file",
				desc: file ?? "No config found. Adding a space creates a .sctx/config.json in your vault.",
			},
			{
				name: "Config problem",
				searchable: false,
				visible: error !== undefined,
				render: (setting) => {
					setting.setName("Config problem").setDesc(error ?? "");
					setting.descEl.addClass("mod-warning");
				},
			},
			{
				type: "list",
				heading: "Spaces",
				emptyState: "No spaces configured",
				addItem: { name: "Add space", action: () => void this.openSpaceModal(base) },
				items: config.spaces.map((space) => {
					const outside = this.isOutsideVault(base, space.path);
					const desc = outside ? `${space.path} · outside this vault` : space.path;
					return {
						name: space.name,
						desc,
						render: (setting: Setting) => {
							setting.setName(space.name).setDesc(desc);
							if (outside) setting.settingEl.addClass("sctx-outside-vault");
						},
					};
				}),
			},
			{
				name: "Validation debounce (ms)",
				desc: "Wait after an edit before re-validating",
				// Read live by the modify handler, so saving needs no config rebuild
				control: { type: "number", key: "debounceMs", min: 0, step: 1, validate: validateDebounce },
			},
		];
	}

	private isOutsideVault(base: string, path: string): boolean {
		const rel = relative(base, path);
		return rel.startsWith("..") || isAbsolute(rel);
	}

	private async openSpaceModal(base: string): Promise<void> {
		const schemas = (await this.plugin.availableSchemas())
			.filter((l) => !l.partial && l.source !== "configured")
			.map((l) => ({ value: l.schema, detail: l.source === "core" ? "bundled" : l.source }));
		const { file } = this.plugin.resolvedConfig;
		const canUseVaultConfig = file !== undefined && file !== vaultConfigPath(base);
		new AddSpaceModal(this.app, schemas, addSpaceTarget(base, file), canUseVaultConfig, (space, useVaultConfig) => {
			try {
				addSpaceToConfig(
					base,
					addSpaceTarget(base, file, useVaultConfig),
					space,
					schemas.map((s) => s.value),
				);
			} catch (e) {
				new Notice(e instanceof Error ? e.message : String(e));
				return;
			}
			void this.plugin.saveSettings().then(() => this.update());
		}).open();
	}
}
