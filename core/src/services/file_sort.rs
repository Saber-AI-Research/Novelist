//! Sidebar file order, ported from `app/lib/utils/file-sort.ts`.
//!
//! The MCP overview lists documents in the order the author sees them in the
//! sidebar (第二章 < 第十章, custom order from `view.json`/`project.toml`).
//! Both implementations run the same fixture table,
//! `tests/fixtures/file-sort-cases.json`, so they cannot drift apart.

use std::cmp::Ordering;
use std::collections::HashMap;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SortMode {
    Custom,
    NameAsc,
    NameDesc,
    NumericAsc,
    NumericDesc,
    MtimeDesc,
    MtimeAsc,
    CtimeDesc,
    CtimeAsc,
}

impl SortMode {
    /// Unknown or missing values fall back to `numeric-asc`, like
    /// `coerceSortMode` in the frontend.
    pub fn parse(raw: Option<&str>) -> Self {
        match raw.unwrap_or("") {
            "custom" => SortMode::Custom,
            "name-asc" => SortMode::NameAsc,
            "name-desc" => SortMode::NameDesc,
            "numeric-desc" => SortMode::NumericDesc,
            "mtime-desc" => SortMode::MtimeDesc,
            "mtime-asc" => SortMode::MtimeAsc,
            "ctime-desc" => SortMode::CtimeDesc,
            "ctime-asc" => SortMode::CtimeAsc,
            _ => SortMode::NumericAsc,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            SortMode::Custom => "custom",
            SortMode::NameAsc => "name-asc",
            SortMode::NameDesc => "name-desc",
            SortMode::NumericAsc => "numeric-asc",
            SortMode::NumericDesc => "numeric-desc",
            SortMode::MtimeDesc => "mtime-desc",
            SortMode::MtimeAsc => "mtime-asc",
            SortMode::CtimeDesc => "ctime-desc",
            SortMode::CtimeAsc => "ctime-asc",
        }
    }
}

#[derive(Debug, Clone)]
pub struct SortableEntry {
    pub name: String,
    pub is_dir: bool,
    pub mtime: Option<i64>,
    pub ctime: Option<i64>,
    /// Project-relative forward-slash path used by `custom` mode.
    pub rel_path: Option<String>,
}

/// Rank of each path in a custom order list; the first occurrence wins.
pub fn custom_order_map(order: &[String]) -> HashMap<String, usize> {
    let mut map = HashMap::new();
    for (index, path) in order.iter().enumerate() {
        map.entry(path.clone()).or_insert(index);
    }
    map
}

fn cmp_code_units(a: &str, b: &str) -> Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

/// Case-insensitive UTF-16 code-unit order with an exact-case tie-breaker
/// (`compareName` in TS).
pub fn compare_name(a: &str, b: &str) -> Ordering {
    if a == b {
        return Ordering::Equal;
    }
    let al = a.to_lowercase();
    let bl = b.to_lowercase();
    if al != bl {
        return cmp_code_units(&al, &bl);
    }
    cmp_code_units(a, b)
}

fn is_ordinal_prefix(ch: char) -> bool {
    "第卷章回节篇部集幕季话其".contains(ch)
}

fn is_start_follow(ch: char) -> bool {
    "章回节卷篇部集幕季话、.．:：_-—".contains(ch) || ch.is_whitespace() || ch == '\u{feff}'
}

fn closing_bracket(open: char) -> Option<char> {
    match open {
        '（' => Some('）'),
        '(' => Some(')'),
        '【' => Some('】'),
        '[' => Some(']'),
        _ => None,
    }
}

fn is_chinese_numeral(ch: char) -> bool {
    "零一二三四五六七八九十百千".contains(ch)
}

fn is_structural_chinese_numeral(stem: &[char], pos: usize, end: usize) -> bool {
    let before = pos.checked_sub(1).map(|i| stem[i]);
    let after = stem.get(end).copied();
    if before.is_some_and(is_ordinal_prefix) {
        return true;
    }
    if let (Some(open), Some(close)) = (before.and_then(closing_bracket), after) {
        if open == close {
            return true;
        }
    }
    if pos == 0 {
        return end == stem.len() || after.is_some_and(is_start_follow);
    }
    false
}

fn digit(ch: char) -> Option<u32> {
    "零一二三四五六七八九"
        .chars()
        .position(|c| c == ch)
        .map(|i| i as u32)
}

