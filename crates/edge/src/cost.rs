use std::{collections::BTreeMap, path::Path};

use serde::{Deserialize, Serialize};
use tracing::{info, warn};

const EMBEDDED_PRICING_YAML: &str = include_str!("../../../config/pricing.yaml");
const HOURS_PER_MONTH: f64 = 730.0;
const BYTES_PER_DECIMAL_GB: f64 = 1_000_000_000.0;

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct CdnTier {
    /// Cumulative upper bound in decimal GB (`None` = unlimited top tier).
    pub up_to_gb: Option<f64>,
    pub price_per_gb_usd: f64,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct CdnProfile {
    pub label: String,
    pub source: String,
    pub verified_at: String,
    #[serde(default)]
    pub notes: String,
    pub tiers: Vec<CdnTier>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct SelfhostProfile {
    pub label: String,
    pub source: String,
    pub verified_at: String,
    #[serde(default)]
    pub notes: String,
    pub server_monthly_usd: f64,
    pub included_egress_tb: f64,
    pub overage_per_tb_usd: f64,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct PricingConfig {
    pub default_cdn_profile: String,
    pub default_selfhost_profile: String,
    pub cdn_profiles: BTreeMap<String, CdnProfile>,
    pub selfhost_profiles: BTreeMap<String, SelfhostProfile>,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct CostEstimate {
    pub egress_gb: f64,
    pub cdn_usd: f64,
    pub selfhost_usd: f64,
}

#[derive(Debug, Clone)]
pub struct CostEngine {
    pricing: PricingConfig,
}

impl CostEngine {
    pub fn from_yaml_str(raw: &str) -> anyhow::Result<Self> {
        let pricing: PricingConfig = serde_yaml_ng::from_str(raw)?;
        if !pricing
            .cdn_profiles
            .contains_key(&pricing.default_cdn_profile)
        {
            anyhow::bail!(
                "default_cdn_profile '{}' not found in pricing config",
                pricing.default_cdn_profile
            );
        }
        if !pricing
            .selfhost_profiles
            .contains_key(&pricing.default_selfhost_profile)
        {
            anyhow::bail!(
                "default_selfhost_profile '{}' not found in pricing config",
                pricing.default_selfhost_profile
            );
        }
        Ok(Self { pricing })
    }

    pub fn load_or_embedded(path: impl AsRef<Path>) -> Self {
        let p = path.as_ref();
        match std::fs::read_to_string(p) {
            Ok(raw) => match Self::from_yaml_str(&raw) {
                Ok(engine) => {
                    info!(path = %p.display(), "loaded pricing config from file");
                    return engine;
                }
                Err(err) => {
                    warn!(path = %p.display(), error = %err, "invalid pricing file; falling back to embedded pricing.yaml");
                }
            },
            Err(_) => {
                info!(path = %p.display(), "pricing file not found on disk; using embedded pricing.yaml");
            }
        }
        Self::from_yaml_str(EMBEDDED_PRICING_YAML).expect("embedded pricing.yaml must be valid")
    }

    pub fn embedded() -> Self {
        Self::from_yaml_str(EMBEDDED_PRICING_YAML).expect("embedded pricing.yaml must be valid")
    }

    pub fn pricing_config(&self) -> &PricingConfig {
        &self.pricing
    }

    pub fn default_cdn(&self) -> &CdnProfile {
        &self.pricing.cdn_profiles[&self.pricing.default_cdn_profile]
    }

    pub fn default_selfhost(&self) -> &SelfhostProfile {
        &self.pricing.selfhost_profiles[&self.pricing.default_selfhost_profile]
    }

    /// Estimates marginal Cloud CDN vs Self-host VPS cost for a session.
    /// `egress_bytes` uses decimal GB (1e9 bytes = 1 GB) matching CDN/VPS billing conventions.
    pub fn estimate_session(&self, egress_bytes: u64, duration_secs: f64) -> CostEstimate {
        let egress_gb = bytes_to_gb(egress_bytes);
        let duration_hours = (duration_secs / 3600.0).max(0.0);

        let cdn_usd = calculate_cdn_cost_usd(egress_gb, self.default_cdn());
        let selfhost_usd =
            calculate_selfhost_cost_usd(egress_gb, duration_hours, self.default_selfhost());

        CostEstimate {
            egress_gb,
            cdn_usd,
            selfhost_usd,
        }
    }
}

pub fn bytes_to_gb(bytes: u64) -> f64 {
    bytes as f64 / BYTES_PER_DECIMAL_GB
}

pub fn calculate_cdn_cost_usd(egress_gb: f64, profile: &CdnProfile) -> f64 {
    if egress_gb <= 0.0 {
        return 0.0;
    }

    let mut total = 0.0;
    let mut prev_bound = 0.0;

    for tier in &profile.tiers {
        if egress_gb <= prev_bound {
            break;
        }
        match tier.up_to_gb {
            Some(upper) => {
                let slice = (egress_gb.min(upper) - prev_bound).max(0.0);
                total += slice * tier.price_per_gb_usd;
                prev_bound = upper;
            }
            None => {
                let slice = (egress_gb - prev_bound).max(0.0);
                total += slice * tier.price_per_gb_usd;
                break;
            }
        }
    }

    total
}

pub fn calculate_selfhost_cost_usd(
    egress_gb: f64,
    duration_hours: f64,
    profile: &SelfhostProfile,
) -> f64 {
    let compute_usd = (profile.server_monthly_usd / HOURS_PER_MONTH) * duration_hours.max(0.0);
    let egress_tb = (egress_gb / 1000.0).max(0.0);
    let overage_tb = (egress_tb - profile.included_egress_tb).max(0.0);
    let overage_usd = overage_tb * profile.overage_per_tb_usd;
    compute_usd + overage_usd
}

/// Helper matching UI "what-if N viewers" projection: GB transferred per hour at `bitrate_mbps`.
pub fn projected_gb_per_hour(bitrate_mbps: f64, viewers: usize) -> f64 {
    (bitrate_mbps.max(0.0) * viewers as f64 * 3600.0) / 8.0 / 1000.0
}

#[cfg(test)]
mod tests {
    use super::*;

    fn assert_close(actual: f64, expected: f64, eps: f64) {
        assert!(
            (actual - expected).abs() <= eps,
            "expected {expected} ± {eps}, got {actual}"
        );
    }

    #[test]
    fn embedded_pricing_yaml_loads_and_matches_hand_calculations() {
        let engine = CostEngine::embedded();
        let cf = engine.default_cdn();
        let hetzner_eu = engine.default_selfhost();

        // Hand calculation: 4 Mbps * 1000 viewers * 1 hour = 1800 GB
        let gb = projected_gb_per_hour(4.0, 1000);
        assert_close(gb, 1800.0, 1e-6);

        // CloudFront first tier (< 10,000 GB): 1800 * $0.085 = $153.00
        assert_close(calculate_cdn_cost_usd(1800.0, cf), 153.0, 1e-6);

        // Hetzner EU (< 20 TB included): compute only = $10 / 730 * 1h = $0.01369863
        assert_close(
            calculate_selfhost_cost_usd(1800.0, 1.0, hetzner_eu),
            10.0 / 730.0,
            1e-6,
        );
    }

    #[test]
    fn tiered_cdn_pricing_crosses_multiple_tiers_accurately() {
        let engine = CostEngine::embedded();
        let cf = engine.default_cdn();

        // 160,000 GB across all 4 CloudFront tiers:
        //   First 10,000 GB  @ $0.085 = $850
        //   Next  40,000 GB  @ $0.080 = $3,200
        //   Next 100,000 GB  @ $0.060 = $6,000
        //   Last  10,000 GB  @ $0.040 = $400
        //   Total = $10,450.00
        assert_close(calculate_cdn_cost_usd(160_000.0, cf), 10_450.0, 1e-6);

        // Flat-rate profile (Bunny CDN $0.01/GB): 1800 GB = $18.00
        let bunny = &engine.pricing_config().cdn_profiles["bunny_cdn_eu_us"];
        assert_close(calculate_cdn_cost_usd(1800.0, bunny), 18.0, 1e-6);
    }

    #[test]
    fn selfhost_overage_applies_only_above_included_tb() {
        let engine = CostEngine::embedded();
        let eu = engine.default_selfhost(); // $10/mo, 20 TB incl, $1.10/TB overage
        let sg = &engine.pricing_config().selfhost_profiles["hetzner_sg_vps"]; // $12/mo, 1 TB incl, $8.00/TB overage

        // Exactly at 20 TB (20,000 GB) for 10h -> 0 overage
        assert_close(
            calculate_selfhost_cost_usd(20_000.0, 10.0, eu),
            (10.0 / 730.0) * 10.0,
            1e-6,
        );

        // 25 TB (25,000 GB) on EU for 10h -> 5 TB overage * $1.10 = $5.50 + compute
        assert_close(
            calculate_selfhost_cost_usd(25_000.0, 10.0, eu),
            (10.0 / 730.0) * 10.0 + 5.50,
            1e-6,
        );

        // 2.5 TB (2,500 GB) on Singapore for 2h -> 1.5 TB overage * $8.00 = $12.00 + compute
        assert_close(
            calculate_selfhost_cost_usd(2_500.0, 2.0, sg),
            (12.0 / 730.0) * 2.0 + 12.0,
            1e-6,
        );
    }

    #[test]
    fn zero_bytes_and_zero_duration_produce_zero_cost() {
        let engine = CostEngine::embedded();
        let est = engine.estimate_session(0, 0.0);
        assert_eq!(est.egress_gb, 0.0);
        assert_eq!(est.cdn_usd, 0.0);
        assert_eq!(est.selfhost_usd, 0.0);
    }
}
