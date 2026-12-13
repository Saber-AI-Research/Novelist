//! Settings layer shared by the global `~/.novelist/settings.json` and the
//! per-project `<project>/.novelist/project.toml` overlay.
//!
//! Each section uses `Option<T>` for individual fields so we can tell
//! "unset" apart from "explicitly false/empty". Project values override
//! global values field-by-field during resolve.

use crate::models::image_host::ImageHostSettings;
use crate::models::publish::PublishSettings;
use serde::{Deserialize, Serialize};
use specta::Type;
use std::collections::HashMap;

// Defaults mirror the pre-migration frontend behavior.
pub const DEFAULT_SORT_MODE: &str = "numeric-asc";
pub const DEFAULT_TEMPLATE: &str = "第{N}章-{title}";
pub const DEFAULT_SHOW_HIDDEN: bool = false;
pub const DEFAULT_WRAP_FILE_NAMES: bool = false;
pub const DEFAULT_SIDEBAR_FONT_SIZE: u16 = 14;
pub const MIN_SIDEBAR_FONT_SIZE: u16 = 12;
pub const MAX_SIDEBAR_FONT_SIZE: u16 = 18;
pub const DEFAULT_DETECT_FROM_FOLDER: bool = true;
pub const DEFAULT_AUTO_RENAME_FROM_H1: bool = true;
pub const DEFAULT_SNAPSHOT_MAX_COUNT: u32 = 100;
pub const DEFAULT_SNAPSHOT_MIN_INTERVAL_MINUTES: u32 = 60;

/// Sidebar / file-tree view preferences.
#[derive(Debug, Default, Clone, Serialize, Deserialize, Type, PartialEq)]
pub struct ViewConfig {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sort_mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub show_hidden_files: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wrap_file_names: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sidebar_font_size: Option<u16>,
}

/// New-file template preferences.
#[derive(Debug, Default, Clone, Serialize, Deserialize, Type, PartialEq)]
pub struct NewFileConfig {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub template: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detect_from_folder: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto_rename_from_h1: Option<bool>,
    /// User-pinned default location for new files. Absolute path. When set,
    /// Cmd+N always creates here regardless of the recent activity pointer.
    /// `None` means "follow the last-used tracker."
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_dir: Option<String>,
    /// Live pointer: directory of the most recently created file. Updated
    /// after every successful create (header button, Cmd+N, per-folder
    /// context menu). Seeded to the project root on first open.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_used_dir: Option<String>,
}

/// Per-plugin enable flags. Project-level map stores only entries that
/// differ from the global default.
#[derive(Debug, Default, Clone, Serialize, Deserialize, Type, PartialEq)]
pub struct PluginsConfig {
    #[serde(default)]
    pub enabled: HashMap<String, bool>,
}

/// Local snapshot retention policy. `None` on a field means "inherit"
/// (project → global → baked-in default).
#[derive(Debug, Default, Clone, Serialize, Deserialize, Type, PartialEq)]
pub struct SnapshotConfig {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_count: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub min_interval_minutes: Option<u32>,
}

/// Shape written to `~/.novelist/settings.json`.
#[derive(Debug, Default, Clone, Serialize, Deserialize, Type, PartialEq)]
pub struct GlobalSettings {
    #[serde(default)]
    pub view: ViewConfig,
    #[serde(default)]
    pub new_file: NewFileConfig,
    #[serde(default)]
    pub plugins: PluginsConfig,
    /// Snapshot retention policy (count cap + minimum spacing between kept
    /// snapshots). Project settings may override field-by-field.
    #[serde(default)]
    pub snapshot: SnapshotConfig,
    /// Image-host providers and active-host pointer. Credentials live
    /// here only — never in per-project settings.
    #[serde(default)]
    pub image_hosts: ImageHostSettings,
    /// Publish channels (Ghost / WordPress / Medium). Credentials live
    /// here only — same convention as image_hosts.
    #[serde(default)]
    pub publish: PublishSettings,
    /// Optional override path to the Pandoc binary. When unset (or
    /// empty), Novelist auto-detects Pandoc from `$PATH` and common
    /// install locations. Pandoc is NOT bundled with Novelist — users
    /// without it installed are pointed at https://pandoc.org/installing.html.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pandoc_path: Option<String>,
    /// Parent folder browsed on the Welcome screen ("projects folder", e.g.
    /// `~/Documents/Writing`). Absolute path; `None` until the user picks one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub projects_folder: Option<String>,
}