/// `parseChineseLowerLoose` from `app/lib/utils/numbering.ts`.
fn parse_chinese_lower_loose(s: &[char]) -> Option<u32> {
    if s.is_empty() {
        return None;
    }
    if s.len() == 1 {
        if s[0] == '十' {
            return Some(10);
        }
        return digit(s[0]).filter(|&d| d != 0);
    }
    let index_of = |target: char| s.iter().position(|&c| c == target);
    if let Some(qian) = index_of('千').filter(|&i| i > 0) {
        if qian != 1 {
            return None;
        }
        let thousands = digit(s[0]).filter(|&d| d != 0)?;
        let rest = &s[qian + 1..];
        if rest.is_empty() {
            return Some(thousands * 1000);
        }
        if rest[0] == '零' {
            let after_zero = &rest[1..];
            if after_zero.is_empty() || after_zero[0] == '零' || after_zero.contains(&'百') {
                return None;
            }
            let sub = parse_chinese_lower_loose(after_zero).filter(|&v| v < 100)?;
            return Some(thousands * 1000 + sub);
        }
        if !rest.contains(&'百') {
            return None;
        }
        let sub = parse_chinese_lower_loose(rest).filter(|&v| v < 1000)?;
        return Some(thousands * 1000 + sub);
    }
    if s[0] == '十' && s.len() == 2 {
        return digit(s[1]).filter(|&d| d != 0).map(|d| 10 + d);
    }
    if let Some(shi) = index_of('十').filter(|&i| i > 0) {
        if !s.contains(&'百') {
            let tens = digit(s[shi - 1]).filter(|&d| d != 0)?;
            if s.len() == shi + 1 {
                return Some(tens * 10);
            }
            if s.len() == shi + 2 {
                let ones = digit(s[shi + 1]).filter(|&d| d != 0)?;
                return Some(tens * 10 + ones);
            }
            return None;
        }
    }
    if let Some(bai) = index_of('百').filter(|&i| i > 0) {
        if bai != 1 {
            return None;
        }
        let hundreds = digit(s[0]).filter(|&d| d != 0)?;
        let rest = &s[bai + 1..];
        if rest.is_empty() {
            return Some(hundreds * 100);
        }
        if rest[0] == '零' && rest.len() == 2 {
            let ones = digit(rest[1]).filter(|&d| d != 0)?;
            return Some(hundreds * 100 + ones);
        }
        let sub = parse_chinese_lower_loose(rest).filter(|&v| v < 100)?;
        return Some(hundreds * 100 + sub);
    }
    None
}

fn parse_number_loose(run: &[char]) -> Option<f64> {
    if run.iter().all(char::is_ascii_digit) {
        let text: String = run.iter().collect();
        return text.parse::<f64>().ok();
    }
    if run == ['零'] {
        return Some(0.0);
    }
    parse_chinese_lower_loose(run).map(f64::from)
}

struct NumberParts {
    prefix: String,
    value: f64,
    suffix: String,
}

/// Strip the last `.ext` the way `name.replace(/\.[^.]+$/, '')` does.
fn strip_extension(name: &str) -> &str {
    match name.rfind('.') {
        Some(dot) if dot + 1 < name.len() => &name[..dot],
        _ => name,
    }
}

fn extract_leftmost_number(name: &str, strip: bool) -> Option<NumberParts> {
    let stem: Vec<char> = if strip { strip_extension(name) } else { name }
        .chars()
        .collect();
    let mut i = 0;
    while i < stem.len() {
        let ascii = stem[i].is_ascii_digit();
        if !ascii && !is_chinese_numeral(stem[i]) {
            i += 1;
            continue;
        }
        let start = i;
        while i < stem.len()
            && (if ascii {
                stem[i].is_ascii_digit()
            } else {
                is_chinese_numeral(stem[i])
            })
        {
            i += 1;
        }
        let end = i;
        if !ascii && !is_structural_chinese_numeral(&stem, start, end) {
            continue;
        }
        let Some(value) = parse_number_loose(&stem[start..end]) else {
            continue;
        };
        return Some(NumberParts {
            prefix: stem[..start].iter().collect(),
            value,
            suffix: stem[end..].iter().collect(),
        });
    }
    None
}

fn compare_numeric(a: &SortableEntry, b: &SortableEntry) -> Ordering {
    match (
        extract_leftmost_number(&a.name, true),
        extract_leftmost_number(&b.name, true),
    ) {
        (Some(an), Some(bn)) => compare_name(&an.prefix, &bn.prefix)
            .then_with(|| an.value.partial_cmp(&bn.value).unwrap_or(Ordering::Equal))
            .then_with(|| compare_name(&an.suffix, &bn.suffix))
            .then_with(|| compare_name(&a.name, &b.name)),
        (Some(_), None) => Ordering::Less,
        (None, Some(_)) => Ordering::Greater,
        (None, None) => compare_name(&a.name, &b.name),
    }
}

