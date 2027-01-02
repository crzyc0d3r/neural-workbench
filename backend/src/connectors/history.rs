//! Persistent connector history. One job and one page of replay receipts per
//! connector. The job's provider cursor is private and advances only after the
//! whole page succeeds. A worker can die at any point without losing its place.
use super::*;
use serde::{Deserialize, Serialize};
use sqlx::{PgPool, Postgres, Transaction};

#[derive(Default, Debug)]
pub(super) struct Page {
    pub mode: String,
    pub batch_size: usize,
    pub since: Option<NaiveDate>,
    pub until: Option<NaiveDate>,
    pub cursor: Value,
    pub watermark: Value,
    pub next: Option<Value>,
    pub next_watermark: Option<Value>,
    pub available: Option<usize>,
    pub scanned: usize,
    pub processed: usize,
    pub deferred: usize,
    pub retry_secs: u64,
    pub saved_config: Option<Value>,
}

impl Page {
    // Refresh tokens can rotate even if the next provider read fails. Commit
    // credentials now, without advancing the history checkpoint or reverting
    // a concurrent account change.
    pub async fn save_credentials(
        &mut self,
        state: &AppState,
        c: &IngestionConnector,
        cfg: &Value,
    ) -> AppResult<()> {
        let original = self.saved_config.as_ref().unwrap_or(&c.config);
        let wrote = sqlx::query(
            "UPDATE ingestion_connectors SET config=$2,updated_at=now() WHERE id=$1 AND config=$3",
        )
        .bind(c.id)
        .bind(cfg)
        .bind(original)
        .execute(&state.pool)
        .await?;
        if wrote.rows_affected() != 1 {
            return Err(AppError::Conflict(
                "Connector credentials changed during import.".into(),
            ));
        }
        self.saved_config = Some(cfg.clone());
        Ok(())
    }

    pub fn matches_date(&self, date: Option<NaiveDate>) -> bool {
        self.since.is_none_or(|s| date.is_some_and(|d| d >= s))
            && self.until.is_none_or(|u| date.is_some_and(|d| d <= u))
    }

    pub fn retry_after(&mut self, response: &reqwest::Response) {
        if let Some(header) = response
            .headers()
            .get(reqwest::header::RETRY_AFTER)
            .and_then(|s| s.to_str().ok())
        {
            let delay = header.parse::<u64>().ok().or_else(|| {
                DateTime::parse_from_rfc2822(header)
                    .ok()
                    .map(|d| (d.timestamp() - Utc::now().timestamp()).max(0) as u64)
            });
            self.retry_secs = self.retry_secs.max(delay.unwrap_or(0).min(86400));
        }
    }
}

#[derive(Debug, Deserialize, Default)]
#[serde(deny_unknown_fields)]
pub(crate) struct Request {
    action: String,
    id: Option<Uuid>,
    mode: Option<String>,
    batch_size: Option<i32>,
    since: Option<NaiveDate>,
    until: Option<NaiveDate>,
    max_items: Option<i64>,
    #[serde(default)]
    follow_updates: bool,
}

#[derive(sqlx::FromRow, Serialize)]
pub(crate) struct Job {
    connector_id: Uuid,
    id: Uuid,
    status: String,
    mode: String,
    batch_size: i32,
    since: Option<NaiveDate>,
    until: Option<NaiveDate>,
    max_items: Option<i64>,
    follow_updates: bool,
    available: Option<i64>,
    scanned: i64,
    processed: i64,
    created: i64,
    updated: i64,
    skipped: i64,
    deferred: i64,
    failed: i32,
    last_error: Option<String>,
    next_retry_at: Option<DateTime<Utc>>,
    updated_at: DateTime<Utc>,
    finished_at: Option<DateTime<Utc>>,
    #[serde(skip)]
    attempts: i32,
    #[serde(skip)]
    source_key: String,
    #[serde(skip)]
    cursor_data: Value,
    #[serde(skip)]
    watermark: Value,
}

