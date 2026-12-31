use anyhow::{anyhow, Context, Result};
use fastembed::{EmbeddingModel, InitOptions, TextEmbedding};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use tokio::sync::OnceCell;

use crate::{
    config::Config,
    models::{EntityInput, RelationInput},
};

pub const EMBEDDING_DIM: usize = 384;

pub struct EmbeddingService {
    provider: String,
    model_name: String,
    api_key: Option<String>,
    base_url: Option<String>,
    cache_dir: PathBuf,
    http: reqwest::Client,
    local_model: OnceCell<Arc<Mutex<TextEmbedding>>>,
}

impl EmbeddingService {
    pub fn new(config: &Config) -> Self {
        let http = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(30))
            .build()
            .unwrap_or_default();

        Self {
            provider: config.embedding_provider.clone(),
            model_name: config.embedding_model.clone(),
            api_key: config.embedding_api_key.clone(),
            base_url: config.embedding_base_url.clone(),
            cache_dir: PathBuf::from(&config.fastembed_cache_dir),
            http,
            local_model: OnceCell::new(),
        }
    }

    pub fn provider_name(&self) -> &str {
        &self.provider
    }

    pub fn model_name(&self) -> &str {
        &self.model_name
    }

    async fn get_local_model(&self) -> Result<Arc<Mutex<TextEmbedding>>> {
        let cache_dir = self.cache_dir.clone();
        let model_name = self.model_name.clone();
        let model = self
            .local_model
            .get_or_try_init(|| async move {
                tokio::task::spawn_blocking(move || {
                    std::fs::create_dir_all(&cache_dir).with_context(|| {
                        format!(
                            "Failed to create FASTEMBED_CACHE_DIR: {}",
                            cache_dir.display()
                        )
                    })?;
                    tracing::info!(
                        model = %model_name,
                        cache_dir = %cache_dir.display(),
                        "Initializing local fastembed ONNX model (BAAI/bge-small-en-v1.5, 384-dim)..."
                    );
                    let opts = InitOptions::new(EmbeddingModel::BGESmallENV15)
                        .with_cache_dir(cache_dir)
                        .with_show_download_progress(false);
                    let te = TextEmbedding::try_new(opts)
                        .map_err(|e| anyhow!("fastembed initialization failed: {e}"))?;
                    tracing::info!("Local fastembed ONNX model ready!");
                    Ok::<_, anyhow::Error>(Arc::new(Mutex::new(te)))
                })
                .await
                .map_err(|e| anyhow!("fastembed init join error: {e}"))?
            })
            .await?;

        Ok(model.clone())
    }

    pub async fn warmup(&self) {
        if self.provider == "local" {
            if let Err(e) = self.get_local_model().await {
                tracing::error!(error = %e, "Local fastembed warmup failed; will retry on next batch");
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
                    trimmed.chars().take(6000).collect()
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
        let model = self.get_local_model().await?;
        let raw = tokio::task::spawn_blocking(move || {
            let guard = model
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
    #[ignore]
    fn test_local_fastembed_bge_small_semantic_similarity() {
        let cache_dir =
            std::env::var("FASTEMBED_CACHE_DIR").unwrap_or_else(|_| "/tmp/fastembed_test".into());
        let opts = InitOptions::new(EmbeddingModel::BGESmallENV15)
            .with_cache_dir(cache_dir.into())
            .with_show_download_progress(false);
        let model = TextEmbedding::try_new(opts).expect("fastembed BGESmallENV15 init failed");
        let vecs = model
            .embed(
                vec![
                    "My golden retriever puppy loves chasing tennis balls across the emerald meadow behind our farmhouse every crisp autumn sunrise.".to_string(),
                    "canine playing fetch outdoors in the morning".to_string(),
                    "PostgreSQL B-tree transaction isolation levels and vacuum freeze".to_string(),
                ],
                None,
            )
            .expect("fastembed embed failed");
        assert_eq!(vecs.len(), 3);
        assert_eq!(vecs[0].len(), 384);
        let v0 = fit_and_normalize(vecs[0].clone()).unwrap();
        let v1 = fit_and_normalize(vecs[1].clone()).unwrap();
        let v2 = fit_and_normalize(vecs[2].clone()).unwrap();
        let sim_related: f32 = v0.iter().zip(&v1).map(|(a, b)| a * b).sum();
        let sim_unrelated: f32 = v0.iter().zip(&v2).map(|(a, b)| a * b).sum();
        assert!(
            sim_related > sim_unrelated + 0.15,
            "Expected semantic similarity ({sim_related:.3}) >> unrelated ({sim_unrelated:.3})"
        );
    }
}
