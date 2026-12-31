use axum::{
    http::{header, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use serde_json::json;

#[derive(Debug, thiserror::Error)]
#[allow(dead_code)]
pub enum AppError {
    #[error("{0}")]
    BadRequest(String),
    #[error("{0}")]
    Unauthorized(String),
    #[error("{0}")]
    Forbidden(String),
    #[error("{0}")]
    NotFound(String),
    #[error("{0}")]
    Conflict(String),
    #[error("{0}")]
    BadGateway(String),
    #[error("Database error: {0}")]
    Database(#[from] sqlx::Error),
    #[error("Internal error: {0}")]
    Internal(String),
}

impl From<anyhow::Error> for AppError {
    fn from(err: anyhow::Error) -> Self {
        AppError::Internal(err.to_string())
    }
}

impl IntoResponse for AppError {
    fn into_response(self) -> Response {
        let (status, msg, www_auth) = match &self {
            AppError::BadRequest(m) => (StatusCode::BAD_REQUEST, m.clone(), None),
            AppError::Unauthorized(m) => (
                StatusCode::UNAUTHORIZED,
                m.clone(),
                Some("Bearer realm=\"brain\"".to_string()),
            ),
            AppError::Forbidden(m) => (StatusCode::FORBIDDEN, m.clone(), None),
            AppError::NotFound(m) => (StatusCode::NOT_FOUND, m.clone(), None),
            AppError::Conflict(m) => (StatusCode::CONFLICT, m.clone(), None),
            AppError::BadGateway(m) => (StatusCode::BAD_GATEWAY, m.clone(), None),
            AppError::Database(e) => {
                tracing::error!(error = %e, "Database error");
                (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    format!("Database error: {e}"),
                    None,
                )
            }
            AppError::Internal(m) => {
                tracing::error!(error = %m, "Internal error");
                (StatusCode::INTERNAL_SERVER_ERROR, m.clone(), None)
            }
        };

        let mut resp = (status, Json(json!({ "error": msg }))).into_response();
        if let Some(auth_val) = www_auth {
            if let Ok(hv) = auth_val.parse() {
                resp.headers_mut().insert(header::WWW_AUTHENTICATE, hv);
            }
        }
        resp
    }
}

pub type AppResult<T> = Result<T, AppError>;