impl Job {
    fn page(&self) -> Page {
        let remaining = self.max_items.map_or(i64::MAX, |n| n - self.scanned);
        Page {
            mode: self.mode.clone(),
            batch_size: remaining.min(self.batch_size as i64).max(1) as usize,
            since: self.since,
            until: self.until,
            cursor: self.cursor_data.clone(),
            watermark: if self.mode == "incremental" && self.since.is_none() && self.until.is_none()
            {
                self.watermark.clone()
            } else {
                Value::Null
            },
            available: self.available.map(|x| x as usize),
            ..Page::default()
        }
    }
}

pub(super) async fn list(pool: &PgPool) -> AppResult<Vec<Job>> {
    Ok(sqlx::query_as("SELECT * FROM connector_sync_jobs")
        .fetch_all(pool)
        .await?)
}

async fn current(pool: &PgPool, id: Uuid) -> AppResult<Option<Job>> {
    Ok(
        sqlx::query_as("SELECT * FROM connector_sync_jobs WHERE connector_id=$1")
            .bind(id)
            .fetch_optional(pool)
            .await?,
    )
}

pub(super) async fn connector(pool: &PgPool, id: Uuid) -> AppResult<IngestionConnector> {
    sqlx::query_as("SELECT * FROM ingestion_connectors WHERE id=$1")
        .bind(id)
        .fetch_optional(pool)
        .await?
        .ok_or_else(|| AppError::NotFound("Connector not found".into()))
}

// Serialize start/edit/sync and each worker page across processes. No lease
// expiry race: a disconnect releases this transaction, even on process death.
// Provider requests never hold a row lock. Pause/cancel use a conditional UPDATE.
async fn guard(pool: &PgPool, id: Uuid) -> AppResult<Transaction<'static, Postgres>> {
    let mut tx = pool.begin().await?;
    let locked: bool = sqlx::query_scalar(
        "SELECT pg_try_advisory_xact_lock(hashtextextended('brain.connector.' || $1::text,0))",
    )
    .bind(id.to_string())
    .fetch_one(&mut *tx)
    .await?;
    if !locked {
        return Err(AppError::Conflict(
            "This connector is already working. Try again when its batch finishes.".into(),
        ));
    }
    Ok(tx)
}

pub(super) async fn idle(pool: &PgPool, id: Uuid) -> AppResult<Transaction<'static, Postgres>> {
    let mut tx = guard(pool, id).await?;
    let active:bool=sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM connector_sync_jobs WHERE connector_id=$1 AND status IN ('queued','running','retrying','paused'))")
        .bind(id).fetch_one(&mut *tx).await?;
    if active {
        return Err(AppError::Conflict(
            "Finish or cancel the current history job first.".into(),
        ));
    }
    Ok(tx)
}

// Bind continuation tokens to the same provider, account and filters. Exclude
// expiring credentials and provider-maintained cursors.
fn source_key(c: &IngestionConnector) -> String {
    let mut fields = json!([c.connector_type, c.topic_slug]);
    for key in [
        "host",
        "port",
        "username",
        "api_base_url",
        "email",
        "user",
        "tls",
        "eml",
        "messages",
        "format",
        "mailbox",
        "folder",
        "account_email",
        "tenant_id",
        "query",
        "api_base",
        "graph_base",
        "gmail_api_base",
        "graph_base_url",
        "mcp_url",
        "api_url",
        "path",
        "file_path",
        "mbox_path",
        "retain_attachments",
        "source_name",
        "content",
        "mbox",
        "recordings",
        "items",
    ] {
        fields.as_array_mut().unwrap().push(c.config[key].clone());
    }
    hex::encode(Sha256::digest(fields.to_string().as_bytes()))
}

