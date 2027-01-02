// SPDX-License-Identifier: Apache-2.0
//! Line framing for the app-server child's standard output (pure, no I/O).
//!
//! The protocol is one JSON value per line, ended by `\n` (`\r\n` is accepted). A line longer than
//! the cap is skipped up to the next newline and is never buffered: the internal buffer never holds
//! more than `max + 1` bytes (the one extra byte is room for a `\r` that precedes the newline).

/// The longest line the server may send to Desktop (protocol `MAX_LINE_BYTES_OUT`).
pub const MAX_LINE_BYTES_OUT: usize = 4_194_304;

/// Why a line was handed back as invalid instead of as text.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InvalidReason {
    /// The bytes of the line are not valid UTF-8.
    Utf8,
    /// Reserved for callers that want to refuse an empty line. The framer itself skips empty lines.
    #[allow(dead_code)]
    Empty,
}

/// One result of feeding bytes to the framer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FrameEvent {
    /// A complete, non-empty, valid UTF-8 line without its line ending.
    Line(String),
    /// A complete line that is not valid UTF-8. The next line is unaffected.
    Invalid(InvalidReason),
    /// A line longer than the cap. Reported once; the rest of the line is discarded up to the
    /// newline and the framer recovers on the next line.
    Overflow,
}

#[derive(Debug)]
pub struct LineFramer {
    max: usize,
    buf: Vec<u8>,
    skipping: bool,
    high_water: usize,
}

impl LineFramer {
    pub fn new(max: usize) -> Self {
        Self {
            max,
            buf: Vec::new(),
            skipping: false,
            high_water: 0,
        }
    }

    /// The most bytes the internal buffer has ever held (for tests: it must stay <= max + 1).
    #[cfg(test)]
    fn high_water(&self) -> usize {
        self.high_water
    }

    pub fn push(&mut self, bytes: &[u8]) -> Vec<FrameEvent> {
        let mut out = Vec::new();
        for &b in bytes {
            if b == b'\n' {
                if self.skipping {
                    self.skipping = false;
                } else {
                    self.finish_line(&mut out);
                }
                continue;
            }
            if self.skipping {
                continue;
            }
            if self.buf.len() > self.max {
                // max + 1 bytes are already held and this one is not a newline: the line is too long
                // whatever follows. Drop what we hold and skip to the newline.
                self.buf = Vec::new();
                self.skipping = true;
                out.push(FrameEvent::Overflow);
                continue;
            }
            self.buf.push(b);
            if self.buf.len() > self.high_water {
                self.high_water = self.buf.len();
            }
        }
        out
    }

