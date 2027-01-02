// SPDX-License-Identifier: Apache-2.0
//! The limits of D11 and the checks on every value that comes in. The store never trusts its caller (the
//! WebView is not trusted): each value is checked here, against the same rules as the TypeScript
//! `MemoryStore` (`src/store/validate.ts`). A refusal is a [`StoreError`] without any of the text.

use crate::{Role, Stamp, StoreError};

/// A user entry has at most this many Unicode code points.
pub const INPUT_CHARS: usize = 32_000;
/// An answer has at most this many UTF-8 bytes.
pub const ANSWER_BYTES: usize = 262_144;
/// A title is cut to this many Unicode code points.
pub const TITLE_CHARS: usize = 120;
pub const CONVERSATIONS: usize = 1000;
pub const ENTRIES_PER_CONVERSATION: usize = 2000;
/// The soft limit for everything the store holds: writes that would take the database past it fail with `store_full`.
pub const SOFT_LIMIT_BYTES: u64 = 256 * 1024 * 1024;
/// The largest time value (a JavaScript safe integer): what the WebView can hold without loss.
pub const MAX_TIME: u64 = (1 << 53) - 1;

const FALLBACK_REASONS: [&str; 5] = [
    "rate_limited",
    "timeout",
    "upstream_error",
    "unavailable",
    "other",
];

/// `^[0-9a-f-]{36}$`
pub fn read_id(s: &str) -> Result<&str, StoreError> {
    if s.len() == 36
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b) || b == b'-')
    {
        Ok(s)
    } else {
        Err(StoreError::Invalid)
    }
}

/// A time in milliseconds (or any counter): a non-negative integer a JavaScript number holds exactly.
pub fn read_time(n: u64) -> Result<u64, StoreError> {
    if n <= MAX_TIME {
        Ok(n)
    } else {
        Err(StoreError::Invalid)
    }
}

/// D7: `^[A-Za-z0-9._:/@-]{1,80}$`
pub fn read_route(s: &str) -> Result<&str, StoreError> {
    if (1..=80).contains(&s.len())
        && s.bytes().all(|b| {
            b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b':' | b'/' | b'@' | b'-')
        })
    {
        Ok(s)
    } else {
        Err(StoreError::Invalid)
    }
}

/// `^[A-Za-z0-9._-]{1,64}$`
fn read_request_id(s: &str) -> Result<&str, StoreError> {
    if (1..=64).contains(&s.len())
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
    {
        Ok(s)
    } else {
        Err(StoreError::Invalid)
    }
}

/// C0, DEL, C1, the line and paragraph separators and the bidi controls: never allowed in a title.
fn forbidden_in_title(c: char) -> bool {
    matches!(c,
        '\u{0000}'..='\u{001f}'
        | '\u{007f}'..='\u{009f}'
        | '\u{061c}'
        | '\u{200e}' | '\u{200f}'
        | '\u{2028}' | '\u{2029}'
        | '\u{202a}'..='\u{202e}'
        | '\u{2066}'..='\u{2069}')
}

/// What a title is trimmed of: space, no-break space, ideographic space. (Not the JS or Rust `trim` sets, which differ.)
fn trimmable(c: char) -> bool {
    matches!(c, '\u{20}' | '\u{a0}' | '\u{3000}')
}

/// Control characters are refused (not cleaned); then trimmed, cut to 120 code points, trimmed at the end again. Empty is allowed.
pub fn normalize_title(s: &str) -> Result<String, StoreError> {
    if s.chars().any(forbidden_in_title) {
        return Err(StoreError::Invalid);
    }
    let trimmed = s.trim_matches(trimmable);
    let cut: String = trimmed.chars().take(TITLE_CHARS).collect();
    Ok(cut.trim_end_matches(trimmable).to_string())
}

/// D11: the text of an entry is within its limit (code points for a user entry, bytes for an answer).
pub fn check_text_size(role: Role, text: &str) -> Result<(), StoreError> {
    let too_large = match role {
        // `len()` is at least the number of code points, so only a long string needs to be counted.
        Role::User => text.len() > INPUT_CHARS && text.chars().count() > INPUT_CHARS,
        Role::Answer => text.len() > ANSWER_BYTES,
    };
    if too_large {
        Err(StoreError::TooLarge)
    } else {
        Ok(())
    }
}

/// A stamp is closed-form data: every field is checked. A stamp with no field set is no stamp (`None`).
pub fn check_stamp(stamp: Option<&Stamp>) -> Result<Option<Stamp>, StoreError> {
    let Some(s) = stamp else { return Ok(None) };
    if s.is_empty() {
        return Ok(None);
    }
    if let Some(r) = &s.route {
        read_route(r)?;
    }
    if let Some(t) = &s.target {
        read_route(t)?;
    }
    if let Some(a) = s.attempts {
        if !(1..=9).contains(&a) {
            return Err(StoreError::Invalid);
        }
    }
    if let Some(reason) = &s.fallback_reason {
        if !FALLBACK_REASONS.contains(&reason.as_str()) {
            return Err(StoreError::Invalid);
        }
    }
    if let Some(id) = &s.request_id {
        read_request_id(id)?;
    }
    Ok(Some(s.clone()))
}