impl Request {
    fn validate(&self) -> AppResult<()> {
        if !matches!(
            self.mode.as_deref(),
            Some("full" | "incremental" | "reindex")
        ) {
            return Err(AppError::BadRequest(
                "Choose full, incremental or reindex.".into(),
            ));
        }
        if self.batch_size.is_some_and(|n| !(1..=200).contains(&n))
            || self
                .max_items
                .is_some_and(|n| !(1..=9_007_199_254_740_991).contains(&n))
        {
            return Err(AppError::BadRequest(
                "Batch size must be 1–200. Choose a positive total or leave it blank.".into(),
            ));
        }
        if matches!((self.since,self.until),(Some(s),Some(u)) if s>u) {
            return Err(AppError::BadRequest(
                "The start date must not follow the end date.".into(),
            ));
        }
        if self.follow_updates
            && (self.max_items.is_some() || self.since.is_some() || self.until.is_some())
        {
            return Err(AppError::BadRequest(
                "Automatic updates require an unrestricted history job.".into(),
            ));
        }
        Ok(())
    }
}

async fn start(pool: &PgPool, id: Uuid, req: Request, scheduled: Option<Uuid>) -> AppResult<Job> {
    req.validate()?;
    let mut tx = idle(pool, id).await?;
    let c = connector(pool, id).await?;
    if !matches!(
        c.connector_type.as_str(),
        "email_imap" | "email_gmail" | "email_m365" | "plaud" | "email_mbox" | "mcp_source"
    ) {
        return Err(AppError::BadRequest(
            "This source does not support history imports.".into(),
        ));
    }
    if matches!(
        c.last_status.as_str(),
        "pending_oauth" | "pending_device_code"
    ) {
        return Err(AppError::Conflict(
            "Finish signing in before starting an import.".into(),
        ));
    }
    let key = source_key(&c);
    let previous = current(pool, id).await?;
    if let Some(old_id) = scheduled {
        if !c.enabled
            || !previous.as_ref().is_some_and(|j| {
                j.id == old_id && j.status == "completed" && j.follow_updates && j.source_key == key
            })
        {
            return Err(AppError::Conflict(
                "Automatic sync settings changed.".into(),
            ));
        }
    }
    let watermark = previous
        .filter(|j| j.source_key == key)
        .map_or(Value::Null, |j| j.watermark);
    let size = req.batch_size.unwrap_or_else(|| {
        c.config
            .get("max_messages")
            .or_else(|| c.config.get("max_items"))
            .and_then(Value::as_u64)
            .unwrap_or(50)
            .clamp(1, 200) as i32
    });
    // Delete+insert is atomic and resets private continuation/receipt state too.
    sqlx::query("DELETE FROM connector_sync_jobs WHERE connector_id=$1")
        .bind(id)
        .execute(&mut *tx)
        .await?;
    let job = sqlx::query_as::<_, Job>(
        "INSERT INTO connector_sync_jobs
        (connector_id,mode,batch_size,since,until,max_items,follow_updates,source_key,watermark)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *",
    )
    .bind(id)
    .bind(&req.mode)
    .bind(size)
    .bind(req.since)
    .bind(req.until)
    .bind(req.max_items)
    .bind(req.follow_updates)
    .bind(key)
    .bind(watermark)
    .fetch_one(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(job)
}

pub(crate) async fn control(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<Uuid>,
    Json(req): Json<Request>,
) -> AppResult<Json<Job>> {
    require_admin(&state, &headers).await?;
    if req.action == "start" {
        return start(&state.pool, id, req, None).await.map(Json);
    }
    let job_id = req
        .id
        .ok_or_else(|| AppError::BadRequest("The current job ID is required.".into()))?;
    // All fragments are constants, including the allowed predecessor states.
    let transition = match req.action.as_str() {
        "pause" => "status='paused' WHERE status IN ('queued','retrying','running')",
        "resume" => {
            "status='queued',attempts=0,next_retry_at=NULL,finished_at=NULL,last_error=NULL
                     WHERE status IN ('paused','failed')"
        }
        "cancel" => {
            "status='cancelled',follow_updates=false,next_retry_at=NULL,finished_at=now()
                     WHERE status IN ('queued','running','retrying','paused','failed')"
        }
        "unfollow" => "follow_updates=false WHERE status='completed' AND follow_updates",
        _ => return Err(AppError::BadRequest("Unknown history action.".into())),
    };
    let _guard = if matches!(req.action.as_str(), "resume" | "unfollow") {
        Some(guard(&state.pool, id).await?)
    } else {
        None
    };
    let sql = format!(
        "UPDATE connector_sync_jobs SET updated_at=now(), {transition} AND connector_id=$1 AND id=$2 RETURNING *"
    );
    sqlx::query_as(&sql)
        .bind(id)
        .bind(job_id)
        .fetch_optional(&state.pool)
        .await?
        .map(Json)
        .ok_or_else(|| {
            AppError::Conflict("This job changed. Refresh to see its current status.".into())
        })
}

pub(super) async fn schedule(pool: &PgPool, id: Uuid) -> AppResult<bool> {
    let Some(j) = current(pool, id).await? else {
        return Ok(false);
    };
    if j.follow_updates && j.status == "completed" {
        // An automatic follow must never silently expand to a different account or scope.
        if j.source_key != source_key(&connector(pool, id).await?) {
            sqlx::query("UPDATE connector_sync_jobs SET follow_updates=false,updated_at=now() WHERE id=$1 AND status='completed'")
                .bind(j.id).execute(pool).await?;
            return Ok(false);
        }
        start(
            pool,
            id,
            Request {
                mode: Some("incremental".into()),
                batch_size: Some(j.batch_size),
                follow_updates: true,
                ..Default::default()
            },
            Some(j.id),
        )
        .await?;
        return Ok(true);
    }
    Ok(false)
}

// Only the provider future for an explicitly requested job has this context.
// Nested ingestion routines are shared with push routes and ordinary Sync.
// Neither a JSON payload nor a client-supplied connector ID can opt into it.
tokio::task_local! {
    static IMPORT: Import;
}
#[derive(Clone, Copy)]
pub(crate) struct Import {
    pub id: Uuid,
    pub connector_id: Uuid,
    pub reindex: bool,
    pub refresh: bool,
}

pub(crate) fn active() -> Option<Import> {
    IMPORT.try_with(|ctx| *ctx).ok()
}

// Receipt and memory commit in the same transaction. On a mid-page restart,
// repeating a committed record neither inflates totals nor loses the original
// outcome. Retain at most one page of memory IDs, never message contents.
pub(crate) async fn record(
    tx: &mut Transaction<'_, Postgres>,
    job: Import,
    memory: Uuid,
    created: bool,
    updated: bool,
) -> AppResult<()> {
    let key = memory.to_string();
    let counted: Option<bool> = sqlx::query_scalar(
        "UPDATE connector_sync_jobs SET
            processed=processed+1, created=created+$3, updated=updated+$4, skipped=skipped+$5,
            page_receipts=page_receipts || jsonb_build_object($2::text,true),updated_at=now()
         WHERE id=$1 AND status IN ('running','paused') AND NOT (page_receipts ? $2)
         RETURNING true",
    )
    .bind(job.id)
    .bind(&key)
    .bind(i64::from(created))
    .bind(i64::from(updated))
    .bind(i64::from(!created && !updated))
    .fetch_optional(&mut **tx)
    .await?;
    if counted.is_none() {
        let replay:bool=sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM connector_sync_jobs WHERE id=$1 AND status IN ('running','paused') AND page_receipts ? $2)")
            .bind(job.id).bind(key).fetch_one(&mut **tx).await?;
        if !replay {
            return Err(AppError::Conflict("History import was stopped.".into()));
        }
    } else if created {
        sqlx::query("UPDATE ingestion_connectors SET items_ingested=items_ingested+1 WHERE id=$1")
            .bind(job.connector_id)
            .execute(&mut **tx)
            .await?;
    }
    Ok(())
}

