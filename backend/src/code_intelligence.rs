//! Read-only analysis over one materialized workspace. In particular, never traverse via
//! shared project or module nodes: a second checkout may have a different working tree.
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    sync::Arc,
};

use axum::{
    extract::{Path, Query, State},
    http::HeaderMap,
    Json,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sqlx::PgPool;
use uuid::Uuid;

use crate::{
    auth::require_auth,
    code_media::MediaGraph,
    code_parser,
    error::{AppError, AppResult},
    workspaces::{resolve_import_target, validate_relative_path},
    AppState,
};

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq, Default)]
#[serde(rename_all = "lowercase")]
enum Mode {
    #[default]
    Context,
    Impact,
    Dependencies,
    Trace,
    Changes,
    Flows,
    Overview,
}

#[derive(Default, Deserialize)]
#[serde(default)]
pub struct AnalysisQuery {
    mode: Mode,
    node_id: Option<Uuid>,
    target_id: Option<Uuid>,
    file_path: Option<String>,
    symbol_name: Option<String>,
    query: Option<String>,
    depth: Option<usize>,
    community: Option<usize>,
    base_id: Option<Uuid>,
    changed_paths: Option<Vec<String>>,
    limit: Option<usize>,
}

pub async fn intelligence_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<Uuid>,
    Query(query): Query<AnalysisQuery>,
) -> AppResult<Json<Value>> {
    require_auth(&state, &headers).await?;
    Ok(Json(analyze(&state.pool, id, query).await?))
}

#[derive(sqlx::FromRow)]
struct File {
    id: Uuid,
    path: String,
    language: String,
    change: Option<String>,
    imports: sqlx::types::Json<Vec<String>>,
    sites: Option<sqlx::types::Json<Vec<(i32, String)>>>,
    legacy_content: Option<String>,
    needs_content: bool,
}

#[derive(sqlx::FromRow)]
struct Symbol {
    id: Uuid,
    file: Uuid,
    name: String,
    qualified_name: String,
    kind: String,
    signature: String,
    line: i32,
    end_line: i32,
    parent: Option<String>,
}

#[derive(sqlx::FromRow)]
struct Import {
    src: Uuid,
    dst: Uuid,
    spec: String,
}

#[derive(sqlx::FromRow)]
struct Delta {
    path: String,
    before: Option<String>,
    after: Option<String>,
    scanned: bool,
}

#[derive(Serialize)]
struct SymbolChange {
    path: String,
    name: String,
    kind: &'static str,
    line: Option<i32>,
    before_line: Option<i32>,
}

