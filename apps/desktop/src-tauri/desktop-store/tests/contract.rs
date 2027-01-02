// SPDX-License-Identifier: Apache-2.0
//! Runs the shared contract vectors (`apps/desktop/src/store/vectors/store-vectors.json`) against the
//! SQLite store. The TypeScript `MemoryStore` runs the very same file (`contract.test.ts`), so the two
//! implementations cannot drift apart. The format of the file is written in `src/store/testkit.ts`.

mod common;

use common::{expand, get, load as load_file, TempDir};
use desktop_store::{Store, StoreError};
use serde_json::{json, Value};

const VECTORS: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../src/store/vectors/store-vectors.json"
);

fn load() -> Vec<Value> {
    load_file(VECTORS)
}

fn run_vector(vector: &Value) {
    let name = get(vector, "name")
        .as_str()
        .expect("vector name")
        .to_string();
    let dir = TempDir::new();
    let store = Store::open(&dir.path().join("data").join("desktop.db")).expect("open");
    let steps = get(vector, "steps").as_array().expect("steps");
    for (i, step) in steps.iter().enumerate() {
        let op = get(step, "op").as_str().expect("op");
        let repeat = get(step, "repeat").as_u64();
        let times = repeat.unwrap_or(1);
        for k in 1..=times {
            let where_ = format!(
                "{name} step {i} ({op}){}",
                if times > 1 {
                    format!(" #{k}")
                } else {
                    String::new()
                }
            );
            let args = expand(get(step, "args"), repeat.map(|_| k));
            let result = store.apply(op, &args);
            if let Some(code) = get(step, "error").as_str() {
                match result {
                    Ok(v) => panic!("{where_} should fail with {code}, but returned {v}"),
                    Err(e) => assert_eq!(e.code(), code, "{where_}"),
                }
                continue;
            }
            let got =
                result.unwrap_or_else(|e: StoreError| panic!("{where_} failed with {}", e.code()));
            if !get(step, "returns").is_null() {
                assert_eq!(got, expand(get(step, "returns"), None), "{where_}");
            }
            if let Some(count) = get(step, "returnsCount").as_u64() {
                assert_eq!(
                    got.as_array().expect("array").len() as u64,
                    count,
                    "{where_}"
                );
            }
        }
    }
    let want = get(vector, "expect");
    let list = store.apply("list", &json!({})).expect("list");
    let ids: Vec<&str> = list
        .as_array()
        .unwrap()
        .iter()
        .map(|c| c["id"].as_str().unwrap())
        .collect();
    if let Some(conversations) = want.get("conversations") {
        assert_eq!(
            list,
            expand(conversations, None),
            "{name} final conversations"
        );
    }
    if let Some(count) = want.get("conversationCount") {
        assert_eq!(json!(ids.len()), *count, "{name} final conversation count");
    }
    let entries_of = |id: &str| {
        store
            .apply("entries", &json!({ "conversationId": id }))
            .expect("entries")
    };
    if let Some(Value::Object(entries)) = want.get("entries") {
        let mut want_ids: Vec<&str> = entries.keys().map(String::as_str).collect();
        let mut have_ids = ids.clone();
        want_ids.sort_unstable();
        have_ids.sort_unstable();
        assert_eq!(want_ids, have_ids, "{name} entries keys");
        for (id, list) in entries {
            assert_eq!(
                entries_of(id),
                expand(list, None),
                "{name} final entries of {id}"
            );
        }
    }
    if let Some(Value::Object(counts)) = want.get("entryCounts") {
        for (id, count) in counts {
            assert_eq!(
                json!(entries_of(id).as_array().unwrap().len()),
                *count,
                "{name} entry count of {id}"
            );
        }
    }
}

#[test]
fn the_vector_file_is_the_one_task_5_wrote() {
    let vectors = load();
    assert!(vectors.len() >= 29, "only {} vectors", vectors.len());
    let mut names: Vec<&str> = vectors
        .iter()
        .map(|v| get(v, "name").as_str().unwrap())
        .collect();
    names.sort_unstable();
    let total = names.len();
    names.dedup();
    assert_eq!(names.len(), total, "vector names are unique");
    for v in &vectors {
        for s in get(v, "steps").as_array().unwrap() {
            let op = get(s, "op").as_str().unwrap();
            assert!(
                [
                    "create",
                    "rename",
                    "setRoute",
                    "remove",
                    "removeAll",
                    "entries",
                    "append",
                    "finish",
                    "recoverPending",
                    "list"
                ]
                .contains(&op),
                "unknown op {op}"
            );
        }
    }
}

#[test]
fn every_contract_vector_passes() {
    let vectors = load();
    for vector in &vectors {
        run_vector(vector);
    }
}