fn retry_delay(attempt: i32, retry_after: u64) -> i64 {
    (10_u64 << attempt.clamp(0, 6)).max(retry_after).min(86400) as i64
}

// Do not return upstream URLs, bodies, tokens, cursor values or SQL errors.
fn message(err: &AppError) -> &'static str {
    let s = err.to_string().to_lowercase();
    if s.contains("microsoft graph mail continuation") {
        "Microsoft returned an unexpected folder or page link. Brain kept the previous checkpoint."
    } else if s.contains("incomplete imap") {
        "The mailbox returned an incomplete set of messages. Brain will check the same range again."
    } else if s.contains("pagination did not advance") {
        "The provider repeated a page or omitted its next cursor. Brain kept the previous checkpoint."
    } else if s.contains("429") || s.contains("rate limit") || s.contains("throttl") {
        "The provider is limiting requests. Wait for the next retry."
    } else if s.contains("401")
        || s.contains("403")
        || s.contains("sign in")
        || s.contains("oauth")
        || s.contains("authentication")
    {
        "The provider requires authentication. Reconnect this account."
    } else if matches!(err, AppError::Conflict(_)) {
        "The source or its checkpoint changed. Check the source and start a new job."
    } else if matches!(err, AppError::BadRequest(_)) {
        "The source rejected the request or returned an invalid record. Check the connector settings."
    } else if matches!(err, AppError::Database(_)) {
        "The database could not finish this batch. The last checkpoint is intact."
    } else {
        "The provider could not finish this batch. The last checkpoint is intact."
    }
}

