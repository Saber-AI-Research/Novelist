//! Markdown → HTML for publishing where Pandoc cannot run (iOS forbids
//! spawning processes, Android ships no binary).
//!
//! Follows the Pandoc path in `pandoc_html`: raw HTML in the manuscript is
//! published as text, and the result is sanitized.

use crate::error::AppError;
use pulldown_cmark::{html, Event, Options, Parser, Tag, TagEnd};

const MAX_MARKDOWN_BYTES: usize = 10 * 1024 * 1024;

pub fn markdown_to_html(markdown: &str) -> Result<String, AppError> {
    if markdown.len() > MAX_MARKDOWN_BYTES {
        return Err(AppError::InvalidInput(
            "Markdown input exceeded the 10 MiB limit.".into(),
        ));
    }
    let options = Options::ENABLE_TABLES
        | Options::ENABLE_FOOTNOTES
        | Options::ENABLE_STRIKETHROUGH
        | Options::ENABLE_TASKLISTS;
    let events = Parser::new_ext(markdown, options).map(|event| match event {
        Event::Html(text) | Event::InlineHtml(text) => Event::Text(text),
        Event::Start(Tag::HtmlBlock) => Event::Start(Tag::Paragraph),
        Event::End(TagEnd::HtmlBlock) => Event::End(TagEnd::Paragraph),
        event => event,
    });
    let mut rendered = String::with_capacity(markdown.len() + markdown.len() / 2);
    html::push_html(&mut rendered, events);
    Ok(ammonia::clean(&rendered))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn renders_the_structures_novelists_publish() {
        let html = markdown_to_html(
            "## 第二章\n\n他说：**走吧**。\n\n- 一\n- 二\n\n| 人物 | 年龄 |\n|---|---|\n| 林黛玉 | 十三 |\n\n~~旧稿~~\n\n![封面](https://example.com/a.png)\n",
        )
        .unwrap();
        for expected in [
            "<h2>第二章</h2>",
            "<strong>走吧</strong>",
            "<li>一</li>",
            "<td>林黛玉</td>",
            "<del>旧稿</del>",
            "src=\"https://example.com/a.png\"",
        ] {
            assert!(html.contains(expected), "missing {expected}: {html}");
        }
    }

    #[test]
    fn raw_html_is_published_as_text_and_unsafe_links_are_dropped() {
        let html = markdown_to_html(
            "<script>alert(1)</script>\n\n段落 <img src=x onerror=alert(2)> 结束\n\n[x](javascript:alert(3))\n",
        )
        .unwrap();
        assert!(!html.contains("<script"), "{html}");
        assert!(!html.contains("<img"), "{html}");
        assert!(!html.contains("href=\"javascript:"), "{html}");
        assert!(html.contains("&lt;script&gt;alert(1)"), "{html}");
        assert!(html.contains("段落") && html.contains("结束"), "{html}");
    }

    #[test]
    fn oversized_input_is_rejected() {
        assert!(markdown_to_html(&"x".repeat(MAX_MARKDOWN_BYTES + 1)).is_err());
    }
}
