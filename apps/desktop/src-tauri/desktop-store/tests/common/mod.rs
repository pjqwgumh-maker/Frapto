// SPDX-License-Identifier: Apache-2.0
//! Helpers shared by the integration tests that run vector files: a temp directory that removes itself, and
//! the `$fill` / `$cat` / `{n}` templates of the vector format (written in `src/store/testkit.ts`).

#![allow(dead_code)]

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use serde_json::{Map, Value};

/// A directory under the system temp dir that is removed when the guard drops (also on a panic).
pub struct TempDir(PathBuf);

impl TempDir {
    pub fn new() -> TempDir {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        loop {
            let n = NEXT.fetch_add(1, Ordering::SeqCst);
            let p = std::env::temp_dir()
                .join(format!("desktop-store-contract-{}-{n}", std::process::id()));
            if fs::create_dir(&p).is_ok() {
                return TempDir(p);
            }
        }
    }
    pub fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn hex12(n: u64) -> String {
    format!("{n:012x}")
}

/// Resolves `$fill` / `$cat` templates and, when `n` is given, the `{n}` counter in every string.
pub fn expand(v: &Value, n: Option<u64>) -> Value {
    match v {
        Value::String(s) => match n {
            Some(n) => Value::String(s.replace("{n}", &hex12(n))),
            None => v.clone(),
        },
        Value::Array(a) => Value::Array(a.iter().map(|x| expand(x, n)).collect()),
        Value::Object(o) => {
            if let (Some(Value::String(s)), Some(Value::Number(count))) =
                (o.get("$fill"), o.get("count"))
            {
                return Value::String(s.repeat(count.as_u64().expect("fill count") as usize));
            }
            if let Some(Value::Array(parts)) = o.get("$cat") {
                let joined: String = parts
                    .iter()
                    .map(|p| match expand(p, n) {
                        Value::String(s) => s,
                        other => panic!("$cat part is not a string: {other}"),
                    })
                    .collect();
                return Value::String(joined);
            }
            Value::Object(
                o.iter()
                    .map(|(k, x)| (k.clone(), expand(x, n)))
                    .collect::<Map<_, _>>(),
            )
        }
        _ => v.clone(),
    }
}

/// The vector file as an array.
pub fn load(path: &str) -> Vec<Value> {
    let raw = fs::read_to_string(path).expect("the vector file is readable");
    match serde_json::from_str::<Value>(&raw).expect("the vector file is JSON") {
        Value::Array(a) => a,
        _ => panic!("the vector file is an array"),
    }
}

pub fn get<'a>(v: &'a Value, key: &str) -> &'a Value {
    v.get(key).unwrap_or(&Value::Null)
}
