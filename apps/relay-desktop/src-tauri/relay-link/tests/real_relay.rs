// SPDX-License-Identifier: Apache-2.0
//! Runs the real `frapto-relay serve` and checks that `relay-link` finds it the
//! way the desktop shell will: path from `FRAPTO_HOME`, `relay.json` schema,
//! health, ownership by pid, SIGTERM shutdown. Skipped (and says so) unless
//! `FRAPTO_RELAY_BIN` names a built relay (`node scripts/prepare-sidecar.mjs`).
#![cfg(unix)]

use std::collections::HashMap;
use std::process::{Command, Stdio};
use std::time::Duration;

use relay_link::{
    check_health, discovery_path, is_owned, poll_until, read_discovery, wait_for_relay, EnvLookup,
    Os,
};

struct Env(HashMap<String, String>);
impl EnvLookup for Env {
    fn get(&self, k: &str) -> Option<String> {
        self.0.get(k).cloned()
    }
}

#[test]
fn finds_a_real_relay_and_stops_it_gracefully() {
    let Ok(bin) = std::env::var("FRAPTO_RELAY_BIN") else {
        eprintln!("SKIPPED: FRAPTO_RELAY_BIN is not set");
        return;
    };
    let home = std::env::temp_dir().join(format!("relay-link-real-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&home);
    std::fs::create_dir_all(&home).unwrap();
    let env = Env(HashMap::from([(
        "FRAPTO_HOME".to_string(),
        home.display().to_string(),
    )]));
    let path = discovery_path(&env, Os::Linux).unwrap();

    let mut child = Command::new(bin)
        .arg("serve")
        .env("FRAPTO_HOME", &home)
        .env("FRAPTO_SECRETS_BACKEND", "file")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();

    let found = wait_for_relay(
        40,
        Duration::from_millis(250),
        || {
            read_discovery(&path)
                .ok()
                .filter(|d| check_health(&d.base_url, Duration::from_secs(2)))
        },
        std::thread::sleep,
    );
    let d = found.expect("relay.json appeared and the relay answered");
    assert_eq!(d.version, 1);
    assert!(!d.perm_warning, "the relay writes relay.json 0600");
    assert!(
        is_owned(&d, Some(child.id())),
        "relay.json pid is the process we started"
    );
    assert!(!is_owned(&d, Some(child.id() + 1)));
    assert!(!format!("{d:?}").contains(d.token.reveal()));

    Command::new("kill")
        .args(["-TERM", &child.id().to_string()])
        .status()
        .unwrap();
    let exited = poll_until(
        100,
        Duration::from_millis(100),
        || child.try_wait().unwrap().is_some(),
        std::thread::sleep,
    );
    if !exited {
        let _ = child.kill();
    }
    assert!(exited, "SIGTERM ends the relay within 10 s");
    assert!(!check_health(&d.base_url, Duration::from_millis(500)));
    let _ = std::fs::remove_dir_all(&home);
}
