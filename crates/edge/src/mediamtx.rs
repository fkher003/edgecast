use std::time::Duration;

use reqwest::Client;
use serde::Deserialize;
use tracing::{info, warn};

#[derive(Debug, Clone)]
pub struct MediaMtxClient {
    http: Client,
    base_url: String,
}

#[derive(Debug, Deserialize)]
pub struct ListResponse<T> {
    #[serde(default = "Vec::new")]
    pub items: Vec<T>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PathSource {
    #[serde(rename = "type")]
    pub source_type: String,
    pub id: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PathItem {
    pub name: String,
    #[serde(default)]
    pub ready: bool,
    pub ready_time: Option<String>,
    pub source: Option<PathSource>,
    #[serde(default)]
    pub bytes_received: u64,
    #[serde(default)]
    pub bytes_sent: u64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RtmpConnItem {
    pub id: String,
    #[serde(default)]
    pub path: String,
    #[serde(default)]
    pub state: String,
}

/// Verified in M0 spike on MediaMTX 1.21.4: `/v3/hlsmuxers/list` exposes true HTTP HLS egress bytes.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HlsMuxerItem {
    pub path: String,
    #[serde(default)]
    pub bytes_sent: u64,
}

impl MediaMtxClient {
    pub fn new(base_url: impl Into<String>) -> Self {
        let http = Client::builder()
            .timeout(Duration::from_secs(3))
            .build()
            .expect("reqwest client builder failed");
        Self {
            http,
            base_url: base_url.into().trim_end_matches('/').to_string(),
        }
    }

    pub async fn list_paths(&self) -> anyhow::Result<Vec<PathItem>> {
        let url = format!("{}/v3/paths/list", self.base_url);
        let res = self.http.get(url).send().await?.error_for_status()?;
        let parsed: ListResponse<PathItem> = res.json().await?;
        Ok(parsed.items)
    }

    pub async fn list_rtmp_conns(&self) -> anyhow::Result<Vec<RtmpConnItem>> {
        let url = format!("{}/v3/rtmpconns/list", self.base_url);
        let res = self.http.get(url).send().await?.error_for_status()?;
        let parsed: ListResponse<RtmpConnItem> = res.json().await?;
        Ok(parsed.items)
    }

    pub async fn list_hls_muxers(&self) -> anyhow::Result<Vec<HlsMuxerItem>> {
        let url = format!("{}/v3/hlsmuxers/list", self.base_url);
        let res = self.http.get(url).send().await?.error_for_status()?;
        let parsed: ListResponse<HlsMuxerItem> = res.json().await?;
        Ok(parsed.items)
    }

    /// Verified on MediaMTX 1.21.4: `POST /v3/rtmpconns/kick/{id}` returns HTTP 200 and drops publisher.
    pub async fn kick_rtmp_conn(&self, conn_id: &str) -> anyhow::Result<()> {
        let url = format!("{}/v3/rtmpconns/kick/{}", self.base_url, conn_id);
        let res = self.http.post(url).send().await?;
        if res.status().is_success() || res.status() == reqwest::StatusCode::NOT_FOUND {
            Ok(())
        } else {
            anyhow::bail!("MediaMTX kick failed with HTTP {}", res.status());
        }
    }

    pub async fn kick_publishers_for_slug(&self, slug: &str) -> anyhow::Result<usize> {
        let target_path = format!("live/{slug}");
        let conns = self.list_rtmp_conns().await?;
        let mut kicked = 0usize;

        for conn in conns
            .into_iter()
            .filter(|c| c.path == target_path && c.state == "publish")
        {
            match self.kick_rtmp_conn(&conn.id).await {
                Ok(()) => {
                    info!(slug = %slug, conn_id = %conn.id, "kicked RTMP publisher on key revocation");
                    kicked += 1;
                }
                Err(err) => {
                    warn!(slug = %slug, conn_id = %conn.id, error = %err, "failed to kick RTMP publisher");
                }
            }
        }

        metrics::counter!("edge_publisher_kicks_total").increment(kicked as u64);
        Ok(kicked)
    }
}
