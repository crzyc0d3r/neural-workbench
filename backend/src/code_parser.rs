use serde::{Deserialize, Serialize};
use std::collections::HashSet;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ParsedSymbol {
    pub symbol_name: String,
    pub qualified_name: String,
    pub symbol_kind: String,
    pub signature: String,
    pub start_line: i32,
    pub end_line: i32,
    pub exported: bool,
    pub parent_symbol: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct ParsedFile {
    pub language: String,
    pub line_count: i32,
    pub symbols: Vec<ParsedSymbol>,
    pub imports: Vec<String>,
    pub calls: Vec<String>,
    // Compact (line, callee) pairs let the workbench resolve calls again after incremental pushes.
    #[serde(default)]
    pub call_sites: Vec<(i32, String)>,
    pub exports: Vec<String>,
}

pub fn detect_language(path: &str) -> String {
    let lower = path.to_lowercase();
    if lower.ends_with(".ts") || lower.ends_with(".tsx") || lower.ends_with(".mts") {
        "typescript".to_string()
    } else if lower.ends_with(".js")
        || lower.ends_with(".jsx")
        || lower.ends_with(".mjs")
        || lower.ends_with(".cjs")
    {
        "javascript".to_string()
    } else if lower.ends_with(".py") {
        "python".to_string()
    } else if lower.ends_with(".rs") {
        "rust".to_string()
    } else if lower.ends_with(".go") {
        "go".to_string()
    } else if lower.ends_with(".sql") {
        "sql".to_string()
    } else {
        "text".to_string()
    }
}

pub fn parse_source(path: &str, content: &str) -> ParsedFile {
    let language = detect_language(path);
    let line_count = content.lines().count() as i32;

    if content.is_empty() {
        return ParsedFile {
            language,
            line_count: 0,
            ..Default::default()
        };
    }

    let comment_stripped = strip_comments(content, &language);
    let (clean, line_starts_in_string) = strip_strings(&comment_stripped, &language);
    let orig_lines: Vec<&str> = content.lines().collect();
    let comment_stripped_lines: Vec<&str> = comment_stripped.lines().collect();
    let clean_lines: Vec<&str> = clean.lines().collect();

    let mut parsed = match language.as_str() {
        "typescript" | "javascript" => parse_ts_js(
            &orig_lines,
            &comment_stripped_lines,
            &clean_lines,
            &line_starts_in_string,
        ),
        "python" => parse_python(
            &orig_lines,
            &comment_stripped_lines,
            &clean_lines,
            &line_starts_in_string,
        ),
        "rust" => parse_rust(
            &orig_lines,
            &comment_stripped_lines,
            &clean_lines,
            &line_starts_in_string,
        ),
        "go" => parse_go(
            &orig_lines,
            &comment_stripped_lines,
            &clean_lines,
            &line_starts_in_string,
        ),
        "sql" => parse_sql(&orig_lines, &comment_stripped_lines, &clean_lines),
        _ => ParsedFile::default(),
    };

    parsed.language = language;
    parsed.line_count = line_count;

    if parsed.calls.is_empty() && parsed.language != "text" && parsed.language != "sql" {
        let declarations = parsed
            .symbols
            .iter()
            .filter(|s| matches!(s.symbol_kind.as_str(), "function" | "method"))
            .map(|s| s.start_line)
            .collect();
        parsed.call_sites = extract_calls(&clean_lines, &declarations, &parsed.language);
        let mut seen = HashSet::new();
        parsed.calls = parsed
            .call_sites
            .iter()
            .filter_map(|(_, name)| seen.insert(name).then(|| name.clone()))
            .collect();
    }

    parsed
}

// =============================================================================
// Comment & String Literal Stripping (1-to-1 line-preserving)
// =============================================================================

fn strip_comments(src: &str, lang: &str) -> String {
    let bytes = src.as_bytes();
    let len = bytes.len();
    let mut out = Vec::with_capacity(len);
    let mut i = 0;

    let is_c_like = matches!(lang, "typescript" | "javascript" | "rust" | "go");
    let is_python = lang == "python";
    let is_sql = lang == "sql";
    let nested_block_comments = lang == "rust";

    while i < len {
        let b = bytes[i];

        // Python triple-quoted strings and single/double strings
        if is_python {
            if b == b'#' {
                while i < len && bytes[i] != b'\n' {
                    out.push(b' ');
                    i += 1;
                }
                continue;
            }
            if (b == b'\'' || b == b'"')
                && i + 2 < len
                && bytes[i + 1] == b
                && bytes[i + 2] == b
            {
                let q = b;
                out.extend_from_slice(&[q, q, q]);
                i += 3;
                while i < len {
                    if bytes[i] == b'\\' && i + 1 < len {
                        out.push(bytes[i]);
                        out.push(bytes[i + 1]);
                        i += 2;
                        continue;
                    }
                    if i + 2 < len && bytes[i] == q && bytes[i + 1] == q && bytes[i + 2] == q {
                        out.extend_from_slice(&[q, q, q]);
                        i += 3;
                        break;
                    }
                    out.push(bytes[i]);
                    i += 1;
                }
                continue;
            }
            if b == b'\'' || b == b'"' {
                let q = b;
                out.push(q);
                i += 1;
                while i < len {
                    let c = bytes[i];
                    if c == b'\\' && i + 1 < len {
                        out.push(c);
                        out.push(bytes[i + 1]);
                        i += 2;
                        continue;
                    }
                    out.push(c);
                    i += 1;
                    if c == q || c == b'\n' {
                        break;
                    }
                }
                continue;
            }
            out.push(b);
            i += 1;
            continue;
        }

        if is_sql {
            if b == b'-' && i + 1 < len && bytes[i + 1] == b'-' {
                while i < len && bytes[i] != b'\n' {
                    out.push(b' ');
                    i += 1;
                }
                continue;
            }
            if b == b'/' && i + 1 < len && bytes[i + 1] == b'*' {
                out.extend_from_slice(b"  ");
                i += 2;
                while i < len {
                    if bytes[i] == b'*' && i + 1 < len && bytes[i + 1] == b'/' {
                        out.extend_from_slice(b"  ");
                        i += 2;
                        break;
                    }
                    out.push(if bytes[i] == b'\n' { b'\n' } else { b' ' });
                    i += 1;
                }
                continue;
            }
            if b == b'\'' {
                out.push(b'\'');
                i += 1;
                while i < len {
                    let c = bytes[i];
                    out.push(c);
                    i += 1;
                    if c == b'\'' {
                        if i < len && bytes[i] == b'\'' {
                            out.push(b'\'');
                            i += 1;
                        } else {
                            break;
                        }
                    }
                }
                continue;
            }
            out.push(b);
            i += 1;
            continue;
        }

        if is_c_like {
            if b == b'/' && i + 1 < len && bytes[i + 1] == b'/' {
                while i < len && bytes[i] != b'\n' {
                    out.push(b' ');
                    i += 1;
                }
                continue;
            }
            if b == b'/' && i + 1 < len && bytes[i + 1] == b'*' {
                out.extend_from_slice(b"  ");
                i += 2;
                let mut depth = 1usize;
                while i < len && depth > 0 {
                    if nested_block_comments
                        && bytes[i] == b'/'
                        && i + 1 < len
                        && bytes[i + 1] == b'*'
                    {
                        depth += 1;
                        out.extend_from_slice(b"  ");
                        i += 2;
                    } else if bytes[i] == b'*' && i + 1 < len && bytes[i + 1] == b'/' {
                        depth -= 1;
                        out.extend_from_slice(b"  ");
                        i += 2;
                    } else {
                        out.push(if bytes[i] == b'\n' { b'\n' } else { b' ' });
                        i += 1;
                    }
                }
                continue;
            }

            // Rust raw strings r#"..."# / r"..."
            if lang == "rust" && (b == b'r' || b == b'b') {
                if let Some((end_idx, _)) = match_rust_raw_string(bytes, i) {
                    out.extend_from_slice(&bytes[i..end_idx]);
                    i = end_idx;
                    continue;
                }
            }

            // Rust lifetimes vs char literals: only treat '...' as literal if it is a char literal
            if lang == "rust" && b == b'\'' {
                if let Some(end_idx) = match_rust_char_literal(bytes, i) {
                    out.extend_from_slice(&bytes[i..end_idx]);
                    i = end_idx;
                    continue;
                }
                out.push(b);
                i += 1;
                continue;
            }

            // Quoted strings
            if b == b'"' || b == b'\'' || (b == b'`' && (lang != "rust")) {
                let q = b;
                let allow_multiline = q == b'`';
                out.push(q);
                i += 1;
                while i < len {
                    let c = bytes[i];
                    if c == b'\\' && q != b'`' && i + 1 < len {
                        out.push(c);
                        out.push(bytes[i + 1]);
                        i += 2;
                        continue;
                    }
                    if c == b'\\' && q == b'`' && lang != "go" && i + 1 < len {
                        out.push(c);
                        out.push(bytes[i + 1]);
                        i += 2;
                        continue;
                    }
                    out.push(c);
                    i += 1;
                    if c == q || (!allow_multiline && c == b'\n') {
                        break;
                    }
                }
                continue;
            }
        }

        out.push(b);
        i += 1;
    }

    String::from_utf8_lossy(&out).into_owned()
}

fn strip_strings(src: &str, lang: &str) -> (String, Vec<bool>) {
    let bytes = src.as_bytes();
    let len = bytes.len();
    let mut out = Vec::with_capacity(len);
    let mut line_starts_in_string = vec![false];
    let mut i = 0;

    while i < len {
        let b = bytes[i];

        if lang == "python" {
            if (b == b'\'' || b == b'"')
                && i + 2 < len
                && bytes[i + 1] == b
                && bytes[i + 2] == b
            {
                let q = b;
                out.extend_from_slice(b"   ");
                i += 3;
                while i < len {
                    if bytes[i] == b'\\' && i + 1 < len {
                        out.push(b' ');
                        if bytes[i + 1] == b'\n' {
                            out.push(b'\n');
                            line_starts_in_string.push(true);
                        } else {
                            out.push(b' ');
                        }
                        i += 2;
                        continue;
                    }
                    if i + 2 < len && bytes[i] == q && bytes[i + 1] == q && bytes[i + 2] == q {
                        out.extend_from_slice(b"   ");
                        i += 3;
                        break;
                    }
                    if bytes[i] == b'\n' {
                        out.push(b'\n');
                        line_starts_in_string.push(true);
                    } else {
                        out.push(b' ');
                    }
                    i += 1;
                }
                continue;
            }
            if b == b'\'' || b == b'"' {
                let q = b;
                out.push(b' ');
                i += 1;
                while i < len {
                    let c = bytes[i];
                    if c == b'\\' && i + 1 < len {
                        out.push(b' ');
                        if bytes[i + 1] == b'\n' {
                            out.push(b'\n');
                            line_starts_in_string.push(true);
                        } else {
                            out.push(b' ');
                        }
                        i += 2;
                        continue;
                    }
                    if c == b'\n' {
                        out.push(b'\n');
                        line_starts_in_string.push(false);
                        i += 1;
                        break;
                    }
                    out.push(b' ');
                    i += 1;
                    if c == q {
                        break;
                    }
                }
                continue;
            }
        } else if lang == "sql" {
            if b == b'\'' {
                out.push(b' ');
                i += 1;
                while i < len {
                    let c = bytes[i];
                    if c == b'\n' {
                        out.push(b'\n');
                        line_starts_in_string.push(true);
                    } else {
                        out.push(b' ');
                    }
                    i += 1;
                    if c == b'\'' {
                        if i < len && bytes[i] == b'\'' {
                            out.push(b' ');
                            i += 1;
                        } else {
                            break;
                        }
                    }
                }
                continue;
            }
        } else {
            if lang == "rust" && (b == b'r' || b == b'b') {
                if let Some((end_idx, _)) = match_rust_raw_string(bytes, i) {
                    for &c in &bytes[i..end_idx] {
                        if c == b'\n' {
                            out.push(b'\n');
                            line_starts_in_string.push(true);
                        } else {
                            out.push(b' ');
                        }
                    }
                    i = end_idx;
                    continue;
                }
            }
            if lang == "rust" && b == b'\'' {
                if let Some(end_idx) = match_rust_char_literal(bytes, i) {
                    for &c in &bytes[i..end_idx] {
                        if c == b'\n' {
                            out.push(b'\n');
                            line_starts_in_string.push(false);
                        } else {
                            out.push(b' ');
                        }
                    }
                    i = end_idx;
                    continue;
                }
                out.push(b);
                i += 1;
                continue;
            }
            if b == b'"' || b == b'\'' || (b == b'`' && lang != "rust") {
                let q = b;
                let allow_multiline = q == b'`';
                out.push(b' ');
                i += 1;
                while i < len {
                    let c = bytes[i];
                    if c == b'\\' && !(q == b'`' && lang == "go") && i + 1 < len {
                        out.push(b' ');
                        if bytes[i + 1] == b'\n' {
                            out.push(b'\n');
                            line_starts_in_string.push(allow_multiline);
                        } else {
                            out.push(b' ');
                        }
                        i += 2;
                        continue;
                    }
                    if c == b'\n' {
                        out.push(b'\n');
                        line_starts_in_string.push(allow_multiline);
                        i += 1;
                        if !allow_multiline {
                            break;
                        }
                        continue;
                    }
                    out.push(b' ');
                    i += 1;
                    if c == q {
                        break;
                    }
                }
                continue;
            }
        }

        if b == b'\n' {
            line_starts_in_string.push(false);
        }
        out.push(b);
        i += 1;
    }

    (
        String::from_utf8_lossy(&out).into_owned(),
        line_starts_in_string,
    )
}

fn match_rust_raw_string(bytes: &[u8], start: usize) -> Option<(usize, usize)> {
    let mut idx = start;
    if bytes.get(idx) == Some(&b'b') {
        idx += 1;
    }
    if bytes.get(idx) != Some(&b'r') {
        return None;
    }
    idx += 1;
    let mut hashes = 0usize;
    while bytes.get(idx) == Some(&b'#') {
        hashes += 1;
        idx += 1;
    }
    if bytes.get(idx) != Some(&b'"') {
        return None;
    }
    idx += 1;
    while idx < bytes.len() {
        if bytes[idx] == b'"' {
            let mut matched = 0usize;
            while matched < hashes && bytes.get(idx + 1 + matched) == Some(&b'#') {
                matched += 1;
            }
            if matched == hashes {
                return Some((idx + 1 + hashes, hashes));
            }
        }
        idx += 1;
    }
    Some((bytes.len(), hashes))
}

fn match_rust_char_literal(bytes: &[u8], start: usize) -> Option<usize> {
    if bytes.get(start) != Some(&b'\'') {
        return None;
    }
    let next = *bytes.get(start + 1)?;
    if next == b'\n' || next == b'\'' {
        return None;
    }
    if next == b'\\' {
        let mut idx = start + 2;
        while idx < bytes.len() && idx < start + 12 {
            if bytes[idx] == b'\n' {
                return None;
            }
            if bytes[idx] == b'\'' {
                return Some(idx + 1);
            }
            idx += 1;
        }
        return None;
    }
    // Single UTF-8 char followed immediately by closing quote
    let rest = std::str::from_utf8(&bytes[start + 1..]).ok()?;
    let ch = rest.chars().next()?;
    let after = start + 1 + ch.len_utf8();
    if bytes.get(after) == Some(&b'\'') {
        Some(after + 1)
    } else {
        None
    }
}

// =============================================================================
// Shared Scope / Identifier Helpers
// =============================================================================

#[derive(Debug, Clone)]
struct BraceFrame {
    symbol_idx: Option<usize>,
    scope_name: Option<String>,
    scope_kind: Option<String>, // "class" | "impl" | "trait" | "interface" | "module" | "block"
    open_depth: i32,
}

fn push_unique(vec: &mut Vec<String>, item: String) {
    let trimmed = item.trim();
    if !trimmed.is_empty() && !vec.iter().any(|x| x == trimmed) {
        vec.push(trimmed.to_string());
    }
}

fn clean_sig(orig_lines: &[&str], line_idx: usize) -> String {
    orig_lines
        .get(line_idx)
        .map(|s| s.trim().trim_end_matches('{').trim().to_string())
        .unwrap_or_default()
        .chars()
        .take(220)
        .collect()
}

fn is_ident_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b == b'$'
}

