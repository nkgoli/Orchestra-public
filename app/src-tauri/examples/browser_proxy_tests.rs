//! Offline tests import the production CONNECT transport and privacy boundary.
#![allow(dead_code)] // Native installation paths are exercised by the opt-in smoke examples.
#[path = "../src/browser_privacy.rs"]
mod privacy;
#[path = "../src/browser_public_address.rs"]
mod public_address;
#[path = "../src/browser_proxy.rs"]
mod transport;
fn main() {}