async fn failure(pool: &PgPool, j: &Job, p: &Page, err: &AppError) -> AppResult<()> {
    let retry = j.attempts < 5
        && !matches!(
            err,
            AppError::Conflict(_) | AppError::Unauthorized(_) | AppError::Forbidden(_)
        );
    let delay = retry_delay(j.attempts, p.retry_secs);
    let hint = message(err);
    tracing::warn!(job_id=%j.id, attempted_page=j.scanned, reason=hint, retry, "Connector history batch failed");
    sqlx::query(
        "UPDATE connector_sync_jobs SET
        failed=failed+1, attempts=attempts+1,last_error=$2, updated_at=now(),
        status=CASE WHEN status='paused' THEN 'paused' WHEN $3 THEN 'retrying' ELSE 'failed' END,
        next_retry_at=CASE WHEN $3 AND status!='paused' THEN now()+make_interval(secs=>$4) END,
        finished_at=CASE WHEN NOT $3 AND status!='paused' THEN now() END
        WHERE id=$1 AND status IN ('running','paused')",
    )
    .bind(j.id)
    .bind(hint)
    .bind(retry)
    .bind(delay as f64)
    .execute(pool)
    .await?;
    Ok(())
}

async fn batch(
    state: &AppState,
    c: &IngestionConnector,
    j: &Job,
    p: &mut Page,
) -> AppResult<Option<Value>> {
    if j.source_key != source_key(c) {
        return Err(AppError::Conflict(
            "The source configuration changed.".into(),
        ));
    }
    let context = Import {
        id: j.id,
        connector_id: c.id,
        reindex: j.mode == "reindex",
        refresh: j.mode == "incremental",
    };
    let (counts, cfg) = IMPORT.scope(context, pull_page(state, c, Some(p))).await?;
    if p.scanned > p.batch_size
        || p.next
            .as_ref()
            .is_some_and(|v| v.is_null() || v == &p.cursor)
    {
        return Err(AppError::Conflict(
            "The provider did not advance its page.".into(),
        ));
    }
    if counts.items_processed > p.scanned {
        return Err(AppError::Internal(
            "Provider processed more records than listed.".into(),
        ));
    }
    p.processed = counts.items_processed;
    Ok(cfg)
}