fn take_ident(s: &str) -> Option<(&str, &str)> {
    let s = s.trim_start();
    let bytes = s.as_bytes();
    if bytes.is_empty() {
        return None;
    }
    if !(bytes[0].is_ascii_alphabetic() || bytes[0] == b'_' || bytes[0] == b'$') {
        return None;
    }
    let mut end = 1;
    while end < bytes.len() && is_ident_char(bytes[end]) {
        end += 1;
    }
    Some((&s[..end], &s[end..]))
}

fn count_braces(line: &str) -> (i32, i32) {
    let mut open = 0;
    let mut close = 0;
    for b in line.bytes() {
        if b == b'{' {
            open += 1;
        } else if b == b'}' {
            close += 1;
        }
    }
    (open, close)
}

fn close_brace_frames(
    frames: &mut Vec<BraceFrame>,
    symbols: &mut [ParsedSymbol],
    depth_after: i32,
    line_num: i32,
) {
    while let Some(top) = frames.last() {
        if depth_after <= top.open_depth {
            let popped = frames.pop().unwrap();
            if let Some(idx) = popped.symbol_idx {
                if let Some(sym) = symbols.get_mut(idx) {
                    sym.end_line = line_num.max(sym.start_line);
                }
            }
        } else {
            break;
        }
    }
}

fn extract_quoted_strings(line: &str) -> Vec<String> {
    let mut out = Vec::new();
    let bytes = line.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if b == b'"' || b == b'\'' || b == b'`' {
            let q = b;
            i += 1;
            let start = i;
            while i < bytes.len() {
                if bytes[i] == b'\\' && i + 1 < bytes.len() {
                    i += 2;
                    continue;
                }
                if bytes[i] == q {
                    if let Ok(s) = std::str::from_utf8(&bytes[start..i]) {
                        if !s.is_empty() {
                            out.push(s.to_string());
                        }
                    }
                    i += 1;
                    break;
                }
                i += 1;
            }
        } else {
            i += 1;
        }
    }
    out
}

/// Compatibility path for snapshots indexed before line-level call sites were recorded.
pub fn read_call_sites(src: &str, lang: &str, declarations: &HashSet<i32>) -> Vec<(i32, String)> {
    let (clean, _) = strip_strings(&strip_comments(src, lang), lang);
    extract_calls(&clean.lines().collect::<Vec<_>>(), declarations, lang)
}

