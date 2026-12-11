pub mod account;
pub mod account_config;
pub(crate) mod atomic_file;
pub mod bundled_resources;
#[cfg(desktop)]
pub mod cli;
#[cfg(feature = "sync")]
pub mod cloud;
#[cfg(not(mobile))]
pub(crate) mod credential_access;
pub mod file_routing;
// Sidebar order for `novelist mcp`; the GUI sorts in TypeScript.
#[cfg(all(desktop, feature = "mcp"))]
pub mod agent_bridge;
#[cfg(all(desktop, feature = "mcp"))]
pub mod file_sort;
pub mod file_tree_meta;
pub mod file_watcher;
pub mod image_host;
pub mod pandoc;
pub mod platform;
pub mod plugin_host;
pub mod portable;
#[cfg(feature = "sync")]
pub mod project_encryption;
pub(crate) mod project_files;
pub mod projects_folder;
pub mod publish;
pub mod rename_migration;
pub(crate) mod settings_credentials;
pub mod sidecar;
#[cfg(feature = "sync")]
pub mod snapshot_webdav;
pub mod snapshots;
#[cfg(feature = "sync")]
pub mod sync;
pub(crate) mod sync_log;
pub mod template_scaffold;
#[cfg(feature = "sync")]
pub mod webdav;
pub mod writing_stats;
