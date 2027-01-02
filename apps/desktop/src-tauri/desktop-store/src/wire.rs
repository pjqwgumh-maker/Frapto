// SPDX-License-Identifier: Apache-2.0
//! The JSON form of the operations: what the WebView sends and gets back (camelCase, the shape of
//! `types.ts`). [`Store::apply`] reads the arguments out of a `serde_json::Value` by hand instead of
//! deserialising into structs, so that a wrong type is an [`StoreError::Invalid`] with a fixed sentence
//! (a deserialiser's error message can quote the value), and unknown keys are ignored the way the
//! TypeScript store ignores them. The contract vectors drive the store through this function.

use serde_json::{json, Map, Value};

use crate::{
    Conversation, Entry, NewEntry, Patch, Role, Stamp, Status, Store, StoreError, Workspace,
};

const STAMP_KEYS: [&str; 5] = ["route", "target", "attempts", "fallbackReason", "requestId"];

fn field<'a>(v: &'a Value, key: &str) -> Option<&'a Value> {
    v.as_object().and_then(|o| o.get(key))
}

fn string<'a>(v: &'a Value, key: &str) -> Result<&'a str, StoreError> {
    field(v, key)
        .and_then(Value::as_str)
        .ok_or(StoreError::Invalid)
}

/// A non-negative integer (fractions, negatives and other types are not).
fn time(v: &Value, key: &str) -> Result<u64, StoreError> {
    field(v, key)
        .and_then(Value::as_u64)
        .ok_or(StoreError::Invalid)
}

fn object<'a>(v: &'a Value, key: &str) -> Result<&'a Value, StoreError> {
    field(v, key)
        .filter(|x| x.is_object())
        .ok_or(StoreError::Invalid)
}

/// Absent = no stamp; anything but an object, an unknown key or a wrong type refuses the whole thing.
/// (The values are range-checked by `caps::check_stamp`.)
fn stamp(v: &Value, key: &str) -> Result<Option<Stamp>, StoreError> {
    let Some(raw) = field(v, key) else {
        return Ok(None);
    };
    let Some(o) = raw.as_object() else {
        return Err(StoreError::Invalid);
    };
    stamp_from_map(o).map(Some)
}

fn stamp_from_map(o: &Map<String, Value>) -> Result<Stamp, StoreError> {
    if o.keys().any(|k| !STAMP_KEYS.contains(&k.as_str())) {
        return Err(StoreError::Invalid);
    }
    let text = |k: &str| -> Result<Option<String>, StoreError> {
        match o.get(k) {
            None => Ok(None),
            Some(Value::String(s)) => Ok(Some(s.clone())),
            Some(_) => Err(StoreError::Invalid),
        }
    };
    let attempts = match o.get("attempts") {
        None => None,
        Some(v) => Some(v.as_u64().ok_or(StoreError::Invalid)?),
    };
    Ok(Stamp {
        route: text("route")?,
        target: text("target")?,
        attempts,
        fallback_reason: text("fallbackReason")?,
        request_id: text("requestId")?,
    })
}

/// A stamp read back from the database (it was checked when it was written).
pub fn stamp_from_stored(s: &str) -> Result<Stamp, StoreError> {
    match serde_json::from_str::<Value>(s) {
        Ok(Value::Object(o)) => stamp_from_map(&o),
        _ => Err(StoreError::Io),
    }
}

fn conversation_json(c: &Conversation) -> Value {
    json!({ "id": c.id, "title": c.title, "route": c.route, "createdAt": c.created_at, "updatedAt": c.updated_at })
}

fn workspace_json(w: &Workspace) -> Value {
    json!({ "path": w.path, "label": w.label, "lastUsed": w.last_used, "createdAt": w.created_at })
}

fn entry_json(e: &Entry) -> Value {
    let mut m = Map::new();
    m.insert("id".into(), Value::from(e.id.as_str()));
    m.insert(
        "conversationId".into(),
        Value::from(e.conversation_id.as_str()),
    );
    m.insert("seq".into(), Value::from(e.seq));
    m.insert("role".into(), Value::from(e.role.as_str()));
    m.insert("text".into(), Value::from(e.text.as_str()));
    m.insert("status".into(), Value::from(e.status.as_str()));
    if let Some(s) = &e.stamp {
        m.insert("stamp".into(), s.to_value());
    }
    m.insert("createdAt".into(), Value::from(e.created_at));
    Value::Object(m)
}

impl Store {
    /// Runs one operation given as JSON (the names and argument names of `ConversationStore` in `types.ts`)
    /// and returns what it returns (`null` for the operations that return nothing). Any argument of the
    /// wrong type is [`StoreError::Invalid`]; an unknown operation is too.
    pub fn apply(&self, op: &str, args: &Value) -> Result<Value, StoreError> {
        match op {
            "list" => Ok(Value::Array(
                self.list()?.iter().map(conversation_json).collect(),
            )),
            "create" => {
                let c = self.create(
                    string(args, "id")?,
                    string(args, "title")?,
                    string(args, "route")?,
                    time(args, "now")?,
                )?;
                Ok(conversation_json(&c))
            }
            "rename" => {
                self.rename(
                    string(args, "id")?,
                    string(args, "title")?,
                    time(args, "now")?,
                )?;
                Ok(Value::Null)
            }
            "setRoute" => {
                self.set_route(
                    string(args, "id")?,
                    string(args, "route")?,
                    time(args, "now")?,
                )?;
                Ok(Value::Null)
            }
            "remove" => {
                self.remove(string(args, "id")?)?;
                Ok(Value::Null)
            }
            "removeAll" => {
                self.remove_all()?;
                Ok(Value::Null)
            }
            "entries" => {
                let list = self.entries(string(args, "conversationId")?)?;
                Ok(Value::Array(list.iter().map(entry_json).collect()))
            }
            "append" => {
                let raw = object(args, "entry")?;
                let entry = NewEntry {
                    id: string(raw, "id")?.to_string(),
                    conversation_id: string(raw, "conversationId")?.to_string(),
                    role: Role::parse(string(raw, "role")?)?,
                    text: string(raw, "text")?.to_string(),
                    status: Status::parse(string(raw, "status")?)?,
                    stamp: stamp(raw, "stamp")?,
                    created_at: time(raw, "createdAt")?,
                };
                Ok(entry_json(&self.append(&entry, time(args, "now")?)?))
            }
            "finish" => {
                let raw = object(args, "patch")?;
                let patch = Patch {
                    text: string(raw, "text")?.to_string(),
                    status: Status::parse(string(raw, "status")?)?,
                    stamp: stamp(raw, "stamp")?,
                };
                self.finish(string(args, "id")?, &patch, time(args, "now")?)?;
                Ok(Value::Null)
            }
            "workspaceList" => Ok(Value::Array(
                self.workspaces_list()?.iter().map(workspace_json).collect(),
            )),
            "workspaceTouch" => {
                let w = self.workspaces_touch(string(args, "path")?, time(args, "now")?)?;
                Ok(workspace_json(&w))
            }
            "workspaceForget" => {
                self.workspaces_forget(string(args, "path")?)?;
                Ok(Value::Null)
            }
            "recoverPending" => Ok(Value::from(self.recover_pending(time(args, "now")?)?)),
            _ => Err(StoreError::Invalid),
        }
    }
}