fn extract_calls(
    clean_lines: &[&str],
    decl_lines: &HashSet<i32>,
    language: &str,
) -> Vec<(i32, String)> {
    // Keywords and builtins belong to their own language. In particular Rust's
    // format! and assert! macros should never hide ordinary JS or Python functions.
    let ignored: &[&str] = match language {
        "javascript" | "typescript" => &[
            "if",
            "else",
            "for",
            "while",
            "switch",
            "catch",
            "return",
            "throw",
            "new",
            "typeof",
            "instanceof",
            "await",
            "yield",
            "import",
            "require",
            "export",
            "function",
            "async",
            "class",
            "interface",
            "enum",
            "let",
            "const",
            "var",
            "super",
            "this",
        ],
        "rust" => &[
            "if", "else", "for", "while", "match", "return", "async", "fn", "struct", "enum",
            "impl", "trait", "pub", "use", "mod", "let", "const", "mut", "self", "Self", "Some",
            "None", "Ok", "Err",
        ],
        "go" => &[
            "if", "else", "for", "switch", "return", "func", "struct", "type", "var", "const",
            "go", "make", "len", "cap", "append", "delete", "print", "println", "panic", "new",
        ],
        "python" => &[
            "if", "else", "for", "while", "match", "return", "await", "yield", "async", "class",
            "def", "import", "None", "print", "len", "assert", "super",
        ],
        _ => &[],
    };
    let ignored_set: HashSet<&str> = ignored.iter().copied().collect();
    let mut calls = Vec::new();

    for (line_idx, raw_line) in clean_lines.iter().enumerate() {
        let line_num = (line_idx + 1) as i32;
        let trimmed = raw_line.trim();
        if trimmed.is_empty() {
            continue;
        }
        // On declaration lines for functions/methods, only scan the body portion after '{', '=>', or '):'
        let line: &str = if decl_lines.contains(&line_num) {
            if let Some(pos) = raw_line.find('{') {
                &raw_line[pos + 1..]
            } else if let Some(pos) = raw_line.find("=>") {
                &raw_line[pos + 2..]
            } else if let Some(pos) = raw_line.find("):") {
                &raw_line[pos + 2..]
            } else {
                continue;
            }
        } else {
            raw_line
        };

        let line_trimmed = line.trim();
        if line_trimmed.is_empty() {
            continue;
        }

        // Fallback skip for declaration headers not in decl_lines
        let is_decl_header = line_trimmed.starts_with("function ")
            || line_trimmed.starts_with("async function ")
            || line_trimmed.starts_with("export function ")
            || line_trimmed.starts_with("export async function ")
            || line_trimmed.starts_with("def ")
            || line_trimmed.starts_with("async def ")
            || line_trimmed.starts_with("fn ")
            || line_trimmed.starts_with("pub fn ")
            || line_trimmed.starts_with("pub(")
            || line_trimmed.starts_with("pub async fn ")
            || line_trimmed.starts_with("async fn ")
            || line_trimmed.starts_with("func ");

        let bytes = line.as_bytes();
        let mut i = 0;
        let mut skipped_first_ident = false;

        while i < bytes.len() {
            if bytes[i].is_ascii_alphabetic() || bytes[i] == b'_' {
                let start = i;
                while i < bytes.len() && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_') {
                    i += 1;
                }
                let ident = &line[start..i];
                // Skip optional whitespace & generic args check before '('
                let mut j = i;
                while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                    j += 1;
                }
                if matches!(language, "typescript" | "javascript") && line[j..].starts_with("?.") {
                    j += 2;
                }
                // A TypeScript generic may contain nested type arguments.
                if language == "typescript" && line[j..].starts_with('<') {
                    let mut depth = 1;
                    let mut k = j + 1;
                    while k < bytes.len() && depth > 0 {
                        match bytes[k] {
                            b'<' => depth += 1,
                            b'>' => depth -= 1,
                            b';' => break,
                            _ => {}
                        }
                        k += 1;
                    }
                    if depth == 0 {
                        while k < bytes.len() && bytes[k].is_ascii_whitespace() {
                            k += 1;
                        }
                        j = k;
                    }
                }
                // Check for Rust turbofish `::<...>` before `(`
                let mut is_call = j < bytes.len() && bytes[j] == b'(';
                if !is_call && j + 1 < bytes.len() && bytes[j] == b':' && bytes[j + 1] == b':' {
                    // e.g. foo::<T>(...)
                    if let Some(paren_pos) = line[j..].find('(') {
                        if !line[j..j + paren_pos].contains(';')
                            && !line[j..j + paren_pos].contains('{')
                            && line[j..j + paren_pos].starts_with("::<")
                        {
                            is_call = true;
                        }
                    }
                }
                // Check Rust macro invocation `ident!(...)`
                if language == "rust" && !is_call && j < bytes.len() && bytes[j] == b'!' {
                    if matches!(
                        ident,
                        "print"
                            | "println"
                            | "eprintln"
                            | "format"
                            | "vec"
                            | "panic"
                            | "assert"
                            | "assert_eq"
                    ) {
                        continue;
                    }
                    let mut k = j + 1;
                    while k < bytes.len() && bytes[k].is_ascii_whitespace() {
                        k += 1;
                    }
                    if k < bytes.len() && bytes[k] == b'(' {
                        is_call = true;
                    }
                }

                if is_call {
                    if is_decl_header && !skipped_first_ident {
                        skipped_first_ident = true;
                        continue;
                    }
                    if !ignored_set.contains(ident) {
                        calls.push((line_num, ident.to_string()));
                    }
                }
            } else {
                i += 1;
            }
        }
    }
    calls
}

// =============================================================================
// TypeScript / JavaScript / TSX / JSX Parser
// =============================================================================

