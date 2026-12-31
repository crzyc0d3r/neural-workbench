use anyhow::{anyhow, Context, Result};
use candle_core::{DType, Device, IndexOp, Tensor};
use candle_nn::VarBuilder;
use candle_transformers::models::bert::{BertModel, Config as BertConfig, DTYPE};
use fastembed::{EmbeddingModel, InitOptions, TextEmbedding};
use hf_hub::api::sync::ApiBuilder;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use tokenizers::{PaddingParams, PaddingStrategy, Tokenizer, TruncationParams};
use tokio::sync::OnceCell;

use crate::{
    config::Config,
    models::{EntityInput, RelationInput},
};

pub const EMBEDDING_DIM: usize = 384;
/// BAAI/bge-small-en-v1.5 truncates at 512 WordPiece tokens (~1,600-2,000 chars).
/// Pre-slicing at 2,048 chars avoids 3x redundant tokenization work on 16k-char transcripts.
pub const MAX_EMBED_INPUT_CHARS: usize = 2048;

struct CandleBertEmbedder {
    model: BertModel,
    tokenizer: Tokenizer,
    device: Device,
    device_label: String,
    max_seq_len: usize,
    pad_id: u32,
}

impl CandleBertEmbedder {
    fn load(repo_id: &str, cache_dir: &Path, device: Device, device_label: String) -> Result<Self> {
        let hf_cache = cache_dir.join("hf-candle");
        std::fs::create_dir_all(&hf_cache).with_context(|| {
            format!(
                "Failed to create Candle model cache dir: {}",
                hf_cache.display()
            )
        })?;

        let api = ApiBuilder::new()
            .with_cache_dir(hf_cache)
            .with_progress(false)
            .build()
            .context("Failed to initialize HuggingFace Hub client")?;
        let repo = api.model(repo_id.to_string());

        let config_path = repo
            .get("config.json")
            .with_context(|| format!("Failed fetching config.json for {repo_id}"))?;
        let tokenizer_path = repo
            .get("tokenizer.json")
            .with_context(|| format!("Failed fetching tokenizer.json for {repo_id}"))?;
        let weights_path = repo
            .get("model.safetensors")
            .with_context(|| format!("Failed fetching model.safetensors for {repo_id}"))?;

        let config_raw = std::fs::read_to_string(&config_path)?;
        let config: BertConfig =
            serde_json::from_str(&config_raw).context("Invalid BERT config.json")?;
        let max_seq_len = config.max_position_embeddings.clamp(64, 512);
        let pad_id = config.pad_token_id.max(0) as u32;

        let mut tokenizer = Tokenizer::from_file(&tokenizer_path)
            .map_err(|e| anyhow!("Failed loading tokenizer.json: {e}"))?;
        tokenizer
            .with_truncation(Some(TruncationParams {
                max_length: max_seq_len,
                ..Default::default()
            }))
            .map_err(|e| anyhow!("Failed configuring tokenizer truncation: {e}"))?;
        tokenizer.with_padding(Some(PaddingParams {
            strategy: PaddingStrategy::BatchLongest,
            pad_id,
            pad_token: "[PAD]".to_string(),
            ..Default::default()
        }));

        // SAFETY: model.safetensors is an immutable file downloaded by hf-hub into FASTEMBED_CACHE_DIR.
        let vb = unsafe {
            VarBuilder::from_mmaped_safetensors(&[weights_path], DTYPE, &device)
                .context("Failed loading model.safetensors into VarBuilder")?
        };
        let root_vb = if vb.contains_tensor("embeddings.word_embeddings.weight") {
            vb
        } else {
            vb.pp("bert")
        };
        let model = BertModel::load(root_vb, &config).context("Failed constructing BertModel")?;

        Ok(Self {
            model,
            tokenizer,
            device,
            device_label,
            max_seq_len,
            pad_id,
        })
    }

