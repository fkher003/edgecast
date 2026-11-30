//! EdgeCast edge engine.
//!
//! M0: placeholder binary so the Cargo workspace, CI and toolchain are wired up.
//! The real service (axum server, MediaMTX auth hook, WS hub, telemetry) lands in M2–M4.

fn main() {
    println!(
        "edgecast-edge {} (skeleton; implemented from M2)",
        env!("CARGO_PKG_VERSION")
    );
}
