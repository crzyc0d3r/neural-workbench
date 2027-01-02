use std::{
    collections::{HashMap, HashSet},
    sync::LazyLock,
};

use regex::Regex;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use super::{Document, MediaEdge, MediaGraph, MediaNode};

// A stable workspace-local identity lets the same concept join several sources.
// Never coalesce it with a symbol or a similarly named concept on another machine.
fn concept_id(workspace: Uuid, label: &str) -> Uuid {
    let mut hash = Sha256::new();
    hash.update(b"media-concept:");
    hash.update(workspace.as_bytes());
    hash.update(label.to_lowercase().as_bytes());
    Uuid::from_bytes(hash.finalize()[..16].try_into().unwrap())
}

type Names = HashMap<String, Option<Uuid>>;

fn declare(names: &mut Names, key: String, id: Uuid) {
    names
        .entry(key)
        .and_modify(|old| {
            if *old != Some(id) {
                *old = None
            }
        })
        .or_insert(Some(id));
}

static TOKEN: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[\pL_][\pL\pN_./:-]*").unwrap());
static MARK: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
    r"\x60([^\x60\n]{1,100})\x60|\[\[([^\]]{1,100})\]\]|\*\*([^*]{1,100})\*\*|\]\(([^)\s]{1,512})\)"
).unwrap()
});
static RELATION: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
    r"(?i)\b(depends[_ ]on|uses?|implements?|calls?|produces?|requires?|extends?|contains?|processes|routes?[_ ]to|references?|related[_ ]to|connects?[_ ]to|is a|is an)\b|--?>|→|=>"
).unwrap()
});

fn relation(word: &str) -> &'static str {
    match word.to_ascii_lowercase().replace('_', " ").as_str() {
        "depends on" => "depends_on",
        "use" | "uses" => "uses",
        "implements" | "implement" => "implements",
        "call" | "calls" => "calls",
        "produces" | "produce" => "produces",
        "requires" | "require" => "requires",
        "extends" | "extend" | "is a" | "is an" => "extends",
        "contains" | "contain" => "contains",
        "processes" => "processes",
        "references" | "reference" => "references",
        "route to" | "routes to" | "->" | "-->" | "→" | "=>" => "routes_to",
        _ => "related_to",
    }
}

fn clean(label: &str) -> &str {
    label.trim_matches(|c: char| c.is_whitespace() || "*`[](){}<>.,:;-\"'".contains(c))
}

fn phrase(raw: &str, left: bool) -> String {
    let raw = clean(raw);
    let raw = raw
        .strip_prefix("The ")
        .or_else(|| raw.strip_prefix("the "))
        .unwrap_or(raw);
    let words: Vec<_> = raw.split_whitespace().collect();
    if words.is_empty() {
        return String::new();
    }
    let first = if left {
        words.len().saturating_sub(3)
    } else {
        0
    };
    let end = if left {
        words.len()
    } else {
        words.len().min(3)
    };
    let mut pick = &words[first..end];
    if left {
        if let Some(i) = pick.iter().rposition(|s| {
            matches!(
                *s,
                "and" | "or" | "to" | "by" | "via" | "for" | "from" | "a" | "an" | "the"
            )
        }) {
            pick = &pick[i + 1..];
        }
    } else if let Some(i) = pick.iter().position(|s| {
        matches!(
            *s,
            "and" | "or" | "to" | "by" | "via" | "for" | "from" | "with" | "in" | "on" | "as"
        )
    }) {
        pick = &pick[..i];
    }
    clean(&pick.join(" ")).to_owned()
}

fn relative_link(doc: &str, label: &str) -> Option<String> {
    let path = label.split(['?', '#']).next()?.trim();
    if path.is_empty() || path.contains(':') || path.starts_with('/') {
        return None;
    }
    let mut parts: Vec<_> = doc.split('/').collect();
    parts.pop();
    for segment in path.split('/') {
        match segment {
            "" | "." => {}
            ".." => {
                parts.pop()?;
            }
            _ => parts.push(segment),
        }
    }
    Some(parts.join("/"))
}

const MAX_CONCEPTS: usize = 64;
const MAX_LINKS: usize = 160;

struct Builder<'a> {
    workspace: Uuid,
    doc: &'a Document,
    names: &'a Names,
    graph: &'a mut MediaGraph,
    known: &'a mut HashSet<Uuid>,
    concepts: Vec<(Uuid, String, i32)>,
    seen: HashSet<(Uuid, Uuid, &'static str)>,
    labels: HashMap<Uuid, String>,
    truncated: bool,
    vision: bool,
}