    fn embed_batch_sync(&self, texts: &[String]) -> Result<Vec<Vec<f32>>> {
        if texts.is_empty() {
            return Ok(vec![]);
        }

        // Clone tokenizer lightly so truncation/padding state is thread-safe without locking tokenization
        let mut tok = self.tokenizer.clone();
        tok.with_truncation(Some(TruncationParams {
            max_length: self.max_seq_len,
            ..Default::default()
        }))
        .map_err(|e| anyhow!("Tokenizer truncation error: {e}"))?;
        tok.with_padding(Some(PaddingParams {
            strategy: PaddingStrategy::BatchLongest,
            pad_id: self.pad_id,
            pad_token: "[PAD]".to_string(),
            ..Default::default()
        }));

        let encodings = tok
            .encode_batch(texts.to_vec(), true)
            .map_err(|e| anyhow!("Batch tokenization failed: {e}"))?;

        let batch_size = encodings.len();
        let seq_len = encodings
            .iter()
            .map(|e| e.get_ids().len())
            .max()
            .unwrap_or(1)
            .max(1);

        let mut ids_flat = Vec::with_capacity(batch_size * seq_len);
        let mut type_ids_flat = Vec::with_capacity(batch_size * seq_len);
        let mut mask_flat = Vec::with_capacity(batch_size * seq_len);

        for enc in &encodings {
            let ids = enc.get_ids();
            let tids = enc.get_type_ids();
            let mask = enc.get_attention_mask();
            ids_flat.extend_from_slice(ids);
            type_ids_flat.extend_from_slice(tids);
            mask_flat.extend_from_slice(mask);
            if ids.len() < seq_len {
                let pad_n = seq_len - ids.len();
                ids_flat.resize(ids_flat.len() + pad_n, self.pad_id);
                type_ids_flat.resize(type_ids_flat.len() + pad_n, 0);
                mask_flat.resize(mask_flat.len() + pad_n, 0);
            }
        }

        let input_ids = Tensor::from_vec(ids_flat, (batch_size, seq_len), &self.device)?;
        let token_type_ids = Tensor::from_vec(type_ids_flat, (batch_size, seq_len), &self.device)?;
        let attention_mask = Tensor::from_vec(mask_flat, (batch_size, seq_len), &self.device)?;

        let hidden = self
            .model
            .forward(&input_ids, &token_type_ids, Some(&attention_mask))
            .with_context(|| format!("BERT forward pass failed on {}", self.device_label))?;

        // BAAI/bge-small-en-v1.5 uses CLS token pooling (1_Pooling/config.json: pooling_mode_cls_token = true)
        let cls = hidden
            .i((.., 0, ..))?
            .to_dtype(DType::F32)?
            .to_vec2::<f32>()?;

        cls.into_iter().map(fit_and_normalize).collect()
    }
}

enum LocalBackend {
    GpuCandle(Arc<CandleBertEmbedder>),
    CpuFastEmbedPool {
        sessions: Vec<Arc<Mutex<TextEmbedding>>>,
        rr: AtomicUsize,
    },
}

fn try_probe_gpu_device(pref: &str) -> Result<(Device, String), String> {
    if pref == "cpu" {
        return Err("EMBEDDING_DEVICE=cpu explicitly configured".to_string());
    }

    let mut reasons: Vec<String> = Vec::new();

    if pref == "auto" || pref == "gpu" || pref == "cuda" {
        #[cfg(feature = "cuda")]
        {
            match Device::new_cuda(0) {
                Ok(dev) => {
                    // Verify driver + cuBLAS + PTX JIT actually execute on this GPU (e.g. Blackwell GB10)
                    let self_test = (|| -> candle_core::Result<f32> {
                        let a = Tensor::from_vec(vec![1.0f32, 2.0, 3.0, 4.0], (2, 2), &dev)?;
                        let b = Tensor::from_vec(vec![1.0f32, 0.0, 0.0, 1.0], (2, 2), &dev)?;
                        let c = a.matmul(&b)?;
                        c.sum_all()?.to_scalar::<f32>()
                    })();
                    match self_test {
                        Ok(sum) if (sum - 10.0).abs() < 1e-3 => {
                            return Ok((dev, "cuda".to_string()));
                        }
                        Ok(sum) => {
                            reasons.push(format!("CUDA matmul self-test mismatch (got {sum})"));
                        }
                        Err(e) => {
                            reasons.push(format!("CUDA kernel self-test failed: {e}"));
                        }
                    }
                }
                Err(e) => {
                    reasons.push(format!("CUDA unavailable ({e})"));
                }
            }
        }
        #[cfg(not(feature = "cuda"))]
        {
            if pref == "cuda" {
                reasons.push("binary built without 'cuda' Cargo feature".to_string());
            } else {
                reasons.push("CUDA feature not compiled in this build".to_string());
            }
        }
    }

    if pref == "auto" || pref == "gpu" || pref == "metal" {
        #[cfg(feature = "metal")]
        {
            match Device::new_metal(0) {
                Ok(dev) => {
                    let self_test = (|| -> candle_core::Result<f32> {
                        let a = Tensor::from_vec(vec![1.0f32, 2.0, 3.0, 4.0], (2, 2), &dev)?;
                        a.sum_all()?.to_scalar::<f32>()
                    })();
                    match self_test {
                        Ok(sum) if (sum - 10.0).abs() < 1e-3 => {
                            return Ok((dev, "metal".to_string()));
                        }
                        Ok(sum) => {
                            reasons.push(format!("Metal self-test mismatch (got {sum})"));
                        }
                        Err(e) => {
                            reasons.push(format!("Metal kernel self-test failed: {e}"));
                        }
                    }
                }
                Err(e) => {
                    reasons.push(format!("Metal unavailable ({e})"));
                }
            }
        }
        #[cfg(not(feature = "metal"))]
        {
            if pref == "metal" {
                reasons.push("binary built without 'metal' Cargo feature".to_string());
            }
        }
    }

    if reasons.is_empty() {
        reasons.push(format!("unsupported EMBEDDING_DEVICE '{pref}'"));
    }
    Err(reasons.join("; "))
}

