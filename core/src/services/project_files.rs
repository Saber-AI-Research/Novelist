//! Portable project content included in snapshots and WebDAV sync.
//!
//! Project identity and literary source metadata are explicitly included;
//! credentials, caches, temporary transactions and unrelated dotfiles are not.
use std::path::{Component, Path};

pub(crate) fn is_project_content_path(relative: &Path) -> bool {
    let mut components = relative.components();
    let Some(Component::Normal(first)) = components.next() else {
        return false;
    };
    if first == ".novelist" {
        // Editor crash recovery is device-local, not the shared sidebar draft.
        if relative.to_string_lossy().ends_with(".~recovery.draft.md") {
            return false;
        }
        let Some(Component::Normal(name)) = components.next() else {
            return false;
        };
        if matches!(
            name.to_str(),
            Some(
                "project.toml"
                    | "sync-name.json"
                    | "view.json"
                    | "file-meta.json"
                    | "literary-study.json"
                    | "book-translation.json"
            )
        ) {
            return components.next().is_none();
        }
        return matches!(name.to_str(), Some("ai" | "chats" | "drafts" | "naming" | "publish" | "publish-assets" | "templates" | "images"))
            && components.clone().next().is_some()
            && components.all(|part| matches!(part, Component::Normal(n) if !n.to_string_lossy().starts_with('.')));
    }
    if first.to_string_lossy().starts_with('.')
        || components.any(|component| match component {
            Component::Normal(name) => name.to_string_lossy().starts_with('.'),
            _ => true,
        })
    {
        return false;
    }
    matches!(
        relative
            .extension()
            .and_then(|extension| extension.to_str()),
        Some(
            "png"
                | "jpg"
                | "jpeg"
                | "gif"
                | "webp"
                | "avif"
                | "svg"
                | "pdf"
                | "epub"
                | "heic"
                | "mp3"
                | "m4a"
                | "mp4"
                | "mov"
                | "webm"
                | "md"
                | "markdown"
                | "txt"
                | "json"
                | "jsonl"
                | "csv"
                | "litstudy"
                | "novtrans"
                | "canvas"
                | "kanban"
        )
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn includes_core_documents_and_required_project_metadata_only() {
        for relative in [
            "章节/第一章.md",
            "学习内容/第一章.litstudy",
            "规划/关系.canvas",
            "进度.kanban",
            ".novelist/project.toml",
            ".novelist/literary-study.json",
        ] {
            assert!(is_project_content_path(Path::new(relative)), "{relative}");
        }
        for relative in [
            "../越界.md",
            "/绝对.md",
            ".git/config",
            ".hidden.md",
            "章节/.secret/data.json",
            ".novelist/settings.json",
            ".novelist/drafts/章节.md.~recovery.draft.md",
            ".novelist/sync-config.json",
            ".novelist/.literary-backup/book.litstudy",
            ".novelist/project.toml/child.md",
            "plugin.js",
        ] {
            assert!(!is_project_content_path(Path::new(relative)), "{relative}");
        }
    }
}
