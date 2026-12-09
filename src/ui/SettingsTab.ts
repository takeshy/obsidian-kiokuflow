import { PluginSettingTab, App, Setting, requireApiVersion } from "obsidian";
import type { KiokuflowPlugin } from "src/plugin";
import { t } from "src/i18n";
import { getDriveSyncSettings, type DriveSyncSetting } from "src/ui/settings/driveSyncSettings";

export class SettingsTab extends PluginSettingTab {
  plugin: KiokuflowPlugin;

  constructor(app: App, plugin: KiokuflowPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  override getSettingDefinitions(): DriveSyncSetting[] {
    return getDriveSyncSettings({
      plugin: this.plugin,
      display: () => {
        if (requireApiVersion("1.13.0")) this.update();
        else this.renderLegacySettings();
      },
    });
  }

  override display(): void {
    this.renderLegacySettings();
  }

  private renderLegacySettings(): void {
    const { containerEl } = this;
    containerEl.empty();
    new Setting(containerEl).setName(t("driveSync.heading")).setHeading();
    for (const definition of getDriveSyncSettings({ plugin: this.plugin, display: () => this.renderLegacySettings() })) {
      if (!definition.visible) continue;
      definition.render(new Setting(containerEl).setName(definition.name).setDesc(definition.desc));
    }
  }
}