pub struct EmbeddingService {
    provider: String,
    model_name: String,
    device_pref: String,
    configured_batch_size: Option<usize>,
    active_device: Arc<RwLock<String>>,
    gpu_active: Arc<AtomicBool>,
    api_key: Option<String>,
    base_url: Option<String>,
    cache_dir: PathBuf,
    http: reqwest::Client,
    local_backend: OnceCell<Arc<LocalBackend>>,
}

impl EmbeddingService {
    pub fn new(config: &Config) -> Self {
        let http = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(30))
            .build()
            .unwrap_or_default();

        let initial_device = if config.embedding_provider == "local" {
            if config.embedding_device == "cpu" {
                "cpu".to_string()
            } else {
                "probing".to_string()
            }
        } else if config.embedding_provider == "mock" {
            "cpu".to_string()
        } else {
            "remote".to_string()
        };

        Self {
            provider: config.embedding_provider.clone(),
            model_name: config.embedding_model.clone(),
            device_pref: config.embedding_device.clone(),
            configured_batch_size: config.embedding_batch_size,
            active_device: Arc::new(RwLock::new(initial_device)),
            gpu_active: Arc::new(AtomicBool::new(false)),
            api_key: config.embedding_api_key.clone(),
            base_url: config.embedding_base_url.clone(),
            cache_dir: PathBuf::from(&config.fastembed_cache_dir),
            http,
            local_backend: OnceCell::new(),
        }
    }

    pub fn provider_name(&self) -> &str {
        &self.provider
    }

    pub fn model_name(&self) -> &str {
        &self.model_name
    }

    pub fn device_name(&self) -> String {
        self.active_device
            .read()
            .map(|g| g.clone())
            .unwrap_or_else(|_| "cpu".to_string())
    }

    pub fn is_gpu_active(&self) -> bool {
        self.gpu_active.load(Ordering::Relaxed)
    }

    pub fn recommended_claim_size(&self) -> usize {
        if let Some(custom) = self.configured_batch_size {
            return custom.clamp(16, 1024);
        }
        if self.is_gpu_active() {
            256
        } else {
            64
        }
    }

    pub fn recommended_subbatch_size(&self) -> usize {
        if let Some(custom) = self.configured_batch_size {
            return custom.clamp(16, 256);
        }
        if self.is_gpu_active() {
            64
        } else {
            32
        }
    }

    /// Quick startup hardware check (< 25ms) so boot logs immediately show whether a GPU was detected.
    pub async fn probe_startup_device(&self) {
        if self.provider != "local" {
            return;
        }
        let pref = self.device_pref.clone();
        let active_device = self.active_device.clone();
        let gpu_active = self.gpu_active.clone();

        let _ = tokio::task::spawn_blocking(move || match try_probe_gpu_device(&pref) {
            Ok((_dev, label)) => {
                tracing::info!(
                    device = %label,
                    preference = %pref,
                    "Startup GPU check: hardware GPU accelerator detected and verified! Local embeddings will run on GPU."
                );
                gpu_active.store(true, Ordering::Relaxed);
                if let Ok(mut w) = active_device.write() {
                    *w = label;
                }
            }
            Err(reason) => {
                tracing::info!(
                    preference = %pref,
                    reason = %reason,
                    "Startup GPU check: no usable GPU detected; automatically falling back to multi-session CPU embeddings."
                );
                gpu_active.store(false, Ordering::Relaxed);
                if let Ok(mut w) = active_device.write() {
                    *w = "cpu".to_string();
                }
            }
        })
        .await;
    }

    async fn get_local_backend(&self) -> Result<Arc<LocalBackend>> {
        let cache_dir = self.cache_dir.clone();
        let model_name = self.model_name.clone();
        let pref = self.device_pref.clone();
        let active_device = self.active_device.clone();
        let gpu_active = self.gpu_active.clone();

        let backend = self
            .local_backend
            .get_or_try_init(|| async move {
                tokio::task::spawn_blocking(move || {
                    std::fs::create_dir_all(&cache_dir).with_context(|| {
                        format!(
                            "Failed to create FASTEMBED_CACHE_DIR: {}",
                            cache_dir.display()
                        )
                    })?;

                    // 1. Try GPU acceleration automatically whenever possible
                    match try_probe_gpu_device(&pref) {
                        Ok((dev, label)) => {
                            let repo_id = if model_name.contains('/') {
                                model_name.as_str()
                            } else {
                                "BAAI/bge-small-en-v1.5"
                            };
                            tracing::info!(
                                model = %repo_id,
                                device = %label,
                                cache_dir = %cache_dir.display(),
                                "Loading BERT weights onto GPU accelerator..."
                            );
                            match CandleBertEmbedder::load(repo_id, &cache_dir, dev, label.clone())
                            {
                                Ok(embedder) => {
                                    // Verify end-to-end GPU forward pass with a live warmup sentence
                                    match embedder.embed_batch_sync(&[
                                        "Neural Workbench GPU startup self-check".to_string(),
                                    ]) {
                                        Ok(vecs)
                                            if vecs.len() == 1
                                                && vecs[0].len() == EMBEDDING_DIM =>
                                        {
                                            gpu_active.store(true, Ordering::Relaxed);
                                            if let Ok(mut w) = active_device.write() {
                                                *w = label.clone();
                                            }
                                            tracing::info!(
                                                model = %repo_id,
                                                device = %label,
                                                "GPU embedding engine initialized and verified (384-dim)!"
                                            );
                                            return Ok::<_, anyhow::Error>(Arc::new(
                                                LocalBackend::GpuCandle(Arc::new(embedder)),
                                            ));
                                        }
                                        Ok(_) => {
                                            tracing::warn!(
                                                "GPU warmup returned unexpected vector shape; falling back to CPU"
                                            );
                                        }
                                        Err(e) => {
                                            tracing::warn!(
                                                error = %e,
                                                "GPU warmup forward pass failed; falling back to CPU"
                                            );
                                        }
                                    }
                                }
                                Err(e) => {
                                    tracing::warn!(
                                        error = %e,
                                        "Failed loading Candle BERT onto GPU; falling back to CPU fastembed"
                                    );
                                }
                            }
                        }
                        Err(reason) => {
                            tracing::debug!(reason = %reason, "GPU probe unavailable during backend init");
                        }
                    }

                    // 2. Multi-session CPU fallback (avoids 20-thread big.LITTLE straggler contention)
                    gpu_active.store(false, Ordering::Relaxed);
                    if let Ok(mut w) = active_device.write() {
                        *w = "cpu".to_string();
                    }

                    let cores = std::thread::available_parallelism()
                        .map(|n| n.get())
                        .unwrap_or(4);
                    let pool_size = (cores / 6).clamp(1, 3);
                    // Cap per-session ONNX intra-op threads if user hasn't set ORT/OMP thread vars
                    if std::env::var_os("OMP_NUM_THREADS").is_none() {
                        let per_session_threads = (cores / pool_size).clamp(2, 6);
                        std::env::set_var("OMP_NUM_THREADS", per_session_threads.to_string());
                    }

                    tracing::info!(
                        model = %model_name,
                        sessions = pool_size,
                        cache_dir = %cache_dir.display(),
                        "Initializing local fastembed ONNX CPU pool (BAAI/bge-small-en-v1.5, 384-dim)..."
                    );

                    let mut sessions = Vec::with_capacity(pool_size);
                    for _ in 0..pool_size {
                        let opts = InitOptions::new(EmbeddingModel::BGESmallENV15)
                            .with_cache_dir(cache_dir.clone())
                            .with_show_download_progress(false);
                        let te = TextEmbedding::try_new(opts)
                            .map_err(|e| anyhow!("fastembed initialization failed: {e}"))?;
                        sessions.push(Arc::new(Mutex::new(te)));
                    }

                    tracing::info!(sessions = pool_size, "Local fastembed ONNX CPU pool ready!");
                    Ok::<_, anyhow::Error>(Arc::new(LocalBackend::CpuFastEmbedPool {
                        sessions,
                        rr: AtomicUsize::new(0),
                    }))
                })
                .await
                .map_err(|e| anyhow!("local backend init join error: {e}"))?
            })
            .await?;

        Ok(backend.clone())
    }

    pub async fn warmup(&self) {
        if self.provider == "local" {
            if let Err(e) = self.get_local_backend().await {
                tracing::error!(
                    error = %e,
                    "Local embedding engine warmup failed; will retry on next batch"
                );
            }
        }
    }

    pub async fn embed_batch(&self, texts: &[String]) -> Result<Vec<Vec<f32>>> {
        if texts.is_empty() {
            return Ok(vec![]);
        }

        let cleaned: Vec<String> = texts
            .iter()
            .map(|t| {
                let trimmed = t.trim();
                if trimmed.is_empty() {
                    "empty".to_string()
                } else {
                    truncate_chars(trimmed, MAX_EMBED_INPUT_CHARS)
                }
            })
            .collect();

        let vectors = match self.provider.as_str() {
            "local" => self.embed_local(cleaned.clone()).await?,
            "openai" => self.embed_openai(&cleaned).await?,
            "gemini" => self.embed_gemini(&cleaned).await?,
            "ollama" => self.embed_ollama(&cleaned).await?,
            "mock" => cleaned.iter().map(|t| mock_embed(t)).collect(),
            other => return Err(anyhow!("Unsupported EMBEDDING_PROVIDER: {other}")),
        };

        if vectors.len() != cleaned.len() {
            return Err(anyhow!(
                "Embedding provider '{}' returned {} vectors for {} inputs",
                self.provider,
                vectors.len(),
                cleaned.len()
            ));
        }

        Ok(vectors)
    }

    pub async fn embed_one(&self, text: &str) -> Result<Vec<f32>> {
        let mut res = self.embed_batch(&[text.to_string()]).await?;
        res.pop()
            .ok_or_else(|| anyhow!("Empty embedding response"))
    }

    async fn embed_local(&self, texts: Vec<String>) -> Result<Vec<Vec<f32>>> {
        let backend = self.get_local_backend().await?;
        match backend.as_ref() {
            LocalBackend::GpuCandle(embedder) => {
                let emb = embedder.clone();
                tokio::task::spawn_blocking(move || emb.embed_batch_sync(&texts))
                    .await
                    .map_err(|e| anyhow!("GPU candle join error: {e}"))?
            }
            LocalBackend::CpuFastEmbedPool { sessions, rr } => {
                let idx = rr.fetch_add(1, Ordering::Relaxed) % sessions.len();
                let session = sessions[idx].clone();
                let raw = tokio::task::spawn_blocking(move || {
                    let guard = session
                        .lock()
                        .map_err(|_| anyhow!("fastembed mutex poisoned"))?;
                    guard
                        .embed(texts, None)
                        .map_err(|e| anyhow!("fastembed inference error: {e}"))
                })
                .await
                .map_err(|e| anyhow!("fastembed join error: {e}"))??;

                raw.into_iter().map(fit_and_normalize).collect()
            }
        }
    }

    async fn embed_openai(&self, texts: &[String]) -> Result<Vec<Vec<f32>>> {
        let api_key = self
            .api_key
            .as_deref()
            .ok_or_else(|| anyhow!("EMBEDDING_API_KEY required for openai provider"))?;
        let base = self
            .base_url
            .as_deref()
            .unwrap_or("https://api.openai.com/v1")
            .trim_end_matches('/');
        let url = format!("{base}/embeddings");

        let mut body = serde_json::json!({
            "model": self.model_name,
            "input": texts,
        });
        if self.model_name.contains("text-embedding-3") {
            body["dimensions"] = serde_json::json!(EMBEDDING_DIM);
        }

        let resp = self
            .http
            .post(&url)
            .bearer_auth(api_key)
            .json(&body)
            .send()
            .await
            .context("OpenAI embedding request failed")?;

        if !resp.status().is_success() {
            let status = resp.status();
            let txt = resp.text().await.unwrap_or_default();
            return Err(anyhow!("OpenAI embedding error {status}: {txt}"));
        }

        #[derive(Deserialize)]
        struct OpenAiEmbedData {
            index: usize,
            embedding: Vec<f32>,
        }
        #[derive(Deserialize)]
        struct OpenAiEmbedResp {
            data: Vec<OpenAiEmbedData>,
        }

        let mut parsed: OpenAiEmbedResp = resp.json().await?;
        parsed.data.sort_by_key(|d| d.index);
        parsed
            .data
            .into_iter()
            .map(|d| fit_and_normalize(d.embedding))
            .collect()
    }

    async fn embed_gemini(&self, texts: &[String]) -> Result<Vec<Vec<f32>>> {
        let api_key = self
            .api_key
            .as_deref()
            .ok_or_else(|| anyhow!("EMBEDDING_API_KEY required for gemini provider"))?;
        let base = self
            .base_url
            .as_deref()
            .unwrap_or("https://generativelanguage.googleapis.com/v1beta")
            .trim_end_matches('/');

        let model_path = if self.model_name.starts_with("models/") {
            self.model_name.clone()
        } else {
            format!("models/{}", self.model_name)
        };

        let url = format!("{base}/{model_path}:batchEmbedContents?key={api_key}");
        let requests: Vec<_> = texts
            .iter()
            .map(|t| {
                serde_json::json!({
                    "model": model_path,
                    "content": { "parts": [{ "text": t }] },
                    "outputDimensionality": EMBEDDING_DIM
                })
            })
            .collect();

        let resp = self
            .http
            .post(&url)
            .json(&serde_json::json!({ "requests": requests }))
            .send()
            .await
            .context("Gemini embedding request failed")?;

        if !resp.status().is_success() {
            let status = resp.status();
            let txt = resp.text().await.unwrap_or_default();
            return Err(anyhow!("Gemini embedding error {status}: {txt}"));
        }

        #[derive(Deserialize)]
        struct GeminiValues {
            values: Vec<f32>,
        }
        #[derive(Deserialize)]
        struct GeminiBatchResp {
            embeddings: Vec<GeminiValues>,
        }

        let parsed: GeminiBatchResp = resp.json().await?;
        parsed
            .embeddings
            .into_iter()
            .map(|e| fit_and_normalize(e.values))
            .collect()
    }

    async fn embed_ollama(&self, texts: &[String]) -> Result<Vec<Vec<f32>>> {
        let base = self
            .base_url
            .as_deref()
            .unwrap_or("http://host.docker.internal:11434")
            .trim_end_matches('/');
        let url = format!("{base}/api/embed");

        let resp = self
            .http
            .post(&url)
            .json(&serde_json::json!({
                "model": self.model_name,
                "input": texts
            }))
            .send()
            .await
            .context("Ollama embedding request failed")?;

        if !resp.status().is_success() {
            let status = resp.status();
            let txt = resp.text().await.unwrap_or_default();
            return Err(anyhow!("Ollama embedding error {status}: {txt}"));
        }

        #[derive(Deserialize)]
        struct OllamaResp {
            embeddings: Vec<Vec<f32>>,
        }

        let parsed: OllamaResp = resp.json().await?;
        parsed
            .embeddings
            .into_iter()
            .map(fit_and_normalize)
            .collect()
    }
}