fn parse_ts_js(
    orig_lines: &[&str],
    comment_stripped_lines: &[&str],
    clean_lines: &[&str],
    line_starts_in_string: &[bool],
) -> ParsedFile {
    let mut result = ParsedFile::default();
    let mut frames: Vec<BraceFrame> = Vec::new();
    let mut brace_depth: i32 = 0;

    // 1. Multi-line & single-line imports/exports (skipping lines inside multiline strings)
    let mut pending_clean = String::new();
    let mut pending_cs = String::new();
    let mut in_pending_imp = false;

    for idx in 0..clean_lines.len() {
        if *line_starts_in_string.get(idx).unwrap_or(&false) {
            continue;
        }
        let clean_line = clean_lines[idx];
        let cs_line = comment_stripped_lines.get(idx).copied().unwrap_or("");
        let clean_t = clean_line.trim();
        let cs_t = cs_line.trim();

        // require('...') found on clean_line (real code), slice cs_line at same byte offset
        let mut search_from = 0;
        while let Some(pos) = clean_line[search_from..].find("require(") {
            let start = search_from + pos + "require(".len();
            if let Some(end) = clean_line[start..].find(')') {
                if let Some(slice) = cs_line.get(start..start + end) {
                    for q in extract_quoted_strings(slice) {
                        push_unique(&mut result.imports, q);
                    }
                }
                search_from = start + end;
            } else {
                break;
            }
        }

        if !in_pending_imp {
            let starts_import = clean_t == "import"
                || clean_t.starts_with("import ")
                || clean_t.starts_with("import{")
                || clean_t.starts_with("import;");
            let starts_export_re = clean_t.starts_with("export {")
                || clean_t.starts_with("export{")
                || clean_t.starts_with("export *");
            if starts_import || starts_export_re {
                in_pending_imp = true;
                pending_clean.clear();
                pending_cs.clear();
            }
        }

        if in_pending_imp {
            if !pending_clean.is_empty() {
                pending_clean.push(' ');
                pending_cs.push(' ');
            }
            pending_clean.push_str(clean_t);
            pending_cs.push_str(cs_t);

            let has_semi = pending_clean.contains(';');
            let has_from_quote = pending_clean
                .rfind(" from ")
                .and_then(|pos| pending_cs.get(pos..))
                .map(|tail| !extract_quoted_strings(tail).is_empty())
                .unwrap_or(false);
            let is_side_effect_import = pending_clean.starts_with("import")
                && !pending_clean.contains('{')
                && !pending_clean.contains(" from ")
                && !extract_quoted_strings(&pending_cs).is_empty();
            let next_starts_from = clean_lines
                .get(idx + 1)
                .map(|l| l.trim_start().starts_with("from "))
                .unwrap_or(false);
            let is_plain_export_block = pending_clean.starts_with("export")
                && pending_clean.contains('}')
                && !pending_clean.contains(" from ")
                && !next_starts_from;

            if has_semi || has_from_quote || is_side_effect_import || is_plain_export_block {
                flush_ts_import_export(&pending_clean, &pending_cs, &mut result);
                in_pending_imp = false;
                pending_clean.clear();
                pending_cs.clear();
            }
        }
    }
    if in_pending_imp {
        flush_ts_import_export(&pending_clean, &pending_cs, &mut result);
    }

    // 2. Structural symbol extraction with brace tracking
    let mut pending_method_sym: Option<(usize, i32)> = None;
    for (idx, clean_line) in clean_lines.iter().enumerate() {
        let line_num = (idx + 1) as i32;
        let t = clean_line.trim();
        let depth_before = brace_depth;
        let (opens, closes) = count_braces(clean_line);
        let mut pushed_symbol_frame = false;

        if let Some((sym_idx, expected_depth)) = pending_method_sym {
            if opens > 0 && depth_before == expected_depth {
                frames.push(BraceFrame {
                    symbol_idx: Some(sym_idx),
                    scope_name: None,
                    scope_kind: Some("method".to_string()),
                    open_depth: depth_before,
                });
                pushed_symbol_frame = true;
                pending_method_sym = None;
            } else if t.ends_with(';') {
                pending_method_sym = None;
            }
        }

        if !t.is_empty() {
            let mut rest = t;
            let mut exported = false;
            if let Some(r) = rest.strip_prefix("export default ") {
                exported = true;
                rest = r.trim_start();
            } else if let Some(r) = rest.strip_prefix("export ") {
                exported = true;
                rest = r.trim_start();
            }
            if let Some(r) = rest.strip_prefix("declare ") {
                rest = r.trim_start();
            }
            if let Some(r) = rest.strip_prefix("abstract ") {
                rest = r.trim_start();
            }

            let active_class = frames
                .iter()
                .rev()
                .find(|f| f.scope_kind.as_deref() == Some("class"))
                .and_then(|f| f.scope_name.clone());
            let in_class_body = frames
                .last()
                .map(|f| f.scope_kind.as_deref() == Some("class") && depth_before == f.open_depth + 1)
                .unwrap_or(false);

            if let Some(after) = rest.strip_prefix("class ") {
                if let Some((name, _)) = take_ident(after) {
                    let sym_idx = result.symbols.len();
                    result.symbols.push(ParsedSymbol {
                        symbol_name: name.to_string(),
                        qualified_name: name.to_string(),
                        symbol_kind: "class".to_string(),
                        signature: clean_sig(orig_lines, idx),
                        start_line: line_num,
                        end_line: line_num,
                        exported,
                        parent_symbol: None,
                    });
                    if exported {
                        push_unique(&mut result.exports, name.to_string());
                    }
                    if opens > 0 {
                        frames.push(BraceFrame {
                            symbol_idx: Some(sym_idx),
                            scope_name: Some(name.to_string()),
                            scope_kind: Some("class".to_string()),
                            open_depth: depth_before,
                        });
                        pushed_symbol_frame = true;
                    }
                }
            } else if let Some(after) = rest.strip_prefix("interface ") {
                if let Some((name, _)) = take_ident(after) {
                    let sym_idx = result.symbols.len();
                    result.symbols.push(ParsedSymbol {
                        symbol_name: name.to_string(),
                        qualified_name: name.to_string(),
                        symbol_kind: "interface".to_string(),
                        signature: clean_sig(orig_lines, idx),
                        start_line: line_num,
                        end_line: line_num,
                        exported,
                        parent_symbol: None,
                    });
                    if exported {
                        push_unique(&mut result.exports, name.to_string());
                    }
                    if opens > 0 {
                        frames.push(BraceFrame {
                            symbol_idx: Some(sym_idx),
                            scope_name: Some(name.to_string()),
                            scope_kind: Some("interface".to_string()),
                            open_depth: depth_before,
                        });
                        pushed_symbol_frame = true;
                    }
                }
            } else if let Some(after) = rest.strip_prefix("enum ") {
                if let Some((name, _)) = take_ident(after) {
                    let sym_idx = result.symbols.len();
                    result.symbols.push(ParsedSymbol {
                        symbol_name: name.to_string(),
                        qualified_name: name.to_string(),
                        symbol_kind: "enum".to_string(),
                        signature: clean_sig(orig_lines, idx),
                        start_line: line_num,
                        end_line: line_num,
                        exported,
                        parent_symbol: None,
                    });
                    if exported {
                        push_unique(&mut result.exports, name.to_string());
                    }
                    if opens > 0 {
                        frames.push(BraceFrame {
                            symbol_idx: Some(sym_idx),
                            scope_name: Some(name.to_string()),
                            scope_kind: Some("enum".to_string()),
                            open_depth: depth_before,
                        });
                        pushed_symbol_frame = true;
                    }
                }
            } else if let Some(after) = rest.strip_prefix("type ") {
                if let Some((name, after_name)) = take_ident(after) {
                    let trimmed_after = after_name.trim_start();
                    if trimmed_after.starts_with('=') || trimmed_after.starts_with('<') {
                        let sym_idx = result.symbols.len();
                        result.symbols.push(ParsedSymbol {
                            symbol_name: name.to_string(),
                            qualified_name: name.to_string(),
                            symbol_kind: "type".to_string(),
                            signature: clean_sig(orig_lines, idx),
                            start_line: line_num,
                            end_line: line_num,
                            exported,
                            parent_symbol: None,
                        });
                        if exported {
                            push_unique(&mut result.exports, name.to_string());
                        }
                        if opens > closes {
                            frames.push(BraceFrame {
                                symbol_idx: Some(sym_idx),
                                scope_name: Some(name.to_string()),
                                scope_kind: Some("type".to_string()),
                                open_depth: depth_before,
                            });
                            pushed_symbol_frame = true;
                        }
                    }
                }
            } else if let Some(fn_name) = parse_ts_function_decl(rest) {
                let sym_idx = result.symbols.len();
                result.symbols.push(ParsedSymbol {
                    symbol_name: fn_name.clone(),
                    qualified_name: fn_name.clone(),
                    symbol_kind: "function".to_string(),
                    signature: clean_sig(orig_lines, idx),
                    start_line: line_num,
                    end_line: line_num,
                    exported,
                    parent_symbol: None,
                });
                if exported {
                    push_unique(&mut result.exports, fn_name.clone());
                }
                if opens > closes {
                    frames.push(BraceFrame {
                        symbol_idx: Some(sym_idx),
                        scope_name: Some(fn_name),
                        scope_kind: Some("function".to_string()),
                        open_depth: depth_before,
                    });
                    pushed_symbol_frame = true;
                }
            } else if in_class_body && pending_method_sym.is_none() {
                if let Some((method_name, has_brace_here)) =
                    parse_ts_class_method(rest, &clean_lines[idx..])
                {
                    let parent = active_class.unwrap_or_default();
                    let qualified = if parent.is_empty() {
                        method_name.clone()
                    } else {
                        format!("{parent}.{method_name}")
                    };
                    let sym_idx = result.symbols.len();
                    result.symbols.push(ParsedSymbol {
                        symbol_name: method_name,
                        qualified_name: qualified,
                        symbol_kind: "method".to_string(),
                        signature: clean_sig(orig_lines, idx),
                        start_line: line_num,
                        end_line: line_num,
                        exported,
                        parent_symbol: if parent.is_empty() {
                            None
                        } else {
                            Some(parent)
                        },
                    });
                    if has_brace_here && opens > closes {
                        frames.push(BraceFrame {
                            symbol_idx: Some(sym_idx),
                            scope_name: None,
                            scope_kind: Some("method".to_string()),
                            open_depth: depth_before,
                        });
                        pushed_symbol_frame = true;
                    } else if !has_brace_here {
                        pending_method_sym = Some((sym_idx, depth_before));
                    }
                }
            } else if let Some(var_fn) = parse_ts_arrow_or_var_fn(rest) {
                let sym_idx = result.symbols.len();
                result.symbols.push(ParsedSymbol {
                    symbol_name: var_fn.clone(),
                    qualified_name: var_fn.clone(),
                    symbol_kind: "function".to_string(),
                    signature: clean_sig(orig_lines, idx),
                    start_line: line_num,
                    end_line: line_num,
                    exported,
                    parent_symbol: None,
                });
                if exported {
                    push_unique(&mut result.exports, var_fn.clone());
                }
                if opens > closes {
                    frames.push(BraceFrame {
                        symbol_idx: Some(sym_idx),
                        scope_name: Some(var_fn),
                        scope_kind: Some("function".to_string()),
                        open_depth: depth_before,
                    });
                    pushed_symbol_frame = true;
                }
            }
        }

        brace_depth = (brace_depth + opens - closes).max(0);
        if !pushed_symbol_frame || closes > 0 {
            close_brace_frames(&mut frames, &mut result.symbols, brace_depth, line_num);
        }
    }

    let last_line = clean_lines.len() as i32;
    close_brace_frames(&mut frames, &mut result.symbols, 0, last_line);

    result
}

fn parse_ts_function_decl(rest: &str) -> Option<String> {
    let mut s = rest;
    if let Some(r) = s.strip_prefix("async ") {
        s = r.trim_start();
    }
    let after_fn = s.strip_prefix("function*")
        .or_else(|| s.strip_prefix("function "))?;
    let (name, after_name) = take_ident(after_fn)?;
    let trimmed = after_name.trim_start();
    if trimmed.starts_with('(') || trimmed.starts_with('<') {
        Some(name.to_string())
    } else {
        None
    }
}

fn parse_ts_arrow_or_var_fn(rest: &str) -> Option<String> {
    let after_kw = rest
        .strip_prefix("const ")
        .or_else(|| rest.strip_prefix("let "))
        .or_else(|| rest.strip_prefix("var "))?;
    let (name, after_name) = take_ident(after_kw)?;
    let after_eq = after_name.trim_start().split_once('=')?.1.trim_start();
    if after_eq.contains("=>")
        || after_eq.starts_with("function")
        || after_eq.starts_with("async function")
        || after_eq.starts_with("async (")
        || after_eq.starts_with("async(")
    {
        Some(name.to_string())
    } else {
        None
    }
}

fn flush_ts_import_export(clean_stmt: &str, cs_stmt: &str, result: &mut ParsedFile) {
    let ct = clean_stmt.trim();
    if ct.starts_with("import") || (ct.starts_with("export") && ct.contains(" from ")) {
        if let Some(from_idx) = cs_stmt.rfind(" from ") {
            for q in extract_quoted_strings(&cs_stmt[from_idx..]) {
                push_unique(&mut result.imports, q);
            }
        } else if ct.starts_with("import") {
            for q in extract_quoted_strings(cs_stmt) {
                push_unique(&mut result.imports, q);
            }
        }
    }
    if ct.starts_with("export") && ct.contains('{') {
        if let (Some(open), Some(close)) = (ct.find('{'), ct.find('}')) {
            if close > open {
                let inner = &ct[open + 1..close];
                for part in inner.split(',') {
                    let name = part.split(" as ").last().unwrap_or("").trim();
                    if !name.is_empty() {
                        push_unique(&mut result.exports, name.to_string());
                    }
                }
            }
        }
    }
}

