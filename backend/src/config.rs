use anyhow::bail;
use std::env;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AuthMode {
    LocalOpen,
    Secured,
}

impl AuthMode {
    pub fn as_str(&self) -> &'static str {
        match self {
            AuthMode::LocalOpen => "local_open",
            AuthMode::Secured => "secured",
        }
    }
}

pub const DEFAULT_M365_PUBLIC_CLIENT_ID: &str = "14d82eec-204b-4c2f-b7e8-296a70dab67e";

#[derive(Debug, Clone)]
pub struct Config {
    pub database_url: String,
    pub db_max_connections: u32,
    pub port: u16,
    pub public_url: String,
    pub cors_allow_origins: Vec<String>,
    pub import_max_body_mb: usize,
    pub auth_mode: AuthMode,
    pub admin_passcode: Option<String>,
    pub brain_api_key: Option<String>,
    pub m365_client_id: String,
    pub google_client_id: Option<String>,
    pub google_client_secret: Option<String>,
    pub embedding_provider: String,
    pub embedding_model: String,
    pub embedding_device: String,
    pub embedding_batch_size: Option<usize>,
    pub embedding_api_key: Option<String>,
    pub embedding_base_url: Option<String>,
    pub enrichment_provider: String,
    pub enrichment_model: String,
    pub enrichment_api_key: Option<String>,
    pub enrichment_base_url: Option<String>,
    pub static_dir: String,
    pub fastembed_cache_dir: String,
    pub connector_sync_interval_secs: u64,
}

impl Config {
    pub fn from_env() -> Self {
        let port = env::var("BRAIN_PORT")
            .ok()
            .and_then(|v| v.parse::<u16>().ok())
            .unwrap_or(8787);

        let public_url = env::var("PUBLIC_URL")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| format!("http://localhost:{port}"))
            .trim_end_matches('/')
            .to_string();

        let cors_allow_origins = env::var("CORS_ALLOW_ORIGINS")
            .ok()
            .map(|raw| {
                raw.split(',')
                    .map(|s| s.trim().trim_end_matches('/').to_string())
                    .filter(|s| !s.is_empty())
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();

        let import_max_body_mb = env::var("IMPORT_MAX_BODY_MB")
            .ok()
            .and_then(|v| v.parse::<usize>().ok())
            .filter(|&v| v > 0)
            .unwrap_or(100);

        let auth_mode = match env::var("AUTH_MODE")
            .unwrap_or_else(|_| "local_open".into())
            .trim()
            .to_lowercase()
            .as_str()
        {
            "secured" | "strict" | "auth" => AuthMode::Secured,
            _ => AuthMode::LocalOpen,
        };

        let admin_passcode = env::var("ADMIN_PASSCODE")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());

        let brain_api_key = env::var("BRAIN_API_KEY")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());