impl Builder<'_> {
    fn edge(
        &mut self,
        source: Uuid,
        target: Uuid,
        relation: &'static str,
        confidence: &'static str,
        evidence: &str,
        line: i32,
    ) {
        if self.seen.len() >= MAX_LINKS {
            self.truncated = true;
            return;
        }
        if source != target && self.seen.insert((source, target, relation)) {
            self.graph.edges.push(MediaEdge {
                document: self.doc.id,
                source,
                target,
                relation,
                confidence: if self.vision { "inferred" } else { confidence },
                evidence: evidence.trim().chars().take(280).collect(),
                line,
            });
        }
    }

    fn resolve(
        &mut self,
        label: &str,
        mark: &'static str,
        evidence: &str,
        line: i32,
    ) -> Option<Uuid> {
        let label = clean(label);
        if label.is_empty() || label.len() > 512 || !label.chars().any(char::is_alphabetic) {
            return None;
        }
        if let Some(id) = self.names.get(label) {
            // A duplicate identifier is genuinely ambiguous. Never pick a checkout
            // or overload by arbitrary presentation order.
            let id = (*id)?;
            self.labels.entry(id).or_insert_with(|| label.to_owned());
            self.edge(self.doc.id, id, "references", "resolved", evidence, line);
            return Some(id);
        }
        if mark == "code"
            || label.chars().count() > 96
            || label.contains("://")
            || label.len() == 1 && !label.starts_with(char::is_uppercase)
        {
            return None;
        }
        let id = concept_id(self.workspace, label);
        if !self.labels.contains_key(&id) {
            if self.concepts.len() >= MAX_CONCEPTS {
                self.truncated = true;
                return None;
            }
            self.labels.insert(id, label.to_owned());
            self.concepts.push((id, label.to_owned(), line));
            if self.known.insert(id) {
                self.graph.nodes.push(MediaNode {
                    id,
                    file: self.doc.id,
                    name: label.to_owned(),
                    path: self.doc.path.clone(),
                    kind: "concept".into(),
                    line,
                });
            }
        }
        self.edge(
            self.doc.id,
            id,
            if mark == "heading" {
                "describes"
            } else {
                "mentions"
            },
            if mark == "inferred" {
                "inferred"
            } else {
                "extracted"
            },
            evidence,
            line,
        );
        Some(id)
    }

    fn scan(&mut self) {
        let mut terms: HashMap<&str, (usize, i32)> = HashMap::new();
        let doc = self.doc;
        for (i, raw) in doc.body.lines().enumerate() {
            if self.seen.len() >= MAX_LINKS || i >= 8192 {
                self.truncated = true;
                break;
            }
            let line = i as i32 + 1;
            let text = raw.trim();
            if doc.method.ends_with("vision") && text == super::extract::VISION_HEADER {
                self.vision = true;
                continue;
            }
            if text.is_empty()
                || text == "WEBVTT"
                || text.contains(" --> ") && text.starts_with(char::is_numeric)
            {
                continue;
            }
            if text.len() > 4096 {
                self.truncated = true;
            }
            let text = &text[..text.floor_char_boundary(4096)];
            if let Some(h) = text.strip_prefix('#') {
                self.resolve(h.trim_start_matches('#'), "heading", text, line);
            }
            for cap in MARK.captures_iter(text) {
                if let Some(link) = cap.get(4) {
                    if let Some(path) = relative_link(&doc.path, link.as_str()) {
                        self.resolve(&path, "code", text, line);
                    }
                } else if let Some(label) = cap.iter().skip(1).flatten().next() {
                    self.resolve(label.as_str(), "mention", text, line);
                }
            }
            for sentence in text
                .split([';', ',', '!', '?'])
                .flat_map(|part| part.split(". "))
            {
                let mut verbs = RELATION.find_iter(sentence).peekable();
                let mut previous = 0;
                while let Some(verb) = verbs.next() {
                    let end = verbs.peek().map_or(sentence.len(), |n| n.start());
                    let lhs = phrase(&sentence[previous..verb.start()], true);
                    let rhs = phrase(&sentence[verb.end()..end], false);
                    previous = verb.end();
                    if lhs.is_empty() || rhs.is_empty() {
                        continue;
                    }
                    if let (Some(a), Some(b)) = (
                        self.resolve(&lhs, "inferred", sentence, line),
                        self.resolve(&rhs, "inferred", sentence, line),
                    ) {
                        let confidence = if verb.as_str().contains(['>', '→']) {
                            "extracted"
                        } else {
                            "inferred"
                        };
                        self.edge(a, b, relation(verb.as_str()), confidence, sentence, line);
                    }
                }
            }
            for term in TOKEN.find_iter(text) {
                let name = clean(term.as_str());
                if name.len() < 2 || name.len() > 128 {
                    continue;
                }
                if self.names.contains_key(name) {
                    self.resolve(name, "code", text, line);
                } else if name.contains('_')
                    || name.chars().filter(|v| v.is_uppercase()).take(2).count() == 2
                {
                    self.resolve(name, "inferred", text, line);
                } else if name.len() >= 6
                    && terms.len() < 2048
                    && name.chars().all(char::is_alphabetic)
                {
                    terms.entry(name).or_insert((0, line)).0 += 1;
                }
            }
        }
        // Plain prose may contain no headings, markup or code identifiers.
        // Repeated terms are low-confidence mentions, never dependency edges.
        let mut terms: Vec<_> = terms.into_iter().filter(|(_, v)| v.0 >= 2).collect();
        terms.sort_by_key(|(term, (count, line))| (std::cmp::Reverse(*count), *line, *term));
        for (name, (_, line)) in terms.into_iter().take(6) {
            let evidence = doc
                .body
                .lines()
                .nth((line - 1) as usize)
                .unwrap_or_default();
            self.resolve(name, "inferred", evidence, line);
        }
    }
}