fn parse_ts_class_method(rest: &str, lookahead_lines: &[&str]) -> Option<(String, bool)> {
    const MODIFIERS: &[&str] = &[
        "public",
        "private",
        "protected",
        "static",
        "async",
        "readonly",
        "override",
        "abstract",
        "get",
        "set",
    ];
    const SKIP_WORDS: &[&str] = &[
        "if", "else", "for", "while", "switch", "catch", "return", "throw", "new", "typeof",
        "await", "class", "interface", "type", "enum",
    ];

    let mut s = rest.trim_start();
    loop {
        let mut stripped = false;
        for m in MODIFIERS {
            if let Some(after) = s.strip_prefix(m) {
                if after.starts_with(char::is_whitespace) {
                    s = after.trim_start();
                    stripped = true;
                    break;
                }
            }
        }
        if !stripped {
            break;
        }
    }
    if s.starts_with('*') {
        s = s[1..].trim_start();
    }
    let (name, after) = take_ident(s)?;
    if SKIP_WORDS.contains(&name) {
        return None;
    }
    let trimmed = after.trim_start();
    if !(trimmed.starts_with('(') || trimmed.starts_with('<')) {
        return None;
    }
    if rest.contains('{') {
        return Some((name.to_string(), true));
    }
    // Check next few lines for '{' before a bare ';' (multi-line method signature)
    let mut paren_depth = 0i32;
    for (li, l) in lookahead_lines.iter().take(8).enumerate() {
        let lt = if li == 0 { rest } else { l.trim() };
        for b in lt.bytes() {
            match b {
                b'(' => paren_depth += 1,
                b')' => paren_depth = (paren_depth - 1).max(0),
                b'{' if paren_depth == 0 => return Some((name.to_string(), false)),
                b';' if paren_depth == 0 => return None,
                _ => {}
            }
        }
    }
    None
}

// =============================================================================
// Python Parser
// =============================================================================

#[derive(Debug, Clone)]
struct PyFrame {
    symbol_idx: usize,
    name: String,
    kind: String, // "class" | "function" | "method"
    indent: usize,
}

fn python_indent(line: &str) -> usize {
    let mut count = 0usize;
    for b in line.bytes() {
        match b {
            b' ' => count += 1,
            b'\t' => count += 4,
            _ => break,
        }
    }
    count
}

fn parse_python(
    orig_lines: &[&str],
    comment_stripped_lines: &[&str],
    clean_lines: &[&str],
    line_starts_in_string: &[bool],
) -> ParsedFile {
    let mut result = ParsedFile::default();
    let mut frames: Vec<PyFrame> = Vec::new();
    let mut last_non_empty_line = 1i32;

    for (idx, line) in comment_stripped_lines.iter().enumerate() {
        if *line_starts_in_string.get(idx).unwrap_or(&false) {
            continue;
        }
        let clean_t = clean_lines.get(idx).map(|s| s.trim()).unwrap_or("");
        if !(clean_t.starts_with("import ") || clean_t.starts_with("from ")) {
            continue;
        }
        let t = line.trim();
        if let Some(rest) = t.strip_prefix("import ") {
            for part in rest.split(',') {
                let mod_name = part.split(" as ").next().unwrap_or("").trim();
                if !mod_name.is_empty() {
                    push_unique(&mut result.imports, mod_name.to_string());
                }
            }
        } else if let Some(rest) = t.strip_prefix("from ") {
            if let Some((mod_path, _)) = rest.split_once(" import ") {
                let mod_name = mod_path.trim();
                if !mod_name.is_empty() {
                    push_unique(&mut result.imports, mod_name.to_string());
                }
            }
        }
    }

    for (idx, clean_line) in clean_lines.iter().enumerate() {
        let line_num = (idx + 1) as i32;
        let t = clean_line.trim();
        if t.is_empty() {
            continue;
        }

        let indent = python_indent(clean_line);

        // Close frames whose indent >= current line's indent (excluding decorators at same indent)
        if !t.starts_with('@') {
            while let Some(top) = frames.last() {
                if indent <= top.indent {
                    let popped = frames.pop().unwrap();
                    if let Some(sym) = result.symbols.get_mut(popped.symbol_idx) {
                        sym.end_line = last_non_empty_line.max(sym.start_line);
                    }
                } else {
                    break;
                }
            }
        }

        last_non_empty_line = line_num;

        if let Some(after) = t.strip_prefix("class ") {
            if let Some((name, after_name)) = take_ident(after) {
                let tail = after_name.trim_start();
                if tail.starts_with('(') || tail.starts_with(':') {
                    let parent = frames.last().map(|f| f.name.clone());
                    let qualified = match &parent {
                        Some(p) => format!("{p}.{name}"),
                        None => name.to_string(),
                    };
                    let exported = !name.starts_with('_');
                    let sym_idx = result.symbols.len();
                    result.symbols.push(ParsedSymbol {
                        symbol_name: name.to_string(),
                        qualified_name: qualified,
                        symbol_kind: "class".to_string(),
                        signature: clean_sig(orig_lines, idx),
                        start_line: line_num,
                        end_line: line_num,
                        exported,
                        parent_symbol: parent,
                    });
                    if exported && frames.is_empty() {
                        push_unique(&mut result.exports, name.to_string());
                    }
                    frames.push(PyFrame {
                        symbol_idx: sym_idx,
                        name: name.to_string(),
                        kind: "class".to_string(),
                        indent,
                    });
                }
            }
        } else if let Some(after) = t
            .strip_prefix("async def ")
            .or_else(|| t.strip_prefix("def "))
        {
            if let Some((name, after_name)) = take_ident(after) {
                if after_name.trim_start().starts_with('(') {
                    let parent_frame = frames.last().cloned();
                    let (kind, parent, qualified) = match parent_frame {
                        Some(pf) if pf.kind == "class" => (
                            "method".to_string(),
                            Some(pf.name.clone()),
                            format!("{}.{name}", pf.name),
                        ),
                        Some(pf) => (
                            "function".to_string(),
                            Some(pf.name.clone()),
                            format!("{}.{name}", pf.name),
                        ),
                        None => ("function".to_string(), None, name.to_string()),
                    };
                    let exported = !name.starts_with('_');
                    let sym_idx = result.symbols.len();
                    result.symbols.push(ParsedSymbol {
                        symbol_name: name.to_string(),
                        qualified_name: qualified,
                        symbol_kind: kind.clone(),
                        signature: clean_sig(orig_lines, idx),
                        start_line: line_num,
                        end_line: line_num,
                        exported,
                        parent_symbol: parent,
                    });
                    if exported && frames.is_empty() {
                        push_unique(&mut result.exports, name.to_string());
                    }
                    frames.push(PyFrame {
                        symbol_idx: sym_idx,
                        name: name.to_string(),
                        kind,
                        indent,
                    });
                }
            }
        }
    }

    while let Some(popped) = frames.pop() {
        if let Some(sym) = result.symbols.get_mut(popped.symbol_idx) {
            sym.end_line = last_non_empty_line.max(sym.start_line);
        }
    }

    result
}

// =============================================================================
// Rust Parser
// =============================================================================

