// Mirrors App.jsx exactly. If the frontend adds a collection, add it here too — the KV
// allow-list, backup export/import and snapshots all derive from these lists.
export const SCHEMA_VERSION = 4;
export const APP_VERSION = "Impulse 4.1";

export const REQUIRED_BACKUP_ARRAYS = ["athletes", "programs", "logs"] as const;
export const OPTIONAL_BACKUP_ARRAYS = [
  "customExercises", "macrocycles", "testTypes", "testResults", "radarConfig",
  "wellnessLogs", "sports", "benchmarks", "coachDecisions", "testingSessions",
  "programAssignments", "trainingExecutions", "planningSeasons",
] as const;
export const OPTIONAL_BACKUP_OBJECTS = ["testTypeOverrides", "manualCMJBaselines", "monitoringSettings"] as const;

// Same order App.jsx's BACKUP_COLLECTION_KEYS uses.
export const BACKUP_COLLECTION_KEYS = [
  "athletes", "programs", "logs", "customExercises", "macrocycles", "testTypes", "testResults",
  "radarConfig", "wellnessLogs", "sports", "benchmarks", "testTypeOverrides", "coachDecisions",
  "manualCMJBaselines", "monitoringSettings", "testingSessions", "programAssignments", "trainingExecutions",
  "planningSeasons",
] as const;
export type CollectionKey = (typeof BACKUP_COLLECTION_KEYS)[number];

export const ARRAY_COLLECTION_KEYS: readonly string[] = [...REQUIRED_BACKUP_ARRAYS, ...OPTIONAL_BACKUP_ARRAYS];
export const OBJECT_COLLECTION_KEYS: readonly string[] = OPTIONAL_BACKUP_OBJECTS;

export const RECOVERY_SNAPSHOT_SLOTS = ["recoverySnapshot:0", "recoverySnapshot:1", "recoverySnapshot:2"] as const;
export type SnapshotSlot = (typeof RECOVERY_SNAPSHOT_SLOTS)[number];

// Every key App.jsx's storageService ever reads or writes. Anything else is rejected.
export const ALLOWED_STORAGE_KEYS: ReadonlySet<string> = new Set<string>([...BACKUP_COLLECTION_KEYS, ...RECOVERY_SNAPSHOT_SLOTS]);

// The single organisation every request maps to until accounts and sessions exist.
export const DEFAULT_ORG_ID = "00000000-0000-4000-8000-000000000001";

export const LEGACY_ROTATIONAL_CATEGORY = "Rotational";
