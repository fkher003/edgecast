export interface CdnTier {
  up_to_gb: number | null;
  price_per_gb_usd: number;
}

export interface CdnProfile {
  label: string;
  source: string;
  verified_at: string;
  notes: string;
  tiers: CdnTier[];
}

export interface SelfhostProfile {
  label: string;
  source: string;
  verified_at: string;
  notes: string;
  server_monthly_usd: number;
  included_egress_tb: number;
  overage_per_tb_usd: number;
}

export interface PricingConfig {
  default_cdn_profile: string;
  default_selfhost_profile: string;
  cdn_profiles: Record<string, CdnProfile>;
  selfhost_profiles: Record<string, SelfhostProfile>;
}

const HOURS_PER_MONTH = 730;

/**
 * Mirrors `crates/edge/src/cost.rs::calculate_cdn_cost_usd` (decimal GB, tiered).
 */
export function calculateCdnCostUsd(egressGb: number, profile: CdnProfile): number {
  if (egressGb <= 0) return 0;
  let total = 0;
  let prevBound = 0;

  for (const tier of profile.tiers) {
    if (egressGb <= prevBound) break;
    if (tier.up_to_gb !== null) {
      const slice = Math.max(0, Math.min(egressGb, tier.up_to_gb) - prevBound);
      total += slice * tier.price_per_gb_usd;
      prevBound = tier.up_to_gb;
    } else {
      const slice = Math.max(0, egressGb - prevBound);
      total += slice * tier.price_per_gb_usd;
      break;
    }
  }
  return total;
}

/**
 * Mirrors `crates/edge/src/cost.rs::calculate_selfhost_cost_usd`.
 */
export function calculateSelfhostCostUsd(
  egressGb: number,
  durationHours: number,
  profile: SelfhostProfile,
): number {
  const compute = (profile.server_monthly_usd / HOURS_PER_MONTH) * Math.max(0, durationHours);
  const egressTb = Math.max(0, egressGb) / 1000;
  const overageTb = Math.max(0, egressTb - profile.included_egress_tb);
  return compute + overageTb * profile.overage_per_tb_usd;
}

/**
 * Projected GB transferred per hour for `viewers` watching at `bitrateMbps`.
 */
export function projectedGbPerHour(bitrateMbps: number, viewers: number): number {
  return (Math.max(0, bitrateMbps) * Math.max(0, viewers) * 3600) / 8 / 1000;
}

export function formatUsd(amount: number): string {
  if (amount === 0) return '$0.0000';
  if (amount < 0.01) return `$${amount.toFixed(6)}`;
  if (amount < 10) return `$${amount.toFixed(4)}`;
  return `$${amount.toFixed(2)}`;
}

export function formatGb(gb: number): string {
  if (gb < 0.01) return `${(gb * 1000).toFixed(2)} MB`;
  if (gb >= 1000) return `${(gb / 1000).toFixed(2)} TB`;
  return `${gb.toFixed(3)} GB`;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1_000_000) return `${(bytes / 1_000).toFixed(1)} KB`;
  if (bytes < 1_000_000_000) return `${(bytes / 1_000_000).toFixed(2)} MB`;
  return `${(bytes / 1_000_000_000).toFixed(3)} GB`;
}
