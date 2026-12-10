//! Shared pure browser address classification; no DNS or I/O.
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

/// Reject the explicitly listed localhost and private-name suffixes before DNS lookup.
pub(super) fn host_is_reserved_name(host: &str) -> bool {
    let host = host.trim_end_matches('.');
    if matches!(host, "localhost" | "localhost.localdomain")
        || host.ends_with(".localhost")
        || host.ends_with(".local")
        || host.ends_with(".internal")
        || host.ends_with(".lan")
    {
        return true;
    }
    false
}

/// Apply the address-family-specific deny ranges used by browser admission.
pub(super) fn ip_is_public(address: IpAddr) -> bool {
    match address {
        IpAddr::V4(address) => ipv4_is_public(address),
        IpAddr::V6(address) => ipv6_is_public(address),
    }
}

/// Exclude the listed private, shared, documentation, multicast and reserved IPv4 ranges.
fn ipv4_is_public(address: Ipv4Addr) -> bool {
    let [a, b, c, _] = address.octets();
    !(a == 0
        || a == 10
        || a == 100 && (64..=127).contains(&b)
        || a == 127
        || a == 169 && b == 254
        || a == 172 && (16..=31).contains(&b)
        || a == 192 && b == 0 && c == 0
        || a == 192 && b == 0 && c == 2
        || a == 192 && b == 88 && c == 99
        || a == 192 && b == 168
        || a == 198 && (b == 18 || b == 19)
        || a == 198 && b == 51 && c == 100
        || a == 203 && b == 0 && c == 113
        || a >= 224)
}

/// Apply IPv4 rules to mapped addresses and reject the listed local, multicast and special IPv6 ranges.
fn ipv6_is_public(address: Ipv6Addr) -> bool {
    if let Some(mapped) = address.to_ipv4_mapped() {
        return ipv4_is_public(mapped);
    }
    let segments = address.segments();
    // Only native global unicast is admitted. Transition/translation prefixes can
    // carry private IPv4 destinations through an otherwise public-looking IPv6 literal.
    if segments[0] & 0xe000 != 0x2000
        || segments[0] == 0x2002
        || (segments[0] == 0x2001 && segments[1] < 0x0200)
    {
        return false;
    }
    !(address.is_unspecified()
        || address.is_loopback()
        || address.is_multicast()
        || segments[0] & 0xfe00 == 0xfc00
        || segments[0] & 0xffc0 == 0xfe80
        || segments[0] == 0x2001 && segments[1] == 0x0db8
        || segments[0] == 0x0100 && segments[1] == 0 && segments[2] == 0 && segments[3] == 0)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rejects_transition_and_local_ipv6() {
        for value in [
            "fec0::1",
            "64:ff9b::a00:1",
            "64:ff9b:1::a00:1",
            "2002:0a00:0001::",
            "2001:0:4136:e378:8000:63bf:3fff:fdd2",
            "::10.0.0.1",
            "2001:db8::1",
        ] {
            assert!(!ip_is_public(value.parse().unwrap()), "{value}");
        }
        assert!(ip_is_public("2606:4700:4700::1111".parse().unwrap()));
    }
}