pub(super) fn build(
    workspace: Uuid,
    docs: Vec<Document>,
    paths: Vec<(Uuid, String)>,
    symbols: Vec<(Uuid, String, String)>,
    include_views: bool,
    full: bool,
) -> (MediaGraph, Vec<Value>) {
    let mut graph = MediaGraph::default();
    let mut names = Names::new();
    let mut known = HashSet::new();
    let mut views = Vec::new();
    for (id, path) in paths {
        if let Some((_, base)) = path.rsplit_once('/') {
            declare(&mut names, base.to_owned(), id);
        }
        declare(&mut names, path, id);
    }
    for (id, name, qualified) in symbols {
        declare(&mut names, name, id);
        declare(&mut names, qualified, id);
    }
    for doc in &docs {
        if doc.method != "workspace" {
            let mut base = doc.path.rsplit('/').next().unwrap_or_default().to_owned();
            if doc.from_workspace {
                base.push_str(" (text)");
            } else {
                declare(&mut names, doc.path.clone(), doc.id);
            }
            graph.nodes.push(MediaNode {
                id: doc.id,
                file: doc.id,
                name: base,
                path: doc.path.clone(),
                kind: doc.kind.clone(),
                line: 1,
            });
        }
    }
    for doc in &docs {
        let start = graph.edges.len();
        let mut engine = Builder {
            workspace,
            doc,
            names: &names,
            graph: &mut graph,
            known: &mut known,
            concepts: vec![],
            seen: HashSet::new(),
            labels: HashMap::from([(doc.id, doc.path.clone())]),
            truncated: doc.truncated,
            vision: false,
        };
        if let Some(source) = doc.source_node {
            engine.labels.insert(doc.id, format!("{} (text)", doc.path));
            engine.labels.insert(source, doc.path.clone());
            engine.edge(doc.id, source, "extracted_from", "resolved", &doc.path, 0);
        }
        if !doc.stale {
            engine.scan();
        }
        if !include_views {
            continue;
        }
        let concepts: Vec<_> = engine
            .concepts
            .iter()
            .map(|(id, name, line)| json!({"id":id,"name":name,"line":line}))
            .collect();
        let links:Vec<_>=engine.graph.edges[start..].iter().map(|e|json!({
            "source":engine.labels[&e.source],"target":engine.labels[&e.target],
            "source_id":e.source,"target_id":e.target,
            "relation":e.relation,"confidence":e.confidence,"line":e.line,"evidence":e.evidence,
        })).collect();
        let mut view = json!({
            "id":doc.id,"path":doc.path,"kind":doc.kind,"method":doc.method,
            "updated_at":doc.updated_at,"characters":doc.body.chars().count(),
            "preview":doc.body.chars().take(500).collect::<String>(),
            "truncated":engine.truncated,"concepts":concepts,"links":links,
            "from_workspace":doc.from_workspace, "stale":doc.stale,
        });
        if full {
            view["text"] = json!(doc.body);
        }
        views.push(view);
    }
    (graph, views)
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::Utc;

    fn doc(id: u128, body: &str) -> Document {
        Document {
            id: Uuid::from_u128(id),
            path: format!("docs/{id}.md"),
            kind: "document".into(),
            method: "text".into(),
            body: body.into(),
            updated_at: Utc::now(),
            truncated: false,
            from_workspace: false,
            source_node: None,
            stale: false,
        }
    }

    #[test]
    fn markdown_and_prose_capture_source_lines_and_active_code() {
        let ws = Uuid::new_v4();
        let file = Uuid::new_v4();
        let symbol = Uuid::new_v4();
        let text =
            "# Route planning\nAtlasPlanner depends on `lookup`.\n[Source](../src/route.rs#L2)";
        let (graph, views) = build(
            ws,
            vec![doc(1, text)],
            vec![(file, "src/route.rs".into())],
            vec![(symbol, "lookup".into(), "Route.lookup".into())],
            true,
            true,
        );
        assert_eq!(views[0]["text"], text);
        let relation = graph
            .edges
            .iter()
            .find(|e| e.relation == "depends_on")
            .unwrap();
        assert_eq!(relation.source, concept_id(ws, "atlasplanner"));
        assert_eq!(relation.target, symbol);
        assert_eq!(relation.confidence, "inferred");
        assert_eq!(relation.line, 2);
        assert_eq!(relation.document, Uuid::from_u128(1));
        assert!(relation.evidence.contains("depends on"));
        assert!(graph
            .edges
            .iter()
            .any(|e| e.target == file && e.line == 3 && e.confidence == "resolved"));
    }

    #[test]
    fn generated_arrows_and_identifiers_are_inferred_even_when_resolved() {
        let mut image = doc(
            2,
            &format!(
                "AtlasPlanner -> GeoRouter\n{}\n**Bridge** -> **Gate**",
                super::super::extract::VISION_HEADER
            ),
        );
        image.kind = "image".into();
        image.method = "ocr+vision".into();
        let source = Uuid::new_v4();
        image.source_node = Some(source);
        image.from_workspace = true;
        let (graph, _) = build(
            Uuid::new_v4(),
            vec![image],
            vec![],
            vec![(Uuid::new_v4(), "Gate".into(), "City.Gate".into())],
            true,
            false,
        );
        assert!(graph.edges.iter().any(|e| e.target == source
            && e.relation == "extracted_from"
            && e.confidence == "resolved"));
        assert!(graph
            .edges
            .iter()
            .any(|e| e.line == 1 && e.confidence == "extracted"));
        assert!(graph
            .edges
            .iter()
            .any(|e| e.line == 3 && e.relation == "routes_to"));
        assert!(graph
            .edges
            .iter()
            .filter(|e| e.line == 3)
            .all(|e| e.confidence == "inferred"));
    }

    #[test]
    fn ambiguous_names_never_resolve_by_row_order() {
        let a = Uuid::new_v4();
        let b = Uuid::new_v4();
        let (graph, _) = build(
            Uuid::new_v4(),
            vec![doc(1, "Use `save` or `Order.save`")],
            vec![],
            vec![
                (a, "save".into(), "Draft.save".into()),
                (b, "save".into(), "Order.save".into()),
            ],
            false,
            false,
        );
        assert!(!graph.edges.iter().any(|e| e.target == a));
        assert!(graph.edges.iter().any(|e| e.target == b));
    }

    #[test]
    fn concepts_join_sources_within_one_workspace_only() {
        let ws = Uuid::new_v4();
        let docs = vec![
            doc(1, "AtlasPlanner -> GeoRouter"),
            doc(2, "GeoRouter uses TransitMap"),
        ];
        let (graph, views) = build(ws, docs, vec![], vec![], true, false);
        let shared = concept_id(ws, "GeoRouter");
        assert_ne!(shared, concept_id(Uuid::new_v4(), "GeoRouter"));
        assert_eq!(graph.nodes.iter().filter(|n| n.id == shared).count(), 1);
        assert!(graph.edges.iter().any(|e| e.relation == "routes_to"
            && e.target == shared
            && e.confidence == "extracted"));
        assert!(graph
            .edges
            .iter()
            .any(|e| e.relation == "uses" && e.source == shared));
        assert!(views.iter().all(|v| v.get("text").is_none()));
    }

    #[test]
    fn synced_prose_reuses_its_file_node_and_signals_limits() {
        let body = (0..100)
            .map(|i| format!("## Feature {i}"))
            .collect::<Vec<_>>()
            .join("\n");
        let mut synced = doc(1, &body);
        synced.method = "workspace".into();
        let (graph, views) = build(Uuid::new_v4(), vec![synced], vec![], vec![], true, false);
        assert!(graph
            .nodes
            .iter()
            .all(|n| n.kind == "concept" && n.file == Uuid::from_u128(1)));
        assert_eq!(graph.nodes.len(), MAX_CONCEPTS);
        assert_eq!(views[0]["truncated"], true);
    }
}
