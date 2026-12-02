// A restore point stays usable without embedding the previous restore points.
// The named backup files and the protected pre-upgrade copy are not changed.
export function compactEmbeddedBackupHistory<T extends { snapshotJson: string }>(backups: T[]): T[] {
  return backups.map((backup) => {
    if (!backup || typeof backup.snapshotJson !== "string") return backup;
    try {
      const state = JSON.parse(backup.snapshotJson);
      const extensions = state?.extensions;
      if (!Array.isArray(extensions?.autoBackups) || extensions.autoBackups.length === 0) return backup;
      return { ...backup, snapshotJson: JSON.stringify({ ...state, extensions: { ...extensions, autoBackups: [] } }) };
    } catch {
      return backup;
    }
  });
}