fn parse_rust(
    orig_lines: &[&str],
    _comment_stripped_lines: &[&str],
    clean_lines: &[&str],
    _line_starts_in_string: &[bool],
) -> ParsedFile {
    let mut result = ParsedFile::default();
    let mut frames: Vec<BraceFrame> = Vec::new();
    let mut brace_depth = 0i32;

    // 1. Collect multi-line or single-line `use ...;` and `mod foo;` from string-stripped lines
    let joined_clean = clean_lines.join("\n");
    for stmt in joined_clean.split(';') {
        let t = stmt.trim();
        let use_body = t
            .strip_prefix("pub(crate) use ")
            .or_else(|| t.strip_prefix("pub(super) use "))
            .or_else(|| t.strip_prefix("pub use "))
            .or_else(|| t.strip_prefix("use "));
        if let Some(body) = use_body {
            let root = body
                .split("::{")
                .next()
                .unwrap_or(body)
                .split(" as ")
                .next()
                .unwrap_or("")
                .trim();
            if !root.is_empty() {
                push_unique(&mut result.imports, root.to_string());
            }
        }
        let mod_body = t
            .strip_prefix("pub(crate) mod ")
            .or_else(|| t.strip_prefix("pub mod "))
            .or_else(|| t.strip_prefix("mod "));
        if let Some(mb) = mod_body {
            if !mb.contains('{') {
                if let Some((name, _)) = take_ident(mb) {
                    push_unique(&mut result.imports, name.to_string());
                }
            }
        }
    }

    // 2. Symbols with brace tracking
    for (idx, clean_line) in clean_lines.iter().enumerate() {
        let line_num = (idx + 1) as i32;
        let t = clean_line.trim();
        let depth_before = brace_depth;
        let (opens, closes) = count_braces(clean_line);
        let mut pushed_symbol_frame = false;

        if !t.is_empty() && !t.starts_with('#') {
            let (exported, mut rest) = strip_rust_vis(t);

            let parent_impl_or_trait = frames
                .iter()
                .rev()
                .find(|f| {
                    matches!(
                        f.scope_kind.as_deref(),
                        Some("impl") | Some("trait") | Some("module")
                    )
                })
                .and_then(|f| {
                    f.scope_name
                        .as_ref()
                        .map(|n| (n.clone(), f.scope_kind.clone().unwrap_or_default()))
                });

            if let Some(after) = rest.strip_prefix("struct ") {
                if let Some((name, _)) = take_ident(after) {
                    let sym_idx = result.symbols.len();
                    result.symbols.push(ParsedSymbol {
                        symbol_name: name.to_string(),
                        qualified_name: name.to_string(),
                        symbol_kind: "struct".to_string(),
                        signature: clean_sig(orig_lines, idx),
                        start_line: line_num,
                        end_line: line_num,
                        exported,
                        parent_symbol: None,
                    });
                    if exported {
                        push_unique(&mut result.exports, name.to_string());
                    }
                    if opens > closes {
                        frames.push(BraceFrame {
                            symbol_idx: Some(sym_idx),
                            scope_name: Some(name.to_string()),
                            scope_kind: Some("struct".to_string()),
                            open_depth: depth_before,
                        });
                        pushed_symbol_frame = true;
                    }
                }
            } else if let Some(after) = rest.strip_prefix("enum ") {
                if let Some((name, _)) = take_ident(after) {
                    let sym_idx = result.symbols.len();
                    result.symbols.push(ParsedSymbol {
                        symbol_name: name.to_string(),
                        qualified_name: name.to_string(),
                        symbol_kind: "enum".to_string(),
                        signature: clean_sig(orig_lines, idx),
                        start_line: line_num,
                        end_line: line_num,
                        exported,
                        parent_symbol: None,
                    });
                    if exported {
                        push_unique(&mut result.exports, name.to_string());
                    }
                    if opens > closes {
                        frames.push(BraceFrame {
                            symbol_idx: Some(sym_idx),
                            scope_name: Some(name.to_string()),
                            scope_kind: Some("enum".to_string()),
                            open_depth: depth_before,
                        });
                        pushed_symbol_frame = true;
                    }
                }
            } else if let Some(after) = rest.strip_prefix("trait ") {
                if let Some((name, _)) = take_ident(after) {
                    let sym_idx = result.symbols.len();
                    result.symbols.push(ParsedSymbol {
                        symbol_name: name.to_string(),
                        qualified_name: name.to_string(),
                        symbol_kind: "trait".to_string(),
                        signature: clean_sig(orig_lines, idx),
                        start_line: line_num,
                        end_line: line_num,
                        exported,
                        parent_symbol: None,
                    });
                    if exported {
                        push_unique(&mut result.exports, name.to_string());
                    }
                    if opens > closes {
                        frames.push(BraceFrame {
                            symbol_idx: Some(sym_idx),
                            scope_name: Some(name.to_string()),
                            scope_kind: Some("trait".to_string()),
                            open_depth: depth_before,
                        });
                        pushed_symbol_frame = true;
                    }
                }
            } else if let Some(after) = rest.strip_prefix("impl") {
                if after.starts_with(char::is_whitespace) || after.starts_with('<') {
                    if let Some(target_type) = parse_rust_impl_target(after) {
                        if opens > closes {
                            frames.push(BraceFrame {
                                symbol_idx: None,
                                scope_name: Some(target_type),
                                scope_kind: Some("impl".to_string()),
                                open_depth: depth_before,
                            });
                            pushed_symbol_frame = true;
                        }
                    }
                }
            } else if let Some(after) = rest.strip_prefix("type ") {
                if let Some((name, after_name)) = take_ident(after) {
                    if after_name.trim_start().starts_with('=') {
                        result.symbols.push(ParsedSymbol {
                            symbol_name: name.to_string(),
                            qualified_name: name.to_string(),
                            symbol_kind: "type".to_string(),
                            signature: clean_sig(orig_lines, idx),
                            start_line: line_num,
                            end_line: line_num,
                            exported,
                            parent_symbol: None,
                        });
                        if exported {
                            push_unique(&mut result.exports, name.to_string());
                        }
                    }
                }
            } else if let Some(after) = rest.strip_prefix("mod ") {
                if opens > closes {
                    if let Some((name, _)) = take_ident(after) {
                        let sym_idx = result.symbols.len();
                        result.symbols.push(ParsedSymbol {
                            symbol_name: name.to_string(),
                            qualified_name: name.to_string(),
                            symbol_kind: "module".to_string(),
                            signature: clean_sig(orig_lines, idx),
                            start_line: line_num,
                            end_line: line_num,
                            exported,
                            parent_symbol: None,
                        });
                        frames.push(BraceFrame {
                            symbol_idx: Some(sym_idx),
                            scope_name: Some(name.to_string()),
                            scope_kind: Some("module".to_string()),
                            open_depth: depth_before,
                        });
                        pushed_symbol_frame = true;
                    }
                }
            } else {
                // strip fn qualifiers
                for q in ["async ", "unsafe ", "const "] {
                    if let Some(r) = rest.strip_prefix(q) {
                        rest = r.trim_start();
                    }
                }
                if let Some(after) = rest.strip_prefix("fn ") {
                    if let Some((name, after_name)) = take_ident(after) {
                        let tail = after_name.trim_start();
                        if tail.starts_with('(') || tail.starts_with('<') {
                            let (kind, parent, qualified) = match parent_impl_or_trait {
                                Some((ref p, ref sk)) if sk == "impl" || sk == "trait" => (
                                    "method".to_string(),
                                    Some(p.clone()),
                                    format!("{p}::{name}"),
                                ),
                                Some((ref p, _)) => (
                                    "function".to_string(),
                                    Some(p.clone()),
                                    format!("{p}::{name}"),
                                ),
                                None => ("function".to_string(), None, name.to_string()),
                            };
                            let sym_idx = result.symbols.len();
                            result.symbols.push(ParsedSymbol {
                                symbol_name: name.to_string(),
                                qualified_name: qualified,
                                symbol_kind: kind.clone(),
                                signature: clean_sig(orig_lines, idx),
                                start_line: line_num,
                                end_line: line_num,
                                exported,
                                parent_symbol: parent,
                            });
                            if exported && frames.is_empty() {
                                push_unique(&mut result.exports, name.to_string());
                            }
                            if opens > closes {
                                frames.push(BraceFrame {
                                    symbol_idx: Some(sym_idx),
                                    scope_name: Some(name.to_string()),
                                    scope_kind: Some(kind),
                                    open_depth: depth_before,
                                });
                                pushed_symbol_frame = true;
                            }
                        }
                    }
                }
            }
        }

        brace_depth = (brace_depth + opens - closes).max(0);
        if !pushed_symbol_frame || closes > 0 {
            close_brace_frames(&mut frames, &mut result.symbols, brace_depth, line_num);
        }
    }

    let last_line = clean_lines.len() as i32;
    close_brace_frames(&mut frames, &mut result.symbols, 0, last_line);

    result
}

fn strip_rust_vis(s: &str) -> (bool, &str) {
    if let Some(after) = s.strip_prefix("pub(") {
        if let Some((_, rest)) = after.split_once(')') {
            return (true, rest.trim_start());
        }
    }
    if let Some(after) = s.strip_prefix("pub ") {
        return (true, after.trim_start());
    }
    (false, s)
}

fn parse_rust_impl_target(after_impl: &str) -> Option<String> {
    let mut s = after_impl.trim_start();
    // Skip leading generic params `impl<T: Foo> ...`
    if s.starts_with('<') {
        let mut depth = 0i32;
        let mut end_idx = None;
        for (i, ch) in s.char_indices() {
            match ch {
                '<' => depth += 1,
                '>' => {
                    depth -= 1;
                    if depth == 0 {
                        end_idx = Some(i + 1);
                        break;
                    }
                }
                _ => {}
            }
        }
        if let Some(idx) = end_idx {
            s = s[idx..].trim_start();
        }
    }
    let header = s.split('{').next().unwrap_or(s).split(" where ").next().unwrap_or(s);
    let target_part = header.split(" for ").last().unwrap_or(header).trim();
    let base = target_part.split('<').next().unwrap_or(target_part).trim();
    let last_seg = base.rsplit("::").next().unwrap_or(base).trim();
    take_ident(last_seg).map(|(id, _)| id.to_string())
}

// =============================================================================
// Go Parser
// =============================================================================