fn truncate_chars(s: &str, max_chars: usize) -> String {
    if s.len() <= max_chars {
        return s.to_string();
    }
    match s.char_indices().nth(max_chars) {
        Some((byte_idx, _)) => s[..byte_idx].to_string(),
        None => s.to_string(),
    }
}

pub fn fit_and_normalize(mut vec: Vec<f32>) -> Result<Vec<f32>> {
    if vec.iter().any(|v| !v.is_finite()) {
        return Err(anyhow!("Embedding vector contains non-finite (NaN/Inf) value"));
    }
    if vec.len() > EMBEDDING_DIM {
        vec.truncate(EMBEDDING_DIM);
    } else if vec.len() < EMBEDDING_DIM {
        vec.resize(EMBEDDING_DIM, 0.0);
    }
    let norm = vec
        .iter()
        .map(|v| (*v as f64) * (*v as f64))
        .sum::<f64>()
        .sqrt();
    if !norm.is_finite() || norm <= 1e-12 {
        return Err(anyhow!("Embedding vector has zero or invalid norm"));
    }
    for v in &mut vec {
        *v = (*v as f64 / norm) as f32;
    }
    Ok(vec)
}

pub fn mock_embed(text: &str) -> Vec<f32> {
    let mut vec = vec![0.0f32; EMBEDDING_DIM];
    let lower = text.to_lowercase();
    let tokens: Vec<&str> = lower
        .split(|c: char| !c.is_alphanumeric())
        .filter(|s| s.len() >= 2)
        .collect();

    if tokens.is_empty() {
        vec[0] = 1.0;
        return vec;
    }

    for tok in tokens {
        let digest = Sha256::digest(tok.as_bytes());
        for i in 0..8 {
            let idx = (u16::from_le_bytes([digest[i * 2], digest[i * 2 + 1]]) as usize)
                % EMBEDDING_DIM;
            let sign = if digest[16 + i] % 2 == 0 { 1.0 } else { -1.0 };
            vec[idx] += sign;
        }
    }
    fit_and_normalize(vec).unwrap_or_else(|_| {
        let mut fallback = vec![0.0f32; EMBEDDING_DIM];
        fallback[0] = 1.0;
        fallback
    })
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct EnrichmentOutput {
    #[serde(default)]
    pub summary: String,
    #[serde(default)]
    pub entities: Vec<EntityInput>,
    #[serde(default)]
    pub relations: Vec<RelationInput>,
}

pub struct EnrichmentService {
    provider: String,
    model: String,
    api_key: Option<String>,
    base_url: Option<String>,
    http: reqwest::Client,
}

impl EnrichmentService {
    pub fn new(config: &Config) -> Self {
        let http = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(30))
            .build()
            .unwrap_or_default();
        Self {
            provider: config.enrichment_provider.clone(),
            model: config.enrichment_model.clone(),
            api_key: config.enrichment_api_key.clone(),
            base_url: config.enrichment_base_url.clone(),
            http,
        }
    }

    pub fn is_enabled(&self) -> bool {
        !self.provider.is_empty() && self.provider != "none"
    }

    pub async fn extract(&self, content: &str) -> Result<EnrichmentOutput> {
        if !self.is_enabled() {
            return Ok(EnrichmentOutput::default());
        }

        let prompt = format!(
            "Extract concise structured knowledge from the following conversation turn as STRICT JSON only (no markdown fences): \
            {{\"summary\": \"1 sentence\", \"entities\": [{{\"name\": \"...\", \"node_type\": \"entity|project|person|concept|decision|tool|service\", \"description\": \"...\"}}], \"relations\": [{{\"source\": \"...\", \"relation\": \"uses|decided|blocks|relates_to|owns\", \"target\": \"...\"}}]}}.\n\nText:\n{}",
            content.chars().take(3000).collect::<String>()
        );

        let raw_text = match self.provider.as_str() {
            "openai" => self.call_openai(&prompt).await?,
            "gemini" => self.call_gemini(&prompt).await?,
            "ollama" => self.call_ollama(&prompt).await?,
            _ => return Ok(EnrichmentOutput::default()),
        };

        let trimmed = raw_text
            .trim()
            .trim_start_matches("```json")
            .trim_start_matches("```")
            .trim_end_matches("```")
            .trim();

        let parsed: EnrichmentOutput = serde_json::from_str(trimmed).unwrap_or_default();
        Ok(parsed)
    }

    async fn call_openai(&self, prompt: &str) -> Result<String> {
        let key = self
            .api_key
            .as_deref()
            .ok_or_else(|| anyhow!("ENRICHMENT_API_KEY required"))?;
        let base = self
            .base_url
            .as_deref()
            .unwrap_or("https://api.openai.com/v1")
            .trim_end_matches('/');
        let resp = self
            .http
            .post(format!("{base}/chat/completions"))
            .bearer_auth(key)
            .json(&serde_json::json!({
                "model": self.model,
                "messages": [{"role": "user", "content": prompt}],
                "temperature": 0.1
            }))
            .send()
            .await?;
        if !resp.status().is_success() {
            let status = resp.status();
            let txt = resp.text().await.unwrap_or_default();
            return Err(anyhow!("OpenAI enrichment error {status}: {txt}"));
        }
        let val: serde_json::Value = resp.json().await?;
        Ok(val["choices"][0]["message"]["content"]
            .as_str()
            .unwrap_or("{}")
            .to_string())
    }

    async fn call_gemini(&self, prompt: &str) -> Result<String> {
        let key = self
            .api_key
            .as_deref()
            .ok_or_else(|| anyhow!("ENRICHMENT_API_KEY required"))?;
        let base = self
            .base_url
            .as_deref()
            .unwrap_or("https://generativelanguage.googleapis.com/v1beta")
            .trim_end_matches('/');
        let url = format!("{base}/models/{}:generateContent?key={key}", self.model);
        let resp = self
            .http
            .post(&url)
            .json(&serde_json::json!({
                "contents": [{ "parts": [{ "text": prompt }] }]
            }))
            .send()
            .await?;
        if !resp.status().is_success() {
            let status = resp.status();
            let txt = resp.text().await.unwrap_or_default();
            return Err(anyhow!("Gemini enrichment error {status}: {txt}"));
        }
        let val: serde_json::Value = resp.json().await?;
        Ok(val["candidates"][0]["content"]["parts"][0]["text"]
            .as_str()
            .unwrap_or("{}")
            .to_string())
    }

    async fn call_ollama(&self, prompt: &str) -> Result<String> {
        let base = self
            .base_url
            .as_deref()
            .unwrap_or("http://host.docker.internal:11434")
            .trim_end_matches('/');
        let resp = self
            .http
            .post(format!("{base}/api/generate"))
            .json(&serde_json::json!({
                "model": self.model,
                "prompt": prompt,
                "stream": false
            }))
            .send()
            .await?;
        if !resp.status().is_success() {
            let status = resp.status();
            let txt = resp.text().await.unwrap_or_default();
            return Err(anyhow!("Ollama enrichment error {status}: {txt}"));
        }
        let val: serde_json::Value = resp.json().await?;
        Ok(val["response"].as_str().unwrap_or("{}").to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_fit_and_normalize_384() {
        let v = fit_and_normalize(vec![3.0, 4.0]).unwrap();
        assert_eq!(v.len(), 384);
        let norm: f32 = v.iter().map(|x| x * x).sum::<f32>().sqrt();
        assert!((norm - 1.0).abs() < 1e-5);
        assert!((v[0] - 0.6).abs() < 1e-5);
        assert!((v[1] - 0.8).abs() < 1e-5);

        assert!(fit_and_normalize(vec![0.0, 0.0]).is_err());
        assert!(fit_and_normalize(vec![f32::NAN, 1.0]).is_err());
        assert!(fit_and_normalize(vec![f32::INFINITY, 1.0]).is_err());
    }

    #[test]
    fn test_mock_embed_deterministic_and_normalized() {
        let a = mock_embed("quantum compiler rust");
        let b = mock_embed("quantum compiler rust");
        assert_eq!(a, b);
        assert_eq!(a.len(), 384);
        let norm: f32 = a.iter().map(|x| x * x).sum::<f32>().sqrt();
        assert!((norm - 1.0).abs() < 1e-4);
    }

    #[test]
    fn test_cpu_fallback_probe_when_forced_cpu() {
        assert!(try_probe_gpu_device("cpu").is_err());
    }

    #[test]
    #[ignore]
    fn test_candle_bge_small_matches_fastembed_vectors() {
        let cache_dir = PathBuf::from(
            std::env::var("FASTEMBED_CACHE_DIR").unwrap_or_else(|_| {
                std::env::temp_dir()
                    .join("brain_bge_parity_test")
                    .to_string_lossy()
                    .into_owned()
            }),
        );
        std::fs::create_dir_all(&cache_dir).unwrap();

        let opts = InitOptions::new(EmbeddingModel::BGESmallENV15)
            .with_cache_dir(cache_dir.clone())
            .with_show_download_progress(false);
        let fe_model = TextEmbedding::try_new(opts).expect("fastembed BGESmallENV15 init failed");

        let candle_model = CandleBertEmbedder::load(
            "BAAI/bge-small-en-v1.5",
            &cache_dir,
            Device::Cpu,
            "cpu".to_string(),
        )
        .expect("CandleBertEmbedder load failed");

        let long_transcript = "PostgreSQL pgvectorscale StreamingDiskANN hybrid search ".repeat(80);
        let samples = vec![
            "My golden retriever puppy loves chasing tennis balls across the emerald meadow.".to_string(),
            "PostgreSQL B-tree transaction isolation levels and vacuum freeze".to_string(),
            truncate_chars(&long_transcript, MAX_EMBED_INPUT_CHARS),
        ];

        let fe_vecs: Vec<Vec<f32>> = fe_model
            .embed(samples.clone(), None)
            .expect("fastembed embed failed")
            .into_iter()
            .map(|v| fit_and_normalize(v).unwrap())
            .collect();
        let candle_vecs = candle_model
            .embed_batch_sync(&samples)
            .expect("candle embed failed");

        for i in 0..samples.len() {
            let cos: f32 = fe_vecs[i]
                .iter()
                .zip(&candle_vecs[i])
                .map(|(a, b)| a * b)
                .sum();
            assert!(
                cos > 0.999,
                "Sample {i} cosine parity too low between Candle BERT and fastembed: {cos:.6}"
            );
        }
    }
}