pub async fn analyze(pool: &PgPool, id: Uuid, mut query: AnalysisQuery) -> AppResult<Value> {
    if (query.changed_paths.is_some() || query.base_id.is_some()) && query.mode != Mode::Changes {
        return Err(AppError::BadRequest(
            "changed_paths and base_id require changes mode".into(),
        ));
    }
    if let Some(paths) = query.changed_paths.as_mut() {
        if paths.is_empty() || paths.len() > 5000 || query.base_id.is_some() {
            return Err(AppError::BadRequest(
                "Supply 1–5000 changed_paths or a base_id".into(),
            ));
        }
        for path in paths.iter_mut() {
            *path = validate_relative_path(path)?;
        }
        paths.sort();
        paths.dedup();
    }
    // The file list, latest diff and symbols must agree even when a push commits mid-request.
    let mut tx = pool.begin().await?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
        .execute(&mut *tx)
        .await?;
    let (snapshot, parent) = sqlx::query_as::<_, (Option<Uuid>, Option<Uuid>)>(
        "SELECT w.last_snapshot_id, p.id FROM workspaces w
         LEFT JOIN workspace_snapshots s ON s.id = w.last_snapshot_id AND s.workspace_id = w.id
         LEFT JOIN workspace_snapshots p ON p.id = s.parent_snapshot_id AND p.workspace_id = w.id
         WHERE w.id = $1",
    )
    .bind(id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(|| AppError::NotFound("Workspace not found".into()))?;

    let base = query.base_id.or(parent);
    if let Some(base_id) = query.base_id {
        let valid: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM workspace_snapshots WHERE workspace_id=$1 AND id=$2)",
        )
        .bind(id)
        .bind(base_id)
        .fetch_one(&mut *tx)
        .await?;
        if !valid {
            return Err(AppError::NotFound(
                "Comparison snapshot not found in this workspace".into(),
            ));
        }
    }

    // Compare actual content hashes, since a push can include unchanged paths and change_kind
    // describes git status, not the delta from the last workspace snapshot.
    let files = sqlx::query_as::<_, File>(r#"
        WITH previous AS (
            SELECT item->>'path' AS path, item->>'blob_hash' AS hash
            FROM workspace_snapshots s, jsonb_array_elements(s.manifest) item
            WHERE s.id = $2 AND s.workspace_id = $1 AND item->>'is_deleted' IS DISTINCT FROM 'true'
        ), active AS (
            SELECT w.graph_node_id AS id, w.file_path AS path, w.language,
                CASE WHEN p.path IS NULL THEN 'added'
                     WHEN p.hash <> w.blob_hash THEN 'modified' END AS change,
                COALESCE(w.ast_summary->'imports','[]'::jsonb) AS imports, w.ast_summary->'call_sites' AS sites, b.hash, b.byte_size,
                NOT b.is_binary AND (lower(w.file_path) LIKE '%.md' OR
                    (w.language NOT IN ('text','sql') AND NOT w.ast_summary ? 'call_sites')) AS needs_content
            FROM workspace_files w
            JOIN code_blobs b ON b.hash = w.blob_hash
            LEFT JOIN previous p ON p.path = w.file_path
            WHERE w.workspace_id = $1 AND NOT w.is_deleted AND w.graph_node_id IS NOT NULL
        ), bounded AS (
            SELECT *, SUM(CASE WHEN needs_content THEN byte_size ELSE 0 END)
                OVER (ORDER BY byte_size, path) AS bytes FROM active
        )
        SELECT a.id, a.path, a.language, a.change, a.imports, a.sites, a.needs_content,
               CASE WHEN a.needs_content AND a.bytes <= 16777216 THEN b.content END AS legacy_content
        FROM bounded a JOIN code_blobs b ON b.hash = a.hash ORDER BY a.path
    "#).bind(id).bind(base).fetch_all(&mut *tx).await?;
    let deleted: Vec<String> = sqlx::query_scalar(
        r#"
        SELECT item->>'path' FROM workspace_snapshots p, jsonb_array_elements(p.manifest) item
        WHERE p.id = $2 AND p.workspace_id = $1 AND item->>'is_deleted' IS DISTINCT FROM 'true'
          AND NOT EXISTS (SELECT 1 FROM workspace_files f
            WHERE f.workspace_id = $1 AND NOT f.is_deleted AND f.file_path = item->>'path')
        ORDER BY 1
    "#,
    )
    .bind(id)
    .bind(base)
    .fetch_all(&mut *tx)
    .await?;
    // Only read bodies for content that actually differs, with one combined 24 MiB
    // budget for source pairs. File-level analysis still includes any larger files.
    let deltas = if query.mode == Mode::Changes && query.changed_paths.is_none() {
        sqlx::query_as::<_,Delta>(r#"
            WITH previous AS (
                SELECT item->>'path' AS path, item->>'blob_hash' AS hash
                FROM workspace_snapshots s, jsonb_array_elements(s.manifest) item
                WHERE s.id = $2 AND s.workspace_id = $1 AND item->>'is_deleted' IS DISTINCT FROM 'true'
            ), active AS (
                SELECT file_path AS path, blob_hash AS hash FROM workspace_files
                WHERE workspace_id = $1 AND NOT is_deleted
            ), changed AS (
                SELECT COALESCE(a.path,p.path) AS path, p.hash AS old, a.hash AS new,
                    COALESCE(b.byte_size,0)::bigint + COALESCE(c.byte_size,0) AS size
                FROM previous p FULL JOIN active a USING(path)
                LEFT JOIN code_blobs b ON b.hash=p.hash LEFT JOIN code_blobs c ON c.hash=a.hash
                WHERE a.hash IS DISTINCT FROM p.hash
                  AND COALESCE(a.path,p.path) ~* '\.(tsx?|mts|jsx?|mjs|cjs|go|py|rs|sql)$'
                  AND NOT COALESCE(b.is_binary,false) AND NOT COALESCE(c.is_binary,false)
            ), bounded AS (
                SELECT *, sum(size) OVER (ORDER BY size,path) <= 25165824 AS scanned FROM changed
            )
            SELECT a.path, a.scanned,
                CASE WHEN a.scanned THEN b.content END AS before,
                CASE WHEN a.scanned THEN c.content END AS after
            FROM bounded a LEFT JOIN code_blobs b ON b.hash=a.old LEFT JOIN code_blobs c ON c.hash=a.new
            ORDER BY a.path
        "#).bind(id).bind(base).fetch_all(&mut *tx).await?
    } else {
        Vec::new()
    };
    let symbols = sqlx::query_as::<_, Symbol>(
        r#"
        SELECT c.graph_node_id AS id, f.graph_node_id AS file, c.symbol_name AS name,
            c.qualified_name, c.symbol_kind AS kind, c.start_line AS line, c.end_line,
            c.signature, c.parent_symbol AS parent
        FROM code_symbols c JOIN workspace_files f ON f.id = c.file_id
        WHERE c.workspace_id = $1 AND f.workspace_id = $1 AND NOT f.is_deleted
          AND c.graph_node_id IS NOT NULL AND f.graph_node_id IS NOT NULL
        ORDER BY c.file_path, c.start_line, c.qualified_name, c.symbol_kind
    "#,
    )
    .bind(id)
    .fetch_all(&mut *tx)
    .await?;
    let imports = sqlx::query_as::<_, Import>(
        r#"
        SELECT a.graph_node_id AS src, b.graph_node_id AS dst,
            COALESCE(e.properties->>'spec', b.file_path) AS spec
        FROM workspace_files a
        JOIN graph_edges e ON e.source_id = a.graph_node_id AND e.relation = 'imports'
        JOIN workspace_files b ON b.graph_node_id = e.target_id
        WHERE a.workspace_id = $1 AND b.workspace_id = $1
          AND NOT a.is_deleted AND NOT b.is_deleted
        ORDER BY a.file_path, b.file_path
    "#,
    )
    .bind(id)
    .fetch_all(&mut *tx)
    .await?;
    let media = crate::code_media::load_graph(&mut tx, id).await?;
    tx.commit().await?;

    tokio::task::spawn_blocking(move || {
        let mut graph = Graph::new(files, symbols, imports);
        graph.merge_media(media);
        if query.mode == Mode::Changes && query.changed_paths.is_none() {
            graph.add_baseline(id, &deleted, deltas);
        }
        graph.cluster();
        let previous = query.changed_paths.is_none();
        let mut result = graph.analyze(query)?;
        result["base_snapshot_id"] = if previous { json!(base) } else { Value::Null };
        result["workspace_id"] = json!(id);
        result["snapshot_id"] = json!(snapshot);
        result["parent_snapshot_id"] = json!(parent);
        let removed = if previous { deleted.as_slice() } else { &[] };
        result["deleted_count"] = json!(removed.len());
        result["deleted_paths"] = json!(&removed[..removed.len().min(100)]);
        Ok(result)
    })
    .await
    .map_err(|e| AppError::Internal(e.to_string()))?
}

#[derive(Serialize)]
struct Node {
    id: Uuid,
    file: Uuid,
    name: String,
    kind: String,
    path: String,
    language: String,
    line: Option<i32>,
    signature: String,
    change: Option<String>,
    community: usize,
    media: bool,
    #[serde(skip)]
    short: String,
}

#[derive(Serialize)]
struct SourceReference {
    id: Uuid,
    path: String,
    media: bool,
}

#[derive(Serialize)]
struct Edge {
    #[serde(skip_serializing_if = "Option::is_none")]
    document: Option<SourceReference>,
    source: Uuid,
    target: Uuid,
    relation: &'static str,
    evidence: String,
    confidence: &'static str,
    line: Option<i32>,
}

#[derive(Default)]
struct Graph {
    nodes: HashMap<Uuid, Node>,
    files: Vec<Uuid>,
    edges: Vec<Edge>,
    incoming: HashMap<Uuid, Vec<usize>>,
    outgoing: HashMap<Uuid, Vec<usize>>,
    community_hubs: Vec<(Uuid, usize)>,
    ambiguous: usize,
    skipped: usize,
    skipped_diffs: usize,
    symbol_changes: Vec<SymbolChange>,
    // Keep only unresolved site names for matching symbols removed from the old tree.
    unresolved: Vec<(Uuid, i32, String)>,
    import_specs: Vec<(Uuid, String)>,
}

fn doc_path(doc: &str, link: &str) -> Option<String> {
    let path = link.split(['#', '?']).next()?.trim();
    if path.is_empty() || path.contains(':') || path.starts_with('/') {
        return None;
    }
    let mut parts: Vec<_> = doc.split('/').collect();
    parts.pop();
    for part in path.split('/') {
        match part {
            "" | "." => (),
            ".." => {
                parts.pop()?;
            }
            other => parts.push(other),
        }
    }
    Some(parts.join("/"))
}

fn language_family(language: &str) -> &str {
    match language {
        "typescript" | "javascript" => "js",
        other => other,
    }
}

// Prefer local definitions, then imported files, then a unique same-language match. A tie
// is explicitly unresolved. Do not turn a hash map's iteration order into a call edge.
fn resolve_call<'a>(
    file: Uuid,
    candidates: &[&'a Symbol],
    imports: &HashSet<(Uuid, Uuid)>,
) -> Option<(&'a Symbol, &'static str)> {
    let mut best = 3;
    let mut found = None;
    for &candidate in candidates {
        let rank = if candidate.file == file {
            0
        } else if imports.contains(&(file, candidate.file)) {
            1
        } else {
            2
        };
        if rank < best {
            best = rank;
            found = Some((
                candidate,
                ["local name", "imported name", "unique name"][rank],
            ));
        } else if rank == best {
            found = None;
        }
    }
    found
}

impl Graph {
    fn new(files: Vec<File>, symbols: Vec<Symbol>, imports: Vec<Import>) -> Self {
        let mut g = Self::default();
        let mut paths = HashMap::new();
        for f in &files {
            g.import_specs
                .extend(f.imports.0.iter().cloned().map(|spec| (f.id, spec)));
            paths.insert(f.path.as_str(), f.id);
            g.files.push(f.id);
            let name = f.path.rsplit('/').next().unwrap_or_default().to_owned();
            g.nodes.insert(
                f.id,
                Node {
                    id: f.id,
                    file: f.id,
                    name: name.clone(),
                    short: name,
                    kind: "file".into(),
                    path: f.path.clone(),
                    language: f.language.clone(),
                    line: None,
                    signature: String::new(),
                    change: f.change.clone(),
                    community: 0,
                    media: false,
                },
            );
        }
        let mut imported = HashSet::new();
        for i in imports {
            if g.nodes.contains_key(&i.src) && g.nodes.contains_key(&i.dst) {
                imported.insert((i.src, i.dst));
                g.link(i.src, i.dst, "imports", "resolved", i.spec, None);
            }
        }

        let mut by_name: HashMap<(&str, &str), Vec<&Symbol>> = HashMap::new();
        let mut by_file: HashMap<Uuid, Vec<&Symbol>> = HashMap::new();
        let mut qualified = HashMap::new();
        let families: HashMap<_, _> = files
            .iter()
            .map(|f| (f.id, language_family(&f.language)))
            .collect();
        for sym in &symbols {
            let Some(file) = g.nodes.get(&sym.file) else {
                continue;
            };
            by_name
                .entry((families[&sym.file], &sym.name))
                .or_default()
                .push(sym);
            by_file.entry(sym.file).or_default().push(sym);
            qualified.insert((sym.file, sym.qualified_name.as_str()), sym.id);
            // Overloads share a graph id. Keep the first source location, retain all scopes.
            if g.nodes.contains_key(&sym.id) {
                continue;
            }
            let node = Node {
                id: sym.id,
                file: file.id,
                name: sym.qualified_name.clone(),
                short: sym.name.clone(),
                kind: sym.kind.clone(),
                path: file.path.clone(),
                language: file.language.clone(),
                line: Some(sym.line),
                signature: sym.signature.clone(),
                change: file.change.clone(),
                community: 0,
                media: false,
            };
            g.nodes.insert(sym.id, node);
            g.link(
                sym.file,
                sym.id,
                "defines",
                "extracted",
                sym.kind.clone(),
                Some(sym.line),
            );
        }
        for s in &symbols {
            if let Some(&parent) = s
                .parent
                .as_ref()
                .and_then(|p| qualified.get(&(s.file, p.as_str())))
            {
                g.link(
                    parent,
                    s.id,
                    "contains",
                    "extracted",
                    s.kind.clone(),
                    Some(s.line),
                );
            }
        }

        let mut linked = HashSet::new();
        for f in &files {
            if f.needs_content && f.legacy_content.is_none() {
                g.skipped += 1;
            }
            if f.path.to_ascii_lowercase().ends_with(".md") {
                for (idx, line) in f
                    .legacy_content
                    .as_deref()
                    .unwrap_or_default()
                    .lines()
                    .enumerate()
                {
                    for rest in line.split("](").skip(1) {
                        let Some((link, _)) = rest.split_once(')') else {
                            continue;
                        };
                        let Some(path) = doc_path(&f.path, link) else {
                            continue;
                        };
                        if let Some(&dst) = paths.get(path.as_str()) {
                            if linked.insert((f.id, dst)) {
                                g.link(
                                    f.id,
                                    dst,
                                    "references",
                                    "extracted",
                                    link.into(),
                                    Some(idx as i32 + 1),
                                );
                            }
                        }
                    }
                }
                continue;
            }
            let scopes: Vec<_> = by_file
                .get(&f.id)
                .into_iter()
                .flatten()
                .copied()
                .filter(|s| matches!(s.kind.as_str(), "function" | "method"))
                .collect();
            let legacy;
            let sites = if let Some(sites) = &f.sites {
                &sites.0
            } else if let Some(content) = &f.legacy_content {
                let declarations = scopes.iter().map(|s| s.line).collect();
                legacy = code_parser::read_call_sites(content, &f.language, &declarations);
                &legacy
            } else {
                continue;
            };
            let mut active = Vec::<&Symbol>::new();
            let mut pending = scopes.iter().copied().peekable();
            for (line, name) in sites {
                let Some(candidates) = by_name.get(&(families[&f.id], name)) else {
                    g.unresolved.push((f.id, *line, name.clone()));
                    continue;
                };
                let Some((callee, resolution)) = resolve_call(f.id, candidates, &imported) else {
                    g.ambiguous += 1;
                    continue;
                };
                while let Some(scope) = pending.next_if(|s| s.line <= *line) {
                    active.push(scope);
                }
                active.retain(|s| s.end_line >= *line);
                let source = active.last().map_or(f.id, |s| s.id);
                if linked.insert((source, callee.id)) {
                    g.link(
                        source,
                        callee.id,
                        "calls",
                        "inferred",
                        format!("{name} · {resolution}"),
                        Some(*line),
                    );
                }
                // Project symbol calls onto files so a file-level change can be traced
                // across boundaries even when there is no explicit import statement.
                if callee.file != f.id && linked.insert((f.id, callee.file)) {
                    g.link(
                        f.id,
                        callee.file,
                        "calls",
                        "inferred",
                        format!("{name} · {resolution}"),
                        Some(*line),
                    );
                }
            }
        }
        g
    }

    fn merge_media(&mut self, media: MediaGraph) {
        // Sources precede their concepts. An existing workspace file can also own
        // concepts, in which case its normal source viewer remains available.
        let mut items = media.nodes;
        items.sort_by_key(|n| n.file != n.id);
        for n in items {
            if self.nodes.contains_key(&n.id) {
                continue;
            }
            let external = if n.id == n.file {
                self.files.push(n.id);
                true
            } else if let Some(owner) = self.nodes.get(&n.file) {
                owner.media
            } else {
                continue;
            };
            self.nodes.insert(
                n.id,
                Node {
                    id: n.id,
                    file: n.file,
                    name: n.name.clone(),
                    short: n.name,
                    kind: n.kind.clone(),
                    path: n.path,
                    language: n.kind,
                    line: (n.line > 0).then_some(n.line),
                    signature: String::new(),
                    change: None,
                    community: 0,
                    media: external,
                },
            );
        }
        let mut seen: HashSet<_> = self
            .edges
            .iter()
            .map(|e| (e.source, e.target, e.relation))
            .collect();
        for edge in media.edges {
            let (Some(src), Some(dst)) =
                (self.nodes.get(&edge.source), self.nodes.get(&edge.target))
            else {
                continue;
            };
            // A concept's owning document is provenance, not a dependency. For
            // "route uses Pricing", do not add route.ts -> guide.md merely
            // because the Pricing concept first appeared in guide.md.
            let origin = if src.kind == "concept" {
                edge.document
            } else {
                src.file
            };
            let projection = (dst.kind != "concept").then_some((origin, dst.file));
            for (from, to) in std::iter::once((src.id, dst.id)).chain(projection) {
                if from != to && seen.insert((from, to, edge.relation)) {
                    let Some(document) = self.nodes.get(&edge.document) else {
                        continue;
                    };
                    let reference = SourceReference {
                        id: document.id,
                        path: document.path.clone(),
                        media: document.media,
                    };
                    self.link(
                        from,
                        to,
                        edge.relation,
                        edge.confidence,
                        edge.evidence.clone(),
                        (edge.line > 0).then_some(edge.line),
                    );
                    self.edges.last_mut().unwrap().document = Some(reference);
                }
            }
        }
    }

    /// Snapshot-only tombstones allow reverse traversal from a deleted file without
    /// reviving its records in the live graph. Never join files from a peer workspace.
    fn add_baseline(&mut self, workspace: Uuid, deleted: &[String], deltas: Vec<Delta>) {
        use sha2::{Digest, Sha256};
        for path in deleted {
            let bytes = Sha256::digest(format!("removed:{workspace}:{path}").as_bytes());
            let id = Uuid::from_bytes(bytes[..16].try_into().unwrap());
            let name = path.rsplit('/').next().unwrap_or_default().to_string();
            self.files.push(id);
            self.nodes.insert(
                id,
                Node {
                    id,
                    file: id,
                    name: name.clone(),
                    short: name,
                    path: path.clone(),
                    kind: "file".into(),
                    language: code_parser::detect_language(path),
                    line: None,
                    signature: String::new(),
                    change: Some("deleted".into()),
                    community: 0,
                    media: false,
                },
            );
        }
        let all_files: HashMap<_, _> = self
            .files
            .iter()
            .filter(|id| !self.nodes[id].media)
            .map(|id| (self.nodes[id].path.clone(), *id))
            .collect();
        if !deleted.is_empty() {
            let mut linked = HashSet::new();
            for (src, spec) in std::mem::take(&mut self.import_specs) {
                let Some((_, dst)) =
                    resolve_import_target(&self.nodes[&src].path, &spec, &all_files)
                else {
                    continue;
                };
                if self.nodes[&dst].change.as_deref() == Some("deleted")
                    && linked.insert((src, dst))
                {
                    self.link(
                        src,
                        dst,
                        "imports",
                        "resolved",
                        format!("{spec} · removed file"),
                        None,
                    );
                }
            }
        }

        let mut removed = HashMap::<(String, String), HashSet<Uuid>>::new();
        for delta in deltas {
            if !delta.scanned {
                self.skipped_diffs += 1;
                continue;
            }
            let Some(&id) = all_files.get(&delta.path) else {
                continue;
            };
            let lang = language_family(&self.nodes[&id].language).to_string();
            let old = delta.before.as_deref().unwrap_or_default();
            let new = delta.after.as_deref().unwrap_or_default();
            let before = code_parser::parse_source(&delta.path, old);
            let after = code_parser::parse_source(&delta.path, new);
            let old_lines = old.lines().collect::<Vec<_>>();
            let new_lines = new.lines().collect::<Vec<_>>();
            let mut prior = BTreeMap::new();
            for sym in &before.symbols {
                prior.insert((&sym.qualified_name, &sym.symbol_kind), sym);
            }
            for sym in &after.symbols {
                let prev = prior.remove(&(&sym.qualified_name, &sym.symbol_kind));
                let body = |s: &code_parser::ParsedSymbol| {
                    (s.start_line - 1).max(0) as usize..s.end_line.max(0) as usize
                };
                // Moving a definition down by a few lines does not itself count as an edit.
                if prev.is_some_and(|p| old_lines.get(body(p)) == new_lines.get(body(sym))) {
                    continue;
                }
                self.symbol_changes.push(SymbolChange {
                    path: delta.path.clone(),
                    name: sym.qualified_name.clone(),
                    kind: if prev.is_some() { "modified" } else { "added" },
                    line: Some(sym.start_line),
                    before_line: prev.map(|p| p.start_line),
                });
            }
            for sym in prior.values() {
                removed
                    .entry((lang.clone(), sym.symbol_name.clone()))
                    .or_default()
                    .insert(id);
                self.symbol_changes.push(SymbolChange {
                    path: delta.path.clone(),
                    name: sym.qualified_name.clone(),
                    kind: "removed",
                    line: None,
                    before_line: Some(sym.start_line),
                });
            }
        }
        if removed.is_empty() {
            return;
        }
        let mut linked = HashSet::new();
        for (src, line, name) in std::mem::take(&mut self.unresolved) {
            let lang = language_family(&self.nodes[&src].language);
            let Some(candidates) = removed.get(&(lang.to_owned(), name.clone())) else {
                continue;
            };
            if candidates.len() != 1 {
                self.ambiguous += 1;
                continue;
            }
            let dst = *candidates.iter().next().unwrap();
            if linked.insert((src, dst)) {
                self.link(
                    src,
                    dst,
                    "calls",
                    "inferred",
                    format!("{name} · removed symbol"),
                    Some(line),
                );
            }
        }
    }

    fn link(
        &mut self,
        source: Uuid,
        target: Uuid,
        relation: &'static str,
        confidence: &'static str,
        evidence: String,
        line: Option<i32>,
    ) {
        if source == target {
            return;
        }
        let idx = self.edges.len();
        self.edges.push(Edge {
            document: None,
            source,
            target,
            relation,
            evidence,
            confidence,
            line,
        });
        self.incoming.entry(target).or_default().push(idx);
        self.outgoing.entry(source).or_default().push(idx);
    }

    /// Deterministic asynchronous label propagation on the undirected file graph.
    /// Definitions do not dominate the vote. Isolated files have no community.
    fn cluster(&mut self) {
        self.community_hubs.clear();
        let idx: HashMap<_, _> = self
            .files
            .iter()
            .enumerate()
            .map(|(i, id)| (*id, i))
            .collect();
        let mut adjacent = vec![Vec::new(); idx.len()];
        for edge in &self.edges {
            if let (Some(&a), Some(&b)) = (idx.get(&edge.source), idx.get(&edge.target)) {
                adjacent[a].push(b);
                adjacent[b].push(a);
            }
        }
        let mut labels: Vec<_> = (0..idx.len()).collect();
        for _ in 0..12 {
            let mut moved = false;
            for (i, neighbors) in adjacent.iter().enumerate() {
                if neighbors.is_empty() {
                    continue;
                }
                let mut votes = BTreeMap::new();
                for &j in neighbors {
                    *votes.entry(labels[j]).or_insert(0) += 1;
                }
                let (label, _) = votes
                    .into_iter()
                    .max_by_key(|&(label, count)| {
                        (count, label == labels[i], std::cmp::Reverse(label))
                    })
                    .unwrap();
                if label != labels[i] {
                    labels[i] = label;
                    moved = true;
                }
            }
            if !moved {
                break;
            }
        }
        let mut groups = BTreeMap::new();
        for (i, label) in labels.iter().enumerate() {
            if adjacent[i].is_empty() {
                continue;
            }
            let (hub, size) = groups.entry(*label).or_insert((i, 0));
            if adjacent[i].len() > adjacent[*hub].len() {
                *hub = i;
            }
            *size += 1;
        }
        let mut ranked: Vec<_> = groups.into_iter().collect();
        ranked.sort_by_key(|(_, (hub, size))| (std::cmp::Reverse(*size), *hub));
        let mut number = HashMap::new();
        for (label, (hub, size)) in ranked {
            self.community_hubs.push((self.files[hub], size));
            number.insert(label, self.community_hubs.len());
        }
        for node in self.nodes.values_mut() {
            node.community = number
                .get(&labels[idx[&node.file]])
                .copied()
                .unwrap_or_default();
        }
    }

    fn incoming(&self, id: Uuid) -> &[usize] {
        self.incoming
            .get(&id)
            .map(Vec::as_slice)
            .unwrap_or_default()
    }

    fn outgoing(&self, id: Uuid) -> &[usize] {
        self.outgoing
            .get(&id)
            .map(Vec::as_slice)
            .unwrap_or_default()
    }

    fn degree(&self, id: Uuid) -> usize {
        self.incoming(id)
            .iter()
            .chain(self.outgoing(id))
            .filter(|&&i| !matches!(self.edges[i].relation, "defines" | "contains"))
            .count()
    }

    fn describe(&self, id: Uuid, depth: usize) -> Value {
        let mut node = json!(self.nodes[&id]);
        node["depth"] = json!(depth);
        node["test"] = json!(self.is_test(id));
        node["incoming"] = json!(self.incoming(id).len());
        node["outgoing"] = json!(self.outgoing(id).len());
        node["degree"] = json!(self.degree(id));
        node
    }

    fn candidates(&self, q: &AnalysisQuery) -> AppResult<Vec<Uuid>> {
        if let Some(id) = q.node_id {
            return if self.nodes.contains_key(&id) {
                Ok(vec![id])
            } else {
                Err(AppError::NotFound(
                    "Node is not in the current workspace snapshot".into(),
                ))
            };
        }
        let term = q.query.as_deref().unwrap_or_default().trim().to_lowercase();
        let mut hits = Vec::new();
        for node in self.nodes.values() {
            if q.file_path.as_ref().is_some_and(|p| p != &node.path) {
                continue;
            }
            if let Some(name) = &q.symbol_name {
                if node.file == node.id
                    || node.kind == "concept"
                    || name != &node.name && name != &node.short
                {
                    continue;
                }
            } else if q.file_path.is_some() && term.is_empty() && node.file != node.id {
                continue;
            }
            let name = node.name.to_lowercase();
            let rank = if term.is_empty() || name == term || node.short.to_lowercase() == term {
                0
            } else if name.starts_with(&term) {
                1
            } else if name.contains(&term) {
                2
            } else if node.path.to_lowercase().contains(&term)
                || node.signature.to_lowercase().contains(&term)
            {
                3
            } else {
                continue;
            };
            hits.push((
                // Synced binaries and their extracted text can share a display path.
                // Opening an exact file path should continue to show the actual file.
                (q.file_path.is_some() && node.media, rank),
                std::cmp::Reverse(self.degree(node.id)),
                &node.path,
                node.line,
                &node.name,
                node.id,
            ));
        }
        hits.sort_unstable();
        Ok(hits.into_iter().map(|x| x.5).collect())
    }

    fn is_test(&self, id: Uuid) -> bool {
        let node = &self.nodes[&id];
        if node.media || node.kind == "concept" {
            return false;
        }
        let path = node.path.to_ascii_lowercase();
        let file = path.rsplit('/').next().unwrap_or_default();
        path.split('/')
            .any(|s| matches!(s, "tests" | "test" | "__tests__" | "spec" | "specs" | "e2e"))
            || [".test.", ".spec.", "_test.", "_spec."]
                .iter()
                .any(|s| file.contains(s))
            || file.starts_with("test_")
            || node.short.starts_with("test_")
    }

    fn call_edge(&self, idx: usize) -> bool {
        let edge = &self.edges[idx];
        let target = &self.nodes[&edge.target];
        edge.relation == "calls"
            && edge.document.is_none()
            && !self.nodes[&edge.source].media
            && matches!(target.kind.as_str(), "function" | "method")
    }

    fn entry(&self, id: Uuid) -> bool {
        let node = &self.nodes[&id];
        if !matches!(node.kind.as_str(), "function" | "method" | "file") || node.media {
            return false;
        }
        let explicit = matches!(
            node.short.as_str(),
            "main" | "start" | "run" | "bootstrap" | "init" | "handler"
        ) || node.short.ends_with("_handler")
            || node.short.starts_with("handle");
        self.outgoing(id).iter().any(|&i| self.call_edge(i))
            && (explicit || !self.incoming(id).iter().any(|&i| self.call_edge(i)))
    }

    // Walk each entry point independently so converging paths keep their distinct origins.
    // One shortest path per reachable terminal bounds work on cyclic or branching projects.
    fn flows(
        &self,
        roots: &[Uuid],
        depth: usize,
        limit: usize,
    ) -> (Vec<Value>, Vec<Uuid>, Vec<usize>, bool) {
        let mut paths = Vec::new();
        let mut order = Vec::new();
        let mut links = Vec::new();
        let mut seen = HashSet::new();
        let mut budget = 12000usize;
        for &root in roots {
            let mut parents = HashMap::<Uuid, usize>::new();
            let mut queue = std::collections::VecDeque::from([(root, 0)]);
            while let Some((id, distance)) = queue.pop_front() {
                if budget == 0 || paths.len() >= 32 {
                    return (paths, order, links, true);
                }
                budget -= 1;
                let mut child = false;
                let mut terminal = "leaf";
                for &idx in self.outgoing(id) {
                    if !self.call_edge(idx) {
                        continue;
                    }
                    if distance >= depth {
                        terminal = "depth";
                        break;
                    }
                    let target = self.edges[idx].target;
                    if target == root || parents.contains_key(&target) {
                        terminal = "cycle or merge";
                        continue;
                    }
                    parents.insert(target, idx);
                    queue.push_back((target, distance + 1));
                    child = true;
                }
                if child || distance == 0 {
                    continue;
                }
                let mut ids = vec![id];
                let mut edges = Vec::new();
                let mut curr = id;
                while let Some(&edge) = parents.get(&curr) {
                    edges.push(edge);
                    curr = self.edges[edge].source;
                    ids.push(curr);
                }
                ids.reverse();
                edges.reverse();
                if order.len() + ids.iter().filter(|id| !seen.contains(*id)).count()
                    > limit.max(depth + 1)
                {
                    return (paths, order, links, true);
                }
                for &node in &ids {
                    if seen.insert(node) {
                        order.push(node);
                    }
                }
                for &idx in &edges {
                    if !links.contains(&idx) {
                        links.push(idx);
                    }
                }
                paths.push(json!({"entry":root, "steps":ids, "terminal":terminal}));
            }
        }
        (paths, order, links, false)
    }

    fn impact(
        &self,
        order: &[Uuid],
        distances: &HashMap<Uuid, usize>,
        via: &HashMap<Uuid, usize>,
        depth: usize,
        file_only: bool,
        unmatched: &[String],
    ) -> Value {
        let mut by_depth = BTreeMap::new();
        let mut tests = BTreeMap::new();
        let mut files = HashSet::new();
        let mut groups = HashSet::new();
        let mut entries = Vec::new();
        let mut direct = 0;
        let mut transitive = 0;
        let mut boundary = false;
        let mut inferred = 0;
        for &id in order {
            let node = &self.nodes[&id];
            let d = distances[&id];
            if node.change.as_deref() != Some("deleted") && self.is_test(id) {
                tests
                    .entry(node.path.clone())
                    .or_insert_with(|| self.describe(id, d));
            }
            if d == 0 {
                continue;
            }
            if d == 1 {
                direct += 1;
            } else {
                transitive += 1;
            }
            files.insert(node.file);
            if node.community > 0 {
                groups.insert(node.community);
            }
            *by_depth.entry(d).or_insert(0) += 1;
            if self.edges[via[&id]].confidence == "inferred" {
                inferred += 1;
            }
            let mut caller = false;
            for &idx in self.incoming(id) {
                let edge = &self.edges[idx];
                if matches!(edge.relation, "defines" | "contains") {
                    continue;
                }
                if file_only && self.nodes[&edge.source].file != edge.source {
                    continue;
                }
                if d >= depth && !distances.contains_key(&edge.source) {
                    boundary = true;
                }
                caller = true;
            }
            if (!caller || self.entry(id))
                && !node.media
                && node.kind != "concept"
                && !self.is_test(id)
                && entries.len() < 20
            {
                let mut path = vec![id];
                let mut next = id;
                while let Some(&idx) = via.get(&next) {
                    next = self.edges[idx].target;
                    path.push(next);
                }
                entries.push(json!({"node":self.describe(id,d),"path":path}));
            }
        }
        let broken = self
            .edges
            .iter()
            .filter(|edge| {
                distances.contains_key(&edge.target)
                    && (self.nodes[&edge.target].change.as_deref() == Some("deleted")
                        || (edge.document.is_none()
                            && edge.relation == "calls"
                            && edge.evidence.ends_with(" · removed symbol")))
            })
            .count();
        let mut reasons = Vec::new();
        if broken > 0 {
            reasons.push(format!("{broken} references to removed code remain."));
        }
        if direct >= 5 {
            reasons.push(format!("{direct} direct dependents."));
        }
        if files.len() >= 10 {
            reasons.push(format!("{} affected files.", files.len()));
        }
        if groups.len() >= 2 {
            reasons.push(format!("Reaches {} communities.", groups.len()));
        }
        if boundary {
            reasons.push("More dependents exist beyond the selected depth.".to_owned());
        }
        if unmatched.len() == 1 {
            reasons.push("One path is outside the index.".to_owned());
        } else if !unmatched.is_empty() {
            reasons.push(format!("{} paths are outside the index.", unmatched.len()));
        }
        if files.len() > 0 && tests.is_empty() {
            reasons.push("No affected tests identified by name or path.".to_owned());
        }
        if self.skipped_diffs > 0 || self.skipped > 0 {
            reasons.push("Some source files exceeded scan limits.".into());
        }
        if reasons.is_empty() {
            reasons.push(format!(
                "{direct} direct and {transitive} indirect dependents found."
            ));
        }
        let risk = if order.is_empty() {
            "unknown"
        } else if broken > 0 || direct >= 5 || files.len() >= 10 {
            "high"
        } else if direct > 0
            || boundary
            || !unmatched.is_empty()
            || self.skipped + self.skipped_diffs > 0
        {
            "medium"
        } else {
            "low"
        };
        json!({
            "risk":risk, "reasons":reasons, "direct":direct,"transitive":transitive,"files":files.len(),
            "by_depth":by_depth,"depth_limited":boundary,"inferred":inferred,"broken_references":broken,
            "test_count":tests.len(),"tests":tests.values().take(100).collect::<Vec<_>>(),
            "entry_points":entries,"community_count":groups.len(),"unmatched_paths":unmatched,
        })
    }

    fn analyze(&self, q: AnalysisQuery) -> AppResult<Value> {
        let depth = q.depth.unwrap_or(3).clamp(1, 12);
        let limit = q.limit.unwrap_or(36).clamp(1, 150);
        let mode = q.mode;
        let mut trace_found = false;
        let mut ambiguous = false;
        let mut matches = Vec::new();
        let mut order: Vec<Uuid> = Vec::new();
        let mut distances = HashMap::new();
        let mut via = HashMap::<Uuid, usize>::new();
        let mut unmatched: std::collections::BTreeSet<_> = q
            .changed_paths
            .clone()
            .unwrap_or_default()
            .into_iter()
            .collect();
        let changed: Vec<_> = self
            .files
            .iter()
            .copied()
            .filter(|id| {
                let n = &self.nodes[id];
                if q.changed_paths.is_some() {
                    !n.media && unmatched.remove(&n.path)
                } else {
                    n.change.is_some()
                }
            })
            .collect();
        let mut flows = Vec::new();
        let mut flow_links = Vec::new();
        let mut partial_flows = false;
        let mut hubs = self.files.clone();
        hubs.sort_by_cached_key(|&id| std::cmp::Reverse(self.degree(id)));
        let mut focus = None;
        match mode {
            Mode::Overview => {
                order = hubs
                    .iter()
                    .copied()
                    .filter(|id| {
                        q.community
                            .is_none_or(|group| self.nodes[id].community == group)
                    })
                    .collect();
                let mut concepts: Vec<_> = self
                    .nodes
                    .values()
                    .filter(|n| {
                        n.kind == "concept" && q.community.is_none_or(|group| n.community == group)
                    })
                    .map(|n| n.id)
                    .collect();
                concepts.sort_by_cached_key(|&id| {
                    (
                        std::cmp::Reverse(self.degree(id)),
                        self.nodes[&id].name.clone(),
                        id,
                    )
                });
                order.extend(concepts);
            }
            Mode::Changes => order = changed.clone(),
            Mode::Flows
                if q.node_id.is_none()
                    && q.symbol_name.is_none()
                    && q.file_path.is_none()
                    && q.query.is_none() =>
            {
                order = self
                    .nodes
                    .keys()
                    .copied()
                    .filter(|&id| self.entry(id))
                    .collect();
                order.sort_by_cached_key(|&id| {
                    (
                        self.is_test(id),
                        std::cmp::Reverse(self.outgoing(id).len()),
                        self.nodes[&id].path.clone(),
                        self.nodes[&id].line,
                        id,
                    )
                });
            }
            _ => {
                let ids = self.candidates(&q)?;
                if q.symbol_name.is_some() && ids.len() > 1 {
                    ambiguous = true;
                    order = ids.clone();
                } else if let Some(&id) = ids.first() {
                    order.push(id);
                    focus = Some(id);
                }
                if q.query.is_some() || q.symbol_name.is_some() {
                    matches = ids
                        .into_iter()
                        .take(limit)
                        .map(|id| self.describe(id, 0))
                        .collect();
                }
            }
        }
        let mut target = None;
        if mode == Mode::Trace {
            target = Some(
                q.target_id
                    .ok_or_else(|| AppError::BadRequest("A trace requires target_id".into()))?,
            );
            if !self.nodes.contains_key(&target.unwrap()) {
                return Err(AppError::NotFound(
                    "Trace target is not in this workspace".into(),
                ));
            }
        }
        if mode == Mode::Flows && !ambiguous {
            let mut roots = order.clone();
            if let Some(id) = focus {
                if self.nodes[&id].file == id {
                    roots.extend(
                        self.outgoing(id)
                            .iter()
                            .map(|&i| &self.edges[i])
                            .filter(|edge| {
                                edge.relation == "defines"
                                    && self
                                        .outgoing(edge.target)
                                        .iter()
                                        .any(|&i| self.call_edge(i))
                            })
                            .map(|edge| edge.target),
                    );
                }
            }
            (flows, order, flow_links, partial_flows) = self.flows(&roots, depth, limit);
            if let Some(id) = focus {
                if !order.contains(&id) {
                    order.insert(0, id);
                }
            }
        }
        for &id in &order {
            distances.insert(id, 0);
        }
        // Breadth-first search with a single predecessor per node. Keep result limits
        // independent of search depth, otherwise important paths vanish on high fan-out.
        let file_only = mode == Mode::Changes
            || focus.is_some_and(|id| self.nodes[&id].file == id)
                && target.is_none_or(|id| self.nodes[&id].file == id);
        let mut i = 0;
        while !ambiguous && !matches!(mode, Mode::Overview | Mode::Flows) && i < order.len() {
            let id = order[i];
            i += 1;
            let d = distances[&id];
            if d == depth || (mode == Mode::Context && d > 0) {
                continue;
            }
            let mut visit = |index: usize, next: Uuid| {
                if distances.contains_key(&next) {
                    return;
                }
                if mode != Mode::Context {
                    let e = &self.edges[index];
                    if file_only && self.nodes[&next].file != next {
                        return;
                    }
                    if mode != Mode::Trace && matches!(e.relation, "defines" | "contains") {
                        return;
                    }
                }
                order.push(next);
                distances.insert(next, d + 1);
                via.insert(next, index);
            };
            if matches!(mode, Mode::Context | Mode::Impact | Mode::Changes) {
                for &index in self.incoming(id) {
                    visit(index, self.edges[index].source);
                }
            }
            if matches!(mode, Mode::Context | Mode::Dependencies | Mode::Trace) {
                for &index in self.outgoing(id) {
                    visit(index, self.edges[index].target);
                }
            }
        }

        if let Some(dest) = target {
            if let Some(src) = focus {
                trace_found = distances.contains_key(&dest);
                if trace_found {
                    order.clear();
                    let mut curr = dest;
                    order.push(curr);
                    while curr != src {
                        curr = self.edges[via[&curr]].source;
                        order.push(curr);
                    }
                    order.reverse();
                } else {
                    order = vec![src, dest];
                }
            }
        }
        if mode == Mode::Context && !ambiguous {
            // Display references and callers before long lists of local declarations.
            order.sort_by_key(|id| {
                via.get(id).map_or(0, |&i| match self.edges[i].relation {
                    "calls" => 1,
                    "imports" | "references" => 2,
                    _ => 3,
                })
            });
        }
        let report = if !ambiguous && matches!(mode, Mode::Impact | Mode::Changes) {
            self.impact(
                &order,
                &distances,
                &via,
                depth,
                file_only,
                &unmatched.into_iter().collect::<Vec<_>>(),
            )
        } else {
            Value::Null
        };
        let total = order.len();
        if !matches!(mode, Mode::Trace | Mode::Flows) || ambiguous {
            order.truncate(limit);
        }
        let visible: HashSet<_> = order.iter().copied().collect();
        let mut links: Vec<_> = order.iter().filter_map(|id| via.get(id).copied()).collect();
        links.extend(flow_links);
        let primary: HashSet<_> = links.iter().copied().collect();
        if matches!(
            mode,
            Mode::Overview | Mode::Context | Mode::Changes | Mode::Impact | Mode::Dependencies
        ) {
            for &id in &order {
                for &idx in self.outgoing(id) {
                    let edge = &self.edges[idx];
                    if visible.contains(&edge.target) && !primary.contains(&idx) {
                        links.push(idx);
                    }
                }
            }
        }
        let nodes: Vec<_> = order
            .iter()
            .map(|id| {
                let mut node = self.describe(*id, distances.get(id).copied().unwrap_or_default());
                if q.changed_paths.is_some() {
                    node["change"] = if distances[id] == 0 {
                        json!("proposed")
                    } else {
                        Value::Null
                    };
                }
                node
            })
            .collect();
        let edges: Vec<_> = links.iter().take(500).map(|&i| &self.edges[i]).collect();
        let communities: Vec<_> = self
            .community_hubs
            .iter()
            .take(20)
            .map(|(hub, size)| json!({ "hub": self.describe(*hub, 0), "size": size }))
            .collect();
        let top: Vec<_> = hubs
            .iter()
            .take(12)
            .filter(|id| self.degree(**id) > 0)
            .map(|id| self.describe(*id, 0))
            .collect();
        let sources: Vec<_> = hubs
            .iter()
            .filter(|id| self.nodes[id].media)
            .take(100)
            .map(|id| self.describe(*id, 0))
            .collect();
        let media_count = self
            .nodes
            .values()
            .filter(|n| n.media || n.kind == "concept")
            .count();
        let file_count = self
            .files
            .iter()
            .filter(|id| {
                !self.nodes[id].media && self.nodes[id].change.as_deref() != Some("deleted")
            })
            .count();
        let deleted = self
            .files
            .iter()
            .filter(|id| self.nodes[id].change.as_deref() == Some("deleted"))
            .count();
        Ok(json!({
            "impact":report,"flows":flows,"sources":sources,"proposed":q.changed_paths.is_some(),
            "symbol_changes":self.symbol_changes.iter().take(150).collect::<Vec<_>>(),
            "symbol_change_count":self.symbol_changes.len(),"skipped_diffs":self.skipped_diffs,
            "mode": mode, "focus": focus, "depth": depth, "target_id": target, "community": q.community,
            "nodes": nodes, "edges": edges, "total": total, "trace_found": trace_found,
            "truncated": partial_flows || total > nodes.len() || links.len() > edges.len(),
            "matches": matches, "ambiguous": ambiguous, "hubs": top, "communities": communities,
            "stats": { "files": file_count, "symbols": self.nodes.len() - file_count - deleted - media_count,
                "media_nodes":media_count,
                "edges": self.edges.len(), "communities": self.community_hubs.len(),
                "changed": changed.len().saturating_sub(deleted), "ambiguous_calls": self.ambiguous, "skipped_files": self.skipped },
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn id(n: u128) -> Uuid {
        Uuid::from_u128(n)
    }

    fn file(n: u128, code: &str, legacy: bool) -> File {
        File {
            id: id(n),
            path: format!("src/{n}.ts"),
            language: "typescript".into(),
            change: (n == 3).then(|| "modified".into()),
            imports: sqlx::types::Json(vec![]),
            sites: (!legacy)
                .then(|| sqlx::types::Json(code_parser::parse_source("test.ts", code).call_sites)),
            legacy_content: legacy.then(|| code.into()),
            needs_content: legacy,
        }
    }

    fn symbol(n: u128, file: u128, name: &str) -> Symbol {
        Symbol {
            id: id(n),
            file: id(file),
            name: name.into(),
            qualified_name: name.into(),
            kind: "function".into(),
            signature: format!("function {name}()"),
            line: 1,
            end_line: 4,
            parent: None,
        }
    }

    fn graph() -> Graph {
        let mut result = Graph::new(
            vec![
                file(1, "function boot() {\n  run(); // log();\n}", true),
                file(2, "function run() {\n  log();\n  boot();\n}", false),
                file(3, "function log() {}", false),
                file(4, "function other() {}", false),
            ],
            vec![
                symbol(11, 1, "boot"),
                symbol(12, 2, "run"),
                symbol(13, 3, "log"),
                symbol(14, 4, "other"),
            ],
            vec![],
        );
        result.cluster();
        result
    }

    fn run(g: &Graph, value: Value) -> Value {
        g.analyze(serde_json::from_value(value).unwrap()).unwrap()
    }

    #[test]
    fn call_chain_uses_statement_lines_and_reverse_impact_handles_cycles() {
        let g = graph();
        let trace = run(
            &g,
            json!({"mode":"trace", "node_id":id(11), "target_id":id(13)}),
        );
        assert_eq!(trace["trace_found"], true);
        assert_eq!(trace["nodes"][1]["name"], "run");
        assert_eq!(trace["edges"][0]["line"], 2);
        assert_eq!(trace["edges"][0]["confidence"], "inferred");
        let impact = run(&g, json!({"mode":"impact", "symbol_name":"log", "depth":8}));
        assert_eq!(impact["total"], 3);
        assert_eq!(impact["nodes"][2]["depth"], 2);
        assert_eq!(impact["nodes"][2]["name"], "boot");
        let limited = run(
            &g,
            json!({"mode":"dependencies", "node_id":id(11), "depth":1}),
        );
        assert_eq!(limited["total"], 2);
        assert_eq!(limited["nodes"][1]["name"], "run");
        let unreachable = run(
            &g,
            json!({"mode":"trace", "node_id":id(13), "target_id":id(11)}),
        );
        assert_eq!(unreachable["trace_found"], false);
        assert_eq!(unreachable["edges"], json!([]));
    }

    #[test]
    fn change_impact_uses_files_only_and_communities_exclude_isolates() {
        let result = run(&graph(), json!({"mode":"changes","limit":2}));
        assert_eq!(result["nodes"][0]["path"], "src/3.ts");
        assert_eq!(result["nodes"][1]["path"], "src/2.ts");
        assert_eq!(result["total"], 3);
        assert_eq!(result["truncated"], true);
        assert_eq!(result["stats"]["communities"], 1);
        assert_eq!(result["communities"][0]["size"], 3);
        assert_eq!(result["hubs"][0]["path"], "src/2.ts");
        let grouped = run(&graph(), json!({"mode":"overview","community":1}));
        assert_eq!(grouped["total"], 3);
        let isolated = run(&graph(), json!({"mode":"overview","community":0}));
        assert_eq!(isolated["total"], 1);
        assert_eq!(isolated["nodes"][0]["path"], "src/4.ts");
        assert!(graph()
            .analyze(AnalysisQuery {
                node_id: Some(id(999)),
                ..Default::default()
            })
            .is_err());
    }

    #[test]
    fn ambiguous_calls_are_omitted_until_import_disambiguates() {
        let build = |imports| {
            Graph::new(
                vec![
                    file(1, "function boot() { run(); }", false),
                    file(2, "", false),
                    file(3, "", false),
                ],
                vec![
                    symbol(11, 1, "boot"),
                    symbol(12, 2, "run"),
                    symbol(13, 3, "run"),
                ],
                imports,
            )
        };
        let g = build(vec![]);
        let result = run(&g, json!({"mode":"dependencies","node_id":id(11)}));
        assert_eq!(result["stats"]["ambiguous_calls"], 1);
        assert_eq!(result["edges"], json!([]));
        let conflict = run(&g, json!({"symbol_name":"run"}));
        assert_eq!(conflict["ambiguous"], true);
        assert_eq!(conflict["matches"].as_array().unwrap().len(), 2);
        let imported = build(vec![Import {
            src: id(1),
            dst: id(3),
            spec: "./3".into(),
        }]);
        let linked = run(&imported, json!({"mode":"dependencies","node_id":id(11)}));
        assert_eq!(linked["nodes"][1]["id"], json!(id(13)));
    }

    #[test]
    fn markdown_links_resolve_only_to_active_files() {
        let mut doc = file(2, "[test](../src/1.ts#L2) [missing](../test.ts)", true);
        doc.path = "docs/test.md".into();
        let g = Graph::new(vec![file(1, "", false), doc], vec![], vec![]);
        let result = run(&g, json!({"mode":"impact", "file_path":"src/1.ts"}));
        assert_eq!(result["total"], 2);
        assert_eq!(result["edges"][0]["relation"], "references");
        assert_eq!(result["edges"][0]["confidence"], "extracted");
    }
    #[test]
    fn impact_tracks_test_files_and_complete_counts_before_display_limit() {
        let mut g = graph();
        for n in [1, 11] {
            g.nodes.get_mut(&id(n)).unwrap().path = "tests/boot.test.ts".into();
        }
        let result = run(&g, json!({"mode":"impact","node_id":id(13),"limit":1}));
        assert_eq!(result["nodes"].as_array().unwrap().len(), 1);
        assert_eq!(result["impact"]["direct"], 1);
        assert_eq!(result["impact"]["transitive"], 1);
        assert_eq!(result["impact"]["files"], 2);
        assert_eq!(result["impact"]["by_depth"]["2"], 1);
        assert_eq!(result["impact"]["tests"][0]["path"], "tests/boot.test.ts");
        assert_eq!(result["impact"]["risk"], "medium");
        let cutoff = run(&g, json!({"mode":"impact","node_id":id(13),"depth":1}));
        assert_eq!(cutoff["impact"]["depth_limited"], true);
        assert_eq!(cutoff["impact"]["transitive"], 0);
    }

    #[test]
    fn proposed_paths_exclude_snapshot_changes_and_report_missing_files() {
        let result = run(
            &graph(),
            json!({"mode":"changes","changed_paths":["src/4.ts","not-indexed.ts"]}),
        );
        assert_eq!(result["proposed"], true);
        assert_eq!(result["total"], 1);
        assert_eq!(result["nodes"][0]["path"], "src/4.ts");
        assert_eq!(result["nodes"][0]["change"], "proposed");
        assert_eq!(
            result["impact"]["unmatched_paths"],
            json!(["not-indexed.ts"])
        );
        let none = run(
            &graph(),
            json!({"mode":"changes","changed_paths":["missing.ts"]}),
        );
        assert_eq!(none["impact"]["risk"], "unknown");
    }

    #[test]
    fn tombstones_trace_unchanged_importers_and_their_tests() {
        let mut importer = file(1, "function boot() { gone(); }", false);
        importer.imports.0.push("./old".into());
        let mut test = file(2, "function test_entry() { boot(); }", false);
        test.path = "src/boot.test.ts".into();
        let mut g = Graph::new(
            vec![importer, test],
            vec![symbol(11, 1, "boot"), symbol(12, 2, "test_entry")],
            vec![],
        );
        let path = "src/old.ts".to_owned();
        g.add_baseline(
            id(90),
            std::slice::from_ref(&path),
            vec![Delta {
                path: path.clone(),
                before: Some("export function gone() {}".into()),
                after: None,
                scanned: true,
            }],
        );
        g.cluster();
        let result = run(&g, json!({"mode":"changes"}));
        assert_eq!(result["stats"]["changed"], 0);
        assert_eq!(result["nodes"][0]["change"], "deleted");
        assert_eq!(result["symbol_changes"][0]["kind"], "removed");
        assert_eq!(result["impact"]["risk"], "high");
        assert_eq!(result["impact"]["direct"], 1);
        assert_eq!(result["impact"]["transitive"], 1);
        assert_eq!(result["impact"]["test_count"], 1);
        assert_eq!(result["impact"]["broken_references"], 2);
    }

    #[test]
    fn compares_symbol_bodies_without_treating_line_moves_as_edits() {
        let mut g = Graph::new(
            vec![
                file(1, "function caller() { gone(); }", false),
                file(3, "", false),
            ],
            vec![symbol(11, 1, "caller")],
            vec![],
        );
        g.add_baseline(id(90),&[],vec![Delta {
            path:"src/3.ts".into(),
            before:Some("export function gone() {}\nexport function stay() {}\nexport function edit() {return 1;}".into()),
            after:Some("export function stay() {}\nexport function edit() {return 2;}\nexport function add() {}".into()),
            scanned:true,
        }]);
        let result = run(&g, json!({"mode":"changes"}));
        let changes = &result["symbol_changes"];
        assert_eq!(changes.as_array().unwrap().len(), 3);
        assert_eq!(changes[0]["name"], "edit");
        assert_eq!(changes[0]["kind"], "modified");
        assert_eq!(changes[1]["kind"], "added");
        assert_eq!(changes[2]["kind"], "removed");
        assert_eq!(result["impact"]["direct"], 1);
        assert_eq!(result["impact"]["broken_references"], 1);
    }

    #[test]
    fn execution_flows_keep_distinct_entries_and_terminate_on_cycles() {
        let g = graph();
        let flow = run(&g, json!({"mode":"flows","node_id":id(11)}));
        assert_eq!(flow["flows"][0]["steps"], json!([id(11), id(12), id(13)]));
        let cutoff = run(&g, json!({"mode":"flows","node_id":id(11),"depth":1}));
        assert_eq!(cutoff["flows"][0]["terminal"], "depth");
        let all = run(&g, json!({"mode":"flows"}));
        assert!(all["flows"]
            .as_array()
            .unwrap()
            .iter()
            .any(|p| p["entry"] == json!(id(12))));
        assert!(all["flows"].as_array().unwrap().iter().all(|p| p["steps"]
            .as_array()
            .unwrap()
            .len()
            <= 4));
    }

    #[test]
    fn concept_ownership_does_not_create_a_reverse_dependency_on_the_document() {
        use crate::code_media::{MediaEdge, MediaNode};
        let mut g = graph();
        let source = |key, kind: &str| MediaNode {
            id: id(key),
            file: id(80),
            name: "Pricing".into(),
            path: "specs/guide.pdf".into(),
            kind: kind.into(),
            line: 1,
        };
        let link = |from, to, relation| MediaEdge {
            document: id(80),
            source: id(from),
            target: id(to),
            relation,
            evidence: "other uses Pricing".into(),
            confidence: "inferred",
            line: 1,
        };
        g.merge_media(MediaGraph {
            nodes: vec![source(80, "pdf"), source(81, "concept")],
            edges: vec![
                link(80, 14, "references"),
                link(14, 81, "uses"),
                link(80, 81, "mentions"),
            ],
        });
        g.cluster();
        let report = run(&g, json!({"mode":"impact","node_id":id(14)}));
        assert_eq!(report["impact"]["direct"], 1);
        assert_eq!(report["impact"]["transitive"], 0);
        assert_eq!(report["impact"]["test_count"], 0);
        assert_eq!(report["impact"]["entry_points"], json!([]));
        let concept = run(&g, json!({"mode":"context","node_id":id(81)}));
        assert!(concept["edges"]
            .as_array()
            .unwrap()
            .iter()
            .any(|e| e["relation"] == "uses"));
    }

    #[test]
    fn media_evidence_is_scoped_and_projects_to_file_impact() {
        use crate::code_media::{MediaEdge, MediaNode};
        let mut g = graph();
        let doc = |id, file, kind: &str| MediaNode {
            id,
            file,
            name: "Design".into(),
            kind: kind.into(),
            path: "design.pdf".into(),
            line: 2,
        };
        let link = |source, target| MediaEdge {
            document: id(80),
            source,
            target,
            relation: "mentions",
            evidence: "Log output".into(),
            confidence: "extracted",
            line: 2,
        };
        g.merge_media(MediaGraph {
            nodes: vec![doc(id(80), id(80), "pdf"), doc(id(81), id(80), "concept")],
            edges: vec![link(id(81), id(13)), link(id(80), id(999))],
        });
        g.cluster();
        let impact = run(&g, json!({"mode":"impact","node_id":id(3)}));
        assert!(impact["nodes"]
            .as_array()
            .unwrap()
            .iter()
            .any(|n| n["id"] == json!(id(80))));
        let context = run(&g, json!({"mode":"context","node_id":id(81)}));
        assert_eq!(context["nodes"][0]["media"], true);
        assert_eq!(context["edges"][0]["evidence"], "Log output");
        assert_eq!(context["stats"]["media_nodes"], 2);
        assert_eq!(context["edges"][0]["document"]["path"], "design.pdf");
        let overview = run(&g, json!({"mode":"overview"}));
        assert!(overview["nodes"]
            .as_array()
            .unwrap()
            .iter()
            .any(|n| n["kind"] == "concept"));
        assert_eq!(context["stats"]["symbols"], 4);
        // A source and its media extraction share a path. An explicit source lookup
        // must win even when the extracted document has more connections.
        g.nodes.get_mut(&id(4)).unwrap().path = "design.pdf".into();
        let source = run(&g, json!({"mode":"context","file_path":"design.pdf"}));
        assert_eq!(source["focus"], json!(id(4)));
    }
}
