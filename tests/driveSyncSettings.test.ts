import { describe, expect, it } from "vitest";
import { t } from "../src/i18n";
import type { KiokuflowPlugin } from "../src/plugin";
import { DEFAULT_DRIVE_SYNC_SETTINGS } from "../src/types";
import { getDriveSyncSettings } from "../src/ui/settings/driveSyncSettings";

function visibleSettings(options: { enabled: boolean; configured?: boolean; unlocked?: boolean; autoSync?: boolean }) {
  const { enabled, configured, unlocked, autoSync = false } = options;
  const encryptedAuth = configured
    ? { data: "data", encryptedPrivateKey: "key", salt: "salt", rootFolderId: "root" }
    : null;
  const plugin = {
    settings: { driveSync: { ...DEFAULT_DRIVE_SYNC_SETTINGS, enabled, encryptedAuth, autoSync } },
    driveSyncManager: { isUnlocked: unlocked },
  } as unknown as KiokuflowPlugin;
  return getDriveSyncSettings({ plugin, display: () => {} })
    .filter((setting) => setting.visible)
    .map((setting) => setting.name);
}

describe("Drive sync settings visibility", () => {
  it("shows only the enable toggle when sync is disabled", () => {
    expect(visibleSettings({ enabled: false })).toEqual([t("driveSync.enable")]);
  });

  it("shows token setup before configuration and sync actions only after unlocking", () => {
    expect(visibleSettings({ enabled: true })).toContain(t("driveSync.backupToken"));
    const locked = visibleSettings({ enabled: true, configured: true, autoSync: true });
    expect(locked).toContain(t("driveSync.connectionStatus"));
    expect(locked).toContain(t("driveSync.syncInterval"));
    expect(locked).not.toContain(t("driveSync.backupToken"));
    expect(locked).not.toContain(t("driveSync.syncActions"));

    const unlocked = visibleSettings({ enabled: true, configured: true, unlocked: true });
    expect(unlocked).toContain(t("driveSync.syncActions"));
    expect(unlocked).not.toContain(t("driveSync.syncInterval"));
  });
});
