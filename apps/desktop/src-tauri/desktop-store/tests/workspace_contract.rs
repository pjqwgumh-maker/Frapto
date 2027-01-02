// SPDX-License-Identifier: Apache-2.0
//! Runs the shared workspace vectors (`apps/desktop/src/store/vectors/workspace-vectors.json`) against the
//! SQLite store. The TypeScript `MemoryWorkspaces` runs the very same file (`workspaces.contract.test.ts`), so
//! the two implementations cannot drift apart. The format is written in `src/store/testkit.workspaces.ts`.

mod common;

use common::{expand, get, load, TempDir};
use desktop_store::{Store, StoreError};
use serde_json::{json, Value};

const VECTORS: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../src/store/vectors/workspace-vectors.json"
);

fn run_vector(vector: &Value) {
    let name = get(vector, "name")
        .as_str()
        .expect("vector name")
        .to_string();
    let dir = TempDir::new();
    let store = Store::open(&dir.path().join("data").join("desktop.db")).expect("open");
    for (i, step) in get(vector, "steps")
        .as_array()
        .expect("steps")
        .iter()
        .enumerate()
    {
        let op = get(step, "op").as_str().expect("op");
        let where_ = format!("{name} step {i} ({op})");
        let result = store.apply(op, &expand(get(step, "args"), None));
        if let Some(code) = get(step, "error").as_str() {
            match result {
                Ok(v) => panic!("{where_} should fail with {code}, but returned {v}"),
                Err(e) => assert_eq!(e.code(), code, "{where_}"),
            }
            continue;
        }
        let got =
            result.unwrap_or_else(|e: StoreError| panic!("{where_} failed with {}", e.code()));
        // `returns: null` is a value to check (forget returns nothing), so test for the key, not for non-null.
        if let Some(want) = step.get("returns") {
            assert_eq!(got, expand(want, None), "{where_}");
        }
        if let Some(count) = get(step, "returnsCount").as_u64() {
            assert_eq!(
                got.as_array().expect("array").len() as u64,
                count,
                "{where_}"
            );
        }
    }
    let want = expand(get(get(vector, "expect"), "workspaces"), None);
    assert!(want.is_array(), "{name} asserts the final list");
    assert_eq!(
        store.apply("workspaceList", &json!({})).expect("list"),
        want,
        "{name} final workspaces"
    );
}

#[test]
fn the_vector_file_is_well_formed() {
    let vectors = load(VECTORS);
    assert!(vectors.len() >= 20, "only {} vectors", vectors.len());
    let mut names: Vec<&str> = vectors
        .iter()
        .map(|v| get(v, "name").as_str().unwrap())
        .collect();
    names.sort_unstable();
    let total = names.len();
    names.dedup();
    assert_eq!(names.len(), total, "vector names are unique");
    let mut errors = std::collections::BTreeSet::new();
    for v in &vectors {
        assert!(
            get(get(v, "expect"), "workspaces").is_array(),
            "{} asserts the final list",
            get(v, "name")
        );
        for s in get(v, "steps").as_array().unwrap() {
            let op = get(s, "op").as_str().unwrap();
            assert!(
                ["workspaceTouch", "workspaceForget", "workspaceList"].contains(&op),
                "unknown op {op}"
            );
            if let Some(code) = get(s, "error").as_str() {
                errors.insert(code.to_string());
            }
        }
    }
    assert!(errors.contains("invalid") && errors.contains("too_large"));
}

#[test]
fn every_workspace_vector_passes() {
    for vector in &load(VECTORS) {
        run_vector(vector);
    }
}

#[test]
fn the_vectors_also_pass_on_a_reopened_database() {
    // Whatever a vector leaves behind is what the next start of the app sees: re-open and list again.
    for vector in &load(VECTORS) {
        let name = get(vector, "name").as_str().unwrap();
        let dir = TempDir::new();
        let path = dir.path().join("data").join("desktop.db");
        let store = Store::open(&path).expect("open");
        for step in get(vector, "steps").as_array().unwrap() {
            let _ = store.apply(
                get(step, "op").as_str().unwrap(),
                &expand(get(step, "args"), None),
            );
        }
        let before = store.apply("workspaceList", &json!({})).unwrap();
        drop(store);
        let store = Store::open(&path).expect("reopen");
        assert_eq!(
            store.apply("workspaceList", &json!({})).unwrap(),
            before,
            "{name}"
        );
        assert_eq!(
            before,
            expand(get(get(vector, "expect"), "workspaces"), None),
            "{name}"
        );
    }
}