/// Fully resolved settings handed to the frontend — no `Option`s.
#[derive(Debug, Clone, Serialize, Deserialize, Type, PartialEq)]
pub struct ResolvedView {
    pub sort_mode: String,
    pub show_hidden_files: bool,
    pub wrap_file_names: bool,
    pub sidebar_font_size: u16,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type, PartialEq)]
pub struct ResolvedNewFile {
    pub template: String,
    pub detect_from_folder: bool,
    pub auto_rename_from_h1: bool,
    /// Pinned default directory (`None` means no pin — use last-used instead).
    pub default_dir: Option<String>,
    /// Last-used directory (`None` means not yet recorded — caller uses project root).
    pub last_used_dir: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type, PartialEq)]
pub struct ResolvedPlugins {
    pub enabled: HashMap<String, bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type, PartialEq)]
pub struct ResolvedSnapshot {
    pub max_count: u32,
    pub min_interval_minutes: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type, PartialEq)]
pub struct EffectiveSettings {
    pub view: ResolvedView,
    pub new_file: ResolvedNewFile,
    pub plugins: ResolvedPlugins,
    pub snapshot: ResolvedSnapshot,
    /// True when a project is open — lets the UI show project-vs-global affordances.
    pub is_project_scoped: bool,
    /// Synced per-project custom file/folder order (project-relative paths).
    #[serde(default)]
    pub custom_order: Vec<String>,
}

fn clamp_sidebar_font_size(value: u16) -> u16 {
    value.clamp(MIN_SIDEBAR_FONT_SIZE, MAX_SIDEBAR_FONT_SIZE)
}