        let m365_client_id = env::var("M365_CLIENT_ID")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| DEFAULT_M365_PUBLIC_CLIENT_ID.to_string());

        let google_client_id = env::var("GOOGLE_CLIENT_ID")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());

        let google_client_secret = env::var("GOOGLE_CLIENT_SECRET")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());

        let embedding_provider = env::var("EMBEDDING_PROVIDER")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| "local".to_string())
            .to_lowercase();

        let embedding_model = env::var("EMBEDDING_MODEL")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| match embedding_provider.as_str() {
                "openai" => "text-embedding-3-small".to_string(),
                "gemini" => "text-embedding-004".to_string(),
                "ollama" => "nomic-embed-text".to_string(),
                _ => "BAAI/bge-small-en-v1.5".to_string(),
            });

        let embedding_device = env::var("EMBEDDING_DEVICE")
            .ok()
            .map(|s| s.trim().to_lowercase())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "auto".to_string());

        let embedding_batch_size = env::var("EMBEDDING_BATCH_SIZE")
            .ok()
            .and_then(|v| v.trim().parse::<usize>().ok())
            .filter(|&v| v > 0);

        let enrichment_provider = env::var("ENRICHMENT_PROVIDER")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| "none".to_string())
            .to_lowercase();

        let enrichment_model = env::var("ENRICHMENT_MODEL")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| match enrichment_provider.as_str() {
                "openai" => "gpt-4o-mini".to_string(),
                "gemini" => "gemini-2.0-flash".to_string(),
                "ollama" => "llama3.2".to_string(),
                _ => "".to_string(),
            });

        let database_url = env::var("DATABASE_URL")
            .unwrap_or_else(|_| "postgres://brain:brain@localhost:5432/brain".to_string());

        let db_max_connections = env::var("DB_MAX_CONNECTIONS")
            .ok()
            .and_then(|v| v.parse::<u32>().ok())
            .unwrap_or(20);

        let static_dir = env::var("STATIC_DIR")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| "/app/static".to_string());

        let fastembed_cache_dir = env::var("FASTEMBED_CACHE_DIR")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| "/app/models".to_string());

        let connector_sync_interval_secs = env::var("CONNECTOR_SYNC_INTERVAL_SECS")
            .ok()
            .and_then(|v| v.trim().parse::<u64>().ok())
            .unwrap_or(300);

        Self {
            database_url,
            db_max_connections,
            port,
            public_url,
            cors_allow_origins,
            import_max_body_mb,
            auth_mode,
            admin_passcode,
            brain_api_key,
            m365_client_id,
            google_client_id,
            google_client_secret,
            embedding_provider,
            embedding_model,
            embedding_device,
            embedding_batch_size,
            embedding_api_key: env::var("EMBEDDING_API_KEY")
                .ok()
                .filter(|s| !s.trim().is_empty()),
            embedding_base_url: env::var("EMBEDDING_BASE_URL")
                .ok()
                .filter(|s| !s.trim().is_empty()),
            enrichment_provider,
            enrichment_model,
            enrichment_api_key: env::var("ENRICHMENT_API_KEY")
                .ok()
                .filter(|s| !s.trim().is_empty()),
            enrichment_base_url: env::var("ENRICHMENT_BASE_URL")
                .ok()
                .filter(|s| !s.trim().is_empty()),
            static_dir,
            fastembed_cache_dir,
            connector_sync_interval_secs,
        }
    }

    pub fn validate(&self) -> anyhow::Result<()> {
        if self.auth_mode == AuthMode::Secured {
            match &self.admin_passcode {
                None => {
                    bail!(
                        "AUTH_MODE=secured requires ADMIN_PASSCODE to be set (minimum 12 characters)"
                    );
                }
                Some(p) if p.chars().count() < 12 => {
                    bail!(
                        "AUTH_MODE=secured requires ADMIN_PASSCODE to be at least 12 characters long"
                    );
                }
                Some(_) => {}
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_cfg(mode: AuthMode, passcode: Option<&str>) -> Config {
        Config {
            database_url: "postgres://localhost/brain".into(),
            db_max_connections: 20,
            port: 8787,
            public_url: "http://localhost:8787".into(),
            cors_allow_origins: vec![],
            import_max_body_mb: 100,
            auth_mode: mode,
            admin_passcode: passcode.map(String::from),
            brain_api_key: None,
            m365_client_id: DEFAULT_M365_PUBLIC_CLIENT_ID.into(),
            google_client_id: None,
            google_client_secret: None,
            embedding_provider: "local".into(),
            embedding_model: "BAAI/bge-small-en-v1.5".into(),
            embedding_device: "auto".into(),
            embedding_batch_size: None,
            embedding_api_key: None,
            embedding_base_url: None,
            enrichment_provider: "none".into(),
            enrichment_model: String::new(),
            enrichment_api_key: None,
            enrichment_base_url: None,
            static_dir: "/app/static".into(),
            fastembed_cache_dir: "/app/models".into(),
            connector_sync_interval_secs: 300,
        }
    }

    #[test]
    fn test_secured_mode_requires_strong_passcode() {
        assert!(test_cfg(AuthMode::LocalOpen, None).validate().is_ok());
        assert!(test_cfg(AuthMode::Secured, None).validate().is_err());
        assert!(test_cfg(AuthMode::Secured, Some("short-11ch")).validate().is_err());
        assert!(test_cfg(AuthMode::Secured, Some("strong-passcode-123")).validate().is_ok());
    }
}
