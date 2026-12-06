//! IPC for the remembered "projects folder" browsed on the Welcome screen.
//! See `services::projects_folder` for the scan itself.

use crate::commands::settings::{read_global_settings, update_global_settings};
use crate::error::AppError;
use crate::services::projects_folder::{self, FolderProjectList};
use std::path::{Path, PathBuf};

/// The remembered projects folder, if one was chosen and still exists.
pub(crate) async fn remembered_projects_folder() -> Option<PathBuf> {
    let folder = read_global_settings().await.projects_folder?;
    let path = PathBuf::from(folder);
    tokio::fs::metadata(&path)
        .await
        .is_ok_and(|m| m.is_dir())
        .then_some(path)
}

fn validate_folder(path: &str) -> Result<String, AppError> {
    let trimmed = path.trim();
    let candidate = Path::new(trimmed);
    if trimmed.is_empty() || !candidate.is_absolute() {
        return Err(AppError::InvalidInput(
            "The projects folder must be an absolute path".into(),
        ));
    }
    if !std::fs::metadata(candidate).is_ok_and(|m| m.is_dir()) {
        return Err(AppError::FileNotFound(trimmed.to_owned()));
    }
    Ok(trimmed.to_owned())
}

#[tauri::command]
#[specta::specta]
pub async fn get_projects_folder() -> Result<Option<String>, AppError> {
    Ok(read_global_settings().await.projects_folder)
}

/// Remember (`Some`) or forget (`None`) the projects folder in the global
/// settings. Returns the stored value.
#[tauri::command]
#[specta::specta]
pub async fn set_projects_folder(path: Option<String>) -> Result<Option<String>, AppError> {
    let stored = path.as_deref().map(validate_folder).transpose()?;
    let value = stored.clone();
    update_global_settings(move |settings| {
        settings.projects_folder = value;
        Ok(())
    })
    .await?;
    Ok(stored)
}

/// Direct subfolders of `parent` (one level, bounded; see the service).
#[tauri::command]
#[specta::specta]
pub async fn list_folder_projects(parent: String) -> Result<FolderProjectList, AppError> {
    let parent = PathBuf::from(validate_folder(&parent)?);
    tokio::task::spawn_blocking(move || projects_folder::scan(&parent))
        .await
        .map_err(|error| AppError::Custom(format!("Projects folder scan failed: {error}")))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::settings::SettingsDataDirGuard;
    use serial_test::serial;
    use tempfile::TempDir;

    #[tokio::test]
    #[serial(settings_data_dir)]
    async fn remembers_validates_and_forgets_the_folder() {
        let data = TempDir::new().unwrap();
        let _guard = SettingsDataDirGuard::set(data.path());
        let writing = TempDir::new().unwrap();
        std::fs::create_dir(writing.path().join("夜奔")).unwrap();
        let folder = writing.path().to_string_lossy().into_owned();

        assert_eq!(get_projects_folder().await.unwrap(), None);
        assert_eq!(
            set_projects_folder(Some(folder.clone())).await.unwrap(),
            Some(folder.clone())
        );
        assert_eq!(get_projects_folder().await.unwrap(), Some(folder.clone()));
        assert_eq!(
            remembered_projects_folder().await,
            Some(PathBuf::from(&folder))
        );

        assert!(set_projects_folder(Some("relative/path".into()))
            .await
            .is_err());
        assert!(set_projects_folder(Some(format!("{folder}/missing")))
            .await
            .is_err());
        // A rejected value leaves the stored folder alone.
        assert_eq!(get_projects_folder().await.unwrap(), Some(folder.clone()));

        let listed = list_folder_projects(folder.clone()).await.unwrap();
        assert_eq!(listed.projects.len(), 1);
        assert_eq!(listed.projects[0].name, "夜奔");

        assert_eq!(set_projects_folder(None).await.unwrap(), None);
        assert_eq!(get_projects_folder().await.unwrap(), None);
    }
}