fn compare_custom(
    a: &SortableEntry,
    b: &SortableEntry,
    order: &HashMap<String, usize>,
) -> Ordering {
    if !order.is_empty() {
        let key = |e: &SortableEntry| e.rel_path.clone().unwrap_or_else(|| e.name.clone());
        match (order.get(&key(a)), order.get(&key(b))) {
            (Some(x), Some(y)) if x != y => return x.cmp(y),
            (Some(_), None) => return Ordering::Less,
            (None, Some(_)) => return Ordering::Greater,
            _ => {}
        }
    }
    compare_numeric(a, b)
}

/// `compareByMode`: folders first, then the mode's order.
pub fn compare_by_mode(
    a: &SortableEntry,
    b: &SortableEntry,
    mode: SortMode,
    order: &HashMap<String, usize>,
) -> Ordering {
    if a.is_dir != b.is_dir {
        return if a.is_dir {
            Ordering::Less
        } else {
            Ordering::Greater
        };
    }
    let by_time = |x: i64, y: i64| x.cmp(&y).then_with(|| compare_name(&a.name, &b.name));
    let ctime = |e: &SortableEntry| e.ctime.or(e.mtime).unwrap_or(0);
    match mode {
        SortMode::Custom => compare_custom(a, b, order),
        SortMode::NameAsc => compare_name(&a.name, &b.name),
        SortMode::NameDesc => compare_name(&b.name, &a.name),
        SortMode::NumericAsc => compare_numeric(a, b),
        SortMode::NumericDesc => compare_numeric(a, b).reverse(),
        SortMode::MtimeDesc => by_time(b.mtime.unwrap_or(0), a.mtime.unwrap_or(0)),
        SortMode::MtimeAsc => by_time(a.mtime.unwrap_or(0), b.mtime.unwrap_or(0)),
        SortMode::CtimeDesc => by_time(ctime(b), ctime(a)),
        SortMode::CtimeAsc => by_time(ctime(a), ctime(b)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde::Deserialize;

    #[derive(Deserialize)]
    struct FixtureEntry {
        name: String,
        #[serde(default)]
        is_dir: bool,
        mtime: Option<i64>,
        ctime: Option<i64>,
        #[serde(rename = "relPath")]
        rel_path: Option<String>,
    }

    #[derive(Deserialize)]
    struct Fixture {
        label: String,
        mode: String,
        #[serde(default, rename = "customOrder")]
        custom_order: Vec<String>,
        entries: Vec<FixtureEntry>,
        expected: Vec<String>,
    }

    /// The same table `tests/unit/utils/file-sort.test.ts` runs.
    #[test]
    fn shared_fixture_table_matches_the_frontend() {
        let fixtures: Vec<Fixture> =
            serde_json::from_str(include_str!("../../../tests/fixtures/file-sort-cases.json"))
                .unwrap();
        assert!(fixtures.len() >= 10);
        for fixture in fixtures {
            let mode = SortMode::parse(Some(&fixture.mode));
            assert_eq!(mode.as_str(), fixture.mode, "{}", fixture.label);
            let order = custom_order_map(&fixture.custom_order);
            let mut entries: Vec<SortableEntry> = fixture
                .entries
                .into_iter()
                .map(|e| SortableEntry {
                    name: e.name,
                    is_dir: e.is_dir,
                    mtime: e.mtime,
                    ctime: e.ctime,
                    rel_path: e.rel_path,
                })
                .collect();
            entries.sort_by(|a, b| compare_by_mode(a, b, mode, &order));
            let names: Vec<&str> = entries.iter().map(|e| e.name.as_str()).collect();
            assert_eq!(names, fixture.expected, "{}", fixture.label);
        }
    }

    #[test]
    fn chinese_numerals_parse_like_the_frontend() {
        let cases = [
            ("一", Some(1)),
            ("十", Some(10)),
            ("十二", Some(12)),
            ("二十", Some(20)),
            ("九十九", Some(99)),
            ("一百", Some(100)),
            ("一百零三", Some(103)),
            ("三百二十一", Some(321)),
            ("一千零五", Some(1005)),
            ("两", None),
            ("十十", None),
        ];
        for (raw, expected) in cases {
            let chars: Vec<char> = raw.chars().collect();
            assert_eq!(parse_chinese_lower_loose(&chars), expected, "{raw}");
        }
    }

    #[test]
    fn unknown_modes_fall_back_to_numeric() {
        assert_eq!(SortMode::parse(None), SortMode::NumericAsc);
        assert_eq!(SortMode::parse(Some("bogus")), SortMode::NumericAsc);
    }
}