async fn checkpoint(
    pool: &PgPool,
    c: &IngestionConnector,
    j: &Job,
    p: &Page,
    cfg: Option<Value>,
) -> AppResult<()> {
    let capped = j
        .max_items
        .is_some_and(|n| j.scanned + p.scanned as i64 >= n);
    let done = p.next.is_none() || capped;
    let mut tx = pool.begin().await?;
    let Some((status, receipts)) = sqlx::query_as::<_, (String, Value)>(
        "SELECT status, page_receipts FROM connector_sync_jobs WHERE id=$1 FOR UPDATE",
    )
    .bind(j.id)
    .fetch_optional(&mut *tx)
    .await?
    else {
        return Ok(());
    };
    if !matches!(status.as_str(), "running" | "paused") {
        return Ok(());
    }
    // Distinguish repeated records in the provider's page from replays of
    // commits made by an interrupted attempt at this same page.
    let duplicates = p
        .processed
        .saturating_sub(receipts.as_object().map_or(0, Map::len));
    let watermark =
        if p.next.is_none() && j.until.is_none() && j.since.is_none() && j.max_items.is_none() {
            p.next_watermark.as_ref().unwrap_or(&j.watermark)
        } else {
            &j.watermark
        };
    let next = if done {
        &Value::Null
    } else {
        p.next.as_ref().unwrap()
    };
    // Never replace credentials after a concurrent OAuth reconnect.
    let wrote = sqlx::query(
        "UPDATE ingestion_connectors SET
        config=COALESCE($2,config),updated_at=now(),
        last_sync_at=CASE WHEN $3 THEN now() ELSE last_sync_at END,
        last_status=CASE WHEN $3 THEN 'ok' ELSE last_status END,
        last_error=CASE WHEN $3 THEN NULL ELSE last_error END
        WHERE id=$1 AND config=$4",
    )
    .bind(c.id)
    .bind(&cfg)
    .bind(done)
    .bind(p.saved_config.as_ref().unwrap_or(&c.config))
    .execute(&mut *tx)
    .await?;
    if wrote.rows_affected() != 1 {
        return Err(AppError::Conflict(
            "Connector changed during import.".into(),
        ));
    }
    let mut effective = c.clone();
    if let Some(config) = cfg {
        effective.config = config
    }
    sqlx::query(
        "UPDATE connector_sync_jobs SET status=CASE WHEN $2 THEN 'completed'
                WHEN status='paused' THEN 'paused' ELSE 'queued' END,
            scanned=scanned+$3,deferred=deferred+$4,available=COALESCE($5,available),cursor_data=$6,
            processed=processed+$9,skipped=skipped+$9,
            watermark=$7,page_receipts='{}',source_key=$8,attempts=0,last_error=NULL,
            next_retry_at=NULL,updated_at=now(),finished_at=CASE WHEN $2 THEN now() END
            WHERE id=$1",
    )
    .bind(j.id)
    .bind(done)
    .bind(p.scanned as i64)
    .bind(p.deferred as i64)
    .bind(p.available.map(|n| n as i64))
    .bind(next)
    .bind(watermark)
    .bind(source_key(&effective))
    .bind(duplicates as i64)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(())
}

async fn run(state: &AppState, id: Uuid) -> AppResult<()> {
    let _lock = match guard(&state.pool, id).await {
        Ok(g) => g,
        Err(AppError::Conflict(_)) => return Ok(()),
        Err(e) => return Err(e),
    };
    // A 'running' row with an available lock survived a worker crash. Replay it.
    let Some(j) = sqlx::query_as::<_, Job>(
        "UPDATE connector_sync_jobs SET status='running',updated_at=now(),next_retry_at=NULL
        WHERE connector_id=$1 AND status IN ('queued','running','retrying')
          AND (next_retry_at IS NULL OR next_retry_at<=now()) RETURNING *",
    )
    .bind(id)
    .fetch_optional(&state.pool)
    .await?
    else {
        return Ok(());
    };
    let c = connector(&state.pool, id).await?;
    let mut p = j.page();
    let result = tokio::time::timeout(Duration::from_secs(1200), batch(state, &c, &j, &mut p))
        .await
        .unwrap_or_else(|_| Err(AppError::BadGateway("History page timed out.".into())));
    let saved = match result {
        Ok(cfg) => checkpoint(&state.pool, &c, &j, &p, cfg).await,
        Err(e) => Err(e),
    };
    if let Err(err) = saved {
        failure(&state.pool, &j, &p, &err).await?
    }
    Ok(())
}