fn parse_go(
    orig_lines: &[&str],
    comment_stripped_lines: &[&str],
    clean_lines: &[&str],
    line_starts_in_string: &[bool],
) -> ParsedFile {
    let mut result = ParsedFile::default();
    let mut frames: Vec<BraceFrame> = Vec::new();
    let mut brace_depth = 0i32;

    let mut in_import_block = false;
    for (idx, line) in comment_stripped_lines.iter().enumerate() {
        if *line_starts_in_string.get(idx).unwrap_or(&false) {
            continue;
        }
        let clean_t = clean_lines.get(idx).map(|s| s.trim()).unwrap_or("");
        let t = line.trim();
        if clean_t.starts_with("import (") {
            in_import_block = true;
            continue;
        }
        if in_import_block {
            if clean_t.starts_with(')') {
                in_import_block = false;
                continue;
            }
            for q in extract_quoted_strings(t) {
                push_unique(&mut result.imports, q);
            }
        } else if clean_t == "import" || clean_t.starts_with("import ") {
            for q in extract_quoted_strings(t) {
                push_unique(&mut result.imports, q);
            }
        }
    }

    for (idx, clean_line) in clean_lines.iter().enumerate() {
        let line_num = (idx + 1) as i32;
        let t = clean_line.trim();
        let depth_before = brace_depth;
        let (opens, closes) = count_braces(clean_line);
        let mut pushed_symbol_frame = false;

        if !t.is_empty() {
            if let Some(after) = t.strip_prefix("type ") {
                if let Some((name, after_name)) = take_ident(after) {
                    let tail = after_name.trim_start();
                    let kind = if tail.starts_with("struct") {
                        "struct"
                    } else if tail.starts_with("interface") {
                        "interface"
                    } else {
                        "type"
                    };
                    let exported = name
                        .chars()
                        .next()
                        .map(|c| c.is_ascii_uppercase())
                        .unwrap_or(false);
                    let sym_idx = result.symbols.len();
                    result.symbols.push(ParsedSymbol {
                        symbol_name: name.to_string(),
                        qualified_name: name.to_string(),
                        symbol_kind: kind.to_string(),
                        signature: clean_sig(orig_lines, idx),
                        start_line: line_num,
                        end_line: line_num,
                        exported,
                        parent_symbol: None,
                    });
                    if exported {
                        push_unique(&mut result.exports, name.to_string());
                    }
                    if opens > closes {
                        frames.push(BraceFrame {
                            symbol_idx: Some(sym_idx),
                            scope_name: Some(name.to_string()),
                            scope_kind: Some(kind.to_string()),
                            open_depth: depth_before,
                        });
                        pushed_symbol_frame = true;
                    }
                }
            } else if let Some(after) = t.strip_prefix("func ") {
                let s = after.trim_start();
                if s.starts_with('(') {
                    // Method receiver: func (r *ReceiverType) MethodName(...)
                    if let Some((recv, after_recv)) = s[1..].split_once(')') {
                        let recv_type = recv
                            .split_whitespace()
                            .last()
                            .unwrap_or("")
                            .trim_start_matches('*');
                        if let Some((method_name, _)) = take_ident(after_recv) {
                            let exported = method_name
                                .chars()
                                .next()
                                .map(|c| c.is_ascii_uppercase())
                                .unwrap_or(false);
                            let parent = if recv_type.is_empty() {
                                None
                            } else {
                                Some(recv_type.to_string())
                            };
                            let qualified = match &parent {
                                Some(p) => format!("{p}.{method_name}"),
                                None => method_name.to_string(),
                            };
                            let sym_idx = result.symbols.len();
                            result.symbols.push(ParsedSymbol {
                                symbol_name: method_name.to_string(),
                                qualified_name: qualified,
                                symbol_kind: "method".to_string(),
                                signature: clean_sig(orig_lines, idx),
                                start_line: line_num,
                                end_line: line_num,
                                exported,
                                parent_symbol: parent,
                            });
                            if exported {
                                push_unique(&mut result.exports, method_name.to_string());
                            }
                            if opens > closes {
                                frames.push(BraceFrame {
                                    symbol_idx: Some(sym_idx),
                                    scope_name: Some(method_name.to_string()),
                                    scope_kind: Some("method".to_string()),
                                    open_depth: depth_before,
                                });
                                pushed_symbol_frame = true;
                            }
                        }
                    }
                } else if let Some((func_name, _)) = take_ident(s) {
                    let exported = func_name
                        .chars()
                        .next()
                        .map(|c| c.is_ascii_uppercase())
                        .unwrap_or(false);
                    let sym_idx = result.symbols.len();
                    result.symbols.push(ParsedSymbol {
                        symbol_name: func_name.to_string(),
                        qualified_name: func_name.to_string(),
                        symbol_kind: "function".to_string(),
                        signature: clean_sig(orig_lines, idx),
                        start_line: line_num,
                        end_line: line_num,
                        exported,
                        parent_symbol: None,
                    });
                    if exported {
                        push_unique(&mut result.exports, func_name.to_string());
                    }
                    if opens > closes {
                        frames.push(BraceFrame {
                            symbol_idx: Some(sym_idx),
                            scope_name: Some(func_name.to_string()),
                            scope_kind: Some("function".to_string()),
                            open_depth: depth_before,
                        });
                        pushed_symbol_frame = true;
                    }
                }
            }
        }

        brace_depth = (brace_depth + opens - closes).max(0);
        if !pushed_symbol_frame || closes > 0 {
            close_brace_frames(&mut frames, &mut result.symbols, brace_depth, line_num);
        }
    }

    let last_line = clean_lines.len() as i32;
    close_brace_frames(&mut frames, &mut result.symbols, 0, last_line);

    result
}

// =============================================================================
// SQL Parser
// =============================================================================

fn parse_sql(
    orig_lines: &[&str],
    _comment_stripped_lines: &[&str],
    clean_lines: &[&str],
) -> ParsedFile {
    let mut result = ParsedFile::default();
    let mut active_sym: Option<usize> = None;

    for (idx, clean_line) in clean_lines.iter().enumerate() {
        let line_num = (idx + 1) as i32;
        let t = clean_line.trim();
        if t.is_empty() {
            continue;
        }
        let lower = t.to_lowercase();
        if lower.starts_with("create ") {
            if let Some((kind, name)) = parse_sql_create_header(&lower, t) {
                if let Some(prev_idx) = active_sym.take() {
                    if let Some(sym) = result.symbols.get_mut(prev_idx) {
                        sym.end_line = (line_num - 1).max(sym.start_line);
                    }
                }
                let sym_idx = result.symbols.len();
                result.symbols.push(ParsedSymbol {
                    symbol_name: name.clone(),
                    qualified_name: name.clone(),
                    symbol_kind: kind.to_string(),
                    signature: clean_sig(orig_lines, idx),
                    start_line: line_num,
                    end_line: line_num,
                    exported: true,
                    parent_symbol: None,
                });
                push_unique(&mut result.exports, name);
                if !t.ends_with(';') {
                    active_sym = Some(sym_idx);
                }
            }
        } else if let Some(sym_idx) = active_sym {
            if let Some(sym) = result.symbols.get_mut(sym_idx) {
                sym.end_line = line_num;
            }
            if t.ends_with(';') {
                active_sym = None;
            }
        }
    }

    result
}