    fn finish_line(&mut self, out: &mut Vec<FrameEvent>) {
        let mut line = std::mem::take(&mut self.buf);
        if line.last() == Some(&b'\r') {
            line.pop();
        }
        if line.len() > self.max {
            out.push(FrameEvent::Overflow);
            return;
        }
        if line.is_empty() {
            return;
        }
        match String::from_utf8(line) {
            Ok(text) => out.push(FrameEvent::Line(text)),
            Err(_) => out.push(FrameEvent::Invalid(InvalidReason::Utf8)),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn line(s: &str) -> FrameEvent {
        FrameEvent::Line(s.to_string())
    }

    #[test]
    fn appserver_frame_multiple_lines_in_one_push() {
        let mut f = LineFramer::new(64);
        assert_eq!(f.push(b"a\nb\nc\n"), vec![line("a"), line("b"), line("c")]);
    }

    #[test]
    fn appserver_frame_line_split_across_pushes() {
        let mut f = LineFramer::new(64);
        assert_eq!(f.push(b"{\"a\":"), vec![]);
        assert_eq!(f.push(b"1}"), vec![]);
        assert_eq!(f.push(b"\n"), vec![line("{\"a\":1}")]);
    }

    #[test]
    fn appserver_frame_partial_line_is_not_emitted_until_newline() {
        let mut f = LineFramer::new(64);
        assert_eq!(f.push(b"abc"), vec![]);
        assert_eq!(f.push(b"def\nxyz"), vec![line("abcdef")]);
        assert_eq!(f.push(b"\n"), vec![line("xyz")]);
    }

    #[test]
    fn appserver_frame_invalid_utf8_line_then_recovers() {
        let mut f = LineFramer::new(64);
        let ev = f.push(b"ok\n\xff\xfe\nnext\n");
        assert_eq!(
            ev,
            vec![
                line("ok"),
                FrameEvent::Invalid(InvalidReason::Utf8),
                line("next")
            ]
        );
    }

    #[test]
    fn appserver_frame_truncated_multibyte_at_line_end_is_invalid() {
        let mut f = LineFramer::new(64);
        // First two bytes of a three-byte character, then the newline.
        assert_eq!(
            f.push(b"\xe3\x81\nz\n"),
            vec![FrameEvent::Invalid(InvalidReason::Utf8), line("z")]
        );
    }

    #[test]
    fn appserver_frame_exact_limit_passes_and_limit_plus_one_overflows() {
        let mut f = LineFramer::new(8);
        assert_eq!(f.push(b"12345678\n"), vec![line("12345678")]);
        assert_eq!(
            f.push(b"123456789\nok\n"),
            vec![FrameEvent::Overflow, line("ok")]
        );
    }

    #[test]
    fn appserver_frame_overflow_reported_once_and_rest_of_line_discarded() {
        let mut f = LineFramer::new(4);
        let ev = f.push(b"abcdefghijklmnop");
        assert_eq!(ev, vec![FrameEvent::Overflow]);
        // More of the same long line, across pushes, produces nothing.
        assert_eq!(f.push(b"qrstuv"), vec![]);
        // The newline ends the skipped line; the next line is fine.
        assert_eq!(f.push(b"\nnext\n"), vec![line("next")]);
    }

    #[test]
    fn appserver_frame_limit_boundary_with_crlf() {
        let mut f = LineFramer::new(4);
        // Exactly max bytes before the CR: allowed.
        assert_eq!(f.push(b"abcd\r\n"), vec![line("abcd")]);
        // max + 1 bytes before the CR: too long.
        assert_eq!(
            f.push(b"abcde\r\nok\n"),
            vec![FrameEvent::Overflow, line("ok")]
        );
        // A bare CR that is not followed by a newline counts as content.
        assert_eq!(
            f.push(b"abcd\rX\nok\n"),
            vec![FrameEvent::Overflow, line("ok")]
        );
    }

    #[test]
    fn appserver_frame_empty_lines_are_ignored() {
        let mut f = LineFramer::new(16);
        assert_eq!(f.push(b"\n\r\n\na\n\n"), vec![line("a")]);
    }

    #[test]
    fn appserver_frame_crlf_is_stripped() {
        let mut f = LineFramer::new(16);
        assert_eq!(f.push(b"a\r\nb\r\n"), vec![line("a"), line("b")]);
        // CR and LF arriving in different pushes.
        assert_eq!(f.push(b"c\r"), vec![]);
        assert_eq!(f.push(b"\n"), vec![line("c")]);
    }

    #[test]
    fn appserver_frame_multibyte_split_across_pushes() {
        let mut f = LineFramer::new(64);
        let s = "あい\u{1F600}";
        let bytes = s.as_bytes();
        let mut got = Vec::new();
        for b in bytes {
            got.extend(f.push(std::slice::from_ref(b)));
        }
        assert_eq!(got, vec![]);
        assert_eq!(f.push(b"\n"), vec![line(s)]);
    }

    #[test]
    fn appserver_frame_embedded_nul_does_not_truncate_or_split() {
        let mut f = LineFramer::new(16);
        assert_eq!(f.push(b"a\0b\nc\n"), vec![line("a\0b"), line("c")]);
    }

    #[test]
    fn appserver_frame_buffer_stays_bounded_on_huge_line() {
        let max = 1024;
        let mut f = LineFramer::new(max);
        let chunk = vec![b'x'; 4096];
        let mut overflows = 0;
        for _ in 0..1000 {
            overflows += f
                .push(&chunk)
                .iter()
                .filter(|e| **e == FrameEvent::Overflow)
                .count();
        }
        assert_eq!(overflows, 1);
        assert!(
            f.high_water() <= max + 1,
            "buffer grew to {}",
            f.high_water()
        );
        assert_eq!(f.push(b"\nok\n"), vec![line("ok")]);
    }

    #[test]
    fn appserver_frame_production_cap_constant() {
        assert_eq!(MAX_LINE_BYTES_OUT, 4 * 1024 * 1024);
        let mut f = LineFramer::new(MAX_LINE_BYTES_OUT);
        let mut big = vec![b'a'; MAX_LINE_BYTES_OUT + 1];
        big.push(b'\n');
        assert_eq!(f.push(&big), vec![FrameEvent::Overflow]);
        assert!(f.high_water() <= MAX_LINE_BYTES_OUT + 1);
    }
}
