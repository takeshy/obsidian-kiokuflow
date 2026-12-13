import { Notice, SecretComponent, type Setting } from "obsidian";
import { t } from "src/i18n";
import { ConfirmModal } from "src/ui/components/ConfirmModal";
import { DriveTrashModal } from "src/ui/components/DriveTrashModal";
import { DriveConflictBackupModal } from "src/ui/components/DriveConflictBackupModal";
import { DriveTempFilesModal } from "src/ui/components/DriveTempFilesModal";
import { formatError } from "src/utils/error";
import type { SettingsContext } from "./settingsContext";

export interface DriveSyncSetting {
  name: string;
  desc: string;
  visible: boolean;
  render: (setting: Setting) => void;
}

export function getDriveSyncSettings(ctx: SettingsContext): DriveSyncSetting[] {
  const { plugin, display } = ctx;
  const app = plugin.app;
  const driveSync = plugin.settings.driveSync;
  const syncManager = plugin.driveSyncManager;

  const enabled = driveSync.enabled;
  const configured = enabled && Boolean(driveSync.encryptedAuth);
  const unlocked = configured && Boolean(syncManager?.isUnlocked);
  const settings: DriveSyncSetting[] = [];
  let backupToken = "";
  const add = (
    name: string,
    desc: string,
    visible: boolean,
    render: DriveSyncSetting["render"],
  ): void => {
    settings.push({ name, desc, visible, render });
  };

  // Enable toggle
  add(t("driveSync.enable"), t("driveSync.enableDesc"), true, (setting) => {
    setting.addToggle((toggle) =>
      toggle.setValue(driveSync.enabled).onChange((value) => {
        void (async () => {
          plugin.settings.driveSync.enabled = value;
          await plugin.saveSettings();
          if (!value) syncManager?.lock();
          plugin.setupDriveSyncUI();
          display();
        })();
      })
    );
  });

  add(t("merge.title"), t("merge.help"), enabled, setting => {
    setting.addDropdown(dropdown => dropdown.addOption("off", t("merge.off"))
      .addOption("review", t("merge.review")).addOption("auto", t("merge.auto"))
      .setValue(driveSync.mergeMode ?? "review").onChange(async value => {
        driveSync.mergeMode = value === "auto" || value === "off" ? value : "review";
        await plugin.saveSettings();
      }));
  });
  add(t("merge.provider"), t("merge.providerHelp"), enabled, setting => {
    setting.addDropdown(dropdown => {
      dropdown.addOption("", t("merge.only"));
      for (const [id, provider] of plugin.mergeProviders.providers) dropdown.addOption(id, provider.name);
      if (driveSync.mergeProvider && !plugin.mergeProviders.providers.has(driveSync.mergeProvider)) {
        dropdown.addOption(driveSync.mergeProvider, t("merge.offline", { name: driveSync.mergeProvider }));
      }
      dropdown.setValue(driveSync.mergeProvider ?? "").onChange(async value => {
        driveSync.mergeProvider = value;
        await plugin.saveSettings();
      });
    });
  });

  add(t("driveSync.passwordSecret"), t("driveSync.passwordSecretDesc"), enabled, (setting) => {
    setting.addComponent((el) => new SecretComponent(app, el)
      .setValue(driveSync.passwordSecretId)
      .onChange(async (value) => {
        plugin.settings.driveSync.passwordSecretId = value;
        await plugin.saveSettings();
      }));
  });

  const needsSetup = enabled && !configured;
  add(t("driveSync.backupToken"), t("driveSync.backupTokenDesc"), needsSetup, (setting) => {
    setting.addText((text) => {
      text.setPlaceholder(t("driveSync.backupTokenPlaceholder")).setValue(backupToken);
      text.inputEl.type = "password";
      text.inputEl.addClass("kiokuflow-backup-token-input");
      text.onChange((value) => { backupToken = value; });
    });
  });

  add(t("driveSync.setupConnection"), t("driveSync.setupConnectionDesc"), needsSetup, (setting) => {
    setting.addButton((btn) => btn.setButtonText(t("driveSync.setup")).setCta().onClick(async () => {
      const token = backupToken.trim();
      if (!token) {
        new Notice(t("driveSync.pasteTokenFirst"));
        return;
      }
      try {
        btn.setButtonText(t("driveSync.settingUp")).setDisabled(true);
        if (!syncManager) throw new Error("Drive sync not initialized");
        await syncManager.setupWithBackupToken(token);
        backupToken = "";
        new Notice(t("driveSync.configured"));
        display();
        void plugin.promptDriveSyncUnlock();
      } catch (err) {
        new Notice(t("driveSync.setupFailed", { error: formatError(err) }));
        btn.setButtonText(t("driveSync.setup")).setDisabled(false);
      }
    }));
  });

  add(
    t("driveSync.connectionStatus"),
    t(unlocked ? "driveSync.connectedDesc" : "driveSync.lockedDesc"),
    configured,
    (setting) => {
      if (!unlocked) {
        setting.addButton((btn) => btn.setButtonText(t("driveSync.unlock")).setCta().onClick(async () => {
          await plugin.promptDriveSyncUnlock();
          display();
        }));
      }
      setting.addButton((btn) => {
        btn.setButtonText(t("driveSync.resetAuth"));
        if (unlocked) btn.setWarning();
        btn.onClick(async () => {
          const confirmed = await new ConfirmModal(
            app,
            t("driveSync.resetAuthConfirm"),
            t("common.reset"),
            t("common.cancel")
          ).openAndWait();
          if (!confirmed) return;
          plugin.settings.driveSync.encryptedAuth = null;
          plugin.settings.driveSync.passwordSecretId = "";
          await plugin.saveSettings();
          syncManager?.lock();
          display();
          new Notice(t("driveSync.authReset"));
        });
      });
    }
  );

  add(t("driveSync.autoSyncCheck"), t("driveSync.autoSyncCheckDesc"), configured, (setting) => {
    setting.addToggle((toggle) => toggle.setValue(driveSync.autoSync).onChange(async (value) => {
      plugin.settings.driveSync.autoSync = value;
      await plugin.saveSettings();
      if (value) syncManager?.startAutoSync();
      else syncManager?.stopAutoSync();
      display();
    }));
  });

  add(t("driveSync.syncInterval"), t("driveSync.syncIntervalDesc"), configured && driveSync.autoSync, (setting) => {
    setting.addSlider((slider) => slider
      .setLimits(3, 60, 1)
      .setValue(Math.max(3, driveSync.syncIntervalMinutes))
      .setDynamicTooltip()
      .onChange(async (value) => {
        plugin.settings.driveSync.syncIntervalMinutes = value;
        await plugin.saveSettings();
        syncManager?.startAutoSync();
      }));
  });

  add(t("driveSync.excludePatterns"), t("driveSync.excludePatternsDesc"), configured, (setting) => {
    setting.addTextArea((text) => {
      text
        .setPlaceholder("node_modules/\n*.tmp")
        .setValue(driveSync.excludePatterns.join("\n"))
        .onChange(async (value) => {
          plugin.settings.driveSync.excludePatterns = value.split("\n").map((s) => s.trim()).filter(Boolean);
          await plugin.saveSettings();
        });
      text.inputEl.rows = 4;
      text.inputEl.cols = 30;
    });
  });

  const statusText = syncManager && unlocked
    ? `Status: ${syncManager.syncStatus} | Local changes: ${syncManager.localModifiedCount} | Remote changes: ${syncManager.remoteModifiedCount}`
    : "";
  add(t("driveSync.syncActions"), statusText, unlocked, (setting) => {
    if (!syncManager) return;
    const isSyncing = syncManager.syncStatus !== "idle";
    const actions = [
      { label: t("driveSync.fullPush"), confirmation: t("driveSync.fullPushConfirm"), run: () => syncManager.fullPush() },
      { label: t("driveSync.fullPull"), confirmation: t("driveSync.fullPullConfirm"), run: () => syncManager.fullPull() },
    ];
    for (const { label, confirmation, run } of actions) {
      setting.addButton((btn) => btn.setButtonText(label).setWarning().setDisabled(isSyncing).onClick(async () => {
        const confirmed = await new ConfirmModal(app, confirmation, label, t("common.cancel")).openAndWait();
        if (!confirmed) return;
        setting.controlEl.querySelectorAll<HTMLButtonElement>("button").forEach((button) => {
          button.disabled = true;
        });
        await run();
        display();
      }));
    }
  });

  if (syncManager) {
    add(t("driveSync.tempFiles"), t("driveSync.tempFilesDesc"), unlocked, (setting) => {
      setting.addButton((btn) => btn.setButtonText(t("driveSync.manage")).onClick(() => {
        new DriveTempFilesModal(app, syncManager, display).open();
      }));
    });

    add(t("driveSync.conflictBackups"), t("driveSync.conflictBackupsDesc"), unlocked, (setting) => {
      setting.addButton((btn) => btn.setButtonText(t("driveSync.manage")).onClick(() => {
        new DriveConflictBackupModal(app, syncManager, display).open();
      }));
    });

    add(t("driveSync.trash"), t("driveSync.trashDesc"), unlocked, (setting) => {
      setting.addButton((btn) => btn.setButtonText(t("driveSync.manage")).onClick(() => {
        new DriveTrashModal(app, syncManager, display).open();
      }));
    });
  }
  return settings;
}
