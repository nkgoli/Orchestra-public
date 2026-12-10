//! The project's event feed (`/projects/{id}/events?view=cockpit-v1`): server-sent frames that say the projection changed.
//! The command reads only what the app's own feed reader reads: invalidations, their cursor, resync and close (ADR-301).

/// Larger frames are not the feed's; the app's reader refuses them too.
pub const MAX_FRAME_BYTES: usize = 1024 * 1024;
const MAX_CURSOR_BYTES: usize = 8 * 1024;

/// One server-sent event.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Frame {
    pub event: String,
    pub id: Option<String>,
    pub data: String,
}

/// What a frame means to a reader of the cockpit.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FeedSignal {
    /// The projection changed; resume after `cursor` when the stream reconnects.
    Changed { cursor: Option<String> },
    /// The cursor is no longer valid: re-read the cockpit and continue from its cursor.
    Resync,
    /// The service closed this feed for good.
    Closed,
}

/// Splits a byte stream into frames, keeping an unfinished frame for the next push.
#[derive(Debug, Default)]
pub struct SseParser {
    buffer: Vec<u8>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SseError;

impl SseParser {
    pub fn push(&mut self, bytes: &[u8]) -> Result<Vec<Frame>, SseError> {
        self.buffer.extend_from_slice(bytes);
        let mut frames = Vec::new();
        let mut start = 0;
        while let Some((length, delimiter)) = find_delimiter(&self.buffer[start..]) {
            if length > MAX_FRAME_BYTES {
                return Err(SseError);
            }
            let text =
                std::str::from_utf8(&self.buffer[start..start + length]).map_err(|_| SseError)?;
            if let Some(frame) = parse_frame(text) {
                frames.push(frame);
            }
            start += length + delimiter;
        }
        self.buffer.drain(..start);
        if self.buffer.len() > MAX_FRAME_BYTES {
            return Err(SseError);
        }
        Ok(frames)
    }
}

/// The first blank line, as LF LF or CR LF CR LF: its offset and length.
fn find_delimiter(bytes: &[u8]) -> Option<(usize, usize)> {
    (0..bytes.len().saturating_sub(1)).find_map(|index| {
        if bytes[index..].starts_with(b"\n\n") {
            Some((index, 2))
        } else if bytes[index..].starts_with(b"\r\n\r\n") {
            Some((index, 4))
        } else {
            None
        }
    })
}

/// Read a frame's fields; a frame of comments alone (the heartbeat) is nothing.
fn parse_frame(text: &str) -> Option<Frame> {
    let mut event = None;
    let mut id = None;
    let mut data: Option<String> = None;
    for line in text.split('\n') {
        let line = line.strip_suffix('\r').unwrap_or(line);
        if line.is_empty() || line.starts_with(':') {
            continue;
        }
        let (field, value) = line.split_once(':').map_or((line, ""), |(field, value)| {
            (field, value.strip_prefix(' ').unwrap_or(value))
        });
        match field {
            "event" => event = Some(value.to_owned()),
            "id" => id = Some(value.to_owned()),
            "data" => match &mut data {
                Some(existing) => {
                    existing.push('\n');
                    existing.push_str(value);
                }
                None => data = Some(value.to_owned()),
            },
            _ => {}
        }
    }
    if event.is_none() && id.is_none() && data.is_none() {
        return None;
    }
    Some(Frame {
        event: event.unwrap_or_else(|| "message".to_owned()),
        id,
        data: data.unwrap_or_default(),
    })
}

/// The meaning of a frame, as the app's feed reader takes it; other events are ignored.
pub fn signal(frame: &Frame) -> Option<FeedSignal> {
    match frame.event.as_str() {
        "committed" | "cockpit_invalidated" => Some(FeedSignal::Changed {
            cursor: frame.id.clone().filter(|id| {
                !id.is_empty() && id.len() <= MAX_CURSOR_BYTES && !id.contains(['\r', '\n'])
            }),
        }),
        "projection_invalidated" => Some(FeedSignal::Changed { cursor: None }),
        "resync_required" => Some(FeedSignal::Resync),
        "stream_closed" => Some(FeedSignal::Closed),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frames_split_across_pushes_and_skip_heartbeats() {
        let wire = b": heartbeat\n\nevent: cockpit_invalidated\nid: 42\ndata: {\"version\":1,\"views\":[\"summary\"]}\n\nevent: projection_invalidated\ndata: {}\n\n";
        for split in 0..wire.len() {
            let mut parser = SseParser::default();
            let mut frames = parser.push(&wire[..split]).unwrap();
            frames.extend(parser.push(&wire[split..]).unwrap());
            assert_eq!(frames.len(), 2, "split at {split}");
            assert_eq!(frames[0].event, "cockpit_invalidated");
            assert_eq!(frames[0].id.as_deref(), Some("42"));
            assert_eq!(frames[0].data, "{\"version\":1,\"views\":[\"summary\"]}");
            assert_eq!(frames[1].event, "projection_invalidated");
        }
    }

    #[test]
    fn crlf_framing_and_multiline_data_are_read() {
        let mut parser = SseParser::default();
        let frames = parser
            .push(b"event: x\r\ndata: one\r\ndata:two\r\n\r\ndata: plain\n\n")
            .unwrap();
        assert_eq!(
            frames[0],
            Frame {
                event: "x".into(),
                id: None,
                data: "one\ntwo".into()
            }
        );
        assert_eq!(
            frames[1],
            Frame {
                event: "message".into(),
                id: None,
                data: "plain".into()
            }
        );
    }

    #[test]
    fn oversized_or_invalid_frames_are_refused() {
        let mut parser = SseParser::default();
        assert!(parser.push(&vec![b'a'; MAX_FRAME_BYTES + 1]).is_err());
        let mut parser = SseParser::default();
        assert!(parser.push(b"data: \xff\n\n").is_err());
    }

    #[test]
    fn signals_follow_the_apps_feed_reader() {
        let frame = |event: &str, id: Option<&str>| Frame {
            event: event.into(),
            id: id.map(Into::into),
            data: String::new(),
        };
        assert_eq!(
            signal(&frame("cockpit_invalidated", Some("7"))),
            Some(FeedSignal::Changed {
                cursor: Some("7".into())
            })
        );
        assert_eq!(
            signal(&frame("committed", Some(""))),
            Some(FeedSignal::Changed { cursor: None })
        );
        assert_eq!(
            signal(&frame("projection_invalidated", None)),
            Some(FeedSignal::Changed { cursor: None })
        );
        assert_eq!(
            signal(&frame("resync_required", None)),
            Some(FeedSignal::Resync)
        );
        assert_eq!(
            signal(&frame("stream_closed", None)),
            Some(FeedSignal::Closed)
        );
        assert_eq!(signal(&frame("message", None)), None);
    }
}
