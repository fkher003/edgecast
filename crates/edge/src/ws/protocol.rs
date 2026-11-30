use jsonwebtoken::{Algorithm, DecodingKey, Validation, decode};
use serde::{Deserialize, Serialize};

/// Matches `JwtPayload` signed by `apps/control-plane` (`@nestjs/jwt`, HS256).
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct JwtClaims {
    pub sub: String,
    pub email: String,
    pub display_name: String,
    pub channel_id: String,
    pub slug: String,
    pub exp: usize,
}

#[derive(Debug, Clone)]
pub struct AuthUser {
    pub user_id: String,
    pub display_name: String,
    pub channel_id: String,
    pub slug: String,
}

/// Verifies an HS256 JWT locally without calling the Control Plane.
pub fn verify_access_jwt(
    token: &str,
    secret: &str,
) -> Result<AuthUser, jsonwebtoken::errors::Error> {
    let mut validation = Validation::new(Algorithm::HS256);
    validation.validate_exp = true;
    let data = decode::<JwtClaims>(
        token,
        &DecodingKey::from_secret(secret.as_bytes()),
        &validation,
    )?;

    Ok(AuthUser {
        user_id: data.claims.sub,
        display_name: data.claims.display_name,
        channel_id: data.claims.channel_id,
        slug: data.claims.slug,
    })
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ClientMessage {
    Join {
        room: String,
        #[serde(default)]
        topic: Option<String>,
    },
    Auth {
        token: String,
    },
    Chat {
        text: String,
        #[serde(default, rename = "clientTsMs")]
        client_ts_ms: Option<i64>,
    },
    Ping,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ChatEntry {
    pub id: String,
    pub room: String,
    pub user_id: String,
    pub display_name: String,
    pub text: String,
    pub ts_ms: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub client_ts_ms: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ServerMessage {
    AuthOk {
        #[serde(rename = "userId")]
        user_id: String,
        #[serde(rename = "displayName")]
        display_name: String,
    },
    Joined {
        room: String,
        viewers: usize,
        live: bool,
        #[serde(rename = "startedAt", skip_serializing_if = "Option::is_none")]
        started_at: Option<String>,
        history: Vec<ChatEntry>,
    },
    Chat(ChatEntry),
    Viewers {
        room: String,
        count: usize,
    },
    StreamStatus {
        room: String,
        live: bool,
        #[serde(rename = "startedAt", skip_serializing_if = "Option::is_none")]
        started_at: Option<String>,
    },
    Telemetry {
        room: String,
        #[serde(rename = "ingestKbps")]
        ingest_kbps: f64,
        #[serde(rename = "egressKbps")]
        egress_kbps: f64,
        #[serde(rename = "egressGb")]
        egress_gb: f64,
        #[serde(rename = "estCostCdnUsd")]
        est_cost_cdn_usd: f64,
        #[serde(rename = "estCostSelfhostUsd")]
        est_cost_selfhost_usd: f64,
        viewers: usize,
        #[serde(rename = "tsMs")]
        ts_ms: i64,
    },
    RateLimited {
        #[serde(rename = "retryAfterMs")]
        retry_after_ms: u64,
    },
    Pong,
    Error {
        code: String,
        message: String,
    },
}

#[cfg(test)]
mod tests {
    use super::*;
    use jsonwebtoken::{EncodingKey, Header, encode};

    #[test]
    fn verifies_valid_and_rejects_invalid_hs256_jwt() {
        let secret = "dev_jwt_access_secret_change_in_prod_32chars";
        let claims = JwtClaims {
            sub: "user-1".to_string(),
            email: "alice@example.com".to_string(),
            display_name: "Alice".to_string(),
            channel_id: "ch-1".to_string(),
            slug: "alice".to_string(),
            exp: (chrono::Utc::now().timestamp() + 900) as usize,
        };

        let token = encode(
            &Header::new(Algorithm::HS256),
            &claims,
            &EncodingKey::from_secret(secret.as_bytes()),
        )
        .unwrap();

        let user = verify_access_jwt(&token, secret).unwrap();
        assert_eq!(user.user_id, "user-1");
        assert_eq!(user.display_name, "Alice");
        assert_eq!(user.slug, "alice");

        assert!(verify_access_jwt(&token, "wrong_secret").is_err());

        let expired = JwtClaims { exp: 1, ..claims };
        let expired_token = encode(
            &Header::new(Algorithm::HS256),
            &expired,
            &EncodingKey::from_secret(secret.as_bytes()),
        )
        .unwrap();
        assert!(verify_access_jwt(&expired_token, secret).is_err());
    }
}