/// Merge global defaults with optional project overrides. Field-level override:
/// project values win when present; otherwise global; otherwise the baked-in default.
pub fn resolve(
    global: &GlobalSettings,
    project_view: Option<&ViewConfig>,
    project_new_file: Option<&NewFileConfig>,
    project_plugins: Option<&PluginsConfig>,
    project_snapshot: Option<&SnapshotConfig>,
) -> EffectiveSettings {
    let view = ResolvedView {
        sort_mode: project_view
            .and_then(|v| v.sort_mode.clone())
            .or_else(|| global.view.sort_mode.clone())
            .unwrap_or_else(|| DEFAULT_SORT_MODE.to_string()),
        show_hidden_files: project_view
            .and_then(|v| v.show_hidden_files)
            .or(global.view.show_hidden_files)
            .unwrap_or(DEFAULT_SHOW_HIDDEN),
        wrap_file_names: project_view
            .and_then(|v| v.wrap_file_names)
            .or(global.view.wrap_file_names)
            .unwrap_or(DEFAULT_WRAP_FILE_NAMES),
        sidebar_font_size: clamp_sidebar_font_size(
            project_view
                .and_then(|v| v.sidebar_font_size)
                .or(global.view.sidebar_font_size)
                .unwrap_or(DEFAULT_SIDEBAR_FONT_SIZE),
        ),
    };
    let new_file = ResolvedNewFile {
        template: project_new_file
            .and_then(|n| n.template.clone())
            .or_else(|| global.new_file.template.clone())
            .unwrap_or_else(|| DEFAULT_TEMPLATE.to_string()),
        detect_from_folder: project_new_file
            .and_then(|n| n.detect_from_folder)
            .or(global.new_file.detect_from_folder)
            .unwrap_or(DEFAULT_DETECT_FROM_FOLDER),
        auto_rename_from_h1: project_new_file
            .and_then(|n| n.auto_rename_from_h1)
            .or(global.new_file.auto_rename_from_h1)
            .unwrap_or(DEFAULT_AUTO_RENAME_FROM_H1),
        // Pinned default: project wins, then global, then None.
        default_dir: project_new_file
            .and_then(|n| n.default_dir.clone())
            .or_else(|| global.new_file.default_dir.clone()),
        // Last-used is per-project by nature, but global fallback keeps
        // scratch mode working.
        last_used_dir: project_new_file
            .and_then(|n| n.last_used_dir.clone())
            .or_else(|| global.new_file.last_used_dir.clone()),
    };

    // Plugins: project deltas merge on top of global map.
    let mut enabled = global.plugins.enabled.clone();
    if let Some(p) = project_plugins {
        for (k, v) in &p.enabled {
            enabled.insert(k.clone(), *v);
        }
    }

    EffectiveSettings {
        view,
        new_file,
        plugins: ResolvedPlugins { enabled },
        snapshot: ResolvedSnapshot {
            max_count: project_snapshot
                .and_then(|s| s.max_count)
                .unwrap_or_else(|| {
                    global
                        .snapshot
                        .max_count
                        .unwrap_or(DEFAULT_SNAPSHOT_MAX_COUNT)
                }),
            min_interval_minutes: project_snapshot
                .and_then(|s| s.min_interval_minutes)
                .unwrap_or_else(|| {
                    global
                        .snapshot
                        .min_interval_minutes
                        .unwrap_or(DEFAULT_SNAPSHOT_MIN_INTERVAL_MINUTES)
                }),
        },
        is_project_scoped: project_view.is_some()
            || project_new_file.is_some()
            || project_plugins.is_some()
            || project_snapshot.is_some(),
        custom_order: Vec::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn empty_global_falls_back_to_defaults() {
        let global = GlobalSettings::default();
        let eff = resolve(&global, None, None, None, None);
        assert_eq!(eff.view.sort_mode, DEFAULT_SORT_MODE);
        assert_eq!(eff.view.show_hidden_files, DEFAULT_SHOW_HIDDEN);
        assert_eq!(eff.view.wrap_file_names, DEFAULT_WRAP_FILE_NAMES);
        assert_eq!(eff.view.sidebar_font_size, DEFAULT_SIDEBAR_FONT_SIZE);
        assert_eq!(eff.new_file.template, DEFAULT_TEMPLATE);
        assert!(eff.new_file.detect_from_folder);
        assert!(eff.new_file.auto_rename_from_h1);
        assert!(eff.plugins.enabled.is_empty());
        assert!(!eff.is_project_scoped);
    }

    #[test]
    fn global_values_override_defaults() {
        let global = GlobalSettings {
            view: ViewConfig {
                sort_mode: Some("name-asc".into()),
                show_hidden_files: Some(true),
                wrap_file_names: Some(true),
                sidebar_font_size: Some(16),
            },
            new_file: NewFileConfig {
                template: Some("第{N}章".into()),
                detect_from_folder: Some(false),
                auto_rename_from_h1: None,
                default_dir: None,
                last_used_dir: None,
            },
            plugins: PluginsConfig::default(),
            snapshot: SnapshotConfig::default(),
            image_hosts: Default::default(),
            publish: Default::default(),
            pandoc_path: None,
            projects_folder: None,
        };
        let eff = resolve(&global, None, None, None, None);
        assert_eq!(eff.view.sort_mode, "name-asc");
        assert!(eff.view.show_hidden_files);
        assert!(eff.view.wrap_file_names);
        assert_eq!(eff.view.sidebar_font_size, 16);
        assert_eq!(eff.new_file.template, "第{N}章");
        assert!(!eff.new_file.detect_from_folder);
        assert!(eff.new_file.auto_rename_from_h1); // falls through to baked default
    }

    #[test]
    fn project_view_wins_field_by_field() {
        let global = GlobalSettings {
            view: ViewConfig {
                sort_mode: Some("name-asc".into()),
                show_hidden_files: Some(false),
                wrap_file_names: Some(false),
                sidebar_font_size: Some(13),
            },
            ..Default::default()
        };
        let project_view = ViewConfig {
            // only overrides show_hidden_files; sort_mode inherited from global
            sort_mode: None,
            show_hidden_files: Some(true),
            wrap_file_names: Some(true),
            sidebar_font_size: Some(17),
        };
        let eff = resolve(&global, Some(&project_view), None, None, None);
        assert_eq!(eff.view.sort_mode, "name-asc");
        assert!(eff.view.show_hidden_files);
        assert!(eff.view.wrap_file_names);
        assert_eq!(eff.view.sidebar_font_size, 17);
        assert!(eff.is_project_scoped);
    }

    #[test]
    fn sidebar_font_size_is_clamped_to_readable_range() {
        let too_small = GlobalSettings {
            view: ViewConfig {
                sidebar_font_size: Some(4),
                ..Default::default()
            },
            ..Default::default()
        };
        let too_large = GlobalSettings {
            view: ViewConfig {
                sidebar_font_size: Some(42),
                ..Default::default()
            },
            ..Default::default()
        };

        assert_eq!(
            resolve(&too_small, None, None, None, None)
                .view
                .sidebar_font_size,
            MIN_SIDEBAR_FONT_SIZE
        );
        assert_eq!(
            resolve(&too_large, None, None, None, None)
                .view
                .sidebar_font_size,
            MAX_SIDEBAR_FONT_SIZE
        );
    }

    #[test]
    fn new_file_dir_fields_resolve_project_over_global_over_none() {
        let global = GlobalSettings {
            new_file: NewFileConfig {
                default_dir: Some("/glob/pin".into()),
                last_used_dir: Some("/glob/last".into()),
                ..Default::default()
            },
            ..Default::default()
        };

        // No project overlay — fall through to global.
        let eff = resolve(&global, None, None, None, None);
        assert_eq!(eff.new_file.default_dir.as_deref(), Some("/glob/pin"));
        assert_eq!(eff.new_file.last_used_dir.as_deref(), Some("/glob/last"));

        // Project overrides last_used_dir only; default_dir inherited.
        let proj = NewFileConfig {
            last_used_dir: Some("/proj/chapters".into()),
            ..Default::default()
        };
        let eff = resolve(&global, None, Some(&proj), None, None);
        assert_eq!(eff.new_file.default_dir.as_deref(), Some("/glob/pin"));
        assert_eq!(
            eff.new_file.last_used_dir.as_deref(),
            Some("/proj/chapters")
        );
    }

    #[test]
    fn plugins_project_delta_merges_with_global_map() {
        let mut global_map = HashMap::new();
        global_map.insert("canvas".to_string(), true);
        global_map.insert("mindmap".to_string(), true);
        global_map.insert("kanban".to_string(), true);
        let global = GlobalSettings {
            plugins: PluginsConfig {
                enabled: global_map,
            },
            ..Default::default()
        };
        let mut project_map = HashMap::new();
        project_map.insert("mindmap".to_string(), false); // disable in this project
        let project_plugins = PluginsConfig {
            enabled: project_map,
        };

        let eff = resolve(&global, None, None, Some(&project_plugins), None);
        assert_eq!(eff.plugins.enabled.get("canvas"), Some(&true));
        assert_eq!(eff.plugins.enabled.get("mindmap"), Some(&false));
        assert_eq!(eff.plugins.enabled.get("kanban"), Some(&true));
    }

    #[test]
    fn global_settings_json_round_trip() {
        let mut plugins = HashMap::new();
        plugins.insert("canvas".to_string(), true);
        let original = GlobalSettings {
            view: ViewConfig {
                sort_mode: Some("mtime-desc".into()),
                show_hidden_files: Some(true),
                wrap_file_names: Some(true),
                sidebar_font_size: Some(16),
            },
            new_file: NewFileConfig {
                template: Some("Chapter {N}".into()),
                detect_from_folder: Some(true),
                auto_rename_from_h1: Some(true),
                default_dir: Some("/tmp/fixed".into()),
                last_used_dir: Some("/tmp/last".into()),
            },
            plugins: PluginsConfig { enabled: plugins },
            snapshot: SnapshotConfig::default(),
            image_hosts: Default::default(),
            publish: Default::default(),
            pandoc_path: None,
            projects_folder: None,
        };
        let json = serde_json::to_string(&original).unwrap();
        let back: GlobalSettings = serde_json::from_str(&json).unwrap();
        assert_eq!(back, original);
    }

    #[test]
    fn empty_global_settings_json_deserializes() {
        // An empty file should produce defaults, not fail.
        let back: GlobalSettings = serde_json::from_str("{}").unwrap();
        assert_eq!(back, GlobalSettings::default());
    }

    #[test]
    fn snapshot_config_defaults_to_empty_options() {
        assert_eq!(
            SnapshotConfig::default(),
            SnapshotConfig {
                max_count: None,
                min_interval_minutes: None,
            }
        );
        assert_eq!(DEFAULT_SNAPSHOT_MAX_COUNT, 100);
        assert_eq!(DEFAULT_SNAPSHOT_MIN_INTERVAL_MINUTES, 60);
    }

    #[test]
    fn snapshot_config_json_round_trip() {
        let original = SnapshotConfig {
            max_count: Some(42),
            min_interval_minutes: Some(15),
        };
        let json = serde_json::to_string(&original).unwrap();
        let back: SnapshotConfig = serde_json::from_str(&json).unwrap();
        assert_eq!(back, original);
    }

    #[test]
    fn empty_snapshot_config_json_deserializes() {
        let back: SnapshotConfig = serde_json::from_str("{}").unwrap();
        assert_eq!(back, SnapshotConfig::default());
    }

    #[test]
    fn snapshot_resolves_to_baked_defaults_when_unset() {
        let global = GlobalSettings::default();
        let eff = resolve(&global, None, None, None, None);
        assert_eq!(eff.snapshot.max_count, DEFAULT_SNAPSHOT_MAX_COUNT);
        assert_eq!(
            eff.snapshot.min_interval_minutes,
            DEFAULT_SNAPSHOT_MIN_INTERVAL_MINUTES
        );
    }

    #[test]
    fn global_snapshot_config_overrides_baked_default() {
        let global = GlobalSettings {
            snapshot: SnapshotConfig {
                max_count: Some(50),
                min_interval_minutes: Some(30),
            },
            ..Default::default()
        };
        let eff = resolve(&global, None, None, None, None);
        assert_eq!(eff.snapshot.max_count, 50);
        assert_eq!(eff.snapshot.min_interval_minutes, 30);
    }

    #[test]
    fn project_snapshot_overrides_global_field_by_field() {
        let global = GlobalSettings {
            snapshot: SnapshotConfig {
                max_count: Some(50),
                min_interval_minutes: Some(30),
            },
            ..Default::default()
        };
        let project_snap = SnapshotConfig {
            max_count: Some(10),
            min_interval_minutes: None,
        };
        let eff = resolve(&global, None, None, None, Some(&project_snap));
        assert_eq!(eff.snapshot.max_count, 10);
        assert_eq!(eff.snapshot.min_interval_minutes, 30); // inherited from global
        assert!(eff.is_project_scoped);
    }

    #[test]
    fn min_interval_zero_is_valid() {
        let global = GlobalSettings {
            snapshot: SnapshotConfig {
                max_count: None,
                min_interval_minutes: Some(0),
            },
            ..Default::default()
        };
        let eff = resolve(&global, None, None, None, None);
        assert_eq!(eff.snapshot.min_interval_minutes, 0);
    }
}