fn parse_sql_create_header(lower: &str, orig: &str) -> Option<(&'static str, String)> {
    let kinds = [
        ("materialized view", "view"),
        ("unique index", "index"),
        ("table", "table"),
        ("view", "view"),
        ("function", "function"),
        ("procedure", "procedure"),
        ("trigger", "trigger"),
        ("index", "index"),
    ];
    let mut best: Option<(usize, &str, &str)> = None;
    for (kw, kind) in kinds {
        let needle = format!(" {kw} ");
        if let Some(pos) = lower.find(&needle) {
            let after_pos = pos + needle.len();
            if best.map(|b| pos < b.0).unwrap_or(true) {
                best = Some((pos, kind, &orig[after_pos..]));
            }
        }
    }
    let (_, kind, mut rest) = best?;
    let rest_lower = rest.to_lowercase();
    if rest_lower.starts_with("if not exists ") {
        rest = &rest["if not exists ".len()..];
    } else if rest_lower.starts_with("concurrently ") {
        rest = &rest["concurrently ".len()..];
        let rl2 = rest.to_lowercase();
        if rl2.starts_with("if not exists ") {
            rest = &rest["if not exists ".len()..];
        }
    }
    let raw_name = rest
        .trim_start()
        .split(|c: char| c.is_whitespace() || c == '(' || c == ';')
        .next()
        .unwrap_or("")
        .trim_matches('"')
        .trim_matches('`');
    if raw_name.is_empty() {
        None
    } else {
        Some((kind, raw_name.to_string()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_typescript_parsing_comments_strings_classes_imports_calls() {
        let src = r#"
import { AuthPrincipal } from './auth';
import * as db from '../db';
// function commentedOutShouldNotAppear() {}
/*
class FakeClassInBlockComment {
    fakeMethod() {}
}
*/

const fakeInString = "export function notARealFunction() { return fakeCall(); }";

export interface UserConfig {
    id: string;
    role: string;
}

export class AuthService {
    async verifyToken(token: string): Promise<AuthPrincipal> {
        const parsed = parseJwt(token);
        return this.loadUser(parsed.sub);
    }

    loadUser(id: string) {
        return db.findById(id);
    }
}

export function helperBuild(name: string) {
    return formatName(name);
}

export const arrowHandler = async (req: Request) => {
    return helperBuild(req.url);
};
"#;
        let parsed = parse_source("src/auth_service.ts", src);
        assert_eq!(parsed.language, "typescript");
        assert!(parsed.imports.contains(&"./auth".to_string()));
        assert!(parsed.imports.contains(&"../db".to_string()));

        let names: Vec<&str> = parsed
            .symbols
            .iter()
            .map(|s| s.qualified_name.as_str())
            .collect();
        assert!(names.contains(&"UserConfig"));
        assert!(names.contains(&"AuthService"));
        assert!(names.contains(&"AuthService.verifyToken"));
        assert!(names.contains(&"AuthService.loadUser"));
        assert!(names.contains(&"helperBuild"));
        assert!(names.contains(&"arrowHandler"));
        assert!(!names.contains(&"commentedOutShouldNotAppear"));
        assert!(!names.contains(&"FakeClassInBlockComment"));
        assert!(!names.contains(&"notARealFunction"));

        let verify = parsed
            .symbols
            .iter()
            .find(|s| s.qualified_name == "AuthService.verifyToken")
            .unwrap();
        assert_eq!(verify.symbol_kind, "method");
        assert_eq!(verify.parent_symbol.as_deref(), Some("AuthService"));
        assert!(verify.end_line > verify.start_line);

        let cls = parsed
            .symbols
            .iter()
            .find(|s| s.qualified_name == "AuthService")
            .unwrap();
        assert_eq!(cls.symbol_kind, "class");
        assert!(cls.exported);
        assert!(cls.end_line >= verify.end_line);

        assert!(parsed.calls.contains(&"parseJwt".to_string()));
        assert!(parsed.calls.contains(&"findById".to_string()));
        assert!(parsed.calls.contains(&"formatName".to_string()));
        assert!(!parsed.calls.contains(&"fakeCall".to_string()));
    }

    #[test]
    fn test_python_parsing_indentation_and_docstrings() {
        let src = r#"
import os, sys as system
from brain.models import Workspace, Project

DOC = """
def fake_in_docstring():
    fake_call()
"""

# def fake_commented():
#     pass

class SyncEngine:
    def __init__(self, url: str):
        self.url = url

    async def push_files(self, files: list):
        prepared = prepare_payload(files)
        return send_http(self.url, prepared)

def run_cli(args):
    engine = SyncEngine(args.url)
    return engine.push_files([])
"#;
        let parsed = parse_source("cli/sync.py", src);
        assert_eq!(parsed.language, "python");
        assert!(parsed.imports.contains(&"os".to_string()));
        assert!(parsed.imports.contains(&"sys".to_string()));
        assert!(parsed.imports.contains(&"brain.models".to_string()));

        let names: Vec<&str> = parsed
            .symbols
            .iter()
            .map(|s| s.qualified_name.as_str())
            .collect();
        assert!(names.contains(&"SyncEngine"));
        assert!(names.contains(&"SyncEngine.__init__"));
        assert!(names.contains(&"SyncEngine.push_files"));
        assert!(names.contains(&"run_cli"));
        assert!(!names.contains(&"fake_in_docstring"));
        assert!(!names.contains(&"fake_commented"));

        let push = parsed
            .symbols
            .iter()
            .find(|s| s.qualified_name == "SyncEngine.push_files")
            .unwrap();
        assert_eq!(push.symbol_kind, "method");
        assert_eq!(push.parent_symbol.as_deref(), Some("SyncEngine"));
        assert!(push.exported);
        assert!(push.end_line > push.start_line);

        let init = parsed
            .symbols
            .iter()
            .find(|s| s.qualified_name == "SyncEngine.__init__")
            .unwrap();
        assert!(!init.exported);

        assert!(parsed.calls.contains(&"prepare_payload".to_string()));
        assert!(parsed.calls.contains(&"send_http".to_string()));
        assert!(!parsed.calls.contains(&"fake_call".to_string()));
    }

    #[test]
    fn test_rust_parsing_structs_impls_lifetimes_and_calls() {
        let src = r##"
use crate::models::{Project, Workspace};
use std::sync::Arc;
mod helpers;

// fn commented_fn() {}
/* /* nested block comment */ fn nested_commented() {} */

pub struct CodeIndexer<'a> {
    pub label: &'a str,
}

pub enum IndexMode {
    Fast,
    Full,
}

impl<'a> CodeIndexer<'a> {
    pub async fn index_file(&self, path: &str) -> usize {
        let parsed = parse_source(path, "");
        parsed.symbols.len()
    }
}

pub fn build_graph(idx: &CodeIndexer<'_>) -> usize {
    let raw = r#"fn fake_raw_string() { nope_call(); }"#;
    let _ch = 'x';
    compute_score(raw.len())
}
"##;
        let parsed = parse_source("backend/src/indexer.rs", src);
        assert_eq!(parsed.language, "rust");
        assert!(parsed.imports.contains(&"crate::models".to_string()));
        assert!(parsed.imports.contains(&"std::sync::Arc".to_string()));
        assert!(parsed.imports.contains(&"helpers".to_string()));

        let names: Vec<&str> = parsed
            .symbols
            .iter()
            .map(|s| s.qualified_name.as_str())
            .collect();
        assert!(names.contains(&"CodeIndexer"));
        assert!(names.contains(&"IndexMode"));
        assert!(names.contains(&"CodeIndexer::index_file"));
        assert!(names.contains(&"build_graph"));
        assert!(!names.contains(&"commented_fn"));
        assert!(!names.contains(&"nested_commented"));
        assert!(!names.contains(&"fake_raw_string"));

        let method = parsed
            .symbols
            .iter()
            .find(|s| s.qualified_name == "CodeIndexer::index_file")
            .unwrap();
        assert_eq!(method.symbol_kind, "method");
        assert_eq!(method.parent_symbol.as_deref(), Some("CodeIndexer"));
        assert!(method.exported);
        assert!(method.end_line > method.start_line);

        assert!(parsed.calls.contains(&"parse_source".to_string()));
        assert!(parsed.calls.contains(&"compute_score".to_string()));
        assert!(!parsed.calls.contains(&"nope_call".to_string()));
    }

    #[test]
    fn test_go_and_sql_parsing() {
        let go_src = r#"
package main

import (
    "fmt"
    "net/http"
)

type Server struct {
    Addr string
}

func (s *Server) Start() error {
    fmt.Println(s.Addr)
    return http.ListenAndServe(s.Addr, nil)
}

func helper() int {
    return 42
}
"#;
        let go_parsed = parse_source("cmd/server.go", go_src);
        assert_eq!(go_parsed.language, "go");
        assert!(go_parsed.imports.contains(&"fmt".to_string()));
        assert!(go_parsed.imports.contains(&"net/http".to_string()));
        assert!(go_parsed
            .symbols
            .iter()
            .any(|s| s.qualified_name == "Server" && s.symbol_kind == "struct" && s.exported));
        assert!(go_parsed
            .symbols
            .iter()
            .any(|s| s.qualified_name == "Server.Start"
                && s.symbol_kind == "method"
                && s.parent_symbol.as_deref() == Some("Server")
                && s.exported));
        assert!(go_parsed
            .symbols
            .iter()
            .any(|s| s.qualified_name == "helper" && !s.exported));

        let sql_src = r#"
-- CREATE TABLE ignored_comment (id INT);
CREATE TABLE IF NOT EXISTS workspace_files (
    id UUID PRIMARY KEY,
    file_path TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_ws_files_path ON workspace_files (file_path);

CREATE OR REPLACE FUNCTION refresh_stats() RETURNS void AS $$
BEGIN
    PERFORM 1;
END;
$$ LANGUAGE plpgsql;
"#;
        let sql_parsed = parse_source("db/schema.sql", sql_src);
        assert_eq!(sql_parsed.language, "sql");
        let sql_names: Vec<(&str, &str)> = sql_parsed
            .symbols
            .iter()
            .map(|s| (s.symbol_name.as_str(), s.symbol_kind.as_str()))
            .collect();
        assert!(sql_names.contains(&("workspace_files", "table")));
        assert!(sql_names.contains(&("idx_ws_files_path", "index")));
        assert!(sql_names.contains(&("refresh_stats", "function")));
        assert!(!sql_names.iter().any(|(n, _)| *n == "ignored_comment"));
    }

    #[test]
    fn test_multiline_ts_imports_methods_and_string_non_imports() {
        let ts_src = r#"
import {
    Alpha,
    Beta,
} from './multi_dep';
export {
    Alpha,
    Gamma as RenamedGamma,
} from './reexport_dep';

const templateDoc = `
import { FakeFromTemplate } from './fake_template';
require('./fake_require');
`;

export class MultiLineService {
    async processBatch(
        items: string[],
        limit: number,
    ): Promise<void> {
        runWorker(items, limit);
    }
}
"#;
        let ts_parsed = parse_source("src/multi.ts", ts_src);
        assert!(ts_parsed.imports.contains(&"./multi_dep".to_string()));
        assert!(ts_parsed.imports.contains(&"./reexport_dep".to_string()));
        assert!(!ts_parsed.imports.contains(&"./fake_template".to_string()));
        assert!(!ts_parsed.imports.contains(&"./fake_require".to_string()));
        assert!(ts_parsed.exports.contains(&"RenamedGamma".to_string()));

        let method = ts_parsed
            .symbols
            .iter()
            .find(|s| s.qualified_name == "MultiLineService.processBatch")
            .expect("multi-line TS method should be parsed");
        assert_eq!(method.symbol_kind, "method");
        assert!(method.end_line > method.start_line);
        assert!(ts_parsed.calls.contains(&"runWorker".to_string()));
        assert!(!ts_parsed.calls.contains(&"processBatch".to_string()));

        let py_src = r#"
from real.pkg import helper

DOC = """
import fake_os
from fake.pkg import bad_fn
"""

def real_fn(x: int) -> int:
    return helper(x)
"#;
        let py_parsed = parse_source("app/sample.py", py_src);
        assert!(py_parsed.imports.contains(&"real.pkg".to_string()));
        assert!(!py_parsed.imports.contains(&"fake_os".to_string()));
        assert!(!py_parsed.imports.contains(&"fake.pkg".to_string()));
        assert!(py_parsed.calls.contains(&"helper".to_string()));
        assert!(!py_parsed.calls.contains(&"real_fn".to_string()));

        let rs_src = r##"
use crate::real_mod;

pub(crate) fn crate_fn(a: i32) -> i32 {
    let s = r#"
use crate::fake_mod;
"#;
    compute_val(a + s.len() as i32)
}
"##;
        let rs_parsed = parse_source("src/lib.rs", rs_src);
        assert!(rs_parsed.imports.contains(&"crate::real_mod".to_string()));
        assert!(!rs_parsed.imports.contains(&"crate::fake_mod".to_string()));
        assert!(rs_parsed.calls.contains(&"compute_val".to_string()));
        assert!(!rs_parsed.calls.contains(&"crate_fn".to_string()));
    }

    #[test]
    fn test_single_line_unaliased_go_and_ts_side_effect_imports() {
        let go_src = r#"
package main

import "fmt"
import alias "net/http"

const banner = `
import "fake/pkg"
`

func main() {
    fmt.Println(banner)
}
"#;
        let go_parsed = parse_source("cmd/app.go", go_src);
        assert!(go_parsed.imports.contains(&"fmt".to_string()));
        assert!(go_parsed.imports.contains(&"net/http".to_string()));
        assert!(!go_parsed.imports.contains(&"fake/pkg".to_string()));

        let ts_src = r#"
import "./polyfill"
import './setup';

const ignored = `
import "./fake_side_effect"
`;

export function boot() {
    return ignored.length;
}
"#;
        let ts_parsed = parse_source("src/boot.ts", ts_src);
        assert!(ts_parsed.imports.contains(&"./polyfill".to_string()));
        assert!(ts_parsed.imports.contains(&"./setup".to_string()));
        assert!(!ts_parsed.imports.contains(&"./fake_side_effect".to_string()));
    }

    #[test]
    fn call_sites_respect_language_and_type_arguments() {
        let ts=parse_source("format.ts", "export function render() { format(); fetchItems<Array<User>>(); onRender?.(); assert(true); }");
        assert_eq!(ts.calls, ["format", "fetchItems", "onRender", "assert"]);
        let py = parse_source("show.py", "def show():\n    format(1)\n    print('ok')");
        assert_eq!(py.calls, ["format"]);
        let rs = parse_source(
            "show.rs",
            "fn show() { format!(\"{}\", data()); println!(\"ok\"); }",
        );
        assert_eq!(rs.calls, ["data"]);
    }
}
