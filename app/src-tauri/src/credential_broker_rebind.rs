//! Reattach this shell's broker to the authenticated existing service without restarting work.
use crate::loopback_http::Endpoint;
use crate::remote_pairing_credentials::CredentialBrokerLaunch;
use crate::ConnectionBootstrap;
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use zeroize::Zeroizing;

#[derive(Clone, Default)]
pub struct NativeBrokerRebindState(Arc<Mutex<Option<String>>>);

impl NativeBrokerRebindState {
    /// Serializes native bootstrap calls and remembers only successful service instances.
    pub fn reconnect(
        &self,
        bootstrap: &ConnectionBootstrap,
        broker: &CredentialBrokerLaunch,
    ) -> Result<(), &'static str> {
        let mut connected = self
            .0
            .try_lock()
            .map_err(|_| "NATIVE_BROKER_REBIND_UNAVAILABLE")?;
        if connected.as_deref() == Some(&bootstrap.instance_id) {
            return Ok(());
        }
        let endpoint = Endpoint::new(
            &bootstrap.service_base_url,
            Zeroizing::new(bootstrap.session_authorization.clone()),
        )
        .ok_or("NATIVE_BROKER_REBIND_UNAVAILABLE")?;
        reconnect_with(bootstrap, broker, |method, path, body| {
            let response = endpoint
                .request(method, path, body, Duration::from_secs(10))
                .map_err(|_| "NATIVE_BROKER_REBIND_UNAVAILABLE")?;
            if response.status != 200 || response.body.len() > 64 * 1024 {
                return Err("NATIVE_BROKER_REBIND_UNAVAILABLE");
            }
            serde_json::from_slice(&response.body).map_err(|_| "NATIVE_BROKER_REBIND_UNAVAILABLE")
        })?;
        *connected = Some(bootstrap.instance_id.clone());
        Ok(())
    }
}

/// Handshake, instance fence and broker acknowledgement all precede caching a connection.
fn reconnect_with(
    bootstrap: &ConnectionBootstrap,
    broker: &CredentialBrokerLaunch,
    mut request: impl FnMut(&str, &str, Option<&[u8]>) -> Result<Value, &'static str>,
) -> Result<(), &'static str> {
    let handshake = request("GET", "/handshake", None)?;
    if handshake["instanceId"].as_str() != Some(&bootstrap.instance_id) {
        return Err("NATIVE_BROKER_SERVICE_CHANGED");
    }
    // Older services do not implement this additive native capability.
    if handshake["capabilities"]["nativeCredentialBrokerRebind"] != true {
        return Ok(());
    }
    let status = request("GET", "/local/service/status", None)?;
    if status["instanceId"].as_str() != Some(&bootstrap.instance_id) {
        return Err("NATIVE_BROKER_SERVICE_CHANGED");
    }
    let expected = status["brokerInstanceId"]
        .as_str()
        .ok_or("NATIVE_BROKER_REBIND_UNAVAILABLE")?;
    let body = Zeroizing::new(serde_json::to_vec(&json!({ "instanceId": bootstrap.instance_id,
        "expectedBrokerInstanceId": expected, "broker": { "port": broker.port, "token": broker.token, "instanceId": broker.instance_id } }))
        .map_err(|_| "NATIVE_BROKER_REBIND_UNAVAILABLE")?);
    let receipt = request("POST", "/local/service/credential-broker", Some(&body))?;
    if receipt["instanceId"].as_str() != Some(&bootstrap.instance_id)
        || receipt["brokerInstanceId"].as_str() != Some(&broker.instance_id)
        || receipt["status"] != "connected"
    {
        return Err("NATIVE_BROKER_REBIND_UNAVAILABLE");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    fn fixtures() -> (ConnectionBootstrap, CredentialBrokerLaunch) {
        (
            ConnectionBootstrap {
                service_base_url: "http://127.0.0.1:1234".into(),
                session_authorization: "fixture".into(),
                contract_version: "1".into(),
                service_version: "1".into(),
                instance_id: "service".into(),
            },
            CredentialBrokerLaunch {
                port: 4321,
                token: "fixture-token".into(),
                instance_id: "new-broker".into(),
            },
        )
    }
    #[test]
    fn rebind_fences_identity_and_requires_matching_receipt() {
        let (bootstrap, broker) = fixtures();
        let mut paths = Vec::new();
        reconnect_with(&bootstrap, &broker, |method, path, body| {
            paths.push(path.to_string());
            match path {
                "/handshake" => Ok(json!({"instanceId":"service", "capabilities":{"nativeCredentialBrokerRebind":true}})),
                "/local/service/status" => Ok(json!({"instanceId":"service", "brokerInstanceId":"old-broker"})),
                _ => {
                    assert_eq!(method, "POST");
                    let payload: Value = serde_json::from_slice(body.unwrap()).unwrap();
                    assert_eq!(payload["expectedBrokerInstanceId"], "old-broker");
                    assert_eq!(payload["broker"]["token"], "fixture-token");
                    Ok(json!({"instanceId":"service", "brokerInstanceId":"new-broker", "status":"connected"}))
                }
            }
        }).unwrap();
        assert_eq!(paths.len(), 3);
        assert!(reconnect_with(&bootstrap, &broker, |_, _, _| Ok(
            json!({"instanceId":"other"})
        ))
        .is_err());
        reconnect_with(&bootstrap, &broker, |_, path, _| {
            assert_eq!(path, "/handshake");
            Ok(json!({"instanceId":"service"}))
        })
        .unwrap();
        assert!(reconnect_with(&bootstrap, &broker, |_, path, _| Ok(match path {
            "/handshake" => json!({"instanceId":"service", "capabilities":{"nativeCredentialBrokerRebind":true}}),
            "/local/service/status" => json!({"instanceId":"service", "brokerInstanceId":"old"}),
            _ => json!({"instanceId":"service", "brokerInstanceId":"wrong", "status":"connected"})
        })).is_err());
    }
}