pub(crate) async fn worker(state: Arc<AppState>) {
    let mut pages = tokio::task::JoinSet::new();
    let mut active = std::collections::HashMap::new();
    let mut tick = tokio::time::interval(Duration::from_secs(2));
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        tick.tick().await;
        while let Some(res) = pages.try_join_next_with_id() {
            let task_id = match res {
                Ok((id, _)) => id,
                Err(e) => {
                    tracing::warn!(error=%e,"History task stopped");
                    e.id()
                }
            };
            active.remove(&task_id);
        }
        if pages.len() >= 3 {
            continue;
        }
        let due = sqlx::query_scalar::<_, Uuid>(
            "SELECT connector_id FROM connector_sync_jobs
             WHERE status IN ('queued','running','retrying') AND (next_retry_at IS NULL OR next_retry_at<=now())
             ORDER BY updated_at LIMIT 12",
        ).fetch_all(&state.pool).await;
        match due {
            Err(e) => tracing::warn!(error=%e,"Cannot list pending connector jobs"),
            Ok(ids) => {
                for id in ids {
                    if pages.len() >= 3 {
                        break;
                    }
                    if active.values().any(|v| *v == id) {
                        continue;
                    }
                    let state = state.clone();
                    let task = pages.spawn(async move {
                        if let Err(e) = run(&state, id).await {
                            tracing::warn!(connector_id=%id,error=%e,"Connector history database operation failed")
                        }
                    });
                    active.insert(task.id(), id);
                }
            }
        }
    }
}

// Preserve local edits, private state, original thread IDs, pins, tags, and
// attachments. Only incremental mode refreshes changed provider content.
// Full fills gaps. Reindex regenerates embeddings from the retained text.
pub(crate) async fn revisit(
    tx: &mut Transaction<'_, Postgres>,
    job: Import,
    id: Uuid,
    input: &StoreTurnInput,
    content: &str,
) -> AppResult<bool> {
    if !job.refresh && !job.reindex {
        return Ok(false);
    }
    let changed = sqlx::query(
        "UPDATE memories SET
          content=CASE WHEN $3 THEN $4 ELSE content END,
          token_count=CASE WHEN $3 THEN $5 ELSE token_count END,
          summary=CASE WHEN $3 THEN COALESCE($6,summary) ELSE summary END,
          metadata=CASE WHEN $3 THEN metadata || $7 ELSE metadata END,
          embedding=NULL,embedding_status='pending',embedding_error=NULL,embedding_claimed_at=NULL,
          updated_at=now()
        WHERE id=$1 AND source_connector_id=$2 AND
          ($8 OR ($3 AND NOT is_private AND NOT pinned AND NOT (metadata ? 'connector_local_edit')
             AND (content IS DISTINCT FROM $4 OR (metadata || $7) IS DISTINCT FROM metadata)))",
    )
    .bind(id)
    .bind(job.connector_id)
    .bind(job.refresh)
    .bind(content)
    .bind(crate::core::estimate_tokens(content))
    .bind(input.summary.as_deref())
    .bind(input.metadata.clone().unwrap_or_else(|| json!({})))
    .bind(job.reindex)
    .execute(&mut **tx)
    .await?;
    Ok(changed.rows_affected() == 1)
}
